// `/heartbeat <interval>` and `scarloop schedule <when> <task>`. The harness re-enters a session periodically or at a
// time (always with an explicit zone). Every schedule change is a signed intent, the file written, the entry read back
// from disk and a signed outcome naming local.schedule@1; a fire is advanced (and read back) before its run starts, so
// a slot never runs twice; a refused or missed fire is one signed DENIED line; the run itself is an ordinary session
// run (a rule decides every step, every change read back and signed). List and cancel. Through the real harness,
// gateway, ZEN tables and signed audit on a fake clock (scripted model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { startHarness } from '../src/harness.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { canonical, verifyAudit } from '../src/audit.mjs';
import { login } from '../src/device-login.mjs';
import { sessionStore } from '../src/sessions.mjs';
import { main } from '../src/cli.mjs';
import { startRepl } from '../src/repl.mjs';
import {
  createScheduler, entryDigest, formatIn, MISS_GRACE_MS, nextSlot, parseInterval, parseWhen, scheduleStore, splitWhen, utcOf,
} from '../src/schedules.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const T0 = Date.UTC(2026, 10, 13, 6, 0); // 2026-11-13 06:00 UTC = 11:30 Asia/Kolkata
const MIN = 60_000;

// ---------------------------------------------------------------- times (schedules.mjs) ----

test('P3-1: a time always carries its zone: a bare wall time is refused, never read in this computer\'s zone; IANA, UTC, Z and offsets are exact', () => {
  assert.match(parseWhen('2026-11-14 09:00').error, /never guessed/);
  const k = parseWhen('2026-11-14 09:00 Asia/Kolkata');
  assert.equal(new Date(k.atMs).toISOString(), '2026-11-14T03:30:00.000Z');
  assert.equal(k.zone, 'Asia/Kolkata', 'the spelling given is kept');
  assert.equal(parseWhen('2026-11-14T03:30Z').atMs, k.atMs);
  assert.equal(parseWhen('2026-11-14 03:30 UTC').atMs, k.atMs);
  assert.equal(parseWhen('2026-11-14T09:00+05:30').atMs, k.atMs);
  assert.equal(parseWhen('2026-11-14 09:00 +0530').zone, '+05:30');
  assert.match(parseWhen('2026-11-14 09:00 Mars/Base').error, /unknown time zone/);
  assert.match(parseWhen('2026-02-30 09:00 UTC').error, /not a real date/);
  assert.match(parseWhen('tomorrow').error, /not a time/);
  assert.deepEqual(parseWhen('in 90m', { localZone: 'Asia/Kolkata' }), { ok: true, relativeMs: 90 * MIN, zone: 'Asia/Kolkata' });
  assert.equal(formatIn(k.atMs, 'Asia/Kolkata'), '2026-11-14 09:00 Asia/Kolkata');
  assert.equal(utcOf(k.atMs, 'Asia/Kolkata'), '03:30 UTC');
  assert.equal(utcOf(parseWhen('2026-11-14 02:00 Asia/Kolkata').atMs, 'Asia/Kolkata'), '2026-11-13 20:30 UTC', 'the UTC date is named when it differs');
});

test('P3-2: a wall time a clock change skips or repeats is refused (with the offsets to choose from), never guessed', () => {
  assert.match(parseWhen('2026-03-08 02:30 America/New_York').error, /does not happen/);
  const twice = parseWhen('2026-11-01 01:30 America/New_York');
  assert.match(twice.error, /happens twice/);
  assert.match(twice.error, /2026-11-01T01:30-04:00 or 2026-11-01T01:30-05:00/);
  assert.equal(new Date(parseWhen('2026-11-01T01:30-05:00').atMs).toISOString(), '2026-11-01T06:30:00.000Z');
  assert.equal(new Date(parseWhen('2026-07-01 12:00 Europe/London').atMs).toISOString(), '2026-07-01T11:00:00.000Z', 'summer time');
});

test('P3-3: splitWhen takes the longest leading words that are a time; intervals and slots', () => {
  assert.deepEqual(splitWhen('2026-11-14 09:00 Asia/Kolkata run the tests'.split(' ')), { when: '2026-11-14 09:00 Asia/Kolkata', task: 'run the tests' });
  assert.deepEqual(splitWhen('in 2h tidy notes'.split(' ')), { when: 'in 2h', task: 'tidy notes' });
  assert.equal(splitWhen('2026-11-14 09:00 run'.split(' ')), null, 'no zone: no time');
  assert.equal(parseInterval('30m'), 30 * MIN);
  assert.equal(parseInterval('2 hours'), 120 * MIN);
  assert.equal(parseInterval('soon'), null);
  assert.deepEqual(nextSlot(0, 10, 5), { at: 10, skipped: 1 });
  assert.deepEqual(nextSlot(0, 10, 25), { at: 30, skipped: 3 });
});

// ---------------------------------------------------------------- the scheduler on a fake clock ----

function fakeScheduler({ home = tempHome(), precheck = () => null, change = null } = {}) {
  let clock = T0;
  const lines = [];
  const started = [];
  const store = scheduleStore(home);
  const s = createScheduler({
    store, now: () => clock,
    change: change ?? (async (tool, args, apply, expected) => {
      lines.push({ tool, state: 'PENDING', args });
      const id = apply();
      const ok = entryDigest(store.readBack(id)) === entryDigest(expected);
      lines.push({ tool, state: ok ? 'VERIFIED' : 'UNCERTAIN' });
      return { state: ok ? 'VERIFIED' : 'UNCERTAIN', ruleId: 'local.schedule', ruleVersion: 1, readbackDigest: ok ? entryDigest(expected) : null };
    }),
    refuse: async (tool, args, reason) => { lines.push({ tool, state: 'DENIED', reason }); },
    precheck,
    start: async (x, slotAt) => { started.push({ id: x.id, slotAt }); return { runId: 'run-' + started.length, state: 'VERIFIED' }; },
  });
  return { s, lines, started, store, home, at: (ms) => { clock = ms; }, now: () => clock };
}
const SID = '22222222-2222-4222-8222-222222222222';

test('P3-4: a one-time schedule fires once at its time: advanced (signed, read back) before its run, never twice; early ticks do nothing', async () => {
  const f = fakeScheduler();
  const c = await f.s.create({ kind: 'once', when: '2026-11-13 12:00 Asia/Kolkata', task: 'run the tests', sessionId: SID, zone: 'UTC' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.schedule.nextLocal, '2026-11-13 12:00 Asia/Kolkata');
  assert.equal(c.body.schedule.nextUtc, '06:30 UTC');
  f.at(T0 + 29 * MIN);
  assert.deepEqual(await f.s.tick(), []);
  f.at(T0 + 30 * MIN);
  const fired = await f.s.tick();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].state, 'FIRED');
  await fired[0].run;
  assert.deepEqual(f.lines.map((l) => l.tool + ':' + l.state), ['schedule.create:PENDING', 'schedule.create:VERIFIED', 'schedule.fire:PENDING', 'schedule.fire:VERIFIED']);
  assert.equal(f.started.length, 1);
  f.at(T0 + 31 * MIN);
  assert.deepEqual(await f.s.tick(), [], 'a fired slot never fires again');
  assert.equal(f.started.length, 1);
  const [x] = f.s.list();
  assert.equal(x.state, 'done');
  assert.deepEqual(x.runs.map((r) => [r.state, r.runId, r.slotLocal]), [['VERIFIED', 'run-1', '2026-11-13 12:00 Asia/Kolkata']]);
});

test('P3-5: a fire missed by more than the grace (harness stopped, computer asleep) is a signed DENIED line, never run late; a heartbeat skips to its next slot', async () => {
  const f = fakeScheduler();
  await f.s.create({ kind: 'once', when: 'in 10m', task: 't', sessionId: SID, zone: 'Asia/Kolkata' });
  await f.s.create({ kind: 'every', every: '5m', task: 'beat', sessionId: SID, zone: 'Asia/Kolkata' });
  f.at(T0 + 10 * MIN + MISS_GRACE_MS + MIN);
  const r = await f.s.tick();
  assert.deepEqual(r.map((x) => x.state), ['MISSED', 'MISSED']);
  assert.equal(f.started.length, 0, 'nothing ran late');
  const denied = f.lines.filter((l) => l.state === 'DENIED');
  assert.equal(denied.length, 2);
  assert.match(denied[0].reason, /^missed: Scarloop was not running at 2026-11-13 11:40 Asia\/Kolkata; not run late$/);
  assert.match(denied[1].reason, /and 3 later beats/);
  const [once, beat] = f.s.list();
  assert.equal(once.state, 'missed');
  assert.equal(beat.state, 'active');
  assert.equal(beat.nextAt, new Date(T0 + 25 * MIN).toISOString(), 'the next slot after now');
});

test('P3-6: a refused fire (busy session, stale sign-in) is a signed DENIED line and the heartbeat waits for its next slot; a heartbeat whose goal is done ends', async () => {
  let why = { reason: 'the session already has a task running' };
  const f = fakeScheduler({ precheck: () => why });
  await f.s.create({ kind: 'every', every: '5m', task: null, sessionId: SID, zone: 'UTC' });
  f.at(T0 + 5 * MIN);
  assert.deepEqual((await f.s.tick()).map((x) => x.state), ['SKIPPED']);
  assert.equal(f.started.length, 0);
  assert.equal(f.s.list()[0].state, 'active');
  assert.equal(f.s.list()[0].nextAt, new Date(T0 + 10 * MIN).toISOString());
  why = { reason: 'the goal is done; the heartbeat ends', ends: true };
  f.at(T0 + 10 * MIN);
  await f.s.tick();
  assert.equal(f.s.list()[0].state, 'ended');
  f.at(T0 + 15 * MIN);
  assert.deepEqual(await f.s.tick(), [], 'an ended heartbeat never fires');
  assert.deepEqual(f.lines.filter((l) => l.state === 'DENIED').map((l) => l.reason), ['the session already has a task running', 'the goal is done; the heartbeat ends']);
});

test('P3-7: a fire whose advance is not confirmed by its read-back never starts its run', async () => {
  const f = fakeScheduler();
  await f.s.create({ kind: 'once', when: 'in 5m', task: 't', sessionId: SID, zone: 'UTC' });
  const g = fakeScheduler({ home: f.home, change: async (tool, args, apply) => { apply(); return { state: 'UNCERTAIN', ruleId: 'local.schedule', ruleVersion: 1, readbackDigest: null }; } });
  g.at(T0 + 5 * MIN);
  const r = await g.s.tick();
  assert.deepEqual(r.map((x) => x.state), ['UNCERTAIN']);
  assert.equal(g.started.length, 0);
});

test('P3-8: limits: intervals 5 min to 7 days, a time at least a minute ahead and at most a year, 20 active, one heartbeat per session; cancel stops future fires', async () => {
  const f = fakeScheduler();
  assert.match((await f.s.create({ kind: 'every', every: '4m', sessionId: SID, zone: 'UTC', task: 'x' })).body.error, /every 5 min to every 7 days/);
  assert.match((await f.s.create({ kind: 'every', every: '8d', sessionId: SID, zone: 'UTC', task: 'x' })).body.error, /every 5 min/);
  assert.match((await f.s.create({ kind: 'once', when: '2026-11-13 05:00 UTC', task: 'x', sessionId: SID })).body.error, /has passed \(2026-11-13 05:00 UTC\)/);
  assert.match((await f.s.create({ kind: 'once', when: '2028-01-01 00:00 UTC', task: 'x', sessionId: SID })).body.error, /a year/);
  assert.match((await f.s.create({ kind: 'once', when: '2026-11-14 09:00', task: 'x', sessionId: SID })).body.error, /never guessed/);
  assert.equal((await f.s.create({ kind: 'every', every: '1h', sessionId: SID, zone: 'UTC', task: 'x' })).status, 200);
  assert.equal((await f.s.create({ kind: 'every', every: '2h', sessionId: SID, zone: 'UTC', task: 'y' })).status, 409);
  const once = await f.s.create({ kind: 'once', when: 'in 1h', task: 'z', sessionId: randomUUID(), zone: 'UTC' });
  const c = await f.s.cancel(once.body.schedule.id.slice(0, 6));
  assert.equal(c.status, 200);
  assert.equal(c.body.schedule.state, 'cancelled');
  assert.equal((await f.s.cancel(once.body.schedule.id)).status, 409, 'already cancelled');
  f.at(T0 + 61 * MIN);
  const fired = await f.s.tick();
  assert.deepEqual(fired.map((x) => x.state), ['FIRED'], 'only the heartbeat');
  await fired[0].run;
  assert.equal(f.started.length, 1);
  for (let i = 0; i < 19; i++) await f.s.create({ kind: 'once', when: 'in 2h', task: 'n' + i, sessionId: randomUUID(), zone: 'UTC' });
  assert.equal((await f.s.create({ kind: 'once', when: 'in 2h', task: 'one too many', sessionId: randomUUID(), zone: 'UTC' })).status, 409);
});

test('P3-9: a damaged schedules file is never read as "no schedules" and never overwritten: nothing fires and creating is refused', async () => {
  const f = fakeScheduler();
  mkdirSync(join(f.home, 'data'), { recursive: true });
  writeFileSync(join(f.home, 'data', 'schedules.json'), '{"v":1,"schedules":[{');
  assert.equal((await f.s.create({ kind: 'once', when: 'in 5m', task: 'x', sessionId: SID, zone: 'UTC' })).status, 503);
  assert.deepEqual(await f.s.tick(), []);
  assert.throws(() => f.s.list(), /damaged/);
  assert.equal(readFileSync(join(f.home, 'data', 'schedules.json'), 'utf8'), '{"v":1,"schedules":[{');
});

// ---------------------------------------------------------------- through the real harness ----

function noteModel() {
  const prompts = [];
  const provider = { name: 'scripted', async chat(req) {
    const msgs = req.messages ?? [];
    const first = String(msgs.find((m) => m.role === 'user')?.content ?? '');
    const acted = msgs.some((m) => m.role === 'assistant' && (m.toolCalls ?? []).length);
    if (!acted) prompts.push(first);
    const n = prompts.length;
    const toolCalls = acted ? [] : [{ id: 'w' + n, name: 'file.write', args: { path: 'beat-' + n + '.txt', content: 'beat ' + n + '\n' } }];
    return { content: acted ? 'wrote beat-' + n + '.txt' : null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'scripted' };
  } };
  return { provider, prompts };
}

async function harness({ scheduleStoreOf = null } = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-p3-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  // r2: the cloud's heartbeat answer is the test's to set (P3-11 has it fail while the sign-in is meant to be stale).
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const m = noteModel();
  let clock = T0;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: project, homeDir: userHome, makeProvider: () => m.provider };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = { ...makeDeps(opts), ...(scheduleStoreOf ? { scheduleStore: scheduleStoreOf(home) } : {}) };
  const h = await startHarness(deps);
  // Moves the clock; `beat` also has the cloud accept a heartbeat then (a fresh sign-in, as a running harness has).
  const at = async (ms, { beat = true } = {}) => { clock = ms; if (beat) await h.beatNow(); };
  return { h, home, project, userHome, m, at, deps, cloud, cliDeps: () => ({ ...makeDeps(opts), localZone: 'Asia/Kolkata' }) };
}
const auditLines = (c) => readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const chainOk = (c) => assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
const fileEntry = (c, id) => JSON.parse(readFileSync(join(c.home, 'data', 'schedules.json'), 'utf8')).schedules.find((x) => x.id === id);

test('P3-10: scarloop schedule: the change is signed and read back from disk; at its time the harness re-enters a new session once, its run gated, read back and signed after the fire line; the turn is saved; list shows the zone', async (t) => {
  const c = await harness();
  t.after(() => c.h.stop());
  const made = await main(['schedule', '2026-11-13', '12:00', 'Asia/Kolkata', 'write', 'the', 'beat', 'file'], c.cliDeps());
  assert.equal(made.code, 0, made.stderr);
  assert.match(made.stdout, /^scheduled [0-9a-f]{8}: write the beat file\n {2}at 2026-11-13 12:00 Asia\/Kolkata \(06:30 UTC\), in session [0-9a-f]{8}/);
  assert.match(made.stdout, /allowed by local\.schedule@1 · read back confirmed/);
  const list = await harnessRequest(c.h.socketPath, 'GET', '/v1/schedules');
  const v = list.body.schedules[0];
  assert.equal(v.project, c.project);
  // The create pair: a signed intent, then VERIFIED carrying the digest of the entry as read back from disk.
  let lines = auditLines(c);
  const create = lines.filter((l) => l.tool === 'schedule.create');
  assert.deepEqual(create.map((l) => l.state), ['PENDING', 'VERIFIED']);
  assert.equal(create[1].ruleId, 'local.schedule');
  assert.equal(create[1].readbackDigest, entryDigest(fileEntry(c, v.id)));
  assert.equal(statSync(join(c.home, 'data', 'schedules.json')).mode & 0o777, 0o600);
  // Not yet: nothing fires. At its time: one fire, one run.
  await c.at(T0 + 29 * MIN);
  assert.deepEqual(await c.h.tickSchedules(), []);
  await c.at(T0 + 30 * MIN);
  const fired = await c.h.tickSchedules();
  assert.equal(fired.length, 1);
  const run = await fired[0].run;
  assert.equal(run.state, 'VERIFIED', JSON.stringify(run));
  assert.equal(readFileSync(join(c.project, 'beat-1.txt'), 'utf8'), 'beat 1\n');
  assert.match(c.m.prompts[0], /\nScheduled task \(set for 2026-11-13 12:00 Asia\/Kolkata\): nobody is watching this run[\s\S]*Now: write the beat file\n/);
  lines = auditLines(c);
  const fire = lines.findIndex((l) => l.tool === 'schedule.fire' && l.state === 'VERIFIED');
  const write = lines.findIndex((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
  assert.ok(fire > 0 && write > fire, 'the fire is signed (and the schedule advanced) before the run\'s first step');
  assert.equal(lines[fire - 1].state, 'PENDING');
  assert.equal(lines[fire - 1].tool, 'schedule.fire');
  chainOk(c);
  // The session got the turn; the schedule is done and names the run.
  const turns = sessionStore(c.home).load(v.sessionId);
  assert.deepEqual(turns.map((x) => [x.task, x.state]), [['scheduled: write the beat file', 'VERIFIED']]);
  const after = (await harnessRequest(c.h.socketPath, 'GET', '/v1/schedules')).body.schedules[0];
  assert.equal(after.state, 'done');
  assert.equal(after.runs[0].runId, turns[0].runId);
  await c.at(T0 + 31 * MIN);
  assert.deepEqual(await c.h.tickSchedules(), [], 'never twice');
  const shown = await main(['schedule', 'list'], c.cliDeps());
  assert.match(shown.stdout, /^done {6}[0-9a-f]{8} {2}schedule {2}once\n {10}session [0-9a-f]{8} {2}write the beat file\n {10}last: 2026-11-13 12:00 Asia\/Kolkata VERIFIED run [0-9a-f]{8}/);
});

test('P3-11: /heartbeat through the harness: every interval it re-enters the session for the goal; a stale sign-in is a signed refusal and nothing runs; cancel stops it (S2c r2: the tick sends one on-demand heartbeat, so the cloud fails (503) for the stale beat and answers again for beat 3; the reason is the not-fresh words)', async (t) => {
  const c = await harness();
  t.after(() => c.h.stop());
  const sid = randomUUID();
  sessionStore(c.home).setGoal(sid, { objective: 'keep beat files coming', state: 'active', gates: [] });
  const noTask = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'every', every: '5m', sessionId: randomUUID(), cwd: c.project, zone: 'Asia/Kolkata' });
  assert.equal(noTask.status, 400, 'no task and no goal: nothing to do');
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'every', every: '5m', cwd: c.project, task: 'x' })).status, 400, 'a heartbeat belongs to a session');
  const r = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'every', every: '5m', sessionId: sid, cwd: c.project, zone: 'Asia/Kolkata' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.schedule.followsGoal, true);
  assert.equal(r.body.schedule.nextLocal, '2026-11-13 11:35 Asia/Kolkata');
  // Beat 1: runs, with the goal in the prompt.
  await c.at(T0 + 5 * MIN);
  await (await c.h.tickSchedules())[0].run;
  assert.match(c.m.prompts[0], /\nThe objective of this session[^\n]*\nkeep beat files coming\n\nHeartbeat \(every 5 min; this one is for 2026-11-13 11:35 Asia\/Kolkata\)/);
  assert.ok(existsSync(join(c.project, 'beat-1.txt')));
  // Beat 2 on a stale sign-in (no heartbeat accepted for 10 min, and the tick's own heartbeat fails too): refused and signed, nothing runs.
  c.cloud.beat = 503;
  await c.at(T0 + 10 * MIN, { beat: false });
  assert.deepEqual((await c.h.tickSchedules()).map((x) => x.state), ['SKIPPED']);
  const stale = auditLines(c).filter((l) => l.tool === 'schedule.fire' && l.state === 'DENIED');
  assert.equal(stale.length, 1);
  assert.match(stale[0].reason, /sign-in is not fresh/);
  assert.ok(stale[0].reason.includes(STALE_WORDS.slice(0, STALE_WORDS.indexOf('.') + 1)), 'the not-fresh words: ' + stale[0].reason);
  assert.equal(c.m.prompts.length, 1);
  // Beat 3: the cloud answers again; runs again; the session has both turns.
  c.cloud.beat = 204;
  await c.at(T0 + 15 * MIN);
  await (await c.h.tickSchedules())[0].run;
  assert.ok(existsSync(join(c.project, 'beat-2.txt')));
  assert.deepEqual(sessionStore(c.home).load(sid).map((x) => x.task), ['/heartbeat: the goal', '/heartbeat: the goal']);
  // Off: signed and read back; no more beats.
  const off = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules/cancel', { sessionId: sid, kind: 'every' });
  assert.equal(off.status, 200);
  assert.equal(off.body.proof.state, 'VERIFIED');
  await c.at(T0 + 20 * MIN);
  assert.deepEqual(await c.h.tickSchedules(), []);
  const kinds = auditLines(c).filter((l) => l.tool.startsWith('schedule.')).map((l) => l.tool + ':' + l.state);
  assert.deepEqual(kinds, ['schedule.create:PENDING', 'schedule.create:VERIFIED', 'schedule.fire:PENDING', 'schedule.fire:VERIFIED', 'schedule.fire:DENIED',
    'schedule.fire:PENDING', 'schedule.fire:VERIFIED', 'schedule.cancel:PENDING', 'schedule.cancel:VERIFIED']);
  chainOk(c);
});

test('P3-12: a missed time is not run late; scarloop schedule refuses a time without a zone; cancel through the CLI shows the proof', async (t) => {
  const c = await harness();
  t.after(() => c.h.stop());
  const naive = await main(['schedule', '2026-11-14', '09:00', 'run', 'it'], c.cliDeps());
  assert.equal(naive.code, 2);
  assert.match(naive.stderr, /never guessed/);
  const a = await main(['schedule', 'in', '10m', 'late', 'task'], c.cliDeps());
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, /at 2026-11-13 11:40 Asia\/Kolkata \(06:10 UTC\)/);
  const b = await main(['schedule', 'in', '2h', 'cancelled', 'task'], c.cliDeps());
  const bid = /scheduled ([0-9a-f]{8})/.exec(b.stdout)[1];
  const cancel = await main(['schedule', 'cancel', bid], c.cliDeps());
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.match(cancel.stdout, /cancelled [0-9a-f]{8}: it will not fire again\n {2}allowed by local\.schedule@1 · read back confirmed/);
  await c.at(T0 + 10 * MIN + MISS_GRACE_MS + MIN);
  assert.deepEqual((await c.h.tickSchedules()).map((x) => x.state), ['MISSED']);
  await c.at(T0 + 3 * 60 * MIN);
  assert.deepEqual(await c.h.tickSchedules(), []);
  assert.equal(c.m.prompts.length, 0, 'nothing ran');
  const denied = auditLines(c).filter((l) => l.tool === 'schedule.fire' && l.state === 'DENIED');
  assert.equal(denied.length, 1);
  assert.match(denied[0].reason, /missed: Scarloop was not running at 2026-11-13 11:40 Asia\/Kolkata/);
  chainOk(c);
  const list = await main(['schedule', 'list'], c.cliDeps());
  assert.match(list.stdout, /missed/);
  assert.match(list.stdout, /cancelled/);
});

test('P3-13: a schedule whose read-back does not match what was meant is UNCERTAIN, refused (500), and never fires', async (t) => {
  // A store that writes the task changed: the read-back finds a different entry than the one the harness meant.
  const lossy = (home) => {
    const real = scheduleStore(home);
    return { ...real, save: (list) => real.save(list.map((x) => ({ ...x, task: typeof x.task === 'string' ? x.task + ' (changed)' : x.task }))) };
  };
  const c = await harness({ scheduleStoreOf: lossy });
  t.after(() => c.h.stop());
  const r = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'once', when: 'in 5m', task: 'x', cwd: c.project, zone: 'UTC' });
  assert.equal(r.status, 500);
  assert.equal(r.body.proof.state, 'UNCERTAIN');
  assert.equal(r.body.proof.readbackDigest, null);
  const create = auditLines(c).filter((l) => l.tool === 'schedule.create');
  assert.deepEqual(create.map((l) => l.state), ['PENDING', 'UNCERTAIN']);
  chainOk(c);
  await c.at(T0 + 5 * MIN);
  const fired = await c.h.tickSchedules();
  assert.deepEqual(fired.map((x) => x.state), ['UNCERTAIN'], 'its fire is not confirmed either, so no run starts');
  assert.equal(c.m.prompts.length, 0);
});

// ---------------------------------------------------------------- /heartbeat in the session (repl.mjs) ----

function repl({ session, schedules }) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (x) => { text += x; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0', workspace: 'w', model: 'Sarvam', project: '/p' }, runTask: async () => ({ status: 200, body: {} }), audit: async () => ({ stdout: '' }), session, schedules });
  const send = async (line) => {
    const at = text.length;
    input.write(line + '\n');
    for (let k = 0; k < 200 && !/\n/.test(text.slice(at)); k++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    return text.slice(at);
  };
  return { send, close: async () => { input.end(); await done; } };
}

test('P3-14: /heartbeat sets, shows and stops this session\'s heartbeat, each change with its proof line; without a task it needs an open goal', async () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  const session = { id, turns: [], save: () => {}, goal: () => store.goal(id), setGoal: (g) => store.setGoal(id, g) };
  const sent = [];
  const view = { id: 'abcdef12-0000-4000-8000-000000000000', kind: 'every', state: 'active', every: 'every 30 min', nextLocal: '2026-11-13 12:00 Asia/Kolkata', nextUtc: '06:30 UTC', followsGoal: true, task: null, sessionId: id, runs: [] };
  const proof = { state: 'VERIFIED', ruleId: 'local.schedule', ruleVersion: 1 };
  const schedules = {
    create: async (b) => { sent.push(b); return { status: 200, body: { schedule: view, proof } }; },
    list: async () => ({ status: 200, body: { schedules: sent.length ? [view] : [] } }),
    cancel: async (b) => { sent.push(b); return { status: 200, body: { schedule: { ...view, state: 'cancelled' }, proof } }; },
  };
  const r = repl({ session, schedules });
  assert.match(await r.send('/heartbeat'), /no heartbeat: \/heartbeat 30m/);
  assert.match(await r.send('/heartbeat 30m'), /a heartbeat without a task works on the goal: \/goal <objective> first/);
  assert.equal(sent.length, 0, 'refused before anything was sent');
  assert.match(await r.send('/heartbeat soon'), /takes an interval/);
  store.setGoal(id, { objective: 'ship v2', state: 'active', gates: [] });
  await r.close();
  const r2 = repl({ session, schedules });
  const set = await r2.send('/heartbeat 30m');
  assert.deepEqual(sent[0], { kind: 'every', every: '30m' });
  assert.match(set, /heartbeat every 30 min, next 2026-11-13 12:00 Asia\/Kolkata \(06:30 UTC\): works on the goal\n {2}allowed by local\.schedule@1 · read back confirmed/);
  await r2.send('/heartbeat 2h tidy the notes');
  assert.deepEqual(sent[1], { kind: 'every', every: '2h', task: 'tidy the notes' });
  assert.match(await r2.send('/heartbeat'), /heartbeat {2}every 30 min, next 2026-11-13 12:00 Asia\/Kolkata/);
  assert.match(await r2.send('/heartbeat off'), /heartbeat off: it will not come back\n {2}allowed by local\.schedule@1 · read back confirmed/);
  assert.deepEqual(sent[2], { sessionId: id, kind: 'every' });
  await r2.close();
});

test('P3-15: the schedules file keeps a schedule exactly (the digest the audit carries is of what is on disk)', () => {
  const home = tempHome();
  const s = scheduleStore(home);
  const x = { id: randomUUID(), kind: 'once', state: 'active', task: 't', nextAt: T0, runs: [] };
  s.save([x]);
  assert.equal(canonical(s.readBack(x.id)), canonical(x));
});
