export interface IndexSymbol { name: string; kind: 'function' | 'class' | 'const' | 'interface' | 'type' | 'enum' | 'def'; line: number; exported: boolean }
export interface IndexFile {
  path: string;
  language: 'typescript' | 'tsx' | 'javascript' | 'python' | 'rust' | 'go' | null;
  bytes: number;
  isTest: boolean;
  symbols: IndexSymbol[];
  symbolsTruncated: boolean;
  imports: { specifier: string; line: number }[];
  error: string | null;
}
export interface RepoIndex { root: string; files: IndexFile[]; elapsedMs: number }
export interface RepoMap {
  budget: number;
  files: { path: string; importedBy: number; isTest: boolean; symbols: string[] }[];
  omitted: number;
  totalFiles: number;
  tokensUsed: number;
}
export declare class IndexUnavailable extends Error { code: 'SCARLOOP_INDEX_UNAVAILABLE' }
export interface TextsIndex { files: IndexFile[]; edges: { from: string; to: string; line: number; specifier: string }[]; elapsedMs: number }
export declare function load(addonPath?: string): {
  indexRepo(root: string): RepoIndex;
  repoMap(root: string, budget: number): RepoMap;
  indexFiles(files: { path: string; text: string }[]): TextsIndex;
  /** `windows` rows are `[file, startLine, endLine, len, ...tf]`, only windows holding a query term. */
  bm25Windows(texts: string[], terms: string[], chunkLines: number, chunkStride: number): { docCount: number; totalLen: number; df: number[]; windows: number[][] };
  /** Flat `[groups, (members, ...memberIndices, inside, ...edgeIndices) per group]`. */
  communityGroups(n: number, edges: Uint32Array, maxLevels: number, maxGroups: number): Uint32Array;
};
export declare function toCodeMap(index: RepoIndex, resolved?: { from: string; to: string; line?: number; specifier?: string }[]): {
  files: Map<string, { path: string; symbols: IndexSymbol[]; isTest: boolean } & Record<string, unknown>>;
  importedBy: Map<string, { from: string; to: string; line: number; specifier: string; provenance: 'extracted' }[]>;
};
