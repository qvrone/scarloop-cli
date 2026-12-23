// Plan Part B1, lessons part: a run that ends failed, refused or unconfirmed teaches a LESSON by itself, the way
// `/refine` does when a person types it. Nothing here is new judging: the lesson is made, checked, replayed and kept
// by refine.mjs's own `refine()` (the form or the shape and safety list, the evidence check, TWO replays in throw-away
// copies, kept only if BOTH went better, scored by runtime/improve.ts), stored in the same lessons.json and recorded
// in the same improve.jsonl. This file only decides WHEN:
//
//   1. note(): called once at the end of every agent run, inside the run. It is synchronous and cheap: it looks at
//                the run's own record (its end state and steps), and at most puts it in a small in-memory queue.
//                It never calls the model, never replays and never waits. The person's reply is not held back.
//   2. drain: a background step, started only after the harness has been quiet for `quietMs` (no run noted and
//                nothing in the serialized chain). Each model step (the proposal, each replay) first waits until
//                nothing else is running, then goes through the same serialized chain as every run.
//
// Budget: one failed run gives at most ONE lesson (the reply is one filled-in form, lesson-form.mjs), so at most 1
// proposal call + 2 replay runs. A per-day cap counts lesson attempts (default LEARN_FAILURES_PER_DAY, counted per UTC
// day in <scarloop home>/failure-learning.json). A run made by a replay or by practice (it carries its own lessons)
// never queues itself, and nothing is noted while a replay of ours runs, so the learner can never learn from its own
// replays.
//
// Off switch, read on every run: deps.learnFailures beats SCARLOOP_LEARN_FAILURES beats the saved setting
// `learnFailures` in settings.json; unset is OFF.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { refine as refineDefault, trouble } from './refine.mjs';
import { roomForAutoLesson } from './lesson-scope.mjs';
import { formCases, reasonCode } from './lesson-form.mjs';

/** Lesson attempts per UTC day by default: at most 3 proposal calls and 6 replay runs a day. */
export const LEARN_FAILURES_PER_DAY = 3;
export const MAX_LEARN_FAILURES_PER_DAY = 50;
/** How long the harness must be quiet (no run) before the background step starts. */
export const LEARN_QUIET_MS = 30_000;
/** How often a waiting step looks again whether the harness is free. */
export const LEARN_POLL_MS = 1_000;
/** Failed runs waiting at most; a newer one past this is dropped (the queue lives in memory only). */
export const MAX_LEARN_QUEUE = 5;
export const MAX_RECENT = 20;
/** The end states that count as failed, refused or unconfirmed (harness.mjs runState). CANCELLED is the person's own stop. */
export const FAILED_STATES = Object.freeze(['UNCERTAIN', 'REFUSED', 'INCOMPLETE', 'STOPPED', 'FAILED']);
export const LESSON_ORIGIN = 'failure';

/** on|off, read on every call: deps beats the environment beats the saved setting; unset is OFF. */
export function learnFailuresSwitch({ deps = {}, env = {}, settings = {} } = {}) {
  if (deps.learnFailures === 'on' || deps.learnFailures === 'off') return deps.learnFailures;
  const e = env.SCARLOOP_LEARN_FAILURES;
  if (e === 'on' || e === 'off') return e;
  return settings?.learnFailures === 'on' ? 'on' : 'off';
}

/** The per-day cap: deps beats SCARLOOP_LEARN_FAILURES_PER_DAY (a whole number 0..50) beats the default. */
export function learnFailuresPerDay({ deps = {}, env = {} } = {}) {
  const ok = (n) => Number.isInteger(n) && n >= 0 && n <= MAX_LEARN_FAILURES_PER_DAY;
  if (ok(deps.learnFailuresPerDay)) return deps.learnFailuresPerDay;
  const raw = env.SCARLOOP_LEARN_FAILURES_PER_DAY;
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return ok(n) ? n : LEARN_FAILURES_PER_DAY;
}

/** Only a known, code-made error code of a step's reason is kept (lesson-form.mjs), never the text after it. */
export { reasonCode } from './lesson-form.mjs';
const RULE_ID = /^[A-Za-z0-9_.:-]{1,80}$/;

/**
 * Review of #298 (major 1): a step that failed because of the harness or this computer, not the agent: no sandbox
 * runner, the runner did not start or answer, a provider or transport fault, a protection that cannot be enforced here. A lesson cannot fix these.
 */
export const HARNESS_FAULT = /(no sandbox runner|sandbox runner (failed|did not|printed|result)|the sandbox did not run it|sandbox_unavailable|SANDBOX_LEASE_LOST|spawn\b.*\bE(NOENT|ACCES|AGAIN)|PROVIDER_UNAVAILABLE|TRANSPORT_FAILED|ECONN(REFUSED|RESET)|ENOTFOUND|ENOSPC|cannot be enforced on (linux|this computer)|AuditUnavailable|AUDIT_UNAVAILABLE)/i;
/** A tool of the harness that ran out of time. Not for shell.run: a command left running for ever is the agent's own mistake. */
const TIMED_OUT = /time[d-]?[ -]?out|did not answer/i;
/** Did this step fail because of the harness or this computer? */
export const harnessFaultStep = (c) => HARNESS_FAULT.test(String(c?.reason ?? '')) || (c?.tool !== 'shell.run' && TIMED_OUT.test(String(c?.reason ?? '')));
/**
 * Review of #298 (major 4): tools whose steps reach outside the project folder (an MCP server, an executable skill, the
 * person's notes and memory). A run that used one is never replayed in the background, so no outward action is ever
 * repeated with nobody asking; and a background replay is offered none of them (harness.mjs, `localOnly`).
 */
export function outwardTool(name) {
  return typeof name === 'string' && /^(mcp__|skill__|note\.write$|memory\.append$)/.test(name);
}

/** The turn refine() reads, built from the run's own body (the same fields the harness keeps in recentRuns). */
export function turnOfRun(task, body) {
  const toolCalls = (Array.isArray(body?.toolCalls) ? body.toolCalls : []).map((c) => {
    const reason = reasonCode(c?.reason);
    const rule = typeof c?.ruleId === 'string' && RULE_ID.test(c.ruleId) ? c.ruleId : null;
    return { tool: c?.tool, state: c?.state, ...(reason ? { reason } : {}), ...(rule ? { rule } : {}) };
  });
  return { task: String(task ?? '').slice(0, 2000), runId: body?.runId ?? null, state: body?.state ?? null, toolCalls, steps: toolCalls,
    readCheck: body?.readCheck ?? null, world: worldFacts(body?.world) };
}
/** Round 3 (blocker): the world record without its labels, file names, command lines and values: only what code made. */
function worldFacts(world) {
  if (!world || !Array.isArray(world.steps)) return null;
  return { steps: world.steps.map((w) => ({ tool: w?.tool, state: w?.state, predicted: w?.predicted === true, confident: w?.confident === true, matched: w?.matched ?? null, mismatches: (Array.isArray(w?.mismatches) ? w.mismatches : []).map((m) => ({ field: m?.field })) })) };
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10); // an epoch instant formatted in UTC, explicitly

export function failureLearningState(scarloopHome) {
  const file = join(scarloopHome, 'failure-learning.json');
  const load = () => {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      return { day: typeof v.day === 'string' ? v.day : null, attempts: Number.isInteger(v.attempts) && v.attempts >= 0 ? v.attempts : 0, recent: Array.isArray(v.recent) ? v.recent.slice(-MAX_RECENT) : [] };
    } catch { return { day: null, attempts: 0, recent: [] }; }
  };
  const save = (v) => {
    mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ v: 1, day: v.day, attempts: v.attempts, recent: v.recent.slice(-MAX_RECENT) }, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
  return {
    file, load,
    /** Attempts used on the UTC day of `ms` (0 on a new day). */
    used(ms) { const v = load(); return v.day === utcDay(ms) ? v.attempts : 0; },
    /** Counts one attempt BEFORE any model call is spent; returns the count read back. */
    spend(ms) { const v = load(); const day = utcDay(ms); const attempts = (v.day === day ? v.attempts : 0) + 1; save({ ...v, day, attempts }); return this.used(ms); },
    addRecent(entry) { const v = load(); v.recent.push(entry); save(v); },
  };
}

/**
 * deps: scarloopHome; homeDir (where replay copies go, as /refine); store (lessonStore); propose(prompt) -> text;
 * replay(task, lessonTexts, copy) -> run body; record(verdicts, extra) (improve.jsonl); busy() -> bool (anything in the
 * serialized chain); serialize(fn) -> Promise (the harness's chain); switchNow() -> 'on'|'off'; perDay() -> n;
 * quietMs, pollMs, now, setTimer, clearTimer, refine (refine.mjs's, a seam for tests only).
 */
export function createFailureLearner(d) {
  const quietMs = Number.isFinite(d.quietMs) ? d.quietMs : LEARN_QUIET_MS;
  const pollMs = Number.isFinite(d.pollMs) ? d.pollMs : LEARN_POLL_MS;
  const now = d.now ?? Date.now;
  const setTimer = d.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = d.clearTimer ?? clearTimeout;
  const runRefine = d.refine ?? refineDefault;
  const state = failureLearningState(d.scarloopHome);
  const queue = [];
  let timer = null;
  let draining = null;
  let replaying = 0;
  let stopped = false;
  // Swarm decision 20: the step being learned has its own abort; shutdown and undo cancel it (the person's command wins).
  let current = null;
  let inChain = 0;
  const counts = { proposals: 0, replays: 0 };

  const arm = (ms = quietMs) => {
    if (stopped) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => { timer = null; drain().catch(() => {}); }, ms); // review of #298 (major 2): never an unhandled rejection
  };
  // Waits until nothing else is in the serialized chain (a person's run always goes first).
  const idle = () => new Promise((resolve, reject) => {
    const look = () => {
      if (stopped) return reject(new Error('the harness is stopping'));
      if (current?.signal.aborted) return reject(new Error(String(current.signal.reason ?? 'cancelled')));
      if (!d.busy?.()) return resolve();
      setTimer(look, pollMs);
    };
    look();
  });

  async function learnOne(item) {
    const ctl = new AbortController();
    current = ctl;
    try { return await learnWith(item, ctl); } finally { if (current === ctl) current = null; }
  }

  async function learnWith(item, ctl) {
    const out = await runRefine({
      turns: [item.turn], store: d.store, project: item.project, home: d.homeDir, origin: LESSON_ORIGIN,
      // Review of #298 (minor): the replay copy is made only once the harness is free, never while a run writes the project.
      ready: () => idle(),
      propose: async (prompt) => { await idle(); counts.proposals += 1; return d.propose(prompt); },
      replay: async (task, lessonTexts, copy) => {
        await idle();
        counts.replays += 1;
        replaying += 1;
        inChain += 1;
        try {
          return await d.serialize(() => {
            if (ctl.signal.aborted) throw new Error(String(ctl.signal.reason ?? 'cancelled'));
            return d.replay(task, lessonTexts, copy, ctl.signal);
          });
        } finally { replaying -= 1; inChain -= 1; }
      },
    });
    try { d.record?.(out?.verdicts, { origin: LESSON_ORIGIN, runId: item.turn.runId }); } catch { /* the record never fails learning */ }
    return out;
  }

  // Review of #298 (major 2): the background step never fails and never crashes the harness. A state file that cannot
  // be read or written means "do not spend": the queue is dropped and no model call is made.
  async function drainSteps() {
    while (queue.length && !stopped) {
      const cap = d.perDay?.() ?? LEARN_FAILURES_PER_DAY;
      if (state.used(now()) >= cap) {
        const dropped = queue.splice(0);
        for (const it of dropped) { try { state.addRecent({ at: new Date(now()).toISOString(), runId: it.turn.runId, kept: false, why: `the daily cap of ${cap} lesson attempts is reached` }); } catch { /* never fails */ } }
        break;
      }
      if (d.switchNow?.() === 'off') { queue.splice(0); break; }
      const item = queue.shift();
      try {
        if (state.spend(now()) < 1) throw new Error('the attempt did not read back');
      } catch {
        queue.splice(0); // counted before the first model call is spent: no count, no spend
        break;
      }
      let entry;
      try {
        const out = await learnOne(item);
        entry = { kept: (out?.kept?.length ?? 0) > 0, lessons: (out?.kept ?? []).map((l) => l.text), why: out?.note ?? out?.refused?.[0]?.why ?? null };
      } catch (e) {
        entry = { kept: false, why: 'learning failed: ' + String(e?.message ?? e).slice(0, 160) };
      }
      try { state.addRecent({ at: new Date(now()).toISOString(), runId: item.turn.runId, task: item.turn.task.slice(0, 200), ...entry }); } catch { /* never fails */ }
    }
  }

  async function drain() {
    if (draining || stopped) return draining;
    if (d.busy?.()) { arm(pollMs); return null; }
    draining = drainSteps().catch(() => { queue.splice(0); }).finally(() => { draining = null; });
    return draining;
  }

  /**
   * The ONE call at a run's end. info: {task, cwd, lessonsOverride, replay, driven, body}. Synchronous; returns
   * {queued, why}. Never throws, never calls the model.
   */
  function note(info) {
    try {
      if (stopped) return { queued: false, why: 'stopped' };
      if (d.switchNow?.() === 'off') return { queued: false, why: 'off' };
      if (info?.lessonsOverride !== undefined || info?.replay || replaying > 0) return { queued: false, why: 'a replay or practice run never queues itself' };
      if (!info?.cwd) return { queued: false, why: 'no project to replay in' };
      if (info.driven) return { queued: false, why: 'a driven run is not replayed' };
      const body = info.body;
      if (!FAILED_STATES.includes(body?.state)) return { queued: false, why: 'the run did not fail' };
      // Review of #298 (major 1): a harness fault is not the agent's mistake, and no lesson can fix it.
      if (body?.error) return { queued: false, why: 'the run ended on a provider or harness error, which no lesson fixes' };
      const steps = Array.isArray(body?.toolCalls) ? body.toolCalls : [];
      if (steps.length === 0) return { queued: false, why: 'the record shows nothing to learn from (no step ran)' };
      const badSteps = steps.filter((c) => c?.state === 'DENIED' || c?.state === 'UNCERTAIN' || c?.state === 'FAILED');
      if (badSteps.length > 0 && badSteps.every(harnessFaultStep)) return { queued: false, why: 'every bad step was a harness or sandbox fault, which no lesson fixes' };
      // Review of #298 (major 4): a run that reached outside the project is never replayed with nobody asking.
      if (steps.some((c) => outwardTool(c?.tool))) return { queued: false, why: 'the run used a tool that reaches outside the project, so it is not replayed in the background' };
      const turn = turnOfRun(info.task, body);
      if (!turn.task.trim()) return { queued: false, why: 'no task' };
      if (trouble(turn) === 0) return { queued: false, why: 'the record shows nothing to learn from' };
      // Decision 108: no step the form can describe means no lesson, and no model call is spent.
      if (formCases(turn).length === 0) return { queued: false, why: 'no step of the run fits the lesson form' };
      // Review of #298 (major 3): a lesson that could never reach a run is not learned (no model call is spent on it).
      if (d.store?.load && !roomForAutoLesson(d.store.load(), info.cwd)) return { queued: false, why: 'the lessons this project reads are full of kept lessons, so an automatic lesson would never reach a run' };
      if (state.used(now()) >= (d.perDay?.() ?? LEARN_FAILURES_PER_DAY)) return { queued: false, why: 'the daily cap is reached' };
      if (queue.some((q) => q.turn.task === turn.task && q.project === info.cwd)) return { queued: false, why: 'already queued' };
      if (queue.length >= MAX_LEARN_QUEUE) return { queued: false, why: 'the queue is full' };
      queue.push({ turn, project: info.cwd });
      arm();
      return { queued: true, why: null };
    } catch (e) {
      return { queued: false, why: 'not queued: ' + String(e?.message ?? e).slice(0, 120) };
    }
  }

  /**
   * Swarm decision 20: `scarloop shutdown` and `scarloop undo` cancel the background step instead of answering 409. The
   * queue is dropped, the step in progress is aborted (a replay stops before its next model call or tool step, as Esc
   * stops a run) and its lesson is not kept. Returns {inChain}: how many entries of the serialized chain are this
   * learner's (the caller does not count them as a person's work in flight).
   */
  function cancel(why = 'cancelled') {
    queue.splice(0);
    if (timer) { clearTimer(timer); timer = null; }
    const was = inChain;
    if (current && !current.signal.aborted) current.abort('cancelled by ' + why);
    return { inChain: was, cancelled: Boolean(current) };
  }

  return {
    note, drain, cancel,
    inChain: () => inChain,
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; queue.splice(0); },
    pending: () => queue.length,
    counts: () => ({ ...counts }),
    state,
    idlePromise: () => draining,
  };
}
