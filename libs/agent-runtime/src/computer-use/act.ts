/**
 * Stage 2 — "act by reference," governed end to end.
 *
 * BAR-2026-09-22-computer-use-stage-2-act.md. This is the seam
 * `verify-act.ts`'s own module docstring named as missing: "Stage 2 does not
 * exist yet in this codebase; this is the seam it will plug into." It is the
 * ONLY file that imports both Stage 4 (`gate.ts`) and Stage 3
 * (`verify-act.ts` / `verify.ts`) — each stage stays independent of the
 * other in its own file, exactly as the Stage 4 bar recorded ("the two
 * stages were kept independent in code... `verify-act.ts` was not
 * modified" — this session DID touch `verify-act.ts`, but only to add an
 * opt-in `retryEligible` flag it does not itself interpret; the policy that
 * sets it lives here).
 *
 * Pipeline, restated from `gate.ts`'s own header:
 *
 *   propose(verb, ref|address, payload) -> [GATE] -> perform() -> verify()
 *
 * This file is what actually wires that arrow into one callable function:
 * capture a live snapshot, run `evaluateGate`, and ONLY on an explicit
 * `allowed: true` hand off to `actAndVerify` with a `perform` that itself
 * re-runs the FULL gate — against a freshly captured snapshot — immediately
 * before ever touching the OS. That single wrapper (`makeGuardedPerform`)
 * is deliberately how BOTH of these bar items are satisfied by the same
 * mechanism, not two:
 *
 *   - item (e), staleness at perform time: the world may have moved between
 *     the gate call above and the moment `perform` actually runs.
 *   - item (d)'s "every retry re-checks the gate": `actAndVerify`'s own
 *     retry-once calls the SAME wrapped `perform` a second time, so the
 *     re-gate happens again automatically, with no separate retry-specific
 *     hook needed.
 *
 * Retry ELIGIBILITY (item d's other half — a committing or non-idempotent
 * action must never be retried at all, regardless of what the gate would
 * say) is a separate, simpler decision made once, from `action.reversibility`
 * alone, and passed to `actAndVerify` as `retryEligible`.
 */
import { buildSnapshot, type SnapshotOptions } from './snapshot.js';
import type { Snapshot, SnapshotElement, TreeAdapter } from './types.js';
import { evaluateGate, resolveActionTarget, type ActionVerb, type GateRefusal, type ProposedAction } from './gate.js';
import type { AutonomyContext } from './gate.js';
import { actAndVerify, type ActAndVerifyOutcome, type PerformAction, type SettleOptions } from './verify-act.js';
import type { ExpectedEffect } from './verify.js';
import type { ReversibilityClass } from '../types.js';
import { checkPersonOnly } from './browser/contract.js';

/**
 * A person-only target (secure or password-like field, MFA code, key, payment, terms or consent control) is refused
 * here, on the element the gate RESOLVED, for every adapter (agent-desktop, native helper, browser), at the upfront
 * gate AND at every guarded re-perform. Returned as data (`PERSON_ONLY`); the perform is never called. `navigate` has
 * no element of the person's to act on.
 */
function personOnlyRefusal(verb: ActionVerb, element: SnapshotElement): GateRefusal | null {
  if (verb === 'navigate') return null;
  const refusal = checkPersonOnly(verb, element);
  return refusal === null ? null : { allowed: false, code: 'PERSON_ONLY', reason: refusal.detail };
}

/**
 * Server-side classification of ONE verb on ONE resolved element. Must be
 * trusted code over trusted metadata --- never a value a model proposed. See
 * `PerformGovernedActionInput.classifyReversibility`.
 */
export type ReversibilityClassifier = (verb: ActionVerb, element: SnapshotElement) => ReversibilityClass;

/**
 * Thrown ONLY by the guarded-perform wrapper below, and caught nowhere but
 * `performGovernedAction` itself — never let a caller of this module see a
 * thrown refusal; refusals are DATA (`gate.ts`'s own header: "a refusal is
 * data a caller branches on, never a string meant to be re-fed to the
 * model"). The exception is purely an internal control-flow device for
 * getting a refusal out of `actAndVerify`'s `perform` callback, which has no
 * other way to communicate "refuse, do not call the real perform."
 */
class GovernedPerformRefusedError extends Error {
  constructor(readonly refusal: GateRefusal) {
    super(refusal.reason);
    this.name = 'GovernedPerformRefusedError';
  }
}

export interface PerformGovernedActionInput {
  app: string;
  adapter: TreeAdapter;
  /** The REAL "just do it" callback --- native or fake. Never called when the gate refuses. */
  perform: PerformAction;
  action: ProposedAction;
  /** Stage 3 requires every action to declare what it expects to have changed. */
  expectedEffect: ExpectedEffect;
  policy: unknown;
  autonomy: AutonomyContext;
  snapshotOptions?: SnapshotOptions;
  now?: () => number;
  /** Bounded read-only wait for a slow screen, passed to `actAndVerify`. Absent: one read after the act. */
  settle?: SettleOptions;
  /**
   * When supplied, REPLACES `action.reversibility` everywhere it matters: the
   * gate's autonomy clamp, the terminal-approval check, and retry eligibility.
   * It is run against the element the gate resolves in EACH snapshot the gate
   * evaluates --- the upfront gate and every guarded re-gate --- and if the
   * class differs between the two, the perform is refused
   * `REVERSIBILITY_CHANGED`, because retry eligibility was already decided on
   * the first class.
   *
   * Added in the P4 phase-gate review: the model-facing tool used to pass a
   * caller-declared `reversibility` straight through, so a model could label a
   * terminal click `reversible` and get it retried. The tool now always
   * supplies this, from server-side metadata. Direct, server-side callers that
   * omit it keep the declared-`reversibility` behaviour unchanged.
   *
   * A classifier that throws fails closed (`POLICY_UNREADABLE`), never
   * defaults to a class.
   */
  classifyReversibility?: ReversibilityClassifier;
}

/**
 * Applies `classify` to the element the gate would resolve in `snapshot`.
 * When the target does not resolve, the action is pinned to `'terminal'` and
 * reported `resolved: false` rather than refused here, so `evaluateGate` still
 * reports its own first refusal (`POLICY_UNREADABLE`, `STALE_REF`,
 * `ADDRESS_*`) in its own order.
 */
function applyClassification(
  snapshot: Snapshot,
  action: ProposedAction,
  classify: ReversibilityClassifier | undefined,
): { ok: true; action: ProposedAction; resolved: boolean } | { ok: false; refusal: GateRefusal } {
  if (!classify) return { ok: true, action, resolved: true };
  const target = resolveActionTarget(snapshot, action);
  if (target.ok === false) return { ok: true, action: { ...action, reversibility: 'terminal' }, resolved: false };
  try {
    return { ok: true, action: { ...action, reversibility: classify(action.verb, target.element) }, resolved: true };
  } catch (error) {
    return {
      ok: false,
      refusal: {
        allowed: false,
        code: 'POLICY_UNREADABLE',
        reason: `server-side reversibility classification failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}

export type PerformGovernedActionResult =
  | { performed: true; outcome: ActAndVerifyOutcome; approvedElement: SnapshotElement }
  | { performed: false; refusal: GateRefusal };

/**
 * Wraps the caller's real `perform` so that EVERY invocation — the first
 * attempt made below, and any retry `actAndVerify` triggers on its own —
 * re-captures the live tree and re-runs `evaluateGate` before touching the
 * OS. Refuses (throws `GovernedPerformRefusedError`, caught by
 * `performGovernedAction`) without calling `rawPerform` if the gate no
 * longer allows the action.
 *
 * This is intentionally the SAME check as the outer gate call, run again,
 * not a separate "is it still there" heuristic — reusing `evaluateGate`
 * means a policy/constraint/autonomy change between attempts is caught with
 * the exact same rigor as a renamed or vanished element (`STALE_REF`,
 * `ADDRESS_AMBIGUOUS`), never a narrower ref-only check.
 */
function makeGuardedPerform(params: {
  app: string;
  adapter: TreeAdapter;
  rawPerform: PerformAction;
  /** Already classified against the upfront gate's snapshot (when a classifier is supplied). */
  action: ProposedAction;
  /** The caller's action as given, re-classified against each fresh snapshot. */
  proposed: ProposedAction;
  classify?: ReversibilityClassifier;
  policy: unknown;
  autonomy: AutonomyContext;
  snapshotOptions?: SnapshotOptions;
}): PerformAction {
  return async (committed) => {
    const raw = await params.adapter.capture(params.app);
    if (!raw) {
      throw new GovernedPerformRefusedError({
        allowed: false,
        code: 'STALE_REF',
        reason: 'cannot re-perceive immediately before acting --- target application or window unreadable',
      });
    }
    const fresh = buildSnapshot(raw, params.snapshotOptions);
    if (params.classify) {
      const reclassified = applyClassification(fresh, params.proposed, params.classify);
      if (reclassified.ok === false) throw new GovernedPerformRefusedError(reclassified.refusal);
      // An unresolvable target is the gate's to report (`STALE_REF`,
      // `ADDRESS_*`, just below) --- it is not a class change.
      if (reclassified.resolved === true && reclassified.action.reversibility !== params.action.reversibility) {
        throw new GovernedPerformRefusedError({
          allowed: false,
          code: 'REVERSIBILITY_CHANGED',
          reason:
            `target was classified "${params.action.reversibility}" at the gate but "${reclassified.action.reversibility}" `
            + 'immediately before acting; refusing rather than acting under a class retry eligibility was not decided on',
        });
      }
    }
    const verdict = evaluateGate({
      snapshot: fresh,
      action: params.action,
      policy: params.policy,
      autonomy: params.autonomy,
    });
    if (verdict.allowed !== true) {
      throw new GovernedPerformRefusedError(verdict);
    }
    const personOnly = personOnlyRefusal(params.action.verb, verdict.element);
    if (personOnly !== null) throw new GovernedPerformRefusedError(personOnly);
    // Hand the adapter THIS attempt's receipt. It was minted by the re-gate
    // above, against a snapshot taken immediately before this call, so a
    // retry can never reuse the first attempt's approval.
    await params.rawPerform({ ...committed, receipt: verdict.receipt });
  };
}

/**
 * The Stage 2 entry point: capture, gate, (perform+re-gate)×(1 or 2), verify.
 *
 * Returns a DATA result, never throws for an ordinary refusal — the caller
 * (a `ToolDefinition` handler, a test, a live-proof script) branches on
 * `performed`. It still throws for a genuine adapter/programming error
 * (anything other than `GovernedPerformRefusedError` escaping
 * `actAndVerify`), matching `evaluateGate`'s own "unreadable config fails
 * closed, but is still surfaced" posture rather than swallowing everything.
 */
export async function performGovernedAction(
  input: PerformGovernedActionInput,
): Promise<PerformGovernedActionResult> {
  const raw = await input.adapter.capture(input.app);
  if (!raw) {
    return {
      performed: false,
      refusal: { allowed: false, code: 'STALE_REF', reason: 'cannot capture a tree before acting --- target application or window unreadable' },
    };
  }
  const snapshot: Snapshot = buildSnapshot(raw, input.snapshotOptions);

  const classified = applyClassification(snapshot, input.action, input.classifyReversibility);
  if (classified.ok === false) return { performed: false, refusal: classified.refusal };
  const action = classified.action;

  const verdict = evaluateGate({
    snapshot,
    action,
    policy: input.policy,
    autonomy: input.autonomy,
  });
  if (verdict.allowed !== true) {
    return { performed: false, refusal: verdict };
  }
  const personOnly = personOnlyRefusal(action.verb, verdict.element);
  if (personOnly !== null) return { performed: false, refusal: personOnly };
  const approvedElement = verdict.element;

  const guardedPerform = makeGuardedPerform({
    app: input.app,
    adapter: input.adapter,
    rawPerform: input.perform,
    action,
    proposed: input.action,
    classify: input.classifyReversibility,
    policy: input.policy,
    autonomy: input.autonomy,
    snapshotOptions: input.snapshotOptions,
  });

  // Only a `reversible` action may retry (bar item d / audit-17 finding 3)
  // --- `compensatable` and `terminal` get exactly one perform call no matter
  // what the postcondition read shows. With a classifier, this is the
  // SERVER-SIDE class, never the declared one.
  const retryEligible = action.reversibility === 'reversible';

  try {
    const outcome = await actAndVerify({
      app: input.app,
      adapter: input.adapter,
      perform: guardedPerform,
      action: {
        verb: input.action.verb,
        target: { role: approvedElement.role, name: approvedElement.name, path: approvedElement.path },
        payload: input.action.payload?.value,
        expectedEffect: input.expectedEffect,
      },
      snapshotOptions: input.snapshotOptions,
      retryEligible,
      now: input.now,
      ...(input.settle ? { settle: input.settle } : {}),
    });
    return { performed: true, outcome, approvedElement };
  } catch (error) {
    if (error instanceof GovernedPerformRefusedError) {
      return { performed: false, refusal: error.refusal };
    }
    throw error;
  }
}
