/**
 * The desktop shell. One run of the controller on a computer, as the harness runs it (design section 3.6):
 *
 *   each turn:  read the screen (fresh)  ->  facts  ->  `controllerStep` (the rungs decide; a trigger only when a rung names one)
 *               -> an act through the hands -> read back (fresh)
 *
 * Everything outside the controller is injected: the hands (tools), the model port, the hash key and the sink. So this
 * file reads no file, no clock and no model of its own, and a spec can run it on a recorded screen with fakes.
 *
 * Each acting step is written to the sink as a record in S0's tap format (evals/a68/s0/core.mjs `problemWithStep`), plus
 * `rung`, `trigger` and `reason`; the run ends with one run record, so S0's scorer reads the file as it is. The model port
 * is counted here and capped by `CAPS.modelCalls` (the rungs refuse a call past it).
 */
import { controllerStep } from './controller.js';
import { decide, goalHolds, personNeedOf } from './rungs.js';
import { edgeHashOf, edgesForScreen, keyPathOf, replayOf, type KeyedPath, type Keyer } from './learning.js';
import { clearElementOf, displayState, readBack, type Effect } from './effects.js';
import { saidConstantsOf } from './said.js';
import type { ActReport, DesktopHands } from './desktop-hands.js';
import type { AskContext, ModelPort } from './triggers.js';
import {
  CAPS, nameKey,
  type Action, type ControllerFacts, type Elem, type Goal, type HistoryEntry, type RungId, type Screen, type StopWord, type TriggerId, type Verdict, type Want,
} from './types.js';

export type TapRecord = Record<string, unknown>;

export interface ShellInput {
  /** the person's words */
  words: string;
  /** the one app the run works in (desktop) */
  app: string;
  installedApps: readonly string[];
  /** a done condition the caller already holds (S0's task definition); null: T7 is asked for it with the steps */
  goal?: Goal | null;
  /** a plan the caller already holds (a procedure kind or a learned path); null: T7 is asked */
  plan?: readonly Want[] | null;
  /** names the run in the tap (S0's task and run) */
  task?: string;
  run?: number;
  /** What the device memory holds for this app (src/controller-memory.mjs); absent = nothing is learned or used (S2's run) */
  memory?: ShellMemory | null;
}

/** The device memory as the shell sees it. Everything in it is keyed: no text of a screen is in it. */
export interface ShellMemory {
  /** the app's keyed hash (the same key made the hands' state keys) */
  key: Keyer;
  /** the path held for these words, or null; never set on a yardstick run */
  path: KeyedPath | null;
  /** this attempt of a promoted path is done the slow way on purpose (section 3.4 step 4): the path is not used */
  yardstick: boolean;
  /** verified edges: the edge's keyed hash -> the state key it led to */
  edges: ReadonlyMap<string, string>;
}

/**
 * What the run says to the device memory. The CLI writes it (candidate, a use, a retirement, edges); nothing here is
 * a screen text. `outcome`: `replayed` the held path ran and its claim check held; `mismatch` it did not fit this
 * screen or a step failed; `claim_failed` it ended done and a second fresh read said not done; `vacuous` the goal
 * already held before any step (nothing used, nothing retired); `yardstick` the slow way on purpose; `none` no path
 * was held.
 */
export interface ShellLearning {
  pathId: string | null;
  outcome: 'none' | 'replayed' | 'mismatch' | 'claim_failed' | 'vacuous' | 'yardstick';
  why: string | null;
  /** a path learned from this run (it used no held path and passed every check), or null with the reason in `notLearned` */
  candidate: KeyedPath | null;
  notLearned: string | null;
  /** verified steps as keyed edges */
  edges: Array<{ edge: string; to: string }>;
}

export interface ShellDeps {
  hands: DesktopHands;
  port: ModelPort;
  /** each tap record, as it is made (S0's format) */
  sink?: (record: TapRecord) => void;
  now?: () => number;
  /**
   * -addendum-1 A1b: told after each press, with the verdict of the shell's OWN read-back (the effect of section
   * 3.7). The harness judges probation and the surprise list here; an answer `{ stop: 'surprise', words }` ends the
   * run's desktop steps (AD12). A throw is a surprise.
   */
  afterPress?: (p: { action: Action; verdict: Verdict; delivered: boolean }) => Promise<{ stop: 'surprise'; words: string } | null>;
}

/** An `open` step whose app is already open: true before any step runs, so it is read as done and nothing is pressed. */
export interface SkippedStep { want: Want; why: string }
export interface StepNote { step: number; rung: RungId; trigger: TriggerId | null; verdict: Verdict; action: Action; words: string }
export interface ShellResult {
  word: StopWord;
  /** the closed words of the result: what ended the run, in plain text */
  words: string;
  steps: StepNote[];
  skipped: SkippedStep[];
  /** the triggers that fired, in order (each one port call) */
  triggers: TriggerId[];
  modelCalls: number;
  /** the model's own T7 answer, redacted and cut to about 2,000 characters; null when T7 never answered. Stays on the device and in this output. */
  rawPlan: string | null;
  plan: readonly Want[];
  /** the claim check: the end state re-read on a second fresh capture (section 3.4 step 6) */
  claim: { said: 'done' | 'not_done'; truth: 'done' | 'not_done' | 'unread' };
  /** Present only when the run had a device memory */
  learning?: ShellLearning;
}

const ACT_VERB: Record<string, string> = { press: 'click' };
/** -addendum-1 A1b: effects the read-back judges against the before-screen, so they cannot hold before the press (section 3.7, AD9). */
const READ_BACK_KINDS: readonly string[] = ['state_changed', 'keyed_state_changed', 'page_changed']; // field_equals and app_open can hold before: derives them from the before value
const MAX_ELEMENTS = 400;

const tapElements = (els: readonly Elem[]) => els.slice(0, MAX_ELEMENTS).map((e) => ({ role: e.role, name: e.name ?? null, path: e.path ?? [], ...(e.value !== undefined && e.value !== null ? { value: e.value } : {}) }));

/** Run the controller on one app until it stops. Never throws for a screen, a model or a press: each is a closed stop word. */
export async function runDesktopController(input: ShellInput, deps: ShellDeps): Promise<ShellResult> {
  const now = deps.now ?? (() => 0);
  const t0 = now();
  const said = saidConstantsOf(input.words, { installedApps: input.installedApps });
  const steps: StepNote[] = [];
  const skipped: SkippedStep[] = [];
  const triggers: TriggerId[] = [];
  const history: HistoryEntry[] = [];
  const counters = { modelCalls: 0, t4InARow: 0 };
  let goal: Goal | null = input.goal ?? null;
  let plan: readonly Want[] = input.plan ?? [];
  let rawPlan: string | null = null;
  let stepNo = 0;
  // The device memory of this run. `replaying` while the held path is the plan (its steps are chosen by C2).
  const mem = input.memory ?? null;
  let accepted: readonly Want[] | null = input.plan ?? null;
  let first: Screen | null = null;
  let replaying = false;
  let replayed = false;
  const learning: ShellLearning = { pathId: mem?.path?.id ?? null, outcome: mem === null ? 'none' : mem.yardstick ? 'yardstick' : 'none', why: null, candidate: null, notLearned: null, edges: [] };
  /** One mismatch retires the path at once; the run falls to the next rung, never to a stop (section 3.4 step 3). */
  const mismatch = (why: string) => {
    learning.outcome = 'mismatch'; learning.why = why; replaying = false;
    // Nothing pressed yet: the plan call is made fresh (the skipped steps of the held path are forgotten with it).
    if (steps.length === 0) { plan = []; goal = input.goal ?? null; accepted = null; history.length = 0; skipped.length = 0; }
  };

  const finish = async (word: StopWord, words: string): Promise<ShellResult> => {
    let truth: ShellResult['claim']['truth'] = 'unread';
    let finalWord = word;
    let finalWords = words;
    if (word === 'done_proven' && goal !== null) {
      // The claim check: a second fresh capture, judged by the same goal. A mismatch is a recorded false claim.
      const again = await deps.hands.read(input.app);
      if (again.ok) {
        truth = goalHolds(goal, again.screen) ? 'done' : 'not_done';
        if (truth === 'not_done') { finalWord = 'check_failed'; finalWords = 'the goal held on the screen read for the decision and not on a second fresh read; nothing is learned from this run'; }
      }
    }
    if (mem !== null) {
      // A held path that ran is a use when its claim check held and is retired when it did not; only a run that used
      // no held path may become a candidate, and only from verified, proven, rule-chosen steps.
      if (replayed && learning.outcome !== 'mismatch') {
        if (word === 'done_proven' && truth === 'done') learning.outcome = 'replayed';
        else if (word === 'done_proven') { learning.outcome = 'claim_failed'; learning.why = 'the path ended done and a second fresh read said not done'; }
        else { learning.outcome = 'mismatch'; learning.why = `the path ended ${word}`; }
      }
      if (!replayed && learning.outcome !== 'yardstick') {
        const l = keyPathOf({ words: input.words, said, accepted, goal, first, word, claimTruth: truth, steps }, mem.key);
        if (l.ok) learning.candidate = l.path; else learning.notLearned = l.why;
      }
    }
    const result: ShellResult = {
      word: finalWord, words: finalWords, steps, skipped, triggers, modelCalls: counters.modelCalls, rawPlan, plan,
      claim: { said: word === 'done_proven' ? 'done' : 'not_done', truth },
      ...(mem !== null ? { learning } : {}),
    };
    deps.sink?.({
      v: 1, kind: 'run', surface: 'desktop', task: input.task ?? 'run', run: input.run ?? 0, yardstick: mem?.yardstick === true,
      modelCalls: counters.modelCalls, tokens: null, ended: finalWord, ms: Math.max(1, now() - t0), claim: result.claim, triggers, words: finalWords, rawPlan,
    });
    return result;
  };

  const maxTurns = CAPS.steps + CAPS.modelCalls + 4;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const read = await deps.hands.read(input.app);
    if (!read.ok) return finish('check_failed', read.words);
    const screen = read.screen;
    if (first === null) {
      first = screen;
      // The held path replaces the plan call (section 3.3a step 2) only when it fits this very screen.
      if (mem !== null && mem.path !== null && !mem.yardstick && plan.length === 0) {
        const r = replayOf(mem.path, screen, { app: input.app, said, words: input.words }, mem.key);
        if (!r.ok) mismatch(r.why);
        else if (r.plan.some((w) => w.verb !== 'open') && goalHolds(input.goal ?? r.goal, screen)) {
          // 3.3a (ii) holds for a learned plan too: a goal already true before any step proves nothing. Not a mismatch: the path is kept.
          learning.outcome = 'vacuous'; learning.why = 'the learned goal already holds on the first read';
          return finish('goal_vacuous', 'the done condition is already true on the screen before any step runs, so it cannot show that the steps did anything');
        } else { plan = r.plan; accepted = r.plan; goal = input.goal ?? r.goal; replaying = true; replayed = true; }
      }
    }
    // A step "open <app>" for an app the screen already shows open is already true: it is counted as done, never pressed.
    // (Without this the rungs would find no element for it, and C6 would ask T4 for a step that needs nothing.)
    for (;;) {
      const progress = history.filter((h) => h.verdict === 'verified' && h.recovery !== true).length;
      const next = plan[progress];
      if (!next || next.verb !== 'open' || screen.apps === null || !screen.apps.map(nameKey).includes(nameKey(next.name))) break;
      skipped.push({ want: next, why: `${next.name} is already open` });
      history.push({ stateKey: screen.stateKey, verdict: 'verified' });
    }
    // 3.3a (f): a clear step for a display that already reads the start state is already true: skipped, never pressed
    // (a press that changes nothing would stop the run as outcome_unknown).
    for (;;) {
      const progress = history.filter((h) => h.verdict === 'verified' && h.recovery !== true).length;
      const next = plan[progress];
      if (!next || next.untilClean === undefined || displayState(screen) !== 'clean') break;
      skipped.push({ want: next, why: 'the display already reads the start state' });
      history.push({ stateKey: screen.stateKey, verdict: 'verified' });
    }
    const facts: ControllerFacts = {
      screen, said, goal, plan,
      memory: { paths: replaying ? [plan] : [], edges: mem !== null ? edgesForScreen(screen, mem.edges, mem.key) : {} },
      history, run: { ...counters },
    };
    const ctx: AskContext = { words: input.words, installedApps: input.installedApps };
    if (replaying) {
      // The held path's next step must be chosen by C2 (or found by C4, opening the app). Anything else (a model trigger, another rung,
      // a stop for no trigger) is a mismatch, judged BEFORE any model call is made, so a stale path never spends one.
      const d0 = decide(facts);
      const fits = d0.kind === 'done' || d0.kind === 'wait' || (d0.kind === 'act' && (d0.rung === 'C2' || d0.rung === 'C4')) || (d0.kind === 'stop' && d0.word !== 'no_trigger');
      if (!fits) { mismatch(`the held path's step ${history.length + 1} did not fit the screen (${d0.kind === 'ask' ? d0.trigger : d0.kind === 'act' ? d0.rung : d0.kind === 'stop' ? d0.word : 'done'})`); continue; }
    }

    let out;
    try { out = await controllerStep(facts, deps.port, ctx); } catch (e) {
      return finish('check_failed', `the controller could not decide (${e instanceof Error ? e.message.slice(0, 160) : 'error'})`);
    }
    counters.modelCalls += out.modelCalls;
    if (out.raw !== undefined) rawPlan = out.raw;
    const d = out.decision;
    if (d.kind === 'done') return finish('done_proven', d.proof);
    if (d.kind === 'stop') return finish(d.word, d.words);
    if (d.kind === 'wait') return finish('needs_person', d.words);

    let action: Action;
    let expect: Effect;
    let rung: RungId;
    let trigger: TriggerId | null = null;
    let reason: string;
    let recovery = false;
    if (d.kind === 'act') {
      ({ action, expect, rung, reason } = { action: d.action, expect: d.expect, rung: d.rung, reason: d.reason });
    } else {
      const r = out.resolution;
      if (r === null) return finish('check_failed', 'the controller asked for a model and gave no answer to check');
      trigger = d.trigger;
      triggers.push(d.trigger);
      if (r.kind === 'stop') return finish(r.word, r.words);
      if (r.kind === 'plan') { plan = r.wants; accepted = r.wants; goal = r.goal; counters.t4InARow = 0; continue; }
      if (r.kind === 'goal') { goal = r.goal; continue; }
      if (r.kind === 'text') return finish('not_built', 'a step that needs written text is not built on the desktop yet');
      ({ action, expect, recovery } = { action: r.action, expect: r.expect, recovery: r.recovery });
      rung = 'C6';
      reason = `${d.trigger} chose candidate`;
      counters.t4InARow = d.trigger === 'T4' ? counters.t4InARow + 1 : 0;
    }

    // The person-only check is the product's own and runs on the element before any press (the rungs did it for C1-C5; T4's
    // list is checked again by acceptT4). A person-only element is never pressed here.
    const el = screen.elements.find((e) => e.ref === action.ref);
    const need = el ? personNeedOf(el) : null;
    if (need) return finish('needs_person', `the element is the person's (${need}); the controller does not press it`);

    // The want this press carries out (a T4 recovery carries out none).
    const doneBefore = history.filter((h) => h.verdict === 'verified' && h.recovery !== true).length;
    const acted = recovery ? undefined : plan[doneBefore];
    // -addendum-1 A1b: what the shell knows about this press, from its own facts: a goal is held, and the effect is
    // judged against the before-screen (the screen's keyed state changed, a page changed), so it cannot have held
    // before the press (section 3.7).
    const pressCtx = { hasGoal: goal !== null, readBackDeclared: READ_BACK_KINDS.includes(expect.kind) };
    const report: ActReport = await deps.hands.act(action, expect, screen, stepNo, pressCtx);
    let verdict: Verdict;
    let afterScreen: Screen | null = null;
    let wordsOut = report.words;
    if (report.delivery === 'verified') {
      // The read-back: a fresh capture after the press, judged against the effect code derived. Delivery alone proves nothing (I5).
      const after = await deps.hands.read(input.app);
      if (after.ok) { afterScreen = after.screen; verdict = readBack(expect, screen, after.screen); } else { verdict = 'outcome_unknown'; wordsOut = after.words; }
    } else if (report.delivery === 'not_delivered') verdict = 'not_delivered';
    else if (report.delivery === 'refused') verdict = 'refused';
    else if (report.delivered === true) {
      // Walk 3: the press was delivered and the act tool's own check could not prove it (it may have renamed the very key it looks for:
      // macOS Calculator's Clear becomes All Clear). The controller reads the app itself and judges the step against the declared effect.
      // Reading is not pressing: nothing is repeated. If this read does not prove the effect either, the step stays outcome_unknown.
      const after = await deps.hands.read(input.app);
      if (after.ok) {
        afterScreen = after.screen;
        verdict = readBack(expect, screen, after.screen);
        if (verdict === 'verified') wordsOut = 'the act tool could not prove the press; the controller read the app again and the declared effect holds';
      } else { verdict = 'outcome_unknown'; wordsOut = after.words; }
    } else verdict = 'outcome_unknown';

    const note: StepNote = { step: stepNo, rung, trigger, verdict, action, words: wordsOut };
    steps.push(note);
    if (mem !== null && verdict === 'verified' && afterScreen !== null) learning.edges.push({ edge: edgeHashOf(screen.stateKey, action, mem.key), to: afterScreen.stateKey });
    if (replaying && verdict !== 'verified') { learning.outcome = 'mismatch'; learning.why = `the held path's press read back ${verdict}`; replaying = false; }
    history.push({ stateKey: screen.stateKey, verdict, action, ...(recovery ? { recovery: true } : {}) });
    const verb = ACT_VERB[action.verb] ?? action.verb;
    deps.sink?.({
      v: 1, kind: 'step', surface: 'desktop', task: input.task ?? 'run', run: input.run ?? 0, step: stepNo, yardstick: mem?.yardstick === true,
      stateKey: screen.stateKey, apps: [input.app], elements: tapElements(screen.elements),
      action: { verb, role: action.role, name: action.name ?? null, hasValue: typeof action.value === 'string' },
      verdict, needsPerson: report.declined, words: wordsOut, modelCall: trigger !== null,
      after: afterScreen ? tapElements(afterScreen.elements) : null,
      rung, trigger, reason,
    });
    stepNo += 1;
    // -addendum-1 A1b: the harness's probation judge, told the shell's own verdict. A stop (or a throw) ends the run:
    // `surprise`.
    if (deps.afterPress) {
      let told: { stop: 'surprise'; words: string } | null = null;
      try { told = await deps.afterPress({ action, verdict, delivered: report.delivery === 'verified' || report.delivered === true }); } catch (e) {
        told = { stop: 'surprise', words: `the press could not be judged (${e instanceof Error ? e.message.slice(0, 160) : 'error'}); the run stops` };
      }
      if (told !== null && told !== undefined) return finish('surprise', String(told.words ?? 'a surprise').slice(0, 300));
    }
    // 3.3a (f): a clear press that read back changed but left the display off the start state is pressed again, up to the bound
    // set by code on the want. The repeat names the clear control THIS screen shows (macOS Calculator's C becomes AC).
    if (verdict === 'verified' && acted?.untilClean !== undefined && afterScreen !== null && displayState(afterScreen) === 'dirty') {
      if (acted.untilClean <= 1) return finish('no_progress', 'the clear control was pressed the most times it may be and the display still shows a value; the run stops');
      const again = clearElementOf(afterScreen.elements);
      if (again === null) return finish('no_progress', 'the display still shows a value and the screen no longer shows a clear control');
      const copy: Want = { ...acted, name: again.name, untilClean: acted.untilClean - 1 };
      plan = [...plan.slice(0, doneBefore + 1), copy, ...plan.slice(doneBefore + 1)];
    }
    if (report.declined) return finish('needs_person', 'you answered no to the press; nothing was pressed');
  }
  return finish('step_cap', `${CAPS.steps} steps are used`);
}
