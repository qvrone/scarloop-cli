// The slot values a step procedure's actions are filled with. CODE reads them from the folder (a closed list of
// finders, node fs only), or the PERSON types one with --slot name=value. The model's words are never read here (P5):
// no value in a brief comes from the AI.
//
// One candidate: code fills the slot. Zero or several: the person is asked (P4: the step does not start until they choose).
// A typed value is checked: a name must be an identifier, a path must stay inside the folder, and a command must be one
// code already found (a person may pick a command code found, never type a new one).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

const MIGRATION_DIRS = ['migrations', 'db/migrations', 'src/migrations', 'sql/migrations'];
const TEST_DIRS = ['test', 'tests', '__tests__'];
/** route-task.ts keeps the same pattern for D3.2; a test pins the two equal. */
export const TENANT_END = /(?:workspace_id|tenant_id|org_id|account_id)$/;
const NOT_A_COLUMN = new Set(['constraint', 'primary', 'foreign', 'unique', 'check']);
/** The slots a finder reads from the earlier choices: they are resolved first, whatever the order of the rows. */
const NEEDS = { next_migration: ['migrations_dir'], create_table_names: ['migrations_dir'], table_columns: ['migrations_dir', 'table'], new_test_file: ['table'] };

const IDENT_SLOTS = new Set(['table', 'tenant_column']);
const PATH_SLOTS = new Set(['migrations_dir', 'test_file']);
const COMMAND_SLOTS = new Set(['test_cmd', 'migrate_cmd']);

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const names = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
const valueOf = (chosen, name) => (chosen && typeof chosen[name]?.value === 'string' ? chosen[name].value : null);
/** The `.sql` files directly in a migrations folder, in name order. */
const sqlFiles = (folder, dir) => names(join(folder, dir)).filter((n) => n.endsWith('.sql') && isFile(join(folder, dir, n)));

/** `CREATE TABLE [IF NOT EXISTS] <name> (`: the name as written (quotes and a `public.` prefix removed, lower-cased) and where its body opens. */
const CREATE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[A-Za-z0-9_]+"?(?:\."?[A-Za-z0-9_]+"?)?)\s*\(/gi;
function tablesIn(text) {
  const out = [];
  for (const m of text.matchAll(CREATE)) {
    const name = m[1].replace(/"/g, '').toLowerCase().replace(/^public\./, '');
    out.push({ name, open: m.index + m[0].length });
  }
  return out;
}
/** The text between the body's `(` and its matching `)`. */
function bodyFrom(text, open) {
  let depth = 1;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') { depth -= 1; if (depth === 0) return text.slice(open, i); }
  }
  return text.slice(open);
}
/** The body's items, split at the commas that are not inside parentheses. */
function itemsOf(body) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of body) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** The tables the `.sql` files of a migrations folder create, as [{name, file}]: the first file wins per name, names IDENT-checked. */
export function createTables(folder, migDir) {
  const seen = new Map();
  for (const f of sqlFiles(folder, migDir)) {
    const text = read(join(folder, migDir, f));
    if (text === null) continue;
    for (const t of tablesIn(text)) if (IDENT.test(t.name) && !seen.has(t.name)) seen.set(t.name, { name: t.name, file: `${migDir}/${f}` });
  }
  return [...seen.values()];
}

/** The columns of a table, in declared order, from the FIRST file that creates it: { columns, file }; none -> { columns: [], file: null }. */
export function tableColumns(folder, migDir, table) {
  for (const f of sqlFiles(folder, migDir)) {
    const text = read(join(folder, migDir, f));
    if (text === null) continue;
    const t = tablesIn(text).find((x) => x.name === table);
    if (!t) continue;
    const cols = [];
    for (const item of itemsOf(bodyFrom(text, t.open))) {
      const m = /^\s*([a-z_][a-z0-9_]*)\s+\w/.exec(item.toLowerCase());
      if (!m || NOT_A_COLUMN.has(m[1]) || cols.includes(m[1])) continue;
      cols.push(m[1]);
    }
    return { columns: cols, file: `${migDir}/${f}` };
  }
  return { columns: [], file: null };
}

/** Candidates per finder, each {value, evidence}, read by code from the folder. */
export function slotCandidates(folder, finder, chosen = {}, host = {}) {
  const migDir = valueOf(chosen, 'migrations_dir');
  switch (finder) {
    case 'migrations_dir':
      return MIGRATION_DIRS.filter((d) => isDir(join(folder, d))).map((d) => ({ d, n: sqlFiles(folder, d).length }))
        .filter((x) => x.n > 0).map((x) => ({ value: x.d, evidence: `has ${x.n} .sql file${x.n === 1 ? '' : 's'}` }));
    case 'next_migration': {
      if (!migDir) return [];
      let best = null;
      for (const f of sqlFiles(folder, migDir)) {
        const m = /^(\d+)_/.exec(f);
        if (m && (best === null || Number(m[1]) > best.n)) best = { n: Number(m[1]), width: m[1].length, file: f };
      }
      if (best === null) return [{ value: '001', evidence: `no numbered .sql file in ${migDir} yet` }];
      return [{ value: String(best.n + 1).padStart(best.width, '0'), evidence: `after ${best.file}` }];
    }
    case 'create_table_names': {
      if (!migDir) return [];
      return createTables(folder, migDir).map((t) => ({ value: t.name, evidence: `CREATE TABLE in ${t.file}` }));
    }
    case 'table_columns': {
      const table = valueOf(chosen, 'table');
      if (!migDir || !table) return [];
      const t = tableColumns(folder, migDir, table);
      if (!t.file) return [];
      const ordered = [...t.columns.filter((c) => TENANT_END.test(c)), ...t.columns.filter((c) => !TENANT_END.test(c))];
      return ordered.map((c) => ({ value: c, evidence: `column of ${table} in ${t.file}` }));
    }
    case 'test_cmd':
      return typeof host?.testCmd === 'string' && host.testCmd ? [{ value: host.testCmd, evidence: host.testCmdFrom ?? 'found by code' }] : [];
    case 'migrate_cmd': {
      let migrate;
      try { migrate = JSON.parse(read(join(folder, 'package.json')) ?? 'null')?.scripts?.migrate; } catch { migrate = undefined; }
      return typeof migrate === 'string' && migrate.trim() ? [{ value: 'npm run migrate', evidence: 'package.json scripts.migrate' }] : [];
    }
    case 'new_test_file': {
      const table = valueOf(chosen, 'table');
      const dir = TEST_DIRS.find((d) => isDir(join(folder, d)));
      if (!table || !dir) return [];
      const ext = names(join(folder, dir)).some((n) => n.endsWith('.test.mjs')) ? 'mjs' : 'js';
      return [{ value: `${dir}/tenant-isolation-${table}.test.${ext}`, evidence: 'next to the other tests' }];
    }
    case 'run_written_migration': // the runner fills it from what the run itself wrote
    default:
      return [];
  }
}

/** Why a typed path is refused, or null: relative, no `..`, and inside the folder. */
function pathRefusal(folder, v) {
  if (isAbsolute(v) || v.startsWith('~')) return 'a path must be relative to the folder';
  if (v.split(/[\\/]+/).includes('..')) return 'a path may not contain ..';
  const root = resolve(folder);
  const rel = relative(root, resolve(root, v));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep)[0] === '..') return 'the path must stay inside the folder';
  return null;
}

/** Resolution order: the rows as given, except that a row comes after the slots its finder reads (NEEDS). */
function orderRows(rows) {
  const slotNames = new Set(rows.map((r) => r.name));
  const out = [];
  const left = [...rows];
  while (left.length) {
    const i = left.findIndex((r) => (NEEDS[r.finder] ?? []).every((n) => !slotNames.has(n) || out.some((o) => o.name === n)));
    out.push(...left.splice(i < 0 ? 0 : i, 1)); // a cycle (none in the closed list) keeps the given order
  }
  return out;
}

/**
 * Fill every slot of the procedure. `given`: {name: value} from --slot flags (the person typed them).
 * Returns { slots: SlotMap, ask: [{name, candidates}], refused: [string] }.
 */
export function resolveSlots(folder, slotRows, given = {}, host = {}) {
  const slots = {};
  const ask = [];
  const refused = [];
  const known = new Set(slotRows.map((r) => r.name));
  for (const name of Object.keys(given ?? {})) if (!known.has(name)) refused.push(`${name}: not a slot of this procedure`);
  for (const row of orderRows(slotRows)) {
    const { name, finder } = row;
    const typed = Object.prototype.hasOwnProperty.call(given ?? {}, name) ? given[name] : undefined;
    if (typeof typed === 'string') {
      let why = null;
      if (finder === 'run_written_migration') why = 'filled by code from what the run writes, not typed';
      else if (IDENT_SLOTS.has(name)) { if (!IDENT.test(typed)) why = 'must be a plain name (lower-case letters, digits and _, starting with a letter or _)'; }
      else if (PATH_SLOTS.has(name)) why = pathRefusal(folder, typed);
      else if (COMMAND_SLOTS.has(name)) {
        const found = slotCandidates(folder, finder, slots, host).map((c) => c.value);
        if (!found.includes(typed)) why = found.length ? `a command must be one code found (${found.join(', ')}), never a new one` : 'a command must be one code found, and code found none';
      } else if (name === 'next_migration') { if (!/^\d{1,9}$/.test(typed)) why = 'must be a number'; }
      else why = 'this slot is filled by code only';
      if (why) refused.push(`${name}: ${why}`);
      else slots[name] = { value: typed, from: 'person', evidence: 'you typed it' };
      continue;
    }
    if (finder === 'run_written_migration') continue; // never asked: the runner fills it from the run's own observed writes
    const candidates = slotCandidates(folder, finder, slots, host);
    if (candidates.length === 1) slots[name] = { value: candidates[0].value, from: 'code', evidence: candidates[0].evidence };
    else ask.push({ name, candidates });
  }
  return { slots, ask, refused };
}
