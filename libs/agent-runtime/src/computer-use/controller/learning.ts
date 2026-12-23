/**
 * Learning on the device (design section 3.4, row S3 of section 6). PURE: no file, no clock, no model. The key is
 * injected (`Keyer`, the device's app subkey on the CLI side), and the store lives in the CLI.
 *
 *   keyPathOf     a run that ended `done_proven`, with every acting step read back `verified`, no step chosen by the model (C6), and the
 *                 claim check read the end state as done, becomes a CANDIDATE path: its steps as verb, role, keyed name and slot
 *                 position, its goal with keyed constants, the keyed shape of the person's words and the keyed structure fingerprint of
 *                 the screen it started from. Never a typed value, never a screen text (invariant I7): every name, value and constant
 *                 is an HMAC, and a slot is a position in the run's own said constants.
 *   replayOf      the path made usable again on a fresh screen: the fingerprint must equal this screen's, and every named step must
 *                 meet exactly one element here by role and keyed name. Anything else is a mismatch (the caller retires the path).
 *   edgesForScreen the verified edges the device memory holds for this very screen, as the rungs' C5 reads them.
 *   yardstickDue  every 5th attempt of a promoted path is done the slow way on purpose (section 3.4 step 4, k = 5).
 *
 * Limits (stated, not hidden): a path is learned only when every named step's element is on the screen the run started from (a
 * single-screen path: a step whose press reveals new elements is not learned in S3); a goal is learned only when it can be judged on
 * hashes (equality only: no builtin, no number constant, no < or >); the shape is the keyed hash of the whole normalised words, said
 * constants included, because a goal such as "the display shows 42" follows from the constants and no code here can re-derive it.
 */
import { BUILTIN_NAMES, checkProgram, formatClause, parseProgram, type Atom, type Clause, type Literal, type Term } from '../../logic/datalog.js';
import { clearElementOf, isStateDependentPress, REVEALING_ROLES } from './effects.js';
import { KNOWN_ROLES } from './plan.js';
import { SCREEN_OBSERVED, goalConstKey, goalTextKey } from './rungs.js';
import { VERBS, actionKey, edgeKey, nameKey, type Cond, type Elem, type Goal, type GoalProgram, type KeyedGoalRef, type Screen, type Verb, type Want } from './types.js';

/** The device's keyed hash of a text: 64 lower-case hex. Equal text gives an equal hash on this computer and for this app only. */
export type Keyer = (text: string) => string;

/** The hash a step carries when it names no element (tier 2, or a clear step resolved on the screen by `clearElementOf`). */
export const NO_NAME = '0'.repeat(64);
/** DESIGN (section 3.4 step 4): every 5th attempt of a promoted path is a yardstick. */
export const YARDSTICK_EVERY = 5;
const HEX64 = /^[0-9a-f]{64}$/;

export interface KeyedStep {
  verb: Verb;
  /** a role of the closed role list, in clear: a role is never content */
  role: string;
  /** the keyed hash of the element's name, or NO_NAME */
  nameH: string;
  /** a type step's value: the position of a said constant of the run, never the value */
  slotRef: number | null;
  /** a clear step (3.3a (f)): pressed until the display reads the start state, at most this many presses */
  untilClean: number | null;
}
export type KeyedGoal =
  | { kind: 'text'; textH: string; exceptButtons: boolean }
  | { kind: 'dl'; skeleton: string };
export interface KeyedPath { id: string; shape: string; fp: string; steps: KeyedStep[]; goal: KeyedGoal }
/** A path as the device memory holds it: `uses` counts the successful attempts recorded for it (the first one promotes it). */
export interface StoredPath extends KeyedPath { status: 'candidate' | 'promoted'; uses: number }

const nameH = (k: Keyer, name: unknown): string => k('name|' + nameKey(name));

/** The keyed shape of the person's words (the words, normalised, said constants included). */
export const shapeOf = (words: string, k: Keyer): string => k('shape|' + nameKey(words));

/**
 * The keyed structure fingerprint of a screen: the role and name of every element an act can name (it has a ref), without values and
 * without the state-dependent controls (a clear key renames itself: macOS Calculator's C and AC). Content-free: no value is read.
 */
export function fingerprintOf(elements: readonly Elem[], k: Keyer): string {
  const rows = new Set<string>();
  for (const e of elements) {
    if (typeof e.ref !== 'string' || e.ref === '' || isStateDependentPress(e.role, e.name)) continue;
    rows.add(JSON.stringify([nameKey(e.role), nameKey(e.name)]));
  }
  return k('fp|' + JSON.stringify([...rows].sort()));
}

// ----- goals --------------------------------------------------------------------------------------------------------------------
export type KeyedGoalResult = { ok: true; goal: KeyedGoal } | { ok: false; why: string };
const SKELETON_MAX = 2000;

/** A goal as hashes, or why it cannot be judged on hashes (then nothing is learned from the run). */
export function keyGoal(goal: Goal | null, k: Keyer): KeyedGoalResult {
  if (goal === null) return { ok: false, why: 'the run held no goal' };
  if (goal.kind === 'keyed') return { ok: false, why: 'the goal is already a learned one' };
  if (goal.kind === 'element_absent') return { ok: false, why: 'an absence goal is not learned yet' };
  if (goal.kind === 'text_equals') {
    if (goal.onlyRoles !== undefined) return { ok: false, why: 'a goal limited to roles is not learned yet' };
    const ex = goal.exceptRoles ?? [];
    if (!(ex.length === 0 || (ex.length === 1 && ex[0] === 'button'))) return { ok: false, why: 'a goal that skips roles other than button is not learned yet' };
    return { ok: true, goal: { kind: 'text', textH: goalTextKey(k, goal.text), exceptButtons: ex.length === 1 } };
  }
  return keyProgram(goal, k);
}

function keyProgram(goal: GoalProgram, k: Keyer): KeyedGoalResult {
  const preds = new Map<string, string>();
  const predName = (p: string): string | null => {
    if (p === 'done' || Object.hasOwn(SCREEN_OBSERVED, p)) return p;
    if (BUILTIN_NAMES.includes(p)) return null;
    if (!preds.has(p)) preds.set(p, `p${preds.size}`);
    return preds.get(p)!;
  };
  const out: Clause[] = [];
  for (const c of goal.checked.program.clauses) {
    const vars = new Map<string, string>();
    let refused: string | null = null;
    const term = (t: Term): Term => {
      if (t.kind === 'var') {
        if (/^_\d*$/.test(t.name)) return { kind: 'var', name: '_0' };
        if (!vars.has(t.name)) vars.set(t.name, `V${vars.size}`);
        return { kind: 'var', name: vars.get(t.name)! };
      }
      if (typeof t.value === 'number') { refused = 'the goal holds a number constant, which cannot be judged on hashes'; return t; }
      return { kind: 'const', value: goalConstKey(k, t.value) };
    };
    const atom = (a: Atom): Atom => {
      const p = predName(a.pred);
      if (p === null) { refused = `the goal uses the builtin ${a.pred}, which cannot be judged on hashes`; return a; }
      return { pred: p, args: a.args.map(term) };
    };
    const lit = (l: Literal): Literal => {
      if (l.kind === 'atom') return { kind: 'atom', atom: atom(l.atom), negated: l.negated };
      if (l.op !== '=' && l.op !== '!=') refused = `the goal compares with ${l.op}, which cannot be judged on hashes`;
      return { kind: 'cmp', op: l.op, left: term(l.left), right: term(l.right) };
    };
    const clause: Clause = { head: atom(c.head), body: c.body.map(lit), line: c.line };
    if (refused !== null) return { ok: false, why: refused };
    out.push(clause);
  }
  const skeleton = out.map(formatClause).join(' ');
  if (skeleton.length > SKELETON_MAX) return { ok: false, why: 'the goal is longer than a learned goal may be' };
  if (skeletonProblem(skeleton) !== null) return { ok: false, why: 'the goal did not reduce to hashes and fixed names' };
  try { checkProgram(parseProgram(skeleton), SCREEN_OBSERVED, {}); } catch { return { ok: false, why: 'the goal as hashes is not a well-formed program' }; }
  return { ok: true, goal: { kind: 'dl', skeleton } };
}

/**
 * The one rule of what a stored goal skeleton may hold (the CLI's fact check uses the same tokens): the relation names of the screen,
 * done, renamed helpers p0.., renamed variables V0.., `_`, `not`, quoted 64-hex hashes, and Datalog punctuation. No other word, so no
 * screen text, name or value can ride in it.
 */
export function skeletonProblem(s: unknown): string | null {
  if (typeof s !== 'string' || s === '' || s.length > SKELETON_MAX) return 'not a short skeleton';
  const rest = s.replace(/"[0-9a-f]{64}"/g, '').replace(/\b(?:done|elem|state|app|not|p\d{1,2}|V\d{1,2})\b/g, '').replace(/[ (),.:\-!=_]/g, '');
  return rest === '' ? null : 'a word outside the fixed list';
}

/** A stored goal as the controller reads it: the inner goal's constants are hashes, judged on the hashed screen. */
export function goalOfKeyed(g: KeyedGoal, k: Keyer): KeyedGoalRef | null {
  if (g.kind === 'text') {
    if (!HEX64.test(g.textH)) return null;
    const inner: Cond = { kind: 'text_equals', text: g.textH, ...(g.exceptButtons ? { exceptRoles: ['button'] } : {}) };
    return { kind: 'keyed', inner, key: k };
  }
  if (skeletonProblem(g.skeleton) !== null) return null;
  try {
    const checked = checkProgram(parseProgram(g.skeleton), SCREEN_OBSERVED, {});
    return { kind: 'keyed', inner: { kind: 'program', source: g.skeleton, checked }, key: k };
  } catch { return null; }
}

// ----- paths --------------------------------------------------------------------------------------------------------------------
export interface LearnInput {
  words: string;
  said: readonly string[];
  /** the plan as it was accepted (T7, a procedure or a caller's plan), before any clear repeat was inserted */
  accepted: readonly Want[] | null;
  goal: Goal | null;
  /** the screen the run started from */
  first: Screen | null;
  word: string;
  claimTruth: 'done' | 'not_done' | 'unread';
  steps: ReadonlyArray<{ rung: string; verdict: string }>;
}
export type LearnResult = { ok: true; path: KeyedPath } | { ok: false; why: string };

/** A run as a candidate path, or why nothing is learned from it (section 3.4 steps 2 and 6). */
export function keyPathOf(r: LearnInput, k: Keyer): LearnResult {
  if (r.word !== 'done_proven') return { ok: false, why: 'the run did not end done_proven' };
  if (r.claimTruth !== 'done') return { ok: false, why: 'the claim check did not read the end state as done' };
  if (r.steps.length === 0) return { ok: false, why: 'the run pressed nothing' };
  if (r.steps.some((s) => s.verdict !== 'verified')) return { ok: false, why: 'a step was not read back verified' };
  if (r.steps.some((s) => s.rung === 'C6')) return { ok: false, why: 'a step was chosen by the model, not by the rules' };
  if (r.accepted === null || r.accepted.length === 0) return { ok: false, why: 'the run held no accepted plan' };
  if (r.first === null) return { ok: false, why: 'the first screen was not read' };
  const steps: KeyedStep[] = [];
  for (const w of r.accepted) {
    if (!(VERBS as readonly string[]).includes(w.verb) || w.verb === 'navigate' || w.verb === 'scroll') return { ok: false, why: `a ${w.verb} step is not learned yet` };
    if (!KNOWN_ROLES.has(nameKey(w.role))) return { ok: false, why: 'a step has a role outside the known list' };
    if (w.personOnly === true) return { ok: false, why: 'a step is the person\'s' };
    if (w.verb !== 'open' && REVEALING_ROLES.has(nameKey(w.role))) return { ok: false, why: 'a step reveals new elements; only single-screen paths are learned yet' };
    let slotRef: number | null = null;
    if (w.verb === 'type') {
      const i = typeof w.slot === 'string' ? r.said.findIndex((s) => nameKey(s) === nameKey(w.slot)) : -1;
      if (i < 0) return { ok: false, why: 'a typed value is not a said constant' };
      slotRef = i;
    }
    const clear = w.untilClean !== undefined;
    if (!clear && w.verb !== 'open' && w.name !== null && w.name !== undefined) {
      const hits = r.first.elements.filter((e) => nameKey(e.role) === nameKey(w.role) && nameKey(e.name) === nameKey(w.name));
      if (hits.length !== 1) return { ok: false, why: 'a step\'s element is not exactly one element on the first screen; only single-screen paths are learned yet' };
    }
    steps.push({ verb: w.verb, role: nameKey(w.role), nameH: clear || w.name === null || w.name === undefined ? NO_NAME : nameH(k, w.name), slotRef, untilClean: clear ? w.untilClean! : null });
  }
  const g = keyGoal(r.goal, k);
  if (!g.ok) return { ok: false, why: g.why };
  const shape = shapeOf(r.words, k);
  const fp = fingerprintOf(r.first.elements, k);
  const id = k('path|' + JSON.stringify([shape, fp, steps, g.goal]));
  return { ok: true, path: { id, shape, fp, steps, goal: g.goal } };
}

export type ReplayResult = { ok: true; plan: Want[]; goal: KeyedGoalRef } | { ok: false; why: string };

/**
 * The stored path as a plan on this fresh screen (section 3.3a step 2, the C2 rung's input). A mismatch (the fingerprint differs, a
 * named step meets no element or more than one, the goal cannot be read) is returned with its reason; the caller retires the path.
 */
export function replayOf(p: KeyedPath, screen: Screen, ctx: { app: string; said: readonly string[]; words: string }, k: Keyer): ReplayResult {
  if (p.shape !== shapeOf(ctx.words, k)) return { ok: false, why: 'the path was learned for other words' };
  if (p.fp !== fingerprintOf(screen.elements, k)) return { ok: false, why: 'the screen\'s structure is not the one the path was learned on' };
  const goal = goalOfKeyed(p.goal, k);
  if (goal === null) return { ok: false, why: 'the learned goal cannot be read' };
  const plan: Want[] = [];
  for (const [i, s] of p.steps.entries()) {
    const slot = s.slotRef === null ? null : ctx.said[s.slotRef];
    if (s.slotRef !== null && slot === undefined) return { ok: false, why: `step ${i + 1}'s value has no said constant at its position` };
    if (s.verb === 'open') {
      if (s.nameH !== nameH(k, ctx.app)) return { ok: false, why: `step ${i + 1} opens another app` };
      plan.push({ verb: 'open', role: s.role, name: ctx.app, slot: null });
      continue;
    }
    if (s.untilClean !== null) {
      const c = clearElementOf(screen.elements);
      if (c === null) return { ok: false, why: `step ${i + 1} clears, and the screen shows no clear control` };
      plan.push({ verb: s.verb, role: c.role, name: c.name, slot: null, untilClean: s.untilClean });
      continue;
    }
    if (s.nameH === NO_NAME) { plan.push({ verb: s.verb, role: s.role, name: null, slot: slot ?? null }); continue; }
    const hits = screen.elements.filter((e) => nameKey(e.role) === s.role && nameH(k, e.name) === s.nameH);
    if (hits.length !== 1) return { ok: false, why: `step ${i + 1} meets ${hits.length === 0 ? 'no element' : 'more than one element'} on this screen` };
    plan.push({ verb: s.verb, role: hits[0]!.role, name: hits[0]!.name, slot: slot ?? null });
  }
  return { ok: true, plan, goal };
}

/** The keyed hash an edge is stored under (the edge's key holds a name in clear, so only its hash leaves the run). */
export const edgeHashOf = (stateKey: string, a: Parameters<typeof actionKey>[0], k: Keyer): string => k('edge|' + edgeKey(stateKey, a));

/** The verified edges of the device memory that start on this very screen, keyed as the rungs' C5 looks them up. */
export function edgesForScreen(screen: Screen, stored: ReadonlyMap<string, string>, k: Keyer): Record<string, string> {
  const out: Record<string, string> = {};
  if (stored.size === 0) return out;
  for (const e of screen.elements) {
    if (typeof e.ref !== 'string' || e.ref === '') continue;
    const a = { verb: 'press' as const, role: e.role, name: e.name ?? null, href: e.href ?? null };
    const to = stored.get(edgeHashOf(screen.stateKey, a, k));
    if (to !== undefined) out[edgeKey(screen.stateKey, a)] = to;
  }
  return out;
}

/** Is the next attempt of this promoted path a yardstick (done the slow way, the path not used)? Attempt n is uses (the trial promoted it). */
export const yardstickDue = (p: Pick<StoredPath, 'status' | 'uses'>): boolean => p.status === 'promoted' && p.uses > 0 && p.uses % YARDSTICK_EVERY === 0;

// ----- what the device memory does with a run (the CLI maps these to store facts) ---------------------------------------------
/** The path to hold for a run: the promoted one with the most uses, else the newest candidate. On its yardstick attempt it is not used. */
export function pickPath(paths: readonly StoredPath[]): { path: StoredPath | null; yardstick: boolean } {
  const promoted = paths.filter((p) => p.status === 'promoted').sort((a, b) => b.uses - a.uses);
  const held = promoted[0] ?? paths.filter((p) => p.status === 'candidate').at(-1) ?? null;
  if (held === null) return { path: null, yardstick: false };
  if (yardstickDue(held)) return { path: held, yardstick: true };
  return { path: held, yardstick: false };
}

export interface LearningOps {
  /** retire this path at once (a mismatch or a failed claim check) */
  retire: string | null;
  /** record one attempt of the held path: `trial` promotes a candidate, `replayed` counts a promoted use, `yardstick` the slow way */
  use: { pathId: string; outcome: 'trial' | 'replayed' | 'yardstick' } | null;
  /** write this candidate (a run that used no held path) */
  candidate: KeyedPath | null;
  edges: ReadonlyArray<{ edge: string; to: string }>;
}

/** The writes one run asks of the device memory. `held` is the path the run was given (or held back on a yardstick). */
export function learningOps(held: StoredPath | null, l: import('./desktop-shell.js').ShellLearning): LearningOps {
  const ops: LearningOps = { retire: null, use: null, candidate: null, edges: l.edges };
  if (held !== null && (l.outcome === 'mismatch' || l.outcome === 'claim_failed')) ops.retire = held.id;
  if (held !== null && l.outcome === 'replayed') ops.use = { pathId: held.id, outcome: held.status === 'candidate' ? 'trial' : 'replayed' };
  if (held !== null && l.outcome === 'yardstick') ops.use = { pathId: held.id, outcome: 'yardstick' };
  if (l.candidate !== null && l.candidate.id !== held?.id) ops.candidate = l.candidate;
  return ops;
}
