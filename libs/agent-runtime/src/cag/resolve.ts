import { findRedactionSpans } from '../memory/scrub.js';
import type { ChatMessage } from '../providers/types.js';
import { cagKey, type ReferenceBlockCache } from './cache.js';
import { compileReferenceBlock, DEFAULT_REFERENCE_MAX_TOKENS, MAX_REFERENCE_SOURCES, referenceVersion } from './compile.js';
import { sharedTerms, termsOf } from './terms.js';
import type { CompiledReference, ReferenceAttachment, ReferenceDecision, ReferenceSourceReader } from './types.js';

export interface ReferenceResolverDeps {
  reader: ReferenceSourceReader;
  cache: ReferenceBlockCache;
  /** The cap for a model, in estimated tokens. Default: DEFAULT_REFERENCE_MAX_TOKENS for every model. */
  maxTokensFor?: (modelId: string) => number;
}

export interface ReferenceQuestion {
  /** The run's workspace, from the verified run context (CAG-SCOPE-1). */
  workspaceId: string;
  modelId: string;
  question: string;
}

/** Values whose presence in a question makes it a lookup of one identified person or record (CAG-ROUTE-3). */
const IDENTIFYING = new Set(['EMAIL', 'PHONE', 'ID_NUMBER', 'DOB']);

export function isIdentifiedLookup(question: string): boolean {
  return findRedactionSpans(question).some((span) => IDENTIFYING.has(span.category));
}

const none = (rule: string, reason: string, extra: Partial<ReferenceDecision> = {}): ReferenceAttachment => ({
  version: extra.version ?? '', text: '', decision: { mode: 'none', rule, reason, ...extra },
});

/** What the model is told when the block is too big to preload: use retrieval. */
export function overflowNote(version: string, tokens: number, maxTokens: number): string {
  return `[reference v${version}]\nThe business's stable reference facts (about ${tokens} tokens) are larger than the preload cap (${maxTokens}), so they are not shown here. ` +
    'Look them up with your document search tool and answer only from what it returns.\n[/reference]';
}

function describeFailure(error: unknown): string {
  // The name and a code only: a driver message can carry a connection string or a value.
  const name = error instanceof Error ? error.name : 'Error';
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? `${name} ${code.slice(0, 40)}` : name;
}

/**
 * The whole CAG path for one question, ahead of the model call. Returns what to put in front of the model (possibly nothing)
 * and the decision with its rule. Never throws: a failure to read the marked sources is CAG-ERR-1 and the run goes on
 * without the block.
 *
 * Order matters: the identified-lookup rule runs before any read; the fingerprints are read on EVERY question, so the
 * version in the key is the database's present state (CAG-VER-1) and an edit is seen by the next question (CAG-KEY-1).
 */
export async function resolveReference(deps: ReferenceResolverDeps, input: ReferenceQuestion): Promise<ReferenceAttachment> {
  const { workspaceId, modelId, question } = input;
  if (!workspaceId) return none('CAG-SCOPE-1', 'no workspace on the run: no reference block');
  if (isIdentifiedLookup(question)) return none('CAG-ROUTE-3', 'the question carries a phone number, e-mail, ID or date of birth: an exact lookup of one record, not a reference fact');
  const maxTokens = deps.maxTokensFor?.(modelId) ?? DEFAULT_REFERENCE_MAX_TOKENS;
  let compiled: CompiledReference;
  let key: string;
  let cache: 'hit' | 'miss';
  try {
    const listing = await deps.reader.fingerprints(workspaceId, MAX_REFERENCE_SOURCES + 1);
    if (listing.items.length === 0) return none('CAG-EMPTY-1', 'the owner has marked no source as stable reference');
    if (listing.truncated || listing.items.length > MAX_REFERENCE_SOURCES) {
      return {
        version: '', text: '', decision: {
          mode: 'rag', rule: 'CAG-CAP-1', maxTokens, sourceCount: listing.items.length,
          reason: `more than ${MAX_REFERENCE_SOURCES} marked sources: too many to preload, answering by retrieval`,
        },
      };
    }
    const fingerprintVersion = referenceVersion(listing.items);
    key = cagKey(workspaceId, fingerprintVersion, modelId);
    const hit = deps.cache.get(key);
    if (hit) {
      compiled = hit;
      cache = 'hit';
    } else {
      const loaded = await deps.reader.load(workspaceId, listing.items.map((item) => item.id));
      compiled = compileReferenceBlock(loaded, { maxTokens });
      // A source edited between the listing and the load: the block is stored under the version of what was actually read.
      key = cagKey(workspaceId, compiled.version, modelId);
      deps.cache.set(key, compiled);
      cache = 'miss';
    }
  } catch (error) {
    return none('CAG-ERR-1', `reading the marked reference sources failed (${describeFailure(error)}): answering without the block`);
  }

  const dropped = compiled.dropped.length > 0 ? { dropped: compiled.dropped } : {};
  if (compiled.status === 'empty') {
    return none('CAG-EMPTY-1', 'every marked source was empty or held a personal value after removal', { version: compiled.version, key, cache, ...dropped });
  }
  const shared = sharedTerms(termsOf(question), compiled.terms);
  if (shared.length === 0) {
    return none('CAG-ROUTE-2', 'the question shares no distinctive term with the reference block', {
      version: compiled.version, key, cache, tokens: compiled.tokens, sourceCount: compiled.sources.length, ...dropped,
    });
  }
  const common = {
    version: compiled.version, key, cache, tokens: compiled.tokens, sourceCount: compiled.sources.length, removed: compiled.removed, ...dropped,
  };
  if (compiled.status === 'overflow') {
    const reason = `block is about ${compiled.tokens} tokens, over the cap of ${compiled.maxTokens}: answering by retrieval`;
    return {
      version: compiled.version, text: overflowNote(compiled.version, compiled.tokens, compiled.maxTokens),
      decision: { mode: 'rag', rule: 'CAG-CAP-1', reason, maxTokens: compiled.maxTokens, ...common },
    };
  }
  return {
    version: compiled.version, text: compiled.text,
    decision: { mode: 'cag', rule: 'CAG-ROUTE-1', reason: `question shares ${shared.slice(0, 5).join(', ')} with the reference block`, maxTokens, ...common },
  };
}

/** True when `answer` names the block version the way the block asks (CAG: answers cite the block version). */
export function citesReference(answer: string | null | undefined, version: string): boolean {
  if (!answer || !version) return false;
  return answer.includes(`reference v${version}`);
}

/**
 * The message the agent (and the evaluation) put in front of the model for an attached block: its own system message, marked as
 * the end of a cacheable prefix so a provider with prompt caching keeps it warm across different questions.
 */
export function referenceMessage(text: string): ChatMessage {
  return { role: 'system', content: text, cacheBreakpoint: true };
}
