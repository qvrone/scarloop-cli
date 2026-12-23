/**
 * cache-augmented answers (CAG) for a workspace's STABLE reference facts (policies, price lists, opening hours, a
 * product catalogue: whatever the owner marked stable, in any domain).
 *
 * The idea: facts that rarely change are compiled once into one versioned text block and put at the front of the
 * model's prompt as a stable prefix (the provider's prompt cache keeps it warm), instead of being searched for on every
 * question. The block is data the owner chose; the model reads it, and a deterministic rule (not the model) decides
 * whether it is attached, whether it fits, and which cached copy a question may see.
 *
 * Rules (each one is recorded on the run, `ReferenceDecision.rule`):
 *   CAG-SCOPE-1  the workspace is the run's. The reader is handed it by the composition root; no argument the model
 *                controls can name another.
 *   CAG-KEY-1    cache key = workspace id + source version + model id. A source edit changes the version, so the next
 *                question computes a new key and never sees the old block.
 *   CAG-VER-1    the version is a hash of every source's own content key (and the compiler id). It is computed from
 *                what the database holds NOW, on every question, before the cache is consulted.
 *   CAG-CAP-1    the block has a size cap. Over it, nothing is attached and the question falls back to retrieval (RAG,
 *                the `ask_business` tool); the reason, sizes and version are recorded.
 *   CAG-PII-1    contact and identity values (phone, e-mail, ID number, date of birth, address) are removed from every
 *                source before it is compiled. Money amounts stay (a price list is the point of the block), and so do the
 *                health words the scrubber guesses at (see scrub.ts for why).
 *   CAG-PII-2    a source that still holds one of those values after removal is dropped whole, not compiled.
 *   CAG-ROUTE-1  attach when the question shares a distinctive term with the block.
 *   CAG-ROUTE-2  do not attach when it shares none (the question is not about these facts).
 *   CAG-ROUTE-3  do not attach to a lookup of one identified person or record (a phone number, an e-mail, an ID in the
 *                question): that is an exact-match lookup, never a reference fact.
 *   CAG-EMPTY-1  the owner has marked nothing stable: nothing is attached.
 *   CAG-ERR-1    reading the sources failed: nothing is attached, the run goes on without the block, the failure is recorded.
 */

export type ReferenceSourceKind = 'document' | 'fact';

/** What the cheap listing returns for one marked source: no text, only a key that changes when the text changes. */
export interface ReferenceFingerprint {
  /** Stable within the workspace: `doc:<kb_documents.id>` or `fact:<reference_sources.id>`. */
  id: string;
  kind: ReferenceSourceKind;
  label: string;
  /** Changes whenever the source's text changes (a content hash computed by the store). */
  versionKey: string;
}

export interface ReferenceSourceText extends ReferenceFingerprint {
  text: string;
}

/**
 * The port to the owner's marked sources. Both calls run inside the workspace's scoped transaction and name the workspace
 * in every statement (CAG-SCOPE-1). `fingerprints` is the one call made on every question; `load` only on a cache miss.
 */
export interface ReferenceSourceReader {
  fingerprints(workspaceId: string, limit: number): Promise<{ items: ReferenceFingerprint[]; truncated: boolean }>;
  load(workspaceId: string, ids: readonly string[]): Promise<ReferenceSourceText[]>;
}

export interface DroppedSource {
  id: string;
  reason: 'pii_residual' | 'empty' | 'not_loaded';
}

/** What compiling produced. `terms` is the lower-case stem set used by CAG-ROUTE-1/2; it holds words, never values. */
export type CompiledReference =
  | {
      status: 'ok';
      version: string;
      /** The system message, header and footer included. */
      text: string;
      tokens: number;
      sources: Array<{ id: string; label: string; versionKey: string }>;
      removed: Record<string, number>;
      dropped: DroppedSource[];
      terms: ReadonlySet<string>;
    }
  | {
      status: 'overflow';
      version: string;
      tokens: number;
      maxTokens: number;
      sources: Array<{ id: string; label: string; versionKey: string }>;
      removed: Record<string, number>;
      dropped: DroppedSource[];
      terms: ReadonlySet<string>;
    }
  | { status: 'empty'; version: string; dropped: DroppedSource[]; terms: ReadonlySet<string> };

export type ReferenceMode = 'cag' | 'rag' | 'none';

/** The deterministic decision recorded for a run: which mode, which rule, why, which block version. */
export interface ReferenceDecision {
  mode: ReferenceMode;
  rule: string;
  reason: string;
  version?: string;
  /** The cache key used (workspace id, version and model id): recorded so a stale serve is visible. */
  key?: string;
  tokens?: number;
  maxTokens?: number;
  sourceCount?: number;
  cache?: 'hit' | 'miss';
  removed?: Record<string, number>;
  dropped?: DroppedSource[];
}

/** What the agent is handed: the system message to put in the stable prefix (may be empty), and the decision. */
export interface ReferenceAttachment {
  version: string;
  text: string;
  decision: ReferenceDecision;
}

/** What a finished run reports about its reference block. */
export interface ReferenceRecord extends ReferenceDecision {
  /** True when the answer names the block version (`reference v<version>`), as the block asks. */
  cited: boolean;
}
