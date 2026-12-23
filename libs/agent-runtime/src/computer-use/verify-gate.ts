/**
 * Stage 3 — the expected-effect gate. Architecture spec §5: "Every action must
 * declare its expected effect. An action with no expected effect cannot be
 * verified, and an unverifiable action in a committing flow is refused."
 *
 * Bar item 1 (`evals/BAR-2026-09-17-computer-use-stage-3-verification.md`):
 * the refusal must not be bypassable by configuration. The way this file makes
 * that true is structural, not a runtime check that could be forgotten: the
 * gate function takes exactly one parameter and it has no options/flags field.
 * There is nowhere to put a bypass, because there is nowhere to put anything.
 */
import type { ElementSelector, ExpectedEffect } from './verify.js';

export interface ActionDeclaration {
  verb: string;
  target: ElementSelector;
  payload?: string;
  expectedEffect: ExpectedEffect;
}

/**
 * What a caller has BEFORE the gate has confirmed an effect was declared.
 * `expectedEffect` is optional-or-null here on purpose, so "forgot to declare
 * it" and "explicitly declared nothing" are both representable --- and, per the
 * bar, both refused identically.
 */
export type ProposedAction = Omit<ActionDeclaration, 'expectedEffect'> & {
  expectedEffect?: ExpectedEffect | null;
};

/** Distinct type so a caller can distinguish "refused: no effect" from any other failure. */
export class UnverifiableActionError extends Error {
  constructor(action: ProposedAction) {
    super(
      `Action '${action.verb}' on ${action.target.role} "${action.target.name}" has no declared ` +
        'expected effect. An unverifiable action cannot be governed and is refused.',
    );
    this.name = 'UnverifiableActionError';
  }
}

/**
 * The gate. Refuses by throwing --- not by returning a falsy/error-shaped value a caller could accidentally ignore,
 * which is how a silent no-op keeps happening elsewhere in this codebase. A refusal here must stop the committing
 * flow, not just annotate it.
 *
 * Deliberately: ONE parameter, no second `options` argument. Proven in
 * `verify-gate.spec.ts` that no field smuggled onto the input object changes
 * the outcome --- the function reads exactly `expectedEffect` and nothing else.
 */
export function requireExpectedEffect(action: ProposedAction): ActionDeclaration {
  if (action.expectedEffect === undefined || action.expectedEffect === null) {
    throw new UnverifiableActionError(action);
  }
  return action as ActionDeclaration;
}
