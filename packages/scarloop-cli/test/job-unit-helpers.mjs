// The executor (jobs.mjs createJobs) run IN PROCESS against a scripted `port`, so a guard can be reached with its
// neighbours out of the way. The real harness answers every call through the gate, the audit sink and the scheduler,
// and each of those masks the guard behind it (the mkdir claim masks the `live` set, the gateway's own read-back masks
// the C1 compare, precheck masks the P2 day cap). Here the port is a script:
//   signedChange / signedRefuse   append plain chain lines to a temp audit file (jobs.mjs reads the chain with chainFind and does not re-verify it)
//   fileCall                      the test decides what a write answers (VERIFIED, UNCERTAIN with OUTCOME_UNKNOWN, a foreign read-back, a refusal)
//   insideProject, fresh, now ... plain functions the test may replace Nothing here starts a harness, a planner or a
// model. A run starts from a plan.json that exists, unless `plan: null`.
import './temp-root.mjs';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical } from '../src/audit.mjs';
import { createJobs } from '../src/jobs.mjs';
import { MIN, T0, sha } from './need.mjs';
import { baseSpec, planText, readLines, slotDir } from './job-helpers.mjs';

export const SLOT_AT = T0 + 30 * MIN;
export const WORKSPACE = '11111111-1111-4111-8111-111111111111';

export function unitWorld(opts = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-unit-')));
  const project = join(root, 'proj');
  mkdirSync(join(project, 'notes'), { recursive: true });
  writeFileSync(join(project, 'notes', 'a.md'), 'Alpha note: ship the beta on Friday.\n');
  for (const [p, text] of Object.entries(opts.files ?? {})) { mkdirSync(join(project, p, '..'), { recursive: true }); writeFileSync(join(project, p), text); }
  const jobsDir = join(root, 'data', 'jobs');
  const audit = join(root, 'data', 'audit.jsonl');
  mkdirSync(jobsDir, { recursive: true });
  writeFileSync(audit, '');
  const id = randomUUID();
  const spec = baseSpec(project, opts.spec ?? {});
  const specHash = sha(canonical(spec));
  const specBytes = Buffer.from(canonical(spec) + '\n', 'utf8');
  mkdirSync(join(jobsDir, id), { recursive: true });
  writeFileSync(join(jobsDir, id, 'spec.json'), specBytes);
  const slotAt = opts.slotAt ?? SLOT_AT;
  const runDir = join(jobsDir, id, 'runs', slotDir(slotAt));
  mkdirSync(runDir, { recursive: true });
  const st = { clock: opts.now ?? slotAt + 1000, fresh: true, auditFailed: false, stopped: false, slept: 0 };
  const lines = [];
  const append = (rec) => { const line = JSON.stringify({ v: 1, workspaceId: WORKSPACE, at: st.clock, ...rec }); appendFileSync(audit, line + '\n'); lines.push(rec); return line; };
  const chain = () => readLines(audit);
  const pair = (tool, args, rule, readback, expected) => {
    const actionDigest = sha(canonical({ tool, args }));
    const base = { runId: randomUUID(), tool, ...rule, decision: 'allow', actionDigest };
    append({ ...base, state: 'PENDING', readbackDigest: null });
    const ok = readback === expected;
    const line = append({ ...base, state: ok ? 'VERIFIED' : 'UNCERTAIN', readbackDigest: ok ? readback : null });
    return { state: ok ? 'VERIFIED' : 'UNCERTAIN', readbackDigest: ok ? readback : null, auditDigest: sha(line) };
  };
  // the spec pair of the envelope (what `job create` signed) and the schedule entry the executor reads
  pair('local.job.spec', { job: id, specHash }, { ruleId: 'local.job', ruleVersion: 1 }, sha(specBytes), sha(specBytes));
  const entry = { id, kind: 'once', state: 'active', task: spec.task, zone: spec.schedule.zone, sessionId: null, project, nextAt: slotAt, job: { specHash }, ...(opts.entry ?? {}) };
  if (opts.plan !== null) {
    const steps = opts.plan ?? [['reports/brief.md', 'The brief.\n']];
    writeFileSync(join(runDir, 'plan.json'), Buffer.from(canonical(JSON.parse(planText(steps))) + '\n', 'utf8'));
  }
  if (opts.receipt) writeFileSync(join(runDir, 'receipt.json'), opts.receipt);

  const written = []; // every file.write the default fileCall performed
  const defaultFileCall = async (dir, tool, args, o = {}) => {
    const digest = (state) => sha(JSON.stringify({ tool, state, args, n: Math.random() }));
    const out = (state, extra = {}) => ({ state, tool, ruleId: 'x', reason: null, readbackDigest: null, lines: [{ digest: digest(state), tool, state }], ...extra });
    if (o.before) { const b = await o.before(); if (b?.refuse) return out('DENIED', { outcome: 'blocked', error: String(b.refuse), refused: String(b.refuse), reason: String(b.refuse) }); }
    if (tool === 'file.read') {
      try { return { ...out('READ'), outcome: 'success', value: { text: readFileSync(join(dir, args.path), 'utf8') } }; } catch { return { ...out('DENIED'), outcome: 'failure', error: 'no such file' }; }
    }
    if (o.onInvoke) await o.onInvoke();
    const denied = o.guard ? o.guard() : null;
    if (denied) return out('DENIED', { outcome: 'blocked', error: denied, reason: denied });
    const abs = join(dir, args.path);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, args.content);
    written.push(args.path);
    const rb = sha(Buffer.from(args.content, 'utf8'));
    return { ...out('VERIFIED', { readbackDigest: rb }), outcome: 'success', value: {}, lines: [{ digest: digest('PENDING'), tool, state: 'PENDING' }, { digest: digest('VERIFIED'), tool, state: 'VERIFIED' }] };
  };
  const calls = [];
  const port = {
    home: root, paths: { jobsDir, audit }, publicKey: null, workspaceId: WORKSPACE,
    signedChange: async (tool, args, rule, apply, readback, expected) => { await apply(); const exp = typeof expected === 'function' ? expected() : expected; return pair(tool, args, rule, await readback(), exp); },
    signedRefuse: async (tool, args, rule, reason) => ({ auditDigest: sha(append({ runId: randomUUID(), tool, ...rule, decision: 'deny', actionDigest: sha(canonical({ tool, args })), reason, state: 'DENIED', readbackDigest: null })) }),
    fileCall: async (dir, tool, args, o) => { calls.push({ tool, args }); return (opts.fileCall ?? defaultFileCall)(dir, tool, args, o ?? {}, defaultFileCall); },
    fresh: () => st.fresh, auditFailed: () => st.auditFailed, stateName: () => 'READY',
    keepAwake: { hold: () => () => {} }, sleepClock: { sleptMs: () => 0 }, now: () => st.clock,
    sleep: async (ms) => { st.clock += ms; st.slept += ms; },
    scanOutboundBody: opts.scan ?? (() => ({ ok: true })), print: (t) => { (opts.prints ??= []).push(t); },
    projectDirOf: (p) => p,
    insideProject: opts.insideProject ?? ((dir, rel) => { const abs = resolve(dir, rel); if (abs !== dir && !abs.startsWith(dir + sep)) throw new Error('outside the project'); return { abs, rel: abs.slice(dir.length + 1) }; }),
    onPath: () => null, acpAgents: () => ({}), env: () => ({}),
    schedules: { load: () => [entry] }, scheduler: { create: async () => ({ status: 200, body: {} }) },
    stopped: () => st.stopped, hooks: opts.hooks ?? null, plannerTimeoutMs: null, acpSpawn: null,
    ...(opts.port ?? {}),
  };
  const jobs = createJobs(port);
  const w = {
    id, spec, specHash, slotAt, runDir, project, root, jobsDir, audit, entry, st, port, jobs, calls, written, chain, append,
    journal: () => [...readLines(join(runDir, 'journal.jsonl')), ...readLines(join(runDir, 'journal.recovered.jsonl'))],
    kinds: () => w.journal().map((l) => l.k),
    receipt: () => (existsSync(join(runDir, 'receipt.json')) ? JSON.parse(readFileSync(join(runDir, 'receipt.json'), 'utf8')) : null),
    /** The executor's own run of this slot (what the scheduler's `start` does). */
    run: () => jobs.run({ id }, slotAt),
    /** `job list` as the harness answers GET /v1/jobs. */
    list: () => jobs.list(),
    /** Another run folder of this job (for the day count and the blocking checks): a journal written by hand. */
    otherRun: (slot, journalLines) => { const d = join(jobsDir, id, 'runs', slotDir(slot)); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'journal.jsonl'), journalLines.map((l) => JSON.stringify(l)).join('\n') + '\n'); return d; },
    lock: () => chmodSync(runDir, 0o500), unlock: () => chmodSync(runDir, 0o700),
  };
  return w;
}
export { planText };
