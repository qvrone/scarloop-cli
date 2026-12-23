import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lastJsonBlock } from '../project-reasoner/handbook/prompts.js';
import { defaultSeedRoot } from '../procedure-seed/pins.js';
import { buildCard, type Card } from './card.js';
import { applyChoose, choosePlan, type ChooseOutcome } from './choose.js';
import { compileAnswer, mergeParts, mergeRepair, repairTaskText, type Compiled, type PartScope, type RcFailure } from './compile.js';
import { buildRoleData, loadRealInputs, techLabel, type RoleData } from './facts.js';
import { formalizerParts, PART_MAX, type FormalizerPart } from './formalizer.js';
import { applyReader, keptTaskRows, planFaults, READS, readerPlan, type KeptRows, type ReaderOutcome, type ReaderPlan } from './reader.js';
import { readStack, type StackRead } from './stack.js';
import { pinBrief, sha256Hex, type PinnedBrief } from './units.js';

/**
 * replay. Layout of `role-capability/replay/<run id>/` (answers written by the orchestrator from the real ACP logs,
 * never by hand): brief.txt the brief, byte for byte formalizer.part-<i>.pointers.json the parsed answer of
 * formalizer part i (i = 1..P; P is code's) formalizer.part-<i>.repair-1.failures.json the failures code computed for
 * part i's one repair turn formalizer.part-<i>.repair-1.json the parsed repair answer of part i
 * reader-<k>.answers.json read 1 of reader batch k (on the MERGED candidates of all parts)
 * reader-<k>.read-<j>.answers.json reads 2 and 3 of batch k, on the SAME task bytes choose.pointers.json the choose
 * turn (only when a unit has more than 4 reader-kept needs); choose.<unit>.pointers.json one per unit when the joint
 * choose task does not fit logs/<name>.log the raw ACP log of each turn MANIFEST.json { "<answer file>": {
 * "taskSha256": "<hex>", "logFile": "logs/<name>.log" } } `pipeline(replayDir)` runs V1 per part -> merge -> reader
 * -> choose -> kept rows -> B1 rules -> card, with no model.
 */

export const BRIEF_FILE = 'brief.txt';
export const MANIFEST_FILE = 'MANIFEST.json';
/**
 * Review B2: the committed result of a real run, written ONCE from the real run (never tuned): the golden numbers, the
 * role comparison, the reader faults, the sha256 of the card lines (built without `--repo`), of MANIFEST.json and of
 * every log. `checkLogs` refuses a log whose bytes are not the pinned ones, so an answer edited together with its log
 * is refused.
 */
export const EXPECTED_FILE = 'EXPECTED.json';
/** Review B2 / minor 14: the header line the orchestrator writes at the top of each log; it binds the log to its task. */
export const LOG_TASK_HEADER = 'task-sha256: ';
export interface ExpectedRun {
  pass: boolean;
  mustNeed: { hit: number; total: number };
  mustNotKept: number;
  mustNotAfterChoose: number;
  mentions: { ok: number; total: number };
  roles: Array<{ unit: string; expected: string[]; run: string[]; same: boolean }>;
  readerInvalid: unknown[];
  readerMissing: unknown[];
  cardSha256: string;
  manifestSha256: string;
  logs: Record<string, string>;
}
export const readExpected = (dir: string): ExpectedRun | undefined => {
  const p = join(dir, EXPECTED_FILE);
  return existsSync(p) ? (readJson(p) as ExpectedRun) : undefined;
};
/** The sha256 of MANIFEST.json and of every log the manifest names (the bytes `EXPECTED.json` pins). */
export function pinnedShas(dir: string): { manifestSha256: string; logs: Record<string, string> } {
  const m = readJson(join(dir, MANIFEST_FILE));
  const logs: Record<string, string> = {};
  if (isObj(m)) for (const e of Object.values(m)) if (isObj(e) && typeof e.logFile === 'string' && existsSync(join(dir, e.logFile))) logs[e.logFile] = sha256Hex(readFileSync(join(dir, e.logFile), 'utf8'));
  return { manifestSha256: sha256Hex(readFileSync(join(dir, MANIFEST_FILE), 'utf8')), logs };
}
/** Write `EXPECTED.json` once; refuses to overwrite (the pin is never tuned). */
export function writeExpectedOnce(dir: string, e: ExpectedRun): void {
  const p = join(dir, EXPECTED_FILE);
  if (existsSync(p)) throw new Error(`${p} exists; EXPECTED.json is written once from the real run and never tuned`);
  writeFileSync(p, JSON.stringify(e, null, 2) + '\n');
}
export const partFile = (i: number): string => `formalizer.part-${i}.pointers.json`;
export const partRepairFile = (i: number): string => `formalizer.part-${i}.repair-1.json`;
export const partRepairFailuresFile = (i: number): string => `formalizer.part-${i}.repair-1.failures.json`;
export const readerFile = (k: number, j: number): string => (j === 1 ? `reader-${k}.answers.json` : `reader-${k}.read-${j}.answers.json`);
export { CHOOSE_FILE, chooseUnitFile } from './choose.js';

/** The replay root, `src/role-capability/replay` under the package folder (libs/agent-runtime, the test cwd); a run is `<root>/<run id>`. */
export const replayRoot = (pkgDir: string = process.cwd()): string => join(pkgDir, 'src', 'role-capability', 'replay');

export interface RcRefusalFile { id: 'rc.task_stale' | 'rc.reader_stale' | 'rc.log_mismatch' | 'role.part_missing'; where: string; detail: string }

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8')) as unknown;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
export const sameJson = (a: unknown, b: unknown): boolean => canon(a) === canon(b);

let realData: RoleData | null = null;
/** The real records, read in memory once (B1 `loadRealInputs`). */
export const realRoleData = (): RoleData => (realData ??= buildRoleData(loadRealInputs(defaultSeedRoot())));

export interface PartAnswer { first: unknown; repair?: { failures: RcFailure[]; answer: unknown } }

export interface ReplayState {
  brief: PinnedBrief;
  /** part i -> its first answer and its one repair. */
  parts: Map<number, PartAnswer>;
  /** reads[j-1]: batch k -> parsed answer of read j. */
  reads: Array<Map<number, unknown>>;
  /** choose answer file -> parsed answer. */
  choose: Map<string, unknown>;
  manifest: unknown;
  files: string[];
}

export const scopeOf = (p: FormalizerPart): PartScope => ({ i: p.i, P: p.P, skills: p.skills });

export function readReplay(dir: string): ReplayState {
  const names = readdirSync(dir).sort();
  const brief = pinBrief(readFileSync(join(dir, BRIEF_FILE), 'utf8'));
  const parts = new Map<number, PartAnswer>();
  for (const n of names) {
    const m = /^formalizer\.part-([1-9][0-9]*)\.pointers\.json$/.exec(n);
    if (!m) continue;
    const i = Number(m[1]);
    const pa: PartAnswer = { first: readJson(join(dir, n)) };
    if (names.includes(partRepairFile(i))) {
      if (!names.includes(partRepairFailuresFile(i))) throw new Error(`replay: ${partRepairFile(i)} has no ${partRepairFailuresFile(i)}`);
      pa.repair = { failures: readJson(join(dir, partRepairFailuresFile(i))) as RcFailure[], answer: readJson(join(dir, partRepairFile(i))) };
    }
    parts.set(i, pa);
  }
  const reads = Array.from({ length: READS }, (_, i) => new Map<number, unknown>(
    names.map((n) => (i === 0 ? /^reader-([1-9][0-9]*)\.answers\.json$/ : new RegExp(`^reader-([1-9][0-9]*)\\.read-${i + 1}\\.answers\\.json$`)).exec(n))
      .filter((m): m is RegExpExecArray => m !== null).map((m) => [Number(m[1]), readJson(join(dir, m[0]))]),
  ));
  const choose = new Map<string, unknown>(names.filter((n) => /^choose(\.[^.]+)?\.pointers\.json$/.test(n)).map((n) => [n, readJson(join(dir, n))]));
  const mp = join(dir, MANIFEST_FILE);
  return {
    brief, parts, reads, choose,
    manifest: existsSync(mp) ? readJson(mp) : undefined,
    files: names.filter((n) => n.endsWith('.json') && n !== MANIFEST_FILE && n !== EXPECTED_FILE && !n.endsWith('.failures.json')),
  };
}

/** One part's answer after its one repair (merged in code). */
export const mergedAnswer = (s: PartAnswer): unknown => (s.repair ? mergeRepair(s.first, s.repair.failures, s.repair.answer) : s.first);

/** The failures of one part's first answer that get its repair turn (every V1 failure; "over 4" is a stated gap, not repaired). */
export const repairFailuresOf = (d: RoleData, brief: PinnedBrief, first: unknown, scope: PartScope): RcFailure[] => compileAnswer(d, brief, first, scope).failures;

export interface PartsCompiled {
  parts: FormalizerPart[];
  perPart: Array<{ part: PartScope; compiled: Compiled }>;
  merged: Compiled;
  /** Part numbers with no answer (`role.part_missing`): compiled as empty, never guessed. */
  missing: number[];
}

/** V1 on each part's (repaired) answer, then the merge. */
export function compileParts(d: RoleData, brief: PinnedBrief, answers: ReadonlyMap<number, unknown>, parts: FormalizerPart[] = formalizerParts(d, brief)): PartsCompiled {
  const missing: number[] = [];
  const perPart = parts.map((p) => {
    const a = answers.get(p.i);
    if (a === undefined) missing.push(p.i);
    return { part: scopeOf(p), compiled: compileAnswer(d, brief, a ?? {}, scopeOf(p)) };
  });
  return { parts, perPart, merged: mergeParts(perPart), missing };
}

const answersOf = (s: Pick<ReplayState, 'parts'>): Map<number, unknown> => new Map([...s.parts].map(([i, pa]) => [i, mergedAnswer(pa)]));

/** Every task sha, rebuilt by code from the replay inputs, by answer file. */
export function taskShas(d: RoleData, s: Pick<ReplayState, 'brief' | 'parts' | 'reads'>): Record<string, string> {
  const parts = formalizerParts(d, s.brief);
  const out: Record<string, string> = {};
  for (const p of parts) {
    out[partFile(p.i)] = sha256Hex(p.task);
    const pa = s.parts.get(p.i);
    if (pa?.repair) out[partRepairFile(p.i)] = sha256Hex(repairTaskText(d, s.brief, pa.repair.failures, scopeOf(p)));
  }
  const { merged } = compileParts(d, s.brief, answersOf(s), parts);
  const plan = readerPlan(d, s.brief, merged);
  for (const b of plan.batches) for (let j = 1; j <= READS; j++) out[readerFile(b.k, j)] = sha256Hex(b.task);
  const reader = applyReader(plan, s.reads);
  for (const t of choosePlan(d, s.brief, merged, reader.kept).turns) out[t.file] = sha256Hex(t.task);
  return out;
}

const staleId = (f: string): RcRefusalFile['id'] => (/^reader-/.test(f) ? 'rc.reader_stale' : 'rc.task_stale');

/** Every answer file is bound to the task it answered; each failures file is the one code computes; every part is answered. */
export function checkManifest(d: RoleData, s: ReplayState): RcRefusalFile[] {
  const out: RcRefusalFile[] = [];
  const parts = formalizerParts(d, s.brief);
  for (const p of parts) if (!s.parts.has(p.i)) out.push({ id: 'role.part_missing', where: partFile(p.i), detail: `part ${p.i} of ${p.P} has no answer; its skills were never offered` });
  for (const i of s.parts.keys()) if (!parts.some((p) => p.i === i)) out.push({ id: 'rc.task_stale', where: partFile(i), detail: `code builds ${parts.length} parts, not ${i}` });
  const m = s.manifest;
  if (!isObj(m)) return [...out, { id: 'rc.task_stale', where: MANIFEST_FILE, detail: 'the manifest is missing or is not one JSON object' }];
  const shas = taskShas(d, s);
  for (const f of s.files) if (!(f in m)) out.push({ id: staleId(f), where: f, detail: `${f} has no entry in ${MANIFEST_FILE}` });
  // Review M1: one log is one turn. Two entries naming the same log would let one read count as three (D4).
  const logOwner = new Map<string, string>();
  for (const [f, e] of Object.entries(m)) {
    if (!isObj(e) || typeof e.logFile !== 'string') continue;
    const first = logOwner.get(e.logFile);
    if (first !== undefined) out.push({ id: 'rc.log_mismatch', where: f, detail: `${f} names ${e.logFile}, which ${first} already names; each turn has its own log` });
    else logOwner.set(e.logFile, f);
  }
  for (const [f, e] of Object.entries(m)) {
    if (!isObj(e) || typeof e.taskSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.taskSha256) || typeof e.logFile !== 'string' || !/^logs\/[^/]+\.log$/.test(e.logFile)) {
      out.push({ id: staleId(f), where: f, detail: 'a manifest entry is { "taskSha256": "<64 hex>", "logFile": "logs/<name>.log" }' });
      continue;
    }
    if (!s.files.includes(f)) { out.push({ id: staleId(f), where: f, detail: `the manifest names ${f}, which is not in the replay folder` }); continue; }
    const want = shas[f];
    if (want === undefined) out.push({ id: staleId(f), where: f, detail: `code builds no task for ${f}` });
    else if (want !== e.taskSha256) out.push({ id: staleId(f), where: f, detail: `the rebuilt task has sha256 ${want}; ${f} was given for ${e.taskSha256}` });
  }
  for (const p of parts) {
    const pa = s.parts.get(p.i);
    // Review M1: a repair turn exists only when code computes failures for the first answer.
    if (pa?.repair && repairFailuresOf(d, s.brief, pa.first, scopeOf(p)).length === 0) {
      out.push({ id: 'rc.task_stale', where: partRepairFile(p.i), detail: `code computes no failure for part ${p.i}'s first answer, so it has no repair turn` });
      continue;
    }
    if (pa?.repair && !sameJson(pa.repair.failures, repairFailuresOf(d, s.brief, pa.first, scopeOf(p)))) {
      out.push({ id: 'rc.task_stale', where: partRepairFailuresFile(p.i), detail: `the failures list is not the one code computes for part ${p.i}'s first answer` });
    }
  }
  return out;
}

/**
 * For every manifest entry, `lastJsonBlock` of its raw log deep-equals the parsed answer file, AND the log is bound to
 * its task (review B2, minor 14): either its first line is `task-sha256: <the entry's taskSha256>` (written by the
 * orchestrator), or the run's `EXPECTED.json` pins the log's own sha256 (a replay recorded before the header existed).
 * When `EXPECTED.json` is present, MANIFEST.json and every log must hold the pinned bytes. An answer edited together
 * with its log is therefore refused, and so is a log moved from another task.
 */
export function checkLogs(dir: string, manifest: unknown, expected: ExpectedRun | undefined = readExpected(dir)): RcRefusalFile[] {
  if (!isObj(manifest)) return [{ id: 'rc.log_mismatch', where: MANIFEST_FILE, detail: 'the manifest is missing, so no log is named' }];
  const out: RcRefusalFile[] = [];
  if (expected && existsSync(join(dir, MANIFEST_FILE)) && sha256Hex(readFileSync(join(dir, MANIFEST_FILE), 'utf8')) !== expected.manifestSha256) {
    out.push({ id: 'rc.log_mismatch', where: MANIFEST_FILE, detail: `${MANIFEST_FILE} is not the file ${EXPECTED_FILE} pins` });
  }
  for (const [f, e] of Object.entries(manifest)) {
    const log = isObj(e) && typeof e.logFile === 'string' ? join(dir, e.logFile) : null;
    if (log === null || !existsSync(log)) { out.push({ id: 'rc.log_mismatch', where: f, detail: 'the log is not in the replay folder' }); continue; }
    const text = readFileSync(log, 'utf8');
    const logRel = (e as { logFile: string }).logFile;
    const pinned = expected?.logs[logRel];
    const header = text.startsWith(LOG_TASK_HEADER) ? text.slice(LOG_TASK_HEADER.length, text.indexOf('\n') < 0 ? undefined : text.indexOf('\n')).trim() : undefined;
    const taskSha = isObj(e) && typeof e.taskSha256 === 'string' ? e.taskSha256 : '';
    if (header !== undefined && header !== taskSha) { out.push({ id: 'rc.log_mismatch', where: f, detail: `the log was written for task ${header}, not for ${taskSha}` }); continue; }
    if (expected && pinned === undefined) { out.push({ id: 'rc.log_mismatch', where: f, detail: `${EXPECTED_FILE} pins no sha256 for ${logRel}` }); continue; }
    if (pinned !== undefined && sha256Hex(text) !== pinned) { out.push({ id: 'rc.log_mismatch', where: f, detail: `${logRel} is not the log ${EXPECTED_FILE} pins` }); continue; }
    if (header === undefined && pinned === undefined) { out.push({ id: 'rc.log_mismatch', where: f, detail: `${logRel} has no '${LOG_TASK_HEADER}<hex>' first line and no ${EXPECTED_FILE} pin; it is bound to no task` }); continue; }
    const block = lastJsonBlock(text);
    if (block.status !== 'ok') { out.push({ id: 'rc.log_mismatch', where: f, detail: `the log has no parsable last json block: ${block.refusal.detail}` }); continue; }
    if (!existsSync(join(dir, f))) { out.push({ id: 'rc.log_mismatch', where: f, detail: `${f} is not in the replay folder` }); continue; }
    if (!sameJson(block.value, readJson(join(dir, f)))) out.push({ id: 'rc.log_mismatch', where: f, detail: `the last json block of the log is not the parsed answer in ${f}` });
  }
  return out;
}

/** §16.1 S7: what the report prints for the parts. */
export interface PartReport { i: number; P: number; skills: number; chars: number; candidates: number }

export interface PipelineResult {
  brief: PinnedBrief;
  /** The merged compiled answer of all parts (one part for a single answer). */
  compiled: Compiled;
  parts?: PartReport[];
  plan: ReaderPlan;
  planFaults: string[];
  reader: ReaderOutcome;
  choose: ChooseOutcome;
  kept: KeptRows;
  stack?: StackRead;
  card: Card;
  /** P, each part's size and skill count, candidates per part and per unit, whether a choose turn ran. */
  report: string[];
  refusals: RcRefusalFile[];
}

const strip = (s: string): string => s.replace(/^ddat:/, '');

/** The run after V1: reader (3 reads) -> choose -> kept rows -> B1 rules -> card. */
function finish(d: RoleData, brief: PinnedBrief, compiled: Compiled, reads: ReadonlyArray<ReadonlyMap<number, unknown> | undefined>, chooseAnswers: ReadonlyMap<string, unknown>, opts: { repo?: string; refusals?: RcRefusalFile[]; parts?: PartReport[] }): PipelineResult {
  const plan = readerPlan(d, brief, compiled);
  const reader = applyReader(plan, reads);
  const choose = applyChoose(d, choosePlan(d, brief, compiled, reader.kept), reader, chooseAnswers);
  const kept = keptTaskRows(brief, compiled, { kept: choose.finalKept });
  const stack = opts.repo ? readStack(d, opts.repo) : undefined;
  const removed = reader.removed.map((r) => ({ unit: r.unit, what: `${r.kind} ${r.ref.replace(/^[a-z]+:[^:]+:/, '')}`, answers: r.answers }));
  const unreadBatches = [...reader.invalid, ...reader.missing].map((x) => x.k);
  // Review B1 point 4: the positive task leaves, with the reader's three answers.
  const votes = (ref: string): string => (reader.votes[ref] ?? []).join(', ');
  const P = opts.parts?.[0]?.P;
  const taskLeaves: Array<{ unit: string; line: string }> = [
    ...kept.keptNeeds.map((n) => ({ unit: n.unit, line: `need ${strip(n.skill)}: pointed by the formalizer${n.part === undefined ? '' : ` (part ${n.part}${P ? ` of ${P}` : ''})`}, reader: ${votes(n.ref)}${d.skills.get(n.skill)?.description.quote === '' ? '; the framework gives this skill no description (the reader saw its level texts)' : ''}` })),
    ...kept.keptLevels.map((l) => ({ unit: l.unit, line: `level ${strip(l.skill)} ${l.level}: the brief's words '${l.span}' (at ${l.at}), reader: ${votes(l.ref)}` })),
    ...kept.keptMentions.map((m) => ({ unit: m.unit, line: `mention '${m.span}' (at ${m.at}) -> ${techLabel(d, m.tech)} by ${m.how === 'alias' ? `alias '${m.span}'` : 'its primary name'}, reader: ${votes(m.ref)}` })),
  ];
  const card = buildCard(d, {
    units: brief.units.map((u) => ({ id: u.id, text: u.text })),
    rows: kept.rows,
    unresolvedMentions: compiled.unresolvedMentions,
    ambiguousMentions: compiled.ambiguousMentions,
    unsure: compiled.unsure.map((x) => ({ ...x, ...(P ? { P } : {}) })),
    taskLeaves,
    readerRemoved: removed,
    unknownSkills: choose.unknown,
    ...(stack ? { stack } : {}),
  });
  const inPart = (p?: number): string => (p === undefined ? '' : ` (part ${p})`);
  // Stated on the card, never filled: needs over 4 (V1, per part answer), needs not chosen (S2), possible needs,
  // candidates, failures left after the repairs, choose refusals, unread batches.
  // Review minor 16: these sit BEFORE the card's closing notes (two-systems, rank), not after them.
  const extra: string[] = [];
  for (const o of compiled.overFour) extra.push(`GAP need_refused_over_4 ${o.unit} ${strip(o.skill)}${inPart(o.part)}: need refused: over 4`);
  for (const n of choose.notChosen) {
    card.gaps.push({ kind: 'need_not_chosen', task: n.unit, subject: strip(n.skill), reason: `need not chosen: over 4 (reader ${n.answers.join(', ')})` });
    extra.push(`GAP need_not_chosen ${n.unit} ${strip(n.skill)}: need not chosen: over 4 (reader ${n.answers.join(', ')}); no rule uses it`);
  }
  for (const p of reader.possibleNeeds) extra.push(`note: a possible need nobody pointed at: ${p.unit} ${strip(p.skill)}: a skill drawn at random as a reader check (a decoy); the reader said yes in ${p.answers.filter((a) => a === 'yes').length} of ${p.answers.length} reads (${p.answers.join(', ')}); no rule uses it`);
  for (const c of compiled.candidatesNotPointed) extra.push(`note: candidate_not_pointed ${c.unit} '${c.name}' (at ${c.at}) = ${c.tech}; no rule uses it`);
  for (const f of compiled.failures) extra.push(`GAP pointer_refused${inPart(f.part)} ${f.list}[${f.index}] ${JSON.stringify(f.pointer)}: ${f.refusals.map((r) => r.id).join(', ')}`);
  for (const f of choose.failures) extra.push(`GAP choose_refused ${f.file}[${f.index}] ${JSON.stringify(f.pointer)}: ${f.refusals.map((r) => r.id).join(', ')}`);
  for (const k of [...new Set(unreadBatches)]) extra.push(`GAP reader_batch_unread ${k}: fewer than ${READS} valid reads, nothing of this batch is kept`);
  card.lines.splice(card.lines.length - card.notes.length, 0, ...extra);

  // §16.1 S7: the report.
  const keptSet = new Set(reader.kept);
  const overUnits = new Set(choose.plan.over.map((u) => u.unit));
  const report: string[] = [];
  if (opts.parts) {
    const all = opts.parts.reduce((n, p) => n + p.skills, 0);
    report.push(`report: the formalizer saw the skill list in P = ${opts.parts[0]?.P ?? 0} parts (${all} held skills; each part task at most ${PART_MAX} characters); the golden author saw all of them at once, the run did not`);
    for (const p of opts.parts) report.push(`report: part ${p.i} of ${p.P}: ${p.skills} skills, ${p.chars} characters, ${p.candidates} candidate need(s)`);
  } else report.push('report: one formalizer answer (no parts)');
  for (const u of brief.units) {
    const cand = compiled.needs.filter((n) => n.unit === u.id);
    const rk = cand.filter((n) => keptSet.has(n.ref)).length;
    const uk = choose.unknown.find((x) => x.unit === u.id);
    report.push(`report: unit ${u.id}: ${cand.length} candidate need(s), ${rk} reader-kept; choose turn: ${overUnits.has(u.id) ? 'yes' : 'no'}${uk ? ` (${uk.reason})` : ''}`);
  }
  report.push(`report: choose turn ran: ${choose.ran ? `yes (${choose.plan.turns.map((t) => t.file).join(', ')})` : 'no'}${choose.plan.tooMany.length ? `; too many candidates: ${choose.plan.tooMany.map((t) => t.unit).join(', ')}` : ''}`);
  return { brief, compiled, ...(opts.parts ? { parts: opts.parts } : {}), plan, planFaults: planFaults(plan), reader, choose, kept, ...(stack ? { stack } : {}), card, report, refusals: opts.refusals ?? [] };
}

/** One answer holding every pointer (B2's shape; the 4-need cap of V1 holds, so no unit is over-full and no choose turn runs). */
export function runPipeline(d: RoleData, brief: PinnedBrief, answer: unknown, reads: ReadonlyArray<ReadonlyMap<number, unknown> | undefined>, opts: { repo?: string; refusals?: RcRefusalFile[] } = {}): PipelineResult {
  return finish(d, brief, compileAnswer(d, brief, answer), reads, new Map(), opts);
}

/** The §16 run from what is given, with no model: V1 per part -> merge -> reader -> choose -> kept rows -> B1 rules -> card. */
export function runPartsPipeline(
  d: RoleData, brief: PinnedBrief, partAnswers: ReadonlyMap<number, unknown>, reads: ReadonlyArray<ReadonlyMap<number, unknown> | undefined>,
  chooseAnswers: ReadonlyMap<string, unknown> = new Map(), opts: { repo?: string; refusals?: RcRefusalFile[]; parts?: FormalizerPart[] } = {},
): PipelineResult {
  const pc = compileParts(d, brief, partAnswers, opts.parts ?? formalizerParts(d, brief));
  const parts: PartReport[] = pc.parts.map((p, k) => ({ i: p.i, P: p.P, skills: p.skills.length, chars: p.task.length, candidates: pc.perPart[k]!.compiled.needs.length }));
  return finish(d, brief, pc.merged, reads, chooseAnswers, { ...(opts.repo ? { repo: opts.repo } : {}), ...(opts.refusals ? { refusals: opts.refusals } : {}), parts });
}

/** `pipeline(replayDir)`: read the committed replay, check its manifest and logs, and run the §16 pipeline with no model. */
export function pipeline(replayDir: string, opts: { data?: RoleData; repo?: string; expected?: Pick<ExpectedRun, 'manifestSha256' | 'logs'> } = {}): PipelineResult {
  const d = opts.data ?? realRoleData();
  const s = readReplay(replayDir);
  const refusals = [...checkManifest(d, s), ...checkLogs(replayDir, s.manifest, (opts.expected as ExpectedRun | undefined) ?? readExpected(replayDir))];
  return runPartsPipeline(d, s.brief, answersOf(s), s.reads, s.choose, { ...(opts.repo ? { repo: opts.repo } : {}), refusals });
}

// ------------------------------------------------------------------ the task writers (the orchestrator runs the turns)

const writeText = (path: string, text: string): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

const briefOf = (replayDir: string): PinnedBrief => pinBrief(readFileSync(join(replayDir, BRIEF_FILE), 'utf8'));

/**
 * Write every formalizer part task to `<outDir>/formalizer.part-<i>.task.txt`. The brief is copied byte for byte to
 * `<replayDir>/brief.txt` (refused when a different brief is already there). Each part's answer goes to
 * `formalizer.part-<i>.pointers.json`. Returns P and each part's measured size.
 */
export function writeFormalizerPartTasks(briefFile: string, replayDir: string, outDir: string, data?: RoleData): {
  P: number; parts: Array<{ i: number; path: string; chars: number; sha256: string; skills: number; answerFile: string }>;
} {
  const d = data ?? realRoleData();
  const text = readFileSync(briefFile, 'utf8');
  const bp = join(replayDir, BRIEF_FILE);
  if (existsSync(bp) && readFileSync(bp, 'utf8') !== text) throw new Error(`${bp} holds a different brief; a run pins one brief`);
  writeText(bp, text);
  const parts = formalizerParts(d, pinBrief(text));
  return {
    P: parts.length,
    parts: parts.map((p) => {
      const path = join(outDir, `formalizer.part-${p.i}.task.txt`);
      writeText(path, p.task);
      return { i: p.i, path, chars: p.task.length, sha256: sha256Hex(p.task), skills: p.skills.length, answerFile: partFile(p.i) };
    }),
  };
}

/**
 * Write part i's ONE repair task to `outPath`, from `<replayDir>/formalizer.part-<i>.pointers.json`, and the failures
 * it is built from to `formalizer.part-<i>.repair-1.failures.json`. Returns null (writes nothing) when no pointer of the
 * part failed. A repair task over 19,000 characters is not written (`fits: false`, S4): the failures stay stated on
 * the card, never shortened.
 */
export function writePartRepairTask(replayDir: string, i: number, outPath: string, data?: RoleData): {
  i: number; path: string | null; chars: number; sha256: string; failures: number; fits: boolean; answerFile: string;
} | null {
  const d = data ?? realRoleData();
  const brief = briefOf(replayDir);
  const part = formalizerParts(d, brief).find((p) => p.i === i);
  if (!part) throw new Error(`there is no part ${i}`);
  const failures = repairFailuresOf(d, brief, readJson(join(replayDir, partFile(i))), scopeOf(part));
  if (failures.length === 0) return null;
  const task = repairTaskText(d, brief, failures, scopeOf(part));
  const fits = task.length <= PART_MAX;
  if (fits) {
    writeText(join(replayDir, partRepairFailuresFile(i)), JSON.stringify(failures, null, 1) + '\n');
    writeText(outPath, task);
  }
  return { i, path: fits ? outPath : null, chars: task.length, sha256: sha256Hex(task), failures: failures.length, fits, answerFile: partRepairFile(i) };
}

/**
 * Write every reader batch task to `<outDir>/reader-<k>.task.txt`, built from the MERGED candidates of all parts
 * after their repairs. The SAME bytes serve reads 1, 2 and 3. Throws when a part has no answer, or on a plan fault (a
 * batch with no decoy, or over the limit).
 */
export function writeReaderTasks(replayDir: string, outDir: string, data?: RoleData): Array<{ k: number; path: string; chars: number; sha256: string; rows: number; answerFiles: string[] }> {
  const d = data ?? realRoleData();
  const s = readReplay(replayDir);
  const pc = compileParts(d, s.brief, answersOf(s));
  if (pc.missing.length) throw new Error(`formalizer part(s) ${pc.missing.join(', ')} have no answer; the reader reads all parts merged`);
  const plan = readerPlan(d, s.brief, pc.merged);
  const faults = planFaults(plan);
  if (faults.length) throw new Error(`reader plan fault (report it; never reshuffle by hand): ${faults.join('; ')}`);
  return plan.batches.map((b) => {
    const path = join(outDir, `reader-${b.k}.task.txt`);
    writeText(path, b.task);
    return { k: b.k, path, chars: b.task.length, sha256: sha256Hex(b.task), rows: b.rows.length, answerFiles: [1, 2, 3].map((j) => readerFile(b.k, j)) };
  });
}

/**
 * Write the choose task(s) to `<outDir>/<answer file without .pointers.json>.task.txt`, from the three reads of every
 * batch. `ran: false` (nothing written) when no unit has more than 4 reader-kept needs. A unit whose own choose task is
 * over 19,000 characters is listed in `tooMany` (`unknown: too many candidates`) and gets no turn. Throws when a read
 * is missing.
 */
export function writeChooseTask(replayDir: string, outDir: string, data?: RoleData): {
  ran: boolean; turns: Array<{ file: string; units: string[]; path: string; chars: number; sha256: string }>; tooMany: Array<{ unit: string; chars: number }>;
} {
  const d = data ?? realRoleData();
  const s = readReplay(replayDir);
  const pc = compileParts(d, s.brief, answersOf(s));
  if (pc.missing.length) throw new Error(`formalizer part(s) ${pc.missing.join(', ')} have no answer`);
  const plan = readerPlan(d, s.brief, pc.merged);
  const reader = applyReader(plan, s.reads);
  if (reader.missing.length) throw new Error(`reader reads missing: ${reader.missing.map((m) => `batch ${m.k} read ${m.read}`).join(', ')}; the choose turn runs after all three reads`);
  const cp = choosePlan(d, s.brief, pc.merged, reader.kept);
  return {
    ran: cp.turns.length > 0,
    turns: cp.turns.map((t) => {
      const path = join(outDir, t.file.replace(/\.pointers\.json$/, '.task.txt'));
      writeText(path, t.task);
      return { file: t.file, units: t.units.map((u) => u.unit), path, chars: t.task.length, sha256: sha256Hex(t.task) };
    }),
    tooMany: cp.tooMany,
  };
}
