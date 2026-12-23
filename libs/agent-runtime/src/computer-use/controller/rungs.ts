/**
 * `controller_rungs@1` (section 3.2). The next action from the facts alone, with the rung that chose it: C0 done · C1
 *   person only · C2 learned path · C3 derived · C4 find the missing fact · C5 predicted edge · C6 ask the model
 *   through a trigger · C7 stop. First hit wins. PURE: it reads `facts` and nothing else, and it never calls a model
 *   (invariant I1): C6 only NAMES the trigger; triggers.ts decides whether a call may go out.
 *
 * Reuse, not a second engine: C3's match is a Datalog rule over `want` and `elem` run by the existing engine
 * (logic/datalog.ts); C1 is the product's own person-only check (browser/contract.ts personOnlyReasonOf); a goal given
 * as a program is proven by the same engine over the screen's observed relations.
 */
import { checkProgram, evaluate, parseProgram, type CheckedProgram, type Clause, type ObservedSchema, type Term } from '../../logic/datalog.js';
import { personOnlyReasonOf, type HandoffReason } from '../browser/contract.js';
import type { SnapshotElement } from '../types.js';
import { effectOf, type Effect } from './effects.js';
import {
  CAPS, actionKey, assertFactsShape, edgeKey, nameKey,
  type Action, type ActingRung, type Cond, type ControllerFacts, type Elem, type Goal, type Screen, type StopWord, type TriggerId, type Want,
} from './types.js';

/** What the screen shows, as relations a goal program may read. The model can never state these. */
export const SCREEN_OBSERVED: ObservedSchema = Object.freeze({ elem: 3, state: 1, app: 1 });
export const screenTuples = (s: Screen): Record<string, Array<Array<string | number>>> => ({
  elem: s.elements.map((e) => [nameKey(e.role), nameKey(e.name), nameKey(e.value)]),
  state: [[s.stateKey]],
  app: (s.apps ?? []).map((a) => [nameKey(a)]),
});

export type PersonNeed = 'sign_in' | 'password' | 'code' | 'key' | 'payment' | 'consent' | 'captcha' | 'press';
const NEED_OF: Record<HandoffReason, PersonNeed> = { sign_in: 'sign_in', mfa: 'code', api_key: 'key', payment: 'payment', terms: 'consent', oauth_consent: 'consent' } as Record<HandoffReason, PersonNeed>;

/** Why C6 would ask: the missing kind of fact, which names the trigger (section 3.3). */
export type AskReason = 'no_plan' | 'no_goal' | 'ambiguous' | 'no_match' | 'sparse_tree' | 'read_back_failed' | 'needs_text';

export type Decision =
  | { kind: 'done'; rung: 'C0'; proof: string }
  | { kind: 'wait'; rung: 'C1'; need: PersonNeed; words: string }
  | { kind: 'act'; rung: ActingRung; action: Action; expect: Effect; reason: string }
  | { kind: 'ask'; rung: 'C6'; trigger: TriggerId; reason: AskReason; /** T5 is asked with T7 in one prompt (3.3a step 2) */ withGoal: boolean }
  | { kind: 'stop'; rung: 'C7'; word: StopWord; words: string };

const waitFor = (need: PersonNeed, verb: string, role: string): Decision => ({ kind: 'wait', rung: 'C1', need, words: `the next step (${verb} ${role}) is the person's: ${need}` });
const stop = (word: StopWord, words: string): Decision => ({ kind: 'stop', rung: 'C7', word, words });

// ----- C3's rule, in the existing Datalog engine ---------------------------------------------------------------
const ROLE_NAME_RULE = 'cand(E) :- want(R, N), elem(E, R, N).';
const ROLE_ONLY_RULE = 'cand(E) :- want_role(R), elem(E, R, _).';
const MATCH_OBSERVED: ObservedSchema = Object.freeze({ want: 2, want_role: 1, elem: 3 });
let programs: { tier1: CheckedProgram; tier2: CheckedProgram } | null = null;
const rules = () => (programs ??= {
  tier1: checkProgram(parseProgram(ROLE_NAME_RULE), MATCH_OBSERVED, {}),
  tier2: checkProgram(parseProgram(ROLE_ONLY_RULE), MATCH_OBSERVED, {}),
});

/**
 * The elements a want names: tier 1 role and name; tier 2 (no name) role alone. Returns indexes into `elements`.
 * A rule that hit its limit gives `null`: unknown is never "none" and never "one" (fails closed, I9).
 */
export function candidatesOf(want: Pick<Want, 'role' | 'name'>, elements: readonly Elem[]): number[] | null {
  const tier1 = want.name !== null && want.name !== undefined;
  const observed: Record<string, Array<Array<string | number>>> = {
    want: tier1 ? [[nameKey(want.role), nameKey(want.name)]] : [],
    want_role: tier1 ? [] : [[nameKey(want.role)]],
    elem: elements.map((e, i) => [i, nameKey(e.role), nameKey(e.name)]),
  };
  const ev = evaluate(tier1 ? rules().tier1 : rules().tier2, { observed, host: {} });
  if (!ev.complete) return null;
  return ev.db.all('cand').map((t) => Number(t[0])).sort((a, b) => a - b);
}

/**
 * A goal program's string constants as the screen facts are keyed (`nameKey`): `app("Calculator")` meets the fact `calculator`, and a
 * constant that carries an invisible mark meets the same text without it. Equality stays exact after that ("42" is not "142").
 * The copy is made once per checked program; the program the model wrote is never changed.
 */
const canonCache = new WeakMap<CheckedProgram, CheckedProgram>();
const canonTerm = (t: Term): Term => (t.kind === 'const' && typeof t.value === 'string' ? { kind: 'const', value: nameKey(t.value) } : t);
export function canonicalGoal(checked: CheckedProgram): CheckedProgram {
  let c = canonCache.get(checked);
  if (c === undefined) {
    const clauses: Clause[] = checked.program.clauses.map((cl) => ({
      ...cl,
      head: { ...cl.head, args: cl.head.args.map(canonTerm) },
      body: cl.body.map((l) => (l.kind === 'atom' ? { ...l, atom: { ...l.atom, args: l.atom.args.map(canonTerm) } } : { ...l, left: canonTerm(l.left), right: canonTerm(l.right) })),
    }));
    c = { ...checked, program: { ...checked.program, clauses } };
    canonCache.set(checked, c);
  }
  return c;
}

// -----: the screen as a learned goal reads it ----------------------------------------------------------------
/** How a learned goal's text constant is hashed (learning.ts uses the same two, so equal text gives an equal hash). */
export const goalTextKey = (key: (text: string) => string, text: unknown): string => key('goal-text|' + nameKey(text).replace(/[,\s]/g, ''));
export const goalConstKey = (key: (text: string) => string, text: unknown): string => key('goal-const|' + nameKey(text));
/**
 * The screen with every text hashed by the app's key, so a learned goal (whose constants are hashes) is judged by the very same rules.
 * `text` mode keeps roles clear (a typed condition names roles to skip) and hashes names and values the way `condHolds` compares them;
 * `program` mode hashes every relation argument the way `screenTuples` keys it. The state key is already a keyed hash.
 */
export function keyedScreen(s: Screen, key: (text: string) => string, mode: 'text' | 'program'): Screen {
  const elements = s.elements.map((e) => (mode === 'text'
    ? { role: e.role, name: e.name === null ? null : goalTextKey(key, e.name), ...(typeof e.value === 'string' ? { value: goalTextKey(key, e.value) } : {}) }
    : { role: goalConstKey(key, e.role), name: goalConstKey(key, e.name), value: goalConstKey(key, e.value) }));
  return { ...s, elements, apps: s.apps === null ? null : s.apps.map((a) => (mode === 'text' ? a : goalConstKey(key, a))) };
}

// ----- C0: does the goal hold in what the screen showed? ------------------------------------------------------------
const textsOf = (e: Elem): string[] => [e.value, e.name].filter((t): t is string => typeof t === 'string').map((t) => nameKey(t).replace(/[,\s]/g, ''));
export function condHolds(c: Cond, elements: readonly Elem[]): boolean {
  if (c.kind === 'text_equals') {
    const want = nameKey(c.text).replace(/[,\s]/g, '');
    return elements.some((e) => !(c.exceptRoles ?? []).includes(e.role) && (c.onlyRoles === undefined || c.onlyRoles.includes(e.role)) && textsOf(e).includes(want));
  }
  return !elements.some((e) => e.role === c.role);
}
/** Only `seen` facts (the screen) are ever read here: a plan, a model's words or a page's text cannot prove a goal (I4). */
export function goalHolds(goal: Goal, screen: Screen): boolean {
  if (goal.kind === 'keyed') return goalHolds(goal.inner, keyedScreen(screen, goal.key, goal.inner.kind === 'program' ? 'program' : 'text'));
  if (goal.kind !== 'program') return condHolds(goal, screen.elements);
  const ev = evaluate(canonicalGoal(goal.checked), { observed: screenTuples(screen), host: {} });
  return ev.complete && ev.db.all('done').length > 0;
}

// ----- the person-only check, the product's own -----------------------------------------------------------------
const asSnapshot = (e: Pick<Elem, 'role' | 'name' | 'value' | 'ref'>, i: number): SnapshotElement => ({ ref: e.ref ?? `e${i}`, role: e.role, name: e.name, ...(typeof e.value === 'string' ? { value: e.value } : {}), state: [], path: [] }) as SnapshotElement;
export const personNeedOf = (e: Pick<Elem, 'role' | 'name' | 'value' | 'ref'>, i = 0): PersonNeed | null => {
  const r = personOnlyReasonOf(asSnapshot(e, i));
  return r === null ? null : (NEED_OF[r] ?? 'press');
};

/** A learned step's value comes from a said constant; a plan step's slot must itself be one (never from model text). */
export function valueOfWant(w: Want, said: readonly string[]): string | null {
  if (typeof w.slot === 'string') return said.some((s) => nameKey(s) === nameKey(w.slot)) ? w.slot : null;
  if (typeof w.slotRef === 'number' && Number.isInteger(w.slotRef) && w.slotRef >= 0 && w.slotRef < said.length) return said[w.slotRef]!;
  return null;
}

const actionOf = (w: Want, e: Elem, said: readonly string[]): Action => ({
  verb: w.verb, role: e.role, name: e.name ?? null, href: e.href ?? null, ref: e.ref ?? null, ...(w.verb === 'type' ? { value: valueOfWant(w, said) } : {}),
});

/** Ask the model, if a trigger may fire: not built, the 12-call cap and the two-T4 limit each end the run with a word. */
export function askOrStop(trigger: TriggerId, reason: AskReason, facts: ControllerFacts, withGoal = false): Decision {
  if (trigger === 'T2') return stop('no_facts_for_screen', 'the screen shows too few named elements to match the step, and reading it by position is not built yet');
  if (facts.run.modelCalls >= CAPS.modelCalls) return stop('model_cap', `${CAPS.modelCalls} model calls are used; no trigger may fire again in this run`);
  if (trigger === 'T4' && facts.run.t4InARow >= CAPS.t4InARow) return stop('no_progress', `${CAPS.t4InARow} recoveries in a row made no progress`);
  return { kind: 'ask', rung: 'C6', trigger, reason, withGoal };
}

/** The rungs, first hit wins. */
export function decide(facts: ControllerFacts): Decision {
  assertFactsShape(facts);
  const { screen, goal, plan, memory, history, said } = facts;
  // (iii) section 3.3a: a goal ends the run only after the plan's last step is verified ("display = 12" is true after pressing 1 and 2).
  // With no plan and no step taken yet the goal is not read: T7 is asked first, and its (ii) check refuses a goal that is already true.
  const progress = history.filter((h) => h.verdict === 'verified' && h.recovery !== true).length;
  if (goal !== null && (plan.length > 0 || progress > 0) && progress >= plan.length && goalHolds(goal, screen)) return { kind: 'done', rung: 'C0', proof: 'the goal holds in the facts the screen showed' };

  if (history.length >= CAPS.steps) return stop('step_cap', `${CAPS.steps} steps are used`);
  const last = history[history.length - 1];
  if (last?.verdict === 'outcome_unknown') return stop('outcome_unknown', 'the last action was sent and the screen did not prove it; it is never repeated');
  if (last && (last.verdict === 'not_delivered' || last.verdict === 'refused')) return stop('not_delivered', 'the last action did not reach the computer');
  const prev = history[history.length - 2];
  if (last?.action && prev?.action && last.stateKey === prev.stateKey && actionKey(last.action) === actionKey(prev.action)) {
    return stop('no_progress', 'the same action was chosen twice on the same screen');
  }
  if (last?.verdict === 'differs') return askOrStop('T4', 'read_back_failed', facts);

  const want = plan[progress];
  const wantMatches = want ? candidatesOf(want, screen.elements) : [];
  if (wantMatches === null) return stop('check_failed', 'the rule that finds the step on the screen hit its limit; unknown is not proven');
  const els = wantMatches.map((i) => screen.elements[i]!);

  // C1: the next step touches something only the person may do. Waiting, never an action, never a model call.
  if (want) {
    const need = want.personOnly === true ? 'press' : personNeedOf({ role: want.role, name: want.name }) ?? els.map((e, k) => personNeedOf(e, wantMatches[k])).find((n) => n !== null) ?? null;
    if (need) return waitFor(need, want.verb, want.role);
  }

  // C2: a promoted learned path whose next step resolves to exactly one element now.
  for (const path of memory.paths) {
    const step = path[progress];
    if (!step) continue;
    const found = candidatesOf(step, screen.elements);
    if (found === null || found.length !== 1) continue;
    const el = screen.elements[found[0]!]!;
    // The person-only check runs on the learned step AND on the element it resolved to, before any value is typed.
    const need = personNeedOf({ role: step.role, name: step.name }) ?? personNeedOf(el, found[0]);
    if (need) return waitFor(need, step.verb, el.role);
    const action = actionOf(step, el, said);
    const declared = effectOf(step.verb, { role: el.role, name: el.name, slot: action.value ?? null }, { said, goal });
    if (declared) return { kind: 'act', rung: 'C2', action, expect: declared.effect, reason: 'learned_path' };
  }

  // C3: the want resolves to exactly one element (tier 1 role and name, tier 2 role alone).
  if (want && els.length === 1) {
    const need = personNeedOf(els[0]!, wantMatches[0]);
    if (need) return waitFor(need, want.verb, want.role);
    const action = actionOf(want, els[0]!, said);
    const declared = effectOf(want.verb, { role: action.role, name: action.name, slot: action.value ?? null }, { said, goal });
    if (declared) return { kind: 'act', rung: 'C3', action, expect: declared.effect, reason: 'one_match' };
    return askOrStop('T3', 'needs_text', facts);
  }

  // C4: a fact the want needs is absent and a read step produces it: open the app, or read the rest of a cut page.
  if (want && els.length === 0) {
    if (screen.surface === 'desktop' && screen.apps !== null && screen.app && !screen.apps.map(nameKey).includes(nameKey(screen.app))) {
      const need = personNeedOf({ role: 'application', name: screen.app });
      if (need) return waitFor(need, 'open', 'application');
      return { kind: 'act', rung: 'C4', action: { verb: 'open', role: 'application', name: screen.app }, expect: { kind: 'app_open', name: screen.app }, reason: 'app_not_open' };
    }
    if (screen.surface === 'browser' && screen.moreBelow) return { kind: 'act', rung: 'C4', action: { verb: 'scroll', role: 'page', name: null }, expect: { kind: 'state_changed' }, reason: 'page_cut' };
  }

  // C5: two or more equally valid candidates, exactly one with a verified edge from this very screen.
  if (want && els.length >= 2) {
    const withEdge = els.filter((e) => memory.edges[edgeKey(screen.stateKey, actionOf(want, e, said))] !== undefined);
    if (withEdge.length === 1) {
      const need = personNeedOf(withEdge[0]!);
      if (need) return waitFor(need, want.verb, want.role);
      const action = actionOf(want, withEdge[0]!, said);
      const declared = effectOf(want.verb, { role: action.role, name: action.name, slot: action.value ?? null }, { said, goal });
      if (declared) return { kind: 'act', rung: 'C5', action, expect: declared.effect, reason: 'verified_edge' };
    }
  }

  // C6: nothing derived. The missing kind of fact names the trigger; with none that fits, the run stops (I2).
  if (plan.length === 0) return askOrStop('T7', 'no_plan', facts, goal === null);
  if (!want) return goal === null ? askOrStop('T5', 'no_goal', facts) : stop('no_trigger', 'the plan has no steps left and the goal is not proven; no model trigger fits that');
  if (els.length >= 2) return askOrStop('T4', 'ambiguous', facts);
  const named = screen.elements.filter((e) => typeof e.name === 'string' && e.name !== '').length;
  if (named < 3) return askOrStop('T2', 'sparse_tree', facts);
  return askOrStop('T4', 'no_match', facts);
}
