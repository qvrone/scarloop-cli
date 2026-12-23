// EVERY stuck state has a NAMED exit. One run each in claimed, fired (the executor threw), quarantined, damaged,
// settling with the audit down, held with no step, held for RECEIPT_MISMATCH: each is listed by `job list`, blocks
// later slots (or not: stale), and is ended by `job stop <id>` with a named reason, after which the job fires again. A
// claimed folder 11 min old at boot never calls the agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { MIN, SLOT, T0, hooksOf, planText, sha, viewOf, waitFor, world } from './job-helpers.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const jl = (o) => JSON.stringify({ t: T0, ran: 0, ...o }) + '\n';
const handRun = (w, id, slotAt, lines, { raw = null } = {}) => { const dir = w.runDir(id, slotAt); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'journal.jsonl'), raw ?? lines.map(jl).join('')); return dir; };
const everyJob = (w, over = {}) => w.create({ schedule: { kind: 'every', every: '5m', zone: 'UTC' }, ...over });
const entryOf = (w, id) => JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules.find((x) => x.id === id);
const healthOf = async (w) => JSON.stringify((await w.req('GET', '/v1/jobs')).body);

test('B1 stuck: a CLAIMED folder 11 minutes old at boot never calls the agent: it gets `fired` and ends RESUME_WINDOW_PASSED', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await everyJob(w);
    const slot = SLOT - 11 * MIN;
    const dir = handRun(w, id, slot, []);
    await w.at(SLOT);
    await w.restart();
    await w.beat();
    const { view } = await w.settled(id, slot);
    assert.equal(view.kinds[0], 'fired', 'an empty journal first gets `fired`');
    assert.equal(view.stop?.reason, 'RESUME_WINDOW_PASSED');
    assert.equal(w.agentCalls(), 0);
    assert.equal(viewOf(dir).settled, true);
  } finally { await w.stop(); }
});

test('I6 stuck: a QUARANTINED run (a bad line in the MIDDLE of the journal) is listed, blocks later slots, is never skipped over, and `job stop` ends it through journal.recovered.jsonl; the job then fires again', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await everyJob(w);
    const first = entryOf(w, id).nextAt;
    const old = first - 10 * MIN;
    const dir = handRun(w, id, old, [], { raw: jl({ k: 'fired', slotAt: old, specHash: 'x' }) + '{"k":"tur\n' + jl({ k: 'plan', hash: 'p', pairLine: 'x', steps: 1 }) });
    assert.match(await healthOf(w), /quarantined/i, 'listed before anything else happens');
    await w.at(first);
    await w.h.tickSchedules();
    assert.equal(w.agentCalls(), 0, 'a quarantined run blocks (any age: the person decides)');
    const stop = await w.req('POST', '/v1/jobs/stop', { id });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    const raw = readFileSync(join(dir, 'journal.jsonl'), 'utf8');
    assert.ok(raw.includes('{"k":"tur\n'), 'the bad journal is never rewritten');
    const rec = readFileSync(join(dir, 'journal.recovered.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(rec.map((l) => l.k), ['stop', 'settle']);
    assert.equal(rec[0].reason, 'STOPPED_BY_PERSON');
    assert.doesNotMatch(await healthOf(w), /quarantined/i);
    await w.req('POST', '/v1/jobs/start', { id });
    await w.at(first + 5 * MIN);
    await w.h.tickSchedules();
    await waitFor(() => w.runFolders(id).length === 2, { what: 'the next slot fires after the stop' });
  } finally { await w.stop(); }
});

test('I6 stuck: a DAMAGED run (an append failed in this process) is listed, writes no terminal line itself, and `job stop` ends it through journal.recovered.jsonl', async () => {
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point, info) => { if (point === 'journal.turn:before') chmodSync(join(info.runDir, 'journal.jsonl'), 0o444); } } });
  let dir;
  try {
    const { id, slotAt } = await w.fireJob();
    dir = w.runDir(id, slotAt);
    await waitFor(async () => /damaged/i.test(await healthOf(w)), { ms: 10_000, what: 'the damaged health line' });
    assert.equal(viewOf(dir).settled, false);
    chmodSync(join(dir, 'journal.jsonl'), 0o644);
    const stop = await w.req('POST', '/v1/jobs/stop', { id });
    assert.equal(stop.status, 200);
    const rec = readFileSync(join(dir, 'journal.recovered.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).k);
    assert.deepEqual(rec, ['stop', 'settle']);
  } finally { if (dir && existsSync(join(dir, 'journal.jsonl'))) chmodSync(join(dir, 'journal.jsonl'), 0o644); await w.stop(); }
});

test('I6 stuck: the executor threw before any step (a `fired` run): EXECUTOR_ERROR, settled, and the next slot fires', async () => {
  let threw = false;
  const w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'journal.inputs:before' && !threw) { threw = true; throw new Error('boom in the executor'); } } } });
  try {
    const { id } = await everyJob(w);
    const first = entryOf(w, id).nextAt;
    await w.at(first);
    await w.h.tickSchedules();
    const { view } = await w.settled(id, first);
    assert.equal(view.stop?.reason, 'EXECUTOR_ERROR');
    assert.equal(w.chain().filter((l) => l.tool === 'file.write').length, 0);
    await w.at(first + 5 * MIN);
    await w.h.tickSchedules();
    await waitFor(() => w.runFolders(id).length === 2, { what: 'the job fires again after an executor error' });
  } finally { await w.stop(); }
});

test('I6 stuck: a run held with NO step (a hold line) and one held for RECEIPT_MISMATCH: each is listed and blocks; `job stop` ends it `abandoned`; the mismatching receipt is moved aside as receipt.mismatch.<digest>', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await everyJob(w);
    const first = entryOf(w, id).nextAt;
    const a = first - 40 * MIN;
    const dirA = handRun(w, id, a, [{ k: 'fired', slotAt: a, specHash: 'x' }, { k: 'plan', hash: 'p', pairLine: 'x', steps: 1 }, { k: 'hold', reason: 'RECEIPT_MISMATCH' }]);
    writeFileSync(join(dirA, 'receipt.json'), JSON.stringify({ v: 1, odd: 'a different receipt' }));
    const b = first - 20 * MIN;
    const dirB = handRun(w, id, b, [{ k: 'fired', slotAt: b, specHash: 'x' }, { k: 'plan', hash: 'p', pairLine: 'x', steps: 0 }, { k: 'hold', reason: 'HELD_IN_DOUBT' }]);
    assert.match(await healthOf(w), /held/i);
    await w.at(first);
    await w.h.tickSchedules();
    assert.equal(w.agentCalls(), 0, 'held runs block');
    await w.req('POST', '/v1/jobs/stop', { id });
    for (const dir of [dirA, dirB]) {
      const v = viewOf(dir);
      assert.equal(v.stop?.reason, 'STOPPED_BY_PERSON');
      assert.equal(v.settled, true);
    }
    const mism = readdirSync(dirA).filter((f) => f.startsWith('receipt.mismatch.'));
    assert.equal(mism.length, 1, 'the mismatching receipt was moved aside: ' + readdirSync(dirA).join(','));
    assert.equal(mism[0], 'receipt.mismatch.' + sha(JSON.stringify({ v: 1, odd: 'a different receipt' })));
    assert.notEqual(JSON.parse(readFileSync(join(dirA, 'receipt.json'), 'utf8')).odd, 'a different receipt', 'a fresh receipt was built');
    assert.equal(JSON.parse(readFileSync(join(dirA, 'receipt.json'), 'utf8')).outcome, 'abandoned');
  } finally { await w.stop(); }
});

test('I6 stuck: a run left `settling` while the AUDIT was down is listed with the audit named, and is settled by the next healthy boot (T3 adopts the receipt, T4 signs the settle)', async () => {
  let down = true;
  const at = { audit: null };
  const faulty = { ...fsp, open: async (path, flags, mode) => { const fh = await fsp.open(path, flags, mode); if (path !== at.audit) return fh;
    return { appendFile: (d) => { if (down) { const e = new Error('injected audit failure'); e.code = 'EIO'; throw e; } return fh.appendFile(d); }, datasync: () => fh.datasync(), close: () => fh.close() }; } };
  const w = await world({ planner: { reply: GOOD } });
  at.audit = w.h.paths.audit;
  try {
    const { id } = await everyJob(w);
    const old = SLOT - 5 * MIN;
    const dir = handRun(w, id, old, [{ k: 'fired', slotAt: old, specHash: 'x' }, { k: 'plan', hash: 'p', pairLine: 'x', steps: 1 }, { k: 'begin', i: 0, pre: null, planned: sha('B') }, { k: 'end', i: 0, state: 'verified', readback: sha('B'), lines: [] }]);
    down = true;
    await w.restart({ fsp: faulty });
    assert.match(await healthOf(w), /audit/i, 'the outage is a health line');
    assert.equal(viewOf(dir).settled, false);
    down = false;
    await w.restart({ fsp });
    await w.beat();
    await waitFor(() => viewOf(dir).settled, { ms: 15_000, what: 'the healthy boot to settle the run' });
    assert.ok(w.chain().some((l) => l.tool === 'local.job.settle' && l.state === 'VERIFIED'));
  } finally { await w.stop(); }
});

test('I6 stuck: every state above is ended by `job stop` with a named reason and the job can fire again: nothing is left that only a hand-edit clears (summary over claimed, held, quarantined)', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await everyJob(w);
    const first = entryOf(w, id).nextAt;
    const mk = (n, lines, raw) => handRun(w, id, first - (50 - n * 10) * MIN, lines, { raw });
    const dirs = [mk(0, []), mk(1, [{ k: 'fired', slotAt: 1, specHash: 'x' }, { k: 'plan', hash: 'p', pairLine: 'x', steps: 1 }, { k: 'begin', i: 0, pre: null, planned: 'd' }]), mk(2, [], jl({ k: 'fired', slotAt: 1, specHash: 'x' }) + 'garbage\n' + jl({ k: 'plan', hash: 'p', pairLine: 'x', steps: 1 }))];
    await w.req('POST', '/v1/jobs/stop', { id });
    for (const d of dirs) { const v = viewOf(d); assert.equal(v.settled, true, d); assert.ok(v.stop?.reason); }
    await w.req('POST', '/v1/jobs/start', { id });
    await w.at(first);
    await w.h.tickSchedules();
    await waitFor(() => w.runFolders(id).length === 4, { what: 'the job fires again' });
  } finally { await w.stop(); }
});
