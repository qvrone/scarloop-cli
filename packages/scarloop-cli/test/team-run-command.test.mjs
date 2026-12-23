import './temp-root.mjs';
// `scarloop team [--check "<cmd>"] "<goal>"` (no --dry) against a fake harness: the typed yes, the checks, the refusals
// before any run, --dry unchanged, a piece with no agent. No harness, no agent, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { NEEDS_CHECKS_TEXT, TEAM_EXIT, teamCommand } from '../src/team-command.mjs';
import { FRESH_SETTINGS } from './team-settings-fake.mjs';

const OFFERED = {
  claude: ['default', 'opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  antigravity: [...ACP_AGENTS.antigravity.models],
};
const PIECES = [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
];
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
}

function setup({ repo = true, offered = OFFERED, answers = null } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-run-cmd-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  if (repo) {
    git(proj, ['init', '-q']);
    git(proj, ['add', '.']);
    git(proj, [...ID, 'commit', '-q', '-m', 'init']);
  }
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'team-run-cmd-home-'));
  const calls = []; const streams = []; const questions = []; const printed = []; const checksRun = [];
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, body, ms) => {
      if (path === '/v1/team-settings') return FRESH_SETTINGS;
      calls.push({ method, path, body, ms });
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
    runCheck: (cmd) => { checksRun.push(cmd); return { exitCode: 0, timedOut: false, tail: '' }; },
  };
  if (answers) deps.askTyped = async (q) => { questions.push(q); return answers.length ? answers.shift() : ''; };
  return { ctx, deps, calls, streams, questions, printed, checksRun, proj };
}
const planCalls = (s) => s.calls.filter((c) => c.path === '/v1/team-plan').length;

test('SAB:team.typed_yes: anything but a typed "yes" runs nothing; each check is asked and shown back verbatim', async () => {
  for (const no of ['yes please', 'y', 'YES', '', 'no']) {
    const s = setup({ answers: ['npm test -- --grep "api"', '', '', no] });
    const r = await teamCommand(['make the api'], s.deps, s.ctx);
    assert.equal(r.code, TEAM_EXIT.OK, no);
    assert.equal(r.stdout, 'nothing was run\n');
    assert.equal(s.streams.length, 0, 'no agent run without a typed yes: ' + no);
    assert.deepEqual(s.questions, [
      'check for api (a command; blank = none): ',
      'check for docs (a command; blank = none): ',
      'check for the whole goal (blank = none): ',
      'type yes to run: ',
    ]);
    const shown = s.printed.join('');
    assert.ok(shown.includes('  api check: npm test -- --grep "api"'), shown);
    assert.ok(shown.includes('docs check: none'));
    assert.ok(shown.includes("2 pieces, 2 sessions on your agents' plans"));
    assert.ok(shown.startsWith('piece  agent  wave  writes  check'), 'the plan table comes first');
  }
});

test('with --check no check questions are asked; a typed " yes " runs every piece with that check, confined, auto', async () => {
  const s = setup({ answers: ['no'] });
  const r = await teamCommand(['--check', 'npm test', 'make the api'], s.deps, s.ctx);
  assert.equal(r.stdout, 'nothing was run\n');
  assert.deepEqual(s.questions, ['type yes to run: ']);
  assert.ok(s.printed.join('').includes('check for every piece and for the whole goal: npm test'));

  const y = setup({ answers: [' yes '] });
  const run = await teamCommand(['--check', 'true', 'make the api'], y.deps, y.ctx);
  assert.equal(y.streams.length, 2);
  assert.ok(y.streams.every((x) => x.path === '/v1/acp-runs' && x.body.mode === 'auto'));
  assert.match(y.streams[0].body.prompt, /add the api route/);
  assert.match(y.streams[0].body.prompt, /src\/api\.js/);
  assert.doesNotMatch(y.streams[0].body.prompt, /docs page/);
  assert.ok(y.checksRun.every((c) => c === 'true') && y.checksRun.length > 0);
  // the check already passes before each piece ('true'), so each piece is unchecked and the goal is not done
  assert.equal(run.code, TEAM_EXIT.FAILED);
  assert.match(run.stdout, /partly done: 0 of 2\n$/);
});

test('no terminal and no --check => refused before the planner or any agent', async () => {
  const s = setup();
  const r = await teamCommand(['make the api'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.ok(r.stderr.includes(NEEDS_CHECKS_TEXT));
  assert.equal(planCalls(s), 0);
  assert.equal(s.streams.length, 0);
});

test('not a git repository => refused with the reason before any run', async () => {
  const s = setup({ repo: false, answers: ['yes'] });
  const r = await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /git repository/);
  assert.equal(planCalls(s), 0);
  assert.equal(s.streams.length, 0);
  assert.deepEqual(s.questions, []);
});

test('--dry still prints the plan table and runs nothing (git not needed, nothing asked)', async () => {
  const s = setup({ repo: false, answers: ['yes'] });
  const r = await teamCommand(['--dry', 'make the api'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.OK);
  assert.ok(r.stdout.startsWith('piece  agent  wave  writes  check\n'));
  assert.match(r.stdout, /\napi  .+  wave 1  writes: src\/api\.js  check: \(you give it\)\n/);
  assert.match(r.stdout, /nothing was run \(a dry run\)\n$/);
  assert.equal(s.streams.length, 0);
  assert.deepEqual(s.questions, []);
});

test('a piece whose assignment has a stop (no agent) => nothing runs, nothing is asked', async () => {
  const s = setup({ offered: { claude: [], antigravity: [] }, answers: ['yes'] });
  const r = await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /no agent/);
  assert.equal(s.streams.length, 0);
  assert.deepEqual(s.questions, []);
});
