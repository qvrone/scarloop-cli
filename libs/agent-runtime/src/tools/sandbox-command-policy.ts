/**
 * TB-1 — which commands the coding agent may run in its sandbox on its own.
 *
 * Doc: evals/lanes/T/5050906bbe/BAR.md. Pure and deterministic: harness code,
 * never the model and never the owner's table, decides the class. `safe` is an
 * allowlist; anything it cannot place is `unclassified`, which is held to the
 * same rule as `destructive` and `network` (a command rule or an approval).
 * The container is still the boundary (no network, caps); this decides what
 * needs a person or a rule before it is even tried.
 */

import { irreversibleCommandReason } from './sql-irreversible.js';

export { irreversibleCommandReason, irreversibleSqlIn, SQL_CLIENTS } from './sql-irreversible.js';

export const SANDBOX_EXEC_TOOL_NAME = 'sandbox.exec';
/** The gate-decided sibling of `sandbox.exec`: no approval, but a non-safe argv needs a command rule. */
export const SANDBOX_EXEC_BY_RULE_TOOL_NAME = 'sandbox.exec_by_rule';
/**
 * The approval path for a command no rule names: `high_risk`, so the gateway
 * asks a person for this exact call; governed by the same table, because the
 * live gateway refuses any acting tool that names none (POLICY_UNGOVERNED).
 */
export const SANDBOX_EXEC_BY_APPROVAL_TOOL_NAME = 'sandbox.exec_by_approval';
/** The ZEN table that governs `sandbox.exec_by_rule`. */
export const SANDBOX_COMMANDS_TABLE = 'sandbox_commands';

/**
 * `irreversible` (DROP, TRUNCATE, ALTER … DROP, DELETE/UPDATE without WHERE, GRANT/REVOKE, a SQL file or a migration
 * run) always goes to a person: no command rule and no remembered grant ever matches it.
 */
export type SandboxCommandClass = 'safe' | 'destructive' | 'network' | 'unclassified' | 'irreversible';

/** A server-owned rule that lets ONE exact argv run without an approval. Never from the model. */
export interface SandboxCommandRule {
  id: string;
  command: string;
  args: readonly string[];
}

/** Classes a command rule (or a remembered grant) may never cover. */
export const NEVER_BY_RULE: ReadonlySet<SandboxCommandClass> = new Set<SandboxCommandClass>(['irreversible']);

export interface SandboxArgv {
  command: string;
  args?: readonly string[];
}

export interface SandboxCommandClassification {
  commandClass: SandboxCommandClass;
  reason: string;
}

/** Programs that run another program or a script given inline: the argv says nothing about the effect. */
const WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish', 'env', 'xargs', 'sudo', 'su', 'doas',
  'nohup', 'timeout', 'nice', 'exec', 'eval', 'watch', 'script', 'busybox', 'perl', 'ruby', 'awk', 'gawk', 'make']);
const NETWORK = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'rsync',
  'ping', 'dig', 'nslookup', 'host', 'npx', 'socat']);
const DESTRUCTIVE = new Set(['rm', 'rmdir', 'shred', 'dd', 'mkfs', 'truncate', 'chmod', 'chown', 'chgrp', 'mv', 'cp',
  'ln', 'unlink', 'tee', 'touch', 'kill', 'pkill', 'killall', 'install', 'patch']);
/**
 * `safe` is an OPTION allowlist per program (attempt 2, VERDICT-1 F1): a
 * read-only program is only read-only for the options listed here. An option
 * not listed, a long-option abbreviation, `--x=v` for a flag, a short bundle
 * with an unlisted letter, or too many positionals makes the argv
 * `unclassified`. Programs with a script language, an exec option or an
 * output-file option that cannot be listed safely (`sed`, `rg`, `xxd`, `jq`,
 * `tree`, …) are not here at all.
 */
export interface OptionSpec {
  /** Exact tokens that take no value: '-n', '--stat'. */
  flags?: readonly string[];
  /** Options that take a value: the next arg, '--x=v', or attached '-xV'. */
  values?: readonly string[];
  /**
   * Options whose value is OPTIONAL in the real program (`git log --pretty`):
   * only '--x=v' or attached '-Xv' are accepted, never a separate value, since
   * the program would read the next token as an option (attempt 4, VERDICT-3 F6).
   */
  attached?: readonly string[];
  /** '-abc' when every letter is a listed short flag; a value letter may end it with its value attached. */
  bundle?: boolean;
  /** '-5' (a bare count). */
  numeric?: boolean;
  /** '--' makes every later arg positional. */
  endOfOptions?: boolean;
  maxPositionals?: number;
  /**
   * The first positional is the program's script (`node app.js`): options
   * BEFORE it are checked, it and every later arg belong to the script and are
   * not (attempt 3, VERDICT-2 F5). The script may not be '-' (stdin).
   */
  script?: boolean;
  /** Options whose value names what runs (`python -m pytest`): exact token, a listed value, then the rest is its argv. */
  scriptOptions?: Readonly<Record<string, readonly string[]>>;
}

/** True when every argument is a listed option, a value of one, or an allowed positional. */
export function argsWithin(spec: OptionSpec, args: readonly string[]): boolean {
  const flags = new Set(spec.flags ?? []);
  const values = new Set(spec.values ?? []);
  const attached = new Set(spec.attached ?? []);
  // A separate value must not look like an option: a program whose value is
  // optional would read it as one (attempt 4, VERDICT-3 F6).
  const separateValue = (at: number) => at + 1 < args.length && !args[at + 1].startsWith('-');
  let positionals = 0;
  let afterEnd = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterEnd || arg === '-' || !arg.startsWith('-')) {
      if (spec.script && !afterEnd) return arg !== '-';
      positionals += 1;
      continue;
    }
    if (arg === '--') {
      if (!spec.endOfOptions) return false;
      afterEnd = true;
      continue;
    }
    const choices = spec.scriptOptions && Object.prototype.hasOwnProperty.call(spec.scriptOptions, arg) ? spec.scriptOptions[arg] : undefined;
    if (choices) return i + 1 < args.length && choices.includes(args[i + 1]);
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq < 0 ? arg : arg.slice(0, eq);
      if (eq >= 0) { if (!values.has(name) && !attached.has(name)) return false; continue; }
      if (flags.has(name)) continue;
      if (values.has(name)) { if (!separateValue(i)) return false; i += 1; continue; }
      return false;
    }
    if (flags.has(arg)) continue;
    if (values.has(arg)) { if (!separateValue(i)) return false; i += 1; continue; }
    if (spec.numeric && /^-\d+$/.test(arg)) continue;
    // A short bundle or an attached value: '-in', '-n5', '-'.
    let ok = false;
    for (let at = 1; at < arg.length; at += 1) {
      const letter = `-${arg[at]}`;
      if (values.has(letter) && (at === 1 || spec.bundle)) { ok = true; break; }
      if (attached.has(letter) && at === 1 && arg.length > 2) { ok = true; break; }
      if (flags.has(letter) && spec.bundle) { ok = at === arg.length - 1; continue; }
      ok = false;
      break;
    }
    if (!ok) return false;
  }
  return spec.maxPositionals === undefined || positionals <= spec.maxPositionals;
}

const SAFE_PROGRAMS: Readonly<Record<string, OptionSpec>> = {
  ls: { flags: ['-l', '-a', '-A', '-h', '-R', '-1', '-d', '-t', '-r', '-S', '-F', '--all'], bundle: true, endOfOptions: true },
  cat: { flags: ['-n', '-A', '-b', '-E', '-s', '-T', '-v'], bundle: true, endOfOptions: true },
  head: { flags: ['-q', '-v'], values: ['-n', '-c', '--lines', '--bytes'], numeric: true, endOfOptions: true },
  tail: { flags: ['-q', '-v'], values: ['-n', '-c', '--lines', '--bytes'], numeric: true, endOfOptions: true },
  wc: { flags: ['-l', '-w', '-c', '-m', '-L'], bundle: true, endOfOptions: true },
  grep: {
    flags: ['-r', '-R', '-n', '-i', '-l', '-L', '-c', '-v', '-w', '-x', '-E', '-F', '-H', '-h', '-s', '-q', '-o', '-I',
      '--recursive', '--line-number', '--ignore-case', '--files-with-matches', '--files-without-match', '--count',
      '--invert-match', '--word-regexp', '--fixed-strings', '--extended-regexp'],
    values: ['-e', '-m', '-A', '-B', '-C', '--include', '--exclude', '--exclude-dir', '--max-count'],
    bundle: true, endOfOptions: true,
  },
  pwd: { maxPositionals: 0 },
  echo: { flags: ['-n', '-e', '-E'] },
  diff: { flags: ['-u', '-r', '-q', '-N', '-w', '-b', '-B', '-i', '-a', '--brief', '--recursive'], values: ['-U', '--unified'], bundle: true, endOfOptions: true, maxPositionals: 2 },
  cmp: { flags: ['-l', '-s', '-b'], bundle: true, endOfOptions: true, maxPositionals: 2 },
  stat: { flags: ['-L'], values: ['-c', '--format'], endOfOptions: true },
  du: { flags: ['-s', '-h', '-a', '-c'], values: ['-d', '--max-depth'], bundle: true, endOfOptions: true },
  which: { flags: ['-a'] },
  true: { maxPositionals: 0 },
  false: { maxPositionals: 0 },
  basename: { endOfOptions: true },
  dirname: { endOfOptions: true },
  realpath: { flags: ['-e', '-m', '-s'], endOfOptions: true },
  sha256sum: { flags: ['-c', '-b', '-t', '--check', '--quiet', '--status'], endOfOptions: true },
  md5sum: { flags: ['-c', '-b', '-t', '--check', '--quiet', '--status'], endOfOptions: true },
  cut: { flags: ['-s'], values: ['-d', '-f', '-c', '-b'], endOfOptions: true },
  sort: { flags: ['-n', '-r', '-u', '-f', '-V', '-h', '-b'], values: ['-k', '-t'], bundle: true, endOfOptions: true },
  uniq: { flags: ['-c', '-d', '-u', '-i'], bundle: true, maxPositionals: 1 },
};

/** git subcommands that only read, each with its own option allowlist. Global options before it are never safe. */
const GIT_LOG_FLAGS = ['--stat', '--name-only', '--name-status', '--oneline', '-p', '--patch', '--no-patch', '-s', '--numstat',
  '--shortstat', '--summary', '--no-color', '--graph', '--all', '--decorate', '--no-decorate', '--reverse', '--first-parent',
  '--no-merges', '--merges', '--abbrev-commit', '--raw', '--no-ext-diff', '--no-textconv', '-w', '--ignore-all-space'];
const GIT_LOG_VALUES = ['-n', '--max-count', '--since', '--until', '--author', '--grep', '--diff-filter'];
/** git's optional-value options: `--pretty=<fmt>`, `--format=<fmt>`, `--unified=<n>`, `-U<n>` only (VERDICT-3 F6). */
const GIT_LOG_ATTACHED = ['--pretty', '--format', '--unified', '-U'];
const GIT_SAFE: Readonly<Record<string, OptionSpec>> = {
  status: { flags: ['-s', '--short', '--porcelain', '-b', '--branch', '-z', '--ignored'], attached: ['--untracked-files'], bundle: true, endOfOptions: true },
  diff: { flags: [...GIT_LOG_FLAGS, '--cached', '--staged', '--exit-code', '--quiet'], values: GIT_LOG_VALUES, attached: GIT_LOG_ATTACHED, endOfOptions: true },
  log: { flags: GIT_LOG_FLAGS, values: GIT_LOG_VALUES, attached: GIT_LOG_ATTACHED, numeric: true, endOfOptions: true },
  show: { flags: GIT_LOG_FLAGS, values: GIT_LOG_VALUES, attached: GIT_LOG_ATTACHED, endOfOptions: true },
  'ls-files': { flags: ['-c', '-m', '-o', '-d', '-s', '-z', '--cached', '--modified', '--others', '--deleted', '--stage', '--exclude-standard', '--full-name'], bundle: true, endOfOptions: true },
  grep: {
    flags: ['-n', '-i', '-l', '-L', '-c', '-v', '-w', '-E', '-F', '-h', '-H', '-I', '-q', '--cached', '--untracked', '--no-index',
      '--line-number', '--ignore-case', '--files-with-matches', '--count', '--word-regexp', '--fixed-strings', '--extended-regexp', '--full-name'],
    values: ['-e', '-A', '-B', '-C', '-m', '--max-depth', '--max-count'],
    bundle: true, endOfOptions: true,
  },
  blame: { flags: ['-w', '-s', '-l', '--porcelain'], values: ['-L'], endOfOptions: true },
  'rev-parse': { flags: ['--show-toplevel', '--abbrev-ref', '--short', '--verify', '--git-dir', '--is-inside-work-tree', '--show-prefix'], endOfOptions: true },
  'ls-tree': { flags: ['-r', '-t', '-d', '-l', '-z', '--name-only', '--full-tree'], bundle: true, endOfOptions: true },
  'rev-list': { flags: ['--count', '--all', '--reverse', '--first-parent', '--no-merges'], values: ['-n', '--max-count'], endOfOptions: true },
  'cat-file': { flags: ['-p', '-t', '-s', '-e'] },
  '--version': { maxPositionals: 0 },
  version: { maxPositionals: 0 },
};
const GIT_NETWORK = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote', 'remote', 'submodule', 'archive', 'request-pull', 'send-email']);
const GIT_DESTRUCTIVE = new Set(['reset', 'clean', 'checkout', 'switch', 'restore', 'rm', 'mv', 'commit', 'add', 'stash',
  'rebase', 'merge', 'cherry-pick', 'revert', 'am', 'apply', 'update-index', 'update-ref', 'gc', 'prune', 'filter-branch',
  'config', 'tag', 'worktree', 'notes', 'replace', 'init', 'reflog', 'symbolic-ref', 'repack', 'branch']);
const GIT_BRANCH_LIST: OptionSpec = { flags: ['-a', '--all', '-l', '--list', '-v', '-vv', '--verbose', '-r', '--remotes', '--show-current'], maxPositionals: 0 };

/** find: paths, then only these primaries (no -exec/-delete/-fprint*). */
const FIND_SPEC: OptionSpec = {
  flags: ['-print', '-print0', '-not', '!', '-o', '-a', '(', ')', '-and', '-or', '-empty', '-L', '-P', '-H', '-prune', '-depth'],
  values: ['-name', '-iname', '-path', '-ipath', '-type', '-maxdepth', '-mindepth', '-newer', '-size', '-mtime', '-regex', '-wholename'],
};
const FIND_WRITES = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

/**
 * Interpreters and package scripts (attempt 3, VERDICT-2 F5): an option
 * allowlist before the script, never a denylist of the inline-code flags we
 * happen to know. `node -pe`, `--import data:`, `-r`, `--env-file`, `-` and
 * `python -Ic` are all simply not listed.
 */
const NODE_SPEC: OptionSpec = {
  flags: ['--test', '--enable-source-maps', '--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-uncaught',
    '--throw-deprecation', '--version', '-v'],
  script: true,
};
const PYTHON_SPEC: OptionSpec = {
  flags: ['-B', '-u', '-I', '-E', '-s', '-q', '-V', '--version'],
  bundle: true,
  script: true,
  scriptOptions: { '-m': ['pytest', 'unittest'] },
};
/** npm-like subcommands; options after the subcommand are npm's own until '--', after which args go to the project's script. */
const NPM_SCRIPT: OptionSpec = { flags: ['--silent', '-s', '--if-present'], endOfOptions: true };
const NPM_SAFE: Readonly<Record<string, OptionSpec>> = {
  test: NPM_SCRIPT, t: NPM_SCRIPT, tst: NPM_SCRIPT, run: NPM_SCRIPT, 'run-script': NPM_SCRIPT,
  ls: { flags: ['--all', '-a', '--json', '--long', '-l', '--parseable', '-p'], values: ['--depth'], endOfOptions: true },
  list: { flags: ['--all', '-a', '--json', '--long', '-l', '--parseable', '-p'], values: ['--depth'], endOfOptions: true },
  explain: { flags: ['--json'], endOfOptions: true },
  why: { flags: ['--json'], endOfOptions: true },
  help: { endOfOptions: true },
  '-v': { maxPositionals: 0 },
  '--version': { maxPositionals: 0 },
};
const PIP_SAFE: Readonly<Record<string, OptionSpec>> = {
  list: { maxPositionals: 0 },
  freeze: { maxPositionals: 0 },
  show: { endOfOptions: true },
  '--version': { maxPositionals: 0 },
};
const NPM_LIKE = new Set(['npm', 'pnpm', 'yarn']);
const NPM_NETWORK = new Set(['install', 'i', 'in', 'ci', 'add', 'update', 'up', 'upgrade', 'publish', 'fetch', 'audit',
  'outdated', 'view', 'info', 'show', 'search', 'login', 'adduser', 'exec', 'x', 'dlx', 'create', 'init', 'unpublish',
  'deprecate', 'dist-tag', 'owner', 'access', 'token', 'ping', 'doctor']);

/**
 * Every spec a `safe` verdict can come from: a command's own spec, or its
 * spec per subcommand. `classifySandboxCommand` reaches `safe` only through
 * `argsWithin` on one of these (or a bare `git`/`npm` with no arguments, which
 * prints help); the class test iterates this table, so a program cannot be
 * safe without being tested.
 */
export type SafeCommandSpec = { spec: OptionSpec } | { subcommands: Readonly<Record<string, OptionSpec>> };
export const SAFE_COMMAND_SPECS: Readonly<Record<string, SafeCommandSpec>> = {
  ...Object.fromEntries(Object.entries(SAFE_PROGRAMS).map(([command, spec]) => [command, { spec }])),
  find: { spec: FIND_SPEC },
  node: { spec: NODE_SPEC },
  python: { spec: PYTHON_SPEC },
  python3: { spec: PYTHON_SPEC },
  git: { subcommands: { ...GIT_SAFE, branch: GIT_BRANCH_LIST } },
  npm: { subcommands: NPM_SAFE },
  pnpm: { subcommands: NPM_SAFE },
  yarn: { subcommands: NPM_SAFE },
  pip: { subcommands: PIP_SAFE },
  pip3: { subcommands: PIP_SAFE },
};

const classified = (commandClass: SandboxCommandClass, reason: string): SandboxCommandClassification => ({ commandClass, reason });

function classifyGit(args: readonly string[]): SandboxCommandClassification {
  const sub = args[0];
  if (sub === undefined) return classified('safe', 'git with no subcommand prints help');
  // Any global option before the subcommand (`-c core.sshCommand=…`, `-C`, `--exec-path`) can change what runs.
  if (sub.startsWith('-') && sub !== '--version') return classified('unclassified', 'git global options can change what git runs');
  const spec = Object.prototype.hasOwnProperty.call(GIT_SAFE, sub) ? GIT_SAFE[sub] : undefined;
  if (spec) {
    return argsWithin(spec, args.slice(1))
      ? classified('safe', `git ${sub} with listed options only reads the repository`)
      : classified('unclassified', `git ${sub} with an option that is not on its read-only list (it may write a file or run a program)`);
  }
  if (sub === 'branch' && argsWithin(GIT_BRANCH_LIST, args.slice(1))) return classified('safe', 'git branch only lists');
  if (GIT_NETWORK.has(sub)) return classified('network', `git ${sub} talks to a remote`);
  if (GIT_DESTRUCTIVE.has(sub)) return classified('destructive', `git ${sub} changes the repository`);
  return classified('unclassified', `git ${sub} is not a known read-only subcommand`);
}

const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

function classifyNpmLike(command: string, args: readonly string[]): SandboxCommandClassification {
  const sub = args[0];
  if (sub === undefined) return classified('safe', `${command} with no subcommand prints help`);
  const spec = own(NPM_SAFE, sub);
  if (spec) {
    return argsWithin(spec, args.slice(1))
      ? classified('safe', `${command} ${sub} with listed options runs the project's own scripts or only reads`)
      : classified('unclassified', `${command} ${sub} with an option that is not on its list (it may change what runs or where)`);
  }
  if (NPM_NETWORK.has(sub)) return classified('network', `${command} ${sub} reaches the registry`);
  return classified('unclassified', `${command} ${sub} is not a known subcommand`);
}

/**
 * The class of one argv. Only an exact bare command name is classified; a path
 * (`./x`, `/bin/rm`) is `unclassified`. The class is about the ARGV: `node
 * <file>` and `npm test` run project code and are `safe` by design (BAR,
 * attempt 2: "what destructive means").
 */
export function classifySandboxCommand(argv: SandboxArgv): SandboxCommandClassification {
  const found = classifyByArgv(argv);
  // What would run an irreversible statement is `irreversible`, whatever the program's own class. `network` stays
  // `network` (the table denies it outright, which is stricter than an approval).
  if (found.commandClass === 'network' || typeof argv.command !== 'string') return found;
  const why = irreversibleCommandReason(argv.command, (argv.args ?? []).map(String));
  return why ? classified('irreversible', `${why}: a person must approve it every time`) : found;
}

/**
 * The program's own class, BEFORE the irreversible check: what the argv would be if it ran no irreversible statement.
 * Never decides on its own; `classifySandboxCommand` (which adds `irreversible`) does. The CLI uses it only to tell
 * whether an irreversible line would otherwise run, so a person can be asked to approve that one call.
 */
export function classifySandboxCommandShape(argv: SandboxArgv): SandboxCommandClassification {
  return classifyByArgv(argv);
}

function classifyByArgv(argv: SandboxArgv): SandboxCommandClassification {
  const command = argv.command;
  const args = argv.args ?? [];
  if (typeof command !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(command)) {
    return classified('unclassified', 'only a bare command name can be classified');
  }
  if (WRAPPERS.has(command)) return classified('unclassified', `${command} runs a program or script the argv does not name`);
  if (NETWORK.has(command)) return classified('network', `${command} reaches the network`);
  if (DESTRUCTIVE.has(command)) return classified('destructive', `${command} changes or removes files or processes`);
  if (command === 'git') return classifyGit(args);
  if (NPM_LIKE.has(command)) return classifyNpmLike(command, args);
  if (command === 'node') {
    return argsWithin(NODE_SPEC, args)
      ? classified('safe', 'node runs a file in the workspace')
      : classified('unclassified', 'node with an option that is not on its list (inline code, a preload, an import, stdin)');
  }
  if (command === 'python' || command === 'python3') {
    const moduleIndex = args.indexOf('-m');
    if (moduleIndex >= 0 && (args[moduleIndex + 1] === 'pip' || args[moduleIndex + 1] === 'ensurepip')) {
      return classified('network', `${command} -m pip reaches the package index`);
    }
    return argsWithin(PYTHON_SPEC, args)
      ? classified('safe', `${command} runs a file in the workspace or its tests`)
      : classified('unclassified', `${command} with an option or module that is not on its list (inline code, stdin)`);
  }
  if (command === 'pip' || command === 'pip3') {
    const spec = own(PIP_SAFE, args[0] ?? '');
    return spec && argsWithin(spec, args.slice(1))
      ? classified('safe', `${command} ${args[0]} only reads`)
      : classified('network', `${command} reaches the package index`);
  }
  if (command === 'find') {
    if (args.some((arg) => FIND_WRITES.has(arg))) return classified('destructive', 'find with -delete/-exec changes files or runs programs');
    return argsWithin(FIND_SPEC, args)
      ? classified('safe', 'find with listed primaries only lists')
      : classified('unclassified', 'find with a primary that is not on its read-only list');
  }
  if (command === 'sed' && args.some((arg) => arg.startsWith('-i') || arg.startsWith('--in-place'))) {
    return classified('destructive', 'sed -i edits files in place');
  }
  if (command === 'sort' && args.some((arg) => arg === '-o' || arg.startsWith('--output'))) {
    return classified('destructive', 'sort -o writes a file');
  }
  const spec = own(SAFE_PROGRAMS, command);
  if (spec) {
    return argsWithin(spec, args)
      ? classified('safe', `${command} with listed options only reads`)
      : classified('unclassified', `${command} with an option that is not on its read-only list`);
  }
  return classified('unclassified', `${command} is not a known command`);
}

const RULE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** True when the rule is well formed. A malformed rule matches nothing. */
export function isValidCommandRule(rule: unknown): rule is SandboxCommandRule {
  if (!rule || typeof rule !== 'object') return false;
  const { id, command, args } = rule as Record<string, unknown>;
  return typeof id === 'string' && RULE_ID.test(id) && typeof command === 'string' && command.length > 0 && command.length <= 128 &&
    Array.isArray(args) && args.length <= 64 && args.every((arg) => typeof arg === 'string' && !arg.includes('\0'));
}

/**
 * The rule that names exactly this argv: same command, same arguments, same
 * order, same count. Never a prefix: a rule for `rm -rf dist` must not allow
 * `rm -rf dist src`.
 */
export function matchCommandRule(argv: SandboxArgv, rules: readonly SandboxCommandRule[]): SandboxCommandRule | undefined {
  const args = argv.args ?? [];
  // The floor under every caller (the runner, sandbox.exec_by_rule, the table facts): an irreversible argv is never
  // matched, so a rule or a remembered grant that names one exactly still sends it to a person.
  if (NEVER_BY_RULE.has(classifySandboxCommand(argv).commandClass)) return undefined;
  return rules.find((rule) => isValidCommandRule(rule) && rule.command === argv.command &&
    rule.args.length === args.length && rule.args.every((arg, index) => arg === args[index]));
}
