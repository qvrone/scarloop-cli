// Folder snapshots and repository revisions: the pure rules. No I/O here: the store, the API and the browser planner
// all decide paths, exclusions and status through these.

import { createHash } from 'node:crypto';
import { CONTEXT_SOURCE_LIMITS, classifySourceFile } from './limits.js';
import type { RepoTreeEntry } from './repository-port.js';

const L = CONTEXT_SOURCE_LIMITS;

export const COLLECTION_LIMITS = {
  maxUsableMembers: L.maxFilesPerCollection,
  maxUsableBytes: L.maxCollectionBytes,
  maxListedEntries: 2000,
  maxCollectionsPerConversation: 5,
  maxRetainedRevisions: 2,
  maxUnassignedMemberSources: 400,
  /** A member upload no live revision lists is reclaimed this long after it was created (attempt 2). */
  memberAssignmentTtlMs: 3_600_000,
  maxRefChars: 255,
  repositoryImportDeadlineMs: 120_000,
  repositoryFetchConcurrency: 4,
  repositoryFetchTimeoutMs: 10_000,
  maxTreeResponseBytes: 8_388_608,
  maxMembersPage: 200,
} as const;

export type MemberOutcome = 'usable' | 'excluded' | 'failed';
export type RevisionStatus = 'complete' | 'partial' | 'failed';
export type PolicyExclusion = 'forbidden_metadata' | 'secret_file' | 'ignored' | 'unsupported_format';

/** What a browser may say about a file it did not upload. */
export const SKIP_REASONS = [
  'too_large',
  'unsupported_format',
  'secret_file',
  'ignored',
  'empty',
  'binary_content',
  'invalid_utf8',
  'collection_limit',
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number] | 'upload_failed';

export const FORBIDDEN_METADATA_SEGMENTS: readonly string[] = ['.git', '.hg', '.svn'];
export const SECRET_SEGMENTS: readonly string[] = ['.ssh', '.aws', '.gnupg'];
export const IGNORED_SEGMENTS: readonly string[] = [
  'node_modules', '.next', '.turbo', 'dist', 'coverage', '__pycache__', '.venv', '.cache',
];

/**
 * A collection member path, refused rather than rewritten: rewriting `a/./b`
 * into `a/b` could merge two entries into one. The path that comes back is the
 * input, unchanged (AC-07).
 */
export function normalizeCollectionPath(raw: unknown): { ok: true; path: string } | { ok: false; reason: 'invalid_path' } {
  const bad = { ok: false, reason: 'invalid_path' } as const;
  if (typeof raw !== 'string') return bad;
  if (raw.length === 0 || raw.length > L.maxRelativePathChars) return bad;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return bad;
  if (raw.includes('\\')) return bad;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return bad;
  if (raw.normalize('NFC') !== raw) return bad;
  const segments = raw.split('/');
  if (segments.length > L.maxPathDepth) return bad;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return bad;
    if (Buffer.byteLength(segment, 'utf8') > L.maxFileNameBytes) return bad;
  }
  return { ok: true, path: raw };
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Policy exclusion of a normalized path, or null when the path may be used. */
export function collectionExclusion(path: string): PolicyExclusion | null {
  const segments = path.split('/');
  const dirs = segments.slice(0, -1);
  if (segments.some((s) => FORBIDDEN_METADATA_SEGMENTS.includes(s))) return 'forbidden_metadata';
  if (dirs.some((s) => SECRET_SEGMENTS.includes(s))) return 'secret_file';
  const byName = classifySourceFile(baseName(path), Uint8Array.of(0x20));
  if (byName.ok === false && byName.reason === 'secret_file') return 'secret_file';
  if (dirs.some((s) => IGNORED_SEGMENTS.includes(s))) return 'ignored';
  if (byName.ok === false && byName.reason === 'unsupported_format') return 'unsupported_format';
  return null;
}

/** Git's object id for a blob: SHA-1 of `blob <len>\0<bytes>`. */
export function gitBlobSha1(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

export function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

/** Complete only when every selected entry is usable and the listing was whole (AC-04). */
export function revisionStatus(c: { usable: number; selected: number; truncated: boolean }): RevisionStatus {
  if (c.usable === 0) return 'failed';
  if (c.usable === c.selected && !c.truncated) return 'complete';
  return 'partial';
}

export interface PlannedMember {
  path: string;
  outcome: MemberOutcome;
  reason: string | null;
  /** Set for usable members. */
  sourceSha256?: string | null;
  sourceId?: string | null;
  sizeBytes?: number | null;
  gitBlobSha?: string | null;
}

/** Same members, same digest, whatever order they arrived in. */
export function manifestDigest(members: readonly PlannedMember[]): string {
  const rows = members
    .map((m) => [m.path, m.outcome, m.reason, m.sourceSha256 ?? null, m.gitBlobSha ?? null] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export interface RepoCandidate {
  path: string;
  blobSha: string;
  size: number;
}

export interface RepoPlan {
  /** Every listed entry that is not a fetch candidate, already decided. */
  decided: PlannedMember[];
  candidates: RepoCandidate[];
  unlistedCount: number;
  truncated: boolean;
}

const FILE_MODES = new Set(['100644', '100755']);

/**
 * Decide each tree entry before anything is read. Symlinks and submodules are excluded here and therefore never
 * fetched or followed.
 */
export function planRepositoryEntries(entries: readonly RepoTreeEntry[], truncated: boolean): RepoPlan {
  const files = entries
    .filter((e) => e.type !== 'tree')
    .slice()
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const decided: PlannedMember[] = [];
  const candidates: RepoCandidate[] = [];
  let unlistedCount = 0;
  let usableBytes = 0;
  files.forEach((entry, index) => {
    if (index >= COLLECTION_LIMITS.maxListedEntries) {
      unlistedCount++;
      return;
    }
    const exclude = (reason: string, path = entry.path) => decided.push({ path, outcome: 'excluded', reason });
    const normalized = normalizeCollectionPath(entry.path);
    if (normalized.ok === false) return exclude('invalid_path', `<invalid>/${index}`);
    if (entry.type === 'commit') return exclude('submodule');
    if (entry.mode === '120000') return exclude('symlink');
    if (entry.type !== 'blob' || !FILE_MODES.has(entry.mode)) return exclude('unsupported_mode');
    const policy = collectionExclusion(entry.path);
    if (policy) return exclude(policy);
    const size = entry.size ?? -1;
    if (!Number.isSafeInteger(size) || size < 0) return exclude('unsupported_mode');
    if (size === 0) return exclude('empty');
    if (size > L.maxFileBytes) return exclude('too_large');
    if (
      candidates.length >= COLLECTION_LIMITS.maxUsableMembers ||
      usableBytes + size > COLLECTION_LIMITS.maxUsableBytes
    ) {
      return exclude('collection_limit');
    }
    usableBytes += size;
    candidates.push({ path: entry.path, blobSha: entry.sha, size });
  });
  return { decided, candidates, unlistedCount, truncated };
}
