import './temp-root.mjs';
// POST /v1/team-plan on a real harness, with the scripted fake planner (test/fixtures/fake-acp-agent.mjs) as the
// `claude` agent. Evidence comes from the fixture's own files (count, prompts, meta, env, events) and the signed
// chain, never the route's own counters.
//
// Sabotage (each must turn the named test red; revert after):
//   drop the ROUTES entry -> every test (404)
//   drop teamPlannerLive from the check -> T7 (the second plan / the acp run are not refused)
//   drop the acpLive increment -> masked: every route that counts in acpLive is a 'refuse' route, so the
//                          planner check refuses it first. No test here shows it alone: break it together with
//                          and run T7 with maxAcpRuns 1 by hand: the acp run then answers 200, not 409 AGENTS_BUSY.
//   skip the scan -> T5
//   ignore the tool request -> T4 (no fallback, no signed refusal)
//   ignore parsePlanReply's verdict -> T2 (no fallback)
//   skip checkPlan on the reply -> T3b (a .git write is accepted)
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAKE, world, waitFor } from './job-helpers.mjs';
import { ROUTES } from '../src/harness.mjs';

const PLAN = '/v1/team-plan';
const GOOD = JSON.stringify({ v: 1, pieces: [
  { id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] },
  { id: 'docs', do: 'write the docs page', writes: ['docs/api.md'], size: null, after: [] },
] });
const WITH_COMMAND = JSON.stringify({ v: 1, pieces: [{ id: 'a', do: 'fix it', writes: ['src/a.js'], command: 'npm test' }] });
const INTO_GIT = JSON.stringify({ v: 1, pieces: [{ id: 'a', do: 'change the hooks', writes: ['.git/hooks/pre-commit'], size: null, after: [] }] });
const FILES = ['notes/a.md', 'notes/b.md', 'src/index.js'];
const GOAL = 'add an api route and its docs page';

const plan = (w, body) => w.req('POST', PLAN, body);
const goodBody = (w, over = {}) => ({ cwd: w.project, goal: GOAL, files: FILES, ...over });
/** Every file under `dir` with its bytes, so "nothing changed" is a comparison, not a hope. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p); else out[p] = readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}
const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null);

async function teamWorld(opts = {}) {
  const w = await world(opts);
  await w.beat();
  return w;
}

test('T0 the route is listed, refused while a planner is open', () => {
  const r = ROUTES.find((x) => x.method === 'POST' && x.path === PLAN);
  assert.ok(r, 'POST /v1/team-plan is in ROUTES');
  assert.equal(r.planner, 'refuse');
  assert.equal(r.route, 'team-plan');
});

test('T1 a good reply: 200, two pieces in one wave; the planner got the goal and the names only, no tools, an empty folder, a stripped env', async (t) => {
  const w = await teamWorld({ planner: { replySeq: GOOD }, env: { SCARLOOP_SECRET_FOR_TEST: 'must-not-reach-the-planner', SARVAM_API_KEY: 'sk-must-not-reach-the-planner' } });
  t.after(() => w.stop());
  const before = snapshot(w.project);
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.v, 1);
  assert.equal(r.body.fallback, false);
  assert.equal(r.body.toolRequests, 0);
  assert.deepEqual(r.body.pieces.map((p) => p.id), ['api', 'docs']);
  assert.equal(r.body.waves.length, 1, JSON.stringify(r.body.waves));
  assert.deepEqual([...r.body.waves[0]].sort(), ['api', 'docs']);
  assert.ok(Array.isArray(r.body.notes));
  assert.equal(w.agentCalls(), 1, 'one planner turn');
  const prompt = w.prompts()[0].text;
  assert.ok(prompt.includes(GOAL), 'the goal is in the prompt');
  for (const f of FILES) assert.ok(prompt.includes(f), f + ' is in the prompt');
  assert.ok(!prompt.includes('.env'), 'no .env name in the prompt');
  assert.ok(!prompt.includes('Alpha note'), 'names only: no file contents');
  assert.match(prompt, /NEVER write a command/);
  // PLANNER_META: no tools at all.
  const meta = readJson(w.af.meta);
  assert.deepEqual(meta?.claudeCode?.options?.tools, [], JSON.stringify(meta));
  // An empty scratch folder, never the project.
  const opened = w.events().find((e) => e.ev === 'session/new');
  assert.ok(opened, 'session/new was recorded');
  assert.notEqual(opened.cwd, w.project);
  assert.deepEqual(opened.entries, [], 'the planner folder is empty');
  // The stripped environment.
  const env = readJson(w.af.env) ?? {};
  assert.equal(env.SCARLOOP_SECRET_FOR_TEST, undefined);
  assert.equal(env.SARVAM_API_KEY, undefined);
  for (const k of Object.keys(env)) assert.ok(!k.startsWith('SCARLOOP_'), k);
  assert.deepEqual(snapshot(w.project), before, 'the project is unchanged');
});

test('T2 a reply with a command, twice: the goal becomes one piece, the reason says why, two planner turns', async (t) => {
  const w = await teamWorld({ planner: { replySeq: WITH_COMMAND + '|' + WITH_COMMAND } });
  t.after(() => w.stop());
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fallback, true);
  assert.equal(r.body.pieces.length, 1);
  assert.equal(r.body.pieces[0].id, 'p1');
  assert.deepEqual(r.body.pieces[0].writes, ['.']);
  assert.match(r.body.reason, /command/i);
  assert.equal(w.agentCalls(), 2, 'exactly one repair turn');
  assert.match(w.prompts()[1].text, /previous answer was not accepted/);
});

test('T3 bad then good: the repair turn is used, no fallback', async (t) => {
  const w = await teamWorld({ planner: { replySeq: 'not json at all' + '|' + GOOD } });
  t.after(() => w.stop());
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fallback, false);
  assert.equal(r.body.reason, undefined);
  assert.deepEqual(r.body.pieces.map((p) => p.id), ['api', 'docs']);
  assert.equal(w.agentCalls(), 2);
});

test('T3b a plan that writes into .git is refused by the check, then falls back', async (t) => {
  const w = await teamWorld({ planner: { replySeq: INTO_GIT } });
  t.after(() => w.stop());
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fallback, true);
  assert.match(r.body.reason, /\.git/);
  assert.equal(w.agentCalls(), 2);
});

test('T4 a planner that makes a tool request: refused and signed each time, the plan falls back, nothing in the folder changes', async (t) => {
  const w = await teamWorld({ planner: { replySeq: GOOD, args: ['--toolcall'] } });
  t.after(() => w.stop());
  const before = snapshot(w.project);
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fallback, true, 'a tool request is a bad reply, even with a good plan after it');
  assert.equal(r.body.toolRequests, 2);
  assert.match(r.body.reason, /tool/);
  assert.equal(w.agentCalls(), 2);
  const refused = w.chainOf('local.team.plan.tool');
  assert.equal(refused.length, 2, 'one signed refusal per tool request');
  for (const l of refused) { assert.equal(l.state, 'DENIED'); assert.equal(l.decision, 'deny'); assert.match(String(l.reason), /ACP_TOOL_USED/); }
  assert.deepEqual(snapshot(w.project), before, 'the project is unchanged');
});

/** A secret shape the real outbound scan flags (checked against the scan itself, so the test cannot pass on a string it lets through). */
async function flaggedSecret() {
  const rt = await import('../dist/runtime.mjs');
  const candidates = [
    'AKIA' + 'QX7Z4MPLW2RT9KDB',
    'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    'sk-ant-api03-' + 'Zx9'.repeat(30),
    'xoxb-' + '123456789012-123456789012-' + 'aB3dE6gH9jK2mN5pQ8sT1vW4',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA' + 'q'.repeat(64) + '\n-----END RSA PRIVATE KEY-----',
  ];
  for (const c of candidates) if (!rt.scanOutboundBody('deploy with ' + c).ok) return c;
  return null;
}

test('T5 a goal that holds a secret: 400 OUTBOUND_SECRET, signed, the planner never starts, the secret is not echoed', async (t) => {
  const secret = await flaggedSecret();
  assert.ok(secret, 'one of the candidate secrets is flagged by the outbound scan');
  const w = await teamWorld({ planner: { replySeq: GOOD } });
  t.after(() => w.stop());
  const r = await plan(w, goodBody(w, { goal: 'deploy with ' + secret }));
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'OUTBOUND_SECRET');
  assert.match(r.body.error, /secret/);
  assert.match(r.body.error, /nothing was sent/);
  assert.ok(!JSON.stringify(r.body).includes(secret), 'the secret is never echoed');
  assert.equal(w.agentCalls(), 0, 'the planner was never called');
  const refused = w.chainOf('local.team.plan');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].state, 'DENIED');
  assert.ok(!JSON.stringify(refused[0]).includes(secret));
  // The same for a file NAME that holds one.
  const r2 = await plan(w, goodBody(w, { files: ['notes/a.md', 'keys/' + secret] }));
  assert.equal(r2.status, 400, JSON.stringify(r2.body));
  assert.equal(r2.body.code, 'OUTBOUND_SECRET');
  assert.equal(w.agentCalls(), 0);
});

test('T6 the agent cap: with one outside agent held open and maxAcpRuns 1, team-plan answers 409 AGENTS_BUSY', async (t) => {
  // The held one: a second outside agent whose model probe (POST /v1/acp-models, counted in the cap) never gets its session.
  const methods = join(mkdtempSync(join(tmpdir(), 'team-held-')), 'methods.jsonl');
  const w = await teamWorld({ planner: { replySeq: GOOD }, deps: { maxAcpRuns: 1, acpProbeTimeoutMs: 3000 },
    agents: { opencode: { command: process.execPath, args: [FAKE, '--hold-session-new', '--methods-file', methods], label: 'held agent' } } });
  t.after(() => w.stop());
  const held = w.req('POST', '/v1/acp-models', { agent: 'opencode', cwd: w.project });
  await waitFor(() => existsSync(methods) && readFileSync(methods, 'utf8').includes('session/new'), { what: 'the held agent to be asked for its session' });
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'AGENTS_BUSY');
  assert.equal(w.agentCalls(), 0);
  const done = await held;
  assert.equal(done.status, 502, 'the held probe ends on its timer: ' + JSON.stringify(done.body));
  // Once the run is over, the cap is free again.
  const again = await plan(w, goodBody(w));
  assert.equal(again.status, 200, JSON.stringify(again.body));
});

test('T7 while a plan is being made: a second team-plan and an acp run answer 409 PLANNER_OPEN; health still answers', async (t) => {
  const w = await teamWorld({ planner: { replySeq: GOOD, args: ['--delay-ms', '1500'] } });
  t.after(() => w.stop());
  const first = plan(w, goodBody(w));
  await w.plannerOpen();
  const second = await plan(w, goodBody(w));
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, 'PLANNER_OPEN');
  const run = await w.req('POST', '/v1/acp-runs', { agent: 'claude', prompt: '[]', cwd: w.project, mode: 'auto' });
  assert.equal(run.status, 409, JSON.stringify(run.body));
  assert.equal(run.body.code, 'PLANNER_OPEN');
  const health = await w.req('GET', '/v1/health');
  assert.equal(health.status, 200);
  const r = await first;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.agentCalls(), 1, 'the refused second plan never reached the planner');
  // After the turn, both counters are back: a new plan is answered.
  const after = await plan(w, goodBody(w));
  assert.equal(after.status, 200, JSON.stringify(after.body));
});

test('T8 bad bodies: 401 files, no goal, a cwd outside the home folder: 400 each, the planner never starts', async (t) => {
  const w = await teamWorld({ planner: { replySeq: GOOD } });
  t.after(() => w.stop());
  const many = Array.from({ length: 401 }, (_, i) => 'f' + i + '.txt');
  const r1 = await plan(w, goodBody(w, { files: many }));
  assert.equal(r1.status, 400, JSON.stringify(r1.body));
  assert.equal(r1.body.code, 'BAD_REQUEST');
  const r2 = await plan(w, { cwd: w.project, files: FILES });
  assert.equal(r2.status, 400);
  const r2b = await plan(w, goodBody(w, { goal: '   ' }));
  assert.equal(r2b.status, 400);
  const r2c = await plan(w, goodBody(w, { goal: 'x'.repeat(20_001) }));
  assert.equal(r2c.status, 400);
  const r3 = await plan(w, goodBody(w, { cwd: realpathSync(tmpdir()) }));
  assert.equal(r3.status, 400);
  assert.match(r3.body.error, /home folder/);
  const r4 = await plan(w, goodBody(w, { files: ['x'.repeat(501)] }));
  assert.equal(r4.status, 400);
  const r5 = await plan(w, goodBody(w, { files: [1, 2] }));
  assert.equal(r5.status, 400);
  assert.equal(w.agentCalls(), 0);
});

test('T9 Claude not installed: 412 NOT_INSTALLED with the plain text', async (t) => {
  const w = await teamWorld({ agents: { claude: { command: 'scarloop-no-such-claude-agent-a40', args: [], label: 'Claude Code' } } });
  t.after(() => w.stop());
  const r = await plan(w, goodBody(w));
  assert.equal(r.status, 412, JSON.stringify(r.body));
  assert.equal(r.body.code, 'NOT_INSTALLED');
  assert.equal(r.body.error, 'team mode needs Claude Code (claude) on this computer; it was not found on PATH');
});
