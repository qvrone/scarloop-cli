import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Gmail contract.
 *
 * status: drafted 2026-10-13; reviewed 2026-10-20 (KW-1: one write, its read-back,
 * its rule table, its own reference). Registry status stays 'listed' until the
 * first live approved run confirms the shapes noted below.
 *
 * The connected member's OWN Gmail. v1 offers one write, `create_draft`: a
 * draft is saved, nothing is sent (the hosted server has no send tool). Six
 * reads: search_threads, get_thread, get_message, list_drafts, get_draft,
 * list_labels. Everything else the server lists (23 tools on 2026-10-13) is
 * not offered and stays disabled: trashing and untrashing, marking and
 * unmarking spam, every label write (label_*, unlabel_*,
 * update_message_labels, create_label) and apply_sensitive_*_label.
 *
 * Drafted with the contract drafter (HX-7) from the live tools/list of the
 * owner's dev connection on 2026-10-13. No tool was called live, by
 * instruction: no email content was read. The shapes below are the server's
 * own descriptions, not observed results:
 * - `create_draft` "returns a Draft object with the id, threadId and viewUrl
 *   fields populated". The draft id is taken from `id` only.
 * - `get_draft` with `messageFormat: PLAIN_TEXT` is read once and must hold
 *   `subject`, `to_recipients` / `cc_recipients` / `bcc_recipients` (snake
 *   case, as documented) and `body`, at the top level. No other casing or
 *   nesting is accepted: any other shape reads back as unknown, never
 *   confirmed (`DRAFT_CHECK`). Confirm on the first live approved run.
 *
 * `readBack` is to, cc, bcc, subject and body. A call with `htmlBody`,
 * `attachments` or `replyToMessageId` is refused before Gmail is reached: the
 * read-back cannot compare them, so such a draft could never be confirmed
 * (KW-1, VERDICT-1 finding 3).
 *
 * Reversibility is `terminal`: the contract offers no tool that deletes a
 * draft, so nothing in Scarloop can undo it. The owner can choose "ask every
 * time" or "off", never "automatic".
 */

const GOVERNED = '"gmail_drafts"';

/** Most recipients (to + cc + bcc) one draft may have (rule GMAIL-2). */
export const GMAIL_MAX_RECIPIENTS = 10;
/** Longest body, plain or HTML, in characters (rules GMAIL-3 and GMAIL-4). */
export const GMAIL_MAX_BODY_CHARS = 50_000;

/**
 * The declared read-back of create_draft (KW-1 attempt 4): ONE `get_draft`
 * with `messageFormat: PLAIN_TEXT`, whose one response must carry the subject,
 * the to / cc / bcc recipients and the body, each compared by the kernel. The
 * draft is never stitched from two reads (VERDICT-3 finding 1): if the live
 * PLAIN_TEXT response turns out not to carry the headers, every draft reads
 * `unknown` until a versioned read is declared, never `confirmed`.
 */
const DRAFT_CHECK: ReadBackCheck = {
  created: { id: 'id', pattern: /^[A-Za-z0-9_-]+$/ },
  read: {
    tool: 'get_draft',
    mode: 'per-record',
    args: ([draftId]) => ({ draftId, messageFormat: 'PLAIN_TEXT' }),
    // The draft names itself: a read of another draft is unknown (VERDICT-4 finding 3).
    idPath: 'id',
    schema: z.object({
      id: z.string(),
      to_recipients: z.array(z.string()),
      cc_recipients: z.array(z.string()).optional(),
      bcc_recipients: z.array(z.string()).optional(),
      subject: z.string().optional(),
      body: z.string(),
    }),
  },
  fields: [
    { name: 'to', arg: 'to', read: 'to_recipients', as: 'set', each: 'email' },
    { name: 'cc', arg: 'cc', read: 'cc_recipients', as: 'set', each: 'email', askedAbsent: 'absent' },
    { name: 'bcc', arg: 'bcc', read: 'bcc_recipients', as: 'set', each: 'email', askedAbsent: 'absent' },
    { name: 'subject', arg: 'subject', read: 'subject', as: 'trim', askedAbsent: 'absent' },
    // The body must be asked (an empty one as ''), and the read must carry it (VERDICT-2 finding 2).
    { name: 'body', arg: 'body', read: 'body', as: 'body-text' },
  ],
};

/**
 * The draft rules, installed per workspace on connect. Rows match the fact
 * `governedBy`, so they apply to every Gmail account of the workspace and to
 * nothing else.
 */
export function gmailDraftRules() {
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3' | 'i4' | 'i5', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', i4: '', i5: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'gmail_drafts',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'To', field: 'args.to' },
      { id: 'i3', name: 'Recipients (to + cc + bcc)', field: 'len(args.to ?? []) + len(args.cc ?? []) + len(args.bcc ?? [])' },
      { id: 'i4', name: 'Plain body', field: 'args.body' },
      { id: 'i5', name: 'HTML body', field: 'args.htmlBody' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('GMAIL-1', { i2: '$ == null or len($) == 0' }, 'GMAIL_NO_RECIPIENTS', 'A draft needs at least one recipient in to'),
      deny('GMAIL-2', { i3: `$ > ${GMAIL_MAX_RECIPIENTS}` }, 'GMAIL_TOO_MANY_RECIPIENTS', `A draft can have at most ${GMAIL_MAX_RECIPIENTS} recipients`),
      deny('GMAIL-3', { i4: `$ != null and len($) > ${GMAIL_MAX_BODY_CHARS}` }, 'GMAIL_BODY_TOO_LONG', `A draft body can be at most ${GMAIL_MAX_BODY_CHARS} characters`),
      deny('GMAIL-4', { i5: `$ != null and len($) > ${GMAIL_MAX_BODY_CHARS}` }, 'GMAIL_BODY_TOO_LONG', `A draft body can be at most ${GMAIL_MAX_BODY_CHARS} characters`),
      {
        _id: 'GMAIL-OK', i1: GOVERNED, i2: '', i3: '', i4: '', i5: '',
        o1: 'true', o2: '""', o3: '"Within the Gmail draft rules (GMAIL-1 to GMAIL-4)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', i4: '', i5: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'gmail_drafts', jdm };
}

export const GMAIL_DRAFT_RULES = gmailDraftRules();

/**
 * DM-6b dry run for create_draft (terminal: an unsent draft cannot be taken back by Scarloop). The target is the
 * mailbox's drafts: their count is read and predicted to grow by one. The draft list is read in one call, so a
 * read the server pages refuses (a partial count is never planned).
 */
export const GMAIL_CREATE_DRY_RUN: DryRunSpec = {
  read: 'list_drafts',
  readArgs: () => ({}),
  schema: z.object({ drafts: z.array(z.object({ id: z.string() }).passthrough()), nextPageToken: z.string().optional() }).passthrough(),
  predict: (args, current) => {
    const cur = current as { drafts: unknown[]; nextPageToken?: string };
    if (cur.nextPageToken !== undefined) return { ok: false, reason: 'the drafts are paged; the count would be partial' };
    const to = Array.isArray(args.to) ? args.to : [];
    if (to.length === 0) return { ok: false, reason: 'the draft names no recipient' };
    return { ok: true, predicted: { to, subject: args.subject ?? null, drafts_before: cur.drafts.length, drafts_after: cur.drafts.length + 1 } };
  },
};

export const GMAIL_CONTRACT = defineConnectorContract({
  connectorId: 'gmail',
  defaultRules: [GMAIL_DRAFT_RULES],
  tools: {
    search_threads: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_thread: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_message: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_drafts: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_draft: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_labels: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    create_draft: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'gmail_drafts',
      noIdempotencyArg:
        'create_draft takes no caller reference (none in its schema). A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person. A duplicate is a second unsent draft.',
      // No vendor key and no published in-flight bound, so it never runs unattended.
      exactlyOnce: { kind: 'manual', reason: 'create_draft takes no vendor key and Gmail publishes no in-flight bound: a lost response cannot be settled without a person.' },
      check: DRAFT_CHECK,
      dryRun: GMAIL_CREATE_DRY_RUN,
      readBack: ['to', 'cc', 'bcc', 'subject', 'body'],
      argRoles: { to: 'recipient', cc: 'recipient', bcc: 'recipient' },
      // §14: a draft stays in the connected mailbox and reaches no one, so it stages (X13).
      effect: 'stage',
      verbs: ['draft'],
      // The draft's content, frozen by the same normalisers its read-back compares.
      freeze: { fields: ['to', 'cc', 'bcc', 'subject', 'body'] },
    },
  },
});
