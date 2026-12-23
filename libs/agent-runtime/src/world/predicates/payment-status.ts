import { randomUUID } from 'node:crypto';
import type { ConnectorReader } from '../../connectors/contract.js';
import { RAZORPAY_EVENT_STATUS, RAZORPAY_PAYMENT_DOOR } from '../../connectors/contracts/razorpay.js';
import { freshness, inWorkspace, sqlAgeMs, sqlIsoUtc } from '../read.js';
import type { PredicateDefinition, RefreshOutcome } from '../registry.js';
import { MAX_REFRESH_MS, type EntityRef, type FactRead, type FactVerification } from '../types.js';

/**
 * `payment.status` (GAP 4 WS-2a): what Razorpay says about one payment, read
 * from `connector_payment_events` (migration 250), whose only writer is the
 * connector's signed webhook door (webhooks/connector-payments.routes.ts).
 *
 * The door records what Scarloop could establish by reading the payment back,
 * so the row's `status` decides how sure we are, and its `event_type` decides
 * the value (through the door's own event map, so the two cannot drift):
 *
 *   received       -> reported   a webhook claimed it; nobody read it back
 *   confirmed      -> verified   fetch_payment showed the claimed status, amount, currency
 *   not_confirmed  -> disputed   fetch_payment showed something else
 *   unknown        -> unknown / read_failed
 *   anything else  -> unknown / unmapped   (fail closed: never verified)
 *
 * `ignored` rows are events the door does not handle; they carry no payment
 * fact and are not read.
 *
 * v1 reads only connections shared with the whole workspace
 * (principal_user_id IS NULL, GAP 4 D7): a fact read with one member's sign-in
 * must not decide for, or be shown to, another member.
 *
 * Time: the table keeps no provider time, so the observation is Scarloop's own
 * record of it: `settled_at` (the read-back) when there was one, else
 * `received_at` (the webhook). Both are written by the database clock.
 */
export const PAYMENT_STATUS = 'payment.status';

const STATUS_VERIFICATION: Readonly<Record<string, FactVerification | 'read_failed'>> = {
  received: 'reported',
  confirmed: 'verified',
  not_confirmed: 'disputed',
  unknown: 'read_failed',
};

export interface PaymentEventRow {
  id: string;
  status: string;
  event_type: string;
  observed_at: string;
  recorded_at: string;
  age_ms: string | number;
}

const own = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;

/** One row to one fact. Exported for the map's own spec; the reader is the only production caller. */
export function paymentStatusFromRow(def: Pick<PredicateDefinition, 'predicate' | 'writer' | 'boundMs'>, entity: EntityRef, row: PaymentEventRow): FactRead {
  const verification = own(STATUS_VERIFICATION, row.status);
  if (verification === 'read_failed') return { entity, predicate: def.predicate, verification: 'unknown', reason: 'read_failed' };
  const value = own(RAZORPAY_EVENT_STATUS, row.event_type);
  if (!verification || !value) return { entity, predicate: def.predicate, verification: 'unknown', reason: 'unmapped' };
  const ageMs = Number(row.age_ms);
  return {
    entity,
    predicate: def.predicate,
    value,
    verification,
    observedAt: row.observed_at,
    recordedAt: row.recorded_at,
    revision: row.id,
    writer: def.writer,
    ageMs,
    boundMs: def.boundMs,
    fresh: freshness(ageMs, def.boundMs),
  };
}

const OBSERVED = 'COALESCE(e.settled_at, e.received_at)';

/** Exported so a spec can check the plan of the exact query. */
export const READ_SQL = `
  SELECT e.id::text AS id, e.status, e.event_type,
         ${sqlIsoUtc(OBSERVED)} AS observed_at,
         ${sqlIsoUtc('e.received_at')} AS recorded_at,
         ${sqlAgeMs(OBSERVED)} AS age_ms
    FROM connector_payment_events e
    JOIN integrations i
      ON i.id = e.integration_id
     AND i.workspace_id = e.workspace_id
     AND i.principal_user_id IS NULL
   WHERE e.connector_id = 'razorpay'
     AND e.payment_id = $1
     AND e.status <> 'ignored'
   ORDER BY ${OBSERVED} DESC, e.received_at DESC, e.id DESC
   LIMIT 1`;

/** The latest claim for a payment, on a shared connection: what a refresh re-confirms. */
const CLAIM_SQL = `
  SELECT e.integration_id::text AS integration_id, e.event_type, e.amount::text AS amount, e.currency,
         e.payment_link_id, e.reference_id
    FROM connector_payment_events e
    JOIN integrations i
      ON i.id = e.integration_id
     AND i.workspace_id = e.workspace_id
     AND i.principal_user_id IS NULL
   WHERE e.connector_id = 'razorpay'
     AND e.payment_id = $1
     AND e.status <> 'ignored'
   ORDER BY ${OBSERVED} DESC, e.received_at DESC, e.id DESC
   LIMIT 1`;

/** The read-back, appended as its own row: history is never overwritten. */
const RECORD_SQL = `
  INSERT INTO connector_payment_events
    (workspace_id, integration_id, connector_id, event_id, event_type, status, payment_id, payment_link_id,
     reference_id, amount, currency, detail, settled_at)
  VALUES (NULLIF(current_setting('app.workspace_id', true), '')::uuid, $1::uuid, 'razorpay', $2, $3, $4, $5, $6,
          $7, $8::bigint, $9, $10, now())
  RETURNING id::text AS id`;

interface ClaimRow {
  integration_id: string;
  event_type: string;
  amount: string | null;
  currency: string | null;
  payment_link_id: string | null;
  reference_id: string | null;
}

export interface PaymentRefreshOptions {
  /** A reader over the given workspace-shared connection (the composition root opens the MCP session). */
  readerFor(input: { workspaceId: string; integrationId: string }): Promise<ConnectorReader>;
  /** Defaults to MAX_REFRESH_MS (5 s). */
  timeoutMs?: number;
}

/**
 * Read the payment from Razorpay once and record the answer, as the connector (the predicate's only writer). It
 * re-confirms the latest claim with the door's own `confirm` (status, amount and currency must all match), on the
 * connection that claim arrived on, and appends the read-back: `confirmed` or `not_confirmed`. A failed or late read
 * writes nothing.
 */
async function refreshPayment(
  options: PaymentRefreshOptions,
  input: { db: Parameters<NonNullable<PredicateDefinition['refresh']>>[0]['db']; workspaceId: string; entity: EntityRef; signal: AbortSignal },
): Promise<RefreshOutcome> {
  const claim = await inWorkspace(input.db, input.workspaceId, async (c) => (await c.query<ClaimRow>(CLAIM_SQL, [input.entity.id])).rows[0]);
  const expectedStatus = claim ? own(RAZORPAY_EVENT_STATUS, claim.event_type) : undefined;
  if (!claim || !expectedStatus || claim.amount === null || !claim.currency) return { kind: 'skipped' };
  const facts = {
    eventType: claim.event_type,
    paymentId: input.entity.id,
    paymentLinkId: claim.payment_link_id,
    referenceId: claim.reference_id,
    amount: Number(claim.amount),
    currency: claim.currency,
    expectedStatus,
  };
  const read = await options.readerFor({ workspaceId: input.workspaceId, integrationId: claim.integration_id });
  const outcome = await RAZORPAY_PAYMENT_DOOR.confirm(facts, read);
  // The decision stopped waiting: what Razorpay said now decides nothing, so it is not recorded.
  if (input.signal.aborted || outcome.status === 'unknown') return { kind: 'failed' };
  const status = outcome.status === 'confirmed' ? 'confirmed' : 'not_confirmed';
  const detail = (outcome.status === 'confirmed' ? outcome.proof : outcome.reason).slice(0, 500);
  const id = await inWorkspace(input.db, input.workspaceId, async (c) => (await c.query<{ id: string }>(RECORD_SQL, [
    claim.integration_id, `scarloop-refresh:${randomUUID()}`, claim.event_type, status, input.entity.id,
    claim.payment_link_id, claim.reference_id, claim.amount, claim.currency, detail,
  ])).rows[0]?.id, { write: true });
  return id ? { kind: 'recorded', revision: id } : { kind: 'failed' };
}

/**
 * The definition. `boundMs` defaults to 0: a stored payment row never decides
 * on its own; with `refresh`, the decision reads Razorpay again (WS-4a). Tests
 * pass a bound to exercise freshness.
 */
export function paymentStatusPredicate(options: { boundMs?: number | null; refresh?: PaymentRefreshOptions } = {}): PredicateDefinition {
  const def: PredicateDefinition = {
    predicate: PAYMENT_STATUS,
    entityKind: 'payment',
    writer: 'connector:razorpay',
    boundMs: options.boundMs === undefined ? 0 : options.boundMs,
    pii: false,
    async read(client, entity) {
      const { rows } = await client.query<PaymentEventRow>(READ_SQL, [entity.id]);
      const row = rows[0];
      if (!row) return { entity, predicate: PAYMENT_STATUS, verification: 'unknown', reason: 'absent' };
      return paymentStatusFromRow(def, entity, row);
    },
    ...(options.refresh
      ? {
          refresh: (input) => refreshPayment(options.refresh!, input),
          refreshTimeoutMs: Math.min(options.refresh.timeoutMs ?? MAX_REFRESH_MS, MAX_REFRESH_MS),
        }
      : {}),
  };
  return def;
}
