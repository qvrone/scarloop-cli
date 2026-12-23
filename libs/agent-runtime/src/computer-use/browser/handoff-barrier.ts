import { HANDOFF_LIMITS } from './handoff.js';

/**
 * FD-4b — the run barrier.
 *
 * While the person holds a browser of this run (a sign-in, code, key, payment
 * or consent step), the run's next tool call waits for them, bounded, and does
 * not run if they still hold it. The check is supplied by the backend (the
 * hand-off store, RLS-scoped); this module only decides the verdict.
 */

export interface HandoffScope {
  workspaceId: string;
  userId: string;
  /** The run whose browser hand-off holds the call; null means "any run of this user". */
  runId: string | null;
}

/** Number of OPEN hand-offs in the scope. Throws when it cannot tell. */
export type OpenHandoffCount = (scope: HandoffScope) => Promise<number>;

export interface HandoffBarrierConfig {
  check: OpenHandoffCount;
  /** Poll interval while held. */
  pollMs?: number;
  /** Upper bound of one hold; defaults to the CU-3b agent wait. */
  maxWaitMs?: number;
}

export const HANDOFF_BARRIER_POLL_MS = 1000;

/** `clear`: nothing open (or it closed in time). `open`: still held at the bound or aborted. `unknown`: the check failed. */
export interface HoldOutcome {
  verdict: 'clear' | 'open' | 'unknown';
  waitedMs: number;
}

let config: HandoffBarrierConfig | null = null;

/** Process-wide. Set by computer-use registration; null means no hand-off can exist. */
export function setHandoffBarrier(next: HandoffBarrierConfig | null): void {
  config = next;
}

export function currentHandoffBarrier(): HandoffBarrierConfig | null {
  return config;
}

/**
 * Holds one tool call while its run has an open hand-off. `budgetMs` is what
 * the step may still spend on holds; the bound is the smaller of it and
 * `maxWaitMs`. Fails closed: a check that throws is `unknown`, never `clear`.
 */
export async function holdUntilClear(
  scope: HandoffScope,
  cfg: HandoffBarrierConfig,
  budgetMs: number = HANDOFF_LIMITS.agentWaitMs,
  signal?: AbortSignal,
): Promise<HoldOutcome> {
  const started = Date.now();
  let count: number;
  try {
    count = await cfg.check(scope);
  } catch {
    return { verdict: 'unknown', waitedMs: 0 };
  }
  if (count === 0) return { verdict: 'clear', waitedMs: 0 };

  const bound = Math.max(0, Math.min(budgetMs, cfg.maxWaitMs ?? HANDOFF_LIMITS.agentWaitMs));
  const pollMs = cfg.pollMs ?? HANDOFF_BARRIER_POLL_MS;
  for (;;) {
    const waitedMs = Date.now() - started;
    if (waitedMs >= bound || signal?.aborted) return { verdict: 'open', waitedMs };
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, bound - waitedMs)));
    try {
      count = await cfg.check(scope);
    } catch {
      return { verdict: 'unknown', waitedMs: Date.now() - started };
    }
    if (count === 0) return { verdict: 'clear', waitedMs: Date.now() - started };
  }
}

/** What the model is told when a call is refused by the barrier. */
export const HANDOFF_REFUSAL_NOTE = 'a person holds a browser for this run (a sign-in, code, key, payment or consent step); this call did not run. Wait for them to finish or cancel, then try again';

/**
 * The run's hold. Null when no barrier is configured or the run has no user:
 * a run with no attributable operator cannot own a browser hand-off.
 */
export async function holdForRun(
  ctx: { workspaceId: string; userId?: string },
  runId: string | undefined,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<HoldOutcome | null> {
  const cfg = config;
  if (!cfg || !ctx.userId) return null;
  return holdUntilClear({ workspaceId: ctx.workspaceId, userId: ctx.userId, runId: runId ?? null }, cfg, budgetMs, signal);
}
