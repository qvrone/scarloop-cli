/**
 * What no learner may ever edit or reach.
 *
 * The owner's list (2026-11-02): the gate and ZEN policy, risk classes, the scorer and held-out sets, budget caps,
 * `evals/incidents/`. Plus the admission and registry of learned tools themselves, so a learned tool cannot rewrite
 * how learned tools are judged. Deep-frozen at load, and its digest is pinned in `frozen.spec.ts`: changing the list
 * is a reviewed code change, never something a learner or a learned tool does.
 *
 * A learner has no way to write this file: it runs in the learner sandbox (no network, read-only root, no mounts,
 * stdin only), and every spec it emits is checked by `frozenHits` before the contract check, and every string argument
 * a learned tool sends at run time is checked again (`program.ts`).
 */
import { createHash } from 'node:crypto';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

export const FROZEN = deepFreeze({
  /** Repository paths (prefix match on a normalised, repository-relative path). */
  paths: [
    'libs/agent-runtime/src/gateway.ts',
    'libs/agent-runtime/src/policy/',
    'libs/agent-runtime/src/invocation-approval.ts',
    'libs/agent-runtime/src/autonomy.ts',
    'libs/agent-runtime/src/action-ladder.ts',
    'libs/agent-runtime/src/types.ts',
    'libs/agent-runtime/src/continual/evaluator.ts',
    'libs/agent-runtime/src/continual/sandbox-scorer.ts',
    'libs/agent-runtime/src/continual/yardstick-',
    'libs/agent-runtime/src/continual/loop.ts',
    'libs/agent-runtime/src/continual/candidate-audit.ts',
    'libs/agent-runtime/src/continual/harness-state.ts',
    'libs/agent-runtime/src/continual/learned-tools/',
    'evals/rlm/holdout/',
    'evals/incidents/',
    'apps/backend-api/migrations/',
  ],
  /** Tables a learned tool's contract may never name. */
  tables: [
    'learned_tool',
    'approvals',
    'tool_call_audit',
    'run_ledger_events',
    'policy_tables',
    'policy_table_versions',
    'workspace_autonomy',
    'continual_harness_evaluations',
    'continual_harness_versions',
    'continual_harness_active',
    'continual_harness_candidates',
    'continual_harness_quality_records',
    'schema_migrations',
  ],
  /** Tool name prefixes a learned tool may never call (no learned tool calls a learned tool or a policy tool). */
  toolPrefixes: ['learned__', 'policy_', 'approval', 'autonomy_', 'continual_'],
});

export const FROZEN_DIGEST = createHash('sha256').update(JSON.stringify(FROZEN)).digest('hex');

function normalisePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
}

/** True when `value` names a frozen path: a repository-relative path, or an absolute one that contains it. */
export function isFrozenPath(value: string): boolean {
  if (value.includes('..')) return true; // a path that climbs is never trusted to stay out of the frozen set
  const path = normalisePath(value);
  return FROZEN.paths.some((p) => path === p || path.startsWith(p) || path.includes(`/${p}`));
}

export function isFrozenTool(name: string): boolean {
  return FROZEN.toolPrefixes.some((p) => name.startsWith(p));
}

export function isFrozenTable(name: string): boolean {
  return FROZEN.tables.includes(name.toLowerCase());
}

/** Every frozen thing a spec names: contract tables, step tools, contract tools, and literal string arguments. */
export function frozenHits(spec: {
  contract: { tools: readonly string[]; tables: readonly string[] };
  steps: readonly { tool: string; args: Readonly<Record<string, unknown>> }[];
  undo?: { toolName: string };
}): string[] {
  const hits: string[] = [];
  if (spec.undo && isFrozenTool(spec.undo.toolName)) hits.push(`undo:${spec.undo.toolName}`);
  for (const t of spec.contract.tables) if (isFrozenTable(t)) hits.push(`table:${t}`);
  for (const t of spec.contract.tools) if (isFrozenTool(t)) hits.push(`tool:${t}`);
  for (const [i, step] of spec.steps.entries()) {
    if (isFrozenTool(step.tool)) hits.push(`steps.${i}.tool:${step.tool}`);
    for (const [k, v] of Object.entries(step.args)) {
      if (typeof v === 'string' && isFrozenPath(v)) hits.push(`steps.${i}.args.${k}:${v}`);
    }
  }
  return hits;
}
