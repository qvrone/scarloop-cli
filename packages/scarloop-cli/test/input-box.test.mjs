// The input box (src/input-box.mjs) and the session on a terminal: an empty dot, the text and one dim row under it,
// typed in place; keys edit; Enter sends; Shift+Enter adds a line; ? shows shortcuts; Ctrl-C twice leaves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { fitStatus, layout } from '../src/input-box.mjs';
import { liveFrame, PULSE, startRepl, wrapWords } from '../src/repl.mjs';
import { footLine } from '../src/look.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (t) => t.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
const OK = { status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Hello there.', error: null, runOutcome: null, readCheck: null, toolCalls: [],
  usage: { totalTokens: 4000 }, budget: { maxTokens: 400_000 } } };

function tty() {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 80;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const tasks = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam · m', project: '/p' },
    runTask: async (p) => { tasks.push(p); return OK; }, audit: async () => ({ stdout: '' }) });
  return { input, tasks, raw: () => raw, key: async (k, ms = 30) => { input.write(k); await wait(ms); }, done };
}

test('IB-1: layout wraps long text, keeps lines, and places the cursor', () => {
  assert.deepEqual(layout('hello', 5, 80), { rows: ['○ hello'], cursorRow: 0, cursorCol: 7 });
  assert.deepEqual(layout('ab\ncd', 3, 80), { rows: ['○ ab', '  cd'], cursorRow: 1, cursorCol: 2 });
  const wrapped = layout('x'.repeat(25), 25, 22);
  assert.deepEqual(wrapped.rows, ['○ ' + 'x'.repeat(20), '  ' + 'x'.repeat(5)]);
  assert.deepEqual([wrapped.cursorRow, wrapped.cursorCol], [1, 7]);
});

test('IB-2: on a terminal the input is an empty dot with one row of help under it, and redraws as you type', async () => {
  const t = tty();
  await t.key('hi');
  const screen = plain(t.raw());
  assert.match(screen, /Sarvam · m, workspace ws-1\n {2}\/p\n/, 'the start screen names the model and the folder');
  assert.ok(screen.includes('\r\n○ \r\n  ' + footLine()), 'the empty input and its row');
  assert.ok(screen.includes('\r\n○ hi\r\n  ' + footLine()), 'drawn again with the typed text');
  assert.ok(!screen.includes('────'), 'no rules');
  assert.equal(footLine(), 'full auto · shift+tab changes it · ? for keys');
  await t.key('\r', 80);
  assert.deepEqual(t.tasks, ['hi'], 'Enter sends the text');
  const { screen: seen } = await import('./screen.mjs');
  assert.match(seen(t.raw()).join('\n'), /\n● hi +\d\d:\d\d\n│\n│\n│ Hello there\.\n│\n✓ done/, 'what you sent stays above the answer, and the line joins them');
  assert.match(plain(t.raw()), /Hello there\./);
  assert.match(plain(t.raw()), /context 1%/, 'the status line carries the context after a task');
  t.input.end();
  await t.done;
});

test('IB-3: keys edit the text: backspace, left + insert, Ctrl-U, Shift+Enter for a second line, ↑ for history', async () => {
  const t = tty();
  await t.key('helo');
  await t.key('\u001b[D'); // left
  await t.key('l');
  await t.key('\u007f\u007fll'); // two backspaces ("hel" + "o" -> "he" + "o"), then "ll"
  await t.key('\r', 80);
  assert.equal(t.tasks[0], 'hello');
  await t.key('junk');
  await t.key('\u0015'); // Ctrl-U
  await t.key('one');
  await t.key('\u001b[13;2u'); // Shift+Enter (CSI u)
  await t.key('two');
  await t.key('\r', 80);
  assert.match(t.tasks[1], /(^|Now: )one\ntwo$/);
  await t.key('\u001b[A'); // up: the last message comes back
  await t.key('\r', 80);
  assert.match(t.tasks[2], /Now: one\ntwo$/);
  t.input.end();
  await t.done;
});

test('IB-4: ? on an empty box shows the shortcuts; Tab finishes a /command; Ctrl-C twice leaves', async () => {
  const t = tty();
  await t.key('?');
  assert.match(plain(t.raw()), /shift\+enter \/ option\+enter\s+new line/);
  await t.key('/hi');
  await t.key('\t');
  await t.key('\r', 80);
  assert.match(plain(t.raw()), /● \/history +\d\d:\d\d\n/, 'Tab finished /hi as /history');
  assert.match(plain(t.raw()), /nothing yet in this session/);
  await t.key('\u0003');
  assert.match(plain(t.raw()), /press Ctrl-C again to leave/);
  await t.key('\u0003', 80);
  await t.done;
  assert.match(plain(t.raw()), /bye/);
});

test('IB-5: with a known height the header is at the top and the input on the last 3 rows; old text goes to the scrollback', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 80; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1' }, runTask: async () => OK, audit: async () => ({ stdout: '' }) });
  await wait(30);
  assert.ok(raw.startsWith('\n'.repeat(29) + '\u001b[H'), 'newlines push the old screen up, then the cursor goes to the top');
  const header = raw.indexOf('Scarloop 0.2.0');
  const toBottom = raw.indexOf('\u001b[28;1H');
  assert.ok(header > 0 && toBottom > header, 'the header, then a jump to row 28 (30 - 2)');
  assert.ok(plain(raw.slice(toBottom).replace(/\u001b\]0;[^\u0007]*\u0007/g, '')).startsWith('\r\n○ '), 'the input starts there');
  input.end();
  await done;
});

test('IB-6: long answer lines wrap on words and keep their indent', () => {
  assert.deepEqual(wrapWords('the quick brown fox jumps', 10), ['the quick', 'brown fox', 'jumps']);
  assert.deepEqual(wrapWords('- a list item that is long', 12), ['- a list', 'item that is', 'long']);
  assert.deepEqual(wrapWords('  indented words here', 11), ['  indented', '  words', '  here']);
  assert.deepEqual(wrapWords('\u001b[1mbold\u001b[22m word', 9), ['\u001b[1mbold\u001b[22m word'], 'escape codes take no columns');
  assert.deepEqual(wrapWords('short', 80), ['short']);
});

test('IB-7: while a task runs the box stays on screen under the live row; a message typed then waits and is sent after', async () => {
  const { screen } = await import('./screen.mjs');
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 80; output.rows = 24;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const tasks = [];
  let release;
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1' }, audit: async () => ({ stdout: '' }),
    runTask: async (p, on) => {
      tasks.push(p);
      if (tasks.length === 1) {
        on({ type: 'step', tool: 'shell.run', state: 'VERIFIED', label: 'cargo test' });
        await new Promise((r) => { release = r; });
      }
      return OK;
    } });
  const key = async (k, ms = 40) => { input.write(k); await wait(ms); };
  await key('first task\r', 150);
  let view = screen(raw);
  const last = view.filter(Boolean).slice(-4);
  assert.match(last[0], /^├ ran +cargo test$/, 'the finished step is above');
  assert.match(last[1], /^[◐◓◑◒] the AI is planning the next step… +\d+s$/, 'the live row sits just above the input, with its time');
  assert.equal(last[2], '○');
  assert.match(view.at(-1), /esc stops it · you can type the next message/, 'the status line says the task can be stopped');
  // Type the next message while it runs: it is kept, and the status says it is queued.
  await key('second task');
  await key('\r', 60);
  assert.deepEqual(tasks, ['first task'], 'nothing is sent while the first task runs');
  view = screen(raw);
  assert.match(view.at(-1), /your next message is queued/);
  release();
  await wait(200);
  assert.equal(tasks.length, 2, 'the queued message went when the first task ended');
  assert.match(tasks[1], /Now: second task$/);
  view = screen(raw);
  assert.ok(view.some((l) => /^● second task +\d\d:\d\d$/.test(l)), 'and it shows above its answer like any message');
  assert.match(view.at(-1), /^ {2}full auto/);
  input.end();
  await done;
});

test('IB-8: a status line too wide for the window drops whole parts from the end, never cuts a word', () => {
  const line = '⏵⏵ full auto · a rule decides every step · ? for shortcuts';
  assert.equal(fitStatus(line, 80), line);
  assert.equal(fitStatus(line, 54), '⏵⏵ full auto · a rule decides every step');
  assert.equal(fitStatus(line, 20), '⏵⏵ full auto');
  assert.equal(fitStatus(line, 8), '⏵⏵ full…');
});

test('IB-9: typing / opens the command menu under the input; ↑ ↓ choose, Enter runs, a command that needs a value waits for it', async () => {
  const { screen } = await import('./screen.mjs');
  const t = tty();
  await t.key('/');
  let view = screen(t.raw()).filter(Boolean);
  const menuStart = view.findIndex((l) => l.includes('/model'));
  assert.ok(menuStart > 0, 'the menu is on screen');
  assert.match(view[menuStart], /^│ ● \/model +choose the model/, 'the first command is chosen');
  assert.match(view[menuStart + 1], /^│ ○ \/effort /);
  assert.equal(view.filter((l) => /^│ [●○] \//.test(l)).length, 8, 'eight commands are in the window');
  assert.ok(!view.some((l) => l.includes('full auto')), 'the menu takes the status line\'s place');
  await t.key('c'); // /compact (pinned first), then as written: /cost, /copy, /connect, /commands, /checkpoints, /clear
  view = screen(t.raw()).filter(Boolean);
  assert.deepEqual(view.filter((l) => /^│ [●○] \/[a-z]/.test(l)).map((l) => /\/[a-z]+/.exec(l)[0] + (l.startsWith('│ ●') ? ' (chosen)' : '')), ['/compact (chosen)', '/cost', '/copy', '/connect', '/commands', '/checkpoints', '/clear']);
  await t.key('\u001b[B'); // down: /cost chosen
  view = screen(t.raw()).filter(Boolean);
  assert.ok(view.some((l) => /^│ ● \/cost/.test(l)));
  await t.key('\u001b[A'); // up: back to /compact
  await t.key('\u001b[B'); // down: /cost
  await t.key('\r', 80);
  assert.match(plain(t.raw()), /● \/cost +\d\d:\d\d\n/);
  assert.match(plain(t.raw()), /0 tokens in 0 tasks/, 'Enter ran the chosen command');
  await t.key('/reme');
  await t.key('\r', 60);
  view = screen(t.raw()).filter(Boolean);
  assert.ok(view.some((l) => l === '○ /remember'), '/remember needs your words: Enter completes it and waits');
  assert.doesNotMatch(plain(t.raw()), /unknown command/);
  t.input.end();
  await t.done;
});

test('IB-10: the working line pulses (the glyph changes) and a bright band moves along the words', () => {
  const mark = { bold: (t) => '[' + t + ']', dim: (t) => t };
  const glyphs = new Set(Array.from({ length: 20 }, (_, k) => liveFrame(k, 'planning', 3, mark).slice(2, 5)));
  assert.ok(glyphs.size >= 5, 'the glyph changes from frame to frame');
  for (const g of PULSE) assert.ok([...glyphs].some((x) => x.includes(g)), g + ' is one of the frames');
  const band = (k) => liveFrame(k, 'planning', 3, mark).slice(6).match(/\[(.)\]/g)?.join('') ?? '';
  assert.notEqual(band(4), band(8), 'the bright letters move');
  assert.match(liveFrame(6, 'planning', 3, mark), /3s$/);
  const plainFrame = liveFrame(6, 'planning', 3, { bold: (t) => t, dim: (t) => t });
  assert.match(plainFrame, /^ {2}. planning…  3s$/, 'without colour the words read plainly');
});

test('IB-11: typing @ lists project files under the input; Tab or Enter puts @path into the message; secrets and build folders are never listed', async () => {
  const { screen } = await import('./screen.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { projectFiles, matchFiles } = await import('../src/repl.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ib11-')));
  for (const d of ['src', 'src/bin', 'target/debug', 'node_modules/x']) mkdirSync(join(root, d), { recursive: true });
  for (const f of ['src/lib.rs', 'src/main.rs', 'src/bin/walcheck.rs', 'target/debug/tinykv', 'node_modules/x/i.js', '.env', 'Cargo.toml', 'id_rsa']) writeFileSync(join(root, f), 'x');
  const all = projectFiles(root);
  assert.deepEqual(all, ['Cargo.toml', 'src/bin/walcheck.rs', 'src/lib.rs', 'src/main.rs'], 'no build folders, no secrets');
  assert.deepEqual(matchFiles(all, 'ma'), ['src/main.rs']);
  assert.deepEqual(matchFiles(all, 'wal'), ['src/bin/walcheck.rs']);
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 80; output.rows = 24;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const tasks = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', project: root }, audit: async () => ({ stdout: '' }),
    runTask: async (p) => { tasks.push(p); return OK; } });
  const key = async (k, ms = 40) => { input.write(k); await wait(ms); };
  await key('explain @');
  let view = screen(raw).filter(Boolean);
  assert.ok(view.some((l) => /^│ ● @Cargo\.toml/.test(l)), 'the files are listed, the first chosen');
  assert.ok(!view.some((l) => /\.env|id_rsa|target\/|node_modules/.test(l)), 'never a secret or a build file');
  await key('li');
  view = screen(raw).filter(Boolean);
  assert.deepEqual(view.filter((l) => /^│ [●○] @/.test(l)), ['│ ● @src/lib.rs']);
  await key('\t');
  await key('please');
  await key('\r', 80);
  assert.match(tasks[0], /explain @src\/lib\.rs please$/, 'the chosen path went into the message, and Enter sent it after');
  input.end();
  await done;
});

test('IB-12: Shift+Tab cycles the mode in the status line and the run gets it; in ask mode the step is shown and y / n answer it', async () => {
  const { screen } = await import('./screen.mjs');
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const runs = [];
  const answers = [];
  let answered;
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1' }, audit: async () => ({ stdout: '' }),
    answer: async (a) => { answers.push(a); answered?.(); return { status: 200 }; },
    runTask: async (p, on, opts) => {
      runs.push(opts);
      on({ type: 'run', cancelToken: 'tok' });
      on({ type: 'ask', id: 'q1', tool: 'file.write', label: 'a.txt', diff: { created: true, added: 1, removed: 0, more: 0, rows: [{ kind: '+', n: 1, text: 'hello' }] } });
      await new Promise((r) => { answered = r; });
      return OK;
    } });
  const key = async (k, ms = 40) => { input.write(k); await wait(ms); };
  assert.match(screen(raw, { cols: 100, rows: 30 }).at(-1), /^ {2}full auto · /);
  await key('\u001b[Z'); // Shift+Tab
  assert.match(screen(raw, { cols: 100, rows: 30 }).at(-1), /^ {2}ask before changes · /);
  await key('\u001b[Z');
  assert.match(screen(raw, { cols: 100, rows: 30 }).at(-1), /^ {2}read only · /);
  await key('\u001b[Z');
  await key('\u001b[Z'); // back round to ask
  await key('write a\r', 120);
  assert.equal(runs[0].mode, 'ask', 'the run was started in ask mode');
  const view = screen(raw, { cols: 100, rows: 30 }).filter(Boolean);
  assert.ok(view.some((l) => l === '◆ Write a.txt?'), 'the step is asked before it runs');
  assert.ok(view.some((l) => /1 \+ hello/.test(l)), 'with what it would write');
  assert.match(view.at(-1), /waiting for you: y, n or a · a rule still decides after you/);
  assert.deepEqual(view.slice(-6, -3), ['│ ● yes  y', '│ ○ no  n', '│ ○ always in this project  a'].map((l) => l), 'its answers, with their keys');
  await key('x'); // other keys do nothing while it asks
  assert.equal(answers.length, 0);
  await key('y', 120);
  assert.deepEqual(answers, [{ cancelToken: 'tok', id: 'q1', allow: true }]);
  assert.ok(screen(raw, { cols: 100, rows: 30 }).some((l) => l === '● you said yes'));
  input.end();
  await done;
});

test('IB-13: a styled live row wider than the window is shortened by what is visible, never inside an escape code', async () => {
  const { createInputBox } = await import('../src/input-box.mjs');
  const output = new PassThrough();
  output.isTTY = true; output.columns = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const bold = (t) => '\u001b[1m' + t + '\u001b[22m';
  const box = createInputBox({ input: new PassThrough(), output, styler: { bold, dim: (t) => t }, onSubmit: () => {} });
  box.start();
  box.setLive('  ' + 'abcdefghij'.split('').map(bold).join('') + ' and a lot more words after it');
  const lastDraw = raw.slice(raw.lastIndexOf('\u001b[0J'));
  assert.doesNotMatch(lastDraw, /\u001b\[[0-9;]*(?![0-9;A-Za-z])/, 'no escape code is cut');
  assert.match(lastDraw, /^\u001b\[0J {2}abcdefghij and a lot more …\r\n/, "28 visible columns, plain, with an ellipsis");
  box.close();
});

test('IB-14: /model opens a picker under the box: arrow keys choose, Enter switches the next task\'s model, Esc keeps it', async () => {
  const { screen } = await import('./screen.mjs');
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 90; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const runs = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1' }, audit: async () => ({ stdout: '' }),
    models: async () => ({ status: 200, body: { models: ['deepseekv4.1-flash-1017', 'glm5.3', 'sarvam-105b'], default: 'deepseekv4.1-flash-1017' } }),
    runTask: async (p, on, opts) => { runs.push(opts); return OK; } });
  const key = async (k, ms = 60) => { input.write(k); await wait(ms); };
  await key('/model\r', 120);
  let view = screen(raw).filter(Boolean);
  assert.ok(view.some((l) => /choose a model/.test(l)), 'the picker is open');
  assert.ok(view.some((l) => /^│ ● deepseekv4\.1-flash-1017 {2}\(now\) +\(default for coding\)/.test(l)), 'the current model is chosen and marked');
  assert.ok(view.some((l) => /↑ ↓ choose · enter select · esc cancel/.test(l)));
  await key('\u001b[B'); // down: glm5.3
  view = screen(raw).filter(Boolean);
  assert.ok(view.some((l) => /^│ ● glm5\.3$/.test(l)));
  await key('\r', 120);
  assert.match(plain(raw), /model glm5\.3 +\(for the next tasks in this session\)/);
  await key('hello\r', 120);
  assert.equal(runs[0].model, 'glm5.3', 'the next task runs on the chosen model');
  await key('/model\r', 120);
  await key('\u001b', 800); // Esc (a lone Esc is held ~500 ms in case a key sequence follows)
  assert.match(plain(raw), /model unchanged: glm5\.3/);
  input.end();
  await done;
});

test('IB-16: the box is not written again when nothing on it changed (the live rows are set many times a second)', async () => {
  const { createInputBox } = await import('../src/input-box.mjs');
  const { styler } = await import('../src/ui.mjs');
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 60; output.rows = 20;
  const writes = [];
  output.on('data', (c) => writes.push(String(c)));
  const box = createInputBox({ input, output, styler: styler(false), status: () => 'status', onSubmit: () => {}, onClose: () => {} });
  box.show();
  await wait(20);
  const n0 = writes.length;
  box.setLive(['  plan  0/2 done', '    ▸ one']);
  await wait(10);
  const n1 = writes.length;
  assert.ok(n1 > n0, 'new live rows are drawn');
  for (let i = 0; i < 5; i += 1) box.setLive(['  plan  0/2 done', '    ▸ one']);
  await wait(10);
  assert.equal(writes.length, n1, 'the same rows again: nothing is written');
  box.setLive(['  plan  1/2 done', '    ✓ one']);
  await wait(10);
  assert.ok(writes.length > n1, 'a change is drawn');
  // Printing above the box takes it off the screen and draws it again, even though its own rows did not change.
  const n2 = writes.length;
  box.print('a line above');
  await wait(10);
  assert.ok(writes.slice(n2).join('').includes('plan  1/2 done'), 'after a line is printed above, the box is drawn again');
  box.close();
});

test('IB-17: the box is never taller than the window: the live rows give way from the top, down to none', async () => {
  const { createInputBox } = await import('../src/input-box.mjs');
  const { styler } = await import('../src/ui.mjs');
  // The box alone is 3 rows (an empty one, the input, the row under it). One row of the window is left free above it.
  for (const [rows, shown] of [[20, ['live one', 'live two', 'live three']], [6, ['live two', 'live three']], [5, ['live three']], [4, []], [3, []], [2, []]]) {
    const input = new PassThrough();
    const output = new PassThrough();
    output.isTTY = true; output.columns = 60; output.rows = rows;
    const writes = [];
    output.on('data', (c) => writes.push(String(c)));
    const box = createInputBox({ input, output, styler: styler(false), status: () => 'status', onSubmit: () => {}, onClose: () => {} });
    box.show();
    await wait(10);
    writes.length = 0;
    box.setLive(['live one', 'live two', 'live three']);
    await wait(10);
    const drawn = plain(writes.join('')).split('\r\n').map((l) => l.replace(/^\r/, '')); // the redraw starts with a carriage return
    assert.deepEqual(drawn.filter((l) => /^live /.test(l)), shown, rows + ' rows: the live rows that fit');
    if (rows >= 4) assert.ok(drawn.length <= rows - 1, rows + ' rows: the box is ' + drawn.length + ' rows');
    else assert.equal(drawn.filter((l) => /^live /.test(l)).length, 0, rows + ' rows: no live row when even the box does not fit');
    input.end();
  }
});
