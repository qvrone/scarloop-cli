import { logSafeError } from './guard/log-safe.js';
import { intentKeyFor, type ToolInvocationResult } from './gateway.js';
import type { RiskClass } from './types.js';

/**
 * "ran" is not "succeeded".
 *
 * A run has two states, and neither is derived from the other. Its LIFECYCLE
 * (`AgentRunResult.endReason`, the ledger's `run.succeeded`) says whether the
 * loop finished. Its OUTCOME, here, says whether what it tried to do happened,
 * as proven by the read-back in the signed `tool_call_audit` row of each call.
 * A completed run whose write was never confirmed is `unverified`; a cancelled
 * run whose write was confirmed is `verified`.
 *
 * The gateway's return value never makes a call verified. Only its signed row
 * does (`ReadSuccessRow`): a success whose outcome row was never written is
 * `no_record`, because a record nobody can read back is not evidence. The row
 * is the one with the call's OWN id (`callId`, or `replayOf` for a replay),
 * never an older row that shares its run key, and it counts only once the
 * reader has authenticated it as the sink's signed chain record.
 *
 * One effect is one INTENT: a distinct (tool, arguments) the run tried. A retry
 * or a replay of the same call is the same intent. An intent with any execution
 * whose outcome is unknown is `outcome_unknown`, whatever its other executions
 * confirmed. A run with no effect is `no_effects`, never `verified` (empty must
 * never read as pass).
 *
 * Bar: evals/lanes/S/6ac78a5903/BAR.md. Mirrored by migrations 304 and 307's CHECKs.
 */

export const RUN_OUTCOME_STATES = ['verified', 'unverified', 'not_done', 'no_effects'] as const;
export type RunOutcomeState = (typeof RUN_OUTCOME_STATES)[number];

export type EffectVerdict = 'verified' | 'unverified' | 'not_done';

/** Every reason an effect's verdict can carry, and the verdict it belongs to. */
export const EFFECT_REASONS = {
  /** The signed row carries a confirmed read-back with a proof. */
  confirmed: 'verified',
  /** The signed row exists, without a confirmed read-back. */
  not_confirmed: 'unverified',
  /** No signed success row was found for the call. */
  no_record: 'unverified',
  /** Nothing ties the call to a row: the run had no idempotency key, or the call carries no call id. */
  unmatched: 'unverified',
  /** A row was found, but the reader could not prove it is the sink's signed chain record. */
  unauthenticated: 'unverified',
  /** No reader, or the read failed or ran out of time. */
  unreadable: 'unverified',
  /** The gateway could not know whether the write took effect. */
  outcome_unknown: 'unverified',
  blocked: 'not_done',
  failed: 'not_done',
  escalated: 'not_done',
} as const satisfies Record<string, EffectVerdict>;
export type EffectReason = keyof typeof EFFECT_REASONS;

export const RUN_OUTCOME_LIMITS = {
  /** Intents read back and listed per run; the rest are counted `unverified`. */
  effects: 32,
  /** For all of one run's reads together. */
  readTimeoutMs: 3_000,
  keepTimeoutMs: 3_000,
  /** Characters of a tool name kept per effect. */
  tool: 200,
  /** Characters of a call id an effect may name; a longer id is not named, so that call is never vouched for. */
  toolCallId: 128,
} as const;

export interface EffectOutcome {
  tool: string;
  verdict: EffectVerdict;
  reason: EffectReason;
  /** The signed success row read back, when one was found. */
  auditId: string | null;
  /**
   * C1: the ids of the calls this verdict is about (`TOOL_CALL_RESULT.toolCallId`): each call that ran and whose
   * own execution is the one read back (an original and its replays share one receipt). A failed call, an execution
   * a later one replaced, and an id longer than `RUN_OUTCOME_LIMITS.toolCallId` are not named, so a stream never
   * shows them with this verdict. Absent when no call is named.
   */
  toolCallIds?: string[];
}

/**
 * The property a run's thrown error carries its kept outcome under (`{ outcome, outcomeRunId }`), so a caller that
 * answers the error reports it.
 */
export const RUN_OUTCOME_ON_ERROR = 'runOutcome';

/** The kept outcome of a run that threw, or undefined when none was kept. */
export function runOutcomeOfError(error: unknown): { outcome: RunOutcome; outcomeRunId: string } | undefined {
  if (!(error instanceof Error)) return undefined;
  const carried = (error as unknown as Record<string, unknown>)[RUN_OUTCOME_ON_ERROR] as { outcome?: RunOutcome; outcomeRunId?: unknown } | undefined;
  return carried?.outcome && typeof carried.outcomeRunId === 'string' ? { outcome: carried.outcome, outcomeRunId: carried.outcomeRunId } : undefined;
}

export interface RunOutcome {
  state: RunOutcomeState;
  /** Distinct intents the run tried. `verified + unverified + notDone === effects`. */
  effects: number;
  verified: number;
  unverified: number;
  notDone: number;
  /** The first `min(effects, RUN_OUTCOME_LIMITS.effects)` intents, in the order the run tried them. */
  calls: EffectOutcome[];
  /** Present only when the denial breaker ended the run: its named rule and the refusal codes (at most 20). */
  stop?: { rule: string; codes: string[] };
}

/** A call's signed success row, as far as the verdict needs it. */
export interface SuccessRowEvidence {
  auditId: string;
  /**
   * True only when the reader proved the row is the audit sink's signed chain
   * record (hash, signature under the configured key, link to its
   * predecessor). Anything else, a missing value included, is `unauthenticated`.
   */
  authenticated: boolean;
  /** Present only when the row holds a confirmed read-back with a proof. */
  verification: { status: 'confirmed'; proof: string } | null;
}

/** The `success` row of exactly this execution (workspace, run key, tool, intent key, call id), or null. */
export type ReadSuccessRow = (input: {
  workspaceId: string;
  runKey: string;
  toolName: string;
  intentKey: string;
  /** The execution whose row it is: a success's `callId`, a replay's `replayOf`. */
  callId: string;
  /** What is left of the run's read deadline. A reader bounds its own work to it. */
  timeoutMs: number;
}) => Promise<SuccessRowEvidence | null>;

export interface RunOutcomeRecord extends RunOutcome {
  workspaceId: string;
  runId: string;
}

export interface RunOutcomeStore {
  /** Keep one run's outcome. Resolves once it is durable; rejects otherwise, a second outcome for the run included. */
  record(outcome: RunOutcomeRecord): Promise<void>;
}

export interface RunOutcomeOptions {
  /** Keep each outcome in `store`. Off: outcomes are still read back and returned, never kept. */
  enabled: boolean;
  store?: RunOutcomeStore;
  /** Reads a call's signed success row. Absent: every effect that ran is `unverified/unreadable`. */
  readSuccessRow?: ReadSuccessRow;
  /** Told about every outcome that could not be kept. Contained: a throw here is swallowed. */
  onError?: (error: unknown, failure: { runId: string | null; workspaceId: string }) => void;
  readTimeoutMs?: number;
  keepTimeoutMs?: number;
}

/** One call the run made, with the risk class of the run's registered tool of that name (undefined: not a tool of the run). */
export interface RunCall {
  result: ToolInvocationResult;
  riskClass: RiskClass | undefined;
  /** The id the call's `TOOL_CALL_RESULT` event carries (the model's call id), listed on its intent's outcome. */
  toolCallId?: string;
}

export type CallClass =
  | { kind: 'read_back' }
  | { kind: 'verdict'; verdict: EffectVerdict; reason: EffectReason };

/** What one call's gateway outcome says before anything is read back. */
export function classifyCall(result: ToolInvocationResult): CallClass {
  switch (result.outcome) {
    case 'success':
    case 'replayed':
      return { kind: 'read_back' };
    case 'blocked':
      return { kind: 'verdict', verdict: 'not_done', reason: 'blocked' };
    case 'escalated':
      return { kind: 'verdict', verdict: 'not_done', reason: 'escalated' };
    case 'failure': {
      // The gateway's contract: a write that may have taken effect fails as
      // OUTCOME_UNKNOWN; any other failure did not take effect.
      const error = (result as { error?: unknown }).error;
      return typeof error === 'string' && error.startsWith('OUTCOME_UNKNOWN')
        ? { kind: 'verdict', verdict: 'unverified', reason: 'outcome_unknown' }
        : { kind: 'verdict', verdict: 'not_done', reason: 'failed' };
    }
    default:
      // An outcome this code does not know cannot be vouched for.
      return { kind: 'verdict', verdict: 'unverified', reason: 'outcome_unknown' };
  }
}

/** Worst first: nothing tried, then anything unconfirmed, then anything not done. */
export function outcomeState(counts: { effects: number; unverified: number; notDone: number }): RunOutcomeState {
  if (counts.effects === 0) return 'no_effects';
  if (counts.unverified > 0) return 'unverified';
  if (counts.notDone > 0) return 'not_done';
  return 'verified';
}

const TIMED_OUT = Symbol('timed out');

/**
 * `promise`, or TIMED_OUT once `Date.now()` has reached `deadline`. A late rejection of `promise` is swallowed, never unhandled.
 *
 * Node can deliver a timer while `Date.now()` still reads before it is due (a 50 ms timer at 49 ms). The callers'
 * pre-dispatch checks read the same clock, so a TIMED_OUT then would let them start another read with the 1 ms left.
 * An early delivery re-arms for what is left instead.
 */
async function byDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | typeof TIMED_OUT> {
  promise.catch(() => undefined);
  const remaining = deadline - Date.now();
  if (remaining <= 0) return TIMED_OUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    const arm = (ms: number) => {
      timer = setTimeout(() => {
        const left = deadline - Date.now();
        if (left <= 0) resolve(TIMED_OUT);
        else arm(left);
      }, ms);
      (timer as { unref?: () => void }).unref?.();
    };
    arm(remaining);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface Intent {
  tool: string;
  args: Record<string, unknown>;
  readBack: boolean;
  /** The call id whose row proves the intent's LAST read-back call; undefined when it carries none. */
  receipt: string | undefined;
  /** Some execution's outcome is unknown. Decides the intent before any receipt is read. */
  unknown: boolean;
  lastNotDone: EffectReason;
  /** Each call of this intent that ran (success or replay) and named its id, with the receipt that proves it. */
  executions: Array<{ toolCallId: string; receipt: string | undefined }>;
}

function confirmedRow(row: SuccessRowEvidence): boolean {
  const v = row.verification;
  return v !== null && v !== undefined && v.status === 'confirmed' && typeof v.proof === 'string' && v.proof.length > 0;
}

/** A success proves itself by its own id; a replay by the id of the execution it replays. */
function receiptOf(result: ToolInvocationResult): string | undefined {
  const id = result.outcome === 'replayed' ? result.replayOf : result.callId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

async function readBack(
  intent: Intent,
  input: { workspaceId: string; runKey?: string },
  reader: ReadSuccessRow | undefined,
  deadline: number,
): Promise<Omit<EffectOutcome, 'tool'>> {
  if (!input.runKey || !intent.receipt) return { verdict: 'unverified', reason: 'unmatched', auditId: null };
  if (!reader) return { verdict: 'unverified', reason: 'unreadable', auditId: null };
  // Checked BEFORE the reader is called: evaluating `reader(...)` starts its
  // work (a pool checkout, a transaction), so once the deadline has passed
  // nothing more is dispatched, rather than dispatched and abandoned.
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { verdict: 'unverified', reason: 'unreadable', auditId: null };
  let row: SuccessRowEvidence | null | typeof TIMED_OUT;
  try {
    row = await byDeadline(
      reader({
        workspaceId: input.workspaceId,
        runKey: input.runKey,
        toolName: intent.tool,
        intentKey: intentKeyFor(input.runKey, intent.tool, intent.args),
        callId: intent.receipt,
        timeoutMs: remaining,
      }),
      deadline,
    );
  } catch {
    return { verdict: 'unverified', reason: 'unreadable', auditId: null };
  }
  if (row === TIMED_OUT) return { verdict: 'unverified', reason: 'unreadable', auditId: null };
  if (!row || typeof row.auditId !== 'string' || row.auditId.length === 0) {
    return { verdict: 'unverified', reason: 'no_record', auditId: null };
  }
  // Before the proof: a confirmed read-back in a row nobody can authenticate
  // is a claim, not evidence.
  if (row.authenticated !== true) return { verdict: 'unverified', reason: 'unauthenticated', auditId: row.auditId };
  return confirmedRow(row)
    ? { verdict: 'verified', reason: 'confirmed', auditId: row.auditId }
    : { verdict: 'unverified', reason: 'not_confirmed', auditId: row.auditId };
}

/**
 * The outcome of one run's calls, each effect read back from its signed row. Never throws for a reader fault: an
 * effect it cannot read is `unverified/unreadable`, and all reads together end at the read deadline.
 */
export async function readBackRunOutcome(
  input: { workspaceId: string; runKey?: string; calls: readonly RunCall[] },
  options: { readSuccessRow?: ReadSuccessRow; readTimeoutMs?: number } = {},
): Promise<RunOutcome> {
  const intents = new Map<string, Intent>();
  for (const { result, riskClass, toolCallId } of input.calls) {
    if (riskClass === undefined || riskClass === 'read') continue;
    const args = result.args ?? {};
    const key = intentKeyFor(input.runKey ?? '', result.toolName, args);
    let intent = intents.get(key);
    if (!intent) {
      intent = { tool: result.toolName, args, readBack: false, receipt: undefined, unknown: false, lastNotDone: 'failed', executions: [] };
      intents.set(key, intent);
    }
    const call = classifyCall(result);
    if (call.kind === 'read_back') {
      intent.readBack = true;
      // The latest execution decides: an earlier confirmed one never vouches for it.
      intent.receipt = receiptOf(result);
      if (typeof toolCallId === 'string' && toolCallId.length > 0 && toolCallId.length <= RUN_OUTCOME_LIMITS.toolCallId) {
        intent.executions.push({ toolCallId, receipt: intent.receipt });
      }
    }
    else if (call.verdict === 'unverified') intent.unknown = true;
    else intent.lastNotDone = call.reason;
  }

  const deadline = Date.now() + (options.readTimeoutMs ?? RUN_OUTCOME_LIMITS.readTimeoutMs);
  const calls: EffectOutcome[] = [];
  let verified = 0;
  let unverified = 0;
  let notDone = 0;
  let index = 0;
  for (const intent of intents.values()) {
    index += 1;
    if (index > RUN_OUTCOME_LIMITS.effects) {
      unverified += 1;
      continue;
    }
    // An ambiguous execution wins in any position: no other execution's receipt proves it did not land.
    const judged: Omit<EffectOutcome, 'tool'> = intent.unknown
      ? { verdict: 'unverified', reason: 'outcome_unknown', auditId: null }
      : intent.readBack
        ? await readBack(intent, input, options.readSuccessRow, deadline)
        : { verdict: 'not_done', reason: intent.lastNotDone, auditId: null };
    if (judged.verdict === 'verified') verified += 1;
    else if (judged.verdict === 'unverified') unverified += 1;
    else notDone += 1;
    // F1: the verdict was read from the LAST execution's receipt, so it is about the calls with that receipt only.
    const toolCallIds = [...new Set(intent.executions.filter((e) => e.receipt === intent.receipt).map((e) => e.toolCallId))];
    calls.push({
      tool: intent.tool.slice(0, RUN_OUTCOME_LIMITS.tool),
      ...judged,
      ...(toolCallIds.length > 0 ? { toolCallIds } : {}),
    });
  }
  const effects = intents.size;
  return { state: outcomeState({ effects, unverified, notDone }), effects, verified, unverified, notDone, calls };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const defaultOnError: NonNullable<RunOutcomeOptions['onError']> = (error, failure) => {
  // The store's error is logged by its safe name only, as the ledger recorder does.
  console.warn(`[run-outcome] not kept for run ${failure.runId ?? '(none)'} (workspace ${failure.workspaceId}):`, logSafeError(error));
};

/**
 * Keep one run's outcome when keeping is on. Never throws: a bookkeeping row must not fail a customer's call, so
 * every way of not keeping it (no run id, not a uuid, the store refused, too slow) is reported once through `onError`
 * instead. Returns whether it was kept.
 */
export async function keepRunOutcome(
  options: RunOutcomeOptions | undefined,
  run: { workspaceId: string; runId: string | null | undefined; outcome: RunOutcome },
): Promise<boolean> {
  if (!options?.enabled || !options.store) return false;
  const runId = run.runId ?? null;
  const report = (error: unknown): false => {
    try {
      (options.onError ?? defaultOnError)(error, { runId, workspaceId: run.workspaceId });
    } catch {
      // A reporting fault must not fail the run either.
    }
    return false;
  };
  if (!runId) return report(new Error('this run has no runId, so its outcome cannot be kept'));
  if (!UUID_RE.test(runId)) return report(new Error(`run id ${runId} is not a uuid, so its outcome cannot be kept`));
  const timeoutMs = options.keepTimeoutMs ?? RUN_OUTCOME_LIMITS.keepTimeoutMs;
  try {
    const kept = await byDeadline(
      options.store.record({ ...run.outcome, workspaceId: run.workspaceId, runId }),
      Date.now() + timeoutMs,
    );
    if (kept === TIMED_OUT) return report(new Error(`keeping the outcome of run ${runId} took longer than ${timeoutMs} ms`));
    return true;
  } catch (error) {
    return report(error);
  }
}
