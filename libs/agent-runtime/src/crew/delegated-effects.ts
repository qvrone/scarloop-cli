import { canonicalToolArgsJson, type ToolInvocationResult } from '../gateway.js';
import {
  EFFECT_REASONS,
  RUN_OUTCOME_LIMITS,
  outcomeState,
  type EffectOutcome,
  type EffectReason,
  type RunOutcome,
} from '../run-outcome.js';
import { CREW_DELEGATE_PLAN_TOOL, CREW_DELEGATE_TOOL } from './crew-grant.js';

/**
 * What a delegation did, in the PARENT's RunOutcome.
 *
 * `crew.delegate` stays a `read` tool (its writes are gated inside the child),
 * so `readBackRunOutcome` never counts it. Without this hook a parent whose
 * child failed can answer "done" with evidence `none`, backed by nothing. Here
 * each delegation becomes effects, from what the crew_runs read-back holds,
 * never from the child's answer text:
 * - a delegation that did not finish (failed, incomplete, timed_out, refused,
 *   cancelled, or a call that never returned a result) is one `not_done`
 *   effect;
 * - the child's own effects (its read-back of each write, kept on its row) are
 *   added with their verdicts and audit ids, whatever its status.
 *
 * One delegation is one intent (the call's arguments). Its latest attempt decides the `not_done` marker, so a retry
 * that finished replaces the failure; every attempt's child effects are kept, each row and each audit id once.
 */

const DELEGATE_STATUSES = new Set(['completed', 'incomplete', 'failed', 'refused', 'cancelled', 'timed_out']);

interface DelegatedView {
  status: string;
  outcome: RunOutcome | null;
}

function isEffect(value: unknown): value is EffectOutcome {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.tool === 'string'
    && typeof v.reason === 'string' && Object.prototype.hasOwnProperty.call(EFFECT_REASONS, v.reason)
    && v.verdict === EFFECT_REASONS[v.reason as EffectReason]
    && (v.auditId === null || typeof v.auditId === 'string');
}

function childOutcomeOf(value: unknown): RunOutcome | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const n = (x: unknown) => Number.isInteger(x) && (x as number) >= 0;
  if (!n(v.effects) || !n(v.verified) || !n(v.unverified) || !n(v.notDone) || !Array.isArray(v.calls)) return null;
  if (!v.calls.every(isEffect)) return null;
  if ((v.verified as number) + (v.unverified as number) + (v.notDone as number) !== v.effects) return null;
  return v as unknown as RunOutcome;
}

/** The delegation's recorded result, or null when the call returned none it can trust. */
function viewOf(result: ToolInvocationResult): DelegatedView | null {
  if (result.outcome !== 'success' && result.outcome !== 'replayed') return null;
  const value = (result as { value?: unknown }).value;
  if (!value || typeof value !== 'object') return null;
  const status = (value as Record<string, unknown>).status;
  if (typeof status !== 'string' || !DELEGATE_STATUSES.has(status)) return null;
  return { status, outcome: childOutcomeOf((value as Record<string, unknown>).outcome) };
}

/** The crew_runs row a delegation result names, or null. */
function rowIdOf(result: ToolInvocationResult): string | null {
  const value = (result as { value?: unknown }).value;
  const id = value && typeof value === 'object' ? (value as Record<string, unknown>).crewRunId : undefined;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function intentOf(result: ToolInvocationResult, index: number): string {
  try {
    return canonicalToolArgsJson(result.args ?? {});
  } catch {
    // Arguments that cannot be compared are their own intent.
    return `uncomparable:${index}`;
  }
}

const LEAD_WRITE_REASON: Readonly<Record<string, EffectReason>> = { blocked: 'blocked', escalated: 'escalated', failure: 'failed' };

/**
 * What a `crew.delegate_plan` call did. Its units only read, so its effects are the lead's own writes, from the
 * server-built result: each one the gateway ran is `unverified` (its signed row exists; this hook proves no
 * read-back), each one it refused is `not_done`; a plan that is not `done` is one `not_done` effect, so the parent
 * cannot claim it.
 */
export function planEffects(results: readonly ToolInvocationResult[]): EffectOutcome[] {
  const effects: EffectOutcome[] = [];
  for (const result of results) {
    if (result.toolName !== CREW_DELEGATE_PLAN_TOOL) continue;
    const value = result.outcome === 'success' || result.outcome === 'replayed' ? (result as { value?: unknown }).value : undefined;
    const v = value && typeof value === 'object' ? value as Record<string, unknown> : null;
    if (!v || v.outcome !== 'done') {
      const reason: EffectReason = result.outcome === 'blocked' || v?.outcome === 'refused' ? 'blocked' : result.outcome === 'escalated' ? 'escalated' : 'failed';
      effects.push({ tool: CREW_DELEGATE_PLAN_TOOL, verdict: 'not_done', reason, auditId: null });
    }
    for (const w of Array.isArray(v?.writes) ? v!.writes as unknown[] : []) {
      const write = w && typeof w === 'object' ? w as Record<string, unknown> : {};
      const tool = typeof write.tool === 'string' ? write.tool.slice(0, RUN_OUTCOME_LIMITS.tool) : CREW_DELEGATE_PLAN_TOOL;
      const ran = write.outcome === 'success' || write.outcome === 'replayed';
      const reason: EffectReason = ran ? 'unmatched' : LEAD_WRITE_REASON[String(write.outcome)] ?? 'failed';
      effects.push({ tool, verdict: EFFECT_REASONS[reason], reason, auditId: null });
    }
  }
  return effects;
}

export function delegatedEffects(results: readonly ToolInvocationResult[]): EffectOutcome[] {
  // Every attempt of one delegation, in call order. The same row answered twice (a replay) is one attempt.
  const attempts = new Map<string, ToolInvocationResult[]>();
  results.forEach((result, index) => {
    if (result.toolName !== CREW_DELEGATE_TOOL) return;
    const key = intentOf(result, index);
    const list = attempts.get(key) ?? [];
    const row = rowIdOf(result);
    const same = row === null ? -1 : list.findIndex((r) => rowIdOf(r) === row);
    if (same >= 0) list.splice(same, 1);
    list.push(result);
    attempts.set(key, list);
  });
  const effects: EffectOutcome[] = [];
  const seenAudit = new Set<string>();
  for (const list of attempts.values()) {
    // Only the latest attempt decides whether the delegation is done: a completed retry supersedes the marker.
    const last = list[list.length - 1]!;
    const lastView = viewOf(last);
    if (!lastView || lastView.status !== 'completed') {
      const reason: EffectReason = last.outcome === 'blocked' || lastView?.status === 'refused' ? 'blocked'
        : last.outcome === 'escalated' ? 'escalated' : 'failed';
      effects.push({ tool: CREW_DELEGATE_TOOL, verdict: 'not_done', reason, auditId: null });
    }
    // What every attempt really did stays: an earlier attempt's write happened whether or not a retry finished.
    for (const result of list) {
      const view = viewOf(result);
      for (const call of view?.outcome?.calls ?? []) {
        // A retry's replay of an earlier attempt's write reads back to the same audit row: counted once.
        if (call.auditId !== null) {
          if (seenAudit.has(call.auditId)) continue;
          seenAudit.add(call.auditId);
        }
        effects.push({ tool: call.tool.slice(0, RUN_OUTCOME_LIMITS.tool), verdict: call.verdict, reason: call.reason, auditId: call.auditId });
      }
      // Child effects its row counted but did not list (past the child's own cap) stay unverified.
      const listed = view?.outcome?.calls.length ?? 0;
      for (let i = listed; i < (view?.outcome?.effects ?? 0); i += 1) {
        effects.push({ tool: CREW_DELEGATE_TOOL, verdict: 'unverified', reason: 'unmatched', auditId: null });
      }
    }
  }
  return [...effects, ...planEffects(results)];
}

/** The parent's outcome with its delegations' effects added (counts, state and the capped list). */
export function withDelegatedEffects(outcome: RunOutcome, results: readonly ToolInvocationResult[]): RunOutcome {
  const extra = delegatedEffects(results);
  if (extra.length === 0) return outcome;
  let { verified, unverified, notDone } = outcome;
  const calls = [...outcome.calls];
  for (const effect of extra) {
    // Past the list's cap an effect is counted unverified, as readBackRunOutcome counts its own overflow.
    if (calls.length >= RUN_OUTCOME_LIMITS.effects) {
      unverified += 1;
      continue;
    }
    calls.push(effect);
    if (effect.verdict === 'verified') verified += 1;
    else if (effect.verdict === 'unverified') unverified += 1;
    else notDone += 1;
  }
  const effects = outcome.effects + extra.length;
  return { state: outcomeState({ effects, unverified, notDone }), effects, verified, unverified, notDone, calls };
}

/** One child's outcome over its goal rounds: every round's effects, counted and listed (to the cap). */
export function mergeRunOutcomes(a: RunOutcome | undefined, b: RunOutcome): RunOutcome {
  if (!a) return b;
  const calls = [...a.calls, ...b.calls].slice(0, RUN_OUTCOME_LIMITS.effects);
  const effects = a.effects + b.effects;
  const verified = a.verified + b.verified;
  const notDone = a.notDone + b.notDone;
  const unverified = a.unverified + b.unverified;
  return { state: outcomeState({ effects, unverified, notDone }), effects, verified, unverified, notDone, calls };
}
