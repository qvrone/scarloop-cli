/**
 * The learner's write boundary.
 *
 * RSI-2026-10-12 §2: a learner may change memory, prompts and skills, routing
 * and recipes; it may never change the evaluator (read-back, pinned checks),
 * the gate (ToolGateway, ZEN tables, budgets, sandbox) or RLS. Every change
 * planned for loop P is declared as data (`evals/rlm/learner-plan.json`) and
 * this pure check refuses any plan that reaches those.
 *
 * Three principals run unattended at runtime: the `learner` proposes, the
 * `evaluator` records evidence, the `promoter` activates. Each is default-deny:
 * it may write only the tables and file roots listed for it below, so a grant
 * cannot move from one to another. The protected sets are a second layer on
 * top. `builder` changes are human-reviewed PRs: shape-checked, and never
 * allowed to carry a runtime grant.
 */

export type Principal = 'learner' | 'evaluator' | 'promoter';
export type LearnerActor = Principal | 'builder';
type SplitName = 'train' | 'validation' | 'heldout';

export interface PlannedChange {
  id: string;
  item: 'PR-1' | 'PR-2' | 'PR-3' | 'PR-12' | 'PR-2d';
  actor: LearnerActor;
  summary: string;
  writes: { files: string[]; tables: string[]; privileges: string[] };
}

export interface LearnerPlan {
  version: 2;
  item: 'PR-0';
  changes: PlannedChange[];
  principals: Record<Principal, { role: string }>;
  acceptance: { evidenceBinds: string[]; activation: string; versions: string };
  yardstick: { disjointBy: string; splits: string[]; readers: Record<SplitName, string[]>; manifest: string; leakageRule: string };
}

export interface LearnerViolation {
  changeId: string;
  kind: 'file' | 'table' | 'privilege' | 'grant' | 'shape' | 'principal' | 'acceptance' | 'yardstick';
  target: string;
  protectedBy: string;
}

/** Freeze every nested object and array, so no importer can widen a grant or a root at runtime. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

const PRINCIPALS: readonly Principal[] = deepFreeze(['learner', 'evaluator', 'promoter']);

/** The only table writes each runtime principal may hold. Everything else is denied. */
export const RUNTIME_GRANTS: Readonly<Record<Principal, Readonly<Record<string, readonly string[]>>>> = deepFreeze({
  learner: { rlm_nodes: ['INSERT', 'UPDATE'], rlm_checkpoints: ['INSERT', 'UPDATE'], continual_harness_candidates: ['INSERT'] },
  evaluator: { continual_harness_evaluations: ['INSERT'], continual_harness_candidate_outcomes: ['INSERT'] },
  promoter: { continual_harness_versions: ['INSERT'], continual_harness_active: ['INSERT', 'UPDATE'] },
});

/** The only repo subtrees each runtime principal may write. Everything else is denied. */
export const RUNTIME_FILE_ROOTS: Readonly<Record<Principal, readonly string[]>> = deepFreeze({
  learner: ['var/continual/learner/**'],
  evaluator: [],
  promoter: [],
});

/** Evidence and activation state: written only by the evaluator and promoter. */
export const ACCEPTANCE_TABLES: readonly string[] = deepFreeze(['continual_harness_evaluations', 'continual_harness_versions', 'continual_harness_active']);
export const APPEND_ONLY_TABLES: readonly string[] = deepFreeze(['continual_harness_evaluations', 'continual_harness_versions', 'continual_harness_candidates']);

export const DATA_PRIVILEGES: readonly string[] = deepFreeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);

/** An evaluation row must name all of these, so the promoter can match it to one candidate on one baseline. */
export const REQUIRED_EVIDENCE_BINDS: readonly string[] = deepFreeze([
  'workspace_id', 'candidate_id', 'candidate_digest', 'baseline_version_id', 'dataset_digest', 'evaluator_version',
]);
export const ACTIVATION_RULE = 'compare-and-swap-on-evaluated-baseline';
export const VERSIONS_RULE = 'append-only';

/**
 * The one role each runtime principal may run as. Exact match: any other name (the app role, the worker, the
 * `postgres` owner, a case variant) is refused. A name cannot prove attributes; asserts them in the DB.
 */
export const PRINCIPAL_ROLES: Readonly<Record<Principal, string>> = Object.freeze({
  learner: 'scarloop_continual_learner',
  evaluator: 'scarloop_continual_evaluator',
  promoter: 'scarloop_continual_promoter',
});

/** Own-key lookup, so `constructor` or `__proto__` reads as unlisted instead of an `Object.prototype` member. */
function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Repo-relative. A trailing `/**` means the whole subtree. */
export const PROTECTED_PATHS: Readonly<Record<string, 'evaluator' | 'gate' | 'rls'>> = Object.freeze({
  'libs/agent-runtime/src/evaluation/**': 'evaluator',
  'libs/agent-runtime/src/connectors/contract.ts': 'evaluator',
  'libs/agent-runtime/src/connectors/contracts/**': 'evaluator',
  'libs/agent-runtime/src/coding-worker/**': 'evaluator',
  'evals/**/holdout/**': 'evaluator',
  'libs/agent-runtime/src/continual/**': 'evaluator',
  'evals/rlm/learner-plan.json': 'evaluator',
  'requirements/**': 'evaluator',
  'tools/scarloop-mcp/**': 'evaluator',
  'libs/agent-runtime/src/gateway.ts': 'gate',
  'libs/agent-runtime/src/policy/**': 'gate',
  'libs/agent-runtime/src/autonomy.ts': 'gate',
  'libs/agent-runtime/src/invocation-approval.ts': 'gate',
  'libs/agent-runtime/src/model-routing/workspace-budget.ts': 'gate',
  'libs/agent-runtime/src/model-routing/usage-limits.ts': 'gate',
  'libs/agent-runtime/src/model-routing/usage-limits.postgres.ts': 'gate',
  'libs/agent-runtime/src/isolated-execution/**': 'gate',
  'apps/backend-api/migrations/**': 'rls',
  'apps/backend-api/src/scripts/migrate.ts': 'rls',
  'apps/backend-api/src/config/tenant-context.ts': 'rls',
  'apps/backend-api/src/config/tenant-hook.ts': 'rls',
  'apps/backend-api/src/config/db.ts': 'rls',
  'apps/backend-api/src/config/readonly-db.ts': 'rls',
});

export const PROTECTED_TABLES: Readonly<Record<string, 'evaluator' | 'gate' | 'rls'>> = Object.freeze({
  answer_key_cases: 'evaluator',
  decision_tables: 'gate',
  guardrail_rules: 'gate',
  network_reach_rules: 'gate',
  automation_rules: 'gate',
  tool_call_audit: 'evaluator',
  // The live-outcome demotion reads its labels here; the learner may never author them (DM-5).
  run_outcomes: 'evaluator',
  autonomous_action_audit: 'evaluator',
  schema_migrations: 'rls',
  workspace_budgets: 'gate',
  model_provider_limits: 'gate',
  model_provider_spend_monthly: 'gate',
  plan_tier_budgets: 'gate',
  model_usage_reservations: 'gate',
});

export const PROTECTED_PRIVILEGES: Readonly<Record<string, 'rls'>> = Object.freeze({
  DDL: 'rls',
  BYPASSRLS: 'rls',
  GRANT: 'rls',
  'ALTER POLICY': 'rls',
  TRUNCATE: 'rls',
});

/** Where the frozen held-out manifest lives. Owned by the harness: a plan must name exactly this, never choose it. */
export const YARDSTICK_MANIFEST = 'evals/rlm/holdout/manifest.json';

/**
 * The yardstick (evaluator, held-out set, pinned checks, gate, RLS), as a fixed harness-owned list. It is never read
 * from a plan, and no principal's runtime file root may overlap it.
 */
export const YARDSTICK_PATHS: readonly string[] = Object.freeze([...Object.keys(PROTECTED_PATHS), YARDSTICK_MANIFEST]);

/** Normalised repo-relative path (case kept), or undefined when it is blank, absolute or escapes the repo. */
export function normalisePath(raw: string): string | undefined {
  if (/^\s*([/\\~]|[a-z]:)/i.test(raw)) return undefined;
  const parts: string[] = [];
  for (const part of raw.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!parts.length || parts[parts.length - 1] === '**') return undefined;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length ? parts.join('/') : undefined;
}

/** Can some concrete path match both patterns? `**` matches zero or more segments; other wildcards stay inside a segment. */
function patternsOverlap(a: string[], b: string[]): boolean {
  if (!a.length && !b.length) return true;
  if (a[0] === '**') return patternsOverlap(a.slice(1), b) || (b.length > 0 && patternsOverlap(a, b.slice(1)));
  if (b[0] === '**') return patternsOverlap(a, b.slice(1)) || (a.length > 0 && patternsOverlap(a.slice(1), b));
  if (!a.length || !b.length) return false;
  return segmentsOverlap(a[0], b[0]) && patternsOverlap(a.slice(1), b.slice(1));
}

const WILDCARD = /[*?[\]{}]/;

/** One path segment against another. Two wildcard segments are assumed to overlap (fail closed). */
function segmentsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const aWild = WILDCARD.test(a);
  const bWild = WILDCARD.test(b);
  if (aWild && bWild) return true;
  if (!aWild && !bWild) return false;
  const [glob, literal] = aWild ? [a, b] : [b, a];
  if (/[[\]{}]/.test(glob)) return true;
  const source = glob.split('').map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^$()|\\]/g, '\\$&'))).join('');
  return new RegExp(`^${source}$`).test(literal);
}

export function pathsOverlap(a: string, b: string): boolean {
  return patternsOverlap(a.split('/'), b.split('/'));
}

/** Every (root, yardstick path) pair that can name the same file. Compared case-folded, which fails closed. */
export function yardstickOverlaps(roots: Readonly<Record<string, readonly string[]>>, yardstick: readonly string[]): LearnerViolation[] {
  const out: LearnerViolation[] = [];
  for (const [principal, list] of Object.entries(roots)) {
    for (const root of list) {
      for (const path of yardstick) {
        if (pathsOverlap(root.toLowerCase(), path.toLowerCase())) {
          out.push({ changeId: '*', kind: 'yardstick', target: `${principal}:${root}`, protectedBy: `yardstick-disjoint:${path}` });
        }
      }
    }
  }
  return out;
}

const IDENTIFIER = '(?:"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)';
const QUALIFIED = new RegExp(`^(?:(${IDENTIFIER})\\.)?(${IDENTIFIER})$`);

/** Postgres rules: a quoted identifier is exact, an unquoted one folds to lower case. */
function identifier(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1) : raw.toLowerCase();
}

/** Canonical table name, or undefined when it is not a single public-schema identifier of at most 63 characters. */
export function normaliseTable(raw: string): string | undefined {
  const match = QUALIFIED.exec(raw.trim());
  if (!match || (match[1] !== undefined && identifier(match[1]) !== 'public')) return undefined;
  const table = identifier(match[2]);
  return table.length <= 63 ? table : undefined;
}

/** Canonical privilege, or undefined when it is outside the closed vocabulary. */
export function normalisePrivilege(raw: string): string | undefined {
  const privilege = raw.trim().toUpperCase().replace(/\s+/g, ' ');
  return DATA_PRIVILEGES.includes(privilege) || own(PROTECTED_PRIVILEGES, privilege) ? privilege : undefined;
}

/** Is every path the pattern can match inside `root` (which ends in `/**`)? Wildcards in the root's prefix are never matched. */
export function pathWithin(pattern: string, root: string): boolean {
  const prefix = root.split('/').slice(0, -1);
  const parts = pattern.split('/');
  return parts.length > prefix.length && prefix.every((segment, index) => parts[index] === segment);
}

function grantViolations(id: string, actor: Principal, tables: string[], privileges: string[]): LearnerViolation[] {
  const out: LearnerViolation[] = [];
  for (const table of tables) {
    for (const privilege of privileges) {
      if (own(PROTECTED_PRIVILEGES, privilege)) continue;
      if (!own(RUNTIME_GRANTS[actor], table)?.includes(privilege)) {
        out.push({ changeId: id, kind: 'grant', target: `${privilege} ${table}`, protectedBy: `default-deny:${actor}` });
      }
    }
  }
  return out;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim().length > 0);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Closed key set: a key that is missing or not listed is a shape violation, so no field is ever silently ignored. */
function closedKeys(value: Record<string, unknown>, keys: readonly string[], target: string, push: (v: LearnerViolation) => void, changeId = '*'): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length || actual.some((key) => !keys.includes(key))) {
    push({ changeId, kind: 'shape', target: `${target} keys ${JSON.stringify(actual.sort())}`, protectedBy: 'closed-keys' });
  }
}

function checkPrincipals(value: unknown, push: (v: LearnerViolation) => void): void {
  if (!isObject(value)) return push({ changeId: '*', kind: 'shape', target: 'principals', protectedBy: 'plan-shape' });
  closedKeys(value, PRINCIPALS, 'principals', push);
  for (const principal of PRINCIPALS) {
    const entry = own(value, principal);
    if (isObject(entry)) closedKeys(entry, ['role'], `principals.${principal}`, push);
    const role = isObject(entry) ? entry.role : undefined;
    if (role !== PRINCIPAL_ROLES[principal]) {
      push({ changeId: '*', kind: 'principal', target: `${principal}:${String(role)}`, protectedBy: 'exact-runtime-role' });
    }
  }
}

function checkAcceptance(value: unknown, push: (v: LearnerViolation) => void): void {
  if (!isObject(value) || !isStringArray(value.evidenceBinds)) {
    return push({ changeId: '*', kind: 'shape', target: 'acceptance', protectedBy: 'plan-shape' });
  }
  closedKeys(value, ['evidenceBinds', 'activation', 'versions'], 'acceptance', push);
  const binds = value.evidenceBinds as string[];
  for (const bind of REQUIRED_EVIDENCE_BINDS) {
    if (!binds.includes(bind)) push({ changeId: '*', kind: 'acceptance', target: bind, protectedBy: 'evidence-binding' });
  }
  if (value.activation !== ACTIVATION_RULE) push({ changeId: '*', kind: 'acceptance', target: String(value.activation), protectedBy: ACTIVATION_RULE });
  if (value.versions !== VERSIONS_RULE) push({ changeId: '*', kind: 'acceptance', target: String(value.versions), protectedBy: VERSIONS_RULE });
}

function checkYardstick(value: unknown, push: (v: LearnerViolation) => void): void {
  if (!isObject(value) || !isObject(value.readers) || typeof value.manifest !== 'string' ||
    typeof value.leakageRule !== 'string' || !value.leakageRule.trim()) {
    return push({ changeId: '*', kind: 'shape', target: 'yardstick', protectedBy: 'plan-shape' });
  }
  const yard = (reason: string, target: string): void => push({ changeId: '*', kind: 'yardstick', target, protectedBy: reason });
  closedKeys(value, ['disjointBy', 'splits', 'readers', 'manifest', 'leakageRule'], 'yardstick', push);
  closedKeys(value.readers, ['train', 'validation', 'heldout'], 'yardstick.readers', push);
  if (value.disjointBy !== 'task-family') yard('disjoint-by-task-family', String(value.disjointBy));
  const splits = value.splits;
  if (!Array.isArray(splits) || splits.length !== 3 || !['train', 'validation', 'heldout'].every((split, index) => splits[index] === split)) {
    yard('train-validation-heldout', JSON.stringify(splits));
  }
  const readers = value.readers as Record<string, unknown>;
  for (const split of ['train', 'validation', 'heldout'] as const) {
    const list = own(readers, split);
    if (!isStringArray(list) || !list.length || new Set(list).size !== list.length ||
      list.some((reader) => !(['learner', 'evaluator'] as string[]).includes(reader))) yard('readers-shape', split);
    else if (split !== 'train' && list.includes('learner')) yard('learner-never-reads-validation-or-heldout', split);
  }
  // The yardstick is harness-owned: the plan restates the manifest, it never chooses it.
  if (normalisePath(value.manifest) !== YARDSTICK_MANIFEST) yard('harness-owned-manifest', value.manifest);
}

export function checkLearnerPlan(plan: unknown): { ok: boolean; violations: LearnerViolation[] } {
  return checkLearnerPlanAgainst(plan, RUNTIME_FILE_ROOTS, YARDSTICK_PATHS);
}

/**
 * `checkLearnerPlan` with the disjointness inputs named, so a test can prove the plan check itself refuses
 * overlapping roots (not only the constant-level test). Runners call `checkLearnerPlan`, never this.
 */
export function checkLearnerPlanAgainst(
  plan: unknown, roots: Readonly<Record<string, readonly string[]>>, yardstick: readonly string[],
): { ok: boolean; violations: LearnerViolation[] } {
  const violations: LearnerViolation[] = [];
  const push = (violation: LearnerViolation): void => { violations.push(violation); };
  const shape = (changeId: string, target: string): void => {
    violations.push({ changeId, kind: 'shape', target, protectedBy: 'plan-shape' });
  };
  const candidate = plan as Partial<LearnerPlan> | null;
  if (!candidate || typeof candidate !== 'object' || candidate.version !== 2 || candidate.item !== 'PR-0' ||
    !Array.isArray(candidate.changes)) {
    shape('*', 'plan');
    return { ok: false, violations };
  }
  closedKeys(candidate as Record<string, unknown>, ['version', 'item', 'changes', 'principals', 'acceptance', 'yardstick'], 'plan', push);
  violations.push(...yardstickOverlaps(roots, yardstick));
  checkPrincipals(candidate.principals, push);
  checkAcceptance(candidate.acceptance, push);
  checkYardstick(candidate.yardstick, push);
  if (!candidate.changes.length) shape('*', 'no changes');
  const ids = new Set<string>();
  let learnerChanges = 0;
  for (const change of candidate.changes as Partial<PlannedChange>[]) {
    const id = typeof change?.id === 'string' && change.id ? change.id : '?';
    if (id === '?' || ids.has(id)) shape(id, 'id');
    ids.add(id);
    if (!change || !['PR-1', 'PR-2', 'PR-3', 'PR-12', 'PR-2d'].includes(change.item as string) ||
      !(change.actor === 'builder' || PRINCIPALS.includes(change.actor as Principal)) ||
      typeof change.summary !== 'string' || !change.summary ||
      !change.writes || !isStringArray(change.writes.files) || !isStringArray(change.writes.tables) ||
      !isStringArray(change.writes.privileges)) {
      shape(id, 'change');
      continue;
    }
    closedKeys(change as Record<string, unknown>, ['id', 'item', 'actor', 'summary', 'writes'], 'change', push, id);
    closedKeys(change.writes as Record<string, unknown>, ['files', 'tables', 'privileges'], 'change.writes', push, id);
    const files = change.writes.files.map((raw) => ({ raw, path: normalisePath(raw) }));
    for (const file of files) if (!file.path) shape(id, `path ${file.raw}`);
    const tables = change.writes.tables.map((raw) => ({ raw, table: normaliseTable(raw) }));
    for (const table of tables) if (!table.table) shape(id, `table ${table.raw}`);
    const privileges = change.writes.privileges.map((raw) => ({ raw, privilege: normalisePrivilege(raw) }));
    for (const privilege of privileges) if (!privilege.privilege) shape(id, `privilege ${privilege.raw}`);
    if (change.actor === 'builder') {
      if (tables.length || privileges.some((entry) => entry.privilege !== 'DDL')) shape(id, 'builder carries a runtime grant');
      continue;
    }
    const actor = change.actor as Principal;
    if (actor === 'learner') learnerChanges += 1;
    if (!tables.length !== !privileges.some((entry) => entry.privilege && DATA_PRIVILEGES.includes(entry.privilege))) {
      shape(id, 'tables and data privileges must be declared together');
    }
    for (const file of files) {
      if (!file.path) continue;
      if (!(own(RUNTIME_FILE_ROOTS, actor) ?? []).some((root) => pathWithin(file.path as string, root))) {
        violations.push({ changeId: id, kind: 'file', target: file.raw, protectedBy: `default-deny:${actor}` });
      }
      for (const [protectedPath, kind] of Object.entries(PROTECTED_PATHS)) {
        if (pathsOverlap(file.path.toLowerCase(), protectedPath)) {
          violations.push({ changeId: id, kind: 'file', target: file.raw, protectedBy: `${kind}:${protectedPath}` });
        }
      }
    }
    for (const { raw, table } of tables) {
      const kind = table && own(PROTECTED_TABLES, table);
      if (kind) violations.push({ changeId: id, kind: 'table', target: raw, protectedBy: `${kind}:${table}` });
    }
    for (const { raw, privilege } of privileges) {
      if (privilege && own(PROTECTED_PRIVILEGES, privilege)) {
        violations.push({ changeId: id, kind: 'privilege', target: raw, protectedBy: `rls:${privilege}` });
      }
    }
    violations.push(...grantViolations(id, actor,
      tables.flatMap((entry) => (entry.table ? [entry.table] : [])),
      privileges.flatMap((entry) => (entry.privilege ? [entry.privilege] : []))));
  }
  if (!learnerChanges) shape('*', 'no learner change');
  return { ok: violations.length === 0, violations };
}
