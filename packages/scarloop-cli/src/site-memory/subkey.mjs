// One subkey per site, so the same text on two sites never hashes the same and a hash taken on one site tells nothing
// about another. The AI can still recognise "the same button again" on one site (same subkey, same purpose, same text
// -> same hash) without the text ever being kept.
//
//   subkey   = HMAC-SHA256(deviceKey, "qvrone.site-memory.v1|" + siteKey)          (32 bytes)
//   hashText = hex HMAC-SHA256(subkey, purpose + "|" + text)                         (64 lower-case hex)
//
// The purpose label keeps a name, a table cell, an evidence digest and a link apart even when their text is equal.
import { createHmac } from 'node:crypto';
import { fail } from './errors.mjs';

export const PURPOSES = Object.freeze(['text', 'cell', 'evidence', 'link']);
export const SUBKEY_LABEL = 'qvrone.site-memory.v1|';
const KEY_BYTES = 32;
/** A text longer than this is not a page element; hashing it would only spend time. */
const MAX_TEXT_CHARS = 1024 * 1024;
const MAX_HOST_CHARS = 253;

// A site key is a lower-case host name with an optional port, and it becomes a file name: so no slash, backslash, dot
// at either end, empty label, upper case or space can pass, and `..` can never climb out of the store folder.
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const SITE_RE = new RegExp(`^(${LABEL}(?:\\.${LABEL})*)(?::([1-9][0-9]{0,4}))?$`);

/** Returns a problem or null. The value itself is never echoed: a caller may pass a whole URL with a token by mistake. */
export function siteKeyProblem(site) {
  if (typeof site !== 'string' || site === '') return 'the site key must be a non-empty string';
  const m = SITE_RE.exec(site);
  if (!m) return 'the site key must be a lower-case host name with an optional port (no path, slash, space or upper case)';
  if (m[1].length > MAX_HOST_CHARS) return 'the site key host is longer than 253 characters';
  if (m[2] !== undefined && Number(m[2]) > 65535) return 'the site key port is above 65535';
  return null;
}

/** The site key of an http(s) URL: host (lower case, as URL gives it) plus the port when it is not the default. */
export function siteKeyFromUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { fail('BAD_SITE', 'not a URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') fail('BAD_SITE', 'only http and https pages have a site key');
  const host = u.hostname.endsWith('.') ? u.hostname.slice(0, -1) : u.hostname;
  const site = u.port ? `${host}:${u.port}` : host;
  const p = siteKeyProblem(site);
  if (p) fail('BAD_SITE', p);
  return site;
}

/** @returns {Buffer} the 32-byte subkey of one site. */
export function siteSubkey(deviceKey, siteKey) {
  if (!Buffer.isBuffer(deviceKey) || deviceKey.length !== KEY_BYTES) fail('BAD_KEY', 'a site subkey needs the 32-byte device key');
  const p = siteKeyProblem(siteKey);
  if (p) fail('BAD_SITE', p);
  return createHmac('sha256', deviceKey).update(SUBKEY_LABEL + siteKey).digest();
}

/** @returns {string} 64 lower-case hex. The text is never returned, kept or put in an error. */
export function hashText(subkey, purpose, text) {
  if (typeof purpose !== 'string' || !PURPOSES.includes(purpose)) fail('BAD_PURPOSE', `the purpose must be one of ${PURPOSES.join(', ')}`);
  if (!Buffer.isBuffer(subkey) || subkey.length !== KEY_BYTES) fail('BAD_KEY', 'hashText needs a 32-byte site subkey');
  if (typeof text !== 'string') fail('BAD_TEXT', 'hashText takes a string');
  if (text.length > MAX_TEXT_CHARS) fail('BAD_TEXT', 'the text is longer than 1 MiB characters');
  return createHmac('sha256', subkey).update(purpose + '|' + text).digest('hex');
}
