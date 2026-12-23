// symbolic chain: typed facts -> Datalog -> ZEN table -> verdict. Entry of the closed bundle: no model, network, files
// or loader; table and program are constants.
import { createHash } from 'node:crypto';
import { ZenDecisionContent, ZenEngine } from '@gorules/zen-engine';
import * as datalog from '../../../libs/agent-runtime/src/logic/datalog.js';
import { matchedRuleId } from '../../../libs/agent-runtime/src/policy/engine.js';
import { buildDecisionTableJdm } from '../../../libs/agent-runtime/src/policy/fixtures.js';

export { datalog };
export const FACTS_V = 1;
export const FRONT_DOOR_TABLE = 'front_door';
export const FRONT_OBSERVED = Object.freeze({ need: 4, named: 3, grp: 5, grp_covers: 2, grp_off: 2,
  grp_first: 2, id_grp: 2, world: 2, unclassified_tool: 1 });
/** 5.3: first match s1..s6, each stage says `not` every earlier one. Facts: tuples only. */
export const FRONT_PROGRAM = `cov_any(S,N) :- need(N,R,E,A), grp_covers(S,R).
cov_any(S,N) :- need(N,"outside","read","no"), grp_covers(S,"web_read").
cov(S,N) :- cov_any(S,N), need(N,R,"read",A).
cov(S,N) :- cov_any(S,N), need(N,R,"write",A), grp(S,K,"write",Rd,L).
named_row(N,P,Id,S) :- named(N,P,Id), id_grp(Id,S).
unknown_id(N,P,Id) :- named(N,P,Id), not id_grp(Id,_S).
mismatch(N,P,Id) :- named_row(N,P,Id,S), not cov(S,N).
named_sat(N,P,Id) :- named_row(N,P,Id,S), cov(S,N), grp(S,K,E,"yes",L).
named_off(N,P,Id) :- named_row(N,P,Id,S), cov(S,N), grp_off(S,W).
early_sat(N,P) :- named_sat(N,P,Id), named_sat(N,Q,Jd), Q < P.
first_sat(N,Id) :- named_sat(N,P,Id), not early_sat(N,P).
early_off(N,P) :- named_off(N,P,Id), named_off(N,Q,Jd), Q < P.
first_off(N,Id) :- named_off(N,P,Id), not early_off(N,P).
s1(N) :- named_sat(N,P,Id).
s2(N) :- need(N,"files",E,A), not s1(N).
s3(N) :- named_off(N,P,Id), not s1(N), not s2(N).
s4(N) :- need(N,"outside","read","no"), world("web","yes"), not s1(N), not s2(N), not s3(N).
s5(N) :- world("overflow","yes"), need(N,R,E,A), R != "files", cov(S,N),
  grp(S,"mcp",E2,"yes","no"), not s1(N), not s2(N), not s3(N), not s4(N).
off_class(N,Ord,S) :- cov(S,N), grp_off(S,W), grp_first(S,Ord).
s6(N) :- off_class(N,Ord,S), not s1(N), not s2(N), not s3(N), not s4(N), not s5(N).
blocked(N) :- need(N,R,E,A), not s1(N), not s2(N), not s3(N), not s4(N), not s5(N), not s6(N).
state(N,"SAT") :- s1(N).
state(N,"SAT") :- s2(N).
state(N,"SAT") :- s4(N).
state(N,"SAT") :- s5(N).
state(N,"UNAVAILABLE") :- s3(N).
state(N,"UNAVAILABLE") :- s6(N).
state(N,"BLOCKED") :- blocked(N).
flag("any_sat") :- state(N,"SAT").
flag("any_unavail") :- state(N,"UNAVAILABLE").
flag("has_need") :- need(N,R,E,A).
flag("unclassified") :- unclassified_tool(T).
via(N,"s1") :- s1(N).
via(N,"s2") :- s2(N).
via(N,"s3") :- s3(N).
via(N,"s4") :- s4(N).
via(N,"s5") :- s5(N).
via(N,"s6") :- s6(N).
via(N,"blocked") :- blocked(N).
`;

const YN = ['yes', 'no'];
const AX: Record<string, string[]> = { lm: ['ok', 'invalid', 'timeout', 'writer', 'not_run'],
  chain: ['ok', 'limit', 'fault'], unclassified: YN, kind: ['work', 'talk'], has_need: YN,
  any_sat: YN, any_unavail: YN };
const COLS = Object.keys(AX);
const SAYS = ['none', 'cannot', 'unavailable', 'unknown_invalid', 'unknown_timeout',
  'unknown_writer', 'unknown_fault', 'unknown_limit'];
const U = 'unknown';
/** [row id = rule output, 7 input cells (empty = any), verdict, say]; disjoint on 480 points. */
const ROWS: string[][] = [
  ['U-lm-invalid', 'invalid', '', '', '', '', '', '', U, 'unknown_invalid'],
  ['U-lm-timeout', 'timeout', '', '', '', '', '', '', U, 'unknown_timeout'],
  ['U-lm-writer', 'writer', '', '', '', '', '', '', U, 'unknown_writer'],
  ['U-lm-not-run', 'not_run', '', '', '', '', '', '', U, 'unknown_fault'],
  ['U-chain-limit', 'ok', 'limit', '', '', '', '', '', U, 'unknown_limit'],
  ['U-chain-fault', 'ok', 'fault', '', '', '', '', '', U, 'unknown_fault'],
  ['P-unclassified', 'ok', 'ok', 'yes', '', '', '', '', 'plan', 'none'],
  ['P-talk', 'ok', 'ok', 'no', 'talk', '', '', '', 'plan', 'none'],
  ['P-no-needs', 'ok', 'ok', 'no', 'work', 'no', '', '', 'plan', 'none'],
  ['P-some-sat', 'ok', 'ok', 'no', 'work', 'yes', 'yes', '', 'plan', 'none'],
  ['C-all-blocked', 'ok', 'ok', 'no', 'work', 'yes', 'no', 'no', 'cannot', 'cannot'],
  ['A-unavailable', 'ok', 'ok', 'no', 'work', 'yes', 'no', 'yes', 'unavailable', 'unavailable'],
  ['U-outside-domain', '', '', '', '', '', '', '', U, 'unknown_fault'], // the guard, LAST
];
const j = JSON.stringify;
const schema = (o: Record<string, string[]>) => j({ type: 'object', additionalProperties: false,
  required: Object.keys(o),
  properties: Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, { type: 'string', enum: v }])),
});
const base: any = buildDecisionTableJdm({ name: FRONT_DOOR_TABLE,
  inputs: COLS.map((field, i) => ({ id: 'i' + (i + 1), name: field, field })),
  outputs: ['verdict', 'rule', 'say'].map((f, i) => ({ id: 'o' + (i + 1), name: f, field: f })),
  rules: ROWS.map((r) => ({ _id: r[0]!, o1: j(r[8]), o2: j(r[0]), o3: j(r[9]),
    ...Object.fromEntries(COLS.map((_, i) => ['i' + (i + 1), r[i + 1] ? j(r[i + 1]) : ''])) })) });
const node = (id: string) => base.nodes.find((n: any) => n.id === id);
node('input').content = { schema: schema(AX) };
node('table').content.passThrough = false;
node('output').content = { schema: schema({ verdict: ['plan', 'ask', 'cannot', 'unavailable', U],
  rule: ROWS.map((r) => r[0]!), say: SAYS }) };
export const FRONT_DOOR_JDM: Record<string, unknown> = base;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const FRONT_PROGRAM_SHA = sha(FRONT_PROGRAM);
const TABLE = { id: FRONT_DOOR_TABLE, version: 1, sha: sha(j(FRONT_DOOR_JDM)) };
const ZEN_PKG = '@gorules/zen-engine/package.json';
const ENGINE = { zen: require(ZEN_PKG).version as string, datalog: 'ts' };
const yn = (b: unknown) => (b ? 'yes' : 'no');
let decision: any = null;
/** The one ZEN call: the schemas throw on a smuggled or out-of-domain fact, or a bad output row. */
async function zen(point: Record<string, unknown>) {
  decision ??= new ZenEngine().createDecision(new ZenDecisionContent(FRONT_DOOR_JDM));
  const r = await decision.evaluate(point, { trace: true });
  return { ...r.result, rule_trace: matchedRuleId(r.trace) } as Record<string, string>;
}

type Tuples = Record<string, any[][]>;
/** Goal and catalogue as observed tuples: rows of one class signature are ONE group; ids stay. */
function edb(goal: any, cat: any): Tuples {
  const o: Tuples = Object.fromEntries(Object.keys(FRONT_OBSERVED).map((k) => [k, []]));
  const groups = new Map<string, string>();
  const of = new Map<string, string>();
  cat.rows.forEach((r: any, i: number) => {
    const off = Array.isArray(r.off) ? [...r.off].sort() : [];
    const listed = yn(cat.listed.includes(r.id));
    const sig = j([r.kind, r.effect ?? 'none', yn(r.ready), [...r.covers].sort(), off, listed]);
    if (!groups.has(sig)) {
      const S = 'g' + groups.size;
      groups.set(sig, S);
      o.grp!.push([S, r.kind, r.effect ?? 'none', yn(r.ready), listed]);
      o.grp_first!.push([S, i + 1]);
      r.covers.forEach((c: string) => o.grp_covers!.push([S, c]));
      off.forEach((w: string) => o.grp_off!.push([S, w]));
    }
    of.set(r.id, groups.get(sig)!); // a duplicate id across kinds: the LAST row wins,
  });
  goal.needs.forEach((n: any, i: number) => {
    o.need!.push(['n' + i, n.reach, n.effect, yn(n.account)]);
    n.by.forEach((id: string, p: number) => {
      o.named!.push(['n' + i, p + 1, id]);
      if (of.has(id)) o.id_grp!.push([id, of.get(id)!]);
    });
  });
  o.id_grp = [...new Map(o.id_grp!.map((t) => [t[0], t])).values()];
  o.world!.push(['web', yn(cat.web)], ['overflow', yn(cat.overflow > 0)]);
  o.unclassified_tool = cat.unclassified.map((t: string) => [t]);
  return o;
}

/** The old `chk` and the flags, read back from one complete evaluation; a bad read-back throws. */
function readBack(goal: any, cat: any, ev: any) {
  const all = (p: string, N: string) => ev.db.all(p).filter((t: any[]) => t[0] === N) as any[][];
  const byId = new Map<string, any>(cat.rows.map((r: any) => [r.id, r]));
  const chk: any = { states: [], unverified: [], unknownIds: [], mismatch: [] };
  const via: string[] = [];
  goal.needs.forEach((n: any, i: number) => {
    const N = 'n' + i;
    const [v, sat, off] = [all('via', N), all('first_sat', N), all('first_off', N)];
    if (all('state', N).length !== 1 || v.length !== 1 || sat.length > 1 || off.length > 1) {
      throw new Error('read-back');
    }
    const row = (id: string) => byId.get(id);
    const ord = all('off_class', N).map((t) => t[1] as number).sort((a, b) => a - b)[0]!;
    const st: Record<string, () => any> = {
      s1: () => ({ s: 'SAT', via: row(sat[0]![1]).kind, id: sat[0]![1] }),
      s2: () => ({ s: 'SAT', via: 'local' }),
      s3: () => ({ s: 'UNAVAILABLE', id: off[0]![1], why: row(off[0]![1]).off, named: true }),
      s4: () => ({ s: 'SAT', via: 'web' }),
      s5: () => ({ s: 'SAT', via: 'mcp-unlisted' }),
      s6: () => ({ s: 'UNAVAILABLE', id: cat.rows[ord - 1].id, why: cat.rows[ord - 1].off,
        named: false }),
      blocked: () => ({ s: 'BLOCKED' }),
    };
    via.push(v[0]![1]);
    const x = st[v[0]![1]]!();
    chk.states.push({ facet: n.facet, ...x });
    if (x.via === 'mcp') chk.unverified.push(x.id);
    if (x.via === 'mcp-unlisted') chk.unverified.push('mcp-unlisted');
  });
  const by = (p: string) => (ev.db.all(p) as any[][])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  chk.unknownIds = by('unknown_id').map((t) => t[2]);
  chk.mismatch = by('mismatch').map((t) => ({ facet: goal.needs[+t[0].slice(1)].facet, id: t[2] }));
  const fl = new Set((ev.db.all('flag') as string[][]).map((t) => t[0]));
  const flags = { any_sat: fl.has('any_sat'), any_unavail: fl.has('any_unavail'),
    has_need: fl.has('has_need'), unclassified: fl.has('unclassified') };
  return { chk, via, flags };
}

/** What a trace line may say of the facts: enums, shapes, per-record aliases; no id, no word. */
function traceFacts(goal: any, o: Tuples) {
  const al = new Map<string, string>();
  const A = (id: string) => al.get(id) ?? (al.set(id, 'i' + al.size), al.get(id)!);
  const of = (p: string, S: unknown) => o[p]!.filter((t) => t[0] === S).map((t) => t[1]);
  const groups = o.grp!.map(([g, kind, effect, ready, listed]) => ({ g, kind, effect, ready, listed,
    covers: of('grp_covers', g), off: of('grp_off', g) }));
  const named = o.named!.map(([need, pos, id]) => ({ need, pos, alias: A(id),
    grp: of('id_grp', id)[0] ?? null }));
  const needs = goal.needs.map((n: any) => ({ reach: n.reach, effect: n.effect,
    account: n.account, by: n.by.map(A) }));
  const world = { groups, named, web: o.world![0]![1], overflow: o.world![1]![1],
    unclassified: o.unclassified_tool!.length };
  return { A, facts: { goal: { kind: goal.kind, needs }, world } };
}

type Sink = { write(line: object): unknown };
export function createFrontChain(opts: { sink?: Sink } = {}) {
  const checked = datalog.checkProgram(datalog.parseProgram(FRONT_PROGRAM), FRONT_OBSERVED, {});
  const PROGRAM = { sha: FRONT_PROGRAM_SHA, clauses: checked.program.clauses.length };
  const chain: any = { evaluate: (c: any, ctx: any) => datalog.evaluate(c, ctx), zen,
    /** One evaluation = one trace line, failure paths too (lm not ok: no goal, no catalogue). */
    async run({ goal = null, cat = null, lm = 'ok', runId = null, case: cs = null,
      at = Date.now(), lmInfo = null }: any) {
      const t0 = performance.now();
      let state = 'ok';
      let r: any = { chk: null, flags: {} };
      let facts: any = null;
      let derived: any = null;
      let limits: any = { complete: true, retried: false };
      if (lm === 'ok') {
        try {
          const ctx = { host: {}, observed: edb(goal, cat) };
          const tf = traceFacts(goal, ctx.observed);
          facts = tf.facts;
          let ev = chain.evaluate(checked, ctx);
          if (!ev.complete) { limits.retried = true; ev = chain.evaluate(checked, ctx); }
          if (!ev.complete) {
            state = 'limit';
            limits = { complete: false, limit: ev.limit, retried: true };
          } else {
            r = readBack(goal, cat, ev);
            derived = { flags: r.flags, unknownIds: r.chk.unknownIds.length, limits,
              mismatch: r.chk.mismatch.length, unverified: r.chk.unverified.length,
              states: r.chk.states.map((s: any, i: number) => ({ need: 'n' + i, state: s.s,
                via: r.via[i], ...(s.id === undefined ? {} : { alias: tf.A(s.id) }),
                ...(s.why ? { why: s.why } : {}),
                ...(s.named === undefined ? {} : { named: s.named }) })) };
          }
        } catch { state = 'fault'; }
        if (state !== 'ok') { r = { chk: null, flags: {} }; derived = { limits }; }
      }
      const mid = performance.now();
      const f = r.flags;
      const input = { lm, chain: state, unclassified: yn(f.unclassified),
        kind: goal?.kind ?? 'work', has_need: yn(f.has_need), any_sat: yn(f.any_sat),
        any_unavail: yn(f.any_unavail) };
      let z: Record<string, string> = {};
      let threw = false;
      try { z = await chain.zen(input); } catch { threw = true; }
      const bad = threw || z.rule !== z.rule_trace || !ROWS.some((x) => x[0] === z.rule);
      if (bad) {
        z = { verdict: U, rule: threw ? 'caller:zen-threw' : 'caller:rule-mismatch',
          say: 'unknown_fault', rule_trace: z.rule_trace ?? '' };
      }
      const line = { v: 1, at, runId, ...(cs ? { case: cs } : {}),
        hash: sha(j([1, facts, TABLE.sha, PROGRAM.sha, ENGINE])), lm: lmInfo, facts, derived,
        input, table: TABLE, program: PROGRAM, engine: ENGINE, verdict: z.verdict, rule: z.rule,
        rule_trace: z.rule_trace, say: z.say, rule_ok: !bad,
        us: { datalog: mid - t0, zen: performance.now() - mid } };
      const trace = JSON.parse(j(line));
      const write = opts.sink ? await opts.sink.write(trace) : null;
      return { chk: r.chk, verdict: z.verdict, say: z.say, rule: z.rule, trace, write };
    } };
  return chain;
}
