// program mutation: every single body-literal drop, clause drop, constant swap, comparison flip and negation toggle of
// the PRINTED program, and the check that kills each. Shared by the bench runner (it prints and gates the score) and
// by the mutation test.
import { isDeepStrictEqual } from 'node:util';

const swap = { read: 'write', write: 'read', yes: 'no', no: 'yes', s1: 's2', s2: 's3', s3: 's4',
  s4: 's5', s5: 's6', s6: 's1' };
const flip = { '<': '>', '>': '<', '!=': '=', '=': '!=' };
const termsOf = (c) => [...c.head.args,
  ...c.body.flatMap((l) => (l.kind === 'atom' ? l.atom.args : [l.left, l.right]))];

export function mutants(program) {
  const out = [];
  const fresh = (id, f) => { const p = structuredClone(program); f(p); out.push({ id, p }); };
  program.clauses.forEach((c, i) => {
    fresh('drop-clause:' + i, (p) => p.clauses.splice(i, 1));
    c.body.forEach((l, j) => {
      fresh(`drop-lit:${i}:${j}`, (p) => p.clauses[i].body.splice(j, 1));
      const at = (p) => p.clauses[i].body[j];
      if (l.kind === 'atom') fresh(`neg:${i}:${j}`, (p) => { at(p).negated = !l.negated; });
      if (l.kind === 'cmp') fresh(`cmp:${i}:${j}`, (p) => { at(p).op = flip[l.op] ?? l.op; });
    });
    termsOf(c).forEach((t, k) => {
      if (t.kind === 'const' && swap[t.value]) {
        fresh(`const:${i}:${k}`, (p) => { termsOf(p.clauses[i])[k].value = swap[t.value]; });
      }
    });
  });
  return out;
}

/** How many via and state tuples are not exactly one per need (0 = stage exclusion holds). */
export const violations = (ev, n) => {
  const c = (p) => ev.db.all(p).reduce((m, [x]) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});
  return ['via', 'state'].filter((p) => Object.keys(c(p)).length !== n
    || Object.values(c(p)).some((k) => k !== 1)).length;
};

/**
 * killer(m, onlyExclusion) names the check that kills mutant m, or null when it survives.
 *  A case is
 *  {ctx, goal, cat, chk, n, verdict}: the facts, and the reference's whole chk and verdict.
 */
export function killer({ datalog, observed, chain, cases }) {
  return async (m, onlyExclusion) => {
    let checked;
    try { checked = datalog.checkProgram(m.p, observed, {}); }
    catch { return onlyExclusion ? 0 : 'refused'; }
    chain.evaluate = (_c, ctx) => datalog.evaluate(checked, ctx);
    // cheap checks first: a limit, stage exclusion, the state of every need
    for (const c of cases) {
      const ev = datalog.evaluate(checked, c.ctx);
      if (!ev.complete) return 'limit';
      if (violations(ev, c.n)) return 'exclusion';
      if (onlyExclusion) continue;
      const st = Object.fromEntries(ev.db.all('state'));
      if (c.chk.states.some((x, i) => st['n' + i] !== x.s)) return 'state';
    }
    if (!onlyExclusion) for (const c of cases) {
      const r = await chain.run({ goal: c.goal, cat: c.cat, lm: 'ok' });
      if (r.trace.input.chain !== 'ok') return r.trace.input.chain;
      if (!isDeepStrictEqual(r.chk, c.chk) || r.verdict !== c.verdict) return 'differs';
    }
    return null;
  };
}

/** The gate: the survivors must EQUAL the committed list both ways, and killed/total the score. */
export function gate(all, survivors, spec) {
  const want = spec.equivalentMutants.map((e) => e.id).sort();
  const got = [...survivors].sort();
  const score = `${all.length - got.length}/${all.length}`;
  const bad = [];
  if (all.length <= 150) bad.push('mutation: only ' + all.length + ' mutants');
  const extra = got.filter((x) => !want.includes(x));
  const gone = want.filter((x) => !got.includes(x));
  if (extra.length) bad.push('mutation: new survivors ' + extra);
  if (gone.length) bad.push('mutation: listed equivalents now killed ' + gone);
  if (score !== spec.mutationGate) {
    bad.push(`mutation: score ${score}, committed ${spec.mutationGate}`);
  }
  return { score, killed: all.length - got.length, total: all.length, survivors: got, bad };
}
