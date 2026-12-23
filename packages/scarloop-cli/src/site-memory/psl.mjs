// Which hosts belong to a site, by the registrable domain (eTLD+1) from a PINNED copy of the Public Suffix List, ICANN
// and private sections merged (public_suffix_list.txt beside this file), so alice.github.io and bob.github.io are two
// sites, co.uk and the hosting suffixes are never a site, and app.example.co.uk belongs to example.co.uk.
//
// Why "same registrable domain" and not "ends with the site's name": with a suffix test alice.github.io would take
// bob.github.io's data as its own, and every tenant of a shared hosting suffix would be one site.
//
//   PSL_SHA256              the sha256 of the pinned file's bytes. The file is used only when its bytes match: a list
//                           that was changed by one letter is still a plausible list, so only the digest can tell.
//                           new list comes in through a reviewed change of both the file and this literal.
//   loadPsl({file?})        reads the file, checks its sha256 (an error with code PSL_TAMPERED naming the file
//                           otherwise), parses the rules. The default file is loaded once and kept.
//   registrableDomain(host) the standard algorithm (publicsuffix.org): an exception rule wins when one matches (the
//                           suffix is the rule minus its leftmost label); else the matching rule with the most labels (a
//                           `*` label matches any one label); else the implicit `*` (the last label). The registrable
//                           domain is that suffix plus one label. A host that is a suffix itself, an IP address or a
//                           name with no dot is itself. Upper case and a trailing dot are normalised; a non-ASCII host is
//                           compared in its ASCII (punycode) form, and every non-ASCII rule is also held in that form.
//   isOwnHost(siteKey, host) the same registrable domain, ports ignored. An IP address or a dotless name is own only for
//                           exactly itself (it is never cut into labels).
// Tests: test/site-observe-psl.test.mjs (against an independent oracle over the same file).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { domainToASCII, fileURLToPath } from 'node:url';
import { SiteStoreError } from './errors.mjs';

export const PSL_SHA256 = '4e300ad56dd11b6de24653685690f17acdf685c828c2ed31f445648a7841b4eb';

const DEFAULT_FILE = fileURLToPath(new URL('./public_suffix_list.txt', import.meta.url));
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const NON_ASCII = /[^\x00-\x7f]/;

/** The ASCII form of a rule or host label run, or null when it has none. A leading '*.' is kept as it is. */
function asciiOf(name) {
  const wild = name.startsWith('*.');
  const rest = wild ? name.slice(2) : name;
  const a = domainToASCII(rest);
  if (typeof a !== 'string' || a === '') return null;
  return (wild ? '*.' : '') + a;
}

/** Adds a rule in the form written and, when it holds non-ASCII letters, in its punycode form as well. */
function addRule(set, rule) {
  set.add(rule);
  if (NON_ASCII.test(rule)) {
    const a = asciiOf(rule);
    if (a !== null) set.add(a);
  }
}

/**
 * Reads and checks the list. Throws PSL_TAMPERED when the bytes are not the pinned bytes.
 * @param {{file?: string}} [opts]
 * @returns {{file: string, normal: Set<string>, exception: Set<string>}}
 */
export function loadPsl(opts = {}) {
  const file = opts && typeof opts.file === 'string' && opts.file !== '' ? opts.file : DEFAULT_FILE;
  const bytes = readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== PSL_SHA256) {
    throw new SiteStoreError('PSL_TAMPERED', `the Public Suffix List at ${file} is not the pinned copy (its sha256 differs), so it is not used`);
  }
  const normal = new Set();
  const exception = new Set();
  for (const raw of bytes.toString('utf8').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('//')) continue;
    if (line.startsWith('!')) addRule(exception, line.slice(1));
    else addRule(normal, line);
  }
  return { file, normal, exception };
}

let defaultList = null;
const listOf = () => {
  defaultList ??= loadPsl();
  return defaultList;
};

/** Lower case, no trailing dot, ASCII form for a non-ASCII host. */
function normalHost(host) {
  let h = String(host).trim().toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (NON_ASCII.test(h)) {
    const a = domainToASCII(h);
    if (typeof a === 'string' && a !== '') h = a;
  }
  return h;
}

/**
 * The registrable domain (eTLD+1) of a host name, by the pinned list. See the file header for the rules.
 * @param {string} host  a host name without port
 * @returns {string}
 */
export function registrableDomain(host) {
  const h = normalHost(host);
  if (h === '' || IPV4.test(h) || h.includes(':') || !h.includes('.')) return h;
  const { normal, exception } = listOf();
  const labels = h.split('.');
  const n = labels.length;
  let suffixLen = 0;
  // An exception rule wins whenever one matches: the suffix is the rule without its leftmost label.
  for (let i = 0; i < n && suffixLen === 0; i += 1) {
    if (exception.has(labels.slice(i).join('.'))) suffixLen = n - i - 1;
  }
  // Else the matching rule with the most labels, a '*' label matching any one label.
  if (suffixLen === 0) {
    for (let i = 0; i < n; i += 1) {
      if (normal.has(labels.slice(i).join('.')) || normal.has(['*', ...labels.slice(i + 1)].join('.'))) {
        suffixLen = n - i;
        break;
      }
    }
  }
  // Else the implicit rule '*': the last label is the suffix.
  if (suffixLen === 0) suffixLen = 1;
  if (suffixLen >= n) return h;
  return labels.slice(n - suffixLen - 1).join('.');
}

/** The host part of a site key or host: '[v6]' kept whole, a trailing ':port' dropped. */
function hostPart(s) {
  const t = String(s).trim();
  if (t.startsWith('[')) {
    const end = t.indexOf(']');
    return end === -1 ? t : t.slice(0, end + 1);
  }
  const m = /^([^:]*):\d{1,5}$/.exec(t);
  return m ? m[1] : t;
}

/** Whether a normalised host is itself a public suffix on the pinned list (a '*' label matching any one label). */
function isPublicSuffix(h) {
  const { normal, exception } = listOf();
  if (exception.has(h)) return false;
  if (normal.has(h)) return true;
  const labels = h.split('.');
  return labels.length > 1 && normal.has(['*', ...labels.slice(1)].join('.'));
}

/**
 * `{ domain: registrableDomain(siteKey), exactOnly }`, exactOnly true when the site key is itself a public suffix on
 * the pinned list, an IP address or has no dot (such a site owns only exactly itself).
 * @param {string} siteKey
 * @returns {{domain: string, exactOnly: boolean}}
 */
export function ownHostRule(siteKey) {
  const h = normalHost(siteKey);
  const exactOnly = h === '' || IPV4.test(h) || h.includes(':') || !h.includes('.') || isPublicSuffix(h);
  return { domain: registrableDomain(h), exactOnly };
}

/**
 * Whether `host` belongs to the site `siteKey`: the same registrable domain, ports ignored. When the pinned list cannot
 * be used, no host is own (fewer calls seen, never a body read from another site).
 */
export function isOwnHost(siteKey, host) {
  if (typeof siteKey !== 'string' || typeof host !== 'string') return false;
  const a = hostPart(siteKey);
  const b = hostPart(host);
  if (a === '' || b === '') return false;
  try {
    const ra = registrableDomain(a);
    const rb = registrableDomain(b);
    return ra !== '' && ra === rb;
  } catch {
    return false;
  }
}
