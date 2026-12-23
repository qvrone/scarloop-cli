import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Google Drive contract.
 *
 * status: drafted 2026-10-26 (KW-2: one write, its read-back, its rule
 * table, its own reference). Registry status stays 'listed' until a first
 * live approved run confirms the shapes noted below.
 *
 * Drafted from Google's published per-tool reference
 * (developers.google.com/workspace/drive/api/reference/mcp/tools_list/*,
 * read 2026-10-26), NOT from a recorded tools/list: `google-drive.tools.docs.json`
 * transcribes it. The connection holds `drive.file` only, so the agent sees
 * the files it created or the owner opened with Scarloop (registry note).
 *
 * The one write is `create_file`, offered as: an EMPTY Google Doc, Sheet or
 * folder, with the title asked, in the folder asked. That is all the
 * documented read-back can show: `get_file_metadata` returns the file's id,
 * title, parentId and mimeType, and nothing that is its content. Content
 * (`textContent`, `base64Content`, `content`, `contentMimeType`,
 * `disableConversionToGoogleType`) is refused before Google is reached:
 * `read_file_content` returns "a natural language representation" whose
 * format Google says not to assume, and it does not name the file it read,
 * so no read could confirm it. A draft document with text is therefore not
 * offered yet (owner question, KW-2 RESULT).
 *
 * The type is set with `mimeType`, which Google's reference marks deprecated
 * ("set content_mime_type instead") but still lists. If Google ignores it,
 * the file reads back as another type and the write is unknown, never
 * confirmed. NOT seen live: any result. Confirm on the first live approved run.
 *
 * Reversibility is `terminal`: the Drive server offers no tool that deletes
 * or trashes a file, so nothing in Scarloop can undo it.
 */

/** The Google types an empty file may be created as (rule DRIVE-3). */
export const GOOGLE_DRIVE_TYPES = Object.freeze([
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.spreadsheet',
  'application/vnd.google-apps.folder',
] as const);

/** A Drive file id: letters, digits, '-' and '_'. */
const FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;

const FILE_CHECK: ReadBackCheck = {
  created: { id: 'id', pattern: FILE_ID },
  read: {
    tool: 'get_file_metadata',
    mode: 'per-record',
    args: ([id]) => ({ fileId: id, excludeContentSnippets: true }),
    idPath: 'id',
    schema: z.object({ id: z.string(), title: z.string(), parentId: z.string(), mimeType: z.string() }),
  },
  fields: [
    { name: 'title', arg: 'title', read: 'title', as: 'trim' },
    // Asked always (DRIVE-2): Drive puts a file with no parent in My Drive, a folder the call did not name.
    { name: 'folder', arg: 'parentId', read: 'parentId', as: 'exact' },
    { name: 'type', arg: 'mimeType', read: 'mimeType', as: 'exact' },
  ],
};

const GOVERNED = '"google_drive_files"';
const EMPTY = '$ == null or len(trim($)) == 0';

/** The file rules, installed per workspace on connect. Rows match the fact `governedBy`. */
export function googleDriveFileRules() {
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3' | 'i4', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', i4: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'google_drive_files',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Title', field: 'args.title' },
      { id: 'i3', name: 'Folder', field: 'args.parentId' },
      { id: 'i4', name: 'Type', field: 'args.mimeType' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('DRIVE-1', { i2: EMPTY }, 'DRIVE_TITLE_REQUIRED', 'A file needs a title'),
      deny('DRIVE-2', { i3: EMPTY }, 'DRIVE_FOLDER_REQUIRED', 'Name the folder the file is created in'),
      deny('DRIVE-3', { i4: GOOGLE_DRIVE_TYPES.map((t) => `$ != "${t}"`).join(' and ') }, 'DRIVE_TYPE', 'Only an empty Google Doc, Sheet or folder can be created'),
      {
        _id: 'DRIVE-OK', i1: GOVERNED, i2: '', i3: '', i4: '',
        o1: 'true', o2: '""', o3: '"Within the Google Drive rules (DRIVE-1 to DRIVE-3)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'google_drive_files', jdm };
}

export const GOOGLE_DRIVE_FILE_RULES = googleDriveFileRules();

/**
 * DM-6b dry run for create_file (terminal). The target is the parent folder: its metadata must be readable and be
 * a folder, and the plan predicts the new file's title, parent and type.
 */
export const GOOGLE_DRIVE_CREATE_DRY_RUN: DryRunSpec = {
  read: 'get_file_metadata',
  readArgs: (args) => (typeof args.parentId === 'string' && args.parentId !== '' ? { fileId: args.parentId, excludeContentSnippets: true } : null),
  schema: z.object({ id: z.string(), mimeType: z.string() }).passthrough(),
  predict: (args, current) => {
    const parent = current as { id: string; mimeType: string };
    if (parent.mimeType !== 'application/vnd.google-apps.folder') return { ok: false, reason: 'the parent is not a folder' };
    if (typeof args.title !== 'string' || args.title.trim() === '') return { ok: false, reason: 'the file names no title' };
    return { ok: true, predicted: { parentId: parent.id, title: args.title.trim(), mimeType: String(args.mimeType ?? '') } };
  },
};

export const GOOGLE_DRIVE_CONTRACT = defineConnectorContract({
  connectorId: 'google-drive',
  defaultRules: [GOOGLE_DRIVE_FILE_RULES],
  tools: {
    get_file_metadata: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    read_file_content: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    create_file: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'google_drive_files',
      noIdempotencyArg:
        'create_file takes no caller reference (its documented schema has no file id). A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person to check the folder.',
      check: FILE_CHECK,
      dryRun: GOOGLE_DRIVE_CREATE_DRY_RUN,
      readBack: ['title', 'parentId', 'mimeType'],
      argRoles: { parentId: 'ref' },
      // §14: reach is the parent folder's sharing and no read gives it, so the worst case.
      effect: 'publish',
      verbs: ['create'],
    },
  },
});
