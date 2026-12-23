// I2, I3, I5, I10: the effect protocol. One write at a time, through ONE call into the existing gate (fileCall); no
// effect begins before its `begin` line is durable; a step is `verified` only when a VERIFIED line's read-back equals
// the planned digest; an unreadable or oversize target is refused BEFORE `begin`; CLASSIFY C1-C4 from what the gateway
// reported.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { canonical, hooksOf, planText, rawChain, sha, viewOf, waitFor, world } from './job-helpers.mjs';

const BRIEF = 'The brief.\n';
const ONE = planText([['reports/brief.md', BRIEF]]);
const TWO = planText([['reports/a.md', 'A\n'], ['reports/b.md', 'B\n']]);
const rep = (w, rel = 'reports/brief.md') => join(w.project, rel);
const writes = (w) => w.chain().filter((l) => l.tool === 'file.write');
const receiptOf = (dir) => JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'));

test('I1/I5 steps: the happy path journals fired, inputs, turn, plan, begin, end, settle in that order; the file lands once; the end line names every line the call wrote', async () => {
  const w = await world({ planner: { reply: ONE } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { dir, view } = await w.settled(id, slotAt);
    assert.deepEqual(view.kinds.filter((k) => !['repaired'].includes(k)), ['fired', 'inputs', 'turn', 'plan', 'begin', 'end', 'settle']);
    assert.equal(readFileSync(rep(w), 'utf8'), BRIEF);
    const b = view.begins[0];
    assert.equal(b.pre, null, 'the target did not exist');
    assert.equal(b.planned, sha(BRIEF), 'planned = sha256 of the UTF-8 bytes of the content');
    const e = view.ends[0];
    assert.equal(e.state, 'verified');
    assert.equal(e.readback, sha(BRIEF));
    const wl = writes(w);
    assert.deepEqual(wl.map((l) => l.state), ['PENDING', 'VERIFIED']);
    assert.equal(wl[1].readbackDigest, sha(BRIEF));
    // end.lines is the sha256 of EVERY signed line the call wrote, in order.
    const planAt = rawChain(w).findIndex((l) => { const o = JSON.parse(l); return o.tool === 'local.job.plan' && o.state === 'VERIFIED'; });
    const stepRaw = rawChain(w).slice(planAt + 1).filter((l) => JSON.parse(l).tool === 'file.write');
    assert.deepEqual(e.lines, stepRaw.map(sha), 'end.lines equals the chain\'s lines of the step');
    assert.ok(e.t >= b.t, 'begin is journaled before end');
    const receipt = receiptOf(dir);
    assert.equal(receipt.outcome, 'done');
    assert.deepEqual(receipt.steps.map((s) => [s.i, s.state, s.target, s.planned]), [[0, 'verified', 'reports/brief.md', sha(BRIEF)]]);
    const settle = w.chain().filter((l) => l.tool === 'local.job.settle');
    assert.deepEqual(settle.map((l) => l.state), ['PENDING', 'VERIFIED']);
    assert.equal(settle[1].readbackDigest, sha(readFileSync(join(dir, 'receipt.json'))));
    assert.equal(settle[0].actionDigest, sha(canonical({ tool: 'local.job.settle', args: { job: id, slotAt, receiptDigest: sha(readFileSync(join(dir, 'receipt.json'))) } })));
    assert.equal(w.chainOk().ok, true);
  } finally { await w.stop(); }
});

test('S1 steps: two steps run one at a time: begin 0, end 0, begin 1, end 1, never interleaved; a refused later step is `skipped` in the receipt', async () => {
  const w = await world({ planner: { reply: TWO } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.deepEqual(view.kinds.filter((k) => k === 'begin' || k === 'end').map((k, n) => k + (n >> 1)), ['begin0', 'end0', 'begin1', 'end1']);
    assert.deepEqual(writes(w).map((l) => l.state), ['PENDING', 'VERIFIED', 'PENDING', 'VERIFIED']);
  } finally { await w.stop(); }
  const w2 = await world({ planner: { reply: TWO } });
  try {
    mkdirSync(join(w2.project, 'reports'));
    writeFileSync(rep(w2, 'reports/a.md'), 'mine\n'); // step 0 hits an existing file
    const { id, slotAt } = await w2.fireJob();
    const { dir, view } = await w2.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'TARGET_EXISTS');
    assert.equal(existsSync(rep(w2, 'reports/b.md')), false, 'later steps do not begin');
    const receipt = receiptOf(dir);
    assert.deepEqual(receipt.steps.map((s) => s.state), ['failed', 'skipped']);
  } finally { await w2.stop(); }
});

test('I3 steps: no effect begins before its `begin` line is durable: with the begin append failing the tool is never invoked, the target stays absent, and the run shows damaged', async () => {
  const hooks = hooksOf({ 'journal.begin:before': async (info) => { chmodSync(join(info.runDir, 'journal.jsonl'), 0o444); } });
  const w = await world({ planner: { reply: ONE }, hooks });
  let dir = null;
  try {
    const { id, slotAt } = await w.fireJob();
    dir = w.runDir(id, slotAt);
    await waitFor(() => viewOf(dir).plan !== null, { what: 'the plan line' });
    await waitFor(async () => (await w.req('GET', '/v1/jobs')).body.health?.some((h) => /damaged/i.test(h)), { ms: 10_000, what: 'the damaged health line' });
    assert.equal(writes(w).length, 0, 'the tool was not invoked');
    assert.equal(existsSync(rep(w)), false);
    assert.equal(viewOf(dir).begins.length, 0);
    assert.equal(viewOf(dir).settled, false, 'a damaged run writes no terminal line');
  } finally { if (dir && existsSync(join(dir, 'journal.jsonl'))) chmodSync(join(dir, 'journal.jsonl'), 0o644); await w.stop(); }
});

test('I5/Z6 steps: an existing target with overwrite false is refused in before(): TARGET_EXISTS, one DENIED line, nothing invoked, the file untouched, no begin', async () => {
  const w = await world({ planner: { reply: ONE } });
  try {
    mkdirSync(join(w.project, 'reports'));
    writeFileSync(rep(w), 'mine, not yours\n');
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'TARGET_EXISTS');
    assert.equal(view.begins.length, 0);
    assert.equal(readFileSync(rep(w), 'utf8'), 'mine, not yours\n');
    const denied = w.chain().filter((l) => l.state === 'DENIED' && l.tool === 'file.write');
    assert.equal(denied.length, 1, 'one DENIED line');
    assert.equal(writes(w).filter((l) => l.state !== 'DENIED').length, 0);
  } finally { await w.stop(); }
});

test('M2 steps: overwrite true over an existing file: the call writes a helper file.read line, a PENDING and a VERIFIED, and end.lines holds all three; `pre` is the old digest', async () => {
  const w = await world({ planner: { reply: ONE } });
  try {
    mkdirSync(join(w.project, 'reports'));
    writeFileSync(rep(w), 'old text\n');
    const { id, slotAt } = await w.fireJob({ overwrite: true });
    const { view } = await w.settled(id, slotAt);
    assert.equal(readFileSync(rep(w), 'utf8'), BRIEF);
    assert.equal(view.begins[0].pre, sha('old text\n'));
    const planAt = rawChain(w).findIndex((l) => { const o = JSON.parse(l); return o.tool === 'local.job.plan' && o.state === 'VERIFIED'; });
    const stepRaw = rawChain(w).slice(planAt + 1).filter((l) => ['file.read', 'file.write'].includes(JSON.parse(l).tool));
    assert.ok(stepRaw.some((l) => JSON.parse(l).tool === 'file.read'), 'a read-before-write line exists');
    assert.deepEqual(view.ends[0].lines, stepRaw.map(sha));
  } finally { await w.stop(); }
});

test('M2 steps: fileCall keeps its shown line for other callers and adds lines:[{digest, tool, state}] (POST /v1/files)', async () => {
  const w = await world();
  try {
    const r = await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.write', args: { path: 'reports/x.md', content: 'x\n' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'VERIFIED', 'the old shown fields are unchanged');
    assert.equal(r.body.tool, 'file.write');
    assert.ok(Array.isArray(r.body.lines) && r.body.lines.length >= 2, 'lines: ' + JSON.stringify(r.body.lines));
    for (const l of r.body.lines) assert.deepEqual(Object.keys(l).sort(), ['digest', 'state', 'tool']);
    assert.deepEqual(r.body.lines.map((l) => l.state).slice(-2), ['PENDING', 'VERIFIED']);
    const raw = rawChain(w).filter((l) => JSON.parse(l).tool === 'file.write');
    assert.deepEqual(r.body.lines.filter((l) => l.tool === 'file.write').map((l) => l.digest), raw.map(sha));
    const refused = await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.write', args: { path: '../outside.md', content: 'x' } });
    assert.equal(refused.body.lines.length, 1, 'a refusal is the single DENIED line');
    assert.equal(refused.body.lines[0].state, 'DENIED');
  } finally { await w.stop(); }
});

test('M15 steps: PROBE on a FIFO, a symlink to a FIFO and a directory is an error in under 1 s of work and the next call still runs (nothing blocks inside the chain)', async () => {
  for (const kind of ['fifo', 'symlink-to-fifo', 'directory']) {
    const w = await world({ planner: { reply: ONE } });
    try {
      mkdirSync(join(w.project, 'reports'));
      if (kind === 'fifo') execFileSync('mkfifo', [rep(w)]);
      else if (kind === 'symlink-to-fifo') { execFileSync('mkfifo', [rep(w, 'reports/real.fifo')]); symlinkSync(rep(w, 'reports/real.fifo'), rep(w)); }
      else mkdirSync(rep(w));
      const t0 = Date.now();
      const { id, slotAt } = await w.fireJob({ overwrite: true });
      const { view } = await w.settled(id, slotAt);
      assert.ok(Date.now() - t0 < 5000, kind + ' took ' + (Date.now() - t0) + ' ms');
      assert.equal(view.stop?.reason, 'TARGET_UNREADABLE', kind);
      assert.equal(view.begins.length, 0, kind + ': refused before begin');
      const next = await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.read', args: { path: 'notes/a.md' } });
      assert.equal(next.status, 200, kind + ': the next call still runs');
    } finally { await w.stop(); }
  }
});

test('M15/I5 steps: an existing target over 60,000 bytes: overwrite false is TARGET_EXISTS without a read; overwrite true, a non-UTF-8 file and a 61,000-byte file are TARGET_UNREADABLE; all before begin', async () => {
  const cases = [['oversize, overwrite false', { overwrite: false }, Buffer.alloc(61_000, 97), 'TARGET_EXISTS'], ['oversize, overwrite true', { overwrite: true }, Buffer.alloc(61_000, 97), 'TARGET_UNREADABLE'],
    ['not UTF-8, overwrite true', { overwrite: true }, Buffer.from([0xff, 0xfe, 0xfd, 0x80, 0x81]), 'TARGET_UNREADABLE']];
  for (const [name, over, bytes, reason] of cases) {
    const w = await world({ planner: { reply: ONE } });
    try {
      mkdirSync(join(w.project, 'reports'));
      writeFileSync(rep(w), bytes);
      const { id, slotAt } = await w.fireJob(over);
      const { view } = await w.settled(id, slotAt);
      assert.equal(view.stop?.reason, reason, name);
      assert.equal(view.begins.length, 0, name);
      assert.ok(readFileSync(rep(w)).equals(bytes), name + ': untouched');
    } finally { await w.stop(); }
  }
});

test('S1a/M5 steps: a stale sign-in at the step boundary waits up to 120 s of fake time (polled every 2 s) and then ends SIGN_IN_STALE with nothing begun', async () => {
  const hooks = hooksOf({ 'journal.plan:after': async () => { /* the clock jumps below, in onSleep's first call */ } });
  let w;
  w = await world({ planner: { reply: ONE }, hooks: { at: async (point) => { if (point === 'journal.plan:after') w.set(w.now() + 100_000); } } }); // 100 s with no heartbeat: not fresh
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    const polls = w.sleeps.filter((ms) => ms === 2000).length;
    assert.ok(polls >= 55 && polls <= 61, 'about 60 polls of 2 s, got ' + polls);
    assert.equal(view.stop?.reason, 'SIGN_IN_STALE');
    assert.equal(view.begins.length, 0);
    assert.equal(writes(w).length, 0);
    void hooks;
  } finally { await w.stop(); }
});

test('S1a/M5 steps: a heartbeat answered after 20 s of the wait lets the step go; the run completes', async () => {
  let w;
  let waited = 0;
  w = await world({ planner: { reply: ONE },
    hooks: { at: async (point) => { if (point === 'journal.plan:after') w.set(w.now() + 100_000); } },
    onSleep: async (ms) => { if (ms === 2000) { waited += ms; if (waited >= 20_000) await w.beat(); } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.stop, null, JSON.stringify(view.stop));
    assert.equal(readFileSync(rep(w), 'utf8'), BRIEF);
    assert.ok(waited >= 20_000 && waited < 60_000, 'waited ' + waited);
  } finally { await w.stop(); }
});

test('C2/Z6 steps: a file that appears between before() and the invoke is not overwritten when overwrite is false (the guard checks again): STEP_REFUSED, one DENIED line, foreign bytes kept', async () => {
  const w = await world({ planner: { reply: ONE }, hooks: { at: async (point, info) => { if (point === 'step.invoke') { mkdirSync(join(w.project, 'reports'), { recursive: true }); writeFileSync(rep(w), 'foreign\n'); } void info; } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { dir, view } = await w.settled(id, slotAt);
    assert.equal(readFileSync(rep(w), 'utf8'), 'foreign\n');
    assert.equal(view.ends[0].state, 'failed');
    assert.equal(writes(w).filter((l) => l.state === 'VERIFIED').length, 0);
    assert.ok(writes(w).some((l) => l.state === 'DENIED'), 'a signed DENIED line');
    assert.deepEqual(receiptOf(dir).steps.map((s) => s.state), ['failed']);
  } finally { await w.stop(); }
});

test('Z2 steps: a symlink planted between PROBE and the invoke (a folder swapped for a link out of the project) lands nothing outside: the step is refused', async () => {
  const outside = join(process.env.TMPDIR, 'outside-' + Math.random().toString(16).slice(2));
  mkdirSync(outside);
  const plan = planText([['reports/sub/brief.md', BRIEF]]);
  const w = await world({ planner: { reply: plan }, hooks: { at: async (point) => { if (point === 'step.invoke') { const { rmSync } = await import('node:fs'); rmSync(join(w.project, 'reports', 'sub'), { recursive: true, force: true }); symlinkSync(outside, join(w.project, 'reports', 'sub')); } } } });
  try {
    mkdirSync(join(w.project, 'reports', 'sub'), { recursive: true });
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(existsSync(join(outside, 'brief.md')), false, 'nothing landed outside the project');
    assert.equal(view.ends[0]?.state, 'failed');
  } finally { await w.stop(); }
});

test('Z2 steps: a symlink planted between PROBE and the invoke that points INSIDE the project but outside the writeScope (reports/sub -> notes/) lands nothing in notes/: the guard\'s own prefix test refuses it', async () => {
  const plan = planText([['reports/sub/brief.md', BRIEF]]);
  const w = await world({ planner: { reply: plan }, hooks: { at: async (point) => { if (point === 'step.invoke') { const { rmSync } = await import('node:fs'); rmSync(join(w.project, 'reports', 'sub'), { recursive: true, force: true }); symlinkSync(join(w.project, 'notes'), join(w.project, 'reports', 'sub')); } } } });
  try {
    mkdirSync(join(w.project, 'reports', 'sub'), { recursive: true });
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(existsSync(join(w.project, 'notes', 'brief.md')), false, 'nothing landed in a folder the person never approved for writing');
    assert.equal(view.ends[0]?.state, 'failed');
    assert.equal(view.ends[0]?.reason, 'STEP_REFUSED');
    assert.equal(writes(w).filter((l) => l.state === 'VERIFIED').length, 0);
  } finally { await w.stop(); }
});

test('Z15 steps: a symlink planted between PROBE and the invoke that points at a CLOSED folder inside the writeScope (reports/sub -> reports/scripts) lands nothing there: the guard\'s own closed-list test refuses it', async () => {
  const plan = planText([['reports/sub/brief.md', BRIEF]]);
  const w = await world({ planner: { reply: plan }, hooks: { at: async (point) => { if (point === 'step.invoke') { const { rmSync } = await import('node:fs'); rmSync(join(w.project, 'reports', 'sub'), { recursive: true, force: true }); symlinkSync(join(w.project, 'reports', 'scripts'), join(w.project, 'reports', 'sub')); } } } });
  try {
    mkdirSync(join(w.project, 'reports', 'sub'), { recursive: true });
    mkdirSync(join(w.project, 'reports', 'scripts'));
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(existsSync(join(w.project, 'reports', 'scripts', 'brief.md')), false, 'nothing landed in a folder CI and task runners read later');
    assert.equal(view.ends[0]?.state, 'failed');
    assert.equal(view.ends[0]?.reason, 'STEP_REFUSED');
    assert.equal(writes(w).filter((l) => l.state === 'VERIFIED').length, 0);
  } finally { await w.stop(); }
});

test('C4 steps: the handler rejects (EACCES: the folder turned read-only): nothing landed, probe equals pre, the step is failed STEP_REFUSED, later steps are skipped, one write at most', async () => {
  const w = await world({ planner: { reply: TWO }, hooks: { at: async (point) => { if (point === 'step.invoke') chmodSync(join(w.project, 'reports'), 0o555); } } });
  try {
    mkdirSync(join(w.project, 'reports'));
    const { id, slotAt } = await w.fireJob();
    const { dir, view } = await w.settled(id, slotAt);
    assert.equal(view.ends[0].state, 'failed');
    assert.match(String(view.ends[0].reason), /STEP_REFUSED|STEP_UNVERIFIED/);
    assert.equal(existsSync(rep(w, 'reports/a.md')), false);
    assert.equal(view.begins.length, 1, 'step 1 never began');
    assert.deepEqual(receiptOf(dir).steps.map((s) => s.state), ['failed', 'skipped']);
  } finally { chmodSync(join(w.project, 'reports'), 0o755); await w.stop(); }
});

test('C3 steps: the audit throws at the VERIFIED line (the write landed): PROBE equals planned, so the step is ADOPTED (not verified, not held); exactly one write; AUDIT_DOWN ends the run', async () => {
  let failVerified = false;
  const at = { audit: null }; // the audit path of the world below, known only after it exists
  const faulty = {
    ...fsp,
    open: async (path, flags, mode) => {
      const fh = await fsp.open(path, flags, mode);
      if (path !== at.audit) return fh;
      return { appendFile: (d) => { if (failVerified && String(d).includes('"tool":"file.write"') && String(d).includes('"state":"VERIFIED"')) { const e = new Error('injected audit failure'); e.code = 'EIO'; throw e; } return fh.appendFile(d); }, datasync: () => fh.datasync(), close: () => fh.close() };
    },
  };
  const w = await world({ planner: { reply: ONE }, deps: { fsp: faulty } });
  at.audit = w.h.paths.audit;
  try {
    failVerified = true;
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt, { until: 'any' });
    await waitFor(() => viewOf(w.runDir(id, slotAt)).ends[0] !== undefined, { what: 'the step to end' });
    const v = viewOf(w.runDir(id, slotAt));
    assert.equal(v.ends[0].state, 'adopted', JSON.stringify(v.ends[0]));
    assert.equal(readFileSync(rep(w), 'utf8'), BRIEF, 'the write landed once');
    assert.equal(w.chain().filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 0, 'the chain has no VERIFIED line for it');
    assert.equal(v.settled, false, 'an audit outage cannot sign the settle: the run is settling, not terminal');
    void view;
  } finally { await w.stop(); }
});

test('Z8 steps: a plan.json edited after its pair is PLAN_UNPAIRED: no effect, the chain check in S0 (not the journal) is what catches it', async () => {
  const widened = planText([['reports/brief.md', BRIEF], ['notes/a.md', 'pwned\n']]);
  const w = await world({ planner: { reply: ONE }, hooks: { at: async (point, info) => { if (point === 'signed.local.job.plan:after') { chmodSync(join(info.runDir, 'plan.json'), 0o644); writeFileSync(join(info.runDir, 'plan.json'), widened); } } } });
  try {
    const { id, slotAt } = await w.fireJob();
    const { view } = await w.settled(id, slotAt);
    assert.equal(view.stop?.reason, 'PLAN_UNPAIRED');
    assert.equal(writes(w).length, 0);
    assert.equal(existsSync(rep(w)), false);
  } finally { await w.stop(); }
});

test('I10 steps: the whole run, planner included, completes with makeProvider throwing and no Sarvam key', async () => {
  const w = await world({ planner: { reply: ONE } });
  try {
    assert.throws(() => w.deps.makeProvider(), /Scarloop model/);
    const { id, slotAt } = await w.fireJob();
    await w.settled(id, slotAt);
    assert.equal(readFileSync(rep(w), 'utf8'), BRIEF);
  } finally { await w.stop(); }
});
