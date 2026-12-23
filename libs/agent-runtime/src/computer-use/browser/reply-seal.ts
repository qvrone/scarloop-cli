/**
 * CU-4 attempt 4 — the browser runner's replies leave the container sealed.
 *
 * The container's stdout is not a private pipe: Docker copies it to its
 * logging driver (on disk under `json-file`) and anything that ships logs
 * copies it further. So no reply crosses it in plaintext: the host sends a
 * fresh per-launch key as the first stdin line (stdin is never logged and is
 * not in `docker inspect`, unlike env and args), and the runner seals EVERY
 * stdout line with it. No op is exempt, so a new op cannot forget.
 *
 * AES-256-GCM, a random IV per line, and the line's sequence number in the
 * AAD: a tampered, reordered, dropped or replayed line does not open.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const REPLY_SEAL = Object.freeze({
  keyBytes: 32,
  ivBytes: 12,
  tagBytes: 16,
  aadPrefix: 'scarloop-browser-reply-v1:',
});

export class ReplySealError extends Error {
  readonly code = 'REPLY_UNSEALED';
  constructor(message: string) {
    super(message);
    this.name = 'ReplySealError';
  }
}

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const aad = (seq: number) => Buffer.from(`${REPLY_SEAL.aadPrefix}${seq}`, 'utf8');

export function newReplyKey(): Buffer {
  return randomBytes(REPLY_SEAL.keyBytes);
}

/** The first stdin line, host to runner. No newline. */
export function keyLine(key: Buffer): string {
  if (key.length !== REPLY_SEAL.keyBytes) throw new ReplySealError('reply key must be 32 bytes');
  return JSON.stringify({ replyKey: key.toString('base64') });
}

export function parseKeyLine(line: string): Buffer {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    throw new ReplySealError('key line is not JSON');
  }
  const keys = msg && typeof msg === 'object' && !Array.isArray(msg) ? Object.keys(msg) : [];
  const value = (msg as { replyKey?: unknown } | null)?.replyKey;
  if (keys.length !== 1 || typeof value !== 'string' || !B64_RE.test(value)) throw new ReplySealError('key line must be exactly {replyKey}');
  const key = Buffer.from(value, 'base64');
  if (key.length !== REPLY_SEAL.keyBytes) throw new ReplySealError('reply key must be 32 bytes');
  return key;
}

/** One stdout line, runner to host: `{"s":"<base64(iv ‖ tag ‖ ciphertext)>"}`. No newline. */
export function sealLine(key: Buffer, seq: number, plaintext: string): string {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new ReplySealError('seq must be a non-negative integer');
  const iv = randomBytes(REPLY_SEAL.ivBytes);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: REPLY_SEAL.tagBytes });
  cipher.setAAD(aad(seq));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({ s: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') });
}

/** The plaintext of line `seq`, or `ReplySealError`. Never returns anything from a line that did not authenticate. */
export function openLine(key: Buffer, seq: number, line: string): string {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    throw new ReplySealError('runner line is not an envelope');
  }
  const keys = msg && typeof msg === 'object' && !Array.isArray(msg) ? Object.keys(msg) : [];
  const sealed = (msg as { s?: unknown } | null)?.s;
  if (keys.length !== 1 || typeof sealed !== 'string' || !B64_RE.test(sealed)) throw new ReplySealError('runner line is not an envelope');
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < REPLY_SEAL.ivBytes + REPLY_SEAL.tagBytes) throw new ReplySealError('runner line is truncated');
  const iv = raw.subarray(0, REPLY_SEAL.ivBytes);
  const tag = raw.subarray(REPLY_SEAL.ivBytes, REPLY_SEAL.ivBytes + REPLY_SEAL.tagBytes);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: REPLY_SEAL.tagBytes });
    decipher.setAAD(aad(seq));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(raw.subarray(REPLY_SEAL.ivBytes + REPLY_SEAL.tagBytes)), decipher.final()]).toString('utf8');
  } catch {
    throw new ReplySealError('runner line did not authenticate');
  }
}
