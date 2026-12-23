import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type ReadBackCheck, type WritePrecondition } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Google Sheets contract.
 *
 * status: drafted 2026-10-26 (KW-2: append or update a row, its read-back,
 * its rule table, its own reference). Registry status stays 'listed' until a
 * first live approved run confirms the shapes noted below.
 *
 * Drafted from Google's published per-tool reference
 * (developers.google.com/workspace/sheets/api/reference/mcp/tools_list/*,
 * read 2026-10-26), NOT from a recorded tools/list: `google-sheets.tools.docs.json`
 * transcribes it. The server has NO append tool: `update_values` "sets values
 * in a range", and it is the one write offered. An append is that call on a
 * range the kernel has first checked is blank (owner answer, KW-2 Q2): every
 * call names its `target`. `target: 'blank'` (an append) reads the range before
 * the write and refuses unless every cell is blank; `target: 'overwrite'`
 * (update a row) writes over what is there, as asked, and its read-back
 * compares what was written. The read before the write narrows the window in
 * which another writer can land; it cannot close it, because this server has
 * no conditional write (KW-2 RESULT, residual risk). The read covers exactly
 * the cells the append reaches: its range must be the size of its values, or
 * the call is refused before anything is read (KW-2 attempt 2).
 *
 * NOT documented, so NOT seen: what update_values returns (a generic object;
 * the Sheets API's UpdateValuesResponse names the range it wrote
 * `updatedRange`, and that is the only place the written range is taken
 * from), and whether get_values returns cells as typed values or as the text
 * the sheet displays. A number written and read back as text is unknown,
 * never confirmed. Confirm both on the first live approved run.
 *
 * The read-back is ONE get_values of exactly the range Google says it wrote. That range must be the range asked,
 * written the same way, and it must hold exactly the rows asked: the same number of rows and cells, each cell the
 * same type and value (`grid`). Google drops trailing empty cells from a read, so a row asked with trailing '' reads
 * unknown.
 *
 * Reversibility is `terminal`: the values a call overwrites are gone, and
 * the contract offers nothing that restores them.
 */

/** The most rows one call writes (rule SHEETS-4). */
export const GOOGLE_SHEETS_MAX_ROWS = 100;

/** A range notation with its sheet: `Sheet1!:C2`, `'Leads 2026'!`. */
const A1_RANGE = /^(?:'[^']{1,100}'|[A-Za-z0-9_]{1,100})![A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/;

const CELL = z.union([z.string(), z.number(), z.boolean()]);

const VALUES_CHECK: ReadBackCheck = {
  created: { id: 'updatedRange', pattern: A1_RANGE },
  read: {
    tool: 'get_values',
    mode: 'per-record',
    args: ([range], a) => ({ spreadsheetId: a.spreadsheetId, range }),
    idPath: 'range',
    schema: z.object({ range: z.string(), values: z.array(z.array(CELL)) }),
  },
  fields: [
    {
      name: 'spreadsheet',
      arg: 'spreadsheetId',
      boundInRead: 'get_values is called with this spreadsheetId, so the range read back is in that spreadsheet',
    },
    { name: 'range', arg: 'range', read: 'range', as: 'exact' },
    { name: 'values', arg: 'values', read: 'values', as: 'grid' },
  ],
};

/** The cell block a bounded range names: `Sheet1!` is 1 × 1, `Sheet1!:C6` is 2 × 3. Null when it is not bounded or runs backwards. */
const CELL_BLOCK = /!([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/;
const columnNumber = (letters: string): number => [...letters].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);
function footprintOf(range: string): { rows: number; cols: number } | null {
  const m = A1_RANGE.test(range) ? CELL_BLOCK.exec(range) : null;
  if (m === null) return null;
  const [, firstCol, firstRow, lastCol, lastRow] = m;
  const rows = Number(lastRow ?? firstRow) - Number(firstRow) + 1;
  const cols = columnNumber(lastCol ?? firstCol) - columnNumber(firstCol) + 1;
  return rows >= 1 && cols >= 1 ? { rows, cols } : null;
}

/** The block a value list fills: its row count by the one width every row shares. Null when the rows differ in width, or are not rows. */
function valuesFootprint(values: unknown): { rows: number; cols: number } | null {
  if (!Array.isArray(values) || values.length === 0 || !values.every((row) => Array.isArray(row))) return null;
  const width = (values[0] as unknown[]).length;
  if (width === 0 || !values.every((row) => (row as unknown[]).length === width)) return null;
  return { rows: values.length, cols: width };
}

/**
 * What an append writes: exactly the block its range names. Google may write
 * beyond the range it is given, and the read covers only that range, so a
 * range of a different size from its values is refused before anything is read
 * (KW-2 verdict 1, finding 1). Nothing outside the read can be written.
 */
function valuesCoverage(a: Record<string, unknown>): string | null {
  const block = typeof a.range === 'string' ? footprintOf(a.range) : null;
  if (block === null) return 'the range is not a bounded A1 range with its sheet (a cell such as Sheet1!A5, or a block such as Sheet1!A5:C6)';
  const filled = valuesFootprint(a.values);
  if (filled === null) return 'the values are not rows of one width';
  if (block.rows !== filled.rows || block.cols !== filled.cols) {
    return `the range is ${block.rows} row(s) by ${block.cols} column(s) but the values fill ${filled.rows} by ${filled.cols}`;
  }
  return null;
}

/** Append only: the target range must hold nothing before the write. The read is the same range the write names, and the range must be the size of the values. */
const VALUES_PRECONDITION: WritePrecondition = {
  arg: 'target',
  read: 'get_values',
  coverage: valuesCoverage,
  readArgs: (a) => (typeof a.spreadsheetId === 'string' && typeof a.range === 'string' ? { spreadsheetId: a.spreadsheetId, range: a.range } : null),
  // The reply must name its range (second layer; the kernel's echoes check is the first). An error body or {} has no range.
  // Google omits empty trailing rows and columns, so an empty range may carry no `values` at all.
  schema: z.object({ range: z.string(), values: z.array(z.array(CELL)).optional() }),
  // The reply is about the range asked, exactly as asked (KW-2 attempt 3). A reply for another range, or none, is not the target.
  echoes: (read, readArgs) => typeof (read as { range?: unknown }).range === 'string' && (read as { range: string }).range === readArgs.range,
  emptyAt: 'values',
};

const GOVERNED = '"google_sheets_values"';
const EMPTY = '$ == null or len(trim($)) == 0';

/** The value rules, installed per workspace on connect. Rows match the fact `governedBy`. */
export function googleSheetsValueRules() {
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3' | 'i4', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', i4: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'google_sheets_values',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Spreadsheet', field: 'args.spreadsheetId' },
      { id: 'i3', name: 'Range', field: 'args.range' },
      { id: 'i4', name: 'Rows', field: 'args.values' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('SHEETS-1', { i2: EMPTY }, 'SHEETS_SPREADSHEET_REQUIRED', 'Name the spreadsheet'),
      deny('SHEETS-2', { i3: EMPTY }, 'SHEETS_RANGE_REQUIRED', 'Name the range, with its sheet'),
      deny('SHEETS-3', { i4: '$ == null or len($) == 0' }, 'SHEETS_NO_ROWS', 'A call must write at least one row'),
      deny('SHEETS-4', { i4: `len($) > ${GOOGLE_SHEETS_MAX_ROWS}` }, 'SHEETS_TOO_MANY_ROWS', `At most ${GOOGLE_SHEETS_MAX_ROWS} rows in one call`),
      {
        _id: 'SHEETS-OK', i1: GOVERNED, i2: '', i3: '', i4: '',
        o1: 'true', o2: '""', o3: '"Within the Google Sheets rules (SHEETS-1 to SHEETS-4)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'google_sheets_values', jdm };
}

export const GOOGLE_SHEETS_VALUE_RULES = googleSheetsValueRules();

/**
 * DM-6b dry run for update_values (terminal). The target is the range the write names: its values are read now,
 * and the plan predicts the range holds the values asked. Refuses a call that names no spreadsheet or range.
 */
export const GOOGLE_SHEETS_UPDATE_DRY_RUN: DryRunSpec = {
  read: 'get_values',
  readArgs: (args) => (typeof args.spreadsheetId === 'string' && typeof args.range === 'string' ? { spreadsheetId: args.spreadsheetId, range: args.range } : null),
  schema: z.object({ range: z.string(), values: z.array(z.array(CELL)).optional() }),
  predict: (args, current) => {
    const cur = current as { range: string; values?: unknown[][] };
    return { ok: true, predicted: { range: cur.range, before_cells: (cur.values ?? []).reduce((n, row) => n + row.length, 0), values: args.values ?? null } };
  },
};

export const GOOGLE_SHEETS_CONTRACT = defineConnectorContract({
  connectorId: 'google-sheets',
  defaultRules: [GOOGLE_SHEETS_VALUE_RULES],
  tools: {
    get_values: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_spreadsheet: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    update_values: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'google_sheets_values',
      noIdempotencyArg:
        'update_values takes no caller reference. An overwrite (target: overwrite) sets the range to the values given, so repeating it leaves the same state. An append (target: blank) is refused on a repeat once it has landed, because the target is no longer blank; a lost response on an append reads REFUSED for a write that did happen. Check the sheet before any retry.',
      check: VALUES_CHECK,
      dryRun: GOOGLE_SHEETS_UPDATE_DRY_RUN,
      readBack: ['spreadsheetId', 'range', 'values'],
      argRoles: { spreadsheetId: 'ref' },
      precondition: VALUES_PRECONDITION,
      // §14: reach is the spreadsheet's sharing (possibly anyone with the link) and no read gives it, so the worst
      // case.
      effect: 'publish',
      verbs: ['update'],
    },
  },
});
