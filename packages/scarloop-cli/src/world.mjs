// Mismatch learning after WorldEvolver (arXiv 2606.30639). Before each file.write, file.edit or shell.run the agent
// states what it expects, as an `expect` argument of the call (so the prediction is part of the step's signed action
// digest). After the step, CODE compares the prediction with what was observed:
//
//   - every predicted step is expected to land: VERIFIED in the signed record (a write read back, a command whose
//     exit was observed). Anything else is a `state` mismatch and no other field is compared;
//   - file.write `created`  vs the tool's own observation (the file did not exist before);
//   - shell.run `exitCode`  vs the runner's exit code;
//   - shell.run `changes`   vs the runner's files_changed (created + modified + deleted), compared as a set.
//
// The observed side comes only from the harness: the audit line's state and the tool handler's result, never from
// what the model says happened. Mismatches of CONFIDENT predictions (confidence >= MIN_CONFIDENCE) count as trouble
// for /refine (refine.mjs), so a lesson can be proposed from them and is kept only through /refine's own checks.
// Selective foresight: only confident predictions are ever shown back to the agent (foresightLines); a
// low-confidence one is recorded and counted in /world, but the agent never reads it.
import { isAbsolute, relative, sep } from 'node:path';

export const MIN_CONFIDENCE = 0.6;
export const PREDICTED_TOOLS = Object.freeze(['file.write', 'file.edit', 'shell.run']);
export const MAX_FORESIGHT = 6;
const MAX_CHANGES = 50;
const LABEL_CHARS = 80;
const clean = (v, n = LABEL_CHARS) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, n);

/** The prediction of a call, or null when it has none or it is not a usable prediction (then it counts as unpredicted). */
export function predictionOf(args) {
  const e = args && typeof args === 'object' ? args.expect : undefined;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const c = e.confidence;
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1) return null;
  const p = { confidence: c };
  if (typeof e.created === 'boolean') p.created = e.created;
  if (Number.isInteger(e.exitCode)) p.exitCode = e.exitCode;
  if (Array.isArray(e.changes) && e.changes.length <= MAX_CHANGES && e.changes.every((x) => typeof x === 'string')) p.changes = e.changes;
  return p;
}

const norm = (p, root) => {
  let r = String(p);
  if (root && isAbsolute(r)) r = relative(root, r);
  r = r.split(sep).join('/').replace(/^\.\//, '');
  return r;
};

/** What a shell.run changed, as sorted project-relative paths. */
export function changedOf(filesChanged, root) {
  const f = filesChanged && typeof filesChanged === 'object' ? filesChanged : {};
  const all = [...(f.created ?? []), ...(f.modified ?? []), ...(f.deleted ?? [])].map((p) => norm(p, root));
  return [...new Set(all)].sort();
}

/** A short label for the step (path or command line), for /world and foresight. */
export function labelOf(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'shell.run') return clean([a.command, ...(Array.isArray(a.args) ? a.args : [])].join(' '));
  return clean(a.path);
}

/**
 * Compare one step. observed = {state, value} where state is the signed record's state for the call and value the
 * tool's own result (only on success). Returns {tool, label, state, predicted, confidence, confident, matched, mismatches}.
 */
export function compareStep(tool, args, observed, root) {
  const p = predictionOf(args);
  const base = { tool, label: labelOf(tool, args), state: observed.state };
  if (!p) return { ...base, predicted: false, confidence: null, confident: false, matched: null, mismatches: [] };
  const mismatches = [];
  const v = observed.value && typeof observed.value === 'object' ? observed.value : {};
  if (observed.state !== 'VERIFIED') {
    mismatches.push({ field: 'state', expected: 'VERIFIED', observed: observed.state });
  } else {
    if (tool === 'file.write' && 'created' in p && p.created !== Boolean(v.created)) mismatches.push({ field: 'created', expected: p.created, observed: Boolean(v.created) });
    if (tool === 'shell.run' && 'exitCode' in p && p.exitCode !== v.exitCode) mismatches.push({ field: 'exitCode', expected: p.exitCode, observed: v.exitCode ?? null });
    if (tool === 'shell.run' && 'changes' in p) {
      const want = [...new Set(p.changes.map((x) => norm(x, root)))].sort();
      const got = changedOf(v.filesChanged, root);
      if (want.join('\n') !== got.join('\n')) mismatches.push({ field: 'changes', expected: want.slice(0, 10), observed: got.slice(0, 10) });
    }
  }
  const confident = p.confidence >= MIN_CONFIDENCE;
  return { ...base, predicted: true, confidence: p.confidence, confident, matched: mismatches.length === 0, mismatches };
}

/**
 * The world record of one run. toolResults: the agent's own invocation results (toolName, args, outcome, callId,
 * value); stateOf(callId) -> the signed record's state for that call, or null. A call refused before its audited
 * section has no callId: it is DENIED.
 */
export function worldOfRun(toolResults, stateOf, root) {
  const steps = [];
  for (const r of toolResults ?? []) {
    if (!PREDICTED_TOOLS.includes(r?.toolName)) continue;
    const state = (r.callId ? stateOf(r.callId) : null) ?? (r.outcome === 'success' ? 'UNCERTAIN' : 'DENIED');
    steps.push(compareStep(r.toolName, r.args, { state, value: r.outcome === 'success' ? r.value : null }, root));
  }
  return summarize(steps);
}

export function summarize(steps) {
  const predicted = steps.filter((s) => s.predicted);
  const confident = predicted.filter((s) => s.confident);
  return {
    steps,
    predicted: predicted.length,
    confident: confident.length,
    matched: confident.filter((s) => s.matched).length,
    lowConfidence: predicted.length - confident.length,
    unpredicted: steps.length - predicted.length,
  };
}

/** Confident predictions that were wrong about a step that otherwise landed (a refused step is trouble already). */
export function surprises(world) {
  return (world?.steps ?? []).filter((s) => s.confident && s.matched === false && s.state === 'VERIFIED').length;
}
/** How many confident predictions a run made: a replay may not "improve" by predicting less or less confidently. */
export function confidentPredictions(world) {
  return (world?.steps ?? []).filter((s) => s.confident).length;
}

const show = (v) => (Array.isArray(v) ? (v.length ? v.map((x) => clean(x, 60)).join(', ') : 'nothing') : clean(v, 40));
export function mismatchText(m) {
  return `${m.field}: expected ${show(m.expected)}, observed ${show(m.observed)}`;
}

/**
 * Selective foresight: what earlier steps in this session showed, from the harness's own record, CONFIDENT
 * predictions only (wrong ones first). A low-confidence prediction is never shown to the agent.
 */
export function foresightLines(worlds) {
  const steps = worlds.flatMap((w) => w?.steps ?? []).filter((s) => s.predicted && s.confident === true && s.confidence >= MIN_CONFIDENCE);
  const wrong = steps.filter((s) => s.matched === false);
  const right = steps.filter((s) => s.matched === true);
  return [...wrong, ...right].slice(0, MAX_FORESIGHT).map((s) => s.matched
    ? `${s.tool} ${s.label}: went as you expected (confidence ${s.confidence})`
    : `${s.tool} ${s.label}: you expected otherwise (confidence ${s.confidence}); ${s.mismatches.map(mismatchText).join('; ')}`);
}

/** /world: prediction accuracy over the session's turns (each turn carries its run's world summary). */
export function worldReport(turns) {
  let predicted = 0, confident = 0, matched = 0, low = 0, unpredicted = 0;
  const wrong = [];
  turns.forEach((t, n) => {
    const w = t.world;
    if (!w) return;
    predicted += w.predicted ?? 0; confident += w.confident ?? 0; matched += w.matched ?? 0; low += w.lowConfidence ?? 0; unpredicted += w.unpredicted ?? 0;
    for (const s of w.steps ?? []) if (s.confident && s.matched === false) wrong.push({ task: n + 1, s });
  });
  return { predicted, confident, matched, lowConfidence: low, unpredicted, accuracy: confident ? matched / confident : null, wrong };
}
