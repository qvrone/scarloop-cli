// / D7.4: answers as observed facts and the model's Datalog checks over them (guards S6, S15, S18).
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateQsolve } from '../src/solver/qsolve.mjs';
import { checkAssignment } from '../src/solver/check.mjs';
import { ANSWER_FACTS_LIMIT, answerFacts, observedSchemaFor, runDatalogCheck } from '../src/solver/facts-out.mjs';

const HAVE_BUNDLE = existsSync(fileURLToPath(new URL('../dist/front-chain.mjs', import.meta.url)));
const NO_BUNDLE = 'dist/front-chain.mjs is missing in this checkout (run npm run build): the Datalog checks need the built engine';

const HASH = 'a'.repeat(64);

// A small rota: two people, two shifts, each shift needs exactly one person; `load` counts each person's shifts.
const ROTA_FACTS = {
  relations: {
    person: { args: ['p'], rows: [['ravi'], ['mina']] },
    shift: { args: ['s'], rows: [['mon_am'], ['mon_pm']] },
    assignable: { args: ['p', 's'], rows: [['ravi', 'mon_am'], ['ravi', 'mon_pm'], ['mina', 'mon_am'], ['mina', 'mon_pm']] },
    senior: { args: ['p'], rows: [['ravi']] },
    people: { args: ['p'], rows: [['ravi'], ['mina']] },
  },
};
const ROTA_MODEL = {
  schema: 'qsolve/1',
  families: [
    { family: 'works', over: 'assignable', kind: 'bool' },
    { family: 'load', over: 'person', kind: { int: [0, 2] } },
  ],
  constraints: [
    { name: 'one_per_shift', for_each: [{ rel: 'shift', bind: ['s'] }], kind: 'exactly_one', family: 'works', args: ['_', 's'] },
    {
      name: 'load_counts',
      for_each: [{ rel: 'person', bind: ['p'] }],
      kind: 'linear',
      terms: [[1, 'load', ['p']], [-1, 'works', ['p', 's'], { sum_over: { rel: 'shift', bind: ['s'] } }]],
      op: '==',
      rhs: 0,
    },
  ],
};
// works: 0 ravi/mon_am, 1 ravi/mon_pm, 2 mina/mon_am, 3 mina/mon_pm; load: 4 ravi, 5 mina.
const ROTA_VALUES = { 0: 1, 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 };

function rotaAnswer(extra = {}) {
  const v = validateQsolve(ROTA_MODEL, ROTA_FACTS);
  assert.equal(v.ok, true, JSON.stringify(v));
  const chk = checkAssignment(v.ground, ROTA_VALUES, null);
  assert.equal(chk.verdict, 'checked', JSON.stringify(chk.violations));
  return answerFacts({ runId: 'run1', tool: 'scarloop_solve', status: 'feasible', factsOrigin: 'not_seen_written_in_this_job', ground: v.ground, values: ROTA_VALUES, objective: null, clashNames: [], ...extra });
}

const check = (program, extra = {}) => runDatalogCheck({ program, facts: ROTA_FACTS, answer: rotaAnswer(), ...extra });

// ---- facts out (no engine needed) ----

test('D8: one relation per family with arity k+2, plus solver_run / solver_objective / solver_clash', () => {
  const a = rotaAnswer({ objective: '12', clashNames: ['one_per_shift', 'one_per_shift', 'load_counts'] });
  assert.equal(a.relations.sol_works.arity, 4);
  assert.equal(a.relations.sol_load.arity, 3);
  assert.deepEqual(a.relations.solver_run.rows, [['run1', 'scarloop_solve', 'feasible', 'unconfirmed']]);
  assert.deepEqual(a.relations.solver_objective.rows, [['run1', 12]]);
  assert.deepEqual(a.relations.solver_clash.rows, [['run1', 'one_per_shift'], ['run1', 'load_counts']]);
  assert.equal(a.truncated, 0);
  assert.equal(a.total, 1 + 1 + 2 + 2 + 2);
});

test('D8 / R2-5: a bool family emits only its TRUE rows; an int family emits every row, 0 included', () => {
  const a = rotaAnswer();
  assert.deepEqual(a.relations.sol_works.rows, [['run1', 'ravi', 'mon_am', 1], ['run1', 'mina', 'mon_pm', 1]]);
  assert.deepEqual(a.relations.sol_load.rows, [['run1', 'ravi', 1], ['run1', 'mina', 1]]);
  const ground = { vars: [{ i: 0, family: 'hours', args: ['ravi'], lo: 0, hi: 8 }, { i: 1, family: 'hours', args: ['mina'], lo: 0, hi: 8 }] };
  const b = answerFacts({ runId: 'r', tool: 'scarloop_solve', status: 'optimal', ground, values: { 0: 0, 1: 5 } });
  assert.deepEqual(b.relations.sol_hours.rows, [['r', 'ravi', 0], ['r', 'mina', 5]]);
});

test(`D8: at most ${ANSWER_FACTS_LIMIT} facts per answer; the rest are counted in truncated`, () => {
  const n = 6000;
  const vars = Array.from({ length: n }, (_, i) => ({ i, family: 'x', args: [`k${i}`], lo: 0, hi: 9 }));
  const values = Object.fromEntries(vars.map((v) => [String(v.i), 3]));
  const a = answerFacts({ runId: 'r', tool: 'scarloop_solve', status: 'optimal', ground: { vars }, values });
  const rows = Object.values(a.relations).reduce((s, r) => s + r.rows.length, 0);
  assert.equal(ANSWER_FACTS_LIMIT, 5000);
  assert.equal(a.total, 5000);
  assert.equal(rows, 5000);
  assert.equal(a.truncated, 1 + n - 5000);
  assert.equal(a.relations.solver_run.rows.length, 1, 'the run row is never the one dropped');
});

test('S15: unconfirmed by default; confirmed:true without a 64-hex hash is ignored', () => {
  for (const extra of [{}, { confirmed: true }, { confirmed: true, confirmationHash: 'abc' }, { confirmed: true, confirmationHash: 'g'.repeat(64) }, { confirmed: 'yes', confirmationHash: HASH }]) {
    const a = rotaAnswer(extra);
    assert.equal(a.confirmed, 'unconfirmed', JSON.stringify(extra));
    assert.equal(a.relations.solver_run.rows[0][3], 'unconfirmed', JSON.stringify(extra));
    assert.equal(a.refusedAsWriteInput, true, JSON.stringify(extra));
  }
});

test('S15: an answer built on a facts file the job itself wrote is unconfirmed and refused as a write input, even with a hash', () => {
  const own = rotaAnswer({ confirmed: true, confirmationHash: HASH, factsOrigin: 'agent_this_job' });
  assert.equal(own.confirmed, 'unconfirmed');
  assert.equal(own.relations.solver_run.rows[0][3], 'unconfirmed');
  assert.equal(own.refusedAsWriteInput, true);
  // The same call on a file the job did not write passes the hash seam, so the refusal above is the origin's doing.
  const other = rotaAnswer({ confirmed: true, confirmationHash: HASH, factsOrigin: 'not_seen_written_in_this_job' });
  assert.equal(other.confirmed, 'confirmed');
  assert.equal(other.refusedAsWriteInput, false);
});

test('S6: the per-call schema holds fact_*, sol_* and solver_* with their arities', () => {
  const s = observedSchemaFor(ROTA_FACTS, rotaAnswer());
  assert.equal(s.fact_people, 1);
  assert.equal(s.fact_assignable, 2);
  assert.equal(s.sol_works, 4);
  assert.equal(s.sol_load, 3);
  assert.equal(s.solver_run, 4);
  assert.equal(s.solver_objective, 2);
  assert.equal(s.solver_clash, 2);
  assert.ok(Object.isFrozen(s));
});

test('D7.4: a missing engine bundle gives unknown with a plain reason, never a verdict', async () => {
  const r = await check('done :- fact_person(P).', { bundleUrl: new URL('../dist/no-such-bundle.mjs', import.meta.url) });
  assert.equal(r.verdict, 'unknown');
  assert.match(r.reason, /not built/);
});

// ---- the model's Datalog checks (need dist/front-chain.mjs) ----

test('S6: a program that states sol_works, fact_people or solver_run is refused by checkProgram', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  const programs = [
    'sol_works("run1", "ravi", "mon_pm", 1).\ndone :- sol_works(R, "ravi", "mon_pm", 1).',
    'fact_people("ghost").\ndone :- fact_people("ghost").',
    'solver_run("run1", "scarloop_solve", "optimal", "confirmed").\ndone :- solver_run(R, T, S, "confirmed").',
  ];
  for (const program of programs) {
    const r = await check(program);
    assert.equal(r.verdict, 'unknown', program);
    assert.equal(r.refused, true, program);
    assert.match(r.reason, /observed by the harness; a program cannot state it/, program);
  }
});

test('S6: a reserved-prefix name the answer does not have is refused too', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  const r = await check('sol_ghost("a").\ndone :- sol_ghost("a").');
  assert.equal(r.verdict, 'unknown');
  assert.equal(r.refused, true);
  assert.match(r.reason, /kept for facts Scarloop observes/);
});

test('D7.4: a goal that holds over the rota answer is proven, with a proof down to observed facts', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  const program = [
    'covered(S) :- sol_works(R, P, S, 1).',
    'uncovered(S) :- fact_shift(S), not covered(S).',
    'some_uncovered :- uncovered(S).',
    'done :- solver_run(R, "scarloop_solve", T, C), not some_uncovered.',
  ].join('\n');
  const r = await check(program);
  assert.equal(r.verdict, 'proven', JSON.stringify(r));
  assert.ok(r.proof.words.length > 0);
  assert.equal(r.proof.tree.kind, 'derived');
  assert.ok(r.proof.words.some((w) => /\(observed\)/.test(w)), r.proof.words.join('\n'));

  const load = await check('done :- sol_load(R, "mina", 1).');
  assert.equal(load.verdict, 'proven', JSON.stringify(load));
});

test('D7.4: a goal that does not hold over the rota answer is failed', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  // The senior (ravi) does not work mon_pm in this answer; its false row was never emitted (bool, true-only).
  const r = await check('done :- fact_senior(P), sol_works(R, P, "mon_pm", 1).');
  assert.equal(r.verdict, 'failed', JSON.stringify(r));
  assert.ok(r.reason.length > 0);
});

// A cross join of fact_n with itself three times that can never hold (fact_none is empty).
const JOIN = 'done :- fact_n(A), fact_n(B), fact_n(C), fact_none(A, B, C).';
function joinFacts(n) {
  return {
    relations: {
      n: { args: ['v'], rows: Array.from({ length: n }, (_, i) => [i]) },
      none: { args: ['a', 'b', 'c'], rows: [] },
    },
  };
}
const emptyAnswer = () => answerFacts({ runId: 'r', tool: 'scarloop_solve', status: 'optimal', ground: { vars: [] }, values: {} });

test('S18: a check that hits the Datalog limit is unknown, never failed or proven', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  // Control: the same program over a few facts finishes and is failed, so the limit is what makes the big one unknown.
  const small = await runDatalogCheck({ program: JOIN, facts: joinFacts(3), answer: emptyAnswer() });
  assert.equal(small.verdict, 'failed', JSON.stringify(small));
  const big = await runDatalogCheck({ program: JOIN, facts: joinFacts(300), answer: emptyAnswer() });
  assert.equal(big.verdict, 'unknown', JSON.stringify(big));
  assert.ok(['limit', 'wall'].includes(big.stoppedBy), JSON.stringify(big));
  // Too many derived facts is a limit too.
  const derived = await runDatalogCheck({ program: 'triple(A, B, C) :- fact_n(A), fact_n(B), fact_n(C).\ndone :- triple(A, B, C), A < 0.', facts: joinFacts(300), answer: emptyAnswer() });
  assert.equal(derived.verdict, 'unknown', JSON.stringify(derived));
});

test('S18: with a tiny millis the worker is stopped at the wall limit and the check is unknown', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  const r = await runDatalogCheck({ program: JOIN, facts: joinFacts(300), answer: emptyAnswer(), millis: 1 });
  assert.equal(r.verdict, 'unknown', JSON.stringify(r));
  assert.ok(['wall', 'limit'].includes(r.stoppedBy), JSON.stringify(r));
});

test('S18: terminating the worker mid-run gives unknown', async (t) => {
  if (!HAVE_BUNDLE) return t.skip(NO_BUNDLE);
  const ac = new AbortController();
  const r = await runDatalogCheck({ program: JOIN, facts: joinFacts(300), answer: emptyAnswer(), millis: 60000, signal: ac.signal, onStart: () => ac.abort() });
  assert.equal(r.verdict, 'unknown', JSON.stringify(r));
  assert.equal(r.stoppedBy, 'terminated');
});
