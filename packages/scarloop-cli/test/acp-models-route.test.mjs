// t.harness.models_route (design 3.10.1 (j) change 4): POST /v1/acp-models with {agent, cwd} opens a session with the
// outside agent, reads the model ids it offers, closes the session and ends the agent process, and sends NO prompt. It
// is a `refuse` route, runs the same sign-in, folder and cap checks as a run, counts toward the agent cap (acpLive
// raised before the start, lowered in a finally) and has a time limit (deps.acpProbeTimeoutMs, default 30 s; the tests
// inject a small one). Scripted fake agent only: no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeAgent, setupHarness } from './acp-codes-helpers.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const MODELS = ['gem-a-low', 'gem-a-high', 'gem-b-medium'];
const files = () => {
  const dir = mkdtempSync(join(tmpdir(), 'qprobe-'));
  return { methods: join(dir, 'methods.jsonl'), pid: join(dir, 'pid') };
};
const lines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } };
const probe = (c, body, ms = 20_000) => harnessRequest(c.h.socketPath, 'POST', '/v1/acp-models', { cwd: c.proj, ...body }, ms);

test('t.harness.models_route: returns {agent, offered, current, agentInfo, probedAt}; no session/prompt reached the agent; the agent process has exited', async (t) => {
  const f = files();
  const c = await setupHarness({ agents: { mdl: fakeAgent(['--models', MODELS.join(','), '--methods-file', f.methods, '--pid-file', f.pid]) } });
  t.after(() => c.h.stop());
  const r = await probe(c, { agent: 'mdl' });
  // Read the process state at the moment the answer arrived, before anything else.
  const pid = Number(readFileSync(f.pid, 'utf8'));
  const stillAlive = alive(pid);
  t.after(() => kill(pid));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.agent, 'mdl');
  assert.deepEqual(r.body.offered, MODELS, 'the agent\'s own ids, in order');
  assert.equal(r.body.current, 'gem-a-low', 'the agent\'s current model (its first)');
  assert.deepEqual(r.body.agentInfo, { name: 'fake-acp', version: '1' });
  assert.equal(typeof r.body.probedAt, 'string');
  assert.match(r.body.probedAt, /(Z|[+-]\d\d:\d\d)$/, 'ISO text with a zone');
  assert.equal(Date.parse(r.body.probedAt), 1_000_000, 'probedAt comes from the injected now()');
  // The spy: the methods the fake agent received.
  const methods = lines(f.methods).filter((l) => l.ev === 'method').map((l) => l.method);
  assert.ok(methods.includes('session/new'), 'the spy saw the session open: ' + JSON.stringify(methods));
  assert.equal(methods.includes('session/prompt'), false, 'no prompt was sent: ' + JSON.stringify(methods));
  assert.equal(stillAlive, false, 'the agent process had exited when the answer arrived');
});

test('t.harness.models_route: a stale sign-in gives 409 SIGNIN_STALE (S2c r2: the route sends one on-demand heartbeat first, so the cloud keeps failing (503) here; the error is the not-fresh words)', async (t) => {
  const c = await setupHarness({ agents: { mdl: fakeAgent(['--models', MODELS.join(',')]) } });
  t.after(() => c.h.stop());
  c.cloud.beat = 503; // the route's one on-demand heartbeat cannot make the sign-in fresh
  c.tick(91_000);
  const r = await probe(c, { agent: 'mdl' });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'SIGNIN_STALE');
  assert.match(r.body.error, /not fresh/);
  assert.equal(r.body.error, STALE_WORDS);
});

test('t.harness.models_route: a folder projectDirOf refuses gives 400 BAD_REQUEST, as does an unknown agent', async (t) => {
  const c = await setupHarness({ agents: { mdl: fakeAgent(['--models', MODELS.join(',')]) } });
  t.after(() => c.h.stop());
  for (const body of [{ agent: 'mdl', cwd: c.userHome }, { agent: 'mdl', cwd: tmpdir() }, { agent: 'sh' }]) {
    const r = await probe(c, body);
    assert.equal(r.status, 400, JSON.stringify(body) + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.code, 'BAD_REQUEST', JSON.stringify(r.body));
    assert.equal(typeof r.body.error, 'string');
  }
});

test('t.harness.models_route: an open planner session gives 409 PLANNER_OPEN (the route is marked refuse)', async (t) => {
  let planners = 0;
  const c = await setupHarness({ agents: { mdl: fakeAgent(['--models', MODELS.join(',')]) }, deps: { plannerLive: () => planners } });
  t.after(() => c.h.stop());
  planners = 1;
  const r = await probe(c, { agent: 'mdl' });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'PLANNER_OPEN');
  planners = 0;
  assert.equal((await probe(c, { agent: 'mdl' })).status, 200, 'allowed again once the planner closed');
});

test('t.harness.models_route: with three probes held open (the agent holds session/new) a fourth gets 409 AGENTS_BUSY', async (t) => {
  const c = await setupHarness({ agents: { held: fakeAgent(['--hold-session-new']), mdl: fakeAgent(['--models', MODELS.join(',')]) }, deps: { acpProbeTimeoutMs: 2_000 } });
  t.after(() => c.h.stop());
  const held = [1, 2, 3].map(() => probe(c, { agent: 'held' }));
  await new Promise((r) => setTimeout(r, 500));
  const fourth = await probe(c, { agent: 'mdl' });
  assert.equal(fourth.status, 409, JSON.stringify(fourth.body));
  assert.equal(fourth.body.code, 'AGENTS_BUSY');
  for (const r of await Promise.all(held)) assert.equal(r.body.code, 'TIMEOUT', JSON.stringify(r.body));
  assert.equal((await probe(c, { agent: 'mdl' })).status, 200, 'the cap is free again once the held probes ended');
});

test('t.harness.models_route: after a probe that throws, acpLive is back (all maxAcpRuns probes start afterwards)', async (t) => {
  const c = await setupHarness({ agents: {
    broken: fakeAgent(['--error-on', 'session/new', '--error-message', 'no session today']),
    held: fakeAgent(['--hold-session-new']),
  }, deps: { acpProbeTimeoutMs: 1_500, maxAcpRuns: 3 } });
  t.after(() => c.h.stop());
  const bad = await probe(c, { agent: 'broken' });
  assert.notEqual(bad.status, 200, JSON.stringify(bad.body));
  assert.equal(bad.body.code, 'SESSION_REFUSED', JSON.stringify(bad.body));
  // Three at once: had the throwing probe kept its place in the cap, the third would be refused with AGENTS_BUSY.
  const three = await Promise.all([1, 2, 3].map(() => probe(c, { agent: 'held' })));
  for (const r of three) {
    assert.notEqual(r.body.code, 'AGENTS_BUSY', 'the cap is one short: ' + JSON.stringify(r.body));
    assert.equal(r.body.code, 'TIMEOUT', JSON.stringify(r.body));
  }
});

test('t.harness.models_route: an agent that never answers is ended after the limit with TIMEOUT', async (t) => {
  const f = files();
  const c = await setupHarness({ agents: { mute: fakeAgent(['--silent', '--pid-file', f.pid]) }, deps: { acpProbeTimeoutMs: 800 } });
  t.after(() => c.h.stop());
  const t0 = Date.now();
  const r = await probe(c, { agent: 'mute' });
  const took = Date.now() - t0;
  const pid = Number(readFileSync(f.pid, 'utf8'));
  const stillAlive = alive(pid);
  t.after(() => kill(pid));
  assert.equal(r.status, 502, JSON.stringify(r.body));
  assert.equal(r.body.code, 'TIMEOUT');
  assert.equal(r.body.agent, 'mute');
  assert.equal(typeof r.body.error, 'string');
  assert.ok(took >= 700, 'it waited for the limit (' + took + ' ms)');
  assert.ok(took < 10_000, 'the injected limit, not the 30 s default (' + took + ' ms)');
  assert.equal(stillAlive, false, 'the silent agent process was ended');
});
