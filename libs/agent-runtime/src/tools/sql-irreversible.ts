/**
 * The SQL statements a coding agent may never run on its own, from a fixed pattern list (never a model's judgement).
 * Used by `classifySandboxCommand`: an argv that would run one is `irreversible`, which always goes to a person and
 * which no command rule or remembered grant can ever cover.
 *
 *   DROP …  (any object; so ALTER … DROP COLUMN/CONSTRAINT/DEFAULT too)
 *   TRUNCATE
 *   DELETE … without WHERE (or WHERE true / 1=1)
 *   UPDATE … SET … without WHERE (an upsert's ON CONFLICT DO UPDATE is not one)
 *   GRANT / REVOKE
 *   a SQL file run by a client (psql -f, \i, .read, SOURCE, a `.sql` argument): its contents are not in the argv and
 *     can change after any grant, so it is held like the worst statement it could hold
 *   a schema-migration tool or a project migration script (prisma, knex, alembic, `npm run migrate`, `manage.py migrate`)
 *     wherever it sits: behind package-manager options (`pnpm --filter api migrate`), a launcher (`node
 *     node_modules/.bin/prisma`, `python -m alembic`, `yarn prisma`, `cargo sqlx`, `env …`, `timeout …`, a shell's
 *     text), or as a path (`./scripts/db-reset.sh`, a file under migrations/ or db/)
 *
 * The SQL-statement checks count only a WHERE at the statement's own parenthesis level, and a SQL client's short
 * option with the SQL attached (`-cDROP TABLE t`) is read too.
 *
 * Fail closed, on purpose: the text is scanned twice, once with comments and literals removed (so a `WHERE` inside a
 * string cannot hide an unconditioned DELETE) and once raw (so a `--` or `/*` that is shell text, not SQL, cannot hide a
 * DROP), and every quoted string is scanned again as SQL of its own (dynamic SQL in `EXECUTE '…'`, SQL inside a shell
 * `-c '…'` or a heredoc). A false positive costs one approval; a false negative costs a table.
 */

/** Programs that execute SQL they are given. A token naming one anywhere in an argv (`docker exec db psql …`) counts. */
export const SQL_CLIENTS: ReadonlySet<string> = new Set(['psql', 'pgcli', 'mysql', 'mariadb', 'sqlite3', 'sqlite', 'duckdb', 'sqlcmd',
  'clickhouse-client', 'cockroach', 'usql', 'snowsql', 'bq', 'sqlplus', 'isql', 'osql', 'trino', 'presto', 'spark-sql', 'pg_restore']);
/** Schema-migration tools: every run (except asking its version or help) changes the schema. */
const MIGRATION_TOOLS: ReadonlySet<string> = new Set(['prisma', 'knex', 'alembic', 'flyway', 'dbmate', 'goose', 'sqitch', 'liquibase',
  'sequelize', 'sequelize-cli', 'typeorm', 'diesel', 'atlas', 'migrate', 'node-pg-migrate', 'db-migrate', 'drizzle-kit', 'sqlx']);
/** Programs that run code given inline or a script: their argv is scanned as text that may hold SQL. */
const TEXT_RUNNERS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish', 'env', 'xargs', 'sudo', 'su', 'doas',
  'nohup', 'timeout', 'nice', 'exec', 'eval', 'watch', 'script', 'busybox', 'perl', 'ruby', 'awk', 'gawk', 'make',
  'node', 'python', 'python3', 'deno', 'bun', 'tsx', 'ts-node', 'php', 'docker', 'podman', 'kubectl', 'ssh']);
const INTERPRETERS: ReadonlySet<string> = new Set(['node', 'python', 'python3', 'deno', 'bun', 'tsx', 'ts-node', 'php', 'ruby', 'perl']);
const MAX_DEPTH = 4;
const MAX_SCAN_CHARS = 256 * 1024;

const STATEMENT_CHECKS: ReadonlyArray<{ name: string; test: (statement: string) => boolean }> = [
  { name: 'DROP', test: (s) => /\bDROP\s+[A-Za-z_"`[]/i.test(s) },
  { name: 'TRUNCATE', test: (s) => /\bTRUNCATE\b/i.test(s) },
  { name: 'GRANT', test: (s) => /\bGRANT\s+\S/i.test(s) },
  { name: 'REVOKE', test: (s) => /\bREVOKE\s+\S/i.test(s) },
  { name: 'DELETE without WHERE', test: (s) => unconditioned(s, /\bDELETE\b[\s\S]*?\bFROM\b/gi) },
  { name: 'UPDATE without WHERE', test: (s) => unconditioned(s, /(?<!\bDO\s{1,40})\bUPDATE\b(?:(?!\bDO\b)[\s\S])*?\bSET\b/gi) },
  { name: 'a SQL file run (\\i, .read, SOURCE)', test: (s) => /(?:^|\s)\\(?:i|ir|include|include_relative)\s+\S/i.test(s) || /(?:^|\s)\.read\s+\S/i.test(s) || /\bSOURCE\s+\S+\.sql\b/i.test(s) },
];

const NO_CONDITION = /^\s*\(?\s*(?:TRUE|1\s*=\s*1|'1'\s*=\s*'1'|NOT\s+FALSE)\s*\)?\s*(?:$|;|\bRETURNING\b|\bLIMIT\b|\bORDER\b)/i;

/**
 * Some use of the verb has no real WHERE of its own. `WHERE true` / `WHERE 1=1` is no WHERE. Only a WHERE at the
 * verb's own parenthesis level counts (review finding 5): `UPDATE t SET x = (SELECT … WHERE …)` conditions the
 * subquery, not the UPDATE; and a closing parenthesis below that level (the end of a CTE body) ends the statement.
 * Every use of the verb is judged, so a conditioned DELETE in a CTE does not cover an unconditioned one after it.
 */
function unconditioned(statement: string, verb: RegExp): boolean {
  for (const m of statement.matchAll(verb)) {
    const after = statement.slice((m.index ?? 0) + m[0].length);
    let depth = 0;
    let quote: string | null = null;
    let conditioned = false;
    for (let i = 0; i < after.length; i += 1) {
      const ch = after[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === '\'' || ch === '"') { quote = ch; continue; }
      if (ch === '(') { depth += 1; continue; }
      if (ch === ')') { depth -= 1; if (depth < 0) break; continue; }
      if (depth === 0 && (ch === 'W' || ch === 'w') && /^WHERE\b/i.test(after.slice(i, i + 6)) && (i === 0 || !/[A-Za-z0-9_$]/.test(after[i - 1]))) {
        conditioned = !NO_CONDITION.test(after.slice(i + 5));
        break;
      }
    }
    if (!conditioned) return true;
  }
  return false;
}

/** Code with comments and quoted text removed, and the quoted texts themselves (each scanned again as SQL). */
function lex(text: string): { code: string; nested: string[] } {
  let code = '';
  const nested: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      nested.push(text.slice(i + 2, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end;
      code += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      nested.push(text.slice(i + 2, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end + 2;
      code += ' ';
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      let j = i + 1;
      let body = '';
      while (j < text.length) {
        if (text[j] === ch && text[j + 1] === ch) { body += ch; j += 2; continue; }
        if (text[j] === '\\' && ch !== '\'' && j + 1 < text.length) { body += text[j + 1]; j += 2; continue; }
        if (text[j] === ch) break;
        body += text[j];
        j += 1;
      }
      nested.push(body);
      code += ` ${ch}${ch} `;
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(text.slice(i, i + 64));
      if (tag) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        nested.push(text.slice(i + tag[0].length, end < 0 ? text.length : end));
        code += ' $$ ';
        i = end < 0 ? text.length : end + tag[0].length;
        continue;
      }
    }
    code += ch;
    i += 1;
  }
  return { code, nested };
}

function scanText(text: string, depth: number): string | null {
  const statements = (body: string) => body.split(/;/);
  const lexed = lex(text);
  for (const view of [lexed.code, text]) {
    for (const statement of statements(view)) {
      for (const check of STATEMENT_CHECKS) if (check.test(statement)) return check.name;
    }
  }
  if (depth >= MAX_DEPTH) return null;
  for (const inner of lexed.nested) {
    if (!inner.trim()) continue;
    const found = scanText(inner, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The first irreversible SQL statement kind in a text (a `-c` value, a heredoc, a file body), or null. */
export function irreversibleSqlIn(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  // Too long to scan is held as if it held the worst (fail closed).
  if (text.length > MAX_SCAN_CHARS) return 'SQL text too long to check';
  return scanText(text, 0);
}

const base = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const VERSION_ONLY = (args: readonly string[]) => args.length > 0 && args.every((a) => ['--version', '-v', '-V', 'version', '--help', '-h', 'help'].includes(a));
const MIGRATION_NAME = /migrat/i;
/** A database script by name: `db:reset`, `db-push.sh`, `db_seed.py`, `db.js`. */
const DB_SCRIPT_NAME = /^(?:db|database)(?:[-_:.]|$)/i;
/** A folder that holds database scripts: a program inside it is treated as one. */
const DB_DIRS: ReadonlySet<string> = new Set(['db', 'database']);
const TEST_FILE = /\.(spec|test)\.[A-Za-z0-9]+$/;
const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]sx?|py|rb|sh|bash|php|pl)$/i;
const stem = (name: string): string => name.replace(SCRIPT_EXTENSION, '');
const segmentsOf = (path: string): string[] => path.split('/').filter((s) => s !== '' && s !== '.' && s !== '..');

/**
 * Review finding 3: a program named by a path (`./node_modules/.bin/prisma`, `node_modules/prisma/build/index.js`,
 * `migrations/001_init.js`, `db/run.js`, `./scripts/db-reset.sh`). Its own name is tested against the migration
 * tools, a package under node_modules is tested by its package name, and EVERY path segment (not only the basename)
 * against the migration and database-script names. A test file (`*.spec.*`, `*.test.*`) is not one.
 */
function scriptReason(path: string): string | null {
  if (TEST_FILE.test(path)) return null;
  const segments = segmentsOf(path);
  const last = segments[segments.length - 1];
  if (last === undefined) return null;
  if (MIGRATION_TOOLS.has(stem(last))) return `${path} is a schema-migration tool`;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i] !== 'node_modules') continue;
    const pkg = segments[i + 1]?.startsWith('@') ? segments[i + 2] : segments[i + 1];
    if (pkg !== undefined && MIGRATION_TOOLS.has(pkg)) return `${path} is a schema-migration tool's own code`;
  }
  if (segments.some((s) => MIGRATION_NAME.test(s))) return `${path} runs a migration script`;
  if (DB_SCRIPT_NAME.test(last) || segments.slice(0, -1).some((s) => DB_DIRS.has(s.toLowerCase()))) return `${path} runs a database script`;
  return null;
}

/** A package script or bin name that runs a migration or a database script. */
const migrationScriptName = (name: string): boolean => !TEST_FILE.test(name) && (MIGRATION_NAME.test(name) || DB_SCRIPT_NAME.test(base(name)));

/** Django's commands that change the database (`manage.py migrate`, `django-admin flush`, `python -m django migrate`). */
const DJANGO_DB_COMMANDS: ReadonlySet<string> = new Set(['migrate', 'flush', 'reset_db', 'dbshell', 'sqlflush', 'loaddata']);
function djangoReason(args: readonly string[]): string | null {
  const command = args.find((a) => DJANGO_DB_COMMANDS.has(a));
  return command ? `django ${command} changes the database` : null;
}

/** Package managers, and the options of theirs that take a separate value (`--filter api`, `-C dir`). */
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(['npx', 'bunx', 'pnpx']);
const PM_VALUE_OPTIONS: ReadonlySet<string> = new Set(['--filter', '-F', '--workspace', '-w', '--prefix', '-C', '--dir', '--cwd',
  '--reporter', '--loglevel', '--config', '--userconfig', '--registry', '--cache', '--shell', '--script-shell', '--package', '-p', '--top-level-dir']);
/** Words that only say how to run what comes next (`npm run`, `yarn workspaces foreach run`, `pnpm exec`). */
const PM_RUN_WORDS: ReadonlySet<string> = new Set(['run', 'run-script', 'exec', 'x', 'workspaces', 'foreach', 'recursive']);
/** Subcommands that run no project script and no tool named after them (a read, an install, the tests). */
const PM_NOT_A_SCRIPT: ReadonlySet<string> = new Set(['test', 't', 'tst', 'ls', 'list', 'll', 'la', 'why', 'explain', 'help', 'install', 'i',
  'in', 'ci', 'add', 'remove', 'rm', 'uninstall', 'un', 'r', 'update', 'up', 'upgrade', 'outdated', 'audit', 'view', 'info', 'show',
  'search', 'publish', 'pack', 'login', 'logout', 'whoami', 'init', 'create', 'config', 'cache', 'version', 'link', 'unlink', 'prune',
  'dedupe', 'fund', 'doctor', 'root', 'bin', 'prefix', 'licenses', 'store', 'import', 'rebuild', 'dlx', 'set', 'get']);

/**
 * Review finding 1: `npm run --silent migrate`, `pnpm --filter api migrate`. The script (or bin) is the first
 * positional after the package manager's options and run words; then its name is tested, and a tool or interpreter
 * named there is followed. Fail closed for an option this list does not know takes a value: every other word before
 * `--` (option values too) is also tested by name, so a script name cannot hide behind one.
 */
function packageReason(manager: string, args: readonly string[], depth: number): string | null {
  const end = args.indexOf('--');
  const head = end < 0 ? args : args.slice(0, end);
  const positionals: number[] = [];
  const words: number[] = [];
  for (let i = 0; i < head.length; i += 1) {
    const arg = head[i];
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && PM_VALUE_OPTIONS.has(arg) && i + 1 < head.length) { words.push(i + 1); i += 1; }
      continue;
    }
    positionals.push(i);
    words.push(i);
  }
  let k = 0;
  while (k < positionals.length) {
    const word = head[positionals[k]];
    if (word === 'workspace' && manager === 'yarn') { k += 2; continue; }
    if (PM_RUN_WORDS.has(word)) { k += 1; continue; }
    break;
  }
  if (k === 0 && positionals.length > 0 && PM_NOT_A_SCRIPT.has(head[positionals[0]])) return null;
  const at = positionals[k];
  if (at !== undefined) {
    const target = head[at];
    const found = programReason(target, args.slice(at + 1), depth + 1);
    if (found) return `${manager} ${target}: ${found}`;
    if (migrationScriptName(target)) return `${manager} run ${target} runs a database migration`;
  }
  for (const i of words) {
    if (i === at) continue;
    if (migrationScriptName(head[i]) || MIGRATION_TOOLS.has(base(head[i]))) return `${manager} ${head[i]} may run a database migration`;
  }
  return null;
}

/** Interpreter options that take a separate value, so the value is not read as the script. */
const INTERPRETER_VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--env-file-if-exists',
    '--input-type', '--title', '--inspect-port', '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--watch-path',
    '--disable-warning', '--unhandled-rejections', '--stack-size', '--max-old-space-size', '--icu-data-dir', '--openssl-config']),
  python: new Set(['-W', '-X', '-Q']),
  ruby: new Set(['-r', '-I', '-C', '-E', '-x']),
  perl: new Set(['-I', '-M', '-m', '-x']),
  php: new Set(['-c', '-d', '-z']),
  deno: new Set(['--import-map', '--config', '-c', '--allow-read', '--allow-write', '--allow-env', '--allow-net', '--allow-run', '--lock', '--cert', '--location']),
};
/** Options whose value is code to run inline: the argv scan in irreversibleCommandReason reads that code as text. */
const INLINE_CODE: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['-e', '-p', '--eval', '--print', '-pe']),
  python: new Set(['-c']),
  ruby: new Set(['-e']),
  perl: new Set(['-e', '-E']),
  php: new Set(['-r']),
};

/** Review finding 3: `node [options] <script>`, `python -m <module>`, `deno run [options] <script>`, `tsx <script>`. */
function interpreterReason(interpreter: string, args: readonly string[], depth: number): string | null {
  const family = interpreter.startsWith('python') ? 'python' : interpreter === 'bun' || interpreter === 'tsx' || interpreter === 'ts-node' ? 'node' : interpreter;
  const values = INTERPRETER_VALUE_OPTIONS[family] ?? new Set<string>();
  let i = 0;
  if (family === 'deno' && (args[0] === 'run' || args[0] === 'task')) {
    if (args[0] === 'task') return args[1] !== undefined && migrationScriptName(args[1]) ? `deno task ${args[1]} runs a database migration` : null;
    i = 1;
  }
  let unknownBefore = false;
  for (; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') { i += 1; break; }
    if (family === 'python' && arg === '-m') {
      const module = args[i + 1];
      if (module === undefined) return null;
      if (module === 'django') return djangoReason(args.slice(i + 2));
      return programReason(module, args.slice(i + 2), depth + 1);
    }
    if (family === 'python' && /^-m./.test(arg)) return programReason(arg.slice(2), args.slice(i + 1), depth + 1);
    if (!arg.startsWith('-')) break;
    if (INLINE_CODE[family]?.has(arg)) return null;
    if (!arg.includes('=') && values.has(arg)) { i += 1; continue; }
    unknownBefore = !arg.includes('=') && arg.startsWith('--');
  }
  const script = args[i];
  if (script === undefined || script === '-') return null;
  const found = scriptOrProgram(script, args.slice(i + 1), depth);
  if (found) return `${interpreter} ${found}`;
  // An option this list does not know may have taken a value: then the script is the next word. Test that one too.
  const next = args[i + 1];
  if (unknownBefore && next !== undefined && !next.startsWith('-')) {
    const second = scriptOrProgram(next, args.slice(i + 2), depth);
    if (second) return `${interpreter} ${second}`;
  }
  return null;
}

function scriptOrProgram(script: string, rest: readonly string[], depth: number): string | null {
  const name = base(script);
  if (name === 'manage.py' || name === 'django-admin' || name === 'django-admin.py') return djangoReason(rest);
  if (MIGRATION_TOOLS.has(stem(name)) && VERSION_ONLY(rest)) return null;
  return scriptReason(script) ?? (script.includes('/') ? null : programReason(script, rest, depth + 1));
}

/** Review finding 3: `cargo sqlx migrate run`, `cargo run --bin migrate`, `cargo run -p migration`. */
function cargoReason(args: readonly string[]): string | null {
  const end = args.indexOf('--');
  const head = end < 0 ? args : args.slice(0, end);
  const sub = head.find((a) => !a.startsWith('-') && !a.startsWith('+'));
  if (sub === undefined) return null;
  if (MIGRATION_TOOLS.has(sub) && !VERSION_ONLY(head.slice(head.indexOf(sub) + 1))) return `cargo ${sub} is a schema-migration tool`;
  if (sub !== 'run' && sub !== 'r') return null;
  for (let i = head.indexOf(sub) + 1; i < head.length; i += 1) {
    const m = /^(--bin|--package|-p|--example)(?:=(.*))?$/.exec(head[i]);
    if (!m) continue;
    const target = m[2] ?? head[i + 1];
    if (target !== undefined && (migrationScriptName(target) || MIGRATION_TOOLS.has(target))) return `cargo run ${target} runs a database migration`;
  }
  return null;
}

/**
 * Programs that run another program named in their argv (`env`, `timeout`, `sudo`, `npx`, `docker exec`, a shell):
 * every word that names a program this file follows is followed, the way a SQL client named anywhere counts.
 */
const PASS_THROUGH: ReadonlySet<string> = new Set([...TEXT_RUNNERS].filter((t) => !INTERPRETERS.has(t)).concat([...PACKAGE_RUNNERS, 'time', 'command', 'chronic', 'dotenv']));
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish', 'busybox', 'eval', 'exec', 'su', 'ssh', 'watch', 'script']);
const FOLLOWED = (word: string): boolean => {
  const name = base(word);
  return MIGRATION_TOOLS.has(name) || PACKAGE_MANAGERS.has(name) || PACKAGE_RUNNERS.has(name) || INTERPRETERS.has(name) || name === 'cargo'
    || name === 'manage.py' || name === 'django-admin' || (word.includes('/') && scriptReason(word) !== null);
};

function passThroughReason(args: readonly string[], depth: number, shell: boolean): string | null {
  const scan = (words: readonly string[]): string | null => {
    for (let i = 0; i < words.length; i += 1) {
      if (!FOLLOWED(words[i])) continue;
      const found = programReason(words[i], words.slice(i + 1), depth + 1);
      if (found) return found;
    }
    return null;
  };
  const direct = scan(args);
  if (direct || !shell) return direct;
  // A shell's -c text: split into words on blanks and shell operators, then followed the same way.
  for (const arg of args) {
    if (!/\s/.test(arg)) continue;
    const found = scan(arg.slice(0, MAX_SCAN_CHARS).split(/[\s;&|()<>`'"]+/).filter(Boolean));
    if (found) return found;
  }
  return null;
}

/** Why the program this argv runs (followed through launchers) changes a database schema or data, or null. */
function programReason(command: string, args: readonly string[], depth: number): string | null {
  // Fail closed: launchers nested deeper than this are held as if the innermost one were a migration.
  if (depth > MAX_DEPTH) return 'wrapped too deeply to check';
  const name = base(command);
  if (command.includes('/')) {
    if (MIGRATION_TOOLS.has(stem(name)) && VERSION_ONLY(args)) return null;
    const found = scriptReason(command);
    if (found) return found;
  }
  if (MIGRATION_TOOLS.has(name)) return VERSION_ONLY(args) ? null : `${name} is a schema-migration tool`;
  if (name === 'manage.py' || name === 'django-admin' || name === 'django-admin.py') return djangoReason(args);
  if (PACKAGE_MANAGERS.has(name)) return packageReason(name, args, depth);
  if (INTERPRETERS.has(name) || name === 'tsx' || name === 'ts-node') return interpreterReason(name, args, depth);
  if (name === 'cargo') return cargoReason(args);
  if (PASS_THROUGH.has(name)) return passThroughReason(args, depth, SHELLS.has(name));
  return null;
}

/**
 * For a SQL client, the value attached to a short option (`-cDROP TABLE t`, `-XAtcDROP TABLE t`, `-eDROP DATABASE a`)
 * at every split point of the option letters (review finding 4): `\bDROP` has no word boundary after `c`.
 */
function attachedValues(arg: string): string[] {
  const letters = /^-([A-Za-z]+)/.exec(arg);
  if (!letters || arg.startsWith('--')) return [];
  const out: string[] = [];
  for (let at = 2; at <= Math.min(letters[1].length, 16) + 1 && at < arg.length; at += 1) out.push(arg.slice(at));
  return out;
}

/**
 * Why this argv is irreversible (a statement kind, a SQL file, a migration), or null. Only programs that run SQL or
 * run text are scanned, so `grep -rn "DROP TABLE" .` (a search) stays what it was. The program is followed through
 * launchers (`node <script>`, `python -m`, `yarn <bin>`, `cargo run --bin`, `env`/`timeout`/a shell), and a path is a
 * script whose every segment is tested.
 */
export function irreversibleCommandReason(command: string, args: readonly string[]): string | null {
  const name = base(command);
  const tokens = [name, ...args.map((a) => base(a))];
  const sqlClient = tokens.some((t) => SQL_CLIENTS.has(t));
  const program = programReason(command, args, 0);
  if (program) return program;
  if (!sqlClient && !TEXT_RUNNERS.has(name)) return null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (sqlClient && (arg === '-f' || arg === '--file' || arg.startsWith('--file=') || /^-f.+/.test(arg))) return 'runs a SQL file whose contents a grant cannot see';
    if (/\.sql\b/i.test(arg)) return 'runs a SQL file whose contents a grant cannot see';
    if (!sqlClient && TEXT_RUNNERS.has(name) && !INTERPRETERS.has(name) && MIGRATION_NAME.test(arg)) return 'runs a migration from a shell';
    const found = irreversibleSqlIn(arg);
    if (found) return `${found} in the SQL it runs`;
    if (sqlClient) {
      for (const value of attachedValues(arg)) {
        const attached = irreversibleSqlIn(value);
        if (attached) return `${attached} in the SQL it runs`;
      }
    }
  }
  return null;
}
