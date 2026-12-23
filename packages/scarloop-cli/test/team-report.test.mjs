import './temp-root.mjs';
// POST /v1/team-report on the local harness. The CLI hands the harness one FULL snapshot of a `scarloop team` run; the
// harness maps the run's folder to the shared project (progress-share.json), scans the text and withholds a secret,
// keeps only the NEWEST waiting snapshot per run, and signs it with the device key WHEN IT IS SENT (never when
// queued), over qvrone.team-run.v1, with the ids in lowercase (the server's uuid schema lowercases them before it
// checks).
//
// The cloud in these tests checks every message the way the server does, written out HERE from apps/backend-api (never
// from team-share.mjs): the route's `uuid` schema lowercases:id, workspaceId, projectId and runId (computers.routes.ts
// `uuid`, `idParams`, `teamBody`); the service refuses a timestamp more than 60 s away (DEFAULT_HEARTBEAT_SKEW_MS,
// device-registry.ts:48) and verifies Ed25519 over teamMessage(deviceId, workspaceId, timestamp, sha256 hex of
// canonicalJson({projectId, runId, seq, heartbeat, update})) (device-team.ts teamMessage, teamBodyHash; canonicalJson
// as device-progress.ts:60-69).
//
// T17, the T17* tests at the end: seq kept on disk per run across a restart and resent above the server's lastSeq
// after {stored:false}; the liveness heartbeat (every 60 s, only while the CLI posted within 90 s, never once the run
// ended); the final update (waits for its send, at most 2 tries and 25 s, answers finalSent, retried with backoff for
// 10 minutes, never on 401/403, sticky); the run record (family and confirmed model by cancel token, outliving the
// run, at most 50). Their cloud also keeps the server's replay guard and reported_at (team-runs.store.ts, written out
// in serverCloud below).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanUpdate, createTeamRunRecord, createTeamSharer, fillFromRecord, teamSeqStore, WITHHELD } from '../src/team-share.mjs';
import { login } from '../src/device-login.mjs';
import { ROUTES, startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { cleanEnv, fakeAgent } from './acp-codes-helpers.mjs';
import { fakeKeychain, makeDeps, tempHome } from './helpers.mjs';

// The contract's numbers, written out (not read from the code they check).
const SKEW_MS = 60_000; // the server's skew tolerance
const RUN_GAP_MS = 5_000; // at most one send per run every 5 s
const PER_MINUTE = 30; // per device
const GOAL_MAX = 300;
const DO_MAX = 200;
const REVIEW_MAX = 2000;
// Written out: the heartbeat, the CLI's liveness window, the harness's look for runs to heartbeat, the panel's
// staleness (code-progress.store.ts STALE_AFTER_MINUTES = 5), the final's retry window.
const HEARTBEAT_MS = 60_000;
const LIVENESS_MS = 90_000;
const TICK_MS = 10_000;
const STALE_MS = 5 * 60_000;
const FINAL_RETRY_MS = 10 * 60_000;
const ENDED = ['done', 'partly', 'stopped', 'failed']; // device-team.ts RUN_ENDED_STATES

// Every id has hex letters, so an UPPERCASE copy really differs (an all-digit id would make the case tests vacuous).
const WS = '1111aaaa-1111-4111-8111-11111111aaaa';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PROJECT = '2222bbbb-2222-4222-8222-22222222bbbb';
const RUN = '3333cccc-3333-4333-8333-33333333cccc';
const OTHER_RUN = '4444eeee-4444-4444-8444-44444444eeee';
const T0 = 1_765_100_000_000;

// ─── The server's check, written out from apps/backend-api ────────────────────────

function serverCanonical(value) {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    if (text === undefined) throw new TypeError('no JSON form');
    return text;
  }
  if (Array.isArray(value)) return `[${value.map((v) => serverCanonical(v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${serverCanonical(value[k])}`).join(',')}}`;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_KEYS = ['heartbeat', 'projectId', 'runId', 'seq', 'signature', 'timestamp', 'update', 'workspaceId'];

/** 'ok', or why the server would refuse it: 'url' | 'shape' | 'skew' | 'signature'. */
function serverVerdict(url, body, publicKey, nowMs) {
  const m = /\/api\/computers\/devices\/([^/]+)\/team$/.exec(url);
  if (!m) return 'url';
  if (JSON.stringify(Object.keys(body).sort()) !== JSON.stringify(BODY_KEYS)) return 'shape';
  const raw = [decodeURIComponent(m[1]), body.workspaceId, body.projectId, body.runId];
  if (!raw.every((v) => typeof v === 'string' && UUID.test(v))) return 'shape';
  const [deviceId, workspaceId, projectId, runId] = raw.map((v) => v.toLowerCase());
  if (!Number.isSafeInteger(body.seq) || body.seq < 1 || typeof body.heartbeat !== 'boolean' || !Number.isSafeInteger(body.timestamp)) return 'shape';
  if (body.timestamp < nowMs - SKEW_MS || body.timestamp > nowMs + SKEW_MS) return 'skew';
  const hash = createHash('sha256').update(serverCanonical({ projectId, runId, seq: body.seq, heartbeat: body.heartbeat, update: body.update }), 'utf8').digest('hex');
  let ok = false;
  try {
    ok = verify(null, Buffer.from(`qvrone.team-run.v1\n${deviceId}\n${workspaceId}\n${body.timestamp}\n${hash}`), publicKey, Buffer.from(String(body.signature), 'base64url'));
  } catch { ok = false; }
  return ok ? 'ok' : 'signature';
}

/**
 * A cloud that records every team message with the server's verdict at the moment it arrived, answers 200
 * {stored:true, lastSeq} when the server would store it and 401 otherwise. hold() keeps the next answers waiting until
 * release(); answer(call, n) may script the n-th answer: {status, body}, 'hang' (never answers) or 'throw'.
 */
function fakeCloud({ publicKey, now, answer }) {
  const calls = [];
  const gates = [];
  let holding = false;
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const call = { url, body, verdict: serverVerdict(url, body, publicKey(), now()), at: now() };
    calls.push(call);
    const scripted = answer ? answer(call, calls.length) : null;
    if (holding) await new Promise((r) => gates.push(r));
    if (scripted === 'hang') return new Promise(() => {});
    if (scripted === 'throw') throw new TypeError('fetch failed');
    if (scripted) return new Response(JSON.stringify(scripted.body ?? {}), { status: scripted.status });
    return call.verdict === 'ok'
      ? new Response(JSON.stringify({ stored: true, lastSeq: body.seq }), { status: 200 })
      : new Response(JSON.stringify({ error: 'Device request refused.' }), { status: 401 });
  };
  return { fetch, calls, hold: () => { holding = true; }, release: () => { holding = false; for (const g of gates.splice(0)) g(); } };
}

/**
 * The cloud as the server STORES a team run, written out here from team-runs.store.ts `storeTeam` (never from
 * team-share.mjs): the replay guard is one conditional `UPDATE ... SET last_seq = $seq ... WHERE last_seq < $seq`,
 * and a message that updates nothing answers 200 {stored: false, lastSeq}; a stored message sets reported_at to the
 * moment it arrived (clock_timestamp()) and ended_at ONCE (COALESCE) when the run's state is an ended one. Each call
 * records its verdict and its outcome ('stored' | 'late' | 'refused' | 'scripted <status>' | 'hang' | 'throw').
 * answer(call, n) scripts the n-th answer as fakeCloud does; null leaves it to the server.
 */
function serverCloud({ publicKey, now, answer }) {
  const runs = new Map(); // runId -> {lastSeq, state, update, reportedAt, endedAt, stores}
  const calls = [];
  const gates = [];
  let holding = false;
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const call = { url, body, verdict: serverVerdict(url, body, publicKey(), now()), at: now(), outcome: null };
    calls.push(call);
    const scripted = answer ? answer(call, calls.length) : null;
    if (holding) await new Promise((r) => gates.push(r));
    if (scripted === 'hang') { call.outcome = 'hang'; return new Promise(() => {}); }
    if (scripted === 'throw') { call.outcome = 'throw'; throw new TypeError('fetch failed'); }
    if (scripted) { call.outcome = `scripted ${scripted.status}`; return reply(scripted.status, scripted.body ?? {}); }
    if (call.verdict !== 'ok') { call.outcome = 'refused'; return reply(401, { error: 'Device request refused.' }); }
    const key = body.runId.toLowerCase();
    const run = runs.get(key) ?? { lastSeq: 0, state: null, update: null, reportedAt: null, endedAt: null, stores: 0 };
    runs.set(key, run);
    if (!(run.lastSeq < body.seq)) { call.outcome = 'late'; return reply(200, { stored: false, lastSeq: run.lastSeq }); }
    run.lastSeq = body.seq;
    run.state = body.update.run.state;
    run.update = body.update;
    run.reportedAt = call.at;
    if (ENDED.includes(run.state) && run.endedAt === null) run.endedAt = call.at;
    run.stores += 1;
    call.outcome = 'stored';
    return reply(200, { stored: true, lastSeq: body.seq });
  };
  return {
    fetch, calls, runs,
    run: (runId) => runs.get(runId.toLowerCase()) ?? null,
    /** The server already holds this run at this seq (as after a clock that ran ahead). */
    seed: (runId, lastSeq) => { runs.set(runId.toLowerCase(), { lastSeq, state: 'running', update: null, reportedAt: null, endedAt: null, stores: 0 }); },
    hold: () => { holding = true; },
    release: () => { holding = false; for (const g of gates.splice(0)) g(); },
  };
}

/** Waits for a condition; a miss is an assertion failure (never a test timeout). */
async function until(cond, what, ms = 2_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`waited ${ms} ms for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}


function editPiece(id, over = {}) {
  return {
    id, kind: 'edit', doText: `Build part ${id} of the login page`, writes: { names: [`src/${id}.tsx`], count: 1 }, wave: 1, after: [],
    family: 'claude', askedModel: 'opus', confirmedModel: 'opus', attempt: 1, state: 'working', startedAt: T0 - 60_000, endedAt: null,
    changed: [], changedCount: 0, outside: [],
    check: { kind: 'npm test', digest16: '0123456789abcdef', where: 'worktree', exit: null, timedOut: false },
    uncheckedWhy: null, mergeState: 'not_applicable', restorePoint: false, stopWord: null, blockedBy: null,
    reviewText: null, reviewedWhat: null, reviewRefusals: 0,
    ...over,
  };
}
function reviewPiece(id, over = {}) {
  return {
    id, kind: 'review', doText: 'Review the files before the edits', reads: { names: ['src/p1.tsx', 'src/p2.tsx'], count: 2 }, wave: 1,
    after: [], family: 'antigravity', askedModel: 'gemini-4-hydrogen-low', confirmedModel: 'gemini-4-hydrogen-low', attempt: 1,
    state: 'working', startedAt: T0 - 50_000, endedAt: null, changed: [], changedCount: 0, outside: [],
    check: { kind: 'none', digest16: null, where: 'none', exit: null, timedOut: false },
    uncheckedWhy: null, mergeState: 'not_applicable', restorePoint: false, stopWord: null, blockedBy: null,
    reviewText: null, reviewedWhat: 'files', reviewRefusals: 0,
    ...over,
  };
}
/** The NeSy member's row, as the CLI's reporter sends it (team-host.mjs hostMember). */
const HOST_ROW = Object.freeze({ index: 6, family: 'scarloop', askedModel: 'acp:claude:sonnet', role: 'host', capability: Object.freeze({ edit: 'no', reason: 'host_computer_use' }), pieces: Object.freeze([]) });
function snapshot(runOver = {}, pieces) {
  return {
    run: {
      goalSaid: 'Add a login page', mode: 'parallel in worktrees', engine: 'worktrees', workItemId: null, state: 'running',
      wholeCheck: null, editPassed: 0, editTotal: 2, reviewDone: 0, reviewTotal: 1, ...runOver,
    },
    members: [
      { index: 0, family: 'claude', askedModel: 'opus', role: 'edit', capability: { edit: 'yes', reason: 'claude_confined' }, pieces: ['p1'] },
      { index: 1, family: 'claude', askedModel: 'sonnet', role: 'edit', capability: { edit: 'yes', reason: 'claude_confined' }, pieces: ['p2'] },
      { index: 2, family: 'antigravity', askedModel: 'gemini-4-hydrogen-low', role: 'review', capability: { edit: 'no', reason: 'agy_reads_by_commands' }, pieces: ['r1'] },
      HOST_ROW, // Every report holds the NeSy member; the harness refuses one without it
    ],
    pieces: pieces ?? [editPiece('p1'), editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }), reviewPiece('r1')],
  };
}
const goals = (calls) => calls.map((c) => c.body.update.run.goalSaid);
/** The run's last snapshot (an ended state, every piece finished). */
function finalSnapshot(state = 'done') {
  return snapshot({ state, editPassed: 2, reviewDone: 1 }, [
    editPiece('p1', { state: 'passed', endedAt: T0 }), editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet', state: 'passed', endedAt: T0 }),
    reviewPiece('r1', { state: 'reviewed', endedAt: T0 }),
  ]);
}
/**
 * What the harness sends for a snapshot whose pieces have no run it recorded (no cancel token it started): each piece
 * with its member's family and NO confirmed model (the CLI's say is never used for either).
 */
const filledWithoutRecord = (u) => ({ ...u, pieces: u.pieces.map((p) => ({ ...p, family: u.members.find((m) => m.pieces.includes(p.id))?.family ?? p.family, confirmedModel: null })) });

/** A secret shape the real outbound scan flags (checked against the scan itself, as team-route.test.mjs does). */
function flaggedSecret(scan) {
  const candidates = [
    'AKIA' + 'QX7Z4MPLW2RT9KDB',
    'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    'sk-ant-api03-' + 'Zx9'.repeat(30),
  ];
  for (const c of candidates) if (!scan('deploy with ' + c).ok) return c;
  return null;
}
const runtimeScan = async () => (await import('../dist/runtime.mjs')).scanOutboundBody;

// ─── The sender on its own (fake clock, fake cloud) ─────────────────────────────

// `server` uses serverCloud (the replay guard); `sleep(ms)` may hold a sleep before the clock moves; `extra` goes to
// createTeamSharer as given (windows injected short, a seq store).
function sharerWorld({ answer, sendTimeoutMs, signIn, server = false, sleep, extra = {} } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let clock = T0;
  const sleeps = [];
  const cloud = (server ? serverCloud : fakeCloud)({ publicKey: () => publicKey, now: () => clock, answer });
  const sharer = createTeamSharer({
    signIn: signIn ?? { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: DEVICE },
    privateKey, fetch: cloud.fetch, now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); if (sleep) await sleep(ms); clock += ms; },
    ...(sendTimeoutMs ? { sendTimeoutMs } : {}),
    ...extra,
  });
  return { sharer, cloud, sleeps, publicKey, privateKey, advance: (ms) => { clock += ms; }, now: () => clock };
}

test('U1 a snapshot is signed with the device key over the team prefix, every id in lowercase, and the server\'s own check accepts it', async () => {
  const w = sharerWorld({ signIn: { apiOrigin: 'https://api.example.test', workspaceId: WS.toUpperCase(), deviceId: DEVICE.toUpperCase() } });
  const answer = w.sharer.submit({ runId: RUN.toUpperCase(), projectId: PROJECT.toUpperCase(), update: snapshot() });
  assert.deepEqual(answer, { queued: true, notSent: 0 });
  await w.sharer.settled();
  assert.equal(w.cloud.calls.length, 1);
  const [c] = w.cloud.calls;
  assert.equal(c.verdict, 'ok', 'the server would store it (ids signed as the server reads them: lowercase)');
  assert.equal(c.url, `https://api.example.test/api/computers/devices/${DEVICE}/team`);
  assert.deepEqual(Object.keys(c.body).sort(), BODY_KEYS);
  assert.equal(c.body.workspaceId, WS);
  assert.equal(c.body.projectId, PROJECT);
  assert.equal(c.body.runId, RUN);
  assert.equal(c.body.heartbeat, false);
  assert.equal(c.body.timestamp, T0);
  assert.ok(Number.isSafeInteger(c.body.seq) && c.body.seq >= T0, 'seq = max(previous + 1, ms since the epoch)');
  assert.deepEqual(c.body.update, snapshot());
  // Its own prefix: the same digest under the progress prefix is not this signature.
  const hash = createHash('sha256').update(serverCanonical({ projectId: PROJECT, runId: RUN, seq: c.body.seq, heartbeat: false, update: c.body.update })).digest('hex');
  assert.equal(verify(null, Buffer.from(`qvrone.code-progress.v1\n${DEVICE}\n${WS}\n${T0}\n${hash}`), w.publicKey, Buffer.from(c.body.signature, 'base64url')), false);
  assert.deepEqual(w.sharer.view(RUN.toUpperCase()), { sent: 1, notSent: 0, lastStatus: 200 });
});

test('U2 signed when it is SENT, not when it is queued: a snapshot that waited 90 s behind a slow cloud still passes the 60 s skew check', async () => {
  const w = sharerWorld();
  w.cloud.hold();
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'first' }) });
  await until(() => w.cloud.calls.length === 1, 'the first send');
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'second' }) }); // queued at T0
  w.advance(90_000); // the cloud took 90 s to answer the first send
  w.cloud.release();
  await w.sharer.settled();
  assert.deepEqual(goals(w.cloud.calls), ['first', 'second']);
  const second = w.cloud.calls[1];
  assert.equal(second.verdict, 'ok', 'the server stores it (a timestamp taken at queue time would be 90 s stale: refused for skew)');
  assert.equal(second.body.timestamp, T0 + 90_000, 'the timestamp is the moment it was sent');
  assert.ok(second.body.seq > w.cloud.calls[0].body.seq);
  assert.deepEqual(w.sharer.view(RUN), { sent: 2, notSent: 0, lastStatus: 200 });
});

test('U3 only the newest waiting snapshot of a run is sent: four snapshots while the cloud is busy make two sends, the first and the last', async () => {
  const w = sharerWorld();
  w.cloud.hold();
  const answers = [];
  for (const goal of ['one', 'two', 'three', 'four']) {
    answers.push(w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: goal }) }));
    if (goal === 'one') await until(() => w.cloud.calls.length === 1, 'the first send');
  }
  assert.ok(answers.every((a) => a.queued === true && a.notSent === 0), JSON.stringify(answers));
  w.advance(10_000);
  w.cloud.release();
  await w.sharer.settled();
  assert.deepEqual(goals(w.cloud.calls), ['one', 'four'], 'two and three were replaced while they waited, never sent');
  assert.ok(w.cloud.calls.every((c) => c.verdict === 'ok'));
  assert.deepEqual(w.sharer.view(RUN), { sent: 2, notSent: 0, lastStatus: 200 }, 'a replaced snapshot is not an update lost');
});

test('U4 at most one send per run every 5 s, and another run is not held back by it', async () => {
  const w = sharerWorld();
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'a1' }) });
  await w.sharer.settled();
  w.advance(1_000);
  w.sharer.submit({ runId: OTHER_RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'b1' }) });
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'a2' }) });
  await w.sharer.settled();
  const at = Object.fromEntries(w.cloud.calls.map((c) => [c.body.update.run.goalSaid, c.body.timestamp]));
  assert.deepEqual(at, { a1: T0, b1: T0 + 1_000, a2: T0 + RUN_GAP_MS }, 'b1 at once; a2 5 s after a1, signed when it went');
  assert.ok(w.sleeps.includes(RUN_GAP_MS - 1_000), JSON.stringify(w.sleeps));
  assert.ok(w.cloud.calls.every((c) => c.verdict === 'ok'));
});

test('U5 one computer sends at most 30 team messages a minute, across all its runs', async () => {
  const w = sharerWorld();
  const runs = Array.from({ length: PER_MINUTE + 1 }, (_, i) => `55555555-5555-4555-8555-${String(i).padStart(12, '0')}`);
  for (const runId of runs) w.sharer.submit({ runId, projectId: PROJECT, update: snapshot() });
  await w.sharer.settled();
  const times = w.cloud.calls.map((c) => c.body.timestamp).sort((a, b) => a - b);
  assert.equal(times.length, PER_MINUTE + 1);
  assert.equal(times.filter((t) => t === T0).length, PER_MINUTE);
  assert.ok(times[PER_MINUTE] >= T0 + 60_000, `the 31st waited for the minute: ${times[PER_MINUTE] - T0} ms`);
  assert.ok(w.cloud.calls.every((c) => c.verdict === 'ok'));
});

test('U6 a cloud that never answers is given up at the send deadline, counted as not sent, and the next snapshot still goes', async () => {
  const w = sharerWorld({ sendTimeoutMs: 50, answer: (_c, n) => (n === 1 ? 'hang' : null) });
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'lost' }) });
  await until(() => w.sharer.view(RUN)?.notSent === 1, 'the hung send to be given up', 3_000);
  w.advance(10_000);
  const answer = w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'next' }) });
  assert.deepEqual(answer, { queued: true, notSent: 1 }, 'the answer tells the CLI one update was not sent');
  await w.sharer.settled();
  assert.deepEqual(goals(w.cloud.calls), ['lost', 'next']);
  assert.deepEqual(w.sharer.view(RUN), { sent: 1, notSent: 1, lastStatus: 200 });
});

test('U7 a refusal, a {stored:false} answer and a network failure each count as not sent; the next answer says how many', async () => {
  // {stored:false} is sent once more above the server's lastSeq; answered {stored:false} again, it is one update not
  // sent (two posts). So the second snapshot takes the 2nd and 3rd answers.
  const replies = [{ status: 401, body: { error: 'Device request refused.' } }, { status: 200, body: { stored: false, lastSeq: 9 } },
    { status: 200, body: { stored: false, lastSeq: 9 } }, 'throw', null];
  const w = sharerWorld({ answer: (_c, n) => replies[n - 1] });
  for (let i = 0; i < 4; i += 1) {
    const answer = w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: `s${i}` }) });
    assert.deepEqual(answer, { queued: true, notSent: i });
    await w.sharer.settled();
    w.advance(RUN_GAP_MS + 1_000);
  }
  assert.deepEqual(goals(w.cloud.calls), ['s0', 's1', 's1', 's2', 's3'], 'the {stored:false} snapshot was sent once more, and only once');
  assert.deepEqual(w.sharer.view(RUN), { sent: 1, notSent: 3, lastStatus: 200 });
});

test('U8 text is scanned before signing: a secret in the goal, a piece\'s do or a review is withheld; secret-looking names are left out; control characters and caps', async () => {
  const scan = await runtimeScan();
  const secret = flaggedSecret(scan);
  assert.ok(secret, 'one of the candidate secrets is flagged by the outbound scan');
  const raw = snapshot({ goalSaid: 'deploy with ' + secret }, [
    editPiece('p1', {
      doText: 'set the key ' + secret,
      writes: { names: ['src/p1.tsx', '.env', `keys/${secret}.txt`, 'deploy/server.pem', 'a\u0007b.js'], count: 5 },
      changed: [{ path: 'src/p1.tsx', change: 'modified' }, { path: '.env.local', change: 'modified' }, { path: '.git/config', change: 'modified' }], changedCount: 3,
      outside: ['id_ed25519', 'docs/a.md', 'x'.repeat(301)],
    }),
    editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }),
    reviewPiece('r1', { state: 'reviewed', reviewText: 'Looks fine.\r\n\tBut the key ' + secret + ' is in the code.', reads: { names: ['src/p1.tsx', 'deploy/signing.key'], count: 2 } }),
  ]);
  const before = JSON.stringify(raw);
  const { update } = cleanUpdate(raw, scan);
  assert.equal(JSON.stringify(raw), before, 'the input is not changed: the cleaned snapshot is a copy');
  assert.equal(JSON.stringify(update).includes(secret), false, 'the secret is in no field');
  assert.equal(update.run.goalSaid, WITHHELD);
  assert.equal(update.pieces[0].doText, WITHHELD);
  assert.equal(update.pieces[2].reviewText, WITHHELD);
  assert.equal(update.pieces[1].doText, 'Build part p2 of the login page', 'a clean text is kept as it was');
  assert.deepEqual(update.pieces[0].writes, { names: ['src/p1.tsx'], count: 5 }, 'secret-looking and odd names left out, the count kept');
  assert.deepEqual(update.pieces[0].changed, [{ path: 'src/p1.tsx', change: 'modified' }]);
  assert.equal(update.pieces[0].changedCount, 3);
  assert.deepEqual(update.pieces[0].outside, ['docs/a.md']);
  assert.deepEqual(update.pieces[2].reads, { names: ['src/p1.tsx'], count: 2 });

  const long = snapshot({ goalSaid: '  first\u0000\u0001line\r\nsecond\tline  ' + 'g'.repeat(400) }, [
    editPiece('p1', { doText: 'do\u001bthis ' + 'd'.repeat(300) }),
    editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }),
    reviewPiece('r1', { state: 'reviewed', reviewText: 'Keep\tthis\nline\r\u0007 and ' + 'r'.repeat(3000) }),
  ]);
  const cut = cleanUpdate(long, scan).update;
  assert.ok(cut.run.goalSaid.startsWith('first line second line '), JSON.stringify(cut.run.goalSaid.slice(0, 40)));
  assert.equal(cut.run.goalSaid.length, GOAL_MAX);
  assert.ok(cut.pieces[0].doText.startsWith('do this '));
  assert.equal(cut.pieces[0].doText.length, DO_MAX);
  assert.ok(cut.pieces[2].reviewText.startsWith('Keep\tthis\nline and '), 'a review keeps tabs and new lines; \\r and other controls go');
  assert.equal(cut.pieces[2].reviewText.length, REVIEW_MAX);
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\u0000-\u001f\u007f]/.test(cut.run.goalSaid + cut.pieces[0].doText), false);
});

test('U9 a scanner that throws, answers nothing or is missing withholds every text and every name (it never lets one through)', () => {
  for (const scan of [() => { throw new Error('scanner broke'); }, () => undefined, null]) {
    const { update } = cleanUpdate(snapshot({ goalSaid: 'plain words' }), scan);
    assert.equal(update.run.goalSaid, WITHHELD);
    assert.ok(update.pieces.every((p) => p.doText === WITHHELD), JSON.stringify(update.pieces.map((p) => p.doText)));
    assert.deepEqual(update.pieces[0].writes, { names: [], count: 1 });
  }
});

test('U10 a send that throws before it reaches the cloud is counted as not sent, and the snapshot waiting behind it still goes (review m2)', async () => {
  const w = sharerWorld();
  // A value with no JSON form makes the signing step throw (a stand-in for any throw inside the send).
  const broken = snapshot({ goalSaid: 'breaks' });
  broken.run.extra = 10n;
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: broken });
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ goalSaid: 'after' }) });
  await w.sharer.settled();
  assert.deepEqual(goals(w.cloud.calls), ['after'], 'the waiting snapshot was sent after the throw');
  assert.deepEqual(w.sharer.view(RUN), { sent: 1, notSent: 1, lastStatus: 200 }, 'the throw is an update not sent, never a silent one');
  assert.deepEqual(w.sharer.submit({ runId: RUN, projectId: PROJECT, update: broken }).notSent, 1);
  await w.sharer.settled();
  assert.equal(w.sharer.view(RUN).notSent, 2);
});

/** A clock whose sleeps resolve only when the test moves time to them, one at a time, in order. */
function fakeTimers(start) {
  let clock = start;
  const waiters = [];
  return {
    now: () => clock,
    advance: (ms) => { clock += ms; },
    sleep: (ms) => new Promise((resolve) => waiters.push({ at: clock + ms, resolve })),
    async runAll() {
      for (let i = 0; i < 10_000; i += 1) {
        await new Promise((r) => setImmediate(r));
        if (!waiters.length) return;
        waiters.sort((a, b) => a.at - b.at);
        const next = waiters.shift();
        clock = Math.max(clock, next.at);
        next.resolve();
      }
      assert.fail('the sleeps never settled');
    },
  };
}

test('U11 the 30-a-minute limit holds when one slot frees for several waiting runs: each re-checks after its sleep (review m4)', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const timers = fakeTimers(T0);
  const cloud = fakeCloud({ publicKey: () => publicKey, now: timers.now });
  const sharer = createTeamSharer({ signIn: { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: DEVICE }, privateKey, fetch: cloud.fetch, now: timers.now, sleep: timers.sleep });
  const runAt = (i) => `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`;
  for (let i = 0; i < PER_MINUTE; i += 1) { sharer.submit({ runId: runAt(i), projectId: PROJECT, update: snapshot() }); timers.advance(1); }
  for (let i = PER_MINUTE; i < PER_MINUTE + 3; i += 1) sharer.submit({ runId: runAt(i), projectId: PROJECT, update: snapshot() }); // all three wait
  await timers.runAll();
  await sharer.settled();
  const times = cloud.calls.map((c) => c.body.timestamp).sort((a, b) => a - b);
  assert.equal(times.length, PER_MINUTE + 3);
  const most = Math.max(...times.map((t) => times.filter((u) => u > t - 60_000 && u <= t).length));
  assert.ok(most <= PER_MINUTE, `${most} sends in one minute: ${times.slice(-4).map((t) => t - T0).join(', ')} ms after T0`);
});

test('U12 a cut never splits a character: a trailing half pair is dropped and a lone half anywhere becomes U+FFFD, so what the server stores reads back as what was signed (review m1)', async () => {
  const scan = await runtimeScan();
  const emoji = '\u{1F600}';
  const raw = snapshot({ goalSaid: 'g'.repeat(GOAL_MAX - 1) + emoji }, [
    editPiece('p1', { doText: 'd'.repeat(DO_MAX - 1) + emoji, writes: { names: ['src/p1.tsx', 'src/bad\ud800name.tsx'], count: 2 } }),
    editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet', doText: 'a lone \udc00 half' }),
    reviewPiece('r1', { state: 'reviewed', reviewText: 'r'.repeat(REVIEW_MAX - 1) + emoji }),
  ]);
  const { update } = cleanUpdate(raw, scan);
  assert.equal(update.run.goalSaid, 'g'.repeat(GOAL_MAX - 1), 'the half emoji at the cap is dropped, not kept as a lone half');
  assert.equal(update.pieces[0].doText, 'd'.repeat(DO_MAX - 1));
  assert.equal(update.pieces[2].reviewText, 'r'.repeat(REVIEW_MAX - 1));
  assert.equal(update.pieces[1].doText, 'a lone \ufffd half');
  assert.deepEqual(update.pieces[0].writes, { names: ['src/p1.tsx'], count: 2 }, 'a name with a lone half is left out');
  // What Postgres stores is UTF-8: every string must read back from UTF-8 exactly as signed.
  const strings = [];
  const walk = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x); };
  walk(update);
  for (const s of strings) assert.equal(Buffer.from(s, 'utf8').toString('utf8'), s, JSON.stringify(s.slice(-12)));
  assert.equal(cleanUpdate(snapshot({ goalSaid: 'ship it ' + emoji }), scan).update.run.goalSaid, 'ship it ' + emoji, 'a text that fits keeps its emoji whole');
});

// ─── Through a real harness on a temp socket ───────────────────────────────────

/** One POST written by hand on the socket (from acp-codes-helpers.mjs rawPost): the answer is read even when the harness cuts the request. */
function rawPost(socketPath, path, payload) {
  return new Promise((resolve) => {
    const s = connect(socketPath);
    let data = '';
    let settled = false;
    s.setEncoding('utf8');
    s.on('data', (c) => { data += c; });
    s.on('error', () => { /* the harness cut the request; what it answered first is in data */ });
    s.on('close', () => {
      if (settled) return;
      settled = true;
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      const at = data.indexOf('\r\n\r\n');
      const rest = at >= 0 ? data.slice(at + 4) : '';
      const a = rest.indexOf('{');
      const b = rest.lastIndexOf('}');
      let body = {};
      try { body = a >= 0 && b > a ? JSON.parse(rest.slice(a, b + 1)) : {}; } catch { body = {}; }
      resolve({ status: m ? Number(m[1]) : 0, body });
    });
    s.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n`);
    // In 16 KB pieces, stopping once the harness has answered: a write after it cut the request (EPIPE) would drop its answer.
    const bytes = Buffer.from(payload);
    const more = (at) => { if (at >= bytes.length || data !== '' || s.destroyed) return; s.write(bytes.subarray(at, at + 16 * 1024), () => setImmediate(() => more(at + 16 * 1024))); };
    more(0);
  });
}

/** A full-size team: 5 edit members and 1 reviewer, 6 edit pieces and 1 review piece, every text and list at its cap. */
function fullSizeSnapshot() {
  const words = (n, w) => w.repeat(Math.ceil(n / w.length)).slice(0, n);
  const names = (p) => Array.from({ length: 8 }, (_, j) => `src/features/login/components/${p}/field-${j}-validation-rule.tsx`);
  const edits = Array.from({ length: 6 }, (_, i) => editPiece(`e${i + 1}`, {
    doText: words(DO_MAX, `Build part e${i + 1} of the login form and its checks. `),
    askedModel: i % 2 ? 'sonnet' : 'opus', confirmedModel: i % 2 ? 'sonnet' : 'opus',
    writes: { names: names(`e${i + 1}`), count: 8 },
    changed: names(`e${i + 1}`).map((path) => ({ path, change: 'modified' })), changedCount: 8,
    outside: names(`e${i + 1}-other`),
  }));
  const review = reviewPiece('r1', { state: 'reviewed', reads: { names: names('e1'), count: 8 },
    reviewText: words(REVIEW_MAX, 'The change in the login form reads well and the checks cover the empty field. ') });
  const update = snapshot({ editTotal: 6, reviewTotal: 1 }, [...edits, review]);
  update.members = [
    ...Array.from({ length: 5 }, (_, i) => ({ index: i, family: 'claude', askedModel: i % 2 ? 'sonnet' : 'opus', role: 'edit',
      capability: { edit: 'yes', reason: 'claude_confined' }, pieces: i === 0 ? ['e1', 'e6'] : [`e${i + 1}`] })),
    { index: 5, family: 'antigravity', askedModel: 'gemini-4-hydrogen-low', role: 'review', capability: { edit: 'no', reason: 'agy_reads_by_commands' }, pieces: ['r1'] },
    HOST_ROW,
  ];
  return update;
}

// `server` uses serverCloud; `start` sets the clock; `sleep(ms)` may hold a harness sleep before the clock moves;
// `extraDeps` go to startHarness. restart(at) stops the harness and starts a new one on the SAME home (keychain,
// sharing, seq file), the clock set to `at`; tickTeam() calls the harness's own team timer (the one interval
// registered at TICK_MS and not cleared), never a test seam.
async function teamHarness({ deviceId = DEVICE, answer, server = false, start = T0, sleep, extraDeps = {} } = {}) {
  const home = tempHome();
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-team-home-')));
  let clock = start;
  let plannerOpen = 0;
  let publicKey = null;
  const cloud = (server ? serverCloud : fakeCloud)({ publicKey: () => publicKey, now: () => clock, answer });
  const others = [];
  const fetch = async (url, init) => {
    if (/\/team$/.test(url)) return cloud.fetch(url, init);
    others.push(url);
    if (/\/pairings\/redeem$/.test(url)) return new Response(JSON.stringify({ deviceId, workspaceId: WS, pairedAt: 1 }), { status: 201 });
    if (/\/heartbeat$/.test(url)) return new Response(null, { status: 204 });
    if (/\/progress$/.test(url)) return new Response(JSON.stringify({ stored: true }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const opts = { home, homeDir, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = { ...makeDeps(opts), sleep: async (ms) => { if (sleep) await sleep(ms); clock += ms; }, plannerLive: () => plannerOpen, ...extraDeps };
  let h = await startHarness(deps);
  publicKey = h.publicKey;
  const project = join(homeDir, 'project');
  mkdirSync(project);
  const req = (method, path, body, timeoutMs) => harnessRequest(h.socketPath, method, path, body, timeoutMs);
  return {
    get h() { return h; }, cloud, project, homeDir, home, others, deps,
    share: (folder, enabled) => req('PUT', '/v1/progress-share', { folder, projectId: PROJECT, workItemId: null, enabled }),
    report: (body, timeoutMs) => req('POST', '/v1/team-report', body, timeoutMs),
    openPlanner: (n) => { plannerOpen = n; },
    advance: (ms) => { clock += ms; },
    now: () => clock,
    async restart(at) {
      await h.stop();
      if (at !== undefined) clock = at;
      h = await startHarness(deps);
      publicKey = h.publicKey;
    },
    tickTeam() {
      const live = deps.timers.filter((x) => x.ms === TICK_MS && !x.cleared);
      assert.equal(live.length, 1, `the harness registers one team timer every ${TICK_MS} ms (and clears it when it stops): ${live.length}`);
      live[0].fn();
    },
    stop: () => h.stop(),
  };
}

test('H0 the route is listed, on the side refused while a planner is open', () => {
  const r = ROUTES.find((x) => x.method === 'POST' && x.path === '/v1/team-report');
  assert.ok(r, 'POST /v1/team-report is in ROUTES');
  assert.equal(r.planner, 'refuse');
  assert.equal(r.route, 'team-report');
});

test('H1 a hand-made update on a shared folder lands: the project from progress-share.json, signed when sent, the server\'s own check passes', async (t) => {
  const w = await teamHarness({ deviceId: DEVICE.toUpperCase() });
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  // The run's folder named through a link: the harness maps it by its real path, as the sharing choice was kept.
  const link = join(w.homeDir, 'via-link');
  symlinkSync(w.project, link);
  const update = snapshot();
  const r = await w.report({ runId: RUN.toUpperCase(), folder: link, update, pieceRuns: { p1: 'token-1', p2: 'token-2', r1: 'token-3' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { queued: true, notSent: 0 });
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 1);
  const [c] = w.cloud.calls;
  assert.equal(c.verdict, 'ok', 'the server would store it');
  assert.equal(c.url, `https://api.example.test/api/computers/devices/${DEVICE}/team`);
  assert.equal(c.body.projectId, PROJECT, 'the project comes from progress-share.json');
  assert.equal(c.body.runId, RUN);
  assert.equal(c.body.workspaceId, WS);
  assert.equal(c.body.timestamp, T0);
  // The tokens are none this harness started, so each piece carries its member's family and no confirmed model.
  assert.deepEqual(c.body.update, filledWithoutRecord(update), 'nothing to withhold: the snapshot as the CLI sent it, family and confirmed model filled by the harness');
  // A second snapshot of the same run 2 s later waits for the 5 s gap and is signed when it goes.
  w.advance(2_000);
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: snapshot({ state: 'running', editPassed: 1 }) })).body, { queued: true, notSent: 0 });
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 2);
  assert.equal(w.cloud.calls[1].verdict, 'ok');
  assert.equal(w.cloud.calls[1].body.timestamp, T0 + RUN_GAP_MS);
});

test('H2 a folder that is not shared, or no longer shared, answers 409 NOT_SHARED and sends nothing; a bad body is 400', async (t) => {
  const w = await teamHarness();
  t.after(() => w.stop());
  const body = { runId: RUN, folder: w.project, update: snapshot() };
  let r = await w.report(body);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'NOT_SHARED');
  const outside = mkdtempSync(join(tmpdir(), 'scarloop-team-outside-'));
  assert.equal((await w.report({ ...body, folder: outside })).body.code, 'NOT_SHARED', 'a folder outside the home folder is never shared');
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.equal((await w.report(body)).status, 200);
  await w.h.teamSettled();
  assert.equal((await w.share(w.project, false)).status, 200);
  w.advance(10_000);
  r = await w.report({ ...body, update: snapshot({ goalSaid: 'after sharing was turned off' }) });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'NOT_SHARED');
  for (const bad of [{ ...body, runId: 'not-a-uuid' }, { ...body, folder: 'relative/path' }, { ...body, update: null },
    { ...body, update: { run: {}, members: [], pieces: [] } }, { ...body, update: { ...snapshot(), pieces: 'p1' } }, 'text']) {
    const answer = await w.report(bad);
    assert.equal(answer.status, 400, JSON.stringify(bad).slice(0, 80));
    assert.equal(answer.body.code, 'BAD_REQUEST');
  }
  await w.h.teamSettled();
  assert.deepEqual(goals(w.cloud.calls), ['Add a login page'], 'only the snapshot of the shared folder was sent');
});

test('H3 while a planner is open the route answers 409 PLANNER_OPEN and sends nothing; the next snapshot repairs it', async (t) => {
  const w = await teamHarness();
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  w.openPlanner(1);
  const r = await w.report({ runId: RUN, folder: w.project, update: snapshot({ goalSaid: 'while planning' }) });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'PLANNER_OPEN');
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 0, 'nothing was sent while the planner was open');
  w.openPlanner(0);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).status, 200);
  await w.h.teamSettled();
  assert.deepEqual(goals(w.cloud.calls), ['Add a login page']);
});

test('H4 through the harness: a secret in the goal, a do or a review is sent withheld; one where no text belongs stops the snapshot (400 OUTBOUND_SECRET); the secret never reaches the cloud', async (t) => {
  const scan = await runtimeScan();
  const secret = flaggedSecret(scan);
  assert.ok(secret);
  const w = await teamHarness();
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  const update = snapshot({ goalSaid: 'deploy with ' + secret }, [
    editPiece('p1', { doText: 'use ' + secret }),
    editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }),
    reviewPiece('r1', { state: 'reviewed', reviewText: 'the key ' + secret + ' is in src/p1.tsx' }),
  ]);
  const r = await w.report({ runId: RUN, folder: w.project, update });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 1);
  const [c] = w.cloud.calls;
  assert.equal(c.verdict, 'ok');
  assert.equal(c.body.update.run.goalSaid, WITHHELD);
  assert.equal(c.body.update.pieces[0].doText, WITHHELD);
  assert.equal(c.body.update.pieces[2].reviewText, WITHHELD);
  // A secret in a field that is not text (a model id): it cannot be withheld in place, so the snapshot is not sent.
  w.advance(10_000);
  const odd = snapshot({}, [editPiece('p1', { askedModel: secret, confirmedModel: secret }), editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }), reviewPiece('r1')]);
  const refused = await w.report({ runId: RUN, folder: w.project, update: odd });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'OUTBOUND_SECRET');
  assert.equal(JSON.stringify(refused.body).includes(secret), false, 'the secret is never echoed');
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 1, 'the snapshot with the secret was not sent');
  assert.equal(JSON.stringify(w.cloud.calls).includes(secret), false, 'the secret never reached the cloud');
});

test('H5 the route answers before the cloud does: a cloud that holds the send does not hold the CLI', async (t) => {
  const w = await teamHarness();
  t.after(async () => { w.cloud.release(); await w.stop(); });
  assert.equal((await w.share(w.project, true)).status, 200);
  w.cloud.hold();
  const started = Date.now();
  const r = await w.report({ runId: RUN, folder: w.project, update: snapshot() }, 3_000);
  assert.equal(r.status, 200, 'answered while the send is still waiting on the cloud');
  assert.ok(Date.now() - started < 3_000);
  await until(() => w.cloud.calls.length === 1, 'the send to reach the cloud');
  w.cloud.release();
  await w.h.teamSettled();
  assert.equal(w.cloud.calls[0].verdict, 'ok');
});

test('H6 a full-size snapshot (6 edits and a review, every text and list at its cap, over 14 KB) is read, queued and sent (review M1)', async (t) => {
  const w = await teamHarness();
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  const update = fullSizeSnapshot();
  const body = { runId: RUN, folder: w.project, update };
  const bytes = Buffer.byteLength(JSON.stringify(body));
  assert.ok(bytes > 14 * 1024 && bytes < 256 * 1024, `the request is ${bytes} bytes`);
  const r = await w.report(body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { queued: true, notSent: 0 });
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 1);
  assert.equal(w.cloud.calls[0].verdict, 'ok');
  assert.deepEqual(w.cloud.calls[0].body.update, filledWithoutRecord(update), 'sent whole: nothing at its cap was cut or withheld (S3a-2: no run record, so no confirmed model)');
});

test('H7 the route reads a 200 KB body, and refuses one over 256 KB unread (413 BODY_TOO_LARGE naming the 256 KB limit, or the socket cut); nothing is sent (review M1)', async (t) => {
  const w = await teamHarness();
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  // Read whole (then refused for its shape, 400), so the limit in force is above 200 KB.
  const under = await rawPost(w.h.socketPath, '/v1/team-report', JSON.stringify({ runId: RUN, folder: w.project, update: null, pad: 'p'.repeat(200 * 1024) }));
  assert.equal(under.status, 400, JSON.stringify(under.body));
  assert.equal(under.body.code, 'BAD_REQUEST');
  const over = await rawPost(w.h.socketPath, '/v1/team-report', JSON.stringify({ runId: RUN, folder: w.project, update: fullSizeSnapshot(), pad: 'p'.repeat(256 * 1024) }));
  // The harness's shared body reader answers 413 and destroys the request in the same tick, so the answer is often cut
  // before it is flushed (status 0; harness-files.test.mjs allows the same). Either way the body was not read.
  assert.ok(over.status === 413 || over.status === 0, `over the limit: ${over.status} ${JSON.stringify(over.body)}`);
  if (over.status === 413) {
    assert.equal(over.body.code, 'BODY_TOO_LARGE');
    assert.equal(over.body.error, `body over ${256 * 1024} bytes`);
  }
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 0, 'the body over 256 KB was not read: nothing queued, nothing sent');
});

test('H8 one run is one queue whatever the case of its id: snapshots sent as RUN and run while the cloud is busy collapse to the newest (review m3)', async (t) => {
  const w = await teamHarness();
  t.after(async () => { w.cloud.release(); await w.stop(); });
  assert.equal((await w.share(w.project, true)).status, 200);
  w.cloud.hold();
  assert.equal((await w.report({ runId: RUN.toUpperCase(), folder: w.project, update: snapshot({ goalSaid: 'one' }) })).status, 200);
  await until(() => w.cloud.calls.length === 1, 'the first send');
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot({ goalSaid: 'two' }) })).status, 200);
  assert.equal((await w.report({ runId: RUN.toUpperCase(), folder: w.project, update: snapshot({ goalSaid: 'three' }) })).status, 200);
  w.advance(10_000);
  w.cloud.release();
  await w.h.teamSettled();
  assert.deepEqual(goals(w.cloud.calls), ['one', 'three'], 'two was replaced in the one queue of this run');
  assert.ok(w.cloud.calls.every((c) => c.verdict === 'ok' && c.body.runId === RUN));
});

// ─── S3a-2 (T17): durable seq, the liveness heartbeat, the final update, the run record ─────────────

const finals = (calls) => calls.filter((c) => ENDED.includes(c.body.update.run.state));
/** True when cond() held within ms (it never fails by itself: for "this must NOT happen yet" checks). */
async function within(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() <= end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return cond();
}

test('T17a {stored:false} is not sent: seq is raised above the server\'s lastSeq and the snapshot is sent once more, and only once (I29, B-C5)', async () => {
  const AHEAD = T0 + 3_600_000; // the server holds a seq from a clock that ran an hour ahead
  let script = null;
  const w = sharerWorld({ server: true, answer: (c, n) => (script ? script(c, n) : null) });
  w.cloud.seed(RUN, AHEAD);
  assert.deepEqual(w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ editPassed: 1 }) }), { queued: true, notSent: 0 });
  await w.sharer.settled();
  assert.deepEqual(w.cloud.calls.map((c) => c.outcome), ['late', 'stored'], 'answered {stored:false}, then sent once more and stored');
  assert.ok(w.cloud.calls[1].body.seq > AHEAD, `the second seq ${w.cloud.calls[1].body.seq} is above the server's lastSeq ${AHEAD}`);
  assert.ok(w.cloud.calls.every((c) => c.verdict === 'ok'));
  assert.equal(w.cloud.run(RUN).update.run.editPassed, 1, 'the snapshot is on the server');
  assert.deepEqual(w.sharer.view(RUN), { sent: 1, notSent: 0, lastStatus: 200 }, 'it landed: not an update lost');

  // Once more, never twice: the server's lastSeq runs ahead again before the second post → two posts, one update not sent.
  w.advance(RUN_GAP_MS);
  script = (c) => ({ status: 200, body: { stored: false, lastSeq: c.body.seq + 1_000 } });
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ editPassed: 2 }) });
  await w.sharer.settled();
  const [a, b, ...more] = w.cloud.calls.slice(2);
  assert.equal(more.length, 0, 'sent once more, not again');
  assert.ok(b.body.seq > a.body.seq + 1_000, 'the second post is above the lastSeq the first one was answered with');
  assert.deepEqual(w.sharer.view(RUN), { sent: 1, notSent: 1, lastStatus: 200 });

  // A lastSeq at Number.MAX_SAFE_INTEGER leaves no seq the server's schema takes: nothing more is posted, counted.
  w.advance(RUN_GAP_MS);
  script = () => ({ status: 200, body: { stored: false, lastSeq: Number.MAX_SAFE_INTEGER } });
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot({ editPassed: 2 }) });
  await w.sharer.settled();
  assert.equal(w.cloud.calls.length, 5, 'one post, then no seq above MAX_SAFE_INTEGER is ever sent');
  assert.ok(w.cloud.calls.every((c) => Number.isSafeInteger(c.body.seq)));
  assert.deepEqual(w.sharer.view(RUN), { sent: 1, notSent: 2, lastStatus: 0 });
});

test('T17b seq is kept on disk per run: a sharer started after a restart, on a clock stepped back a minute, sends above the last seq and lands on its first post (I29)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-team-seq-'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let clock = T0 + 60_000;
  const cloud = serverCloud({ publicKey: () => publicKey, now: () => clock });
  const sharerOn = () => createTeamSharer({ signIn: { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: DEVICE }, privateKey,
    fetch: cloud.fetch, now: () => clock, sleep: async (ms) => { clock += ms; }, seqStore: teamSeqStore(dir) });
  const first = sharerOn();
  first.submit({ runId: RUN, projectId: PROJECT, update: snapshot() });
  await first.settled();
  first.stop();
  const last = cloud.calls[0].body.seq;
  assert.equal(last, T0 + 60_000);
  clock = T0; // the computer's clock was stepped back a minute across the restart
  const second = sharerOn();
  second.submit({ runId: RUN.toUpperCase(), projectId: PROJECT, update: snapshot({ editPassed: 1 }) });
  await second.settled();
  assert.deepEqual(cloud.calls.map((c) => c.outcome), ['stored', 'stored'], 'the first post after the restart is stored on its own: no {stored:false}');
  assert.ok(cloud.calls[1].body.seq > last, `seq rose across the restart: ${cloud.calls[1].body.seq} > ${last}`);
  assert.equal(cloud.calls[1].body.timestamp, T0, 'signed with the clock as it is now');
  const onDisk = JSON.parse(readFileSync(join(dir, 'team-seq.json'), 'utf8'));
  assert.equal(onDisk.runs[RUN].seq, cloud.calls[1].body.seq, 'the file holds the seq last sent, under the lowercase run id');
});

test('T17c the seq file is bounded and safe to read: at most 50 runs (the least recently written dropped), read back by a new store; a damaged file reads as empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-team-seq-'));
  const runAt = (i) => `7777aaaa-7777-4777-8777-${String(i).padStart(12, '0')}`;
  const store = teamSeqStore(dir);
  for (let i = 0; i <= 50; i += 1) store.put(runAt(i), { seq: T0 + i, final: i === 50 });
  const again = teamSeqStore(dir);
  assert.equal(again.get(runAt(0)), null, 'the 51st run pushed out the least recently written');
  assert.deepEqual(again.get(runAt(1)), { seq: T0 + 1, final: false });
  assert.deepEqual(again.get(runAt(50).toUpperCase()), { seq: T0 + 50, final: true }, 'read by the lowercase id');
  assert.equal(Object.keys(JSON.parse(readFileSync(join(dir, 'team-seq.json'), 'utf8')).runs).length, 50);
  writeFileSync(join(dir, 'team-seq.json'), '{not json');
  assert.equal(teamSeqStore(dir).get(runAt(50)), null, 'a damaged file is read as empty (the clock and {stored:false} still heal the seq)');
});

test('T17d restart: a test-owned harness stopped and started again mid-run, on a clock stepped back a minute, sends the next snapshot above the last seq and it is stored on its first post; after the run ended, a late re-post across another restart is not sent (I29, CR-4)', async (t) => {
  const w = await teamHarness({ server: true, start: T0 + 60_000 });
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).body, { queued: true, notSent: 0 });
  await w.h.teamSettled();
  assert.equal(w.cloud.calls[0].outcome, 'stored');
  const before = w.cloud.calls[0].body.seq;
  await w.restart(T0); // stopped, and started again on the same home; the clock stepped back a minute
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: snapshot({ editPassed: 1 }) })).body, { queued: true, notSent: 0 });
  await w.h.teamSettled();
  assert.deepEqual(w.cloud.calls.slice(1).map((c) => c.outcome), ['stored'], 'stored on its first post after the restart (a seq kept in memory only is answered {stored:false})');
  assert.ok(w.cloud.calls[1].body.seq > before, `its seq rose: ${w.cloud.calls[1].body.seq} > ${before}`);
  assert.equal(w.cloud.run(RUN).update.run.editPassed, 1);

  // The run ends and its final lands. Another restart; then a late non-final re-post of the same run is not sent.
  w.advance(RUN_GAP_MS);
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: finalSnapshot() })).body, { queued: true, notSent: 0, finalSent: true });
  await w.restart(T0 + 20_000);
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: snapshot({ editPassed: 1 }) })).body, { queued: false, notSent: 0 });
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 3, 'nothing sent after the final, across a restart');
  assert.equal(w.cloud.run(RUN).state, 'done');
});

test('T17e killed CLI: a running run is heartbeated every 60 s only while the CLI posted within 90 s; once the CLI stops posting the heartbeats stop and the server\'s reported_at goes stale within 5 min + 90 s of the kill (D4, I15, M-2)', async (t) => {
  const w = await teamHarness({ server: true });
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).status, 200);
  await w.h.teamSettled();
  const tick = async () => { w.tickTeam(); await w.h.teamSettled(); };
  w.advance(HEARTBEAT_MS - 1_000);
  await tick();
  assert.equal(w.cloud.calls.length, 1, 'no heartbeat while something was sent within 60 s');
  w.advance(2_000); // T0 + 61 s: the CLI posted 61 s ago (alive), nothing was sent for 61 s
  await tick();
  assert.equal(w.cloud.calls.length, 2, 'a heartbeat');
  const [first, beat] = w.cloud.calls;
  assert.equal(beat.body.heartbeat, true);
  assert.equal(beat.verdict, 'ok');
  assert.equal(beat.outcome, 'stored', 'the server stores it: reported_at moves');
  assert.deepEqual(beat.body.update, first.body.update, 'the same body: the newest snapshot the CLI posted');
  assert.ok(beat.body.seq > first.body.seq);
  // The CLI posts once more at T0 + 70 s, then it is killed and never posts again; the harness's timer goes on every 10 s.
  w.advance(9_000);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot({ editPassed: 1 }) })).status, 200);
  await w.h.teamSettled();
  const killedAt = w.now();
  const end = killedAt + LIVENESS_MS + STALE_MS + TICK_MS;
  while (w.now() < end) { w.advance(TICK_MS); await tick(); }
  const after = w.cloud.calls.filter((c) => c.at > killedAt);
  assert.ok(after.every((c) => c.body.heartbeat === true && c.at - killedAt <= LIVENESS_MS),
    `every send after the kill is a heartbeat within 90 s of the CLI's last post: ${after.map((c) => (c.at - killedAt) / 1000).join(', ')} s`);
  assert.equal(after.length, 1, 'one heartbeat after the kill (60 s after the last send), then none');
  const run = w.cloud.run(RUN);
  assert.ok(run.reportedAt + STALE_MS <= killedAt + LIVENESS_MS + STALE_MS, 'the card reads "no news since" within 5 minutes + 90 s of the kill');
  assert.ok(w.now() - run.reportedAt > STALE_MS, `reported_at is ${(w.now() - run.reportedAt) / 1000} s old at the end: stale`);
});

test('T17f dropped final: the final update is dropped once (a 429) and still lands on its second try; the route answers finalSent: true only then (I15b)', async (t) => {
  let drops = 1;
  const w = await teamHarness({ server: true, answer: (c) => (ENDED.includes(c.body.update.run.state) && drops-- > 0 ? { status: 429, body: { error: 'Too many device requests.' } } : null) });
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).status, 200);
  await w.h.teamSettled();
  w.advance(RUN_GAP_MS);
  const r = await w.report({ runId: RUN, folder: w.project, update: finalSnapshot() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { queued: true, notSent: 0, finalSent: true });
  const f = finals(w.cloud.calls);
  assert.deepEqual(f.map((c) => c.outcome), ['scripted 429', 'stored'], 'dropped once, then landed: two tries');
  assert.ok(f.every((c) => c.verdict === 'ok' && c.body.heartbeat === false));
  assert.ok(f[1].body.seq > f[0].body.seq);
  assert.equal(w.cloud.run(RUN).state, 'done');
});

test('T17g the final update\'s answer waits for its send: while the cloud holds it the route has not answered; it answers finalSent: true once the server stored it (I15b, D14)', async (t) => {
  const w = await teamHarness({ server: true });
  t.after(async () => { w.cloud.release(); await w.stop(); });
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).status, 200);
  await w.h.teamSettled();
  w.advance(RUN_GAP_MS);
  w.cloud.hold();
  let answered = null;
  const pending = w.report({ runId: RUN, folder: w.project, update: finalSnapshot() }, 30_000).then((r) => { answered = r; return r; });
  await until(() => w.cloud.calls.length === 2, 'the final to reach the cloud');
  assert.equal(await within(() => answered !== null, 1_000), false, `the route answered before the cloud stored the final: ${JSON.stringify(answered?.body)}`);
  w.cloud.release();
  const r = await pending;
  assert.deepEqual(r.body, { queued: true, notSent: 0, finalSent: true });
  assert.equal(w.cloud.calls[1].outcome, 'stored');
});

test('T17h a final that fails twice is answered finalSent: false after exactly two tries and counted once; the harness keeps retrying the ended run\'s newest snapshot with backoff, and it lands (I15b)', async () => {
  const held = [];
  let failures = 2;
  const w = sharerWorld({ server: true,
    sleep: (ms) => (ms >= 15_000 ? new Promise((r) => held.push(r)) : undefined), // the run's gap passes at once; a backoff waits for the test
    answer: (c) => (ENDED.includes(c.body.update.run.state) && failures-- > 0 ? { status: 503, body: { error: 'unavailable' } } : null) });
  w.sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot() });
  await w.sharer.settled();
  w.advance(RUN_GAP_MS);
  const answer = await w.sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot() });
  assert.deepEqual(answer, { queued: true, notSent: 1, finalSent: false });
  assert.deepEqual(finals(w.cloud.calls).map((c) => c.outcome), ['scripted 503', 'scripted 503'], 'exactly two tries before the answer');
  await until(() => held.length === 1, 'the retry to wait for its backoff');
  held.shift()();
  await w.sharer.settled();
  const f = finals(w.cloud.calls);
  assert.deepEqual(f.map((c) => c.outcome), ['scripted 503', 'scripted 503', 'stored'], 'the retry landed');
  assert.ok(f[2].at - f[1].at >= 15_000, `after a backoff: ${(f[2].at - f[1].at) / 1000} s`);
  assert.equal(w.cloud.run(RUN).state, 'done');
  assert.deepEqual(w.sharer.view(RUN), { sent: 2, notSent: 1, lastStatus: 200 });
  assert.equal(w.sharer.runInfo(RUN).final, 'landed');
});

test('T17i the final\'s retry stops 10 minutes after the final was posted: against a cloud that fails every try, the last try is within 10 minutes and the harness gives up (I15b)', async (t) => {
  // Every sleep yields to the event loop, so a retry that never stops cannot starve the 3 s bound below.
  const w = sharerWorld({ server: true, sleep: () => new Promise((r) => setImmediate(r)),
    answer: (c) => (ENDED.includes(c.body.update.run.state) ? { status: 503, body: {} } : null) });
  t.after(() => w.sharer.stop());
  const answer = await w.sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot() });
  assert.deepEqual(answer, { queued: true, notSent: 1, finalSent: false });
  const done = await Promise.race([w.sharer.settled().then(() => 'settled'), new Promise((r) => setTimeout(() => r('still retrying'), 3_000))]);
  const f = finals(w.cloud.calls);
  assert.equal(done, 'settled', `still retrying after 3 s: ${f.length} tries, the last ${(f.at(-1).at - T0) / 1000} s after the final`);
  assert.ok(f.at(-1).at - T0 <= FINAL_RETRY_MS, `the last try ${(f.at(-1).at - T0) / 1000} s after the final`);
  assert.ok(f.length >= 4, `it retried: ${f.length} tries`);
  const gaps = f.slice(2).map((c, i) => c.at - f[i + 1].at);
  assert.ok(gaps.every((g, i) => g >= 15_000 && (i === 0 || g >= gaps[i - 1])), `a backoff that never shrinks: ${gaps.map((g) => g / 1000).join(', ')} s`);
  assert.equal(w.sharer.runInfo(RUN).final, 'lost');
});

test('T17j a final refused with 401 (a device check) or 403 (NOT_SHARED) is never retried: one post, answered finalSent: false at once (B-C14)', async () => {
  for (const status of [401, 403]) {
    const w = sharerWorld({ server: true, answer: (c) => (ENDED.includes(c.body.update.run.state) ? { status, body: { error: 'refused' } } : null) });
    const answer = await w.sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot() });
    assert.deepEqual(answer, { queued: true, notSent: 1, finalSent: false }, String(status));
    await w.sharer.settled();
    w.advance(FINAL_RETRY_MS + 60_000);
    w.sharer.tick();
    await w.sharer.settled();
    assert.equal(w.cloud.calls.length, 1, `${status}: one post, never sent again`);
    assert.equal(w.sharer.runInfo(RUN).final, 'refused');
  }
});

test('T17k a final snapshot is sticky: a heartbeat or a non-final re-post after it never replaces it, in the pending slot or after it landed (CR-4)', async (t) => {
  const w = await teamHarness({ server: true, extraDeps: { teamFinalWaitMs: 3_000 } });
  t.after(async () => { w.cloud.release(); await w.stop(); });
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).status, 200);
  await w.h.teamSettled();
  // A snapshot is in flight (the cloud holds it); the final arrives and waits in the pending slot.
  w.advance(HEARTBEAT_MS + 1_000);
  w.cloud.hold();
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot({ editPassed: 1 }) })).status, 200);
  await until(() => w.cloud.calls.length === 2, 'the second snapshot to be in flight');
  const fin = w.report({ runId: RUN, folder: w.project, update: finalSnapshot() }, 10_000);
  await until(() => w.h.teamRunInfo(RUN)?.ended === true, 'the final to be queued');
  // A late re-post of the run while the final waits, and the heartbeat timer (the CLI is alive: it just posted).
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: snapshot({ editPassed: 1 }) })).body, { queued: false, notSent: 0 },
    'a non-final re-post after the final is not queued');
  w.tickTeam();
  w.cloud.release();
  assert.deepEqual((await fin).body, { queued: true, notSent: 0, finalSent: true });
  await w.h.teamSettled();
  assert.deepEqual(w.cloud.calls.slice(2).map((c) => [c.body.update.run.state, c.body.heartbeat]), [['done', false]], 'after the snapshot in flight, only the final was sent');
  assert.equal(w.cloud.run(RUN).state, 'done');
  // After it landed: a minute passes, the CLI posts a late re-post (so it is alive), the timer runs: nothing is sent.
  w.advance(HEARTBEAT_MS + TICK_MS);
  assert.deepEqual((await w.report({ runId: RUN, folder: w.project, update: snapshot({ editPassed: 1 }) })).body, { queued: false, notSent: 0 });
  w.tickTeam();
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 3, 'nothing is sent once the run is final');
  assert.equal(w.cloud.run(RUN).state, 'done');
});

test('T17l the harness fills each piece\'s family and confirmed model from its own record of the run, by the run\'s cancel token, after the run ended; the CLI\'s say is not used (D11, B-C6)', async (t) => {
  const w = await teamHarness({ server: true, extraDeps: { acpAgents: { antigravity: fakeAgent(['--models', 'claude-opus-5-5-high,gemini-4-hydrogen-low']) }, env: cleanEnv() } });
  t.after(() => w.stop());
  assert.equal((await w.share(w.project, true)).status, 200);
  // A real agent run through the harness's own /v1/acp-runs: agy (the scripted fake agent under that name) on a model it confirms.
  const events = [];
  const run = await harnessStream(w.h.socketPath, '/v1/acp-runs', { cwd: w.project, agent: 'antigravity', mode: 'auto', model: 'claude-opus-5-5-high',
    prompt: JSON.stringify([{ do: 'say', text: 'the files read well' }]) }, (o) => events.push(o), 60_000);
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const token = events.find((e) => e.type === 'run')?.cancelToken;
  assert.ok(token, JSON.stringify(events.map((e) => e.type)));
  assert.equal(events.find((e) => e.type === 'started')?.model, 'claude-opus-5-5-high');
  // The run has ended (its live entry is gone); the CLI says something else about every piece.
  const update = snapshot({}, [
    editPiece('p1', { family: 'gemini', confirmedModel: 'opus' }), // its member (index 0) is claude
    editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }),
    reviewPiece('r1', { family: 'claude', askedModel: 'claude-opus-5-5-high', confirmedModel: 'opus' }),
  ]);
  const r = await w.report({ runId: RUN, folder: w.project, update, pieceRuns: { r1: token, p1: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, 1);
  assert.equal(w.cloud.calls[0].outcome, 'stored');
  const sent = w.cloud.calls[0].body.update.pieces;
  assert.equal(sent[2].family, 'antigravity', 'the program the harness started, not the CLI\'s "claude"');
  assert.equal(sent[2].confirmedModel, 'claude-opus-5-5-high', 'the id the agent confirmed, not the CLI\'s "opus"');
  assert.equal(sent[0].family, 'claude', 'a token this harness never started: the family of the member the piece belongs to');
  assert.equal(sent[0].confirmedModel, null, 'and no confirmed model');
  assert.deepEqual([sent[1].family, sent[1].confirmedModel], ['claude', null], 'no token: its member\'s family, no confirmed model');
});

test('T17m the run record is bounded: at most 50 runs, the oldest dropped; a confirmed model that is not a model id is kept as none', () => {
  const rec = createTeamRunRecord();
  for (let i = 0; i <= 50; i += 1) rec.start(`token-${i}`, 'claude');
  rec.confirm('token-50', 'claude-opus-5-5-high');
  rec.confirm('token-49', 'not a model id!');
  assert.equal(rec.get('token-0'), null, 'the 51st run pushed out the oldest');
  assert.deepEqual(rec.get('token-1'), { family: 'claude', confirmedModel: null });
  assert.deepEqual(rec.get('token-50'), { family: 'claude', confirmedModel: 'claude-opus-5-5-high' });
  assert.deepEqual(rec.get('token-49'), { family: 'claude', confirmedModel: null });
  assert.equal(rec.get(undefined), null);
});

test('T17n a cut socket is not sent (CR-5): a send whose socket is cut, before or in the middle of the answer, counts as not sent; a final cut once lands on its second try', async (t) => {
  const { privateKey } = generateKeyPairSync('ed25519');
  let n = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      n += 1;
      const b = JSON.parse(body);
      if (n === 1) { res.socket.destroy(); return; } // cut before any answer
      if (n === 2) { // a 200 whose body is cut before it ends
        res.socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 64\r\n\r\n{"stored":tr');
        res.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ stored: true, lastSeq: b.seq }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  let clock = T0;
  const sharer = createTeamSharer({ signIn: { apiOrigin: `http://127.0.0.1:${server.address().port}`, workspaceId: WS, deviceId: DEVICE }, privateKey,
    fetch: globalThis.fetch, now: () => clock, sleep: async (ms) => { clock += ms; } });
  sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot() });
  await sharer.settled();
  assert.deepEqual(sharer.view(RUN), { sent: 0, notSent: 1, lastStatus: 0 }, 'cut before the answer: not sent');
  clock += RUN_GAP_MS;
  const answer = await sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot() });
  assert.deepEqual(answer, { queued: true, notSent: 1, finalSent: true }, 'the final cut mid-answer was not taken as sent; its second try landed');
  assert.equal(n, 3, 'the final took two posts');
});

test('T17o the final\'s wait is bounded (25 s; injected short here): a cloud that never answers is answered finalSent: false at the bound, not at the send deadlines', async (t) => {
  const w = sharerWorld({ answer: () => 'hang', sendTimeoutMs: 20_000, extra: { finalWaitMs: 150 } });
  t.after(() => w.sharer.stop());
  const answer = await Promise.race([w.sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot() }), new Promise((r) => setTimeout(() => r('still waiting'), 3_000))]);
  assert.notEqual(answer, 'still waiting', 'answered within 3 s (the bound under test is 150 ms; each send deadline is 20 s)');
  assert.deepEqual(answer, { queued: true, notSent: 1, finalSent: false });
});

// ─── S3a-2 review round 1 (APPROVE with minors m1, m2, m3, m5) ─────────────────────────────────

test('T17p the seq and the ended mark are on disk BEFORE the message travels: at fetch time team-seq.json already holds the seq being sent, for a snapshot, a raised resend, a heartbeat and the final (review m1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-team-seq-'));
  const file = join(dir, 'team-seq.json');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let clock = T0;
  const cloud = serverCloud({ publicKey: () => publicKey, now: () => clock });
  const seen = [];
  const fetch = (url, init) => {
    const body = JSON.parse(init.body);
    let disk = null;
    try { disk = JSON.parse(readFileSync(file, 'utf8')).runs[RUN] ?? null; } catch { disk = null; }
    seen.push({ seq: body.seq, heartbeat: body.heartbeat, ended: ENDED.includes(body.update.run.state), disk });
    return cloud.fetch(url, init);
  };
  const sharer = createTeamSharer({ signIn: { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: DEVICE }, privateKey, fetch,
    now: () => clock, sleep: async (ms) => { clock += ms; }, seqStore: teamSeqStore(dir) });
  cloud.seed(RUN, T0 + 3_600_000); // the first post is answered {stored:false}, so the raised resend is looked at too
  sharer.submit({ runId: RUN, projectId: PROJECT, update: snapshot() });
  await sharer.settled();
  clock += HEARTBEAT_MS + 1_000; // the CLI posted 66 s ago (alive); nothing sent for 61 s
  assert.equal(sharer.tick(), 1);
  await sharer.settled();
  clock += RUN_GAP_MS;
  assert.equal((await sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot() })).finalSent, true);
  assert.deepEqual(seen.map((x) => [x.heartbeat, x.ended]), [[false, false], [false, false], [true, false], [false, true]], 'a snapshot, its resend, a heartbeat, the final');
  for (const x of seen) assert.deepEqual(x.disk, { seq: x.seq, final: x.ended }, `at fetch time the file holds seq ${x.seq}${x.ended ? ' and the ended mark' : ''}`);
});

test('T17q the seq file is replaced whole (a temp file renamed over it), never written in place, so a crash mid-write cannot tear it or lose the ended mark (review m1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-team-seq-'));
  const file = join(dir, 'team-seq.json');
  const store = teamSeqStore(dir);
  store.put(RUN, { seq: T0, final: false });
  const before = statSync(file).ino;
  store.put(RUN, { seq: T0 + 1, final: true });
  assert.notEqual(statSync(file).ino, before, 'a new file was renamed over the old one (a write in place keeps the inode)');
  assert.deepEqual(readdirSync(dir), ['team-seq.json'], 'no temp file left behind');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(teamSeqStore(dir).get(RUN), { seq: T0 + 1, final: true });
});

test('T17r sharing turned off on the computer mid-run: no heartbeat and no retry of a final goes out after it (review m2, consent)', async (t) => {
  const held = [];
  let finalFailures = 2;
  const w = await teamHarness({ server: true,
    sleep: (ms) => (ms >= 15_000 ? new Promise((r) => held.push(r)) : undefined), // the final's backoff waits for the test
    answer: (c) => (ENDED.includes(c.body.update.run.state) && finalFailures-- > 0 ? { status: 503, body: { error: 'unavailable' } } : null) });
  t.after(async () => { for (const r of held.splice(0)) r(); await w.stop(); });
  assert.equal((await w.share(w.project, true)).status, 200);
  assert.equal((await w.report({ runId: RUN, folder: w.project, update: snapshot() })).status, 200);
  assert.equal((await w.report({ runId: OTHER_RUN, folder: w.project, update: snapshot() })).status, 200);
  await w.h.teamSettled();
  // OTHER_RUN ends; its final fails twice and waits for its backoff before the next retry.
  w.advance(RUN_GAP_MS);
  assert.deepEqual((await w.report({ runId: OTHER_RUN, folder: w.project, update: finalSnapshot() })).body, { queued: true, notSent: 1, finalSent: false });
  await until(() => held.length === 1, 'the final\'s retry to wait for its backoff');
  const before = w.cloud.calls.length;
  assert.equal((await w.share(w.project, false)).status, 200); // the person turns sharing off
  // RUN: 61 s since its last send and its CLI's last post (alive), so it would be heartbeated; the final's backoff passes.
  w.advance(T0 + HEARTBEAT_MS + 1_000 - w.now());
  w.tickTeam();
  held.shift()();
  await w.h.teamSettled();
  assert.equal(w.cloud.calls.length, before, `nothing was sent after sharing was turned off: ${w.cloud.calls.slice(before).map((c) => `${c.body.runId === RUN ? 'RUN' : 'OTHER'} ${c.body.update.run.state} hb=${c.body.heartbeat}`).join(', ')}`);
  assert.equal(w.h.teamRunInfo(OTHER_RUN).final, 'not_shared');
});

test('T17s a piece that no member lists and no recorded run did gets no family at all: the CLI\'s word is not used (review m3)', () => {
  const update = snapshot({}, [editPiece('p1'), editPiece('p2', { askedModel: 'sonnet', confirmedModel: 'sonnet' }), reviewPiece('r1'),
    editPiece('orphan', { family: 'gemini', confirmedModel: 'opus' })]);
  const record = createTeamRunRecord();
  record.start('token-p2', 'codex');
  const filled = fillFromRecord(update, { p2: 'token-p2' }, record);
  const orphan = filled.pieces.find((p) => p.id === 'orphan');
  assert.equal(orphan.family, undefined, 'the CLI\'s "gemini" is not used');
  assert.equal(orphan.confirmedModel, null);
  assert.equal('family' in JSON.parse(JSON.stringify(orphan)), false, 'no family is sent: the server\'s strict schema refuses such a snapshot rather than store the CLI\'s word');
  assert.deepEqual([filled.pieces[1].family, filled.pieces[1].confirmedModel], ['codex', null], 'a recorded run still fills its piece');
  assert.equal(update.pieces[3].family, 'gemini', 'the input is not changed');
});

test('T17t each final\'s 25 s wait counts its own final: a second final posted within the wait does not take the first one\'s count (review m5)', async (t) => {
  const w = sharerWorld({ extra: { finalWaitMs: 150 } });
  t.after(() => { w.cloud.release(); w.sharer.stop(); });
  w.cloud.hold();
  const first = w.sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot('done') });
  await until(() => w.cloud.calls.length === 1, 'the first final to be in flight');
  const second = w.sharer.submit({ runId: RUN, projectId: PROJECT, update: finalSnapshot('partly') });
  const answers = await Promise.race([Promise.all([first, second]), new Promise((r) => setTimeout(() => r('still waiting'), 3_000))]);
  assert.notEqual(answers, 'still waiting', 'both answered at their 150 ms bound');
  assert.deepEqual(answers, [{ queued: true, notSent: 1, finalSent: false }, { queued: true, notSent: 2, finalSent: false }],
    'each answer counts the final it waited for (the first one\'s timer must not mark the second as counted)');
});
