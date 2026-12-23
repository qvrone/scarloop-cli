/**
 * Goal sanity probes (SatLM idea): before a goal is accepted, try it in worlds built only from what is known BEFORE
 * anything happens. No model call; the engine's own prover decides. Generic over any observed schema (the backend's
 * called/read/confirmed/wrote, the CLI's ran/changed/read, the QA relations): a world is just relation -> tuples.
 *
 *   (a) the EMPTY world, no observed fact at all. A goal proven there is already true before any work: too loose.
 *   (b) the STATED world, holding only what the request names (its tools, its stated values). A goal NOT provable
 *       there can never pass: the model asked for something the request does not say, or something unreachable.
 *
 * Both are ADVICE (the caller shows them to the model, like the other goal-lint rules); neither refuses a goal.
 * A probe that cannot finish (a limit) says nothing: unknown is not a warning.
 */
import { proveGoal, type CheckedProgram, type Tuple } from './datalog.js';

export type ProbeWorld = Readonly<Record<string, readonly Tuple[]>>;

const proven = (checked: CheckedProgram, world: ProbeWorld, goal: string): boolean | null => {
  const v = proveGoal(checked, { observed: world, host: {} }, goal);
  return v.status === 'unknown' ? null : v.status === 'proven';
};

/** (a) Is the goal already true when nothing has been observed? */
export function provenInEmptyWorld(checked: CheckedProgram, goal = 'done'): boolean {
  return proven(checked, {}, goal) === true;
}

/** (b) Is the goal provable in a world holding only what the request states? null: not asked. */
export function provableInStatedWorld(checked: CheckedProgram, world: ProbeWorld | undefined, goal = 'done'): boolean | null {
  return world ? proven(checked, world, goal) : null;
}

/**
 * The backend schema's stated world: each named tool was called and confirmed, and each field the tool has carries
 * each stated value (and the request's own words, so a wording condition can be met). Bounded; nothing is invented
 * beyond what the person wrote and the tool's own field names.
 */
export function backendStatedWorld(
  tools: readonly string[], request: string, values: readonly string[], fieldsOf: (tool: string) => readonly string[] | null,
): ProbeWorld {
  const wrote: Tuple[] = [];
  // Both as written and lower-cased: a real world is held in one normal form, and `contains` is case-sensitive.
  const words = [...values, request];
  const candidates: Array<string | number> = [...new Set([...words, ...words.map((w) => w.toLowerCase())])];
  for (const v of values) if (v.trim() !== '' && !Number.isNaN(Number(v))) candidates.push(Number(v));
  for (const tool of tools) for (const f of (fieldsOf(tool) ?? []).slice(0, 60)) for (const v of candidates) wrote.push([tool, f, v]);
  return { called: tools.map((t) => [t, 'success']), confirmed: tools.map((t) => [t]), wrote: wrote.slice(0, 4000), read: [] };
}

/** The two findings' words. */
export const EMPTY_WORLD_FINDING = 'your goal is already true before anything happens (with nothing observed it is proven), so it checks nothing: add a condition that needs an action or a result to have been seen';
export const STATED_WORLD_FINDING = 'your goal cannot be met even when every action and value the request names has happened, so it asks for something the request does not say: check each condition against the request';

/** Plain-words findings for the lint. Empty: both probes are quiet (or not asked). */
export function probeFindings(checked: CheckedProgram, statedWorld?: ProbeWorld): string[] {
  const out: string[] = [];
  if (provenInEmptyWorld(checked)) out.push(EMPTY_WORLD_FINDING);
  if (provableInStatedWorld(checked, statedWorld) === false) out.push(STATED_WORLD_FINDING);
  return out;
}
