// The session's live view on a terminal (2026-12-19): the plan pinned above the input while a run works, one row per
// running call, finished calls with the harness's own result word, the model and folder row, a waiting question with
// its options, a queued message, cut-off detail (ctrl+o), the end line, and the lost-call line.
//
// Every test drives the real session (startRepl) with scripted run events on a fake terminal and reads what a person
// would see with test/screen.mjs. No model is called.
//
//   TUI-G1  a failed, refused or unconfirmed call is never drawn as done on the screen
//   TUI-G2  a call that started and never reported is said ("no result"), never dropped and never drawn as done
//   TUI-G3  the pinned plan changes only when the harness let plan.update through
//   TUI-G5  a question stays on screen with its options until it is answered, and the answer goes to the harness
//   TUI-G6  off a terminal no cursor control code is written
//   TUI-G7  /refine and /practice (no run of their own) draw their working row on a terminal and the session goes on
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { PULSE, startRepl } from '../src/repl.mjs';
import { SPIN } from '../src/live-view.mjs';
import { screen } from './screen.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const RESULT = (extra = {}) => ({ status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Done.', error: null, runOutcome: null, readCheck: null, toolCalls: [],
  usage: { totalTokens: 6700 }, budget: { maxTokens: 400_000 }, ...extra } });
const PLAN = (...statuses) => statuses.map((status, i) => ({ content: ['read the config', 'write the fix', 'run the tests'][i], status }));
/** A diff as the harness sends it (harness.mjs stepView): counts and numbered rows. */
const DIFF = (n = 1) => ({ created: false, added: n, removed: 0, rows: Array.from({ length: n }, (_, i) => ({ n: i + 1, kind: '+', text: 'line ' + (i + 1) })), more: 0 });

/** The sessions the running test opened and has not closed itself. */
const OPEN = new Set();
afterEach(async () => { const all = [...OPEN]; OPEN.clear(); for (const end of all) await end(); });

function tty({ rows = 30, cols = 100, isTTY = true, refine, practice } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  if (isTTY) { output.isTTY = true; output.columns = cols; output.rows = rows; }
  let raw = '';
  output.on('data', (c) => { raw += c; });
  let ms = 0;
  const runs = [];
  const answers = [];
  const cancels = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws', model: 'm', project: '/p' }, clock: () => ms,
    runTask: (prompt, onEvent) => new Promise((release) => { runs.push({ prompt, emit: onEvent, release }); }),
    answer: async (a) => { answers.push(a); }, cancel: async (tok) => { cancels.push(tok); },
    audit: async () => ({ stdout: '' }), refine, practice });
  const cur = () => runs.at(-1);
  // A test that fails half way never reaches its own close(): afterEach ends the session, so a red test ends at once
  // instead of leaving the process open.
  let closed = false;
  OPEN.add(async () => {
    if (closed) return;
    for (const r of runs) r.release(RESULT());
    input.end();
    await Promise.race([done, wait(2000)]);
  });
  return { input, raw: () => raw, runs, answers, cancels, done,
    advance: (n) => { ms += n; },
    emit: async (e, w = 130) => { cur().emit(e); await wait(w); },
    finish: async (b = RESULT(), w = 130) => { cur().release(b); await wait(w); },
    view: () => screen(raw, { cols, rows }).filter(Boolean),
    key: async (k, w = 50) => { input.write(k); await wait(w); },
    close: async () => { closed = true; input.end(); await done; } };
}
// A pinned row: the plan header, a plan step or its "… N above" note, a running call or the working row (both
// spinner sets), a question and its options, a queued message.
const PINNED = new RegExp('^ {2}(plan |  [✓▸○] |  … |[' + [...SPIN, ...PULSE].join('') + '] |\\? needs you|  y |next ▸)');
/** The rows between the last printed line and the input box's top rule: what is pinned. */
const pinned = (t) => {
  const v = t.view();
  const top = v.findLastIndex((l, i) => /^─+$/.test(l) && /^─+$/.test(v[i + 2] ?? ''));
  const rows = [];
  for (let i = top - 1; i >= 0 && PINNED.test(v[i]); i -= 1) rows.unshift(v[i]);
  return rows;
};
const start = async (t, text = 'fix the bug') => { await t.key(text); await t.key('\r', 130); };

test('TUI-1: the plan is pinned above the input and updated in place; when the run ends it is printed once', async () => {
  const t = tty();
  await start(t);
  await t.emit({ type: 'step', tool: 'plan.update', state: 'PENDING', callId: 'p1' });
  await t.emit({ type: 'step', tool: 'plan.update', state: 'VERIFIED', callId: 'p1', label: '0/3 done', plan: PLAN('in_progress', 'pending', 'pending') });
  let rows = pinned(t);
  assert.match(rows[0], /^ {2}plan {2}0\/3 done · the AI's own list$/);
  assert.deepEqual(rows.slice(1, 4), ['    ▸ read the config', '    ○ write the fix', '    ○ run the tests']);
  assert.match(rows[4], /^ {2}. the AI is planning the next step… +\d+s$/, 'the working row sits under the plan');
  await t.emit({ type: 'step', tool: 'plan.update', state: 'VERIFIED', callId: 'p2', label: '1/3 done', plan: PLAN('completed', 'in_progress', 'pending') });
  rows = pinned(t);
  assert.match(rows[0], /plan {2}1\/3 done/);
  assert.deepEqual(rows.slice(1, 4), ['    ✓ read the config', '    ▸ write the fix', '    ○ run the tests']);
  const all = t.view();
  assert.equal(all.filter((l) => /read the config/.test(l)).length, 1, 'the plan is on screen once: updated in place, not printed again under each update');
  assert.equal(all.filter((l) => /✓ plan\.update/.test(l)).length, 2, 'each update is still one line above');
  await t.finish();
  const after = t.view();
  const head = after.findIndex((l) => /plan {2}1\/3 done when the run ended · the AI's own list/.test(l));
  assert.ok(head >= 0, 'the plan as it stood is printed when the run ends');
  assert.deepEqual(after.slice(head + 1, head + 4), ['    ✓ read the config', '    ▸ write the fix  not finished', '    ○ run the tests']);
  assert.equal(after.filter((l) => /read the config/.test(l)).length, 1, 'and only once');
  assert.deepEqual(pinned(t), [], 'nothing stays pinned after the run');
  await t.close();
});

test('TUI-G3: a plan.update the harness refused or could not confirm never changes the pinned plan', async () => {
  const t = tty();
  await start(t);
  await t.emit({ type: 'step', tool: 'plan.update', state: 'VERIFIED', callId: 'p1', label: '0/3 done', plan: PLAN('in_progress', 'pending', 'pending') });
  for (const state of ['DENIED', 'FAILED', 'UNCERTAIN']) {
    await t.emit({ type: 'step', tool: 'plan.update', state, callId: 'x' + state, label: '3/3 done', reason: 'no', plan: PLAN('completed', 'completed', 'completed') });
  }
  const rows = pinned(t);
  assert.match(rows[0], /plan {2}0\/3 done/, 'the header still says 0 of 3');
  assert.deepEqual(rows.slice(1, 4), ['    ▸ read the config', '    ○ write the fix', '    ○ run the tests']);
  assert.ok(!rows.some((l) => /✓/.test(l)), 'no step is ticked');
  await t.finish();
  await t.close();
});

test('TUI-2: a call shows a running row from the moment it starts, with its own time; calls at once each get a row; a finished call says what the harness found', async () => {
  const t = tty();
  await start(t);
  await t.emit({ type: 'step', tool: 'file.write', state: 'PENDING', callId: 'a', label: 'src/a.js' });
  t.advance(2000);
  await t.emit({ type: 'step', tool: 'shell.run', state: 'PENDING', callId: 'b', label: 'npm test' });
  t.advance(1000);
  await wait(150);
  let rows = pinned(t);
  assert.equal(rows.length, 2, 'two calls running: two rows\n' + rows.join('\n'));
  assert.match(rows[0], /^ {2}. file\.write +src\/a\.js +3s$/);
  assert.match(rows[1], /^ {2}. shell\.run +npm test +1s$/);
  assert.ok(!t.view().some((l) => /[✓✗] (file\.write|shell\.run)/.test(l)), 'nothing is shown as finished before the harness reports it');
  // The second one ends first: it keeps its own time (1s), not the first one's.
  await t.emit({ type: 'step', tool: 'shell.run', state: 'VERIFIED', callId: 'b', label: 'npm test' });
  assert.ok(t.view().some((l) => /^ {2}✓ shell\.run +npm test +\(1\.0s\) +ran$/.test(l)), t.view().join('\n'));
  rows = pinned(t);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /file\.write +src\/a\.js +3s$/);
  t.advance(500);
  await t.emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', callId: 'a', label: 'src/a.js', path: 'src/a.js', diff: DIFF(1) });
  assert.ok(t.view().some((l) => /^ {2}✓ file\.write +src\/a\.js +\(3\.5s\) +\+1 −0 +read back, matches$/.test(l)), t.view().join('\n'));
  await t.finish();
  await t.close();
});

test('TUI-G1: a failed, refused or unconfirmed call is never drawn as done', async () => {
  const t = tty();
  await start(t);
  await t.emit({ type: 'step', tool: 'file.write', state: 'PENDING', callId: 'a', label: 'a.txt' });
  await t.emit({ type: 'step', tool: 'file.write', state: 'FAILED', callId: 'a', label: 'a.txt', reason: 'disk full' });
  await t.emit({ type: 'step', tool: 'shell.run', state: 'DENIED', callId: 'b', label: 'rm -rf build', reason: 'outside the project' });
  await t.emit({ type: 'step', tool: 'file.edit', state: 'UNCERTAIN', callId: 'c', label: 'b.txt' });
  const v = t.view();
  const line = (re) => v.find((l) => re.test(l)) ?? '';
  assert.match(line(/file\.write +a\.txt/), /^ {2}✗ file\.write +a\.txt.* failed$/);
  assert.match(line(/shell\.run +rm -rf build/), /^ {2}✗ shell\.run +rm -rf build.* refused: outside the project$/);
  assert.match(line(/file\.edit +b\.txt/), /^ {2}\? file\.edit +b\.txt.* read-back did not match$/);
  assert.ok(!v.some((l) => /✓/.test(l)), 'no tick anywhere on the screen:\n' + v.join('\n'));
  await t.finish(RESULT({ state: 'FAILED' }));
  assert.ok(!t.view().some((l) => /^ {2}✓ /.test(l)), 'and the end line has no tick either');
  await t.close();
});

test('TUI-G2: a call that started and never reported is said when the run ends, never dropped and never ticked', async () => {
  const t = tty();
  await start(t);
  await t.emit({ type: 'step', tool: 'shell.run', state: 'PENDING', callId: 'a', label: 'npm run build' });
  await t.finish();
  const v = t.view();
  const lost = v.find((l) => /npm run build/.test(l)) ?? '';
  assert.match(lost, /^ {2}■ shell\.run +npm run build +no result: the run ended before this call reported$/);
  assert.ok(!v.some((l) => /✓ shell\.run/.test(l)));
  await t.close();
});

test('TUI-3: the row above the status line names the model and folder, the running time, then the last task\'s time and the tokens the harness reported', async () => {
  const t = tty();
  await t.key('x');
  assert.ok(t.view().includes('  m · /p'), 'before any task: the model and the folder\n' + t.view().slice(-4).join('\n'));
  await t.key('\u007f');
  await start(t);
  t.advance(65_000);
  await wait(150);
  assert.ok(t.view().includes('  m · /p · running 1m 05s'), t.view().slice(-4).join('\n'));
  assert.ok(!t.view().some((l) => /tokens/.test(l)), 'no token count while the run works: the harness reports it when the run ends');
  t.advance(1000);
  await t.finish();
  assert.ok(t.view().includes('  m · /p · last task 1m 06s · 6,700 tokens'), t.view().slice(-4).join('\n'));
  await t.close();
});

test('TUI-G5: a question stays pinned with its options until it is answered; the answer goes to the harness and the run carries on', async () => {
  const t = tty();
  await t.key('\u001b[Z'); // Shift+Tab: ask mode
  await start(t);
  await t.emit({ type: 'run', cancelToken: 'tok-1' });
  await t.emit({ type: 'ask', id: 'q1', tool: 'file.write', label: 'notes.txt', diff: DIFF(1) });
  let rows = pinned(t);
  const at = rows.findIndex((l) => /^ {2}\? needs you/.test(l));
  assert.ok(at >= 0, 'the question is pinned:\n' + rows.join('\n'));
  assert.match(rows[at], /^ {2}\? needs you {2}allow file\.write notes\.txt \(\+1 −0\)$/);
  assert.match(rows[at + 1], /y allow · n refuse · a always allow it here/);
  assert.ok(!rows.some((l) => /the AI is (planning|working)/.test(l)), 'while the question waits, nothing says the AI is working');
  // More output above does not push the question away: it is still the pinned row.
  await t.emit({ type: 'front', line: 'a note from the harness' });
  assert.ok(pinned(t).some((l) => /\? needs you/.test(l)), 'still pinned after other output');
  assert.deepEqual(t.answers, [], 'nothing was answered for the person');
  await t.key('y', 130);
  assert.deepEqual(t.answers, [{ cancelToken: 'tok-1', id: 'q1', allow: true }]);
  assert.ok(!pinned(t).some((l) => /\? needs you/.test(l)), 'answered: the question leaves the pinned rows');
  // The run carries on: the allowed call reports and is drawn.
  await t.emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', callId: 'w', label: 'notes.txt', path: 'notes.txt', diff: DIFF(1) });
  assert.ok(t.view().some((l) => /✓ file\.write +notes\.txt/.test(l)));
  await t.finish();
  await t.close();
});

test('TUI-4b: a step that cannot be undone offers allow-once and refuse only; n refuses it', async () => {
  const t = tty();
  await t.key('\u001b[Z');
  await start(t);
  await t.emit({ type: 'run', cancelToken: 'tok-2' });
  await t.emit({ type: 'ask', id: 'q2', tool: 'shell.run', label: 'git push', irreversible: 'irreversible: it leaves this computer' });
  const rows = pinned(t);
  assert.ok(rows.some((l) => /y allow this once · n refuse/.test(l)), rows.join('\n'));
  assert.ok(!rows.some((l) => /always/.test(l)), 'never "always" for a step that cannot be undone');
  await t.key('n', 130);
  assert.deepEqual(t.answers, [{ cancelToken: 'tok-2', id: 'q2', allow: false }]);
  await t.finish();
  await t.close();
});

test('TUI-5: a message typed while a run works is shown as next; esc stops the run and the session stays', async () => {
  const t = tty();
  await start(t, 'first');
  await t.emit({ type: 'run', cancelToken: 'tok-3' });
  await t.key('then do the second thing');
  await t.key('\r', 130);
  assert.equal(t.runs.length, 1, 'nothing is sent while the first run works');
  const row = pinned(t).find((l) => /^ {2}next ▸/.test(l)) ?? '';
  assert.match(row, /^ {2}next ▸ then do the second thing {2}goes when this task ends \(esc stops it now\)$/, pinned(t).join('\n'));
  await t.key('\u001b', 800); // a lone Esc is held ~500 ms in case a key sequence follows
  assert.deepEqual(t.cancels, ['tok-3'], 'esc asked the harness to stop this run');
  await t.finish(RESULT({ state: 'STOPPED', answer: '' }), 250);
  assert.equal(t.runs.length, 2, 'the session is alive and the queued message went next');
  assert.match(t.runs[1].prompt, /then do the second thing$/);
  await t.finish();
  await t.close();
});

test('TUI-6: long detail is cut to a few rows with a count; ctrl+o prints all of it', async () => {
  const t = tty({ rows: 40 });
  await start(t);
  const diff = DIFF(14);
  await t.emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', callId: 'a', label: 'big.txt', path: 'big.txt', diff });
  let v = t.view();
  assert.ok(v.some((l) => /\+ ?line 1$/.test(l)));
  assert.ok(!v.some((l) => /line 14$/.test(l)), 'the tail is not shown');
  assert.ok(v.some((l) => /… \d+ more lines \(ctrl\+o shows all\)/.test(l)), v.join('\n'));
  await t.finish();
  await t.key('\u000f', 130); // ctrl+o
  v = t.view();
  assert.ok(v.some((l) => /── all of ──/.test(l)));
  assert.ok(v.some((l) => /line 14$/.test(l)), 'every line is there after ctrl+o');
  await t.close();
});

test('TUI-7: the end line names what changed and what was read back, from the run\'s own fields', async () => {
  const t = tty();
  await start(t);
  await t.emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', callId: 'a', label: 'a.txt', path: 'a.txt', diff: DIFF(1) });
  await t.emit({ type: 'step', tool: 'file.write', state: 'UNCERTAIN', callId: 'b', label: 'b.txt', path: 'b.txt', diff: DIFF(1) });
  await t.finish(RESULT({ state: 'VERIFIED', toolCalls: [{}, {}], runOutcome: { effects: 1, verified: 1, unverified: 0, notDone: 0 } }));
  const end = t.view().find((l) => /^ {2}[✓·] changed/.test(l)) ?? '';
  assert.match(end, /^ {2}✓ changed a\.txt/, t.view().join('\n'));
  assert.ok(!/b\.txt/.test(end), 'a file whose write was not confirmed is never named as changed');
  await t.close();
});

test('TUI-7b: a long end line is packed into rows that fit the window, never broken inside a word', async () => {
  const t = tty({ cols: 60 });
  await start(t);
  for (const p of ['src/alpha.js', 'src/beta.js', 'src/gamma.js']) await t.emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', callId: p, label: p, path: p, diff: DIFF(1) }, 60);
  await t.finish(RESULT({ state: 'VERIFIED', toolCalls: [{}, {}, {}], runOutcome: { effects: 3, verified: 3, unverified: 0, notDone: 0 } }));
  const v = t.view();
  const at = v.findIndex((l) => /^ {2}✓ changed/.test(l));
  assert.ok(at >= 0, v.join('\n'));
  const rows = [v[at]];
  for (let i = at + 1; /^ {4}\S/.test(v[i] ?? ''); i += 1) rows.push(v[i]);
  assert.ok(rows.length >= 2, 'it took more than one row:\n' + rows.join('\n'));
  assert.ok(rows.every((l) => [...l].length <= 60));
  assert.equal(rows.map((l) => l.trim()).join(' ').replace(/^✓ /, '').split(' · ')[0], 'changed src/alpha.js (+1 −0), src/beta.js (+1 −0), src/gamma.js (+1 −0)', 'every word is whole');
  await t.close();
});

test('TUI-8: answer text before the last call: the plan is never printed as "when the run ended" while the run works; a later call and a later question are pinned again', async () => {
  // Review round 1. A model can say something and then call a tool: the first answer text is not the end of the run.
  const t = tty();
  await t.key('\u001b[Z'); // Shift+Tab: ask mode
  await start(t);
  await t.emit({ type: 'run', cancelToken: 'tok-8' });
  await t.emit({ type: 'step', tool: 'plan.update', state: 'VERIFIED', callId: 'p1', label: '0/3 done', plan: PLAN('in_progress', 'pending', 'pending') });
  await t.emit({ type: 'text', delta: 'I will write the fix now.' });
  assert.ok(!t.view().some((l) => /when the run ended/.test(l)), 'the run has not ended: no line says it has\n' + t.view().join('\n'));
  assert.deepEqual(pinned(t), [], 'while the answer streams nothing is pinned');
  await t.emit({ type: 'stage', name: 'model', round: 2 });
  assert.deepEqual(pinned(t), [], 'a stage name alone draws no stale row over the answer');
  // A call after the text: the plan and the call's row are pinned again, and the text line is whole on its own row.
  const before = t.raw().length;
  await t.emit({ type: 'step', tool: 'file.write', state: 'PENDING', callId: 'w1', label: 'a.txt' });
  // The rows come back only once the call is known. No frame of the state before it (the plan with the "working" row
  // and no call) is drawn in between.
  assert.ok(!/the AI is working/.test(t.raw().slice(before)), 'the first frame drawn already has the call: ' + JSON.stringify(t.raw().slice(before).slice(0, 700)));
  let rows = pinned(t);
  assert.match(rows[0] ?? '', /^ {2}plan {2}0\/3 done · the AI's own list$/, 'the plan is pinned again:\n' + t.view().join('\n'));
  assert.ok(rows.some((l) => /^ {2}. file\.write +a\.txt +\d+s$/.test(l)), 'the running call has its row:\n' + rows.join('\n'));
  assert.ok(t.view().some((l) => /^ {2}I will write the fix now\.$/.test(l)), 'the text stays whole on its own row:\n' + t.view().join('\n'));
  // A chunk of text with nothing in it is not answer text. The pinned rows stay.
  await t.emit({ type: 'text', delta: '' });
  await t.emit({ type: 'text' });
  assert.deepEqual(pinned(t).slice(0, 4), rows.slice(0, 4), 'an empty chunk takes nothing off:\n' + t.view().join('\n'));
  assert.ok(pinned(t).some((l) => /file\.write +a\.txt/.test(l)), 'the running call is still pinned');
  await t.emit({ type: 'step', tool: 'file.write', state: 'DENIED', callId: 'w1', label: 'a.txt', reason: 'ask first' });
  // More text takes the rows off again; a question after it is pinned with its options.
  await t.emit({ type: 'text', delta: '\nLet me ask.' });
  assert.deepEqual(pinned(t), []);
  const beforeAsk = t.raw().length;
  await t.emit({ type: 'ask', id: 'q8', tool: 'file.write', label: 'a.txt', diff: DIFF(1) });
  // The first pinned frame drawn for the question already has the question.
  const drawn = t.raw().slice(beforeAsk);
  const firstFrame = drawn.slice(drawn.indexOf('  plan  0/3 done')).split('────')[0];
  assert.match(firstFrame, /\? needs you/, 'no frame without the question is drawn first: ' + JSON.stringify(drawn.slice(0, 900)));
  rows = pinned(t);
  const at = rows.findIndex((l) => /^ {2}\? needs you {2}allow file\.write a\.txt/.test(l));
  assert.ok(at >= 0, 'a question after answer text is pinned:\n' + t.view().join('\n'));
  assert.match(rows[at + 1] ?? '', /y allow · n refuse/);
  assert.ok(!t.view().some((l) => /when the run ended/.test(l)), 'still no line says the run ended');
  await t.key('y', 130);
  assert.deepEqual(t.answers, [{ cancelToken: 'tok-8', id: 'q8', allow: true }]);
  await t.finish();
  const after = t.view();
  assert.equal(after.filter((l) => /plan {2}0\/3 done when the run ended · the AI's own list/.test(l)).length, 1, 'when the run has ended the plan as it stood is printed, once\n' + after.join('\n'));
  assert.deepEqual(pinned(t), [], 'nothing stays pinned after the run');
  await t.close();
});

test('TUI-9: answer text that did not end its line is ended before the next line is printed, off a terminal too', async () => {
  // Review round 2 (2026-12-20). In a pipe the step used to be printed on the end of the text: "…the fix now.  ✓ file.write".
  const t = tty({ isTTY: false });
  await t.key('fix the bug\n', 130);
  await t.emit({ type: 'text', delta: 'I will write the fix now.' });
  await t.emit({ type: 'step', tool: 'file.write', state: 'PENDING', callId: 'a', label: 'a.txt' });
  await t.emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', callId: 'a', label: 'a.txt' });
  await t.emit({ type: 'text', delta: 'Now the tests' });
  await t.emit({ type: 'warning', text: 'the run is close to its token limit' });
  await t.emit({ type: 'text', delta: 'Still going' });
  await t.emit({ type: 'front', line: 'paused: a secret was found' });
  await t.emit({ type: 'text', delta: 'Done.\n' });
  await t.emit({ type: 'step', tool: 'shell.run', state: 'PENDING', callId: 'b', label: 'npm test' });
  await t.emit({ type: 'step', tool: 'shell.run', state: 'VERIFIED', callId: 'b', label: 'npm test' });
  await t.finish();
  const lines = t.raw().split('\n');
  for (const whole of ['  I will write the fix now.', '  Now the tests', '  Still going', '  Done.']) assert.ok(lines.includes(whole), JSON.stringify(whole) + ' is a line by itself:\n' + t.raw());
  assert.ok(lines.some((l) => /^ *✓ file\.write +a\.txt/.test(l)), 'the step starts its own line:\n' + t.raw());
  assert.ok(lines.some((l) => /^ *! the run is close to its token limit$/.test(l)), 'so does a warning');
  assert.ok(lines.some((l) => /^ *paused: a secret was found$/.test(l)), 'so does a front-door line');
  // Text that ended its own line gets no extra empty line before the step.
  const done = lines.indexOf('  Done.');
  assert.match(lines[done + 1], /shell\.run +npm test/, 'no empty line is added after text that ended its line: ' + JSON.stringify(lines.slice(done, done + 3)));
  await t.close();
});

test('TUI-G6: off a terminal the same facts are plain lines, with no cursor control code', async () => {
  const t = tty({ isTTY: false });
  await t.key('fix the bug\n', 130);
  await t.emit({ type: 'step', tool: 'plan.update', state: 'VERIFIED', callId: 'p', label: '0/3 done', plan: PLAN('in_progress', 'pending', 'pending') });
  await t.emit({ type: 'step', tool: 'file.write', state: 'PENDING', callId: 'a', label: 'a.txt' });
  await t.emit({ type: 'step', tool: 'file.write', state: 'FAILED', callId: 'a', label: 'a.txt', reason: 'disk full' });
  await t.emit({ type: 'step', tool: 'shell.run', state: 'PENDING', callId: 'b', label: 'npm test' });
  await t.finish(RESULT({ state: 'FAILED' }));
  const raw = t.raw();
  assert.ok(!/[\u001b\r\u0007]/.test(raw), 'no ESC, CR or BEL byte: ' + JSON.stringify(raw.match(/[\u001b\r\u0007].{0,12}/)?.[0] ?? ''));
  assert.match(raw, /✓ plan\.update +0\/3 done/);
  assert.match(raw, /▸ read the config/, 'the plan is printed under its update (nothing is pinned off a terminal)');
  assert.match(raw, /✗ file\.write +a\.txt.* failed/);
  assert.match(raw, /■ shell\.run +npm test +no result/);
  await t.close();
});

// 2026-12-23: both commands drew the live rows of a run they do not have, so the first row threw and the whole CLI closed
// in a real terminal. Every other test of them runs off a terminal, where nothing is drawn, so none saw it.
for (const [command, body, says, work] of [
  ['/refine', { kept: [], refused: [], note: 'nothing went wrong yet' }, /nothing went wrong yet/, /reading what went wrong, proposing lessons/],
  ['/practice 1', { tasks: [], lessons: null, tokens: { total: 0 } }, /^ *practice$/, /proposing practice tasks/],
]) {
  test(`TUI-G7: ${command} on a terminal draws its working row, prints its result, and the session takes the next task`, async () => {
    let release;
    const slow = () => new Promise((r) => { release = r; });
    const t = tty({ refine: slow, practice: slow });
    await t.key(command);
    await t.key('\r', 250);
    assert.equal(typeof release, 'function', 'the command was asked for');
    assert.ok(pinned(t).some((l) => work.test(l)), 'its working row is pinned above the input:\n' + t.view().join('\n'));
    release({ status: 200, body });
    await wait(150);
    assert.ok(t.view().some((l) => says.test(l)), 'its result is printed:\n' + t.view().join('\n'));
    assert.deepEqual(pinned(t), [], 'and the working row is gone');
    await start(t, 'the next task');
    assert.equal(t.runs.at(-1)?.prompt, 'the next task', 'the session is still open and takes a task');
    await t.finish();
    await t.close();
  });
}
