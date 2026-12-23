import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { NORMALISERS, defineConnectorContract, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Notion contract.
 *
 * status: drafted 2026-10-13; reviewed 2026-10-20 (KW-1: one write, its read-back,
 * its rule table, its own reference). Registry status stays 'listed' until the
 * first live approved run confirms the shapes noted below.
 *
 * The workspace owner's OWN Notion, connected by them. v1 offers one write,
 * `notion-create-pages`, and four reads. Everything else the hosted server
 * lists (49 tools on 2026-10-13: updating, moving, duplicating or restoring
 * pages, databases, views, folders, comments, file uploads, skills, agent
 * sessions) is not offered and stays disabled.
 *
 * Drafted with the contract drafter (HX-7) from the live tools/list of the
 * owner's dev connection on 2026-10-13. Seen live, read-only:
 * - `notion-fetch` returns JSON text `{ metadata: { type }, title, url, text, ... }`.
 * - `notion-search` returns JSON text `{ results: [{ id, title, url, type, ... }] }`. NOT seen live: the result of
 * `notion-create-pages`. It is read here as `{ pages: [{ id, ... }] }`. Any other shape, including the `async_task`
 * result of `allow_async: true`, reads back as unknown: never confirmed. Confirm the shape on the first live approved
 * run.
 *
 * `readBack` is each page's title and content. The content must equal the page
 * body in the fetched `text`: the one `<content>…</content>` region (runs of
 * whitespace compared as one space). Properties, title and
 * wrapper text never stand in for the body; a page asked without content
 * cannot be confirmed (absent is never an empty body; ask `content: ''` for
 * an empty page), and the fetched page must name the created id (KW-1,
 * VERDICT-2 finding 1, VERDICT-4 findings 1 and 3). Every other
 * argument (`parent`, `creation_mode`, `allow_async`, `icon`, `cover`,
 * `template_id`, other properties …) is refused before Notion is reached: the
 * fetch shape for them was never seen, so they could not be compared (KW-1,
 * VERDICT-1 finding 3). Without `parent` a page is created at the top level
 * of the connected member's workspace.
 *
 * Reversibility is `terminal`: the contract offers no tool that removes a page
 * again, so nothing in Scarloop can undo it. The owner can therefore choose
 * "ask every time" or "off", never "automatic".
 *
 * No idempotency argument: the server takes none. A retry within one approved
 * intent replays through the gateway's idempotency store; a new turn asking
 * again is a new approval.
 */

const GOVERNED = '"notion_pages"';

/** Most pages one call may create (rule NOTION-3): keeps an approval readable and the read-back bounded. */
export const NOTION_MAX_PAGES_PER_CALL = 5;

/**
 * The page body in `notion-fetch`'s `text`: what lies between its one
 * `<content>` and its one `</content>`, spaced. Null when either tag is
 * missing or repeated. The kernel's `notion-content` normaliser.
 */
export function pageBody(text: string): string | null {
  return NORMALISERS['notion-content'].fn(text) as string | null;
}

/**
 * The declared read-back of notion-create-pages (KW-1 attempt 4): one
 * `notion-fetch` per created page (ids distinct, one per page asked), each
 * page a `page` whose title and body (`pageBody`) equal one asked page,
 * paired one to one by the kernel, each fetch naming its own id. A page
 * asked without content or without a `title` property cannot be confirmed.
 * NOTE: the live `notion-fetch` seen on 2026-10-13 showed no top-level `id`;
 * until a live run shows it, every page reads unknown (fail closed).
 */
const PAGES_CHECK: ReadBackCheck = {
  created: { list: 'pages', id: 'id', pattern: /^[A-Za-z0-9-]{1,64}$/, items: 'pages' },
  read: {
    tool: 'notion-fetch',
    mode: 'per-record',
    args: ([id]) => ({ id }),
    // The page names itself: one page fetched for two created ids is unknown (VERDICT-4 finding 3).
    idPath: 'id',
    schema: z.object({ id: z.string(), metadata: z.object({ type: z.string() }), title: z.string(), text: z.string() }),
  },
  fields: [
    { name: 'title', arg: 'pages[].properties.title', read: 'title', as: 'trim' },
    // A page asked without content cannot be confirmed: absent is never an empty body (VERDICT-2 finding 1).
    { name: 'content', arg: 'pages[].content', read: 'text', as: 'spaced', readAs: 'notion-content' },
  ],
  expect: [{ path: 'metadata.type', oneOf: ['page'] }],
};

/**
 * DM-6b dry run for notion-create-pages (terminal). The target is the workspace's pages with this title: a
 * search for the title is read, and the plan predicts how many same-title pages exist before and after. One
 * page per plan (a dry run is one read). Any change in the same-title count since the plan refuses execute.
 */
export const NOTION_CREATE_DRY_RUN: DryRunSpec = {
  read: 'notion-search',
  readArgs: (args) => {
    const pages = (args.pages ?? []) as { properties?: { title?: unknown } }[];
    if (pages.length !== 1) return null;
    const title = pages[0]?.properties?.title;
    return typeof title === 'string' && title.trim() !== '' ? { query: title.trim() } : null;
  },
  schema: z.object({ results: z.array(z.object({ id: z.string(), title: z.string().optional() }).passthrough()) }),
  predict: (args, current) => {
    const pages = (args.pages ?? []) as { properties?: { title?: unknown } }[];
    const title = String(pages[0]?.properties?.title ?? '').trim();
    const results = (current as { results: { title?: string }[] }).results;
    const before = results.filter((r) => r.title?.trim() === title).length;
    return { ok: true, predicted: { title, same_title_before: before, same_title_after: before + 1 } };
  },
};

/**
 * The page-creation rules, installed per workspace on connect. Rows match the
 * fact `governedBy`, so they apply to every Notion account of the workspace
 * and to nothing else.
 */
export function notionPageRules() {
  const deny = (id: string, cells: Partial<Record<'i2' | 'i3', string>>, code: string, message: string) => ({
    _id: id, i1: GOVERNED, i2: '', i3: '', ...cells,
    o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
  });
  const jdm = buildDecisionTableJdm({
    name: 'notion_pages',
    inputs: [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Create in the background', field: 'args.allow_async' },
      { id: 'i3', name: 'Pages', field: 'args.pages' },
    ],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      deny('NOTION-1', { i2: '$ == true' }, 'NOTION_ASYNC', 'Pages must be created while the call waits, so they can be read back'),
      deny('NOTION-2', { i3: '$ == null or len($) == 0' }, 'NOTION_NO_PAGES', 'A call must create at least one page'),
      deny('NOTION-3', { i3: `len($) > ${NOTION_MAX_PAGES_PER_CALL}` }, 'NOTION_TOO_MANY_PAGES', `At most ${NOTION_MAX_PAGES_PER_CALL} pages in one call`),
      {
        _id: 'NOTION-OK', i1: GOVERNED, i2: '', i3: '',
        o1: 'true', o2: '""', o3: '"Within the Notion page rules (NOTION-1 to NOTION-3)."',
      },
      { _id: 'not_governed', i1: '', i2: '', i3: '', o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name: 'notion_pages', jdm };
}

export const NOTION_PAGE_RULES = notionPageRules();

export const NOTION_CONTRACT = defineConnectorContract({
  connectorId: 'notion',
  defaultRules: [NOTION_PAGE_RULES],
  tools: {
    'notion-search': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'notion-fetch': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'notion-get-self': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'notion-list-recent-pages': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'notion-create-pages': {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'notion_pages',
      noIdempotencyArg:
        'notion-create-pages takes no caller reference (none in its schema). A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person to check in Notion.',
      // No vendor key and no published in-flight bound, so it never runs unattended.
      exactlyOnce: { kind: 'manual', reason: 'notion-create-pages takes no vendor key and Notion publishes no in-flight bound: a lost response cannot be settled without a person.' },
      check: PAGES_CHECK,
      dryRun: NOTION_CREATE_DRY_RUN,
      readBack: ['pages[].properties.title', 'pages[].content'],
      // §14: reach is the parent's sharing (possibly published to the web) and no read gives it, so the worst case.
      effect: 'publish',
      verbs: ['create'],
    },
  },
});
