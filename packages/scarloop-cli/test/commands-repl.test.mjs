// Custom /commands from Markdown files in the interactive session (src/repl.mjs + src/commands.mjs), driven through
// in-memory streams (a pipe, like agent-switch.test.mjs). Tests first: the code is written after.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listCommands, commandsSeenStore, seenKey } from '../src/commands.mjs';
import { startRepl } from '../src/repl.mjs';

const RESULT = (answer) => ({
  status: 200,
  body: { runId: 'r', state: 'VERIFIED', writable: true, answer, error: null,
    runOutcome: { state: 'verified', effects: 1, verified: 1, unverified: 0, notDone: 0 }, readCheck: null,
    toolCalls: [{ tool: 'note.write', state: 'VERIFIED', ruleId: 'local_files.allow_note_write', ruleVersion: 1 }] },
});

const AGENTS = {
  status: 200,
  body: { agents: [
    { name: 'claude', label: 'Claude Code', installed: true },
    { name: 'codex', label: 'Codex', installed: false },
  ] },
};

const ACP_OK = { status: 200, body: { agent: 'claude', stopReason: 'end_turn', permissions: { allowed: 1, refused: 0 }, writes: [], unasked: [], restorePoint: { run: 'rp-1', files: ['a.txt'] } }, code: null, started: [], text: '', interrupted: false };

const ASK = 'run this project command? (y/N)';

const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cmdrepl-')));

function put(dir, rel, text) {
  const file = join(dir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const commandsFor = (project, home) => ({ list: () => listCommands({ root: project, home }), seen: commandsSeenStore(home), root: project });

const listed = (project, home, name) => listCommands({ root: project, home }).commands.find((c) => c.name === name);

const count = (text, part) => text.split(part).length - 1;

function repl({ acpRun = async () => ACP_OK, acpAgents = async () => AGENTS, session = null, models = null, effortLevels = null,
  commands = null, settings = null, env = {}, project = tempDir() } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const prompts = [];
  const optsSeen = [];
  const plans = [];
  const done = startRepl({
    input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam', project },
    runTask: async (p, _onEvent, opts) => { prompts.push(p); optsSeen.push(opts ?? {}); return RESULT('Done.'); },
    audit: async () => ({ stdout: '', stderr: '' }),
    acpRun: acpRun ? async (plan) => { plans.push(plan); return acpRun(plan); } : null,
    acpAgents, session, models, env, commands,
    ...(effortLevels ? { effortLevels } : {}),
    ...(settings ? { settings } : {}),
  });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 40)); };
  // write: raw bytes in ONE chunk, no newline added, no wait
  const write = (chunk) => { input.write(chunk); };
  return { type, write, end: async () => { input.end(); await done; }, text: () => text, prompts, optsSeen, plans };
}

test('A6r: your own /review beats the project one; only name, args and sha256 travel, never the body; yours never asks', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/review.md', 'MINE-BODY $ARGUMENTS\n');
  put(project, '.claude/commands/review.md', 'THEIRS-BODY\n');
  const mine = listed(project, home, 'review');
  assert.equal(mine.scope, 'home');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/review a b');
  } finally { await s.end(); }
  assert.equal(s.prompts.length, 1);
  assert.deepEqual(s.optsSeen[0].command, { name: 'review', args: 'a b', sha256: mine.sha256 });
  assert.equal(s.optsSeen[0].task, '/review a b');
  assert.ok(s.prompts[0].includes('/review a b'));
  assert.ok(!s.prompts[0].includes('MINE-BODY'), 'the body never travels from the REPL');
  assert.ok(!s.prompts[0].includes('THEIRS-BODY'));
  const out = s.text();
  assert.ok(!out.includes('run this project command?'), 'your own commands never ask');
  assert.ok(out.includes(`command /review from ${mine.path}`), out);
  assert.ok(mine.path.endsWith('commands/review.md'));
});

test('A8r: a project command asks first; n says not run; y keeps the yes; a changed file asks again; a new session remembers', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC-BODY\n');
  const first = listed(project, home, 'pc');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    assert.ok(s.text().includes('.claude/commands/pc.md'));
    assert.equal(s.prompts.length, 0);
    let at = s.text().length;
    await s.type('n');
    assert.ok(s.text().slice(at).includes('not run'));
    assert.equal(s.prompts.length, 0);
    await s.type('/pc x');
    assert.equal(count(s.text(), ASK), 2, 'asked again');
    await s.type('y');
    assert.equal(s.prompts.length, 1);
    assert.deepEqual(s.optsSeen[0].command, { name: 'pc', args: 'x', sha256: first.sha256 });
    await s.type('/pc y');
    assert.equal(count(s.text(), ASK), 2, 'the yes is kept: no new ask');
    assert.equal(s.prompts.length, 2);
    put(project, '.claude/commands/pc.md', 'PC-BODY-2\n');
    const second = listed(project, home, 'pc');
    assert.notEqual(second.sha256, first.sha256);
    await s.type('/pc z');
    assert.equal(count(s.text(), ASK), 3, 'a changed file asks again');
    assert.equal(s.prompts.length, 2);
    at = s.text().length;
    await s.type('yes');
    assert.equal(s.prompts.length, 3);
    assert.equal(s.optsSeen[2].command.sha256, second.sha256);
    assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), second.sha256);
  } finally { await s.end(); }

  const again = repl({ project, commands: commandsFor(project, home) });
  try {
    await again.type('/pc w');
  } finally { await again.end(); }
  assert.ok(!again.text().includes(ASK), 'a new session on the same home and project does not ask');
  assert.equal(again.prompts.length, 1);
  assert.equal(again.optsSeen[0].command.name, 'pc');
});

// CORRECTED in review round 2: a yes that cannot be saved no longer runs the command; nothing is sent.
test('A8c: a yes that could not be saved is said and nothing is sent', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const commands = { ...commandsFor(project, home), seen: { get: () => null, set: () => false, whyNot: () => 'stub reason' } };
  const s = repl({ project, commands });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    await s.type('y');
    assert.ok(s.text().includes('not run: your yes could not be saved (stub reason)'), s.text());
    assert.equal(s.prompts.length, 0, 'nothing is sent when the yes cannot be saved');
    await s.type('/pc x');
    assert.equal(count(s.text(), ASK), 2, 'asked again: the yes was not kept');
  } finally { await s.end(); }
});

test('A8b: while asked, /status answers no and is then handled as usual', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC-BODY\n');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK));
    const at = s.text().length;
    await s.type('/status');
    const after = s.text().slice(at);
    const notRun = after.indexOf('not run');
    assert.ok(notRun >= 0, after);
    const rows = after.slice(notRun).match(/commands +on/);
    assert.ok(rows, 'the /status rows appear after "not run"');
  } finally { await s.end(); }
  assert.equal(s.prompts.length, 0);
  assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')) ?? null, null, 'no yes kept');
});

test("A11r: with an outside agent chosen, a custom command is refused and the outside agent is never called", async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/review.md', 'MINE-BODY $ARGUMENTS\n');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/agent claude');
    await s.type('/review x');
  } finally { await s.end(); }
  assert.ok(s.text().includes("custom commands run on Scarloop's own agent in this slice: /agent scarloop"), s.text());
  assert.equal(s.plans.length, 0);
  assert.equal(s.prompts.length, 0);
});

test('A10r: arguments over 2,000 characters are refused and nothing is sent; exactly 2,000 runs', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/review.md', 'MINE-BODY $ARGUMENTS\n');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/review ' + 'a'.repeat(2001));
    assert.ok(s.text().includes('refused: the arguments are over 2,000 characters (2,001)'), s.text().slice(-400));
    assert.equal(s.prompts.length, 0);
    await s.type('/review ' + 'a'.repeat(2000));
    assert.equal(s.prompts.length, 1);
    assert.equal(s.optsSeen[0].command.args.length, 2000);
  } finally { await s.end(); }
});

for (const [label, settings, env] of [
  ['saved settings', { load: () => ({ commands: 'off' }) }, {}],
  ['SCARLOOP_COMMANDS', { load: () => ({}) }, { SCARLOOP_COMMANDS: 'off' }],
]) {
  test(`R2r: switched off (${label}): /review x is a plain task, /review alone is unknown, /commands says off`, async () => {
    const project = tempDir();
    const home = tempDir();
    put(home, 'commands/review.md', 'MINE-BODY $ARGUMENTS\n');
    const s = repl({ project, commands: commandsFor(project, home), settings, env });
    try {
      await s.type('/review x');
      assert.equal(s.prompts.length, 1);
      assert.ok(s.prompts[0].includes('/review x'));
      assert.equal(s.optsSeen[0].command, undefined);
      let at = s.text().length;
      await s.type('/review');
      assert.ok(s.text().slice(at).includes('unknown command; /help lists them'), s.text().slice(at));
      assert.equal(s.prompts.length, 1);
      at = s.text().length;
      await s.type('/commands');
      assert.ok(s.text().slice(at).includes('custom commands are off: /settings commands on'));
    } finally { await s.end(); }
    assert.ok(!s.text().includes('MINE-BODY'));
  });
}

test('R2s: SCARLOOP_COMMANDS=on beats saved off', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/review.md', 'MINE-BODY $ARGUMENTS\n');
  const s = repl({ project, commands: commandsFor(project, home), settings: { load: () => ({ commands: 'off' }) }, env: { SCARLOOP_COMMANDS: 'on' } });
  try {
    await s.type('/review x');
  } finally { await s.end(); }
  assert.equal(s.prompts.length, 1);
  assert.notEqual(s.optsSeen[0].command, undefined);
  assert.equal(s.optsSeen[0].command.name, 'review');
});

test('L1r: /commands lists yours with its description, its ignored fields, and a file that was not loaded', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/review.md', '---\ndescription: Review a file\nallowed-tools: Bash(*)\n---\nLook at $ARGUMENTS\n');
  put(project, '.claude/commands/help.md', 'x');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/commands');
  } finally { await s.end(); }
  const out = s.text();
  assert.ok(out.includes('/review  (yours, $0 is the first argument)  Review a file'), out);
  assert.ok(out.includes('    ignored: allowed-tools'));
  assert.match(out, /^ {2}not loaded: .*help\.md/m);
  assert.equal(s.prompts.length, 0);
});

test('L2r: /help lists your commands only when the switch is on and there are some', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/review.md', '---\ndescription: Review a file\n---\nLook at $ARGUMENTS\n');
  const on = repl({ project, commands: commandsFor(project, home) });
  try { await on.type('/help'); } finally { await on.end(); }
  assert.ok(on.text().includes('your commands'), on.text());
  assert.ok(on.text().includes('/review  Review a file'));

  const off = repl({ project, commands: commandsFor(project, home), settings: { load: () => ({ commands: 'off' }) } });
  try { await off.type('/help'); } finally { await off.end(); }
  assert.ok(!off.text().includes('your commands'));

  const emptyProject = tempDir();
  const emptyHome = tempDir();
  const none = repl({ project: emptyProject, commands: commandsFor(emptyProject, emptyHome) });
  try { await none.type('/help'); } finally { await none.end(); }
  assert.ok(!none.text().includes('your commands'));
});

test('L3r: /status shows the commands switch and who decides it', async () => {
  const project = tempDir();
  const home = tempDir();
  const cases = [
    [{ load: () => ({}) }, {}, (out) => assert.match(out, /commands +on/)],
    [{ load: () => ({}) }, { SCARLOOP_COMMANDS: 'off' }, (out) => assert.match(out, /commands +off \(SCARLOOP_COMMANDS\)/)],
    [{ load: () => ({ commands: 'off' }) }, {}, (out) => { assert.match(out, /commands +off/); assert.doesNotMatch(out, /SCARLOOP_COMMANDS/); }],
  ];
  for (const [settings, env, check] of cases) {
    const s = repl({ project, commands: commandsFor(project, home), settings, env });
    try { await s.type('/status'); } finally { await s.end(); }
    check(s.text());
  }
});

test('L4r: with no project folder a custom command is not run', async () => {
  const home = tempDir();
  put(home, 'commands/review.md', 'MINE-BODY $ARGUMENTS\n');
  const scratch = tempDir();
  const s = repl({ project: null, commands: { list: () => listCommands({ root: scratch, home }), seen: commandsSeenStore(home), root: null } });
  try { await s.type('/review x'); } finally { await s.end(); }
  assert.ok(s.text().includes('custom commands run in a project folder: start scarloop in one'), s.text());
  assert.equal(s.prompts.length, 0);
});

test('L5r: before it runs, one line names the file, its ignored fields and that its shell blocks are not run', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/w.md', '---\nallowed-tools: Bash(*)\nsubtask: true\n---\nrun !`ls` now');
  const w = listed(project, home, 'w');
  const s = repl({ project, commands: commandsFor(project, home) });
  try { await s.type('/w'); } finally { await s.end(); }
  const out = s.text();
  assert.ok(out.includes(`command /w from ${w.path}`), out);
  assert.ok(w.path.endsWith('commands/w.md'));
  assert.ok(out.includes('ignored: allowed-tools, subtask'));
  assert.ok(out.includes('its shell blocks are not run'));
  assert.equal(s.prompts.length, 1);
  assert.equal(s.optsSeen[0].command.name, 'w');
  assert.equal(s.optsSeen[0].command.args, '');
});

test('L6r: built-ins win: a commands/status.md is never run by /status', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/status.md', 'STATUS-BODY\n');
  const s = repl({ project, commands: commandsFor(project, home) });
  try { await s.type('/status'); } finally { await s.end(); }
  assert.equal(s.prompts.length, 0);
  assert.match(s.text(), /commands +on/, 'the status rows show');
  assert.ok(!s.text().includes('STATUS-BODY'));
});

test('L7r: with no commands option, /review x is a plain task and /commands is not available', async () => {
  const project = tempDir();
  const s = repl({ project, commands: null });
  try {
    await s.type('/review x');
    assert.equal(s.prompts.length, 1);
    assert.equal(s.optsSeen[0].command, undefined);
    const at = s.text().length;
    await s.type('/commands');
    assert.ok(s.text().slice(at).includes('/commands is not available here'), s.text().slice(at));
  } finally { await s.end(); }
});

// ---- review round 1 ----

test('M1 a word typed after the ask is never sent as a task', async () => {
  for (const word of ['yes.', 'ok', 'sure', 'yep']) {
    const project = tempDir();
    const home = tempDir();
    put(project, '.claude/commands/pc.md', 'PC');
    const s = repl({ project, commands: commandsFor(project, home) });
    try {
      await s.type('/pc x');
      assert.ok(s.text().includes(ASK), s.text());
      let at = s.text().length;
      await s.type(word);
      assert.ok(s.text().slice(at).includes('not run'), word + ': ' + s.text().slice(at));
      assert.equal(s.prompts.length, 0, word + ' was sent as a task');
      await s.type('/pc x');
      at = s.text().length;
      await s.type('/status');
      const after = s.text().slice(at);
      const notRun = after.indexOf('not run');
      assert.ok(notRun >= 0, after);
      assert.ok(after.slice(notRun).match(/commands +on/), 'the /status rows appear after "not run"');
      assert.equal(s.prompts.length, 0);
    } finally { await s.end(); }
  }
});

test('m1 a command carries the run mode, model and effort like a typed task', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/mine.md', 'MINE $ARGUMENTS');
  const s = repl({ project, commands: commandsFor(project, home),
    models: async () => ({ status: 200, body: { models: ['acp:claude', 'glm5.3'], default: 'glm5.3' } }),
    effortLevels: async () => ({ status: 200, body: { levels: ['low', 'high'] } }) });
  try {
    await s.type('/model acp:claude');
    await s.type('/effort high');
    await s.type('/plan');
    await s.type('/mine a');
    assert.equal(s.prompts.length, 1, s.text());
    const o = s.optsSeen.at(-1);
    assert.equal(o.command?.name, 'mine');
    assert.equal(o.mode, 'read');
    assert.equal(o.model, 'acp:claude');
    assert.equal(o.effort, 'high');
    await s.type('hello');
    assert.equal(s.prompts.length, 2, s.text());
    const p = s.optsSeen.at(-1);
    assert.equal(p.command, undefined);
    assert.equal(p.mode, 'read', 'control: a typed task carries the mode');
    assert.equal(p.model, 'acp:claude', 'control: a typed task carries the model');
    assert.equal(p.effort, 'high', 'control: a typed task carries the effort');
  } finally { await s.end(); }
});

test('m1b ask mode reaches a command', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/mine.md', 'MINE $ARGUMENTS');
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const optsSeen = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam', project },
    audit: async () => ({ stdout: '' }), commands: commandsFor(project, home), env: {},
    runTask: async (_p, _on, opts) => { optsSeen.push(opts ?? {}); return RESULT('Done.'); } });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = async (k, ms = 60) => { input.write(k); await wait(ms); };
  try {
    await key(String.fromCharCode(27) + '[Z'); // Shift+Tab: ask before changes
    await key('/mine a\r', 150);
    assert.equal(optsSeen.length, 1, raw.slice(-600));
    assert.equal(optsSeen[0].command?.name, 'mine');
    assert.equal(optsSeen[0].mode, 'ask');
  } finally { input.end(); await done; }
});

test('m2 built-ins are matched before custom commands', async () => {
  const project = tempDir();
  const commands = {
    list: () => ({ commands: [{ name: 'status', path: '<scarloop home>/commands/status.md', file: '/x', scope: 'home', convention: 'claude',
      description: null, hint: null, model: null, ignored: [], shellBlocks: false, sha256: 'a'.repeat(64) }], problems: [] }),
    seen: { get: () => null, set: () => true },
    root: project,
  };
  const s = repl({ project, commands });
  try { await s.type('/status'); } finally { await s.end(); }
  assert.match(s.text(), /commands +on/, 'the status rows show');
  assert.equal(s.prompts.length, 0);
});

test('m2b a custom command whose name starts with a built-in word runs', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/helpers-x.md', 'HX');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/helpers-x go');
    assert.equal(s.prompts.length, 1, s.text());
    assert.equal(s.optsSeen[0].command.name, 'helpers-x');
    const at = s.text().length;
    await s.type('/helpers');
    const after = s.text().slice(at);
    assert.ok(after.trim().length > 0, '/helpers still answers');
    assert.ok(!after.includes('command /helpers'), after);
    assert.equal(s.prompts.length, 1);
  } finally { await s.end(); }
});

test('m5 the y/N prompt shows at most 20 ignored fields', async () => {
  const project = tempDir();
  const home = tempDir();
  const keys = Array.from({ length: 21 }, (_, i) => 'k' + String(i).padStart(2, '0') + ': 1');
  put(project, '.claude/commands/pc.md', '---\n' + keys.join('\n') + '\n---\nPC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    const at = s.text().length;
    await s.type('/pc x');
    const after = s.text().slice(at);
    assert.ok(after.includes(ASK), after);
    assert.ok(after.includes('k19'), 'control: the first 20 are shown');
    assert.ok(after.includes('and 1 more'), after);
    assert.ok(!after.includes('k20'), after);
  } finally { await s.end(); }
  assert.equal(s.prompts.length, 0);
});

// CORRECTED in review round 2: the yes cannot be saved, so nothing is sent and the reason is said in words.
test('m8 a newer store is not overwritten and the person is told', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const file = join(home, 'commands-seen.json');
  writeFileSync(file, JSON.stringify({ v: 2, seen: {} }));
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    await s.type('y');
  } finally { await s.end(); }
  assert.ok(s.text().includes('not run: your yes could not be saved ('), s.text());
  assert.ok(s.text().includes('another version'), s.text());
  assert.equal(s.prompts.length, 0, 'nothing is sent');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).v, 2, 'the newer store is left as it was');
});

test('m10 /help shows project commands under their own heading', async () => {
  const project = tempDir();
  const home = tempDir();
  put(home, 'commands/mine.md', '---\ndescription: Mine\n---\nM');
  put(project, '.claude/commands/theirs.md', '---\ndescription: Theirs\n---\nT');
  const s = repl({ project, commands: commandsFor(project, home) });
  try { await s.type('/help'); } finally { await s.end(); }
  const out = s.text();
  const yours = out.indexOf('your commands');
  const theirs = out.indexOf('project commands');
  assert.ok(yours >= 0, out);
  assert.ok(theirs >= 0, out);
  assert.ok(yours < out.indexOf('/mine', yours), out);
  assert.ok(out.indexOf('/theirs', theirs) > theirs, out);
  assert.ok(out.indexOf('/theirs') > theirs, '/theirs is listed only after the project heading');
  if (yours < theirs) assert.ok(!out.slice(yours, theirs).includes('/theirs'), out.slice(yours, theirs));
});

// ---- review round 2 ---- THE RULE for the answer to 'run this project command?
// - a yes is exactly one line whose trimmed, lower-cased text is 'y' or 'yes' ('Y', ' y ', 'YES' are yes).
//   A message holding a newline (a paste of several lines) is never a yes.
// - every other answer prints 'not run' and sends nothing; the question is closed whatever the answer.
// - a line that starts with '/' and whose first word names a built-in command (e.g. /status) or a listed custom
//   command is, after 'not run', handled as usual; any other '/' line ('/yes.', '/ yes', '/nosuch') is only 'not run'.
// - on a terminal, Esc or Ctrl-C while the question is open (nothing running) closes it with 'not run'; end of
//   input closes it with 'not run'.
// - when the yes cannot be saved, nothing is sent: the person reads
//   'not run: your yes could not be saved (' + reason + ')'.
// Added in review round 3:
// - input that arrived BEFORE the question was shown is never an answer: when the question is armed, anything already
//   typed or queued is dropped and the box is cleared, with one dim line
//   'what you typed before the question was shown was dropped' (only when something was dropped).
// - Esc or Ctrl-C while the question is open closes it ('not run'), clears the box, and drops the rest of a paste in
//   progress (until its end marker).
// - the command runs in the run mode shown when the question was asked; the question shows it
//   ('it runs in ' + the mode label). If the mode changed before the yes (Shift+Tab), the yes closes it with
//   'not run: the mode changed, type the command again'; nothing is sent and no yes is saved.
// Added in review round 4:
// - (R4-1) the question takes an answer only from the turn of the event loop AFTER it was shown: anything arriving
//   earlier, even as a separate read, is dropped with the same dim line
//   'what you typed before the question was shown was dropped', and the question stays open.
// - (R4-3) the mode line reads 'it runs in <mode> now; your yes is kept for this file until it changes': the saved
//   yes is to the file's bytes, not to a mode.
// - (R4-8) on a pipe (not a terminal) a `y` that arrives in a LATER chunk, after the question was shown, is the script

const ESC = String.fromCharCode(27);
const CTRL_C = String.fromCharCode(3);
const LF = String.fromCharCode(10);
const plainText = (s) => s.replace(new RegExp(ESC + '\\[[0-9;?]*[A-Za-z]', 'g'), '');

async function exitCase(answer, { home = tempDir() } = {}) {
  const project = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  await s.type('/pc x');
  assert.ok(s.text().includes(ASK), s.text());
  const at = s.text().length;
  await s.type(answer);
  return { s, project, home, at };
}

function ttyRepl(project, home) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 120; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const calls = [];
  // m1: an injected fake clock. The y/N question on a terminal takes an answer only 150 ms (by this clock) after it
  // was armed. key() advances it by its own wait, so the tests written before keep their timing; advance(ms) moves it
  // alone; raw(k) writes without waiting or advancing.
  const clock = { now: 0 };
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam', project },
    audit: async () => ({ stdout: '' }), commands: commandsFor(project, home), env: {}, clock: () => clock.now,
    runTask: async (p, _on, opts) => { calls.push({ prompt: p, opts: opts ?? {} }); return RESULT('Done.'); } });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = async (k, ms = 60) => { input.write(k); await wait(ms); clock.now += ms; };
  const advance = (ms) => { clock.now += ms; };
  // raw (R4-1): one write, no wait, so a test can schedule the next read itself
  return { key, raw: (k) => input.write(k), advance, calls, text: () => plainText(raw), end: async () => { input.end(); await done; } };
}

test('M2a yes forms', async () => {
  for (const answer of ['y', 'yes', 'Y', ' y ', 'YES']) {
    const { s } = await exitCase(answer);
    try {
      assert.equal(s.prompts.length, 1, JSON.stringify(answer) + ': ' + s.text().slice(-400));
      assert.equal(s.optsSeen[0].command.name, 'pc');
    } finally { await s.end(); }
  }
});

test('M2b every no form closes the question and sends nothing, and a later y does nothing (n2)', async () => {
  for (const answer of ['n', '', 'maybe', 'yes.', '/yes.', '/ yes', '/nosuch']) {
    const { s, project, home, at } = await exitCase(answer);
    try {
      const after = s.text().slice(at);
      assert.ok(after.includes('not run'), JSON.stringify(answer) + ': ' + after);
      assert.equal(s.prompts.length, 0, JSON.stringify(answer) + ' sent something');
      if (answer.startsWith('/')) assert.ok(!after.includes('unknown command'), JSON.stringify(answer) + ' was handled further: ' + after);
      await s.type('y');
      assert.ok(!s.optsSeen.some((o) => o.command), JSON.stringify(answer) + ': a later y ran the command');
      assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), null, JSON.stringify(answer) + ': a yes was saved');
    } finally { await s.end(); }
  }
});

test('M2c a /built-in answer is not run, then handled', async () => {
  const { s, at } = await exitCase('/status');
  try {
    const after = s.text().slice(at);
    const notRun = after.indexOf('not run');
    assert.ok(notRun >= 0, after);
    assert.ok(after.slice(notRun).match(/commands +on/), 'the /status rows appear after "not run"');
    assert.equal(s.prompts.length, 0);
    await s.type('y');
    assert.ok(!s.optsSeen.some((o) => o.command), 'a later y sends no command');
  } finally { await s.end(); }
});

test('M2d a /custom answer is not run, then handled', async () => {
  const home = tempDir();
  put(home, 'commands/mine.md', 'MINE $ARGUMENTS');
  const a = await exitCase('/mine a', { home });
  try {
    const after = a.s.text().slice(a.at);
    assert.ok(after.includes('not run'), after);
    assert.equal(a.s.prompts.length, 1, after);
    assert.equal(a.s.optsSeen[0].command.name, 'mine');
  } finally { await a.s.end(); }

  const b = await exitCase('/pc y');
  try {
    const after = b.s.text().slice(b.at);
    assert.ok(after.includes('not run'), after);
    assert.equal(count(b.s.text(), ASK), 2, 'the question is asked again');
    assert.equal(b.s.prompts.length, 0);
  } finally { await b.s.end(); }
});

test('M2e end of input closes the question', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  await s.type('/pc x');
  await s.end();
  const out = s.text();
  const asked = out.indexOf(ASK);
  assert.ok(asked >= 0, out);
  assert.ok(out.slice(asked + ASK.length).includes('not run'), out.slice(asked));
  assert.equal(s.prompts.length, 0);
  assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), null);
});

// CHANGED in review round 3: 'yes' is typed (no Enter) BEFORE the Esc/Ctrl-C; the close clears the box, so the
// Enter after it sends nothing.
for (const [label, k] of [['Esc', ESC], ['Ctrl-C', CTRL_C]]) {
  test(`M2f Esc and Ctrl-C close the question on a terminal (${label})`, async () => {
    const project = tempDir();
    const home = tempDir();
    put(project, '.claude/commands/pc.md', 'PC');
    const t = ttyRepl(project, home);
    try {
      await t.key('/pc x\r', 150);
      assert.ok(t.text().includes(ASK), t.text().slice(-600));
      const at = t.text().length;
      await t.key('yes', 60); // typed, no Enter
      await t.key(k, 800); // a lone Esc is held ~500 ms in case a key sequence follows
      assert.ok(t.text().slice(at).includes('not run'), label + ': ' + t.text().slice(at));
      await t.key('\r', 150);
      assert.equal(t.calls.length, 0, label + ': the typed yes was not cleared, so Enter sent it');
      assert.ok(!t.calls.some((c) => c.opts.command), label + ': a later yes ran the command');
      // CHANGED in review round 4 (R4-2): the box still works after the close
      await t.key('hello\r', 200);
      assert.equal(t.calls.length, 1, label + ': a task typed after the close was not sent: ' + t.text().slice(-600));
      assert.equal(t.calls[0].opts.command, undefined, label + ': the task carried a command');
      assert.ok(t.calls[0].prompt.includes('hello'), label + ': ' + t.calls[0].prompt);
    } finally { await t.end(); }
    assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), null);
  });
}

test('M2g a multi-line paste is never an answer', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x\r', 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    await t.key(ESC + '[200~' + 'y' + LF + 'hello' + ESC + '[201~', 100);
    await t.key('\r', 150);
    assert.ok(t.text().slice(at).includes('not run'), t.text().slice(at));
    assert.equal(t.calls.length, 0, 'neither the command nor a task "hello" is sent');
  } finally { await t.end(); }
  assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), null);
});

test('M2h a pasted y with a newline is not a yes', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x\r', 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    await t.key(ESC + '[200~' + 'y' + LF + ESC + '[201~', 100);
    await t.key('\r', 150);
    assert.ok(t.text().slice(at).includes('not run'), t.text().slice(at));
    assert.equal(t.calls.length, 0, 'a pasted y with a newline sends nothing');
  } finally { await t.end(); }
  assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), null, 'no yes kept');
});

test('M2i a pasted /built-in with a second line goes no further', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x\r', 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    await t.key(ESC + '[200~' + '/status' + LF + 'hello' + ESC + '[201~', 100);
    await t.key('\r', 150);
    const after = t.text().slice(at);
    assert.ok(after.includes('not run'), after);
    assert.equal(t.calls.length, 0, 'the pasted text is not sent as a task');
    assert.doesNotMatch(after, /commands +on/, 'the /status rows are not shown for a paste');
  } finally { await t.end(); }
});

test('n1b an unwritable home is said in words', async () => {
  const project = tempDir();
  const home = join(tempDir(), 'h');
  writeFileSync(home, 'x'); // the store cannot create a folder where a file stands
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    await s.type('y');
    assert.ok(s.text().includes('not run: your yes could not be saved ('), s.text());
    assert.equal(s.prompts.length, 0);
  } finally { await s.end(); }
});

// ---- review round 3 ----

const CR = '\r';
const BACKSLASH = String.fromCharCode(92);
const DROPPED = 'what you typed before the question was shown was dropped';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const savedYes = (home, project) => commandsSeenStore(home).get(seenKey(project, 'pc')) ?? null;

test('M3a an answer typed before the question is shown is dropped (terminal)', async () => {
  for (const early of ['y', 'yes']) {
    const project = tempDir();
    const home = tempDir();
    put(project, '.claude/commands/pc.md', 'PC');
    const t = ttyRepl(project, home);
    try {
      await t.key('/pc x' + CR + early + CR, 300); // ONE write, no paste markers
      assert.ok(t.text().includes(ASK), early + ': ' + t.text().slice(-600));
      assert.equal(t.calls.length, 0, early + ': an answer typed before the question was taken as a yes');
      assert.equal(savedYes(home, project), null, early + ': a yes was saved');
      assert.ok(t.text().includes(DROPPED), early + ': ' + t.text().slice(-600));
      if (early === 'y') {
        await t.key('y' + CR, 150);
        assert.equal(t.calls.length, 1, 'a y typed after the question still works: ' + t.text().slice(-600));
        assert.equal(t.calls[0].opts.command?.name, 'pc');
      }
    } finally { await t.end(); }
  }
});

test('M3b the same on a pipe', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    s.write('/pc x' + LF + 'y' + LF); // ONE chunk
    await pause(300);
    assert.ok(s.text().includes(ASK), s.text());
    assert.equal(s.prompts.length, 0, 'the y in the same chunk is never an answer');
    assert.equal(savedYes(home, project), null, 'no yes saved');
    await s.type('y');
    assert.equal(s.prompts.length, 1, 'the question is still open and a y typed after it works: ' + s.text().slice(-600));
    assert.equal(s.optsSeen[0].command.name, 'pc');
  } finally { await s.end(); }
});

test('M3c a bracketed paste of the command and y asks and is not answered', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key(ESC + '[200~' + '/pc x' + LF + 'y' + ESC + '[201~', 100);
    await t.key(CR, 200);
    assert.ok(!t.calls.some((c) => c.opts.command), 'a pasted y ran the command: ' + t.text().slice(-600));
  } finally { await t.end(); }
  assert.equal(savedYes(home, project), null, 'no yes saved');
});

test('M3d y backslash then Enter is not a yes', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    const at = s.text().length;
    await s.type('y' + BACKSLASH);
    await s.type('');
    assert.ok(s.text().slice(at).includes('not run'), s.text().slice(at));
    assert.equal(s.prompts.length, 0);
  } finally { await s.end(); }
  assert.equal(savedYes(home, project), null, 'no yes saved');
});

test('M3e Esc inside a paste closes the question and drops the rest of the paste', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    await t.key(ESC + '[200~' + 'yes', 50);
    await t.key(String.fromCharCode(27), 800); // a LONE Esc inside the paste; a lone Esc is held ~500 ms
    await t.key('more' + ESC + '[201~', 100);
    await t.key(CR, 200);
    assert.ok(t.text().slice(at).includes('not run'), t.text().slice(at));
    assert.equal(t.calls.length, 0, 'neither the command nor a task "more" is sent: the rest of the paste was dropped');
    // CHANGED in review round 4 (R4-2): the box still works after the close
    await t.key('hello' + CR, 200);
    assert.equal(t.calls.length, 1, 'a task typed after the close was not sent: ' + t.text().slice(-600));
    assert.equal(t.calls[0].opts.command, undefined, 'the task carried a command');
    assert.ok(t.calls[0].prompt.includes('hello'), t.calls[0].prompt);
  } finally { await t.end(); }
  assert.equal(savedYes(home, project), null, 'no yes saved');
});

test('M3f the yes binds the bytes of the second listing', async () => {
  const project = tempDir();
  const home = tempDir();
  const file = put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    writeFileSync(file, 'PC-2');
    const at = s.text().length;
    await s.type('/pc x');
    const after = s.text().slice(at);
    assert.ok(after.includes('not run'), after);
    assert.ok(after.includes(ASK), 'asked again: ' + after);
    await s.type('y');
    assert.equal(s.prompts.length, 1, s.text().slice(-600));
    const now = listed(project, home, 'pc').sha256;
    assert.equal(s.optsSeen[0].command.sha256, now, 'the run carries the sha of the bytes asked about the second time');
    assert.equal(commandsSeenStore(home).get(seenKey(project, 'pc')), now, 'the saved yes is for those same bytes');
  } finally { await s.end(); }
});

test('M3g Shift+Tab between the ask and the yes: not run', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    assert.match(t.text(), /it runs in .*full auto/);
    await t.key(ESC + '[Z', 100); // Shift+Tab
    await t.key('y' + CR, 150);
    assert.ok(t.text().includes('not run: the mode changed, type the command again'), t.text().slice(-600));
    assert.equal(t.calls.length, 0, 'nothing is sent');
  } finally { await t.end(); }
  assert.equal(savedYes(home, project), null, 'no yes saved');
});

test('M3h the mode shown at the ask is the mode it runs in', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key(ESC + '[Z', 100); // Shift+Tab: ask before changes
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    assert.match(t.text(), /it runs in .*ask before changes/);
    await t.key('y' + CR, 150);
    assert.equal(t.calls.length, 1, t.text().slice(-600));
    assert.equal(t.calls[0].opts.mode, 'ask');
  } finally { await t.end(); }
});

test('M3j text typed without Enter before the question is shown is cleared', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x' + CR + 'y', 300); // ONE write, no Enter after the y
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    assert.ok(t.text().includes(DROPPED), t.text().slice(-600));
    const at = t.text().length;
    await t.key(CR, 200);
    assert.equal(t.calls.length, 0, 'the y typed before the question was not cleared from the box, so Enter sent it');
    assert.equal(savedYes(home, project), null, 'no yes saved');
    assert.ok(t.text().slice(at).includes('not run'), 'the empty line answers no: ' + t.text().slice(at));
    await t.key('y' + CR, 200);
    assert.ok(!t.calls.some((c) => c.opts.command), 'the question was closed by the empty line, so this y runs no command');
    assert.equal(savedYes(home, project), null, 'still no yes saved');
  } finally { await t.end(); }
});

// ---- review round 4 ----

for (const [label, later] of [['process.nextTick', (f) => process.nextTick(f)], ['setImmediate', (f) => setImmediate(f)]]) {
  test(`R4-1 a y in a separate read one tick later is dropped (terminal, ${label})`, async () => {
    const project = tempDir();
    const home = tempDir();
    put(project, '.claude/commands/pc.md', 'PC');
    const t = ttyRepl(project, home);
    try {
      t.raw('/pc x' + CR);
      later(() => t.raw('y' + CR)); // a SEPARATE read, before the question's own turn is over
      await pause(300);
      t.advance(300); // m1: the fake clock follows the real wait, so the later y is past the 150 ms rule
      assert.ok(t.text().includes(ASK), label + ': ' + t.text().slice(-600));
      assert.equal(t.calls.length, 0, label + ': a y read in the same turn as the question was taken as a yes');
      assert.equal(savedYes(home, project), null, label + ': a yes was saved');
      assert.ok(t.text().includes(DROPPED), label + ': ' + t.text().slice(-600));
      await t.key('y' + CR, 150);
      assert.equal(t.calls.length, 1, label + ': the question stays open and a later y works: ' + t.text().slice(-600));
      assert.equal(t.calls[0].opts.command?.name, 'pc');
    } finally { await t.end(); }
  });
}

test('R4-1c a y in a separate read one tick later is dropped (pipe)', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    s.write('/pc x' + LF);
    process.nextTick(() => s.write('y' + LF));
    await pause(300);
    assert.ok(s.text().includes(ASK), s.text());
    assert.equal(s.prompts.length, 0, 'a y read in the same turn as the question was taken as a yes');
    assert.equal(savedYes(home, project), null, 'no yes saved');
    assert.ok(s.text().includes(DROPPED), s.text().slice(-600));
    await s.type('y');
    assert.equal(s.prompts.length, 1, 'the question stays open and a later y works: ' + s.text().slice(-600));
    assert.equal(s.optsSeen[0].command.name, 'pc');
  } finally { await s.end(); }
});

test('R4-3a the mode line says the yes is kept for the file', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    assert.match(t.text(), /it runs in .*full auto now; your yes is kept for this file until it changes/);
  } finally { await t.end(); }
});

test('R4-3b a second y after "the mode changed" runs nothing and saves nothing', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    await t.key(ESC + '[Z', 100); // Shift+Tab
    await t.key('y' + CR, 150);
    assert.ok(t.text().includes('not run: the mode changed, type the command again'), t.text().slice(-600));
    await t.key('y' + CR, 150);
    assert.ok(!t.calls.some((c) => c.opts.command), 'a second y ran the command: ' + t.text().slice(-600));
  } finally { await t.end(); }
  assert.equal(savedYes(home, project), null, 'no yes saved');
});

test('R4-8 pipe rule: a y in a later chunk is the yes', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    s.write('/pc x' + LF);
    await pause(300);
    assert.ok(s.text().includes(ASK), s.text());
    assert.equal(s.prompts.length, 0);
    s.write('y' + LF); // a LATER chunk, after the question was shown
    await pause(300);
    assert.equal(s.prompts.length, 1, 'the y in a later chunk is the yes: ' + s.text().slice(-600));
    assert.equal(s.optsSeen[0].command.name, 'pc');
  } finally { await s.end(); }
  assert.equal(savedYes(home, project), listed(project, home, 'pc').sha256, 'the yes is saved for these bytes');
});

test('R4-2b a finished paste leaves no paste open: Esc on a later question does not swallow the next line', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key(ESC + '[200~' + 'abc' + ESC + '[201~', 100);
    await t.key(CR, 200);
    assert.equal(t.calls.length, 1, 'control: the pasted task is sent: ' + t.text().slice(-600));
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    await t.key(ESC, 800); // a lone Esc is held ~500 ms in case a key sequence follows
    assert.ok(t.text().slice(at).includes('not run'), t.text().slice(at));
    await t.key('hello' + CR, 200);
    assert.equal(t.calls.length, 2, 'the line after the Esc was swallowed as the rest of a paste: ' + t.text().slice(-600));
    assert.ok(t.calls[1].prompt.includes('hello'), t.calls[1].prompt);
    assert.equal(t.calls[1].opts.command, undefined, 'the task carried a command');
  } finally { await t.end(); }
  assert.equal(savedYes(home, project), null, 'no yes saved');
});

// ---- post-merge (m1) ---- On a terminal the y/N question takes an answer only when clock() - armedAt >= 150
// (COMMAND_ARM_MS), by the clock injected into startRepl; an earlier answer is dropped with the same notice and the
// question stays open.

for (const ms of [0, 20]) {
  test(`m1 a terminal answer ${ms} ms after the question is dropped`, async () => {
    const project = tempDir();
    const home = tempDir();
    put(project, '.claude/commands/pc.md', 'PC');
    const t = ttyRepl(project, home);
    try {
      t.raw('/pc x' + CR);
      await pause(150); // real time for the question to be shown; the fake clock does not move
      assert.ok(t.text().includes(ASK), t.text().slice(-600));
      t.advance(ms);
      t.raw('y' + CR);
      await pause(100);
      assert.equal(t.calls.length, 0, ms + ' ms: an answer before the 150 ms rule was taken as a yes');
      assert.equal(savedYes(home, project), null, ms + ' ms: a yes was saved');
      assert.ok(t.text().includes(DROPPED), ms + ' ms: ' + t.text().slice(-600));
    } finally { await t.end(); }
  });
}

test('m1 a terminal answer 200 ms after the question is taken', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    t.raw('/pc x' + CR);
    await pause(150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    t.advance(200);
    t.raw('y' + CR);
    await pause(100);
    assert.equal(t.calls.length, 1, 'an answer 200 ms after the question was not taken: ' + t.text().slice(-600));
    assert.equal(t.calls[0].opts.command?.name, 'pc');
  } finally { await t.end(); }
});

// ---- fix round 2 (Q1, m3'): the edge of the 150 ms rule, and the question stays open after a drop ----

test('Q1 m3\' a terminal answer 149 ms after the question is dropped, the question stays open, and a later y runs it', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    t.raw('/pc x' + CR);
    await pause(150); // real time for the question to be shown; the fake clock does not move
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    t.advance(149);
    t.raw('y' + CR);
    await pause(100);
    assert.equal(t.calls.length, 0, '149 ms: an answer before the 150 ms rule was taken as a yes');
    assert.equal(savedYes(home, project), null, '149 ms: a yes was saved');
    assert.ok(t.text().slice(at).includes(DROPPED), '149 ms: the notice is shown: ' + t.text().slice(at));
    assert.ok(!t.text().slice(at).includes('not run'), '149 ms: the question was closed: ' + t.text().slice(at));
    t.advance(200);
    t.raw('y' + CR);
    await pause(100);
    assert.equal(t.calls.length, 1, 'the question stayed open and a later y runs the command: ' + t.text().slice(-600));
    assert.equal(t.calls[0].opts.command?.name, 'pc');
  } finally { await t.end(); }
});

test('Q1 m3\' a terminal answer exactly 150 ms after the question is taken', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    t.raw('/pc x' + CR);
    await pause(150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    const at = t.text().length;
    t.advance(150);
    t.raw('y' + CR);
    await pause(100);
    assert.equal(t.calls.length, 1, 'an answer at 150 ms was not taken: ' + t.text().slice(-600));
    assert.equal(t.calls[0].opts.command?.name, 'pc');
    assert.ok(!t.text().slice(at).includes(DROPPED), '150 ms: the answer was dropped: ' + t.text().slice(at));
  } finally { await t.end(); }
});

test('Q1 m3\' after a dropped y, a plain advance(200) and y runs the command (the question stayed open)', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    t.raw('/pc x' + CR);
    await pause(150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    t.raw('y' + CR); // 0 ms by the fake clock: dropped
    await pause(100);
    assert.equal(t.calls.length, 0, 'control: the early y was dropped');
    assert.ok(t.text().includes(DROPPED), t.text().slice(-600));
    t.advance(200);
    t.raw('y' + CR);
    await pause(100);
    assert.equal(t.calls.length, 1, 'after a dropped y the question was not open: ' + t.text().slice(-600));
    assert.equal(t.calls[0].opts.command?.name, 'pc');
  } finally { await t.end(); }
  assert.notEqual(savedYes(home, project), null, 'the yes is saved');
});

// ---- fix round 2 (Q2, m6): on a pipe the first question says how a y is read, once per session ----

const PIPE_NOTE = 'on a pipe, a y in a later chunk answers; a y in the same chunk as the command is dropped';

test('Q2 m6 the first project-command question on a pipe prints the pipe note once; a second question does not', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const s = repl({ project, commands: commandsFor(project, home) });
  try {
    await s.type('/pc x');
    assert.ok(s.text().includes(ASK), s.text());
    assert.equal(count(s.text(), PIPE_NOTE), 1, 'the first question on a pipe prints the note: ' + s.text().slice(-600));
    assert.ok(s.text().split('\n').some((l) => l === '  ' + PIPE_NOTE), 'the note is its own line: ' + s.text().slice(-600));
    await s.type('n');
    assert.ok(s.text().includes('not run'), s.text().slice(-400));
    await s.type('/pc x');
    assert.equal(count(s.text(), ASK), 2, 'control: asked a second time');
    assert.equal(count(s.text(), PIPE_NOTE), 1, 'the second question printed the note again: ' + s.text().slice(-600));
  } finally { await s.end(); }
  assert.equal(s.prompts.length, 0);
});

test('Q2 m6 on a terminal the pipe note is never printed', async () => {
  const project = tempDir();
  const home = tempDir();
  put(project, '.claude/commands/pc.md', 'PC');
  const t = ttyRepl(project, home);
  try {
    await t.key('/pc x' + CR, 150);
    assert.ok(t.text().includes(ASK), t.text().slice(-600));
    await t.key('n' + CR, 150);
    await t.key('/pc x' + CR, 150);
    assert.equal(count(t.text(), ASK), 2, 'control: asked twice: ' + t.text().slice(-600));
    assert.ok(!t.text().includes(PIPE_NOTE), 'the pipe note was printed on a terminal: ' + t.text().slice(-600));
  } finally { await t.end(); }
});
