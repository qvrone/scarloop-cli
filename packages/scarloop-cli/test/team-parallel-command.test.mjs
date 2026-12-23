import './temp-root.mjs';
// `scarloop team` picks the engine. Default = parallel worktrees when the plan has a wave of two pieces (and the
// engine's preflight passes); --serial, a plan with no wide wave, or a preflight fallback = S3a, with the reason
// printed. Fake engines are injected through deps.teamEngines; a fake harness answers the plan. No harness, no agent,
// no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { TEAM_EXIT, TEAM_USAGE, teamCommand } from '../src/team-command.mjs';
import { NO_WIDE_WAVE_TEXT, PARALLEL_MODE_TEXT } from '../src/team-parallel.mjs';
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

function setup({ waves = [['api', 'docs']], parallel = null } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-par-cmd-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  git(proj, ['init', '-q']);
  git(proj, ['add', '.']);
  git(proj, [...ID, 'commit', '-q', '-m', 'init']);
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'team-par-cmd-home-'));
  const calls = []; const printed = []; const used = [];
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, body, ms) => {
      if (path === '/v1/team-settings') return FRESH_SETTINGS;
      calls.push({ method, path, body, ms });
      if (method === 'POST' && path === '/v1/team-plan') return { status: 200, body: { v: 1, pieces: PIECES, waves, notes: [], fallback: false, toolRequests: 0 } };
      if (method === 'POST' && path === '/v1/acp-models') return { status: 200, body: { agent: body.agent, offered: OFFERED[body.agent] ?? [], current: null } };
      if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: [{ name: 'claude', installed: true }, { name: 'antigravity', installed: true }] } };
      if (method === 'POST' && path === '/v1/team-merge') return { status: 200, body: { key: body.key, merged: [], failed: null, restored: false, skipped: [] } };
      return { status: 404, body: { error: 'not found' } };
    },
    harnessStream: async () => { throw new Error('no agent may run in these rows'); },
  };
  const done = (job, mode) => ({
    state: 'partly', stoppedBecause: null, whole: null, notes: [], passed: 0, total: job.pieces.length, mode,
    rows: job.pieces.map((p) => ({ id: p.id, agent: 'claude', model: null, status: 'unchecked', why: '', changed: [], restorePoint: null, check: 'true', retried: false, putBack: false })),
  });
  const teamEngines = {
    parallel: async (job, d) => {
      used.push({ engine: 'parallel', job, deps: d });
      if (parallel) return parallel(job, d);
      d.onMode(PARALLEL_MODE_TEXT);
      return done(job, PARALLEL_MODE_TEXT);
    },
    serial: async (job, d) => { used.push({ engine: 'serial', job, deps: d }); return done(job, undefined); },
  };
  const deps = {
    cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now: () => new Date('2026-11-26T10:00:00Z'),
    print: (t) => printed.push(t), onInterrupt: () => () => {}, sleep: async () => {},
    runCheck: () => ({ exitCode: 0, timedOut: false, tail: '' }),
    askTyped: async () => 'yes', teamEngines,
  };
  return { ctx, deps, calls, printed, used, proj, userHome };
}
const shown = (s) => s.printed.join('');

test('--serial runs S3a and says why; the parallel engine is never asked', async () => {
  const s = setup();
  const r = await teamCommand(['--serial', '--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED, r.stderr);
  assert.deepEqual(s.used.map((u) => u.engine), ['serial']);
  assert.ok(shown(s).includes('mode: one at a time (you asked for --serial)'), shown(s));
  assert.match(r.stdout, /\nmode: one at a time \(you asked for --serial\)\n/);
  assert.match(TEAM_USAGE, /--serial/);
});

test('default with a wave of two pieces picks parallel, prints the mode line, and wires the merge route and the home folder', async () => {
  const s = setup();
  const r = await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED, r.stderr);
  assert.deepEqual(s.used.map((u) => u.engine), ['parallel']);
  assert.ok(shown(s).includes('mode: parallel in worktrees\n'), shown(s));
  assert.match(r.stdout, /\nmode: parallel in worktrees\n/);
  const d = s.used[0].deps;
  assert.equal(d.homeDir, s.userHome);
  assert.equal(typeof d.uuid, 'function');
  assert.match(d.uuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.equal(typeof d.git, 'function');
  assert.deepEqual(s.used[0].job.waves, [['api', 'docs']]);
  const m = await d.mergeRequest({ cwd: s.proj, key: 'tmabcdef12-api', files: [] });
  assert.equal(m.status, 200);
  const sent = s.calls.find((c) => c.path === '/v1/team-merge');
  assert.ok(sent, 'the merge goes to POST /v1/team-merge');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.ms, 60_000);
  assert.equal(sent.body.key, 'tmabcdef12-api');
});

test('a preflight fallback prints its reason and runs S3a', async () => {
  const reason = 'the folder has changes that are not committed (parallel pieces need a clean tree; one at a time copes with it)';
  const s = setup({ parallel: async () => ({ fallback: 'S3a', reason }) });
  const r = await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.deepEqual(s.used.map((u) => u.engine), ['parallel', 'serial']);
  assert.ok(shown(s).includes(`mode: one at a time (${reason})`), shown(s));
  assert.ok(r.stdout.includes(`mode: one at a time (${reason})`), r.stdout);
});

test('a plan with no wave of two pieces runs S3a without asking the parallel engine', async () => {
  const s = setup({ waves: [['api'], ['docs']] });
  const r = await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.deepEqual(s.used.map((u) => u.engine), ['serial']);
  assert.ok(shown(s).includes(`mode: one at a time (${NO_WIDE_WAVE_TEXT})`), shown(s));
  assert.equal(r.code, TEAM_EXIT.FAILED);
});

test('R1 finding (SAB:team.home_of): the CLI deps carry no homeDir, so the worktrees use the real home folder', async () => {
  const { homedir } = await import('node:os');
  const { homeOf } = await import('../src/team-command.mjs');
  assert.equal(homeOf({}), homedir());
  assert.equal(homeOf({ homeDir: '/x/y' }), '/x/y');
});
