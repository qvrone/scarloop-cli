/**
 * 2 typed repository tools, confined to the session's P5 sandbox.
 *
 *   repo.search       bounded literal search (never follows links)
 *   repo.read_file    one file, with the sha256 later edits must name
 *   repo.create_file  new file only; refuses an existing path
 *   repo.edit_file    replace exactly one occurrence of `oldText`, and only
 *                     if the file still hashes to `expectedSha256`
 *
 * The sandbox comes from the server-owned session binding, never from tool
 * arguments --- same contract as `sandbox.exec`. Every path rule (no `.git`,
 * no symlink, no nested repository, no escape) is enforced inside the sandbox
 * by `workspace-write.ts` / `workspace-artifact.ts`; this layer adds the edit
 * semantics and refuses early so a bad call never reaches the provider.
 *
 * An edit cannot apply twice: the second call names a hash the file no longer
 * has. Deletion, renames and mode changes are deliberately not offered.
 */
import { z } from 'zod';
import type { ToolGateway } from '../gateway.js';
import type { RunContext, ToolDefinition } from '../types.js';
import {
  IsolatedExecutionError,
  type IsolatedExecutionProvider,
  type WorkspaceEditingSandbox,
} from '../isolated-execution/types.js';

export const REPO_SEARCH_TOOL_NAME = 'repo.search';
export const REPO_READ_FILE_TOOL_NAME = 'repo.read_file';
export const REPO_CREATE_FILE_TOOL_NAME = 'repo.create_file';
export const REPO_EDIT_FILE_TOOL_NAME = 'repo.edit_file';

/** Text handed back to the model per read. Larger files are reported, not returned. */
export const MAX_READ_TEXT_BYTES = 256 * 1024;
export const MAX_WRITE_TEXT_BYTES = 1024 * 1024;

export interface RepositorySandboxBinding {
  workspaceId: string;
  sessionId: string;
  sandbox: WorkspaceEditingSandbox;
}

export interface RepositoryToolDependencies {
  provider: IsolatedExecutionProvider;
  /** Server-owned mapping. Never select a sandbox from tool arguments. */
  resolveSandbox(input: { workspaceId: string; sessionId: string }): Promise<RepositorySandboxBinding | undefined>;
}

export type RepositoryToolErrorCode =
  | 'EDIT_NOT_FOUND'
  | 'EDIT_AMBIGUOUS'
  | 'EDIT_NO_CHANGE'
  | 'BINARY_FILE'
  | 'STALE_REVISION'
  | 'CONTENT_TOO_LARGE';

export class RepositoryToolError extends Error {
  constructor(readonly code: RepositoryToolErrorCode, message: string) {
    super(message);
    this.name = 'RepositoryToolError';
  }
}

// ToolGateway supplies both from RunContext after discarding caller values.
const trusted = { workspaceId: z.string().min(1), workspace_id: z.string().min(1) };
const path = z.string().min(1).max(512);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const SearchArgs = z.object({
  query: z.string().min(1).max(256),
  under: path.optional(),
  caseInsensitive: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(200).optional(),
  ...trusted,
}).strict();
const ReadArgs = z.object({ path, ...trusted }).strict();
const CreateArgs = z.object({ path, content: z.string().max(MAX_WRITE_TEXT_BYTES), ...trusted }).strict();
const EditArgs = z.object({
  path,
  expectedSha256: sha256,
  oldText: z.string().min(1).max(MAX_WRITE_TEXT_BYTES),
  newText: z.string().max(MAX_WRITE_TEXT_BYTES),
  ...trusted,
}).strict();

type Args<T extends z.ZodTypeAny> = z.infer<T> & Record<string, unknown>;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** UTF-8 text, or null for bytes a text edit must not touch (invalid UTF-8 or NUL). */
export function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Pure edit semantics: `oldText` must occur exactly once. Everything outside
 * the matched span is preserved byte for byte, including CRLF line endings.
 */
export function applyExactEdit(current: string, oldText: string, newText: string): string {
  if (!oldText) throw new RepositoryToolError('EDIT_NOT_FOUND', 'oldText must not be empty');
  const first = current.indexOf(oldText);
  if (first === -1) throw new RepositoryToolError('EDIT_NOT_FOUND', 'oldText does not occur in the file');
  if (current.indexOf(oldText, first + 1) !== -1) {
    throw new RepositoryToolError('EDIT_AMBIGUOUS', 'oldText occurs more than once; include more context');
  }
  if (oldText === newText) throw new RepositoryToolError('EDIT_NO_CHANGE', 'newText is identical to oldText');
  return current.slice(0, first) + newText + current.slice(first + oldText.length);
}

function assertProviderIsolation(provider: IsolatedExecutionProvider): void {
  if (provider.isolation !== 'container' && provider.isolation !== 'microvm') {
    throw new IsolatedExecutionError('PROVIDER_CONFIG_INVALID', 'repository tools require an isolated provider');
  }
}

async function boundSandbox(deps: RepositoryToolDependencies, context: RunContext): Promise<WorkspaceEditingSandbox> {
  const sessionId = context.sessionId;
  if (!sessionId || !context.workspaceId) {
    throw new IsolatedExecutionError('ARGUMENT_INVALID', 'repository tools require a trusted workspace and session');
  }
  assertProviderIsolation(deps.provider);
  let available = false;
  try { available = await deps.provider.health() === 'available'; }
  catch { /* A provider diagnostic may contain host details; fail with a stable message. */ }
  if (!available) throw new IsolatedExecutionError('PROVIDER_UNAVAILABLE', 'isolated provider is not available');
  const binding = await deps.resolveSandbox({ workspaceId: context.workspaceId, sessionId });
  if (!binding || binding.workspaceId !== context.workspaceId || binding.sessionId !== sessionId ||
      binding.sandbox.isolation !== deps.provider.isolation || binding.sandbox.state !== 'ready' ||
      typeof binding.sandbox.writeWorkspaceFile !== 'function' || typeof binding.sandbox.searchWorkspace !== 'function') {
    throw new IsolatedExecutionError('SANDBOX_POLICY_VIOLATION', 'no eligible sandbox is bound to this session');
  }
  return binding.sandbox;
}

export function createRepositoryTools(deps: RepositoryToolDependencies) {
  assertProviderIsolation(deps.provider);

  const search: ToolDefinition<Args<typeof SearchArgs>> = {
    name: REPO_SEARCH_TOOL_NAME,
    description: 'Search the session repository for a literal string. Skips .git and node_modules; never follows links.',
    argsSchema: SearchArgs,
    vendor: 'scarloop',
    riskClass: 'read',
    reversibility: 'reversible',
    timeoutMs: 70_000,
    handler: async ({ args, context }) => {
      const sandbox = await boundSandbox(deps, context);
      return sandbox.searchWorkspace(args.query, {
        under: args.under, caseInsensitive: args.caseInsensitive, maxResults: args.maxResults,
      });
    },
  };

  const read: ToolDefinition<Args<typeof ReadArgs>> = {
    name: REPO_READ_FILE_TOOL_NAME,
    description: 'Read one file from the session repository. Returns its sha256, which repo.edit_file requires.',
    argsSchema: ReadArgs,
    vendor: 'scarloop',
    riskClass: 'read',
    reversibility: 'reversible',
    timeoutMs: 70_000,
    handler: async ({ args, context }) => {
      const sandbox = await boundSandbox(deps, context);
      const file = await sandbox.collectWorkspaceFile(args.path);
      const text = file.byteLength <= MAX_READ_TEXT_BYTES ? decodeText(file.bytes) : null;
      return {
        path: file.relativePath,
        sha256: file.sha256,
        byteLength: file.byteLength,
        binary: decodeText(file.bytes) === null,
        truncated: file.byteLength > MAX_READ_TEXT_BYTES,
        ...(text === null ? {} : { text }),
      };
    },
  };

  const create: ToolDefinition<Args<typeof CreateArgs>> = {
    name: REPO_CREATE_FILE_TOOL_NAME,
    description: 'Create a new text file in the session repository. Refuses a path that already exists.',
    argsSchema: CreateArgs,
    vendor: 'scarloop',
    riskClass: 'reversible_write',
    reversibility: 'reversible',
    timeoutMs: 70_000,
    handler: async ({ args, context }) => {
      const content = Buffer.from(args.content, 'utf8');
      if (content.length > MAX_WRITE_TEXT_BYTES) throw new RepositoryToolError('CONTENT_TOO_LARGE', 'content exceeds 1 MiB');
      const sandbox = await boundSandbox(deps, context);
      const written = await sandbox.writeWorkspaceFile(args.path, content, { kind: 'create' });
      return { path: written.relativePath, sha256: written.sha256, byteLength: written.byteLength };
    },
  };

  const edit: ToolDefinition<Args<typeof EditArgs>> = {
    name: REPO_EDIT_FILE_TOOL_NAME,
    description: 'Replace exactly one occurrence of oldText with newText, only if the file still has expectedSha256 (from repo.read_file).',
    argsSchema: EditArgs,
    vendor: 'scarloop',
    riskClass: 'reversible_write',
    reversibility: 'reversible',
    timeoutMs: 130_000,
    handler: async ({ args, context }) => {
      const sandbox = await boundSandbox(deps, context);
      const file = await sandbox.collectWorkspaceFile(args.path, { maxBytes: MAX_WRITE_TEXT_BYTES });
      if (file.sha256 !== args.expectedSha256) {
        throw new RepositoryToolError('STALE_REVISION', 'the file changed since it was read; read it again');
      }
      const current = decodeText(file.bytes);
      if (current === null) throw new RepositoryToolError('BINARY_FILE', 'binary files cannot be text-edited');
      const next = Buffer.from(applyExactEdit(current, args.oldText, args.newText), 'utf8');
      if (next.length > MAX_WRITE_TEXT_BYTES) throw new RepositoryToolError('CONTENT_TOO_LARGE', 'edited file exceeds 1 MiB');
      // The sandbox re-checks the same hash atomically with the write, so a
      // change between this read and that write is refused, not overwritten.
      const written = await sandbox.writeWorkspaceFile(file.relativePath, next,
        { kind: 'replace', expectedSha256: args.expectedSha256 });
      return { path: written.relativePath, sha256: written.sha256, byteLength: written.byteLength, previousSha256: args.expectedSha256 };
    },
  };

  return { search, read, create, edit } as const;
}

export function registerRepositoryTools(gateway: ToolGateway, deps: RepositoryToolDependencies): void {
  const tools = createRepositoryTools(deps);
  gateway.register(tools.search);
  gateway.register(tools.read);
  gateway.register(tools.create);
  gateway.register(tools.edit);
}
