/**
 * The append-only run ledger's event envelope.
 *
 * THIS IS NOT `events.ts`
 *
 * `../events.ts` is AG-UI: a live presentation stream, explicitly non-durable,
 * whose own header says a consumer must not read it as a record of what
 * happened. This file is the opposite — the authoritative, ordered, immutable
 * history of a run. The two are kept in separate modules with non-overlapping
 * names (`RUN_STARTED` vs `run.started`) precisely so a future reader cannot
 * confuse a UI frame with a compliance fact.
 *
 * WHAT THIS LEDGER OWNS, AND WHAT IT DOES NOT
 *
 * Per the P0/P1 source-of-truth ruling, ownership is split and must stay split:
 *
 *   tool_call_audit        owns tool outcomes (args, result, latency, error)
 *   tool_call_idempotency  owns committing-write replay identity
 *   approvals              owns approval state
 *   THIS LEDGER            owns run / mission / plan / step lifecycle
 *   agent_tasks.tool_calls is a legacy projection, not a second truth
 *
 * So `run.tool_call.recorded` carries a *reference* — the tool name and the
 * audit row it points at — and never a second copy of the arguments or result.
 * Duplicating them here would create exactly the two-disagreeing-histories
 * failure this phase exists to prevent.
 *
 * `run.tool_call.intended` (HX-3) is the same kind of reference, written BEFORE
 * a call that can act is dispatched: tool name, call id, risk class and the
 * gateway's intent key, which the audit `started` row also stores. An intent
 * with no `run.tool_call.recorded` for its call id is a write whose outcome
 * nobody recorded: the process died inside it.
 */
import { z } from 'zod';

import { ActorRefSchema } from './context.js';
import { completionVerdict } from './claims.js';

/** Bumped only when a stored event stops being readable by the old parser. */
export const LEDGER_EVENT_VERSION = 1;

/**
 * The complete alphabet of run lifecycle facts.
 *
 * Every name is prefixed `run.` so that a grep can never confuse a ledger kind
 * with an AG-UI event type, and so a future `mission.`/`plan.` family can be
 * added without renaming anything here.
 */
export const LEDGER_EVENT_KINDS = [
  'run.created',
  'run.started',
  'run.step.started',
  'run.step.finished',
  'run.tool_call.intended',
  'run.tool_call.recorded',
  'run.approval.requested',
  'run.approval.resolved',
  'run.artifact.recorded',
  'run.verification.recorded',
  'run.checkpoint.saved',
  'run.lease.acquired',
  'run.lease.released',
  'run.cancellation.requested',
  'run.succeeded',
  'run.failed',
  'run.cancelled',
] as const;

export type LedgerEventKind = (typeof LEDGER_EVENT_KINDS)[number];

/**
 * Kinds this release READS but does not yet WRITE (GAP-3 C1: readers ship one
 * release before writers).
 *
 * A new kind lands in two releases. The reader release adds it to
 * `LEDGER_EVENT_KINDS` (so the parser and the transition table know it) and
 * lists it here (so neither store can append it). The writer release removes
 * it from this list. If the writer release is rolled back, the image it falls
 * back to is the reader release, which understands every event the writer
 * stored. `currentReleaseVocabulary()` records both lists, so a release that
 * writes a kind its predecessor cannot read still needs a person.
 *
 * Empty today: no kind is in flight.
 */
export const LEDGER_EVENT_KINDS_NOT_YET_WRITTEN: readonly LedgerEventKind[] = [];

/**
 * An instant, not a wall clock.
 *
 * `offset: true` makes a zone mandatory.
 */
const InstantSchema = z.iso.datetime({ offset: true });

const noSelfCausation = (event: { eventId: string; causationId?: string }) =>
  event.causationId !== event.eventId;

/**
 * The kind a READER gives a stored event whose kind this release does not know.
 *
 * WHY READS ARE OPEN-WORLD AND WRITES ARE NOT (GAP-3 C1)
 *
 * An app-image rollback runs release N against rows release N+1 wrote. If N+1
 * added a kind (HX-3 plans `run.tool_call.intended`), a reader that parses
 * `kind` with a closed enum throws on that run, and the rollback that was
 * meant to restore service breaks every timeline that touched the new code.
 * So the read schema keeps an unknown kind as an explicit, labelled event —
 * never dropped (it still occupies its seq, so cursors and gaps stay honest)
 * and never coerced into a kind it is not. The original string is kept in
 * `storedKind`. Writers stay closed: `LedgerAppendInputSchema` still refuses
 * any kind outside `LEDGER_EVENT_KINDS`, and the database CHECK refuses it too.
 *
 * Not prefixed `run.` on purpose: a future real kind can never collide with it.
 */
export const UNRECOGNISED_LEDGER_EVENT_KIND = 'ledger.unrecognised_kind' as const;

/**
 * The read and append schemas for one release's kind lists.
 *
 * The exported schemas below are this function applied to this release's
 * lists, so a test that builds an older or newer release with it runs the same
 * code production runs.
 */
export function createLedgerEventSchemas<K extends string>(
  kinds: readonly [K, ...K[]],
  notYetWritten: readonly K[],
) {
  const known: ReadonlySet<string> = new Set(kinds);
  const prepared: ReadonlySet<string> = new Set(notYetWritten);
  for (const kind of prepared) {
    // A kind that is written but not read cannot exist: the writer's own
    // rollback target would have to read it.
    if (!known.has(kind)) throw new Error(`ledger: ${kind} is listed as not yet written but is not a kind this release reads`);
  }
  if (known.has(UNRECOGNISED_LEDGER_EVENT_KIND)) {
    throw new Error(`ledger: ${UNRECOGNISED_LEDGER_EVENT_KIND} is reserved for the reader`);
  }

  const isKnownKind = (value: unknown): value is K => typeof value === 'string' && known.has(value);
  const isWritableKind = (value: unknown): value is K => isKnownKind(value) && !prepared.has(value);

  const baseShape = {
    contractVersion: z.literal(LEDGER_EVENT_VERSION),
    eventId: z.uuid(),
    /** The RLS key. Present on the row itself, not only on the scope that wrote it. */
    workspaceId: z.uuid(),
    runId: z.uuid(),
    kind: z.enum(kinds),
    /** When the fact happened, as reported by the producer. */
    occurredAt: InstantSchema,
    actor: ActorRefSchema,
    /** The event that caused this one. Enforced to exist in-run by the store. */
    causationId: z.uuid().optional(),
    /** Groups related runs (a mission, a retry chain). Defaults to the runId. */
    correlationId: z.uuid().optional(),
    /** Which worker attempt produced this. Distinguishes a retry from a duplicate. */
    attemptId: z.uuid().optional(),
    /**
     * Kind-specific detail. Kept opaque-but-object-shaped on purpose: per-kind
     * payload schemas land with the phase that emits them, and an object keeps
     * every payload addressable by key instead of needing a parser to know the
     * kind first.
     */
    payload: z.record(z.string(), z.unknown()),
  };

  const storedShape = {
    /** Position within the run. 1-based, so "no events" is unambiguously seq 0. */
    seq: z.int().min(1),
    /** When the ledger accepted it. Differs from occurredAt on a late append. */
    recordedAt: InstantSchema.optional(),
  };

  const knownEvent = z
    .object({ ...baseShape, ...storedShape })
    .strip()
    .refine(noSelfCausation, { message: 'causationId must not equal eventId', path: ['causationId'] });

  const unrecognisedEvent = z
    .object({
      ...baseShape,
      ...storedShape,
      kind: z.literal(UNRECOGNISED_LEDGER_EVENT_KIND),
      /** The kind exactly as stored, by a release newer than this one. */
      storedKind: z.string().min(1),
    })
    .strip()
    .refine(noSelfCausation, { message: 'causationId must not equal eventId', path: ['causationId'] });

  /** A non-empty string kind this release does not know becomes an explicit unrecognised event. */
  const labelUnrecognisedKind = (raw: unknown): unknown => {
    if (raw === null || typeof raw !== 'object') return raw;
    const kind = (raw as { kind?: unknown }).kind;
    if (typeof kind !== 'string' || kind.length === 0) return raw;
    if (isKnownKind(kind) || kind === UNRECOGNISED_LEDGER_EVENT_KIND) return raw;
    return { ...(raw as object), kind: UNRECOGNISED_LEDGER_EVENT_KIND, storedKind: kind };
  };

  const read = z.preprocess(labelUnrecognisedKind, z.discriminatedUnion('kind', [knownEvent, unrecognisedEvent]));

  const append = z
    .object(baseShape)
    .strict()
    .refine(noSelfCausation, { message: 'causationId must not equal eventId', path: ['causationId'] })
    .superRefine((event, ctx) => {
      if (!prepared.has(event.kind)) return;
      ctx.addIssue({
        code: 'custom',
        message: `kind ${event.kind} is readable by this release but not yet written; its writer ships in the next release (GAP-3 C1)`,
        path: ['kind'],
      });
    })
    // Every release's append schema carries the completion claims gate.
    .superRefine(claimsGate);

  return { read, append, knownEvent, unrecognisedEvent, isKnownKind, isWritableKind };
}

const THIS_RELEASE = createLedgerEventSchemas(LEDGER_EVENT_KINDS, LEDGER_EVENT_KINDS_NOT_YET_WRITTEN);

export const isLedgerEventKind = THIS_RELEASE.isKnownKind;

/** A kind this release may append: known, and not waiting for its writer release. */
export const isWritableLedgerEventKind = THIS_RELEASE.isWritableKind;

/**
 * An event that the store has accepted: sequence number and recording time
 * assigned. This is the READ schema — see UNRECOGNISED_LEDGER_EVENT_KIND for
 * why it tolerates kinds the append schema refuses.
 */
export const LedgerEventSchema = THIS_RELEASE.read;

export type KnownLedgerEvent = z.infer<typeof THIS_RELEASE.knownEvent>;
export type UnrecognisedLedgerEvent = z.infer<typeof THIS_RELEASE.unrecognisedEvent>;
export type LedgerEvent = z.infer<typeof LedgerEventSchema>;

export function isUnrecognisedLedgerEvent(event: LedgerEvent): event is UnrecognisedLedgerEvent {
  return event.kind === UNRECOGNISED_LEDGER_EVENT_KIND;
}

/**
 * A run is not recorded `succeeded` while its claims block fails the completion gate (a write-backed claim still
 * self-assessed, or a malformed block). Enforced here because every store parses every append through this schema;
 * the read schema is deliberately untouched so an older release can still read these rows (C1).
 */
function claimsGate(event: { kind: string; payload: Record<string, unknown> }, ctx: z.RefinementCtx): void {
  if (event.kind !== 'run.succeeded' || !('claims' in event.payload)) return;
  const verdict = completionVerdict(event.payload.claims);
  if (verdict.outcome === 'allowed') return;
  ctx.addIssue({
    code: 'custom',
    path: ['payload', 'claims'],
    message:
      verdict.reason === 'claims_unverified'
        ? `claims gate: write-backed claim(s) still self-assessed: ${verdict.blockingClaimIds.join(', ')}`
        : `claims gate: invalid claims block: ${verdict.issues.join('; ')}`,
  });
}

/**
 * What a caller may hand the store. `seq` and `recordedAt` are absent because
 * the store assigns them; supplying a `seq` is rejected rather than honoured,
 * so two writers cannot argue about ordering. A kind still waiting for its
 * writer release (LEDGER_EVENT_KINDS_NOT_YET_WRITTEN) is refused too.
 */
export const LedgerAppendInputSchema = THIS_RELEASE.append;

export type LedgerAppendInput = z.infer<typeof LedgerAppendInputSchema>;
