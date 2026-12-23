// F3: agent.swarm's counts, the helpers that were not proven and why, and the helper rule sit in the head of its result
// (the part of a spilled result that always reaches the model).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as runtime from '../dist/runtime.mjs';
import { swarmSummary, swarmTool, swarmResult, SWARM_SUMMARY_CHARS, SWARM_WHY_CHARS, SWARM_HEAD_CHARS, SWARM_RESULT_BUDGET, SWARM_TOP_INSTRUCTIONS_CHARS, SWARM_BECAUSE_CHARS } from '../dist/runtime.mjs';

// Review Minor 9: the model reads a tool's result inside the agent's wrapper (libs/agent-runtime/src/agent.ts), so the
// head is measured with it.
const wrapped = (result) => JSON.stringify({ ok: true, outcome: 'success', value: result });
const WRAPPER = '{"ok":true,"outcome":"success","value":';

const helper = (i, over = {}) => ({ helper: i, proven: true, goal: { status: 'proven', because: [] }, endReason: 'done', ...over });
const notProven = (i, over = {}) => helper(i, { proven: false, goal: null, endReason: null, ...over });

const RULE = 'not given to helpers: a helper gets only the task its parent wrote';
// The longer of the two `next` texts in runtime/swarm-tool.ts.
const NEXT_NOT_PROVEN = 'Some helpers\' goals are not proven (see each one\'s goal.because): fix those parts yourself or start a smaller swarm for them.';
const NEXT_PROVEN = 'Every helper\'s goal is proven. Now run your own checks again and finish once your goal is proven.';
const NEXT = NEXT_NOT_PROVEN.length >= NEXT_PROVEN.length ? NEXT_NOT_PROVEN : NEXT_PROVEN;

test('SS-1: one helper of ten not proven is named with its reason', () => {
  const results = Array.from({ length: 10 }, (_, k) => (k === 3
    ? notProven(4, { goal: { status: 'not_proven', because: ['no test run of your own: ran(C, 0) is missing'] }, endReason: 'final_answer' })
    : helper(k + 1)));
  assert.equal(swarmSummary(results), '9 of 10 helpers proven; not proven: helper 4 (no test run of your own: ran(C, 0) is missing)');
});

test('SS-2: all proven', () => {
  assert.equal(swarmSummary(Array.from({ length: 10 }, (_, k) => helper(k + 1))), '10 of 10 helpers proven');
});

test('SS-3: the why order, the cut and control characters', () => {
  const one = (over) => swarmSummary([helper(1), notProven(2, over)]);
  const goal = { status: 'not_proven', because: ['the goal reason'] };
  assert.equal(one({ error: 'the error', goal, endReason: 'max_steps' }), '1 of 2 helpers proven; not proven: helper 2 (the error)');
  assert.equal(one({ goal, endReason: 'max_steps' }), '1 of 2 helpers proven; not proven: helper 2 (the goal reason)');
  assert.equal(one({ endReason: 'max_steps' }), '1 of 2 helpers proven; not proven: helper 2 (max_steps)');
  assert.equal(one({}), '1 of 2 helpers proven; not proven: helper 2 (no reason recorded)');
  const long = one({ error: 'a'.repeat(200) });
  const why = long.slice(long.indexOf('(') + 1, -1);
  assert.equal(why, 'a'.repeat(79) + '…');
  assert.equal(why.length, SWARM_WHY_CHARS);
  assert.equal(one({ error: 'bad\x00\n\tthing\x1b\x7f\x85!' }), '1 of 2 helpers proven; not proven: helper 2 (badthing!)');
});

test('SS-4: ten helpers, none proven, long errors: the summary and the rule stay in the head of the result', () => {
  const results = Array.from({ length: 10 }, (_, k) => notProven(k + 1, { error: 'e'.repeat(300), endReason: 'error', instructions: RULE }));
  const summary = swarmSummary(results);
  assert.ok(summary.length <= SWARM_SUMMARY_CHARS, `summary is ${summary.length} characters`);
  const m = summary.match(/; and (\d+) more not proven: see helpers$/);
  assert.ok(m, summary);
  const named = (summary.match(/helper \d+ \(/g) ?? []).length;
  assert.ok(named >= 1);
  assert.equal(named + Number(m[1]), 10);
  const obj = swarmResult(results, { waves: 1, seconds: 42, parentKeeps: [] });
  assert.equal(obj.summary, summary);
  assert.equal(obj.instructions, RULE);
  assert.equal(obj.next, NEXT);
  const json = wrapped(obj);
  assert.ok(json.startsWith(WRAPPER));
  const head = json.slice(0, SWARM_HEAD_CHARS);
  assert.ok(head.includes('"proven":0,"of":10'));
  assert.ok(head.includes(JSON.stringify(summary)));
  assert.ok(head.includes(RULE));
  assert.ok(json.indexOf('"next"') <= SWARM_HEAD_CHARS, `"next" at ${json.indexOf('"next"')}`);
});

test('SS-5: parts that fit the limit exactly are all named; one character more ends with "more"', () => {
  const build = (lastWhy) => [
    notProven(1, { error: 'a'.repeat(SWARM_WHY_CHARS) }),
    notProven(2, { error: 'b'.repeat(SWARM_WHY_CHARS) }),
    // (Two full whys, not three: with the wrapper counted the summary limit is 305, and three leave no room for helper 5.)
    notProven(4, { error: 'd' }),
    notProven(5, { error: lastWhy }),
  ];
  const shortest = swarmSummary(build('x'));
  assert.ok(!shortest.includes('more'));
  const fill = 1 + SWARM_SUMMARY_CHARS - shortest.length;
  assert.ok(fill >= 1 && fill <= SWARM_WHY_CHARS - 1, `fill ${fill}`);
  const exact = swarmSummary(build('x'.repeat(fill)));
  assert.equal(exact.length, SWARM_SUMMARY_CHARS);
  assert.ok(!exact.includes('more'));
  assert.ok(exact.endsWith(`helper 5 (${'x'.repeat(fill)})`));
  const over = swarmSummary(build('x'.repeat(fill + 1)));
  assert.match(over, /; and \d+ more not proven: see helpers$/);
  assert.ok(over.length <= SWARM_SUMMARY_CHARS);
});

// The worst case at every cap, in the tool's key order (runtime/swarm-tool.ts), with a quote and a backslash in every
// text field.
const REPLAY_RULE = 'replay or practice: read from the folder it runs in, and your own file, like your own run';
const text = (n, c) => {
  const s = `say "${c}" \\ `;
  return s + c.repeat(n - s.length);
};
function worstCase() {
  const helpers = Array.from({ length: 10 }, (_, k) => ({
    helper: k + 1, task: text(2000, 't'), owns: [`src/part_${k + 1}/a "b".js`, `test/part_${k + 1}.test.js`], wave: 10,
    dependsOn: k ? [k] : [1],
    proven: false, goal: { status: 'not_proven', because: [text(200, 'b'), text(200, 'c'), text(200, 'd')] },
    answer: text(2000, 'a'), endReason: 'final_answer', steps: 40, error: text(300, 'e'), instructions: REPLAY_RULE,
  }));
  return swarmResult(helpers, { waves: 10, seconds: 280, parentKeeps: ['ran(?,0), contains(?,"npm test")'] });
}

test('SS-6: agent.swarm declares its own result budget, and the worst case fits it with "next" in the head', () => {
  const tool = swarmTool(() => null, () => null, () => ({ ran: [], changed: [], read: [] }));
  assert.equal(tool.resultBudgetChars, SWARM_RESULT_BUDGET);
  assert.ok(REPLAY_RULE.length <= SWARM_TOP_INSTRUCTIONS_CHARS);
  const worst = worstCase();
  // The worst case really is the worst: the rule is at the top, the longer `next`, and yoursToRun.
  assert.equal(worst.instructions, REPLAY_RULE);
  assert.equal(worst.next, NEXT);
  assert.deepEqual(worst.yoursToRun, ['ran(?,0), contains(?,"npm test")']);
  const json = JSON.stringify(worst);
  assert.ok(json.length <= SWARM_RESULT_BUDGET, `${json.length} > ${SWARM_RESULT_BUDGET}`);
  const sent = wrapped(worst);
  assert.ok(sent.indexOf('"next"') <= SWARM_HEAD_CHARS, `"next" at ${sent.indexOf('"next"')}`);
  // The longest summary the limit allows, with the longest rule hoisted: "next" is still in the head.
  const longest = `"${'x'.repeat(SWARM_TOP_INSTRUCTIONS_CHARS - 2)}`;
  const atLimit = { proven: 10, of: 10, waves: 10, summary: `"${'s'.repeat(SWARM_SUMMARY_CHARS - 2)}`, instructions: longest, next: NEXT };
  assert.equal(JSON.stringify(atLimit.summary).length - 2, SWARM_SUMMARY_CHARS);
  assert.ok(wrapped(atLimit).indexOf('"next"') <= SWARM_HEAD_CHARS, `"next" at ${wrapped(atLimit).indexOf('"next"')}`);
});

test('SS-7: the head order', () => {
  assert.ok(wrapped(worstCase()).startsWith(WRAPPER + '{"proven":0,"of":10,"waves":'));
  assert.ok(JSON.stringify(worstCase()).startsWith('{"proven":0,"of":10,"waves":'));
});

const opts = { waves: 1, seconds: 3, parentKeeps: [] };

test('SS-8: the helper rule is hoisted to the top only when every helper carries the same one and it fits', () => {
  assert.equal(RULE.length, 66);
  const same = swarmResult(Array.from({ length: 3 }, (_, k) => helper(k + 1, { instructions: RULE })), opts);
  assert.equal(same.instructions, RULE);
  const json = JSON.stringify(same);
  assert.ok(json.indexOf('"instructions"') >= 0 && json.indexOf('"instructions"') < json.indexOf('"next"'));
  const different = swarmResult([helper(1, { instructions: RULE }), helper(2, { instructions: `${RULE}.` })], opts);
  assert.ok(!('instructions' in different));
  const oneWithout = swarmResult([helper(1, { instructions: RULE }), helper(2)], opts);
  assert.ok(!('instructions' in oneWithout));
  // A rule of JSON length L: a quote counts twice, so the string itself is one character shorter.
  const ofJsonLength = (L) => `"${'x'.repeat(L - 2)}`;
  const at = (L) => swarmResult([helper(1, { instructions: ofJsonLength(L) }), helper(2, { instructions: ofJsonLength(L) })], opts);
  assert.equal(JSON.stringify(ofJsonLength(SWARM_TOP_INSTRUCTIONS_CHARS)).length - 2, SWARM_TOP_INSTRUCTIONS_CHARS);
  assert.equal(at(SWARM_TOP_INSTRUCTIONS_CHARS).instructions, ofJsonLength(SWARM_TOP_INSTRUCTIONS_CHARS));
  assert.ok(!('instructions' in at(SWARM_TOP_INSTRUCTIONS_CHARS + 1)));
});

test('SS-9: the real key order', () => {
  const full = swarmResult([helper(1, { instructions: RULE }), helper(2, { instructions: RULE })], { waves: 1, seconds: 3, parentKeeps: ['ran(?,0)'] });
  assert.deepEqual(Object.keys(full), ['proven', 'of', 'waves', 'summary', 'instructions', 'next', 'seconds', 'yoursToRun', 'helpers']);
  const bare = swarmResult([helper(1), helper(2)], opts);
  assert.deepEqual(Object.keys(bare), ['proven', 'of', 'waves', 'summary', 'next', 'seconds', 'helpers']);
});

test('SS-10: a why cut where its 79th character is the first half of an emoji leaves no lone surrogate', () => {
  // 78 characters, then an emoji (two UTF-16 units: the 79th and 80th), then more: the cut keeps 79 units.
  const error = 'a'.repeat(78) + '\u{1F600}' + 'b'.repeat(40);
  assert.ok(/[\ud800-\udbff]/.test(error[78]));
  const summary = swarmSummary([helper(1), notProven(2, { error })]);
  const why = summary.slice(summary.indexOf('(') + 1, -1);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(why), JSON.stringify(why));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(summary));
  assert.ok(why.endsWith('…'), why);
  assert.equal(why, 'a'.repeat(78) + '…');
});

test('SS-11: a helper\'s result: because lines cut to 300, at most 3 kept, the answer cut to 2,000', () => {
  // Through the namespace, so the other tests still run while dist/runtime.mjs does not yet export it.
  const { swarmHelperResult } = runtime;
  assert.equal(typeof swarmHelperResult, 'function', 'swarmHelperResult must be exported from dist/runtime.mjs');
  assert.equal(SWARM_BECAUSE_CHARS, 300);
  const base = { helper: 3, task: 'do part 3', owns: ['src/c.js'], wave: 2, dependsOn: [1] };
  const r = swarmHelperResult(base, {
    goal: { status: 'not_proven', because: ['w'.repeat(1000), 'second', 'third', 'fourth'] },
    answer: 'A'.repeat(5000), endReason: 'final_answer', steps: [{ tool: 'file.read', outcome: 'success' }, { tool: 'file.write', outcome: 'success' }],
    outcome: null, instructions: RULE,
  });
  assert.equal(r.goal.because[0].length, 300);
  assert.equal(r.goal.because[0], 'w'.repeat(300));
  assert.deepEqual(r.goal.because.slice(1), ['second', 'third']);
  assert.equal(r.goal.because.length, 3);
  assert.equal(r.goal.status, 'not_proven');
  assert.equal(r.answer.length, 2000);
  assert.equal(r.answer, 'A'.repeat(2000));
  assert.equal(r.proven, false);
  assert.equal(r.steps, 2);
  assert.equal(r.endReason, 'final_answer');
  assert.equal(r.instructions, RULE);
  assert.deepEqual({ helper: r.helper, task: r.task, owns: r.owns, wave: r.wave, dependsOn: r.dependsOn }, base);
  // Proven, no answer, no goal report, no rule.
  const ok = swarmHelperResult(base, { goal: { status: 'proven', because: [] }, answer: '', endReason: 'final_answer', steps: [], outcome: null });
  assert.equal(ok.proven, true);
  assert.equal(ok.answer, null);
  assert.ok(!('instructions' in ok));
  const none = swarmHelperResult(base, { goal: null, answer: null, endReason: 'max_steps', steps: [], outcome: null });
  assert.equal(none.goal, null);
  assert.equal(none.proven, false);
});
