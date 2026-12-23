// The start check of every route is one on-demand heartbeat (freshNow) and its refusal says the fresh words; at most
// one on-demand heartbeat per 10 s; five refusals in a row end a run; a refused command says the command words; a
// stale /v1/runs write names gateway.SESSION_NOT_FRESH. Written BEFORE the code: most rows fail on today's harness.
//
// Rows (one test each, or one per route):
//   <route> (b) the cloud keeps failing: 409 {error: the stale words, code: SIGNIN_STALE}, never "run
//                                scarloop login" alone; (a) stale at the start, the cloud answers 204 on the route's own
//                                heartbeat: not refused for the sign-in. Routes: practice, undo, team-merge, team-plan, acp
//                                run, acp-models, acp-job open, acp-job prompt, jobs create (jobs.mjs 940), helpers stop.
//                                The scheduled fire (schedulePrecheck), the job fire (jobs.mjs precheck, 886) and the Code
//                                page save (/v1/files, fileCall) have no 409: their own rows assert the refusal's words.
//   Undo signed out three 401s in a row on the route's own heartbeat: 409 with the signed-out words
//   R4-heartbeat-bound           50 refused writes, the clock moving 1 s per write: at most 5 on-demand heartbeats (and at least one)
//   R4-stuck-after-5             refusals 3 and 4 carry the new in-a-row sentence; the run ends at the 5th, named
//   R4-stuck-after-5 (outside)   an outside agent's handed-over writes count in a row across operations; the 3rd error is uncut
//   R4-command-words             a refused shell.run says the command words (step reason and the model's next request)
//   R4-runonce-rule              a stale /v1/runs note.write signs gateway.SESSION_NOT_FRESH with the stale words
//
// Scratch harnesses only: a temp home, a fake keychain, a scripted fetch whose /heartbeat answers cloud.queue first and
// then cloud.beat (every status answered is kept in cloud.seen), a clock moved by hand, a scripted provider or the fake ACP
// agent (zero model). The job routes use world() of job-helpers.mjs with that fetch. The words are literal sentences here.
//
// The 10 s bound: each row moves the clock 11 s after the beat that made the sign-in stale, so the route's own heartbeat is
// never inside the window of the previous one (whether a test's beatNow counts as on-demand or not).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { FAKE, SLOT, baseSpec, hashOf, world } from './job-helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const RULE = 'gateway.SESSION_NOT_FRESH';
const STALE_WORDS = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
const SIGNED_OUT_WORDS = 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.';
const STALE_COMMAND_WORDS = 'your sign-in is not fresh, so nothing was run or written. Use file.read, file.search or code.search to look; commands do not run until the sign-in is fresh. If this computer is offline, that happens by itself when it is back; if it stays like this, run `scarloop login`.';
const REFUSED_IN_A_ROW_WORDS = 'Three or more writes were refused in a row: stop trying to write, and tell the person what is not done.';
const IN_A_ROW = STALE_WORDS + ' ' + REFUSED_IN_A_ROW_WORDS;
const STUCK_WORDS = 'the sign-in stayed not fresh (5 writes refused in a row)';

const within = (p, ms, what) => {
  let timer = null;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' (not within ' + ms + ' ms)')), ms); });
  return Promise.race([Promise.resolve(p), limit]).finally(() => clearTimeout(timer));
};
// "run scarloop login" without the backticks: the old route refusal said only that; the fresh words say "run `scarloop login`".
const LOGIN_ALONE = /run scarloop login/;

// The cloud: cloud.queue answers first (one status per heartbeat, in order), then cloud.beat; cloud.seen keeps every status.
function cloudFetch() {
  const cloud = { beat: 204, queue: [], seen: [] };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }],
    [/\/heartbeat$/, () => { const status = cloud.queue.length ? cloud.queue.shift() : cloud.beat; cloud.seen.push(status); return { status }; }],
  ]);
  return { cloud, fetch };
}

// A scratch harness with a scripted provider (the harness() of fresh-writes-r2.test.mjs, on cloudFetch).
async function harness(script, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'hello\n');
  const { cloud, fetch } = cloudFetch();
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const c = { h: null, proj, home, cloud, requests: [], beats: [], tick: (ms) => { clock += ms; } };
  let i = 0;
  const provider = { name: 's', async chat(req) {
    c.requests.push(JSON.stringify(req?.messages ?? []));
    const at = Math.min(i++, script.length - 1);
    const raw = script[at];
    const step = typeof raw === 'function' ? await raw(c, req) : raw;
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: USAGE, model: 's' };
  } };
  c.h = await startHarness(Object.assign(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000 }),
    { sleep: () => new Promise((r) => setImmediate(r)), heartbeatRetryMs: 0, freshRetryTimeoutMs: 200 }, extra));
  return c;
}
const goStale = async (c) => { c.cloud.beat = 503; c.tick(100_000); c.beats.push(await c.h.beatNow()); };
async function run(c, body) {
  const events = [];
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'p', task: 'p', cwd: c.proj, entry: 'acp-server', ...body }, (e) => events.push(e), 30_000);
  return { status: r.status, body: r.body, events };
}
const write = (path, content = path + '\n') => ['file.write', { path, content }];
const auditLines = (c) => readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const deniedFresh = (c, tool = 'file.write') => auditLines(c).filter((l) => l.tool === tool && l.state === 'DENIED' && l.ruleId === RULE);
const stepOf = (r, tool, label, state = 'DENIED') => r.events.filter((e) => e.type === 'step' && e.tool === tool && e.label === label && e.state === state);
const show = (r) => JSON.stringify({ status: r.status, state: r.body?.state, stoppedBy: r.body?.stoppedBy, events: r.events.map((e) => e.type + (e.state ? ':' + e.state : '') + (e.ruleId ? ':' + e.ruleId : '') + (e.label ? ':' + e.label : '')) });
const lineShow = (c) => JSON.stringify(auditLines(c).map((l) => l.tool + ':' + l.state + ':' + l.ruleId));

// A world() of job-helpers.mjs on cloudFetch, plus the fake ACP agent as `fake`. stale(): the cloud fails, 100 s pass,
// one beat (STALE), then 11 s more (the 10 s window).
async function routeWorld() {
  const { cloud, fetch } = cloudFetch();
  const w = await world({
    agents: { fake: { command: process.execPath, args: [FAKE], label: 'fake agent' } },
    deps: {
      fetch, heartbeatRetryMs: 0, freshRetryTimeoutMs: 300, acpJobMcp: () => [], solverDeps: { available: false },
      acpProbeTimeoutMs: 5_000, plannerTimeoutMs: 5_000, acpTimeoutMs: 15_000, askTimeoutMs: 3_000,
    },
  });
  const x = {
    w, cloud,
    stale: async () => { cloud.beat = 503; w.set(w.now() + 100_000); const s = await w.beat(); w.set(w.now() + 11_000); return s; },
    stream: (path, body) => harnessStream(w.h.socketPath, path, body, () => {}, 30_000),
  };
  return x;
}

// A refusal for the sign-in, in any wording (old or new): what (a) must never answer.
const signinRefused = (r) => r.body?.code === 'SIGNIN_STALE' || /not fresh|signed out|scarloop login/i.test(String(r.body?.error ?? ''));
function assertStaleRefusal(r, label, words = STALE_WORDS) {
  const seen = label + ': ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 500);
  assert.equal(r.status, 409, seen);
  assert.equal(r.body?.error, words, seen);
  assert.equal(r.body?.code, 'SIGNIN_STALE', seen);
  assert.doesNotMatch(JSON.stringify(r.body ?? {}), LOGIN_ALONE, 'the old "run scarloop login" alone: ' + seen);
}

// The routes whose start check is one on-demand heartbeat and whose refusal is 409 {error, code: SIGNIN_STALE}.
// call(x, tag): the smallest valid body; tag ('a' or 'b') keeps a merge key or a file name apart between the two halves.
const ROUTE_TABLE = [
  { name: 'practice (POST /v1/practice)', call: (x) => x.w.req('POST', '/v1/practice', { n: 1 }) },
  { name: 'undo (POST /v1/undo, checkpoint.restore)', call: (x) => x.w.req('POST', '/v1/undo', { run: 'local-run-r4-none' }) },
  { name: 'team-merge (POST /v1/team-merge)', call: (x, tag) => x.w.req('POST', '/v1/team-merge', { cwd: x.w.project, key: 'r4-merge-' + tag, files: [{ path: 'merged-' + tag + '.txt', content: 'm\n', baseSha256: null }] }) },
  { name: 'team-plan (POST /v1/team-plan)', call: (x) => x.w.req('POST', '/v1/team-plan', { cwd: x.w.project, goal: 'tidy the notes', files: ['notes/a.md'] }) },
  { name: 'acp run (scarloop acp run, POST /v1/acp-runs)', call: (x) => x.stream('/v1/acp-runs', { agent: 'fake', cwd: x.w.project, mode: 'auto', prompt: JSON.stringify([{ do: 'say', text: 'end' }]) }) },
  { name: 'acp-models (POST /v1/acp-models)', call: (x) => x.w.req('POST', '/v1/acp-models', { agent: 'fake', cwd: x.w.project }) },
  { name: 'acp-job open (POST /v1/acp-jobs op open)', call: (x) => x.w.req('POST', '/v1/acp-jobs', { op: 'open', agent: 'fake', cwd: x.w.project }) },
  {
    name: 'acp-job prompt (POST /v1/acp-jobs op prompt)',
    // The job is opened while the sign-in is fresh; only its prompt meets the stale sign-in.
    setup: async (x) => {
      const o = await x.w.req('POST', '/v1/acp-jobs', { op: 'open', agent: 'fake', cwd: x.w.project });
      assert.equal(o.status, 200, 'the job opened while fresh: ' + JSON.stringify(o.body).slice(0, 300));
      x.jobId = o.body.jobId;
    },
    call: (x) => x.stream('/v1/acp-jobs', { op: 'prompt', jobId: x.jobId, text: JSON.stringify([{ do: 'say', text: 'hi' }]) }),
  },
  { name: 'jobs create (jobs.mjs create, POST /v1/jobs)', call: (x) => { const spec = baseSpec(x.w.project); return x.w.req('POST', '/v1/jobs', { spec, approvedHash: hashOf(spec) }); } },
];

for (const route of ROUTE_TABLE) {
  test('R4-routes: ' + route.name + ': stale and the cloud keeps failing: 409 with the stale words and SIGNIN_STALE; stale but the route\'s own heartbeat is answered: not refused', async (t) => {
    const x = await routeWorld();
    t.after(() => x.w.stop());
    if (route.setup) await route.setup(x);
    // (b) the cloud keeps failing.
    assert.equal(await x.stale(), 'STALE');
    const b = await within(route.call(x, 'b'), 20_000, route.name + ' (b) did not answer');
    assertStaleRefusal(b, route.name + ' (b)');
    // (a) stale at the start; the route's own heartbeat is answered 204.
    assert.equal(await x.stale(), 'STALE');
    x.cloud.seen = [];
    x.cloud.beat = 204;
    const a = await within(route.call(x, 'a'), 30_000, route.name + ' (a) did not answer');
    assert.ok(!signinRefused(a), route.name + ' (a): refused for the sign-in although the route\'s heartbeat would have been answered 204 (heartbeats sent: '
      + JSON.stringify(x.cloud.seen) + '): ' + a.status + ' ' + JSON.stringify(a.body).slice(0, 400));
    assert.ok(x.cloud.seen.length >= 1, route.name + ' (a): the route sent no heartbeat of its own');
  });
}

test('R4-routes: undo after three 401s in a row on the route\'s own heartbeat: 409 with the signed-out words and SIGNIN_STALE', async (t) => {
  const x = await routeWorld();
  t.after(() => x.w.stop());
  assert.equal(await x.stale(), 'STALE');
  // A finite 401 budget, then 503: a heartbeat that never signs out still ends.
  x.cloud.seen = [];
  x.cloud.queue = Array(12).fill(401);
  x.cloud.beat = 503;
  const r = await within(x.w.req('POST', '/v1/undo', { run: 'local-run-r4-none' }), 20_000, 'undo did not answer after three 401s in a row');
  assert.deepEqual(x.cloud.seen, [401, 401, 401], 'exactly three 401s, then the sign-out: ' + JSON.stringify(x.cloud.seen));
  assertStaleRefusal(r, 'undo (signed out)', SIGNED_OUT_WORDS);
  assert.equal(await within(x.w.h.done, 10_000, 'the harness did not stop after the sign-out'), 5);
});

test('R4-routes: helpers stop (POST /v1/helpers/stop): 409 with the stale words and SIGNIN_STALE; answered heartbeat: not refused', async (t) => {
  // A retained helper made by a session run (agent.spawn), then stopped by the person while the sign-in is stale.
  const SID = '33333333-3333-4333-8333-333333333333';
  const c = await harness([
    { calls: [['agent.spawn', { name: 'fixer', mode: 'read', task: 'look at README.md' }]] },
    { text: 'looked' },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const made = await run(c, { mode: 'auto', sessionId: SID });
  assert.equal(made.status, 200, 'the session run that spawns the helper: ' + show(made));
  const stopIt = () => harnessRequest(c.h.socketPath, 'POST', '/v1/helpers/stop', { sessionId: SID, name: 'fixer' });
  await goStale(c);
  c.tick(11_000);
  const b = await within(stopIt(), 10_000, 'helpers stop (b) did not answer');
  assert.notEqual(b.status, 404, 'the helper was not made, so the sign-in check was never reached: ' + JSON.stringify(b.body));
  assertStaleRefusal(b, 'helpers stop (b)');
  await goStale(c);
  c.tick(11_000);
  c.cloud.seen = [];
  c.cloud.beat = 204;
  const a = await within(stopIt(), 10_000, 'helpers stop (a) did not answer');
  assert.ok(!signinRefused(a), 'helpers stop (a) refused for the sign-in: ' + a.status + ' ' + JSON.stringify(a.body).slice(0, 400));
  assert.ok(c.cloud.seen.length >= 1, 'helpers stop (a): no heartbeat of its own');
});

test('R4-routes: a scheduled fire (schedulePrecheck): stale and failing: SKIPPED with the stale words; answered heartbeat: it fires', async (t) => {
  const x = await routeWorld();
  t.after(() => x.w.stop());
  const create = async () => {
    const r = await x.w.req('POST', '/v1/schedules', { kind: 'once', when: 'in 2m', task: 'say hello', zone: 'UTC' });
    assert.equal(r.status, 200, 'the schedule was made: ' + JSON.stringify(r.body).slice(0, 300));
    return r.body.schedule.id;
  };
  // (b): due 130 s after it was made (2 min ahead), the sign-in stale, the cloud failing.
  const idB = await create();
  x.cloud.beat = 503;
  x.w.set(x.w.now() + 100_000);
  assert.equal(await x.w.beat(), 'STALE');
  x.w.set(x.w.now() + 30_000);
  const outB = await within(x.w.h.tickSchedules(), 20_000, 'the tick (b) did not end');
  const fb = outB.find((o) => o.id === idB);
  assert.ok(fb, 'the schedule was looked at: ' + JSON.stringify(outB));
  assert.equal(fb.state, 'SKIPPED', JSON.stringify(fb));
  assert.equal(fb.reason, STALE_WORDS, 'the refusal says the stale words: ' + JSON.stringify(fb));
  // (a): a second schedule, the same stale sign-in; the fire's own heartbeat is answered.
  const idA = await create();
  x.w.set(x.w.now() + 100_000);
  assert.equal(await x.w.beat(), 'STALE');
  x.w.set(x.w.now() + 30_000);
  x.cloud.seen = [];
  x.cloud.beat = 204;
  const outA = await within(x.w.h.tickSchedules(), 20_000, 'the tick (a) did not end');
  const fa = outA.find((o) => o.id === idA);
  assert.ok(fa, 'the schedule was looked at: ' + JSON.stringify(outA));
  assert.ok(!['SKIPPED', 'REFUSED'].includes(fa.state) && !/not fresh|signed out|scarloop login/i.test(String(fa.reason ?? '')),
    'refused for the sign-in although its heartbeat would have been answered (sent ' + JSON.stringify(x.cloud.seen) + '): ' + JSON.stringify(fa));
});

test('R4-routes: a job fire (jobs.mjs precheck): stale and failing: REFUSED with the stale words; answered heartbeat: it fires', async (t) => {
  const x = await routeWorld();
  t.after(() => x.w.stop());
  const j = await x.w.create(); // at T0, fresh
  // (b): the slot comes 30 min later with no answered heartbeat in between; the cloud fails.
  x.cloud.beat = 503;
  x.w.set(SLOT);
  const outB = await within(x.w.h.tickSchedules(), 20_000, 'the tick (b) did not end');
  const fb = outB.find((o) => o.id === j.id);
  assert.ok(fb, 'the job was looked at: ' + JSON.stringify(outB));
  assert.equal(fb.state, 'REFUSED', JSON.stringify(fb));
  assert.equal(fb.reason, STALE_WORDS, 'the refusal says the stale words: ' + JSON.stringify(fb));
  // (a): 11 s later (inside the grace), the fire's own heartbeat is answered.
  x.w.set(SLOT + 11_000);
  x.cloud.seen = [];
  x.cloud.beat = 204;
  const outA = await within(x.w.h.tickSchedules(), 20_000, 'the tick (a) did not end');
  const fa = outA.find((o) => o.id === j.id);
  assert.ok(!fa || (fa.state !== 'REFUSED' && !/not fresh|signed out|scarloop login/i.test(String(fa.reason ?? ''))),
    'refused for the sign-in although its heartbeat would have been answered (sent ' + JSON.stringify(x.cloud.seen) + '): ' + JSON.stringify(outA));
  assert.ok(x.cloud.seen.length >= 1, 'the fire sent no heartbeat of its own');
});

test('R4-routes: the Code page save (POST /v1/files, fileCall): stale and failing: one DENIED gateway.SESSION_NOT_FRESH line with the stale words; answered heartbeat: it lands', async (t) => {
  const x = await routeWorld();
  t.after(() => x.w.stop());
  const save = (name) => x.w.req('POST', '/v1/files', { folder: x.w.project, tool: 'file.write', args: { path: name, content: name + '\n' } });
  assert.equal(await x.stale(), 'STALE');
  const b = await within(save('saved-b.txt'), 20_000, '/v1/files (b) did not answer');
  const seenB = JSON.stringify(b.body).slice(0, 500);
  assert.equal(b.body?.outcome, 'blocked', seenB);
  assert.equal(b.body?.state, 'DENIED', seenB);
  assert.equal(b.body?.ruleId, RULE, seenB);
  assert.equal(b.body?.reason, STALE_WORDS, seenB);
  assert.doesNotMatch(JSON.stringify(b.body ?? {}), LOGIN_ALONE, seenB);
  assert.equal(existsSync(join(x.w.project, 'saved-b.txt')), false);
  assert.equal(await x.stale(), 'STALE');
  x.cloud.seen = [];
  x.cloud.beat = 204;
  const a = await within(save('saved-a.txt'), 20_000, '/v1/files (a) did not answer');
  assert.equal(a.body?.outcome, 'success', 'the save was refused although its heartbeat would have been answered (sent ' + JSON.stringify(x.cloud.seen) + '): ' + JSON.stringify(a.body).slice(0, 400));
  assert.equal(existsSync(join(x.w.project, 'saved-a.txt')), true);
});

test('R4-heartbeat-bound: 50 refused writes while the clock moves 1 s per write send at most 5 on-demand heartbeats (and at least one)', async (t) => {
  const c = await harness([{ text: 'done' }]);
  t.after(() => c.h.stop());
  await goStale(c);
  c.tick(11_000);
  c.cloud.seen = [];
  for (let n = 0; n < 50; n++) {
    const r = await within(harnessRequest(c.h.socketPath, 'POST', '/v1/files', { folder: c.proj, tool: 'file.write', args: { path: 'hb-' + n + '.txt', content: 'x\n' } }), 10_000, 'write ' + n + ' did not answer');
    assert.equal(r.body?.outcome, 'blocked', 'write ' + n + ' was not refused: ' + JSON.stringify(r.body).slice(0, 300));
    c.tick(1_000);
  }
  const beats = c.cloud.seen.length;
  assert.ok(beats >= 1, 'no on-demand heartbeat at all: a refused write first tries one heartbeat');
  assert.ok(beats <= 5, beats + ' on-demand heartbeats in less than 50 s of clock (at most one per 10 s): ' + JSON.stringify(c.cloud.seen));
});

test('R4-stuck-after-5: refusals 3 and 4 carry the new in-a-row sentence; the run ends at the 5th, named', async (t) => {
  const c = await harness([
    async (cc) => { await goStale(cc); return { calls: [write('w1.txt')] }; },
    { calls: [write('w2.txt')] },
    { calls: [write('w3.txt')] },
    { calls: [write('w4.txt')] },
    { calls: [write('w5.txt')] },
    { calls: [write('w6.txt')] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await within(run(c, { mode: 'auto' }), 20_000, 'the run did not end');
  assert.deepEqual(c.beats, ['STALE']);
  const reasonOf = (label) => {
    const d = stepOf(r, 'file.write', label);
    assert.equal(d.length, 1, label + ': ' + show(r));
    assert.equal(d[0].ruleId, RULE, label);
    return d[0].reason;
  };
  assert.equal(reasonOf('w1.txt'), STALE_WORDS, '1st');
  assert.equal(reasonOf('w2.txt'), STALE_WORDS, '2nd');
  assert.equal(reasonOf('w3.txt'), IN_A_ROW, '3rd');
  assert.equal(reasonOf('w4.txt'), IN_A_ROW, '4th');
  assert.equal(reasonOf('w5.txt'), IN_A_ROW, '5th');
  assert.equal(stepOf(r, 'file.write', 'w6.txt').length, 0, 'a 6th write was tried after the 5th refusal: ' + show(r));
  assert.equal(r.body?.stoppedBy, STUCK_WORDS, show(r));
  assert.equal(r.body?.state, 'STOPPED', show(r));
  assert.equal(c.requests.length, 5, 'the model was asked again after the 5th refusal');
  assert.ok(c.requests[3]?.includes(IN_A_ROW), 'the model reads the new in-a-row sentence after the 3rd refusal');
  assert.deepEqual(deniedFresh(c).map((l) => l.reason), [STALE_WORDS, STALE_WORDS, IN_A_ROW, IN_A_ROW, IN_A_ROW], lineShow(c));
  for (const f of ['w1.txt', 'w2.txt', 'w3.txt', 'w4.txt', 'w5.txt', 'w6.txt']) assert.equal(existsSync(join(c.proj, f)), false, f);
});

test('R4-stuck-after-5 (outside agent): handed-over writes count in a row across operations; the 3rd error carries the sentence, uncut', async (t) => {
  // The fake ACP agent in --config mode: it logs what each handed-over write came back with (its own view of the error).
  // Three edits are allowed while fresh (so each write needs no second permission); the sign-in then goes stale; three
  // writes are handed over, each its own operation (its own run key).
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const scratch = mkdtempSync(join(tmpdir(), 'scarloop-r4-acp-'));
  const log = join(scratch, 'agent.log');
  const cfg = join(scratch, 'agent.json');
  const files = ['o1.txt', 'o2.txt', 'o3.txt'];
  writeFileSync(cfg, JSON.stringify({ log, replies: [[
    ...files.map((p) => ({ do: 'ask', kind: 'edit', title: 'Edit ' + p, rawInput: { path: p } })),
    { do: 'pause', ms: 1500 },
    ...files.map((p) => ({ do: 'write', path: p, content: 'written while stale\n' })),
    { do: 'say', text: 'end' },
  ]] }));
  const { cloud, fetch } = cloudFetch();
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary: null, askTimeoutMs: 5_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness({ ...makeDeps({ ...opts, makeProvider: () => { throw new Error('an outside-agent run called a Scarloop model'); } }),
    acpAgents: { fake: { command: process.execPath, args: [FAKE, '--config', cfg], label: 'fake agent' } }, env: { ...process.env },
    sleep: () => new Promise((r) => setImmediate(r)), heartbeatRetryMs: 0, freshRetryTimeoutMs: 200 });
  t.after(() => h.stop());
  let allowed = 0;
  let stale = null;
  const r = await within(harnessStream(h.socketPath, '/v1/acp-runs', { cwd: proj, agent: 'fake', mode: 'auto', prompt: 'write three files' }, (e) => {
    if (e.type === 'step' && e.tool === 'acp.edit' && e.state === 'UNCERTAIN') {
      allowed += 1;
      if (allowed === files.length && !stale) { cloud.beat = 503; clock += 100_000; stale = h.beatNow(); stale.catch(() => {}); }
    }
  }, 60_000), 30_000, 'the acp run did not end');
  assert.ok(stale, 'the three edits were allowed while fresh: ' + JSON.stringify(r).slice(0, 400));
  assert.equal(await stale, 'STALE');
  const logged = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const writes = logged.filter((l) => l.ev === 'step' && l.do === 'write');
  assert.equal(writes.length, 3, 'three writes were handed over: ' + JSON.stringify(logged).slice(0, 600));
  const errors = writes.map((w) => String(w.error ?? ''));
  for (const [n, e] of errors.entries()) assert.ok(e.includes(STALE_WORDS), 'write ' + (n + 1) + ' error does not hold the whole stale words: ' + e);
  assert.ok(!errors[0].includes(REFUSED_IN_A_ROW_WORDS), '1st: ' + errors[0]);
  assert.ok(!errors[1].includes(REFUSED_IN_A_ROW_WORDS), '2nd: ' + errors[1]);
  assert.ok(errors[2].includes(IN_A_ROW), '3rd: the error holds the words and the in-a-row sentence, whole: ' + errors[2]);
  for (const f of files) assert.equal(existsSync(join(proj, f)), false, f + ' was written on a stale sign-in');
  const lines = readFileSync(h.paths.audit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const denied = lines.filter((l) => l.tool === 'file.write' && l.state === 'DENIED' && l.ruleId === RULE);
  assert.deepEqual(denied.map((l) => l.reason), [STALE_WORDS, STALE_WORDS, IN_A_ROW], JSON.stringify(lines.map((l) => l.tool + ':' + l.state + ':' + l.ruleId)));
});

test('R4-command-words: a refused shell.run says the command words (step reason and the model\'s next request)', async (t) => {
  const c = await harness([
    async (cc) => { await goStale(cc); return { calls: [['shell.run', { command: 'ls' }]] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await within(run(c, { mode: 'auto' }), 20_000, 'the run did not end');
  assert.deepEqual(c.beats, ['STALE']);
  const d = r.events.filter((e) => e.type === 'step' && e.tool === 'shell.run' && e.state === 'DENIED');
  assert.equal(d.length, 1, show(r));
  assert.equal(d[0].ruleId, RULE);
  assert.equal(d[0].reason, STALE_COMMAND_WORDS);
  const lines = deniedFresh(c, 'shell.run');
  assert.equal(lines.length, 1, lineShow(c));
  assert.equal(lines[0].reason, STALE_COMMAND_WORDS);
  assert.ok(c.requests[1]?.includes(STALE_COMMAND_WORDS), 'the model reads the command words: ' + String(c.requests[1]).slice(-600));
});

test('R4-runonce-rule: a stale /v1/runs (scarloop mcp) note.write signs gateway.SESSION_NOT_FRESH with the stale words', async (t) => {
  const c = await harness([{ text: 'done' }]);
  t.after(() => c.h.stop());
  await goStale(c);
  c.tick(11_000);
  const r = await within(harnessRequest(c.h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name: 'r4-note', text: 'hello' } }), 10_000, '/v1/runs did not answer');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body?.state, 'DENIED', JSON.stringify(r.body));
  assert.equal(r.body?.ruleId, RULE, JSON.stringify(r.body));
  assert.equal(r.body?.reason, STALE_WORDS, JSON.stringify(r.body));
  const lines = auditLines(c);
  assert.equal(lines.filter((l) => l.tool === 'note.write' && l.state === 'DENIED' && l.ruleId === RULE && l.reason === STALE_WORDS).length, 1, lineShow(c));
  assert.equal(lines.filter((l) => l.ruleId === 'local.session-fresh').length, 0, 'the old rule is gone: ' + lineShow(c));
  assert.equal(existsSync(join(c.h.paths.notesDir, 'r4-note.txt')), false, 'a note was written on a stale sign-in');
});
