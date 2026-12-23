// `scarloop job verify <job> <slot>`. The receipt is re-derived from the signed chain by code the executor does not
// call. This file imports neither BUILD (job-receipt), LINT (job-lint), FOLD (job-fold) nor the executor: it derives
// every digest itself, reads the run folder and the chain only, and follows the receipt's `lines` list (it never
// counts lines by scanning for a digest alone).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { canonical, verifyAuditFiles } from './audit.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const REASONS = ['STOPPED_BY_PERSON', 'ENTRY_CANCELLED', 'TURN_CAP', 'DAY_TURN_CAP', 'WALL_CAP', 'PLAN_INVALID', 'PLAN_FAILED', 'ACP_TOOL_USED', 'PLAN_UNPAIRED', 'SIGN_IN_STALE', 'AUDIT_DOWN',
  'SPEC_CHANGED', 'TARGET_EXISTS', 'TARGET_UNREADABLE', 'STEP_REFUSED', 'STEP_UNVERIFIED', 'HELD_IN_DOUBT', 'EXECUTOR_ERROR', 'RESUME_WINDOW_PASSED', 'RECOVERY_CAP', 'RECEIPT_MISMATCH'];
const OUTCOMES = ['done', 'done_nothing', 'done_partial', 'stopped', 'capped', 'abandoned', 'failed'];
const CAPPED = ['TURN_CAP', 'DAY_TURN_CAP', 'WALL_CAP'];

/**
 * The digest of a file.write (or any gateway) line is NOT one formula (M1). An EXECUTED line (PENDING, VERIFIED, UNCERTAIN: the handler ran or was about
 * to) signs sha256(canonical({tool, args + workspaceId + workspace_id})), as the gateway widens every internal tool's arguments. A DENIED line may be
 * signed over the widened arguments (the gateway, the guard) or over the unwidened ones (the harness's own refusal when no gateway line exists).
 */
export function deriveDigests({ tool, args, workspaceId }) {
  return {
    executed: sha(canonical({ tool, args: { ...args, workspaceId, workspace_id: workspaceId } })),
    unwidened: sha(canonical({ tool, args })),
  };
}
/** 'executed' | 'denied' | 'outbound' (a refusal by the outbound scan: its digest is over redacted arguments) | 'other' (a read), by state and rule id. */
export function lineKind(line) {
  const rec = typeof line === 'string' ? JSON.parse(line) : line;
  if (rec.state === 'DENIED') return /outbound|secret|OUTBOUND/i.test(String(rec.ruleId ?? '') + ' ' + String(rec.reason ?? '').slice(0, 80)) ? 'outbound' : 'denied';
  if (rec.state === 'READ') return 'other';
  return ['PENDING', 'VERIFIED', 'UNCERTAIN', 'FAILED'].includes(rec.state) ? 'executed' : 'other';
}

const readJson = (file) => { try { const bytes = readFileSync(file); return { bytes, value: JSON.parse(bytes.toString('utf8')) }; } catch { return null; } };
function journalLines(runDir) {
  const out = [];
  for (const name of ['journal.jsonl', 'journal.recovered.jsonl']) {
    const f = join(runDir, name);
    if (!existsSync(f)) continue;
    for (const l of readFileSync(f, 'utf8').split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* a torn or bad line: not evidence */ } }
  }
  return out;
}

/** The checker of the plan against the spec (about 20 lines, written apart from LINT): tool, step count, bytes, and every path byte-exact inside a prefix. */
function scopeProblems(plan, spec) {
  const out = [];
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps)) return ['the plan has no steps list'];
  if (plan.steps.length > Math.min(spec.caps?.maxSteps ?? 8, 8)) out.push('more steps than maxSteps');
  const prefixes = (spec.writeScope ?? []).map((p) => String(p).replace(/\/$/, ''));
  let bytes = 0;
  for (const [i, st] of plan.steps.entries()) {
    if (st?.tool !== 'file.write') { out.push('step ' + i + ': tool is not file.write'); continue; }
    const path = st.args?.path;
    const content = st.args?.content;
    if (typeof path !== 'string' || typeof content !== 'string') { out.push('step ' + i + ': args are not {path, content}'); continue; }
    bytes += Buffer.byteLength(content, 'utf8');
    const norm = posix.normalize(path);
    if (path.startsWith('/') || norm.startsWith('..') || norm === '.' || path.split('/').includes('..') || !prefixes.some((p) => norm.startsWith(p + '/'))) out.push('step ' + i + ': path ' + JSON.stringify(path.slice(0, 100)) + ' is outside every writeScope prefix');
  }
  if (bytes > (spec.caps?.maxBytes ?? 65_536)) out.push('more bytes than maxBytes');
  return out;
}

export function verifyJobRun({ runDir, auditFile, publicKey }) {
  const failures = [];
  const fail = (check, detail) => failures.push({ check, detail: String(detail).slice(0, 300) });
  const jobDir = join(runDir, '..', '..');
  const rc = readJson(join(runDir, 'receipt.json'));
  if (!rc) { fail('receipt', 'receipt.json is missing or unreadable: the run has no receipt to verify'); return { ok: false, failures }; }
  const receipt = rc.value;
  const receiptDigest = sha(rc.bytes);
  const job = receipt.job;
  const slotAt = receipt.slotAt;

  // 1. the signatures and the chain
  const recs = [];
  const res = verifyAuditFiles(auditFile, publicKey, (raw) => { let rec = null; try { rec = JSON.parse(raw); } catch { return; } recs.push({ i: recs.length, raw, rec, digest: sha(raw) }); });
  if (!res.ok) fail('chain', 'the signed chain does not verify: ' + res.error);
  const byDigest = new Map(recs.map((r) => [r.digest, r]));
  const find = (tool, actionDigest, readback = null) => recs.find((r) => r.rec.tool === tool && r.rec.state === 'VERIFIED' && r.rec.actionDigest === actionDigest && (readback === null || r.rec.readbackDigest === readback)) ?? null;
  const pairCount = (tool, actionDigest) => recs.filter((r) => r.rec.tool === tool && r.rec.state === 'VERIFIED' && r.rec.actionDigest === actionDigest).length;

  // 2. the envelope: the spec pair names exactly this spec.json, and the receipt names its hash
  const sp = readJson(join(jobDir, 'spec.json'));
  let spec = null;
  let specPair = null;
  if (!sp) fail('spec', 'spec.json is missing or unreadable');
  else {
    spec = sp.value;
    const specHash = sha(canonical(spec));
    if (receipt.specHash !== specHash) fail('spec', 'the receipt names another spec hash than spec.json holds (the envelope changed)');
    specPair = find('local.job.spec', sha(canonical({ tool: 'local.job.spec', args: { job, specHash } })), sha(sp.bytes));
    if (!specPair) fail('spec', 'no VERIFIED local.job.spec pair has a read-back equal to sha256(spec.json): the envelope on disk is not the one approved');
    else if (pairCount('local.job.spec', specPair.rec.actionDigest) > 1) fail('spec', 'more than one VERIFIED spec pair for this envelope');
  }
  const W = specPair?.rec.workspaceId ?? null;

  // 3. the plan: its pair names exactly this plan.json, and it stays inside the envelope even when it was paired
  const pf = readJson(join(runDir, 'plan.json'));
  let plan = null;
  let planPair = null;
  if (pf) {
    plan = pf.value;
    const planHash = sha(pf.bytes);
    if (receipt.planHash !== planHash) fail('plan', 'the receipt names another plan than plan.json holds');
    planPair = find('local.job.plan', sha(canonical({ tool: 'local.job.plan', args: { job, slotAt, planHash } })), planHash);
    if (!planPair) fail('plan', 'no VERIFIED local.job.plan pair has a read-back equal to sha256(plan.json): the plan on disk was changed after its pair');
    if (spec) for (const p of scopeProblems(plan, spec)) fail('scope', 'plan against the envelope: ' + p);
  } else if (receipt.planHash) fail('plan', 'the receipt names a plan but plan.json is missing');

  // 4. the settle pair names exactly this receipt
  const settleArgs = { job, slotAt, receiptDigest };
  const settlePair = find('local.job.settle', sha(canonical({ tool: 'local.job.settle', args: settleArgs })), receiptDigest);
  if (!settlePair) fail('settle', 'no VERIFIED local.job.settle pair has a read-back equal to sha256(receipt.json): the receipt was changed after it was settled');
  else if (pairCount('local.job.settle', settlePair.rec.actionDigest) > 1) fail('settle', 'more than one VERIFIED settle pair for this run');
  const settlePending = settlePair ? recs.find((r) => r.rec.tool === 'local.job.settle' && r.rec.state === 'PENDING' && r.rec.actionDigest === settlePair.rec.actionDigest) : null;
  const lo = planPair ? planPair.i : -1;
  const hi = settlePending ? settlePending.i : settlePair ? settlePair.i : Infinity;

  // 5. every step: its lines exist in the chain, in the window, with the digest their kind derives; its state follows from them
  const journal = journalLines(runDir);
  const recovered = journal.some((l) => l.k === 'recover');
  for (const reason of [receipt.reason, ...(receipt.steps ?? []).map((s) => s.reason)]) if (reason && !REASONS.includes(reason)) fail('reason', 'the reason ' + JSON.stringify(String(reason).slice(0, 40)) + ' is not in the closed list');
  for (const st of receipt.steps ?? []) {
    const at = 'step ' + st.i;
    const planned = plan?.steps?.[st.i];
    if (!planned) { fail('step', at + ' is not in the plan'); continue; }
    const wantPlanned = sha(Buffer.from(String(planned.args?.content ?? ''), 'utf8'));
    if (st.target !== planned.args?.path || st.planned !== wantPlanned) fail('step', at + ' names another target or planned digest than the plan does');
    const d = W ? deriveDigests({ tool: 'file.write', args: planned.args, workspaceId: W }) : null;
    const readD = W ? deriveDigests({ tool: 'file.read', args: { path: planned.args?.path }, workspaceId: W }) : null;
    const mine = [];
    for (const digest of st.lines ?? []) {
      const r = byDigest.get(digest);
      if (!r) { fail('step-line', at + ' lists a line that is not in the signed chain (a line was deleted or changed)'); continue; }
      mine.push(r);
      if (!(r.i > lo && r.i < hi)) fail('step-line', at + ' has a line outside the run window (between its plan pair and its settle pair)');
      if (W && r.rec.workspaceId !== W) fail('step-line', at + ' has a line of another workspace');
      if (!['file.write', 'file.read'].includes(r.rec.tool)) { fail('step-line', at + ' has a line of tool ' + r.rec.tool); continue; }
      const want = r.rec.tool === 'file.write' ? d : readD;
      const kind = lineKind(r.rec);
      if (want && kind === 'executed' && r.rec.actionDigest !== want.executed) fail('step-line', at + ': a ' + r.rec.tool + ' line carries a digest that is not the one its arguments derive');
      if (want && kind === 'denied' && r.rec.actionDigest !== want.executed && r.rec.actionDigest !== want.unwidened) fail('step-line', at + ': a refusal line carries a digest that is not the step\'s own');
    }
    const writes = mine.filter((r) => r.rec.tool === 'file.write');
    const verifiedLines = writes.filter((r) => r.rec.state === 'VERIFIED');
    if (st.state === 'verified') {
      if (!(verifiedLines.length === 1 && verifiedLines[0].rec.readbackDigest === st.planned && st.readback === st.planned)) fail('step', at + ' is called verified without exactly one VERIFIED line whose read-back is the planned digest');
    } else if (st.state === 'adopted') {
      if (verifiedLines.some((r) => r.rec.readbackDigest !== st.planned)) fail('step', at + ' is adopted but a VERIFIED line of it reads back something else');
    } else if (['failed', 'held', 'skipped'].includes(st.state)) {
      if (verifiedLines.length) fail('step', at + ' is ' + st.state + ' but a VERIFIED line is listed for it');
    } else fail('step', at + ' has an unknown state ' + JSON.stringify(String(st.state).slice(0, 30)));
    // An UNCERTAIN line of this step's write plus a VERIFIED one needs a journaled `recover` (the boot closure of a dangling intent, then one redo).
    if (d && st.state === 'verified' && verifiedLines.length) {
      const uncertain = recs.filter((r) => r.i > lo && r.i < hi && r.rec.tool === 'file.write' && r.rec.state === 'UNCERTAIN' && r.rec.actionDigest === d.executed);
      if (uncertain.length && !recovered) fail('recover', at + ' has an UNCERTAIN line and a VERIFIED line but the journal records no recovery');
    }
  }

  // 5b. the receipt covers the plan, and the chain holds no write of a plan step that the receipt does not list (a step cannot be hidden by dropping it)
  const planSteps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!Array.isArray(receipt.steps)) fail('coverage', 'the receipt has no steps list');
  else {
    if (receipt.steps.length !== planSteps.length) fail('coverage', 'the receipt has ' + receipt.steps.length + ' steps and the plan has ' + planSteps.length + ': every plan step needs its receipt step, and no step may be extra');
    for (const [k, st] of receipt.steps.entries()) if (st?.i !== k) fail('coverage', 'the receipt step at position ' + k + ' carries the index ' + JSON.stringify(st?.i) + ' (positions and indexes must be 0..n-1)');
  }
  if (W && Array.isArray(receipt.steps)) {
    const listedBy = new Map();
    for (const st of receipt.steps) for (const d of st?.lines ?? []) listedBy.set(d, (listedBy.get(d) ?? 0) + 1);
    for (const [d, n] of listedBy) if (n > 1) fail('coverage', 'a line is listed ' + n + ' times (by more than one step, or twice by one): each line belongs to exactly one step');
    for (const [j, ps] of planSteps.entries()) {
      const want = deriveDigests({ tool: 'file.write', args: ps?.args ?? {}, workspaceId: W }).executed;
      const mine = recs.filter((r) => r.i > lo && r.i < hi && r.rec.tool === 'file.write' && r.rec.workspaceId === W && r.rec.actionDigest === want && ['PENDING', 'VERIFIED', 'UNCERTAIN', 'FAILED'].includes(r.rec.state));
      const verifiedAll = mine.filter((r) => r.rec.state === 'VERIFIED').length;
      const held = receipt.steps[j]?.state === 'held';
      for (const r of mine) {
        if ((listedBy.get(r.digest) ?? 0) > 0) continue;
        // Allowed to stay unlisted: the dead attempt's PENDING and the boot closure's UNCERTAIN (the journal records a recovery), and the lines of a step held in
        // doubt (two matching lines, or none that can be told from a foreign write). A step held over exactly ONE VERIFIED line is not in doubt: that is `verified`.
        if (r.rec.state !== 'VERIFIED' && (recovered || receipt.steps[j]?.state === 'adopted')) continue; // an adopted step is "found on disk, not proven by the chain": its dead intent and closure carry no claim
        // A PENDING is the intent of the outcome line right behind it (the chain makes them adjacent): when that outcome is listed, the pair is accounted for. This is the
        // crash between a durable VERIFIED line and `end`: recovery lists the VERIFIED line it found, and the intent it closes is not a second write.
        if (r.rec.state === 'PENDING' && (listedBy.get(recs[r.i + 1]?.digest) ?? 0) > 0) continue;
        if (held && verifiedAll !== 1) continue;
        fail('unlisted', 'step ' + j + ': a ' + r.rec.state + ' file.write line of its own arguments sits in the run window and no receipt step lists it (a step hidden, or a foreign identical write: it is named here, never ignored)');
      }
    }
  }

  // 6. the totals and the outcome follow from the steps and the inputs
  const steps = receipt.steps ?? [];
  if (!OUTCOMES.includes(receipt.outcome)) fail('outcome', 'the outcome ' + JSON.stringify(String(receipt.outcome).slice(0, 30)) + ' is not one of ' + OUTCOMES.join(', '));
  else {
    const inp = receipt.inputs;
    const inputsBad = Boolean(inp && ((inp.unreadable?.length ?? 0) || (inp.cut?.length ?? 0) || (inp.withheld?.length ?? 0)));
    const okSteps = steps.every((s) => s.state === 'verified' || s.state === 'adopted');
    const heldAny = steps.some((s) => s.state === 'held');
    let want;
    if (receipt.reason) want = receipt.reason === 'STOPPED_BY_PERSON' ? ['stopped', 'abandoned'] : receipt.reason === 'ENTRY_CANCELLED' ? ['stopped'] : CAPPED.includes(receipt.reason) ? ['capped'] : ['failed'];
    else if (heldAny) want = ['abandoned'];
    else if (!okSteps) want = ['failed'];
    else if (steps.length === 0) want = [inputsBad ? 'done_partial' : 'done_nothing'];
    else want = [inputsBad ? 'done_partial' : 'done'];
    if (!want.includes(receipt.outcome)) fail('outcome', 'the outcome ' + receipt.outcome + ' does not follow from the steps and the stop reason (expected ' + want.join(' or ') + ')');
  }
  const turnLines = journal.filter((l) => l.k === 'turn').length;
  if (typeof receipt.turns === 'number' && receipt.turns !== turnLines) fail('totals', 'the receipt counts ' + receipt.turns + ' turns, the journal ' + turnLines);
  return { ok: failures.length === 0, failures, steps: steps.length, chainLines: recs.length };
}
