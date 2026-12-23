import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Airtable contract.
 *
 * status: drafted 2026-10-13; reviewed 2026-10-20 (KW-1: one write, its read-back,
 * its rule table, its own reference). Registry status stays 'listed' until the
 * first live approved run confirms the shapes noted below.
 *
 * The workspace owner's OWN Airtable, connected by them. v1 offers one write,
 * `create_records_for_table`, and five reads. Everything else the hosted
 * server lists (46 tools on 2026-10-13: updating or deleting records, tables,
 * fields, bases, interfaces and pages, automations, revert_action,
 * submit_form, comments, secrets) is not offered and stays disabled.
 *
 * Drafted with the contract drafter (HX-7) from the live tools/list of the
 * owner's dev connection on 2026-10-13. Seen live: results arrive as MCP
 * structured content (`list_bases` -> `{ bases: [...] }`). NOT seen live: the
 * dev connection grants access to no base, so neither the result of
 * `create_records_for_table` nor a record read back could be observed. Both
 * are read here in Airtable's documented record shape, `{ records: [{ id,
 * fields }] }`, with fields keyed by the field ids that were written. Any
 * other shape reads back as unknown: never confirmed. Confirm both on the
 * first live approved run against a base the owner grants.
 *
 * `readBack` is the base, the table and every field value of every record. A
 * call with `typecast`, `fieldIds` or `interfaceContext` is refused before
 * Airtable is reached (KW-1, VERDICT-1 finding 1): with `typecast` the stored
 * value is Airtable's conversion, not what was asked.
 *
 * Reversibility is `terminal`: the contract offers no tool that deletes a
 * record again, so nothing in Scarloop can undo it. The owner can choose "ask
 * every time" or "off", never "automatic".
 *
 * No idempotency argument: the server takes none. A retry within one approved
 * intent replays through the gateway's idempotency store.
 */

const GOVERNED = '"airtable_records"';

/** Most records one call may create (rule AIRTABLE-4). The server itself allows 50. */
export const AIRTABLE_MAX_RECORDS_PER_CALL = 10;

/** Every field id any asked record writes: what the read-back asks Airtable to return. */
const askedFieldIds = (args: Record<string, unknown>): string[] => {
  const records = Array.isArray(args.records) ? args.records : [];
  const ids = records.flatMap((r) => (r && typeof r === 'object' && r.fields && typeof r.fields === 'object' ? Object.keys(r.fields as object) : []));
  return [...new Set(ids)];
};

/**
 * The declared read-back of create_records_for_table (KW-1 attempt 4): ONE
 * `list_records_for_table` for every created id, inside the asked base and
 * table (bound in the read: a record is found there or not at all). Every
 * record read back exactly once, no extra; every written cell compared by the
 * kernel's map rule: empty (null, '', false, []) reads back absent or empty;
 * text, number and boolean the same type and value; a list of text the same
 * set. Anything else written (an object, an attachment) can never confirm, and
 * a cell read back as an object (a select option `{ name }`) is not text.
 */
const RECORDS_CHECK: ReadBackCheck = {
  created: { list: 'records', id: 'id', pattern: /^rec[A-Za-z0-9]{14}$/, items: 'records' },
  read: {
    tool: 'list_records_for_table',
    mode: 'one-list',
    args: (recordIds, a) => ({ baseId: a.baseId, tableId: a.tableId, recordIds, fieldIds: askedFieldIds(a) }),
    list: 'records',
    idPath: 'id',
    schema: z.object({ records: z.array(z.object({ id: z.string(), fields: z.record(z.string(), z.unknown()) })) }),
  },
  fields: [
    { name: 'baseId', arg: 'baseId', boundInRead: 'the records are read by id inside this base only' },
    { name: 'tableId', arg: 'tableId', boundInRead: 'the records are read by id inside this table only' },
    { name: 'fields', arg: 'records[].fields.*', read: 'fields', as: 'map' },
  ],
};

/**
 * The record-creation rules, installed per workspace on connect. Rows match
 * the fact `governedBy`, so they apply to every Airtable account of the
 * workspace and to nothing else.
 */
export function airtableRecordRules() {
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3' | 'i4', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', i4: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'airtable_records',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Base', field: 'args.baseId' },
      { id: 'i3', name: 'Table', field: 'args.tableId' },
      { id: 'i4', name: 'Records', field: 'args.records' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('AIRTABLE-1', { i2: '$ == null or len(trim($)) == 0' }, 'AIRTABLE_BASE_REQUIRED', 'A record needs the base it is created in'),
      deny('AIRTABLE-2', { i3: '$ == null or len(trim($)) == 0' }, 'AIRTABLE_TABLE_REQUIRED', 'A record needs the table it is created in'),
      deny('AIRTABLE-3', { i4: '$ == null or len($) == 0' }, 'AIRTABLE_NO_RECORDS', 'A call must create at least one record'),
      deny('AIRTABLE-4', { i4: `len($) > ${AIRTABLE_MAX_RECORDS_PER_CALL}` }, 'AIRTABLE_TOO_MANY_RECORDS', `At most ${AIRTABLE_MAX_RECORDS_PER_CALL} records in one call`),
      {
        _id: 'AIRTABLE-OK', i1: GOVERNED, i2: '', i3: '', i4: '',
        o1: 'true', o2: '""', o3: '"Within the Airtable record rules (AIRTABLE-1 to AIRTABLE-4)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'airtable_records', jdm };
}

export const AIRTABLE_RECORD_RULES = airtableRecordRules();

/**
 * DM-6b dry run for create_records_for_table (terminal). The target is the table: its records are read and the
 * plan predicts the count before and after. Refuses a paged read (the count would be partial) and a call
 * outside AIRTABLE_MAX_RECORDS_PER_CALL.
 */
export const AIRTABLE_CREATE_DRY_RUN: DryRunSpec = {
  read: 'list_records_for_table',
  readArgs: (args) => (typeof args.baseId === 'string' && typeof args.tableId === 'string' ? { baseId: args.baseId, tableId: args.tableId } : null),
  schema: z.object({ records: z.array(z.object({ id: z.string() }).passthrough()), offset: z.string().optional() }).passthrough(),
  predict: (args, current) => {
    const cur = current as { records: unknown[]; offset?: string };
    if (cur.offset !== undefined) return { ok: false, reason: 'the table has more records than one read shows; the count would be partial' };
    const added = Array.isArray(args.records) ? args.records.length : 0;
    if (added === 0 || added > AIRTABLE_MAX_RECORDS_PER_CALL) return { ok: false, reason: 'the record count is outside the per-call limit' };
    return { ok: true, predicted: { baseId: args.baseId, tableId: args.tableId, records_before: cur.records.length, records_added: added } };
  },
};

export const AIRTABLE_CONTRACT = defineConnectorContract({
  connectorId: 'airtable',
  defaultRules: [AIRTABLE_RECORD_RULES],
  tools: {
    list_bases: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_tables_for_base: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_table_schema: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_records_for_table: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_records: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    create_records_for_table: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'airtable_records',
      noIdempotencyArg:
        'create_records_for_table takes no caller reference (none in its schema; Airtable has no idempotency key). A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person.',
      // No vendor key and no published in-flight bound, so it never runs unattended.
      exactlyOnce: { kind: 'manual', reason: 'create_records_for_table takes no vendor key and Airtable publishes no in-flight bound: a lost response cannot be settled without a person.' },
      check: RECORDS_CHECK,
      dryRun: AIRTABLE_CREATE_DRY_RUN,
      readBack: ['baseId', 'tableId', 'records[].fields.*'],
      argRoles: { baseId: 'ref', tableId: 'ref' },
      // §14: reach is the base's collaborators and shared views and no read gives it, so the worst case.
      effect: 'publish',
      verbs: ['create'],
    },
  },
});
