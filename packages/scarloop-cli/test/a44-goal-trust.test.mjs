// A goal that is proven but whose proof has no positive evidence the harness SAW (a command's exit code, a changed or
// read file, a file check that is not negated) is flagged `ownOnly` and sent back once. The verdict itself (status,
// because) is unchanged. Unit checks through the built runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runtime = await import('../dist/runtime.mjs');

let seq = 0;
const runKey = (name) => `a44-${name}-${process.pid}-${++seq}`;
const none = () => ({ ran: [], changed: [], read: [] });

function project() {
  return realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-a44-')));
}

function judge(program, facts, dir) {
  const key = runKey('case');
  runtime.presetGoal(key, program, dir);
  const report = runtime.judgeGoal(key, facts, dir);
  assert.ok(report, 'a goal was set, so judgeGoal returns a report');
  return report;
}

test('T3 accepted with a seen leaf', () => {
  const dir = project();
  const r = judge('cmd("npm test").\ndone :- cmd(C), ran(C, 0).', { ...none(), ran: [['npm test', 0]] }, dir);
  assert.equal(r.status, 'proven');
  assert.equal(r.ownOnly, undefined);
  assert.equal(typeof r.trust, 'object');
  assert.equal(r.trust.positiveSeen, true);
});

test('T3 own-only is flagged', () => {
  const dir = project();
  for (const program of ['ok.\ndone :- ok, not changed("x").', 'ok :- 1 = 1.\ndone :- ok, not changed("x").']) {
    const r = judge(program, none(), dir);
    assert.equal(r.status, 'proven', program);
    assert.equal(r.ownOnly, true, program);
    assert.match(r.trustNote, /wrote yourself/, program);
  }
});

test('T3 guard still refuses', () => {
  const dir = project();
  assert.throws(() => runtime.checkGoalProgram('ok.\ndone :- ok.', dir));
});

test('T4 negated evidence is never positive', () => {
  const dir = project();
  for (const program of ['done :- not changed("x").', 'done :- not exists("nope").']) {
    const r = judge(program, none(), dir);
    assert.equal(r.status, 'proven', program);
    assert.equal(r.ownOnly, true, program);
  }
});

test('T4 a positive file check counts', () => {
  const dir = project();
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  const r = judge('done :- exists("a.txt").', none(), dir);
  assert.equal(r.status, 'proven');
  assert.equal(r.ownOnly, undefined);
});

test('T5 kept rule with helper facts', () => {
  const dir = project();
  const entry = {
    name: 'tests_pass', arity: 0, source: 'cmd("npm test").\ntests_pass :- cmd(C), ran(C, 0).',
    readBack: 'the tests pass', provenRuns: ['a', 'b'], firstSeen: 1,
  };
  const merged = runtime.withKeptRules('done :- tests_pass.', [entry]);
  assert.ok(merged.used.includes('tests_pass'));
  const passed = judge(merged.program, { ...none(), ran: [['npm test', 0]] }, dir);
  assert.equal(passed.status, 'proven');
  assert.equal(passed.ownOnly, undefined);
  const notRun = judge(merged.program, none(), dir);
  assert.equal(notRun.status, 'not_proven');
});

test('T1 status unchanged', () => {
  const dir = project();
  const r = judge('done :- ran(C, 0), contains(C, "npm test").', { ...none(), ran: [['npm test', 1]] }, dir);
  assert.equal(r.status, 'not_proven');
  assert.equal(r.trust, undefined);
});
