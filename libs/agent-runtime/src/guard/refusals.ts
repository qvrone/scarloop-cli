/**
 * GD-3 — why the guard refuses digit text, and its work budget (BAR C2, C6).
 *
 * The guard never chooses between competing readings of digits. When two
 * candidate identifiers overlap, when a labelled value stops at a bound, or
 * when a candidate edge splits a digit run, the request is refused before any
 * token is allocated and before the provider is called. Errors carry offsets,
 * kinds and rule ids, never a value.
 */

import type { GuardFinding } from './detect.js';

export type GuardRefusal = 'overlap' | 'label_bound' | 'split_run';

/** Digit text the guard cannot replace whole without choosing a reading. */
export class GuardAmbiguousError extends Error {
  constructor(readonly refusal: GuardRefusal, readonly findings: readonly GuardFinding[]) {
    super(`GUARD_AMBIGUOUS: ${refusal}: ${findings.length} identifier candidate(s) cannot be replaced whole`);
    this.name = 'GuardAmbiguousError';
  }
}

/** Candidate identifier windows allowed in one request. More is refused, not scanned on. */
export const MAX_GUARD_CANDIDATES = 256;

export class GuardBudgetError extends Error {
  constructor() {
    super(`GUARD_WORK_BUDGET: more than ${MAX_GUARD_CANDIDATES} identifier candidates in one request`);
    this.name = 'GuardBudgetError';
  }
}

/** One per request: every candidate found spends one. */
export class GuardBudget {
  constructor(private remaining: number = MAX_GUARD_CANDIDATES) {}

  spend(n = 1): void {
    this.remaining -= n;
    if (this.remaining < 0) throw new GuardBudgetError();
  }
}
