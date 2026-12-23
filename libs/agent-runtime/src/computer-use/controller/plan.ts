/**
 * The two acceptance checks of "plan from words" (section 3.3a): T7 (the steps) and T5 (the done condition).
 * Generation is not acceptance: a model's plan or goal becomes a fact only after these checks, which read only the
 * said constants and the screen, never the model's words about what its steps do (carried row C3, invariant I21).
 */
import { checkProgram, evaluate, parseProgram, DatalogError, type Clause, type Term } from '../../logic/datalog.js';
import { checkGroundedGoal } from '../../nesy-goals/goals.js';
import { effectOf, isClearControl, type DeclaredEffect } from './effects.js';
import { SCREEN_OBSERVED, candidatesOf, goalHolds, personNeedOf } from './rungs.js';
import { CAPS, VERBS, nameKey, type Goal, type GoalProgram, type Screen, type Verb, type Want } from './types.js';

/** Roles a plan may name (the accessibility roles the adapters produce, plus the two pseudo roles of open and scroll). DESIGN. */
export const KNOWN_ROLES: ReadonlySet<string> = new Set([
  'button', 'link', 'textfield', 'textarea', 'searchfield', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'tab', 'menu', 'menubar',
  'menuitem', 'menubutton', 'popupbutton', 'disclosure', 'listitem', 'row', 'cell', 'heading', 'statictext', 'image', 'group', 'dialog',
  'window', 'toolbar', 'table', 'list', 'tree', 'treeitem', 'application', 'page',
]);

export type PlanRefusal = 'plan_not_covering' | 'plan_unsupported' | 'goal_vacuous';
export type PlanVerdict = { accepted: true; wants: Want[]; declared: Array<DeclaredEffect | null> } | { accepted: false; word: PlanRefusal; why: string };
const refuse = (word: PlanRefusal, why: string): PlanVerdict => ({ accepted: false, word, why });

export interface PlanContext {
  said: readonly string[]; screen: Screen; goal: Goal | null;
  /** may a `type` step run on this path? The desktop path presses only today: the caller says `not_available` there. Default `allowed`. */
  typing?: 'allowed' | 'not_available';
}

/** The most presses of one clear control in a run, until the display reads the start state (3.3a (f)). DESIGN. */
export const CLEAR_PRESS_BOUND = 3;

/**
 * 3.3a (g): a said constant every character of which has a one-character button on the screen (digits and letters) is spelled
 * by pressing those buttons. Pure and exact: a constant with a space, a point or a sign is not spellable here, so it is left to
 * the plan as before.
 */
export function pressSpellable(c: string, elements: readonly { role: string; name: string | null }[]): boolean {
  const k = coverKey(c);
  if (!/^[\p{L}\p{N}]+$/u.test(k)) return false;
  const keys = new Set(elements.filter((e) => ['button', 'menubutton', 'popupbutton'].includes(nameKey(e.role)) && /^[\p{L}\p{N}]$/u.test(nameKey(e.name))).map((e) => nameKey(e.name)));
  return [...k].every((ch) => keys.has(ch));
}

/** A constant as coverage compares it: the name key, digit-group commas removed. Equal means equal, never "contains". */
export const coverKey = (v: unknown): string => nameKey(v).replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');

/** Constants a goal can be covered by: a typed condition's text, or the constants a `done` condition compares with the screen. */
export function goalConstants(goal: Goal | null): string[] {
  if (goal === null) return [];
  if (goal.kind === 'keyed') return []; // A learned goal holds hashes only; it covers nothing
  if (goal.kind === 'text_equals') return [goal.text];
  if (goal.kind === 'element_absent') return [goal.role];
  return programConstants(goal.checked.program.clauses);
}
const OBSERVED_PREDS: ReadonlySet<string> = new Set(Object.keys(SCREEN_OBSERVED));
/**
 * The constants of the clauses `done` depends on that are MATCHED AGAINST AN OBSERVED FACT: an argument of an observed
 * atom (elem, state, app), or one side of an `=` whose other side is a variable that an observed atom of the same clause
 * binds. A literal compared with a literal, or a constant that only sits in a head or a derived atom, covers nothing.
 */
function programConstants(clauses: readonly Clause[]): string[] {
  const need = new Set<string>(['done']);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of clauses) {
      if (!need.has(c.head.pred)) continue;
      for (const l of c.body) if (l.kind === 'atom' && !need.has(l.atom.pred) && clauses.some((d) => d.head.pred === l.atom.pred)) { need.add(l.atom.pred); grew = true; }
    }
  }
  const out: string[] = [];
  const add = (t: Term) => { if (t.kind === 'const') out.push(String(t.value)); };
  for (const c of clauses) {
    if (!need.has(c.head.pred)) continue;
    const bound = new Set<string>();
    for (const l of c.body) if (l.kind === 'atom' && !l.negated && OBSERVED_PREDS.has(l.atom.pred)) for (const t of l.atom.args) if (t.kind === 'var') bound.add(t.name);
    for (const l of c.body) {
      if (l.kind === 'atom') { if (!l.negated && OBSERVED_PREDS.has(l.atom.pred)) l.atom.args.forEach(add); continue; }
      if (l.op !== '=') continue;
      if (l.left.kind === 'const' && l.right.kind === 'var' && bound.has(l.right.name)) add(l.left);
      if (l.right.kind === 'const' && l.left.kind === 'var' && bound.has(l.left.name)) add(l.right);
    }
  }
  return out;
}

/**
 * Section 3.3a (i): the observed relations the clauses `done` depends on read in a positive atom. A goal that reads
 * only `app/1` (`done:- app("Calculator")`) says the app exists, not that the work happened: it is vacuous.
 */
function observedRelationsRead(clauses: readonly Clause[]): Set<string> {
  const need = new Set<string>(['done']);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of clauses) {
      if (!need.has(c.head.pred)) continue;
      for (const l of c.body) if (l.kind === 'atom' && !need.has(l.atom.pred) && clauses.some((d) => d.head.pred === l.atom.pred)) { need.add(l.atom.pred); grew = true; }
    }
  }
  const out = new Set<string>();
  for (const c of clauses) {
    if (!need.has(c.head.pred)) continue;
    for (const l of c.body) if (l.kind === 'atom' && !l.negated && OBSERVED_PREDS.has(l.atom.pred)) out.add(l.atom.pred);
  }
  return out;
}

const spells = (names: readonly string[], c: string): boolean => {
  // consecutive one-character presses of letters, digits or a point spell a constant: "1", "2" cover "12" (a calculator,
  // a keypad). The whole run must equal the constant: "1","5","0","0","0" spell 15000, not 5000.
  const k = coverKey(c).replace(/\s/g, '');
  if (k === '') return false;
  let run = '';
  for (const n of names) {
    if (/^[\p{L}\p{N}.]$/u.test(n)) { run += nameKey(n); continue; }
    if (run === k) return true;
    run = '';
  }
  return run === k;
};

/**
 * Section 3.3a (b): the plan side of coverage, judged from the steps alone. A constant is carried when a step's slot or name
 * equals it, or the whole run of consecutive one-character press names spells it ("1","2" carry "12"; "1","5","0","0","0"
 * carry 15000 and do not carry 5000). Never reads a goal, and never reads whether anything was accepted.
 */
export function planCarries(wants: readonly Pick<Want, 'verb' | 'name' | 'slot'>[], c: string): boolean {
  const k = coverKey(c);
  const names = wants.map((w) => (w.verb === 'press' ? w.name ?? '' : ''));
  return wants.some((w) => coverKey(w.slot) === k || (coverKey(w.name) !== '' && coverKey(w.name) === k)) || spells(names, c);
}

/** Section 3.3a (ii): a step that changes the computer (open and scroll only reveal; read changes nothing). */
const ACTING_VERBS: ReadonlySet<string> = new Set(['press', 'type', 'navigate']);

/** The steps. Returns the accepted wants (class `model`) or the closed word of the first refusal. */
export function acceptT7(proposal: unknown, ctx: PlanContext): PlanVerdict {
  const raw = Array.isArray(proposal) ? proposal : null;
  if (raw === null) return refuse('plan_unsupported', 'the plan is not a list of steps');
  if (raw.length === 0) return refuse('plan_unsupported', 'the plan has no steps');
  if (raw.length > CAPS.planSteps) return refuse('plan_unsupported', `the plan has ${raw.length} steps; at most ${CAPS.planSteps}`);
  const wants: Want[] = [];
  for (const [i, s] of raw.entries()) {
    // Only these four fields are ever read. Anything else a step carries (an "effect", a "reason") is discarded unread.
    const o = (typeof s === 'object' && s !== null ? s : {}) as Record<string, unknown>;
    const verb = typeof o.verb === 'string' ? (o.verb as string) : '';
    if (!(VERBS as readonly string[]).includes(verb)) return refuse('plan_unsupported', `step ${i + 1}: the verb "${verb}" is not in the closed list`);
    if (typeof o.role !== 'string' || !KNOWN_ROLES.has(nameKey(o.role))) return refuse('plan_unsupported', `step ${i + 1}: "${String(o.role)}" is not a known role`);
    if (!(o.name === null || o.name === undefined || typeof o.name === 'string')) return refuse('plan_unsupported', `step ${i + 1}: the name is not text`);
    if (!(o.slot === null || o.slot === undefined || typeof o.slot === 'string')) return refuse('plan_unsupported', `step ${i + 1}: the slot is not text`);
    const slot = typeof o.slot === 'string' ? o.slot : null;
    if (slot !== null && !ctx.said.some((c) => nameKey(c) === nameKey(slot))) return refuse('plan_unsupported', `step ${i + 1}: the value was never said`);
    if (slot !== null && verb !== 'type') return refuse('plan_unsupported', `step ${i + 1}: only a type step carries a value`);
    wants.push({ verb: verb as Verb, role: nameKey(o.role), name: typeof o.name === 'string' ? o.name : null, slot, cls: 'model' });
  }
  // 3.3a (h): typing is refused UP FRONT where it is not available, before any press, so a plan that would fail midway never starts.
  if ((ctx.typing ?? 'allowed') === 'not_available') {
    const at = wants.findIndex((w) => w.verb === 'type' && personNeedOf({ role: w.role, name: w.name }) === null);
    if (at >= 0) return refuse('plan_unsupported', `type_not_available: step ${at + 1} types into a field, and typing is not available on this computer yet; press the keys the screen shows instead`);
  }
  // 3.3a (g): when every character of a said constant has a button on the screen, the plan presses those buttons (its press run
  // spells the constant); a type step that carries such a constant is refused.
  for (const [i, w] of wants.entries()) {
    if (w.verb === 'type' && typeof w.slot === 'string' && personNeedOf({ role: w.role, name: w.name }) === null && pressSpellable(w.slot, ctx.screen.elements)) {
      return refuse('plan_unsupported', `press_not_type: step ${i + 1} types "${w.slot}", and every character of it has a button on the screen; press those buttons one by one instead`);
    }
  }
  // (ii) a goal that already holds on the first fresh read, with acting steps to take, proves nothing: goal_vacuous
  if (ctx.goal !== null && wants.some((w) => ACTING_VERBS.has(w.verb)) && goalHolds(ctx.goal, ctx.screen)) {
    return refuse('goal_vacuous', 'the done condition is already true on the screen before any step runs, so it cannot show that the steps did anything');
  }
  // (b) coverage (section 3.3a): a said constant is covered when the goal compares it with an observed atom, or this plan
  // carries it. Each side is read from its own content; the goal's acceptance earns the plan no credit.
  const inGoal = goalConstants(ctx.goal).map(coverKey);
  for (const c of ctx.said) {
    if (!planCarries(wants, c) && !inGoal.includes(coverKey(c))) return refuse('plan_not_covering', `the plan leaves out "${c}", which the person said`);
  }
  // (f) a clear press may repeat, at most CLEAR_PRESS_BOUND presses in all, until the display reads the start state (the shell does it)
  for (const w of wants) if (w.verb === 'press' && isClearControl(w.role, w.name)) w.untilClean = CLEAR_PRESS_BOUND;
  // (d) a step on a person-only role waits for the person and is never given a value
  for (const w of wants) {
    if (personNeedOf({ role: w.role, name: w.name }) !== null) { w.personOnly = true; w.slot = null; }
  }
  // (c) order, in the existing Datalog engine: each step's precondition is seen now or produced by an earlier step's declared effect
  const declared = wants.map((w) => effectOf(w.verb, w, ctx));
  const preSeen = wants.map((w) => w.verb === 'open' || w.verb === 'scroll' || w.personOnly === true || (candidatesOf(w, ctx.screen.elements)?.length ?? 0) > 0);
  const observed = {
    step: wants.map((_, i) => [i]), pre_seen: wants.flatMap((_, i) => (preSeen[i] ? [[i]] : [])),
    reveals: wants.flatMap((_, i) => (declared[i]?.reveals ? [[i]] : [])),
  };
  const checked = checkProgram(parseProgram('ok(I) :- pre_seen(I).\nok(I) :- reveals(J), step(I), J < I.\nbad(I) :- step(I), not ok(I).'), { step: 1, pre_seen: 1, reveals: 1 }, {});
  const ev = evaluate(checked, { observed, host: {} });
  if (!ev.complete) return refuse('plan_unsupported', 'the order check hit its limit; unknown is not proven');
  const bad = ev.db.all('bad').map((t) => Number(t[0])).sort((a, b) => a - b);
  if (bad.length > 0) {
    const c4 = ctx.screen.moreBelow || (ctx.screen.surface === 'desktop' && ctx.screen.app !== null && ctx.screen.apps !== null && !ctx.screen.apps.map(nameKey).includes(nameKey(ctx.screen.app)));
    if (!c4) return refuse('plan_unsupported', `step ${bad[0]! + 1} needs something no earlier step produces and the controller cannot find`);
  }
  return { accepted: true, wants, declared };
}

export type GoalVerdict = { accepted: true; goal: GoalProgram } | { accepted: false; word: 'goal_not_covering' | 'goal_vacuous' | 'check_failed' | 'said_empty'; why: string };

/**
 * The done condition as a small Datalog program. Well formed, only over what the screen shows, not vacuous (it reads
 * an observed relation other than app/1), and covering (section 3.3a): every said constant is compared by the goal
 * against an observed atom or carried by `plan`, read from the plan's own steps. `plan` is `'with_steps'` when the
 * goal arrives in one prompt with the steps: the steps' own check (acceptT7) then decides coverage from both
 * contents, so the goal is not refused here for leaving out a constant the steps carry.
 */
export function acceptT5(proposal: unknown, said: readonly string[], plan: readonly Want[] | 'with_steps' = []): GoalVerdict {
  if (typeof proposal !== 'string' || proposal.trim() === '') return { accepted: false, word: 'check_failed', why: 'the goal is not a program text' };
  let checked;
  try { checked = checkGroundedGoal(proposal, SCREEN_OBSERVED); } catch (e) {
    if (e instanceof DatalogError) return { accepted: false, word: 'check_failed', why: e.message };
    throw e;
  }
  if (said.length === 0) return { accepted: false, word: 'said_empty', why: 'the person\'s words gave no constant to check a goal against; a goal over nothing proves nothing' };
  // (i) the goal must hold on an observed relation other than app/1
  if (![...observedRelationsRead(checked.program.clauses)].some((r) => r !== 'app')) {
    return { accepted: false, word: 'goal_vacuous', why: 'the done condition reads only the app list, which says the app exists and not that the work happened' };
  }
  if (plan !== 'with_steps') {
    const mine = programConstants(checked.program.clauses).map(coverKey);
    for (const c of said) {
      if (!mine.includes(coverKey(c)) && !planCarries(plan, c)) return { accepted: false, word: 'goal_not_covering', why: `no done condition mentions "${c}", which the person said, and the plan does not carry it` };
    }
  }
  return { accepted: true, goal: { kind: 'program', source: proposal, checked } };
}
