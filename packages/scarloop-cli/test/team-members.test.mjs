import './temp-root.mjs';
// `scarloop team --members family:model[:role],...` names the team.
//   - parse: family:model[:role], role edit by default, at most 6 members, the same pair twice allowed (each has an index)
//   - checkNamedMember (pure): installed, not at a limit, the model in the agent's OWN probed list (an absent, stale or
//     empty list refuses: B-C10), not one of Scarloop's own models, and member_capability@1 for its role
//   - team_member_assign@1 (deterministic): edit pieces to edit members, larger pieces first to the stronger model class;
//     the router's chooseModel is never used (claude:opus on a medium piece stays opus)
//   - stops before anything runs, with words: "a team needs at least one edit member", "member N (...) got no piece",
//     "member N (...) cannot run: ..."
//   - minPieces: the planner body, the harness's validation and the planner prompt
//   - retries under --members go only to another named edit member by {family, model}, else "not retried: no other named
//     member can take it" (B-C1: the serial engine, the parallel engine's own copy, and the command's repick)
//   - the reporter lists every named member by its index (I13: a member never vanishes, not even the same pair twice)
// agy is never called: its model list is the one R0 recorded (agy 1.5.24, evals/a65/r0/summary.json), given by a fake
// harness.
import test from 'node:test';
import { FRESH_SETTINGS } from './team-settings-fake.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultTeamGit, gitSnapshot, snapshotDiff } from '../src/team-git.mjs';
import { buildPlanPrompt } from '../src/team-plan-run.mjs';
import { checkPlan } from '../src/team-plan.mjs';
import { TEAM_EXIT, TEAM_USAGE, teamCommand } from '../src/team-command.mjs';
import { runTeam } from '../src/team-run.mjs';
import { runTeamParallel } from '../src/team-parallel.mjs';
import { createTeamReporter } from '../src/team-report.mjs';
import {
  MAX_MEMBERS, MEMBER_CAPABILITY_V1, assignMembers, checkNamedMember, memberCapability, namedRepick, parseMembers,
} from '../src/team-members.mjs';

// The contract's words, written out here (not read from the code they check).
const NO_EDIT_MEMBER = 'a team needs at least one edit member';
const NOT_RETRIED = 'not retried: no other named member can take it';
const AGY_CANNOT_EDIT = 'agy reads files by running commands, which Scarloop refuses outside builder mode; it cannot edit yet';
const NOTHING_RUN = 'nothing was run';

// agy 1.5.24's own list, as R0 recorded it (evals/a65/r0/summary.json offeredModels, 2026-12-07). No gemini-4-argon-*, no gpt-oss.
const AGY_1_5_24 = Object.freeze([
  'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
  'gemini-4-carbon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
  'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5-low', 'claude-opus-5-5-medium',
  'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
]);
// claude-agent-acp's model option values (acp-client.mjs, raw probe 2026-11-24), the one outside ACP_MODEL_ID left out
const CLAUDE_OFFERS = Object.freeze(['default', 'opus', 'sonnet', 'haiku']);
const OFFERED = { claude: CLAUDE_OFFERS, antigravity: AGY_1_5_24, opencode: ['deepseekv4.1-flash-1017', 'qwen3-coder'] };
const AGY = 'gemini-4-hydrogen-low'; // a real agy 1.5.24 id
const NOW = new Date('2026-12-08T10:00:00Z');
const now = () => NOW;
const probeOf = (family, offered = OFFERED[family], at = NOW) => ({ family, offered: offered === null ? null : [...offered], agentVersion: null, at: at.toISOString(), error: offered === null ? 'HTTP 500' : null });
const PROBES = { claude: probeOf('claude'), antigravity: probeOf('antigravity'), opencode: probeOf('opencode') };
const facts = (over = {}) => ({ probes: PROBES, notInstalled: [], limited: {}, now, ...over });
const member = (index, family, model, role = 'edit') => ({ index, family, model, role });
const members = (text) => { const r = parseMembers(text); assert.ok(r.ok, JSON.stringify(r)); return r.members; };
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout;
}
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

test('T11a-0 the inline agy list is the one R0 recorded (when the evals folder is in this checkout)', (t) => {
  const f = new URL('../../../evals/a65/r0/summary.json', import.meta.url);
  if (!existsSync(f)) { t.skip('evals/a65/r0 is not in this checkout'); return; }
  const r0 = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(r0.agyVersion, '1.5.24');
  assert.deepEqual([...AGY_1_5_24], r0.offeredModels);
});

// ─── parse ──────────────────────────────────────────────────────────────────────────────────────────

test('T11a-1 parse: family:model[:role], role edit by default, each member its index, the same pair twice allowed', () => {
  const r = parseMembers(`claude:opus, claude:sonnet,antigravity:${AGY}:review,claude:opus`);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.members, [
    { index: 0, family: 'claude', model: 'opus', role: 'edit' },
    { index: 1, family: 'claude', model: 'sonnet', role: 'edit' },
    { index: 2, family: 'antigravity', model: AGY, role: 'review' },
    { index: 3, family: 'claude', model: 'opus', role: 'edit' },
  ]);
  assert.equal(MAX_MEMBERS, 6);
  assert.ok(parseMembers('claude:opus:edit').ok);
  assert.ok(parseMembers(Array(6).fill('claude:sonnet').join(',')).ok);
});

test('T11a-2 parse refusals, each in words', () => {
  const bad = {
    [Array(7).fill('claude:sonnet').join(',')]: /at most 6/,
    'gpt:4o': /gpt is not an agent/,
    'claude:opus!': /not a model id/,
    'claude:opus:lead': /role must be edit or review/,
    'claude:opus,,claude:sonnet': /empty/,
    claude: /family:model/,
    'claude:opus:edit:x': /family:model/,
    '': /empty/,
  };
  for (const [text, re] of Object.entries(bad)) {
    const r = parseMembers(text);
    assert.equal(r.ok, false, text);
    assert.match(r.error, re, `${text}: ${r.error}`);
  }
});

test('T11a-3 the command: --members takes one list once; a bad list is usage and asks nothing of the planner', async () => {
  assert.match(TEAM_USAGE, /--members/);
  for (const args of [['--dry', '--members'], ['--dry', '--members', 'claude:opus', '--members', 'claude:sonnet', 'g'], ['--dry', '--members', 'gpt:4o', 'g']]) {
    const s = setup();
    const r = await teamCommand(args, s.deps, s.ctx);
    assert.equal(r.code, TEAM_EXIT.USAGE, args.join(' '));
    assert.equal(s.planBodies.length, 0, 'the planner was not asked');
  }
});

// ─── checkNamedMember and member_capability@1 ─────────────────────────────────────────────────────

test('T11a-4 checkNamedMember passes a member the agent offers, as named', () => {
  assert.deepEqual(checkNamedMember(member(0, 'claude', 'opus'), facts()).ok, true);
  assert.deepEqual(checkNamedMember(member(1, 'antigravity', AGY, 'review'), facts()).ok, true);
  // a limit that has passed is no limit
  assert.equal(checkNamedMember(member(0, 'claude', 'opus'), facts({ limited: { claude: '2026-12-08T09:00:00Z' } })).ok, true);
});

test('T11a-5 checkNamedMember refuses, each with its closed reason and words (B-C10: absent, stale or empty list never passes)', () => {
  const cases = [
    ['not installed', member(0, 'claude', 'opus'), facts({ notInstalled: ['claude'] }), 'not_installed', /not installed/],
    ['at a limit', member(0, 'claude', 'opus'), facts({ limited: { claude: '2026-12-08T11:00:00Z' } }), 'limited', /limit/],
    ['no probe at all', member(0, 'claude', 'opus'), facts({ probes: {} }), 'no_probe', /no model list/],
    ['the probe failed', member(0, 'claude', 'opus'), facts({ probes: { claude: probeOf('claude', null) } }), 'no_probe', /no model list/],
    ['a stale probe', member(0, 'claude', 'opus'), facts({ probes: { claude: probeOf('claude', CLAUDE_OFFERS, new Date('2026-12-08T09:49:00Z')) } }), 'stale_probe', /old/],
    ['an empty list', member(0, 'claude', 'opus'), facts({ probes: { claude: probeOf('claude', []) } }), 'empty_probe', /offers no models/],
    ['not in the agent\'s own list (the stale table id)', member(0, 'antigravity', 'gemini-4-argon-low', 'review'), facts(), 'not_offered', /does not offer gemini-4-argon-low/],
    ['Scarloop\'s own model', member(0, 'opencode', 'deepseekv4.1-flash-1017', 'review'), facts(), 'own_model', /Scarloop model/],
    ['agy as an edit member', member(0, 'antigravity', AGY), facts(), 'agy_reads_by_commands', new RegExp(AGY_CANNOT_EDIT.replace(/[()]/g, '\\$&'))],
    ['another agent as an edit member', member(0, 'opencode', 'qwen3-coder'), facts(), 'no_edit_proof', /cannot edit yet/],
  ];
  for (const [what, m, f, reason, re] of cases) {
    const r = checkNamedMember(m, f);
    assert.equal(r.ok, false, what);
    assert.equal(r.reason, reason, `${what}: ${JSON.stringify(r)}`);
    assert.match(r.text, re, `${what}: ${r.text}`);
  }
});

test('T11a-5c m1: a probe dated in the future is not fresh (clock skew over 60 s refuses; within 60 s passes)', () => {
  const at = (ms) => new Date(NOW.getTime() + ms);
  const r = checkNamedMember(member(0, 'claude', 'opus'), facts({ probes: { claude: probeOf('claude', CLAUDE_OFFERS, at(10 * 60_000)) } }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'stale_probe');
  assert.match(r.text, /future/);
  assert.equal(checkNamedMember(member(0, 'claude', 'opus'), facts({ probes: { claude: probeOf('claude', CLAUDE_OFFERS, at(61_000)) } })).ok, false, 'just over the skew');
  assert.equal(checkNamedMember(member(0, 'claude', 'opus'), facts({ probes: { claude: probeOf('claude', CLAUDE_OFFERS, at(30_000)) } })).ok, true, 'a little skew is fine');
});

test('T11a-5d m2: a limit mark that cannot be parsed counts as limited (refused, in words); no mark is no limit', () => {
  for (const bad of ['not a date', '', 'soon', 12345, {}]) {
    const r = checkNamedMember(member(0, 'claude', 'opus'), facts({ limited: { claude: bad } }));
    assert.equal(r.ok, false, `mark ${JSON.stringify(bad)}`);
    assert.equal(r.reason, 'limited');
    assert.match(r.text, /limit/);
    assert.match(r.text, /cannot be read|unreadable|not a date/);
  }
  assert.equal(checkNamedMember(member(0, 'claude', 'opus'), facts({ limited: { antigravity: 'garbage' } })).ok, true, 'another agent\'s mark is not this agent\'s');
  assert.equal(checkNamedMember(member(0, 'claude', 'opus'), facts({ limited: {} })).ok, true);
});

test('T11a-5b member_capability@1: review for any installed agent; edit for Claude (today\'s confined piece); agy and others cannot edit yet', () => {
  assert.deepEqual(MEMBER_CAPABILITY_V1.map((r) => r.id), ['c.review', 'c.claude_edit', 'c.agy_edit', 'c.other_edit']);
  assert.deepEqual(memberCapability({ family: 'antigravity', role: 'review' }), { allowed: true, reason: 'review_any_installed', text: '' });
  assert.equal(memberCapability({ family: 'claude', role: 'edit' }).reason, 'claude_confined');
  assert.equal(memberCapability({ family: 'claude', role: 'edit' }).allowed, true);
  const agy = memberCapability({ family: 'antigravity', role: 'edit' });
  assert.equal(agy.allowed, false);
  assert.match(agy.text, /Name it `antigravity:<model>:review` to have it review/);
  assert.equal(memberCapability({ family: 'opencode', role: 'edit' }).allowed, false);
});

// ─── team_member_assign@1 ─────────────────────────────────────────────────────────────────────────────

const P = (id, size, over = {}) => ({ id, do: 'do ' + id, writes: [`src/${id}.js`], size, after: [], ...over });

test('T11a-6 team_member_assign@1: larger pieces first to the stronger class; claude:opus on a medium piece stays opus', () => {
  const ms = members('claude:sonnet,claude:opus'); // listed weaker first: the order of the list does not decide strength
  const r = assignMembers([P('a', 'small'), P('b', 'large'), P('c', 'medium')], ms);
  assert.ok(r.ok, JSON.stringify(r));
  const pick = (id) => r.assigned.get(id);
  assert.deepEqual(pick('b'), { family: 'claude', model: 'opus', member: 1 });
  assert.deepEqual(pick('c'), { family: 'claude', model: 'sonnet', member: 0 });
  assert.deepEqual(pick('a'), { family: 'claude', model: 'opus', member: 1 });
  // The named model is the model, whatever the piece's size (the router would make a medium piece sonnet)
  const one = assignMembers([P('m', 'medium')], members('claude:opus'));
  assert.deepEqual(one.assigned.get('m'), { family: 'claude', model: 'opus', member: 0 });
  const nul = assignMembers([P('n', null)], members('claude:haiku'));
  assert.deepEqual(nul.assigned.get('n'), { family: 'claude', model: 'haiku', member: 0 });
  // deterministic
  assert.deepEqual([...assignMembers([P('a', 'small'), P('b', 'large'), P('c', 'medium')], ms).assigned], [...r.assigned]);
});

test('T11a-7 a member that got no piece stops the team, naming it (I13)', () => {
  const r = assignMembers([P('a', 'large')], members('claude:opus,claude:sonnet'));
  assert.equal(r.ok, false);
  assert.match(r.text, /member 2 \(claude:sonnet\) got no piece/);
  // A review member is given its piece by appendReviewPieces (after checkPlan), not by this assignment: it never stops
  // it
  const rv = assignMembers([P('a', 'large')], members(`claude:opus,antigravity:${AGY}:review`));
  assert.equal(rv.ok, true, JSON.stringify(rv));
  assert.deepEqual(rv.piecesOf.get(1), []);
});

test('T11a-8 a list with no edit member is refused', () => {
  const r = assignMembers([P('a', 'large')], members(`antigravity:${AGY}:review`));
  assert.equal(r.ok, false);
  assert.match(r.text, new RegExp(NO_EDIT_MEMBER));
});

// ─── retries under --members ──────────────────────────────────────────────────────────────────────────

test('T11a-9 namedRepick: only another named edit member, by {family, model}; else none (never an unnamed family, never agy)', async () => {
  const two = namedRepick(members('claude:opus,claude:sonnet'));
  assert.deepEqual(await two(P('a', 'large'), { exclude: ['claude'], excludePairs: [{ family: 'claude', model: 'opus' }] }), { family: 'claude', model: 'sonnet', member: 1 });
  assert.deepEqual(await two(P('a', 'large'), { exclude: ['claude'], excludePairs: [{ family: 'claude', model: 'sonnet' }] }), { family: 'claude', model: 'opus', member: 0 });
  assert.equal(await namedRepick(members('claude:opus'))(P('a', 'large'), { exclude: ['claude'], excludePairs: [{ family: 'claude', model: 'opus' }] }), null);
  assert.equal(await namedRepick(members('claude:opus,claude:opus'))(P('a', 'large'), { exclude: ['claude'], excludePairs: [{ family: 'claude', model: 'opus' }] }), null, 'the same pair is no retry');
  assert.equal(await namedRepick(members(`claude:opus,antigravity:${AGY}:review`))(P('a', 'large'), { exclude: ['claude'], excludePairs: [{ family: 'claude', model: 'opus' }] }), null, 'a review member is no retry target');
});

/** A temp git repo inside a temp home (the parallel engine's worktrees go under the home). */
function makeRepo() {
  const home = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-mem-')));
  const root = join(home, 'proj');
  mkdirSync(root);
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'README.md'), 'hi\n');
  git(root, ['add', '-A']);
  git(root, [...ID, 'commit', '-q', '-m', 'init']);
  return { home, root };
}
const read = (root, p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null);

/** Engine deps: the fake agent writes its piece's one file, "good" on sonnet and "bad" on opus; /v1/undo really puts it back. */
function engineWorld(home, { repick }) {
  const calls = []; const repicks = []; const lines = []; const saved = new Map(); let runs = 0;
  const runOne = async (plan) => {
    const id = /^do (\S+)/.exec(plan.prompt)?.[1] ?? '?';
    const file = /only these paths \(relative to this folder\): (\S+?)\. Do not change/.exec(plan.prompt)?.[1] ?? 'a.txt';
    calls.push({ id, agent: plan.agent, model: plan.model, folder: plan.folder });
    runs += 1;
    const run = 'r-' + runs;
    const abs = join(plan.folder, file);
    saved.set(run, { abs, before: existsSync(abs) ? readFileSync(abs) : null });
    writeFileSync(abs, plan.model === 'sonnet' ? 'good\n' : 'bad\n');
    plan.onEvent?.({ type: 'started', agent: plan.agent, model: plan.model });
    return { status: 200, code: null, started: [{ agent: plan.agent, model: plan.model }], text: '', interrupted: false,
      body: { agent: plan.agent, model: plan.model, stopReason: 'end_turn', restorePoint: { run, files: [file] }, unasked: [], permissions: { allowed: 1, refused: 0, refusedBy: {} } } };
  };
  const request = async (method, path, body) => {
    if (path !== '/v1/undo') return { status: 404, body: {} };
    const s = saved.get(body.run);
    if (s) { if (s.before === null) rmSync(s.abs, { force: true }); else writeFileSync(s.abs, s.before); }
    return { status: 200, body: { outcome: 'success', value: { run: body.run, restored: [], removed: [], skipped: [] } } };
  };
  const runCheck = (cmd, cwd) => { const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' }); return { exitCode: typeof r.status === 'number' ? r.status : 1, timedOut: false, tail: '' }; };
  const deps = {
    runOne, runCheck, request, snapshot: (f) => gitSnapshot(f), diff: snapshotDiff,
    repick: async (piece, opts) => { repicks.push(opts); return repick(piece, opts); },
    noRetryText: NOT_RETRIED,
    sleep: async () => {}, now, print: (t) => lines.push(t), badge: (n) => '[' + n + ']',
    homeDir: home, uuid: () => '1234abcd-aaaa-4bbb-8ccc-1234567890ab', git: defaultTeamGit,
    mergeRequest: async (b) => {
      for (const f of b.files) { mkdirSync(dirname(join(b.cwd, f.path)), { recursive: true }); writeFileSync(join(b.cwd, f.path), f.content); }
      return { status: 200, body: { key: b.key, merged: b.files.map((f) => f.path), failed: null, restored: false, skipped: [] } };
    },
  };
  return { deps, calls, repicks, lines };
}
// p1 (large) on claude:opus, member 0; any second piece on claude:sonnet, member 1 (team_member_assign@1's own answer)
const teamJob = (root, pieces, waves, checks) => {
  const ms = members('claude:opus,claude:sonnet');
  const assigned = new Map([['p1', { family: 'claude', model: 'opus', member: 0 }]]);
  if (pieces.length > 1) {
    const a = assignMembers(pieces, ms);
    assert.ok(a.ok, JSON.stringify(a));
    assert.deepEqual(a.assigned.get('p1'), assigned.get('p1'));
    for (const [k, v] of a.assigned) assigned.set(k, v);
  }
  return { job: { folder: root, goal: 'the goal', pieces, waves, assigned, checks, wholeCheck: 'true' }, ms };
};

test('T11a-10 B-C1 serial engine: claude:opus fails its check and is retried on claude:sonnet (same family, another model)', async () => {
  const { home, root } = makeRepo();
  const pieces = [P('p1', 'large', { writes: ['a.txt'] })];
  const { job, ms } = teamJob(root, pieces, [['p1']], { p1: 'grep -q good a.txt' });
  const w = engineWorld(home, { repick: namedRepick(ms) });
  const r = await runTeam(job, w.deps);
  assert.deepEqual(w.calls.map((c) => `${c.agent}:${c.model}`), ['claude:opus', 'claude:sonnet'], w.lines.join(''));
  assert.deepEqual(w.repicks[0].excludePairs, [{ family: 'claude', model: 'opus' }], 'the exclusion handed to repick is the {family, model} pair');
  const row = r.rows.find((x) => x.id === 'p1');
  assert.equal(row.status, 'passed');
  assert.equal(row.retried, true);
  assert.equal(row.model, 'sonnet');
  assert.equal(read(root, 'a.txt'), 'good\n');
  // none left: the row says so in the contract's words
  const w1 = engineWorld(home, { repick: namedRepick(members('claude:opus')) });
  const r1 = await runTeam({ ...job, folder: makeRepo().root }, w1.deps);
  assert.equal(w1.calls.length, 1);
  assert.match(r1.rows[0].why, new RegExp(NOT_RETRIED));
});

test('T11a-11 B-C1 parallel engine (its own copy): claude:opus fails in its worktree and is retried on claude:sonnet', async () => {
  const { home, root } = makeRepo();
  const pieces = [P('p1', 'large', { writes: ['a.txt'] }), P('p2', 'medium', { writes: ['b.txt'] })];
  const { job, ms } = teamJob(root, pieces, [['p1', 'p2']], { p1: 'grep -q good a.txt', p2: 'true' });
  const w = engineWorld(home, { repick: namedRepick(ms) });
  const r = await runTeamParallel(job, w.deps);
  assert.equal(r.fallback, undefined, JSON.stringify(r));
  const p1 = w.calls.filter((c) => c.id === 'p1');
  assert.deepEqual(p1.map((c) => `${c.agent}:${c.model}`), ['claude:opus', 'claude:sonnet']);
  const row = r.rows.find((x) => x.id === 'p1');
  assert.equal(row.retried, true);
  assert.equal(row.status, 'passed');
  assert.equal(row.merged, true);
  assert.equal(read(root, 'a.txt'), 'good\n');
});

// ─── the command ─────────────────────────────────────────────────────────────────────────────────

const PIECES2 = [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'medium', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: 'small', after: [] },
];

/**
 * `scarloop team` against a fake harness. plan: the pieces the planner answers (or a function of the body). offered: each
 * agent's list. write(body, pieceId): what the fake agent writes. Every planner body, probe, stream and report post is kept.
 */
function setup({ pieces = PIECES2, waves = [pieces.map((p) => p.id)], offered = OFFERED, installed = ['claude', 'antigravity', 'opencode'], write = null, answers = null } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-mem-cmd-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  git(proj, ['init', '-q']);
  git(proj, ['add', '.']);
  git(proj, [...ID, 'commit', '-q', '-m', 'init']);
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'team-mem-home-'));
  const planBodies = []; const probes = []; const streams = []; const reports = []; const printed = []; const written = new Map();
  let n = 0;
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, body) => {
      if (path === '/v1/team-settings') return FRESH_SETTINGS;
      if (method === 'POST' && path === '/v1/team-plan') { planBodies.push(body); return { status: 200, body: { v: 1, pieces, waves, notes: [], fallback: false, toolRequests: 0 } }; }
      if (method === 'POST' && path === '/v1/acp-models') { probes.push(body.agent); return { status: 200, body: { agent: body.agent, offered: offered[body.agent] ?? [], current: null } }; }
      if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: ['claude', 'antigravity', 'opencode'].map((name) => ({ name, installed: installed.includes(name) })) } };
      if (method === 'POST' && path === '/v1/undo') { for (const f of written.get(body.run) ?? []) rmSync(f, { force: true }); return { status: 200, body: { value: { skipped: [] } } }; }
      if (method === 'POST' && path === '/v1/team-report') { reports.push(JSON.parse(JSON.stringify(body))); return { status: 200, body: { queued: true, notSent: 0, finalSent: true } }; }
      return { status: 404, body: { error: 'not found' } };
    },
    harnessStream: async (_s, path, body, onEvent) => {
      const id = pieces.find((p) => body.prompt.startsWith(p.do))?.id ?? '?';
      n += 1;
      streams.push({ id, agent: body.agent, model: body.model ?? null });
      onEvent({ type: 'run', cancelToken: `tok-${n}` });
      onEvent({ type: 'started', agent: body.agent, model: body.model ?? null });
      const rp = `rp-${n}`;
      for (const [p, text] of (write ?? ((_b, pid) => [[`${pid}.out`, 'x\n']]))(body, id)) {
        mkdirSync(dirname(join(body.cwd, p)), { recursive: true });
        writeFileSync(join(body.cwd, p), text);
        written.set(rp, [...(written.get(rp) ?? []), join(body.cwd, p)]);
      }
      return { status: 200, body: { agent: body.agent, model: body.model ?? null, stopReason: 'end_turn', restorePoint: { run: rp }, unasked: [], permissions: { allowed: 0, refused: 0, refusedBy: {} } } };
    },
  };
  const deps = {
    cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now,
    print: (t) => printed.push(t), onInterrupt: () => () => {}, sleep: async () => {},
    askTyped: async () => (answers && answers.length ? answers.shift() : 'yes'),
    runCheck: (cmd, cwd) => { const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' }); return { exitCode: typeof r.status === 'number' ? r.status : 1, timedOut: false, tail: '' }; },
  };
  return { ctx, deps, planBodies, probes, streams, reports, printed, proj, shown: () => printed.join('') };
}

test('T11a-12 --dry --members claude:opus,claude:sonnet prints the assignment table: each piece on its named model, minPieces sent', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', '--members', 'claude:opus,claude:sonnet', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  assert.match(r.stdout, /^api .*claude opus .*wave 1/m, r.stdout); // the medium piece stays opus (the router would pick sonnet)
  assert.match(r.stdout, /^docs .*claude sonnet .*wave 1/m, r.stdout);
  assert.match(r.stdout, /^ {2}1 claude:opus +edit .*pieces: api$/m, r.stdout);
  assert.match(r.stdout, /^ {2}2 claude:sonnet +edit .*pieces: docs$/m, r.stdout);
  assert.match(r.stdout, /pieces run at most 3 at once \(waves\)/);
  assert.match(r.stdout, /nothing was run \(a dry run\)/);
  assert.equal(s.planBodies.length, 1);
  assert.equal(s.planBodies[0].minPieces, 2, 'the planner is asked for at least one piece per edit member');
  assert.deepEqual(s.probes, ['claude'], 'only the named agents are probed: the router\'s own list is not used');
});

test('T11a-13 --members with agy as an edit member stops before the planner, in words (the --dry of the brief)', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', '--members', `claude:opus,claude:sonnet,antigravity:${AGY}`, 'the goal'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, new RegExp(`member 3 \\(antigravity:${AGY}\\) cannot run: ${AGY_CANNOT_EDIT}`), r.stderr);
  assert.match(r.stderr, new RegExp(NOTHING_RUN));
  assert.equal(s.planBodies.length, 0, 'stopped before the planner');
  assert.equal(s.streams.length, 0);
});

test('T11a-14 a review member parses and is checked; with the gate closed by a dep (it is open since S5b-2b) the team stops before the planner, in words', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', '--members', `claude:opus,claude:sonnet,antigravity:${AGY}:review`, 'the goal'], { ...s.deps, reviewFenced: false }, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, new RegExp(`member 3 \\(antigravity:${AGY}:review\\) cannot run: review pieces are not fenced yet; they open in the next slice; nothing was run`), r.stderr);
  assert.equal(s.planBodies.length, 0, 'nothing was asked of the planner');
  assert.ok(s.probes.includes('antigravity'), 'the review member was checked against agy\'s own list first');
});

test('T11a-15 a member that got no piece stops before anything runs (I13)', async () => {
  const s = setup({ pieces: [PIECES2[0]] });
  const r = await teamCommand(['--members', 'claude:opus,claude:sonnet', '--check', 'true', 'the goal'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, /member 2 \(claude:sonnet\) got no piece/, r.stderr);
  assert.match(r.stderr, new RegExp(NOTHING_RUN));
  assert.equal(s.streams.length, 0, 'no agent ran');
});

test('T11a-16 a review-only list stops before anything runs: no planner, no probe, no agent', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', '--members', `antigravity:${AGY}:review`, 'the goal'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.match(r.stderr, new RegExp(NO_EDIT_MEMBER), r.stderr);
  assert.equal(s.planBodies.length, 0);
  assert.equal(s.probes.length, 0);
});

test('T11a-17 the agent\'s own list decides (B-C10, I27): an empty list, a model it does not offer, Scarloop\'s own model', async () => {
  const empty = setup({ offered: { ...OFFERED, claude: [] } });
  const r1 = await teamCommand(['--dry', '--members', 'claude:opus,claude:sonnet', 'g'], empty.deps, empty.ctx);
  assert.equal(r1.code, TEAM_EXIT.FAILED);
  assert.match(r1.stderr, /member 1 \(claude:opus\) cannot run: claude offers no models/, r1.stderr);
  const stale = setup();
  const r2 = await teamCommand(['--dry', '--members', 'claude:opus,antigravity:gemini-4-argon-low:review', 'g'], stale.deps, stale.ctx);
  assert.equal(r2.code, TEAM_EXIT.FAILED);
  assert.match(r2.stderr, /member 2 \(antigravity:gemini-4-argon-low:review\) cannot run: antigravity does not offer gemini-4-argon-low/, r2.stderr);
  const own = setup();
  const r3 = await teamCommand(['--dry', '--members', 'claude:opus,opencode:deepseekv4.1-flash-1017:review', 'g'], own.deps, own.ctx);
  assert.equal(r3.code, TEAM_EXIT.FAILED);
  assert.match(r3.stderr, /member 2 \(opencode:deepseekv4\.1-flash-1017:review\) cannot run: .*Scarloop model/, r3.stderr);
  for (const s of [empty, stale, own]) assert.equal(s.planBodies.length, 0, 'every check is before the planner');
});

test('T11a-18 a retry under --members goes to the other named member, never to agy (the brief\'s done-when); opus stays opus', async () => {
  // api (medium) is opus's, docs (small) sonnet's; opus writes a bad api, so its check fails and it is retried
  const write = (body, id) => (id === 'api' ? [['src/api.js', body.model === 'opus' ? 'bad\n' : 'good\n']] : [['docs/api.md', 'docs\n']]);
  const s = setup({ write, answers: ['grep -q good src/api.js', 'grep -q docs docs/api.md', '', 'yes'] });
  const r = await teamCommand(['--serial', '--members', 'claude:opus,claude:sonnet', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.deepEqual(s.streams.map((x) => `${x.id}:${x.agent}:${x.model}`), ['api:claude:opus', 'api:claude:sonnet', 'docs:claude:sonnet']);
  assert.ok(!s.streams.some((x) => x.agent !== 'claude'), 'no unnamed family ran');
  assert.match(s.shown(), /api: one retry on .*claude \(sonnet\)/, s.shown());
  assert.match(r.stdout, /^api .* passed \(retried\)/m, r.stdout);
  assert.match(r.stdout, /^docs .* passed/m, r.stdout);
});

test('T11a-19 one named member: a failed check is not retried anywhere, and the row says why (never an unnamed family)', async () => {
  const write = () => [['src/api.js', 'bad\n']];
  const s = setup({ pieces: [PIECES2[0]], write, answers: ['grep -q good src/api.js', '', 'yes'] });
  const r = await teamCommand(['--members', 'claude:opus', 'add the api route'], s.deps, s.ctx);
  assert.deepEqual(s.streams.map((x) => `${x.agent}:${x.model}`), ['claude:opus']);
  assert.match(r.stdout, new RegExp(NOT_RETRIED), r.stdout);
  assert.equal(r.code, TEAM_EXIT.FAILED);
});

test('T11a-20 without --members nothing changes: no minPieces in the planner body, the router picks as before', async () => {
  const s = setup();
  const r = await teamCommand(['--dry', 'add an api route and its docs page'], s.deps, s.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr);
  // `model` is the NeSy member's own model for its T7 planning call (built-in acp:claude:sonnet), with or without
  // --members
  assert.deepEqual(Object.keys(s.planBodies[0]).sort(), ['cwd', 'files', 'goal', 'model']);
  assert.doesNotMatch(r.stdout, /members \(named/);
  assert.deepEqual([...s.probes].sort(), ['antigravity', 'claude'], 'the person\'s list (default claude, antigravity) is probed as before');
});

// ─── minPieces ────────────────────────────────────────────────────────────────────────────────────

test('T11a-21 the planner prompt asks for at least minPieces; without it the prompt is unchanged', () => {
  const plain = buildPlanPrompt({ goal: 'g', files: [] });
  assert.match(plain, /Split the goal into 1 to 6 pieces\./);
  const three = buildPlanPrompt({ goal: 'g', files: [], minPieces: 3 });
  assert.match(three, /Split the goal into 3 to 6 pieces/);
  assert.match(three, /at least 3/);
  assert.doesNotMatch(three, /1 to 6 pieces/);
  assert.equal(buildPlanPrompt({ goal: 'g', files: [], minPieces: 1 }), plain);
});

test('T11a-22 checkPlan with minPieces refuses a plan with fewer pieces, in words the planner can act on', () => {
  const folder = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-mem-plan-')));
  const plan = { v: 1, pieces: [P('a', 'small')] };
  assert.equal(checkPlan(plan, { folder }).ok, true, 'no minPieces: as before');
  const r = checkPlan(plan, { folder, minPieces: 2 });
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /the plan has 1 piece; this team needs at least 2/);
  assert.equal(checkPlan({ v: 1, pieces: [P('a', 'small'), P('b', 'small')] }, { folder, minPieces: 2 }).ok, true);
  assert.equal(checkPlan(plan, { folder, minPieces: 7 }).ok, false, 'over MAX_PIECES is refused');
});

test('T11a-23 the harness route: minPieces is validated, reaches the planner prompt, and a short plan gets a repair turn', async (t) => {
  const { world } = await import('./job-helpers.mjs');
  const ONE = JSON.stringify({ v: 1, pieces: [{ id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] }] });
  const TWO = JSON.stringify({ v: 1, pieces: [
    { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
    { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
  ] });
  const w = await world({ planner: { replySeq: ONE + '|' + TWO } });
  t.after(() => w.stop());
  await w.beat();
  for (const bad of [0, 7, '2', 1.5]) {
    const r = await w.req('POST', '/v1/team-plan', { cwd: w.project, goal: 'add an api route and its docs page', files: [], minPieces: bad });
    assert.equal(r.status, 400, `minPieces ${JSON.stringify(bad)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'BAD_REQUEST');
    assert.match(r.body.error, /minPieces/);
  }
  assert.equal(w.agentCalls(), 0, 'a bad minPieces never starts the planner');
  const r = await w.req('POST', '/v1/team-plan', { cwd: w.project, goal: 'add an api route and its docs page', files: [], minPieces: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fallback, false);
  assert.deepEqual(r.body.pieces.map((p) => p.id), ['api', 'docs']);
  assert.equal(w.agentCalls(), 2, 'the one-piece answer got a repair turn');
  const prompts = w.prompts().map((p) => p.text);
  assert.match(prompts[0], /Split the goal into 2 to 6 pieces/);
  assert.match(prompts[1], /this team needs at least 2/);
});

// ─── the reporter: every named member, by its index (I13) ─────────────────────────────────────────

test('T11a-24 the reporter lists every named member by index: the same pair twice is two members, and a retry moves the piece', async () => {
  const ms = members('claude:opus,claude:opus');
  const pieces = [P('a', 'large'), P('b', 'large')];
  const a = assignMembers(pieces, ms);
  assert.ok(a.ok);
  const posts = [];
  const rep = createTeamReporter({
    runId: 'r', job: { folder: '/x', goal: 'g', pieces, waves: [['a', 'b']], assigned: a.assigned, checks: {}, wholeCheck: null },
    members: ms, print: () => {}, now: () => 0, post: async (body) => { posts.push(JSON.parse(JSON.stringify(body))); return { status: 200, body: { queued: true, notSent: 0, finalSent: true } }; },
  });
  rep.start('serial');
  await delay(5);
  // The NeSy member (index 6) is on the board too, besides the named ones
  assert.equal(posts.at(-1).update.members.filter((m) => m.role === 'host').length, 1);
  const first = posts.at(-1).update.members.filter((m) => m.role !== 'host');
  assert.equal(first.length, 2, JSON.stringify(first));
  assert.deepEqual(first.map((m) => [m.index, m.family, m.askedModel, m.role, m.pieces]), [[0, 'claude', 'opus', 'edit', ['a']], [1, 'claude', 'opus', 'edit', ['b']]]);
  // a retry of b on member 0: b moves under member 0, member 1 stays on the board with no piece
  rep.onPiece('b', { attempt: 2, family: 'claude', model: 'opus', member: 0 });
  const lines = await rep.finish({ state: 'partly', rows: [], passed: 0 });
  assert.deepEqual(lines, []);
  const last = posts.at(-1).update.members.filter((m) => m.role !== 'host');
  assert.deepEqual(last.map((m) => [m.index, m.pieces]), [[0, ['a', 'b']], [1, []]]);
});
