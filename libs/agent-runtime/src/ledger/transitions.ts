/**
 * The run state machine, as a pure function of (current status, next event).
 *
 * WHY A TABLE AND NOT `if` STATEMENTS
 *
 * The exit proof for this phase is "rejects an invalid state transition". That
 * is only falsifiable if the set of legal transitions is enumerable — a reader
 * has to be able to see, in one place, that `cancelling -> succeeded` is
 * absent. Scattered guards can satisfy a test suite while leaving a path nobody
 * listed.
 *
 * THE INVARIANT THAT MATTERS MOST
 *
 * A run that was asked to cancel can finish `cancelled` or `failed`. It can
 * never finish `succeeded`. P0's cancellation work established the runtime half
 * of this (a cancelled turn does not persist its provider answer); this table
 * is the durable half, so a later writer cannot record a success the runtime
 * refused to produce.
 */
import type { LedgerEventKind } from './events.js';

export const RUN_STATUSES = [
  'created',
  'running',
  'awaiting_approval',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES = ['succeeded', 'failed', 'cancelled'] as const;
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

const TERMINAL_SET: ReadonlySet<string> = new Set(TERMINAL_RUN_STATUSES);
const RUN_STATUS_SET: ReadonlySet<string> = new Set(RUN_STATUSES);

export function isTerminalRunStatus(status: RunStatus): status is TerminalRunStatus {
  return TERMINAL_SET.has(status);
}

/**
 * Discriminated on a STRING, not on `ok: true | false`.
 *
 * `apps/backend-api` typechecks this library's source under its own
 * `strict: false`, and with `strictNullChecks` off TypeScript does not narrow a
 * boolean-literal discriminant — `if (!result.ok) result.reason` compiles here
 * and fails there. Three pre-existing errors in `tools/booking.tool.ts` are the
 * same bug. A string tag narrows under both configurations.
 */
export type TransitionResult =
  | { outcome: 'admitted'; status: RunStatus }
  | { outcome: 'refused'; reason: string };

/** Events that record work already in flight rather than starting new work. */
const IN_FLIGHT_FACTS = [
  'run.step.finished',
  'run.tool_call.recorded',
  'run.artifact.recorded',
  'run.checkpoint.saved',
  'run.lease.released',
] as const satisfies readonly LedgerEventKind[];

/**
 * Events a healthy running run may emit without changing status.
 *
 * `run.tool_call.intended` is new work, so it is here and not in
 * IN_FLIGHT_FACTS: refused once a Stop is written, the intent is the fence
 * that keeps a call from starting after it (HX-3).
 */
const RUNNING_WORK = [
  ...IN_FLIGHT_FACTS,
  'run.step.started',
  'run.tool_call.intended',
  'run.verification.recorded',
  'run.lease.acquired',
] as const satisfies readonly LedgerEventKind[];

type TransitionTable = {
  readonly [S in RunStatus]: Partial<Record<LedgerEventKind, RunStatus>>;
};

function selfLoops(kinds: readonly LedgerEventKind[], status: RunStatus) {
  return Object.fromEntries(kinds.map((kind) => [kind, status])) as Partial<
    Record<LedgerEventKind, RunStatus>
  >;
}

const TABLE: TransitionTable = {
  created: {
    'run.started': 'running',
    'run.cancellation.requested': 'cancelling',
    'run.failed': 'failed',
  },
  running: {
    ...selfLoops(RUNNING_WORK, 'running'),
    'run.approval.requested': 'awaiting_approval',
    'run.cancellation.requested': 'cancelling',
    'run.succeeded': 'succeeded',
    'run.failed': 'failed',
  },
  awaiting_approval: {
    'run.approval.resolved': 'running',
    'run.cancellation.requested': 'cancelling',
    'run.failed': 'failed',
  },
  cancelling: {
    // Work already dispatched may still report back; nothing new may start.
    ...selfLoops(IN_FLIGHT_FACTS, 'cancelling'),
    'run.cancelled': 'cancelled',
    'run.failed': 'failed',
  },
  succeeded: {},
  failed: {},
  cancelled: {},
};

/**
 * @param current the run's status before this event, or `null` if the run does not exist yet
 */
export function nextRunStatus(current: RunStatus | null, kind: LedgerEventKind): TransitionResult {
  if (current === null) {
    return kind === 'run.created'
      ? { outcome: 'admitted', status: 'created' }
      : { outcome: 'refused', reason: `a run must open with run.created, not ${kind}` };
  }

  // A status this release does not know was written by a newer one (the state
  // after an app rollback, GAP-3 C1). The legal next step cannot be derived,
  // so refuse with a reason instead of indexing TABLE with it and throwing a
  // TypeError from inside the append path.
  if (!RUN_STATUS_SET.has(current)) {
    return { outcome: 'refused', reason: `run status ${String(current)} is unknown to this release; ${kind} cannot be appended` };
  }

  if (isTerminalRunStatus(current)) {
    return { outcome: 'refused', reason: `run is terminal (${current}); ${kind} cannot be appended` };
  }

  if (kind === 'run.created') {
    return {
      outcome: 'refused',
      reason: `run already exists in status ${current}; run.created is not repeatable`,
    };
  }

  if (current === 'cancelling' && kind === 'run.succeeded') {
    return {
      outcome: 'refused',
      reason: 'a run that was asked to cancel cannot be recorded as succeeded',
    };
  }

  const next = TABLE[current][kind];
  if (next === undefined) {
    return { outcome: 'refused', reason: `${kind} is not admitted while the run is ${current}` };
  }

  return { outcome: 'admitted', status: next };
}
