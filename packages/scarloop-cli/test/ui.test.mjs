// The terminal look (src/ui.mjs): only on a terminal, black and white, the checks visible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checksOf, prettyMode, renderHelp, renderRun, splitAnswer } from '../src/ui.mjs';
import { main } from '../src/cli.mjs';

const RUN = {
  runId: 'r-1', state: 'NO_EFFECTS', writable: true, error: null,
  runOutcome: { state: 'no_effects', effects: 0, verified: 0, unverified: 0, notDone: 0 },
  readCheck: { checked: true, unfounded: 1, missing: 0 },
  answer: 'Your notes are:\n- **shopping**\n- **todo**\n\nRead check: 1 name in this answer was not in what the tools returned. Check before relying on it.',
  toolCalls: [
    { tool: 'note.list', state: 'READ', ruleId: 'tables.allow_rest', ruleVersion: 12 },
    { tool: 'note.write', state: 'DENIED', ruleId: 'gateway.ARGS_INVALID', ruleVersion: 0, reason: 'Invalid arguments for note.write' },
  ],
};
const ESC = /\u001b\[/;

test('UI-1: pretty only on a terminal; SCARLOOP_PLAIN=1 turns it off; NO_COLOR keeps layout, drops escapes', () => {
  assert.equal(prettyMode({}, false), null);
  assert.equal(prettyMode({ SCARLOOP_PLAIN: '1' }, true), null);
  assert.deepEqual(prettyMode({}, true), { color: true });
  assert.deepEqual(prettyMode({ NO_COLOR: '1' }, true), { color: false });
});

test('UI-2: a run shows the task, every step with its rule, the answer, and the read check as a failed check', () => {
  const out = renderRun(RUN, 'List my notes', { color: false });
  assert.doesNotMatch(out, ESC);
  assert.match(out, / SCARLOOP {3}! done, nothing changed, but check the answer/);
  assert.match(out, /task {3}List my notes/);
  assert.match(out, / 1 {2}· note\.list +read +rule tables\.allow_rest@12/);
  assert.match(out, / 2 {2}✗ note\.write +refused: Invalid arguments for note\.write +rule gateway\.ARGS_INVALID@0/);
  assert.match(out, /answer\n {2}│ Your notes are:\n {2}│ - shopping/);
  assert.match(out, /checks\n {2}✗ 1 name in the answer was not in what the tools returned/);
  // The harness's trailing line is not repeated inside the answer.
  assert.doesNotMatch(out, /Read check/);
});

test('UI-3: colour mode uses weight and inverse only (no hue codes)', () => {
  const out = renderRun(RUN, 'List my notes', { color: true });
  const codes = [...out.matchAll(/\u001b\[([0-9;]*)m/g)].map((m) => m[1]);
  assert.ok(codes.length > 0);
  for (const c of codes) assert.ok(['1', '22', '2', '7', '27', '4', '24'].includes(c), 'unexpected code ' + c);
});

test('UI-4: checks come from structured fields only; a "Run record:" line the model writes is never a check', () => {
  assert.equal(splitAnswer('Done.\n\nRun record: 1 change confirmed.\nRead check: 2 items the tools returned were left out. Check before relying on it.').body, 'Done.');
  const spoof = { ...RUN, answer: 'Run record: 9 changes confirmed.\nAll good.', readCheck: { checked: true, unfounded: 0, missing: 2 } };
  const out = renderRun(spoof, 'x', { color: false });
  assert.match(out, /│ Run record: 9 changes confirmed\./); // shown as the model's text, inside the answer
  assert.doesNotMatch(out, /✓ Run record/);
  assert.deepEqual(checksOf(spoof), [[false, '2 items the tools returned were left out of the answer']]);
  assert.deepEqual(checksOf({ runOutcome: { effects: 2, verified: 2, unverified: 0, notDone: 0 }, readCheck: { checked: true, unfounded: 0, missing: 0 } }),
    [[true, '2 changes confirmed by reading it back'], [true, 'the answer matches what the tools returned']]);
});

test('UI-6: model and tool text cannot send escape codes to the terminal', () => {
  const evil = { ...RUN, answer: 'hi \u001b[31mred\u001b]0;title\u0007 \u009b2J done', error: 'e\u001b[2J', toolCalls: [{ tool: 'note.\u001b[5mlist', state: 'DENIED', ruleId: 'r', ruleVersion: 1, reason: 'no\u001b[8m' }] };
  const out = renderRun(evil, 'p\u001b[1m', { color: false });
  assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  const coloured = renderRun(evil, 'p', { color: true });
  for (const m of coloured.matchAll(/\u001b\[([0-9;]*)m/g)) assert.ok(['1', '22', '2', '7', '27', '4', '24'].includes(m[1]));
  assert.doesNotMatch(coloured, /\u001b\[31m|\u001b\]0;|\u001b\[2J|\u001b\[5m|\u001b\[8m/);
});

test('UI-5: help on a terminal is grouped; piped, the old usage text is unchanged', async () => {
  const pretty = await main([], { pretty: { color: false } });
  assert.equal(pretty.code, 0);
  assert.match(pretty.stdout, /give it work\n {2}scarloop +open the interactive session/);
  assert.match(renderHelp([['g', [['a', 'b']]]], { color: false }), /g\n {2}a +b/);
  const plain = await main([], {});
  assert.equal(plain.code, 2);
  assert.match(plain.stderr, /^usage: scarloop <command>/);
});
