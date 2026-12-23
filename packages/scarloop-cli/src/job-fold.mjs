// The journal of one run is the ONLY state of that run, and FOLD reads it. Pure: no files, no clock, no harness. A run
// is `terminal` only when a `settle` line exists; every code path that writes `stop` settles next.

/** The closed list of reasons a run may stop, hold or end a step for. A name outside it is refused (validateLine). */
export const STOP_REASONS = Object.freeze([
  'STOPPED_BY_PERSON', 'ENTRY_CANCELLED', 'TURN_CAP', 'DAY_TURN_CAP', 'WALL_CAP', 'PLAN_INVALID', 'PLAN_FAILED', 'ACP_TOOL_USED', 'PLAN_UNPAIRED',
  'SIGN_IN_STALE', 'AUDIT_DOWN', 'SPEC_CHANGED', 'TARGET_EXISTS', 'TARGET_UNREADABLE', 'STEP_REFUSED', 'STEP_UNVERIFIED', 'HELD_IN_DOUBT', 'EXECUTOR_ERROR',
  'RESUME_WINDOW_PASSED', 'RECOVERY_CAP', 'RECEIPT_MISMATCH',
]);
export const JOURNAL_KINDS = Object.freeze(['fired', 'inputs', 'turn', 'plan', 'begin', 'end', 'hold', 'recover', 'interrupted', 'stop', 'settle', 'repaired']);
export const END_STATES = Object.freeze(['verified', 'adopted', 'failed', 'held']);
const CAPPED = ['TURN_CAP', 'DAY_TURN_CAP', 'WALL_CAP'];

/** Throws unless `line` is a journal line the executor may write: a known kind, and a stop, hold or end reason inside STOP_REASONS. */
export function validateLine(line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw new Error('a journal line is an object');
  if (!JOURNAL_KINDS.includes(line.k)) throw new Error('unknown journal line kind: ' + JSON.stringify(String(line.k).slice(0, 40)));
  if (line.k === 'stop' || line.k === 'hold') {
    if (typeof line.reason !== 'string' || !STOP_REASONS.includes(line.reason)) throw new Error(line.k + ' reason ' + JSON.stringify(String(line.reason).slice(0, 40)) + ' is not in STOP_REASONS');
  }
  if (line.k === 'end') {
    if (!END_STATES.includes(line.state)) throw new Error('end state ' + JSON.stringify(String(line.state).slice(0, 40)) + ' is not one of ' + END_STATES.join(', '));
    if (line.reason !== undefined && !STOP_REASONS.includes(line.reason)) throw new Error('end reason ' + JSON.stringify(String(line.reason).slice(0, 40)) + ' is not in STOP_REASONS');
  }
  return line;
}

const bad = (x) => Array.isArray(x) && x.length > 0;

/**
 * FOLD: a left-to-right pass over the lines of journal.jsonl, then those of journal.recovered.jsonl (which takes only `stop`
 * and `settle` for a quarantined or damaged run). A line that does not parse is given as {garbage}; one in the MIDDLE of
 * journal.jsonl quarantines the run (nothing after it is read from that file), a torn LAST line is ignored (the next append repairs it).
 * The first `end` per step wins, the first `stop` wins, a repeated `plan` is ignored, lines after `settle` are ignored.
 */
export function fold(primary, recovered = []) {
  let cut = primary.length;
  let quarantined = false;
  for (let i = 0; i < primary.length; i += 1) {
    if (primary[i] && primary[i].garbage !== undefined) {
      if (primary.slice(i + 1).some((l) => l && l.garbage === undefined)) { quarantined = true; cut = i; }
      else cut = i; // a torn tail
      break;
    }
  }
  const lines = [...primary.slice(0, cut), ...recovered.filter((l) => l && l.garbage === undefined)];
  let fired = null; let inputs = null; let plan = null; let stop = null; let settle = null; let turns = 0; let recovers = 0; let interrupted = 0;
  let lastT = null; let ran = 0; let count = 0;
  const holds = []; const steps = {}; const begins = {};
  for (const l of lines) {
    if (!l || typeof l !== 'object') continue;
    count += 1;
    if (typeof l.t === 'number') lastT = l.t;
    if (typeof l.ran === 'number') ran = l.ran;
    if (l.k === 'settle') { settle = l; break; }
    if (l.k === 'fired') fired ??= l;
    else if (l.k === 'inputs') inputs ??= l;
    else if (l.k === 'turn') turns += 1;
    else if (l.k === 'plan') plan ??= l;
    else if (l.k === 'begin') begins[l.i] ??= l;
    else if (l.k === 'end') { if (!(l.i in steps)) steps[l.i] = { state: l.state, reason: l.reason ?? null, readback: l.readback ?? null, lines: l.lines ?? [], detail: l.detail ?? null }; }
    else if (l.k === 'hold') holds.push(l);
    else if (l.k === 'recover') recovers += 1;
    else if (l.k === 'interrupted') interrupted += 1;
    else if (l.k === 'stop') stop ??= l;
  }
  const inDoubt = Object.keys(begins).map(Number).filter((i) => !(i in steps)).sort((a, b) => a - b);
  const heldStep = Object.values(steps).some((s) => s.state === 'held');
  const held = heldStep || holds.length > 0;
  const planned = plan && Number.isInteger(plan.steps) ? plan.steps : null;
  const allEnded = plan !== null && planned !== null && Object.keys(steps).length >= planned;
  let state;
  if (settle) state = 'terminal';
  else if (quarantined) state = 'quarantined';
  else if (stop) state = 'settling';
  else if (held) state = 'held';
  else if (allEnded) state = 'settling';
  else if (plan) state = 'executing';
  else if (count === 0) state = 'claimed';
  else state = turns > 0 || inputs ? 'planning' : 'fired';
  const reason = stop?.reason ?? null;
  const inputsBad = inputs !== null && (bad(inputs.unreadable) || bad(inputs.cut) || bad(inputs.withheld));
  let kind = null;
  if (settle) {
    if (reason) {
      if (reason === 'STOPPED_BY_PERSON' && (held || quarantined || stop.orphaned === true)) kind = 'abandoned';
      else if (reason === 'STOPPED_BY_PERSON' || reason === 'ENTRY_CANCELLED') kind = 'stopped';
      else if (CAPPED.includes(reason)) kind = 'capped';
      else kind = 'failed';
    } else if (Object.values(steps).some((s) => s.state === 'failed')) kind = 'failed';
    else if (held) kind = 'abandoned';
    else if (inputsBad) kind = 'done_partial';
    else if (planned === 0) kind = 'done_nothing';
    else kind = 'done';
  }
  return { state, kind, reason, stop, plan, fired, inputs, steps, begins, turns, recovers, interrupted, held, holds, inDoubt, settled: settle !== null, settle, quarantined, lastT, ran, count };
}
