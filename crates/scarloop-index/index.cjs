'use strict';
// The Node face of crates/scarloop-index. `load()` opens the napi addon; `toCodeMap(index)` returns X4's `CodeMap` shape
// so CE-1's `findSymbol` and `repoMapItems` take it unchanged. A missing or unloadable addon throws
// SCARLOOP_INDEX_UNAVAILABLE: never an empty index.
const path = require('node:path');

class IndexUnavailable extends Error {
  constructor(where, cause) {
    super(`SCARLOOP_INDEX_UNAVAILABLE: the scarloop-index addon could not be loaded from ${where}: ${cause && cause.message}`);
    this.code = 'SCARLOOP_INDEX_UNAVAILABLE';
  }
}

/** The addon file for this platform (`scarloop-index.darwin-arm64.node`, `scarloop-index.linux-x64.node`), else the plain name. */
function defaultAddonPath() {
  const named = path.join(__dirname, `scarloop-index.${process.platform}-${process.arch}.node`);
  return require('node:fs').existsSync(named) ? named : path.join(__dirname, 'scarloop-index.node');
}

function load(addonPath = process.env.SCARLOOP_INDEX_ADDON || defaultAddonPath()) {
  let addon;
  try {
    addon = require(addonPath);
  } catch (e) {
    throw new IndexUnavailable(addonPath, e);
  }
  if (typeof addon.indexRepo !== 'function' || typeof addon.repoMap !== 'function') {
    throw new IndexUnavailable(addonPath, new Error('indexRepo/repoMap missing'));
  }
  return {
    indexRepo: (root) => JSON.parse(addon.indexRepo(String(root))),
    repoMap: (root, budget) => JSON.parse(addon.repoMap(String(root), budget >>> 0)),
    // Files already in memory, `[{ path, text }]` -> `{ files, edges, elapsedMs }`. An addon built before has no
    // indexFiles: that is unavailable too, never an empty index.
    indexFiles: (files) => {
      if (typeof addon.indexFiles !== 'function') throw new IndexUnavailable(addonPath, new Error('indexFiles missing: rebuild the addon'));
      return JSON.parse(addon.indexFiles(JSON.stringify(files)));
    },
    // Window statistics for the BM25 ranker, `{ docCount, totalLen, df, windows }`. Missing in an older addon:
    // unavailable.
    bm25Windows: (texts, terms, chunkLines, chunkStride) => {
      if (typeof addon.bm25Windows !== 'function') throw new IndexUnavailable(addonPath, new Error('bm25Windows missing: rebuild the addon'));
      return JSON.parse(addon.bm25Windows(texts, terms, chunkLines >>> 0, chunkStride >>> 0));
    },
    // GR-COMM-1 communities. `edges` is a Uint32Array of [from, to, ...] node indices (4294967295 = unknown node).
    communityGroups: (n, edges, maxLevels, maxGroups) => {
      if (typeof addon.communityGroups !== 'function') throw new IndexUnavailable(addonPath, new Error('communityGroups missing: rebuild the addon'));
      return addon.communityGroups(n >>> 0, edges, maxLevels >>> 0, maxGroups >>> 0);
    },
  };
}

/**
 * X4's CodeMap from an index: `files` keyed by path with the fields `findSymbol` and `repoMapItems`
 * read, and `importedBy` from `resolved` edges ({ from, to }[]) when the caller has them.
 */
function toCodeMap(index, resolved = []) {
  const files = new Map();
  for (const f of index.files) {
    files.set(f.path, {
      path: f.path,
      symbols: f.symbols,
      imports: [],
      external: [],
      unresolved: [],
      uncertainImports: [],
      isTest: f.isTest,
      symbolsTruncated: f.symbolsTruncated,
      uncertain: f.error ? 'parse_failed' : null,
      error: f.error,
      targetReasons: [],
    });
  }
  const importedBy = new Map();
  for (const e of resolved) {
    const edge = { from: e.from, to: e.to, line: e.line ?? 1, specifier: e.specifier ?? '', provenance: 'extracted' };
    files.get(e.from)?.imports.push(edge);
    importedBy.set(e.to, [...(importedBy.get(e.to) ?? []), edge]);
  }
  return { files, importedBy };
}

module.exports = { load, toCodeMap, IndexUnavailable };
