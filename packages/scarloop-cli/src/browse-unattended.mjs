//   unattendedRead(robotsText, aiDisallow, path)  the named check of D14. A run without the person loads a path only when the
//                     site's robots.txt WAS read and no group naming our agents ('*' included) disallows the path, by the same
//                     longest-match rule decidePolicy uses (site-memory/policy.mjs), and no AI preference that WAS read lists a
//                     matching prefix. robots.txt not read (a failed fetch, a timeout, 401, 403, 429, 5xx: robotsFromResponse
//                     gives null) means NOT allowed. An AI preference that was not read does not stop a read (no reader exists).
//                     It never uses `allowed.screen`, which is true unless the site is marked `never`.
//   createRobotsReader(...)  robots.txt per host and port (RFC 9309 §2.3: a robots.txt speaks for its scheme, host and port;
//                     browse loads https only, so the key is the URL's host with any non-default port), read once per 24 h and kept IN MEMORY only (I8: with the notebook off nothing is
//                     written under data/sites; W2a-2 adds the notebook-folder cache for sites `shadow`/`on`).
//   unattendedAdmit(robots)  the host's admit hook for one unattended run: null (load it) or the D14 GUIDE (nothing loads).
//
// Placement: the design names site-memory/policy.mjs for unattendedRead. That folder belongs to another builder's
// slice in parallel, so the check lives here and only READS policy.mjs (decidePolicy, robotsFromResponse). Same rule,
// one file.
import { decidePolicy, robotsFromResponse } from './site-memory/policy.mjs';

/** §3.4: the closed read-back word for a page a run without the person may not read. D17: no word of an approval step. */
export const GUIDE_ROBOTS = 'this site asks automated readers not to read this page; runs without you follow it';
/** D14: robots.txt is read once per host per 24 h (DESIGN). */
export const ROBOTS_TTL_MS = 24 * 60 * 60_000;
/** A robots.txt that could not be read is asked again after this long (DESIGN, this slice): one timeout must not shut a site for a day. */
export const ROBOTS_RETRY_MS = 10 * 60_000;
const MAX_HOSTS_KEPT = 256;

/**
 * D14's named check. `path` is the path (and query) of the address to load.
 * @returns {{allowed: boolean, why: string}} `why` is a code word: robots_not_read | robots_disallow | ai_disallow | allowed
 */
export function unattendedRead(robotsText, aiDisallow, path) {
  if (typeof robotsText !== 'string') return { allowed: false, why: 'robots_not_read' };
  // The AI preference: only one that was read (a list) can stop a read; null or anything else is "not read" and is ignored here.
  const ai = Array.isArray(aiDisallow) ? aiDisallow : [];
  const p = decidePolicy({ robotsText, aiDisallow: ai, path });
  if (p.allowed.page_call === true) return { allowed: true, why: 'allowed' };
  // decidePolicy withholds page_call for exactly three things once robots.txt was read: a group of ours disallows the path, a read
  // AI preference lists a prefix of it, or the path is not valid text. Each is a "not allowed" here.
  return { allowed: false, why: p.why.some((w) => w.startsWith('the site\'s published AI preference')) && !p.why.some((w) => w.startsWith('robots.txt group')) ? 'ai_disallow' : 'robots_disallow' };
}

/**
 * One GET of https://<host[:port]>/robots.txt through the library's public-address fetch (safeFetch: the public-address check on the URL
 * and on every redirect, a timeout and a size cap), as robotsFromResponse reads a fetch: {status, body} or {failed: true}.
 */
async function defaultFetchRobots(host) {
  const { safeFetch } = await import('../dist/runtime.mjs');
  try {
    const r = await safeFetch(`https://${host}/robots.txt`);
    return { status: r.status, body: r.body };
  } catch {
    return { failed: true };
  }
}

/**
 * createRobotsReader({ fetchRobots, now }) -> robots(host): Promise<string | null>
 *   fetchRobots(host) -> {status, body} | {failed: true}  (tests serve fixture answers)
 * Kept in memory, per harness: a read text for ROBOTS_TTL_MS, a "not read" for ROBOTS_RETRY_MS. One fetch per host at a time.
 */
export function createRobotsReader({ fetchRobots = defaultFetchRobots, now = () => Date.now() } = {}) {
  /** host -> { text, at, pending } */
  const kept = new Map();
  const reader = async (host) => {
    const h = String(host).toLowerCase();
    const hit = kept.get(h);
    if (hit) {
      if (hit.pending) return hit.pending;
      const ttl = typeof hit.text === 'string' ? ROBOTS_TTL_MS : ROBOTS_RETRY_MS;
      if (now() - hit.at < ttl) return hit.text;
    }
    const pending = (async () => {
      let res;
      try { res = await fetchRobots(h); } catch { res = { failed: true }; }
      return robotsFromResponse(res);
    })();
    kept.set(h, { text: null, at: now(), pending });
    const text = await pending;
    kept.delete(h);
    kept.set(h, { text, at: now(), pending: null });
    if (kept.size > MAX_HOSTS_KEPT) kept.delete(kept.keys().next().value);
    return text;
  };
  return Object.freeze(Object.assign(reader, { size: () => kept.size }));
}

/**
 * The admit hook the browse host calls for one UNATTENDED run before each load (D14), and again on the landed address of a
 * redirect: null to load, or the refusal ({ok:false, refused: GUIDE_ROBOTS, bound:'robots'}) with nothing loaded.
 */
export function unattendedAdmit(robots) {
  if (typeof robots !== 'function') throw new TypeError('unattendedAdmit needs a robots reader');
  return async (target) => {
    let u;
    try { u = target instanceof URL ? target : new URL(String(target)); } catch { return { ok: false, refused: GUIDE_ROBOTS, bound: 'robots' }; }
    let text = null;
    // Review of #282 (minor): keyed by host AND port (u.host), so a page on:8443 is never judged by:443's robots.txt.
    try { text = await robots(u.host); } catch { text = null; }
    const verdict = unattendedRead(text, null, u.pathname + u.search); // the AI preference: no reader exists, so not read
    return verdict.allowed ? null : { ok: false, refused: GUIDE_ROBOTS, bound: 'robots' };
  };
}
