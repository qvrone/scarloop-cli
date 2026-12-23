// I7: the journal is the only state of a run, and FOLD reads it. Pure: no harness. Every test names what it is
// guarding; a test that cannot go red (the module being absent counts as red) is wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { need } from './need.mjs';

const REASONS = ['STOPPED_BY_PERSON', 'ENTRY_CANCELLED', 'TURN_CAP', 'DAY_TURN_CAP', 'WALL_CAP', 'PLAN_INVALID', 'PLAN_FAILED', 'ACP_TOOL_USED', 'PLAN_UNPAIRED',
  'SIGN_IN_STALE', 'AUDIT_DOWN', 'SPEC_CHANGED', 'TARGET_EXISTS', 'TARGET_UNREADABLE', 'STEP_REFUSED', 'STEP_UNVERIFIED', 'HELD_IN_DOUBT', 'EXECUTOR_ERROR',
  'RESUME_WINDOW_PASSED', 'RECOVERY_CAP', 'RECEIPT_MISMATCH'];
const L = (k, o = {}, t = 1000) => ({ k, t, ran: 0, ...o });
const fired = L('fired', { slotAt: 5, specHash: 'h' });
const plan = (steps = 1) => L('plan', { hash: 'p', pairLine: 'x', steps });
const begin = (i) => L('begin', { i, pre: null, planned: 'd' });
const end = (i, state = 'verified', o = {}) => L('end', { i, state, readback: 'd', lines: [], ...o });
const settle = L('settle', { receiptDigest: 'r' });

test('I7 job-fold: STOP_REASONS is exactly the closed list of doc 4.2 and has no HARNESS_STOPPING', async () => {
  const { STOP_REASONS } = await need('job-fold.mjs');
  assert.deepEqual([...STOP_REASONS].sort(), [...REASONS].sort());
  assert.equal(STOP_REASONS.includes('HARNESS_STOPPING'), false);
});

test('I7 job-fold: a stop line with HARNESS_STOPPING is refused (M6); so is any name outside the list; every listed name is accepted', async () => {
  const { validateLine } = await need('job-fold.mjs');
  assert.throws(() => validateLine(L('stop', { reason: 'HARNESS_STOPPING' })), /HARNESS_STOPPING|STOP_REASONS|reason/);
  assert.throws(() => validateLine(L('stop', { reason: 'I_FELT_LIKE_IT' })), /STOP_REASONS|reason/);
  assert.throws(() => validateLine(L('stop', {})), /reason/);
  for (const r of REASONS) assert.doesNotThrow(() => validateLine(L('stop', { reason: r })), r);
  assert.throws(() => validateLine(L('end', { i: 0, state: 'sort-of-done' })), /state/);
  assert.throws(() => validateLine(L('mystery', {})), /kind|unknown/);
});

test('I7 job-fold: only `settle` makes a run terminal: a stop with no settle is `settling`, all steps ended with no settle is `settling`', async () => {
  const { fold } = await need('job-fold.mjs');
  assert.equal(fold([fired, plan(1), begin(0), end(0), L('stop', { reason: 'STOPPED_BY_PERSON' })]).state, 'settling');
  assert.equal(fold([fired, plan(1), begin(0), end(0)]).state, 'settling');
  assert.equal(fold([fired, plan(1), begin(0), end(0), settle]).state, 'terminal');
  assert.equal(fold([fired, L('stop', { reason: 'PLAN_INVALID' })]).state, 'settling');
});

test('I7 job-fold: the states claimed, planning, executing, held, quarantined and damaged-in-memory are told apart from the lines alone', async () => {
  const { fold } = await need('job-fold.mjs');
  assert.equal(fold([]).state, 'claimed', 'an empty journal is a claimed run');
  assert.match(fold([fired]).state, /^(fired|planning)$/);
  assert.match(fold([fired, L('turn', { n: 1 })]).state, /^(fired|planning)$/);
  assert.equal(fold([fired, plan(2)]).state, 'executing');
  assert.equal(fold([fired, plan(2), begin(0), end(0)]).state, 'executing');
  assert.equal(fold([fired, plan(2), begin(0), end(0, 'held', { reason: 'HELD_IN_DOUBT' })]).state, 'held');
  assert.equal(fold([fired, plan(1), L('hold', { reason: 'RECEIPT_MISMATCH' })]).state, 'held', 'a run-level hold with no step');
  assert.equal(fold([fired, { garbage: '{"k":"tur' }, plan(1)]).state, 'quarantined', 'a line that does not parse in the MIDDLE quarantines the run');
  assert.notEqual(fold([fired, plan(1), { garbage: '{"k":"beg' }]).state, 'quarantined', 'a torn LAST line is repaired by the next append, not a quarantine');
});

test('I7 job-fold: a step is in doubt when it has a begin and no end; the first end per step wins; the first stop wins; a repeated plan is ignored; lines after settle are ignored', async () => {
  const { fold } = await need('job-fold.mjs');
  assert.deepEqual(fold([fired, plan(2), begin(0), end(0), begin(1)]).inDoubt, [1]);
  assert.deepEqual(fold([fired, plan(2), begin(0), end(0), begin(1), end(1)]).inDoubt, []);
  assert.equal(fold([fired, plan(1), begin(0), end(0, 'verified'), end(0, 'failed')]).steps[0].state, 'verified', 'first end wins');
  assert.equal(fold([fired, L('stop', { reason: 'TURN_CAP' }), L('stop', { reason: 'PLAN_FAILED' })]).reason, 'TURN_CAP', 'first stop wins');
  assert.equal(fold([fired, L('plan', { hash: 'one', pairLine: 'a', steps: 1 }), L('plan', { hash: 'two', pairLine: 'b', steps: 3 })]).plan.hash, 'one', 'a repeated plan is ignored');
  const after = fold([fired, plan(1), begin(0), end(0), settle, L('stop', { reason: 'WALL_CAP' }), begin(0)]);
  assert.equal(after.state, 'terminal');
  assert.equal(after.reason ?? null, null, 'nothing after the settle counts');
});

test('I7 job-fold: terminal kinds come from the stop reason and the steps: done, done_nothing, done_partial, stopped, capped, abandoned, failed', async () => {
  const { fold } = await need('job-fold.mjs');
  const kind = (...lines) => fold([fired, ...lines, settle]).kind;
  assert.equal(kind(plan(1), begin(0), end(0)), 'done');
  assert.equal(kind(plan(0)), 'done_nothing', 'zero steps: the plan said there is nothing to do, in its own words, never plain done');
  assert.equal(kind(L('inputs', { digests: ['a'], cut: [], unreadable: ['notes/x.md'], withheld: [] }), plan(1), begin(0), end(0)), 'done_partial');
  assert.equal(kind(L('inputs', { digests: ['a'], cut: ['notes/a.md'], unreadable: [], withheld: [] }), plan(1), begin(0), end(0)), 'done_partial');
  assert.equal(kind(L('inputs', { digests: [], cut: [], unreadable: [], withheld: ['notes/a.md'] }), plan(1), begin(0), end(0)), 'done_partial');
  for (const r of ['STOPPED_BY_PERSON', 'ENTRY_CANCELLED']) assert.equal(kind(L('stop', { reason: r })), 'stopped', r);
  for (const r of ['TURN_CAP', 'DAY_TURN_CAP', 'WALL_CAP']) assert.equal(kind(L('stop', { reason: r })), 'capped', r);
  for (const r of ['PLAN_INVALID', 'PLAN_FAILED', 'ACP_TOOL_USED', 'SPEC_CHANGED', 'STEP_REFUSED', 'EXECUTOR_ERROR']) assert.equal(kind(L('stop', { reason: r })), 'failed', r);
  assert.equal(kind(plan(1), begin(0), end(0, 'held', { reason: 'HELD_IN_DOUBT' }), L('stop', { reason: 'STOPPED_BY_PERSON' })), 'abandoned', 'a held run ended by job stop');
});

test('I6/I7 job-fold: `journal.recovered.jsonl` takes stop and settle for a quarantined or damaged run, and a settle in either file ends the run', async () => {
  const { fold } = await need('job-fold.mjs');
  const bad = [fired, { garbage: 'x' }, plan(1)];
  assert.equal(fold(bad, []).state, 'quarantined');
  const r = fold(bad, [L('stop', { reason: 'STOPPED_BY_PERSON' }), settle]);
  assert.equal(r.state, 'terminal', 'a bad journal cannot block the exit');
  assert.equal(r.kind, 'abandoned');
});

test('I7 job-fold: turns and recoveries are counted from the lines (the cap checks read them)', async () => {
  const { fold } = await need('job-fold.mjs');
  const f = fold([fired, L('turn', { n: 1 }), L('turn', { n: 2 }), L('recover', { n: 1 }), L('recover', { n: 2 })]);
  assert.equal(f.turns, 2);
  assert.equal(f.recovers, 2);
});
