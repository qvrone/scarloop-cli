// The first signature that runs from the PERSON to the device (every other one runs device to server). The panel holds
// a non-extractable P-256 key in the signed-in browser; the person copies its PUBLIC half once and pastes it here
// (`scarloop jobs trust <key>`), the way a pairing key is pasted. The device trusts that pasted key and nothing else: no
// field of a claim, a brief or a server answer can set, replace or add to it. The device checks the signature BEFORE
// it acts, and answers a bad brief with one closed word:
//   brief_unsigned   no signature, but this computer trusts a key (or the brief asks for a gate that needs one)
//   brief_wrong_key  the signature does not verify under the pasted key (another key, or words changed after signing)
//   brief_expired    the signature is past its expiry (or the brief has none within a day)
//   brief_replayed   this run id was already used (a signed brief runs at most once, ever, on this computer)
//
// Two gates need a VERIFIED brief and are decided from it: (a) report text for a panel job, (b) a press or a browser
// write without a person present. Without a verified brief a job keeps S5's behaviour: read only, closed words.
//
// Honest limit: this stops a compromised API or database from starting a job with words the person did not sign. It does not stop a
// compromised JavaScript bundle served to the browser: that code holds the signing key's use and could sign a swapped brief.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const KEY_PREFIX = 'scarloop-job-key-1:';
export const BRIEF_DOMAIN = 'qvrone.job-brief.v1';
export const BRIEF_BODY_DOMAIN = 'qvrone.job-brief-body.v1';
export const BRIEF_WORDS = Object.freeze(['brief_unsigned', 'brief_wrong_key', 'brief_replayed', 'brief_expired']);
/** A signature may not be good for longer than this: it bounds the list of used run ids this computer must keep. */
export const BRIEF_MAX_AHEAD_MS = 24 * 60 * 60_000;
const SEEN_MAX = 5000;
const TRUST_FILE = 'job-trust.json';
const SEEN_FILE = 'job-seen.json';
const B64URL = (n) => new RegExp(`^[A-Za-z0-9_-]{${n}}$`);
const SIG_RE = B64URL(86); // 64 bytes (r then s) in base64url
export const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** The message the person's browser signs (byte-identical to apps/web/src/lib/job-brief-signing.ts). */
export const briefMessage = (ws, dev, kind, runId, nonce, digest, expiry) => `${BRIEF_DOMAIN}\n${ws}\n${dev}\n${kind}\n${runId}\n${nonce}\n${digest}\n${expiry}`;

/** What the signature covers of the brief's content: the person's words and the two grants, as one fixed-shape digest. */
export const briefDigest = (goal, grants) =>
  createHash('sha256').update(JSON.stringify([BRIEF_BODY_DOMAIN, String(goal), grants?.reportText === true, grants?.press === true])).digest('hex');

function atomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
}

/** The pasted text as a key: `scarloop-job-key-1:` and the 65-byte uncompressed P-256 point in base64url. Returns {key, text} or null. */
export function parseJobKey(input) {
  const s = typeof input === 'string' ? input.trim() : '';
  if (!s.startsWith(KEY_PREFIX)) return null;
  const body = s.slice(KEY_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{87}$/.test(body)) return null;
  const raw = Buffer.from(body, 'base64url');
  if (raw.length !== 65 || raw[0] !== 4) return null;
  try {
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
    return { key, text: KEY_PREFIX + raw.toString('base64url') };
  } catch { return null; } // not a point on the curve
}

/** none: nothing pasted (S5 behaviour). key: a pasted key. damaged: a file is there but unusable: that must not read as "nothing pasted". */
export function readTrust(home) {
  let text;
  try { text = readFileSync(join(home, TRUST_FILE), 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? { state: 'none' } : { state: 'damaged' }; }
  try {
    const parsed = parseJobKey(JSON.parse(text)?.publicKey);
    return parsed ? { state: 'key', key: parsed.key, text: parsed.text, fingerprint: fingerprintOf(parsed.text) } : { state: 'damaged' };
  } catch { return { state: 'damaged' }; }
}

export const fingerprintOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** `scarloop jobs trust <key>`: the person's paste, and the only way a key becomes trusted. Throws on text that is not a key. */
export function writeTrust(home, input) {
  const parsed = parseJobKey(input);
  if (!parsed) throw new Error('that is not a Scarloop job key (it starts with ' + KEY_PREFIX + ')');
  mkdirSync(home, { recursive: true });
  atomic(join(home, TRUST_FILE), JSON.stringify({ publicKey: parsed.text, at: new Date().toISOString() }) + '\n');
  const back = readTrust(home);
  if (back.state !== 'key' || back.text !== parsed.text) throw new Error('the key did not read back');
  return back;
}

/** `scarloop jobs untrust`: back to S5 behaviour. The used run ids are kept (a revoked key's briefs must still not replay if it is trusted again). */
export function clearTrust(home) { rmSync(join(home, TRUST_FILE), { force: true }); return readTrust(home); }

function readSeen(home) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, SEEN_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.runIds && typeof parsed.runIds === 'object' ? parsed.runIds : {};
  } catch (e) { if (e?.code === 'ENOENT') return {}; throw e; } // a damaged file is not an empty one: the caller refuses
}

/**
 * Check a brief's signature (the brief is already the clean copy of `checkBrief`: closed keys, trimmed goal, grants and signed shaped).
 * Returns {ok:true, verified:false} (no key pasted: S5 behaviour, unless the brief asks for a gate), {ok:true, verified:true} or
 * {ok:false, word, words}. A verified brief's run id is recorded as used before this returns, so a second look at it is `brief_replayed`.
 */
export function verifyBrief({ home, workspaceId, deviceId, brief, now }) {
  const no = (word, words) => ({ ok: false, word, words });
  const gates = brief.grants.reportText || brief.grants.press;
  const trust = readTrust(home);
  const signed = brief.signed;
  if (!signed) {
    // — a computer that trusts a key takes only signed briefs; a gate needs one whatever the computer trusts.
    if (trust.state !== 'none' || gates) return no('brief_unsigned', 'the request is not signed by you');
    return { ok: true, verified: false };
  }
  if (trust.state === 'none') {
    if (gates) return no('brief_unsigned', 'this computer trusts no key of yours, so a signature cannot count'); // never taken from the server
    return { ok: true, verified: false };
  }
  if (trust.state !== 'key') return no('brief_wrong_key', 'the key this computer trusts cannot be read');
  const message = briefMessage(workspaceId, deviceId, brief.kind, brief.runId, signed.nonce, briefDigest(brief.goal, brief.grants), signed.expiry);
  let good = false;
  try { good = verify('sha256', Buffer.from(message), { key: trust.key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signed.signature, 'base64url')); } catch { good = false; }
  if (!good) return no('brief_wrong_key', 'the signature is not from the key you trusted on this computer');
  if (signed.expiry <= now) return no('brief_expired', 'the signature has expired');
  if (signed.expiry > now + BRIEF_MAX_AHEAD_MS) return no('brief_expired', 'the signature is good for longer than a day');
  try {
    const seen = readSeen(home);
    if (Object.hasOwn(seen, brief.runId)) return no('brief_replayed', 'this request was already used');
    seen[brief.runId] = signed.expiry;
    const live = Object.entries(seen).filter(([, exp]) => exp > now - 60_000).sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX);
    mkdirSync(home, { recursive: true });
    atomic(join(home, SEEN_FILE), JSON.stringify({ runIds: Object.fromEntries(live) }) + '\n');
  } catch { return no('brief_replayed', 'this computer could not record the request as used, so it did not run'); }
  return { ok: true, verified: true };
}
