// slice, unit 2: your own message is a block (rule, "you HH:MM", a bar on every row, bold words), so it is the easiest
// thing to find when you scroll back. Frame tests at 40, 80 and 120 columns, with colour and without.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { YOU_MAX_ROWS, displayWidth, wrapDisplay, youBlock } from '../src/ui.mjs';
import { startRepl } from '../src/repl.mjs';
import { screen } from './screen.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plainS = { bold: (t) => t, dim: (t) => t };
const markS = { bold: (t) => '<b>' + t + '</b>', dim: (t) => '<d>' + t + '</d>' };
const strip = (t) => t.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

test('YB-1: the block is a rule, a "you  HH:MM" label and the words behind a bar, at 40, 80 and 120 columns', () => {
  for (const width of [40, 80, 120]) {
    const rows = youBlock('hey what kind of context mechanism do you use?', { s: plainS, width, time: '01:26' }).split('\n');
    assert.equal(rows[0], '─'.repeat(width - 1), 'a rule across the window');
    assert.match(rows[1], /^ ▌ you {2,}01:26$/);
    assert.equal(displayWidth(rows[1]), width - 1, 'the time sits at the right edge');
    assert.ok(rows.slice(2).every((r) => r.startsWith(' ▌ ')), 'every row of the message has the bar');
    assert.equal(rows.slice(2).map((r) => r.slice(3)).join(' '), 'hey what kind of context mechanism do you use?', 'nothing is lost in wrapping');
    assert.ok(rows.every((r) => displayWidth(r) <= width), 'no row is wider than the window');
  }
});

test('YB-2: the words are bold and the label is dim, so it differs from the answer\'s plain text', () => {
  const rows = youBlock('hello', { s: markS, width: 80, time: '09:05' }).split('\n');
  assert.equal(rows[2], ' <b>▌ hello</b>');
  assert.match(rows[1], /^ <b>▌<\/b><d> you +09:05<\/d>$/);
  assert.notEqual(youBlock('hello', { s: markS, width: 80 }), youBlock('hello', { s: plainS, width: 80 }), 'a version without the weight differs');
});

test('YB-3: a long message keeps the bar on every row up to 12 rows, then says how many more; the history keeps all of it', () => {
  const long = Array.from({ length: 30 }, (_, i) => 'line ' + (i + 1)).join('\n');
  const rows = youBlock(long, { s: plainS, width: 80 }).split('\n');
  assert.equal(rows.length, 2 + YOU_MAX_ROWS + 1);
  assert.equal(rows.at(-1), ' ▌ … 18 more lines (all of it is in the history)');
  assert.ok(rows.slice(2, -1).every((r) => r.startsWith(' ▌ line ')));
  assert.ok(!youBlock('x\ny', { s: plainS, width: 80 }).includes('more'));
});

test('YB-4: wide characters and emoji count by columns, not code points', () => {
  assert.equal(displayWidth('日本語'), 6);
  assert.equal(displayWidth('a🙂b'), 4);
  assert.equal(displayWidth('é'), 1, 'a combining mark takes no column');
  const rows = youBlock('日本語'.repeat(10), { s: plainS, width: 40 }).split('\n').slice(2);
  assert.ok(rows.length >= 2, 'it wrapped');
  assert.ok(rows.every((r) => displayWidth(r) <= 40), 'every row fits the window: ' + rows.map(displayWidth));
  assert.equal(rows.map((r) => r.slice(3)).join(''), '日本語'.repeat(10));
  assert.deepEqual(wrapDisplay('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(wrapDisplay('aaa bbb ccc', 8), ['aaa bbb', 'ccc'], 'a break at a space is preferred');
});

test('YB-5: the width is read at every call: the same message at 120 then at 40 columns redraws at 40', () => {
  const wide = youBlock('x '.repeat(30).trim(), { s: plainS, width: 120 }).split('\n');
  const narrow = youBlock('x '.repeat(30).trim(), { s: plainS, width: 40 }).split('\n');
  assert.ok(wide.length < narrow.length);
  assert.ok(narrow.every((r) => displayWidth(r) <= 40));
});

test('YB-6: control and escape characters in your message cannot move the cursor or recolour the window', () => {
  const t = youBlock('hi\u001b[2Jthere\u0007', { s: plainS, width: 80 });
  assert.ok(!t.includes('\u001b') && !t.includes('\u0007'));
});

function tty({ columns = 80 } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = columns; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const done = startRepl({ input, output, mode: { color: true }, info: { version: '0.2.0', workspace: 'ws-1', model: 'm', project: '/p' }, now: () => new Date(2026, 10, 19, 1, 26),
    runTask: async () => ({ status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Hello there.', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 4000 }, budget: { maxTokens: 400_000 } } }),
    audit: async () => ({ stdout: '' }) });
  return { input, raw: () => raw, key: async (k, ms = 60) => { input.write(k); await wait(ms); }, done };
}

test('YB-7: in the session, what you send appears as the block above the answer, with the time, and the answer stays plain', async () => {
  const t = tty();
  await t.key('hey what kind of context mechanism do you use?');
  await t.key('\r', 150);
  const view = screen(t.raw(), { cols: 80, rows: 30 }).filter(Boolean);
  const at = view.findIndex((l) => l === ' ▌ you' + ' '.repeat(80 - 7 - 5) + '01:26');
  assert.ok(at > 0, 'the label with the time is on screen:\n' + view.join('\n'));
  assert.equal(view[at - 1], '─'.repeat(79), 'a rule above it');
  assert.equal(view[at + 1], ' ▌ hey what kind of context mechanism do you use?');
  assert.match(view.slice(at + 2).join('\n'), /Hello there\./);
  assert.ok(t.raw().includes('\u001b[1m ▌ hey') || t.raw().includes(' \u001b[1m▌ hey what'), 'the message row is bold in the raw stream');
  assert.ok(!view.some((l) => l.startsWith('› hey')), 'it replaces the old "› " echo');
  t.input.end(); await t.done;
});

test('YB-8: without a terminal the message is echoed the old plain way (no bars, no rule)', async () => {
  const input = new PassThrough(); const output = new PassThrough(); let raw = '';
  output.on('data', (c) => { raw += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'w', model: 'm', project: null }, runTask: async () => ({ status: 200, body: { answer: 'ok' } }), audit: async () => ({ stdout: '' }) });
  input.write('/\n'); await wait(40); input.end(); await done;
  assert.ok(!strip(raw).includes('▌'));
});
