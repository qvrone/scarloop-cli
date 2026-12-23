import type { NeedLabel, RetrievalMode } from '../retrieval-router/types.js';

/**
 * The bounded retrieval sub-loop. For a question one lookup cannot answer (several parts), or one RET-1 could not
 * route with confidence, a small model DECOMPOSES it into claims (each a fact the answer needs, with the words that
 * must show up in the evidence), every claim's sub-query is routed through RET-1 (so each lookup still names a RET1-*
 * rule), the read tools of the chosen mode run, the evidence is merged, and a deterministic check decides whether it
 * is enough. The model proposes "enough"; the check decides. Claims the evidence does not support are marked
 * unsupported and never stated as fact.
 *
 * Rules (ids are recorded wherever the decision is):
 *   RET4-GATE-MULTI     the question has several parts (found by the harness) and the loop runs.
 *   RET4-GATE-LOWCONF   RET-1 chose no mode for lack of confidence (RET1-LOW-CONF / RET1-UNSURE) and the loop runs.
 *   RET4-GATE-SKIP      the loop does not run; the reason is recorded (single part, labelling fault, not read-only, ...).
 *   RET4-PLAN-FAULT     the decomposing model failed or answered unusably: the question itself is the only claim.
 *   RET4-NOT-LOOKUP     the decomposer found a part that is an action, not a lookup: the loop stands aside (read-only by construction).
 *   RET4-SUFFICIENT     every claim has evidence that carries every term it needs, from at least one source: stop (sufficient).
 *   RET4-BUDGET-*       DEADLINE, TOKENS, COST, ROUNDS or LOOKUPS used up: stop (budget).
 *   RET4-NO-NEW         the last round added no new source: stop (no_new_evidence).
 *   RET4-NO-QUERY       nothing new left to ask for a missing claim: stop (no_new_evidence).
 *   RET4-CONTINUE       another round.
 *   RET4-READONLY-1     the gateway refuses any tool that is not a read tool inside the loop (`RunContext.readOnly`).
 *   RET4-UNSUPPORTED-1  a claim with no supporting evidence is marked "not found", and the answer is never given a value for it.
 */

/** Bounds as DATA. Every field is a number the caller can set; none is read from the model. */
export interface LoopBounds {
  /** Rounds of lookups, the first included. */
  maxRounds: number;
  /** Sub-query lookups in all rounds. */
  maxLookups: number;
  /** Tokens (prompt + completion) the loop's own model calls may use: decomposing, labelling, choosing tool arguments. */
  maxTokens: number;
  /** List-price cost of those calls. Enforced only when the run supplies a `costOf` (a price table); otherwise not evaluated. */
  maxCostUsd: number;
  /** Wall clock for the whole loop. */
  deadlineMs: number;
}

export const DEFAULT_LOOP_BOUNDS: LoopBounds = Object.freeze({
  maxRounds: 3, maxLookups: 8, maxTokens: 12_000, maxCostUsd: 0.02, deadlineMs: 25_000,
});

export type RetrievalStopReason = 'sufficient' | 'budget' | 'no_new_evidence' | 'fault';

/** One fact the answer needs. */
export interface LoopClaim {
  id: string;
  /** The fact in a sentence, as the answer would state it. */
  text: string;
  /** What to look up, in plain words. */
  query: string;
  /** Words (entities and attributes) the evidence must carry for this claim to count as supported. */
  needs: string[];
}

export interface Decomposition {
  claims: LoopClaim[];
  /** The decomposer found a part that asks for an action rather than a lookup. */
  hasAction: boolean;
  source: 'model' | 'fault';
  fault?: 'PLAN_TIMEOUT' | 'PLAN_BAD_OUTPUT' | 'PLAN_ERROR' | 'PLAN_UNAVAILABLE';
  usage?: { promptTokens: number; completionTokens: number };
}

export interface Decomposer {
  /** Never throws: a failure is a decomposition with `source: 'fault'` and a single claim, the question itself. */
  decompose(question: string, signal?: AbortSignal): Promise<Decomposition>;
  /**
   * For the claims still unsupported: another way to ask for each, and the model's own view of whether it has enough. The view
   * is recorded and NEVER decides (the evidence check does). Never throws; a failure is no new queries.
   */
  requery(input: { question: string; gaps: ReadonlyArray<{ claim: LoopClaim; asked: readonly string[] }> }, signal?: AbortSignal): Promise<Requery>;
}

export interface Requery {
  queries: Array<{ claimId: string; query: string }>;
  proposedEnough: boolean;
  usage?: { promptTokens: number; completionTokens: number };
}

/** What one lookup of one sub-query came to. */
export interface LookupOutcome {
  /** The retrieval tools that were called, with what each returned. */
  calls: Array<{ tool: string; outcome: 'ok' | 'empty' | 'failed'; rule?: string; sources: string[] }>;
  /** Short text of what was found (bounded), the only thing a claim is checked against. Empty when nothing was found. */
  text: string;
  usage: { promptTokens: number; completionTokens: number };
  /** A fixed code when the lookup itself could not run (no tool offered, the model named a tool outside the mode, a timeout). */
  fault?: 'NO_TOOL' | 'NO_CALL' | 'TIMEOUT' | 'ERROR';
}

export interface LookupRequest {
  claim: LoopClaim;
  query: string;
  /** The tools this lookup may call (read tools of the chosen mode, or every retrieval tool on a widened lookup). */
  tools: readonly string[];
}

/** The read-only retriever. `tools` never names a write tool and the gateway refuses one if it did (RET4-READONLY-1). */
export interface LoopRetriever {
  /** All retrieval tools this run is offered, read class only, by name. */
  offered(): Promise<ReadonlyArray<{ name: string; vendor?: string | undefined; riskClass?: string | undefined }>>;
  lookup(request: LookupRequest, signal?: AbortSignal): Promise<LookupOutcome>;
}

/** One row of the evidence table: sub-query to mode to rule to sources. */
export interface EvidenceRow {
  /** 1-based position among the loop's lookups. */
  n: number;
  round: number;
  claimId: string;
  subQuery: string;
  mode: RetrievalMode;
  /** The RET-1 rule that routed this lookup, or RET1-ESCALATE-1 when a missing claim was asked again through every retrieval tool. */
  rule: string;
  /** For a widened lookup: the rule that routed the first attempt. */
  routedBy?: string;
  fallbackFrom?: string;
  label: Pick<NeedLabel, 'need' | 'confidence' | 'source'> & { fault?: string };
  tools: string[];
  outcome: 'ok' | 'empty' | 'failed';
  sources: string[];
  /** Short text of what was found. */
  text: string;
  fault?: string;
}

export interface ClaimStatus {
  claim: LoopClaim;
  supported: boolean;
  /** Source ids that carry the claim's terms. */
  sources: string[];
  /** Terms the evidence does not carry. */
  missing: string[];
  /** Why not: 'no evidence' | 'terms missing'. */
  why?: string;
}

export interface LoopStop {
  reason: RetrievalStopReason;
  rule: string;
  detail: string;
  /** The model said it had enough while the check said it did not (recorded; the check won). */
  overruled: boolean;
}

export interface LoopUsage { promptTokens: number; completionTokens: number; costUsd: number | null; lookups: number; rounds: number; elapsedMs: number }

export interface LoopResult {
  /** Why the loop ran. */
  gate: { rule: string; reason: string };
  decomposition: Pick<Decomposition, 'source' | 'fault' | 'hasAction'> & { claims: number };
  claims: ClaimStatus[];
  evidence: EvidenceRow[];
  stop: LoopStop;
  usage: LoopUsage;
  bounds: LoopBounds;
}

/** What a finished run reports about its loop (`RetrievalRecord.loop`) and the signed row is written from. */
export type LoopRecord = Omit<LoopResult, 'bounds'> & { bounds: LoopBounds; tableVersion: number };
