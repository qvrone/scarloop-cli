import { createHash } from 'node:crypto';
import type { RunContext } from '../types.js';
import type { CommitView } from './commit-view.js';
import { OUTCOME_UNKNOWN_PREFIX, type ConnectorToolContract } from './contract.js';
import { canonicalJson } from './dry-run.js';
import { DEDUPE_RETENTION_MS, exactlyOnceOf } from './exactly-once.js';

/**
 * The key K of one effect, the look-up of the signed audit lines that carry it, and the `once` fact made from that
 * look-up.
 *
 * - `onceKey` / `onceKeyOf`: K = sha-256 of (workspace, connection, tool, effect, D, target ids, and for a standing
 *   write its trigger event id or fire time). D is S2a's `freezeDigest`, so the plan call and the execute call, and two
 *   turns, give one K for one content and target. Never the plan id, the turn or the intent key.
 * - A plan call (`dry_run: 'plan'`) has NO K, so the plan never blocks its own execute call (R3-m3).
 * - `findOnceLine`: the look-up's meaning over audit lines (the backend's SQL, `once-lines.ts`, is the same query):
 *   a line with K, of this workspace and tool, inside `DEDUPE_RETENTION_MS`, that LANDED (success / replayed), whose
 *   outcome is UNKNOWN, or that STARTED and has no result the gateway marked "refused before the app was reached"
 *   (`blocked`, or `policy.notSent: true`; never the line's text). A crash between `started` and the result leaves the
 *   started line, and it counts (X18b).
 * - `onceFact`: `once` holds only when K exists, the look-up found nothing, and the tool cannot send twice by itself.
 *
 * Builders and readers only: nothing here decides an action (S3 inserts the rule).
 */

/** The version tag inside every K: a change of the key's form is a new tag, never a silent change of K. */
export const ONCE_KEY_VERSION = 'scarloop-once@1';

/** Where K sits on a signed audit line: `policy.onceKey`, present only when the call has a K. */
export const ONCE_KEY_FIELD = 'onceKey' as const;

/**
 * Where the gateway marks a result line whose call was refused before the write was sent to the app: `policy.notSent:
 * true` (X18c). The gateway writes it only for an error the connector source marked with `markNotSent`, thrown on the
 * one handler run of a call with K. Never decided from the line's text: an app's error text is quoted into that text
 * ("… reported an error: …"), and an app's words must never free K (review #269 blocker).
 */
export const ONCE_NOT_SENT_FIELD = 'notSent' as const;

/** The errors first-party code threw before the write was sent. A WeakSet, so no value an app returns can carry the mark. */
const NOT_SENT_ERRORS = new WeakSet<object>();

/** Marks an error thrown before the write was sent to the app (the connector source's own refusals and failures). */
export function markNotSent<E extends Error>(error: E): E {
  NOT_SENT_ERRORS.add(error);
  return error;
}

/** True only for an error passed to `markNotSent`. */
export function isMarkedNotSent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && NOT_SENT_ERRORS.has(error);
}

/** A standing (automation) write's own occurrence: the trigger event id, or the scheduled fire time (R2-m10). */
export interface StandingOccurrence {
  eventId?: string;
  fireAt?: string;
}

export type OnceKeyFact = { ok: true; key: string } | { ok: false; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;

/** K itself. Pure; every part is in the hash, nothing of the call's text. */
export function onceKey(input: {
  workspaceId: string;
  connectionId: string;
  connectorId: string;
  toolName: string;
  effect: string;
  digest: string;
  targets: readonly string[];
  standing?: StandingOccurrence;
}): string {
  const standing = input.standing && (input.standing.eventId !== undefined || input.standing.fireAt !== undefined)
    ? { ...(input.standing.eventId !== undefined ? { eventId: input.standing.eventId } : {}), ...(input.standing.fireAt !== undefined ? { fireAt: input.standing.fireAt } : {}) }
    : undefined;
  const canonical = canonicalJson({
    v: ONCE_KEY_VERSION,
    workspaceId: input.workspaceId,
    connectionId: input.connectionId,
    connectorId: input.connectorId,
    toolName: input.toolName,
    effect: input.effect,
    digest: input.digest,
    targets: [...input.targets].sort(),
    ...(standing ? { standing } : {}),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * K for one call from its commit view. No K for a plan call (R3-m3), a tool does not decide (no effect), a call whose
 * content is not frozen, or a standing (unattended) call that names no trigger event or fire time (R2-m10: the same
 * literal reminder on two days must be two keys, so without the occurrence there is no key at all).
 */
export function onceKeyOf(
  view: Pick<CommitView, 'connectorId' | 'toolName' | 'effect' | 'phase' | 'targets' | 'frozen'>,
  input: { workspaceId: string; connectionId: string; unattended: boolean; standing?: StandingOccurrence },
): OnceKeyFact {
  if (view.phase === 'plan') return { ok: false, reason: 'a plan call carries no K (it sends nothing)' };
  if (view.effect === null) return { ok: false, reason: 'the tool has no effect these rules decide' };
  // `in`, not `.holds`: apps/backend-api compiles this file under strict:false, where `!x.holds` does not narrow.
  if ('reason' in view.frozen) return { ok: false, reason: `the content is not frozen (${view.frozen.reason})` };
  if (typeof input.workspaceId !== 'string' || input.workspaceId === '') return { ok: false, reason: 'no workspace' };
  if (typeof input.connectionId !== 'string' || input.connectionId === '') return { ok: false, reason: 'no connection' };
  const occurs = input.standing !== undefined && (input.standing.eventId !== undefined || input.standing.fireAt !== undefined);
  if (input.unattended && !occurs) return { ok: false, reason: 'a standing write names no trigger event or fire time' };
  return {
    ok: true,
    key: onceKey({
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      connectorId: view.connectorId,
      toolName: view.toolName,
      effect: view.effect,
      digest: view.frozen.digest,
      targets: view.targets,
      ...(occurs ? { standing: input.standing } : {}),
    }),
  };
}

/** True when a run is unattended (a CX-4 lease or an automation run): its writes are standing writes. */
export function isUnattended(ctx: Pick<RunContext, 'automationLease' | 'automationRun'>): boolean {
  return ctx.automationLease !== undefined || ctx.automationRun !== undefined;
}

/** One line of the signed audit, as the look-up reads it. */
export interface OnceAuditLine {
  workspaceId: string;
  toolName: string;
  outcome: string;
  error?: string | null;
  recordedAtMs: number;
  callId?: string | null;
  onceKey?: string | null;
  /** `policy.notSent` (`ONCE_NOT_SENT_FIELD`): true only on a result line the gateway marked "refused before the write was sent". */
  notSent?: boolean | null;
}

/** What the look-up found: a landed, unknown or started line with K (any one is enough; landed is named first). */
export type OnceLineKind = 'landed' | 'unknown' | 'started';
export interface OnceLine {
  kind: OnceLineKind;
  callId: string | null;
}

/** The look-up's key: (workspace from the context, tool, K, the window), and this call's own id to skip its own started line. */
export interface OnceQuery {
  /** The run tool name as the audit line stores it (`mcp__gmail__create_draft`). */
  toolName: string;
  onceKey: string;
  /** Lines older than this are not read (`DEDUPE_RETENTION_MS`). */
  windowMs: number;
  /** The call making the look-up: its own started line (same `callId`) is not an earlier call. */
  excludeCallId?: string;
}

/** The look-up, workspace-scoped by the context, one line at most (`LIMIT 1`). Throws when it cannot read. */
export type OnceLineReader = (ctx: RunContext, query: OnceQuery) => Promise<OnceLine | null>;

/**
 * A result line that says the call was refused before the app was reached: nothing was sent, so its started line does
 * not count (X18c). `blocked` (a gateway refusal), or a `failure` the gateway marked `notSent: true`. The text is never
 * read for this: whatever it says, an unmarked failure counts (the app may have been reached).
 */
export function refusedBeforeApp(line: Pick<OnceAuditLine, 'outcome' | 'error' | 'notSent'>): boolean {
  if (line.outcome === 'blocked') return true;
  if (line.outcome !== 'failure') return false;
  if ((line.error ?? '').startsWith(OUTCOME_UNKNOWN_PREFIX)) return false;
  return line.notSent === true;
}

/**
 * The look-up's meaning, over lines in memory (tests and the in-process kits). The backend's SQL is the same query:
 * this workspace, this tool, K, inside the window, not this call; landed, unknown, or started with no refused result.
 */
export function findOnceLine(lines: readonly OnceAuditLine[], workspaceId: string, query: OnceQuery, nowMs: number): OnceLine | null {
  const since = nowMs - query.windowMs;
  const withKey = lines.filter((l) =>
    l.workspaceId === workspaceId && l.toolName === query.toolName && l.onceKey === query.onceKey
    && l.recordedAtMs >= since && (query.excludeCallId === undefined || l.callId !== query.excludeCallId));
  // Landed first, then unknown, then started; the newest of a kind (the SQL orders the same way).
  const kindOf = (line: OnceAuditLine): OnceLineKind | null => {
    if (line.outcome === 'success' || line.outcome === 'replayed') return 'landed';
    if ((line.error ?? '').startsWith(OUTCOME_UNKNOWN_PREFIX)) return 'unknown';
    if (line.outcome !== 'started') return null;
    const refused = line.callId != null && lines.some((r) =>
      r.workspaceId === workspaceId && r.toolName === line.toolName && r.callId === line.callId && r.recordedAtMs >= since
      && r.outcome !== 'started' && refusedBeforeApp(r));
    return refused ? null : 'started';
  };
  const rank: Record<OnceLineKind, number> = { landed: 0, unknown: 1, started: 2 };
  const found = withKey
    .map((line) => ({ line, kind: kindOf(line) }))
    .filter((f): f is { line: OnceAuditLine; kind: OnceLineKind } => f.kind !== null)
    .sort((a, b) => rank[a.kind] - rank[b.kind] || b.line.recordedAtMs - a.line.recordedAtMs);
  return found.length === 0 ? null : { kind: found[0]!.kind, callId: found[0]!.line.callId ?? null };
}

export type OnceFact = { holds: true; key: string } | { holds: false; reason: string };

/**
 * §3.1 `once(A)`: K exists; no started, unknown or landed line with K inside `DEDUPE_RETENTION_MS`; and the tool
 * cannot send twice by itself: `vendor_key` / `bounded`, or `manual` with no automatic retry (`maxAttempts` 1). A
 * look-up that cannot run, or no reader, gives no fact (never a guess).
 */
export async function onceFact(input: {
  ctx: RunContext;
  tool: Pick<ConnectorToolContract, 'exactlyOnce'>;
  runToolName: string;
  key: OnceKeyFact;
  read: OnceLineReader | undefined;
  /** The gateway's retry for this tool (`ToolDefinition.retry.maxAttempts`); absent = 1. */
  maxAttempts?: number;
  windowMs?: number;
}): Promise<OnceFact> {
  if ('reason' in input.key) return { holds: false, reason: input.key.reason };
  const kind = exactlyOnceOf(input.tool).kind;
  if (kind === 'manual' && (input.maxAttempts ?? 1) > 1) return { holds: false, reason: 'a manual write that retries by itself could send twice' };
  if (input.read === undefined) return { holds: false, reason: 'no audit look-up is wired' };
  let found: OnceLine | null;
  try {
    found = await input.read(input.ctx, { toolName: input.runToolName, onceKey: input.key.key, windowMs: input.windowMs ?? DEDUPE_RETENTION_MS });
  } catch {
    return { holds: false, reason: 'the earlier lines with this key could not be read' };
  }
  if (found !== null) {
    const what = found.kind === 'landed' ? 'already landed' : found.kind === 'unknown' ? 'has an unknown outcome' : 'started and has no result that says nothing was sent';
    return { holds: false, reason: `the same content to the same target ${what}` };
  }
  return { holds: true, key: input.key.key };
}

/** Sanity check for a K read back from a line: 64 lowercase hex. */
export function isOnceKey(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}
