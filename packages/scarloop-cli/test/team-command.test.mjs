import './temp-root.mjs';
// `scarloop team --dry [--folder <path>] "<goal>"` against a fake harnessRequest (no harness, no agent, no model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { TEAM_EXIT, teamCommand } from '../src/team-command.mjs';

const OFFERED = {
  claude: ['default', 'opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  antigravity: [...ACP_AGENTS.antigravity.models],
};
const PIECES = [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
];

function setup({ answer } = {}) {
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'team-cmd-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  writeFileSync(join(proj, '.env'), 'TOKEN=abc\n');
  const scarloopHome = mkdtempSync(join(tmpdir(), 'team-cmd-home-'));
  const calls = [];
  const plan = answer ?? { status: 200, body: { v: 1, pieces: PIECES, waves: [['api', 'docs']], notes: [], fallback: false, toolRequests: 0 } };
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, body, ms) => {
      calls.push({ method, path, body, ms });
      if (method === 'POST' && path === '/v1/team-plan') return typeof plan === 'function' ? plan(body) : plan;
      if (method === 'POST' && path === '/v1/acp-models') return { status: 200, body: { agent: body.agent, offered: OFFERED[body.agent] ?? [], current: null } };
      if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: [{ name: 'claude', installed: true }, { name: 'antigravity', installed: true }] } };
      return { status: 404, body: { error: 'not found' } };
    },
  };
  const deps = { cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now: () => new Date('2026-11-26T10:00:00Z'), print: () => {} };
  return { ctx, deps, calls, proj };
}

test('the dry run prints the table: each piece, its agent mark, "(you give it)", and that nothing was run', async () => {
  const c = setup();
  const r = await teamCommand(['--dry', 'add an api route and its docs page'], c.deps, c.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  for (const id of ['api', 'docs']) assert.match(r.stdout, new RegExp('^' + id + ' ', 'm'), id);
  assert.match(r.stdout, /\(you give it\)/);
  assert.match(r.stdout, /nothing was run \(a dry run\)/);
  assert.match(r.stdout, /(\[claude\] claude|\[antigravity\] antigravity)/, 'an agent with its own mark: ' + r.stdout);
  assert.match(r.stdout, /wave 1/);
  const sent = c.calls.find((x) => x.path === '/v1/team-plan');
  assert.ok(sent, 'the plan was asked for');
  assert.equal(sent.body.cwd, c.proj);
  assert.equal(sent.body.goal, 'add an api route and its docs page');
  assert.ok(sent.body.files.includes('src/index.js'), JSON.stringify(sent.body.files));
  assert.ok(!sent.body.files.some((f) => f.includes('.env')), 'secret names are never sent');
  assert.ok(sent.ms >= 5 * 60_000, 'a long timeout for the planning turn');
});

test('a fallback plan prints its reason', async () => {
  const c = setup({ answer: { status: 200, body: { v: 1, pieces: [{ id: 'p1', do: 'the goal', writes: ['.'], size: null, after: [] }], waves: [['p1']], notes: [], fallback: true, reason: 'a plan holds no commands (key "command")', toolRequests: 0 } } });
  const r = await teamCommand(['--dry', 'the goal'], c.deps, c.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /one piece: a plan holds no commands/);
  assert.match(r.stdout, /^p1 /m);
});

test('without --dry and without a terminal or --check: refused for its checks (S3a), nothing is run', async () => {
  const c = setup();
  const r = await teamCommand(['add an api route'], c.deps, c.ctx);
  assert.notEqual(r.code, TEAM_EXIT.OK);
  assert.match(r.stderr, /nothing was run/); // a plain temp folder is not a git repo; the checks refusal is covered in team-run-command.test.mjs
  assert.ok(!c.calls.some((x) => /acp-runs/.test(String(x.path ?? x[1] ?? JSON.stringify(x)))), 'no agent was started');
  // No goal, or two goals: usage too.
  assert.equal((await teamCommand(['--dry'], c.deps, c.ctx)).code, TEAM_EXIT.USAGE);
  assert.equal((await teamCommand(['--dry', 'one', 'two'], c.deps, c.ctx)).code, TEAM_EXIT.USAGE);
});

test('a 409 PLANNER_OPEN prints the harness text and exits FAILED, no stack', async () => {
  const text = 'a job is planning: this route is refused while a planner session is open (it could widen what you approved); try again when the planning turn ends';
  const c = setup({ answer: { status: 409, body: { error: text, planner: true, code: 'PLANNER_OPEN' } } });
  const r = await teamCommand(['--dry', 'the goal'], c.deps, c.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.ok(r.stderr.includes(text), r.stderr);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack');
  assert.ok(!c.calls.some((x) => x.path === '/v1/acp-models'), 'no probe after a refusal');
});

test('a 400 OUTBOUND_SECRET and a 412 NOT_INSTALLED print the text and exit FAILED', async () => {
  for (const [status, code, error] of [[400, 'OUTBOUND_SECRET', 'the goal or the file names look like they hold a secret: nothing was sent to the planner'], [412, 'NOT_INSTALLED', 'team mode needs Claude Code (claude) on this computer; it was not found on PATH']]) {
    const c = setup({ answer: { status, body: { error, code } } });
    const r = await teamCommand(['--dry', 'the goal'], c.deps, c.ctx);
    assert.equal(r.code, TEAM_EXIT.FAILED, code);
    assert.ok(r.stderr.includes(error), r.stderr);
  }
});

test('a plan the local check refuses (a write into .git) is refused here too', async () => {
  const c = setup({ answer: { status: 200, body: { v: 1, pieces: [{ id: 'a', do: 'x', writes: ['.git/x'], size: null, after: [] }], waves: [['a']], notes: [], fallback: false, toolRequests: 0 } } });
  const r = await teamCommand(['--dry', 'the goal'], c.deps, c.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /the harness sent a plan that does not pass the local check/);
  assert.doesNotMatch(r.stdout, /nothing was run \(a dry run\)/);
});

test('the harness not running: FAILED with how to start it', async () => {
  const c = setup({ answer: { status: 0, body: {} } });
  const r = await teamCommand(['--dry', 'the goal'], c.deps, c.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /scarloop start/);
});

test('in the session (deps.families, sayWho): only connected agents are asked or given a piece, and each piece says who and why', async () => {
  const c = setup();
  const r = await teamCommand(['--dry', 'add an api route and its docs page'], { ...c.deps, families: ['claude'], sayWho: true }, c.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /^api: Claude Code · \S*haiku\S*, because it is a small piece$/m);
  assert.match(r.stdout, /^docs: Claude Code · \S*sonnet\S*, because it is a medium piece$/m);
  assert.deepEqual([...new Set(c.calls.filter((x) => x.path === '/v1/acp-models').map((x) => x.body.agent))], ['claude']);
  const named = setup();
  const n = await teamCommand(['--dry', '--members', 'antigravity:claude-opus-5-5-high,claude:opus', 'x'], { ...named.deps, families: ['claude'] }, named.ctx);
  assert.equal(n.code, TEAM_EXIT.FAILED);
  assert.match(n.stderr, /antigravity:\S+ is in your team settings but is not connected/);
  assert.ok(!named.calls.some((x) => x.path === '/v1/acp-models' || x.path === '/v1/team-plan'));
});
