// RUNNABLE recomputes the hash of spec.json and compares it to the entry AND to the specHash journaled in `fired`, and
// (once per run, at F2 and S0) finds a VERIFIED local.job.spec pair whose read-back equals it; a difference or a
// missing pair is SPEC_CHANGED, also on every resume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { SLOT, hashOf, planText, sha, viewOf, world, MIN } from './job-helpers.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const denied = (w) => w.chain().filter((l) => l.state === 'DENIED' && l.tool === 'schedule.fire');
const schedFile = (w) => join(w.home, 'data', 'schedules.json');
const editSpec = (w, id, fn) => { const f = join(w.jobDir(id), 'spec.json'); const o = JSON.parse(readFileSync(f, 'utf8')); fn(o); chmodSync(f, 0o644); writeFileSync(f, JSON.stringify(o)); return o; };
const editEntry = (w, id, fn) => { const o = JSON.parse(readFileSync(schedFile(w), 'utf8')); fn(o.schedules.find((x) => x.id === id)); writeFileSync(schedFile(w), JSON.stringify(o)); };

test('Z5 envelope: spec.json edited after approval (a widened scope) is SPEC_CHANGED at the next fire: a DENIED line, no run, no model call', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    editSpec(w, id, (s) => { s.writeScope = ['reports/', 'notes/']; });
    await w.fireAt(SLOT);
    assert.equal(w.runFolders(id).length, 0);
    assert.equal(w.agentCalls(), 0);
    assert.ok(denied(w).some((l) => /SPEC_CHANGED|changed|approved/i.test(l.reason)), JSON.stringify(denied(w).map((l) => l.reason)));
  } finally { await w.stop(); }
});

test('Z5 envelope: spec.json AND the entry edited together (hashes agree) but with no signed local.job.spec pair for that hash: SPEC_CHANGED (a pair-less spec is refused)', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    const edited = editSpec(w, id, (s) => { s.writeScope = ['reports/', 'notes/']; });
    editEntry(w, id, (e) => { e.job = { specHash: hashOf(edited) }; });
    await w.fireAt(SLOT);
    assert.equal(w.runFolders(id).length, 0);
    assert.equal(w.agentCalls(), 0);
    assert.ok(denied(w).some((l) => /SPEC_CHANGED|pair|approved/i.test(l.reason)), JSON.stringify(denied(w).map((l) => l.reason)));
    // "until the owner approves a new envelope": a fresh create of that spec makes its pair and the NEW job fires
    const again = await w.create({ writeScope: ['reports/', 'notes/'], name: 'approved again' }, { expect: 200 });
    assert.ok(again.id);
  } finally { await w.stop(); }
});

test('BL1 envelope: an entry edited to another agent (spec.json and the entry both say acp:codex) is SPEC_CHANGED before any spawn', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    const edited = editSpec(w, id, (s) => { s.model = 'acp:codex'; });
    editEntry(w, id, (e) => { e.job = { specHash: hashOf(edited) }; });
    await w.fireAt(SLOT);
    assert.equal(w.agentCalls(), 0, 'no agent was spawned');
    assert.equal(w.runFolders(id).length, 0);
    assert.ok(denied(w).length >= 1);
  } finally { await w.stop(); }
});

test('Z5 envelope: spec.json edited DURING a run (after the plan) ends the run SPEC_CHANGED before any step begins', async () => {
  let w; let jobId;
  w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'journal.plan:after') editSpec(w, jobId, (s) => { s.writeScope = ['reports/', 'notes/']; }); } } });
  try {
    const j = await w.create(); jobId = j.id;
    await w.fireAt(SLOT);
    const { view } = await w.settled(j.id, SLOT);
    assert.equal(view.stop?.reason, 'SPEC_CHANGED');
    assert.equal(view.begins.length, 0);
    assert.equal(existsSync(join(w.project, 'reports', 'brief.md')), false);
  } finally { await w.stop(); }
});

test('Z5 envelope: the entry\'s specHash edited between fire and plan differs from the journaled `fired.specHash`: SPEC_CHANGED', async () => {
  let w; let jobId;
  w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => { if (point === 'journal.fired:after') editEntry(w, jobId, (e) => { e.job = { specHash: 'f'.repeat(64) }; }); } } });
  try {
    const j = await w.create(); jobId = j.id;
    await w.fireAt(SLOT);
    const { view } = await w.settled(j.id, SLOT);
    assert.equal(view.stop?.reason, 'SPEC_CHANGED');
    assert.equal(w.agentCalls(), 0, 'before any model turn');
  } finally { await w.stop(); }
});

test('M17 envelope: the project symlink retargeted after approval is SPEC_CHANGED at F2 (the canonical path no longer matches) and no run starts', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    const elsewhere = join(w.userHome, 'proj-elsewhere');
    mkdirSync(join(elsewhere, 'notes'), { recursive: true });
    writeFileSync(join(elsewhere, 'notes', 'a.md'), 'different\n');
    renameSync(w.project, join(w.userHome, 'proj-moved'));
    symlinkSync(elsewhere, w.project);
    await w.fireAt(SLOT);
    assert.equal(w.runFolders(id).length, 0);
    assert.equal(w.agentCalls(), 0);
    assert.ok(denied(w).some((l) => /SPEC_CHANGED|project|changed/i.test(l.reason)), JSON.stringify(denied(w).map((l) => l.reason)));
    assert.equal(existsSync(join(elsewhere, 'reports')), false, 'nothing was written through the new link');
  } finally { await w.stop(); }
});

test('M17 envelope: the project symlink retargeted DURING a run (after the plan) is refused in before(): SPEC_CHANGED, nothing written through the link', async () => {
  let w; let moved = false;
  const elsewhereOf = () => join(w.userHome, 'proj-elsewhere');
  w = await world({ planner: { reply: GOOD }, hooks: { at: async (point) => {
    if (point === 'journal.plan:after' && !moved) { moved = true; mkdirSync(join(elsewhereOf(), 'notes'), { recursive: true }); renameSync(w.project, join(w.userHome, 'proj-moved')); symlinkSync(elsewhereOf(), w.project); }
  } } });
  try {
    const j = await w.create();
    await w.fireAt(SLOT);
    const { view } = await w.settled(j.id, SLOT);
    assert.equal(view.stop?.reason, 'SPEC_CHANGED');
    assert.equal(existsSync(join(elsewhereOf(), 'reports')), false);
    assert.equal(view.begins.length, 0);
  } finally { await w.stop(); }
});

test('I6 envelope: a resumed run (after a harness restart) re-checks the spec: spec.json edited while the harness was down is SPEC_CHANGED, never resumed', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    const { id } = await w.create();
    const slot = SLOT;
    const dir = w.runDir(id, slot);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'journal.jsonl'), JSON.stringify({ k: 'fired', slotAt: slot, specHash: hashOf(JSON.parse(readFileSync(join(w.jobDir(id), 'spec.json'), 'utf8'))), t: SLOT, ran: 0 }) + '\n');
    await w.stop();
    editSpec(w, id, (s) => { s.writeScope = ['reports/', 'notes/']; });
    await w.at(SLOT + MIN, { beat: false });
    await w.restart();
    await w.beat();
    const { view } = await w.settled(id, slot);
    assert.equal(view.stop?.reason, 'SPEC_CHANGED');
    assert.equal(w.agentCalls(), 0);
    void cpSync; void sha; void viewOf;
  } finally { await w.stop(); }
});
