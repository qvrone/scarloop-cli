// I9: the harness stopping. A harness stop (also SIGTERM) leaves a run resumable (`interrupted`, never `stop`, never
// `settle`) and leaves no planner child; plain /v1/shutdown counts `liveJobs` in `busy` and is refused while a job
// runs; /v1/health and `scarloop agents` list running jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIN, SLOT, planText, runCli, viewOf, waitFor, world } from './job-helpers.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('E8 lifecycle: shutdown WITHOUT force while a job is planning is 409 and `busy` counts the running job; with nothing running it is not refused', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '20000'] } });
  try {
    const { id } = await w.fireJob();
    await w.plannerOpen();
    const r = await w.req('POST', '/v1/shutdown', {});
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /job|running|busy/i);
    await w.req('POST', '/v1/jobs/stop', { id });
  } finally { await w.stop(); }
});

test('E8 lifecycle: /v1/health and `scarloop agents` list a running job; the entry disappears when the run ends', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '20000'] } });
  try {
    const { id } = await w.fireJob();
    await w.plannerOpen();
    const health = await w.req('GET', '/v1/health');
    assert.match(JSON.stringify(health.body), new RegExp(id.slice(0, 8)), 'health lists the running job: ' + JSON.stringify(health.body).slice(0, 300));
    const agents = await runCli(w, ['agents'], { tty: false });
    assert.match(agents.stdout, /job/i);
    assert.match(agents.stdout, new RegExp(id.slice(0, 8)));
    await w.req('POST', '/v1/jobs/stop', { id });
  } finally { await w.stop(); }
});

test('I9 lifecycle: `/v1/shutdown --force` mid-plan: the planner is aborted and gone, the journal has `interrupted`, NO stop and NO settle; the answer says how many runs resume', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '30000'] } });
  try {
    const { id, slotAt } = await w.fireJob();
    await w.plannerOpen();
    const pid = Number(readFileSync(w.af.pid, 'utf8'));
    const r = await w.req('POST', '/v1/shutdown', { force: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /resume|1 /i, 'it says how many runs resume at the next start');
    await waitFor(() => !alive(pid), { ms: 5000, what: 'no planner child left' });
    const v = viewOf(w.runDir(id, slotAt));
    assert.ok(v.interrupted.length >= 1, 'interrupted line: ' + JSON.stringify(v.kinds));
    assert.equal(v.stop, null);
    assert.equal(v.settled, false);
  } finally { await w.stop(); }
});

test('M6/I9 lifecycle: SIGTERM mid-plan (deps.onStop) leaves `interrupted`, not `stopped`; the next boot RESUMES the run (B1) and the file is written once', async () => {
  let stopFn = null;
  const w = await world({ planner: { replySeq: 'still thinking|' + GOOD, args: ['--delay-ms', '1500'] }, deps: { onStop: (fn) => { stopFn = fn; } } });
  try {
    const { id, slotAt } = await w.fireJob();
    await w.plannerOpen();
    assert.equal(typeof stopFn, 'function', 'the harness registered its stop handler with deps.onStop');
    stopFn();
    await waitFor(() => viewOf(w.runDir(id, slotAt)).interrupted.length >= 1, { what: 'the interrupted line' });
    const v = viewOf(w.runDir(id, slotAt));
    assert.equal(v.stop, null, 'a harness stop is never a stop reason (M6)');
    assert.equal(v.settled, false);
    await new Promise((r) => setTimeout(r, 200));
    await w.restart();
    await w.beat();
    await w.settled(id, slotAt);
    assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), 'The brief.\n');
    assert.equal(w.chain().filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 1);
  } finally { await w.stop(); }
});

test('M5/E8 lifecycle: stop() waits at most 10 s of fake time for the executor (deps.sleep), then kills any planner child still alive', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '60000', '--ignore-cancel'] } });
  try {
    await w.fireJob();
    await w.plannerOpen();
    const pid = Number(readFileSync(w.af.pid, 'utf8'));
    const t0 = Date.now();
    await w.stop();
    assert.ok(Date.now() - t0 < 15_000, 'stop() returned in real seconds, not the planner\'s 60: ' + (Date.now() - t0));
    assert.ok(w.sleeps.some((ms) => ms === 10_000 || ms === 2000), 'the bound is on deps.sleep: ' + JSON.stringify(w.sleeps));
    await waitFor(() => !alive(pid), { ms: 5000, what: 'the stubborn planner to be killed' });
  } finally { await w.stop(); }
});

test('Z14 M5/E8 lifecycle (SIGKILL): a harness stop kills a planner child that ignores cancel AND SIGTERM and whose own reap is stuck: shutdown\'s SIGKILL loop is what removes it', async () => {
  // reap() (the per-turn kill) is held on its first 2 s timer, so it never kills; the ACP client's SIGTERM is ignored by the agent. The only thing
  // left that can remove the child before stop() returns is the loop at the end of shutdown(). It runs after the bounded 10 s wait for executors
  // (real time), so this test takes about 10 s.
  let release;
  const gate = new Promise((r) => { release = r; });
  let held = false;
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '60000', '--ignore-cancel', '--ignore-term'] },
    onSleep: async (ms) => { if (ms === 2000 && !held) { held = true; await gate; } } });
  let pid = 0;
  try {
    await w.fireJob();
    await w.plannerOpen();
    pid = Number(readFileSync(w.af.pid, 'utf8'));
    assert.ok(pid > 0);
    await w.stop();
    assert.equal(held, true, 'reap() was reached and held on its 2 s timer (the neighbour is out of the way)');
    await waitFor(() => !alive(pid), { ms: 3000, what: 'shutdown to kill the planner child that ignores cancel and SIGTERM' });
  } finally {
    release();
    if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    await w.stop();
  }
});

test('E8 lifecycle: stop() aborts every job stopper FIRST (before awaiting the chain): an executor waiting on a slow planner does not delay the harness for the planner\'s whole turn', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '60000'] } });
  try {
    await w.fireJob();
    await w.plannerOpen();
    const t0 = Date.now();
    await w.stop();
    assert.ok(Date.now() - t0 < 15_000, 'took ' + (Date.now() - t0) + ' ms');
    assert.equal(existsSync(w.h.paths.socket), false, 'the socket is gone');
  } finally { await w.stop(); }
});
