// slice, unit 1: the / menu. Typing / at the start of the box lists every command (a window of 8 that scrolls, the
// whole list behind it), filtered as you type; ↑ ↓ move, Tab or Enter pick, Esc closes it and keeps the text. Driven
// through the real session on a fake terminal (test/screen.mjs replays what was written into a grid).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { MENU_FIRST, REPL_COMMANDS, menuCommands, startRepl } from '../src/repl.mjs';
import { moveIn, windowOf } from '../src/input-box.mjs';
import { screen } from './screen.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OK = { status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Hello there.', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 4000 }, budget: { maxTokens: 400_000 } } };

function tty({ models = null, rows: high = 30, cols: wide = 100, ...more } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = wide; output.rows = high;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const tasks = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam · m', project: '/p' }, models, ...more,
    runTask: async (p) => { tasks.push(p); return OK; }, audit: async () => ({ stdout: '' }) });
  const view = () => screen(raw, { cols: wide, rows: high }).filter(Boolean);
  const seen = () => screen(raw, { cols: wide, rows: high }).slice(-high); // only what is in the window now
  const rows = () => view().filter((l) => /^│ [●○] \/[a-z]/.test(l) || /^ {4}\/[a-z]/.test(l));
  return { input, tasks, raw: () => raw, view, seen, rows, key: async (k, ms = 30) => { input.write(k); await wait(ms); }, done };
}
const names = (rows) => rows.map((l) => /\/[a-z-]+/.exec(l)[0]);
const chosen = (rows) => names(rows.filter((l) => l.startsWith('│ ●')))[0];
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
  assert.ok(t.view().includes('○ /mo'), 'the text typed stays in the box');
  await t.key('\r', 80);
  assert.ok(t.view().some((l) => l.startsWith('● /model ')), 'Enter ran the command (the session echoes what it ran)');
  assert.ok(t.view().some((l) => /listed by the running harness/.test(l)), 'and /model answered');
  assert.deepEqual(t.tasks, [], 'a command is not sent to the AI as a task');
  t.input.end(); await t.done;
});

test('SM-4: Tab picks the chosen row into the box; a command that takes a value waits for it', async () => {
  const t = tty();
  await t.key('/res');
  assert.deepEqual(names(t.rows()), ['/resume', '/restore']);
  await t.key('\t');
  assert.ok(t.view().includes('○ /resume'), 'Tab filled the name (and a space after it)');
  assert.deepEqual(t.rows(), [], 'the menu closed: a value comes next');
  t.input.end(); await t.done;
});

test('SM-5: Esc closes the menu and keeps the text; typing again opens it; a second Esc clears the text', async () => {
  const t = tty();
  await t.key('/mo');
  assert.equal(t.rows().length, 1);
  await t.key('\u001b', 650); // a lone Esc (the key parser waits half a second for more)
  assert.equal(t.rows().length, 0, 'the menu is closed');
  assert.ok(t.view().includes('○ /mo'), 'the text is kept');
  await t.key('d');
  assert.deepEqual(names(t.rows()), ['/model'], 'typing opens the menu again');
  await t.key('\u001b', 650);
  await t.key('\u001b', 650);
  assert.ok(t.view().includes('○'), 'the second Esc clears the text');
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
  assert.ok(t.view().includes('○ /zzz'));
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
  assert.ok(t.view().includes('○ hello there'), 'the earlier message is back');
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

// 2026-12-24: "the user can't choose between them ... we can't scroll down or up" (the owner, on a Mac). What was found:
// in a window of 10 rows or fewer (an editor's terminal panel) the list was taller than the window; a long picker pushed
// its own marked row off the top; /resume and others could only be typed; a project's own commands were not in the list.
const DOWN = '\u001b[B';
const marked = (rows) => rows.filter((l) => /^│ ● /.test(l));

test('SM-9: in a window of any height the list fits: the chosen row is always on screen, and nothing is left behind', async () => {
  await Promise.all([5, 6, 7, 8, 9, 10, 11, 12, 14, 24].map(async (high) => {
    const t = tty({ rows: high, cols: 80 });
    await t.key('/');
    for (let i = 0; i <= 12; i++) {
      const v = t.seen();
      const say = high + ' rows, ' + i + ' downs:\n' + v.join('\n');
      assert.deepEqual(marked(v).map((l) => names([l])[0]), [NAMES[i]], say);
      assert.equal(v.filter((l) => l === '○ /').length, 1, say);
      assert.match(v.filter(Boolean).at(-1), new RegExp('^└ ' + (i + 1) + ' of '), say);
      await t.key(DOWN, 8);
    }
    await t.key('\u001b', 650);
    assert.equal(t.view().filter((l) => l.startsWith('○ /')).length, 1, high + ' rows: no copy of the input is left behind\n' + t.view().join('\n'));
    t.input.end(); await t.done;
  }));
});

test('SM-10: every way a terminal sends the arrows moves the choice; Page Down, Page Up, Ctrl-N and Ctrl-P too', async () => {
  const after = async (...keys) => { const t = tty(); await t.key('/'); for (const k of keys) await t.key(k, 25); await wait(40); const c = names(marked(t.view()))[0]; t.input.end(); await t.done; return c; };
  const [normal, application, split, three, mods, both, page, back, next, prev] = await Promise.all([
    after(DOWN), after('\u001bOB'), after('\u001b', '[B'), after('\u001b', '[', 'B'), after('\u001b[1;1B'), after(DOWN + DOWN),
    after('\u001b[6~'), after('\u001b[6~', '\u001b[5~'), after('\u000e'), after('\u000e', '\u0010')]);
  for (const c of [normal, application, split, three, mods, next]) assert.equal(c, NAMES[1]);
  assert.equal(both, NAMES[2]);
  assert.equal(page, NAMES[8]);
  assert.equal(back, NAMES[0]);
  assert.equal(prev, NAMES[0]);
  assert.equal(moveIn({ name: 'left' }, 0, 3, 8), null);
  assert.equal(windowOf(60, 59, 0, 12), 48);
});

test('SM-11: a long list to choose from (60 models) scrolls: the marked row stays on screen and Enter takes it', async () => {
  for (const high of [8, 12, 24]) {
    const all = Array.from({ length: 60 }, (_, i) => 'model-' + i);
    const t = tty({ rows: high, cols: 80, models: async () => ({ status: 200, body: { models: all, default: 'model-0' } }) });
    await t.key('/model\r', 120);
    for (let i = 0; i < 20; i++) await t.key(DOWN, 4);
    await wait(30);
    assert.match(marked(t.seen()).join(''), /model-20$/, high + ' rows:\n' + t.seen().join('\n'));
    assert.match(t.seen().join('\n'), /21 of 60/);
    await t.key('\r', 80);
    assert.match(t.view().join('\n'), /model model-20 /);
    t.input.end(); await t.done;
  }
});

test('SM-12: a command whose value is one of a list is chosen, not typed: /resume, /restore, /agent, /forget, /revoke-grant', async () => {
  const opened = [];
  const restored = [];
  const revoked = [];
  const gone = [];
  const at = (d) => '2026-12-' + d + 'T10:00:00.000Z';
  const session = { id: 'aaaaaaaa-0000', turns: [], save() {}, goal: () => null, setGoal() {}, meta: () => ({}), setMeta() {},
    tree: () => [{ id: 'aaaaaaaa-0000', turns: 1, first: 'this one', mtime: 9, children: [] },
      { id: 'bbbbbbbb-0000', turns: 2, first: 'fix the login page', at: at(22), mtime: 5, children: [{ id: 'cccccccc-0000', turns: 3, first: 'try it\n✓ another way', at: at(23), mtime: 7, children: [] }] }],
    open: (id) => { opened.push(id); return { ...session, id, turns: [{ task: 'earlier' }] }; } };
  const t = tty({ session,
    checkpoints: { list: () => [{ seq: 1, at: at(20), files: [{ path: 'a.js' }] }, { seq: 2, at: at(21), files: [{ path: 'b.js' }] }], restore: (n) => { restored.push(n); return { seq: 3, files: [{ path: 'a.js', to: 'x' }] }; } },
    acpAgents: async () => ({ status: 200, body: { agents: [{ name: 'claude', label: 'Claude Code', installed: true }, { name: 'codex', label: 'Codex', installed: false }] } }),
    lessons: { load: () => [{ text: 'first lesson' }, { text: 'second lesson' }], remove: (n) => { gone.push(n); return true; } },
    grants: { list: async () => [{ command: 'ls', revokedAt: 1, active: false }, { command: 'npm', args: ['test'], revokedAt: null, active: true }], revoke: async (n) => { revoked.push(n); return { command: 'npm test' }; } } });
  await t.key('/res'); await t.key('\r', 100); // the list of commands: Enter on /resume opens its choices, nothing to type
  let v = t.view();
  assert.deepEqual(v.filter((l) => /^│ [●○] /.test(l)), ['│ ● cccccccc  2026-12-23  3 tasks  try it ✓ another way', '│ ○ bbbbbbbb  2026-12-22  2 tasks  fix the login page'], 'newest first, without this one');
  await t.key(DOWN); await t.key('\r', 80);
  assert.deepEqual(opened, ['bbbbbbbb-0000']);
  await t.key('/restore'); await t.key('\r', 80); await t.key(DOWN); await t.key('\r', 80);
  assert.deepEqual(restored, [1], 'the newest is first; one down is checkpoint 1');
  await t.key('/revoke-grant'); await t.key('\r', 80); await t.key('\r', 80);
  assert.deepEqual(revoked, [2], 'one already revoked is not offered, and the number stays its own');
  await t.key('/forget'); await t.key('\r', 80); await t.key('\u001b', 650);
  assert.deepEqual(gone, [], 'Esc changes nothing');
  assert.match(t.view().join('\n'), /nothing chosen, nothing changed/);
  await t.key('/agent'); await t.key('\r', 80);
  v = t.view().filter((l) => /^│ [●○] /.test(l));
  assert.deepEqual(v, ["│ ● scarloop  (now)  Scarloop's own agent", '│ ○ claude           Claude Code · not connected: choosing it connects it'], 'only what is installed');
  await t.key(DOWN); await t.key('\r', 80);
  assert.match(t.view().join('\n'), /tasks now go to Claude Code/);
  await t.key('/forget-gate'); await t.key('\r', 80);
  assert.match(t.view().at(-3), /no gates yet/, 'an empty list says so');
  assert.deepEqual(t.tasks, [], 'none of it went to the AI');
  t.input.end(); await t.done;
});

test('SM-13: the custom commands of the project are in the list, after the first screen; a built-in name wins; off means off', async () => {
  const mine = [{ name: 'ship', description: 'cut a\nrelease', hint: '[version]' }, { name: 'tidy', description: null, hint: null }, { name: 'model', description: 'not me', hint: null }];
  const list = menuCommands(mine).map((c) => c.name);
  assert.deepEqual(list.slice(9, 11), ['/ship', '/tidy']);
  assert.equal(list.filter((n) => n === '/model').length, 1);
  const commands = { root: '/p', list: () => ({ commands: mine, problems: [] }), seen: { get: () => null, set: () => true } };
  const t = tty({ commands });
  await t.key('/sh');
  assert.match(marked(t.view()).join(''), /^│ ● \/ship +cut a release$/);
  await t.key('\t');
  assert.ok(t.view().includes('○ /ship'), 'it takes a value: the name is filled in and waits');
  t.input.end(); await t.done;
  const off = tty({ commands, env: { SCARLOOP_COMMANDS: 'off' } });
  await off.key('/sh');
  assert.equal(marked(off.view()).length, 0);
  off.input.end(); await off.done;
});
