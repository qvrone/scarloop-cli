// 4 / D8: the worker thread that runs one model-written Datalog check over one answer's facts, so the work never runs
// on the harness's event loop. Started by runDatalogCheck (facts-out.mjs), which owns the wall limit and terminates
// this worker when it is passed. Messages: -> {type:'ready'} once the engine loaded, or {type:'missing', reason}; <-
// one job {program, schema, observed, goal}; -> {type:'result', status, ...} where status is 'proven', 'not_proven',
// 'limit', 'refused' or 'fault'. The engine's own limits (DATALOG_LIMITS) apply; nothing here sets `measureMillis`
// (test-only by the engine's own rule).
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

// Names kept for what Scarloop observes. Those in the per-call schema are refused by checkProgram itself (S6); this
// also refuses a name with one of these prefixes that this answer happens not to have (e.g. a family it does not use).
const RESERVED = /^(sol_|fact_|solver_)/;

async function load() {
  const url = new URL(workerData?.bundle);
  try {
    const m = await import(url.href);
    if (!m.datalog || typeof m.datalog.checkProgram !== 'function') return { reason: 'the built bundle has no Datalog engine (rebuild with npm run build), so the check did not run' };
    return { datalog: m.datalog };
  } catch (err) {
    // The bundle itself is not there (not built): the same reason as before, without reading the file system.
    const missing = err?.code === 'ERR_MODULE_NOT_FOUND' && (err?.url === url.href || String(err?.message ?? '').includes(fileURLToPath(url)));
    if (missing) return { reason: 'the Datalog engine is not built (dist/front-chain.mjs is missing; run npm run build), so the check did not run' };
    return { reason: `the Datalog engine could not be loaded (${String(err?.message ?? err).slice(0, 200)}), so the check did not run` };
  }
}

function run(datalog, { program, schema, observed, goal }) {
  let checked;
  try {
    checked = datalog.checkProgram(datalog.parseProgram(program), schema, {}, { [goal]: 0 });
  } catch (err) {
    return { type: 'result', status: 'refused', reason: String(err?.message ?? err) };
  }
  for (const name of checked.defined.keys()) {
    if (RESERVED.test(name)) {
      return { type: 'result', status: 'refused', reason: `"${name}" uses a name kept for facts Scarloop observes (sol_, fact_, solver_); a program cannot define it` };
    }
  }
  const ctx = { observed, host: {} };
  try {
    const v = datalog.proveGoal(checked, ctx, goal, { proof: true });
    if (v.status === 'unknown') return { type: 'result', status: 'limit', reason: v.because.join('; ') };
    if (v.status === 'not_proven') return { type: 'result', status: 'not_proven', because: v.because };
    if (v.proof) {
      // Re-check the proof tree without trusting how it was built.
      const pc = datalog.checkProof(checked, ctx, v.proof);
      if (!pc.ok) {
        const limit = /hit a limit/.test(pc.reason ?? '');
        return { type: 'result', status: limit ? 'limit' : 'fault', reason: `the proof did not re-check: ${pc.reason}` };
      }
    }
    return { type: 'result', status: 'proven', because: v.because, words: v.proofWords ?? [], tree: v.proof ?? null, omitted: v.proofOmitted ?? null };
  } catch (err) {
    return { type: 'result', status: 'fault', reason: String(err?.message ?? err) };
  }
}

const loaded = await load();
if (!loaded.datalog) {
  parentPort.postMessage({ type: 'missing', reason: loaded.reason });
} else {
  parentPort.on('message', (job) => parentPort.postMessage(run(loaded.datalog, job)));
  parentPort.postMessage({ type: 'ready' });
}
