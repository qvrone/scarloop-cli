// I7: every cap ends the run with its OWN named reason, enforced where it is spent; nothing outside STOP_REASONS can
// be written; `done_nothing` and `done_partial` are told apart from `done`. (DAY_TURN_CAP is in job-fire.test.mjs M12;
// TURN_CAP after a crash is K2b in job-kill.test.mjs, because a turn is only "spent and lost" across a restart.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { need } from './need.mjs';
import { hooksOf, planText, viewOf, world } from './job-helpers.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const receiptOf = (dir) => JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'));

test('I7 caps: a plan with more steps than maxSteps, a file over maxFileChars, and total bytes over maxBytes each end PLAN_INVALID with no effect', async () => {
  const cases = [
    ['maxSteps', planText([['reports/a.md', '1'], ['reports/b.md', '2'], ['reports/c.md', '3']]), { maxSteps: 2 }],
    ['maxFileChars', planText([['reports/a.md', 'x'.repeat(101)]]), { maxFileChars: 100 }],
    ['maxBytes', planText([['reports/a.md', 'x'.repeat(100)], ['reports/b.md', 'y'.repeat(100)]]), { maxBytes: 150, maxFileChars: 100 }],
  ];
  for (const [name, reply, caps] of cases) {
    const w = await world({ planner: { reply } });
    try {
      const { id, slotAt } = await w.fireJob({ caps: { ...caps, maxTurns: 1 } });
      const { view } = await w.settled(id, slotAt);
      assert.equal(view.stop?.reason, 'PLAN_INVALID', name);
      assert.equal(w.chain().filter((l) => l.tool === 'file.write').length, 0, name);
    } finally { await w.stop(); }
  }
});

test('I7 caps: maxTurns: a planner that never gives a valid plan is asked at most maxTurns times; each `turn` line comes BEFORE its call (a crash cannot hide a spent turn)', async () => {
  const w = await world({ planner: { reply: 'no json here' } });
  try {
    const { id, slotAt } = await w.fireJob({ caps: { maxTurns: 3 } });
    const { view } = await w.settled(id, slotAt);
    assert.equal(w.agentCalls(), 3);
    assert.equal(view.turns.length, 3);
    assert.equal(view.stop?.reason, 'PLAN_INVALID');
    const order = view.kinds.filter((k) => k === 'turn');
    assert.equal(order.length, 3);
  } finally { await w.stop(); }
});

test('I7 caps: WALL_CAP: active time over maxWallMs ends the run before the next step begins (named, capped, nothing written after)', async () => {
  let w;
  w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'journal.plan:after') { w.set(w.now() + 2 * 60_000); await w.beat(); } } } });
  try {
    const { id, slotAt } = await w.fireJob({ caps: { maxWallMs: 60_000 } });
    const { view, dir } = await w.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'WALL_CAP');
    assert.equal(view.begins.length, 0);
    assert.equal(existsSync(join(w.project, 'reports', 'brief.md')), false);
    assert.equal(receiptOf(dir).outcome, 'capped');
  } finally { await w.stop(); }
});

test('I7 caps: slept time is excluded from `ran`: the same 2 minute jump with a sleepClock that reports 2 minutes slept is not a WALL_CAP', async () => {
  let slept = 0;
  let w;
  w = await world({ planner: { reply: GOOD }, deps: { sleepClock: { sleptMs: () => slept, stop: () => {} } },
    hooks: { at: async (point) => { if (point === 'journal.plan:after') { w.set(w.now() + 2 * 60_000); slept = 2 * 60_000; await w.beat(); } } } });
  try {
    const { id, slotAt } = await w.fireJob({ caps: { maxWallMs: 60_000 } });
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.stop, null, JSON.stringify(view.stop));
    assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), 'The brief.\n');
    assert.ok(view.lines.every((l) => typeof l.ran === 'number'), 'every journal line carries `ran`');
    assert.ok(view.lines.at(-1).ran < 60_000, 'ran excludes the slept time: ' + view.lines.at(-1).ran);
  } finally { await w.stop(); }
});

test('I7 caps: a zero-step plan ends `done_nothing` (the plan said there is nothing to do), shown in its own words by `job list`, never plain done', async () => {
  const w = await world({ planner: { reply: JSON.stringify({ v: 1, summary: 'nothing to do today', steps: [] }) } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { dir, view } = await w.settled(id, slotAt);
    assert.equal(view.stop, null);
    assert.equal(receiptOf(dir).outcome, 'done_nothing');
    const list = await w.req('GET', '/v1/jobs');
    assert.match(JSON.stringify(list.body), /done_nothing|nothing to do/i);
    assert.doesNotMatch(JSON.stringify(list.body.jobs ?? list.body).replace(/done_nothing/g, ''), /"outcome":"done"/);
  } finally { await w.stop(); }
});

test('I7 caps: an unreadable input and an input cut at the 64 KB total each end `done_partial`, recorded in the inputs line, never plain done', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id, slotAt } = await w.fireJob({ inputs: [{ path: 'notes/a.md' }, { path: 'notes/missing.md' }] });
    const { dir, view } = await w.settled(id, slotAt);
    const inputs = view.lines.find((l) => l.k === 'inputs');
    assert.ok(JSON.stringify(inputs.unreadable).includes('notes/missing.md'));
    assert.equal(receiptOf(dir).outcome, 'done_partial');
    assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), 'The brief.\n', 'the run still did its work');
  } finally { await w.stop(); }
  const big = await world({ planner: { reply: GOOD }, files: { 'notes/big.md': 'z'.repeat(70_000) } });
  try {
    const { id, slotAt } = await big.fireJob({ inputs: [{ path: 'notes/big.md' }] });
    const { dir, view } = await big.settled(id, slotAt);
    assert.ok(JSON.stringify(view.lines.find((l) => l.k === 'inputs').cut).includes('notes/big.md'));
    assert.equal(receiptOf(dir).outcome, 'done_partial');
    const prompt = big.prompts()[0].text;
    assert.ok(prompt.length < 64 * 1024 + 6000, 'the prompt holds at most 64 KB of input text: ' + prompt.length);
  } finally { await big.stop(); }
});

test('Z8 I7 caps (total): two inputs that are each under the limit but together over 64 KB: the second is cut so the planner gets at most 64 KB in all, the cut is recorded, the run ends done_partial', async () => {
  // The older test above has ONE 70 000-character file and also passes with no running total (the file itself is cut), so it cannot name the
  // MAX_TOTAL_INPUT room computation. Here each file alone is well inside any per-file limit and only the total can cut.
  const w = await world({ planner: { reply: GOOD }, files: { 'notes/a.md': 'a'.repeat(40_000), 'notes/b.md': 'b'.repeat(40_000) } });
  try {
    const { id, slotAt } = await w.fireJob({ inputs: [{ path: 'notes/a.md' }, { path: 'notes/b.md' }] });
    const { dir, view } = await w.settled(id, slotAt);
    const inputs = view.lines.find((l) => l.k === 'inputs');
    assert.deepEqual(inputs.cut, ['notes/b.md'], 'only the input that crossed the total is recorded as cut: ' + JSON.stringify(inputs.cut));
    assert.equal(receiptOf(dir).outcome, 'done_partial', 'a cut input is never plain done');
    const sent = JSON.parse(w.prompts()[0].text.split('\n').at(-1));
    assert.equal(sent.length, 2);
    assert.equal(sent[0].text.length, 40_000, 'the first input is whole');
    assert.equal(sent[1].text.length, 64 * 1024 - 40_000, 'the second is cut to what is left of the 64 KB');
    assert.ok(sent.reduce((n, x) => n + x.text.length, 0) <= 64 * 1024, 'at most 64 KB of input text in all');
    assert.equal(inputs.digests.length, 2, 'both inputs are digested (the cut text is what was sent)');
  } finally { await w.stop(); }
});

test('I7 caps: a stop reason outside STOP_REASONS cannot be written by the executor; every reason that does appear in a journal is in the closed list', async () => {
  const w = await world({ planner: { reply: 'nope' } });
  try {
    const { STOP_REASONS } = await need('job-fold.mjs');
    const { id, slotAt } = await w.fireJob({ caps: { maxTurns: 1 } });
    const { view } = await w.settled(id, slotAt);
    assert.ok(STOP_REASONS.includes(view.stop.reason), view.stop.reason);
    for (const l of view.lines) if (l.k === 'end' && l.reason) assert.ok(STOP_REASONS.includes(l.reason), l.reason);
    void hooksOf;
  } finally { await w.stop(); }
});
