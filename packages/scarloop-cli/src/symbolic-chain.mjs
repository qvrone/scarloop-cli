// Every chain the console runs is built here, so one seam table (deps.symbolicSeams, never set in production) can
// break any.
import { buildCatalogue } from './front-door.mjs';

let closedBundle = null;
export async function closed() {
  closedBundle ??= await import('../dist/front-chain.mjs').catch(() => null);
  if (!closedBundle) throw Object.assign(new Error('not built: run npm run build'), { exit: 2 });
  return closedBundle;
}

// ctx = {item: A..H | decide | replay | oracle, case}; o = {sink, rt (the other bundle), mutate (a probe's break)}
export async function makeChain(deps, ctx, o = {}) {
  const c = (o.rt ?? await closed()).createFrontChain(o.sink ? { sink: o.sink } : {});
  const S = deps.symbolicSeams ?? {};
  o.mutate?.(c);
  if (S.evaluate) c.evaluate = S.evaluate(c.evaluate, ctx);
  if (S.zen) c.zen = S.zen(c.zen, ctx);
  const kept = [];
  const e = c.evaluate;
  c.evaluate = (k, x) => { const ev = e(k, x); kept[0] = [k, x, ev]; return ev; };
  c.kept = kept;
  return c;
}

// one run: a limit is re-run ONCE, alone (a loaded Mac is no fault); a fault is never retried
export async function exec(deps, ctx, args, o = {}) {
  const go = async () => { const c = await makeChain(deps, ctx, o); return { c, r: await c.run({ lm: 'ok', ...args }) }; };
  let x = await go();
  let rerun = false;
  if (x.r.trace.input.chain === 'limit') {
    if (deps.symbolicSeams?.canRerun?.(ctx) === false) return { ...x, t: x.r.trace, nr: true };
    x = await go();
    rerun = true;
  }
  const t = x.r.trace;
  return { ...x, t, rerun, limit: t.input.chain === 'limit', fault: t.input.chain === 'fault', ruleBad: t.rule_ok === false };
}

// sealed cases in their structured form (the golden's {s, list})
export const structFacts = (s = {}) => ({ tools: [...(s.t ?? []).map((name) => ({ name, risk: 'read' })), ...(s.tw ?? []).map((name) => ({ name, risk: 'write' }))],
  coding: [], mcp: (s.m ?? []).map(([name, trusted]) => ({ name, trusted })), canWrite: s.cw ?? true, writable: s.wr ?? true,
  mode: s.md ?? 'edit', acp: [], connectors: [] });
export const structGoal = (list) => ({ v: 1, kind: 'work', summary: 'a sealed case', success: [],
  needs: list.map(([reach, effect, account, by], i) => ({ facet: 'need_' + i, why: 'sealed case', reach, effect, account, by })) });
export const caseArgs = (c) => (c.lm ? { goal: null, cat: null, lm: c.lm }
  : { goal: structGoal(c.list), cat: buildCatalogue(structFacts(c.s)), lm: 'ok' });

export const strip = ({ at, us, runId, case: c, lm, ...l }) => l;
// not an answer: the engine faulted, hit its limit, or the table call failed
export const faultOf = (t) => (t.input.chain === 'fault' ? 'fault' : t.input.chain === 'limit' ? 'limit' : t.rule_ok === false ? 'rule' : null);

const fa = (p, a) => `${p}(${a.map((v) => JSON.stringify(v)).join(',')})`;
const one = (n) => (n.kind === 'fact' ? fa(n.pred, n.args) + ' observed' : n.kind === 'absent' ? 'no ' + fa(n.pred, n.pattern.map((v) => v ?? '_'))
  : n.kind === 'builtin' ? (n.negated ? 'not ' : '') + fa(n.pred, n.args) : n.kind === 'cmp' ? `${n.left} ${n.op} ${n.right}` : fa(n.pred, n.args));
// a derived fact down its FIRST derivation, on one line: a <- b <- c <- observed leaves
export function chainOf(n) {
  const path = [];
  for (let x = n; x?.kind === 'derived'; x = x.children.find((c) => c.kind === 'derived')) {
    path.push(fa(x.pred, x.args));
    if (!x.children.some((c) => c.kind === 'derived')) path.push(x.children.map(one).join(' + '));
  }
  return path.length ? path.join(' <- ') : one(n);
}
export function treeLines(n, max = 14, ind = '', out = []) {
  if (out.length >= max) return out;
  out.push(`${ind}- ${one(n)}${n.kind === 'derived' ? `   [rule #${n.rule}]` : ''}`);
  if (n.kind === 'derived') for (const c of n.children) treeLines(c, max, ind + '    ', out);
  return out;
}
export function rulesOf(n, seen = new Set()) {
  if (n?.kind === 'derived' && !seen.has(n)) { seen.add(n); n.children.forEach((c) => rulesOf(c, seen)); }
  return [...new Set([...seen].map((x) => x.rule))];
}
// a clause as the program text writes it (formatClause spaces the commas inside brackets)
export const clauseText = (datalog, checked, i) => `#${i} ${datalog.formatClause(checked.program.clauses[i]).replace(/\([^()]*\)/g, (m) => m.replace(/, /g, ','))}`;
