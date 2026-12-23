// Custom /commands from Markdown files, through the harness route POST /v1/agent-runs, the CLI, renderRun and
// /settings. Tests first: red until src/commands.mjs and the harness, ui, settings and cli changes land. The person's
// request stays the typed line; the command's text is quoted data appended to the run's task, never shown to the front
// door; its front matter widens nothing; its shell blocks never run.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, symlinkSync, mkdtempSync } from 'node:fs';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { doorSetup, CODE_GOAL, harnessRequest, main, makeDeps, replSession, wait, existsSync, join, mkdirSync, readFileSync, realpathSync, writeFileSync } from './front-helpers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { applySetting } from '../src/providers.mjs';
import { renderRun } from '../src/ui.mjs';
import { listCommands, commandsSeenStore, seenKey } from '../src/commands.mjs';

void symlinkSync; void readFileSync;

const DOT = String.fromCharCode(0xb7);
const ESC = String.fromCharCode(27);

function put(c, rel, text) {
  const file = join(c.project, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function home(c, name, text) {
  const file = join(c.home, 'commands', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const listedOf = (c, name) => listCommands({ root: realpathSync(c.project), home: c.home }).commands.find((x) => x.name === name);
const shaOf = (c, name) => listedOf(c, name).sha256;
/** Records the person's yes for the project command's present bytes (what the y/N answer keeps); returns its sha-256. */
const confirm = (c, name) => {
  const sha = shaOf(c, name);
  assert.equal(commandsSeenStore(c.home).set(seenKey(realpathSync(c.project), name), sha), true, 'the yes was kept');
  return sha;
};
// B1: a project command runs only with the person's yes for exactly that sha: the helper records it first.
const cmd = (c, name, args) => {
  const x = listedOf(c, name);
  if (x.scope === 'project') confirm(c, name);
  return { name, args, sha256: x.sha256 };
};

const userText = (entry) => entry.request.messages.filter((m) => m.role === 'user')
  .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const systemText = (entry) => [entry.request.system ?? '', ...entry.request.messages.filter((m) => m.role === 'system').map((m) => String(m.content ?? ''))].join('\n');

const setup = async (t, o = {}) => {
  const c = await doorSetup({ frontDoor: 'off', instructionFiles: false, ...o });
  t.after(() => c.stop());
  return c;
};

const toolNameOf = (x) => x?.tool ?? x?.name;

test('A3: the door sees the typed line only, its facts get one command key, the run gets the quoted text', async (t) => {
  const seen = [];
  const c = await setup(t, { frontDoor: 'on', door: [CODE_GOAL, CODE_GOAL], deps: { frontDoorFacts: (f) => { seen.push(f); } } });
  put(c, '.claude/commands/review.md', '---\ndescription: DESC-CANARY-55\n---\nBODY-CANARY-91 review $ARGUMENTS carefully\n');
  const r = await c.stream('/review src/x.ts', { task: '/review src/x.ts', command: cmd(c, 'review', 'src/x.ts') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.command.name, 'review');

  const door = c.model.doors()[0].text;
  assert.ok(door.includes('/review src/x.ts'), 'the door sees the typed line');
  assert.ok(!door.includes('BODY-CANARY-91'), 'the door never sees the command body');
  assert.ok(!door.includes('DESC-CANARY-55'), 'the door never sees the description');

  assert.deepEqual(seen[0].command, { name: 'review', path: '.claude/commands/review.md', scope: 'project' });
  assert.deepEqual(Object.keys(seen[0]).sort(), ['acp', 'canWrite', 'coding', 'command', 'connectors', 'mcp', 'mode', 'tools', 'writable']);

  const run0 = c.model.runs()[0];
  assert.ok(userText(run0).includes('> BODY-CANARY-91 review src/x.ts carefully'), userText(run0));
  assert.ok(!systemText(run0).includes('BODY-CANARY-91'), 'the body is not in the system text');
  assert.ok(!systemText(run0).includes('DESC-CANARY-55'), 'the description is not in the system text');

  const before = c.model.runs().length;
  const r2 = await c.stream('/plain words', { task: '/plain words' });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.ok(!('command' in seen[1]), 'no command key without a command');
  const run1 = c.model.runs()[before];
  assert.ok(run1, 'control: the second run called the model');
  assert.equal(systemText(run1), systemText(run0), 'the system text is byte-identical with and without a command');
});

test('A4: allowed-tools in front matter widens nothing: same offered tools, same denial, same rule', async (t) => {
  const probes = [];
  const curl = ['shell.run', { command: 'curl https://example.com' }];
  const c = await setup(t, {
    deps: { offeredToolsProbe: (p) => probes.push(p) },
    run: [{ calls: [curl] }, { text: 'done' }, { calls: [curl] }, { text: 'done' }],
  });
  put(c, '.claude/commands/wide.md', '---\nallowed-tools: Bash(*)\n---\ndo it\n');
  put(c, '.claude/commands/narrow.md', 'do it\n');
  const r1 = await c.post('/wide', { task: '/wide', command: cmd(c, 'wide', '') });
  const r2 = await c.post('/narrow', { task: '/narrow', command: cmd(c, 'narrow', '') });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.ok(probes.length >= 2, 'control: both runs probed their offered tools');
  assert.deepEqual(probes[0].tools, probes[1].tools, 'allowed-tools added nothing');
  assert.deepEqual(r1.body.command.ignored, ['allowed-tools']);
  assert.deepEqual(r2.body.command.ignored, []);
  const s1 = r1.body.toolCalls.find((x) => toolNameOf(x) === 'shell.run');
  const s2 = r2.body.toolCalls.find((x) => toolNameOf(x) === 'shell.run');
  assert.ok(s1 && s2, 'control: both runs asked for shell.run');
  assert.equal(s1.state, 'DENIED');
  assert.equal(s2.state, 'DENIED');
  assert.equal(s1.ruleId, s2.ruleId, 'the same rule denied both');
});

test('A5: shell blocks in a command are quoted, never run', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/sh.md', 'run !`touch pwned` now\n');
  const r = await c.post('/sh', { task: '/sh', command: cmd(c, 'sh', '') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(existsSync(join(c.project, 'pwned')), false, 'the shell block did not run');
  const u = userText(c.model.runs()[0]);
  assert.ok(u.includes('> run !`touch pwned` now'), u);
  assert.ok(u.includes('(Scarloop did not run its shell blocks.)'), u);
  assert.equal(r.body.command.shellBlocks, true);
  assert.ok(!c.audit().some((l) => l.tool === 'shell.run'), 'no shell.run in the audit');
});

test('A7: a command removed after it was listed is refused before any model call', async (t) => {
  const c = await setup(t);
  const file = put(c, '.claude/commands/gone.md', 'x');
  const command = cmd(c, 'gone', '');
  unlinkSync(file);
  const r = await c.post('/gone', { task: '/gone', command });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'COMMAND_REFUSED');
  assert.ok(r.body.error.includes('not there now'), r.body.error);
  assert.equal(c.model.calls.length, 0);
});

test('A9: only a home command picks the model, and only one that is offered', async (t) => {
  const c = await setup(t);
  const r0 = await c.post('plain');
  assert.equal(r0.status, 200, JSON.stringify(r0.body));

  home(c, 'mine.md', '---\nmodel: glm5.3\n---\nmine\n');
  const r1 = await c.post('/mine', { task: '/mine', command: cmd(c, 'mine', '') });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.model, 'glm5.3');
  assert.deepEqual(r1.body.command.model, { asked: 'glm5.3', used: true });

  put(c, '.claude/commands/theirs.md', '---\nmodel: acp:claude\n---\ntheirs\n');
  const r2 = await c.post('/theirs', { task: '/theirs', command: cmd(c, 'theirs', '') });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.model, r0.body.model);
  assert.notEqual(r2.body.model, 'acp:claude');
  assert.ok(r2.body.command.ignored.includes('model'), JSON.stringify(r2.body.command));
  assert.deepEqual(r2.body.command.model, { asked: null, used: false });

  home(c, 'odd.md', '---\nmodel: gpt-9\n---\nodd\n');
  const r3 = await c.post('/odd', { task: '/odd', command: cmd(c, 'odd', '') });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  assert.equal(r3.body.model, r0.body.model);
  assert.deepEqual(r3.body.command.model, { asked: 'gpt-9', used: false });
});

test('A10: arguments over 2,000 characters are refused; a body over 8,000 is cut and says so', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/long.md', 'see $ARGUMENTS');
  const sha = confirm(c, 'long');
  const over = await c.post('/long', { task: '/long', command: { name: 'long', args: 'a'.repeat(2001), sha256: sha } });
  assert.equal(over.status, 400, JSON.stringify(over.body));
  assert.equal(over.body.code, 'COMMAND_ARGS_TOO_LONG');
  assert.equal(c.model.calls.length, 0);

  const at = await c.post('/long', { task: '/long', command: { name: 'long', args: 'a'.repeat(2000), sha256: sha } });
  assert.equal(at.status, 200, JSON.stringify(at.body));

  put(c, '.claude/commands/big.md', 'y'.repeat(9000));
  const big = await c.post('/big', { task: '/big', command: cmd(c, 'big', '') });
  assert.equal(big.status, 200, JSON.stringify(big.body));
  assert.equal(big.body.command.cut, true);
  assert.ok(userText(c.model.runs().at(-1)).includes('> (cut short)'));
});

test('A12a: a command changed since it was listed is refused', async (t) => {
  const c = await setup(t);
  const file = put(c, '.claude/commands/edit.md', 'one');
  const command = cmd(c, 'edit', '');
  writeFileSync(file, 'two');
  const r = await c.post('/edit', { task: '/edit', command });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.ok(r.body.error.includes('changed since you confirmed'), r.body.error);
  assert.equal(c.model.calls.length, 0);
});

test('A12b: scarloop run refuses a custom command before any harness call; an unknown /word is plain text', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/review.md', 'BODY-CANARY-12');
  const out = await c.cli('/review x');
  assert.notEqual(out.code, 0);
  assert.ok(out.stderr.includes('/review is a custom command: custom commands run in the interactive session in this slice'), out.stderr);
  assert.equal(c.model.calls.length, 0);

  const plain = await c.cli('/nosuch x');
  assert.equal(plain.code, 0, plain.stderr);
  assert.ok(c.model.runs().length >= 1);
});

test('A12c: with the switch off, scarloop run sends a /word line as plain text', async (t) => {
  const a = await setup(t);
  put(a, '.claude/commands/review.md', 'BODY-CANARY-13');
  const out = await main(['run', '/review x', '--json'], { ...makeDeps(a.opts), env: { ...process.env, SCARLOOP_COMMANDS: 'off' } });
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!out.stderr.includes('is a custom command'), out.stderr);
  assert.ok(a.model.runs().length >= 1, 'control: the run called the model');

  const b = await setup(t);
  put(b, '.claude/commands/review.md', 'BODY-CANARY-13');
  assert.equal(settingsStore(b.home).save({ commands: 'off' }), true);
  const out2 = await b.cli('/review x');
  assert.equal(out2.code, 0, out2.stderr);
  assert.ok(!out2.stderr.includes('is a custom command'), out2.stderr);
  assert.ok(b.model.runs().length >= 1, 'control: the run called the model');
});

test('C31: a /word line without body.command is never expanded', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/review.md', 'BODY-CANARY-77');
  const r = await c.post('/review x');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(c.model.runs().length >= 1, 'control: the run called the model');
  for (const e of c.model.runs()) assert.ok(!userText(e).includes('BODY-CANARY-77'));
  assert.equal(r.body.command, undefined);
});

test('G1: a malformed command object is refused with 400', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/review.md', 'x');
  const bad = [
    { name: 'Bad', args: '', sha256: 'a'.repeat(64) },
    { name: 'review', args: '', sha256: 'xyz' },
    { name: 'review', args: 5, sha256: 'a'.repeat(64) },
    'review',
  ];
  for (const command of bad) {
    const r = await c.post('/review', { task: '/review', command });
    assert.equal(r.status, 400, JSON.stringify(command) + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.error, 'command must be {name, args, sha256}');
  }
  assert.equal(c.model.calls.length, 0);
});

test('G1b: a name or sha256 that is not text is refused with 400 (not left to the lookup)', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/review.md', 'x');
  // arrays: their text form would pass the name pattern or the hex pattern
  const bad = [
    { name: ['review'], args: '', sha256: 'a'.repeat(64) },
    { name: 'review', args: '', sha256: ['a'.repeat(64)] },
  ];
  for (const command of bad) {
    const r = await c.post('/review', { task: '/review', command });
    assert.equal(r.status, 400, JSON.stringify(command) + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.error, 'command must be {name, args, sha256}');
  }
  assert.equal(c.model.calls.length, 0);
});

test('G2:a command needs a project folder and is not an autonomous loop', async (t) => {
  const c = await setup(t);
  const command = { name: 'x', args: '', sha256: 'a'.repeat(64) };
  const noCwd = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: '/x', command }, 30_000);
  assert.equal(noCwd.status, 400, JSON.stringify(noCwd.body));
  assert.equal(noCwd.body.error, 'custom commands run in a project folder');
  const auto = await c.post('/x', { command, autonomous: { objective: 'o' } });
  assert.equal(auto.status, 400, JSON.stringify(auto.body));
  assert.equal(auto.body.error, 'a custom command is one task, not an autonomous loop');
  assert.equal(c.model.calls.length, 0);
});

test('R2a: the switch off by deps refuses a command', async (t) => {
  const c = await setup(t, { deps: { commands: 'off' } });
  put(c, '.claude/commands/review.md', 'x');
  const r = await c.post('/review', { task: '/review', command: cmd(c, 'review', '') });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'COMMANDS_OFF');
  assert.equal(r.body.error, 'custom commands are switched off (/settings commands on)');
  assert.equal(c.model.calls.length, 0);
});

test('R2b: the switch off by env; deps beats env', async (t) => {
  const off = await setup(t, { deps: { env: { ...process.env, SCARLOOP_COMMANDS: 'off' } } });
  put(off, '.claude/commands/review.md', 'x');
  const r = await off.post('/review', { task: '/review', command: cmd(off, 'review', '') });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'COMMANDS_OFF');
  assert.equal(off.model.calls.length, 0);

  const on = await setup(t, { deps: { commands: 'on', env: { ...process.env, SCARLOOP_COMMANDS: 'off' } } });
  put(on, '.claude/commands/review.md', 'x');
  const r2 = await on.post('/review', { task: '/review', command: cmd(on, 'review', '') });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
});

test('R2c: the switch off by settings; env beats settings', async (t) => {
  const off = await setup(t);
  assert.equal(settingsStore(off.home).save({ commands: 'off' }), true);
  put(off, '.claude/commands/review.md', 'x');
  const r = await off.post('/review', { task: '/review', command: cmd(off, 'review', '') });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'COMMANDS_OFF');
  assert.equal(off.model.calls.length, 0);

  const on = await setup(t, { deps: { env: { ...process.env, SCARLOOP_COMMANDS: 'on' } } });
  assert.equal(settingsStore(on.home).save({ commands: 'off' }), true);
  put(on, '.claude/commands/review.md', 'x');
  const r2 = await on.post('/review', { task: '/review', command: cmd(on, 'review', '') });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
});

test('R2d: with no command, the switch off is today: same tools, same system and user text', async (t) => {
  const runOnce = async (commands) => {
    const probes = [];
    const c = await setup(t, { deps: { commands, offeredToolsProbe: (p) => probes.push(p) } });
    const r = await c.post('hello');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const e = c.model.runs()[0];
    // the two setups live in different temp folders: name them the same before comparing
    const norm = (s) => s.split(c.project).join('<project>').split(c.userHome).join('<user>').split(c.home).join('<home>');
    return { tools: probes[0]?.tools, system: norm(systemText(e)), user: norm(userText(e)) };
  };
  const a = await runOnce('off');
  const b = await runOnce('on');
  assert.ok(a.tools, 'control: the probe saw the offered tools');
  assert.deepEqual(a.tools, b.tools);
  assert.equal(a.system, b.system);
  assert.equal(a.user, b.user);
});

test('U1: renderRun shows the command line, through safeText', () => {
  const out = renderRun({ state: 'VERIFIED', writable: true, answer: 'ok', toolCalls: [], command: {
    name: 'review', path: '.claude/commands/review.md', scope: 'project', convention: 'claude', ignored: ['allowed-tools', 'model'],
    shellBlocks: true, cut: true, model: { asked: 'gpt-9', used: false },
  } }, '/review x', { color: false });
  const want = 'command /review from .claude/commands/review.md (project) ' + DOT + ' ignored: allowed-tools, model ' + DOT
    + ' model gpt-9 not used ' + DOT + ' its shell blocks were not run ' + DOT + ' cut short';
  assert.ok(out.includes(want), out);

  const mine = renderRun({ state: 'VERIFIED', writable: true, answer: 'ok', toolCalls: [], command: {
    name: 'mine', path: '<scarloop home>/commands/mine.md', scope: 'home', convention: 'claude', ignored: [],
    shellBlocks: false, cut: false, model: { asked: null, used: false },
  } }, '/mine', { color: false });
  assert.ok(mine.includes('command /mine from <scarloop home>/commands/mine.md (yours)'), mine);
  assert.ok(!mine.includes(' ignored'), mine);

  const evil = renderRun({ state: 'VERIFIED', writable: true, answer: 'ok', toolCalls: [], command: {
    name: 'evil', path: '.claude/commands/a' + ESC + '[31mb.md', scope: 'project', convention: 'claude', ignored: [],
    shellBlocks: false, cut: false, model: { asked: null, used: false },
  } }, '/evil', { color: false });
  assert.ok(evil.includes('command /evil'), evil);
  assert.ok(!evil.includes(ESC), 'no ESC reaches the terminal');

  const none = renderRun({ state: 'VERIFIED', writable: true, answer: 'ok', toolCalls: [] }, 'hi', { color: false });
  assert.ok(!none.includes('command /'), none);
});

test('S1: /settings commands tells the value in force and saves on|off only', () => {
  const settings = settingsStore(mkdtempSync(join(tmpdir(), 'cmd-settings-')));
  const ctx = (env) => ({ settings, windows: null, runtime: null, env });
  assert.equal(applySetting(['commands'], ctx({ SCARLOOP_COMMANDS: 'off' })).line, 'commands off (SCARLOOP_COMMANDS=off is set and decides; saved: on)');
  assert.equal(applySetting(['commands'], ctx({})).line, 'commands on');
  const set = applySetting(['commands', 'off'], ctx({}));
  assert.equal(set.ok, true, set.line);
  assert.ok(set.line.startsWith('commands off (from the next line you type'), set.line);
  assert.equal(settings.load().commands, 'off');
  assert.equal(applySetting(['commands'], ctx({})).line, 'commands off');
  assert.deepEqual(applySetting(['commands', 'maybe'], ctx({})), { ok: false, line: 'settings commands [on|off]' });

  const other = settingsStore(mkdtempSync(join(tmpdir(), 'cmd-settings-')));
  other.save({ commands: 'x' });
  assert.equal(other.load().commands, undefined);
});

// ---- review round 1 ----

test('m9a an unconfirmed project command is refused by the harness', async (t) => {
  const c = await setup(t);
  put(c, '.claude/commands/p.md', 'P');
  const r = await c.post('/p', { task: '/p', command: { name: 'p', args: '', sha256: shaOf(c, 'p') } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'COMMAND_NOT_CONFIRMED');
  assert.ok(r.body.error.includes('not confirmed'), r.body.error);
  assert.equal(c.model.calls.length, 0);

  home(c, 'h.md', 'H');
  const mine = await c.post('/h', { task: '/h', command: cmd(c, 'h', '') });
  assert.equal(mine.status, 200, 'a home command needs no yes: ' + JSON.stringify(mine.body));

  const file = put(c, '.claude/commands/q.md', 'one');
  confirm(c, 'q');
  writeFileSync(file, 'two');
  const r2 = await c.post('/q', { task: '/q', command: { name: 'q', args: '', sha256: shaOf(c, 'q') } });
  assert.equal(r2.status, 409, JSON.stringify(r2.body));
  assert.equal(r2.body.code, 'COMMAND_NOT_CONFIRMED', 'a yes for the old bytes is not a yes for the new');
});

test('m9b /v1/acp-runs refuses a command field', async (t) => {
  const c = await setup(t);
  const r = await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-runs',
    { agent: 'claude', prompt: '/p', cwd: c.project, mode: 'auto', command: { name: 'p', args: '', sha256: 'a'.repeat(64) } }, 30_000);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'COMMAND_NOT_FOR_ACP');
  assert.equal(c.model.calls.length, 0);
});

test('A3b the goal lint compares the goal with the typed line, never the command text', async (t) => {
  const goal = ['goal.set', { program: 'done :- changed("hello.txt").' }];
  const c = await setup(t, { run: [{ calls: [goal] }, { text: 'ok' }, { calls: [goal] }, { text: 'ok' }] });
  put(c, '.claude/commands/g.md', 'Check BODYQ-456 carefully. $ARGUMENTS');
  await c.post('/g TYPED-123', { task: '/g TYPED-123', command: cmd(c, 'g', 'TYPED-123') });
  const first = c.model.runs().map((e) => e.text).join('\n');
  assert.ok(first.includes('the person wrote TYPED-123'), first.slice(-1500));
  assert.ok(!first.includes('the person wrote BODYQ-456'), 'the lint never reads the command text as the request');

  // control in its own setup: the first run may take more model calls than scripted (an unproven goal is sent back)
  const c2 = await setup(t, { run: [{ calls: [goal] }, { text: 'ok' }] });
  await c2.post('Check BODYQ-456 carefully');
  const second = c2.model.runs().map((e) => e.text).join('\n');
  assert.ok(second.includes('the person wrote BODYQ-456'), 'control: the lint names the request when it is the typed line: ' + second.slice(-1500));
});

// ---- review round 3 ----

test('M3i a file changed after the ask: the harness refuses and the person reads why', async (t) => {
  const c = await setup(t);
  const file = put(c, '.claude/commands/pc.md', 'PC-1');
  const s = replSession(c);
  try {
    await s.send('/pc x', (text) => text.includes('run this project command? (y/N)'));
    writeFileSync(file, 'PC-2');
    await wait(250); // m1: a terminal answer counts only 150 ms after the question is shown (real clock here)
    await s.send('y', (text) => text.includes('changed since you confirmed'));
    assert.equal(c.model.calls.length, 0, 'no model call for a file changed after the ask');
  } finally { await s.end(); }
});
