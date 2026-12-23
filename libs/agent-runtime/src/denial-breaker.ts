import { breakerKey, InMemoryCircuitBreakerStore } from './bypass/circuit-breaker.js';
import type { ToolInvocationResult } from './gateway.js';

/**
 * The run-level denial breaker.
 *
 * A model that is refused by a rule tends to try again with the arguments
 * varied (a smaller amount, another id, a reworded note). Nothing it can vary
 * changes the rule, so retrying only spends the run. The breaker counts the
 * run's policy and autonomy refusals, keyed by the RUN (never by tool name and
 * arguments, which every variation evades), and at 3 in a row or 20 in all the
 * loop ends the run with `denial_limit` and hands the pending intent to a person.
 * The thresholds copy Claude Code's auto mode (3 consecutive blocks or 20 total).
 */
export const DENIAL_LIMITS = Object.freeze({ consecutive: 3, total: 20 });

/** The named rules the signed ledger records for the ending. */
export const DENIAL_LIMIT_RULES = Object.freeze({
  consecutive: 'denial_limit_consecutive',
  total: 'denial_limit_total',
} as const);
export type DenialLimitRule = (typeof DENIAL_LIMIT_RULES)[keyof typeof DENIAL_LIMIT_RULES];

/** How the breaker runs: absent or 'off' counts nothing; 'shadow' reports a would-stop; 'enforce' stops. */
export type DenialBreakerMode = 'off' | 'shadow' | 'enforce';

/**
 * Blocked codes that are the agent steering itself, not a rule refusing the
 * intent: load the tool first, use the earlier read, wait for the person, look
 * the id up first. None of them says the intent is not allowed.
 */
export const NOT_A_DENIAL: ReadonlySet<string> = new Set([
  'tool_not_loaded',
  'identical_repeat',
  'handoff_open',
  'handoff_unknown',
  'ungrounded_arg',
  // 3 row 2b: the agent repeated a write whose target is already in the asked state; nothing refused it.
  'ALREADY_IN_STATE',
]);

/** Autonomy refusals arrive as thrown errors; the agent keeps their code on the failure. */
export const AUTONOMY_DENIAL_CODES: ReadonlySet<string> = new Set(['AUTONOMY_LEVEL_TOO_LOW', 'AUTONOMY_CAP_EXCEEDED']);

/** Harness tools whose results say nothing about the intent: they neither count nor reset. */
const META_TOOLS: ReadonlySet<string> = new Set(['tool_search', 'read_spill', 'defer']);

const CODE_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The denial code of a result, or null when the result is not a policy or autonomy refusal. */
export function denialCodeOf(result: ToolInvocationResult): string | null {
  if (result.outcome === 'blocked') {
    const code = result.code && CODE_SHAPE.test(result.code) ? result.code : 'blocked';
    return NOT_A_DENIAL.has(code) ? null : code;
  }
  if (result.outcome === 'failure' && result.code && AUTONOMY_DENIAL_CODES.has(result.code)) return result.code;
  return null;
}

export interface DenialTrip {
  rule: DenialLimitRule;
  /** The tool whose refusal tripped the breaker: the pending intent. */
  toolName: string;
  /** Distinct denial codes the run collected, in first-seen order. At most 20. */
  codes: string[];
  consecutive: number;
  total: number;
}

/**
 * One run's counter. The consecutive count is the circuit breaker's own
 * (InMemoryCircuitBreakerStore, keyed by workspace and run id, threshold 3);
 * the total is counted beside it, since the breaker resets on a success.
 */
export class RunDenialBreaker {
  private readonly store = new InMemoryCircuitBreakerStore();
  private readonly key: string;
  private total = 0;
  private readonly codes: string[] = [];
  private trip: DenialTrip | null = null;

  constructor(private readonly workspaceId: string, private readonly runId: string) {
    this.key = breakerKey(workspaceId, runId);
  }

  /** The first trip, once it has happened. Later results do not move it. */
  get tripped(): DenialTrip | null {
    return this.trip;
  }

  /** Records one result. Returns the trip on the call that causes it, otherwise null. */
  async record(result: ToolInvocationResult): Promise<DenialTrip | null> {
    const code = denialCodeOf(result);
    if (code === null) {
      if (result.outcome === 'blocked' || META_TOOLS.has(result.toolName)) return null;
      await this.store.record(this.workspaceId, this.runId, 'success');
      return null;
    }
    this.total += 1;
    if (!this.codes.includes(code) && this.codes.length < DENIAL_LIMITS.total) this.codes.push(code);
    const { consecutiveFailures } = await this.store.record(this.workspaceId, this.runId, 'policy_denial', {
      threshold: DENIAL_LIMITS.consecutive,
    });
    if (this.trip) return null;
    const rule = consecutiveFailures >= DENIAL_LIMITS.consecutive
      ? DENIAL_LIMIT_RULES.consecutive
      : this.total >= DENIAL_LIMITS.total ? DENIAL_LIMIT_RULES.total : null;
    if (!rule) return null;
    this.trip = { rule, toolName: result.toolName, codes: [...this.codes], consecutive: consecutiveFailures, total: this.total };
    return this.trip;
  }

  /** Forgets the run's count; called when the run ends. */
  async release(): Promise<void> {
    await this.store.reset(this.workspaceId, this.runId);
  }

  /** The key the count lives under, for a test that the key is the run. */
  get counterKey(): string {
    return this.key;
  }
}

/** The categories the first slice escalates (owner flood guard); the table decides the rest. */
export interface DeferEscalation {
  category: string;
  /** How many times this run deferred with this category. */
  countInSession: number;
  detail: string;
}

/**
 * The defer results of a run, one per category in first-seen order, each with
 * how often it occurred. A defer is a read whose value is `{ deferred: true, category, detail }`.
 */
export function deferEscalations(results: readonly ToolInvocationResult[]): DeferEscalation[] {
  const byCategory = new Map<string, DeferEscalation>();
  for (const result of results) {
    if (result.toolName !== 'defer' || result.outcome !== 'success') continue;
    const value = result.value as { deferred?: unknown; category?: unknown; detail?: unknown } | null;
    if (!value || value.deferred !== true || typeof value.category !== 'string' || !CODE_SHAPE.test(value.category)) continue;
    const seen = byCategory.get(value.category);
    if (seen) {
      seen.countInSession += 1;
      continue;
    }
    byCategory.set(value.category, {
      category: value.category,
      countInSession: 1,
      detail: typeof value.detail === 'string' ? value.detail.slice(0, 300) : '',
    });
  }
  return [...byCategory.values()];
}

/** The harness-only tool every escalation goes through (modules/handoff/agent-handoff.tool.ts registers it). */
export const HUMAN_HANDOFF_TOOL = 'request_human_handoff';

/** What the model is told — nothing; what the person hears when the run ends on the limit. */
export const DENIAL_LIMIT_ANSWER_HANDED_OFF =
  "I can't do that myself, so I've passed your request to a person on the team. They will follow up with you.";
export const DENIAL_LIMIT_ANSWER = "I can't do that myself here. Please contact the team directly.";

/** What `onDenialLimit` receives: ids, the tool name, the rule and codes. Never arguments. */
export interface DenialLimitEvent {
  mode: 'shadow' | 'enforce';
  workspaceId: string;
  runId: string;
  rule: DenialLimitRule;
  toolName: string;
  codes: string[];
  consecutive: number;
  total: number;
  /** Enforce only: what became of the handoff and the ladder signal. */
  handoff?: 'created' | 'existing' | 'refused' | 'unavailable';
  ladder?: 'recorded' | 'no_ladder' | 'not_recorded';
}
