/**
 * The settle wait: how long a write that may still be in flight is given before anyone may conclude it did not
 * happen.
 *
 * One helper on purpose: AB-1's test runner (`reconcileDecision`, `revisionRefusal`) and the CX-4 reconcile tick both
 * use it, so the window is fixed in one place. An app's search can lag its writes, and a timed-out call's handler can
 * still be running: a read that finds nothing inside this window proves nothing.
 *
 * The runtime applies it by the DATABASE clock (`SETTLE_WAIT_MS` is passed
 * into the SQL that acts on `absent`); this function is for code that already
 * holds both instants.
 */
export const SETTLE_WAIT_MS = 10 * 60_000;

/** The first instant at which "not found" may be believed for an effect started at `startedAtMs`. */
export function settleWaitUntil(startedAtMs: number, waitMs: number = SETTLE_WAIT_MS): number {
  return startedAtMs + waitMs;
}

/** Whether an effect started at `startedAtMs` may still be in flight at `nowMs`. */
export function mayStillBeInFlight(startedAtMs: number, nowMs: number, waitMs: number = SETTLE_WAIT_MS): boolean {
  return nowMs < settleWaitUntil(startedAtMs, waitMs);
}
