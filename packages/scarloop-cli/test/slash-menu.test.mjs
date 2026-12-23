// slice, unit 1: the / menu. Typing / at the start of the box lists every command (a window of 8 that scrolls, the
// whole list behind it), filtered as you type; ↑ ↓ move, Tab or Enter pick, Esc closes it and keeps the text. Driven
// through the real session on a fake terminal (test/screen.mjs replays what was written into a grid).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { MENU_FIRST, REPL_COMMANDS, menuCommands, startRepl } from '../src/repl.mjs';
import { screen } from './screen.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OK = { status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Hello there.', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 4000 }, budget: { maxTokens: 400_000 } } };

function tty({ models = null } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const tasks = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam · m', project: '/p' }, models,
    runTask: async (p) => { tasks.push(p); return OK; }, audit: async () => ({ stdout: '' }) });
  const view = () => screen(raw, { cols: 100, rows: 30 }).filter(Boolean);
  const rows = () => view().filter((l) => /^ {2}[› ] +\/[a-z]/.test(l) || /^ {4}\/[a-z]/.test(l));
  return { input, tasks, raw: () => raw, view, rows, key: async (k, ms = 30) => { input.write(k); await wait(ms); }, done };
}
const names = (rows) => rows.map((l) => /\/[a-z-]+/.exec(l)[0]);
const chosen = (rows) => names(rows.filter((l) => l.startsWith('  ›')))[0];
const NAMES = menuCommands().map((c) => c.name);

test('SM-1: typing / lists commands under the input: the first screen is the commands people reach for, the first one chosen', async () => {
  const t = tty();
  await t.key('/');
  assert.deepEqual(names(t.rows()), NAMES.slice(0, 8), 'the window shows the first 8');
  assert.deepEqual(NAMES.slice(0, MENU_FIRST.filter((n) => NAMES.includes(n)).length), MENU_FIRST.filter((n) => NAMES.includes(n)));
  assert.equal(chosen(t.rows()), '/model');
  assert.ok(t.view().some((l) => new RegExp('1 of ' + REPL_COMMANDS.length).test(l)), 'the footer says how many there are');
  assert.ok(t.view().some((l) => /esc close/.test(l)), 'and how to leave it');
  t.input.end(); await t.done;
});

test('SM-2: the window scrolls with the arrows: every one of the commands can be reached, and the last wraps back to the first', async () => {
  const t = tty();
  await t.key('/');
  for (let i = 0; i < 20; i++) await t.key('\u001b[B', 5);
  assert.equal(chosen(t.rows()), NAMES[20], 'after 20 downs the 21st command is chosen');
  assert.equal(t.rows().length, 8, 'still 8 rows in the window');
  assert.ok(!names(t.rows()).includes('/model'), 'the first rows have scrolled out');
  for (let i = 0; i < NAMES.length - 21; i++) await t.key('\u001b[B', 5);
  assert.equal(chosen(t.rows()), NAMES.at(-1), 'the last command is reachable');
  await t.key('\u001b[B', 20);
  assert.equal(chosen(t.rows()), NAMES[0], 'one more wraps to the first');
  assert.deepEqual(names(t.rows()), NAMES.slice(0, 8));
  t.input.end(); await t.done;
});

test('SM-3: the list filters as you type (/mo -> /model) and Enter runs the chosen command', async () => {
  const t = tty();
  await t.key('/');
  await t.key('m');
  await t.key('o');
  assert.deepEqual(names(t.rows()), ['/model'], '/mo matches /model only');
  assert.ok(t.view().includes('› /mo'), 'the text typed stays in the box');
  await t.key('\r', 80);
  assert.ok(t.view().some((l) => l === ' ▌ /model'), 'Enter ran the command (the session echoes what it ran)');
  assert.ok(t.view().some((l) => /listed by the running harness/.test(l)), 'and /model answered');
  assert.deepEqual(t.tasks, [], 'a command is not sent to the AI as a task');
  t.input.end(); await t.done;
});

test('SM-4: Tab picks the chosen row into the box; a command that takes a value waits for it', async () => {
  const t = tty();
  await t.key('/res');
  assert.deepEqual(names(t.rows()), ['/resume', '/restore']);
  await t.key('\t');
  assert.ok(t.view().includes('› /resume'), 'Tab filled the name (and a space after it)');
  assert.deepEqual(t.rows(), [], 'the menu closed: a value comes next');
  t.input.end(); await t.done;
});

test('SM-5: Esc closes the menu and keeps the text; typing again opens it; a second Esc clears the text', async () => {
  const t = tty();
  await t.key('/mo');
  assert.equal(t.rows().length, 1);
  await t.key('\u001b', 650); // a lone Esc (the key parser waits half a second for more)
  assert.equal(t.rows().length, 0, 'the menu is closed');
  assert.ok(t.view().includes('› /mo'), 'the text is kept');
  await t.key('d');
  assert.deepEqual(names(t.rows()), ['/model'], 'typing opens the menu again');
  await t.key('\u001b', 650);
  await t.key('\u001b', 650);
  assert.ok(t.view().includes('›'), 'the second Esc clears the text');
  t.input.end(); await t.done;
});

test('SM-6: normal typing is never swallowed: a path, a word with a slash, a name that is no command are sent as written', async () => {
  const t = tty();
  await t.key('/usr/local/bin');
  assert.equal(t.rows().length, 0, 'no command starts with that: no menu');
  await t.key('\r', 80);
  await t.key('what is 1/2 of 10');
  assert.equal(t.rows().length, 0, 'a / inside a sentence opens nothing');
  await t.key('\r', 80);
  await t.key('/zzz');
  await t.key('\t', 20); // Tab with no match used to throw on the command objects
  assert.ok(t.view().includes('› /zzz'));
  await t.key('\r', 80);
  assert.equal(t.tasks.length, 2, 'the path and the sentence were sent; /zzz is not a command and is said so');
  assert.ok(t.tasks[0].includes('/usr/local/bin') && t.tasks[1].includes('what is 1/2 of 10'));
  assert.match(t.view().join('\n'), /unknown command; \/help lists them/);
  t.input.end(); await t.done;
});

test('SM-7: history still works with the menu: ↑ on an empty box brings the last message back, and the menu does not take ↑ then', async () => {
  const t = tty();
  await t.key('hello there');
  await t.key('\r', 80);
  await t.key('/');
  await t.key('\u001b', 650); // closes the menu
  await t.key('\u001b', 650); // clears the text
  await t.key('\u001b[A');
  assert.ok(t.view().includes('› hello there'), 'the earlier message is back');
  t.input.end(); await t.done;
});

test('SM-8: a terminal that is not a TTY has no menu: a bare / prints the whole list, one command per line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'm', project: null }, runTask: async () => OK, audit: async () => ({ stdout: '' }) });
  input.write('/\n');
  await wait(60);
  input.end();
  await done;
  for (const [c] of REPL_COMMANDS) assert.ok(raw.includes(c.split(' ')[0]), c + ' is in the list');
  assert.doesNotMatch(raw, /unknown command/);
});

test('SM-9: the menu names every command /help knows, each with a description, and none twice', () => {
  const all = menuCommands();
  assert.equal(all.length, REPL_COMMANDS.length);
  assert.equal(new Set(all.map((c) => c.name)).size, all.length);
  for (const c of all) assert.ok(c.about.length >= 10, c.name + ' says what it does');
  for (const n of MENU_FIRST) assert.ok(n === '/effort' || all.some((c) => c.name === n), n + ' is a real command');
});

test('SM-10: /status, /plan and /copy exist and say true things', async () => {
  const t = tty();
  await t.key('/status');
  await t.key('\r', 80);
  assert.match(t.view().join('\n'), /model +the default|model +Sarvam/);
  assert.match(t.view().join('\n'), /mode +⏵⏵ full auto/);
  await t.key('/plan');
  await t.key('\r', 80);
  assert.match(t.view().join('\n'), /⏸ read only/);
  await t.key('/copy');
  await t.key('\r', 80);
  assert.match(t.view().join('\n'), /nothing to copy yet/, 'nothing to copy before an answer');
  await t.key('say hi');
  await t.key('\r', 120);
  await t.key('/copy');
  await t.key('\r', 80);
  assert.match(t.raw(), /\u001b\]52;c;SGVsbG8gdGhlcmUu\u0007/, 'the answer went to the clipboard by OSC 52');
  assert.match(t.view().join('\n'), /copied the last answer \(12 characters\)/);
  t.input.end(); await t.done;
});
