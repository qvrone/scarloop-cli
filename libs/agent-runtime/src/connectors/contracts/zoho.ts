import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type MaterialField, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Zoho CRM / Books contract.
 *
 * The tool list is the owner's own Zoho MCP server, recorded live
 * (`zoho.tools.fixture.json`, 2026-10-26). The owner's server enables nine
 * tools; Scarloop offers eight. `ZohoCRM_getLeadsRecord` (singular) stays
 * enabled on the owner's server and is not offered: leads are read back with
 * the plural list read, and MAX_CONTRACT_TOOLS is eight.
 *
 * Writes: create and update a lead (confirmed by a matching list read);
 * create an invoice, send a payment reminder, generate a payment link. The
 * last three are UNCONFIRMABLE: Zoho's enabled tools return no line items,
 * no reminder state and no link that a read could compare, so each of them
 * declares its top-level argument unverifiable and reads `unknown` every
 * time, and a person checks Zoho. Nothing here is reported done on a
 * status code alone.
 *
 * Every write is terminal: no delete, void, cancel or write-off tool is
 * enabled. A payment reminder is an email to a customer: high risk, the
 * owner is asked every time.
 */

/** Zoho record ids are numeric strings (int64 in the schema). */
const ZOHO_ID = /^\d{1,25}$/;

/** At most one lead per call, creating or updating (rules ZOHO-LEAD-1, ZOHO-LEAD-3). */
export const ZOHO_MAX_LEADS_PER_CALL = 1;

/** The lead fields a call may set and the list read compares. */
const LEAD_FIELDS = ['Last_Name', 'First_Name', 'Company', 'Email', 'Phone'] as const;

/** Zoho returns null for a blank field, so only the fields asked are requested; the rest are absent (the read holds nothing). */
const LEAD_ROW = z.object({
  id: z.string(),
  Last_Name: z.string().optional(),
  First_Name: z.string().optional(),
  Company: z.string().optional(),
  Email: z.string().optional(),
  Phone: z.string().optional(),
});

/** getLeadsRecords with the ids asked and only the fields asked: one list read for every id. */
const leadListRead = (ids: string[], args: Record<string, unknown>) => {
  const items = Array.isArray((args.body as { data?: unknown } | undefined)?.data) ? ((args.body as { data: Record<string, unknown>[] }).data) : [];
  const fields = LEAD_FIELDS.filter((f) => items.some((i) => i[f] !== undefined));
  return { query_params: { ids: ids.join(','), fields: fields.join(',') } };
};

const LEAD_LIST_READ = {
  tool: 'ZohoCRM_getLeadsRecords',
  mode: 'one-list' as const,
  list: 'data',
  idPath: 'id',
  schema: z.object({ data: z.array(LEAD_ROW) }),
};

/** A lead field read back from the same record, judged as text (trim; the email case-blind). */
const leadField = (name: (typeof LEAD_FIELDS)[number]): MaterialField => ({
  name,
  arg: `body.data[].${name}`,
  read: name,
  as: name === 'Email' ? 'lower-trim' : 'trim',
  askedAbsent: 'absent',
});

/** The shared lead result: the id is `data[].details.id`, the list `data`, the asked items `body.data`. */
const LEAD_CREATED = { list: 'data', id: 'details.id', pattern: ZOHO_ID, items: 'body.data' };

const LEAD_CREATE_CHECK: ReadBackCheck = {
  created: LEAD_CREATED,
  read: {
    ...LEAD_LIST_READ,
    args: (ids, a) => leadListRead(ids, a),
  },
  fields: LEAD_FIELDS.map(leadField),
};

/** update: the same list read, and the record the path names must be the one read back. */
const LEAD_UPDATE_CHECK: ReadBackCheck = {
  created: LEAD_CREATED,
  read: {
    ...LEAD_LIST_READ,
    args: (ids, a) => leadListRead(ids, a),
  },
  fields: [{ name: 'record', arg: 'path_variables.recordId', read: 'id', as: 'exact' }, ...LEAD_FIELDS.map(leadField)],
};

/** The invoice read: one get_invoice for the id, scoped by the organization. */
const INVOICE_ROW = z.object({ invoice: z.object({ invoice_id: z.string() }) });

const invoiceRead = (idArg: (a: Record<string, unknown>) => string) => ({
  tool: 'ZohoBooks_get_invoice',
  mode: 'per-record' as const,
  args: (ids: string[], a: Record<string, unknown>) => ({
    path_variables: { invoice_id: ids[0] ?? idArg(a) },
    query_params: { organization_id: (a.query_params as { organization_id?: string } | undefined)?.organization_id },
  }),
  idPath: 'invoice.invoice_id',
  schema: INVOICE_ROW,
});

const ORGANIZATION = {
  name: 'organization',
  arg: 'query_params.organization_id',
  boundInRead: 'get_invoice is called with this organization_id, so the invoice read back is the one in that organization',
};

/** create_invoice: the whole body is unverifiable (line items are objects no read can compare); the organization is bound in the read. */
const INVOICE_CREATE_CHECK: ReadBackCheck = {
  created: { id: 'invoice.invoice_id', pattern: ZOHO_ID },
  read: invoiceRead((a) => String((a as { path_variables?: { invoice_id?: string } }).path_variables?.invoice_id ?? '')),
  fields: [
    {
      name: 'invoice',
      arg: 'body',
      unverifiable:
        'Zoho returns the line items as objects, which no read-back can compare: the invoice cannot be confirmed (a person checks it in Zoho)',
    },
    ORGANIZATION,
  ],
};

/** The reminder: the body (recipients, subject, text) is unverifiable; Zoho exposes no reminder or last-sent state on an invoice. */
const REMINDER_CHECK: ReadBackCheck = {
  created: { id: 'invoice_id', pattern: ZOHO_ID },
  read: invoiceRead((a) => String((a as { path_variables?: { invoice_id?: string } }).path_variables?.invoice_id ?? '')),
  fields: [
    {
      name: 'reminder',
      arg: 'body',
      unverifiable:
        'Zoho exposes no reminder or last-sent state on an invoice, so a sent reminder cannot be read back: reads unknown',
    },
    { name: 'invoice', arg: 'path_variables.invoice_id', read: 'invoice.invoice_id', as: 'exact' },
    ORGANIZATION,
  ],
};

/** The payment link: the whole query is unverifiable; no get tool for a link is enabled and the invoice read holds none. */
const PAYMENT_LINK_CHECK: ReadBackCheck = {
  created: { id: 'invoice_id', pattern: ZOHO_ID },
  read: invoiceRead((a) => String((a as { query_params?: { transaction_id?: string } }).query_params?.transaction_id ?? '')),
  fields: [
    {
      name: 'payment link',
      arg: 'query_params',
      unverifiable:
        'no get tool for a payment link is enabled, and the invoice read holds no link: the link cannot be confirmed (reads unknown)',
    },
  ],
};

const EMPTY = '$ == null or len(trim($)) == 0';

type Cell = string;
type Deny = [string, Partial<Record<Cell, string>>, string, string];

/** One rule table per governed write. Rows match the fact `governedBy`; the governing table is the write's own. */
function zohoRules(name: string, inputs: { id: Cell; name: string; field: string }[], denies: Deny[]) {
  const blank = Object.fromEntries(inputs.map((i) => [i.id, ''])) as Record<Cell, string>;
  const jdm = buildDecisionTableJdm({
    name,
    inputs: [{ id: 'i1', name: 'Governed by', field: 'governedBy' }, ...inputs],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      ...denies.map(([id, cells, code, message]) => ({
        _id: id, i1: `"${name}"`, ...blank, ...cells, o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
      })),
      { _id: `${name}-OK`, i1: `"${name}"`, ...blank, o1: 'true', o2: '""', o3: `"Within the Zoho rules (${denies.map((d) => d[0]).join(', ')})."` },
      { _id: 'not_governed', i1: '', ...blank, o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name, jdm };
}

const ONE_LEAD: Deny = ['ZOHO-LEAD-1', { i2: '$ == null or len($) != 1' }, 'ZOHO_ONE_LEAD_PER_CALL', 'A call creates exactly one lead'];

export function zohoLeadCreateRules() {
  return zohoRules('zoho_lead_create', [
    { id: 'i2', name: 'Records', field: 'args.body.data' },
    { id: 'i3', name: 'Last name', field: 'args.body.data[0].Last_Name' },
  ], [
    ONE_LEAD,
    ['ZOHO-LEAD-2', { i3: EMPTY }, 'ZOHO_LAST_NAME_REQUIRED', 'A lead needs a last name'],
  ]);
}

export function zohoLeadUpdateRules() {
  return zohoRules('zoho_lead_update', [
    { id: 'i2', name: 'Records', field: 'args.body.data' },
    { id: 'i3', name: 'Record id', field: 'args.path_variables.recordId' },
    ...LEAD_FIELDS.map((f, k) => ({ id: `i${4 + k}` as Cell, name: f, field: `args.body.data[0].${f}` })),
  ], [
    ['ZOHO-LEAD-3', { i2: '$ == null or len($) != 1' }, 'ZOHO_ONE_LEAD_PER_CALL', 'An update changes exactly one lead'],
    ['ZOHO-LEAD-4', { i3: EMPTY }, 'ZOHO_RECORD_REQUIRED', 'Name the lead to update'],
    ['ZOHO-LEAD-5', Object.fromEntries(LEAD_FIELDS.map((_, k) => [`i${4 + k}`, EMPTY])), 'ZOHO_NOTHING_TO_UPDATE', 'An update sets at least one lead field'],
  ]);
}

export function zohoInvoiceRules() {
  return zohoRules('zoho_invoices', [{ id: 'i2', name: 'Body', field: 'args.body' }], [
    ['ZOHO-INV-1', { i2: '$ == null' }, 'ZOHO_INVOICE_BODY_REQUIRED', 'An invoice needs its body'],
  ]);
}

export function zohoReminderRules() {
  return zohoRules('zoho_reminders', [
    { id: 'i2', name: 'Body', field: 'args.body' },
    { id: 'i3', name: 'Invoice', field: 'args.path_variables.invoice_id' },
  ], [
    ['ZOHO-REM-1', { i2: '$ == null' }, 'ZOHO_REMINDER_BODY_REQUIRED', 'A reminder needs its body'],
    ['ZOHO-REM-2', { i3: EMPTY }, 'ZOHO_INVOICE_REQUIRED', 'A reminder names the invoice'],
  ]);
}

export function zohoPaymentLinkRules() {
  return zohoRules('zoho_payment_links', [{ id: 'i2', name: 'Invoice', field: 'args.query_params.transaction_id' }], [
    ['ZOHO-LINK-1', { i2: EMPTY }, 'ZOHO_INVOICE_REQUIRED', 'A payment link names the invoice'],
  ]);
}

export const ZOHO_LEAD_CREATE_RULES = zohoLeadCreateRules();
export const ZOHO_LEAD_UPDATE_RULES = zohoLeadUpdateRules();
export const ZOHO_INVOICE_RULES = zohoInvoiceRules();
export const ZOHO_REMINDER_RULES = zohoReminderRules();
export const ZOHO_PAYMENT_LINK_RULES = zohoPaymentLinkRules();

const LEAD_READBACK = LEAD_FIELDS.map((f) => `body.data[].${f}`);

/** Invoice states a payment link may be made for (unverified enum: any other status refuses, fail closed). */
const OPEN_INVOICE_STATUSES = ['sent', 'viewed', 'overdue', 'partially_paid', 'unpaid'];
const INVOICE_STATE = z.object({
  invoice: z.object({ invoice_id: z.string(), status: z.string(), balance: z.number() }).passthrough(),
}).passthrough();

/** The organization a write names; a plan without it reads nothing and refuses. */
const orgOf = (q: unknown): string | null => {
  const org = (q as { organization_id?: unknown } | undefined)?.organization_id;
  return typeof org === 'string' && org.trim() !== '' ? org : null;
};

/**
 * DM-6 dry run for create_invoice (money-moving). The real target is the organization's invoice list (the
 * create names no invoice id). The plan refuses unless the body has a customer and positive line totals; the
 * predicted state is the invoice the write would leave. Any change to the list since the plan refuses execute.
 */
export const ZOHO_INVOICE_DRY_RUN: DryRunSpec = {
  read: 'ZohoBooks_list_invoices',
  readArgs: (args) => {
    const org = orgOf((args.query_params as { organization_id?: unknown } | undefined));
    return org === null ? null : { query_params: { organization_id: org } };
  },
  schema: z.object({ invoices: z.array(z.object({ invoice_id: z.string() }).passthrough()) }).passthrough(),
  predict: (args) => {
    const body = (args.body ?? {}) as { customer_id?: unknown; line_items?: unknown };
    if (typeof body.customer_id !== 'string' || body.customer_id.trim() === '') return { ok: false, reason: 'the invoice names no customer' };
    if (!Array.isArray(body.line_items) || body.line_items.length === 0) return { ok: false, reason: 'the invoice has no line items' };
    let total = 0;
    for (const line of body.line_items as { rate?: unknown; quantity?: unknown }[]) {
      if (typeof line?.rate !== 'number' || typeof line?.quantity !== 'number' || !Number.isFinite(line.rate * line.quantity)) {
        return { ok: false, reason: 'a line item has no numeric rate and quantity' };
      }
      total += line.rate * line.quantity;
    }
    if (!(total > 0)) return { ok: false, reason: 'the invoice total is not positive' };
    return {
      ok: true,
      predicted: { organization_id: orgOf(args.query_params), customer_id: body.customer_id, line_count: body.line_items.length, invoice_total: Math.round(total * 100) / 100 },
    };
  },
};

/**
 * DM-6 dry run for generate_invoice_payment_link (money-moving). The real target is the invoice, read with
 * get_invoice in the named organization. The plan refuses unless the invoice is open and owes a balance.
 */
export const ZOHO_PAYMENT_LINK_DRY_RUN: DryRunSpec = {
  read: 'ZohoBooks_get_invoice',
  readArgs: (args) => {
    const q = (args.query_params ?? {}) as { transaction_id?: unknown; organization_id?: unknown };
    const org = orgOf(q);
    if (typeof q.transaction_id !== 'string' || q.transaction_id.trim() === '' || org === null) return null;
    return { path_variables: { invoice_id: q.transaction_id }, query_params: { organization_id: org } };
  },
  schema: INVOICE_STATE,
  predict: (args, current) => {
    const invoice = (current as z.infer<typeof INVOICE_STATE>).invoice;
    const q = args.query_params as { transaction_id: string; link_type: unknown; expiry_time: unknown };
    if (invoice.invoice_id !== q.transaction_id) return { ok: false, reason: 'the read names another invoice' };
    if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) return { ok: false, reason: `the invoice is ${invoice.status}, not open` };
    if (!(invoice.balance > 0)) return { ok: false, reason: 'the invoice owes no balance' };
    return {
      ok: true,
      predicted: { invoice_id: invoice.invoice_id, balance: invoice.balance, link_type: q.link_type, expiry_time: q.expiry_time },
    };
  },
};

/**
 * DM-6b dry run for createLeadsRecords (terminal). The target is the lead list: it is read in one call (refused
 * when Zoho says more records follow, a partial count is never planned), and the plan predicts how many leads
 * share the new lead's email before and after.
 */
export const ZOHO_LEAD_CREATE_DRY_RUN: DryRunSpec = {
  read: 'ZohoCRM_getLeadsRecords',
  readArgs: () => ({ query_params: { fields: LEAD_FIELDS.join(',') } }),
  schema: z.object({ data: z.array(LEAD_ROW), info: z.object({ more_records: z.boolean().optional() }).passthrough().optional() }).passthrough(),
  predict: (args, current) => {
    const cur = current as { data: { Email?: string }[]; info?: { more_records?: boolean } };
    if (cur.info?.more_records === true) return { ok: false, reason: 'the lead list has more records than one read shows; the count would be partial' };
    const row = (args.body as { data?: Record<string, unknown>[] } | undefined)?.data?.[0] ?? {};
    const email = typeof row.Email === 'string' ? row.Email.trim().toLowerCase() : '';
    if (email === '') return { ok: false, reason: 'the lead names no email to check for duplicates' };
    const same = cur.data.filter((l) => (l.Email ?? '').trim().toLowerCase() === email).length;
    return { ok: true, predicted: { email, leads_with_email_before: same, leads_with_email_after: same + 1 } };
  },
};

/**
 * DM-6b dry run for updateLeadsRecord (terminal). The target is the record the path names: it must read back, and
 * the plan predicts that record with the asked fields overwritten.
 */
export const ZOHO_LEAD_UPDATE_DRY_RUN: DryRunSpec = {
  read: 'ZohoCRM_getLeadsRecords',
  readArgs: (args) => {
    const id = (args.path_variables as { recordId?: unknown } | undefined)?.recordId;
    const row = (args.body as { data?: Record<string, unknown>[] } | undefined)?.data?.[0] ?? {};
    const fields = LEAD_FIELDS.filter((f) => row[f] !== undefined);
    if (typeof id !== 'string' || !ZOHO_ID.test(id) || fields.length === 0) return null;
    return { query_params: { ids: id, fields: fields.join(',') } };
  },
  schema: z.object({ data: z.array(LEAD_ROW) }),
  predict: (args, current) => {
    const id = String((args.path_variables as { recordId?: unknown }).recordId);
    const found = (current as { data: Record<string, unknown>[] }).data.find((l) => l.id === id);
    if (found === undefined) return { ok: false, reason: 'the record named in the path is not in the read' };
    const row = (args.body as { data: Record<string, unknown>[] }).data[0] ?? {};
    const after: Record<string, unknown> = { id };
    for (const f of LEAD_FIELDS) if (row[f] !== undefined) after[f] = row[f];
    return { ok: true, predicted: after };
  },
};

/**
 * DM-6b dry run for remind_customer_for_invoice_payment (high_risk, terminal: an email to a customer). The target is
 * the invoice: it must be open and owe a balance, and the plan predicts the reminder against that state.
 */
export const ZOHO_REMINDER_DRY_RUN: DryRunSpec = {
  read: 'ZohoBooks_get_invoice',
  readArgs: (args) => {
    const id = (args.path_variables as { invoice_id?: unknown } | undefined)?.invoice_id;
    const org = orgOf(args.query_params);
    return typeof id === 'string' && id.trim() !== '' && org !== null ? { path_variables: { invoice_id: id }, query_params: { organization_id: org } } : null;
  },
  schema: INVOICE_STATE,
  predict: (args, current) => {
    const invoice = (current as z.infer<typeof INVOICE_STATE>).invoice;
    if (invoice.invoice_id !== (args.path_variables as { invoice_id: string }).invoice_id) return { ok: false, reason: 'the read names another invoice' };
    if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) return { ok: false, reason: `the invoice is ${invoice.status}, not open` };
    if (!(invoice.balance > 0)) return { ok: false, reason: 'the invoice owes no balance' };
    return { ok: true, predicted: { invoice_id: invoice.invoice_id, status: invoice.status, balance: invoice.balance, reminder: 'sent' } };
  },
};

export const ZOHO_CONTRACT = defineConnectorContract({
  connectorId: 'zoho',
  defaultRules: [ZOHO_LEAD_CREATE_RULES, ZOHO_LEAD_UPDATE_RULES, ZOHO_INVOICE_RULES, ZOHO_REMINDER_RULES, ZOHO_PAYMENT_LINK_RULES],
  tools: {
    ZohoCRM_getLeadsRecords: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    ZohoBooks_list_invoices: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    ZohoBooks_get_invoice: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    ZohoCRM_createLeadsRecords: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'zoho_lead_create',
      noIdempotencyArg:
        'createLeadsRecords takes no caller reference in the enabled tool schema. A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person to check Zoho.',
      check: LEAD_CREATE_CHECK,
      dryRun: ZOHO_LEAD_CREATE_DRY_RUN,
      readBack: LEAD_READBACK,
      // §14: without `trigger` the org's workflows run (fixture body.trigger) and may e-mail the lead or call
      // webhooks; no read shows them, so the worst case. Narrow to deliver only if the call always sends trigger: []
      // or reads the org's workflow rules, and Email gets a recipient role.
      effect: 'publish',
      verbs: ['create'],
    },
    ZohoCRM_updateLeadsRecord: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'zoho_lead_update',
      noIdempotencyArg:
        'updateLeadsRecord targets the recordId the call names and sets the asked fields: repeating it leaves the same state. Zoho takes no other caller reference in the enabled schema.',
      check: LEAD_UPDATE_CHECK,
      dryRun: ZOHO_LEAD_UPDATE_DRY_RUN,
      readBack: [...LEAD_READBACK, 'path_variables.recordId'],
      argRoles: { 'path_variables.recordId': 'ref' },
      // §14: without `trigger` the org's workflows run (fixture body.trigger) and may e-mail the lead or call
      // webhooks; no read shows them, so the worst case. Narrow to deliver only if the call always sends trigger: []
      // or reads the org's workflow rules, and Email gets a recipient role.
      effect: 'publish',
      verbs: ['update'],
    },
    ZohoBooks_create_invoice: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'zoho_invoices',
      noIdempotencyArg:
        'create_invoice has no caller reference in the enabled schema (no client invoice id). A retry replays from the gateway store; a lost response is never confirmed and stays with a person to check Zoho.',
      check: INVOICE_CREATE_CHECK,
      dryRun: ZOHO_INVOICE_DRY_RUN,
      readBack: ['body', 'query_params.organization_id'],
    },
    ZohoBooks_remind_customer_for_invoice_payment: {
      riskClass: 'high_risk',
      reversibility: 'terminal',
      governedBy: 'zoho_reminders',
      noIdempotencyArg:
        'A reminder email cannot be repeated safely: Zoho takes no caller reference and no reminder state. A lost response is never confirmed and stays with a person.',
      check: REMINDER_CHECK,
      dryRun: ZOHO_REMINDER_DRY_RUN,
      readBack: ['body', 'path_variables.invoice_id', 'query_params.organization_id'],
      argRoles: { 'path_variables.invoice_id': 'ref' },
    },
    ZohoBooks_generate_invoice_payment_link: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'zoho_payment_links',
      noIdempotencyArg:
        'generate_invoice_payment_link takes no caller reference; each call creates a new link. A retry replays from the gateway store; a lost response is never confirmed and stays with a person.',
      check: PAYMENT_LINK_CHECK,
      dryRun: ZOHO_PAYMENT_LINK_DRY_RUN,
      readBack: ['query_params'],
    },
  },
});
