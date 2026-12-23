import './temp-root.mjs';
// `scarloop team` uses the resolved settings.
//   - it prints each value with where it came from (flag, personal, agents.json, workspace, table), and flags always win
//   - a stale or missing answer narrows review, review text and width, and the team still starts
//   - every family and model a server row names (members, per-size models, nesyModel) is checked against the agent's own list before anything runs
//   - a --members flag value gets the same shape rules as a server value
//   - `check: detect` is code, worked out from the project's own files; no model
//   - `scarloop team settings show | set | unset` write the person's own row, and a save counts only once it is read
// back A fake harness answers the plan, the probes and GET /v1/team-settings; no agent, no model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { TEAM_EXIT, teamCommand } from '../src/team-command.mjs';
import { resolveTeamSettings, staleNote } from '../src/team-settings.mjs';
import { detectCheck } from '../src/team-detect.mjs';

const OFFERED = {
  claude: ['default', 'opus', 'sonnet', 'haiku'],
  antigravity: [...ACP_AGENTS.antigravity.models],
};
const AGY = ACP_AGENTS.antigravity.models[0];
const PIECES = [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
];
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const git = (cwd, args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr); };
const layer = (version, body) => ({ version, body, updatedAt: '2026-12-08T10:00:00.000000Z' });
/** What the harness answers for GET /v1/team-settings. */
const answer = ({ fresh = true, source = 'server', savedAt = '2026-11-26T09:50:00.000Z', workspace = null, personal = null } = {}) => ({
  status: 200, body: { fresh, source, savedAt, workspace: workspace && layer(2, workspace), personal: personal && layer(5, personal) },
});

function setup({ settings = answer(), offered = OFFERED, agentsJson = null, files = {}, answers = null } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'ts3-use-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(proj, name), text);
  git(proj, ['init', '-q']);
  git(proj, ['add', '.']);
  git(proj, [...ID, 'commit', '-q', '-m', 'init']);
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'ts3-use-home-'));
  if (agentsJson !== null) { mkdirSync(join(scarloopHome, 'router'), { recursive: true }); writeFileSync(join(scarloopHome, 'router', 'agents.json'), agentsJson); }
  const calls = []; const streams = []; const printed = []; const questions = []; const parallelCalls = [];
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, body, ms) => {
      calls.push({ method, path, body, ms });
      if (method === 'GET' && path === '/v1/team-settings') return typeof settings === 'function' ? settings() : settings;
      if (method === 'POST' && path === '/v1/team-plan') return { status: 200, body: { v: 1, pieces: PIECES, waves: [['api', 'docs']], notes: [], fallback: false, toolRequests: 0 } };
      if (method === 'POST' && path === '/v1/acp-models') return { status: 200, body: { agent: body.agent, offered: offered[body.agent] ?? [], current: null } };
      if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: [{ name: 'claude', installed: true }, { name: 'antigravity', installed: true }] } };
      return { status: 404, body: { error: 'not found' } };
    },
    harnessStream: async (_s, path, body, onEvent) => {
      streams.push({ path, body });
      onEvent({ type: 'run', cancelToken: 'tok' });
      onEvent({ type: 'started', agent: body.agent, model: body.model ?? null });
      return { status: 200, body: { agent: body.agent, model: body.model ?? null, stopReason: 'end_turn', restorePoint: null, unasked: [], permissions: { allowed: 0, refused: 0, refusedBy: {} } } };
    },
  };
  const deps = {
    cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now: () => new Date('2026-11-26T10:00:00Z'),
    print: (t) => printed.push(t), onInterrupt: () => () => {}, sleep: async () => {},
    runCheck: () => ({ exitCode: 0, timedOut: false, tail: '' }),
    teamEngines: { parallel: async (_job, d) => { parallelCalls.push(d.maxRuns); return { fallback: true, reason: 'test fake' }; } },
  };
  if (answers) deps.askTyped = async (q) => { questions.push(q); return answers.length ? answers.shift() : ''; };
  return { ctx, deps, calls, streams, printed, questions, parallelCalls, proj, scarloopHome };
}
const planCalls = (s) => s.calls.filter((c) => c.path === '/v1/team-plan').length;
const dry = (s, ...args) => teamCommand(['--dry', ...args, 'add an api route and its docs page'], s.deps, s.ctx);

// ---------------------------------------------------------------- the route in the command: sources, offline, stale (T4) ----

test('TS3-U1 --dry prints each value with where it came from: flag, personal, agents.json, workspace and the table in one run', async () => {
  const s = setup({
    settings: answer({ workspace: { maxAtOnce: 2, review: { shareText: false } }, personal: { mode: 'serial', sizeModels: { large: { family: 'claude', model: 'opus' } } } }),
    agentsJson: JSON.stringify({ v: 1, families: ['claude'] }),
  });
  const r = await dry(s, '--check', 'make lint');
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  const out = r.stdout;
  assert.match(out, /^settings \(each value, and where it came from\):$/m);
  assert.match(out, /^  check       make lint  \[flag\]$/m, out);
  assert.match(out, /^  mode        serial  \[personal\]$/m, out);
  assert.match(out, /^  at once     2  \[workspace\]$/m, out);
  assert.match(out, /^  review text not shared  \[workspace\]$/m, out);
  assert.match(out, /^  review      on  \[table\]$/m, out);
  assert.match(out, /^  large       claude opus  \[agents\.json \/ model personal\]$/m, out);
  assert.match(out, /^  nesy model  acp:claude:sonnet  \[table\]$/m, out);
  assert.doesNotMatch(out, /could not be refreshed/, 'a fresh answer carries no stale line');
});

test('TS3-U2 a stale answer: the team still starts, the saved members and check are used, and review is off, review text not shared and ONE agent at a time (D12, J7)', async () => {
  const saved = { members: [{ family: 'claude', model: 'opus', role: 'edit' }, { family: 'claude', model: 'sonnet', role: 'edit' }, { family: 'antigravity', model: AGY, role: 'review' }], maxAtOnce: 3, review: { on: true, shareText: true } };
  const s = setup({ settings: answer({ fresh: false, source: 'cache', savedAt: '2026-11-26T08:00:00.000Z', personal: saved }) });
  const r = await dry(s);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /^  at once     1  \[not refreshed\]$/m, r.stdout);
  assert.match(r.stdout, /^  review      off  \[not refreshed\]$/m);
  assert.match(r.stdout, /^  review text not shared  \[not refreshed\]$/m);
  assert.ok(r.stdout.includes(`note: ${staleNote('2026-11-26T08:00:00.000Z')}`), r.stdout);
  // the saved member list is still the team (it is bounded by the capability check and the agents' own lists), and the review member has no piece, with the reason
  assert.match(r.stdout, /^  members     claude:opus, claude:sonnet, antigravity:.*:review  \[personal\]$/m, r.stdout);
  assert.match(r.stdout, /3 antigravity:.*:review  review  reviews only  pieces: none \(no piece: review is switched off\)/, r.stdout);
});

test('TS3-U3 the same saved settings with a FRESH answer widen nothing by themselves: review runs, the review text goes, the width is the saved 3', async () => {
  const saved = { members: [{ family: 'claude', model: 'opus', role: 'edit' }, { family: 'claude', model: 'sonnet', role: 'edit' }, { family: 'antigravity', model: AGY, role: 'review' }], maxAtOnce: 3, review: { on: true, shareText: true } };
  const s = setup({ settings: answer({ personal: saved }) });
  const r = await dry(s);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /^  at once     3  \[personal\]$/m, r.stdout);
  assert.match(r.stdout, /^  review      on  \[personal\]$/m);
  assert.match(r.stdout, /^  review text goes to your panel  \[personal\]$/m);
  assert.doesNotMatch(r.stdout, /review is switched off/);
  assert.match(r.stdout, /3 antigravity:.*:review  review  reviews only  pieces: (?!none)/, r.stdout);
});

test('TS3-U4 the harness not answering at all, or answering 500, is the same as no saved settings: the team still plans, narrowed, with a plain line', async () => {
  for (const settings of [{ status: 0, body: {} }, { status: 500, body: { error: 'x' } }, { status: 200, body: 'not an object' }]) {
    const s = setup({ settings });
    const r = await dry(s);
    assert.equal(r.code, TEAM_EXIT.OK, JSON.stringify(settings) + r.stderr);
    assert.match(r.stdout, /^  at once     1  \[not refreshed\]$/m, r.stdout);
    assert.match(r.stdout, /note: no saved settings could be read, so built-in values are used, review is off, review text is not shared and one agent runs at a time/);
    assert.equal(planCalls(s), 1, 'the planner was still asked');
  }
});

test('TS3-U5 a fresh cache (the cloud could not be reached, the copy is under 15 minutes old) is used with a line', async () => {
  const s = setup({ settings: answer({ source: 'cache', savedAt: '2026-11-26T09:55:00.000Z', personal: { mode: 'serial' } }) });
  const r = await dry(s);
  assert.match(r.stdout, /note: the settings could not be refreshed; using the copy saved 2026-11-26T09:55:00.000Z \(less than 15 minutes old\)/, r.stdout);
  assert.match(r.stdout, /^  at once     3  \[table\]$/m, 'a fresh copy is not narrowed');
});

test('TS3-U6 a saved member list becomes the team with no --members flag: each piece runs on its saved model, and the sources say personal', async () => {
  const s = setup({ settings: answer({ personal: { members: [{ family: 'claude', model: 'opus', role: 'edit' }, { family: 'claude', model: 'sonnet', role: 'edit' }] } }) });
  const r = await dry(s);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /^  members     claude:opus, claude:sonnet  \[personal\]$/m, r.stdout);
  assert.deepEqual(s.calls.find((c) => c.path === '/v1/team-plan').body.minPieces, 2, 'a named team asks for a piece per edit member');
  assert.match(r.stdout, /members \(named with --members/);
});

// ---------------------------------------------------------------- flags always win (T4) ----

test('TS3-U7 flags win over every layer: --check beats a saved check, --serial beats a saved parallel mode, --members beats saved members', async () => {
  const s = setup({
    settings: answer({ workspace: { check: 'cargo test', mode: 'parallel' }, personal: { check: 'pytest', members: [{ family: 'claude', model: 'haiku', role: 'edit' }] } }),
    answers: ['no'],
  });
  const r = await teamCommand(['--serial', '--check', 'make lint', '--members', 'claude:opus,claude:sonnet', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.equal(r.stdout, 'nothing was run\n');
  const shown = s.printed.join('');
  assert.match(shown, /^  check       make lint  \[flag\]$/m, shown);
  assert.match(shown, /^  mode        serial  \[flag\]$/m);
  assert.match(shown, /^  members     claude:opus, claude:sonnet  \[flag\]$/m);
  assert.ok(shown.includes('check for every piece and for the whole goal: make lint\n'), 'the run would use the flag check, with no "from" suffix: ' + shown);
  assert.ok(!shown.includes('pytest (from'), 'the saved check is not the one used');
  assert.equal(s.calls.find((c) => c.path === '/v1/team-plan').body.minPieces, 2);
});

test('TS3-U8 without --check the saved check word is the check for every piece, and it says where it came from; a typed yes is still needed', async () => {
  const s = setup({ settings: answer({ personal: { check: 'pytest' } }), answers: ['no'] });
  const r = await teamCommand(['add an api route and its docs page'], s.deps, s.ctx);
  assert.equal(r.stdout, 'nothing was run\n');
  assert.deepEqual(s.questions, ['type yes to run: '], 'no per-piece check questions: the settings gave the check');
  assert.ok(s.printed.join('').includes('check for every piece and for the whole goal: pytest (from: personal)\n'), s.printed.join(''));
  assert.equal(s.streams.length, 0);
});

test('TS3-U9 width and mode come from the settings: a fresh width of 2 asks the parallel engine for 2; a stale answer never asks it (one at a time, with the reason)', async () => {
  const fresh = setup({ settings: answer({ personal: { maxAtOnce: 2 } }), answers: [' yes '] });
  await teamCommand(['--check', 'true', 'add an api route and its docs page'], fresh.deps, fresh.ctx);
  assert.deepEqual(fresh.parallelCalls, [2]);
  const stale = setup({ settings: answer({ fresh: false, source: 'cache', personal: { maxAtOnce: 3 } }), answers: [' yes '] });
  await teamCommand(['--check', 'true', 'add an api route and its docs page'], stale.deps, stale.ctx);
  assert.deepEqual(stale.parallelCalls, [], 'a stale cache with width 3 starts no wave');
  assert.match(stale.printed.join(''), /mode: one at a time \(your settings allow one agent at a time \(not refreshed\)\)/);
  const serial = setup({ settings: answer({ personal: { mode: 'serial' } }), answers: [' yes '] });
  await teamCommand(['--check', 'true', 'add an api route and its docs page'], serial.deps, serial.ctx);
  assert.deepEqual(serial.parallelCalls, []);
  assert.match(serial.printed.join(''), /mode: one at a time \(your settings say serial \(personal\)\)/);
});

test('TS3-U10 a stale answer with a saved review member runs NO review piece and shares nothing; a fresh answer runs it', async () => {
  const saved = { members: [{ family: 'claude', model: 'opus', role: 'edit' }, { family: 'claude', model: 'sonnet', role: 'edit' }, { family: 'antigravity', model: AGY, role: 'review' }] };
  const stale = setup({ settings: answer({ fresh: false, source: 'cache', personal: saved }), answers: [' yes '] });
  await teamCommand(['--check', 'true', 'add an api route and its docs page'], stale.deps, stale.ctx);
  assert.ok(stale.streams.every((x) => x.body.agent === 'claude'), 'no review run: ' + JSON.stringify(stale.streams.map((x) => x.body.agent)));
  const fresh = setup({ settings: answer({ personal: saved }), answers: [' yes '] });
  await teamCommand(['--check', 'true', 'add an api route and its docs page'], fresh.deps, fresh.ctx);
  assert.ok(fresh.streams.some((x) => x.body.agent === 'antigravity'), 'a fresh answer runs the review piece');
});

test('TS3-U11 a saved review text switch off keeps the answer on this computer, and the line says it is the settings', async () => {
  const saved = { members: [{ family: 'claude', model: 'opus', role: 'edit' }, { family: 'claude', model: 'sonnet', role: 'edit' }, { family: 'antigravity', model: AGY, role: 'review' }], review: { shareText: false } };
  const s = setup({ settings: answer({ personal: saved }), answers: ['no'] });
  await teamCommand(['--check', 'true', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.match(s.printed.join(''), /review: your settings do not share review text, so the review answer stays on this computer/);
});

// ---------------------------------------------------------------- server-sourced values are checked before any spawn (J15) ----

test('TS3-U12 a per-size model from a server row that the agent does not offer stops the run before the planner, naming it; the same model as a built-in pick is not checked', async () => {
  const s = setup({ settings: answer({ personal: { sizeModels: { small: { family: 'claude', model: 'ghost' } } } }) });
  const r = await dry(s);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /sizeModels\.small: claude does not offer ghost \(it offers: .*\); nothing was run/, r.stderr);
  assert.equal(planCalls(s), 0, 'before the planner');
  const run = async (settings) => {
    const x = setup({ settings, answers: [' yes '] });
    await teamCommand(['--serial', '--check', 'true', 'add an api route and its docs page'], x.deps, x.ctx);
    return Object.fromEntries(x.streams.map((y) => [/add the api route/.test(y.body.prompt) ? 'api' : 'docs', y.body.model]));
  };
  const control = await run(answer());
  const saved = await run(answer({ personal: { sizeModels: { small: { family: 'claude', model: 'opus' } } } }));
  assert.notEqual(control.api, 'opus', 'the table does not pick opus for a small piece (so the saved model is what is seen): ' + JSON.stringify(control));
  assert.equal(saved.api, 'opus', 'the small piece runs on the saved per-size model');
  assert.equal(saved.docs, control.docs, 'the medium piece keeps the table pick');
});

test('TS3-U13 the NeSy model from a server row is checked at use: an unoffered model stops the run; one the agent offers passes', async () => {
  const bad = setup({ settings: answer({ workspace: { nesyModel: 'acp:claude:ghost' } }) });
  const r = await dry(bad);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /nesyModel: claude does not offer ghost/, r.stderr);
  assert.equal(planCalls(bad), 0);
  const good = setup({ settings: answer({ workspace: { nesyModel: 'acp:claude:haiku' } }) });
  const r2 = await dry(good);
  assert.equal(r2.code, TEAM_EXIT.OK, r2.stderr);
  assert.match(r2.stdout, /^  nesy model  acp:claude:haiku  \[workspace\]$/m);
  const none = setup({ settings: answer({}) });
  assert.equal((await dry(none)).code, TEAM_EXIT.OK);
  const order = none.calls.map((c) => c.path);
  assert.ok(order.indexOf('/v1/team-plan') < order.indexOf('/v1/acp-models'), 'with nothing from a server, nothing is probed for the settings (the router probes after the plan, as before)');
});

test('TS3-U14 a saved member the agent does not offer stops the run before the planner (named, with the agent\'s own list)', async () => {
  const s = setup({ settings: answer({ personal: { members: [{ family: 'claude', model: 'ghost', role: 'edit' }] } }) });
  const r = await dry(s);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /members\[0\]: claude does not offer ghost/, r.stderr);
  assert.equal(planCalls(s), 0);
});

test('TS3-U15 a saved value the closed schema refuses (a leading dash) is not used and is named in a note; the team still starts on the other layers', async () => {
  const s = setup({ settings: answer({ personal: { sizeModels: { small: { family: 'claude', model: '--x' } }, mode: 'serial' } }) });
  const r = await dry(s);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /note: personal setting not used: sizeModels\.small\.model: "--x" is not a model id/, r.stdout);
  assert.match(r.stdout, /^  mode        serial  \[personal\]$/m, 'a body is used key by key: the bad key is dropped, the good one stays');
});

// ---------------------------------------------------------------- the --members flag gets the server's shape rules (carried from TS0) ----

test('TS3-U16 a --members flag whose model starts with "-" is refused before anything runs, named, in the same words a server value gets', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', '--members', 'claude:-x,claude:sonnet', 'g'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.USAGE);
  assert.match(r.stderr, /--members: members\[0\]\.model: "-x" is not a model id \(letters, digits, \. _ -, first character never "-"/, r.stderr);
  assert.equal(planCalls(s), 0);
  assert.ok(!s.calls.some((c) => c.path === '/v1/acp-models'), 'no agent was probed for it');
});

test('TS3-U17 the resolver refuses a flag member that is not an agent or has a leading dash, and uses no member list in its place', () => {
  for (const m of [{ family: 'scarloop', model: '-x', role: 'edit' }, { family: 'claude', model: '-x', role: 'edit' }, { family: 'claude', model: 'a:b', role: 'edit' }, { family: 'claude', model: 'opus', role: 'boss' }]) {
    const r = resolveTeamSettings({ flags: { members: [{ index: 0, ...m }] }, personal: { members: [{ family: 'claude', model: 'haiku', role: 'edit' }] }, fresh: true });
    assert.ok(r.refused.some((x) => x.layer === 'flag' && x.key === 'members'), JSON.stringify(m));
    assert.deepEqual(r.effective.members, [], 'the saved list is not quietly used in its place: ' + JSON.stringify(m));
  }
  const ok = resolveTeamSettings({ flags: { members: [{ index: 0, family: 'claude', model: 'opus', role: 'edit' }] }, fresh: true });
  assert.deepEqual(ok.refused, []);
  assert.deepEqual(ok.effective.members.map((m) => m.model), ['opus']);
});

// ---------------------------------------------------------------- T7: detect is code, from files (J14) ----

function project(files) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'ts3-detect-'));
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text); }
  return dir;
}
const word = (files) => detectCheck(project(files)).word;

test('TS3-T7a detect: each project file gives its word, in the design order; nothing found is none, with its reason', () => {
  assert.equal(word({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) }), 'npm test');
  assert.equal(word({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }), 'none', 'the npm init stub is not a test');
  assert.equal(word({ 'package.json': JSON.stringify({ name: 'x' }) }), 'none');
  assert.equal(word({ 'package.json': '{not json' }), 'none');
  assert.equal(word({ 'Cargo.toml': '[package]\nname = "x"\n' }), 'cargo test');
  assert.equal(word({ 'go.mod': 'module x\n' }), 'go test ./...');
  assert.equal(word({ 'pytest.ini': '[pytest]\n' }), 'pytest');
  assert.equal(word({ 'pyproject.toml': '[tool.pytest.ini_options]\nminversion = "7"\n' }), 'pytest');
  assert.equal(word({ 'pyproject.toml': '[project]\nname = "x"\n' }), 'none', 'a pyproject without pytest settings decides nothing');
  assert.equal(word({ 'setup.cfg': '[tool:pytest]\n' }), 'pytest');
  assert.equal(word({ 'Makefile': 'build:\n\tcc x.c\ntest:\n\t./t\n' }), 'make test');
  assert.equal(word({ 'Makefile': 'build:\n\tcc x.c\n' }), 'none');
  assert.equal(word({ 'Makefile': '#test: nothing\nbuild:\n' }), 'none', 'a comment is not a target');
  assert.equal(word({ 'README.md': 'x' }), 'none');
  assert.equal(detectCheck(project({})).why, 'no check was found in this folder');
  // the order: package.json first, then Cargo, go, pytest, make
  assert.equal(word({ 'package.json': JSON.stringify({ scripts: { test: 'jest' } }), 'Cargo.toml': '[package]\n', Makefile: 'test:\n' }), 'npm test');
  assert.equal(word({ 'Cargo.toml': '[package]\n', 'go.mod': 'module x\n', Makefile: 'test:\n' }), 'cargo test');
  assert.equal(word({ 'go.mod': 'module x\n', 'pytest.ini': '', Makefile: 'test:\n' }), 'go test ./...');
});

test('TS3-T7b detect is deterministic and uses no model, network or process: the same project gives the same word, and a poisoned fetch and spawn are never touched', async () => {
  const dir = project({ 'package.json': JSON.stringify({ scripts: { test: 'jest' } }), 'Makefile': 'test:\n' });
  const realFetch = globalThis.fetch;
  let touched = 0;
  globalThis.fetch = () => { touched += 1; throw new Error('detect must not use the network'); };
  try {
    const a = detectCheck(dir); const b = detectCheck(dir); const c = detectCheck(dir);
    assert.deepEqual([a, b], [b, c]);
    assert.equal(a.word, 'npm test');
  } finally { globalThis.fetch = realFetch; }
  assert.equal(touched, 0);
  const src = readFileSync(new URL('../src/team-detect.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['node:fs', 'node:path'], 'the module imports only files and paths: no child_process, no acp, no harness, no fetch');
  assert.doesNotMatch(src, /fetch\(|spawn|exec|child_process/);
});

test('TS3-T7c in `scarloop team`, check: detect (the built-in default) works the check out of the folder and says so; nothing found leaves the typed questions as before', async () => {
  const withPkg = setup({ files: { 'package.json': JSON.stringify({ scripts: { test: 'jest' } }) }, answers: ['no'] });
  await teamCommand(['add an api route and its docs page'], withPkg.deps, withPkg.ctx);
  assert.ok(withPkg.printed.join('').includes('check for every piece and for the whole goal: npm test (from: table)\n'), withPkg.printed.join(''));
  assert.match(withPkg.printed.join(''), /^  check       npm test \(worked out: package.json has a test script\)  \[table\]$/m);
  const none = setup({ answers: ['', '', '', 'no'] });
  await teamCommand(['add an api route and its docs page'], none.deps, none.ctx);
  assert.deepEqual(none.questions.slice(0, 1), ['check for api (a command; blank = none): '], 'no check found: the person is asked, as before');
  assert.match(none.printed.join(''), /^  check       none \(no check was found in this folder\)  \[table\]$/m);
  // a saved word `none` is a saved choice: no check for any piece, the person is still asked
  const saved = setup({ settings: answer({ personal: { check: 'none' } }), files: { 'package.json': JSON.stringify({ scripts: { test: 'jest' } }) }, answers: ['', '', '', 'no'] });
  await teamCommand(['add an api route and its docs page'], saved.deps, saved.ctx);
  assert.equal(saved.questions[0], 'check for api (a command; blank = none): ');
});

// ---------------------------------------------------------------- scarloop team settings show | set | unset ----

function settingsStore({ personal = null, workspace = null, drop = false, source = 'server', fresh = true } = {}) {
  const state = { personal, workspace, posts: [] };
  const ctx = {
    socket: '/x',
    harnessRequest: async (_s, method, path, body) => {
      if (method === 'GET' && path === '/v1/team-settings') return { status: 200, body: { fresh, source, savedAt: '2026-11-26T09:59:00.000Z', workspace: state.workspace, personal: state.personal } };
      if (method === 'POST' && path === '/v1/team-settings') {
        state.posts.push(body);
        const current = state.personal?.version ?? 0;
        if (body.expectedVersion !== current) return { status: 409, body: { error: 'changed', code: 'SETTINGS_CHANGED', version: current, body: state.personal?.body ?? {} } };
        if (!drop) state.personal = layer(current + 1, body.body);
        return { status: 200, body: { scope: 'person', version: current + 1, body: body.body, updatedAt: 'x', digest: 'd' } };
      }
      return { status: 404, body: {} };
    },
  };
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'ts3-set-'));
  const deps = { home, env: { USER: 't' }, now: () => new Date('2026-11-26T10:00:00Z'), cwd: home };
  return { state, ctx, deps };
}
const settingsCmd = (st, ...args) => teamCommand(['settings', ...args], st.deps, st.ctx);

test('TS3-S1 settings set writes only the person\'s own row with the version it read, and counts it saved only after reading it back', async () => {
  const st = settingsStore({ personal: layer(4, { mode: 'serial' }) });
  const r = await settingsCmd(st, 'set', 'maxAtOnce', '2');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(st.state.posts, [{ expectedVersion: 4, body: { mode: 'serial', maxAtOnce: 2 } }]);
  assert.match(r.stdout, /^saved maxAtOnce: version 5, read back and matches$/m, r.stdout);
  const none = settingsStore();
  const first = await settingsCmd(none, 'set', 'check', 'npm test');
  assert.deepEqual(none.state.posts, [{ expectedVersion: 0, body: { check: 'npm test' } }], 'a first save expects version 0');
  assert.equal(first.code, 0, first.stderr);
});

test('TS3-S2 a save the cloud accepts but that does not read back is NOT reported saved', async () => {
  const st = settingsStore({ drop: true });
  const r = await settingsCmd(st, 'set', 'mode', 'serial');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /saved, but the read-back did not return what was sent/);
  assert.doesNotMatch(r.stdout, /saved mode/);
});

test('TS3-S3 settings the closed schema refuses are never sent: a command as a check, a leading dash, the NeSy member, an agent that cannot edit', async () => {
  const st = settingsStore();
  for (const args of [['set', 'check', 'rm -rf /'], ['set', 'members', 'claude:-x'], ['set', 'members', 'scarloop:opus'], ['set', 'nesyModel', 'acp:claude:-x'], ['set', 'sizeModels.small', 'claude:--x'], ['set', 'maxAtOnce', '9'], ['set', 'mode', 'fast'], ['set', 'review.on', 'maybe'], ['set', 'command', 'x'], ['set', 'members', 'antigravity:gemini-4-argon-low']]) {
    const r = await settingsCmd(st, ...args);
    assert.notEqual(r.code, 0, args.join(' '));
  }
  assert.deepEqual(st.state.posts, [], 'nothing reached the harness');
});

test('TS3-S4 a stale editor: the cloud\'s 409 says so and saves nothing; a harness that cannot reach the cloud refuses to write at all', async () => {
  const st = settingsStore({ personal: layer(4, {}) });
  const origRequest = st.ctx.harnessRequest;
  st.ctx.harnessRequest = async (s, method, path, body) => { if (method === 'POST') { st.state.personal = layer(7, { mode: 'serial' }); } return origRequest(s, method, path, body); };
  const r = await settingsCmd(st, 'set', 'maxAtOnce', '1');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /your settings changed since you read them \(now version 7\).*nothing was saved/);
  const offline = settingsStore({ source: 'cache', fresh: true });
  const o = await settingsCmd(offline, 'set', 'mode', 'serial');
  assert.equal(o.code, 1);
  assert.match(o.stderr, /could not be read from the Qvrone cloud just now, so nothing was changed/);
  assert.deepEqual(offline.state.posts, []);
});

test('TS3-S5 unset removes one key (and an emptied review or sizeModels object); with nothing saved it says so and sends nothing', async () => {
  const st = settingsStore({ personal: layer(2, { review: { on: false, shareText: true }, sizeModels: { small: { family: 'claude', model: 'haiku' } }, mode: 'serial' }) });
  const a = await settingsCmd(st, 'unset', 'review.on');
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual(st.state.posts[0].body.review, { shareText: true });
  await settingsCmd(st, 'unset', 'review.shareText');
  assert.ok(!('review' in st.state.posts[1].body), 'an emptied review object is removed');
  await settingsCmd(st, 'unset', 'sizeModels.small');
  assert.ok(!('sizeModels' in st.state.posts[2].body));
  assert.deepEqual(st.state.posts[2].body, { mode: 'serial' });
  const none = settingsStore();
  const r = await settingsCmd(none, 'unset', 'mode');
  assert.equal(r.code, 0);
  assert.match(r.stdout, /nothing saved/);
  assert.deepEqual(none.state.posts, []);
});

test('TS3-S6 settings show prints the effective values with their sources, your saved row and the workspace defaults; a bad subcommand is usage', async () => {
  const st = settingsStore({ personal: layer(3, { mode: 'serial' }), workspace: { ...layer(2, { maxAtOnce: 2 }), updatedBy: 'u' } });
  const r = await settingsCmd(st, 'show');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^  mode        serial  \[personal\]$/m, r.stdout);
  assert.match(r.stdout, /^  at once     2  \[workspace\]$/m);
  assert.match(r.stdout, /^your saved settings: version 3, \{"mode":"serial"\}$/m);
  assert.match(r.stdout, /^workspace defaults: version 2$/m);
  for (const args of [[], ['frobnicate'], ['set'], ['set', 'mode'], ['set', 'mode', 'a', 'b'], ['unset', 'mode', 'x'], ['show', 'x'], ['set', 'nokey', 'x']]) {
    const bad = await settingsCmd(st, ...args);
    assert.equal(bad.code, 2, args.join(' '));
  }
});

test('TS3-R8 `settings show` works the check out from the folder the person is in, never from the home folder', async () => {
  const proj = mkdtempSync(join(realpathSync(tmpdir()), 'ts3-show-proj-'));
  writeFileSync(join(proj, 'Cargo.toml'), '[package]\nname = "x"\n');
  const fakeHome = mkdtempSync(join(realpathSync(tmpdir()), 'ts3-show-home-'));
  const oldCwd = process.cwd();
  const oldHome = process.env.HOME;
  try {
    process.chdir(proj);
    process.env.HOME = fakeHome; // os.homedir() reads HOME: the old code would look in this empty folder
    const st = settingsStore();
    const { cwd: _drop, ...noCwd } = st.deps;
    const r = await settingsCmd({ ...st, deps: noCwd }, 'show');
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^  check       cargo test \(worked out: Cargo\.toml\)  \[table\]$/m, r.stdout);
  } finally {
    process.chdir(oldCwd);
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  }
});
