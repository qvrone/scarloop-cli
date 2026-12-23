import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { NORMALISERS, defineConnectorContract, type ReadBackCheck } from '../contract.js';
import { isNotFound, type DryRunSpec } from '../dry-run.js';

/**
 * Cashfree contract (KW-UPI, attempt 1). Three writes, each read back.
 *
 * The merchant's OWN Cashfree account, connected by the owner through the
 * hosted server `https://mcp.cashfree.com/mcp` (OAuth through the merchant
 * dashboard). Not offered: cancel_payment_link, simulate_payment,
 * fetch_simulation, dispute actions, transfers, payouts, cashgrams, KYC and
 * settlements (no read-back verified, or money moves out).
 *
 * PROVENANCE (not live-verified). The hosted server's `tools/list` has NOT been recorded. Names come from the
 * vendor's hosted docs table (snake_case). Request and response shapes come from the vendor's open-source server
 * `cashfree/cashfree-mcp`, file `src/openapi/openapi-PG.json`, the operations whose `x-mcp.enabled` is true (read
 * 2026-10-28). If the hosted server differs, every read-back fails closed (`unknown`), never `confirmed`.
 *
 * Amounts are RUPEES (Cashfree's unit), not paise.
 */

export const CASHFREE_PROVENANCE = Object.freeze({
  verifiedAgainstLiveList: false,
  docUrl: 'https://github.com/cashfree/cashfree-mcp',
  readOn: '2026-10-28',
});

/** Owner defaults (rupees). Editable later as a new version of each rule table; not live config. */
export const CASHFREE_MIN_RUPEES = 1;
export const CASHFREE_MAX_LINK_RUPEES = 5000;
export const CASHFREE_MAX_ORDER_RUPEES = 5000;
export const CASHFREE_MAX_REFUND_RUPEES = 5000;

const GOVERNED_LINKS = '"cashfree_payment_links"';
const GOVERNED_ORDERS = '"cashfree_orders"';
const GOVERNED_REFUNDS = '"cashfree_refunds"';

const LINK = z.object({
  link_id: z.string(),
  link_status: z.string(),
  link_amount: z.number(),
  link_currency: z.string(),
  link_purpose: z.string(),
  customer_details: z.object({
    customer_phone: z.string(),
    customer_email: z.string().optional(),
    customer_name: z.string().optional(),
  }),
});

const ORDER = z.object({
  order_id: z.string(),
  order_status: z.string(),
  order_amount: z.number(),
  order_currency: z.string(),
  customer_details: z.object({
    customer_phone: z.string(),
    customer_email: z.string().optional(),
    customer_name: z.string().optional(),
  }),
});

const REFUND = z.object({
  order_id: z.string(),
  refund_id: z.string(),
  refund_amount: z.number(),
  refund_currency: z.string(),
  refund_status: z.string(),
});

/** create_payment_link: `POST /links`, read back with `fetch_payment_link_details`. */
const LINK_CHECK: ReadBackCheck = {
  created: { id: 'link_id', pattern: /^[A-Za-z0-9_-]{1,64}$/ },
  read: {
    tool: 'fetch_payment_link_details',
    mode: 'per-record',
    args: ([id]) => ({ link_id: id }),
    idPath: 'link_id',
    schema: LINK,
  },
  fields: [
    { name: 'link_id', arg: 'link_id', read: 'link_id', as: 'exact' },
    { name: 'link_amount', arg: 'link_amount', read: 'link_amount', as: 'number' },
    { name: 'link_currency', arg: 'link_currency', read: 'link_currency', as: 'exact' },
    { name: 'link_purpose', arg: 'link_purpose', read: 'link_purpose', as: 'trim' },
    { name: 'customer_phone', arg: 'customer_details.customer_phone', read: 'customer_details.customer_phone', as: 'e164' },
    { name: 'customer_email', arg: 'customer_details.customer_email', read: 'customer_details.customer_email', as: 'lower-trim', askedAbsent: 'absent' },
    { name: 'customer_name', arg: 'customer_details.customer_name', read: 'customer_details.customer_name', as: 'trim', askedAbsent: 'absent' },
  ],
  // Unverified enum (the spec gives link_status as a plain string): a fresh link read as anything else is unknown.
  expect: [{ path: 'link_status', oneOf: ['ACTIVE'] }],
};

/** create_order: `POST /orders`, read back with `get_order`. */
const ORDER_CHECK: ReadBackCheck = {
  created: { id: 'order_id', pattern: /^[A-Za-z0-9_-]{1,64}$/ },
  read: {
    tool: 'get_order',
    mode: 'per-record',
    args: ([id]) => ({ order_id: id }),
    idPath: 'order_id',
    schema: ORDER,
  },
  fields: [
    { name: 'order_id', arg: 'order_id', read: 'order_id', as: 'exact' },
    { name: 'order_amount', arg: 'order_amount', read: 'order_amount', as: 'number' },
    { name: 'order_currency', arg: 'order_currency', read: 'order_currency', as: 'exact' },
    { name: 'customer_phone', arg: 'customer_details.customer_phone', read: 'customer_details.customer_phone', as: 'e164' },
    { name: 'customer_email', arg: 'customer_details.customer_email', read: 'customer_details.customer_email', as: 'lower-trim', askedAbsent: 'absent' },
    { name: 'customer_name', arg: 'customer_details.customer_name', read: 'customer_details.customer_name', as: 'trim', askedAbsent: 'absent' },
  ],
  expect: [{ path: 'order_status', oneOf: ['ACTIVE'] }],
};

/**
 * create_refund: `POST /orders/{order_id}/refunds`, read back with `get_refund`.
 * `order_id` is the path argument; the read addresses the refund through it.
 * SUCCESS and PENDING are the statuses the provider's own read may confirm.
 * CANCELLED and ONHOLD are documented server values and read as unknown.
 */
const REFUND_CHECK: ReadBackCheck = {
  created: { id: 'refund_id', pattern: /^[A-Za-z0-9_-]{1,64}$/ },
  read: {
    tool: 'get_refund',
    mode: 'per-record',
    args: ([id], asked) => ({ order_id: asked.order_id, refund_id: id }),
    idPath: 'refund_id',
    schema: REFUND,
  },
  fields: [
    { name: 'order_id', arg: 'order_id', read: 'order_id', as: 'exact' },
    { name: 'refund_id', arg: 'refund_id', read: 'refund_id', as: 'exact' },
    { name: 'refund_amount', arg: 'refund_amount', read: 'refund_amount', as: 'number' },
  ],
  expect: [{ path: 'refund_status', oneOf: ['SUCCESS', 'PENDING'] }],
};

type CashfreeRow = { id: string; col: 'i2' | 'i3' | 'i4' | 'i5'; cell: string; code: string; message: string };

/**
 * The rule table builder, shared by the three writes. Columns: i2 currency,
 * i3 amount (rupees), i4 the caller's reference, i5 one more argument (a
 * purpose, or the order a refund belongs to). Each row matches the fact
 * `governedBy`, so a workspace without the table denies nothing else.
 */
function cashfreeRules(name: string, governed: string, args: { currency?: string; amount: string; ref: string; extra?: string }, rows: CashfreeRow[]) {
  const deny = (r: CashfreeRow) => ({
    _id: r.id, i1: governed, i2: '', i3: '', i4: '', i5: '', [r.col]: r.cell,
    o1: 'false', o2: `"${r.code}"`, o3: `"${r.message} (rule ${r.id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name,
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Currency', field: args.currency ?? 'args.currency' },
      { id: 'i3', name: 'Amount (rupees)', field: args.amount },
      { id: 'i4', name: 'Reference', field: args.ref },
      { id: 'i5', name: 'Second argument', field: args.extra ?? 'args.extra' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      ...rows.map(deny),
      { _id: `${name}_OK`, i1: governed, i2: '', i3: '', i4: '', i5: '', o1: 'true', o2: '""', o3: '"Within the Cashfree rules."' },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', i5: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name, jdm };
}

const BLANK = '$ == null or len(trim($)) == 0';

export const CASHFREE_LINK_RULES = cashfreeRules('cashfree_payment_links', GOVERNED_LINKS,
  { currency: 'args.link_currency', amount: 'args.link_amount', ref: 'args.link_id', extra: 'args.link_purpose' }, [
    { id: 'CF-1', col: 'i2', cell: '$ != "INR"', code: 'CASHFREE_CURRENCY', message: 'Payment links must be in INR' },
    { id: 'CF-2', col: 'i3', cell: `> ${CASHFREE_MAX_LINK_RUPEES}`, code: 'CASHFREE_AMOUNT_OVER_LIMIT', message: `A payment link is capped at Rs ${CASHFREE_MAX_LINK_RUPEES}` },
    { id: 'CF-3', col: 'i3', cell: `< ${CASHFREE_MIN_RUPEES}`, code: 'CASHFREE_AMOUNT_TOO_SMALL', message: `A payment link must be at least Rs ${CASHFREE_MIN_RUPEES}` },
    { id: 'CF-4', col: 'i5', cell: BLANK, code: 'CASHFREE_PURPOSE_REQUIRED', message: 'A payment link needs a purpose' },
    { id: 'CF-5', col: 'i4', cell: BLANK, code: 'CASHFREE_REFERENCE_REQUIRED', message: 'A payment link needs a link id' },
  ]);

export const CASHFREE_ORDER_RULES = cashfreeRules('cashfree_orders', GOVERNED_ORDERS,
  { currency: 'args.order_currency', amount: 'args.order_amount', ref: 'args.order_id' }, [
    { id: 'CFO-1', col: 'i2', cell: '$ != "INR"', code: 'CASHFREE_CURRENCY', message: 'Orders must be in INR' },
    { id: 'CFO-2', col: 'i3', cell: `> ${CASHFREE_MAX_ORDER_RUPEES}`, code: 'CASHFREE_AMOUNT_OVER_LIMIT', message: `An order is capped at Rs ${CASHFREE_MAX_ORDER_RUPEES}` },
    { id: 'CFO-3', col: 'i3', cell: `< ${CASHFREE_MIN_RUPEES}`, code: 'CASHFREE_AMOUNT_TOO_SMALL', message: `An order must be at least Rs ${CASHFREE_MIN_RUPEES}` },
    { id: 'CFO-4', col: 'i4', cell: BLANK, code: 'CASHFREE_REFERENCE_REQUIRED', message: 'An order needs an order id' },
  ]);

export const CASHFREE_REFUND_RULES = cashfreeRules('cashfree_refunds', GOVERNED_REFUNDS,
  { amount: 'args.refund_amount', ref: 'args.refund_id', extra: 'args.order_id' }, [
    { id: 'CFR-1', col: 'i3', cell: `> ${CASHFREE_MAX_REFUND_RUPEES}`, code: 'CASHFREE_REFUND_OVER_LIMIT', message: `A refund is capped at Rs ${CASHFREE_MAX_REFUND_RUPEES}` },
    { id: 'CFR-2', col: 'i3', cell: `< ${CASHFREE_MIN_RUPEES}`, code: 'CASHFREE_AMOUNT_TOO_SMALL', message: `A refund must be at least Rs ${CASHFREE_MIN_RUPEES}` },
    { id: 'CFR-3', col: 'i4', cell: BLANK, code: 'CASHFREE_REFERENCE_REQUIRED', message: 'A refund needs a refund id' },
    { id: 'CFR-4', col: 'i5', cell: BLANK, code: 'CASHFREE_ORDER_REQUIRED', message: 'A refund needs the order it refunds' },
  ]);

/**
 * DM-6 dry run for create_refund (money-moving). The real target is the order, read with get_order.
 * The plan refuses unless the order is read back as the same order, its status is PAID (unverified
 * enum: the spec gives order_status as a plain string, so any other value refuses), and the refund does
 * not exceed the order amount. Refunds already made against the order are NOT visible in the documented
 * ORDER schema, so this check is necessary, not sufficient (named as a miss).
 */
export const CASHFREE_REFUND_DRY_RUN: DryRunSpec = {
  read: 'get_order',
  readArgs: (args) => (typeof args.order_id === 'string' && args.order_id.trim() !== '' ? { order_id: args.order_id } : null),
  schema: ORDER,
  predict: (args, current) => {
    if (current === null) return { ok: false, reason: 'the order does not exist' };
    const order = current as z.infer<typeof ORDER>;
    if (order.order_id !== args.order_id) return { ok: false, reason: 'the read names another order' };
    if (order.order_status !== 'PAID') return { ok: false, reason: `the order is ${order.order_status}, not PAID` };
    const amount = Number(args.refund_amount);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'the refund amount is not a positive number' };
    if (amount > order.order_amount) return { ok: false, reason: 'the refund is above the order amount' };
    return {
      ok: true,
      predicted: { order_id: order.order_id, refund_id: args.refund_id, refund_amount: amount, refund_status: 'PENDING' },
    };
  },
};

/** The phone the write names; a create with no phone is refused, never planned blank. */
const phoneArg = (args: Record<string, unknown>): string | null => {
  const phone = (args.customer_details as { customer_phone?: unknown } | undefined)?.customer_phone;
  return typeof phone === 'string' && phone.trim() !== '' ? phone : null;
};

/**
 * DM-6 dry run for create_order (money-moving). The target is the order id: a plan reads it with get_order and
 * refuses if an order already exists under it. A "not found" read is the ABSENT state (see isNotFound). The
 * predicted state is the order the write would leave, ACTIVE. Unverified enum: the spec gives order_status as a string.
 */
export const CASHFREE_ORDER_DRY_RUN: DryRunSpec = {
  read: 'get_order',
  readArgs: (args) => (typeof args.order_id === 'string' && args.order_id.trim() !== '' ? { order_id: args.order_id } : null),
  absentWhen: isNotFound,
  schema: ORDER,
  predict: (args, current) => {
    if (current !== null) return { ok: false, reason: 'an order already exists under this order id' };
    const amount = Number(args.order_amount);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'the order amount is not a positive number' };
    const phone = phoneArg(args);
    if (phone === null) return { ok: false, reason: 'the order names no customer phone' };
    return {
      ok: true,
      predicted: { order_id: args.order_id, order_amount: amount, order_currency: args.order_currency, customer_phone: phone, order_status: 'ACTIVE' },
    };
  },
};

/** DM-6 dry run for create_payment_link (money-moving): as the order, read with fetch_payment_link_details. */
export const CASHFREE_LINK_DRY_RUN: DryRunSpec = {
  read: 'fetch_payment_link_details',
  readArgs: (args) => (typeof args.link_id === 'string' && args.link_id.trim() !== '' ? { link_id: args.link_id } : null),
  absentWhen: isNotFound,
  schema: LINK,
  predict: (args, current) => {
    if (current !== null) return { ok: false, reason: 'a payment link already exists under this link id' };
    const amount = Number(args.link_amount);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'the link amount is not a positive number' };
    const phone = phoneArg(args);
    if (phone === null) return { ok: false, reason: 'the link names no customer phone' };
    return {
      ok: true,
      predicted: { link_id: args.link_id, link_amount: amount, link_currency: args.link_currency, link_purpose: args.link_purpose, customer_phone: phone, link_status: 'ACTIVE' },
    };
  },
};

export const CASHFREE_CONTRACT = defineConnectorContract({
  connectorId: 'cashfree',
  provenance: CASHFREE_PROVENANCE,
  defaultRules: [CASHFREE_LINK_RULES, CASHFREE_ORDER_RULES, CASHFREE_REFUND_RULES],
  tools: {
    fetch_payment_link_details: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_order: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_refund: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    create_payment_link: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'cashfree_payment_links',
      idempotencyArg: 'link_id',
      check: LINK_CHECK,
      dryRun: CASHFREE_LINK_DRY_RUN,
      readBack: [
        'link_id',
        'link_amount',
        'link_currency',
        'link_purpose',
        'customer_details.customer_phone',
        'customer_details.customer_email',
        'customer_details.customer_name',
      ],
    },
    create_order: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'cashfree_orders',
      idempotencyArg: 'order_id',
      check: ORDER_CHECK,
      dryRun: CASHFREE_ORDER_DRY_RUN,
      readBack: [
        'order_id',
        'order_amount',
        'order_currency',
        'customer_details.customer_phone',
        'customer_details.customer_email',
        'customer_details.customer_name',
      ],
    },
    create_refund: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'cashfree_refunds',
      idempotencyArg: 'refund_id',
      check: REFUND_CHECK,
      readBack: ['order_id', 'refund_id', 'refund_amount'],
      argRoles: { order_id: 'ref', refund_amount: 'amount' },
      dryRun: CASHFREE_REFUND_DRY_RUN,
    },
  },
});
