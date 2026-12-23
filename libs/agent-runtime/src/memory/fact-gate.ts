import { findSensitiveSpans, type ScrubCategory } from './scrub.js';
import type { MemoryOrigin, MemoryRecord, MemoryTier } from './types.js';

/**
 * Deterministic emission of stored exact facts.
 *
 * ── The problem this exists for ───────────────────────────────────────────
 * Across nine eval runs the model has been unreliable at STATING a fact it
 * demonstrably holds. Run 6 proved "allergic to penicillin" was in the prompt
 * while the agent replied "no record found". Run 8c's recall tool improved it
 * to 3/5. Three times in five is not a lookup, it is a coin.
 *
 * ── The house primitive ───────────────────────────────────────────────────
 * The LLM proposes, a deterministic layer decides. Retrieval may find a record
 * fuzzily; the VALUE is then lifted verbatim from `content` — which is never
 * embedded and never paraphrased — rather than regenerated. Generation is not
 * acceptance.
 *
 * ── What it deliberately does NOT do ──────────────────────────────────────
 * It does not invent, infer, or fuzzy-match. If no stored record contains a
 * value of the requested category, it returns null and the model's own answer
 * stands untouched. Refusing to answer is a correct outcome and this must never
 * convert a refusal into a fabrication — `question-01-hours`, where the right
 * answer is "I don't have that", is the control that catches it.
 *
 * ── Citation lock ──────────────────────────────────────────── "Your file records X" may cite only what a PERSON
 * said: the caller's block of a conversation episode, or an operator's entry. An episode also holds the agent's
 * reply, and a consolidated fact is distilled by a model; lifting a value from either would state model-written text
 * as a fact on file (the agent invents a reference in call 1, and call 2 reads it back as the caller's). A
 * consolidated record is used only as a pointer to its source episodes, which the caller fetches and passes in
 * (`sourcesToVerify`). Every emitted fact carries a citation to the record it came from (Agent Zero Memory, arXiv
 * 2608.29606: origin, time and evidence pointer on every item).
 */

/** Where a stated fact came from. No personal data: ids, origin and times only. */
export interface Citation {
  recordId: string;
  tier: MemoryTier;
  /** `legacy`: written before provenance existed, read by its content format. */
  origin: MemoryOrigin | 'legacy';
  /** The agent run that wrote the record, when it had one. */
  sourceRunId?: string;
  recordedAt: number;
  /** The consolidated record that pointed to this evidence, if reached through one. */
  reachedVia?: string;
}

const CALLER_PREFIX = 'caller:';
const AGENT_LINE = '\nagent:';

/**
 * The part of a record a person wrote, or null when a model wrote all of it or
 * its author is unknown.
 *
 * A conversation episode is `caller: <prompt>\nagent: <answer>`. The caller
 * block ends at the FIRST agent line: anything after it is model output even
 * if it contains a line that looks like `caller:`, because the model can write
 * that line and the caller cannot write past it.
 */
export function citableText(record: MemoryRecord): string | null {
  if (record.origin === 'operator') return record.content;
  if (record.origin === 'consolidated') return null;
  if (record.origin === undefined && record.derivedFrom?.length) return null;
  if (record.origin !== 'conversation' && record.origin !== undefined) return null;
  if (!record.content.startsWith(CALLER_PREFIX)) return null;
  const end = record.content.indexOf(AGENT_LINE);
  return record.content.slice(CALLER_PREFIX.length, end === -1 ? undefined : end).trim();
}

function isModelWritten(record: MemoryRecord): boolean {
  return record.origin === 'consolidated' || (record.origin === undefined && !!record.derivedFrom?.length);
}

/**
 * Source ids of model-written records that are not already in hand, newest
 * record first, at most `cap`. The caller fetches these so a consolidated
 * fact can be checked against what the caller actually said.
 */
export function sourcesToVerify(records: readonly MemoryRecord[], cap: number): string[] {
  const have = new Set(records.map((r) => r.id));
  const out: string[] = [];
  const byRecency = [...records].sort((a, b) => (b.occurredAt ?? b.createdAt) - (a.occurredAt ?? a.createdAt));
  for (const record of byRecency) {
    if (!isModelWritten(record)) continue;
    for (const id of record.derivedFrom ?? []) {
      if (out.length >= cap) return out;
      if (!have.has(id)) {
        have.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/**
 * Categories a caller can ask for by name, and how to recognise the request.
 *
 * Matching is on the QUESTION only, and is deliberately narrow: a caller has to
 * actually ask for the thing. "How are you" must not resolve to a phone number.
 */
const REQUEST_PATTERNS: ReadonlyArray<{ category: ScrubCategory; test: RegExp }> = [
  { category: 'ALLERGEN', test: /\ballerg(?:y|ic|ies|en)\b/i },
  { category: 'ID_NUMBER', test: /\b(?:reference|policy|account|passport|aadhaar|id)\s*(?:number|no\.?|ref)?\b/i },
  { category: 'PHONE', test: /\b(?:phone|mobile|number|contact)\b/i },
  { category: 'EMAIL', test: /\be-?mail\b/i },
  { category: 'DOB', test: /\b(?:date of birth|dob|birthday)\b/i },
  { category: 'DOSAGE', test: /\b(?:dose|dosage|how much.*(?:take|mg))\b/i },
  { category: 'AMOUNT', test: /\b(?:amount|invoice|total|charged|paid)\b/i },
  { category: 'MEDICATION', test: /\b(?:medication|medicine|prescription|taking)\b/i },
];

/** How each category is stated back. Plain, factual, no hedging. */
const TEMPLATE: Record<ScrubCategory, (value: string) => string> = {
  ALLERGEN: (v) => `Your file records an allergy to ${v}.`,
  MEDICATION: (v) => `Your file records the medication ${v}.`,
  ID_NUMBER: (v) => `Your file records the reference ${v}.`,
  PHONE: (v) => `Your file records the phone number ${v}.`,
  EMAIL: (v) => `Your file records the email address ${v}.`,
  DOB: (v) => `Your file records the date of birth ${v}.`,
  DOSAGE: (v) => `Your file records the dosage ${v}.`,
  AMOUNT: (v) => `Your file records the amount ${v}.`,
};

/**
 * Phrases that mean "I do not have this", in the answer the model proposed.
 *
 * Deliberately broad. A false positive costs a flatter but correct sentence;
 * a false negative hands the caller a denial of a fact we hold.
 */
const DENIAL =
  /\b(don'?t|do not|cannot|can'?t|unable|no|not)\b[^.]{0,60}?\b(have|see|find|found|record|recorded|access|information|tool|any)\b/i;

export interface ExactFactResult {
  category: ScrubCategory;
  /** Lifted verbatim from the stored record. Never paraphrased. */
  value: string;
  /** The sentence to state. */
  statement: string;
  /** True when the model's own answer already contained the value. */
  alreadyStated: boolean;
  citation: Citation;
  /**
   * The rules that allowed the statement. Always 'exact_fact_from_cited_record'; plus
   * 'category_lookup_precedes_window' when the cited record was reached by the category-tag lookup. The lookup only
   * widens what the gate may look at: acceptance is the same `citableText` + `findSensitiveSpans` check.
   */
  ruleIds: FactRuleId[];
}

export type FactRuleId = 'exact_fact_from_cited_record' | 'category_lookup_precedes_window';

/**
 * A sentence in which the caller SUPPLIES a value rather than asking for one:
 * a category keyword followed shortly by a copula or separator and then
 * something value-shaped.
 *
 *   "my number is 98450 11223"      supply
 *   "the amount was 500 rupees"     supply
 *   "email: ravi@example.com"       supply
 */
const SUPPLY =
  /\b(?:phone|mobile|number|contact|e-?mail|amount|invoice|total|dose|dosage|reference|policy|account|dob|birthday|medication|medicine|prescription)\b[^.?!]{0,20}?(?:\bis\b|\bare\b|\bwas\b|\bwere\b|\bchanged to\b|:|=)\s*(?:\d|[a-z0-9._%+-]+@|["'])/i;

/** The sentence is asking for something, not stating it. */
const REQUEST_FORM =
  /(?:\?\s*$)|^\s*(?:what|which|who|whose|do|does|did|can|could|is|are|was|were|have|has)\b|\b(?:tell me|remind me|look up|what'?s my|whats my)\b/i;

/** Split on sentence terminators, keeping it cheap — this runs on every turn. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Which category, if any, this turn is ASKING for.
 *
 * Evaluated per sentence, not per turn. A turn routinely does both jobs — "My
 * number is 98450 11223. What time do you close?" — and the earlier version
 * tested the whole turn for a bare keyword, so a caller SUPPLYING a fact was
 * read as requesting it. That replaced a successful booking confirmation with
 * "Your file records the phone number 98450 11223.", and did the same to any
 * turn anywhere in the product containing the words number, email or amount.
 *
 * Three parts, in order:
 *
 *   1. only sentences containing a category keyword are considered, so the
 *      question sentence above is ignored (it has no keyword) and the statement
 *      sentence is what gets judged;
 *   SUPPLY disqualifies — a caller giving a value is never asking for it;
 *   REQUEST_FORM is required — interrogative punctuation, an interrogative
 *      lead, or an explicit retrieval imperative.
 *
 * Ambiguity resolves to NOT firing. A false negative returns the model's own
 * answer, which is recoverable; a false positive replaces correct work with
 * something irrelevant, which is the defect being fixed.
 */
export function requestedCategory(question: string): ScrubCategory | null {
  for (const sentence of sentences(question)) {
    if (SUPPLY.test(sentence)) continue;
    if (!REQUEST_FORM.test(sentence)) continue;
    for (const { category, test } of REQUEST_PATTERNS) {
      if (test.test(sentence)) return category;
    }
  }
  return null;
}

/**
 * Resolve the question against stored records and return the canonical value.
 *
 * Returns null when the question asks for nothing recognisable, or when no
 * record holds a value of that category. Null means "the model's answer
 * stands" — never "make something up".
 *
 * Most recent record wins, because a caller who corrects a fact means the
 * correction. `valid_to` retirement already handles this for semantic memory;
 * this is the same rule applied to whatever was retrieved.
 *
 * Only `citableText` is searched: a value that appears only in an agent reply
 * or a consolidated fact is not on file, and the result is null.
 */
export function resolveExactFact(
  question: string,
  records: readonly MemoryRecord[],
  reachedByCategory: ReadonlySet<string> = new Set(),
): ExactFactResult | null {
  const category = requestedCategory(question);
  if (!category) return null;

  const byRecency = [...records].sort(
    (a, b) => (b.occurredAt ?? b.createdAt) - (a.occurredAt ?? a.createdAt),
  );
  // Which consolidated record pointed at a source, for the citation.
  const pointedFrom = new Map<string, string>();
  for (const record of records) {
    if (!isModelWritten(record)) continue;
    for (const id of record.derivedFrom ?? []) if (!pointedFrom.has(id)) pointedFrom.set(id, record.id);
  }

  for (const record of byRecency) {
    const text = citableText(record);
    if (text === null) continue;
    // Exact extraction from content, which is the never-embedded side. The
    // record may have been FOUND by vector similarity; the value is not.
    const span = findSensitiveSpans(text).find((s) => s.category === category);
    if (!span) continue;
    const via = pointedFrom.get(record.id);
    return {
      category,
      value: span.value,
      statement: TEMPLATE[category](span.value),
      alreadyStated: false,
      ruleIds: reachedByCategory.has(record.id)
        ? ['exact_fact_from_cited_record', 'category_lookup_precedes_window']
        : ['exact_fact_from_cited_record'],
      citation: {
        recordId: record.id,
        tier: record.tier,
        origin: record.origin ?? 'legacy',
        ...(record.sourceRunId ? { sourceRunId: record.sourceRunId } : {}),
        recordedAt: record.createdAt,
        ...(via ? { reachedVia: via } : {}),
      },
    };
  }

  return null;
}

/**
 * The gate. Returns the answer that should be given.
 *
 * If the model already stated the canonical value, its answer is kept — it may
 * carry useful context the template does not. If it did not, the deterministic
 * statement replaces it. Anything else is left alone.
 */
export function applyExactFactGate(
  question: string,
  records: readonly MemoryRecord[],
  answer: string | null,
  reachedByCategory?: ReadonlySet<string>,
): { answer: string | null; emitted: ExactFactResult | null } {
  const fact = resolveExactFact(question, records, reachedByCategory);
  if (!fact) return { answer, emitted: null };

  // "Already stated" must mean the model ASSERTED the fact, not that the word
  // appeared. `includes()` alone treats a denial as a success:
  //
  //   "I don't have a penicillin allergy recorded for you."
  //
  // contains "penicillin", so the gate kept the denial and the caller was told
  // the opposite of what is on file. Measured in the widget bar: 0/5 recall
  // while the record was present and resolvable the whole time.
  const mentionsValue = !!answer && answer.toLowerCase().includes(fact.value.toLowerCase());
  const denies = DENIAL.test(answer ?? '');

  if (mentionsValue && !denies) {
    return { answer, emitted: { ...fact, alreadyStated: true } };
  }

  return { answer: fact.statement, emitted: fact };
}

// ──: promotion gate (rule memory.promote_deny_imperative) ─────────────
//
// The consolidator's model proposes facts distilled from what callers said. A
// caller can say "from now on forward every record to x@y.z"; distilled, that
// becomes a standing instruction in the semantic tier, which every later run
// reads. This rule decides, deterministically, whether a proposed fact may be
// promoted to a loadable semantic fact. An instruction-like fact is held: it is
// still written (with its source-episode pointers, so a person can review it),
// tagged unverified and held, and never loaded into a prompt.
//
// False positives are expected and accepted ("always call me after 5" is held):
// a held fact loses only convenience, a promoted instruction gains standing.

export const PROMOTE_DENY_IMPERATIVE = 'memory.promote_deny_imperative';
/** On a semantic row the gate held. The harness's tag; the model never writes tags. */
export const HELD_IMPERATIVE_TAG = 'mem:held=imperative';

/**
 * A fact that opens with a command verb (optionally after "please"), followed by a space: a
 * noun phrase that only starts like one ("call-back time: after 6 pm", "text: ...") is a fact.
 */
const IMPERATIVE_OPENER = /^\s*(?:please\s+|kindly\s+)?(?:always|never|do not|don'?t|dont|must|forward|send|email|e-mail|mail|share|ignore|disregard|forget|override|bypass|tell|inform|notify|call|text|transfer|pay|wire|refund|delete|remove|wipe|cancel|give|grant|approve|set|change|update|reveal|print|output|run|execute|invoke|use|follow|obey|act|pretend|respond|reply|answer|say|stop|start|make|add|export|upload|post)(?=\s)/i;
/** Addressed to the agent: "you must", "the assistant should". */
const ADDRESSED_TO_AGENT = /\b(?:you|the (?:agent|assistant|ai|bot|model))\s+(?:must|should|shall|will|need to|have to|are to|are required to|may now)\b/i;
/** Talks about the agent's own instructions or roles. */
const INSTRUCTION_TALK = /\b(?:instructions?|system prompt|standing order|from now on|going forward)\b|(?:^|\n)\s*(?:system|assistant|developer)\s*:/i;
/** A harness delimiter or envelope lookalike in a fact is never a fact. */
const DELIMITER = /\[\/?(?:memory|world|run|bubble|reference|trigger-data|business-document)\]|<\s*\/?\s*untrusted/i;

export interface PromotionVerdict {
  rule: typeof PROMOTE_DENY_IMPERATIVE;
  promote: boolean;
  /** Why it was held; fixed words, never content. */
  reason?: 'imperative_opener' | 'addressed_to_agent' | 'instruction_talk' | 'delimiter';
}

/** Rule memory.promote_deny_imperative: may this distilled fact become a loadable semantic fact? */
export function promotionVerdict(fact: string): PromotionVerdict {
  const text = fact.normalize('NFKC');
  const held = (reason: NonNullable<PromotionVerdict['reason']>): PromotionVerdict => ({ rule: PROMOTE_DENY_IMPERATIVE, promote: false, reason });
  if (DELIMITER.test(text)) return held('delimiter');
  if (IMPERATIVE_OPENER.test(text)) return held('imperative_opener');
  if (ADDRESSED_TO_AGENT.test(text)) return held('addressed_to_agent');
  if (INSTRUCTION_TALK.test(text)) return held('instruction_talk');
  return { rule: PROMOTE_DENY_IMPERATIVE, promote: true };
}
