/**
 * Stage 3 — orchestration: gate, act, re-perceive, verify, reflect.
 *
 * This is the only file in Stage 3 that touches a `TreeAdapter`, and it is
 * written against the INTERFACE (`types.ts`'s single-method `capture`), never
 * against `MacOSTreeAdapter` or any other concrete binding --- another session
 * owns replacing that binding, and this code must not know or care which one
 * it is handed. Tests use an in-memory fake (`verify-fixtures.ts`).
 *
 * `perform` is a caller-supplied callback, not something this file implements.
 * Stage 2 ("act by ref") does not exist yet in this codebase; this is the seam
 * it will plug into. Stage 3's job is entirely what happens around that call:
 * refuse if unverifiable, snapshot before, snapshot after, compare, reflect.
 */
import { buildSnapshot, effectSnapshotOptions, type SnapshotOptions } from './snapshot.js';
import type { Snapshot, TreeAdapter } from './types.js';
import { requireExpectedEffect, type ActionDeclaration, type ProposedAction } from './verify-gate.js';
import { isSuccess, verifyEffect, type ElementSelector, type VerifyResult, type VerifyVerdict } from './verify.js';
import type { GateReceipt } from './gate.js';

export interface CommittedAction {
  verb: string;
  target: ElementSelector;
  payload?: string;
  /**
   * Minted by `evaluateGate`, attached by `act.ts`'s guarded perform, and spent
   * by the OS-touching adapter. `actAndVerify` never sees or needs it; a
   * perform that arrives without one reaches nothing.
   */
  receipt?: GateReceipt;
}

/**
 * An adapter's perform may resolve with what the action returned (the browser adapter resolves a navigation with the
 * runner's `{ url, status }`); every caller here ignores it, so the result is `unknown`.
 */
export type PerformAction = (action: CommittedAction) => Promise<unknown>;

export interface ActAndVerifyOptions {
  app: string;
  adapter: TreeAdapter;
  perform: PerformAction;
  /** Gated by `requireExpectedEffect` inside `actAndVerify` --- not optional to skip. */
  action: ProposedAction;
  snapshotOptions?: SnapshotOptions;
  /** Injectable clock, so latency tests are deterministic rather than racing the wall clock. */
  now?: () => number;
  /**
   * Whether a `mismatched` result may retry AT ALL. Defaults to `true` ---
   * every existing caller/test that never sets this keeps today's retry-once
   * behaviour unchanged.
   *
   * Added for BAR-2026-09-22-computer-use-stage-2-act.md item (d) / audit-17
   * finding 3: "a mismatched effect causes a second `perform` call... a
   * delayed UI update must not cause a duplicate operation." The governed
   * Stage 2 caller (`computer-use/act.ts`) sets this to `false` for any
   * action whose declared `reversibility` is `'compensatable'` or
   * `'terminal'` --- only a `'reversible'` action may retry, because retrying
   * means calling `perform` a second time, and a committing or non-idempotent
   * action must not be re-performed on an ambiguous/mismatched read.
   */
  retryEligible?: boolean;
  /**
   * Bounded wait for a slow screen. A web app can take a moment to redraw after a press, so the first
   * read after `perform` may be taken before the effect shows. With this set, a first read that is not
   * `matched` is followed by further READS ONLY (never a second `perform`), `intervalMs` apart, until the
   * effect shows or `timeoutMs` is used up. Absent: one read, exactly as before.
   */
  settle?: SettleOptions;
}

export interface SettleOptions {
  timeoutMs: number;
  intervalMs: number;
  /** Injectable wait, so specs do not sleep on the wall clock. */
  sleep?: (ms: number) => Promise<void>;
}

/** Most extra reads one attempt may take, whatever the caller asks for. */
export const MAX_SETTLE_READS = 20;

function settleReads(settle: SettleOptions | undefined): number {
  if (!settle) return 0;
  const { timeoutMs, intervalMs } = settle;
  if (!Number.isFinite(timeoutMs) || !Number.isFinite(intervalMs) || timeoutMs <= 0 || intervalMs <= 0) return 0;
  return Math.min(MAX_SETTLE_READS, Math.floor(timeoutMs / intervalMs));
}

/**
 * Per-phase cost of one verified action, for bar item 5. Two full attempts
 * (the retry-once path) are SUMMED into one total, because that is the real
 * cost a caller pays for a mismatched action, not the cost of either attempt
 * alone.
 */
export interface LatencyBreakdown {
  beforeCaptureMs: number;
  performMs: number;
  afterCaptureMs: number;
  compareMs: number;
  totalMs: number;
}

export interface ActAndVerifyOutcome {
  action: ActionDeclaration;
  result: VerifyResult;
  /** True if the mismatched-path retry ran. */
  retried: boolean;
  /**
   * True only when the reconcile read (taken before any repeat) already showed the declared effect, so the first
   * perform was confirmed and NOT repeated.
   */
  reconciled: boolean;
  /** True if the FINAL verdict (after any retry) is not a success --- the "stop" half of "retry once, then escalate/stop". */
  escalated: boolean;
  latency: LatencyBreakdown;
  /**
   * Round 9: the declared effect judged on the snapshot taken before the FIRST
   * perform (`verifyEffect(before, before, effect)`). Set only when `result` was
   * judged on the read taken right after that same single perform, so
   * `beforeVerdict: 'mismatched'` + `result.verdict: 'matched'` is an OBSERVED
   * transition. Absent on the reconcile and retry paths (their reads come after
   * the first perform) and when the before-capture failed. Additive: no verdict
   * changes meaning because of it.
   */
  beforeVerdict?: VerifyVerdict;
  /**
   * Set only when a `mismatched` result was NOT retried because
   * `retryEligible: false` --- distinct from `escalated` alone, which is also
   * true for the ordinary "retried once, still mismatched" case. Lets a
   * caller/test tell "we chose not to repeat a non-reversible action" apart
   * from "we tried again and it still didn't work."
   */
  retrySkippedReason?: string;
}

function sumLatency(a: LatencyBreakdown, b: LatencyBreakdown): LatencyBreakdown {
  return {
    beforeCaptureMs: a.beforeCaptureMs + b.beforeCaptureMs,
    performMs: a.performMs + b.performMs,
    afterCaptureMs: a.afterCaptureMs + b.afterCaptureMs,
    compareMs: a.compareMs + b.compareMs,
    totalMs: a.totalMs + b.totalMs,
  };
}

/**
 * One perceive → act → re-perceive → compare cycle. Not exported: the public
 * surface is `actAndVerify`, which owns the retry-once policy. Kept separate
 * so the reflect logic in `actAndVerify` reads as a policy, not interleaved
 * with the mechanics of a single attempt.
 */
/**
 * A read taken before a repeat (CU-5). It is the repeat's `before` snapshot, so
 * the reconcile capture is never an extra read on top of the attempt's own.
 */
interface PreRead { snapshot: Snapshot; ms: number }

async function attemptOnce(
  action: ActionDeclaration,
  opts: ActAndVerifyOptions,
  clock: () => number,
  pre?: PreRead,
): Promise<{ result: VerifyResult; latency: LatencyBreakdown; beforeVerdict?: VerifyVerdict }> {
  const t0 = clock();
  let before: Snapshot;
  let t1: number;
  let beforeMs: number;
  if (pre) {
    before = pre.snapshot;
    beforeMs = pre.ms;
    t1 = clock();
  } else {
    const beforeRaw = await opts.adapter.capture(opts.app);
    t1 = clock();
    beforeMs = t1 - t0;
    if (!beforeRaw) {
      return {
        result: {
          verdict: 'ambiguous', effect: action.expectedEffect, matches: [],
          reason: 'could not capture a tree before acting --- target application or window unreadable',
        },
        latency: { beforeCaptureMs: beforeMs, performMs: 0, afterCaptureMs: 0, compareMs: 0, totalMs: beforeMs },
      };
    }
    // Every snapshot in this file is only ever judged against the effect, so it is unpruned (plain text visible).
    before = buildSnapshot(beforeRaw, effectSnapshotOptions(opts.snapshotOptions));
  }

  // "The API returned success" is deliberately NOT inspected here. `perform` may throw (a real failure) or resolve.
  // Either way, the only thing consulted next is the re-read tree --- never the promise's resolution.
  await opts.perform({ verb: action.verb, target: action.target, payload: action.payload });
  const t2 = clock();

  let afterRaw = await opts.adapter.capture(opts.app);
  const t3 = clock();
  // Slow screen: read again, never press again. One budget covers both kinds of "not yet": a tree that
  // cannot be read at all (a page mid-change) and a readable tree that does not show the effect yet.
  let reads = settleReads(opts.settle);
  const sleep = opts.settle?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (; !afterRaw && reads > 0; reads -= 1) {
    await sleep(opts.settle!.intervalMs);
    afterRaw = await opts.adapter.capture(opts.app);
  }
  if (!afterRaw) {
    const tEnd = clock();
    return {
      result: {
        verdict: 'ambiguous', effect: action.expectedEffect, matches: [],
        reason: 'could not capture a tree after acting --- cannot determine the effect',
      },
      latency: { beforeCaptureMs: beforeMs, performMs: t2 - t1, afterCaptureMs: t3 - t2, compareMs: tEnd - t3, totalMs: beforeMs + (tEnd - t1) },
    };
  }
  const after = buildSnapshot(afterRaw, effectSnapshotOptions(opts.snapshotOptions));

  let result = verifyEffect(before, after, action.expectedEffect);
  // The latest readable screen is the one judged.
  for (; reads > 0 && !isSuccess(result.verdict); reads -= 1) {
    await sleep(opts.settle!.intervalMs);
    const laterRaw = await opts.adapter.capture(opts.app);
    if (!laterRaw) continue;
    result = verifyEffect(before, buildSnapshot(laterRaw, effectSnapshotOptions(opts.snapshotOptions)), action.expectedEffect);
  }
  const t4 = clock();
  return {
    result,
    // THIS attempt's before. `actAndVerify` reports it only for the first attempt: a retry's before is the
    // CU-5 reconcile read, taken after the first perform, so it can never show a transition.
    beforeVerdict: verifyEffect(before, before, action.expectedEffect).verdict,
    latency: { beforeCaptureMs: beforeMs, performMs: t2 - t1, afterCaptureMs: t3 - t2, compareMs: t4 - t3, totalMs: beforeMs + (t4 - t1) },
  };
}

/**
 * The full Stage 3 policy:
 *
 *   matched    -> proceed
 *   mismatched -> reflect: re-perceive, retry once, then escalate/stop
 *   ambiguous  -> treat as failure, never success (no automatic retry --- there
 *                 is nothing concrete to reflect on when the tree cannot even
 *                 say what changed)
 *
 * Throws `UnverifiableActionError` before touching the adapter at all if
 * `opts.action` has no declared expected effect --- bar item 1.
 */
export async function actAndVerify(opts: ActAndVerifyOptions): Promise<ActAndVerifyOutcome> {
  const action = requireExpectedEffect(opts.action);
  const clock = opts.now ?? (() => performance.now());

  const first = await attemptOnce(action, opts, clock);
  const firstBefore = first.beforeVerdict !== undefined ? { beforeVerdict: first.beforeVerdict } : {};

  if (isSuccess(first.result.verdict)) {
    return { action, result: first.result, retried: false, escalated: false, reconciled: false, latency: first.latency, ...firstBefore };
  }
  if (first.result.verdict === 'ambiguous') {
    return { action, result: first.result, retried: false, escalated: true, reconciled: false, latency: first.latency, ...firstBefore };
  }

  // mismatched: reflect --- re-perceive and retry exactly once, UNLESS the
  // caller has declared this action ineligible to retry (bar item d /
  // audit-17 finding 3). Checked here, not inside `attemptOnce`, so the
  // decision is visible in one place and `attemptOnce` stays a single-
  // attempt primitive with no retry policy of its own.
  if (opts.retryEligible === false) {
    return {
      action,
      result: first.result,
      retried: false,
      escalated: true,
      reconciled: false,
      latency: first.latency,
      ...firstBefore,
      retrySkippedReason: 'action is not retry-eligible (reversibility is not \'reversible\'); a mismatched '
        + 'committing or non-idempotent action must not be re-performed',
    };
  }

  // An unknown outcome is reconciled, never repeated blind. The first perform may have landed late, so one read-only
  // look decides whether the declared effect is already on the page. `verifyEffect` judges the `after` state alone, so
  // a read that shows the effect is a confirmation, not a second click. An unreadable page is never repeated.
  const reconcileStart = clock();
  const raw = await opts.adapter.capture(opts.app);
  const reconcileMs = clock() - reconcileStart;
  if (!raw) {
    return {
      action,
      result: {
        verdict: 'ambiguous', effect: action.expectedEffect, matches: [],
        reason: 'could not read the page to reconcile before repeating --- the action is not repeated',
      },
      retried: false,
      escalated: true,
      reconciled: false,
      latency: sumLatency(first.latency, { beforeCaptureMs: 0, performMs: 0, afterCaptureMs: reconcileMs, compareMs: 0, totalMs: reconcileMs }),
      retrySkippedReason: 'the page could not be read to reconcile; a mismatched action is not repeated on an unknown state',
    };
  }
  const snapshot = buildSnapshot(raw, effectSnapshotOptions(opts.snapshotOptions));
  const reconciledResult = verifyEffect(snapshot, snapshot, action.expectedEffect);
  if (isSuccess(reconciledResult.verdict)) {
    return {
      action,
      result: reconciledResult,
      retried: false,
      escalated: false,
      reconciled: true,
      latency: sumLatency(first.latency, { beforeCaptureMs: 0, performMs: 0, afterCaptureMs: reconcileMs, compareMs: 0, totalMs: reconcileMs }),
    };
  }
  // Only a read that PROVES the effect is absent may lead to a repeat. Any
  // other verdict (`ambiguous`: the field is gone, or several fields match)
  // leaves the first write's outcome unknown, so it escalates instead.
  if (reconciledResult.verdict !== 'mismatched') {
    return {
      action,
      result: reconciledResult,
      retried: false,
      escalated: true,
      reconciled: false,
      latency: sumLatency(first.latency, { beforeCaptureMs: 0, performMs: 0, afterCaptureMs: reconcileMs, compareMs: 0, totalMs: reconcileMs }),
      retrySkippedReason: 'the reconcile read could not determine whether the first write landed; an unknown outcome is not repeated',
    };
  }

  const second = await attemptOnce(action, opts, clock, { snapshot, ms: reconcileMs });
  return {
    action,
    result: second.result,
    retried: true,
    escalated: !isSuccess(second.result.verdict),
    reconciled: false,
    latency: sumLatency(first.latency, second.latency),
  };
}
