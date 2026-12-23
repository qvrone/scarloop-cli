/**
 * The parent run's remaining budget, shared with the crew children it delegates to.
 *
 * `Agent.run` puts one lease on the context its tool calls see. `crew.delegate`
 * reads it to size a child (spend no larger than what the parent has left, and
 * no time past the parent's deadline) and charges the child's spend back, so
 * the next child, and the parent's own loop, see what is left after it.
 *
 * Closures only: the lease serialises as `{}`, so a context copied into a log
 * or a row carries no numbers and no handle.
 */
export interface RunBudgetLease {
  /** Epoch ms after which the parent's wall clock is spent. */
  deadlineAt(): number;
  /** Spend units (tokens) the parent has left, children's charges included. Never negative. */
  remainingSpend(): number;
  /** Adds a child's spend to the parent's. Ignores anything not a finite positive number. */
  charge(units: number): void;
  /** Child spend charged since the last take: the parent adds it to the step that ran the child. */
  takeCharged(): number;
  /**
   * Holds `units` out of `remainingSpend` while a child runs, so children running at the same time share what the
   * parent has left instead of each being sized to all of it. Returns the release (idempotent).
   */
  reserve?(units: number): () => void;
}

export function createRunBudgetLease(input: {
  maxSpend: number;
  /** The parent's own spend so far (its model calls). */
  spent: () => number;
  deadlineAt: () => number;
}): RunBudgetLease {
  let charged = 0;
  let untaken = 0;
  let reserved = 0;
  return {
    deadlineAt: () => input.deadlineAt(),
    remainingSpend: () => Math.max(0, input.maxSpend - input.spent() - charged - reserved),
    reserve: (units) => {
      const held = Number.isFinite(units) && units > 0 ? units : 0;
      reserved += held;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reserved -= held;
      };
    },
    charge: (units) => {
      if (!Number.isFinite(units) || units <= 0) return;
      charged += units;
      untaken += units;
    },
    takeCharged: () => {
      const out = untaken;
      untaken = 0;
      return out;
    },
  };
}

/** What a child may use, from the parent's lease; `null` when the parent has nothing left. */
export function childBudgetFromLease(
  lease: RunBudgetLease | undefined,
  defaults: { maxSpend: number; timeoutMs: number },
  now: number = Date.now(),
): { maxSpend: number; timeoutMs: number } | null {
  if (!lease) return { ...defaults };
  const maxSpend = Math.min(defaults.maxSpend, lease.remainingSpend());
  const timeoutMs = Math.min(defaults.timeoutMs, lease.deadlineAt() - now);
  if (!(maxSpend > 0) || !(timeoutMs > 0)) return null;
  return { maxSpend, timeoutMs: Math.floor(timeoutMs) };
}
