// §6.4: routing an assigned issue on the person's own harness, after the claim, in the prepared job folder. The one
// routing turn is the model-only writer of `scarloop steps` (D5: tools removed, pinned system text, the issue quoted as
// data) on the person's own Claude (acp:claude). No other provider is ever built: a pin whose agent is not claude, or
// a provider that is not ACP, routes plain with the reason. steps.mjs is imported when a run is routed, not when the
// harness starts (steps.mjs -> steps-runner.mjs -> harness.mjs is a cycle). §8.2: a step or job route also carries a
// run handle (makeRunHandle) that carries the procedure out on the assigned job.
import { randomBytes } from 'node:crypto';
import { harnessRequest, harnessStream } from './harness-client.mjs';
import { learnedBlock, proofOfRun } from './assigned-proof.mjs';
import { readHostFacts } from './steps-host.mjs';
import { folderPort, scratchDbReady } from './route-folder.mjs';
import { providerFactWriter } from './steps-writer.mjs';
import { makeModelProvider } from './providers.mjs';
import { settingsStore } from './compact.mjs';
import { issueData, plainRoute } from './assigned-work.mjs';

/** A plain reason with every model-written part cut out (the re-pick refusal and the writer failure can quote the reply). */
function codeOnlyPlainReason(reason) {
  let s = String(reason ?? '');
  const at = s.indexOf(' (the re-pick was refused');
  if (at >= 0) s = s.slice(0, at) + ' (the re-pick was unreadable)';
  return s;
}

/** A routeTask Route -> the signed shape { route, kind, reason, calls } (procedure in the outcome must equal kind). */
export function signedRoute(r, jobKind = null) {
  switch (r.route) {
    case 'step':
      return { route: 'step', kind: r.proc, reason: null, calls: r.calls };
    case 'job':
      return { route: 'job', kind: jobKind, reason: jobKind ? null : 'no job procedure applies to these facts', calls: r.calls };
    case 'project':
      return { route: 'project', kind: null, reason: 'a whole project to build: it runs as one plain step', calls: r.calls };
    case 'ask':
      return plainRoute(`no procedure fit: ${r.ask.text} (an assigned run cannot ask you mid-way, so it runs plain)`, r.calls);
    case 'plain':
      return plainRoute(codeOnlyPlainReason(r.reason), r.calls);
    default:
      // never the refusals: they quote the routing model's reply, which can echo the untrusted issue
      return {
        route: 'invalid',
        kind: null,
        reason: 'the routing reply was unreadable (the strict parse refused it)',
        calls: r.calls ?? 0,
      };
  }
}

/**
 * §8.2 item 3: carries the routed procedure out on the assigned job its owner (assigned-work) opened in mode
 * 'assigned' on the pinned model: each step is one prompt on that job. Returns { text, stop, proof }. `stepJob` is
 * the test seam (as makeJobExecutor's deps.stepJob). steps-runner.mjs is imported lazily (steps-runner.mjs ->
 * harness.mjs is a cycle).
 */
export function makeRunHandle({ sr, runDeps, steps, folder, hold, runId, stepJob = null, allowedSteps = null }) {
  let stopSocket = null; // remembered by cancel(): a stop that came before a prompt's `run` event still reaches it
  let silent = false;
  return {
    runId,
    async go({ jobId, socketPath, learned = [] }) {
      const { makeJobExecutor, runDirOf, weightedTokens, STEP_RUN_TIMEOUT_MS, JOB_OPEN_TIMEOUT_MS } = await import('./steps-runner.mjs');
      const base = stepJob ?? ((op, body, onEvent) => (op === 'prompt'
        ? harnessStream(socketPath, '/v1/acp-jobs', { op, ...body }, onEvent ?? (() => {}), STEP_RUN_TIMEOUT_MS)
        : harnessRequest(socketPath, 'POST', '/v1/acp-jobs', { op, ...body }, JOB_OPEN_TIMEOUT_MS)));
      const sendCancel = (cancelToken) => {
        harnessRequest(stopSocket ?? socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken }, 5000).catch(() => {});
      };
      // Both the seam and the socket branch are wrapped: (a late `run` event of a stopped run is cancelled at once)
      // and (a silent agent's answer is remembered, so the outcome keeps its usage-limit note).
      const call = (op, body, onEvent) => {
        if (op !== 'prompt') return base(op, body, onEvent);
        const wrapped = (ev) => {
          if (ev?.type === 'run' && hold.cancelled && typeof ev.cancelToken === 'string') sendCancel(ev.cancelToken);
          onEvent?.(ev);
        };
        return Promise.resolve(base(op, body, wrapped)).then((res) => {
          if (res?.body?.code === 'ACP_SILENT') silent = true;
          return res;
        });
      };
      // §8.3 item 4: the brief's learned ways (rendered by code, words only) reach every step prompt through
      // withKnows. S3 review: only ways made of the routed procedure's own steps are shown (no steps known: none).
      const jdeps = { ...runDeps, stepJob: call, assignedLearned: learnedBlock(learned, allowedSteps) };
      sr.ctx.deps = jdeps;
      const lines = [];
      const emit = (t) => { lines.push(String(t)); };
      // : the executor is the job assigned-work opened (never a new open)
      sr.ctx.jobExec = makeJobExecutor({ deps: jdeps, folder, steps, cfg: null, s: sr.s, emit, hold, job: { id: jobId, error: null } });
      await sr.go(emit);
      const stop = sr.result ?? { kind: 'error', why: 'the run reported no stop' };
      return { text: lines.join('').trim(), stop, proof: proofOfRun(runDirOf(jdeps, runId), stop, { weigh: weightedTokens }), silent };
    },
    cancel(socketPath) {
      hold.cancelled = true;
      stopSocket = socketPath;
      if (hold.token) harnessRequest(socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: hold.token }, 5000).catch(() => {});
    },
  };
}

/** The `route` option of createAssignedWork: async ({ words, folder, brief, signal }) => signed route. */
export function makeAssignedRoute(deps) {
  return async ({ words, folder, brief, signal }) => {
    if (brief.agent !== 'claude') {
      return plainRoute(`no procedure fit: routing runs on your own Claude, and this issue is pinned to ${brief.agent}`);
    }
    const { loadShippedStepsKnowledge } = await import('./steps.mjs');
    const { steps, knowledge } = await loadShippedStepsKnowledge(deps);
    const host = readHostFacts(folder, {
      scratch: () => scratchDbReady({ env: deps.env ?? process.env, scarloopHome: deps.scarloopHome ?? null, sandboxBinary: deps.sandboxBinary }),
    });
    let writer;
    if (deps.assignedRouteWriter) writer = await deps.assignedRouteWriter(steps, knowledge);
    else {
      // makeModelProvider throwing (the adapter is missing) is caught by assigned-work and becomes a plain route.
      // deps.assignedRouteProvider: the test seam that proves a provider that is not ACP is never used (never Scarloop's own model)
      const provider = await (deps.assignedRouteProvider ?? makeModelProvider)({
        runtime: await (deps.loadRuntime ?? (() => import('../dist/runtime.mjs')))(),
        keys: null,
        settings: settingsStore(deps.scarloopHome).load(),
        model: 'acp:claude',
        env: deps.env ?? process.env,
      });
      if (provider?.name !== 'acp') return plainRoute('no procedure fit: routing needs your own Claude over ACP');
      writer = providerFactWriter({ provider, steps, knowledge, signal });
    }
    const r = await steps.routeTask(words, knowledge, { writer, folder: folderPort(folder, host) });
    if (r.route !== 'step' && r.route !== 'job') return signedRoute(r, null);
    // §8.2 item 2: a step or job route carries a run handle beside (never inside) the signed route.
    const { StepsRun } = await import('./steps.mjs');
    const { styler } = await import('./ui.mjs');
    const runId = 'steps-' + new Date(deps.now ? deps.now() : Date.now()).toISOString().replace(/[-:]/g, '').slice(0, 15) + '-' + randomBytes(2).toString('hex');
    // The run's words are the fenced issue (D1b), never the raw title and body
    const runWords = issueData(brief);
    const session = await steps.StepsSession.open(knowledge, host, r.model, { runId, words: runWords, calls: r.calls });
    let jobKind = null;
    let extra = 0; // live run 1: the extra routing turns that state the plan's yes/no facts (counted in the signed calls)
    if (r.route === 'job') {
      let input = session.runInput();
      const maxCalls = steps.ROUTE_MAX_CALLS ?? 3;
      const firstClass = r.model?.facts?.task_class ?? null;
      const openYesNo = () => {
        const qs = !input?.ready && typeof session.questions === 'function' ? session.questions() : [];
        return Array.isArray(qs) && qs.length > 0 && qs.every((q) => q.free === false) ? qs : [];
      };
      // A plan waiting ONLY on yes/no facts: in steps mode the person answers them; here nobody can, so the routing model is asked,
      // on the same writer, to state exactly those keys (the plan asks them one at a time: answering one can open the next, so the
      // reply's facts answer every question that opens while they cover it). At most ROUTE_MAX_CALLS routing turns in all.
      // Only keys the plan itself asked are ever taken from a reply; every other fact of it is ignored.
      for (let qs = openYesNo(); qs.length > 0 && r.calls + extra < maxCalls; qs = openYesNo()) {
        extra += 1;
        let raw = null;
        try {
          raw = await writer.write({
            words,
            vocabulary: steps.requestVocabulary(steps.stepsVocabulary(knowledge)),
            repair: ['the plan needs these yes/no facts before it can run: ' + qs.map((q) => q.key + ' (' + q.text + ')').join('; ') + '. Keep the same class; put a key in "lacks" only when the issue makes clear it is not so; otherwise put it in "has" (when the issue does not settle a key, "has" is the cautious answer: it keeps the extra checks).'],
          });
        } catch {
          break; // a writer throw leaves the plan as it was
        }
        const p = steps.parseStepsReply(raw, knowledge);
        if (!(p?.ok === true && p.path === 'job' && p.facts?.task_class === firstClass)) break;
        const has = Array.isArray(p.facts.has) ? p.facts.has : [];
        const lacks = Array.isArray(p.facts.lacks) ? p.facts.lacks : [];
        let progressed = false;
        for (let open = openYesNo(), guard = 0; open.length > 0 && guard < 32; open = openYesNo(), guard += 1) {
          let moved = false;
          for (const q of open) {
            if (has.includes(q.key)) { await session.answer(q.key, true); moved = true; }
            else if (lacks.includes(q.key)) { await session.answer(q.key, false); moved = true; }
            input = session.runInput();
          }
          if (!moved) break;
          progressed = true;
        }
        input = session.runInput();
        if (!progressed) break; // a reply that answers nothing is not asked again
      }
      if (!input?.ready) return plainRoute(`no procedure fit: the plan is not ready (${input?.verdict ?? 'no plan'}): an assigned run cannot ask you mid-way`, r.calls + extra);
      // The kind is derived from the plan's own input (the folder's host facts merged), as the run will derive it.
      const d = await steps.deriveProcedure(knowledge.proc, input.base);
      jobKind = d.chosen?.[0] ?? null;
    }
    const signed = signedRoute({ ...r, calls: r.calls + extra }, jobKind);
    if (signed.route === 'job' && !signed.kind) return signed;
    const runDeps = { ...deps, env: { ...(deps.env ?? process.env), SCARLOOP_STEPS_RUN: 'on', SCARLOOP_STEPS_MEMORY: 'off' } };
    const hold = { token: null, cancelled: false };
    const sr = new StepsRun(session, styler(false), { deps: runDeps, steps, knowledge, runId, folder, hold, trialKinds: [], trialNotes: [], words: runWords, givenSlots: {}, onlySteps: [], route: r });
    // The routed procedure's own step names (its phase_of rows), so a learned way can only name those steps. A job
    // route reads knowledge.proc; a step route reads the step knowledge set the run uses (as goStep does).
    const phaseSteps = (set, kind) => {
      const k = Array.isArray(set?.kinds) ? set.kinds.find((x) => x.kind === kind) : null;
      return Array.isArray(k?.facts) ? k.facts.filter((f) => f.rel === 'phase_of').map((f) => String(f.args[0])) : [];
    };
    const allowedSteps = r.route === 'job'
      ? phaseSteps(knowledge.proc, jobKind)
      : phaseSteps(knowledge.step ?? await steps.loadShippedStepProcedures(), r.proc);
    return { ...signed, run: makeRunHandle({ sr, runDeps, steps, folder, hold, runId, stepJob: deps.stepJob ?? null, allowedSteps }) };
  };
}
