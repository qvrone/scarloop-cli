/**
 * The snapshot is never trusted: every toolkit is re-checked with toolkitExclusion and every one of its tools with
 * toolExclusion, both when entries are generated and when a connection is made. A toolkit with any excluded tool gets
 * no entry and cannot connect.
 *
 * Only TYPES come from ../registry.js (registry.ts imports this module at run time).
 */
import type { ConnectorCategory, ConnectorEntry } from '../registry.js';
import { loadCommittedSnapshot } from './catalog.js';
import type { ComposioCatalogSnapshot, ComposioSnapshotTool, ComposioSnapshotToolkit } from './catalog.js';
import { ComposioExcludedError, toolExclusion, toolkitExclusion } from './excluded.js';

const PREFIX = 'composio-';
const ID_SHAPE = /^[a-z][a-z0-9-]{1,62}$/;
const ID_PIECES = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export class ComposioConnectRefusedError extends Error {
  readonly code = 'COMPOSIO_CONNECT_REFUSED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ComposioConnectRefusedError';
  }
}

/** 'google_sheets' -> 'composio-google-sheets'. Throws when the id would not be a clean registry id. */
export function composioConnectorId(toolkitSlug: string): string {
  const slug = typeof toolkitSlug === 'string' ? toolkitSlug.trim().toLowerCase() : '';
  const id = `${PREFIX}${slug.replace(/_/g, '-')}`;
  if (slug === '' || !ID_SHAPE.test(id) || !ID_PIECES.test(id)) {
    throw new ComposioConnectRefusedError('this Composio toolkit slug cannot become a connector id');
  }
  return id;
}

/** First hit wins, in this order; anything else is productivity. */
const CATEGORY_RULES: readonly (readonly [readonly string[], ConnectorCategory])[] = [
  [['crm', 'sales'], 'sales'],
  [['email', 'mail', 'calendar', 'communication'], 'communication'],
  [['ticket', 'issue', 'project', 'developer', 'engineering', 'devops'], 'engineering'],
  [['support', 'helpdesk'], 'support'],
  [['finance', 'accounting', 'payment'], 'finance'],
  [['marketing'], 'marketing'],
];

function categoryOf(categories: readonly string[]): ConnectorCategory {
  const slugs = categories.map((c) => c.toLowerCase());
  for (const [words, category] of CATEGORY_RULES) {
    if (words.some((w) => slugs.some((s) => s.includes(w)))) return category;
  }
  return 'productivity';
}

/** Plain records for the exclusion rules (every field of the snapshot entry is read). */
const asToolkitRecord = (tk: ComposioSnapshotToolkit) => ({ ...tk });
const asToolRecord = (t: ComposioSnapshotTool) => ({ ...t });

/** The toolkit's own tools in the snapshot. */
function toolsOf(snapshot: ComposioCatalogSnapshot, slug: string): ComposioSnapshotTool[] {
  return snapshot.tools.filter((t) => t.toolkit.toLowerCase() === slug.toLowerCase());
}

/** Door (c) re-check: the blocked tokens of the toolkit, else of its first excluded tool; null when clean. */
function exclusionOf(snapshot: ComposioCatalogSnapshot, tk: ComposioSnapshotToolkit): ComposioExcludedError | null {
  const tkMatched = toolkitExclusion(asToolkitRecord(tk));
  if (tkMatched.length > 0) return new ComposioExcludedError(tk.slug, tkMatched);
  for (const tool of toolsOf(snapshot, tk.slug)) {
    const matched = toolExclusion(asToolRecord(tool));
    if (matched.length > 0) return new ComposioExcludedError(tool.slug, matched);
  }
  return null;
}

function idOrNull(slug: string): string | null {
  try {
    return composioConnectorId(slug);
  } catch {
    return null;
  }
}

/** One listed mcp entry per clean snapshot toolkit, sorted by id. Frozen. */
export function composioRegistryEntries(snapshot: ComposioCatalogSnapshot): readonly ConnectorEntry[] {
  const entries: ConnectorEntry[] = [];
  const seen = new Set<string>();
  for (const tk of snapshot.toolkits) {
    const id = idOrNull(tk.slug);
    if (id === null || seen.has(id)) continue;
    if (exclusionOf(snapshot, tk) !== null) continue;
    seen.add(id);
    entries.push(
      Object.freeze<ConnectorEntry>({
        id,
        name: `${tk.name} via Composio`,
        category: categoryOf(tk.categories),
        route: 'mcp',
        endpoint: Object.freeze({ kind: 'composio_session' as const }),
        auth: Object.freeze({ kind: 'composio' as const }),
        events: 'none',
        status: 'listed',
        readTools: Object.freeze([]),
        timeoutMs: 30_000,
        docs: `https://docs.composio.dev/toolkits/${encodeURIComponent(tk.slug.toLowerCase())}`,
        verified: snapshot.fetchedOn,
        notes:
          'Reached through a Composio session made per connection; its MCP address and headers come from that session at call time, never from the registry. Only tools in the committed catalog snapshot are offered.',
      }),
    );
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return Object.freeze(entries);
}

/**
 * Door (c): a connect is allowed only for a composio-<slug> id whose toolkit the snapshot holds and
 * which, re-checked with every one of its tools, is clean. Returns the snapshot toolkit.
 */
export function assertComposioConnectAllowed(input: {
  connectorId: string;
  snapshot: ComposioCatalogSnapshot;
}): ComposioSnapshotToolkit {
  const { connectorId, snapshot } = input;
  if (typeof connectorId !== 'string' || !connectorId.startsWith(PREFIX) || connectorId.length <= PREFIX.length) {
    throw new ComposioConnectRefusedError('this connector is not a Composio connector');
  }
  const toolkit = snapshot.toolkits.find((tk) => idOrNull(tk.slug) === connectorId);
  if (!toolkit) throw new ComposioConnectRefusedError('this Composio toolkit is not in the committed catalog snapshot');
  const excluded = exclusionOf(snapshot, toolkit);
  if (excluded !== null) throw excluded;
  return toolkit;
}

export type ComposioSnapshotStatus = Readonly<{ ok: true } | { ok: false; reason: string }>;

function loadEntries(): { entries: readonly ConnectorEntry[]; status: ComposioSnapshotStatus } {
  try {
    return { entries: composioRegistryEntries(loadCommittedSnapshot()), status: Object.freeze({ ok: true }) };
  } catch (e) {
    // The reason is our own error text (snapshot shape or file errors); it never holds a secret.
    const reason = e instanceof Error ? e.message : 'the committed Composio catalog snapshot could not be loaded';
    return { entries: Object.freeze([]), status: Object.freeze({ ok: false, reason }) };
  }
}

const LOADED = loadEntries();
/** The generated entries from the committed snapshot; [] when it cannot be loaded (see the status). */
export const COMPOSIO_CONNECTORS: readonly ConnectorEntry[] = LOADED.entries;
export const COMPOSIO_SNAPSHOT_STATUS: ComposioSnapshotStatus = LOADED.status;
