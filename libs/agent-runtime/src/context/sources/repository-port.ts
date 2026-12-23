// The seam a repository import reads through.
//
// The request names a project id, never a URL or a token: a recorded URL is
// not authority. `open` decides whether this actor may read this project's
// repository, and every read after it is by an immutable commit or blob id.

import type { SourceActor } from './source-store.js';

export interface RepoTreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size: number | null;
}

export type RepoErrorCode =
  | 'not_found'
  | 'not_connected'
  | 'unsupported_provider'
  | 'upstream_error'
  | 'upstream_timeout'
  | 'rate_limited'
  | 'too_large';

export class RepositoryError extends Error {
  constructor(
    readonly code: RepoErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'RepositoryError';
  }
}

const REPO_ERROR_CODES: readonly RepoErrorCode[] = [
  'not_found', 'not_connected', 'unsupported_provider', 'upstream_error', 'upstream_timeout', 'rate_limited', 'too_large',
];

/**
 * Structural, not instanceof: the backend adapter cannot import this package's
 * class (only the index is exported), so any Error named 'RepositoryError'
 * carrying a known code counts. Anything else is a bug and is rethrown.
 */
export function isRepositoryError(err: unknown): err is { name: 'RepositoryError'; code: RepoErrorCode } {
  if (!(err instanceof Error) || err.name !== 'RepositoryError') return false;
  return REPO_ERROR_CODES.includes((err as { code?: RepoErrorCode }).code as RepoErrorCode);
}

export interface RepositorySession {
  /** 'owner/repo', for display only. */
  label: string;
  /** Resolve a ref (null: the default branch head) to a commit id. */
  resolveCommit(ref: string | null): Promise<string>;
  listTree(commitSha: string): Promise<{ entries: RepoTreeEntry[]; truncated: boolean }>;
  readBlob(commitSha: string, path: string, blobSha: string): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface RepositorySnapshotPort {
  /** Throws RepositoryError('not_found' | 'not_connected' | …). */
  open(actor: SourceActor, projectId: string): Promise<RepositorySession>;
}
