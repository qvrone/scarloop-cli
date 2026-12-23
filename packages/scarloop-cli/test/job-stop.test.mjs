// I6: the owner can stop a job at any moment and it is effective at the LAST instant. `job stop` writes the STOP file
// itself (L3, outside `serialized`), so it works with the harness down or hung and while a planner session is open; a
// step that has begun finishes and records its outcome; the next does not begin; STOP, STOP-ALL and the entry are read
// from disk at every check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SLOT, assertJobRefusal, hooksOf, planText, runCli, viewOf, waitFor, world } from './job-helpers.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const TWO = planText([['reports/a.md', 'A\n'], ['reports/b.md', 'B\n']]);
const stopFile = (w, id) => join(w.jobDir(id), 'STOP');
const handRun = (w, id, slotAt, lines) => { const dir = w.runDir(id, slotAt); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'journal.jsonl'), lines.map((l) => JSON.stringify({ t: 1, ran: 0, ...l }) + '\n').join('')); return dir; };

test('X1/I6 stop: `job stop` during a planning turn answers 200, the STOP file exists with {at, by}, the planner child is gone within real seconds, and the run ends STOPPED_BY_PERSON', async () => {
  const w = await world({ planner: { reply: GOOD, args: ['--delay-ms', '30000'] } });
  try {
    const { id, slotAt } = await w.fireJob();
    await w.plannerOpen();
    const pid = Number(readFileSync(w.af.pid, 'utf8'));
    const r = await w.req('POST', '/v1/jobs/stop', { id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const stop = JSON.parse(readFileSync(stopFile(w, id), 'utf8'));
    assert.equal(typeof stop.at, 'number');
    assert.equal(typeof stop.by, 'string');
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { ms: 5000, what: 'the planner process to be gone' });
    const { view, dir } = await w.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'STOPPED_BY_PERSON');
    assert.equal(existsSync(join(w.project, 'reports', 'brief.md')), false, 'nothing was written');
    assert.equal(w.chain().filter((l) => l.tool === 'local.job.stop' && l.state === 'VERIFIED').length, 1, 'the signed stop pair, after the file');
    void dir;
  } finally { await w.stop(); }
});

test('X1 stop: it is idempotent: a second `job stop` is 200 and changes nothing; `--all` writes STOP-ALL and each job\'s STOP', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const a = await w.create({ name: 'a' });
    const b = await w.create({ name: 'b' });
    assert.equal((await w.req('POST', '/v1/jobs/stop', { id: a.id })).status, 200);
    const before = readFileSync(stopFile(w, a.id), 'utf8');
    assert.equal((await w.req('POST', '/v1/jobs/stop', { id: a.id })).status, 200);
    assert.equal(readFileSync(stopFile(w, a.id), 'utf8'), before, 'the first STOP stands');
    assert.equal((await w.req('POST', '/v1/jobs/stop', { all: true })).status, 200);
    assert.ok(existsSync(join(w.jobsDir, 'STOP-ALL')));
    assert.ok(existsSync(stopFile(w, b.id)), '--all also stops each job');
  } finally { await w.stop(); }
});

test('X1/Z7 stop: with the harness DOWN `scarloop job stop` writes the STOP file itself; the next harness refuses to fire the job (B1 and the tick)', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    await w.stop();
    const r = await runCli(w, ['job', 'stop', id], { tty: false });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(existsSync(stopFile(w, id)), 'the CLI made the file with no harness');
    assert.equal(statSync(stopFile(w, id)).isFile(), true);
    await w.restart();
    await w.at(SLOT);
    await w.h.tickSchedules();
    assert.equal(w.runFolders(id).length, 0, 'the stopped job did not fire');
    assert.equal(w.agentCalls(), 0);
    assert.ok(w.chain().some((l) => l.state === 'DENIED' && l.tool === 'schedule.fire'), 'a signed refusal names it');
  } finally { await w.stop(); }
});

test('X1/Z7 stop: with the harness DOWN `scarloop job stop --all` writes STOP-ALL itself (not only each job\'s STOP)', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    await w.stop();
    const r = await runCli(w, ['job', 'stop', '--all'], { tty: false });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(existsSync(join(w.jobDir(id), '..', 'STOP-ALL')), 'the CLI made STOP-ALL with no harness');
    assert.ok(existsSync(stopFile(w, id)), 'and the job\'s own STOP');
  } finally { await w.stop(); }
});

test('X1 stop: `scarloop job stop` with an unknown id or none is a usage error, not a silent 0', async () => {
  const w = await world();
  try {
    const none = await runCli(w, ['job', 'stop'], { tty: false });
    assertJobRefusal(assert, none, null);
    const bad = await runCli(w, ['job', 'stop', 'ffffffff-ffff-4fff-8fff-ffffffffffff'], { tty: false });
    assertJobRefusal(assert, bad, /no job|unknown|not found/i);
  } finally { await w.stop(); }
});

test('X3/Z7 stop: a STOP that lands after a step is admitted but before before() runs stops it: refused in before(), no begin, no write, one DENIED line', async () => {
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point, info) => { if (point === 'step.admitted') writeFileSync(join(info.jobDir ?? w.jobDir(info.job), 'STOP'), JSON.stringify({ at: 1, by: 'test' })); } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'STOPPED_BY_PERSON');
    assert.equal(view.begins.length, 0);
    assert.equal(w.chain().filter((l) => l.tool === 'file.write' && l.state !== 'DENIED').length, 0);
    assert.equal(existsSync(join(w.project, 'reports', 'brief.md')), false);
  } finally { await w.stop(); }
});

test('X3 stop: a step that has begun finishes and records its outcome; the next step does not begin (the Esc rule)', async () => {
  const w = await world({ planner: { reply: TWO }, hooks: { at: async (point, info) => { if (point === 'journal.begin:after' && info.i === 0) writeFileSync(join(w.jobDir(info.job), 'STOP'), JSON.stringify({ at: 1, by: 'test' })); } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view, dir } = await w.settled(id, slotAt);
    assert.equal(view.ends[0].state, 'verified', 'the begun step finished');
    assert.equal(readFileSync(join(w.project, 'reports', 'a.md'), 'utf8'), 'A\n');
    assert.equal(existsSync(join(w.project, 'reports', 'b.md')), false, 'the next did not begin');
    assert.equal(view.stop?.reason, 'STOPPED_BY_PERSON');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8')).steps.map((s) => s.state), ['verified', 'skipped']);
  } finally { await w.stop(); }
});

test('X3/Z7 stop: STOP-ALL is read at every check too, with no per-job STOP', async () => {
  const w = await world({ planner: { reply: TWO }, hooks: { at: async (point, info) => { if (point === 'journal.plan:after') { mkdirSync(w.jobsDir, { recursive: true }); writeFileSync(join(w.jobsDir, 'STOP-ALL'), JSON.stringify({ at: 1, by: 'test' })); } void info; } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'STOPPED_BY_PERSON');
    assert.equal(view.begins.length, 0);
  } finally { await w.stop(); }
});

test('X3/Z7 stop: the entry being cancelled or missing ends the run ENTRY_CANCELLED at the next check (a `once` entry that is `done` is fine, so the happy path is not a stop)', async () => {
  const cancel = async (w, id, how) => {
    const f = join(w.home, 'data', 'schedules.json');
    const o = JSON.parse(readFileSync(f, 'utf8'));
    o.schedules = how === 'missing' ? [] : o.schedules.map((x) => (x.id === id ? { ...x, state: 'cancelled' } : x));
    writeFileSync(f, JSON.stringify(o));
  };
  for (const how of ['cancelled', 'missing']) {
    const ref = {};
    const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'journal.plan:after') await cancel(w, ref.id, how); } } });
    try {
      const j = await w.create();
      ref.id = j.id;
      await w.fireAt(SLOT);
      const { view } = await w.settled(j.id, SLOT);
      assert.equal(view.stop?.reason, 'ENTRY_CANCELLED', how);
      assert.equal(existsSync(join(w.project, 'reports', 'brief.md')), false, how);
    } finally { await w.stop(); }
  }
});

test('X2 stop: `job start <id>` removes STOP in a signed local.job.start pair; `--all` removes STOP-ALL only and leaves per-job STOP files; start of a job with no STOP is a no-op 200', async () => {
  const w = await world();
  try {
    const { id } = await w.create();
    await w.req('POST', '/v1/jobs/stop', { id });
    assert.ok(existsSync(stopFile(w, id)));
    const s = await w.req('POST', '/v1/jobs/start', { id });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(existsSync(stopFile(w, id)), false);
    assert.deepEqual(w.chain().filter((l) => l.tool === 'local.job.start').map((l) => l.state), ['PENDING', 'VERIFIED']);
    await w.req('POST', '/v1/jobs/stop', { all: true });
    assert.ok(existsSync(join(w.jobsDir, 'STOP-ALL')) && existsSync(stopFile(w, id)));
    assert.equal((await w.req('POST', '/v1/jobs/start', { all: true })).status, 200);
    assert.equal(existsSync(join(w.jobsDir, 'STOP-ALL')), false);
    assert.ok(existsSync(stopFile(w, id)), 'per-job STOP files stay');
    assert.equal((await w.req('POST', '/v1/jobs/start', { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })).status, 404);
  } finally { await w.stop(); }
});

test('M9/M16 stop: RUN(runKey) between X1\'s check and its first append is a no-op (hook x1:claimed): a tick during X1 starts no claim and no executor, and X1 ends the run', async () => {
  let w;
  let during = null;
  w = await world({ planner: { reply: GOOD }, hooks: { at: async (point, info) => {
    if (point === 'x1:claimed') {
      const id = info.job;
      const before = w.runFolders(id).length;
      await w.at(w.now() + 5 * 60_000);
      await w.h.tickSchedules(); // the next slot is due while X1 holds its claim
      during = { folders: w.runFolders(id).length - before, calls: w.agentCalls() };
    }
  } } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const first = JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules[0].nextAt;
    const dir = handRun(w, id, first - 2 * 60_000, []); // a `claimed` run (empty journal), non-terminal, no executor
    await w.at(first - 60_000);
    const r = await w.req('POST', '/v1/jobs/stop', { id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(during, { folders: 0, calls: 0 }, 'the tick during X1 started nothing');
    const v = viewOf(dir);
    assert.equal(v.stop?.reason, 'STOPPED_BY_PERSON');
    assert.equal(v.settled, true);
  } finally { await w.stop(); }
});

test('X1 stop: a run held for a step in doubt ends `abandoned`: the step gets end{held, HELD_IN_DOUBT} (the person\'s stop never probes and never writes), then stop and settle; the job can fire again', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' } });
    const old = SLOT - 3 * 60 * 60_000;
    const dir = handRun(w, id, old, [{ k: 'fired', slotAt: old, specHash: 'x' }, { k: 'plan', hash: 'p', pairLine: 'x', steps: 1 }, { k: 'begin', i: 0, pre: null, planned: 'd' }]);
    const r = await w.req('POST', '/v1/jobs/stop', { id });
    assert.equal(r.status, 200);
    const v = viewOf(dir);
    assert.equal(v.ends[0].state, 'held');
    assert.equal(v.ends[0].reason, 'HELD_IN_DOUBT');
    assert.equal(v.stop.reason, 'STOPPED_BY_PERSON');
    assert.equal(v.settled, true);
    assert.equal(w.chain().filter((l) => l.tool === 'file.write').length, 0, 'the stop wrote nothing');
    const receipt = JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'));
    assert.equal(receipt.outcome, 'abandoned');
    await w.req('POST', '/v1/jobs/start', { id });
    const list = await w.req('GET', '/v1/jobs');
    assert.doesNotMatch(JSON.stringify(list.body.health ?? []), /held/i, 'nothing is held any more');
  } finally { await w.stop(); }
});
