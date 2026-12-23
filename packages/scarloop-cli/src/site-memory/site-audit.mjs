// m-f: the site ledger through real audit lines.
//
// Why it exists: a site file is trusted only through the signed digest of its bytes (store.mjs), and after a restart
// the only record of those digests is the signed run audit. So every half of every site write (intent, committed) is a
// sealed line of the same hash chain the harness writes (audit.mjs), and the ledger is rebuilt from those lines. The
// rebuild must give exactly the events that were recorded (one line skipped would change which file is accepted), and a
// chain that does not verify gives an EMPTY ledger: every site file is then unsigned and named by the store, never
// half-trusted from the lines before the break.
//
// The line mapping (pinned by test/site-memory-s2b-shadow.test.mjs): tool 'sites.store', ruleId `sites.write:<site>`,
// ruleVersion 1, decision 'allow' (the audit format's word for "the write went ahead"; the site key lives in the ruleId
// only).
//   intent(site, d)     PENDING  actionDigest d, readbackDigest null, a new runId.
//   committed(site, d)  of the open intent of that site and digest: ONE VERIFIED line with the intent's runId and
//                       readbackDigest d.
//                       lost): PENDING + VERIFIED back to back under a new runId.
//   a write while an intent is open (its committed never came): the open intent is first closed with UNCERTAIN, carrying
//                       its paired fields, because the chain allows nothing between an intent and its outcome.
// The open intent is read from the audit file itself (its last line), never kept only in memory, so a writer made after
// a restart closes the intent a crash left at the end of the file, and lines other tools append in between are chained
// to as they are. The last line is cached by the file's identity so a write does not re-read the file it just wrote.
// Writes are synchronous: open O_APPEND (0600), write, fsync, close, so a line is on disk when the hook returns, before
// the store writes a byte (intent) or reports the write done (committed).
//
// Rebuild: PENDING -> intent, VERIFIED -> committed (its read-back must equal its intent's digest), UNCERTAIN -> no
// event (the ledger keeps one intent per site, and the next intent replaces it). Lines of other tools are skipped, even
// one whose ruleId looks like a site write.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { archivedAuditFiles, lastLineOf, sealRecord, verifyAuditFiles } from '../audit.mjs';
import { SiteStoreError } from './errors.mjs';
import { createSiteLedger } from './site-ledger.mjs';
import { siteKeyProblem } from './subkey.mjs';

export const SITE_AUDIT_TOOL = 'sites.store';
export const SITE_RULE_PREFIX = 'sites.write:';
export const SITE_AUDIT_RULE_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
const UNCERTAIN_REASON = 'a later site write began before this one was confirmed';

/** The site key of a `sites.write:<site>` rule id, else null. */
export function siteOfRuleId(ruleId) {
  if (typeof ruleId !== 'string' || !ruleId.startsWith(SITE_RULE_PREFIX)) return null;
  const site = ruleId.slice(SITE_RULE_PREFIX.length);
  if (site === '' || siteKeyProblem(site) !== null) return null;
  return site;
}

const ruleIdOf = (site) => SITE_RULE_PREFIX + site;

// The observe line. Its own tool, so the ledger rebuild (which reads only sites.store lines) never takes it for a
// write.
export const SITE_OBSERVE_TOOL = 'sites.observe';
export const SITE_OBSERVE_PREFIX = 'sites.observe:';
/**
 * The fixed count names an observe line may carry: responses seen, bodies parsed, shapes kept, capped, cut, failed,
 * the skip counts by reason, and declared follows that ended with no real commit (R1).
 */
export const OBSERVE_COUNT_NAMES = Object.freeze(['seen', 'parsed', 'kept', 'capped', 'cut', 'failed', 'no_length',
  'third_party', 'not_json', 'too_big', 'timeout', 'not_get_200', 'declare_no_commit']);

/** `name=value ...` over the fixed names given. Throws AUDIT_BAD_COUNT on a value that is not a count. */
function observeReason(counts) {
  const c = counts !== null && typeof counts === 'object' && !Array.isArray(counts) ? counts : {};
  const parts = [];
  for (const name of OBSERVE_COUNT_NAMES) {
    if (!Object.hasOwn(c, name)) continue;
    const v = c[name];
    if (!Number.isSafeInteger(v) || v < 0) throw new SiteStoreError('AUDIT_BAD_COUNT', `observe audit line: the count ${name} is not a non-negative integer`);
    parts.push(`${name}=${v}`);
  }
  return parts.join(' ');
}

function checkArgs(site, digest) {
  const p = typeof site === 'string' && site !== '' ? siteKeyProblem(site) : 'a site key is needed';
  if (p) throw new SiteStoreError('AUDIT_BAD_SITE', `site audit line: ${p}`);
  if (typeof digest !== 'string' || !HEX64.test(digest)) throw new SiteStoreError('AUDIT_BAD_DIGEST', 'site audit line: the digest must be 64 lower-case hex (a sha256)');
}

/**
 * @param {{file: string, privateKey: import('node:crypto').KeyObject, deviceId?: string, workspaceId?: string,
 *   now?: () => number}} o
 * @returns {{writeIntent: (site: string, digest: string) => void, writeCommitted: (site: string, digest: string) => void,
 *   close: () => void}}
 */
export function createSiteAuditWriter({ file, privateKey, deviceId = null, workspaceId = null, now = Date.now } = {}) {
  if (typeof file !== 'string' || file === '') throw new TypeError('createSiteAuditWriter needs the audit file path');
  if (!privateKey) throw new TypeError('createSiteAuditWriter needs the audit signing key');
  if (typeof now !== 'function') throw new TypeError('now must be a function returning epoch milliseconds');
  let closed = false;
  /** The line this writer wrote last, with the identity the file had right after: valid while that is unchanged. */
  let cache = null;

  const lastLine = () => {
    let st;
    try { st = fs.statSync(file); } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      // Rotated away (audit.mjs): the next line chains to the last line of the newest closed file.
      const closedFiles = archivedAuditFiles(file);
      return closedFiles.length > 0 ? lastLineOf(closedFiles[closedFiles.length - 1]) : null;
    }
    if (cache && cache.ino === st.ino && cache.size === st.size && cache.mtimeMs === st.mtimeMs) return cache.line;
    return st.size === 0 ? null : lastLineOf(file);
  };

  /** The open sites.store intent at the end of the chain, or null. A line of another tool left open: no write now. */
  const openIntent = (prevLine) => {
    if (prevLine === null) return null;
    let r;
    try { r = JSON.parse(prevLine); } catch { return null; }
    if (r === null || typeof r !== 'object' || r.state !== 'PENDING') return null;
    if (r.tool !== SITE_AUDIT_TOOL) {
      throw new SiteStoreError('AUDIT_INTENT_OPEN', `another tool's write (run ${String(r.runId).slice(0, 64)}) is still open at the end of ${file}; the site write waits for its outcome line`);
    }
    return r;
  };

  const append = (fields, prevLine) => {
    const { line } = sealRecord({
      deviceId, workspaceId, at: new Date(now()).toISOString(),
      tool: SITE_AUDIT_TOOL, ruleVersion: SITE_AUDIT_RULE_VERSION, decision: 'allow', reason: null, ...fields,
    }, prevLine, privateKey);
    const buf = Buffer.from(line + '\n', 'utf8');
    const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
      let put = 0;
      while (put < buf.length) put += fs.writeSync(fd, buf, put, buf.length - put);
      fs.fsyncSync(fd);
      const st = fs.fstatSync(fd);
      cache = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, line };
    } finally { fs.closeSync(fd); }
    return line;
  };

  /** Closes an open intent with UNCERTAIN (its paired fields kept); returns the line now at the end. */
  const closeOpen = (open, prevLine) => append({
    runId: open.runId, tool: open.tool, ruleId: open.ruleId, ruleVersion: open.ruleVersion, decision: open.decision,
    state: 'UNCERTAIN', actionDigest: open.actionDigest, readbackDigest: null, reason: UNCERTAIN_REASON,
  }, prevLine);

  const pending = (site, digest, prevLine) => {
    const runId = randomUUID();
    const line = append({ runId, ruleId: ruleIdOf(site), state: 'PENDING', actionDigest: digest, readbackDigest: null }, prevLine);
    return { runId, line };
  };

  const verified = (site, digest, runId, prevLine) => append({
    runId, ruleId: ruleIdOf(site), state: 'VERIFIED', actionDigest: digest, readbackDigest: digest,
  }, prevLine);

  const live = () => { if (closed) throw new SiteStoreError('AUDIT_CLOSED', 'this site audit writer was closed'); };

  return {
    writeIntent(site, digest) {
      live();
      checkArgs(site, digest);
      let prev = lastLine();
      const open = openIntent(prev);
      if (open) prev = closeOpen(open, prev);
      pending(site, digest, prev);
    },
    writeCommitted(site, digest) {
      live();
      checkArgs(site, digest);
      let prev = lastLine();
      const open = openIntent(prev);
      if (open && open.ruleId === ruleIdOf(site) && open.actionDigest === digest) {
        verified(site, digest, open.runId, prev);
        return;
      }
      if (open) prev = closeOpen(open, prev);
      const p = pending(site, digest, prev);
      verified(site, digest, p.runId, p.line);
    },
    /**
     * ONE sealed READ line per observed visit, so how much of a page's data traffic was seen (and why the rest was
     * not read) is on the signed record. Tool 'sites.observe', ruleId `sites.observe:<site>`, state READ, decision
     * allow, readbackDigest null, actionDigest = the sha256 of the visit's canonical shape list. `reason` holds
     * `name=value` for each OBSERVE_COUNT_NAMES name given, in that order, and nothing else: an unknown name is
     * dropped (it could be a key a caller passed by mistake), and a count that is not a non-negative integer stops
     * the line (AUDIT_BAD_COUNT naming the count, never its value). No tag, key name, parameter name or path. A READ
     * cannot sit between an intent and its outcome, so an open site intent is closed UNCERTAIN first, as a write
     * does.
     */
    writeObserve(site, counts, shapesDigest) {
      live();
      checkArgs(site, shapesDigest);
      const reason = observeReason(counts);
      let prev = lastLine();
      const open = openIntent(prev);
      if (open) prev = closeOpen(open, prev);
      append({
        runId: randomUUID(), tool: SITE_OBSERVE_TOOL, ruleId: SITE_OBSERVE_PREFIX + site, ruleVersion: SITE_AUDIT_RULE_VERSION,
        state: 'READ', actionDigest: shapesDigest, readbackDigest: null, reason,
      }, prev);
    },
    close() { closed = true; cache = null; },
  };
}

/**
 * The site ledger from the verified audit chain of `file` (closed files, then the live one).
 * @param {string} file
 * @param {import('node:crypto').KeyObject} publicKey
 * @param {{workspaceId?: string}} [opts]  when given, lines of other workspaces are skipped
 * @returns {{ledger: ReturnType<typeof createSiteLedger>, ok: boolean, error: string | null}}
 */
export function rebuildLedgerFromAudit(file, publicKey, opts = {}) {
  const empty = (error) => ({ ledger: createSiteLedger(), ok: false, error });
  if (typeof file !== 'string' || file === '') return empty('no audit file was given');
  if (!publicKey) return empty('no audit public key was given, so the chain cannot be checked');
  const workspaceId = opts && typeof opts.workspaceId === 'string' ? opts.workspaceId : null;
  const events = [];
  let bad = null;
  let n = 0;
  let v;
  try {
    v = verifyAuditFiles(file, publicKey, (line) => {
      n += 1;
      if (bad !== null) return;
      const r = JSON.parse(line);
      if (r.tool !== SITE_AUDIT_TOOL) return;
      if (workspaceId !== null && r.workspaceId !== workspaceId) return;
      const site = siteOfRuleId(r.ruleId);
      if (site === null) { bad = `line ${n}: a ${SITE_AUDIT_TOOL} line without a site key in its rule id`; return; }
      if (r.state === 'PENDING') events.push({ kind: 'intent', site, digest: r.actionDigest });
      else if (r.state === 'VERIFIED') {
        if (r.readbackDigest !== r.actionDigest) { bad = `line ${n}: a site write read back another digest than it intended`; return; }
        events.push({ kind: 'committed', site, digest: r.readbackDigest });
      }
    });
  } catch (e) {
    return empty(`the audit could not be read: ${e?.code ?? e?.message ?? 'error'}`);
  }
  if (!v.ok) return empty(`the audit chain does not verify (${v.error ?? 'unknown'}), so no site digest is taken from it`);
  if (bad !== null) return empty(bad);
  try {
    return { ledger: createSiteLedger.fromEvents(events), ok: true, error: null };
  } catch (e) {
    return empty(`the site lines do not make a ledger: ${e?.message ?? 'error'}`);
  }
}
