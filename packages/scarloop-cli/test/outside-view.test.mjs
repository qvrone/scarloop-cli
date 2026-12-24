// What an outside agent's run shows in a live session (src/outside-view.mjs): what it does now, one row per thing done, its
// words as whole lines, a refusal in plain words with what to press. No rule name and no protocol name is ever on screen.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { aboutOf, createOutsideView, outsideQuestion, QUIET_AFTER_MS, refusalWords } from '../src/outside-view.mjs';
import { questionRows } from '../src/look.mjs';
import { styler } from '../src/ui.mjs';
import { PassThrough } from 'node:stream';
import { acpRunOnce } from '../src/acp-command.mjs';
import { startRepl } from '../src/repl.mjs';
import { screen } from './screen.mjs';

function view(over = {}) {
  let t = 0;
  const rows = [];
  let words = null;
  const v = createOutsideView({ label: 'Claude Code', folder: '/home/me/app', look: () => ({ s: styler(false), width: 90 }), clock: () => t,
    put: (r) => rows.push(...r), say: (l) => rows.push('> ' + l), live: (fn) => { words = fn; }, ...over });
  return { v, show: v.show, rows, live: () => words(), later: (ms) => { t += ms; } };
}

test('OV-1: the live row says what it is doing now, for how long, the time so far and how to stop it', () => {
  const c = view();
  c.show.started({ model: 'opus' });
  assert.match(c.rows[0], /Claude Code · opus has your task/);
  c.later(2000);
  c.show.tool({ id: '1', title: 'Read /home/me/app/src/a.js', toolKind: 'read', status: 'pending' });
  c.later(3000);
  assert.deepEqual(c.live(), ['Claude Code is reading src/a.js', '3s', '5s so far · esc stops it']);
  c.show.tool({ id: '1', status: 'completed' });
  assert.match(c.rows.at(-1), /^├ read +src\/a\.js$/);
  assert.match(c.live()[0], /is working$/);
  c.show.thought();
  assert.match(c.live()[0], /is thinking$/);
  c.show.tool({ id: '2', title: '`npm test`', toolKind: 'execute', status: 'in_progress' });
  assert.match(c.live()[0], /is running npm test$/);
  c.show.tool({ id: '2', status: 'failed' });
  assert.match(c.rows.at(-1), /^✗ failed +run npm test$/);
});

test('OV-2: nothing new for a while is said, with what it may be; a wait for the person is never counted as silence', async () => {
  const c = view();
  c.show.started({ model: null });
  c.later(QUIET_AFTER_MS + 12_000);
  assert.match(c.live()[2], /42s so far · esc stops it · quiet for 42s: thinking, or at its usage limit/);
  c.show.text('x');
  assert.doesNotMatch(c.live()[2], /quiet/);
  await c.v.waiting(async () => { c.later(120_000); assert.match(c.live()[0], /waits for your answer/); assert.doesNotMatch(c.live()[2], /quiet/); });
  assert.doesNotMatch(c.live()[2], /quiet/);
});

test('OV-2b: a no the person just gave is not told a second time as a refusal; the next refusal is told as usual', async () => {
  const c = view();
  const denied = (id, asked) => c.show.step({ tool: 'acp.execute', state: 'DENIED', kind: 'execute', what: 'npm test', row: asked ? 'auto_execute_person' : 'auto_rest', asked, toolCallId: id });
  await c.v.waiting(async () => false);
  denied('1', true);
  assert.deepEqual(c.rows, []);
  assert.match(c.live()[0], /goes on without it/);
  denied('2', true);
  assert.match(c.rows.join(' '), /refused.*nobody answered in 5 minutes/);
  assert.deepEqual(c.v.end().refusals.map((x) => x.because), ['you said no', 'nobody answered in 5 minutes']);
});

test('OV-3: streamed pieces of a line are one line; what is left comes at the end; blank rows never pile up', () => {
  const c = view();
  for (const p of ['Hel', 'lo ', 'there', '\n\n\n', 'Second', ' line']) c.show.text(p);
  assert.deepEqual(c.rows, ['> Hello there', '> ']);
  assert.deepEqual(c.v.end(), { said: true, refused: null, refusals: [] });
  assert.deepEqual(c.rows, ['> Hello there', '> ', '> Second line']);
});

test('OV-4: a refusal says what, why and what to press, once, and no rule name; its own failed end is not told again', () => {
  const c = view();
  c.show.tool({ id: '9', title: 'rm -rf build', toolKind: 'delete', status: 'pending' });
  c.show.step({ tool: 'acp.delete', state: 'DENIED', kind: 'delete', what: '/home/me/app/build', row: 'auto_rest', toolCallId: '9', ruleId: 'local.acp-permission', ruleVersion: 1, reason: 'claude: delete "x" decided by row auto_rest' });
  c.show.tool({ id: '9', status: 'failed' });
  const text = c.rows.join('\n');
  assert.match(text, /^✗ refused +delete build$/m);
  assert.match(text.replace(/\n│ +/g, ' '), /read, edit files in this folder, and run a command you say yes to, nothing else to be asked instead: press shift\+tab for "ask before changes", then send the task again/);
  assert.doesNotMatch(text, /acp|local\.|auto_|@1|row /);
  assert.equal(c.rows.filter((r) => /failed/.test(r)).length, 0);
  assert.match(c.live()[0], /goes on without it/);
  assert.equal(c.v.end().refused.press !== null, true);
  // An allowed step is not told twice, and a file Scarloop wrote is told by Scarloop's own row.
  const n = c.rows.length;
  c.show.step({ tool: 'acp.edit', state: 'UNCERTAIN' });
  assert.equal(c.rows.length, n);
  c.show.step({ tool: 'file.write', state: 'VERIFIED', label: 'a.txt' });
  assert.match(c.rows.at(-1), /a\.txt/);
});

test('OV-5: every row that can refuse has plain words; a no of the person says so; only full auto points to asking', () => {
  for (const row of ['auto_rest', 'edit_outside_run', 'auto_builder_edit_host_run', 'read_mode_rest', 'something_new', null]) for (const kind of ['execute', 'edit', 'other', 'delete']) {
    const [because, press] = refusalWords({ row, kind });
    assert.ok(because.length > 10 && !/_|acp|local\./.test(because + (press ?? '')), row + ' ' + because);
  }
  assert.match(refusalWords({ row: 'auto_execute_person', asked: true })[0], /nobody answered/);
  assert.equal(refusalWords({ row: 'auto_rest', kind: 'other', runMode: 'ask' })[1], null);
});

test('OV-6: the question shows the whole command on its own lines and says where it runs; other steps are one line', () => {
  const q = outsideQuestion('Claude Code', { kind: 'execute', title: 'cut here', command: 'cd web &&\nnpm test' });
  assert.equal(q.words, "Claude Code wants to run this command. Allow it once?\n  cd web &&\n  npm test\nIt runs on your computer itself, not in Scarloop's locked box.");
  assert.equal(q.title, 'run cd web && npm test');
  assert.equal(outsideQuestion('Claude Code', { kind: 'execute', command: 'x', commandCut: true }).cut, true);
  assert.equal(outsideQuestion('Claude Code', { kind: 'edit', title: 'Edit /home/me/app/a.js' }, '/home/me/app').words, 'Claude Code wants to edit a.js. Allow it once?');
  // A long command wraps under itself, so it never reads as Scarloop's own words.
  assert.deepEqual(questionRows('Allow?\n  ' + 'word '.repeat(9).trim() + '\nends', { s: styler(false), width: 34 }), ['◆ Allow?', '│   word word word word word', '│   word word word word', '│ ends']);
  assert.equal(aboutOf('search', 'grep "x" src'), '"x" src');
});

test('OV-7: in the real session, words that arrive in small uneven pieces read as flowing text: joined, wrapped at words and at the window, the name once', async () => {
  const said = 'I tried to run `scarloop symbolic decide "base empty; need outside read account"`, but the permission prompt was declined, so the command never ran and I have no output from it.\n\nHow would you like me to go on?\n\n- **Run it anyway:** approve the command when it prompts, or run it yourself.\n- **Look at how it works:** I can read the code and explain it.\n';
  const pieces = [];
  for (let i = 0, k = 0; i < said.length; k += 1) { const n = [1, 3, 7, 2, 11, 5][k % 6]; pieces.push(said.slice(i, i + n)); i += n; }
  const stream = async (_s, _p, body, on) => {
    assert.equal(body.attended, true, 'a person is at this terminal');
    on({ type: 'run', cancelToken: 't' });
    on({ type: 'started', agent: 'claude', model: 'opus' });
    for (const p of pieces) { on({ type: 'acp', kind: 'text', text: p }); await new Promise((r) => setTimeout(r, 1)); }
    return { status: 200, body: { agent: 'claude', model: 'opus', stopReason: 'end_turn', permissions: { allowed: 0, refused: 0 }, writes: 0, unasked: [], restorePoint: { run: 'rp-1', files: ['a.txt'] }, instructions: 'instructions not applied by Scarloop: the outside agent reads its own files' } };
  };
  for (const cols of [60, 100]) {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: cols, rows: 40 });
    let raw = '';
    output.on('data', (c) => { raw += c; });
    const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w', model: 'm', project: '/tmp/ov7' },
      runTask: async () => { throw new Error('not this one'); }, audit: async () => ({ stdout: '', stderr: '' }),
      session: { id: null, turns: [], save() {}, goal: () => null, setMeta: () => true, meta: () => ({ agent: 'claude' }) },
      acpRun: (plan) => acpRunOnce({ socket: 's', harnessStream: stream, harnessRequest: async () => ({ status: 200, body: {} }) }, plan), env: { SCARLOOP_PLAIN: '1' } });
    await new Promise((r) => setTimeout(r, 60));
    input.write('what would it decide?\r');
    await new Promise((r) => setTimeout(r, 900));
    const lines = screen(raw, { cols, rows: 200 }).map((l) => l.trimEnd());
    raw = '';
    input.write('/details\r');
    await new Promise((r) => setTimeout(r, 200));
    const details = screen(raw, { cols, rows: 200 }).join('\n').replace(/\s+/g, ' ');
    input.end();
    await done;
    const from = lines.findIndex((l) => /has your task/.test(l));
    const to = lines.findIndex((l) => /^✓ done/.test(l));
    const body = lines.slice(from + 1, to).map((l) => l.replace(/^│ ?/, ''));
    assert.ok(from > 0 && to > from, lines.join('\n'));
    assert.ok(body.every((l) => l.length <= cols), 'inside the window');
    const plainSaid = said.replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
    assert.equal(body.join(' ').replace(/`/g, '').replace(/[•*]/g, (c) => (c === '•' ? '-' : '')).replace(/\s+/g, ' ').trim(), plainSaid, 'every word whole, in order');
    assert.ok(body.length <= Math.ceil(said.length / (cols - 12)) + 8, 'wrapped at the window, not at the pieces: ' + body.length);
    assert.equal(lines.join('\n').match(/\[claude\]/g), null);
    assert.equal(lines.slice(from, to).filter((l) => /Claude Code/.test(l)).length, 1, 'the name once');
    // The end is what came of it; the technical facts wait behind /details, all of them.
    const end = lines.slice(to).join(' ').replace(/\s+/g, ' ');
    assert.match(end, /✓ done +1 file changed · 0s · \/details to put it back: scarloop undo rp-1/);
    assert.doesNotMatch(lines.join('\n'), /mode auto|allowed|instructions not applied/);
    for (const x of ['Claude Code · opus, the agent you chose with /agent', 'full auto', '0 allowed, 0 refused', 'a.txt', 'instructions not applied by Scarloop']) assert.ok(details.includes(x), x + ' in ' + details);
  }
});

test('OV-8: what an agent writes in markdown looks like it: lists, numbered lists, headings, bold, code; odd marks stay as written', async () => {
  const { createWords } = await import('../src/agent-words.mjs');
  const { wrapWords } = await import('../src/repl.mjs');
  const make = (color) => { const rows = createWords({ s: styler(color), wrap: wrapWords }); return (text, w = 30) => text.split('\n').flatMap((l) => rows(l, w)); };
  const md = make(false);
  assert.deepEqual(md('- **Run it anyway:** approve the command when it asks\n  - inner\n12. twelve is a number with a longer line'),
    ['• Run it anyway: approve the', '  command when it asks', '  • inner', '12. twelve is a number with a', '    longer line']);
  assert.deepEqual(md('## Two *ways*\n---\n> said\n- [ ] open\n- [x] shut'), ['Two ways', '─'.repeat(20), '> said', '☐ open', '☑ shut']);
  assert.deepEqual(md('```js\nif (a) {\n    b(**c**);\n\n- not a list\n}\n```\nafter', 40), ['  if (a) {', '      b(**c**);', '', '  - not a list', '  }', 'after']);
  assert.deepEqual(md('a * b * c, 2 ** 3 ** 4, *so*, `x **y**`, see [the page](https://e.test/a)', 90), ['a * b * c, 2 ** 3 ** 4, so, x **y**, see the page (https://e.test/a)']);
  assert.deepEqual(md('- **Look at how `symbolic *decide*` works:** I can', 60), ['• Look at how symbolic *decide* works: I can']);
  // Bold that wraps is bold on every row, and closed on every row.
  const bold = make(true)('**one two three four five six seven**', 20);
  assert.ok(bold.length === 2 && bold.every((r) => r.startsWith('\u001b[1m') && r.endsWith('\u001b[22m')), JSON.stringify(bold));
  // An agent cannot move the cursor or colour the screen.
  assert.doesNotMatch(md('- \u001b[2Jx\u0007')[0], /[\u001b\u0007]/);
});
