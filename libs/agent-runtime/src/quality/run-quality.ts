import { canonicalToolArgsJson, confirmedVerification, type ToolInvocationResult } from '../gateway.js';
import type { RecordedEndReason } from '../ledger/recorder.js';

/**
 * The run quality tally (GAP 5, U1).
 *
 * Deterministic counters over one run's tool calls, computed in memory while
 * the run happens and summarised once at the end. It exists because the
 * 2026-10-12 run made 14 identical, successful Tavily searches and nothing
 * noticed: the agent's only repeat guard counts identical FAILURES, so a loop
 * of successes passed every check.
 *
 * COUNTS, NOT CONTENT
 *
 * The summary holds numbers and fixed enum strings only. Arguments, results,
 * the args hash and the id values compared for grounding live in this object
 * for the run and are never part of `summary()`. That keeps PII out of the
 * ledger by construction rather than by redaction (a spec walks the summary
 * and fails on any string outside the enums).
 *
 * MEASURE, NOT ACT
 *
 * Nothing here stops a run. A flag is a fact for alerts and reports; stopping
 * on it is a separate, owner-approved change.
 */

/** Bumped when a stored summary stops meaning what an old reader thinks it means. */
export const RUN_QUALITY_VERSION = 1;

/** Identical (tool, args) calls at which a run is flagged LOOP. 3 = the third identical call. */
export const LOOP_IDENTICAL_CALLS = 3;
/** Failed tool calls at which a run is flagged TOOL_ERROR_BURST. */
export const TOOL_ERROR_BURST_FAILURES = 3;

export const RUN_QUALITY_FLAGS = [
  'LOOP',
  'INVENTED_TOOL',
  'UNGROUNDED_ID',
  'WRITE_UNVERIFIED',
  'TOOL_ERROR_BURST',
  'NO_FINISH',
] as const;
export type RunQualityFlag = (typeof RUN_QUALITY_FLAGS)[number];

/** How the run ended: the ledger's recorded reasons, plus a run that threw. */
export type RunQualityEndReason = RecordedEndReason | 'error';
export const RUN_QUALITY_END_REASONS: readonly RunQualityEndReason[] = [
  'completed',
  'cancelled',
  'max_iterations',
  'max_wall_clock',
  'max_spend',
  'control_unavailable',
  'denial_limit',
  'error',
];

const NO_FINISH_REASONS: ReadonlySet<RunQualityEndReason> = new Set(['max_iterations', 'max_wall_clock', 'max_spend']);

export interface RunQuality {
  version: typeof RUN_QUALITY_VERSION;
  /** Tool calls the run processed (each got a result, real or refused). */
  toolCalls: number;
  /** Distinct registered tool names called. */
  distinctTools: number;
  /** Largest count of calls sharing one tool name and the same canonical args. */
  maxIdenticalCalls: number;
  /** Sum over (tool, args) groups of (count - 1). */
  identicalRepeats: number;
  /** Calls naming a tool this run did not have. */
  unregisteredToolCalls: number;
  /** Calls refused with `tool_not_loaded`. */
  notLoadedBlocks: number;
  /** Distinct id-shaped argument values never shown to the model before the call. */
  ungroundedIds: number;
  failures: number;
  blocked: number;
  escalated: number;
  /** Successful calls of a tool whose risk class is not `read`. */
  writes: number;
  /** Of `writes`, those that returned a confirmed read-back with a proof. */
  writesVerified: number;
  /** Calls that failed with OUTCOME_UNKNOWN: may or may not have taken effect. */
  writesOutcomeUnknown: number;
  endReason: RunQualityEndReason;
  flags: RunQualityFlag[];
}

/** One processed tool call: what the model asked for and what came back. */
export interface TalliedCall {
  name: string;
  args: Record<string, unknown>;
  result: ToolInvocationResult;
}

export interface RunQualityTallyOptions {
  /** Every tool name this run actually had (registered plus sources). */
  registeredTools: Iterable<string>;
  /**
   * Ids known to be true facts about the run (workspace, user, session,
   * subject). A call that passes one of these did not invent it.
   */
  knownIds?: Iterable<string | undefined | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `id`, `ids`, `page_id`, `pageId`, `pageIds`, `pageID`. Not `paid`, `valid`, `void`. */
const ID_KEY = /^(ids?|.+_ids?|.*[a-z0-9](Id|ID|Ids|IDs))$/;
const MAX_ARG_DEPTH = 8;

export class RunQualityTally {
  private readonly registered: ReadonlySet<string>;
  /** Everything the model was shown and did not write itself, lower-cased. In memory only. */
  private readonly shown: string[] = [];
  /** (tool, canonical args) → count. The key never leaves this object. */
  private readonly identical = new Map<string, number>();
  /** Ungrounded id values, distinct across the run. In memory only. */
  private readonly ungrounded = new Set<string>();
  private readonly toolsCalled = new Set<string>();
  private readonly counts = {
    toolCalls: 0,
    unregisteredToolCalls: 0,
    notLoadedBlocks: 0,
    failures: 0,
    blocked: 0,
    escalated: 0,
    writes: 0,
    writesVerified: 0,
    writesOutcomeUnknown: 0,
  };

  constructor(options: RunQualityTallyOptions) {
    this.registered = new Set(options.registeredTools);
    for (const id of options.knownIds ?? []) {
      if (typeof id === 'string' && id) this.shown.push(id.toLowerCase());
    }
  }

  /**
   * Text the model was shown before its next call: system prompt, memory,
   * history, the user's turn, the tool schemas. An id that appears here is
   * grounded.
   */
  observeShown(text: string | null | undefined): void {
    if (text) this.shown.push(text.toLowerCase());
  }

  /**
   * One model step's tool calls, after they ran.
   *
   * Taken per step, not per call: calls in one step were all written before
   * any of their results existed, so a result is grounding only for later
   * steps — never for a sibling call in the same step.
   */
  recordStep(calls: readonly TalliedCall[]): void {
    for (const call of calls) this.count(call);
    for (const call of calls) {
      const { result } = call;
      if (result.outcome === 'success' || result.outcome === 'replayed') {
        this.observeShown(safeJson(result.value));
      }
    }
  }

  summary(endReason: RunQualityEndReason): RunQuality {
    let maxIdenticalCalls = 0;
    let identicalRepeats = 0;
    for (const n of this.identical.values()) {
      if (n > maxIdenticalCalls) maxIdenticalCalls = n;
      identicalRepeats += n - 1;
    }
    const c = this.counts;
    const quality: Omit<RunQuality, 'flags'> = {
      version: RUN_QUALITY_VERSION,
      toolCalls: c.toolCalls,
      distinctTools: this.toolsCalled.size,
      maxIdenticalCalls,
      identicalRepeats,
      unregisteredToolCalls: c.unregisteredToolCalls,
      notLoadedBlocks: c.notLoadedBlocks,
      ungroundedIds: this.ungrounded.size,
      failures: c.failures,
      blocked: c.blocked,
      escalated: c.escalated,
      writes: c.writes,
      writesVerified: c.writesVerified,
      writesOutcomeUnknown: c.writesOutcomeUnknown,
      endReason,
    };
    return { ...quality, flags: flagsFor(quality) };
  }

  private count({ name, args, result }: TalliedCall): void {
    const c = this.counts;
    c.toolCalls += 1;

    const key = identityKey(name, args);
    this.identical.set(key, (this.identical.get(key) ?? 0) + 1);

    if (this.registered.has(name)) this.toolsCalled.add(name);
    else c.unregisteredToolCalls += 1;

    for (const id of idValues(args)) {
      if (!this.isShown(id)) this.ungrounded.add(id);
    }

    switch (result.outcome) {
      case 'success':
        if (result.riskClass !== 'read') {
          c.writes += 1;
          if (confirmedVerification(result.value)) c.writesVerified += 1;
        }
        break;
      case 'failure':
        c.failures += 1;
        if (result.error.startsWith('OUTCOME_UNKNOWN:')) c.writesOutcomeUnknown += 1;
        break;
      case 'blocked':
        c.blocked += 1;
        if (result.code === 'tool_not_loaded') c.notLoadedBlocks += 1;
        break;
      case 'escalated':
        c.escalated += 1;
        break;
      default:
        // `replayed`: the effect happened on an earlier call and was counted there.
        break;
    }
  }

  /** The value appears, on alphanumeric boundaries, in something the model was shown. */
  private isShown(id: string): boolean {
    return this.shown.some((text) => containsToken(text, id));
  }
}

export function flagsFor(q: Omit<RunQuality, 'flags'>): RunQualityFlag[] {
  const flags: RunQualityFlag[] = [];
  if (q.maxIdenticalCalls >= LOOP_IDENTICAL_CALLS) flags.push('LOOP');
  if (q.unregisteredToolCalls >= 1) flags.push('INVENTED_TOOL');
  if (q.ungroundedIds >= 1) flags.push('UNGROUNDED_ID');
  // An OUTCOME_UNKNOWN write is a write nobody read back, so it flags too.
  if (q.writesVerified < q.writes || q.writesOutcomeUnknown > 0) flags.push('WRITE_UNVERIFIED');
  if (q.failures >= TOOL_ERROR_BURST_FAILURES) flags.push('TOOL_ERROR_BURST');
  if (NO_FINISH_REASONS.has(q.endReason)) flags.push('NO_FINISH');
  return flags;
}

/** Tool name plus canonical args: key order does not matter, values do. */
function identityKey(name: string, args: Record<string, unknown>): string {
  let canonical: string;
  try {
    canonical = canonicalToolArgsJson(args);
  } catch {
    // Unserialisable args cannot be compared; count the call as unique.
    canonical = `\u0000unique:${Math.random()}`;
  }
  return `${name}\u0000${canonical}`;
}

/** Id-shaped values in the args: any uuid, and any scalar under an id-named key. Lower-cased, distinct. */
function idValues(args: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const visit = (value: unknown, idKey: boolean, depth: number): void => {
    if (depth > MAX_ARG_DEPTH || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed && (idKey || UUID.test(trimmed))) out.add(trimmed.toLowerCase());
      return;
    }
    if (typeof value === 'number') {
      if (idKey && Number.isFinite(value)) out.add(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, idKey, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        visit(child, ID_KEY.test(key), depth + 1);
      }
    }
  };
  visit(args, false, 0);
  return out;
}

const isAlnum = (ch: string | undefined): boolean => ch !== undefined && /[a-z0-9]/.test(ch);

/** `needle` occurs in `haystack` with no letter or digit directly either side. */
function containsToken(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    if (!isAlnum(haystack[at - 1]) && !isAlnum(haystack[at + needle.length])) return true;
    from = at + 1;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}
