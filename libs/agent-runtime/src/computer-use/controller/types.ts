/**
 * The typed facts of the NeSy computer-use controller. PURE: nothing in this folder reads a file, the network, a
 * clock or a model. The language model is a port the caller injects (triggers.ts); in S1 only fakes use it.
 *
 * Every fact the controller reads is listed here. `ControllerFacts` is a CLOSED shape: `assertFactsShape` refuses any
 * extra key, so a recorded action (or anything the model wrote) cannot ride in beside the facts (invariants I3, I4).
 */
import type { SourceClass } from '../../logic/datalog.js';

/** The closed verbs of a plan or an action (section 3.3a step 3a). */
export const VERBS = Object.freeze(['open', 'press', 'type', 'read', 'navigate', 'scroll'] as const);
export type Verb = (typeof VERBS)[number];

/** The closed trigger names of lm_trigger@1 (section 3.3). */
export const TRIGGER_IDS = Object.freeze(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'] as const);
export type TriggerId = (typeof TRIGGER_IDS)[number];

/** The closed rung names of controller_rungs@1. C6 asks the model through a trigger, C7 stops. */
export const RUNGS = Object.freeze(['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'] as const);
export type RungId = (typeof RUNGS)[number];
export type ActingRung = 'C2' | 'C3' | 'C4' | 'C5';

/** The closed stop words (section 3.5). */
export const STOP_WORDS = Object.freeze([
  'done_proven', 'needs_person', 'no_trigger', 'plan_not_covering', 'plan_unsupported', 'goal_not_covering', 'goal_vacuous', 'not_allowed',
  'model_unavailable', 'model_cap', 'step_cap', 'no_progress', 'outcome_unknown', 'not_delivered', 'no_facts_for_screen',
  'check_failed', 'said_empty', 'not_built', 'lease_lost', 'switch_off',
  // -addendum-1 AD12: a watched press met the closed surprise list; the run's desktop steps stop.
  'surprise',
] as const);
export type StopWord = (typeof STOP_WORDS)[number];

/** What a read-back says about one acting step. */
export const VERDICTS = Object.freeze(['verified', 'outcome_unknown', 'differs', 'refused', 'not_delivered'] as const);
export type Verdict = (typeof VERDICTS)[number];

/** DESIGN caps (section 3.3, 3.5); never tuned to a result. */
export const CAPS = Object.freeze({ modelCalls: 12, steps: 60, t4InARow: 2, planSteps: 8 });

/** Unicode format characters (Cf): bidi marks (U+200E/F, U+202A-E, U+2066-9), zero-width space and joiners, word joiner, BOM, soft hyphen. Invisible, so never part of what a reader sees. */
const BIDI = /\p{Cf}/gu;
/** A name as the rules compare it: NFKC, no format characters, lower case, one space between words, no trailing dot. The one canonical form: facts, goal constants, coverage and read-back all use it. */
export function nameKey(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).normalize('NFKC').replace(BIDI, '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/\.$/, '');
}

/** One element the adapter's snapshot (accessibility tree or DOM) showed, redacted first. Class: seen. */
export interface Elem { ref?: string; role: string; name: string | null; value?: string | null; href?: string | null; state?: string[]; path?: string[] }

/** The screen as role / name / keyed state (3.1: `elem`, `state`, `app`, `window`). */
export interface Screen {
  surface: 'desktop' | 'browser';
  /** A keyed hash of the screen's structure, never its content. */
  stateKey: string;
  elements: readonly Elem[];
  /** Names of the apps that are open (desktop), or null when the surface has none. */
  apps: readonly string[] | null;
  /** The app the task works in (desktop), or null. */
  app: string | null;
  /** The page is cut off: more of it can be read by scrolling (browser). */
  moreBelow: boolean;
}

/** A step of a plan: a wish, never a target (section 3.3a step 4). `cls` is `model` until C3 resolves it on `seen` facts. */
export interface Want { verb: Verb; role: string; name: string | null; /** a said constant to type */ slot?: string | null; /** a learned step points at a said constant by position */ slotRef?: number; /** the step touches something only the person may do */ personOnly?: boolean; /** set by code on a clear press (3.3a (f)): press it again, at most this many presses in all, until the display reads the start state */ untilClean?: number; cls?: SourceClass }

/** A goal the screen can decide by itself. */
export type Cond =
  | { kind: 'text_equals'; text: string; exceptRoles?: readonly string[]; onlyRoles?: readonly string[] }
  | { kind: 'element_absent'; role: string };
/** A goal as an accepted Datalog program (T5): `done` is proven from the observed relations only. */
export interface GoalProgram { kind: 'program'; source: string; checked: import('../../logic/datalog.js').CheckedProgram }
/**
 * A goal learned on this computer, held as keyed hashes only (learning.ts `keyGoal`). Its constants are hashes under
 * the app's key, so it is judged against the screen with every role, name and value hashed by the same key (rungs.ts
 * `keyedScreen`). It holds no text, so it can never be read back as a value, and it covers no said constant (plan.ts
 * `goalConstants`).
 */
export interface KeyedGoalRef { kind: 'keyed'; inner: Cond | GoalProgram; key: (text: string) => string }
export type Goal = Cond | GoalProgram | KeyedGoalRef;

/** Memory from earlier runs on this computer (3.4): promoted paths and verified edges. Never a typed value. */
export interface Memory { paths: readonly (readonly Want[])[]; edges: Readonly<Record<string, string>> }

/** The action the controller chose (what `computer_use.act` or the browser adapter's `perform` will be handed). */
export interface Action { verb: Verb; role: string; name: string | null; href?: string | null; ref?: string | null; /** from a said constant only */ value?: string | null }

export interface HistoryEntry {
  stateKey: string; verdict: Verdict;
  /** the action the controller itself chose, when known */ action?: Action;
  /** a T4 recovery move: it never counts as a step of the plan */ recovery?: boolean;
}

/** Counters of this run, kept by the caller. */
export interface RunCounters { modelCalls: number; t4InARow: number }

export interface ControllerFacts {
  screen: Screen;
  /** The `said` constants (code-made, section 3.3a step 1). */
  said: readonly string[];
  goal: Goal | null;
  plan: readonly Want[];
  memory: Memory;
  history: readonly HistoryEntry[];
  run: RunCounters;
}

const FACT_KEYS = ['screen', 'said', 'goal', 'plan', 'memory', 'history', 'run'] as const;

/** The facts are a closed shape. A key outside it is a fault, not a fact. */
export function assertFactsShape(facts: unknown): asserts facts is ControllerFacts {
  if (typeof facts !== 'object' || facts === null) throw new FactsShapeError('facts must be an object');
  const extra = Object.keys(facts).filter((k) => !(FACT_KEYS as readonly string[]).includes(k));
  if (extra.length > 0) throw new FactsShapeError(`unknown fact key: ${extra.join(', ')}`);
  for (const k of FACT_KEYS) if (!(k in facts)) throw new FactsShapeError(`missing fact: ${k}`);
}
export class FactsShapeError extends Error { constructor(message: string) { super(message); this.name = 'FactsShapeError'; } }

/** The key an edge is stored and looked up under: the screen's keyed hash and the action's role, name and verb. */
export function actionKey(a: Pick<Action, 'verb' | 'role' | 'name' | 'href'>): string {
  let path = '';
  if (typeof a.href === 'string' && a.href !== '') { try { path = new URL(a.href, 'https://placeholder.invalid').pathname; } catch { path = ''; } }
  return `${a.verb}|${nameKey(a.role)}|${nameKey(a.name)}|${path}`;
}
export const edgeKey = (stateKey: string, a: Pick<Action, 'verb' | 'role' | 'name' | 'href'>): string => `${stateKey}|${actionKey(a)}`;
