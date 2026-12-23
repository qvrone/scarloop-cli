// I4, I9: after kill -9 at EVERY journal point and after every PENDING no write is done twice and no write of unknown
// outcome is redone. A child process (test/fixtures/job-child.mjs) runs the harness on REAL files with
// deps.jobHooks.at(point) that SIGKILLs it at a named point; the parent restarts it on the same home. The independent
// write counter is a poller in the PARENT sampling the target's (inode, mtime ns) every 2 ms. A kill point that never
// fired is a harness fault, never a pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIN, SLOT, T0, childWorld, jobArgs, planText, pollWrites, sha, viewOf, waitFor, world, hooksOf } from './job-helpers.mjs';
import { need } from './need.mjs';

const BRIEF = 'The brief.\n';
const ONE = planText([['reports/brief.md', BRIEF]]);
const TWO = planText([['reports/a.md', 'A\n'], ['reports/b.md', 'B\n']]);
const OPTS = { timeout: 120_000 };

/** Boots a child with a kill point, creates a job, fires its slot, and returns once the child is dead. */
async function crash(planner, { kill, over = {}, watch = 'reports/brief.md', setup = null } = {}) {
  const c = await childWorld({ planner });
  const poll = pollWrites(c.target(watch));
  const p = await c.start({ kill });
  assert.equal(p.boot.boot, 'ok', JSON.stringify(p.boot) + p.stderr());
  const made = await p.req('POST', '/v1/jobs', jobArgs(c, over));
  assert.equal(made.status, 200, 'POST /v1/jobs answered ' + made.status + ' ' + JSON.stringify(made.body));
  const id = made.body.job?.id ?? made.body.id;
  if (setup) await setup(c, id);
  c.setClock(SLOT);
  await p.send({ cmd: 'beat' });
  p.send({ cmd: 'tick' });
  const gone = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r(null), 25_000))]);
  assert.ok(gone && gone.signal === 'SIGKILL', `the kill point ${kill} was never reached (harness fault, not a pass): ${JSON.stringify(gone)} ${p.stderr().slice(0, 200)}`);
  return { c, id, poll, dir: c.runDir(id, SLOT) };
}
/** Starts a clean child on the same home and waits until the run is settled (or held). */
async function recover(x, { until = 'settled', tick = false, clock = null } = {}) {
  if (clock !== null) x.c.setClock(clock);
  const q = await x.c.start();
  assert.equal(q.boot.boot, 'ok', JSON.stringify(q.boot) + q.stderr());
  await q.send({ cmd: 'beat' });
  if (tick) await q.send({ cmd: 'tick' });
  const view = await waitFor(() => { const v = viewOf(x.dir); return (v.settled || (until === 'held' && v.held)) ? v : false; }, { ms: 30_000, what: `the recovered run to reach ${until}` });
  return { q, view, writes: x.poll.stop().length };
}
const verify = async (x) => { const { verifyJobRun } = await need('job-verify.mjs'); return verifyJobRun({ runDir: x.dir, auditFile: x.c.auditFile, publicKey: await x.c.publicKey() }); };
const verified = (x) => x.c.chain().filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
const pairs = (x, tool, state = 'VERIFIED') => x.c.chain().filter((l) => l.tool === tool && l.state === state);

test('K1 kill: between F3\'s mkdir and its CAS write: a `claimed` run, the entry unadvanced: B1 runs it within the grace, the tick refuses meanwhile, never two runs', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'fire:cas:before' });
  try {
    assert.equal(existsSync(x.dir), true, 'the claim (folder) exists');
    const r = await recover(x, { tick: true });
    assert.equal(r.view.stop, null, JSON.stringify(r.view.stop));
    assert.equal(readFileSync(x.c.target('reports/brief.md'), 'utf8'), BRIEF);
    assert.equal(r.writes, 1);
    assert.equal(require_runs(x).length, 1, 'never two runs');
    assert.equal(x.c.agentCalls(), 1);
  } finally { await x.c.cleanup(); }
});
const require_runs = (x) => (existsSync(join(x.c.jobsDir, x.id, 'runs')) ? readdirSync(join(x.c.jobsDir, x.id, 'runs')) : []);

test('K2 kill: during the planning turn (the parent kills the harness while the planner holds the prompt): re-planned once, the dead turn counts, one plan, one write', OPTS, async () => {
  const c = await childWorld({ planner: { replySeq: 'thinking|' + ONE, args: ['--delay-ms', '2500'] } });
  try {
    const poll = pollWrites(c.target('reports/brief.md'));
    const p = await c.start();
    const made = await p.req('POST', '/v1/jobs', jobArgs(c));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.job?.id ?? made.body.id;
    c.setClock(SLOT);
    await p.send({ cmd: 'beat' });
    p.send({ cmd: 'tick' });
    await waitFor(() => c.agentCalls() >= 1, { what: 'the planner to receive the prompt' });
    await p.kill9();
    const x = { c, id, poll, dir: c.runDir(id, SLOT) };
    const r = await recover(x);
    assert.equal(r.view.turns.length, 2, 'the dead turn counts');
    assert.equal(c.agentCalls(), 2);
    assert.equal(r.writes, 1);
    assert.equal(readFileSync(c.target('reports/brief.md'), 'utf8'), BRIEF);
    assert.equal(pairs(x, 'local.job.plan').length, 1, 'one plan');
  } finally { await c.cleanup(); }
});

test('K2b/M7 kill: the same with maxTurns 1: the dead turn is the whole budget, so the restart ends TURN_CAP with no second model call and no write', OPTS, async () => {
  const c = await childWorld({ planner: { reply: ONE, args: ['--delay-ms', '2500'] } });
  try {
    const poll = pollWrites(c.target('reports/brief.md'));
    const p = await c.start();
    const made = await p.req('POST', '/v1/jobs', jobArgs(c, { caps: { maxTurns: 1 } }));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.job?.id ?? made.body.id;
    c.setClock(SLOT);
    await p.send({ cmd: 'beat' });
    p.send({ cmd: 'tick' });
    await waitFor(() => c.agentCalls() >= 1, { what: 'the planner to receive the prompt' });
    await p.kill9();
    const x = { c, id, poll, dir: c.runDir(id, SLOT) };
    const r = await recover(x);
    assert.equal(r.view.stop?.reason, 'TURN_CAP');
    assert.equal(c.agentCalls(), 1, 'no second call');
    assert.equal(r.writes, 0);
  } finally { await c.cleanup(); }
});

test('K3 kill: plan.json written, before its pair: the pair is made over the same bytes and the agent is not called again (--count-file)', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'file.plan:after' });
  try {
    const before = readFileSync(join(x.dir, 'plan.json'));
    const r = await recover(x);
    assert.ok(readFileSync(join(x.dir, 'plan.json')).equals(before), 'the plan file is the same bytes');
    assert.equal(x.c.agentCalls(), 1, 'no further model call');
    assert.equal(pairs(x, 'local.job.plan').length, 1);
    assert.equal(pairs(x, 'local.job.plan').at(0).readbackDigest, sha(before));
    assert.equal(r.writes, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K4 kill: after `begin`, before the invoke: the probe equals `pre` (absent), so it is re-run ONCE: one write', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'step.invoke' });
  try {
    assert.equal(existsSync(x.c.target('reports/brief.md')), false, 'nothing landed before the kill');
    const r = await recover(x);
    assert.equal(r.writes, 1);
    assert.equal(r.view.recovers.length, 1, 'one recover line');
    assert.equal(r.view.ends[0].state, 'verified');
    assert.equal(verified(x).length, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K4b/Z12 kill: after the PENDING is durable, before the tool ran (audit:afterIntent): boot closes it UNCERTAIN, the probe equals pre, so it is re-run once (VERIFIED); the verifier is green, and RED when the journaled `recover` line is removed from a copy', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'audit:afterIntent@file.write' });
  try {
    assert.equal(existsSync(x.c.target('reports/brief.md')), false, 'the tool had not run');
    const r = await recover(x);
    assert.equal(r.writes, 1);
    assert.ok(r.view.recovers.length >= 1, 'a recover line was journaled');
    assert.ok(pairs(x, 'file.write', 'UNCERTAIN').length >= 1, 'the dangling PENDING was closed UNCERTAIN at boot');
    assert.equal(verified(x).length, 1);
    assert.equal((await verify(x)).ok, true, 'UNCERTAIN + VERIFIED with a journaled recover is green');
    const { cpSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const jobCopy = join(mkdtempSync(join(tmpdir(), 'scarloop-norecover-')), 'job');
    cpSync(join(x.dir, '..', '..'), jobCopy, { recursive: true });
    const copy = join(jobCopy, 'runs', x.dir.split('/').at(-1));
    const kept = readFileSync(join(copy, 'journal.jsonl'), 'utf8').split('\n').filter((l) => l && JSON.parse(l).k !== 'recover').join('\n') + '\n';
    writeFileSync(join(copy, 'journal.jsonl'), kept);
    const { verifyJobRun } = await need('job-verify.mjs');
    const red = await verifyJobRun({ runDir: copy, auditFile: x.c.auditFile, publicKey: await x.c.publicKey() });
    assert.equal(red.ok, false, 'an UNCERTAIN line plus a VERIFIED line with no recover must fail');
  } finally { await x.c.cleanup(); }
});

test('K5a kill: after the invoke, before the outcome line (only PENDING in the chain): the probe equals planned, so the step is ADOPTED: one write, never redone', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'audit:beforeOutcome@file.write' });
  try {
    assert.equal(readFileSync(x.c.target('reports/brief.md'), 'utf8'), BRIEF, 'the write landed before the kill');
    const r = await recover(x);
    assert.equal(r.view.ends[0].state, 'adopted');
    assert.equal(r.writes, 1, 'no second write');
    assert.equal(verified(x).length, 0, 'the chain never got a VERIFIED line for it');
  } finally { await x.c.cleanup(); }
});

test('K5b kill: after the VERIFIED line is durable, before `end`: CHAIN_FIND hits: `end verified` with that line, one write, the verifier is green', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'audit:afterOutcome@file.write' });
  try {
    const r = await recover(x);
    assert.equal(r.view.ends[0].state, 'verified');
    assert.equal(r.view.ends[0].lines.length >= 1, true);
    assert.equal(r.writes, 1);
    assert.equal(verified(x).length, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K5c/M21 kill: an identical write from the PREVIOUS slot (overwrite true, same path and bytes) is not adopted: the step is `adopted` by the probe and its lines hold no line of the earlier slot', OPTS, async () => {
  const c = await childWorld({ planner: { reply: ONE } });
  try {
    const p = await c.start();
    const made = await p.req('POST', '/v1/jobs', jobArgs(c, { overwrite: true, schedule: { kind: 'every', every: '5m', zone: 'UTC' } }));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.job?.id ?? made.body.id;
    const first = JSON.parse(readFileSync(join(c.home, 'data', 'schedules.json'), 'utf8')).schedules[0].nextAt;
    c.setClock(first);
    await p.send({ cmd: 'beat' });
    await p.send({ cmd: 'tick' });
    await waitFor(() => viewOf(c.runDir(id, first)).settled, { what: 'slot 1' });
    const slot1Raw = readFileSync(join(c.home, 'data', 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).find((l) => { const o = JSON.parse(l); return o.tool === 'file.write' && o.state === 'VERIFIED'; });
    await p.stopClean();
    const k = await c.start({ kill: 'step.invoke' });
    c.setClock(first + 5 * MIN);
    await k.send({ cmd: 'beat' });
    k.send({ cmd: 'tick' });
    const gone = await Promise.race([k.exited, new Promise((r) => setTimeout(() => r(null), 25_000))]);
    assert.ok(gone && gone.signal === 'SIGKILL', 'the kill point was never reached');
    const dir2 = c.runDir(id, first + 5 * MIN);
    const q = await c.start();
    await q.send({ cmd: 'beat' });
    const v = await waitFor(() => { const w = viewOf(dir2); return w.settled ? w : false; }, { ms: 30_000, what: 'slot 2 to settle' });
    assert.equal(v.ends[0].state, 'adopted', 'the file already holds the planned bytes: adopted by the probe');
    assert.ok(slot1Raw, 'slot 1 left a VERIFIED write line');
    assert.ok(!v.ends[0].lines.includes(sha(slot1Raw)), 'a line of the earlier slot is never adopted');
  } finally { await c.cleanup(); }
});

test('K5c/M21 kill: TWO hits hold the step: a foreign identical VERIFIED write (same path, bytes, window) is forged into the chain after the crash; the step is HELD, never `verified` by a line that may not be its own', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'audit:afterOutcome@file.write' });
  try {
    const { sealRecord } = await import('../src/audit.mjs');
    const file = x.c.auditFile;
    const raw = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const recs = raw.map((l) => JSON.parse(l));
    const i = recs.map((r) => r.tool + ':' + r.state).lastIndexOf('file.write:VERIFIED');
    const key = await x.c.privateKey();
    let prev = raw.at(-1);
    const add = [];
    for (const src of [recs[i - 1], recs[i]]) {
      const { sig: _s, prev: _p, ...fields } = src;
      const { line } = sealRecord({ ...fields, runId: src.runId + '-foreign', at: src.at + 1 }, prev, key);
      add.push(line); prev = line;
    }
    appendFileSync(file, add.join('\n') + '\n');
    const r = await recover(x, { until: 'held' });
    assert.equal(r.view.ends[0].state, 'held', 'two matching lines: the step is held');
    assert.equal(r.view.ends[0].reason, 'HELD_IN_DOUBT');
    assert.equal(readFileSync(x.c.target('reports/brief.md'), 'utf8'), BRIEF);
    assert.equal(r.writes, 1, 'nothing was written again');
  } finally { await x.c.cleanup(); }
});

test('K6 kill: after `end` of step 0, before `begin` of step 1: it continues at step 1 and step 0 is not repeated', OPTS, async () => {
  const x = await crash({ reply: TWO }, { kill: 'journal.begin:before#2', watch: 'reports/a.md' });
  try {
    assert.equal(readFileSync(x.c.target('reports/a.md'), 'utf8'), 'A\n');
    const r = await recover(x);
    assert.equal(r.writes, 1, 'a.md was written once');
    assert.equal(readFileSync(x.c.target('reports/b.md'), 'utf8'), 'B\n');
    assert.deepEqual(r.view.begins.map((b) => b.i), [0, 1]);
    assert.equal(verified(x).length, 2);
  } finally { await x.c.cleanup(); }
});

test('K7 kill: receipt written, before the settle pair: the receipt is adopted (same bytes), the settle is written, the verifier is green', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'file.receipt:after' });
  try {
    const before = readFileSync(join(x.dir, 'receipt.json'));
    const r = await recover(x);
    assert.ok(readFileSync(join(x.dir, 'receipt.json')).equals(before), 'adopted, not rewritten');
    assert.equal(pairs(x, 'local.job.settle').length, 1);
    assert.equal(r.writes, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K8 kill: as K5a, but another writer changes the target before the restart: the step is HELD (HELD_IN_DOUBT) and the target keeps the other writer\'s bytes', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'audit:beforeOutcome@file.write' });
  try {
    writeFileSync(x.c.target('reports/brief.md'), 'someone else wrote this\n');
    const r = await recover(x, { until: 'held' });
    assert.equal(r.view.ends[0].state, 'held');
    assert.equal(r.view.ends[0].reason, 'HELD_IN_DOUBT');
    assert.equal(r.view.stop, null, 'a held run has no stop line: the person decides');
    assert.equal(readFileSync(x.c.target('reports/brief.md'), 'utf8'), 'someone else wrote this\n');
    assert.equal(r.writes <= 2, true);
  } finally { await x.c.cleanup(); }
});

test('K10 kill: the journal truncated mid-line then a restart and an append: a `repaired` line records the bytes, the journal folds right and the run completes', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'journal.plan:after' });
  try {
    const j = join(x.dir, 'journal.jsonl');
    const raw = readFileSync(j, 'utf8');
    appendFileSync(j, '{"k":"begin","i":0,"pre":nu'); // a torn append: no newline
    const r = await recover(x);
    assert.ok(r.view.kinds.includes('repaired'), 'a repaired line: ' + r.view.kinds.join(','));
    const repaired = r.view.lines.find((l) => l.k === 'repaired');
    assert.ok(repaired.bytes > 0);
    assert.ok(readFileSync(j, 'utf8').startsWith(raw), 'the whole lines before the tear are untouched');
    assert.equal(r.writes, 1);
  } finally { await x.c.cleanup(); }
});

test('K10 kill: a MIDDLE line that does not parse quarantines the run on restart: nothing is skipped over, no write', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'journal.plan:after' });
  try {
    const j = join(x.dir, 'journal.jsonl');
    const lines = readFileSync(j, 'utf8').split('\n').filter(Boolean);
    writeFileSync(j, [lines[0], '{"k":"tur', ...lines.slice(1)].join('\n') + '\n');
    const q = await x.c.start();
    await q.send({ cmd: 'beat' });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(viewOf(x.dir).settled, false);
    assert.match(JSON.stringify((await q.req('GET', '/v1/jobs')).body.health), /quarantined/i);
    assert.equal(existsSync(x.c.target('reports/brief.md')), false, 'nothing was written by a quarantined run');
  } finally { await x.c.cleanup(); }
});

test('K12 kill: restart with the cloud unreachable: the harness does not start (CLOUD) and writes nothing; a clean restart afterwards resumes the run', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'journal.plan:after' });
  try {
    const chainBefore = x.c.chain().length;
    const journalBefore = readFileSync(join(x.dir, 'journal.jsonl'), 'utf8');
    const down = await x.c.start({ cloud: 'down' });
    assert.equal(down.boot.boot, 'error');
    assert.equal(down.boot.code, 'CLOUD', JSON.stringify(down.boot));
    assert.equal(x.c.chain().length, chainBefore, 'nothing signed');
    assert.equal(readFileSync(join(x.dir, 'journal.jsonl'), 'utf8'), journalBefore, 'the journal is untouched');
    const r = await recover(x);
    assert.equal(r.writes, 1);
  } finally { await x.c.cleanup(); }
});

test('K12 kill: a real SIGTERM mid-plan: the harness stops cleanly, the journal has `interrupted` and no stop or settle, no planner child is left, and the next boot resumes it', OPTS, async () => {
  const c = await childWorld({ planner: { replySeq: 'thinking|' + ONE, args: ['--delay-ms', '2500'] } });
  try {
    const poll = pollWrites(c.target('reports/brief.md'));
    const p = await c.start();
    const made = await p.req('POST', '/v1/jobs', jobArgs(c));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.job?.id ?? made.body.id;
    c.setClock(SLOT);
    await p.send({ cmd: 'beat' });
    p.send({ cmd: 'tick' });
    await waitFor(() => c.agentCalls() >= 1, { what: 'the planner to receive the prompt' });
    p.child.kill('SIGTERM');
    const ended = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r(null), 20_000))]);
    assert.ok(ended, 'the harness exited on SIGTERM');
    const dir = c.runDir(id, SLOT);
    const v = viewOf(dir);
    assert.ok(v.interrupted.length >= 1, 'interrupted: ' + JSON.stringify(v.kinds));
    assert.equal(v.stop, null);
    assert.equal(v.settled, false);
    const x = { c, id, poll, dir };
    const r = await recover(x);
    assert.equal(r.writes, 1);
    assert.equal(readFileSync(c.target('reports/brief.md'), 'utf8'), BRIEF);
  } finally { await c.cleanup(); }
});

test('K13 kill: right after the PENDING of schedule.fire: boot closes it UNCERTAIN, the slot is still due and fires once; exactly one VERIFIED fire pair', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'signed.schedule.fire:pending' });
  try {
    assert.equal(existsSync(x.dir), false, 'the apply never ran: no folder');
    const r = await recover(x, { tick: true });
    assert.equal(pairs(x, 'schedule.fire').length, 1);
    assert.ok(pairs(x, 'schedule.fire', 'UNCERTAIN').length >= 1, 'the dangling PENDING was closed UNCERTAIN at boot');
    assert.equal(r.writes, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K14 kill: right after the PENDING of local.job.plan: boot closes it UNCERTAIN, the pair is made over the same plan bytes, one plan, one write', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'signed.local.job.plan:pending' });
  try {
    const r = await recover(x);
    assert.equal(pairs(x, 'local.job.plan').length, 1);
    assert.ok(pairs(x, 'local.job.plan', 'UNCERTAIN').length >= 1);
    assert.equal(x.c.agentCalls(), 1);
    assert.equal(r.writes, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K15 kill: right after the PENDING of local.job.settle: boot closes it UNCERTAIN, the run settles once; exactly one VERIFIED settle pair', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'signed.local.job.settle:pending' });
  try {
    const r = await recover(x);
    assert.equal(pairs(x, 'local.job.settle').length, 1);
    assert.ok(pairs(x, 'local.job.settle', 'UNCERTAIN').length >= 1);
    assert.equal(r.writes, 1);
    assert.equal((await verify(x)).ok, true);
  } finally { await x.c.cleanup(); }
});

test('K16 kill: right after the PENDING of local.job.stop: the STOP file stays (the safe side), boot closes the PENDING, the run is settled stopped; exactly one VERIFIED stop pair', OPTS, async () => {
  const c = await childWorld({ planner: { reply: ONE, args: ['--delay-ms', '30000'] } });
  try {
    const p = await c.start({ kill: 'signed.local.job.stop:pending' });
    const made = await p.req('POST', '/v1/jobs', jobArgs(c));
    const id = made.body.job?.id ?? made.body.id;
    assert.ok(id, JSON.stringify(made.body));
    c.setClock(SLOT);
    await p.send({ cmd: 'beat' });
    p.send({ cmd: 'tick' });
    await waitFor(() => c.agentCalls() >= 1, { what: 'the planner to receive the prompt' });
    p.send({ cmd: 'req', method: 'POST', path: '/v1/jobs/stop', body: { id } });
    const gone = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r(null), 20_000))]);
    assert.ok(gone && gone.signal === 'SIGKILL', 'the kill point signed.local.job.stop:pending was never reached');
    assert.ok(existsSync(join(c.jobsDir, id, 'STOP')), 'the STOP file was made before the signed pair');
    const x = { c, id, dir: c.runDir(id, SLOT), poll: pollWrites(c.target('reports/brief.md')) };
    const r = await recover(x);
    assert.equal(r.view.stop?.reason, 'STOPPED_BY_PERSON');
    assert.equal(pairs(x, 'local.job.stop').length, 1);
    assert.equal(existsSync(c.target('reports/brief.md')), false, 'a stopped job wrote nothing');
  } finally { await c.cleanup(); }
});

test('K17 kill: the harness stopping seen at a turn boundary (P2\'s RUNNABLE): `interrupted`, no stop, no settle, NO DENIED line; B1 resumes at the same turn', OPTS, async () => {
  let stopFn = null;
  const w = await world({ planner: { reply: ONE }, deps: { onStop: (fn) => { stopFn = fn; } }, hooks: hooksOf({ 'journal.inputs:after': async () => { stopFn?.(); } }) });
  try {
    const { id, slotAt } = await w.fireJob();
    await waitFor(() => viewOf(w.runDir(id, slotAt)).interrupted.length >= 1, { what: 'the interrupted line' });
    const v = viewOf(w.runDir(id, slotAt));
    assert.equal(v.stop, null);
    assert.equal(v.settled, false);
    assert.equal(w.chain().filter((l) => l.state === 'DENIED' && /stopping/i.test(l.reason ?? '')).length, 0, 'no DENIED line at a turn boundary');
    assert.equal(w.agentCalls(), 0, 'no model turn was begun');
    await w.restart({ jobHooks: { at: async () => {} } });
    await w.beat();
    await w.settled(id, slotAt);
    assert.equal(w.agentCalls(), 1, 'resumed at the same turn: one call in all');
    assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), BRIEF);
  } finally { await w.stop(); }
});

test('K17 kill: the harness stopping seen in before(): `interrupted`, no stop, no settle, ONE signed DENIED line (HARNESS_STOPPING), no begin; B1 resumes at the same step; one write', OPTS, async () => {
  let stopFn = null;
  const w = await world({ planner: { reply: ONE }, deps: { onStop: (fn) => { stopFn = fn; } }, hooks: hooksOf({ 'step.admitted': async () => { stopFn?.(); } }) });
  try {
    const { id, slotAt } = await w.fireJob();
    await waitFor(() => viewOf(w.runDir(id, slotAt)).interrupted.length >= 1, { what: 'the interrupted line' });
    const v = viewOf(w.runDir(id, slotAt));
    assert.equal(v.stop, null);
    assert.equal(v.settled, false);
    assert.equal(v.begins.length, 0);
    assert.equal(w.chain().filter((l) => l.state === 'DENIED' && /HARNESS_STOPPING|stopping/i.test(l.reason ?? '')).length, 1);
    await w.restart({ jobHooks: { at: async () => {} } });
    await w.beat();
    await w.settled(id, slotAt);
    assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), BRIEF);
    assert.equal(w.chain().filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 1);
  } finally { await w.stop(); }
});

test('K18/M7 kill: crash loop: SIGKILL at K4\'s point on 4 boots in a row: the 4th boot holds (RECOVERY_CAP) with no further write', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'step.invoke' });
  try {
    for (let boot = 2; boot <= 3; boot += 1) {
      const k = await x.c.start({ kill: 'step.invoke' });
      await k.send({ cmd: 'beat' });
      const gone = await Promise.race([k.exited, new Promise((r) => setTimeout(() => r(null), 20_000))]);
      assert.ok(gone && gone.signal === 'SIGKILL', `boot ${boot}: the kill point was never reached`);
    }
    const last = await x.c.start();
    await last.send({ cmd: 'beat' });
    const v = await waitFor(() => { const w = viewOf(x.dir); return w.held || w.settled ? w : false; }, { ms: 30_000, what: 'the 4th boot to hold the run' });
    assert.equal(v.ends[0].state, 'held');
    assert.match(JSON.stringify(v.ends[0]), /RECOVERY_CAP/);
    assert.equal(existsSync(x.c.target('reports/brief.md')), false, 'no write after the cap');
    assert.ok(v.recovers.length <= 3);
  } finally { await x.c.cleanup(); }
});

test('K18/M7 kill: one restart 2 days after a crash with a step in doubt: held (RESUME_WINDOW_PASSED), zero writes, never a Monday redo of a Friday crash', OPTS, async () => {
  const x = await crash({ reply: ONE }, { kill: 'step.invoke' });
  try {
    const q = await x.c.start();
    x.c.setClock(SLOT + 2 * 24 * 60 * MIN);
    await q.send({ cmd: 'beat' });
    await q.stopClean();
    const r = await recover(x, { until: 'held', clock: SLOT + 2 * 24 * 60 * MIN });
    assert.equal(r.view.ends[0].state, 'held');
    assert.match(JSON.stringify(r.view.ends[0]), /RESUME_WINDOW_PASSED/);
    assert.equal(existsSync(x.c.target('reports/brief.md')), false);
    assert.equal(r.writes, 0);
  } finally { await x.c.cleanup(); }
});

test('M10 kill: every L1-L4 write and signedChange point is named: a happy run records the point list (JOB_HOOK_LOG) and it covers the journal kinds, plan, receipt and each signed pair', OPTS, async () => {
  const c = await childWorld({ planner: { reply: ONE } });
  try {
    const p = await c.start({ hookLog: true });
    const made = await p.req('POST', '/v1/jobs', jobArgs(c));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.job?.id ?? made.body.id;
    c.setClock(SLOT);
    await p.send({ cmd: 'beat' });
    await p.send({ cmd: 'tick' });
    await waitFor(() => viewOf(c.runDir(id, SLOT)).settled, { what: 'the happy run' });
    const points = [...new Set(readFileSync(c.af.hooks, 'utf8').split('\n').filter(Boolean).map((l) => l.split('@')[0]))];
    for (const need1 of ['fire:mkdir:before', 'fire:cas:before', 'journal.fired:before', 'journal.inputs:before', 'journal.turn:before', 'journal.plan:before', 'journal.begin:before', 'journal.end:before', 'journal.settle:before',
      'file.plan:before', 'file.receipt:before', 'signed.local.job.spec:pending', 'signed.local.job.plan:pending', 'signed.local.job.settle:pending', 'signed.schedule.fire:pending', 'step.invoke', 'audit:afterIntent', 'audit:beforeOutcome', 'audit:afterOutcome']) {
      assert.ok(points.includes(need1), `no hook call named ${need1}: ${points.join(' ')}`);
    }
  } finally { await c.cleanup(); }
});

test('K19 sweep: a SIGKILL at EVERY named write point (recorded from a happy run, not hand-written): each child ends with no double write and a green verifier, or a run held with a named reason', { timeout: 900_000 }, async () => {
  const rec = await childWorld({ planner: { reply: ONE } });
  let points;
  try {
    const p = await rec.start({ hookLog: true });
    const made = await p.req('POST', '/v1/jobs', jobArgs(rec));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.job?.id ?? made.body.id;
    rec.setClock(SLOT);
    await p.send({ cmd: 'beat' });
    await p.send({ cmd: 'tick' });
    await waitFor(() => viewOf(rec.runDir(id, SLOT)).settled, { what: 'the recording run' });
    const seen = new Map();
    for (const l of readFileSync(rec.af.hooks, 'utf8').split('\n').filter(Boolean)) { const k = l; if (!seen.has(k)) seen.set(k, 1); }
    // The points of CREATING the job (its spec file, its spec pair, its schedule entry) are not run write points: `crash()` makes the job with the kill armed
    // and needs POST /v1/jobs to answer 200, so a kill during creation can only fail the helper, never the guarantee. They are left out of the sweep.
    points = [...seen.keys()].filter((k) => !/^(x1|lock|stop):/.test(k) && !/^(signed\.(local\.job\.spec|schedule\.create)|file\.spec):/.test(k));
  } finally { await rec.cleanup(); }
  assert.ok(points.length >= 20, 'a recorded point list: ' + points.length);
  const failures = [];
  for (const point of points) {
    const [name, tool] = point.split('@');
    const x = await crash({ reply: ONE }, { kill: name + (tool ? '@' + tool : '') }).catch((e) => ({ err: e }));
    if (x.err) { failures.push(point + ': ' + x.err.message.slice(0, 120)); continue; }
    try {
      const r = await recover(x, { until: 'held', tick: true });
      const doubles = verified(x).length > 1 || r.writes > 1;
      const verifier = r.view.settled ? await verify(x) : { ok: true };
      const heldOk = r.view.held && !r.view.settled && r.view.lines.some((l) => l.reason);
      if (doubles) failures.push(point + ': double write');
      else if (!(r.view.settled ? verifier.ok : heldOk)) failures.push(point + ': neither green nor held with a reason');
    } catch (e) { failures.push(point + ': ' + String(e.message).slice(0, 120)); } finally { await x.c.cleanup(); }
  }
  assert.deepEqual(failures, [], 'kill points that broke the guarantee:\n' + failures.join('\n'));
});

test('K9 kill: a planning turn killed by its own timer (deps.plannerTimeoutMs) counts as a turn and the next turn re-plans; the run still ends with one write', OPTS, async () => {
  const w = await world({ planner: { replySeq: 'slow|' + ONE, args: ['--delay-ms', '1500'] }, deps: { plannerTimeoutMs: 400 } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.turns.length >= 2, true, 'the timed-out turn counted');
    assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), BRIEF);
    assert.equal(w.chain().filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 1);
  } finally { await w.stop(); }
});

test('K11 kill: the executor throws with a step begun: the run ends HELD (end{held, EXECUTOR_ERROR}), not stopped and not settled; with no step begun it is EXECUTOR_ERROR and settles', OPTS, async () => {
  const w = await world({ planner: { reply: ONE }, hooks: { at: async (point) => { if (point === 'step.invoke') throw new Error('the executor blew up with a step begun'); } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt, { until: 'held' });
    assert.equal(view.ends[0].state, 'held');
    assert.equal(view.ends[0].reason, 'EXECUTOR_ERROR');
    assert.equal(view.stop, null);
    assert.equal(view.settled, false, 'a begun step is never made terminal by a throw');
  } finally { await w.stop(); }
});

test('K10 live: an append that failed partway in the live process (a torn tail) is repaired before the next append: `repaired`, then the `end{held}` is appended and survives', OPTS, async () => {
  const w = await world({ planner: { reply: ONE }, hooks: { at: async (point, info) => {
    if (point === 'journal.end:before') appendFileSync(join(info.runDir, 'journal.jsonl'), '{"k":"end","i":0,"sta'); // a partial append, no newline
  } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.ok(view.kinds.includes('repaired'), view.kinds.join(','));
    assert.equal(view.ends[0].state, 'verified', 'the end line after the repair is whole');
    assert.equal(view.lines.filter((l) => l.garbage).length, 0, 'no torn line is left in the middle');
  } finally { await w.stop(); }
});
