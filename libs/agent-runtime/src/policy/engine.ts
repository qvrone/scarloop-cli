import { ZenEngine } from '@gorules/zen-engine';
import type { RunContext } from '../types.js';
import { GateFactError, compileGateTable, evaluateGateTable, matchedRowId, type CompiledGateTable } from './gate-strict.js';
import { GateTableLintError } from './table-lint.js';
import type {
  DecisionTableRecord,
  DecisionTableStore,
  PolicyCheckInput,
  PolicyDecision,
  PolicyEngine,
  PolicyRuleHit,
  ShadowCandidate,
  ShadowCandidateSource,
  ShadowHit,
} from './types.js';

interface CacheEntry {
  workspaceId: string;
  name: string;
  version: number;
  /** The table, linted and derived into its strict form; null when it was refused (the reason is kept for the deny message). */
  compiled: CompiledGateTable | null;
  refusal?: string;
}

/**
 * Build the flat context object decision tables evaluate against.
 * Prefer explicit `facts`, then common arg names, then RunContext fields.
 */
export function buildEvaluationContext(input: PolicyCheckInput): Record<string, unknown> {
  const { toolName, args, context, facts } = input;
  const amount = coalesceNumber(facts?.amount, args.amount, args.refundAmount);
  const hour = coalesceNumber(facts?.hour, args.hour);
  const dayOfWeek = coalesceNumber(facts?.dayOfWeek, args.dayOfWeek);

  return {
    toolName,
    args,
    workspaceId: context.workspaceId,
    userId: context.userId ?? null,
    subjectId: context.subjectId ?? null,
    sessionId: context.sessionId ?? null,
    approvalId: context.approvalId ?? null,
    amount: amount ?? 0,
    // Who approved, whether the caller's identity is verified, and whether a call discloses sensitive data are facts
    // about the run, supplied by the gate or the system, never claims the model makes in its arguments. Read from
    // args, `identityVerified: true` satisfied sensitive_disclosure.
    hasApproval: facts?.hasApproval === true,
    identityVerified: facts?.identityVerified === true,
    disclosesSensitive: facts?.disclosesSensitive === true,
    hour: hour ?? new Date().getUTCHours(),
    dayOfWeek: dayOfWeek ?? new Date().getUTCDay(),
    unused: null,
    ...facts,
  };
}

function coalesceNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
      return Number(v);
    }
  }
  return undefined;
}

/**
 * The `_id` of the decision-table row that matched, from the engine's trace
 * (`traceData.rule._id` on the table node). "unknown" when the trace has none:
 * the decision still stands, only its explanation is missing.
 */
export function matchedRuleId(trace: unknown): string {
  return matchedRowId(trace);
}

/**
 * In-process GoRules policy engine.
 *
 * - Compiles each (workspace, name, version) once and caches ZenDecisionContent.
 * - Cache keys always include workspace_id — never a global name-only cache.
 * - Version bumps (new active row) miss the old cache entry automatically.
 * - Malformed tables / evaluation errors → DENY (fail closed).
 */
export class ZenPolicyEngine implements PolicyEngine {
  private readonly zen = new ZenEngine();
  private readonly cache = new Map<string, CacheEntry>();

  /**
   * `shadow`: open shadow candidates are evaluated beside the active tables on every checked call and reported as
   * `decision.shadow`. The active verdict is the one returned; a candidate never decides, and a shadow read that
   * fails only drops the report.
   */
  constructor(private readonly store: DecisionTableStore, private readonly options: { shadow?: ShadowCandidateSource } = {}) {}

  async hasActiveTable(workspaceId: string, name: string): Promise<boolean> {
    return (await this.store.getActive(workspaceId, name)) !== null;
  }

  invalidate(workspaceId: string, name?: string): void {
    for (const [key, entry] of this.cache) {
      if (entry.workspaceId !== workspaceId) continue;
      if (name != null && entry.name !== name) continue;
      this.cache.delete(key);
    }
  }

  async check(input: PolicyCheckInput): Promise<PolicyDecision> {
    const workspaceId = input.context.workspaceId;
    if (!workspaceId) {
      return {
        allowed: false,
        code: 'POLICY_MISSING_WORKSPACE',
        message: 'Policy check requires a workspace id; call denied.',
      };
    }

    let tables: DecisionTableRecord[];
    try {
      tables = await this.store.listActive(workspaceId);
    } catch {
      return {
        allowed: false,
        code: 'POLICY_STORE_ERROR',
        message: 'Policy store could not be read; call denied.',
      };
    }

    if (tables.length === 0) {
      // No rules installed is not permission to act. Reads stay allowed.
      if (input.riskClass === 'read') return { allowed: true };
      return {
        allowed: false,
        code: 'POLICY_TABLE_MISSING',
        message: 'No rules are installed in this workspace; a call that acts was denied.',
      };
    }

    const evalContext = buildEvaluationContext(input);

    const decision = await this.evaluateAll(tables, evalContext);
    const shadow = await this.shadowHits(workspaceId, tables, evalContext, decision);
    return shadow.length > 0 ? { ...decision, shadow } : decision;
  }

  private async evaluateAll(tables: DecisionTableRecord[], evalContext: Record<string, unknown>): Promise<PolicyDecision> {
    const rules: PolicyRuleHit[] = [];
    for (const table of tables) {
      const decision = await this.evaluateTable(table, evalContext);
      if (!decision.allowed) {
        return decision;
      }
      rules.push(...(decision.rules ?? []));
    }
    return { allowed: true, rules };
  }

  /** Each open shadow candidate in place of its active table: the verdict it would have given, never enforced. */
  private async shadowHits(
    workspaceId: string,
    tables: DecisionTableRecord[],
    evalContext: Record<string, unknown>,
    active: PolicyDecision,
  ): Promise<ShadowHit[]> {
    if (!this.options.shadow) return [];
    let candidates: ShadowCandidate[];
    try {
      candidates = await this.options.shadow.listShadow(workspaceId);
    } catch {
      return [];
    }
    const hits: ShadowHit[] = [];
    for (const c of candidates) {
      const index = tables.findIndex((t) => t.name === c.name);
      // A candidate diffed against another version is stale: it says nothing about this table.
      if (index < 0 || tables[index]!.version !== c.fromVersion) continue;
      // The candidate id in the name and version -1 keep its compiled entry apart from every real version.
      const key = `${c.name}\u0000${c.id}`;
      const swapped = tables.map((t, i) => (i === index ? { ...t, name: key, version: -1, jdm: c.jdm } : t));
      const verdict = await this.evaluateAll(swapped, evalContext);
      const rule = verdict.allowed === false
        ? verdict.rule?.rule ?? verdict.code
        : (verdict.rules ?? []).find((h) => h.table === key)?.rule ?? 'unknown';
      hits.push({ candidateId: c.id, table: c.name, allowed: verdict.allowed, rule, wouldChange: verdict.allowed !== active.allowed });
    }
    return hits;
  }

  private cacheKey(table: DecisionTableRecord): string {
    return `${table.workspaceId}\u0000${table.name}\u0000${table.version}`;
  }

  /**
   * The table linted (`lintGateTable`) and derived into its strict form, once per (workspace, name, version). A table
   * the lint refuses is cached as refused: every call that reaches it is denied POLICY_MALFORMED_TABLE, and the lint is
   * not re-run per call. This is the line that holds for a row written by a SQL migration or by hand, which never passed
   * a store's `upsert`.
   */
  private getCompiled(table: DecisionTableRecord): CacheEntry {
    const key = this.cacheKey(table);
    const hit = this.cache.get(key);
    if (hit) return hit;
    let entry: CacheEntry;
    try {
      entry = { workspaceId: table.workspaceId, name: table.name, version: table.version, compiled: compileGateTable(table.jdm, { name: table.name }) };
    } catch (e) {
      const refusal = e instanceof GateTableLintError
        ? e.problems.slice(0, 3).map((p) => `${p.rule} at ${p.where}`).join('; ')
        : 'the engine could not compile it';
      entry = { workspaceId: table.workspaceId, name: table.name, version: table.version, compiled: null, refusal };
    }
    this.cache.set(key, entry);
    return entry;
  }

  private async evaluateTable(
    table: DecisionTableRecord,
    evalContext: Record<string, unknown>,
  ): Promise<PolicyDecision> {
    const entry = this.getCompiled(table);
    if (!entry.compiled) {
      return {
        allowed: false,
        code: 'POLICY_MALFORMED_TABLE',
        message: `Decision table "${table.name}" is malformed (${entry.refusal}); call denied.`,
      };
    }

    try {
      const { decision: parsed, row } = await evaluateGateTable(this.zen, entry.compiled, evalContext, { requireGuaranteed: true });
      const hit: PolicyRuleHit = { table: table.name, version: table.version, rule: row };
      // `=== false`, not truthiness: apps/backend-api compiles this file under
      // strict:false, where truthiness does not narrow the union (BACKEND-TYPES).
      if (parsed.allowed === false) return { allowed: false, code: parsed.code, message: parsed.message, rule: hit };
      return { allowed: true, rules: [hit] };
    } catch (e) {
      if (e instanceof GateFactError) {
        return {
          allowed: false,
          code: e.code,
          message: `Decision table "${table.name}" refused this call: ${e.message}; call denied.`,
        };
      }
      return {
        allowed: false,
        code: 'POLICY_EVALUATION_FAILED',
        message: `Decision table "${table.name}" failed to evaluate; call denied.`,
      };
    }
  }

  /** Test helper: expose whether a compiled entry is cached. */
  hasCached(workspaceId: string, name: string, version: number): boolean {
    return this.cache.has(`${workspaceId}\u0000${name}\u0000${version}`);
  }

  dispose(): void {
    this.cache.clear();
    this.zen.dispose();
  }
}

/** Optional facts helper for gateway callers that know clock / identity state. */
export function policyFactsFromContext(
  context: RunContext,
  extras?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    hasApproval: Boolean(context.approvalId),
    ...extras,
  };
}
