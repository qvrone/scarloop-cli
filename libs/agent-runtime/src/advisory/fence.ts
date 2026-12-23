/**
 * The one trust rule for advisory text (a playbook, a repo instruction file).
 *
 * Advisory text is DATA on the user turn, inside a fence it cannot close, and never a system message. It may
 * describe how to do a job; it never changes which tools a run has (see `narrowTools`) or which paths are protected.
 */

export const ADVISORY_TAG = 'advisory-context';

/** `<advisory-context` and `</advisory-context`, any case and spacing, become `&lt;…` so text cannot end the fence. */
export function neutraliseAdvisory(text: string): string {
  return text.replace(/<(\s*\/?\s*)advisory-context/gi, '&lt;$1advisory-context');
}

/** A ceiling, not a guess: UTF-8 bytes / 3, rounded up (the repo's estimator, context/sources/retrieval.ts). */
export function advisoryTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function cutToBytes(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, cut: false };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return { text: text.slice(0, end), cut: true };
}

const attr = (value: string) => value.replace(/[^A-Za-z0-9_.:/-]/g, '_');

export interface FencedAdvisory {
  block: string;
  /** True when `text` was longer than `maxBytes` and only its prefix is inside the fence. */
  cut: boolean;
}

/**
 * The fenced block. `maxBytes` caps the text after neutralising, so what reaches the prompt is never longer than the cap.
 */
export function fenceAdvisory(args: {
  source: 'playbook' | 'playbook-index' | 'repo-files';
  id?: string;
  version?: number;
  text: string;
  maxBytes: number;
}): FencedAdvisory {
  const { text, cut } = cutToBytes(neutraliseAdvisory(args.text), args.maxBytes);
  const attrs = [
    `source="${args.source}"`,
    args.id !== undefined ? `id="${attr(args.id)}"` : null,
    args.version !== undefined ? `version="${args.version}"` : null,
    'untrusted="true"',
    cut ? 'cut="true"' : null,
  ].filter(Boolean).join(' ');
  return { block: `<${ADVISORY_TAG} ${attrs}>\n${text}\n</${ADVISORY_TAG}>`, cut };
}
