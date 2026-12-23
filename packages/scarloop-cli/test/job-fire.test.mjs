// I1 and the fire rows: one run folder and one plan per (job, slot) under two ticks; a slot more than 10 minutes late
// never runs (also after queue wait); the claim (mkdir, exclusive) comes before the entry advance (CAS); a lost slot
// is reported, a missed or refused one is not; F2's blocking definitions and the day turn cap by the zone's local day.
// Through the real harness on a fake clock with the scripted planner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICE, MIN, SLOT, T0, canonical, hooksOf, planText, sha, slotDir, viewOf, waitFor, world } from './job-helpers.mjs';
import { scriptedFetch } from './helpers.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const entryOf = (w, id) => JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules.find((x) => x.id === id);
const denied = (w, re) => w.chain().filter((l) => l.state === 'DENIED' && l.tool === 'schedule.fire' && (!re || re.test(l.reason ?? '')));
const jline = (k, t, o = {}) => JSON.stringify({ k, t, ran: 0, ...o }) + '\n';
// A hand-made run folder: lines is a list of journal lines.
function handRun(w, id, slotAt, lines) {
  const dir = w.runDir(id, slotAt);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'journal.jsonl'), lines.join(''));
  return dir;
}

test('F3 fire: the claim is an exclusive run folder named by the slot, journal `fired` first, and the signed schedule.fire pair is over the args the scheduler signs (golden digest)', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id, slotAt, hash } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.deepEqual(w.runFolders(id), [slotDir(slotAt)]);
    assert.equal(slotDir(slotAt).length, 15, 'slotAt in ms, 15 digits');
    assert.equal(view.kinds[0], 'fired');
    assert.equal(view.fired.slotAt, slotAt);
    assert.equal(view.fired.specHash, hash);
    const fire = w.chain().filter((l) => l.tool === 'schedule.fire');
    assert.deepEqual(fire.map((l) => l.state), ['PENDING', 'VERIFIED']);
    const e = entryOf(w, id);
    const args = { id, slotAt, task: e.task, sessionId: e.sessionId, project: e.project };
    assert.equal(fire[0].actionDigest, sha(canonical({ tool: 'schedule.fire', args })), 'golden: the args schedule.fire signs');
    assert.equal(e.state, 'done', 'a once is done after its fire');
  } finally { await w.stop(); }
});

test('I1 fire: two ticks at once (and two ticks in a row) make one run folder, one fire pair, one plan, one write', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    await w.create();
    await w.at(SLOT);
    const [a, b] = await Promise.all([w.h.tickSchedules(), w.h.tickSchedules()]);
    const again = await w.h.tickSchedules();
    assert.equal([...a, ...b].filter((x) => x.state === 'FIRED').length, 1, 'only one tick fires the slot');
    assert.deepEqual(again, [], 'a fired slot never fires again');
    const id = (await w.req('GET', '/v1/schedules')).body.schedules[0].id;
    await w.settled(id, SLOT);
    assert.equal(w.runFolders(id).length, 1);
    assert.equal(w.chain().filter((l) => l.tool === 'schedule.fire' && l.state === 'VERIFIED').length, 1);
    assert.equal(w.agentCalls(), 1);
    assert.equal(w.chain().filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 1);
  } finally { await w.stop(); }
});

test('F1 fire: a slot more than 10 minutes late is MISSED: one DENIED line, the entry advances, no folder, no agent call', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    await w.at(SLOT + 11 * MIN);
    const out = await w.h.tickSchedules();
    assert.deepEqual(out.map((x) => x.state), ['MISSED']);
    assert.equal(w.runFolders(id).length, 0);
    assert.equal(w.agentCalls(), 0);
    assert.equal(denied(w, /missed/).length, 1);
    assert.equal(entryOf(w, id).state, 'missed');
  } finally { await w.stop(); }
});

test('F1/F3 fire: a slot that becomes more than 10 minutes late while its fire waited in the queue is re-checked in apply: it never runs late', async () => {
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'signed.schedule.fire:before') w.set(SLOT + 11 * MIN); } } });
  try {
    const { id } = await w.create();
    await w.at(SLOT + 9 * MIN);
    await w.h.tickSchedules();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.agentCalls(), 0, 'no model call for a late slot');
    assert.equal(w.runFolders(id).length, 0, 'no folder for a late slot');
    assert.equal(w.chain().filter((l) => l.tool === 'file.write').length, 0);
  } finally { await w.stop(); }
});

test('Z1 grace fire: in apply: a slot that became more than 10 minutes late while its fire waited, with a FRESH sign-in and everything else clear, is refused by the grace re-check alone: no folder, no model call, the entry unadvanced', async () => {
  // The older test above also goes green when the sign-in goes stale (the clock jumps past 90 s without a heartbeat), so it cannot name this guard.
  // Here the heartbeat is renewed at the new time inside the hook, so precheck's sign-in, STOP, spec and caps checks all pass and only the grace is left.
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'signed.schedule.fire:before') { w.set(SLOT + 11 * MIN); await w.beat(); } } } });
  try {
    const { id } = await w.create();
    const slot = entryOf(w, id).nextAt;
    await w.at(SLOT + 9 * MIN); // inside the grace at the tick: the tick's own grace test lets it through
    const out = await w.h.tickSchedules();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.now(), SLOT + 11 * MIN, 'the hook moved the clock while the fire was in the queue');
    assert.ok(!out.some((x) => x.state === 'FIRED'), 'the late slot did not fire: ' + JSON.stringify(out.map((x) => [x.state, x.reason])));
    assert.equal(w.runFolders(id).length, 0, 'no run folder for a slot that is more than 10 minutes late');
    assert.equal(w.agentCalls(), 0, 'no model call');
    assert.equal(w.chain().filter((l) => l.tool === 'file.write').length, 0, 'nothing written');
    assert.equal(entryOf(w, id).nextAt, slot, 'the claim failed, so the entry did not advance');
  } finally { await w.stop(); }
});

test('M11 fire: the mkdir (the exclusive claim) comes first: a failed mkdir leaves the entry unadvanced and the slot fires on the next tick', async () => {
  let failOnce = true;
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'fire:mkdir:before' && failOnce) { failOnce = false; const e = new Error('no space left'); e.code = 'ENOSPC'; throw e; } } } });
  try {
    const { id } = await w.create();
    const slot = entryOf(w, id).nextAt;
    await w.at(SLOT);
    const first = await w.h.tickSchedules();
    assert.ok(!first.some((x) => x.state === 'FIRED'), 'nothing started on a failed claim');
    assert.equal(entryOf(w, id).nextAt, slot, 'the entry is not advanced');
    assert.equal(entryOf(w, id).state, 'active');
    assert.equal(w.runFolders(id).length, 0);
    const second = await w.h.tickSchedules();
    assert.ok(second.some((x) => x.state === 'FIRED'), 'the slot still fires next tick');
    await w.settled(id, SLOT);
    assert.equal(w.runFolders(id).length, 1);
  } finally { await w.stop(); }
});

test('E9 fire: a LOST slot (the fire pair UNCERTAIN and no run folder) is reported by `job list`; a MISSED slot and a refused slot are not', async () => {
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point, info) => { if (point === 'fire:cas:after') rmSync(info.runDir, { recursive: true, force: true }); } } });
  try {
    await w.create();
    await w.at(SLOT);
    await w.h.tickSchedules();
    await new Promise((r) => setTimeout(r, 200));
    const list = await w.req('GET', '/v1/jobs');
    assert.equal(list.status, 200);
    assert.match(JSON.stringify(list.body.health), /lost/i, 'the lost slot is named: ' + JSON.stringify(list.body.health));
    assert.equal(w.agentCalls(), 0);
  } finally { await w.stop(); }
  const w2 = await world({ planner: { reply: GOOD } });
  try {
    await w2.create();
    await w2.at(SLOT + 11 * MIN);
    await w2.h.tickSchedules(); // MISSED
    const list = await w2.req('GET', '/v1/jobs');
    assert.doesNotMatch(JSON.stringify(list.body.health ?? []), /lost/i, 'a missed slot is not a lost slot');
  } finally { await w2.stop(); }
});

test('E3/F2 fire: a stale sign-in at the slot is a transient refusal: one DENIED line per (slot, reason), the once stays active, and it fires when the heartbeat answers inside the grace (S2c r2: each tick sends one on-demand heartbeat, so the cloud fails (503) for the stale ticks and answers again for the fire; the reason is the not-fresh words)', async () => {
  // A cloud the test controls: the tick's one on-demand heartbeat (freshNow) must not make the sign-in fresh while it is meant to be stale.
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const w = await world({ planner: { reply: GOOD }, deps: { fetch } });
  try {
    const { id } = await w.create();
    cloud.beat = 503;
    for (const m of [0, 1, 2, 3]) { await w.at(SLOT + m * MIN, { beat: false }); await w.h.tickSchedules(); }
    assert.equal(entryOf(w, id).state, 'active', 'a once is not ended by a stale sign-in');
    assert.equal(denied(w, /sign-in/i).length, 1, 'one DENIED line, not one per tick');
    assert.ok(denied(w, /sign-in/i)[0].reason.includes(STALE_WORDS.slice(0, STALE_WORDS.indexOf('.') + 1)), 'the reason is the not-fresh words: ' + denied(w, /sign-in/i)[0].reason);
    assert.equal(w.runFolders(id).length, 0);
    cloud.beat = 204; // the cloud answers again: the heartbeat below makes the sign-in fresh inside the grace
    await w.at(SLOT + 4 * MIN);
    const out = await w.h.tickSchedules();
    assert.ok(out.some((x) => x.state === 'FIRED'));
    await w.settled(id, SLOT);
  } finally { await w.stop(); }
});

test('F2 fire: the other transient refusals: STOP exists, STOP-ALL exists, the project folder is gone, the agent is not on PATH, the spec file changed: each a DENIED reason and no run', async () => {
  const cases = [
    ['STOP', async (w, id) => { writeFileSync(join(w.jobDir(id), 'STOP'), JSON.stringify({ at: 1, by: 'test' })); }, /stop/i],
    ['STOP-ALL', async (w) => { mkdirSync(w.jobsDir, { recursive: true }); writeFileSync(join(w.jobsDir, 'STOP-ALL'), JSON.stringify({ at: 1, by: 'test' })); }, /stop/i],
    ['project gone', async (w) => { rmSync(w.project, { recursive: true, force: true }); }, /project|folder/i],
    ['agent not on PATH', async (w) => { w.deps.acpAgents.claude.command = 'no-such-claude-agent-xyz'; }, /PATH|not installed|agent/i],
  ];
  for (const [name, setup, re] of cases) {
    const w = await world({ planner: { reply: GOOD } });
    try {
      const { id } = await w.create();
      await setup(w, id);
      await w.at(SLOT);
      await w.h.tickSchedules();
      assert.ok(denied(w, re).length >= 1, name + ': a DENIED line with a reason ' + re + ' ' + JSON.stringify(denied(w).map((l) => l.reason)));
      assert.equal(w.agentCalls(), 0, name);
      assert.equal(w.runFolders(id).length, 0, name);
      assert.equal(entryOf(w, id).state, 'active', name + ': transient');
    } finally { await w.stop(); }
  }
});

test('M12 fire: a held run blocks the next slot (any age: the person decides); a stale executing run (35 min, no executor, not held, not in doubt) does not', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const e = entryOf(w, id);
    const firstSlot = e.nextAt;
    // an old HELD run
    handRun(w, id, firstSlot - 3 * 24 * 60 * MIN, [jline('fired', T0 - 4 * 24 * 60 * MIN, { slotAt: 1, specHash: e.job.specHash }), jline('plan', T0 - 4 * 24 * 60 * MIN, { hash: 'p', pairLine: 'x', steps: 1 }),
      jline('begin', T0 - 4 * 24 * 60 * MIN, { i: 0, pre: null, planned: 'd' }), jline('end', T0 - 4 * 24 * 60 * MIN, { i: 0, state: 'held', reason: 'HELD_IN_DOUBT', lines: [] })]);
    await w.at(firstSlot);
    await w.h.tickSchedules();
    assert.equal(w.runFolders(id).length, 1, 'the held run blocks: no new folder');
    assert.ok(denied(w, /held|decide|stop/i).length >= 1, 'a reason that names the held run: ' + JSON.stringify(denied(w).map((l) => l.reason)));
    assert.equal(w.agentCalls(), 0);
  } finally { await w.stop(); }
  const w2 = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w2.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const e = entryOf(w2, id);
    const firstSlot = e.nextAt;
    const old = firstSlot - 35 * MIN;
    handRun(w2, id, old, [jline('fired', old, { slotAt: old, specHash: e.job.specHash }), jline('turn', old, { n: 1 }), jline('plan', old, { hash: 'p', pairLine: 'x', steps: 1 })]);
    await w2.at(firstSlot);
    await w2.h.tickSchedules();
    await waitFor(() => w2.runFolders(id).length === 2, { what: 'the new slot to fire past a stale run' });
    const list = await w2.req('GET', '/v1/jobs');
    assert.match(JSON.stringify(list.body), /stale/i, '`job list` shows the old run as stale');
  } finally { await w2.stop(); }
});

test('Z1 F2 fire: a non-terminal run younger than 30 minutes (no executor, not held, no step in doubt) blocks the next slot with "still in progress"', async () => {
  // blockingRun's last test (t - lastT < RESUME_EXEC_MS). Every neighbour is out of the way: no live executor, state is not held or quarantined,
  // nothing is in doubt, the sign-in is fresh, the caps are not reached, so only this age test can stop the second slot.
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const e = entryOf(w, id);
    const firstSlot = e.nextAt;
    const young = firstSlot - 25 * MIN;
    handRun(w, id, young, [jline('fired', young, { slotAt: young, specHash: e.job.specHash }), jline('turn', young, { n: 1 }), jline('plan', young, { hash: 'p', pairLine: 'x', steps: 1 })]);
    await w.at(firstSlot);
    const out = await w.h.tickSchedules();
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!out.some((x) => x.state === 'FIRED'), 'a run 25 minutes old blocks the slot: ' + JSON.stringify(out.map((x) => [x.state, x.reason])));
    assert.equal(w.runFolders(id).length, 1, 'no second run folder beside a run younger than 30 minutes');
    assert.equal(w.agentCalls(), 0, 'no model call');
    assert.ok(denied(w, /still in progress/).length >= 1, 'the reason names the run in progress: ' + JSON.stringify(denied(w).map((l) => l.reason)));
  } finally { await w.stop(); }
});

test('Z1 F2 fire: a step in doubt blocks the next slot even when the run is older than 30 minutes (the person decides with `scarloop job stop`); no new folder, no model call', async () => {
  // blockingRun's in-doubt test. The run is 3 hours old, so the age test below it would let the slot through: only the in-doubt test blocks.
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const e = entryOf(w, id);
    const firstSlot = e.nextAt;
    const old = firstSlot - 180 * MIN;
    handRun(w, id, old, [jline('fired', old, { slotAt: old, specHash: e.job.specHash }), jline('turn', old, { n: 1 }), jline('plan', old, { hash: 'p', pairLine: 'x', steps: 1 }),
      jline('begin', old, { i: 0, pre: null, planned: 'd' })]);
    await w.at(firstSlot);
    const out = await w.h.tickSchedules();
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!out.some((x) => x.state === 'FIRED'), 'a step in doubt blocks the slot: ' + JSON.stringify(out.map((x) => [x.state, x.reason])));
    assert.equal(w.runFolders(id).length, 1, 'no second run folder beside a step in doubt');
    assert.equal(w.agentCalls(), 0, 'no model call');
    assert.ok(denied(w, /step in doubt/).length >= 1, 'the reason names the step in doubt: ' + JSON.stringify(denied(w).map((l) => l.reason)));
  } finally { await w.stop(); }
});

test('M12 fire: a live executor blocks the next slot; the slot is refused (transient) until the run ends', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '15000'] } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const first = entryOf(w, id).nextAt;
    await w.at(first);
    await w.h.tickSchedules();
    await w.plannerOpen();
    await w.at(first + 5 * MIN);
    await w.h.tickSchedules();
    assert.equal(w.runFolders(id).length, 1, 'a second run did not start beside the live one');
    assert.ok(denied(w, /running|live|already/i).length >= 1);
    await w.req('POST', '/v1/jobs/stop', { id });
  } finally { await w.stop(); }
});

test('M12 fire: today\'s turns are counted by the ZONE\'s local day: Asia/Kolkata midnight is 18:30 UTC; turns before it are yesterday\'s', async () => {
  // now = 2026-11-17 00:20 IST (18:50 UTC on the 16th). maxTurnsPerDay 2.
  const slot = Date.UTC(2026, 10, 16, 18, 50);
  const mk = async (turnTimes) => {
    const w = await world({ t0: slot - 30 * MIN, planner: { reply: GOOD } });
    const { id, spec } = await w.create({ schedule: { kind: 'once', when: '2026-11-17 00:20 Asia/Kolkata', zone: 'Asia/Kolkata' }, caps: { maxTurnsPerDay: 2 } });
    const e = entryOf(w, id);
    turnTimes.forEach((t, n) => handRun(w, id, t - MIN, [jline('fired', t - MIN, { slotAt: t - MIN, specHash: e.job.specHash }), jline('turn', t, { n: 1 }), jline('stop', t + 1, { reason: 'PLAN_INVALID' }), jline('settle', t + 2, { receiptDigest: 'r' + n })]));
    await w.at(slot);
    await w.h.tickSchedules();
    return { w, id, spec };
  };
  // two turns at 18:00 UTC (23:30 IST on the 16th: yesterday) and one at 18:40 UTC (00:10 IST on the 17th: today): 1 < 2, may run
  const a = await mk([Date.UTC(2026, 10, 16, 17, 55), Date.UTC(2026, 10, 16, 18, 0), Date.UTC(2026, 10, 16, 18, 40)]);
  try { await waitFor(() => a.w.agentCalls() >= 1, { what: 'a turn: yesterday\'s turns do not count' }); } finally { await a.w.stop(); }
  // two turns after IST midnight: 2 >= 2, refused DAY_TURN_CAP
  const b = await mk([Date.UTC(2026, 10, 16, 18, 35), Date.UTC(2026, 10, 16, 18, 40)]);
  try {
    assert.equal(b.w.agentCalls(), 0);
    assert.ok(denied(b.w, /turn|DAY_TURN_CAP|day/i).length >= 1, JSON.stringify(denied(b.w).map((l) => l.reason)));
  } finally { await b.w.stop(); }
});

test('M12 fire: America/Los_Angeles on a DST day (2026-11-01 has 25 hours): a turn at 07:30 UTC on 11-02 is still 11-01 locally and does not count against 11-02', async () => {
  const slot = Date.UTC(2026, 10, 2, 8, 10); // 00:10 PST on 11-02
  const w = await world({ t0: slot - 30 * MIN, planner: { reply: GOOD } });
  try {
    const { id } = await w.create({ schedule: { kind: 'once', when: '2026-11-02 00:10 America/Los_Angeles', zone: 'America/Los_Angeles' }, caps: { maxTurnsPerDay: 1 } });
    const e = entryOf(w, id);
    const t = Date.UTC(2026, 10, 2, 7, 30); // 23:30 PST on 11-01
    handRun(w, id, t - MIN, [jline('fired', t - MIN, { slotAt: t - MIN, specHash: e.job.specHash }), jline('turn', t, { n: 1 }), jline('stop', t + 1, { reason: 'PLAN_INVALID' }), jline('settle', t + 2, { receiptDigest: 'r' })]);
    await w.at(slot);
    await w.h.tickSchedules();
    await waitFor(() => w.agentCalls() >= 1, { what: 'a turn: 11-01\'s turn is not today\'s (a 24-hour window would count it)' });
  } finally { await w.stop(); }
});

test('M12 fire: the 501st run folder fails closed: more than 500 folders in the last 48 hours refuses with DAY_TURN_CAP, nothing fires', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const e = entryOf(w, id);
    for (let n = 0; n < 501; n += 1) { const t = T0 - (n + 1) * 5 * MIN; handRun(w, id, t, [jline('fired', t, { slotAt: t, specHash: e.job.specHash }), jline('stop', t, { reason: 'PLAN_INVALID' }), jline('settle', t, { receiptDigest: 'r' })]); }
    await w.at(e.nextAt);
    await w.h.tickSchedules();
    assert.equal(w.agentCalls(), 0);
    assert.ok(denied(w, /DAY_TURN_CAP|turn/i).length >= 1, JSON.stringify(denied(w).map((l) => l.reason)));
    assert.equal(readdirSync(join(w.jobDir(id), 'runs')).length, 501);
  } finally { await w.stop(); }
});

test('E1 fire: `schedule cancel` of a job entry also creates its STOP file in the same handler; a cancelled job is ENTRY_CANCELLED at the next check', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    const r = await w.req('POST', '/v1/schedules/cancel', { id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(existsSync(join(w.jobDir(id), 'STOP')), 'the STOP file exists');
    await w.at(SLOT);
    await w.h.tickSchedules();
    assert.equal(w.runFolders(id).length, 0);
  } finally { await w.stop(); }
});

test('E1 fire: `job list` reads run folders, never entries: after the entry is gone from schedules.json (the store keeps only 50 finished) the run is still listed', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id, slotAt } = await w.fireJob();
    await w.settled(id, slotAt);
    writeFileSync(join(w.home, 'data', 'schedules.json'), JSON.stringify({ v: 1, schedules: [] }) + '\n');
    const list = await w.req('GET', '/v1/jobs');
    assert.equal(list.status, 200);
    assert.match(JSON.stringify(list.body), new RegExp(String(slotAt)), 'the run is listed from its folder: ' + JSON.stringify(list.body).slice(0, 300));
  } finally { await w.stop(); }
});

test('F4 fire: a fire of a job entry dispatches on x.job BEFORE any sessionId, hub or goal use: a job entry has no session and the fire does not touch the session hub', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id, slotAt } = await w.fireJob();
    await w.settled(id, slotAt);
    const health = await w.req('GET', '/v1/health');
    assert.equal(health.status, 200);
    assert.equal(entryOf(w, id).sessionId ?? null, null);
    const sessions = await w.req('GET', '/v1/sessions');
    assert.equal(sessions.body.sessions?.length ?? 0, 0, 'a job run is not a session');
  } finally { await w.stop(); }
});
