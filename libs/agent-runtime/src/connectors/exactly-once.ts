import { ToolExecutionError } from '../errors.js';
import type { ConnectorToolContract } from './contract.js';

/**
 * exactly-once lives in the tool contract.
 *
 * A read-back can show what happened, but it cannot tell "not yet" from
 * "never" while a write may still be in flight, and a write delivered twice
 * looks done both times (arXiv 2609.29095). So whether a write may run with no
 * person present is a property of the tool, declared in its contract:
 *
 *   - `vendor_key`: the vendor makes no second effect for a repeated key
 *     (`idempotencyArg`), for at least `keyHonouredMs`. A retry under the same
 *     key is safe at once.
 *   - `bounded`: the vendor documents how long a write can stay in flight
 *     (`maxInFlightMs`), and the contract has a read that finds the effect by
 *     its key (`check.lookup`). "Not found" is believed only after the bound.
 *   - `manual`: neither. The write runs only with a person present.
 *
 * A write tool that declares nothing is `manual`. The bound comes from vendor
 * documents that can be wrong, so past the bound an unproven write stays
 * `unknown`, never success (HX-5, B1-2).
 */
export type ExactlyOnce =
  | { kind: 'vendor_key'; keyHonouredMs: number | 'permanent'; source: string }
  | { kind: 'bounded'; maxInFlightMs: number; source: string }
  | { kind: 'manual'; reason: string };

/**
 * The longest the CX-4 runtime keeps retrying one step: 6 executions of at
 * most 15 minutes each plus the back-off ladder (30 s, 1 m, 5 m, 15 m, 60 m) =
 * 2 h 51 m 30 s, rounded up. `exactly-once.windows.spec.ts` (backend) pins it to
 * the runtime's own constants.
 */
export const MAX_RETRY_WINDOW_MS = 3 * 3_600_000;
/** One reconcile tick and one lease after the bound. */
export const RECONCILE_SLACK_MS = 15 * 60_000;
export const MIN_IN_FLIGHT_MS = 1_000;
/** A longer bound is not a bound an unattended run can wait out. */
export const MAX_IN_FLIGHT_MS = 24 * 3_600_000;
/**
 * The shortest time any dedupe row (an unknown-outcome audit row, an
 * idempotency row, an effect marker, a run's dedupe key) may be kept: at least
 * every declarable tool's retry plus reconcile window. A retention sweep must
 * keep rows this long, and must name this constant (census spec).
 */
export const DEDUPE_RETENTION_MS = MAX_RETRY_WINDOW_MS + MAX_IN_FLIGHT_MS + RECONCILE_SLACK_MS;
/** The shortest reason a write may give for staying manual. */
export const MIN_MANUAL_REASON = 40;

const UNDECLARED: ExactlyOnce = Object.freeze({ kind: 'manual', reason: 'no exactly-once declaration in the contract' });

/** The tool's declared class; an effectful tool that declares nothing is manual. */
export function exactlyOnceOf(tool: Pick<ConnectorToolContract, 'exactlyOnce'>): ExactlyOnce {
  return tool.exactlyOnce ?? UNDECLARED;
}

/** Whether an unattended run may call this tool. Undefined (no contract) and read tools are never a write it may run. */
export function mayRunUnattended(tool: Pick<ConnectorToolContract, 'exactlyOnce' | 'riskClass'> | undefined): boolean {
  if (tool === undefined || tool.riskClass === 'read') return false;
  const kind = exactlyOnceOf(tool).kind;
  return kind === 'vendor_key' || kind === 'bounded';
}

/** How long this tool's dedupe state must live: the retry window, the in-flight bound and one reconcile. */
export function requiredDedupeWindowMs(tool: Pick<ConnectorToolContract, 'exactlyOnce'>): number {
  const declared = exactlyOnceOf(tool);
  return MAX_RETRY_WINDOW_MS + (declared.kind === 'bounded' ? declared.maxInFlightMs : 0) + RECONCILE_SLACK_MS;
}

/**
 * How long a reconcile must wait after a write started before "not found" may
 * be believed (the B1-8 settle wait, per tool instead of one global 10
 * minutes). 0 for a vendor key: a retry under it makes no second effect. Null
 * for a manual tool: no unattended reconcile, a person decides.
 */
export function reconcileWaitMs(tool: Pick<ConnectorToolContract, 'exactlyOnce'>): number | null {
  const declared = exactlyOnceOf(tool);
  if (declared.kind === 'bounded') return declared.maxInFlightMs;
  if (declared.kind === 'vendor_key') return 0;
  return null;
}

const HTTPS = /^https:\/\/\S+$/;

/** Checks one effectful tool's declaration. Throws a plain Error with the reason; the caller labels it. */
export function validateExactlyOnce(label: string, tool: ConnectorToolContract): void {
  const declared = tool.exactlyOnce as unknown;
  if (declared === undefined) return;
  const fail = (why: string): never => {
    throw new Error(`${label}: exactlyOnce ${why}`);
  };
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) fail('must be an object');
  const d = declared as Record<string, unknown>;
  const only = (keys: readonly string[]) => {
    const extra = Object.keys(d).filter((k) => !keys.includes(k));
    if (extra.length > 0) fail(`has keys it does not use: ${extra.join(', ')}`);
  };
  switch (d.kind) {
    case 'vendor_key': {
      only(['kind', 'keyHonouredMs', 'source']);
      if (tool.idempotencyArg === undefined) fail('vendor_key needs the idempotencyArg the vendor dedupes on');
      if (typeof d.source !== 'string' || !HTTPS.test(d.source)) fail('vendor_key needs the https source where the vendor says so');
      const need = requiredDedupeWindowMs(tool);
      if (d.keyHonouredMs !== 'permanent'
        && (typeof d.keyHonouredMs !== 'number' || !Number.isSafeInteger(d.keyHonouredMs) || d.keyHonouredMs < need)) {
        fail(`vendor_key must be honoured for at least the retry plus reconcile window (${need} ms), or 'permanent'`);
      }
      return;
    }
    case 'bounded': {
      only(['kind', 'maxInFlightMs', 'source']);
      const ms = d.maxInFlightMs;
      if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < MIN_IN_FLIGHT_MS || ms > MAX_IN_FLIGHT_MS) {
        fail(`maxInFlightMs must be a whole number of ms from ${MIN_IN_FLIGHT_MS} to ${MAX_IN_FLIGHT_MS}`);
      }
      if (typeof d.source !== 'string' || !HTTPS.test(d.source)) fail('bounded needs the https source of the vendor\'s in-flight bound');
      const lookup = tool.check?.lookup;
      if (lookup === undefined) fail('bounded needs a by-key reconcile read (check.lookup)');
      if (tool.idempotencyArg !== undefined && lookup!.key !== tool.idempotencyArg) {
        fail(`bounded: the reconcile read must find the effect by its key ${tool.idempotencyArg}, not ${lookup!.key}`);
      }
      return;
    }
    case 'manual': {
      only(['kind', 'reason']);
      if (typeof d.reason !== 'string' || d.reason.trim().length < MIN_MANUAL_REASON) fail(`manual needs a reason of at least ${MIN_MANUAL_REASON} characters`);
      return;
    }
    default:
      fail(`kind must be vendor_key, bounded or manual`);
  }
}

/** An unattended run called a write that may only run with a person present. Nothing was sent. */
export class ExactlyOnceManualError extends ToolExecutionError {
  constructor(appName: string, toolName: string) {
    super(`${appName}: ${toolName} was not called: it may only run with a person present (its contract declares no vendor key and no in-flight bound). Nothing was sent.`);
    this.name = 'ExactlyOnceManualError';
  }
}
