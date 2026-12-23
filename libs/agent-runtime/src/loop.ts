// `completed` is a voluntary stop — the step said it was done. Reporting that as
// `max_iterations` made a successful run indistinguishable from one truncated by
// the guardrail, which is the difference that matters when reading a trace.
export type RunEndReason =
  | 'completed'
  | 'cancelled'
  | 'max_iterations'
  | 'max_wall_clock'
  | 'max_spend';

export interface LoopBudget {
  maxIterations: number;
  maxWallClockMs: number;
  /** Counted in the same unit the step reports as `costUnits` — tokens here. */
  maxSpend: number;
}

export interface LoopStepResult<TState> {
  continue: boolean;
  costUnits?: number;
  /**
   * Time this step spent waiting for the person (a sign-in, an MFA code). It
   * is taken off the wall clock the budget reads, so a person's wait does not
   * end the run. Clamped to the step's own elapsed time: a step cannot buy
   * more time than it took. Anything not finite or negative counts as 0.
   */
  personWaitMs?: number;
  state?: TState;
}

export interface AgentLoopResult<TState> {
  endReason: RunEndReason;
  iterations: number;
  /** The raw wall clock of the run, person waits included. */
  elapsedMs: number;
  /** The part of `elapsedMs` the budget did not count (see `LoopStepResult.personWaitMs`). */
  personWaitMs: number;
  spend: number;
  state: TState;
}

export interface RunAgentLoopOptions {
  signal?: AbortSignal;
}

function isCancelled(signal?: AbortSignal): boolean {
  return signal?.aborted ?? false;
}

export async function runAgentLoop<TState>(
  step: (iteration: number, state: TState) => Promise<LoopStepResult<TState>>,
  initialState: TState,
  budget: LoopBudget,
  options?: RunAgentLoopOptions,
): Promise<AgentLoopResult<TState>> {
  const signal = options?.signal;
  const startedAt = Date.now();
  let state = initialState;
  let iterations = 0;
  let spend = 0;
  let personWaitMs = 0;

  if (isCancelled(signal)) {
    return {
      endReason: 'cancelled',
      iterations: 0,
      elapsedMs: Date.now() - startedAt,
      personWaitMs: 0,
      spend: 0,
      state,
    };
  }

  while (iterations < budget.maxIterations) {
    const elapsedMs = Date.now() - startedAt;
    // The budget reads the run's clock: the wall clock less the time a person
    // was being waited for. Without a report it is the wall clock, as before.
    const runClockMs = elapsedMs - personWaitMs;
    if (runClockMs >= budget.maxWallClockMs) {
      return { endReason: 'max_wall_clock', iterations, elapsedMs, personWaitMs, spend, state };
    }
    if (spend >= budget.maxSpend) {
      return { endReason: 'max_spend', iterations, elapsedMs, personWaitMs, spend, state };
    }
    if (isCancelled(signal)) {
      return {
        endReason: 'cancelled',
        iterations,
        elapsedMs,
        personWaitMs,
        spend,
        state,
      };
    }

    const stepStartedAt = Date.now();
    const result = await step(iterations, state);
    if (typeof result.costUnits === 'number') {
      spend += result.costUnits;
    }
    const reported = typeof result.personWaitMs === 'number' && Number.isFinite(result.personWaitMs) && result.personWaitMs > 0
      ? result.personWaitMs
      : 0;
    personWaitMs += Math.min(reported, Date.now() - stepStartedAt);
    state = result.state ?? state;
    iterations += 1;

    if (isCancelled(signal)) {
      return {
        endReason: 'cancelled',
        iterations,
        elapsedMs: Date.now() - startedAt,
        personWaitMs,
        spend,
        state,
      };
    }

    if (!result.continue) {
      return { endReason: 'completed', iterations, elapsedMs: Date.now() - startedAt, personWaitMs, spend, state };
    }
  }

  return { endReason: 'max_iterations', iterations, elapsedMs: Date.now() - startedAt, personWaitMs, spend, state };
}
