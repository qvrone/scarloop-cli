import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * monday.com contract.
 *
 * status: drafted 2026-10-13; reviewed 2026-10-20 (KW-1: one write, its read-back,
 * its rule table, its own reference). Registry status stays 'listed' until the
 * first live approved run confirms the shapes noted below.
 *
 * The workspace owner's OWN monday.com account, connected by them. v1 offers
 * one write, `create_item`, and five reads. Everything else the hosted server
 * lists (100 tools on 2026-10-13) is not offered and stays disabled, in
 * particular the catch-all GraphQL tools (`all_monday_api`, `all_api_write`,
 * and `all_api_read`, which is labelled read-only but can reach anything),
 * `execute_code`, automations, workflows, agents, actions, boards, columns,
 * groups, docs, forms, views, folders, workspaces, notifications, updates,
 * `create_items` / `update_items` / `change_item_column_values`, and
 * `submit_bug_or_feature_request` (labelled read-only, but it sends a report).
 *
 * Drafted with the contract drafter (HX-7) from the live tools/list of the owner's dev connection on 2026-10-13. Seen
 * live, read-only: results arrive as MCP structured content; `get_board_items_page` with `itemIds` returns `{ board:
 * { id }, items: [{ id, name, ... }] }`, ids as strings. NOT seen live: the result of `create_item`. The item id is
 * taken only from a top-level `item_id` (digits, as a string); anything else reads back as unknown. Confirm the shape
 * on the first live approved run.
 *
 * `create_item` can also make a subitem (`parentItemId`), which lives on
 * another board and cannot be read back here; duplicate an item
 * (`duplicateFromItemId`); and add status or dropdown labels to the board
 * (`createLabelsIfMissing`), a change to the board's structure. The default
 * rules refuse all three (MONDAY-3 to MONDAY-5), failing closed; the owner
 * can loosen them later with a new version of the table.
 *
 * `readBack` is the board, the name, the group, the column values and `createLabelsIfMissing`. The item is read back
 * with its group (`includeGroup: true`, `group: { id }`). Column values are not compared yet (their read-back shape
 * differs per column type and was never seen live), so they are declared unverifiable, and a call that sets one with
 * ANY value, `'{}'` included, reads unknown, never confirmed. The live schema REQUIRES `columnValues`, so today no
 * create_item can be confirmed: each one is created, reads OUTCOME_UNKNOWN and stays with a person. MONDAY-6 still
 * refuses any `columnValues` other than `{}` before monday.com is reached; `createLabelsIfMissing` is unverifiable
 * the same way (MONDAY-5 refuses `true`). `parentItemId` and `duplicateFromItemId` are refused before monday.com is
 * reached, whatever the rules say.
 *
 * Reversibility is `terminal`: the contract offers no tool that deletes an
 * item, so nothing in Scarloop can undo it. The owner can choose "ask every
 * time" or "off", never "automatic".
 */

const GOVERNED = '"monday_items"';

/** monday.com's own limit for an item name (rule MONDAY-2; the live schema says the same). */
export const MONDAY_MAX_ITEM_NAME = 255;

/**
 * The declared read-back of create_item (KW-1 attempt 4): ONE
 * `get_board_items_page` for the new item on the board asked for, with its
 * group. Exactly that one item must come back, on that board, with the name
 * asked and, when a group was asked, in that group. Column values and
 * created labels are declared unverifiable: set with any value, the item can
 * never be confirmed (MONDAY-5 and MONDAY-6 refuse the non-empty ones first).
 */
const ITEM_CHECK: ReadBackCheck = {
  created: { id: 'item_id', pattern: /^\d+$/ },
  read: {
    tool: 'get_board_items_page',
    mode: 'one-list',
    args: ([id], a) => ({ boardId: Number(a.boardId), itemIds: [Number(id)], includeGroup: true }),
    list: 'items',
    idPath: 'id',
    schema: z.object({
      board: z.object({ id: z.string() }),
      items: z.array(z.object({ id: z.string(), name: z.string(), group: z.object({ id: z.string() }).optional() })),
    }),
  },
  fields: [
    // The schema's boardId is a number; the read returns the board id as text. Each side has its one type.
    { name: 'board', arg: 'boardId', read: '$.board.id', as: 'id-number', readAs: 'id-digits' },
    { name: 'name', arg: 'name', read: 'name', as: 'trim' },
    { name: 'group', arg: 'groupId', read: 'group.id', as: 'trim', askedAbsent: 'absent' },
    { name: 'columnValues', arg: 'columnValues', unverifiable: 'their read-back shape differs per column type and was never seen live' },
    { name: 'createLabelsIfMissing', arg: 'createLabelsIfMissing', unverifiable: 'labels added to the board are not in the item read-back' },
  ],
};

/**
 * The item-creation rules, installed per workspace on connect. Rows match the
 * fact `governedBy`, so they apply to every monday.com account of the
 * workspace and to nothing else.
 */
export function mondayItemRules() {
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3' | 'i4' | 'i5' | 'i6' | 'i7', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', i4: '', i5: '', i6: '', i7: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'monday_items',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Board', field: 'args.boardId' },
      { id: 'i3', name: 'Item name', field: 'args.name' },
      { id: 'i4', name: 'Parent item (subitem)', field: 'args.parentItemId' },
      { id: 'i5', name: 'Duplicate of item', field: 'args.duplicateFromItemId' },
      { id: 'i6', name: 'Create missing labels', field: 'args.createLabelsIfMissing' },
      { id: 'i7', name: 'Column values', field: 'args.columnValues' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('MONDAY-1', { i2: '$ == null' }, 'MONDAY_BOARD_REQUIRED', 'An item needs the board it is created on'),
      deny('MONDAY-2', { i3: `$ != null and len($) > ${MONDAY_MAX_ITEM_NAME}` }, 'MONDAY_NAME_TOO_LONG', `An item name can be at most ${MONDAY_MAX_ITEM_NAME} characters`),
      deny('MONDAY-3', { i4: '$ != null' }, 'MONDAY_SUBITEM', 'Subitems are not created yet: they live on another board and cannot be read back'),
      deny('MONDAY-4', { i5: '$ != null' }, 'MONDAY_DUPLICATE', 'Duplicating an item is not allowed yet'),
      deny('MONDAY-5', { i6: '$ == true' }, 'MONDAY_CREATES_LABELS', "Creating missing labels changes the board's structure and is not allowed yet"),
      deny('MONDAY-6', { i7: '$ != null and trim($) != "" and trim($) != "{}"' }, 'MONDAY_COLUMN_VALUES', 'Column values cannot be read back yet: create the item with its name only'),
      {
        _id: 'MONDAY-OK', i1: GOVERNED, i2: '', i3: '', i4: '', i5: '', i6: '', i7: '',
        o1: 'true', o2: '""', o3: '"Within the monday.com item rules (MONDAY-1 to MONDAY-6)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', i5: '', i6: '', i7: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'monday_items', jdm };
}

export const MONDAY_ITEM_RULES = mondayItemRules();

/**
 * DM-6b dry run for create_item (terminal). The target is the board: its items are read, and the plan predicts how
 * many items with this exact name exist before and after the write.
 */
export const MONDAY_CREATE_DRY_RUN: DryRunSpec = {
  read: 'get_board_items_page',
  readArgs: (args) => (args.boardId === undefined || args.boardId === null || args.boardId === '' ? null : { boardId: Number(args.boardId), itemIds: [], includeGroup: false }),
  schema: z.object({ items: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()) }).passthrough(),
  predict: (args, current) => {
    const name = String(args.name ?? '').trim();
    if (name === '') return { ok: false, reason: 'the item names no name' };
    const same = (current as { items: { name: string }[] }).items.filter((i) => i.name.trim() === name).length;
    return { ok: true, predicted: { boardId: String(args.boardId), name, same_name_before: same, same_name_after: same + 1 } };
  },
};

export const MONDAY_CONTRACT = defineConnectorContract({
  connectorId: 'monday',
  defaultRules: [MONDAY_ITEM_RULES],
  tools: {
    get_board_info: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_board_items_page: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_workspaces: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    workspace_info: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    create_item: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'monday_items',
      noIdempotencyArg:
        'create_item takes no caller reference (none in its schema). A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person to check the board.',
      // No vendor key and no published in-flight bound, so it never runs unattended.
      exactlyOnce: { kind: 'manual', reason: 'create_item takes no vendor key and monday publishes no in-flight bound: a lost response cannot be settled without a person.' },
      check: ITEM_CHECK,
      dryRun: MONDAY_CREATE_DRY_RUN,
      readBack: ['boardId', 'name', 'groupId', 'columnValues', 'createLabelsIfMissing'],
      argRoles: { boardId: 'ref', groupId: 'ref' },
      // §14: reach is the board's members and guests and no read gives it, so the worst case.
      effect: 'publish',
      verbs: ['create'],
    },
  },
});
