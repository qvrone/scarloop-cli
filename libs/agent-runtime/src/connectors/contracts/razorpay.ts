import { z } from 'zod';
import { createHash } from 'node:crypto';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { NORMALISERS, defineConnectorContract, resultObject, type ConnectorReader, type ReadBackCheck, type VerifyOutcome } from '../contract.js';
import type { PaymentEventDoor, PaymentEventFacts } from '../webhook.js';

/**
 * Razorpay contract.
 *
 * The business's OWN Razorpay account, connected by them: their customers pay
 * them. Scarloop's billing (modules/payments, webhooks/razorpay.routes.ts) is a
 * different account and is not reached through this connector.
 *
 * v1 allows three tools. Everything else the server lists is not offered:
 * capturing or initiating payments, OTPs, card details, tokens, payouts,
 * settlements, refunds, orders and QR codes. The remote server has no tool to
 * cancel a payment link, so v1 has none.
 *
 * `readBack` of create_payment_link: amount, currency, reference_id,
 * description, customer_name, customer_email, customer_contact, each declared
 * in `PAYMENT_LINK_CHECK` and compared by the kernel with the fetched link
 * (`customer.{name,email,contact}`; contacts in E.164). Every other
 * argument (notify_*, reminder_enable, notes, expire_by, callback_*,
 * accept_partial, first_min_partial_amount) is refused before Razorpay is
 * reached: the read-back does not compare it (KW-1).
 *
 * Tool names and parameters checked against razorpay/razorpay-mcp-server
 * (pkg/razorpay/payments.go, payment_links.go) on 2026-10-04. The link status
 * right after creation is to be confirmed in the live Test Mode run (bar R14).
 */

/**
 * A phone as the read-back compares it: the kernel's E.164 normaliser
 * (`+` or `00` and 8 to 15 digits, separators dropped). A bare number has no
 * country and is null: it never matches (KW-1, VERDICT-2 finding 3).
 */
export function phoneForCompare(v: string): string | null {
  return NORMALISERS.e164.fn(v) as string | null;
}

/**
 * The declared read-back of create_payment_link (KW-1 attempt 4): every
 * `readBack` argument against the ONE `fetch_payment_link` record, typed
 * exact. The kernel compares; recovery (`lookup`) uses the same comparison,
 * with the status left free (the link may since be paid or expired).
 */
/**
 * One payment link as `fetch_payment_link` returns it, parsed strictly before
 * any comparison (KW-1 attempt 5): a wrong type anywhere on a compared path, a
 * null, or `customer` as anything but an object reads unknown. The optional
 * parts are those a link need not have: asked, they must be present and equal;
 * not asked, they must be absent (absent equals only absent, never '').
 */
const PAYMENT_LINK = z.object({
  id: z.string(),
  amount: z.number(),
  currency: z.string(),
  reference_id: z.string(),
  status: z.string(),
  description: z.string().optional(),
  customer: z.object({ name: z.string().optional(), email: z.string().optional(), contact: z.string().optional() }).optional(),
});

const PAYMENT_LINK_CHECK: ReadBackCheck = {
  created: { id: 'id', pattern: /^plink_[A-Za-z0-9]+$/ },
  read: { tool: 'fetch_payment_link', mode: 'per-record', args: ([id]) => ({ payment_link_id: id }), idPath: 'id', schema: PAYMENT_LINK },
  fields: [
    { name: 'amount', arg: 'amount', read: 'amount', as: 'number' },
    { name: 'currency', arg: 'currency', read: 'currency', as: 'exact' },
    { name: 'reference_id', arg: 'reference_id', read: 'reference_id', as: 'exact' },
    { name: 'description', arg: 'description', read: 'description', as: 'trim', askedAbsent: 'absent' },
    { name: 'customer_name', arg: 'customer_name', read: 'customer.name', as: 'trim', askedAbsent: 'absent' },
    { name: 'customer_email', arg: 'customer_email', read: 'customer.email', as: 'lower-trim', askedAbsent: 'absent' },
    { name: 'customer_contact', arg: 'customer_contact', read: 'customer.contact', as: 'e164', askedAbsent: 'absent' },
  ],
  expect: [{ path: 'status', oneOf: ['created'] }],
  lookup: {
    tool: 'fetch_all_payment_links',
    args: (a) => ({ reference_id: a.reference_id }),
    list: 'payment_links',
    key: 'reference_id',
    nextSteps: ['id', 'amount', 'currency', 'reference_id', 'status', 'short_url'],
    schema: z.object({ payment_links: z.array(PAYMENT_LINK.extend({ short_url: z.string().optional() })) }),
  },
};

/** The read `reconcilePaymentLink` needs: reconcile-only, never in the agent's allowlist. */
export const RAZORPAY_RECONCILE_READS = Object.freeze(['fetch_all_payment_links'] as const);

/**
 * The `reference_id` for one payment-link step of one automation run. Razorpay documents it as unique per link with
 * "The maximum character limit supported is 40". The run's effect key `run:<uuid>:step:<i>` is 47+ characters and the
 * run id alone repeats across two links in one run, so the reference is `qv` + the first 128 bits (hex) of sha256 of
 * that effect key: 34 characters, letters and digits only, the same for every retry of the step and different for
 * every other step or run.
 */
export function razorpayReferenceFor(runId: string, step: number): string {
  if (typeof runId !== 'string' || runId.trim() === '') throw new Error('razorpayReferenceFor: a run id is required');
  if (!Number.isSafeInteger(step) || step < 0) throw new Error('razorpayReferenceFor: step must be a whole number from 0');
  return `qv${createHash('sha256').update(`run:${runId}:step:${step}`).digest('hex').slice(0, 32)}`;
}

/*
 * GAP 2 B1-7: a payment link whose create response was lost is found by the `reference_id` the lost call carried
 * (tier 1: a key the vendor keeps), with `fetch_all_payment_links`: a reconcile-only read, never in the agent's
 * allowlist, refused without `reference_id` by `reconcileReader`. The kernel's recovery (`checkedReconcile`) never
 * trusts the server's filter: a link counts only if its own `reference_id` is exactly ours; a list with links but
 * none of ours is `unknown`, never `absent`; only a well-formed empty answer is `absent`; the one link found must
 * match every `readBack` field by the same comparison as the read-back. What it passes on carries no customer
 * details.
 */

/**
 * The numbers the business owner sets. Defaults: Rs 5,000 per link, 3 links per customer and Rs 50,000 per workspace
 * in 24 hours. Amounts are in paise.
 */
export const RAZORPAY_LIMIT_FIELDS = {
  maxPerLinkPaise: { label: 'Most per payment link (paise)', unit: 'paise', default: 500_000, min: 100, max: 50_000_000 },
  linksPerCustomerPerDay: { label: 'Links per customer in 24 hours', unit: 'count', default: 3, min: 1, max: 1_000 },
  maxPerDayPaise: { label: 'Most in links per 24 hours (paise)', unit: 'paise', default: 5_000_000, min: 100, max: 1_000_000_000 },
} as const;

/** Razorpay's own minimum for a payment link: Rs 1. */
export const RAZORPAY_MIN_LINK_PAISE = 100;

const GOVERNED = '"razorpay_payment_links"';
const rupees = (paise: number) => `Rs ${(paise / 100).toLocaleString('en-IN')}`;

/**
 * Who a link is for: the customer's phone (last 10 digits) or e-mail
 * (lowercase). A link with neither counts in one shared bucket, so leaving
 * the customer out cannot get around the per-customer limit.
 */
export function razorpayCustomerKey(args: Record<string, unknown>): string | null {
  const phone = typeof args.customer_contact === 'string' ? args.customer_contact.replace(/\D/g, '') : '';
  if (phone.length >= 10) return `phone:${phone.slice(-10)}`;
  const email = typeof args.customer_email === 'string' ? args.customer_email.trim().toLowerCase() : '';
  if (email.includes('@')) return `email:${email}`;
  return null;
}

/**
 * The payment-link rules with the owner's numbers. Installed per workspace on
 * connect (defaults); the owner's own numbers are a new version of the same
 * table. Rows match the fact `governedBy`, set by the gate, so they apply to
 * every Razorpay account of the workspace and to nothing else. The counts are
 * facts from the tool source (`windowCountForKey`, `windowTotalWithThis`); a
 * missing count is refused (RZP-7, RZP-8), because `>= n` passes on nothing.
 *
 * Cell syntax checked against the engine (2026-10-04): `$ != "INR"` denies
 * USD, a missing currency and lowercase "inr"; `not("INR")` denies nothing.
 */
export function razorpayPaymentLinkRules(values: Readonly<Record<string, number>>) {
  const { maxPerLinkPaise, linksPerCustomerPerDay, maxPerDayPaise } = values as Record<keyof typeof RAZORPAY_LIMIT_FIELDS, number>;
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3' | 'i4' | 'i5' | 'i6', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', i4: '', i5: '', i6: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'razorpay_payment_links',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Currency', field: 'args.currency' },
      { id: 'i3', name: 'Amount (paise)', field: 'amount' },
      { id: 'i4', name: 'Reference', field: 'args.reference_id' },
      { id: 'i5', name: 'Links to this customer in 24 h', field: 'windowCountForKey' },
      { id: 'i6', name: 'Total in 24 h with this link (paise)', field: 'windowTotalWithThis' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('RZP-1', { i2: '$ != "INR"' }, 'RZP_CURRENCY', 'Payment links must be in INR'),
      deny('RZP-2', { i3: `> ${maxPerLinkPaise}` }, 'RZP_AMOUNT_OVER_LIMIT', `This payment link is above the limit of ${rupees(maxPerLinkPaise)}`),
      deny('RZP-3', { i3: `< ${RAZORPAY_MIN_LINK_PAISE}` }, 'RZP_AMOUNT_TOO_SMALL', 'A payment link must be at least Rs 1'),
      deny('RZP-4', { i4: '$ == null or len(trim($)) == 0' }, 'RZP_REFERENCE_REQUIRED', 'A payment link needs a reference to the booking or invoice it is for'),
      deny('RZP-7', { i5: '$ == null' }, 'RZP_LIMIT_FACTS_MISSING', 'The count of links to this customer could not be read'),
      deny('RZP-8', { i6: '$ == null' }, 'RZP_LIMIT_FACTS_MISSING', 'The total of links in the last 24 hours could not be read'),
      deny('RZP-5', { i5: `>= ${linksPerCustomerPerDay}` }, 'RZP_CUSTOMER_DAILY_LIMIT', `This customer already has ${linksPerCustomerPerDay} links in the last 24 hours`),
      deny('RZP-6', { i6: `> ${maxPerDayPaise}` }, 'RZP_DAILY_TOTAL_LIMIT', `This link would take the last 24 hours above ${rupees(maxPerDayPaise)}`),
      {
        _id: 'RZP-OK', i1: GOVERNED, i2: '', i3: '', i4: '', i5: '', i6: '',
        o1: 'true', o2: '""', o3: '"Within the owner\'s payment-link rules (RZP-1 to RZP-8)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', i5: '', i6: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'razorpay_payment_links', jdm: { ...jdm, settings: { ...values } } };
}

/** The default numbers' table, installed on connect. */
export const RAZORPAY_PAYMENT_LINK_RULES = razorpayPaymentLinkRules(
  Object.fromEntries(Object.entries(RAZORPAY_LIMIT_FIELDS).map(([k, f]) => [k, f.default])),
);

/**
 * The payment status each handled event claims. Exported so the world-state
 * reader (world/predicates/payment-status.ts) maps the same events the door
 * confirms, from one table: an event type added here is read there too.
 */
export const RAZORPAY_EVENT_STATUS: Readonly<Record<string, 'captured' | 'failed'>> = {
  'payment.captured': 'captured',
  'payment_link.paid': 'captured',
  'payment.failed': 'failed',
};

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/**
 * Razorpay's payment door. Webhooks are signed with HMAC-SHA256 over the raw
 * body (`X-Razorpay-Signature`) and carry a unique `X-Razorpay-Event-Id`.
 * Only the payment's ids, amount, currency, status and the link's reference
 * are kept. A payment counts only when `fetch_payment` shows the claimed
 * status with the same amount and currency.
 */
export const RAZORPAY_PAYMENT_DOOR: PaymentEventDoor = {
  signatureHeader: 'x-razorpay-signature',
  eventIdHeader: 'x-razorpay-event-id',
  parse(body: unknown): PaymentEventFacts | null {
    const event = body as { event?: unknown; payload?: { payment?: { entity?: Record<string, unknown> }; payment_link?: { entity?: Record<string, unknown> } } };
    const eventType = typeof event?.event === 'string' ? event.event : '';
    const expectedStatus = RAZORPAY_EVENT_STATUS[eventType];
    if (!expectedStatus) return null;
    const payment = event.payload?.payment?.entity ?? {};
    const link = event.payload?.payment_link?.entity ?? {};
    const paymentId = text(payment.id);
    // Restored from lane I (5982fa892), lost when the line took K's file: `Number(null)` is 0, so a missing amount
    // must be refused as not a number, never read as zero (certification Doors, G45-G48).
    const amount = payment.amount;
    const currency = text(payment.currency);
    if (!paymentId || !paymentId.startsWith('pay_') || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0 || !currency) return null;
    const linkId = text(link.id);
    return {
      eventType,
      paymentId,
      paymentLinkId: linkId && linkId.startsWith('plink_') ? linkId : null,
      referenceId: text(link.reference_id),
      amount,
      currency,
      expectedStatus,
    };
  },
  async confirm(facts: PaymentEventFacts, read: ConnectorReader): Promise<VerifyOutcome> {
    let fetched: Record<string, unknown> | null;
    try {
      fetched = resultObject(await read('fetch_payment', { payment_id: facts.paymentId }));
    } catch {
      return { status: 'unknown', reason: `could not read payment ${facts.paymentId} from Razorpay` };
    }
    if (!fetched || fetched.id !== facts.paymentId) return { status: 'unknown', reason: `payment ${facts.paymentId} did not read back` };
    const fetchedAmount = fetched.amount;
    // No usable amount is no evidence either way: never a proof, and never a final "differs".
    if (typeof fetchedAmount !== 'number' || !Number.isSafeInteger(fetchedAmount) || fetchedAmount < 0) {
      return { status: 'unknown', reason: `Razorpay returned no valid amount for payment ${facts.paymentId}` };
    }
    const differs: string[] = [];
    if (String(fetched.status ?? '') !== facts.expectedStatus) differs.push(`status ${String(fetched.status ?? 'missing')}`);
    if (fetchedAmount !== facts.amount) differs.push('amount');
    if (String(fetched.currency ?? '') !== facts.currency) differs.push('currency');
    if (differs.length > 0) {
      return { status: 'refused', reason: `Razorpay shows payment ${facts.paymentId} differently: ${differs.join(', ')}` };
    }
    return { status: 'confirmed', proof: `fetched ${facts.paymentId}: ${facts.expectedStatus}, ${facts.amount} ${facts.currency} (paise)` };
  },
};

export const RAZORPAY_CONTRACT = defineConnectorContract({
  connectorId: 'razorpay',
  defaultRules: [RAZORPAY_PAYMENT_LINK_RULES],
  paymentEvents: RAZORPAY_PAYMENT_DOOR,
  ownerLimits: { fields: RAZORPAY_LIMIT_FIELDS, rules: razorpayPaymentLinkRules },
  // Background reconcile only; never offered to the agent.
  reconcileOnlyReads: { fetch_all_payment_links: { requiredArgs: ['reference_id'] } },
  tools: {
    // What the agent is shown of each read. Drops the payer's email and phone, card, bank and VPA details, acquirer
    // data, notes and fees.
    fetch_payment: {
      riskClass: 'read',
      reversibility: 'reversible',
      trust: 'third_party',
      modelFields: [
        'id', 'entity', 'amount', 'currency', 'status', 'method', 'captured', 'amount_refunded',
        'refund_status', 'order_id', 'description', 'error_code', 'error_description', 'created_at',
      ],
    },
    fetch_payment_link: {
      riskClass: 'read',
      reversibility: 'reversible',
      trust: 'third_party',
      modelFields: [
        'id', 'amount', 'amount_paid', 'currency', 'status', 'short_url', 'reference_id', 'description',
        'expire_by', 'created_at', 'payments.payment_id', 'payments.amount', 'payments.status',
      ],
    },
    create_payment_link: {
      riskClass: 'committing_write',
      // No money moves until the customer pays, and an unpaid link can be
      // cancelled from the merchant's dashboard; it is not terminal.
      reversibility: 'compensatable',
      governedBy: 'razorpay_payment_links',
      idempotencyArg: 'reference_id',
      // Razorpay documents reference_id as unique per payment link, so a repeat under the same key is no second link.
      exactlyOnce: { kind: 'vendor_key', keyHonouredMs: 'permanent', source: 'https://razorpay.com/docs/api/payments/payment-links/create-standard/' },
      check: PAYMENT_LINK_CHECK,
      readBack: ['amount', 'currency', 'reference_id', 'description', 'customer_name', 'customer_email', 'customer_contact'],
      argRoles: { amount: 'amount', customer_email: 'recipient', customer_contact: 'recipient' },
      reconcileReads: RAZORPAY_RECONCILE_READS,
      limits: {
        windowHours: 24,
        keyOf: razorpayCustomerKey,
        totalOf: (args) => (Number.isFinite(Number(args.amount)) ? Number(args.amount) : 0),
      },
    },
  },
});

/** The kernel's recovery for a lost create_payment_link (built from `PAYMENT_LINK_CHECK.lookup`). */
export const reconcilePaymentLink = RAZORPAY_CONTRACT.tools.create_payment_link.reconcile!;
