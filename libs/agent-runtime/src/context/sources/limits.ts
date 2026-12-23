// Context sources: the formats and numbers every later slice (X1-X9) builds
// against. Pinned by evals/lanes/X/db5a3ba444/BAR.md §4; a different number
// elsewhere is a defect, so routes, workers and UI import these.

export const CONTEXT_SOURCE_LIMITS = {
  maxFileBytes: 1_048_576,
  maxFilesPerCollection: 200,
  maxCollectionBytes: 16_777_216,
  maxActiveSourcesPerConversation: 50,
  maxPendingIntentsPerConversation: 20,
  // Across all of one uploader's conversations: 2 × the per-conversation bound, so a conversation id chosen by the
  // caller cannot multiply the reservation.
  maxPendingIntentsPerUploader: 40,
  // Technical ceiling for bytes kept in Postgres, not a plan entitlement.
  maxWorkspaceSourceBytes: 268_435_456,
  maxFileNameBytes: 255,
  maxRelativePathChars: 512,
  maxPathDepth: 32,
  intentTtlMs: 900_000,
  transferTimeoutMs: 60_000,
  ingestDeadlineMs: 30_000,
  ingestLeaseMs: 60_000,
  ingestMaxAttempts: 3,
  maxConcurrentTransfersPerConversation: 3,
  maxReadSpanBytes: 65_536,
  maxPreviewBytes: 262_144,
  maxSearchResults: 50,
} as const;

export type SourceFormatKind = 'text' | 'markdown' | 'code' | 'config';

export const SUPPORTED_SOURCE_FORMATS: Readonly<Record<SourceFormatKind, readonly string[]>> = {
  // .csv: owner carve-out 2026-10-26 (SC-2 lane Z); CSV is UTF-8 text.
  text: ['.txt', '.log', '.csv'],
  markdown: ['.md', '.markdown'],
  code: [
    '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.rb',
    '.php', '.c', '.h', '.cpp', '.cs', '.swift', '.kt', '.sh', '.sql', '.css', '.html',
  ],
  config: ['.json', '.yaml', '.yml', '.toml'],
};

/** Readable files known by their exact base name, not an extension (AN-5: owners come from CODEOWNERS). */
export const SUPPORTED_SOURCE_NAMES: Readonly<Record<string, SourceFormatKind>> = {
  CODEOWNERS: 'text',
};

export type SourceRefusal =
  | 'secret_file'
  | 'unsupported_format'
  | 'empty'
  | 'too_large'
  | 'binary_content'
  | 'invalid_utf8';

export type SourceClassification =
  | { ok: true; kind: SourceFormatKind }
  | { ok: false; reason: SourceRefusal };

const SECRET_NAME = /^(\.env(\..*)?|id_rsa.*|.*\.(pem|key))$/i;

/**
 * Decide from the bytes and the base name alone whether a file is a supported
 * readable source. The client's declared media type is never consulted: a
 * renamed binary must be refused here, not "understood" later (AC-08).
 */
export function classifySourceFile(name: string, bytes: Uint8Array): SourceClassification {
  const base = name.split(/[\\/]/).pop() ?? '';
  if (SECRET_NAME.test(base)) return { ok: false, reason: 'secret_file' };

  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';
  const kind = Object.hasOwn(SUPPORTED_SOURCE_NAMES, base)
    ? SUPPORTED_SOURCE_NAMES[base]
    : (Object.keys(SUPPORTED_SOURCE_FORMATS) as SourceFormatKind[]).find((k) => SUPPORTED_SOURCE_FORMATS[k].includes(ext));
  if (!kind) return { ok: false, reason: 'unsupported_format' };

  if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
  if (bytes.byteLength > CONTEXT_SOURCE_LIMITS.maxFileBytes) return { ok: false, reason: 'too_large' };
  if (bytes.includes(0)) return { ok: false, reason: 'binary_content' };
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  }
  return { ok: true, kind };
}
