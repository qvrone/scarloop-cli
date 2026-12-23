/**
 * The RLM (FW-2's `rlm_query`) offered to the factory's coding model for large reads (BAR
 * `evals/lanes/P/e82215cde3/BAR.md`).
 *
 * The coding editor (`coding-worker/model-editor.ts`) holds a `CodingLargeReads` when the RLM is on. A file or log
 * above `largeReadBytes` is then never put into the coding model's prompt: the model asks `rlm_query` about it, and
 * the text goes from the build's sandbox straight into the RLM's own isolated sandbox. Every query is a call through
 * a ToolGateway (audited like any tool call), and spends the RLM tree's own allowance plus the caps here, apart from
 * the editor's tokens.
 */
import type { ToolGateway, ToolInvocationResult } from '../gateway.js';
import type { RunContext } from '../types.js';
import { normalizeRelPath } from '../coding-worker/coding-loop.js';
import { RLM_LIMITS } from './limits.js';
import { createRlmTool, RLM_TOOL_NAME, type RlmContextSource, type RlmToolDeps, type RlmToolValue } from './rlm-tool.js';

export const CODING_RLM_LIMITS = Object.freeze({
  /** A file or log above this many bytes is a large read: never inlined while the RLM is on. */
  largeReadBytes: 16 * 1024,
  queriesPerProposal: 3,
  queriesPerBuild: 12,
  /** `repo_tree`: files read at most, and the text cap (the RLM's own context limit). */
  treeFiles: 400,
  treeBytes: RLM_LIMITS.contextBytes,
  /** A ranged `read_file` while the RLM is on. */
  rangeLines: 400,
});

export type CodingReadTarget = { kind: 'file'; path: string } | { kind: 'tree'; under?: string } | { kind: 'check_log' };

/** The workspace view the sources read: the editor's own read-only view (`EditorWorkspace`). */
export interface CodingReadWorkspace {
  listFiles(): Promise<{ paths: string[]; truncated: boolean }>;
  readFile(path: string, maxBytes: number): Promise<{ text: string | null; sha256: string; byteLength: number }>;
}

export interface CodingRlmQueryRecord {
  target: CodingReadTarget;
  outcome: 'answered' | 'failed' | 'refused';
  treeId?: string;
  spend?: { tokens: number; micros: number };
  code?: string;
}

/** `evidence/rlm-reads.json`: what the build's coding model sent to the RLM, and what it was kept from inlining. */
export interface CodingRlmRecord {
  schema: 'coding-rlm-reads';
  version: 1;
  largeReadBytes: number;
  queries: CodingRlmQueryRecord[];
  withheld: { what: string; bytes: number }[];
  spend: { tokens: number; micros: number };
}

export type CodingRlmAnswer = { answer: string; treeId: string; spend: { tokens: number; micros: number } } | { error: string };

/** What the coding editor uses. */
export interface CodingLargeReads {
  readonly largeReadBytes: number;
  /** Resets the per-proposal query count. */
  beginProposal(): void;
  /** One `rlm_query` through the gateway. A refusal or a stopped tree is returned as `{error}` (a code), never thrown. */
  query(input: { question: string; target: CodingReadTarget; log: string }): Promise<CodingRlmAnswer>;
  /** Notes a large read kept out of the prompt. */
  withheld(what: string, bytes: number): void;
  record(): CodingRlmRecord;
}

export interface CodingLargeReadsDeps {
  /** FW-2's tool deps (isolated sandbox, tree ledger, sub-call runtime); the sources are this module's. */
  rlm: Omit<RlmToolDeps, 'sources'>;
  /** A gateway made for this build (its audit sink, workspace assertion); `rlm_query` is registered on it here. */
  gateway: ToolGateway;
  /** Runs each call in the workspace's database context (production: `runInWorkspace`). Default: as is. */
  scope?: <T>(fn: () => Promise<T>) => Promise<T>;
  runContext: RunContext;
  workspace: CodingReadWorkspace;
}

const describeTarget = (target: CodingReadTarget): { kind: string; ref: string } => {
  if (target.kind === 'file') return { kind: 'repo_file', ref: target.path };
  if (target.kind === 'tree') return { kind: 'repo_tree', ref: target.under ?? '.' };
  return { kind: 'check_log', ref: 'last' };
};

/** `repo_tree`: every text file under `under` ('.' = the whole workspace), each with a header, up to the limits. */
export async function readTree(workspace: CodingReadWorkspace, under: string, limits: { treeFiles: number; treeBytes: number } = CODING_RLM_LIMITS): Promise<string> {
  const prefix = under === '.' ? null : under.replace(/\/+$/, '');
  if (prefix !== null && normalizeRelPath(prefix) === null) throw new Error('bad directory');
  const listed = await workspace.listFiles();
  const paths = listed.paths.filter((p) => prefix === null || p === prefix || p.startsWith(`${prefix}/`)).sort();
  if (paths.length === 0) throw new Error('no files');
  const parts: string[] = [];
  let bytes = 0;
  let read = 0;
  const skipped: string[] = [];
  for (const path of paths) {
    if (read >= limits.treeFiles) { skipped.push(`${paths.length - read} more files (file limit)`); break; }
    const room = limits.treeBytes - bytes;
    if (room <= 0) { skipped.push(`${paths.length - read} more files (size limit)`); break; }
    read += 1;
    let file: { text: string | null };
    try {
      file = await workspace.readFile(path, room);
    } catch {
      skipped.push(`${path} (too large or unreadable)`);
      continue;
    }
    if (file.text === null) continue;
    const part = `=== ${path} ===\n${file.text}\n`;
    const size = Buffer.byteLength(part, 'utf8');
    if (size > room) { skipped.push(`${path} (size limit)`); continue; }
    parts.push(part);
    bytes += size;
  }
  const header = `Files under ${under}: ${paths.length}${listed.truncated ? ' (listing truncated)' : ''}.` +
    (skipped.length ? ` Not included: ${skipped.slice(0, 20).join('; ')}.` : '');
  const text = `${header}\n${parts.join('')}`;
  // The header can only push past the cap by its own length; the RLM refuses above its limit, so keep under it.
  return Buffer.byteLength(text, 'utf8') > limits.treeBytes ? parts.join('') : text;
}

export function createCodingLargeReads(deps: CodingLargeReadsDeps): CodingLargeReads {
  let log = '';
  const sources: RlmContextSource[] = [
    {
      kind: 'repo_file',
      describe: 'ref is a workspace-relative file path in the build checkout',
      resolve: async (ref) => {
        if (normalizeRelPath(ref) === null) throw new Error('bad path');
        const file = await deps.workspace.readFile(ref, RLM_LIMITS.contextBytes);
        if (file.text === null) throw new Error('binary');
        return file.text;
      },
    },
    {
      kind: 'repo_tree',
      describe: 'ref is a workspace-relative directory ("." for the whole repository); every text file under it',
      resolve: async (ref) => readTree(deps.workspace, ref),
    },
    {
      kind: 'check_log',
      describe: 'ref "last": the whole output of the last failing check',
      resolve: async (ref) => {
        if (ref !== 'last' || log.length === 0) throw new Error('no log');
        return log;
      },
    },
  ];
  deps.gateway.register(createRlmTool({ ...deps.rlm, sources }));
  const scope = deps.scope ?? (<T>(fn: () => Promise<T>) => fn());

  const queries: CodingRlmQueryRecord[] = [];
  const withheld: { what: string; bytes: number }[] = [];
  let inProposal = 0;

  return {
    largeReadBytes: CODING_RLM_LIMITS.largeReadBytes,
    beginProposal() { inProposal = 0; },
    withheld(what, bytes) { withheld.push({ what, bytes }); },
    async query({ question, target, log: current }) {
      if (inProposal >= CODING_RLM_LIMITS.queriesPerProposal || queries.length >= CODING_RLM_LIMITS.queriesPerBuild) {
        queries.push({ target, outcome: 'refused', code: 'RLM_QUERY_CAP' });
        return { error: 'RLM_QUERY_CAP: no more rlm_query calls in this build step; propose edits with what you have' };
      }
      inProposal += 1;
      log = current;
      let result: ToolInvocationResult;
      try {
        result = await scope(() => deps.gateway.invoke(RLM_TOOL_NAME, { question, source: describeTarget(target) }, deps.runContext));
      } catch (error) {
        // The gateway's own refusals (rate limit, argument checks) throw; they are the model's to read, never a crash.
        const code = `RLM_GATEWAY_REFUSED: ${error instanceof Error ? error.message.slice(0, 160) : 'refused'}`;
        queries.push({ target, outcome: 'refused', code });
        return { error: code };
      }
      if (result.outcome === 'success') {
        const value = result.value as RlmToolValue;
        queries.push({ target, outcome: 'answered', treeId: value.treeId, spend: value.spend });
        return { answer: value.answer, treeId: value.treeId, spend: value.spend };
      }
      const code = result.outcome === 'failure' || result.outcome === 'escalated' ? result.error
        : result.outcome === 'blocked' ? (result.code ?? result.reason) : 'RLM_REPLAYED';
      const short = String(code).replace(/^rlm_query stopped: /, '').slice(0, 200);
      queries.push({ target, outcome: 'failed', code: short });
      return { error: short };
    },
    record() {
      const spend = queries.reduce((sum, q) => ({ tokens: sum.tokens + (q.spend?.tokens ?? 0), micros: sum.micros + (q.spend?.micros ?? 0) }), { tokens: 0, micros: 0 });
      return {
        schema: 'coding-rlm-reads', version: 1, largeReadBytes: CODING_RLM_LIMITS.largeReadBytes,
        queries: queries.map((q) => ({ ...q })), withheld: withheld.map((w) => ({ ...w })), spend,
      };
    },
  };
}
