// I8, M1, M22, Z12: the receipt is re-derived from the chain by code the executor does not call. `job-verify.mjs`
// imports neither BUILD, LINT nor the executor (job-imports.test.mjs). It reads the run folder and the chain only,
// follows the receipt's `lines` list, and derives every digest itself. Each check is shown RED by a forged or tampered
// COPY: a line deleted, a read-back changed, a step called verified without its line, a duplicated line, a plan
// changed after its pair, a widened spec, an out-of-scope plan that was paired (re-signed with the device key), an
// UNCERTAIN plus a VERIFIED line with no recover.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey } from 'node:crypto';
import { sealRecord, canonical } from '../src/audit.mjs';
import { loadSignIn } from '../src/device-login.mjs';
import { need } from './need.mjs';
import { DEVICE, WS, planText, runCli, sha, slotDir, world } from './job-helpers.mjs';
import { makeDeps, scriptedFetch } from './helpers.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const BRIEF = 'The brief.\n';
const ONE = planText([['reports/brief.md', BRIEF]]);
const GH = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

async function ran(over = {}, worldOpts = {}) {
  const w = await world({ planner: { reply: ONE }, ...worldOpts });
  const j = await w.fireJob(over);
  const { dir, view } = await w.settled(j.id, j.slotAt);
  return { w, ...j, dir, view };
}
const verifyOf = async (x, extra = {}) => {
  const { verifyJobRun } = await need('job-verify.mjs');
  return verifyJobRun({ runDir: x.dir, auditFile: x.w.h.paths.audit, publicKey: x.w.h.publicKey, ...extra });
};
const checks = (r) => JSON.stringify(r.failures ?? []);

/**
 * A tampered COPY: the job folder and the chain copied; `edit({recs, receipt, plan, spec, runDir, jobDir})` changes them; the chain is re-signed with the device key.
 * `follow: true` makes the copy consistent after a chain edit that changes the raw bytes of lines the receipt lists (a moved or edited step line): every `lines` digest
 * of the receipt is re-pointed at the re-signed line and the settle pair is re-signed over the new receipt, so the ONE property the test breaks is the only one broken.
 * `resign: false` is the opposite: the lines are written as they were (the test edits the text itself), so the signature and chain check is the only thing that can notice.
 */
async function forge(x, edit, { follow = false } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'scarloop-forge-'));
  const jobDir = join(out, 'job');
  cpSync(x.w.jobDir(x.id), jobDir, { recursive: true });
  const runDir = join(jobDir, 'runs', slotDir(x.slotAt));
  const recs = readFileSync(x.w.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const ctx = { recs, runDir, jobDir, receipt: JSON.parse(readFileSync(join(runDir, 'receipt.json'), 'utf8')) };
  const objOfDigest = new Map(readFileSync(x.w.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l, i) => [sha(l), recs[i]]));
  const pointers = (ctx.receipt.steps ?? []).map((st) => (st.lines ?? []).map((d) => objOfDigest.get(d) ?? d));
  ctx.unlist = (k) => { pointers[k].length = 0; }; // with `follow: true`: the receipt's step k lists nothing
  ctx.listLine = (k, rec) => { pointers[k].push(rec); }; // with `follow: true`: the receipt's step k lists this record, re-pointed at its re-signed line
  await edit(ctx);
  const { privateKey } = await loadSignIn(makeDeps({ home: x.w.home, keychain: x.w.base.keychain, fetch: x.w.base.fetch, lines: [], now: () => x.w.now() }));
  const seal = () => { let prev = null; return ctx.recs.map((r) => { const { sig: _s, prev: _p, ...fields } = r; const { line } = sealRecord(fields, prev, privateKey); prev = line; return line; }); };
  let lines = seal();
  if (follow) {
    for (let pass = 0; pass < 4; pass += 1) {
      const digestOf = new Map(ctx.recs.map((r, i) => [r, sha(lines[i])]));
      const before = JSON.stringify(ctx.receipt);
      pointers.forEach((ptrs, i) => { ctx.receipt.steps[i].lines = ptrs.map((p) => (typeof p === 'string' ? p : digestOf.get(p) ?? 'gone')); });
      resettle(ctx);
      lines = seal();
      if (JSON.stringify(ctx.receipt) === before) break;
    }
  }
  const auditFile = join(out, 'audit.jsonl');
  writeFileSync(auditFile, lines.join('\n') + '\n');
  return { runDir, auditFile, jobDir, ctx, publicKey: createPublicKey(privateKey) };
}
/** A copy whose chain is the ORIGINAL signed text with `edit(text)` applied by hand: nothing is re-signed. */
async function forgeRaw(x, edit) {
  const out = mkdtempSync(join(tmpdir(), 'scarloop-forge-'));
  const jobDir = join(out, 'job');
  cpSync(x.w.jobDir(x.id), jobDir, { recursive: true });
  const runDir = join(jobDir, 'runs', slotDir(x.slotAt));
  const auditFile = join(out, 'audit.jsonl');
  writeFileSync(auditFile, edit(readFileSync(x.w.h.paths.audit, 'utf8')));
  const { privateKey } = await loadSignIn(makeDeps({ home: x.w.home, keychain: x.w.base.keychain, fetch: x.w.base.fetch, lines: [], now: () => x.w.now() }));
  return { runDir, auditFile, jobDir, publicKey: createPublicKey(privateKey) };
}
/** After the receipt changed, the settle pair must say so (a forger would re-sign it): this is what makes the OTHER checks the ones that fire. */
const resettle = (ctx) => {
  const bytes = Buffer.from(JSON.stringify(ctx.receipt));
  writeFileSync(join(ctx.runDir, 'receipt.json'), bytes);
  for (const r of ctx.recs.filter((q) => q.tool === 'local.job.settle')) {
    const args = { job: ctx.receipt.job, slotAt: ctx.receipt.slotAt, receiptDigest: sha(bytes) };
    r.actionDigest = sha(canonical({ tool: 'local.job.settle', args }));
    if (r.state === 'VERIFIED') r.readbackDigest = sha(bytes);
  }
};
const run = async (x, f) => { const { verifyJobRun } = await need('job-verify.mjs'); return verifyJobRun({ runDir: f.runDir, auditFile: f.auditFile, publicKey: f.publicKey }); };

test('I8 verify: an honest run verifies green: signatures and chain, the spec pair, the plan pair, the settle pair, every step line in order, totals and outcome', async () => {
  const x = await ran();
  try {
    const r = await verifyOf(x);
    assert.equal(r.ok, true, checks(r));
    assert.deepEqual(r.failures ?? [], []);
  } finally { await x.w.stop(); }
});

test('I8 verify: `scarloop job verify <id> <slotAt>` prints the result and exits 0 on an honest run', async () => {
  const x = await ran();
  try {
    const r = await runCli(x.w, ['job', 'verify', x.id, String(x.slotAt)], { tty: false });
    assert.doesNotMatch(r.stdout + r.stderr, /usage: scarloop <command>/);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /verified|ok|green/i);
  } finally { await x.w.stop(); }
});

test('M1 verify golden: the digest of an EXECUTED file.write line is sha256(canonical({tool, args + workspaceId + workspace_id})); a fileCall-fallback DENIED line is over the UNWIDENED args; both come from REAL fileCall lines', async () => {
  const w = await world();
  try {
    const { deriveDigests } = await need('job-verify.mjs');
    const args = { path: 'reports/golden.md', content: 'golden\n' };
    const ok = await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.write', args });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const d = deriveDigests({ tool: 'file.write', args, workspaceId: WS });
    const executed = w.chain().filter((l) => l.tool === 'file.write');
    assert.deepEqual(executed.map((l) => l.state), ['PENDING', 'VERIFIED']);
    for (const l of executed) assert.equal(l.actionDigest, d.executed, 'EXECUTED = widened args');
    const bad = { path: '../outside.md', content: 'x' };
    const refused = await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.write', args: bad });
    assert.equal(refused.body.lines.length, 1);
    const line = w.chain().filter((l) => l.tool === 'file.write' && l.state === 'DENIED').at(-1);
    const db = deriveDigests({ tool: 'file.write', args: bad, workspaceId: WS });
    assert.ok([db.executed, db.unwidened].includes(line.actionDigest), 'a DENIED line is accepted widened or unwidened: ' + line.actionDigest);
    assert.equal(db.unwidened, sha(canonical({ tool: 'file.write', args: bad })));
    assert.equal(db.executed, sha(canonical({ tool: 'file.write', args: { ...bad, workspaceId: WS, workspace_id: WS } })));
  } finally { await w.stop(); }
});

test('M1 verify golden: a DENIED line from the gateway guard (a stale sign-in) is over the widened args; an outbound-scan DENIED line is recognised by its rule id (lineKind) (S2c r2: the guard\'s rule is gateway.SESSION_NOT_FRESH with the not-fresh words; the cloud fails (503) while the sign-in is meant to be stale, and answers again for the second write)', async () => {
  // A cloud the test controls: the write's one on-demand heartbeat (freshNow) must not make the sign-in fresh.
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const w = await world({ deps: { fetch } });
  try {
    const { deriveDigests, lineKind } = await need('job-verify.mjs');
    cloud.beat = 503;
    await w.at(w.now() + 10 * 60_000, { beat: false });
    const args = { path: 'reports/late.md', content: 'x\n' };
    await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.write', args });
    const guard = w.chain().filter((l) => l.tool === 'file.write' && l.state === 'DENIED').at(-1);
    assert.ok(guard, 'the stale sign-in refused the write with a signed DENIED line');
    assert.equal(guard.ruleId, 'gateway.SESSION_NOT_FRESH');
    assert.equal(guard.reason, STALE_WORDS);
    assert.equal(guard.actionDigest, deriveDigests({ tool: 'file.write', args, workspaceId: WS }).executed);
    assert.equal(lineKind(guard), 'denied');
    cloud.beat = 204;
    await w.beat();
    const secret = { path: 'reports/secret.md', content: 'token ' + GH + '\n' };
    await w.req('POST', '/v1/files', { folder: w.project, tool: 'file.write', args: secret });
    const out = w.chain().filter((l) => l.tool === 'file.write' && l.state === 'DENIED').at(-1);
    assert.equal(lineKind(out), 'outbound', 'the outbound refusal is recognised by its rule id ' + out.ruleId);
    assert.ok(!JSON.stringify(out).includes(GH));
  } finally { await w.stop(); }
});

test('M1 verify: a refused step does not turn the verifier red (before() refusal, guard refusal, outbound-scan refusal): the receipt step is failed STEP_REFUSED/TARGET_EXISTS with its named reason', async () => {
  // a) before() refusal: the target exists
  const a = await ran({}, { files: { 'reports/brief.md': 'mine\n' } });
  try { const r = await verifyOf(a); assert.equal(r.ok, true, 'before() refusal: ' + checks(r)); } finally { await a.w.stop(); }
  // b) guard refusal: the file appears between before() and the invoke
  let wb;
  wb = await world({ planner: { reply: ONE }, hooks: { at: async (point) => { if (point === 'step.invoke') { mkdirSync(join(wb.project, 'reports'), { recursive: true }); writeFileSync(join(wb.project, 'reports', 'brief.md'), 'foreign\n'); } } } });
  try {
    const j = await wb.fireJob();
    const { dir, view } = await wb.settled(j.id, j.slotAt);
    const r = await verifyOf({ w: wb, ...j, dir, view });
    assert.equal(r.ok, true, 'guard refusal: ' + checks(r));
  } finally { await wb.stop(); }
  // c) outbound-scan refusal: the plan's content holds a key-shaped string
  const c = await ran({}, { planner: { reply: planText([['reports/brief.md', 'token ' + GH + '\n']]) } });
  try {
    const r = await verifyOf(c);
    assert.equal(r.ok, true, 'outbound refusal: ' + checks(r));
    const receipt = JSON.parse(readFileSync(join(c.dir, 'receipt.json'), 'utf8'));
    assert.equal(receipt.steps[0].state, 'failed');
    assert.equal(receipt.steps[0].reason, 'STEP_REFUSED');
    assert.equal(receipt.steps[0].detail, 'OUTBOUND_SCAN', 'a named refusal, not an error');
  } finally { await c.w.stop(); }
});

test('M22 verify: the planner-tool DENIED line (rule local.job.planner-tool@1) inside the run window is allowed, listed in the receipt, and does not turn the verifier red', async () => {
  const x = await ran({}, { planner: { reply: ONE, args: ['--toolcall'] } });
  try {
    const receipt = JSON.parse(readFileSync(join(x.dir, 'receipt.json'), 'utf8'));
    assert.match(JSON.stringify(receipt), /planner-tool|ACP_TOOL_USED/, 'the line is listed in the receipt');
    const r = await verifyOf(x);
    assert.equal(r.ok, true, checks(r));
  } finally { await x.w.stop(); }
});

// ----------------------------------------------------------------------------------------------- red on a forged copy ----

test('Z12 verify RED: a line deleted from a chain copy', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { const i = recs.findIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED'); recs.splice(i, 1); });
    const r = await run(x, f);
    assert.equal(r.ok, false, 'a verified step whose VERIFIED line is gone must fail');
    assert.match(checks(r), /verified|VERIFIED|line|pair/i);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: a changed read-back digest on the chain (re-signed): the step claims a read-back the chain does not hold', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { const r = recs.find((q) => q.tool === 'file.write' && q.state === 'VERIFIED'); r.readbackDigest = sha('something else'); });
    const r = await run(x, f);
    assert.equal(r.ok, false);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: a step reported verified with no VERIFIED line (a failed step flipped to verified in the receipt, settle pair re-signed so the OTHER checks must fire)', async () => {
  const x = await ran({}, { files: { 'reports/brief.md': 'mine\n' } });
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.steps[0].state = 'verified'; ctx.receipt.steps[0].readback = ctx.receipt.steps[0].planned; resettle(ctx); });
    const r = await run(x, f);
    assert.equal(r.ok, false, 'verified needs exactly one VERIFIED line with read-back == planned');
    assert.match(checks(r), /verified|step/i);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: a duplicated line in the chain', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { const i = recs.findIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED'); recs.splice(i + 1, 0, { ...recs[i] }); });
    const r = await run(x, f);
    assert.equal(r.ok, false);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: a plan changed after its pair (plan.json edited, the chain untouched)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ runDir }) => { chmodSync(join(runDir, 'plan.json'), 0o644); writeFileSync(join(runDir, 'plan.json'), JSON.stringify({ v: 1, summary: 'x', steps: [{ tool: 'file.write', args: { path: 'reports/other.md', content: 'x' } }] })); });
    const r = await run(x, f);
    assert.equal(r.ok, false);
    assert.match(checks(r), /plan/i);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: a widened spec (spec.json edited after approval): the spec pair\'s read-back no longer equals sha256(spec.json)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ jobDir }) => { const p = join(jobDir, 'spec.json'); chmodSync(p, 0o644); const o = JSON.parse(readFileSync(p, 'utf8')); o.writeScope = ['reports/', 'notes/']; writeFileSync(p, JSON.stringify(o)); });
    const r = await run(x, f);
    assert.equal(r.ok, false);
    assert.match(checks(r), /spec/i);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: an out-of-scope plan that was PAIRED (plan.json and its pair re-signed with the device key): the verifier\'s own ~20 line scope checker refuses it', async () => {
  const x = await ran();
  try {
    const widened = JSON.stringify({ v: 1, summary: 'x', steps: [{ tool: 'file.write', args: { path: 'notes/a.md', content: BRIEF } }] });
    const f = await forge(x, (ctx) => {
      chmodSync(join(ctx.runDir, 'plan.json'), 0o644);
      writeFileSync(join(ctx.runDir, 'plan.json'), widened);
      for (const r of ctx.recs.filter((q) => q.tool === 'local.job.plan')) {
        r.actionDigest = sha(canonical({ tool: 'local.job.plan', args: { job: ctx.receipt.job, slotAt: ctx.receipt.slotAt, planHash: sha(widened) } }));
        if (r.state === 'VERIFIED') r.readbackDigest = sha(widened);
      }
    });
    const r = await run(x, f);
    assert.equal(r.ok, false, 'a plan outside writeScope must fail even when its pair verifies');
    assert.match(checks(r), /scope|plan/i);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED: a foreign identical write in the window cannot turn a failed step into a verified one: the receipt\'s `lines` list decides, and editing it breaks the settle pair', async () => {
  const x = await ran({}, { files: { 'reports/brief.md': 'mine\n' } });
  try {
    const before = await verifyOf(x);
    await x.w.req('POST', '/v1/files', { folder: x.w.project, tool: 'file.write', args: { path: 'reports/brief.md', content: BRIEF } }); // a foreign write of the planned bytes, after the run
    const after = await verifyOf(x);
    assert.equal(before.ok, true, checks(before));
    assert.equal(after.ok, true, 'the foreign line counts for nothing and the failed step stays failed: ' + checks(after));
    const f = await forge(x, ({ receipt, runDir }) => { receipt.steps[0].state = 'verified'; writeFileSync(join(runDir, 'receipt.json'), JSON.stringify(receipt)); });
    assert.equal((await run(x, f)).ok, false, 'a receipt edited to claim it fails against the settle pair');
  } finally { await x.w.stop(); }
});

// ---------------------------------------------------------------------------- red ALONE: one property broken, one
// named check red ---- The forgeries above are each caught by SOME check, so removing any one check can leave them red
// (the plan pair test is caught by receipt.planHash, not by the scope checker).

/** The verifier says no, and every failure is of check `check` (so no other check was needed to notice), one of them matching `detail`. */
const redAlone = (r, check, detail) => {
  assert.equal(r.ok, false, 'the verifier must refuse: ' + checks(r));
  assert.ok(r.failures.length > 0);
  assert.deepEqual([...new Set(r.failures.map((q) => q.check))], [check], 'only the check `' + check + '` may notice, got ' + checks(r));
  assert.match(r.failures.map((q) => q.detail).join('\n'), detail, checks(r));
};
const lastIdx = (recs, tool, state) => recs.findLastIndex((r) => r.tool === tool && r.state === state);
const withOnePair = (recs, tool) => recs.filter((r) => r.tool === tool && ['PENDING', 'VERIFIED'].includes(r.state));

test('Z12 verify RED ALONE chain: a line appended by hand and never signed (nothing re-signed): only the signature and chain check can see it, and it does', async () => {
  const x = await ran();
  try {
    assert.equal((await verifyOf(x)).ok, true);
    const f = await forgeRaw(x, (text) => text + JSON.stringify({ v: 1, tool: 'file.write', state: 'VERIFIED', decision: 'allow', ruleId: 'x', ruleVersion: 1, sig: 'AAAA', prev: '0'.repeat(64) }) + '\n');
    redAlone(await run(x, f), 'chain', /does not verify/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE chain: a field of the LAST line edited by hand with the old signature (the receipt, the pairs and the step lines all still match)', async () => {
  const x = await ran();
  try {
    // a heartbeat-style trailing READ line is appended by the device after the run: edit THAT line, so every line the run names stays in the verified prefix
    await x.w.req('POST', '/v1/files', { folder: x.w.project, tool: 'file.read', args: { path: 'notes/a.md' } });
    const f = await forgeRaw(x, (text) => { const ls = text.split('\n').filter(Boolean); const o = JSON.parse(ls.at(-1)); o.reason = 'edited by hand'; ls[ls.length - 1] = JSON.stringify(o); return ls.join('\n') + '\n'; });
    redAlone(await run(x, f), 'chain', /does not verify/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE plan: the plan pair\'s read-back is another digest (re-signed; plan.json, the receipt and the scope all agree): no VERIFIED plan pair reads back sha256(plan.json)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { const r = recs.find((q) => q.tool === 'local.job.plan' && q.state === 'VERIFIED'); r.readbackDigest = sha('another plan'); }, { follow: true });
    redAlone(await run(x, f), 'plan', /no VERIFIED local\.job\.plan pair/);
  } finally { await x.w.stop(); }
});

/** The receipt steps for the steps a forger added to a paired plan: `adopted` with no lines (so no step check and no outcome check has a reason to fire). */
const grownSteps = (ctx, steps) => {
  for (let k = ctx.receipt.steps.length; k < steps.length; k += 1) {
    const content = String(steps[k].args?.content ?? '');
    ctx.receipt.steps.push({ i: k, target: steps[k].args?.path ?? null, planned: sha(content), state: 'adopted', readback: sha(content), lines: [] });
  }
};
test('Z12 verify RED ALONE scope: a plan with one more step outside writeScope that was PAIRED, with plan.json, receipt.planHash and the settle pair all re-signed to agree: only the verifier\'s own scope checker is left to refuse it', async () => {
  const cases = [
    ['a step outside every prefix', (a) => [...a, ['notes/extra.md', 'x\n']], /outside every writeScope prefix/],
    ['a prefix sibling (reportsX/ shares the text prefix reports)', (a) => [...a, ['reportsX/a.md', 'x\n']], /outside every writeScope prefix/],
    ['a dot-dot that normalises back inside', (a) => [...a, ['reports/../reports/a.md', 'x\n']], /outside every writeScope prefix/],
    ['an absolute path', (a) => [...a, ['/etc/x.md', 'x\n']], /outside every writeScope prefix/],
    ['more bytes than maxBytes', (a) => [...a, ['reports/big.md', 'y'.repeat(70_000)]], /more bytes than maxBytes/],
    ['more steps than maxSteps', (a) => [...a, ...[1, 2, 3, 4].map((n) => ['reports/n' + n + '.md', 'x\n'])], /more steps than maxSteps/],
  ];
  for (const [what, grow, detail] of cases) {
    const x = await ran();
    try {
      const f = await forge(x, (ctx) => {
        const grown = JSON.stringify({ v: 1, summary: 'x', steps: grow([['reports/brief.md', BRIEF]]).map(([path, content]) => ({ tool: 'file.write', args: { path, content } })) });
        chmodSync(join(ctx.runDir, 'plan.json'), 0o644);
        writeFileSync(join(ctx.runDir, 'plan.json'), grown);
        for (const r of ctx.recs.filter((q) => q.tool === 'local.job.plan')) {
          r.actionDigest = sha(canonical({ tool: 'local.job.plan', args: { job: ctx.receipt.job, slotAt: ctx.receipt.slotAt, planHash: sha(grown) } }));
          if (r.state === 'VERIFIED') r.readbackDigest = sha(grown);
        }
        ctx.receipt.planHash = sha(grown);
        grownSteps(ctx, JSON.parse(grown).steps); // the receipt covers every plan step, so only the scope checker has something to say
        resettle(ctx);
      }, { follow: true });
      redAlone(await run(x, f), 'scope', detail);
    } catch (e) { e.message = what + ': ' + e.message; throw e; } finally { await x.w.stop(); }
  }
});

test('Z12 verify RED ALONE scope: a plan step that is not file.write (a tool the envelope never allowed) in a paired plan', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => {
      const grown = JSON.stringify({ v: 1, summary: 'x', steps: [{ tool: 'file.write', args: { path: 'reports/brief.md', content: BRIEF } }, { tool: 'shell.run', args: { path: 'reports/x.md', content: 'x' } }] });
      chmodSync(join(ctx.runDir, 'plan.json'), 0o644);
      writeFileSync(join(ctx.runDir, 'plan.json'), grown);
      for (const r of ctx.recs.filter((q) => q.tool === 'local.job.plan')) {
        r.actionDigest = sha(canonical({ tool: 'local.job.plan', args: { job: ctx.receipt.job, slotAt: ctx.receipt.slotAt, planHash: sha(grown) } }));
        if (r.state === 'VERIFIED') r.readbackDigest = sha(grown);
      }
      ctx.receipt.planHash = sha(grown);
      grownSteps(ctx, JSON.parse(grown).steps);
      resettle(ctx);
    }, { follow: true });
    redAlone(await run(x, f), 'scope', /tool is not file\.write/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step-line: the receipt lists a line digest that is not in the chain (the chain is untouched and valid; the settle pair is re-signed over the edited receipt)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.steps[0].lines = [...ctx.receipt.steps[0].lines, sha('a line nobody signed')]; resettle(ctx); });
    redAlone(await run(x, f), 'step-line', /not in the signed chain/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step-line window: the step\'s write lines sit before the plan pair (the plan pair is moved after them; the receipt follows the re-signed lines): outside the run window', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => {
      const a = recs.findIndex((r) => r.tool === 'local.job.plan' && r.state === 'PENDING');
      const plan = recs.splice(a, 2);
      const w = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED');
      recs.splice(w + 1, 0, ...plan);
    }, { follow: true });
    redAlone(await run(x, f), 'step-line', /outside the run window/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step: a step that is `failed` in the receipt while a VERIFIED write line is listed for it (outcome made consistent): a failed step must have no VERIFIED line', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { Object.assign(ctx.receipt.steps[0], { state: 'failed', reason: 'STEP_REFUSED', readback: null }); ctx.receipt.outcome = 'failed'; resettle(ctx); });
    redAlone(await run(x, f), 'step', /is failed but a VERIFIED line is listed/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step: a step that is `held` in the receipt while a VERIFIED write line is listed for it (outcome made consistent): a held step must have no VERIFIED line', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { Object.assign(ctx.receipt.steps[0], { state: 'held', reason: 'HELD_IN_DOUBT', readback: null }); ctx.receipt.outcome = 'abandoned'; resettle(ctx); });
    redAlone(await run(x, f), 'step', /is held but a VERIFIED line is listed/);
  } finally { await x.w.stop(); }
});

/** An UNCERTAIN line of the step's own write, between its VERIFIED line and the settle pair: a PENDING copy and an UNCERTAIN copy of the write's own lines (the chain stays well formed). */
const addUncertain = (ctx) => {
  const { recs } = ctx;
  const p = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'PENDING');
  const v = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED');
  const copies = [{ ...recs[p] }, { ...recs[v], state: 'UNCERTAIN', readbackDigest: null }];
  recs.splice(v + 1, 0, ...copies);
  for (const c of copies) ctx.listLine(0, c); // listed, so the coverage check has nothing to say: only the recover check is left
};
test('Z12 verify RED ALONE recover: an UNCERTAIN line plus a VERIFIED line of one step with no `recover` in the journal (everything else is honest); with a journaled recover it is green again', async () => {
  const x = await ran();
  try {
    const f = await forge(x, addUncertain, { follow: true });
    redAlone(await run(x, f), 'recover', /UNCERTAIN line and a VERIFIED line but the journal records no recovery/);
    // the same copy with the recovery journaled (the boot closure of a dangling intent, then one redo): green, so the check is the ONLY thing that said no
    const g = await forge(x, addUncertain, { follow: true });
    chmodSync(join(g.runDir, 'journal.jsonl'), 0o644);
    writeFileSync(join(g.runDir, 'journal.jsonl'), readFileSync(join(g.runDir, 'journal.jsonl'), 'utf8') + JSON.stringify({ k: 'recover', t: 0, ran: 0 }) + '\n');
    const ok = await run(x, g);
    assert.equal(ok.ok, true, checks(ok));
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE outcome: the outcome does not follow from the steps (all verified, no stop reason, but the receipt says `failed`; settle pair re-signed)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.outcome = 'failed'; resettle(ctx); });
    redAlone(await run(x, f), 'outcome', /does not follow from the steps/);
    const g = await forge(x, (ctx) => { ctx.receipt.outcome = 'done_partial'; resettle(ctx); });
    redAlone(await run(x, g), 'outcome', /expected done\b/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE outcome: an outcome outside the closed list, and a reason outside the closed list (each alone)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.outcome = 'great'; resettle(ctx); });
    redAlone(await run(x, f), 'outcome', /is not one of/);
    const g = await forge(x, (ctx) => { ctx.receipt.steps[0].reason = 'BECAUSE_I_SAID'; resettle(ctx); });
    redAlone(await run(x, g), 'reason', /closed list/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step-line digest: a listed file.write line whose digest is not the one its arguments derive (both lines of the pair edited and re-signed; the receipt follows)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { for (const r of recs.filter((q) => q.tool === 'file.write')) r.actionDigest = sha('some other arguments'); }, { follow: true });
    redAlone(await run(x, f), 'step-line', /not the one its arguments derive/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE spec: the receipt names another spec hash than spec.json holds (spec.json, its pair and every other line are honest)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.specHash = sha('another envelope'); resettle(ctx); });
    redAlone(await run(x, f), 'spec', /another spec hash than spec\.json holds/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE spec and settle: a second VERIFIED pair of the same spec, and a second VERIFIED pair of the same settle (each alone, appended after the run)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { recs.push(...withOnePair(recs, 'local.job.spec').map((r) => ({ ...r }))); });
    redAlone(await run(x, f), 'spec', /more than one VERIFIED spec pair/);
    const g = await forge(x, ({ recs }) => { recs.push(...withOnePair(recs, 'local.job.settle').map((r) => ({ ...r }))); });
    redAlone(await run(x, g), 'settle', /more than one VERIFIED settle pair/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step-line workspace: a listed write line signed for another workspace (both lines edited and re-signed; the receipt follows): it counts for nothing here', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { for (const r of recs.filter((q) => q.tool === 'file.write')) r.workspaceId = '22222222-2222-4222-8222-222222222222'; }, { follow: true });
    redAlone(await run(x, f), 'step-line', /another workspace/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE spec: the spec pair\'s read-back is another digest (re-signed; spec.json, the receipt and every other line honest): no VERIFIED local.job.spec pair reads back sha256(spec.json)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { const r = recs.find((q) => q.tool === 'local.job.spec' && q.state === 'VERIFIED'); r.readbackDigest = sha('another envelope on disk'); }, { follow: true });
    redAlone(await run(x, f), 'spec', /no VERIFIED local\.job\.spec pair has a read-back equal/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE plan: the receipt names another plan hash than plan.json holds (plan.json and its pair honest; settle pair re-signed)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.planHash = sha('another plan'); resettle(ctx); });
    redAlone(await run(x, f), 'plan', /names another plan than plan\.json holds/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step-line digest of a refusal: a refused step\'s DENIED line carries a digest that is neither the widened nor the unwidened form of its own arguments (re-signed; the receipt follows)', async () => {
  const x = await ran({}, { files: { 'reports/brief.md': 'mine\n' } }); // TARGET_EXISTS: a failed step with one DENIED write line
  try {
    assert.equal((await verifyOf(x)).ok, true);
    const f = await forge(x, ({ recs }) => { for (const r of recs.filter((q) => q.tool === 'file.write' && q.state === 'DENIED')) r.actionDigest = sha('arguments of some other step'); }, { follow: true });
    redAlone(await run(x, f), 'step-line', /refusal line carries a digest that is not the step's own/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE step: an `adopted` step whose VERIFIED line reads back something else than the planned digest (re-signed; the receipt follows)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => {
      for (const r of ctx.recs.filter((q) => q.tool === 'file.write' && q.state === 'VERIFIED')) r.readbackDigest = sha('something else landed');
      Object.assign(ctx.receipt.steps[0], { state: 'adopted' });
    }, { follow: true });
    redAlone(await run(x, f), 'step', /is adopted but a VERIFIED line of it reads back something else/);
  } finally { await x.w.stop(); }
});

// ---- coverage: a receipt must cover the plan, and the chain must hold no write of a plan step that the receipt does
// not list
const TWO = planText([['reports/a.md', 'A\n'], ['reports/b.md', 'B\n']]);
const ranTwo = (over = {}, worldOpts = {}) => ran(over, { planner: { reply: TWO }, ...worldOpts });
const reseal = (ctx, edit) => { edit(ctx.receipt); resettle(ctx); };

test('Z12 verify RED ALONE coverage: a step the plan has and the receipt dropped (a skipped step with no lines in the chain; settle pair re-signed): the receipt must hold one step per plan step', async () => {
  const x = await ranTwo({}, { files: { 'reports/a.md': 'mine\n' } }); // step 0 fails TARGET_EXISTS, step 1 is skipped: no chain line belongs to step 1
  try {
    const honest = await verifyOf(x);
    assert.equal(honest.ok, true, checks(honest));
    assert.deepEqual(JSON.parse(readFileSync(join(x.dir, 'receipt.json'), 'utf8')).steps.map((s) => s.state), ['failed', 'skipped']);
    const f = await forge(x, (ctx) => reseal(ctx, (r) => { r.steps = r.steps.slice(0, 1); }));
    redAlone(await run(x, f), 'coverage', /receipt has 1 steps and the plan has 2/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE coverage: receipt steps out of order or with a repeated index (positions must be 0..n-1; the plan, the lines and the outcome all still agree)', async () => {
  const x = await ranTwo({}, { files: { 'reports/a.md': 'mine\n' } });
  try {
    // a skipped step 1 and a second skipped step 2 that the plan does not have would fail `step`; a pure reindex of the LAST step is what coverage alone sees
    const f = await forge(x, (ctx) => reseal(ctx, (r) => { r.steps = [r.steps[0], { ...r.steps[1], i: 5 }]; }));
    const r = await run(x, f);
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((q) => q.check === 'coverage' && /position 1 carries the index 5/.test(q.detail)), checks(r));
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE coverage: a line listed by two steps, and a line listed twice by one step (each alone; the chain, plan and outcome honest)', async () => {
  const x = await ranTwo();
  try {
    assert.equal((await verifyOf(x)).ok, true);
    const twice = await forge(x, (ctx) => reseal(ctx, (r) => { r.steps[0].lines = [...r.steps[0].lines, r.steps[0].lines.at(-1)]; }));
    const r = await run(x, twice);
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((q) => q.check === 'coverage' && /listed 2 times/.test(q.detail)), checks(r));
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE unlisted: step 1 of two is called held and its VERIFIED write is left out of the receipt (outcome `abandoned` made consistent, settle pair re-signed): a held step over exactly one VERIFIED line is not in doubt', async () => {
  const x = await ranTwo();
  try {
    const f = await forge(x, (ctx) => reseal(ctx, (r) => { r.steps[1] = { ...r.steps[1], state: 'held', readback: null, lines: [], reason: 'HELD_IN_DOUBT' }; r.outcome = 'abandoned'; }));
    redAlone(await run(x, f), 'unlisted', /step 1: a (PENDING|VERIFIED) file\.write line/);
    assert.ok((await run(x, f)).failures.some((q) => /VERIFIED file\.write line/.test(q.detail)), 'the VERIFIED line is named');
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE unlisted: step 1 is called failed (or skipped) and its VERIFIED write is left out: a receipt cannot hide a landed write behind a failed step', async () => {
  for (const state of ['failed', 'skipped']) {
    const x = await ranTwo();
    try {
      const f = await forge(x, (ctx) => reseal(ctx, (r) => { r.steps[1] = { ...r.steps[1], state, readback: null, lines: [], reason: 'STEP_REFUSED' }; r.outcome = 'failed'; }));
      redAlone(await run(x, f), 'unlisted', /step 1: a (PENDING|VERIFIED) file\.write line/);
    } finally { await x.w.stop(); }
  }
});

test('Z12 verify: the finding\'s own forgery: every step removed from the receipt and the outcome made `done_nothing`: refused by coverage AND by the unlisted lines the chain still holds', async () => {
  const x = await ranTwo();
  try {
    const f = await forge(x, (ctx) => reseal(ctx, (r) => { r.steps = []; r.outcome = 'done_nothing'; }));
    const r = await run(x, f);
    assert.equal(r.ok, false);
    const names = new Set(r.failures.map((q) => q.check));
    assert.ok(names.has('coverage') && names.has('unlisted'), checks(r));
    assert.ok(r.failures.filter((q) => q.check === 'unlisted').length >= 2, 'both steps\' lines are named: ' + checks(r));
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE unlisted: a foreign identical write (a PENDING and a VERIFIED line of the step\'s own arguments, another run id) inside the window is named, never ignored', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => {
      const p = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'PENDING');
      const v = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED');
      recs.splice(v + 1, 0, { ...recs[p], runId: recs[p].runId + '-foreign' }, { ...recs[v], runId: recs[v].runId + '-foreign' });
    }, { follow: true });
    const r = await run(x, f);
    redAlone(r, 'unlisted', /no receipt step lists it/);
    assert.equal(r.failures.length, 2, 'both of the foreign lines: ' + checks(r));
  } finally { await x.w.stop(); }
});

test('Z12 verify: the dead attempt\'s PENDING and the boot closure\'s UNCERTAIN may stay unlisted when the journal records a recovery (and only then)', async () => {
  const x = await ran();
  try {
    const unlistedResidue = ({ recs }) => {
      const p = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'PENDING');
      const v = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED');
      recs.splice(p, 0, { ...recs[p], runId: recs[p].runId + '-dead' }, { ...recs[v], runId: recs[p].runId + '-dead', state: 'UNCERTAIN', readbackDigest: null });
    };
    const bare = await forge(x, unlistedResidue, { follow: true });
    assert.ok((await run(x, bare)).failures.some((q) => q.check === 'unlisted'), 'without a journaled recovery the residue is unlisted');
    const g = await forge(x, unlistedResidue, { follow: true });
    chmodSync(join(g.runDir, 'journal.jsonl'), 0o644);
    writeFileSync(join(g.runDir, 'journal.jsonl'), readFileSync(join(g.runDir, 'journal.jsonl'), 'utf8') + JSON.stringify({ k: 'recover', t: 0, ran: 0 }) + '\n');
    const ok = await run(x, g);
    assert.equal(ok.ok, true, 'with a journaled recovery it is the dead attempt: ' + checks(ok));
  } finally { await x.w.stop(); }
});

test('Z12 verify (allowance): a step honestly HELD in doubt over TWO matching VERIFIED lines (one is foreign) leaves its lines out of the receipt and the run still verifies (outcome abandoned); the same step over ONE VERIFIED line does not (unlisted)', async () => {
  const x = await ran();
  try {
    const twoHits = ({ recs }) => {
      const p = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'PENDING');
      const v = recs.findLastIndex((r) => r.tool === 'file.write' && r.state === 'VERIFIED');
      recs.splice(v + 1, 0, { ...recs[p], runId: recs[p].runId + '-foreign' }, { ...recs[v], runId: recs[v].runId + '-foreign' });
    };
    const heldReceipt = (ctx) => reseal(ctx, (r) => { r.steps[0] = { ...r.steps[0], state: 'held', readback: null, lines: [], reason: 'HELD_IN_DOUBT' }; r.outcome = 'abandoned'; });
    const two = await forge(x, (ctx) => { twoHits(ctx); heldReceipt(ctx); ctx.unlist(0); }, { follow: true });
    const ok = await run(x, two);
    assert.equal(ok.ok, true, 'two matching lines: the hold is honest: ' + checks(ok));
    const one = await forge(x, (ctx) => heldReceipt(ctx));
    assert.ok((await run(x, one)).failures.some((q) => q.check === 'unlisted'), 'one matching line: that is `verified`, not in doubt');
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE totals: the receipt counts another number of turns than the journal holds (settle pair re-signed)', async () => {
  const x = await ran();
  try {
    const f = await forge(x, (ctx) => { ctx.receipt.turns = (ctx.receipt.turns ?? 0) + 3; resettle(ctx); });
    redAlone(await run(x, f), 'totals', /counts \d+ turns, the journal/);
  } finally { await x.w.stop(); }
});

test('Z12 verify RED ALONE receipt, spec, settle: a missing receipt, a missing spec.json, and a receipt that was changed after its settle pair (each alone)', async () => {
  const x = await ran();
  try {
    const a = await forge(x, ({ runDir }) => { rmSync(join(runDir, 'receipt.json')); });
    redAlone(await run(x, a), 'receipt', /missing or unreadable/);
    const b = await forge(x, ({ jobDir }) => { rmSync(join(jobDir, 'spec.json')); });
    const rb = await run(x, b);
    assert.equal(rb.ok, false);
    assert.ok(rb.failures.some((q) => q.check === 'spec' && /spec\.json is missing/.test(q.detail)), checks(rb));
    const c = await forge(x, ({ runDir }) => { const p = join(runDir, 'receipt.json'); const o = JSON.parse(readFileSync(p, 'utf8')); o.summary = 'edited after the settle pair'; writeFileSync(p, JSON.stringify(o)); });
    redAlone(await run(x, c), 'settle', /changed after it was settled/);
  } finally { await x.w.stop(); }
});

test('M18 verify: only the checks the doc lists exist: the verifier result names the failing check (a string per failure) so a tester sees WHICH guard went red', async () => {
  const x = await ran();
  try {
    const f = await forge(x, ({ recs }) => { recs.splice(recs.findIndex((r) => r.tool === 'local.job.plan'), 1); });
    const r = await run(x, f);
    assert.equal(r.ok, false);
    assert.ok((r.failures ?? []).every((q) => typeof q.check === 'string' && q.check.length > 0), checks(r));
  } finally { await x.w.stop(); }
});
