// Guards that the whole-harness tests cannot show red because a neighbour masks them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from '../src/audit.mjs';
import { MIN, sha, waitFor } from './need.mjs';
import { SLOT_AT, unitWorld } from './job-unit-helpers.mjs';

const stateOf = (w) => w.jobs.list().jobs[0].runs.at(-1);
const end0 = (w) => w.journal().find((l) => l.k === 'end' && l.i === 0);
const later = (ms) => new Promise((r) => setTimeout(r, ms));

test('unit: an honest run through the scripted port is `done`: one write, a receipt, a settle pair, a settle line (the control every red below is measured against)', async () => {
  const w = unitWorld();
  const r = await w.run();
  assert.equal(r.state, 'done', JSON.stringify(w.journal().slice(-3)));
  assert.deepEqual(w.written, ['reports/brief.md']);
  assert.equal(w.receipt().outcome, 'done');
  assert.equal(w.chain().filter((l) => l.tool === 'local.job.settle' && l.state === 'VERIFIED').length, 1);
  assert.ok(w.kinds().includes('settle'));
});

test('Z1 live set (R0): RUN called twice for one run key while the first executor is live answers ALREADY_LIVE and starts no second executor (the mkdir claim and precheck are not in this path)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let reached = false;
  const w = unitWorld({ hooks: { at: async (point) => { if (point === 'journal.fired:before') { reached = true; await gate; } } } });
  const first = w.run();
  await waitFor(() => reached, { what: 'the first executor to reach its first journal line' });
  const second = await Promise.race([w.run(), later(1500).then(() => ({ state: 'THE SECOND CALL IS ALSO WAITING' }))]);
  assert.equal(second.state, 'ALREADY_LIVE', 'a second RUN of a live run key must be a no-op');
  release();
  assert.equal((await first).state, 'done');
  assert.equal(w.journal().filter((l) => l.k === 'fired').length, 1, 'one executor, one fired line');
  assert.equal(w.written.length, 1, 'the file was written once');
});

const unknownOutcome = (lines) => async (dir, tool, args, o, dflt) => {
  if (tool !== 'file.write') return dflt(dir, tool, args, o);
  if (o.before) { const b = await o.before(); if (b?.refuse) return dflt(dir, tool, args, { ...o, before: async () => b }); }
  if (o.onInvoke) await o.onInvoke();
  return { state: lines.length ? 'UNCERTAIN' : null, tool, ruleId: 'x', reason: null, readbackDigest: null, outcome: 'failure', error: lines.length ? 'OUTCOME_UNKNOWN: the handler timed out and the write may still land' : 'the handler timed out',
    lines: lines.map((state, i) => ({ digest: String(i).repeat(64).slice(0, 64), tool: 'file.write', state })) };
};
test('Z4 C3 (in process): the write\'s outcome is unknown and the file is still absent (`pre` is absent too): the step is HELD, never failed, because a late write is still possible', async () => {
  const w = unitWorld({ fileCall: unknownOutcome(['PENDING', 'UNCERTAIN']) });
  const r = await w.run();
  assert.equal(r.state, 'held', 'the run is held for the person, not settled: ' + JSON.stringify(w.journal().slice(-2)));
  assert.equal(end0(w).state, 'held');
  assert.equal(end0(w).reason, 'HELD_IN_DOUBT');
  assert.equal(w.kinds().includes('stop'), false);
  assert.equal(w.kinds().includes('settle'), false);
  assert.equal(existsSync(join(w.project, 'reports', 'brief.md')), false, 'nothing landed (yet)');
});
test('Z4 C3 (in process): the call answered with NO signed write line at all (the gateway never reported one) and the file is absent: the step is HELD', async () => {
  const w = unitWorld({ fileCall: unknownOutcome([]) });
  const r = await w.run();
  assert.equal(r.state, 'held');
  assert.equal(end0(w).state, 'held');
});
test('Z4 C4 (in process): the handler REJECTED (a signed FAILED line, no unknown outcome) and the file is absent: the step is failed, not held (the control for C3)', async () => {
  const w = unitWorld({ fileCall: async (dir, tool, args, o, dflt) => { if (tool !== 'file.write') return dflt(dir, tool, args, o); await o.before?.(); return { state: 'FAILED', tool, ruleId: 'x', outcome: 'failure', error: 'EACCES: permission denied', readbackDigest: null, lines: [{ digest: 'a'.repeat(64), tool, state: 'PENDING' }, { digest: 'b'.repeat(64), tool, state: 'FAILED' }] }; } });
  const r = await w.run();
  assert.notEqual(r.state, 'held');
  assert.equal(end0(w).state, 'failed');
});

const foreignReadback = (landing) => async (dir, tool, args, o, dflt) => {
  if (tool !== 'file.write') return dflt(dir, tool, args, o);
  await o.before?.();
  await o.onInvoke?.();
  if (landing === 'foreign') { mkdirSync(join(dir, 'reports'), { recursive: true }); writeFileSync(join(dir, args.path), 'foreign bytes\n'); }
  const rb = sha('some other bytes');
  return { state: 'VERIFIED', tool, ruleId: 'x', reason: null, readbackDigest: rb, outcome: 'success', value: {}, lines: [{ digest: 'a'.repeat(64), tool, state: 'PENDING' }, { digest: 'b'.repeat(64), tool, state: 'VERIFIED' }] };
};
test('Z6 C1 (in process): a VERIFIED line whose read-back is NOT the planned digest is never called verified; foreign bytes on disk: held', async () => {
  const w = unitWorld({ fileCall: foreignReadback('foreign') });
  const r = await w.run();
  assert.notEqual(end0(w).state, 'verified', 'a read-back that is not the planned digest is not a verified write');
  assert.equal(end0(w).state, 'held');
  assert.equal(r.state, 'held');
});
test('Z6 C1 (in process): the same read-back mismatch with the file still absent: failed STEP_UNVERIFIED, never verified', async () => {
  const w = unitWorld({ fileCall: foreignReadback('absent') });
  await w.run();
  assert.equal(end0(w).state, 'failed');
  assert.equal(end0(w).reason, 'STEP_UNVERIFIED');
});

test('Z9 T3 (in process): a receipt.json that already exists and says another outcome is NOT adopted: the run is held RECEIPT_MISMATCH, no settle pair is signed, no `settle` line, the old bytes stay', async () => {
  const old = canonical({ v: 1, job: 'x', slotAt: 1, specHash: 'f'.repeat(64), planHash: null, steps: [], outcome: 'failed', reason: 'EXECUTOR_ERROR' }) + '\n';
  const w = unitWorld({ receipt: old });
  const r = await w.run();
  assert.equal(r.state, 'held', JSON.stringify(w.journal().slice(-2)));
  assert.ok(w.journal().some((l) => l.k === 'hold' && l.reason === 'RECEIPT_MISMATCH'));
  assert.equal(w.kinds().includes('settle'), false);
  assert.equal(w.chain().filter((l) => l.tool === 'local.job.settle').length, 0, 'no settle pair for a receipt nobody checked');
  assert.equal(readFileSync(join(w.runDir, 'receipt.json'), 'utf8'), old);
});

test('Z8 DAY_TURN_CAP at P2 (precheck is not in this path): a run that already finds the day\'s turns spent ends DAY_TURN_CAP BEFORE any model turn is journaled or asked', async () => {
  const w = unitWorld({ plan: null, spec: { caps: { maxTurnsPerDay: 2 } } });
  w.otherRun(SLOT_AT - 3 * 60 * MIN, [{ k: 'fired', t: SLOT_AT - 90 * MIN, ran: 0 }, { k: 'turn', n: 1, t: SLOT_AT - 80 * MIN, ran: 0 }, { k: 'turn', n: 2, t: SLOT_AT - 70 * MIN, ran: 0 }]);
  const r = await w.run();
  assert.equal(w.kinds().includes('turn'), false, 'no turn was spent: ' + JSON.stringify(w.journal().map((l) => l.k)));
  assert.equal(w.journal().find((l) => l.k === 'stop')?.reason, 'DAY_TURN_CAP');
  assert.equal(r.state, 'capped');
});
test('Z8 P2 TURN_CAP: a run whose own turns are spent ends TURN_CAP without asking again (the cap of the run, not of the day)', async () => {
  const w = unitWorld({ plan: null, spec: { caps: { maxTurns: 1 } } });
  writeFileSync(join(w.runDir, 'journal.jsonl'), [{ k: 'fired', t: w.st.clock, ran: 0 }, { k: 'turn', n: 1, t: w.st.clock, ran: 0 }].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const r = await w.run();
  assert.equal(w.journal().filter((l) => l.k === 'turn').length, 1, 'no second turn');
  assert.equal(w.journal().find((l) => l.k === 'stop')?.reason, 'TURN_CAP');
  assert.equal(r.state, 'capped');
});

// ------------------------------------------------------------------------------------------------------------------ Z14 / I11
// `job list` health lines, one condition each, with nothing else able to say it. A silent stop is the failure these pin.
const health = (w) => w.jobs.list().health.join('\n');
test('Z14/I11 health: the audit failed, a stale sign-in, a damaged schedules file, a STOP file and STOP-ALL are each a health line of their own', () => {
  const w = unitWorld();
  assert.deepEqual(w.list().health, [], 'a healthy job has no health line');
  w.st.auditFailed = true;
  assert.match(health(w), /the run audit failed: nothing runs until the harness is restarted/);
  w.st.auditFailed = false;
  w.st.fresh = false;
  assert.match(health(w), /the sign-in is not fresh/);
  w.st.fresh = true;
  writeFileSync(join(w.jobsDir, w.id, 'STOP'), '{"at":1,"by":"job stop"}\n');
  assert.match(health(w), /has a STOP file: it will not run/);
  writeFileSync(join(w.jobsDir, 'STOP-ALL'), '{"at":1}\n');
  assert.match(health(w), /STOP-ALL is set: all jobs are stopped/);
  const d = unitWorld({ port: { schedules: { load: () => { throw new Error('schedules.json is damaged at line 3'); } } } });
  assert.match(health(d), /schedules\.json is damaged at line 3 \(the schedules file is damaged: nothing fires/);
});
test('Z14/I11 health: a HELD run is a health line naming the run and `job stop`', async () => {
  const w = unitWorld({ fileCall: unknownOutcome(['PENDING', 'UNCERTAIN']) });
  await w.run();
  assert.equal(stateOf(w).state, 'held');
  assert.match(health(w), /run .* of job [0-9a-f]{8} is held: a step is in doubt or a receipt did not match; scarloop job stop [0-9a-f]{8} ends it/);
});
test('Z14/I11 health: a QUARANTINED run (a bad line in the middle of its journal) is a health line', () => {
  const w = unitWorld({ plan: null });
  const f = [{ k: 'fired', t: w.st.clock, ran: 0 }, '{not json', { k: 'turn', n: 1, t: w.st.clock, ran: 0 }].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  writeFileSync(join(w.runDir, 'journal.jsonl'), f);
  assert.equal(stateOf(w).state, 'quarantined');
  assert.match(health(w), /is quarantined \(its journal has a bad line\); scarloop job stop [0-9a-f]{8} ends it/);
});
test('Z14/I11 health: a DAMAGED run (its journal could not be written in this process) is a health line', async () => {
  const w = unitWorld({ plan: null });
  w.lock(); // the run folder is read-only: the first journal append fails
  try {
    await w.run();
    assert.equal(stateOf(w).state, 'damaged');
    assert.match(health(w), /is damaged \(its journal could not be written\); scarloop job stop [0-9a-f]{8} ends it/);
  } finally { w.unlock(); }
});
test('Z14/I11 health: a STALE run (no live executor, nothing written for 30 minutes, not held) is a health line', () => {
  const w = unitWorld({ plan: null, now: SLOT_AT + 40 * MIN });
  writeFileSync(join(w.runDir, 'journal.jsonl'), JSON.stringify({ k: 'fired', t: SLOT_AT, ran: 0, slotAt: SLOT_AT, specHash: w.specHash }) + '\n');
  assert.equal(stateOf(w).state, 'stale');
  assert.match(health(w), /is stale \(no live executor, nothing written for 30 minutes\); scarloop job stop [0-9a-f]{8} ends it/);
});
test('Z14/I11 health: a run left SETTLING (the settle pair was not confirmed) is a health line', async () => {
  const w = unitWorld({ port: { signedChange: async (tool, args, rule, apply, readback, expected) => (tool === 'local.job.settle' ? { state: 'UNCERTAIN' } : unitWorldSign(w, tool, args, rule, apply, readback, expected)) } });
  await w.run();
  assert.equal(stateOf(w).state, 'settling');
  assert.match(health(w), /is settling: its receipt or settle line is not written yet/);
});
// a settle-refusing port still signs the other pairs (the plan pair) honestly
async function unitWorldSign(w, tool, args, rule, apply, readback, expected) {
  await apply();
  const exp = typeof expected === 'function' ? expected() : expected;
  const actionDigest = sha(canonical({ tool, args }));
  const base = { runId: 'r-' + tool, tool, ...rule, decision: 'allow', actionDigest };
  w.append({ ...base, state: 'PENDING', readbackDigest: null });
  const got = await readback();
  const ok = got === exp;
  const line = w.append({ ...base, state: ok ? 'VERIFIED' : 'UNCERTAIN', readbackDigest: ok ? got : null });
  return { state: ok ? 'VERIFIED' : 'UNCERTAIN', readbackDigest: ok ? got : null, auditDigest: sha(line) };
}
test('Z14/I11 health: the last run ending `done_nothing` and `done_partial` each say so, in their own words (never plain done)', async () => {
  const none = unitWorld({ plan: [] });
  await none.run();
  assert.equal(stateOf(none).outcome, 'done_nothing');
  assert.match(health(none), /the last run of job [0-9a-f]{8} ended done_nothing: the plan said there was nothing to do/);
  const part = unitWorld();
  // the plan exists, so the inputs are not gathered again: the `inputs` line (an unreadable input) is the journal's own
  writeFileSync(join(part.runDir, 'journal.jsonl'), [{ k: 'fired', t: part.st.clock, ran: 0, slotAt: SLOT_AT, specHash: part.specHash }, { k: 'inputs', digests: [], cut: [], unreadable: ['notes/missing.md'], withheld: [], t: part.st.clock, ran: 0 }].map((l) => JSON.stringify(l)).join('\n') + '\n');
  await part.run();
  assert.equal(stateOf(part).outcome, 'done_partial');
  assert.match(health(part), /ended done_partial: an input was unreadable, cut or withheld/);
  const ok = unitWorld();
  await ok.run();
  assert.equal(stateOf(ok).outcome, 'done');
  assert.doesNotMatch(health(ok), /ended done/, 'a plain done is not a health line');
});
test('Z14/I11 health: a LOST slot (its schedule.fire pair is UNCERTAIN and no run folder exists) is a health line', () => {
  const lostAt = SLOT_AT + 20 * MIN;
  const w = unitWorld({ entry: { state: 'done', nextAt: lostAt }, plan: null });
  const args = { id: w.id, slotAt: lostAt, task: w.spec.task, sessionId: null, project: w.project };
  w.append({ runId: 'f1', tool: 'schedule.fire', ruleId: 'local.schedule', ruleVersion: 1, decision: 'allow', actionDigest: sha(canonical({ tool: 'schedule.fire', args })), state: 'PENDING', readbackDigest: null });
  w.append({ runId: 'f1', tool: 'schedule.fire', ruleId: 'local.schedule', ruleVersion: 1, decision: 'allow', actionDigest: sha(canonical({ tool: 'schedule.fire', args })), state: 'UNCERTAIN', readbackDigest: null });
  assert.match(health(w), /a slot of job [0-9a-f]{8} was lost: its fire could not be confirmed and no run folder exists/);
});

import { randomUUID } from 'node:crypto';
const pairOf = (w, tool, args, readback) => {
  const actionDigest = sha(canonical({ tool, args }));
  const base = { runId: randomUUID(), tool, ruleId: 'local.job', ruleVersion: 1, decision: 'allow', actionDigest };
  w.append({ ...base, state: 'PENDING', readbackDigest: null });
  w.append({ ...base, state: 'VERIFIED', readbackDigest: readback });
};
const canonicalBytes = (o) => Buffer.from(canonical(o) + '\n', 'utf8');
const stopReason = (w) => w.journal().find((l) => l.k === 'stop')?.reason ?? null;

test('Z5 S0 re-lint: a plan.json that was PLANTED (it never went through LINT: adoptPlan pairs whatever file is on disk) and names another tool is refused PLAN_INVALID at S0, and nothing is written', async () => {
  const w = unitWorld();
  const planted = { v: 1, summary: 'x', steps: [{ tool: 'shell.run', args: { path: 'reports/brief.md', content: 'The brief.\n' } }] }; // every other check would pass it: the write guard and the prefix test read only args
  writeFileSync(join(w.runDir, 'plan.json'), canonicalBytes(planted));
  const r = await w.run();
  assert.equal(stopReason(w), 'PLAN_INVALID', JSON.stringify(w.journal().slice(-3)));
  assert.deepEqual(w.written, [], 'nothing was written');
  assert.notEqual(r.state, 'done');
});
test('Z5 S0 re-lint (control): the same plan with the tool the envelope allows is carried out', async () => {
  const w = unitWorld();
  writeFileSync(join(w.runDir, 'plan.json'), canonicalBytes({ v: 1, summary: 'x', steps: [{ tool: 'file.write', args: { path: 'reports/brief.md', content: 'The brief.\n' } }] }));
  assert.equal((await w.run()).state, 'done');
});

test('Z5 S0 journal hash: the plan on disk is paired in the chain and passes LINT, but the journal names ANOTHER plan hash (a plan swapped after it was journaled, with its own pair): PLAN_UNPAIRED, nothing is written', async () => {
  const other = canonicalBytes({ v: 1, summary: 'swapped', steps: [{ tool: 'file.write', args: { path: 'reports/other.md', content: 'Swapped.\n' } }] });
  let w;
  w = unitWorld({ hooks: { at: async (point) => {
    if (point !== 'journal.plan:after') return;
    writeFileSync(join(w.runDir, 'plan.json'), other); // the file changes after the journal named the first plan
    pairOf(w, 'local.job.plan', { job: w.id, slotAt: w.slotAt, planHash: sha(other) }, sha(other)); // and it has a perfectly good pair
  } } });
  const r = await w.run();
  assert.equal(stopReason(w), 'PLAN_UNPAIRED', JSON.stringify(w.journal().slice(-3)));
  assert.deepEqual(w.written, []);
  assert.notEqual(r.state, 'done');
});

test('Z5 fired.specHash recheck: the envelope was RE-APPROVED mid-run (spec.json changed, its spec pair signed, the schedule entry points at it): the run that began under the old envelope stops SPEC_CHANGED and writes nothing more', async () => {
  let w;
  w = unitWorld({ plan: [['reports/a.md', 'A\n'], ['reports/b.md', 'B\n']], hooks: { at: async (point, info) => {
    if (point !== 'journal.end:after' || info.i !== 0) return;
    const spec2 = { ...w.spec, name: 'daily brief (edited)' };
    const bytes = canonicalBytes(spec2);
    writeFileSync(join(w.jobsDir, w.id, 'spec.json'), bytes);
    const hash2 = sha(canonical(spec2));
    pairOf(w, 'local.job.spec', { job: w.id, specHash: hash2 }, sha(bytes)); // the spec pair of the new envelope
    w.entry.job = { specHash: hash2 }; // and the entry names it, so neither the pair check nor the entry check has anything to say
  } } });
  const r = await w.run();
  assert.equal(stopReason(w), 'SPEC_CHANGED', JSON.stringify(w.journal().slice(-3)));
  assert.deepEqual(w.written, ['reports/a.md'], 'step 1 never began');
  assert.notEqual(r.state, 'done');
});

test('Z18 the outbound scan of the ASSEMBLED prompt (the scan of each input is not in this path): a prompt the scanner refuses ends PLAN_FAILED BEFORE a turn is journaled or asked', async () => {
  const w = unitWorld({ plan: null, scan: (text) => (text.includes('You are planning ONE small job') ? { ok: false, ruleId: 'test.prompt' } : { ok: true }), port: { onPath: () => '/bin/true' } });
  const r = await w.run();
  assert.equal(w.kinds().includes('turn'), false, 'no turn was journaled: ' + JSON.stringify(w.journal().map((l) => l.k)));
  assert.equal(stopReason(w), 'PLAN_FAILED');
  assert.notEqual(r.state, 'done');
});

test('Z18 the model check at SPAWN (the check at create and at fire are not in this path): a spec.json that names another agent never starts a process', async () => {
  const spawned = [];
  const w = unitWorld({ plan: null, spec: { model: 'acp:codex' }, port: { onPath: () => '/bin/true', acpSpawn: (cmd) => { spawned.push(cmd); throw new Error('spawn reached: the model check did not stop it'); } } });
  await w.run();
  assert.deepEqual(spawned, [], 'the agent was never spawned');
  assert.equal(w.journal().filter((l) => l.k === 'turn').length > 0, true, 'the run did reach the planner turn (so the check is the one stopping the spawn)');
});
test('Z18 the model check at spawn (control): a claude envelope does reach the spawn', async () => {
  const spawned = [];
  const w = unitWorld({ plan: null, port: { onPath: () => '/bin/true', acpSpawn: (cmd) => { spawned.push(cmd); throw new Error('stop here'); } } });
  await w.run();
  assert.ok(spawned.length >= 1, 'a claude planner is spawned');
});

test('Z18 the model check at FIRE (precheck): a spec.json that names another agent is refused SPEC_CHANGED with PLANNER_AGENT_UNSUPPORTED; a claude envelope passes', () => {
  const ok = unitWorld({ port: { onPath: () => '/bin/true' } });
  rmSync(ok.runDir, { recursive: true, force: true }); // the slot's own folder would be "a run still in progress"
  assert.equal(ok.jobs.precheck(ok.entry, ok.slotAt), null);
  const w = unitWorld({ spec: { model: 'acp:codex' }, port: { onPath: () => '/bin/true' } });
  rmSync(w.runDir, { recursive: true, force: true });
  const why = w.jobs.precheck(w.entry, w.slotAt);
  assert.match(String(why?.reason), /PLANNER_AGENT_UNSUPPORTED/);
});

// ---- round 6: recovery guards reached with the neighbours out of the way
const journalByHand = (w, lines) => writeFileSync(join(w.runDir, 'journal.jsonl'), lines.map((l) => JSON.stringify({ t: w.st.clock, ran: 0, ...l })).join('\n') + '\n');
const widenedDigest = (args) => sha(canonical({ tool: 'file.write', args: { ...args, workspaceId: WORKSPACE, workspace_id: WORKSPACE } }));
import { WORKSPACE } from './job-unit-helpers.mjs';

test('Z4 chain-notbefore (B1, in process): a VERIFIED write line of the same bytes that was signed BEFORE this step began (an earlier run of the same file) is not this step\'s: the step is redone, the file is written', async () => {
  const w = unitWorld();
  const bytes = Buffer.from(canonical(JSON.parse(readFileSync(join(w.runDir, 'plan.json'), 'utf8'))) + '\n', 'utf8');
  const hash = sha(bytes);
  pairOf(w, 'local.job.plan', { job: w.id, slotAt: w.slotAt, planHash: hash }, hash);
  const pairLine = sha(readFileSync(w.audit, 'utf8').split('\n').filter(Boolean).at(-1)); // the plan pair's VERIFIED line
  const args = { path: 'reports/brief.md', content: 'The brief.\n' };
  const planned = sha(Buffer.from(args.content, 'utf8'));
  const stale = { runId: randomUUID(), tool: 'file.write', ruleId: 'x', ruleVersion: 1, decision: 'allow', actionDigest: widenedDigest(args) };
  w.append({ ...stale, state: 'PENDING', readbackDigest: null, at: w.st.clock - 5000 });
  w.append({ ...stale, state: 'VERIFIED', readbackDigest: planned, at: w.st.clock - 5000 }); // after the plan pair, but older than `begin`
  journalByHand(w, [{ k: 'fired', slotAt: w.slotAt, specHash: w.specHash }, { k: 'plan', hash, pairLine, steps: 1 }, { k: 'begin', i: 0, pre: null, planned }]);
  await w.jobs.recover();
  assert.deepEqual(w.written, ['reports/brief.md'], 'the stale line did not count: the step was redone');
  assert.equal(readFileSync(join(w.project, 'reports', 'brief.md'), 'utf8'), 'The brief.\n');
  assert.equal(w.journal().find((l) => l.k === 'end' && l.i === 0)?.state, 'verified');
});

test('Z9 T1 (in process): a run with a stop line and a step in doubt (begin, no end) is NOT settled: no receipt, no settle pair, no settle line (a step in doubt holds the run)', async () => {
  const w = unitWorld();
  const bytes = readFileSync(join(w.runDir, 'plan.json'));
  const hash = sha(bytes);
  pairOf(w, 'local.job.plan', { job: w.id, slotAt: w.slotAt, planHash: hash }, hash);
  const pairLine = sha(readFileSync(w.audit, 'utf8').split('\n').filter(Boolean).at(-1));
  journalByHand(w, [{ k: 'fired', slotAt: w.slotAt, specHash: w.specHash }, { k: 'plan', hash, pairLine, steps: 1 }, { k: 'begin', i: 0, pre: null, planned: sha(Buffer.from('The brief.\n')) }, { k: 'stop', reason: 'STOPPED_BY_PERSON' }]);
  await w.jobs.recover();
  assert.equal(existsSync(join(w.runDir, 'receipt.json')), false, 'no receipt over a step nobody can account for');
  assert.equal(w.kinds().includes('settle'), false);
  assert.equal(w.chain().filter((l) => l.tool === 'local.job.settle').length, 0);
});
