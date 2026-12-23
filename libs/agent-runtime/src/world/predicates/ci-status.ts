import type { SqlPool } from '../../memory/sql.js';
import { freshness, inWorkspace, sqlAgeMs, sqlIsoUtc } from '../read.js';
import type { PredicateDefinition, RefreshOutcome } from '../registry.js';
import { MAX_REFRESH_MS, type EntityRef, type FactRead, type FactVerification, type WorldFact } from '../types.js';

/**
 * `ci.status` (GAP 4 WS-2b): the GitHub checks on a delivery's head commit,
 * read from `software_delivery_ci` (migration 192), whose only writer is
 * `reconcile_software_delivery_ci` (the signed checks webhook and the
 * delivered-checks poll both go through it).
 *
 * Entity: { kind: 'delivery', id: software_deliveries.id }. The head is the
 * delivered row's `commit_sha`; checks recorded against any other commit are
 * not read.
 *
 * Value, from the LATEST row of each check (GitHub re-runs a check under a new
 * id with the same name, so the newest run of a name replaces the older one;
 * suites are kept per suite id):
 *   failed   any check or suite completed with a failing conclusion
 *   none     no check runs, or none succeeded (all skipped / neutral)
 *   pending  a check run is queued, in progress, or has no conclusion yet
 *   passed   every check run completed, at least one succeeded, none failed
 *
 * When the delivery's project approved an expected set (`expected_ci_checks`, read through
 * `software_delivery_expected_ci_checks`, migration 928, because the world reader has no user and project rows are
 * per-user under RLS), `passed` also needs every expected name's latest check run to have succeeded
 * (`ciExpectedVerdict`); while one is missing it reads `pending`. Both the stored read and the refresh judge under
 * that set; a project that cannot be read is `read_failed`, never a value.
 *
 * Verification: the table does not record whether a row came from the webhook
 * or from a GET of the check runs, so every stored row is `reported` and never
 * decides a merge. Only a refresh (WS-4b, below) is `verified`: GitHub's check
 * runs for the head commit, read during the decision itself.
 *
 * Time: a verdict holds as of the OLDEST last look at any check it uses, so
 * `observedAt` is the minimum `received_at` (the reconcile function sets it to
 * now() on every accepted write); the revision is the head commit and the
 * newest `received_at`, which changes on every write to any of its checks.
 */
export const CI_STATUS = 'ci.status';

export type CiStatusValue = 'passed' | 'pending' | 'failed' | 'none';

const FAILING = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'stale']);
/** Exactly the values migration 192 allows. Anything else is unmapped: it reads unknown, never a verdict. */
const KNOWN_STATUS = new Set(['queued', 'in_progress', 'completed']);
const KNOWN_CONCLUSION = new Set(['success', 'failure', 'neutral', 'cancelled', 'timed_out', 'action_required', 'skipped', 'stale']);
const KNOWN_CHECK_KIND = new Set(['check_run', 'check_suite']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** More checks than this on one commit cannot all be seen in one read: fail closed. */
const MAX_CHECKS = 500;

export interface CiCheckRow {
  check_kind: string;
  status: string;
  conclusion: string | null;
}

/**
 * The verdict over the latest row of each check. Fails closed: anything not clearly green is not 'passed'.
 * Returns null when any row carries a value the reader does not map (unmapped means unknown, checked first).
 */
export function ciStatusVerdict(checks: readonly CiCheckRow[]): CiStatusValue | null {
  if (checks.some((c) => !KNOWN_CHECK_KIND.has(c.check_kind) || !KNOWN_STATUS.has(c.status)
    || (c.conclusion !== null && !KNOWN_CONCLUSION.has(c.conclusion)))) return null;
  if (checks.some((c) => c.status === 'completed' && c.conclusion !== null && FAILING.has(c.conclusion))) return 'failed';
  const runs = checks.filter((c) => c.check_kind === 'check_run');
  if (runs.length === 0) return 'none';
  if (runs.some((c) => c.status !== 'completed' || c.conclusion === null)) return 'pending';
  return runs.some((c) => c.conclusion === 'success') ? 'passed' : 'none';
}

/** More stored versions than this for one delivered commit cannot all be judged in one read: fail closed. */
export const MAX_CI_HISTORY_ROWS = 500;

/**
 * One stored version of a check: a row of `software_delivery_ci` exactly as
 * `ciCheckHistoryColumns` selects it. Times are epoch microseconds as decimal
 * text, so the order is the database's own (a JavaScript Date rounds to ms).
 */
export interface CiCheckVersion extends CiCheckRow {
  check_name: string;
  external_id: string;
  updated_us: string;
  received_us: string;
  row_id: string;
}

/** The select list for `CiCheckVersion`, over `software_delivery_ci` aliased `alias`. */
export const ciCheckHistoryColumns = (alias = 'c') => [
  `${alias}.check_kind`, `${alias}.check_name`, `${alias}.external_id::text AS external_id`, `${alias}.status`, `${alias}.conclusion`,
  `(extract(epoch FROM ${alias}.provider_updated_at) * 1000000)::bigint::text AS updated_us`,
  `(extract(epoch FROM ${alias}.received_at) * 1000000)::bigint::text AS received_us`,
  `${alias}.id::text AS row_id`,
].join(', ');

const MICROS = /^-?\d{1,20}$/;

/** Positive when `a` is the newer version: provider_updated_at, then received_at, then id, each DESC (READ_SQL's order). */
function newer(a: CiCheckVersion, b: CiCheckVersion): number {
  const at = BigInt(a.updated_us) - BigInt(b.updated_us);
  if (at !== 0n) return at > 0n ? 1 : -1;
  const received = BigInt(a.received_us) - BigInt(b.received_us);
  if (received !== 0n) return received > 0n ? 1 : -1;
  return a.row_id > b.row_id ? 1 : a.row_id < b.row_id ? -1 : 0;
}

/**
 * THE latest-per-check reduction: GitHub re-runs a check under a new id with the same name, so the newest run of a
 * name replaces the older one; a suite is kept per suite id. The repair watcher, the /ci routes, the repair brief and
 * the refresh all read through this one function; the stored predicate's DISTINCT ON is pinned to it by a divergence
 * test. Null when there are too many rows to judge or a row cannot be ordered.
 */
export function latestCiChecks<T extends CiCheckVersion>(rows: readonly T[]): T[] | null {
  if (!Array.isArray(rows) || rows.length > MAX_CI_HISTORY_ROWS) return null;
  const latest = new Map<string, T>();
  for (const row of rows) {
    if (!row || typeof row.check_name !== 'string' || typeof row.row_id !== 'string'
      || !MICROS.test(String(row.updated_us)) || !MICROS.test(String(row.received_us)) || !MICROS.test(String(row.external_id))) return null;
    const key = row.check_kind === 'check_run' ? `run\u0000${row.check_name}` : `${row.check_kind}\u0000${BigInt(row.external_id)}`;
    const seen = latest.get(key);
    if (!seen || newer(row, seen) > 0) latest.set(key, row);
  }
  return [...latest.values()];
}

/** More expected check names than this cannot be an approved set (migration 927's bound): fail closed. */
export const MAX_EXPECTED_CI_CHECKS_VERDICT = 50;

/**
 * The verdict with an expected set. With no expected set (null or empty) it is exactly `ciStatusVerdict`. With one,
 * `passed` needs every expected name to have a check run whose LATEST version completed with `success`; while any is
 * missing, queued or not a success the verdict is `pending` (a red check elsewhere still reads `failed`; unmapped
 * values still read null). A required check that never appears, or was renamed, keeps the delivery pending until the
 * watch's poll cap, and a person decides.
 *
 * Only check RUNS satisfy an expected name. A branch-protection required
 * context that is a legacy commit status (a third-party CI posting statuses,
 * not GitHub check runs) is never written to software_delivery_ci, so such a
 * name can never be satisfied and the delivery stays pending to the cap:
 * fail closed, recorded as a known gap (the proposal does not yet say which
 * required names are statuses).
 */
export function ciExpectedVerdict(latest: readonly (CiCheckRow & { check_name: string })[], expected?: readonly string[] | null): CiStatusValue | null {
  const verdict = ciStatusVerdict(latest);
  if (expected === null || expected === undefined || expected.length === 0) return verdict;
  if (!Array.isArray(expected) || expected.length > MAX_EXPECTED_CI_CHECKS_VERDICT || expected.some((n) => typeof n !== 'string' || n === '')) return null;
  if (verdict === null || verdict === 'failed') return verdict;
  const succeeded = new Set(latest
    .filter((c) => c.check_kind === 'check_run' && c.status === 'completed' && c.conclusion === 'success')
    .map((c) => c.check_name));
  return expected.every((name) => succeeded.has(name)) ? verdict : 'pending';
}

/**
 * The verdict over a delivered commit's stored history: the latest version of each check, then `ciExpectedVerdict`.
 */
export function ciHistoryVerdict(rows: readonly CiCheckVersion[], expected?: readonly string[] | null): CiStatusValue | null {
  const latest = latestCiChecks(rows);
  return latest === null ? null : ciExpectedVerdict(latest, expected);
}

/**
 * A delivery's approved expected set as `software_delivery_expected_ci_checks` (migration 928) returns it. `null` =
 * the project approved none. 'unreadable' when the delivery's project is not there to read (no row, a NULL project)
 * or the stored value is not a bounded list of names: the fact is then unknown, never a verdict judged without the
 * set it was approved under.
 */
export function expectedCiChecksOf(row: { project_id: unknown; expected_ci_checks: unknown } | undefined): string[] | null | 'unreadable' {
  if (!row || typeof row.project_id !== 'string' || !UUID.test(row.project_id)) return 'unreadable';
  const names = row.expected_ci_checks;
  if (names === null || names === undefined) return null;
  if (!Array.isArray(names) || names.length < 1 || names.length > MAX_EXPECTED_CI_CHECKS_VERDICT
    || names.some((n) => typeof n !== 'string' || n === '')) return 'unreadable';
  return names as string[];
}

interface Row extends CiCheckRow {
  check_name: string;
  project_id: string | null;
  expected_ci_checks: unknown;
  commit_sha: string;
  observed_at: string;
  newest_at: string;
  age_ms: string | number;
}

const READ_SQL = `
  WITH head AS (
    SELECT d.id, d.commit_sha
      FROM software_deliveries d
     WHERE d.id = $1::uuid AND d.status = 'delivered' AND d.commit_sha IS NOT NULL
     LIMIT 1
  ), expected AS (
    SELECT e.project_id, e.expected_ci_checks FROM public.software_delivery_expected_ci_checks($1::uuid) e LIMIT 1
  ), latest AS (
    SELECT DISTINCT ON (c.check_kind, CASE WHEN c.check_kind = 'check_run' THEN c.check_name ELSE c.external_id::text END)
           c.check_kind, c.check_name, c.status, c.conclusion, c.received_at, h.commit_sha
      FROM head h
      JOIN software_delivery_ci c ON c.delivery_id = h.id AND c.commit_sha = h.commit_sha
     ORDER BY c.check_kind, CASE WHEN c.check_kind = 'check_run' THEN c.check_name ELSE c.external_id::text END,
              c.provider_updated_at DESC, c.received_at DESC, c.id DESC
     LIMIT ${MAX_CHECKS + 1}
  )
  SELECT check_kind, check_name, status, conclusion, commit_sha,
         (SELECT x.project_id::text FROM expected x) AS project_id,
         (SELECT x.expected_ci_checks FROM expected x) AS expected_ci_checks,
         ${sqlIsoUtc('min(received_at) OVER ()')} AS observed_at,
         ${sqlIsoUtc('max(received_at) OVER ()')} AS newest_at,
         ${sqlAgeMs('min(received_at) OVER ()')} AS age_ms
    FROM latest
   LIMIT ${MAX_CHECKS + 1}`;

/** GitHub's `per_page` ceiling: a commit with more check runs cannot be seen in one GET, so it fails closed. */
export const MAX_CI_REFRESH_RUNS = 100;
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const GITHUB_URL = /^https:\/\/(api\.)?github\.com\//;

/** GitHub's answer to GET /repos/{owner}/{repo}/commits/{sha}/check-runs?per_page=100. */
export interface CiCheckRunsRead {
  runs: unknown[];
  total: number;
}

export interface CiRefreshOptions {
  /**
   * One GET of the check runs for exactly this repository and commit, with a
   * checks:read token (the composition root supplies the GitHub App). A throw
   * is a failed read.
   */
  checkRuns(input: { workspaceId: string; repository: string; sha: string; signal: AbortSignal }): Promise<CiCheckRunsRead>;
  /** Defaults to MAX_REFRESH_MS (5 s); never more. */
  timeoutMs?: number;
}

export interface ParsedCheckRun {
  externalId: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: string | null;
  detailsUrl: string | null;
  updatedAt: string;
}

/**
 * One check run from GitHub's answer, or null when it is not one Scarloop can
 * judge: about another commit, no id or name, an unmapped status or
 * conclusion, or no time. A null fails the whole refresh: a verdict over part
 * of the list could miss the failing run. A details link off GitHub (a third
 * party CI) is dropped, not the run.
 */
export function parseCheckRun(run: unknown, sha: string): ParsedCheckRun | null {
  if (!run || typeof run !== 'object') return null;
  const r = run as Record<string, unknown>;
  const conclusion = r.conclusion ?? null;
  const updatedAt = r.updated_at ?? r.completed_at ?? r.started_at;
  if (r.head_sha !== sha || !Number.isSafeInteger(r.id) || (r.id as number) < 1
    || typeof r.name !== 'string' || r.name.length < 1 || r.name.length > 255
    || typeof r.status !== 'string' || !KNOWN_STATUS.has(r.status)
    || (conclusion !== null && (typeof conclusion !== 'string' || !KNOWN_CONCLUSION.has(conclusion)))
    || typeof updatedAt !== 'string' || !ISO_INSTANT.test(updatedAt)) return null;
  const url = r.details_url;
  return {
    externalId: r.id as number,
    name: r.name,
    status: r.status as ParsedCheckRun['status'],
    conclusion: conclusion as string | null,
    detailsUrl: typeof url === 'string' && url.length <= 2048 && GITHUB_URL.test(url) ? url : null,
    updatedAt,
  };
}

/** A GitHub run as a version: no stored row yet, so the larger run id breaks a time tie (as GitHub numbers re-runs). */
const asVersion = (run: ParsedCheckRun): CiCheckVersion => {
  const at = Date.parse(run.updatedAt);
  return {
    check_kind: 'check_run', check_name: run.name, external_id: String(run.externalId), status: run.status, conclusion: run.conclusion,
    // An instant Date cannot read is unordered: the reducer then fails the refresh closed.
    updated_us: Number.isFinite(at) ? String(BigInt(at) * 1000n) : 'unreadable',
    received_us: '0', row_id: String(run.externalId).padStart(20, '0'),
  };
};

/** The delivered head, and the database clock before GitHub is asked: the answer holds at least as of then. */
const HEAD_SQL = `
  SELECT split_part(d.destination, ':', 2) AS repository, d.commit_sha,
         e.project_id::text AS project_id, e.expected_ci_checks,
         ${sqlIsoUtc('clock_timestamp()')} AS asked_at
    FROM software_deliveries d
    LEFT JOIN LATERAL public.software_delivery_expected_ci_checks(d.id) e ON true
   WHERE d.id = $1::uuid AND d.status = 'delivered' AND d.commit_sha IS NOT NULL
     AND d.destination LIKE 'github:%'
   LIMIT 1`;

/** The one writer path for a check (migration 192), shared with the signed webhook and the poll. */
const RECONCILE_SQL = `SELECT public.reconcile_software_delivery_ci($1, $2, 'check_run', $3, $4, $5, $6, $7, $8::timestamptz) AS matched`;

const RECORDED_SQL = `
  SELECT ${sqlIsoUtc('now()')} AS recorded_at, ${sqlAgeMs('$1::timestamptz')} AS age_ms`;

/**
 * Read the head commit's check runs from GitHub once and decide on what GitHub says now. The repository and commit
 * come from our own delivery row (RLS decides whether it is visible), never from GitHub's reply. Every run is
 * recorded through the writer function in one transaction, so the table's history holds what decided; nothing is
 * written once the decision gave up. The answer is the fact itself (`read`): the table cannot mark a row as read
 * back, so a re-read of it would only ever be `reported`.
 */
async function refreshCiStatus(
  options: CiRefreshOptions,
  def: Pick<PredicateDefinition, 'writer' | 'boundMs'>,
  input: { db: SqlPool; workspaceId: string; entity: EntityRef; signal: AbortSignal },
): Promise<RefreshOutcome> {
  if (!UUID.test(input.entity.id)) return { kind: 'skipped' };
  const head = await inWorkspace(input.db, input.workspaceId, async (c) =>
    (await c.query<{ repository: string; commit_sha: string; project_id: string | null; expected_ci_checks: unknown; asked_at: string }>(
      HEAD_SQL, [input.entity.id])).rows[0]);
  if (!head || !REPOSITORY.test(head.repository) || !SHA.test(head.commit_sha)) return { kind: 'skipped' };
  // The decision is judged under the project's approved expected set, read before GitHub is asked.
  const expected = expectedCiChecksOf(head);
  if (expected === 'unreadable') return { kind: 'failed' };
  const answer = await options.checkRuns({
    workspaceId: input.workspaceId, repository: head.repository, sha: head.commit_sha, signal: input.signal,
  });
  if (!answer || !Array.isArray(answer.runs) || answer.runs.length > MAX_CI_REFRESH_RUNS
    || !Number.isSafeInteger(answer.total) || answer.total > answer.runs.length) return { kind: 'failed' };
  const runs = answer.runs.map((run) => parseCheckRun(run, head.commit_sha));
  if (runs.some((run) => run === null)) return { kind: 'failed' };
  const parsed = runs as ParsedCheckRun[];
  const value = ciHistoryVerdict(parsed.map(asVersion), expected);
  // The decision stopped waiting: what GitHub said now decides nothing, so it is not recorded.
  if (value === null || input.signal.aborted) return { kind: 'failed' };
  let recorded: { recorded_at: string; age_ms: string | number } | undefined;
  try {
    recorded = await inWorkspace(input.db, input.workspaceId, async (c) => {
      for (const run of parsed) {
        await c.query(RECONCILE_SQL, [head.repository, head.commit_sha, run.externalId, run.name, run.status,
          run.conclusion, run.detailsUrl, run.updatedAt]);
      }
      if (input.signal.aborted) throw new Error('the decision gave up before the read-back was recorded');
      return (await c.query<{ recorded_at: string; age_ms: string | number }>(RECORDED_SQL, [head.asked_at])).rows[0];
    }, { write: true });
  } catch {
    return { kind: 'failed' };
  }
  if (!recorded) return { kind: 'failed' };
  const ageMs = Number(recorded.age_ms);
  const fact: WorldFact = {
    entity: input.entity,
    predicate: CI_STATUS,
    value,
    verification: 'verified',
    observedAt: head.asked_at,
    recordedAt: recorded.recorded_at,
    revision: `${head.commit_sha}@${recorded.recorded_at}`,
    writer: def.writer,
    ageMs,
    boundMs: def.boundMs,
    fresh: freshness(ageMs, MAX_REFRESH_MS),
  };
  return { kind: 'read', fact };
}

/**
 * `boundMs` defaults to 0: a stored row never decides a merge; with `refresh`
 * the decision reads GitHub again (WS-4b). 60 s is enough to display.
 */
export function ciStatusPredicate(options: { boundMs?: number | null; refresh?: CiRefreshOptions } = {}): PredicateDefinition {
  const def: PredicateDefinition = {
    predicate: CI_STATUS,
    entityKind: 'delivery',
    writer: 'factory:delivery',
    boundMs: options.boundMs === undefined ? 0 : options.boundMs,
    pii: false,
    async read(client, entity: EntityRef): Promise<FactRead> {
      const absent: FactRead = { entity, predicate: CI_STATUS, verification: 'unknown', reason: 'absent' };
      if (!UUID.test(entity.id)) return absent;
      const { rows } = await client.query<Row>(READ_SQL, [entity.id]);
      if (rows.length === 0) return absent;
      if (rows.length > MAX_CHECKS) return { entity, predicate: CI_STATUS, verification: 'unknown', reason: 'read_failed' };
      const first = rows[0];
      // Judged under the project's approved expected set; a project that cannot be read is no verdict at all.
      const expected = expectedCiChecksOf(first);
      if (expected === 'unreadable') return { entity, predicate: CI_STATUS, verification: 'unknown', reason: 'read_failed' };
      const value = ciExpectedVerdict(rows, expected);
      if (value === null) return { entity, predicate: CI_STATUS, verification: 'unknown', reason: 'unmapped' };
      const ageMs = Number(first.age_ms);
      const verification: FactVerification = 'reported';
      return {
        entity,
        predicate: CI_STATUS,
        value,
        verification,
        observedAt: first.observed_at,
        recordedAt: first.newest_at,
        revision: `${first.commit_sha}@${first.newest_at}`,
        writer: def.writer,
        ageMs,
        boundMs: def.boundMs,
        fresh: freshness(ageMs, def.boundMs),
      };
    },
    ...(options.refresh
      ? {
          refresh: (input) => refreshCiStatus(options.refresh!, def, input),
          refreshTimeoutMs: Math.min(options.refresh.timeoutMs ?? MAX_REFRESH_MS, MAX_REFRESH_MS),
        }
      : {}),
  };
  return def;
}
