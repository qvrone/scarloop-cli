/**
 * Pure validation for paths relative to the sandbox workspace root.
 * No `..`, no absolute paths, no NUL, bounded length.
 */
import { IsolatedExecutionError } from './types.js';

const RELATIVE_PATH = /^[A-Za-z0-9._/-]+$/;
const MAX_PATH_LEN = 512;

/** Normalised relative path (no leading `./`, no empty segments). */
export function validateWorkspaceRelativePath(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_PATH_LEN) {
    throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'workspace path must be a non-empty relative path up to 512 characters');
  }
  if (input.includes('\0') || input.startsWith('/') || !RELATIVE_PATH.test(input)) {
    throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'workspace path must be a relative path of [A-Za-z0-9._/-]');
  }
  const segments = input.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'workspace path cannot contain ".."');
  }
  if (segments.length === 0) {
    throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'workspace path cannot be empty');
  }
  return segments.join('/');
}

/** Absolute path inside the container workspace for a validated relative path. */
export function workspaceAbsolutePath(relativePath: string, root = '/workspace'): string {
  const normalised = validateWorkspaceRelativePath(relativePath);
  return `${root}/${normalised}`;
}
