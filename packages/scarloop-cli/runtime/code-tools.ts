// code.search: code navigation for the agent over the Rust index (crates/scarloop-index): where a symbol is defined,
// which files import a file, and a ranked map of the repo. Read only. Every path it returns passes the same project
// boundary as file.read (protected paths never appear). A missing or broken index addon is an error
// (SCARLOOP_INDEX_UNAVAILABLE), never an empty answer.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
// @ts-ignore plain JS module shipped as is (src/)
import { resolveNative } from '../src/native.mjs';
import { insideProject, ProjectBoundaryError, type RootSource } from './coding-tools.js';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';

interface IndexSymbol { name: string; kind: string; line: number; exported: boolean }
/**
 * One file of the index (crates/scarloop-index): `symbolsTruncated` = only its first MAX_INDEX_SYMBOLS symbols are held
 * (MAX_SYMBOLS_PER_FILE); `error` = it was not parsed (`too_large`: over INDEX_PARSE_BYTES, MAX_PARSE_BYTES; else a
 * parse failure), so it holds no symbols and no imports. `language: null` = a file the index does not parse at all
 * (.md, .json): not a code file, never counted.
 */
interface IndexFile { path: string; isTest: boolean; symbols: IndexSymbol[]; imports: { specifier: string; line: number }[]; symbolsTruncated?: boolean; error?: string | null; language?: string | null }
interface RepoIndex { files: IndexFile[] }
interface RepoMap { files: { path: string; importedBy: number; isTest: boolean; symbols: string[] }[]; omitted: number; totalFiles: number; tokensUsed: number }
export interface CodeIndex { indexRepo(root: string): RepoIndex; repoMap(root: string, budget: number): RepoMap }

export const MAX_CODE_HITS = 100;
const CACHE_MS = 10_000;
/** The index's own limits (crates/scarloop-index/src/lib.rs MAX_SYMBOLS_PER_FILE, MAX_PARSE_BYTES). */
export const MAX_INDEX_SYMBOLS = 200;

/** The first 5 names, then how many more. */
const namedFirst = (paths: string[]) => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? `, … and ${paths.length - 5} more` : ''}`;

/**
 * What the index did NOT hold among the visible files, said with every definition and importers result. `what` =
 * 'symbols' or 'imports'. `missing` is true when some file's symbols (or imports) are not all held, so "no hits" is
 * not a proof the name is absent.
 */
export function indexCoverage(all: IndexFile[], what: 'symbols' | 'imports'): { line: string; missing: boolean } {
  // Code files only: an entry with `language: null` is a file the index never parses (.md, .json). N = the code files
  // whose symbols (imports) were searched, i.e. parsed; too-large and parse-error files are code files said apart.
  const files = all.filter((f) => f.language !== null);
  const parsed = files.filter((f) => !f.error);
  const cut = what === 'symbols' ? parsed.filter((f) => f.symbolsTruncated).map((f) => f.path) : [];
  const big = files.filter((f) => f.error === 'too_large').map((f) => f.path);
  const failed = files.filter((f) => f.error && f.error !== 'too_large').map((f) => f.path);
  let line = `searched the ${what} of ${parsed.length} code files`;
  if (cut.length) line += `; ${cut.length} files list only their first ${MAX_INDEX_SYMBOLS} symbols (${namedFirst(cut)})`;
  if (big.length) line += `; ${big.length} code files over 1 MiB are not parsed (${namedFirst(big)})`;
  if (failed.length) line += `; ${failed.length} files could not be parsed (${namedFirst(failed)})`;
  return { line, missing: cut.length + big.length + failed.length > 0 };
}

export const INDEX_FIX = 'build it: node crates/scarloop-index/build-addon.cjs (in a scarloop checkout), or install a release built with scripts/release.mjs --cargo';

type NativeResolved = { ok: boolean; mode?: string; path?: string; why?: string; variable?: string };
// dist/ (installed or staged) and runtime/ (checkout) both sit one folder below the version (or package) root.
const versionRoot = (): string => dirname(dirname(fileURLToPath(import.meta.url)));
const indexNodeRel = (): string => `crates/scarloop-index/scarloop-index.${process.platform}-${process.arch}.node`;

/** Where the code index addon (.node) is, as resolveNative says (for the doctor). */
export function indexAddonPath(env: Record<string, string | undefined> = process.env): NativeResolved {
  return resolveNative(versionRoot(), indexNodeRel(), env) as NativeResolved;
}

/**
 * The addon's Node face and the addon, both resolved by src/native.mjs resolveNative: inside an installed version
 * only, each checked against its release hash in native.json; a checkout's own build in dev. A missing, changed or
 * broken face or addon throws SCARLOOP_INDEX_UNAVAILABLE with the fix, never an empty index.
 */
export function loadCodeIndex(): CodeIndex {
  const req = createRequire(import.meta.url);
  const root = versionRoot();
  const face = resolveNative(root, 'crates/scarloop-index/index.cjs', process.env) as NativeResolved;
  const node = resolveNative(root, indexNodeRel(), process.env) as NativeResolved;
  if (!face.ok || !face.path) throw indexUnavailable(face.why ?? 'no scarloop-index face');
  if (!node.ok || !node.path) throw indexUnavailable(node.why ?? 'no scarloop-index addon');
  try {
    return (req(face.path) as { load(p: string): CodeIndex }).load(node.path);
  } catch (e) {
    throw indexUnavailable(String((e as Error)?.message ?? e).split('\n')[0]);
  }
}

function indexUnavailable(why: string): Error {
  const head = why.startsWith('SCARLOOP_INDEX_UNAVAILABLE') ? why : `SCARLOOP_INDEX_UNAVAILABLE: ${why}`;
  return Object.assign(new Error(`${head}; ${INDEX_FIX}`), { code: 'SCARLOOP_INDEX_UNAVAILABLE' });
}

const RESOLVE_EXT = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.jsx', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
/** Paths a relative import specifier from `from` may name (the TS habit of writing .js for a .ts file included). */
export function importTargets(from: string, specifier: string): string[] {
  if (!specifier.startsWith('.')) return [];
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  const stem = base.replace(/\.(m|c)?jsx?$/, '');
  return [...new Set([...RESOLVE_EXT.map((e) => base + e), ...RESOLVE_EXT.map((e) => stem + e)])];
}

export function codeTools(getRoot: RootSource, loadIndex: () => CodeIndex = loadCodeIndex): ToolDefinition<any>[] {
  let index: CodeIndex | null = null;
  let cached: { root: string; at: number; repo: RepoIndex } | null = null;
  const rootNow = (): string => {
    const r = getRoot();
    if (!r) throw new ProjectBoundaryError('NO_PROJECT', 'no project folder is open: start scarloop inside the folder to work in');
    return realpathSync(r);
  };
  const visible = (root: string, p: string): boolean => { try { insideProject(root, p); return true; } catch { return false; } };
  const repoOf = (root: string): RepoIndex => {
    if (cached && cached.root === root && Date.now() - cached.at < CACHE_MS) return cached.repo;
    index ??= loadIndex();
    const repo = index.indexRepo(root);
    cached = { root, at: Date.now(), repo };
    return repo;
  };
  return [{
    name: 'code.search',
    description: 'Navigate the code without reading files. kind "definition": where a symbol (function, class, type, const) is '
      + 'defined (query = the name). kind "importers": which files import a file (path = that file). kind "map": the most '
      + 'imported files of the project with their symbols (budget = tokens, default 2000). Plain text search is file.search.',
    argsSchema: z.object({
      kind: z.enum(['definition', 'importers', 'map']),
      query: z.string().min(1).max(200).optional(),
      path: z.string().min(1).max(500).optional(),
      budget: z.number().int().min(200).max(8000).optional(),
      workspaceId: z.string().optional(), workspace_id: z.string().optional(),
    }).strict().superRefine((a, ctx) => {
      // Parse-time boundary check, the one file.write has: a refused path is DENIED with the reason, not a READ line.
      if (a.path === undefined) return;
      try { insideProject(rootNow(), a.path); } catch (e) { ctx.addIssue({ code: 'custom', message: (e as Error).message }); }
    }) as unknown as ToolDefinition['argsSchema'],
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 30_000, resultBudgetChars: 24_000,
    handler: async ({ args: a }: { args: { kind: 'definition' | 'importers' | 'map'; query?: string; path?: string; budget?: number } }) => {
      const root = rootNow();
      if (a.kind === 'map') {
        index ??= loadIndex();
        const m = index.repoMap(root, a.budget ?? 2000);
        const files = m.files.filter((f) => visible(root, f.path));
        return { kind: 'map', files, omitted: m.omitted + (m.files.length - files.length), totalFiles: m.totalFiles };
      }
      const repo = repoOf(root);
      if (a.kind === 'definition') {
        if (!a.query) throw new ProjectBoundaryError('NOT_FOUND', 'kind "definition" needs query: the symbol name');
        const q = a.query;
        const exact: object[] = [];
        const near: object[] = [];
        // F1: every partial match is counted (at most MAX_CODE_HITS kept), so a cut partial list says truncated.
        let nearCount = 0;
        const lower = q.toLowerCase();
        const shown = repo.files.filter((f) => visible(root, f.path));
        for (const f of shown) {
          for (const s of f.symbols ?? []) {
            const hit = { path: f.path, line: s.line, name: s.name, kind: s.kind, exported: s.exported, test: f.isTest };
            if (s.name === q) exact.push(hit);
            else if (s.name.toLowerCase().includes(lower)) { nearCount++; if (near.length < MAX_CODE_HITS) near.push(hit); }
          }
        }
        const hits = (exact.length ? exact : near).slice(0, MAX_CODE_HITS);
        const matches = exact.length ? exact.length : nearCount;
        const cov = indexCoverage(shown, 'symbols');
        const partial = hits.length === 0 && cov.missing;
        return { coverage: (partial ? 'no definition found in what the index holds: ' : '') + cov.line, ...(partial ? { complete: false } : {}),
          kind: 'definition', query: q, match: exact.length ? 'exact' : 'partial', hits, truncated: matches > MAX_CODE_HITS, matches };
      }
      if (!a.path) throw new ProjectBoundaryError('NOT_FOUND', 'kind "importers" needs path: the imported file');
      const target = insideProject(root, a.path).rel;
      const hits: { path: string; line: number; specifier: string }[] = [];
      const shown = repo.files.filter((f) => visible(root, f.path));
      for (const f of shown) {
        if (hits.length >= MAX_CODE_HITS) continue;
        for (const imp of f.imports ?? []) if (importTargets(f.path, imp.specifier).includes(target)) hits.push({ path: f.path, line: imp.line, specifier: imp.specifier });
      }
      const cov = indexCoverage(shown, 'imports');
      const partial = hits.length === 0 && cov.missing;
      return { coverage: (partial ? 'no importer found in what the index holds: ' : '') + cov.line, ...(partial ? { complete: false } : {}),
        kind: 'importers', path: target, hits, truncated: hits.length >= MAX_CODE_HITS };
    },
  }];
}
