import './temp-root.mjs';
// The NeSy member in a team.
//   - the person never names it: `--members scarloop:...` is refused with "the Scarloop member is always there"
//   - every snapshot the CLI reports has exactly one NeSy member: index 6, family scarloop, role host, edits nothing, its model the
//     person's nesyModel; it does not count toward the 6 chosen members
//   - the harness refuses a team report with no host, two hosts, a host anywhere but index 6, or a chosen member dressed as one
//   - the planning call is the host's T7: it is made on the host's own model and counted, and the terminal shows the host's duties
// No harness model, no real agent: the planner is the scripted fake agent (test/fixtures/fake-acp-agent.mjs), the rest a fake harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMembers } from '../src/team-members.mjs';
import { createTeamReporter } from '../src/team-report.mjs';
import { parseTeamReport } from '../src/team-share.mjs';
import { DEFAULT_NESY_MODEL } from '../src/team-settings.mjs';
import { TEAM_EXIT, teamCommand } from '../src/team-command.mjs';
import { FRESH_SETTINGS } from './team-settings-fake.mjs';
import { world } from './job-helpers.mjs';

const HOST_TEXT = 'the Scarloop member is always there';
const RUN_ID = '11111111-2222-4333-8444-555555555555';
const PIECES = [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
];
const OFFERED = { claude: ['default', 'opus', 'sonnet', 'haiku'] };
const hostsOf = (members) => members.filter((m) => m.family === 'scarloop' || m.role === 'host' || m.index === 6);
const HOST = (model = DEFAULT_NESY_MODEL) => ({ index: 6, family: 'scarloop', askedModel: model, role: 'host', capability: { edit: 'no', reason: 'host_computer_use' }, pieces: [] });

// ─── --members: the person never names the NeSy member ───────────────────────────────────────────────

test('S7-1 --members refuses the Scarloop member, in words, wherever it is in the list and however it is written', () => {
  for (const text of ['scarloop:sonnet', 'claude:opus,scarloop:acp', 'scarloop', 'scarloop:x:review', 'claude:opus,scarloop:sonnet:edit']) {
    const r = parseMembers(text);
    assert.equal(r.ok, false, text);
    assert.match(r.error, new RegExp(HOST_TEXT), `${text}: ${r.error}`);
  }
  // six chosen members are still allowed: the NeSy member is not one of them
  assert.equal(parseMembers('claude:opus,claude:sonnet,claude:haiku,claude:opus,claude:sonnet,claude:haiku').ok, true);
});

test('S7-2 `scarloop team --dry --members scarloop:...` is usage, says why, and asks nothing of the planner', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', '--members', 'claude:opus,scarloop:sonnet', 'the goal'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.USAGE);
  assert.match(r.stderr, new RegExp(HOST_TEXT));
  assert.equal(s.calls.filter((c) => c.path === '/v1/team-plan').length, 0);
});

// ─── the reporter: exactly one NeSy member in every snapshot ──────────────────────────────────────────

function reporterWorld({ members = null, host } = {}) {
  const posts = [];
  const job = {
    folder: '/Users/x/proj', goal: 'add an api route', pieces: PIECES, waves: [['api', 'docs']],
    assigned: new Map([['api', { family: 'claude', model: 'opus', member: 0 }], ['docs', { family: 'claude', model: members ? 'opus' : 'sonnet', member: members ? 0 : undefined }]]),
    checks: { api: 'npm test', docs: 'npm test' }, wholeCheck: 'npm test',
  };
  const rep = createTeamReporter({
    runId: RUN_ID, job, now: () => 1_800_000_000_000, print: () => {}, repostMs: 60_000,
    post: async (body) => { posts.push(body); return { status: 200, body: { queued: true, notSent: 0, finalSent: true } }; },
    ...(members ? { members } : {}), ...(host === undefined ? {} : { host }),
  });
  return { rep, posts };
}

test('S7-3 every snapshot (first, after a change, the final) holds exactly one NeSy member, its model the person\'s nesyModel', async () => {
  const { rep, posts } = reporterWorld({ host: { model: 'acp:claude:opus' } });
  rep.start('worktrees');
  rep.onPiece('api', { state: 'working' });
  await new Promise((r) => setTimeout(r, 10));
  await rep.finish({ state: 'done', passed: 2, rows: [{ id: 'api', status: 'passed' }, { id: 'docs', status: 'passed' }] });
  assert.ok(posts.length >= 2, `posts: ${posts.length}`);
  for (const p of posts) {
    const hosts = hostsOf(p.update.members);
    assert.equal(hosts.length, 1, JSON.stringify(p.update.members));
    assert.deepEqual(hosts[0], HOST('acp:claude:opus'));
    // the chosen members keep their own indexes 0..5 and their pieces; the host has none (no computer_use piece in a code team)
    for (const m of p.update.members.filter((x) => x.role !== 'host')) assert.ok(m.index >= 0 && m.index <= 5, JSON.stringify(m));
    assert.deepEqual(p.update.members.filter((x) => x.role !== 'host').flatMap((m) => m.pieces).sort(), ['api', 'docs']);
    // and the harness accepts it as it is
    assert.doesNotThrow(() => parseTeamReport(p));
  }
});

test('S7-4 no nesyModel handed in, or one that is not a model id: the host still reports, on the built-in default', async () => {
  for (const host of [undefined, null, { model: '--x' }, { model: '' }, { model: 'a b' }, { model: ':x' }]) {
    const { rep, posts } = reporterWorld({ host });
    rep.start('serial');
    await new Promise((r) => setTimeout(r, 5));
    const hosts = hostsOf(posts[0].update.members);
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].askedModel, DEFAULT_NESY_MODEL, JSON.stringify(host));
  }
});

test('S7-5 the NeSy member does not count toward the 6: a named team of six reports seven rows, six chosen and one host', async () => {
  const six = parseMembers('claude:opus,claude:sonnet,claude:haiku,claude:opus,claude:sonnet,claude:haiku').members;
  const { rep, posts } = reporterWorld({ members: six });
  rep.start('serial');
  await new Promise((r) => setTimeout(r, 5));
  const m = posts[0].update.members;
  assert.equal(m.length, 7, JSON.stringify(m));
  assert.deepEqual(m.filter((x) => x.role !== 'host').map((x) => x.index), [0, 1, 2, 3, 4, 5]);
  assert.equal(hostsOf(m).length, 1);
  assert.doesNotThrow(() => parseTeamReport(posts[0]));
});

// ─── the harness: a team report without exactly one NeSy member is refused ────────────────────────────

function body(members) {
  return {
    runId: RUN_ID, folder: '/Users/x/proj', pieceRuns: {},
    update: { run: { goalSaid: 'g', mode: 'one at a time', engine: 'serial', workItemId: null, state: 'running', wholeCheck: null, editPassed: 0, editTotal: 0, reviewDone: 0, reviewTotal: 0 }, members, pieces: [] },
  };
}
const chosen = (i) => ({ index: i, family: 'claude', askedModel: 'opus', role: 'edit', capability: { edit: 'yes', reason: 'claude_confined' }, pieces: [] });

test('S7-6 the harness refuses a team report with no NeSy member, two, one out of place, or a chosen member dressed as one', () => {
  const refused = (members, why) => assert.throws(() => parseTeamReport(body(members)), (e) => e.status === 400 && e.code === 'BAD_REQUEST', why);
  refused([chosen(0)], 'no host');
  refused([chosen(0), HOST(), HOST()], 'two hosts');
  refused([chosen(0), { ...HOST(), index: 5 }], 'the host at index 5');
  refused([chosen(0), { ...HOST(), role: 'edit' }], 'a host that edits');
  refused([chosen(0), { ...HOST(), family: 'claude' }], 'index 6 that is not Scarloop');
  refused([chosen(0), { ...HOST(), capability: { edit: 'yes', reason: 'host_computer_use' } }], 'a host able to edit');
  refused([{ ...chosen(0), family: 'scarloop' }, HOST()], 'a chosen member of family scarloop');
  refused([{ ...chosen(0), role: 'host' }, HOST()], 'a chosen member with role host');
  refused([0, 1, 2, 3, 4, 5].map(chosen).concat([{ ...chosen(6) }]), 'a seventh chosen member at index 6, no host');
  refused([0, 1, 2, 3, 4, 5, 5].map(chosen).concat([HOST()]), 'seven chosen members and a host');
  refused([{ ...chosen(0), index: 7 }, HOST()], 'a chosen member past index 5');
  refused([{ ...chosen(0), index: -1 }, HOST()], 'a chosen member at a negative index');
  refused([chosen(0), chosen(0), HOST()], 'two chosen members at the same index');
  // review: the CLI shapes the host row, but the harness is the signing boundary and checks it itself
  for (const m of ['--x', '-x', '', 'a b', 'x'.repeat(101), 42, null, undefined, 'deepseekv4.1-flash-1017', 'acp:claude:deepseek-r2', 'sarvam-m']) {
    refused([chosen(0), { ...HOST(), askedModel: m }], `a host asking for ${JSON.stringify(m)}`);
  }
  for (const reason of ['claude_confined', 'agy_reads_by_commands', '', undefined]) {
    refused([chosen(0), { ...HOST(), capability: { edit: 'no', reason } }], `a host whose capability reason is ${JSON.stringify(reason)}`);
  }
  // accepted: one chosen and the host; six chosen and the host; the host alone (a computer-use job, S5)
  assert.doesNotThrow(() => parseTeamReport(body([chosen(0), HOST()])));
  assert.doesNotThrow(() => parseTeamReport(body([0, 1, 2, 3, 4, 5].map(chosen).concat([HOST()]))));
  assert.doesNotThrow(() => parseTeamReport(body([{ ...HOST(), pieces: [] }])));
  assert.doesNotThrow(() => parseTeamReport(body([chosen(0), HOST('acp:claude:opus')])));
});

// ─── the command: the planning call is the host's T7, on the host's model, and the terminal shows the host ──

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
function setup({ planBody = null, answers = null, settings = FRESH_SETTINGS } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-host-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  for (const a of [['init', '-q'], ['add', '.'], [...ID, 'commit', '-q', '-m', 'init']]) assert.equal(spawnSync('git', a, { cwd: proj }).status, 0);
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'team-host-home-'));
  const calls = []; const printed = [];
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, b, ms) => {
      if (path === '/v1/team-settings') return settings;
      calls.push({ method, path, body: b, ms });
      if (method === 'POST' && path === '/v1/team-plan') return { status: 200, body: planBody ?? { v: 1, pieces: PIECES, waves: [['api', 'docs']], notes: [], fallback: false, toolRequests: 0, plannerTurns: 1, plannerModel: 'sonnet' } };
      if (method === 'POST' && path === '/v1/acp-models') return { status: 200, body: { agent: b.agent, offered: OFFERED[b.agent] ?? [], current: null } };
      if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: [{ name: 'claude', installed: true }] } };
      if (method === 'POST' && path === '/v1/team-report') return { status: 200, body: { queued: true, notSent: 0, finalSent: true } };
      return { status: 404, body: { error: 'not found' } };
    },
    harnessStream: async (_s, path, b, onEvent) => {
      onEvent({ type: 'run', cancelToken: 'tok' });
      onEvent({ type: 'started', agent: b.agent, model: b.model ?? null });
      return { status: 200, body: { agent: b.agent, model: b.model ?? null, stopReason: 'end_turn', restorePoint: null, unasked: [], permissions: { allowed: 0, refused: 0, refusedBy: {} } } };
    },
  };
  const deps = {
    cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now: () => new Date('2026-11-26T10:00:00Z'),
    print: (t) => printed.push(t), onInterrupt: () => () => {}, sleep: async () => {},
    runCheck: () => ({ exitCode: 0, timedOut: false, tail: '' }), uuid: () => RUN_ID,
  };
  if (answers) deps.askTyped = async () => (answers.length ? answers.shift() : '');
  return { ctx, deps, calls, printed, proj };
}

test('S7-7 the planning call asks for the host\'s own model (nesyModel, built-in acp:claude:sonnet), and the dry run shows the host and its T7 call', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  const sent = s.calls.find((c) => c.path === '/v1/team-plan');
  assert.equal(sent.body.model, 'sonnet', JSON.stringify(sent.body));
  assert.match(r.stdout, /Scarloop NeSy member \(always on the team, not one of the 6\)/);
  assert.match(r.stdout, /works out the split, orders the waves, checks each piece by reading it back, merges, and does screen steps; asks a language model only when facts cannot answer/);
  assert.match(r.stdout, /its model acp:claude:sonnet \(from: table\)/);
  assert.match(r.stdout, /model calls for this plan: 1 \(T7, the plan\), confirmed sonnet/);
  // the plan table still comes first
  assert.ok(r.stdout.startsWith('piece  agent  wave  writes  check'), r.stdout.slice(0, 80));
});

test('S7-8 a repair turn is a second T7 call; a harness that does not count says so, never a made-up number', async () => {
  const two = setup({ planBody: { v: 1, pieces: PIECES, waves: [['api', 'docs']], notes: [], fallback: false, toolRequests: 0, plannerTurns: 2, plannerModel: 'sonnet' } });
  const r2 = await teamCommand(['--dry', 'g'], two.deps, two.ctx);
  assert.match(r2.stdout, /model calls for this plan: 2 \(T7, the plan and one repair\), confirmed sonnet/);
  const old = setup({ planBody: { v: 1, pieces: PIECES, waves: [['api', 'docs']], notes: [], fallback: false, toolRequests: 0 } });
  const r0 = await teamCommand(['--dry', 'g'], old.deps, old.ctx);
  assert.match(r0.stdout, /model calls for this plan: not counted by this harness \(restart it: scarloop stop, then scarloop start\)/);
  const unconfirmed = setup({ planBody: { v: 1, pieces: PIECES, waves: [['api', 'docs']], notes: [], fallback: false, toolRequests: 0, plannerTurns: 1, plannerModel: null } });
  const ru = await teamCommand(['--dry', 'g'], unconfirmed.deps, unconfirmed.ctx);
  assert.match(ru.stdout, /model calls for this plan: 1 \(T7, the plan\), model not confirmed by the agent/);
});

// The person saved nesyModel acp:claude:opus (a personal row); Claude offers opus, so the server-sourced value passes checkNesyModel.
const OPUS_SETTINGS = Object.freeze({ status: 200, body: { fresh: true, source: 'server', savedAt: '2026-11-26T10:00:00.000Z', workspace: null,
  personal: { version: 1, body: { v: 1, nesyModel: 'acp:claude:opus' }, updatedAt: '2026-11-26T09:00:00.000Z' } } });

test('S7-9 a real run: every /v1/team-report the command posts has exactly one NeSy member, on the person\'s nesyModel', async () => {
  const s = setup({ answers: ['yes'], settings: OPUS_SETTINGS });
  const r = await teamCommand(['--serial', '--check', 'true', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.ok(r.code === TEAM_EXIT.OK || r.code === TEAM_EXIT.FAILED, r.stderr);
  const reports = s.calls.filter((c) => c.path === '/v1/team-report');
  assert.ok(reports.length >= 1, 'the run was reported');
  for (const p of reports) {
    const hosts = hostsOf(p.body.update.members);
    assert.equal(hosts.length, 1, JSON.stringify(p.body.update.members));
    assert.deepEqual(hosts[0], HOST('acp:claude:opus'));
    assert.doesNotThrow(() => parseTeamReport(p.body));
  }
  // and its T7 planning call went to that model, and the terminal said so
  assert.equal(s.calls.find((c) => c.path === '/v1/team-plan').body.model, 'opus');
  assert.match(s.printed.join(''), /its model acp:claude:opus \(from: personal\)/);
});

// ─── the harness route: the planner turn runs on the asked model and says how many turns it took ─────────

const GOOD = JSON.stringify({ v: 1, pieces: [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
] });
const WITH_COMMAND = JSON.stringify({ v: 1, pieces: [{ id: 'a', do: 'fix it', writes: ['src/a.js'], command: 'npm test' }] });

test('S7-10 POST /v1/team-plan {model}: the planner session switches to that model, and the answer counts the turns and names the confirmed model', async (t) => {
  const methods = join(mkdtempSync(join(tmpdir(), 'team-host-m-')), 'methods');
  const w = await world({ planner: { replySeq: GOOD, args: ['--claude-config', '--methods-file', methods] } });
  t.after(() => w.stop());
  await w.beat();
  const r = await w.req('POST', '/v1/team-plan', { cwd: w.project, goal: 'add an api route and its docs page', files: ['src/index.js'], model: 'sonnet' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.plannerTurns, 1);
  assert.equal(r.body.plannerModel, 'sonnet');
  const seen = existsSync(methods) ? readFileSync(methods, 'utf8') : '';
  assert.match(seen, /session\/set_config_option/, 'the planner session was switched to the asked model');
  assert.equal(w.agentCalls(), 1);
});

test('S7-11 POST /v1/team-plan: no model (an older CLI) keeps the agent\'s default; a repair turn counts 2; a bad or own model is refused before any agent starts', async (t) => {
  const w = await world({ planner: { replySeq: `${WITH_COMMAND}|${GOOD}`, args: ['--claude-config'] } });
  t.after(() => w.stop());
  await w.beat();
  const r = await w.req('POST', '/v1/team-plan', { cwd: w.project, goal: 'g', files: [] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.plannerTurns, 2, 'a repair turn is a second model call');
  assert.equal(r.body.plannerModel, null, 'no model asked, none confirmed');
  const before = w.agentCalls();
  for (const model of ['-x', '--model', 'acp:claude:sonnet', 'a b', 'x'.repeat(101), 42, 'deepseekv4.1-flash-1017']) {
    const bad = await w.req('POST', '/v1/team-plan', { cwd: w.project, goal: 'g', files: [], model });
    assert.equal(bad.status, 400, `${JSON.stringify(model)}: ${JSON.stringify(bad.body)}`);
    assert.equal(bad.body.code, 'BAD_REQUEST');
  }
  assert.equal(w.agentCalls(), before, 'no agent was started for a refused model');
});
