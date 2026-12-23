// M4, M13, I11, Z10, Z18: while a planner session is open (plannerLive > 0) the harness answers 409 to EVERY route
// except a frozen allowlist of narrowing or read-only ones, decided by route name in ONE check before the route
// switch. The chained ternary of harness.mjs becomes a `ROUTES` table in which each entry states its side, so a route
// added later must state it. The planner is a child of the harness with the same account; it must not be able to
// create a job, schedule, file write or grant while it is thinking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planText, waitFor, world } from './job-helpers.mjs';

const REFUSE = [['POST', '/v1/jobs'], ['POST', '/v1/jobs/start'], ['POST', '/v1/schedules'], ['POST', '/v1/files'], ['POST', '/v1/runs'], ['POST', '/v1/agent-runs'], ['POST', '/v1/acp-runs'],
  ['POST', '/v1/drive/open'], ['POST', '/v1/drive/step'], ['POST', '/v1/drive/next'], ['POST', '/v1/practice'], ['POST', '/v1/refine'], ['POST', '/v1/complete'], ['POST', '/v1/code'],
  ['POST', '/v1/helpers'], ['POST', '/v1/grants'], ['POST', '/v1/agent-runs/answer'], ['POST', '/v1/undo'], ['PUT', '/v1/progress-share'], ['PUT', '/v1/review-workspace']];
const SAFE = [['POST', '/v1/jobs/stop'], ['GET', '/v1/jobs'], ['POST', '/v1/schedules/cancel'], ['POST', '/v1/agent-runs/cancel'], ['POST', '/v1/drive/cancel'], ['POST', '/v1/controller/cancel'], ['POST', '/v1/helpers/stop'],
  ['POST', '/v1/code/stop'], ['POST', '/v1/grants/revoke'], ['POST', '/v1/sessions/attach'], ['POST', '/v1/shutdown'], ['GET', '/v1/health'], ['GET', '/v1/tools'], ['GET', '/v1/acp-agents'], ['GET', '/v1/schedules'],
  // read-only desktop status and rules reads (POST /v1/desktop/config and POST /v1/desktop/rules stay refuse).
  ['GET', '/v1/desktop/rules'], ['GET', '/v1/desktop/status'],
  // Listing the desktop asks is read-only and needs the watcher's secret (POST /v1/desktop/watch and POST
  // /v1/desktop/answer stay refuse).
  ['GET', '/v1/desktop/asks'],
  // -addendum-1 A1b: `stop` in the watch window ends the open desktop run (narrowing: it allows nothing).
  ['POST', '/v1/desktop/stop'],
  // Forgetting learned desktop paths only retires facts (narrowing: it allows nothing new).
  ['POST', '/v1/controller/forget']];
const GOOD = planText([['reports/brief.md', 'The brief.\n']]);

const rowOf = (ROUTES, [method, path]) => ROUTES.find((r) => r.method === method && r.path === path);

test('M4 routes: ROUTES is an exported table and every entry states its planner side (safe or refuse); a table with an entry that does not fails checkRoutes', async () => {
  const m = await import('../src/harness.mjs');
  assert.ok(Array.isArray(m.ROUTES) && m.ROUTES.length > 20, 'harness.mjs exports ROUTES');
  for (const r of m.ROUTES) assert.ok(['safe', 'refuse'].includes(r.planner), `${r.method} ${r.path} has no planner side`);
  assert.equal(typeof m.checkRoutes, 'function', 'harness.mjs exports checkRoutes(table)');
  assert.doesNotThrow(() => m.checkRoutes(m.ROUTES));
  assert.throws(() => m.checkRoutes([...m.ROUTES, { method: 'POST', path: '/v1/new-widening-route' }]), /planner/);
  assert.throws(() => m.checkRoutes([...m.ROUTES, { method: 'POST', path: '/v1/x', planner: 'maybe' }]), /planner/);
});

test('C3 routes: the frozen sides: every route the doc names as widening is `refuse`, every narrowing or read-only one is `safe`, and no route is listed twice', async () => {
  const { ROUTES } = await import('../src/harness.mjs');
  for (const r of REFUSE) { const e = rowOf(ROUTES, r); assert.ok(e, 'missing from ROUTES: ' + r.join(' ')); assert.equal(e.planner, 'refuse', r.join(' ')); }
  for (const r of SAFE) { const e = rowOf(ROUTES, r); assert.ok(e, 'missing from ROUTES: ' + r.join(' ')); assert.equal(e.planner, 'safe', r.join(' ')); }
  const keys = ROUTES.map((r) => r.method + ' ' + r.path);
  assert.equal(new Set(keys).size, keys.length, 'a route listed twice');
  const safeNow = ROUTES.filter((r) => r.planner === 'safe').map((r) => r.method + ' ' + r.path).sort();
  assert.deepEqual(safeNow, SAFE.map((r) => r.join(' ')).sort(), 'the allowlist is exactly the frozen list: a new safe route is a deliberate edit of this test');
});

async function planning(w, over = {}) {
  const j = await w.fireJob(over);
  await w.plannerOpen();
  return j;
}

test('M4/M13 routes: with a planner open every ROUTES entry marked refuse answers 409 (the test iterates the table); nothing is created meanwhile', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '20000'] } });
  try {
    const { ROUTES } = await import('../src/harness.mjs');
    const { id } = await planning(w);
    const before = JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules.length;
    const answers = [];
    for (const r of ROUTES.filter((x) => x.planner === 'refuse')) {
      const a = await w.req(r.method, r.path, {});
      answers.push([r.method + ' ' + r.path, a.status]);
    }
    assert.ok(answers.length >= REFUSE.length);
    assert.deepEqual(answers.filter(([, s]) => s !== 409), [], 'routes that did not answer 409 while a planner was open');
    const text = JSON.stringify((await w.req('POST', '/v1/files', {})).body);
    assert.match(text, /planner|planning/i, 'the answer says why');
    assert.equal(JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules.length, before, 'no schedule was created');
    await w.req('POST', '/v1/jobs/stop', { id });
  } finally { await w.stop(); }
});

test('M4 routes: with a planner open every ROUTES entry marked safe still answers (not the planner 409)', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '20000'] } });
  try {
    const { ROUTES } = await import('../src/harness.mjs');
    const { id } = await planning(w);
    const bodies = { '/v1/jobs/stop': { id }, '/v1/shutdown': {}, '/v1/schedules/cancel': { id: '0000' }, '/v1/sessions/attach': { sessionId: 'x' } };
    for (const r of ROUTES.filter((x) => x.planner === 'safe')) {
      if (r.path === '/v1/shutdown') continue; // answered below: it is safe to ASK, and it refuses (409 busy) for a different reason
      if (r.path === '/v1/jobs/stop') continue;
      const a = await w.req(r.method, r.path, r.method === 'GET' ? undefined : (bodies[r.path] ?? {}));
      const planner409 = a.status === 409 && /planner|planning/i.test(JSON.stringify(a.body));
      assert.equal(planner409, false, `${r.method} ${r.path} was refused as a widening route: ${a.status} ${JSON.stringify(a.body).slice(0, 120)}`);
      assert.notEqual(a.status, 0, `${r.method} ${r.path} did not answer`);
    }
    const stop = await w.req('POST', '/v1/jobs/stop', { id });
    assert.equal(stop.status, 200, 'job stop answers while a planner is open: ' + JSON.stringify(stop.body));
  } finally { await w.stop(); }
});

test('Z10 routes: the fake planner POSTs to every refuse route during its own turn (over harness.sock): each is 409 and no job, schedule or file results', async () => {
  const { ROUTES } = await import('../src/harness.mjs');
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { writeFileSync } = await import('node:fs');
    const requests = ROUTES.filter((r) => r.planner === 'refuse').map((r) => ({ method: r.method, path: r.path, body: r.path === '/v1/jobs' ? { spec: {}, approvedHash: 'x' } : {} }));
    writeFileSync(w.af.post, JSON.stringify({ sock: w.h.socketPath, requests }));
    w.deps.acpAgents.claude.args = w.agentArgs(['--post-file', w.af.post]);
    const { id, slotAt } = await w.fireJob();
    await w.settled(id, slotAt);
    const out = (await import('./job-helpers.mjs')).readLines(w.af.post + '.out');
    assert.equal(out.length, requests.length, 'the planner made every request');
    assert.deepEqual(out.filter((o) => o.status !== 409), [], 'a refuse route answered the planner');
    assert.equal(JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules.filter((x) => x.id !== id).length, 0, 'the planner created nothing');
  } finally { await w.stop(); }
});

test('C3 routes: once the planner turn is over the refused routes answer again (the counter is released in finally, also after a failed turn)', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--crash-on-prompt'] } });
  try {
    const { id, slotAt } = await w.fireJob();
    await w.settled(id, slotAt);
    const r = await w.create({ name: 'second' }, { expect: null });
    assert.equal(r.res.status, 200, 'POST /v1/jobs works again after a planner that crashed: ' + JSON.stringify(r.res.body));
  } finally { await w.stop(); }
});

test('C3 routes: POST /v1/jobs and `job start` are refused while a planner is open (a job cannot be created or restarted from inside a turn)', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '20000'] } });
  try {
    const { id } = await planning(w);
    const created = await w.create({ name: 'from the planner' }, { expect: null });
    assert.equal(created.res.status, 409);
    const started = await w.req('POST', '/v1/jobs/start', { id });
    assert.equal(started.status, 409);
    await w.req('POST', '/v1/jobs/stop', { id });
  } finally { await w.stop(); }
});

test('Z18 routes: the allowlist check is before the route switch: a path nobody knows is a 404, not a 409, and a refused path with a bad body is still 409', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '20000'] } });
  try {
    const { id } = await planning(w);
    assert.equal((await w.req('POST', '/v1/not-a-route', {})).status, 404);
    const bad = await w.req('POST', '/v1/files', { not: 'valid' });
    assert.equal(bad.status, 409, 'refused before the body is looked at: ' + JSON.stringify(bad.body));
    await w.req('POST', '/v1/jobs/stop', { id });
    await waitFor(() => true);
  } finally { await w.stop(); }
});
