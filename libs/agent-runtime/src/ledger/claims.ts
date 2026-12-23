/**
 * TL-3 — claim grades and a decision ledger on every run record.
 *
 * A run emits claims ("the booking row exists", "the tests pass"). Each one
 * says how it is known:
 *
 * - `measured`          — read back from the world (a row, a status, a test run);
 * - `predicted`         — produced by a model or twin, not yet observed;
 * - `formally_checked`  — checked by a second, independent kernel (a prover, a solver);
 * - `self_assessed`     — the agent's own word, nothing else.
 *
 * Any grade above `self_assessed` must name its evidence. A grade with no
 * evidence is a self-assessment wearing a better label, and is refused at parse.
 *
 * THE GATE: a run cannot be recorded `succeeded` while a write-backed claim
 * (a claim about something the run wrote) is still `self_assessed`. That is the
 * product promise — zero unverified actions — stated on the run record itself.
 * The check runs inside `LedgerAppendInputSchema`, which every store parses
 * each append through, so no writer can route around it.
 *
 * THE DECISION LEDGER: the top three open judgment calls, each with the
 * strongest case for the option NOT taken, so a reader is shown the other side
 * instead of being steered by the agent's framing.
 *
 * Statements are short producer-written summaries (≤ 300 chars), not raw model
 * output or a caller's words.
 */
import { z } from 'zod';

export const RUN_CLAIMS_VERSION = 1 as const;

export const CLAIM_GRADES = ['measured', 'predicted', 'formally_checked', 'self_assessed'] as const;
export type ClaimGrade = (typeof CLAIM_GRADES)[number];

export const MAX_RUN_CLAIMS = 50;
export const MAX_OPEN_DECISIONS = 3;

const text = (max: number) => z.string().trim().min(1).max(max);

export const ClaimSchema = z
  .object({
    id: text(80),
    statement: text(300),
    grade: z.enum(CLAIM_GRADES),
    /** True when the claim is about something this run wrote. */
    writeBacked: z.boolean(),
    /** What backs the grade: a read-back id, a model name, the checking kernel. */
    evidence: text(300).optional(),
  })
  .strict()
  .refine((claim) => claim.grade === 'self_assessed' || claim.evidence !== undefined, {
    message: 'a claim graded above self_assessed must name its evidence',
    path: ['evidence'],
  });
export type Claim = z.infer<typeof ClaimSchema>;

export const DecisionPointSchema = z
  .object({
    question: text(300),
    chosen: text(300),
    notTaken: text(300),
    /** The best argument for `notTaken`, written as its advocate would. */
    strongestCaseForNotTaken: text(600),
    /** How much the call matters, 0..1. Orders the ledger. */
    stakes: z.number().min(0).max(1),
  })
  .strict()
  .refine((point) => point.notTaken !== point.chosen, {
    message: 'the option not taken must differ from the option chosen',
    path: ['notTaken'],
  });
export type DecisionPoint = z.infer<typeof DecisionPointSchema>;

export const RunClaimsBlockSchema = z
  .object({
    version: z.literal(RUN_CLAIMS_VERSION),
    claims: z.array(ClaimSchema).max(MAX_RUN_CLAIMS),
    decisions: z.array(DecisionPointSchema).max(MAX_OPEN_DECISIONS),
  })
  .strict()
  .refine((block) => new Set(block.claims.map((claim) => claim.id)).size === block.claims.length, {
    message: 'claim ids must be unique within a run',
    path: ['claims'],
  });
export type RunClaimsBlock = z.infer<typeof RunClaimsBlockSchema>;

/** What a producer hands the recorder: any number of open calls; the ledger keeps three. */
export interface RunClaimsInput {
  claims?: readonly Claim[];
  decisions?: readonly DecisionPoint[];
}

/** The top open judgment calls by stakes (ties keep input order). */
export function decisionLedger(points: readonly DecisionPoint[]): DecisionPoint[] {
  return points
    .map((point, index) => ({ point, index }))
    .sort((a, b) => b.point.stakes - a.point.stakes || a.index - b.index)
    .slice(0, MAX_OPEN_DECISIONS)
    .map(({ point }) => point);
}

/** Build the block written on a run record. Throws (ZodError) on a malformed claim or call. */
export function buildRunClaimsBlock(input: RunClaimsInput = {}): RunClaimsBlock {
  return RunClaimsBlockSchema.parse({
    version: RUN_CLAIMS_VERSION,
    claims: [...(input.claims ?? [])],
    decisions: decisionLedger(input.decisions ?? []),
  });
}

/**
 * Build and judge in one step. `block` is null only when the input is malformed;
 * a malformed input is always refused (`claims_invalid`), never dropped.
 */
export function gradeRunClaims(input: RunClaimsInput): { block: RunClaimsBlock | null; verdict: CompletionVerdict } {
  const candidate = {
    version: RUN_CLAIMS_VERSION,
    claims: [...(input.claims ?? [])],
    decisions: decisionLedger(input.decisions ?? []),
  };
  const verdict = completionVerdict(candidate);
  const block = verdict.outcome === 'refused' && verdict.reason === 'claims_invalid' ? null : RunClaimsBlockSchema.parse(candidate);
  return { block, verdict };
}

export type CompletionVerdict =
  | { outcome: 'allowed' }
  | { outcome: 'refused'; reason: 'claims_unverified'; blockingClaimIds: string[] }
  | { outcome: 'refused'; reason: 'claims_invalid'; issues: string[] };

/** May a run carrying this block be recorded `succeeded`? */
export function completionVerdict(block: unknown): CompletionVerdict {
  const parsed = RunClaimsBlockSchema.safeParse(block);
  if (!parsed.success) {
    return {
      outcome: 'refused',
      reason: 'claims_invalid',
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'claims'}: ${issue.message}`),
    };
  }
  const blockingClaimIds = parsed.data.claims
    .filter((claim) => claim.writeBacked && claim.grade === 'self_assessed')
    .map((claim) => claim.id);
  if (blockingClaimIds.length > 0) return { outcome: 'refused', reason: 'claims_unverified', blockingClaimIds };
  return { outcome: 'allowed' };
}
