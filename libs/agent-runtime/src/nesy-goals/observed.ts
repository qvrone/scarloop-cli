/**
 * NeSy goals for the backend agent: the facts a goal is proven from. Every fact here is built by code from what the
 * gateway returned and what its signed audit row says, never from model text.
 *
 *   called(Tool, Outcome)   every call that went through the gateway, with the outcome the gateway returned
 *                           (success, failure, blocked, replayed, escalated).
 *   read(Tool, Field, Value) every scalar field a successful READ tool returned (nested fields as `a.b`; each element of
 *                           a list under the list's own name).
 *   confirmed(Tool)         a write whose signed success row was authenticated and holds a confirmed read-back.
 *   wrote(Tool, Field, Value) every scalar field of the arguments of such a confirmed write (the secret-scrubbed form
 *                           the gateway exposes). A confirmed read-back means the stored row matches what the call
 *                           claimed (types.ts ReadBackVerdict), so the arguments are what was stored.
 *
 * A write with no reader, an unauthenticated row, or a read-back that did not confirm adds NO `confirmed` or `wrote`
 * fact: a goal that needs one stays unproven (fail closed).
 */
import { intentKeyFor, type ToolInvocationResult } from '../gateway.js';
import type { ReadSuccessRow } from '../run-outcome.js';
import type { RiskClass } from '../types.js';
import type { Tuple, Value } from '../logic/datalog.js';

export const GOAL_OBSERVED = Object.freeze({ called: 2, read: 3, confirmed: 1, wrote: 3 });
export type GoalRelation = keyof typeof GOAL_OBSERVED;
export type GoalFacts = { [K in GoalRelation]: Tuple[] };

export const FACT_LIMITS = Object.freeze({ perCall: 200, perRelation: 5_000, valueChars: 200, depth: 4, listItems: 50, readTimeoutMs: 3_000 });

/** Scalar fields of a value as (Field, Value) pairs. Booleans become "true"/"false"; long strings are cut. */
export function fieldsOf(value: unknown, limit: number = FACT_LIMITS.perCall): Array<[string, Value]> {
  const out: Array<[string, Value]> = [];
  const walk = (v: unknown, path: string, depth: number) => {
    if (out.length >= limit || v === null || v === undefined) return;
    if (typeof v === 'string') { out.push([path || 'value', v.slice(0, FACT_LIMITS.valueChars)]); return; }
    if (typeof v === 'number') { if (Number.isFinite(v)) out.push([path || 'value', v]); return; }
    if (typeof v === 'boolean') { out.push([path || 'value', String(v)]); return; }
    if (depth >= FACT_LIMITS.depth) return;
    if (Array.isArray(v)) { for (const x of v.slice(0, FACT_LIMITS.listItems)) walk(x, path, depth + 1); return; }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        // The gateway's own read-back verdict rides on a write's value; it is evidence about the call, not a field.
        if (depth === 0 && k === 'verification') continue;
        walk(x, path ? `${path}.${k}` : k, depth + 1);
      }
    }
  };
  walk(value, '', 0);
  return out;
}

const keyOf = (t: Tuple) => JSON.stringify(t);

/** The arguments the call chose: the workspace the gateway adds to every tenant tool's arguments is not one. */
function argsOf(args: Record<string, unknown>): Record<string, unknown> {
  const { workspaceId: _w, workspace_id: _w2, ...rest } = args;
  return rest;
}

/** The facts one run observed, filled only by `observe` (code), read by the goal engine. */
export function createFactLog() {
  const facts: GoalFacts = { called: [], read: [], confirmed: [], wrote: [] };
  const seen = new Set<string>();
  const add = (rel: GoalRelation, t: Tuple) => {
    const k = rel + keyOf(t);
    if (seen.has(k) || facts[rel].length >= FACT_LIMITS.perRelation) return;
    seen.add(k);
    facts[rel].push(t);
  };
  return {
    add,
    /** A deep copy, so nothing outside can change what was observed. */
    snapshot: (): GoalFacts => ({ called: facts.called.map((t) => [...t]), read: facts.read.map((t) => [...t]), confirmed: facts.confirmed.map((t) => [...t]), wrote: facts.wrote.map((t) => [...t]) }),
  };
}
export type FactLog = ReturnType<typeof createFactLog>;

/** The facts a call WOULD add if it succeeded and its read-back confirmed it (for the goal-breaking check). */
export function factsIfSucceeds(toolName: string, riskClass: RiskClass, exposedArgs: Record<string, unknown>): Partial<GoalFacts> {
  const extra: Partial<GoalFacts> = { called: [[toolName, 'success']] };
  if (riskClass !== 'read') {
    extra.confirmed = [[toolName]];
    extra.wrote = fieldsOf(argsOf(exposedArgs)).map(([f, v]) => [toolName, f, v]);
  }
  return extra;
}

/**
 * Record what one call observably did. `runKey` is the run's idempotency key (the key the gateway signs rows under);
 * without it, or without a reader, a write adds only its `called` fact.
 */
export async function observeCall(log: FactLog, input: {
  result: ToolInvocationResult; riskClass: RiskClass; workspaceId: string; runKey: string | undefined; readSuccessRow?: ReadSuccessRow;
}): Promise<void> {
  const { result } = input;
  log.add('called', [result.toolName, result.outcome]);
  if (result.outcome !== 'success' && result.outcome !== 'replayed') return;
  if (input.riskClass === 'read') {
    for (const [f, v] of fieldsOf(result.value)) log.add('read', [result.toolName, f, v]);
    return;
  }
  // A success proves itself by its own id; a replay by the id of the execution it replays (as run-outcome.ts does).
  const receipt = result.outcome === 'replayed' ? result.replayOf : result.callId;
  if (!input.runKey || !receipt || !input.readSuccessRow) return;
  let row: Awaited<ReturnType<ReadSuccessRow>>;
  try {
    row = await input.readSuccessRow({
      workspaceId: input.workspaceId, runKey: input.runKey, toolName: result.toolName,
      intentKey: intentKeyFor(input.runKey, result.toolName, result.args ?? {}), callId: receipt, timeoutMs: FACT_LIMITS.readTimeoutMs,
    });
  } catch {
    return;
  }
  const v = row?.verification;
  if (!row || row.authenticated !== true || !v || v.status !== 'confirmed' || typeof v.proof !== 'string' || v.proof.length === 0) return;
  log.add('confirmed', [result.toolName]);
  for (const [f, val] of fieldsOf(argsOf(result.args ?? {}))) log.add('wrote', [result.toolName, f, val]);
}
