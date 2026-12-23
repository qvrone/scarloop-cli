// E1-E4: the existing scheduler (src/schedules.mjs) made safe for jobs. Unit level, on a fake clock, with the same
// fakes as heartbeat-schedule.test.mjs. These are the places where TODAY's code breaks on a job entry or loses a
// cancel:
//   E1 a job is a schedule entry with job:{specHash} and no sessionId (create, uniqueness check, view)
//   E2 write(next) is compare-and-set at ALL THREE places tick() calls it: the fire apply, the MISSED path and the precheck-refusal path
//   E3 a precheck refusal of a JOB entry is transient (nothing advanced, a `once` not ended, one DENIED line per (slot, reason) until the grace ends)
//   E4 scheduleStore.save is crash-safe: temp file, fsync it, rename, fsync the folder
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
import { createScheduler, entryDigest, MISS_GRACE_MS, scheduleLines, scheduleStore, scheduleView } from '../src/schedules.mjs';
import { tempHome } from './helpers.mjs';

const T0 = Date.UTC(2026, 10, 16, 6, 0);
const MIN = 60_000;
const HASH = 'a'.repeat(64);

function fake({ home = tempHome(), precheck = () => null, gate = null } = {}) {
  let clock = T0;
  const lines = [];
  const started = [];
  const store = scheduleStore(home);
  const s = createScheduler({
    store, now: () => clock,
    change: async (tool, args, apply, expected) => {
      lines.push({ tool, state: 'PENDING', args });
      if (gate && gate.tool === tool) await gate.wait; // a change queued behind a long run: the snapshot goes stale
      let id = null;
      try { id = apply(); } catch (e) { lines.push({ tool, state: 'FAILED', reason: String(e.message) }); return { state: 'FAILED', reason: String(e.message) }; }
      const ok = entryDigest(store.readBack(id)) === entryDigest(expected);
      lines.push({ tool, state: ok ? 'VERIFIED' : 'UNCERTAIN' });
      return { state: ok ? 'VERIFIED' : 'UNCERTAIN', ruleId: 'local.schedule', ruleVersion: 1, readbackDigest: ok ? entryDigest(expected) : null };
    },
    refuse: async (tool, args, reason) => { lines.push({ tool, state: 'DENIED', reason }); if (gate && gate.refuse) await gate.wait; },
    precheck: (x, slotAt) => precheck(x, slotAt),
    start: async (x, slotAt) => { started.push({ id: x.id, slotAt }); return { runId: 'run-' + started.length, state: 'VERIFIED' }; },
  });
  return { s, lines, started, store, home, at: (ms) => { clock = ms; }, now: () => clock };
}
const gateOf = () => { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; };
const jobOnce = (extra = {}) => ({ kind: 'once', when: '2026-11-16 12:00 Asia/Kolkata', task: 'daily brief', project: '/tmp/p', zone: 'Asia/Kolkata', sessionId: null, job: { specHash: HASH }, ...extra });
const entryOf = (f, id) => JSON.parse(readFileSync(f.store.file, 'utf8')).schedules.find((x) => x.id === id);

test('E1 schedule: create() keeps job:{specHash} on the entry, with no session; the view and the list lines name it a job', async () => {
  const f = fake();
  const c = await f.s.create(jobOnce());
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const e = entryOf(f, c.body.schedule.id);
  assert.deepEqual(e.job, { specHash: HASH });
  assert.equal(e.sessionId ?? null, null);
  const v = scheduleView(e);
  assert.deepEqual(v.job, { specHash: HASH }, 'the view carries the job');
  assert.match(scheduleLines(v).join('\n'), /\bjob\b/i, 'the list lines label it a job');
});

test('E1 schedule: two `every` JOB entries (no session) are allowed: the one-heartbeat-per-session check is skipped when job is set', async () => {
  const f = fake();
  const a = await f.s.create({ kind: 'every', every: '1d', task: 'one', project: '/tmp/p', zone: 'UTC', sessionId: null, job: { specHash: HASH } });
  const b = await f.s.create({ kind: 'every', every: '1d', task: 'two', project: '/tmp/p', zone: 'UTC', sessionId: null, job: { specHash: 'b'.repeat(64) } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, 'a second job with no session is not "this session already has a heartbeat": ' + JSON.stringify(b.body));
});

test('E2 schedule: a cancel queued behind a long fire is not overwritten by the fire\'s stale snapshot; the run does not start (fire apply site)', async () => {
  const gate = gateOf();
  const f = fake({ gate: { tool: 'schedule.fire', wait: gate.wait } });
  const c = await f.s.create(jobOnce());
  f.at(T0 + 30 * MIN);
  const ticking = f.s.tick(); // reads the entry, then waits in change('schedule.fire')
  await new Promise((r) => setTimeout(r, 20));
  const cancelled = await f.s.cancel(c.body.schedule.id);
  assert.equal(cancelled.status, 200);
  gate.open();
  const out = await ticking;
  assert.equal(entryOf(f, c.body.schedule.id).state, 'cancelled', 'the cancel survives');
  assert.equal(f.started.length, 0, 'a cancelled job does not start');
  assert.ok(!out.some((x) => x.state === 'FIRED'), JSON.stringify(out.map((x) => x.state)));
});

test('E2 schedule: the MISSED path does not overwrite a cancel that landed while its DENIED line was queued', async () => {
  const gate = gateOf();
  const f = fake({ gate: { refuse: true, wait: gate.wait } });
  const c = await f.s.create(jobOnce());
  f.at(T0 + 30 * MIN + MISS_GRACE_MS + MIN);
  const ticking = f.s.tick();
  await new Promise((r) => setTimeout(r, 20));
  await f.s.cancel(c.body.schedule.id);
  gate.open();
  await ticking;
  assert.equal(entryOf(f, c.body.schedule.id).state, 'cancelled', 'the MISSED write must not replace a cancelled entry with `missed`');
});

test('E2 schedule: the precheck-refusal path does not overwrite a cancel either', async () => {
  const gate = gateOf();
  const f = fake({ gate: { refuse: true, wait: gate.wait }, precheck: () => ({ reason: 'the sign-in is not fresh' }) });
  const c = await f.s.create(jobOnce());
  f.at(T0 + 30 * MIN);
  const ticking = f.s.tick();
  await new Promise((r) => setTimeout(r, 20));
  await f.s.cancel(c.body.schedule.id);
  gate.open();
  await ticking;
  assert.equal(entryOf(f, c.body.schedule.id).state, 'cancelled');
});

test('E2 schedule: write() re-reads and refuses unless the stored entry is active with nextAt === slotAt: an entry advanced by someone else is not advanced twice', async () => {
  const gate = gateOf();
  const f = fake({ gate: { tool: 'schedule.fire', wait: gate.wait } });
  const c = await f.s.create({ kind: 'every', every: '5m', task: 'beat', project: '/tmp/p', zone: 'UTC', sessionId: null, job: { specHash: HASH } });
  const id = c.body.schedule.id;
  f.at(T0 + 5 * MIN);
  const a = f.s.tick();
  await new Promise((r) => setTimeout(r, 20));
  // someone else moves the entry on (another tick that got past the gate first, or an operator)
  const list = f.store.load();
  list.find((x) => x.id === id).nextAt = T0 + 10 * MIN;
  f.store.save(list);
  gate.open();
  await a;
  assert.equal(entryOf(f, id).nextAt, T0 + 10 * MIN, 'the stale tick did not move it again');
  assert.equal(f.started.length, 0, 'and did not start a run for a slot that is no longer due');
});

test('E2 schedule: the CANCEL is compare-and-set too: a cancel whose snapshot was active, queued behind its signed intent while a fire advanced the entry, does not overwrite the advanced entry (the run keeps its history)', async () => {
  const gate = gateOf();
  const f = fake({ gate: { tool: 'schedule.cancel', wait: gate.wait } });
  const c = await f.s.create(jobOnce());
  const id = c.body.schedule.id;
  f.at(T0 + 30 * MIN);
  const cancelling = f.s.cancel(id); // reads the entry (active), then waits in change('schedule.cancel')
  await new Promise((r) => setTimeout(r, 20));
  const fired = await f.s.tick(); // the fire advances the entry to `done` and starts the run
  assert.ok(fired.some((x) => x.state === 'FIRED'), JSON.stringify(fired.map((x) => x.state)));
  await Promise.all(fired.map((x) => x.run));
  gate.open();
  const answer = await cancelling;
  assert.equal(entryOf(f, id).state, 'done', 'the fired entry stays done: a stale cancel must not turn it back into `cancelled`');
  assert.equal(entryOf(f, id).runs.length, 1, 'the run recorded in its history is not dropped');
  assert.notEqual(answer.status, 200, 'the cancel said it did not apply: ' + JSON.stringify(answer.body).slice(0, 200));
});

test('E3 schedule: a precheck refusal of a JOB is transient: nothing advances, a `once` stays active, ONE DENIED line per (slot, reason), and it fires when the refusal clears inside the grace', async () => {
  let why = { reason: 'the sign-in is not fresh' };
  const f = fake({ precheck: () => why });
  const c = await f.s.create(jobOnce());
  const id = c.body.schedule.id;
  const slot = entryOf(f, id).nextAt;
  for (const m of [30, 31, 32, 33]) { f.at(T0 + m * MIN); await f.s.tick(); }
  assert.equal(entryOf(f, id).state, 'active', 'a once is not ended by a refusal');
  assert.equal(entryOf(f, id).nextAt, slot, 'nothing advanced');
  assert.equal(f.lines.filter((l) => l.state === 'DENIED').length, 1, 'one DENIED line per (slot, reason), not one per tick');
  why = null;
  f.at(T0 + 34 * MIN);
  const out = await f.s.tick();
  assert.equal(out.length, 1);
  assert.equal(out[0].state, 'FIRED');
  assert.equal(f.started.length, 1);
});

test('E3 schedule: a second DIFFERENT reason for the same slot is a second DENIED line; the grace ending turns the refusal into MISSED (no run late)', async () => {
  let why = { reason: 'the sign-in is not fresh' };
  const f = fake({ precheck: () => why });
  await f.s.create(jobOnce());
  f.at(T0 + 30 * MIN); await f.s.tick();
  why = { reason: 'the agent is not on PATH' };
  f.at(T0 + 31 * MIN); await f.s.tick();
  assert.equal(f.lines.filter((l) => l.state === 'DENIED').length, 2);
  f.at(T0 + 30 * MIN + MISS_GRACE_MS + MIN);
  const out = await f.s.tick();
  assert.deepEqual(out.map((x) => x.state), ['MISSED']);
  assert.equal(f.started.length, 0);
});

test('E3 schedule: for a JOB `every` entry a refusal waits inside the grace and does not skip the slot', async () => {
  let why = { reason: 'the sign-in is not fresh' };
  const f = fake({ precheck: () => why });
  const c = await f.s.create({ kind: 'every', every: '1d', task: 'brief', project: '/tmp/p', zone: 'UTC', sessionId: null, job: { specHash: HASH } });
  const slot = entryOf(f, c.body.schedule.id).nextAt;
  f.at(slot + MIN); await f.s.tick();
  assert.equal(entryOf(f, c.body.schedule.id).nextAt, slot, 'the slot is still due');
  why = null;
  f.at(slot + 2 * MIN);
  assert.equal((await f.s.tick())[0].state, 'FIRED');
});

test('E4 schedule: scheduleStore.save writes the temp file, fsyncs it, renames it, then fsyncs the folder (crash-safe replace, L2)', async () => {
  const fs = createRequire(import.meta.url)('node:fs');
  const events = [];
  const fdPath = new Map();
  const real = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync, closeSync: fs.closeSync, writeFileSync: fs.writeFileSync };
  fs.openSync = (p, ...a) => { const fd = real.openSync(p, ...a); fdPath.set(fd, String(p)); return fd; };
  fs.fsyncSync = (fd) => { events.push('fsync ' + (fdPath.get(fd) ?? '?')); return real.fsyncSync(fd); };
  fs.renameSync = (a, b) => { events.push('rename ' + a + ' ' + b); return real.renameSync(a, b); };
  fs.writeFileSync = (p, ...a) => { if (typeof p === 'string' && /schedules\.json/.test(p)) events.push('write ' + p); return real.writeFileSync(p, ...a); };
  syncBuiltinESMExports();
  try {
    const home = tempHome();
    const store = scheduleStore(home);
    store.save([{ id: 'x', state: 'active', kind: 'once', nextAt: 1, runs: [] }]);
  } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
  const iFsyncTmp = events.findIndex((e) => /^fsync .*schedules\.json\..*tmp/.test(e));
  const iRename = events.findIndex((e) => /^rename .*tmp .*schedules\.json$/.test(e));
  const iFsyncDir = events.findIndex((e, i) => i > iRename && /^fsync .*\/data$/.test(e));
  assert.ok(iFsyncTmp >= 0, 'the temp file is fsynced: ' + JSON.stringify(events));
  assert.ok(iRename > iFsyncTmp, 'and only then renamed over schedules.json');
  assert.ok(iFsyncDir > iRename, 'and the folder is fsynced after the rename');
});
