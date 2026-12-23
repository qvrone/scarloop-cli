// BUILD, the receipt of one run, a pure function of (spec, plan, journal lines). Digests only: no file content, no
// secret. The executor writes it (job-receipt.json) after the run's last line and signs a `local.job.settle` pair over
// sha256(receipt.json). It is the executor's claim; scarloop job verify (job-verify.mjs, which imports none of this)
// re-derives every part of it from the signed chain.
import { createHash } from 'node:crypto';
import { fold } from './job-fold.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');

/** The part of a receipt that must be the same when a receipt that already exists is adopted (T3). */
export function stablePart(receipt) {
  const r = receipt ?? {};
  return { specHash: r.specHash ?? null, planHash: r.planHash ?? null, steps: r.steps ?? null, outcome: r.outcome ?? null, reason: r.reason ?? null };
}

/**
 * spec: the approved envelope; plan: the plan object (or null when no plan was made); lines: the journal lines (journal.jsonl then
 * journal.recovered.jsonl, parsed); meta: {job, slotAt}. The outcome is what FOLD says the run is once settled.
 */
export function BUILD(spec, plan, lines, meta) {
  const f = fold(lines.filter((l) => l && l.garbage === undefined), []);
  const settled = fold([...lines.filter((l) => l && l.garbage === undefined), { k: 'settle', t: 0, ran: 0 }], []);
  const planSteps = plan && Array.isArray(plan.steps) ? plan.steps : [];
  const steps = planSteps.map((st, i) => {
    const e = f.steps[i];
    const content = typeof st?.args?.content === 'string' ? st.args.content : '';
    const base = { i, target: st?.args?.path ?? null, planned: sha(Buffer.from(content, 'utf8')) };
    if (!e) return { ...base, state: 'skipped', readback: null, lines: [] };
    return { ...base, state: e.state, readback: e.readback ?? null, lines: e.lines ?? [], ...(e.reason ? { reason: e.reason } : {}), ...(e.detail ? { detail: e.detail } : {}) };
  });
  const turns = f.turns;
  const bytes = planSteps.reduce((n, st) => n + Buffer.byteLength(typeof st?.args?.content === 'string' ? st.args.content : '', 'utf8'), 0);
  return {
    v: 1,
    job: meta.job,
    slotAt: meta.slotAt,
    specHash: f.fired?.specHash ?? meta.specHash ?? null,
    planHash: f.plan?.hash ?? null,
    inputs: f.inputs ? { digests: f.inputs.digests ?? [], cut: f.inputs.cut ?? [], unreadable: f.inputs.unreadable ?? [], withheld: f.inputs.withheld ?? [] } : null,
    turns,
    steps,
    outcome: settled.kind,
    reason: f.reason,
    caps: { used: { turns, steps: planSteps.length, bytes, ran: f.ran }, limit: spec?.caps ?? null },
  };
}
