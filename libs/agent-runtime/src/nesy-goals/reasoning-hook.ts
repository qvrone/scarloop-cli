/**
 * The types that let a run hand its final goal facts to the report's wrapper.
 *
 * The hook travels in the run options, set per run by the outer wrapper (`withReasoningReport`), never in
 * `NesyGoalsOptions` (built once per gateway). It is called once, in `wrapRun`'s `finally`, before the session is
 * deleted, and on the early-return path (no run key, a key in flight) where no session exists. It never changes the
 * steering path: it is only called when the options carry it, it is called inside a try that swallows every error, and
 * it receives copies.
 */
import type { CheckedProgram } from '../logic/datalog.js';
import type { GoalFacts } from './observed.js';
import type { ReasoningSnapshot } from './reasoning-schema.js';

/** `judged`: a goal was accepted. `no_goal`: a session existed and none was accepted. `no_key` / `in_flight`: no session. */
export type ReasoningInnerState = 'judged' | 'no_goal' | 'no_key' | 'in_flight';

export interface ReasoningFinalInput {
  state: ReasoningInnerState;
  /** The accepted goal (state `judged`). */
  checked?: CheckedProgram;
  /** Its revision count (0 for the first accepted program). */
  goalRevision?: number;
  /** The facts observed by the end of the run. */
  facts?: GoalFacts;
  /** The person's request, as the goal lint reads it. */
  request?: string;
  /** Each tool's required and accepted fields (dotted), from the run's tool list; the goal lint's and the registry's input. */
  required?: ReadonlyMap<string, readonly string[]>;
  fields?: ReadonlyMap<string, readonly string[]>;
  /** How many `goal_set` calls the engine refused, and the last refusal's sentence. */
  refusals: number;
  lastRefusal?: string;
}

/**
 * `goal_accepted` (RS3): `goal_set` accepted a goal (every revision), with the facts observed so far; the run goes on, and the
 * hook is called after the handler has built its own answer, never before. `final`: the run's last word, once, as before.
 */
export type ReasoningStageName = 'goal_accepted' | 'final';
export type ReasoningHook = (stage: ReasoningStageName, input: ReasoningFinalInput) => void;

/**
 * How the caller's transaction treats an error, so the words of a `stopped` report do not claim a rollback that did
 * not happen (or deny one that did). Set by the callers that know (the two `/run` routes, which run inside
 * `runAgentInWorkspace`); absent, the words are neutral.
 */
export interface ReasoningPolicy {
  /** The run's own database changes are undone when it throws. */
  rollsBackOnError: boolean;
  /** A workspace budget refusal commits them instead. */
  commitsOnBudgetStop: boolean;
}

export type { ReasoningSnapshot };
