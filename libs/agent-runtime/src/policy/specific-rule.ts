import type { PolicyRuleHit } from './types.js';

/**
 * Every allow names a specific rule.
 *
 * Every active decision table is evaluated for every call, so each one ends in
 * a catch-all row that lets through what it does not govern. A call that only
 * such rows matched was allowed by NO rule: the audit used to say
 * `allow_rest` and mean "nothing objected". These are the catch-all row ids,
 * kept in one place; the gateway and the ledger query both read this list.
 */
export const CATCH_ALL_RULE_IDS: readonly string[] = ['allow_rest', 'not_governed'];
/** `allow_not_computer_use`, `allow_not_shipyard`, `allow_not_weekly_digest`, ... */
export const CATCH_ALL_RULE_PREFIX = 'allow_not_';

export function isCatchAllRule(ruleId: string): boolean {
  return CATCH_ALL_RULE_IDS.includes(ruleId) || ruleId.startsWith(CATCH_ALL_RULE_PREFIX);
}

/**
 * The row of the tool's OWN governing table that allowed the call, or null when
 * none did: a hit from another table, a catch-all, or a row the engine could
 * not name (`unknown`) is not one. `catchAllHits` counts the catch-all rows
 * that matched, for the audit.
 */
export function specificRuleOf(
  hits: readonly PolicyRuleHit[] | undefined,
  governedBy: string,
): { governing: PolicyRuleHit | null; catchAllHits: number } {
  const all = hits ?? [];
  const governing = all.find((hit) => hit.table === governedBy && hit.rule !== 'unknown' && !isCatchAllRule(hit.rule)) ?? null;
  return { governing, catchAllHits: all.filter((hit) => isCatchAllRule(hit.rule)).length };
}

/** A `tool_call_audit` row as the ledger query reads it. */
export interface LedgerAllowRow {
  id: string;
  tool_name: string;
  risk_class: string;
  outcome: string;
  policy: Record<string, unknown> | null;
}

/**
 * The CI query over the signed ledger: the most recent `$1` non-read calls the
 * policy layer allowed (outcome rows, not the write-ahead `started` rows),
 * optionally for one workspace (`$2`, null for all). The verdict is computed by
 * `specificRuleCoverage` so the catch-all list above stays the only one.
 */
export const SPECIFIC_RULE_LEDGER_SQL = `
SELECT id::text AS id, tool_name, risk_class, outcome, policy
  FROM tool_call_audit
 WHERE risk_class <> 'read'
   AND outcome <> 'started'
   AND policy->>'decision' = 'allowed'
   AND ($2::uuid IS NULL OR workspace_id = $2::uuid)
 ORDER BY recorded_at DESC, id DESC
 LIMIT $1`;

export interface SpecificRuleCoverage {
  total: number;
  named: number;
  /** Rows whose allow names no specific row of the tool's own table. */
  missing: { id: string; toolName: string; why: string }[];
  /** True only when every row names one; an empty ledger is not a pass. */
  ok: boolean;
}

export function specificRuleCoverage(rows: readonly LedgerAllowRow[]): SpecificRuleCoverage {
  const missing: SpecificRuleCoverage['missing'] = [];
  for (const row of rows) {
    if (row.risk_class === 'read') continue;
    const policy = row.policy ?? {};
    if (policy.decision !== 'allowed') continue;
    const governedBy = typeof policy.governedBy === 'string' ? policy.governedBy : undefined;
    const rule = policy.governingRule as { table?: unknown; rule?: unknown } | null | undefined;
    const why = !governedBy ? 'no governing table recorded'
      : !rule || typeof rule.rule !== 'string' ? `no rule of ${governedBy} recorded`
        : rule.table !== governedBy ? `rule from ${String(rule.table)}, not ${governedBy}`
          : isCatchAllRule(rule.rule) || rule.rule === 'unknown' ? `catch-all ${rule.rule}`
            : undefined;
    if (why) missing.push({ id: row.id, toolName: row.tool_name, why });
  }
  const total = rows.filter((row) => row.risk_class !== 'read' && row.policy?.decision === 'allowed').length;
  return { total, named: total - missing.length, missing, ok: total > 0 && missing.length === 0 };
}
