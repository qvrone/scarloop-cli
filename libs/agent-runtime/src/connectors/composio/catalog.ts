/**
 * The Composio catalog snapshot. The live catalog run (S1b script) fetches a raw catalog from the pinned SDK
 * (camelCase) or the v3.1 wire API (snake_case); buildCatalogSnapshot first runs door (a) per chosen toolkit
 * (chosenToolkitRecords: a blocked chosen app is a ComposioExcludedError, a missing or twice-listed one a
 * ComposioSnapshotError), then door (a) (filterComposioCatalog) over the WHOLE list for the excluded lists, keeps
 * only the chosen toolkits and writes a deterministic snapshot (sorted arrays, sorted keys at every depth, 2-space
 * indent, one trailing newline).
 *
 * Version pin: each toolkit's listing is pinned to its detail version (toolkitDetailVersion: detail.version, else
 * detail.meta.version), and every kept tool must carry exactly that version. A missing detail, a detail without a
 * version, or a kept tool with a mixed or missing version is refused; there is no fallback. At run time only what the
 * snapshot holds is ever offered (snapshotOfferable): a live slug the snapshot does not hold is never trusted. No
 * network here; never a key.
 *
 * This module must not import ../registry.ts (registry.ts imports the generated entries).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ComposioExcludedError, filterComposioCatalog, toolkitExclusion, toolSlugOfToolkit } from './excluded.js';
import type { ComposioToolRecord, ComposioToolkitRecord } from './excluded.js';
import { toolSchemaFingerprint } from '../tool-mapping.js';

export interface ComposioRawCatalog {
  /** The day the live run fetched the catalog (YYYY-MM-DD). */
  fetchedOn: string;
  /** The pinned @composio/core version the run used. */
  sdkVersion: string;
  /** The toolkits chosen for the snapshot. Each must be in `toolkits` and pass door (a). */
  toolkitSlugs: string[];
  /** The WHOLE toolkit list, so door (a) can report every blocked app. */
  toolkits: ComposioToolkitRecord[];
  /** Per chosen toolkit, its detail record (may carry `version` at top level or under `meta`). */
  toolkitDetails?: Record<string, Record<string, unknown>>;
  tools: ComposioToolRecord[];
}

/** The four MCP hints, read from the tool's tags. Only hints that are present appear (as true). */
export type ComposioToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

export type ComposioSnapshotToolkit = {
  slug: string;
  name: string;
  /** Sorted unique lower-case category slugs. */
  categories: string[];
  /** The version its detail pins (detail.version, else detail.meta.version); every kept tool is at it. */
  version: string;
  /** The number of its tools kept in the snapshot. */
  toolCount: number;
};

export type ComposioSnapshotTool = {
  slug: string;
  toolkit: string;
  name: string;
  /** Always its toolkit's pinned version. */
  version: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Sorted unique. */
  tags: string[];
  annotations: ComposioToolAnnotations;
  /** toolSchemaFingerprint of { name: slug, description, inputSchema, annotations }. */
  fingerprint: string;
};

export type ComposioCatalogSnapshot = {
  format: 1;
  fetchedOn: string;
  sdkVersion: string;
  toolkits: ComposioSnapshotToolkit[];
  tools: ComposioSnapshotTool[];
  excludedToolkits: { slug: string; matched: string[] }[];
  excludedTools: { slug: string; toolkit: string; matched: string[] }[];
};

export class ComposioSnapshotError extends Error {
  readonly code = 'COMPOSIO_SNAPSHOT' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ComposioSnapshotError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (list: readonly string[]): string[] => [...new Set(list)].sort(cmp);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** A JSON-safe copy with keys sorted at every depth (own properties only; "__proto__" stays data). */
function canonicalCopy(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalCopy);
  if (isRecord(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort(cmp)) {
      Object.defineProperty(out, k, { value: canonicalCopy(v[k]), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

function jsonCanonical(v: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(v);
  } catch {
    throw new ComposioSnapshotError('a Composio catalog value is not plain JSON');
  }
  return text === undefined ? undefined : canonicalCopy(JSON.parse(text));
}

/**
 * One category's key: a plain string is itself; an object gives the first of slug, id, name that
 * is a non-blank string (list records are { id, name }, detail records { name, slug }). Trimmed and
 * lower-cased; null when there is none.
 */
function categoryKey(c: unknown): string | null {
  const candidates: unknown[] = typeof c === 'string' ? [c] : isRecord(c) ? [c.slug, c.id, c.name] : [];
  for (const v of candidates) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim().toLowerCase();
  }
  return null;
}

function categoriesOf(tk: ComposioToolkitRecord): string[] {
  const meta = isRecord(tk.meta) ? tk.meta : {};
  const list: unknown = Array.isArray(meta.categories) ? meta.categories : tk.categories;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const c of list as unknown[]) {
    const key = categoryKey(c);
    if (key !== null) out.push(key);
  }
  return sortedUnique(out);
}

/** `version` is the toolkit's pinned version; the caller has checked the tool's own version equals it. */
function snapshotTool(t: ComposioToolRecord, toolkit: string, version: string): ComposioSnapshotTool {
  if (typeof t.slug !== 'string' || t.slug === '') throw new ComposioSnapshotError('a Composio tool has no slug');
  const slug = t.slug;
  const schemaRaw: unknown = t.inputParameters !== undefined ? t.inputParameters : t.input_parameters;
  const schema = isRecord(schemaRaw) ? jsonCanonical(schemaRaw) : {};
  const inputSchema = isRecord(schema) ? schema : {};
  const description = typeof t.description === 'string' ? t.description : '';
  const tags = sortedUnique(strings(t.tags));
  const annotations: ComposioToolAnnotations = {};
  for (const hint of HINTS) if (tags.includes(hint)) annotations[hint] = true;
  return {
    slug,
    toolkit,
    name: typeof t.name === 'string' && t.name !== '' ? t.name : slug,
    version,
    description,
    inputSchema,
    tags,
    annotations,
    fingerprint: toolSchemaFingerprint({ name: slug, description, inputSchema, annotations }),
  };
}

const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * Door (a) per chosen toolkit, before any per-toolkit call: each chosen slug (trimmed, lower-cased)
 * must be listed exactly once (case-insensitive) and its LIST record must pass toolkitExclusion.
 * Returns the listed records in chosen order. A blocked app is a ComposioExcludedError; a blank,
 * missing or twice-listed slug is a ComposioSnapshotError.
 */
export function chosenToolkitRecords<K extends ComposioToolkitRecord>(listed: readonly K[], chosen: readonly string[]): K[] {
  if (!Array.isArray(listed) || !Array.isArray(chosen)) {
    throw new ComposioSnapshotError('the toolkit list and the chosen toolkit slugs must be lists');
  }
  const out: K[] = [];
  for (const s of chosen as readonly unknown[]) {
    if (!nonBlank(s)) throw new ComposioSnapshotError('a chosen toolkit slug is blank or not a string');
    const slug = s.trim().toLowerCase();
    const found = listed.filter((r) => isRecord(r) && typeof r.slug === 'string' && r.slug.trim().toLowerCase() === slug);
    if (found.length === 0) throw new ComposioSnapshotError(`the chosen toolkit ${slug} is not in the catalog`);
    if (found.length > 1) throw new ComposioSnapshotError(`the chosen toolkit ${slug} appears twice in the catalog`);
    const record = found[0] as K;
    const matched = toolkitExclusion(record);
    if (matched.length > 0) throw new ComposioExcludedError(slug, matched);
    out.push(record);
  }
  return out;
}

/** The version a toolkit detail pins: a non-blank string at version, else at meta.version. */
export function toolkitDetailVersion(detail: unknown): string {
  if (isRecord(detail)) {
    const top: unknown = detail.version;
    if (nonBlank(top)) return top;
    const meta: unknown = detail.meta;
    const inMeta: unknown = isRecord(meta) ? meta.version : undefined;
    if (nonBlank(inMeta)) return inMeta;
  }
  throw new ComposioSnapshotError('the toolkit detail has no version to pin');
}

/** Door (a) at build time: every blocked app of the whole list is excluded; only chosen toolkits are kept. */
export function buildCatalogSnapshot(raw: ComposioRawCatalog): ComposioCatalogSnapshot {
  if (!isRecord(raw) || !Array.isArray(raw.toolkits) || !Array.isArray(raw.tools) || !Array.isArray(raw.toolkitSlugs)) {
    throw new ComposioSnapshotError('the raw Composio catalog needs toolkits, tools and toolkitSlugs lists');
  }
  if (typeof raw.fetchedOn !== 'string' || typeof raw.sdkVersion !== 'string') {
    throw new ComposioSnapshotError('the raw Composio catalog needs fetchedOn and sdkVersion');
  }
  // Door (a) per chosen toolkit first: a blocked chosen app is a ComposioExcludedError.
  const kept = new Map<string, ComposioToolkitRecord>();
  for (const rec of chosenToolkitRecords(raw.toolkits, raw.toolkitSlugs)) {
    kept.set(String(rec.slug).trim().toLowerCase(), rec); // a slug chosen twice is kept once
  }
  const chosen = new Set(kept.keys());

  // Door (a) over the WHOLE list, for the excluded lists and the tool filter.
  const filtered = filterComposioCatalog({ toolkits: raw.toolkits, tools: raw.tools });

  // §3.1 version pin: each toolkit is pinned to its detail version; no fallback.
  const details = isRecord(raw.toolkitDetails) ? raw.toolkitDetails : {};
  const pinned = new Map<string, string>();
  for (const slug of chosen) {
    if (!hasOwn(details, slug)) throw new ComposioSnapshotError(`the toolkit ${slug} has no detail to pin a version from`);
    try {
      pinned.set(slug, toolkitDetailVersion(details[slug]));
    } catch (e) {
      if (e instanceof ComposioSnapshotError) throw new ComposioSnapshotError(`the toolkit ${slug}: ${e.message}`);
      throw e;
    }
  }

  const keptTools = filtered.tools
    .map((t) => ({ t, tk: toolSlugOfToolkit(t) }))
    .filter(({ tk }) => chosen.has(tk));
  for (const slug of [...chosen].sort(cmp)) {
    const version = pinned.get(slug) as string;
    const seen = keptTools.filter(({ tk }) => tk === slug).map(({ t }) => t.version);
    if (seen.some((v) => !nonBlank(v) || v !== version)) {
      const shown = sortedUnique(
        seen.map((v) => (nonBlank(v) ? v : `(no version: ${v === undefined ? 'missing' : JSON.stringify(v)})`)),
      );
      throw new ComposioSnapshotError(
        `the toolkit ${slug} is pinned to version ${version} but its kept tools are at ${shown.join(', ')}; a mixed or missing version is refused`,
      );
    }
  }

  const tools: ComposioSnapshotTool[] = keptTools.map(({ t, tk }) => snapshotTool(t, tk, pinned.get(tk) as string));
  tools.sort((a, b) => cmp(a.slug, b.slug) || cmp(a.toolkit, b.toolkit));
  for (let i = 1; i < tools.length; i++) {
    if (tools[i]?.slug === tools[i - 1]?.slug) throw new ComposioSnapshotError(`the tool ${tools[i]?.slug} appears twice`);
  }

  const toolkits: ComposioSnapshotToolkit[] = [];
  for (const slug of [...chosen].sort(cmp)) {
    const rec = kept.get(slug) as ComposioToolkitRecord;
    if (typeof rec.name !== 'string' || rec.name === '') throw new ComposioSnapshotError(`the toolkit ${slug} has no name`);
    const own = tools.filter((t) => t.toolkit === slug);
    toolkits.push({
      slug,
      name: rec.name,
      categories: categoriesOf(rec),
      version: pinned.get(slug) as string,
      toolCount: own.length,
    });
  }

  const excludedToolkits = filtered.excludedToolkits
    .map((e) => ({ slug: String(e.slug ?? '').toLowerCase(), matched: sortedUnique(e.matched) }))
    .sort((a, b) => cmp(a.slug, b.slug));
  const excludedTools = filtered.excludedTools
    .filter((e) => chosen.has(e.toolkit))
    .map((e) => ({ slug: String(e.slug ?? ''), toolkit: e.toolkit, matched: sortedUnique(e.matched) }))
    .sort((a, b) => cmp(a.slug, b.slug) || cmp(a.toolkit, b.toolkit));

  return { format: 1, fetchedOn: raw.fetchedOn, sdkVersion: raw.sdkVersion, toolkits, tools, excludedToolkits, excludedTools };
}

/** Keys sorted at every depth, 2-space indent, exactly one trailing newline. */
export function serializeCatalogSnapshot(snapshot: ComposioCatalogSnapshot): string {
  return `${JSON.stringify(jsonCanonical(snapshot), null, 2)}\n`;
}

function bad(what: string): never {
  throw new ComposioSnapshotError(`the Composio catalog snapshot is malformed: ${what}`);
}

function needString(o: Record<string, unknown>, key: string, what: string): string {
  const v = o[key];
  return typeof v === 'string' ? v : bad(`${what} ${key} is not a string`);
}

function parseToolkit(v: unknown): ComposioSnapshotToolkit {
  if (!isRecord(v)) return bad('a toolkit is not an object');
  return {
    slug: needString(v, 'slug', 'a toolkit'),
    name: needString(v, 'name', 'a toolkit'),
    categories: strings(v.categories),
    version: needString(v, 'version', 'a toolkit'),
    toolCount: typeof v.toolCount === 'number' && Number.isInteger(v.toolCount) ? v.toolCount : bad('a toolCount is not a number'),
  };
}

function parseTool(v: unknown): ComposioSnapshotTool {
  if (!isRecord(v)) return bad('a tool is not an object');
  const slug = needString(v, 'slug', 'a tool');
  if (!isRecord(v.inputSchema)) return bad(`the tool ${slug} has no inputSchema object`);
  if (!isRecord(v.annotations)) return bad(`the tool ${slug} has no annotations object`);
  const annotations: ComposioToolAnnotations = {};
  for (const hint of HINTS) {
    const h = v.annotations[hint];
    if (typeof h === 'boolean') annotations[hint] = h;
  }
  return {
    slug,
    toolkit: needString(v, 'toolkit', 'a tool'),
    name: typeof v.name === 'string' ? v.name : slug,
    version: needString(v, 'version', `the tool ${slug}`),
    description: typeof v.description === 'string' ? v.description : '',
    inputSchema: v.inputSchema,
    tags: strings(v.tags),
    annotations,
    fingerprint: needString(v, 'fingerprint', 'a tool'),
  };
}

function parseExcluded(v: unknown, withToolkit: boolean): { slug: string; toolkit: string; matched: string[] } {
  if (!isRecord(v) || !Array.isArray(v.matched)) return bad('an excluded entry has no matched list');
  return {
    slug: needString(v, 'slug', 'an excluded entry'),
    toolkit: withToolkit ? needString(v, 'toolkit', 'an excluded tool') : '',
    matched: strings(v.matched),
  };
}

/** Validates the shape; anything else (bad JSON included) is a ComposioSnapshotError. */
export function parseCatalogSnapshot(text: string): ComposioCatalogSnapshot {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ComposioSnapshotError('the Composio catalog snapshot is not JSON');
  }
  if (!isRecord(v)) return bad('not an object');
  const o: Record<string, unknown> = v;
  if (o.format !== 1) return bad('format is not 1');
  const list = (key: string): unknown[] => {
    const a = o[key];
    return Array.isArray(a) ? (a as unknown[]) : bad(`${key} is not an array`);
  };
  for (const key of ['toolkits', 'tools', 'excludedToolkits', 'excludedTools']) list(key);
  return {
    format: 1,
    fetchedOn: needString(o, 'fetchedOn', 'the snapshot'),
    sdkVersion: needString(o, 'sdkVersion', 'the snapshot'),
    toolkits: list('toolkits').map(parseToolkit),
    tools: list('tools').map(parseTool),
    excludedToolkits: list('excludedToolkits').map((e) => {
      const { slug, matched } = parseExcluded(e, false);
      return { slug, matched };
    }),
    excludedTools: list('excludedTools').map((e) => parseExcluded(e, true)),
  };
}

/** The committed snapshot next to this module. A missing or malformed file is a ComposioSnapshotError. */
export function loadCommittedSnapshot(): ComposioCatalogSnapshot {
  let text: string;
  try {
    text = readFileSync(fileURLToPath(new URL('./catalog.snapshot.json', import.meta.url)), 'utf8');
  } catch (e) {
    const code = isRecord(e) && typeof e.code === 'string' ? e.code : 'unreadable';
    throw new ComposioSnapshotError(`the committed Composio catalog snapshot cannot be read (${code})`);
  }
  return parseCatalogSnapshot(text);
}

/** Only (toolkit, slug) pairs the snapshot holds; input order, de-duplicated. Live slugs are never trusted. */
export function snapshotOfferable(
  snapshot: ComposioCatalogSnapshot,
  toolkit: string,
  liveSlugs: readonly string[],
): string[] {
  const held = new Set(snapshot.tools.filter((t) => t.toolkit === toolkit).map((t) => t.slug));
  const out: string[] = [];
  for (const s of liveSlugs as readonly unknown[]) {
    if (typeof s === 'string' && held.has(s) && !out.includes(s)) out.push(s);
  }
  return out;
}
