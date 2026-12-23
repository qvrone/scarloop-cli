/**
 * -addendum-1 A1a: `interactive_session` (AD11, section 3.6, AI13), the positive origin fact "a person started this
 * run at a terminal and is bound to a live watch window". Pure: the harness (A1b) passes plain values read from the
 * request and the watcher holder.
 *
 * True ONLY when all hold:
 *   - the origin the harness set is exactly 'terminal' (a `scarloop controller run` started from a terminal);
 *   - the request carries NO `ref` of any kind (a panel job always carries its brief's run id, so origin together with a ref is a
 *     caller's claim and counts as NOT present);
 *   - a `scarloop desktop watch` registration is live (its heartbeat is inside the expiry window) and the run is bound to it.
 * Absent, or any one condition false, is not present. `readOnly` is never read: it is how a brief grants presses, not who is there.
 * A live watch window is not proof that eyes are on it, and a same-user process could forge the body: the same trust as typing the
 * command by hand (section 8, risk 4).
 */
export interface SessionInput {
  origin?: unknown;
  ref?: unknown;
  watcher?: { live?: unknown; bound?: unknown } | null;
}

export function interactiveSession(input: SessionInput | null | undefined): boolean {
  if (input === null || input === undefined || typeof input !== 'object' || Array.isArray(input)) return false;
  if (input.origin !== 'terminal') return false;
  if (Object.prototype.hasOwnProperty.call(input, 'ref') && input.ref !== undefined) return false;
  const w = input.watcher;
  if (w === null || w === undefined || typeof w !== 'object') return false;
  return w.live === true && w.bound === true;
}

/** The fact entry the rule takes: emitted only when true. Absent means not present. */
export function interactiveSessionFact(input: SessionInput | null | undefined): Array<{ fact: 'interactive_session'; builder: string }> {
  return interactiveSession(input) ? [{ fact: 'interactive_session', builder: 'origin:terminal' }] : [];
}
