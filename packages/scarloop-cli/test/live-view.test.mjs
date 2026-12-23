// The run's view (src/live-view.mjs): events in, lines out. These tests read plain strings, no terminal.
//   G1 a call that failed, was refused or did not read back is never drawn as done;
//   G2 a call that started and never reported is printed as "no result", never dropped;
//   G3 the pinned plan changes only when the harness let the plan.update through, and an unknown status is never ✓;
//   G4 the end line names a file as changed only when its own step was VERIFIED.
import test from 'node:test';
import assert from 'node:assert/strict';
import { styler } from '../src/ui.mjs';
import {
  ASK_OPTIONS, COLLAPSE_ROWS, DONE_STATES, askRows, collapse, createRunView, cutDisplay, finalPlan, fitRow, lostLine, markOf,
  planPanel, queuedRows, resultWord, runSummary, runningRows, sessionLine, stepDetail, stepHead,
} from '../src/live-view.mjs';

const s = styler(false);
const colour = styler(true);
const plan = (...statuses) => statuses.map((status, i) => ({ content: 'step ' + (i + 1), status }));
const step = (tool, state, extra = {}) => ({ type: 'step', tool, state, label: extra.label ?? 'x', ...extra });
const DIFF = { created: false, added: 3, removed: 1, rows: [{ n: 1, kind: '+', text: 'a' }], more: 0 };

test('LV-G1: only VERIFIED gets ✓; a failed, refused or unconfirmed call is never drawn as done', () => {
  assert.deepEqual(DONE_STATES, ['VERIFIED', 'READ']);
  assert.equal(markOf('VERIFIED', s), '✓');
  assert.equal(markOf('READ', s), '·');
  for (const state of ['FAILED', 'DENIED', 'UNCERTAIN', 'PENDING', 'SOMETHING_NEW', undefined]) {
    assert.notEqual(markOf(state, s), '✓', state + ' is not done');
    const line = stepHead(step('file.write', state, { label: 'a.md' }), 1200, s);
    assert.doesNotMatch(line, /✓|read back, matches/, state + ': ' + line);
  }
  assert.equal(stepHead(step('file.write', 'FAILED', { label: 'a.md' }), 1200, s), '  ✗ file.write  a.md  (1.2s)  failed');
  assert.equal(stepHead(step('file.write', 'DENIED', { label: 'a.md', reason: 'outside the project' }), null, s), '  ✗ file.write  a.md  refused: outside the project');
  assert.equal(stepHead(step('file.write', 'UNCERTAIN', { label: 'a.md' }), null, s), '  ? file.write  a.md  read-back did not match');
  assert.equal(stepHead(step('file.write', 'VERIFIED', { label: 'a.md', diff: DIFF }), 2100, s), '  ✓ file.write  a.md  (2.1s)  +3 −1  read back, matches');
  assert.equal(stepHead(step('shell.run', 'VERIFIED', { label: 'npm test' }), null, s), '  ✓ shell.run   npm test  ran');
  assert.equal(stepHead(step('file.read', 'READ', { label: 'a.md' }), null, s), '  · file.read   a.md');
  assert.equal(resultWord(step('plan.update', 'VERIFIED')), '', 'the plan is a note: no result words');
  assert.equal(resultWord(step('goal.set', 'READ')), '');
  // A note that was refused or failed still says so (and why); only a note that went through is silent.
  for (const tool of ['plan.update', 'goal.set']) {
    assert.equal(resultWord(step(tool, 'DENIED', { reason: 'not in read-only mode' })), 'refused: not in read-only mode', tool);
    assert.equal(resultWord(step(tool, 'DENIED')), 'refused', tool);
    assert.equal(resultWord(step(tool, 'FAILED')), 'failed', tool);
    assert.equal(resultWord(step(tool, 'UNCERTAIN')), 'not confirmed', tool);
  }
  assert.equal(stepHead(step('plan.update', 'DENIED', { label: '3/3 done', reason: 'no' }), null, s), '  ✗ plan.update 3/3 done  refused: no');
});

test('LV-G1 colour: done is green, failed is red, unconfirmed is yellow; without colour there is no escape code', () => {
  assert.equal(markOf('VERIFIED', colour), '\u001b[32m✓\u001b[39m');
  assert.equal(markOf('FAILED', colour), '\u001b[31m✗\u001b[39m');
  assert.equal(markOf('DENIED', colour), '\u001b[31m✗\u001b[39m');
  assert.equal(markOf('UNCERTAIN', colour), '\u001b[33m?\u001b[39m');
  assert.equal(markOf('READ', colour), '·', 'a read is chrome: no colour');
  assert.doesNotMatch(stepHead(step('file.write', 'FAILED'), 5, s) + planPanel(plan('completed', 'in_progress'), { s }).join('\n'), /\u001b/);
});

test('LV-G2: a call that started and never reported is "no result", never dropped and never ✓', () => {
  const view = createRunView({ clock: () => 0 });
  assert.equal(view.step(step('shell.run', 'PENDING', { label: 'npm test', callId: 'c1' })), null);
  assert.equal(view.running.length, 1);
  const lost = view.end();
  assert.equal(lost.length, 1);
  assert.equal(lostLine(lost[0], s), '  ■ shell.run   npm test  no result: the run ended before this call reported');
  assert.doesNotMatch(lostLine(lost[0], s), /✓/);
  assert.equal(view.end().length, 0, 'said once');
});

test('LV-G3: the plan changes only when the harness let plan.update through; an unknown status is never ✓', () => {
  const view = createRunView({ clock: () => 0 });
  assert.equal(view.plan, null);
  view.step(step('plan.update', 'READ', { plan: plan('in_progress', 'pending') }));
  assert.deepEqual(view.plan.map((p) => p.status), ['in_progress', 'pending']);
  // Refused, failed, unconfirmed or an unknown state: the pinned plan stays as it was.
  for (const state of ['DENIED', 'FAILED', 'UNCERTAIN', 'WHO_KNOWS']) {
    view.step(step('plan.update', state, { plan: plan('completed', 'completed') }));
    assert.deepEqual(view.plan.map((p) => p.status), ['in_progress', 'pending'], state + ' did not change the plan');
  }
  // Another tool carrying a plan field changes nothing.
  view.step(step('file.read', 'READ', { plan: plan('completed', 'completed') }));
  assert.deepEqual(view.plan.map((p) => p.status), ['in_progress', 'pending']);
  view.step(step('plan.update', 'VERIFIED', { plan: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'done!!' }, { content: 'c' }] }));
  assert.deepEqual(view.plan.map((p) => p.status), ['completed', 'pending', 'pending'], 'a status the view does not know reads as pending');
  const rows = planPanel(view.plan, { s });
  assert.deepEqual(rows, ['  plan  1/3 done · the AI\'s own list', '    ✓ a', '    ○ b', '    ○ c']);
});

test('LV-G2b: a finished step that names its own call never takes another named call that is still running', () => {
  // A refused call often has no start line. It must not remove a different call of the same tool.
  let now = 0;
  const view = createRunView({ clock: () => now });
  view.step(step('shell.run', 'PENDING', { label: 'npm run build', callId: 'a' }));
  now = 500;
  const refused = view.step(step('shell.run', 'DENIED', { label: 'rm -rf /', callId: 'b', reason: 'no' }));
  assert.equal(refused.ms, null, 'the refused call never started: it gets no time, least of all another call\'s');
  assert.deepEqual(view.running.map((c) => c.key), ['a'], 'the call that is still running stays');
  const lost = view.end();
  assert.equal(lost.length, 1, 'and is said when the run ends');
  assert.equal(lostLine(lost[0], s), '  ■ shell.run   npm run build  no result: the run ended before this call reported');
  // A start that came without an id (an older harness) is still matched by tool, also by a step that has an id.
  const old = createRunView({ clock: () => now });
  old.step(step('file.read', 'PENDING', {}));
  assert.equal(old.step(step('file.read', 'READ', { callId: 'z' })).ms, 0);
  assert.equal(old.running.length, 0);
});

test('LV-4: the pinned plan shows each step with its own mark and stays inside its rows', () => {
  assert.deepEqual(planPanel(plan('completed', 'in_progress', 'pending'), { s }),
    ['  plan  1/3 done · the AI\'s own list', '    ✓ step 1', '    ▸ step 2', '    ○ step 3']);
  assert.deepEqual(planPanel(null, { s }), []);
  assert.deepEqual(planPanel([], { s }), []);
  // 12 steps, the fifth in progress, 6 rows: header, a note above, three steps from the one before it, a note below.
  const long = plan('completed', 'completed', 'completed', 'completed', 'in_progress', ...Array(7).fill('pending'));
  assert.deepEqual(planPanel(long, { s, maxRows: 6 }),
    ['  plan  4/12 done · the AI\'s own list', '    … 3 above (3 done)', '    ✓ step 4', '    ▸ step 5', '    ○ step 6', '    … 6 below (0 done)']);
  // Near the end the window ends at the last step.
  const late = plan(...Array(10).fill('completed'), 'in_progress', 'pending');
  assert.deepEqual(planPanel(late, { s, maxRows: 6 }),
    ['  plan  10/12 done · the AI\'s own list', '    … 8 above (8 done)', '    ✓ step 9', '    ✓ step 10', '    ▸ step 11', '    ○ step 12']);
  for (let rows = 2; rows <= 14; rows++) assert.ok(planPanel(long, { s, maxRows: rows }).length <= rows, rows + ' rows');
  // Whatever the room and wherever the step in progress is, that step is on screen, within the rows.
  for (let rows = 2; rows <= 14; rows++) {
    for (let at = 0; at < 12; at++) {
      const p = plan(...Array(at).fill('completed'), 'in_progress', ...Array(11 - at).fill('pending'));
      const out = planPanel(p, { s, maxRows: rows });
      assert.ok(out.length <= rows, rows + ' rows, step ' + (at + 1) + ': ' + out.length + ' rows');
      assert.ok(out.includes('    ▸ step ' + (at + 1)), rows + ' rows: step ' + (at + 1) + ' in progress is shown\n' + out.join('\n'));
    }
  }
  assert.deepEqual(planPanel(long, { s, maxRows: 4 }), ['  plan  4/12 done · the AI\'s own list', '    … 4 above (4 done)', '    ▸ step 5', '    … 7 below (0 done)']);
  assert.deepEqual(planPanel(long, { s, maxRows: 3 }), ['  plan  4/12 done · the AI\'s own list', '    ▸ step 5']);
  assert.deepEqual(planPanel(long, { s, maxRows: 1 }), []);
  // A long step is cut to the width, a wide (CJK) one by its columns.
  const wide = planPanel([{ content: '漢'.repeat(60), status: 'pending' }], { s, width: 40 })[1];
  assert.ok(wide.endsWith('…') && [...wide].length < 30, wide);
});

test('LV-5: the plan in the scrollback at the end shows every step; one still in progress says "not finished"', () => {
  assert.deepEqual(finalPlan(plan('completed', 'in_progress', 'pending'), { s }),
    ['  plan  1/3 done when the run ended · the AI\'s own list', '    ✓ step 1', '    ▸ step 2  not finished', '    ○ step 3']);
  const view = createRunView();
  assert.equal(view.takeFinalPlan(), null);
  view.step(step('plan.update', 'READ', { plan: plan('completed') }));
  assert.ok(view.takeFinalPlan());
  assert.equal(view.takeFinalPlan(), null, 'printed once');
  view.step(step('plan.update', 'READ', { plan: plan('completed', 'pending') }));
  assert.ok(view.takeFinalPlan(), 'a later plan is printed again');
});

test('LV-G4: the end line names a file as changed only when its own step was VERIFIED', () => {
  const view = createRunView();
  view.step(step('file.write', 'VERIFIED', { label: 'a.md', path: 'a.md', diff: DIFF }));
  view.step(step('file.edit', 'UNCERTAIN', { label: 'b.md', path: 'b.md', diff: DIFF }));
  view.step(step('file.write', 'DENIED', { label: 'c.md', path: 'c.md', diff: DIFF }));
  view.step(step('file.write', 'FAILED', { label: 'd.md', path: 'd.md', diff: DIFF }));
  view.step(step('file.read', 'READ', { label: 'e.md', path: 'e.md' }));
  // A step with no name at all (an empty path and label) is never named as a changed file.
  view.step({ type: 'step', tool: 'file.write', state: 'VERIFIED', label: '', path: '', diff: DIFF });
  view.step({ type: 'step', tool: 'file.write', state: 'VERIFIED', label: '', diff: DIFF });
  assert.deepEqual(view.changed.map((c) => c.path), ['a.md']);
  const body = { state: 'UNCERTAIN', toolCalls: [{}, {}], runOutcome: { effects: 2, verified: 1, unverified: 1, notDone: 0 } };
  const line = runSummary(body, view.changed);
  assert.equal(line, 'changed a.md (+3 −1) · 1 change confirmed by reading it back');
  assert.doesNotMatch(line, /b\.md|c\.md|d\.md|not confirmed/, 'what went wrong is the attention line, not this one');
  // The same file written twice is named once, with its last change.
  view.step(step('file.write', 'VERIFIED', { label: 'a.md', path: 'a.md', diff: { ...DIFF, added: 9 } }));
  assert.deepEqual(view.changed.map((c) => c.path + ' ' + c.diff.added), ['a.md 9']);
  assert.equal(runSummary({ state: 'NO_EFFECTS', toolCalls: [{}], runOutcome: null, readCheck: { checked: true, unfounded: 0, missing: 0 } }, []),
    'nothing changed · the answer matches what the tools returned');
  assert.equal(runSummary({ state: 'NO_EFFECTS', toolCalls: [], runOutcome: null }, []), null, 'a plain answer has no end line');
  const many = ['a', 'b', 'c', 'd', 'e'].map((p) => ({ path: p, diff: DIFF }));
  assert.match(runSummary({ state: 'VERIFIED', toolCalls: [] }, many), /^changed a \(\+3 −1\), b \(\+3 −1\), c \(\+3 −1\) \+2 more$/);
});

test('LV-7: long detail is cut to a few rows and says how to see the rest; short detail is whole', () => {
  const rows = Array.from({ length: 20 }, (_, i) => 'row ' + i);
  const cut = collapse(rows, s);
  assert.equal(cut.rows.length, COLLAPSE_ROWS + 1);
  assert.equal(cut.cut, 14);
  assert.equal(cut.rows.at(-1), '      … 14 more lines (ctrl+o shows all)');
  assert.deepEqual(collapse(rows.slice(0, COLLAPSE_ROWS + 1), s), { rows: rows.slice(0, COLLAPSE_ROWS + 1), cut: 0 }, 'one row over is not worth a cut');
  const e = step('goal.set', 'READ', { goalReadBack: 'a\nb', goalSteps: ['one', 'two'], plan: plan('pending') });
  assert.deepEqual(stepDetail(e, s, 80, { plan: false }), ['      a', '      b', '      Steps the rules engine derived:', '        1. one', '        2. two']);
  assert.equal(stepDetail(e, s, 80).length, 6, 'with the plan rows');
});

test('LV-8: the pinned rows: plan, then running calls (or the working row), a question, a queued message; within the budget', () => {
  let now = 0;
  const view = createRunView({ clock: () => now });
  const frame = '  ✶ the AI is working…  3s';
  assert.deepEqual(view.rows({ s, frame }), [frame]);
  view.step(step('plan.update', 'READ', { plan: plan('in_progress', 'pending') }));
  view.step(step('shell.run', 'PENDING', { label: 'npm test', callId: 'c1' }));
  now = 12_000;
  assert.deepEqual(view.rows({ s, frame, tick: 1 }),
    ['  plan  0/2 done · the AI\'s own list', '    ▸ step 1', '    ○ step 2', '  ⠙ shell.run   npm test  12s']);
  const ask = { kind: 'step', title: 'allow file.write a.md' };
  const all = view.rows({ s, frame, ask, queued: 'now do the other thing\nand more' });
  assert.deepEqual(all.slice(-3), ['  ? needs you  allow file.write a.md', '    y allow · n refuse · a always allow it here   (enter = y, esc = n)',
    '  next ▸ now do the other thing  goes when this task ends (esc stops it now)']);
  // A small window: the plan gives way first, the question and the running call stay.
  const small = view.rows({ s, frame, ask, maxRows: 4 });
  assert.equal(small.length, 3, 'one row was left for the plan: not enough for a header and a step, so none');
  assert.ok(small.some((r) => r.includes('needs you')) && small.some((r) => r.includes('shell.run')), small.join('|'));
  // Every row fits one terminal row.
  for (const r of view.rows({ s, frame, ask, queued: 'q'.repeat(300), width: 40 })) assert.ok([...r].length <= 39, r);
  assert.deepEqual(askRows({ kind: 'once', title: 't' }, { s })[1], '    y allow this once · n refuse   (enter = y, esc = n)');
  assert.deepEqual(Object.keys(ASK_OPTIONS), ['step', 'once', 'acp']);
  assert.deepEqual(askRows(null, { s }), []);
  assert.deepEqual(queuedRows('   ', { s }), []);
  const five = Array.from({ length: 6 }, (_, i) => ({ tool: 't' + i, label: '', at: 0 }));
  assert.equal(runningRows(five, { s, now: 0 }).at(-1), '    … 2 more running');
});

test('LV-9: a finished call is matched to its start by call id (else the oldest of that tool) and carries its own time', () => {
  let now = 100;
  const view = createRunView({ clock: () => now });
  view.step(step('file.read', 'PENDING', { callId: 'a' }));
  now = 200;
  view.step(step('file.read', 'PENDING', { callId: 'b' }));
  now = 1000;
  assert.equal(view.step(step('file.read', 'READ', { callId: 'b' })).ms, 800);
  assert.deepEqual(view.running.map((c) => c.key), ['a']);
  assert.equal(view.step(step('file.read', 'READ')).ms, 900, 'no call id: the oldest running call of that tool');
  assert.equal(view.step(step('file.read', 'READ')).ms, null, 'nothing was running: no time is made up');
});

test('LV-10: the second status row: model, folder, time, tokens; and text cuts', () => {
  assert.equal(sessionLine({ model: 'Sarvam · m', folder: '~/proj', tokens: 12_340, elapsedMs: 65_000, busy: true }), 'Sarvam · m · ~/proj · running 1m 05s · 12,340 tokens');
  assert.equal(sessionLine({ model: 'm', folder: null, tokens: 0, elapsedMs: 2_000, busy: false }), 'm · last task 2s');
  assert.equal(sessionLine({}), '');
  assert.equal(sessionLine({ model: 'm\u001b[31m' }), 'm[31m', 'no control character from a model name');
  assert.equal(cutDisplay('hello world', 8), 'hello w…');
  assert.equal(fitRow('\u001b[1m' + 'x'.repeat(50) + '\u001b[22m', 20), 'x'.repeat(18) + '…', 'a styled row too wide is shown plain, cut');
  assert.equal(fitRow('\u001b[1mok\u001b[22m', 20), '\u001b[1mok\u001b[22m');
});

test('LV-11: a long folder keeps its last parts, so the time and the tokens still fit the row', async () => {
  const { shortFolder, sessionLine } = await import('../src/live-view.mjs');
  assert.equal(shortFolder('~/code/app'), '~/code/app');
  assert.equal(shortFolder('/private/tmp/qvt-7SqB13/scarloop-user-86zl3d/greeter'), '…/scarloop-user-86zl3d/greeter');
  assert.equal(shortFolder('/a/' + 'x'.repeat(60)), '…/' + 'x'.repeat(60), 'the project folder itself is never cut');
  assert.equal(sessionLine({ model: 'm', folder: '/private/tmp/qvt-7SqB13/scarloop-user-86zl3d/greeter', elapsedMs: 2000, busy: true }), 'm · …/scarloop-user-86zl3d/greeter · running 2s');
});
