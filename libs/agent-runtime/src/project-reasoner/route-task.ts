/**
 * Route a task's words to the procedure that knows how. Pure: no provider, no network, no file read. The model's
 * turns go through the injected FactWriter; the folder is read by CODE through the injected FolderPort (never from
 * the words or the model). Code checks a step pick against the folder before anything runs (D3); a refused pick gets
 * ONE re-pick (D4); at most 3 model turns in all.
 */
import { emptyProcFacts } from './derive.js';
import { parseStepsReply, requestVocabulary, stepsVocabulary, type FactWriter, type StepsKnowledge, type StepsModel, type StepsParse } from './steps.js';

export const ROUTE_MAX_CALLS = 3;

/** The tenant column pattern (the CLI's step-slots.mjs keeps a copy; a test pins the two equal). */
export const TENANT_END = /(?:workspace_id|tenant_id|org_id|account_id)$/;

/** What code reads from the folder. Every path is relative to the folder. */
export interface FolderPort {
  /** The folders of .sql migrations found (looked in migrations, db/migrations, src/migrations, sql/migrations). */
  migrationsDirs(): string[];
  /** The tables created in dir; `file` is relative to the folder, e.g. 'db/migrations/001_appointments.sql'. */
  tables(dir: string): Array<{ name: string; file: string }>;
  /** The columns of table, as created in dir. */
  columns(dir: string, table: string): string[];
  /** The first .sql file of dir, in name order, with ENABLE ROW LEVEL SECURITY on that table, else null. */
  rlsFile(dir: string, table: string): string | null;
  /** The sandbox runner and Postgres 14 were found. */
  readonly scratchDb: boolean;
}

export interface SlotValue { value: string; from: 'code' | 'person'; evidence: string }
export interface RouteAsk { slot: string; text: string; candidates: Array<{ value: string; evidence: string }> }
export type StepCheck =
  | { ok: true; slots: Record<string, SlotValue> }
  | { ok: false; kind: 'refused'; text: string }
  | ({ ok: false; kind: 'ask' } & RouteAsk)
  | { ok: false; kind: 'plain'; text: string };

export const wordTokens = (words: string): Set<string> => new Set(words.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean));

export type Route =
  | { route: 'step'; proc: string; cls: string; slots: Record<string, SlotValue>; calls: number; model: StepsModel }
  | { route: 'ask'; proc: string; cls: string; ask: RouteAsk; calls: number; model: StepsModel }
  | { route: 'job'; calls: number; model: StepsModel }
  | { route: 'project'; calls: number; model: StepsModel }
  | { route: 'plain'; reason: string; calls: number; model: StepsModel }
  | { route: 'invalid'; refused: string[]; calls: number };

type NoCalls<T> = T extends unknown ? Omit<T, 'calls'> : never;
type Decided = NoCalls<Exclude<Route, { route: 'invalid' }>>;
type Decision = Decided | { refused: string; model: StepsModel };

const W = 'I picked tenant isolation';

function checkIsolation(words: string, folder: FolderPort, given: Readonly<Record<string, string>>): StepCheck {
  // D3.0: the folder of migrations
  const dirs = folder.migrationsDirs();
  let dirSlot: SlotValue;
  if (typeof given.migrations_dir === 'string') {
    if (!dirs.includes(given.migrations_dir)) {
      // the person's typo, not the model's pick: ask, so no model re-pick is spent
      return { ok: false, kind: 'ask', slot: 'migrations_dir', text: `${given.migrations_dir} is not a folder of .sql migrations here; which folder holds the migrations? --slot migrations_dir=<path>`, candidates: dirs.map((d) => ({ value: d, evidence: 'a folder of .sql migrations' })) };
    }
    dirSlot = { value: given.migrations_dir, from: 'person', evidence: 'you typed it' };
  } else if (dirs.length === 0) {
    return { ok: false, kind: 'refused', text: `${W} but this folder has no folder of .sql migrations (looked in migrations, db/migrations, src/migrations, sql/migrations)` };
  } else if (dirs.length > 1) {
    return { ok: false, kind: 'ask', slot: 'migrations_dir', text: 'which folder holds the migrations? --slot migrations_dir=<path>', candidates: dirs.map((d) => ({ value: d, evidence: 'a folder of .sql migrations' })) };
  } else {
    dirSlot = { value: dirs[0]!, from: 'code', evidence: 'the one folder of .sql migrations' };
  }
  const dir = dirSlot.value;

  // D3.1: a typed table decides; else exactly one table of dir is named in the words
  const tables = folder.tables(dir);
  let table: { name: string; file: string };
  let tableSlot: SlotValue;
  if (typeof given.table === 'string') {
    const hit = tables.find((t) => t.name === given.table);
    if (hit === undefined) {
      return { ok: false, kind: 'ask', slot: 'table', text: `${given.table} is not a table created in ${dir}; which table? --slot table=<name>`, candidates: tables.map((t) => ({ value: t.name, evidence: `CREATE TABLE in ${t.file}` })) };
    }
    table = hit;
    tableSlot = { value: hit.name, from: 'person', evidence: `you typed it; CREATE TABLE in ${hit.file}` };
  } else {
    const tokens = wordTokens(words);
    const named: Array<{ name: string; file: string }> = [];
    for (const t of tables) if (tokens.has(t.name) && !named.some((n) => n.name === t.name)) named.push(t);
    if (named.length === 0) return { ok: false, kind: 'refused', text: `${W} but none of the tables in ${dir} is named in your words` };
    if (named.length > 1) return { ok: false, kind: 'refused', text: `${W} but your words name more than one table in ${dir} (${named.map((n) => n.name).join(', ')}); this procedure isolates one table` };
    table = named[0]!;
    tableSlot = { value: table.name, from: 'code', evidence: `named in your words; CREATE TABLE in ${table.file}` };
  }

  // D3.3: the table has no row security yet
  const rls = folder.rlsFile(dir, table.name);
  if (rls !== null) return { ok: false, kind: 'refused', text: `${table.name} already has row security in ${rls}; this procedure adds it, so it does not fit` };

  // D3.4: a scratch database exists
  if (!folder.scratchDb) return { ok: false, kind: 'plain', text: 'tenant isolation needs a scratch database (db.scratch_test), and this computer has none (the sandbox runner or Postgres 14 was not found)' };

  // D3.2: the tenant column
  const cols = folder.columns(dir, table.name);
  const cand = (xs: readonly string[]) => xs.map((c) => ({ value: c, evidence: `column of ${table.name} in ${table.file}` }));
  let tenantSlot: SlotValue;
  if (typeof given.tenant_column === 'string') {
    if (!cols.includes(given.tenant_column)) {
      return { ok: false, kind: 'ask', slot: 'tenant_column', text: `${given.tenant_column} is not a column of ${table.name}; which column holds the tenant? --slot tenant_column=<name>`, candidates: cand(cols) };
    }
    tenantSlot = { value: given.tenant_column, from: 'person', evidence: 'you typed it' };
  } else {
    const tenant = cols.filter((c) => TENANT_END.test(c));
    if (tenant.length !== 1) {
      return { ok: false, kind: 'ask', slot: 'tenant_column', text: `which column of ${table.name} holds the tenant? --slot tenant_column=<name>`, candidates: cand(tenant.length ? tenant : cols) };
    }
    tenantSlot = { value: tenant[0]!, from: 'code', evidence: `the one tenant column of ${table.name} (${table.file})` };
  }

  return {
    ok: true,
    slots: {
      migrations_dir: dirSlot,
      table: tableSlot,
      tenant_column: tenantSlot,
    },
  };
}

const STEP_CHECKS: Readonly<Record<string, (words: string, folder: FolderPort, given: Readonly<Record<string, string>>) => StepCheck>> = { ssp_isolation: checkIsolation };

export function checkStepPick(cls: string, words: string, folder: FolderPort, given: Readonly<Record<string, string>> = {}): StepCheck {
  if (!Object.prototype.hasOwnProperty.call(STEP_CHECKS, cls)) return { ok: false, kind: 'refused', text: `no folder check exists for ${cls}, so it cannot be routed` };
  return STEP_CHECKS[cls]!(words, folder, given);
}

/** EMPTY: the job model with no class (a plain run). A fresh object each time, so no caller can change another's. */
const empty = (): StepsModel => ({ path: 'job', facts: { ...emptyProcFacts(), task_class: null }, ignored: [] });

/** The step procedure (a kind of k.step) with a serves(kind, cls) row, or null. */
function stepProcOf(k: StepsKnowledge, cls: string): string | null {
  for (const file of k.step?.kinds ?? []) {
    for (const r of file.facts) if (r.rel === 'serves' && String(r.args[0]) === file.kind && String(r.args[1]) === cls) return file.kind;
  }
  return null;
}

function decide(p: StepsModel, words: string, k: StepsKnowledge, folder: FolderPort, given: Readonly<Record<string, string>>): Decision {
  if (p.path === 'project') return { route: 'project', model: p };
  if (p.path === 'job') return p.facts.task_class === null ? { route: 'plain', reason: 'no procedure fit: the model chose none', model: p } : { route: 'job', model: p };
  const cls = String(p.facts.task_class);
  const proc = stepProcOf(k, cls);
  if (proc === null) return { refused: `no step procedure serves ${cls}`, model: p };
  const c = checkStepPick(cls, words, folder, given);
  if (c.ok) return { route: 'step', proc, cls, slots: c.slots, model: p };
  if (c.kind === 'ask') return { route: 'ask', proc, cls, ask: { slot: c.slot, text: c.text, candidates: c.candidates }, model: p };
  if (c.kind === 'plain') return { route: 'plain', reason: `no procedure fit: ${c.text}`, model: empty() };
  return { refused: c.text, model: p };
}

const isRefusal = (d: Decision): d is { refused: string; model: StepsModel } => !('route' in d);

type Read = StepsParse & { threw?: boolean };

export async function routeTask(words: string, k: StepsKnowledge, o: { writer: FactWriter | null; folder: FolderPort; given?: Readonly<Record<string, string>> }): Promise<Route> {
  const writer = o.writer;
  if (writer === null) return { route: 'plain', reason: 'no procedure fit: no model is allowed to route this task', calls: 0, model: empty() };
  const given = o.given ?? {};
  const vocabulary = requestVocabulary(stepsVocabulary(k));
  let calls = 0;
  const read = async (repair?: string[]): Promise<Read> => {
    calls += 1;
    let raw: unknown;
    try {
      raw = await writer.write({ words, vocabulary, ...(repair ? { repair } : {}) });
    } catch (e) {
      return { ok: false, refused: [`the writer failed: ${(e as Error).message}`], threw: true };
    }
    return parseStepsReply(raw, k);
  };

  let p = await read();
  if (!p.ok && !p.threw && calls < ROUTE_MAX_CALLS) p = await read(p.refused);
  if (!p.ok) return { route: 'invalid', refused: p.refused, calls };

  let repicked = false;
  for (;;) {
    const d = decide(p, words, k, o.folder, given);
    if (!isRefusal(d)) return { ...d, calls } as Route;
    if (repicked || calls >= ROUTE_MAX_CALLS) return { route: 'plain', reason: `no procedure fit: ${d.refused}`, calls, model: empty() };
    repicked = true;
    let q = await read([d.refused]);
    if (!q.ok && !q.threw && calls < ROUTE_MAX_CALLS) q = await read([d.refused, ...q.refused]);
    if (!q.ok) return { route: 'plain', reason: `no procedure fit: ${d.refused} (the re-pick was refused: ${q.refused.join('; ')})`, calls, model: empty() };
    p = q;
  }
}

/** The words-free path: the same decision with no model (calls 0); a refusal becomes plain, with no re-pick. */
export function routeFacts(model: StepsModel, words: string, k: StepsKnowledge, o: { folder: FolderPort; given?: Readonly<Record<string, string>> }): Route {
  const d = decide(model, words, k, o.folder, o.given ?? {});
  if (isRefusal(d)) return { route: 'plain', reason: `no procedure fit: ${d.refused}`, calls: 0, model: empty() };
  return { ...d, calls: 0 } as Route;
}
