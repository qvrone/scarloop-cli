// memory reasoner. Pure: typed facts about indexed notes -> Datalog (which notes, which gaps, lessons or not) and a
// ZEN table (`memory_save`, may a save happen). No model, network or files; program and table are constants.
import { createHash } from 'node:crypto';
import { ZenDecisionContent, ZenEngine } from '@gorules/zen-engine';
import * as datalog from '../../../libs/agent-runtime/src/logic/datalog.js';
import { matchedRuleId } from '../../../libs/agent-runtime/src/policy/engine.js';
import { buildDecisionTableJdm } from '../../../libs/agent-runtime/src/policy/fixtures.js';

export const MEMORY_SAVE_TABLE = 'memory_save';
export const MEMORY_OBSERVED = Object.freeze({ kind: 1, msg_about: 1, note: 2, note_about: 2, need_link: 2,
  lesson: 1 });
/** Doc 2.3, exactly. need_link(L, T): "a message about L also needs the note about T". */
export const MEMORY_PROGRAM = `topic(T, "direct") :- msg_about(T).
topic(T, "link") :- msg_about(L), need_link(L, T), not msg_about(T).
topic(T, "link2") :- msg_about(L), need_link(L, M), need_link(M, T), not msg_about(T), not msg_about(M).
hit(N, How) :- note_about(N, T), topic(T, How).
use_note(N, "topic") :- hit(N, H), note(N, "fact").
use_note(N, "always") :- note(N, "preference").
skip_note(N, "other") :- note(N, K), not use_note(N, "topic"), not use_note(N, "always").
covered(T) :- note_about(N, T).
covered(L) :- need_link(L, T).
gap(T) :- msg_about(T), not covered(T).
show_gap(T) :- gap(T), kind("talk").
use_lesson(L) :- lesson(L), kind("work").
`;

const j = JSON.stringify;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const MEMORY_PROGRAM_SHA = sha(MEMORY_PROGRAM);

// ---- the save table ----
const YN = ['yes', 'no'];
export const MEMORY_SAVE_DOMAIN: Readonly<Record<string, readonly string[]>> = Object.freeze({
  asked: YN, verbatim: YN, shape: ['ok', 'bad'], secret: YN, signin: ['ok', 'stale'],
  mode: ['auto', 'ask', 'read'], can_ask: YN, name: ['free', 'mine', 'other'] });
const COLS = Object.keys(MEMORY_SAVE_DOMAIN);
const SAYS = ['none', 'not_verbatim', 'bad_shape', 'secret', 'signin', 'read_mode', 'name_other', 'ask_none',
  'ask', 'save', 'unknown_fault'];
const VERDICTS = ['none', 'refuse', 'ask', 'save', 'unknown'];
type SaveRow = { id: string; cells: Record<string, string>; verdict: string; say: string };
/** [id, asked, verbatim, shape, secret, signin, mode, can_ask, name, verdict, say]; empty = any. Doc order. */
const RAW: string[][] = [
  ['S-none', 'no', '', '', '', '', '', '', '', 'none', 'none'],
  ['S-not-verbatim', 'yes', 'no', '', '', '', '', '', '', 'refuse', 'not_verbatim'],
  ['S-bad-shape', 'yes', 'yes', 'bad', '', '', '', '', '', 'refuse', 'bad_shape'],
  ['S-secret', 'yes', 'yes', 'ok', 'yes', '', '', '', '', 'refuse', 'secret'],
  ['S-signin', 'yes', 'yes', 'ok', 'no', 'stale', '', '', '', 'refuse', 'signin'],
  ['S-read-mode', 'yes', 'yes', 'ok', 'no', 'ok', 'read', '', '', 'refuse', 'read_mode'],
  ['S-name-other-auto', 'yes', 'yes', 'ok', 'no', 'ok', 'auto', '', 'other', 'refuse', 'name_other'],
  ['S-name-other-ask', 'yes', 'yes', 'ok', 'no', 'ok', 'ask', '', 'other', 'refuse', 'name_other'],
  ['S-ask-none', 'yes', 'yes', 'ok', 'no', 'ok', 'ask', 'no', 'free', 'refuse', 'ask_none'],
  ['S-ask-none-mine', 'yes', 'yes', 'ok', 'no', 'ok', 'ask', 'no', 'mine', 'refuse', 'ask_none'],
  ['S-ask', 'yes', 'yes', 'ok', 'no', 'ok', 'ask', 'yes', 'free', 'ask', 'ask'],
  ['S-ask-mine', 'yes', 'yes', 'ok', 'no', 'ok', 'ask', 'yes', 'mine', 'ask', 'ask'],
  ['S-save', 'yes', 'yes', 'ok', 'no', 'ok', 'auto', '', 'free', 'save', 'save'],
  ['S-save-mine', 'yes', 'yes', 'ok', 'no', 'ok', 'auto', '', 'mine', 'save', 'save'],
  ['U-guard', '', '', '', '', '', '', '', '', 'unknown', 'unknown_fault'], // the guard, LAST
];
export const MEMORY_SAVE_ROWS: readonly SaveRow[] = Object.freeze(RAW.map((r) => Object.freeze({ id: r[0]!,
  cells: Object.freeze(Object.fromEntries(COLS.map((c, i) => [c, r[i + 1]!]))), verdict: r[9]!, say: r[10]! })));

const schema = (o: Record<string, readonly string[]>) => j({ type: 'object', additionalProperties: false,
  required: Object.keys(o),
  properties: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { type: 'string', enum: v }])) });
const base: any = buildDecisionTableJdm({ name: MEMORY_SAVE_TABLE,
  inputs: COLS.map((field, i) => ({ id: 'i' + (i + 1), name: field, field })),
  outputs: ['verdict', 'rule', 'say'].map((f, i) => ({ id: 'o' + (i + 1), name: f, field: f })),
  rules: MEMORY_SAVE_ROWS.map((r) => ({ _id: r.id, o1: j(r.verdict), o2: j(r.id), o3: j(r.say),
    ...Object.fromEntries(COLS.map((c, i) => ['i' + (i + 1), r.cells[c] ? j(r.cells[c]) : ''])) })) } as any);
const node = (id: string) => base.nodes.find((n: any) => n.id === id);
node('input').content = { schema: schema(MEMORY_SAVE_DOMAIN) };
node('table').content.passThrough = false;
node('output').content = { schema: schema({ verdict: VERDICTS, rule: MEMORY_SAVE_ROWS.map((r) => r.id), say: SAYS }) };
export const MEMORY_SAVE_JDM: Record<string, unknown> = base;

/** Every point of the 8 columns (2x2x2x2x2x3x2x3 = 576). */
export function savePoints(): Record<string, string>[] {
  return COLS.reduce<Record<string, string>[]>((ps, c) => ps.flatMap((p) => MEMORY_SAVE_DOMAIN[c]!.map((v) => ({ ...p, [c]: v }))), [{}]);
}
const rowMatches = (r: SaveRow, p: Record<string, string>) => COLS.every((c) => r.cells[c] === '' || r.cells[c] === p[c]);
/** The build check: ids unique, cells in domain, guard last and empty, every point hits ONE non-guard row. */
function checkSaveRows(): void {
  const rows = MEMORY_SAVE_ROWS;
  const fail = (m: string) => { throw new Error('memory_save table: ' + m); };
  if (new Set(rows.map((r) => r.id)).size !== rows.length) fail('duplicate row id');
  for (const r of rows) {
    for (const c of COLS) if (r.cells[c] !== '' && !MEMORY_SAVE_DOMAIN[c]!.includes(r.cells[c]!)) fail(r.id + ' ' + c);
    if (!VERDICTS.includes(r.verdict) || !SAYS.includes(r.say)) fail(r.id + ' output');
  }
  const guard = rows.at(-1)!;
  if (guard.verdict !== 'unknown' || COLS.some((c) => guard.cells[c] !== '')) fail('the last row is not the guard');
  const body = rows.slice(0, -1);
  for (const p of savePoints()) {
    const n = body.filter((r) => rowMatches(r, p)).length;
    if (n !== 1) fail(`${j(p)} matches ${n} rows`);
  }
}

let decision: any = null;
async function zen(point: Record<string, unknown>) {
  decision ??= new ZenEngine().createDecision(new ZenDecisionContent(MEMORY_SAVE_JDM as any));
  const r = await decision.evaluate(point, { trace: true });
  const rule_trace = matchedRuleId(r.trace);
  return { ...r.result, rule_trace } as Record<string, string>;
}

// ---- the pick ----
type Note = { name: string; kind: string; about?: string[]; needed_for?: string[] };
type PickInput = { kind?: string; about?: string[]; notes?: Note[]; lessons?: Array<string | number>;
  runId?: string | null; at?: number };
const HOW_RANK: Record<string, number> = { direct: 0, link: 1, link2: 2, always: 3 };
const words = (a: unknown) => (Array.isArray(a) ? a.filter((w): w is string => typeof w === 'string') : []);

/** The observed facts of doc 2.3, each relation deduplicated and sorted (so the facts hash is stable). */
function factsOf(inp: PickInput): Record<string, datalog.Tuple[]> {
  const o: Record<string, Map<string, datalog.Tuple>> = Object.fromEntries(
    Object.keys(MEMORY_OBSERVED).map((k) => [k, new Map()]));
  const add = (p: string, t: datalog.Tuple) => o[p]!.set(j(t), t);
  if (typeof inp.kind === 'string') add('kind', [inp.kind]);
  for (const t of words(inp.about)) add('msg_about', [t]);
  for (const n of Array.isArray(inp.notes) ? inp.notes : []) {
    if (!n || typeof n.name !== 'string' || typeof n.kind !== 'string') continue;
    add('note', [n.name, n.kind]);
    const about = words(n.about);
    for (const t of about) add('note_about', [n.name, t]);
    for (const l of words(n.needed_for)) for (const t of about) add('need_link', [l, t]);
  }
  for (const l of Array.isArray(inp.lessons) ? inp.lessons : []) {
    if (typeof l === 'string' || typeof l === 'number') add('lesson', [l]);
  }
  return Object.fromEntries(Object.entries(o).map(([k, m]) => [k, [...m.keys()].sort().map((x) => m.get(x)!)]));
}

const byStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function readPick(ev: datalog.Evaluation) {
  const hits = new Map<string, string[]>();
  for (const [n, h] of ev.db.all('hit') as string[][]) hits.set(n!, [...(hits.get(n!) ?? []), h!]);
  const best = new Map<string, string>();
  for (const [n, h] of ev.db.all('use_note') as string[][]) {
    const cands = h === 'always' ? ['always'] : (hits.get(n!) ?? []);
    for (const c of cands) {
      if (!(c in HOW_RANK)) throw new Error('read-back');
      if (!best.has(n!) || HOW_RANK[c]! < HOW_RANK[best.get(n!)!]!) best.set(n!, c);
    }
  }
  const used = [...best].map(([name, how]) => ({ name, how }))
    .sort((a, b) => HOW_RANK[a.how]! - HOW_RANK[b.how]! || byStr(a.name, b.name));
  const skipped = (ev.db.all('skip_note') as string[][]).map(([name]) => ({ name: name!, why: 'other' }))
    .sort((a, b) => byStr(a.name, b.name));
  const gaps = (ev.db.all('show_gap') as string[][]).map(([t]) => t!).sort(byStr);
  return { used, skipped, gaps, useLessons: ev.db.all('use_lesson').length > 0 };
}

type Sink = { write(line: object): unknown };
export function createMemoryChain(opts: { sink?: Sink } = {}) {
  const checked = datalog.checkProgram(datalog.parseProgram(MEMORY_PROGRAM), MEMORY_OBSERVED, {});
  checkSaveRows();
  const PROGRAM = { sha: MEMORY_PROGRAM_SHA, clauses: checked.program.clauses.length };
  /** pick result -> its evaluation, for why / whyNot without evaluating again. */
  const evals = new WeakMap<object, { ev: datalog.Evaluation; ctx: datalog.EvalContext }>();
  const run = (inp: PickInput) => {
    const ctx: datalog.EvalContext = { host: {}, observed: factsOf(inp) };
    let ev = chain.evaluate(checked, ctx);
    let retried = false;
    if (!ev.complete) { retried = true; ev = chain.evaluate(checked, ctx); }
    return { ctx, ev, retried };
  };
  const contextOf = (src: any) => {
    const kept = src && typeof src === 'object' ? evals.get(src) : undefined;
    if (kept) return kept;
    if (src && typeof src === 'object' && 'complete' in src) return null; // a pick result that did not complete
    const { ctx, ev } = run(src ?? {});
    return ev.complete ? { ev, ctx } : null;
  };
  const chain: any = {
    /** Seams, read per call (the tests replace them). */
    evaluate: (c: datalog.CheckedProgram, ctx: datalog.EvalContext) => datalog.evaluate(c, ctx), zen,
    program: MEMORY_PROGRAM, observed: MEMORY_OBSERVED, clauses: PROGRAM.clauses, rows: MEMORY_SAVE_ROWS,
    domain: MEMORY_SAVE_DOMAIN, jdm: MEMORY_SAVE_JDM, savePoints, limits: datalog.DATALOG_LIMITS,
    /** One evaluation = one trace line (counts and hashes only). Never throws; a limit or fault: complete false. */
    pick(inp: PickInput = {}) {
      const t0 = performance.now();
      let out: any;
      let factsSha = '';
      let retried = false;
      try {
        const r = run(inp);
        retried = r.retried;
        factsSha = sha(j(r.ctx.observed));
        if (!r.ev.complete) out = { complete: false, limit: r.ev.limit ?? 'limit' };
        else {
          out = { complete: true, ...readPick(r.ev) };
          evals.set(out, { ev: r.ev, ctx: r.ctx });
        }
      } catch {
        out = { complete: false, fault: true };
      }
      // Today's behaviour on complete:false: no note is added and every lesson is sent as today.
      if (!out.complete) Object.assign(out, { used: [], skipped: [], gaps: [], useLessons: true });
      const us = Math.round((performance.now() - t0) * 1000);
      const count = (a: unknown) => (Array.isArray(a) ? a.length : 0);
      const line = { v: 1, table: 'memory_pick', at: inp.at ?? Date.now(), runId: inp.runId ?? null,
        program: PROGRAM, facts: factsSha, complete: out.complete, retried,
        ...(out.limit ? { limit: String(out.limit).slice(0, 80) } : {}), ...(out.fault ? { fault: true } : {}),
        counts: { notes: count(inp.notes), used: out.used.length, skipped: out.skipped.length,
          gaps: out.gaps.length, lessons: count(inp.lessons) },
        useLessons: out.useLessons, us };
      const trace = JSON.parse(j(line));
      let write: unknown = null;
      try { write = opts.sink ? opts.sink.write(trace) : null; } catch { write = { ok: false }; }
      Object.assign(out, { clauses: PROGRAM.clauses, us, trace, write });
      return out;
    },
    /** Why a note was used: the engine's own proof, in plain words. */
    why(name: string, src: any): string {
      try {
        const c = contextOf(src);
        if (!c) return 'memory could not decide (limit)';
        const uses = (c.ev.db.all('use_note') as string[][]).filter((t) => t[0] === name);
        if (!uses.length) return `note "${name}" is not used.\n` + chain.whyNot(name, src);
        if (uses.some((t) => t[1] === 'always')) {
          const tree = datalog.proofTree(c.ev, c.ctx, 'use_note', [name, 'always']);
          return [`note "${name}" is used: it is a preference, so it applies to every message.`,
            ...(tree ? datalog.proofWords(tree) : [])].join('\n');
        }
        const hows = (c.ev.db.all('hit') as string[][]).filter((t) => t[0] === name).map((t) => t[1]!)
          .sort((a, b) => HOW_RANK[a]! - HOW_RANK[b]!);
        const how = hows[0]!;
        const tree = datalog.proofTree(c.ev, c.ctx, 'use_note', [name, 'topic']);
        // The engine records the FIRST derivation; when that hit is not the closest one, the closest is shown too.
        const first: any = tree && tree.kind === 'derived' ? tree.children[0] : null;
        const hit = first?.args?.[1] === how ? null : datalog.proofTree(c.ev, c.ctx, 'hit', [name, how]);
        return [`note "${name}" is used (${how}).`, ...(tree ? datalog.proofWords(tree) : []),
          ...(hit ? ['closest reason:', ...datalog.proofWords(hit)] : [])].join('\n');
      } catch { return 'memory could not decide (fault)'; }
    },
    /** Why a note was not used: the engine's why-not trace, in plain words. */
    whyNot(name: string, src: any): string {
      try {
        const c = contextOf(src);
        if (!c) return 'memory could not decide (limit)';
        const w = datalog.whyNot(checked, c.ctx, 'use_note', [name, null], c.ev);
        if (w.holds) return `note "${name}" is used; nothing stops it.`;
        return [`note "${name}" is not used:`, ...datalog.whyNotWords(w)].join('\n');
      } catch { return 'memory could not decide (fault)'; }
    },
    /** Doc 2.4: the one ZEN call. A schema throw or a rule the trace does not confirm is verdict unknown. */
    async decideSave(point: Record<string, unknown>) {
      let z: Record<string, string> = {};
      let threw = false;
      try { z = await chain.zen({ ...point }); } catch { threw = true; }
      const bad = threw || z.rule !== z.rule_trace || !MEMORY_SAVE_ROWS.some((r) => r.id === z.rule);
      if (bad) {
        return { verdict: 'unknown', rule: threw ? 'caller:zen-threw' : 'caller:rule-mismatch', say: 'unknown_fault',
          rule_trace: z.rule_trace ?? '' };
      }
      return { verdict: z.verdict!, rule: z.rule!, say: z.say!, rule_trace: z.rule_trace! };
    },
  };
  return chain;
}
