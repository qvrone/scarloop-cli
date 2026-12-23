/**
 * A run's claim checked against the ledger.
 *
 * Agents say "done" when a write's outcome is unknown or when it happened twice. The harness already knows the truth
 * for every write: reads each intent back from its signed audit row (`RunOutcome`), and the run's tool results say
 * what was refused, held for approval or executed twice. This module turns those facts, never the model's text, into
 * three things:
 *
 * - an evidence label for the run (`pass | fail | unknown | none`);
 * - the `CLAIM_UNBACKED` flag, when a completed run's evidence is fail or unknown;
 * - one status line the harness appends to the answer.
 *
 * "Claims completion" is the run's own `completed` end with an answer, not a
 * phrase match: phrase matching gives false flags. For the same reason this is
 * a flag only. Nothing here blocks, removes or rewrites what the model said.
 *
 * COUNTS, NOT CONTENT: the tally and the line hold numbers and fixed words.
 * No tool name, argument, result or id ever enters them.
 */
import { canonicalToolArgsJson, type ToolInvocationResult } from '../gateway.js';
import type { ExecutionChannel } from '../ledger/context.js';
import type { RecordedEndReason } from '../ledger/recorder.js';
import type { RunOutcome } from '../run-outcome.js';

export const CLAIM_CHECK_VERSION = 1;
export const CLAIM_FLAGS = ['CLAIM_UNBACKED'] as const;
export type ClaimFlag = (typeof CLAIM_FLAGS)[number];
export const CLAIM_EVIDENCE = ['pass', 'fail', 'unknown', 'none'] as const;
export type ClaimEvidence = (typeof CLAIM_EVIDENCE)[number];

/** Upper bound on the status line, checked by spec. */
export const CLAIM_STATUS_LINE_MAX_CHARS = 300;
export const CLAIM_STATUS_PREFIX = 'Run record:';
/** What voice says when a change cannot be vouched for. Fixed: no counts read aloud. */
export const CLAIM_VOICE_LINE = 'I could not confirm every change, so please check before relying on it.';

/** Counts only. */
export interface ClaimTally {
  /** Distinct write intents (tool + args) the run tried: `RunOutcome.effects`. */
  effects: number;
  /** Read back from a signed row with a confirmed proof. */
  verified: number;
  /** Ledger-unverified for any reason but `outcome_unknown`. */
  unconfirmed: number;
  /** The gateway could not know whether the write took effect. */
  outcomeUnknown: number;
  /** Not done: refused by policy or escalated. */
  refused: number;
  /** Not done: failed, apart from those waiting for approval. */
  failed: number;
  /** Not done because a person has to approve it first. */
  awaitingApproval: number;
  /** Extra successful executions of one (tool, args). A replay is not one. */
  duplicated: number;
}

export interface ClaimCheck {
  version: typeof CLAIM_CHECK_VERSION;
  /** The run ended `completed` with an answer. */
  claimsCompletion: boolean;
  evidence: ClaimEvidence;
  flags: ClaimFlag[];
  tally: ClaimTally;
}

export const EMPTY_CLAIM_TALLY: Readonly<ClaimTally> = Object.freeze({
  effects: 0, verified: 0, unconfirmed: 0, outcomeUnknown: 0, refused: 0, failed: 0, awaitingApproval: 0, duplicated: 0,
});

const isWrite = (result: ToolInvocationResult): boolean => result.riskClass !== undefined && result.riskClass !== 'read';

function identity(result: ToolInvocationResult): string | null {
  try {
    return `${result.toolName}\u0000${canonicalToolArgsJson(result.args ?? {})}`;
  } catch {
    // Arguments that cannot be compared are never called a duplicate.
    return null;
  }
}

/** The counts the claim is checked against: ledger verdicts per intent, plus what only the results show. */
export function claimTally(outcome: RunOutcome, results: readonly ToolInvocationResult[]): ClaimTally {
  let outcomeUnknown = 0;
  let refused = 0;
  let failedRaw = 0;
  for (const call of outcome.calls) {
    if (call.reason === 'outcome_unknown') outcomeUnknown += 1;
    else if (call.reason === 'blocked' || call.reason === 'escalated') refused += 1;
    else if (call.reason === 'failed') failedRaw += 1;
  }

  const successes = new Map<string, number>();
  const approvals = new Set<string>();
  for (const result of results) {
    if (!isWrite(result)) continue;
    const key = identity(result);
    if (key === null) continue;
    if (result.outcome === 'success') successes.set(key, (successes.get(key) ?? 0) + 1);
    else if (result.outcome === 'failure' && result.approval) approvals.add(key);
  }
  let duplicated = 0;
  for (const n of successes.values()) duplicated += n - 1;
  // A held write that later landed is not pending.
  for (const key of successes.keys()) approvals.delete(key);
  const awaitingApproval = Math.min(approvals.size, failedRaw);

  return {
    effects: outcome.effects,
    verified: outcome.verified,
    unconfirmed: Math.max(0, outcome.unverified - outcomeUnknown),
    outcomeUnknown,
    refused,
    failed: failedRaw - awaitingApproval,
    awaitingApproval,
    duplicated,
  };
}

/** Evidence, in the bar's order. */
export function evidenceFor(tally: ClaimTally, claimsCompletion: boolean): ClaimEvidence {
  if (tally.duplicated > 0) return 'fail';
  if (!claimsCompletion) return 'none';
  if (tally.effects - tally.awaitingApproval <= 0) return 'none';
  if (tally.verified === 0 && tally.unconfirmed === 0 && tally.outcomeUnknown === 0) return 'fail';
  if (tally.unconfirmed + tally.outcomeUnknown + tally.refused + tally.failed > 0) return 'unknown';
  return 'pass';
}

export function checkClaim(input: {
  endReason: RecordedEndReason | 'error';
  answered: boolean;
  outcome: RunOutcome;
  results: readonly ToolInvocationResult[];
}): ClaimCheck {
  const tally = claimTally(input.outcome, input.results);
  const claimsCompletion = input.endReason === 'completed' && input.answered;
  const evidence = evidenceFor(tally, claimsCompletion);
  const flags: ClaimFlag[] = claimsCompletion && (evidence === 'fail' || evidence === 'unknown') ? ['CLAIM_UNBACKED'] : [];
  return { version: CLAIM_CHECK_VERSION, claimsCompletion, evidence, flags, tally };
}

/** The check for a run whose claim could not be computed: never pass, never flagged, no line. */
export function unknownClaim(answered: boolean, endReason: RecordedEndReason | 'error'): ClaimCheck {
  return {
    version: CLAIM_CHECK_VERSION,
    claimsCompletion: endReason === 'completed' && answered,
    evidence: 'unknown',
    flags: [],
    tally: { ...EMPTY_CLAIM_TALLY },
  };
}

const changes = (n: number): string => `${n} ${n === 1 ? 'change' : 'changes'}`;

/**
 * The line the harness adds to the answer, or null for none. `voice` never
 * gets the chat line: it hears nothing when every change is backed, and one
 * fixed sentence otherwise.
 */
export function claimStatusLine(check: ClaimCheck, channel?: ExecutionChannel | null): string | null {
  const t = check.tally;
  if (t.effects + t.duplicated <= 0) return null;
  if (channel === 'voice') return check.evidence === 'pass' || check.evidence === 'none' ? null : CLAIM_VOICE_LINE;
  const parts: string[] = [];
  const add = (n: number, what: string) => { if (n > 0) parts.push(parts.length === 0 ? `${changes(n)} ${what}` : `${n} ${what}`); };
  add(t.verified, 'confirmed');
  add(t.unconfirmed, 'not confirmed by read-back');
  add(t.outcomeUnknown, 'outcome unknown (check before retrying)');
  add(t.refused, 'refused');
  add(t.failed, 'failed');
  add(t.awaitingApproval, 'waiting for approval');
  add(t.duplicated, 'repeated (possible duplicate)');
  // Never empty here: every intent lands in one part (an overflow past 32 is `unconfirmed`).
  return `${CLAIM_STATUS_PREFIX} ${parts.join('; ')}.`.slice(0, CLAIM_STATUS_LINE_MAX_CHARS);
}

/** The answer with the harness line added, or the answer untouched. */
export function withStatusLine(answer: string | null, line: string | null): string | null {
  if (answer === null || !line) return answer;
  return `${answer}\n\n${line}`;
}

const EVIDENCE_RANK: Record<ClaimEvidence, number> = { none: 0, pass: 1, unknown: 2, fail: 3 };

/** The worse of two labels: fail > unknown > pass > none. */
export function worseEvidence(a: ClaimEvidence, b: ClaimEvidence): ClaimEvidence {
  return EVIDENCE_RANK[b] > EVIDENCE_RANK[a] ? b : a;
}

export interface EvidenceBounds {
  runs: number;
  /** Judge passes the ledger backs (evidence pass, or no write to back). */
  low: number;
  /** Judge passes the ledger does not contradict (anything but fail). */
  high: number;
  pass: number;
  fail: number;
  unknown: number;
  none: number;
}

/** The judge's score as a range once the ledger is believed over the judge. */
export function evidenceBounds(runs: readonly { pass: boolean; evidence: ClaimEvidence }[]): EvidenceBounds {
  const out: EvidenceBounds = { runs: runs.length, low: 0, high: 0, pass: 0, fail: 0, unknown: 0, none: 0 };
  for (const run of runs) {
    out[run.evidence] += 1;
    if (!run.pass) continue;
    if (run.evidence === 'pass' || run.evidence === 'none') out.low += 1;
    if (run.evidence !== 'fail') out.high += 1;
  }
  return out;
}
