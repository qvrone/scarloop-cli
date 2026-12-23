// One loader for the Rust addon (crates/scarloop-index, napi) for the callers that need one function from it (the BM25
// window counter, the GraphRAG community detector). It finds the addon the way code-map loader does:
// SCARLOOP_INDEX_ADDON, else crates/scarloop-index/scarloop-index.<platform>-<arch>.node, else scarloop-index.node, walking up
// from this file to the repository root; SCARLOOP_NATIVE_INDEX=off switches every native path off.
//
// This module only finds and loads. What a caller does when the addon is unavailable (fall back to TypeScript,
// say why to a sink, say why in its result) is the caller's rule, so that no fallback can be silent by default.

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type AddonProblem = 'disabled_by_env' | 'addon_not_found' | 'addon_load_failed' | 'addon_missing_function';

export interface AddonLocation {
  /** The addon file itself (tests). Default: crates/scarloop-index next to this repository's root. */
  addonPath?: string;
  /** Read instead of process.env (tests). */
  env?: Record<string, string | undefined>;
}

export type AddonLoad<T> = { status: 'loaded'; name: string; fn: T } | { status: 'unavailable'; reason: AddonProblem; detail: string };

const here = dirname(fileURLToPath(import.meta.url));

/** The repository's crates/scarloop-index folder, found by walking up from this file (src/ and dist/ sit at the same depth). */
function addonDir(): string | null {
  for (let dir = here, i = 0; i < 8; i++, dir = dirname(dir)) {
    const candidate = join(dir, 'crates', 'scarloop-index');
    if (existsSync(join(candidate, 'index.cjs'))) return candidate;
  }
  return null;
}

function defaultAddonPath(): string | null {
  const dir = addonDir();
  if (dir === null) return null;
  for (const name of [`scarloop-index.${process.platform}-${process.arch}.node`, 'scarloop-index.node']) {
    if (existsSync(join(dir, name))) return join(dir, name);
  }
  return null;
}

const modules = new Map<string, { module: Record<string, unknown> } | { error: string }>();

/** Test hook: forget loaded addons. */
export function resetIndexAddonCache(): void {
  modules.clear();
}

/** The addon's function `fnName`, or why it cannot be used. Never throws. */
export function loadIndexAddonFunction<T>(fnName: string, location: AddonLocation = {}): AddonLoad<T> {
  const env = location.env ?? process.env;
  if (env.SCARLOOP_NATIVE_INDEX === 'off') return { status: 'unavailable', reason: 'disabled_by_env', detail: 'SCARLOOP_NATIVE_INDEX=off' };
  const path = location.addonPath ?? env.SCARLOOP_INDEX_ADDON ?? defaultAddonPath();
  if (path === null || path === undefined || !existsSync(path)) {
    return { status: 'unavailable', reason: 'addon_not_found', detail: `no scarloop-index addon for ${process.platform}-${process.arch}${path ? ` at ${basename(path)}` : ''}; build it with node crates/scarloop-index/build-addon.cjs` };
  }
  let entry = modules.get(path);
  if (!entry) {
    try {
      entry = { module: createRequire(import.meta.url)(path) as Record<string, unknown> };
    } catch (e) {
      entry = { error: `${basename(path)}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400) };
    }
    modules.set(path, entry);
  }
  if ('error' in entry) return { status: 'unavailable', reason: 'addon_load_failed', detail: entry.error };
  const fn = entry.module[fnName];
  if (typeof fn !== 'function') {
    return { status: 'unavailable', reason: 'addon_missing_function', detail: `${basename(path)} has no ${fnName}: rebuild it with node crates/scarloop-index/build-addon.cjs` };
  }
  return { status: 'loaded', name: basename(path), fn: fn as T };
}

// A missing or unloadable addon is reported ONCE per process for each (component, reason), not on every call: on a
// server where the addon is absent every find_symbol and every BM25 query would otherwise log the same line. The
// per-call honesty stays in the result (`provenance` / `status`); only the log line is deduplicated.
const warned = new Set<string>();

/** The components that fall back to TypeScript when the addon is unavailable. */
export type NativeComponent = 'code-map' | 'bm25' | 'graphrag';

/** Every fallback reason any component reports (a closed set of codes). */
export type NativeWarnReason = 'disabled_by_env' | 'addon_not_found' | 'addon_load_failed' | 'addon_missing_function' | 'addon_predates_bm25' | 'addon_predates_index_files' | 'addon_predates_communities' | 'addon_call_failed';

/**
 * Wave B round 3: the fallback warning logs a fixed reason code, never the failure's raw detail (a load error or a
 * file path). Each warning is a literal; the detail stays on the result's own provenance, not in the log.
 */
const NATIVE_WARNINGS: Readonly<Record<NativeComponent, Readonly<Record<NativeWarnReason, () => void>>>> = {
  'code-map': {
    disabled_by_env: () => console.warn('[code-map] Rust indexer unavailable (disabled_by_env), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_not_found: () => console.warn('[code-map] Rust indexer unavailable (addon_not_found), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_load_failed: () => console.warn('[code-map] Rust indexer unavailable (addon_load_failed), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_missing_function: () => console.warn('[code-map] Rust indexer unavailable (addon_missing_function), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_predates_bm25: () => console.warn('[code-map] Rust indexer unavailable (addon_predates_bm25), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_predates_index_files: () => console.warn('[code-map] Rust indexer unavailable (addon_predates_index_files), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_predates_communities: () => console.warn('[code-map] Rust indexer unavailable (addon_predates_communities), using the TypeScript path (logged once per process; each result names its indexer)'),
    addon_call_failed: () => console.warn('[code-map] Rust indexer unavailable (addon_call_failed), using the TypeScript path (logged once per process; each result names its indexer)'),
  },
  'bm25': {
    disabled_by_env: () => console.warn('[bm25] Rust ranker unavailable (disabled_by_env), using the TypeScript path (logged once per process)'),
    addon_not_found: () => console.warn('[bm25] Rust ranker unavailable (addon_not_found), using the TypeScript path (logged once per process)'),
    addon_load_failed: () => console.warn('[bm25] Rust ranker unavailable (addon_load_failed), using the TypeScript path (logged once per process)'),
    addon_missing_function: () => console.warn('[bm25] Rust ranker unavailable (addon_missing_function), using the TypeScript path (logged once per process)'),
    addon_predates_bm25: () => console.warn('[bm25] Rust ranker unavailable (addon_predates_bm25), using the TypeScript path (logged once per process)'),
    addon_predates_index_files: () => console.warn('[bm25] Rust ranker unavailable (addon_predates_index_files), using the TypeScript path (logged once per process)'),
    addon_predates_communities: () => console.warn('[bm25] Rust ranker unavailable (addon_predates_communities), using the TypeScript path (logged once per process)'),
    addon_call_failed: () => console.warn('[bm25] Rust ranker unavailable (addon_call_failed), using the TypeScript path (logged once per process)'),
  },
  'graphrag': {
    disabled_by_env: () => console.warn('[graphrag] Rust clustering unavailable (disabled_by_env), using the TypeScript path (logged once per process)'),
    addon_not_found: () => console.warn('[graphrag] Rust clustering unavailable (addon_not_found), using the TypeScript path (logged once per process)'),
    addon_load_failed: () => console.warn('[graphrag] Rust clustering unavailable (addon_load_failed), using the TypeScript path (logged once per process)'),
    addon_missing_function: () => console.warn('[graphrag] Rust clustering unavailable (addon_missing_function), using the TypeScript path (logged once per process)'),
    addon_predates_bm25: () => console.warn('[graphrag] Rust clustering unavailable (addon_predates_bm25), using the TypeScript path (logged once per process)'),
    addon_predates_index_files: () => console.warn('[graphrag] Rust clustering unavailable (addon_predates_index_files), using the TypeScript path (logged once per process)'),
    addon_predates_communities: () => console.warn('[graphrag] Rust clustering unavailable (addon_predates_communities), using the TypeScript path (logged once per process)'),
    addon_call_failed: () => console.warn('[graphrag] Rust clustering unavailable (addon_call_failed), using the TypeScript path (logged once per process)'),
  },
};

/** Warns the first time (component, reason) is seen in this process; returns whether it logged. */
export function warnNativeOnce(component: NativeComponent, reason: NativeWarnReason): boolean {
  const key = `${component}:${reason}`;
  if (warned.has(key)) return false;
  warned.add(key);
  NATIVE_WARNINGS[component][reason]();
  return true;
}

/** Test hook: forget which native fallbacks were already logged. */
export function resetNativeWarnings(): void {
  warned.clear();
}
