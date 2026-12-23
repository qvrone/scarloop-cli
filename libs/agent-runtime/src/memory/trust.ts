import type { ClaimCheck } from '../decision/claim-check.js';
import type { ToolInvocationResult } from '../gateway.js';
import { citableText } from './fact-gate.js';
import type { MemoryRecord } from './types.js';

/**
 * What the agent may rely on when it reads its own memory.
 *
 * Before this, an episode stored `caller: <prompt>\nagent: <answer>` verbatim
 * whatever the run's ledger said, and the consolidator showed a model the whole
 * transcript, agent lines included. A model that said "booked!" about a write
 * the gate refused then taught itself, next call, that it had booked. Two
 * deterministic rules close that, and the model decides neither:
 *
 * - `episode_agent_text_needs_verified_claim`: the agent half of an episode is
 *   kept only when the run's claim (`checkClaim`, read back from the signed
 *   ledger) is `pass`, or the turn made no write to claim. Otherwise the half is
 *   stored as `[unverified]`.
 * - `memory_fact_needs_quote`: a consolidated fact is trusted only when the
 *   model's quote appears verbatim in a source episode's CALLER block. A fact
 *   without one is still written, tagged unverified, and never loaded into a
 *   prompt.
 *
 * Verification status is a tag the prompt renderer reads. The model never sees
 * or writes the tag, so it cannot upgrade a line itself. Tags and not a column,
 * so no migration; this typed helper is the only place a tag is spelled.
 */

export const EPISODE_RULE = 'episode_agent_text_needs_verified_claim';
export const FACT_RULE = 'memory_fact_needs_quote';

export type MemoryTrust = 'verified' | 'unverified' | 'failure' | 'awaiting-approval' | 'caller-quoted';

const TRUST_PREFIX = 'mem:trust=';
const TRUST_VALUES: readonly MemoryTrust[] = ['verified', 'unverified', 'failure', 'awaiting-approval', 'caller-quoted'];

/** What the stored agent half of an unverified episode says, in place of the model's words. */
export const UNVERIFIED_AGENT_TEXT = '[unverified]';

export function trustTag(trust: MemoryTrust): string {
  return `${TRUST_PREFIX}${trust}`;
}

/**
 * Prompt-derived keyword tags with anything that could read as a trust tag
 * removed. The tokenizer cannot produce `mem:trust=...` (it splits on ':' and
 * '='), so this is a second lock, not the first.
 */
export function plainTags(terms: readonly string[]): string[] {
  return terms.filter((term) => !term.toLowerCase().startsWith('mem:'));
}

/**
 * The trust a record carries, or `legacy` when it was written before this
 * existed. If tags conflict the least trusted one wins.
 */
export function trustOf(record: Pick<MemoryRecord, 'tags'>): MemoryTrust | 'legacy' {
  const found = new Set<MemoryTrust>();
  for (const tag of record.tags ?? []) {
    if (!tag.startsWith(TRUST_PREFIX)) continue;
    const value = tag.slice(TRUST_PREFIX.length) as MemoryTrust;
    if (TRUST_VALUES.includes(value)) found.add(value);
  }
  for (const order of ['unverified', 'failure', 'awaiting-approval', 'caller-quoted', 'verified'] as const) {
    if (found.has(order)) return order;
  }
  return 'legacy';
}

export interface EpisodeVerdict {
  rule: typeof EPISODE_RULE;
  trust: 'verified' | 'unverified';
  /** A write was refused, failed, is waiting on a person, or its outcome is unknown. */
  attemptFailed: boolean;
}

/**
 * Rule `episode_agent_text_needs_verified_claim`. The claim comes from the
 * ledger, never from the answer's words. Anything not provably fine is
 * unverified, including a claim that could not be computed (`unknown`).
 */
export function judgeEpisode(claim: ClaimCheck): EpisodeVerdict {
  const t = claim.tally;
  const attemptFailed = t.refused + t.failed + t.awaitingApproval + t.outcomeUnknown > 0;
  const nothingToClaim =
    claim.evidence === 'none' && t.effects === 0 && t.unconfirmed === 0 && t.duplicated === 0 && !attemptFailed;
  const verified = claim.evidence === 'pass' || nothingToClaim;
  return { rule: EPISODE_RULE, trust: verified ? 'verified' : 'unverified', attemptFailed };
}

const one = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * A short lesson about what did not happen, from the gateway's own results and
 * the ledger's counts. Never from the model's text, and never shaped like a
 * `caller:` line (the fact gate would read that as the caller's words).
 *
 * A write that is only waiting for a person's decision is NOT in here: that is
 * not a failure and can turn into a success, so it gets `approvalLesson` and its
 * own tag. Writing "failed" for it taught the agent to tell a customer that an
 * action the owner later approved never happened.
 */
export function failureLesson(
  results: readonly ToolInvocationResult[],
  claim: ClaimCheck,
  isWrite: (toolName: string) => boolean,
): string | null {
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (text: string): void => {
    if (!seen.has(text) && parts.length < 3) {
      seen.add(text);
      parts.push(text);
    }
  };
  for (const result of results) {
    // A handler that threw comes back with a placeholder risk class, so write-ness is the tool's own.
    if (!isWrite(result.toolName)) continue;
    if (result.outcome === 'blocked') {
      push(`tried ${result.toolName}, refused (${one(result.reason, 100)})`);
    } else if (result.outcome === 'escalated') {
      push(`tried ${result.toolName}, escalated, not done (${one(result.error, 100)})`);
    } else if (result.outcome === 'failure' && !result.approval) {
      push(`tried ${result.toolName}, failed (${one(result.error, 100)})`);
    }
  }
  if (claim.tally.outcomeUnknown > 0) push('a change could not be confirmed, outcome unknown');
  // The ledger counts a held write as failed (the thrown approval refusal carries a placeholder risk
  // class), so those are taken out before the generic line decides there is something to report.
  const held = new Set(results.filter((r) => r.outcome === 'failure' && r.approval && isWrite(r.toolName)).map((r) => r.toolName)).size;
  if (parts.length === 0 && claim.tally.refused + claim.tally.failed - held > 0) {
    push('a change was refused or failed, not done');
  }
  if (parts.length === 0) return null;
  return `lesson: ${parts.join('; ')}. These did not take effect.`.slice(0, 400);
}

/**
 * The lesson for a write that went to a person for approval. It states only what
 * was true when it was written (the request was made); it says nothing about the
 * outcome, because the decision happens later, outside any agent turn. The
 * renderer adds the caveat, so a stored row can never read as "this failed".
 */
export function approvalLesson(
  results: readonly ToolInvocationResult[],
  claim: ClaimCheck,
  isWrite: (toolName: string) => boolean,
): string | null {
  const names: string[] = [];
  for (const result of results) {
    if (result.outcome === 'failure' && result.approval && isWrite(result.toolName) && !names.includes(result.toolName)) {
      names.push(result.toolName);
    }
  }
  if (names.length === 0 && claim.tally.awaitingApproval === 0) return null;
  const what = names.length > 0 ? names.slice(0, 3).join(', ') : 'a change';
  return `lesson: asked a person to approve ${what}; no decision had been made when this turn ended.`;
}

/** Cut an episode at its first agent line: the caller block, as the fact gate reads it. */
export function callerBlock(content: string): string {
  const end = content.indexOf('\nagent:');
  return end === -1 ? content : content.slice(0, end);
}

/**
 * What the consolidator's model may read of one episode: the caller block,
 * plus the agent half only when the episode is tagged verified. A failure
 * lesson is never shown. Content that is not a conversation transcript is
 * passed through unchanged. Returns null when the episode is left out.
 */
export function distillerView(record: MemoryRecord): MemoryRecord | null {
  const trust = trustOf(record);
  if (trust === 'failure' || trust === 'awaiting-approval') return null;
  if (!record.content.startsWith('caller:')) return record;
  if (trust === 'verified') return record;
  return { ...record, content: callerBlock(record.content) };
}

export interface DistilledFact {
  fact: string;
  /** Words copied from a source episode's caller block. */
  quote?: string;
}


/**
 * The distiller's reply as `{fact, quote}` items. Anything that is not that
 * shape yields nothing: a reply the harness cannot read is dropped, never
 * guessed at (memory_fact_needs_quote then decides what the items are worth).
 */
export function parseDistilledFacts(content: string): DistilledFact[] {
  const start = content.indexOf('[');
  const end = content.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: DistilledFact[] = [];
  for (const item of parsed.slice(0, 5)) {
    if (item === null || typeof item !== 'object') continue;
    const { fact, quote } = item as { fact?: unknown; quote?: unknown };
    if (typeof fact !== 'string' || fact.trim() === '') continue;
    out.push({ fact: fact.trim(), ...(typeof quote === 'string' ? { quote } : {}) });
  }
  return out;
}

export interface SettledFact {
  fact: string;
  /** Source ids whose caller block holds the quote; empty when unsupported. */
  supportedBy: string[];
}

const MIN_QUOTE_CHARS = 8;

const squash = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const numbersOf = (text: string): string[] => text.match(/\p{N}+/gu) ?? [];

/**
 * Rule `memory_fact_needs_quote`. The model proposes `{fact, quote}`; the fact
 * is supported only when the quote appears verbatim (ignoring case and spacing)
 * in the caller block of at least one source, is long enough to mean something,
 * and every number in the fact appears in the quote, so a fabricated amount
 * cannot ride on an unrelated quote.
 */
export function settleFact(
  proposal: string | DistilledFact,
  sources: ReadonlyArray<{ id: string; text: string | null }>,
): SettledFact {
  const fact = typeof proposal === 'string' ? proposal : proposal.fact;
  const quote = typeof proposal === 'string' ? '' : (proposal.quote ?? '');
  const q = squash(quote);
  if (q.length < MIN_QUOTE_CHARS) return { fact, supportedBy: [] };
  const inQuote = new Set(numbersOf(q));
  if (numbersOf(squash(fact)).some((n) => !inQuote.has(n))) return { fact, supportedBy: [] };
  const supportedBy = sources.filter((s) => s.text !== null && squash(s.text).includes(q)).map((s) => s.id);
  return { fact, supportedBy };
}

/** Sources for settling an episode batch: only what a person wrote. */
export function episodeSources(episodes: readonly MemoryRecord[]): Array<{ id: string; text: string | null }> {
  return episodes.map((e) => ({ id: e.id, text: citableText(e) }));
}

/** Said in place of the content of a row that waited on a person's decision. */
export const AWAITING_APPROVAL_MARK =
  "[was waiting for a person's approval when written; it may have been decided since, so check before saying whether it was done]";

export interface RenderOptions {
  /**
   * Show a semantic fact the harness could not tie to the caller's words, marked as
   * such. Only for a reader whose job is to find a row in order to delete it (the
   * operator's /memory forget); never for anything that answers a customer.
   */
  keepUnverifiedFacts?: boolean;
}

/**
 * A record's content as any reader may see it, with its trust written into the
 * text, or null when it must not be shown. This is the one place a stored row
 * becomes words for a model or a person: the [memory] block, the `recall` tool,
 * the operator's `command__memory_find` and the staff Ask path all go through it,
 * so no reader can show a row more trusted than the harness marked it.
 *
 * Unverified lines say so; a model told "you may rely on them" would otherwise
 * rely on exactly the lines the harness could not confirm.
 */
export function markedContent(record: MemoryRecord, options: RenderOptions = {}): string | null {
  const trust = trustOf(record);
  if (record.tier === 'semantic') {
    if (trust === 'unverified') {
      return options.keepUnverifiedFacts ? `[unverified, never used by the agent] ${record.content}` : null;
    }
    if (trust === 'caller-quoted') return `[caller said, not checked] ${record.content}`;
    return record.content;
  }
  if (record.tier !== 'episodic') return record.content;
  if (trust === 'failure') return `[attempt failed, nothing was done] ${record.content}`;
  if (trust === 'awaiting-approval') return `${AWAITING_APPROVAL_MARK} ${record.content}`;
  // A row written before this existed has an agent half nothing ever checked.
  const unchecked = trust === 'unverified'
    || (trust === 'legacy' && record.origin !== 'operator' && record.content.startsWith('caller:') && record.content.includes('\nagent:'));
  if (unchecked) {
    return `[not confirmed] ${callerBlock(record.content)}\nagent: [not confirmed]`;
  }
  return record.content;
}

/** The prompt line for a record (see `markedContent`), or null when it must not be loaded. */
export function renderMemoryLine(record: MemoryRecord): string | null {
  const text = markedContent(record);
  return text === null ? null : `- ${text}`;
}

/**
 * The tag a search excludes on, for the semantic tier (`excludeTags: { semantic: [UNVERIFIED_TAG] }`), so
 * facts the prompt would drop do not use up its LIMIT. Not for episodes: an unverified episode is shown, masked.
 */
export const UNVERIFIED_TAG = trustTag('unverified');

/**
 * Rows to ask a store for so that the post-filter (`markedRecords`) still leaves
 * `limit`, for stores that cannot filter by tag themselves. Bounded.
 */
export const prefilterLimit = (limit: number): number => Math.min(Math.max(limit, 1) * 4, Math.max(limit, 60));

/**
 * Records ready to hand to a reader: each with its trust marked, rows that must
 * not be shown removed, cut to `limit` AFTER the removal. Search with
 * `excludeTags: { semantic: [UNVERIFIED_TAG] }` and `limit: prefilterLimit(limit)` first.
 */
export function markedRecords<T extends MemoryRecord>(
  records: readonly T[],
  limit: number,
  options: RenderOptions = {},
): Array<{ record: T; text: string }> {
  const out: Array<{ record: T; text: string }> = [];
  for (const record of records) {
    const text = markedContent(record, options);
    if (text === null) continue;
    out.push({ record, text });
    if (out.length >= limit) break;
  }
  return out;
}
