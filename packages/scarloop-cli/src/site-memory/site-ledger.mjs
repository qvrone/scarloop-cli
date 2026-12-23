// The site ledger, the crash rule for the signed digest of each site file.
//
// Why it exists: the site memory is trusted only through the signed digest of each site file's bytes, but a write and
// its signature cannot land in one atomic step. The store therefore records the two halves of every write: INTENT
// (under the lock, before any byte, with the sha256 the whole file will have) and COMMITTED (after the write, the
// fsync and the folder fsync). A crash between them leaves a file that is ahead of its audit line; that file is
// accepted only when it equals the one unfinished intent (it loads signed:'pending'), and any other file is refused. A
// crash after the intent but before the write leaves the old file, which still equals the committed digest, and the
// next write's intent replaces the stale one. A write that starts on a 'pending' file (the write landed, its commit
// was lost) first commits that digest, then records its own intent: without that, its intent would replace the only
// record that excuses the file, and a second failure before a byte would leave the file refused for good. A crash that
// tears a write leaves the signed or intended file plus a tail, which recover cuts back to (M2). So a crash can
// neither lose the file nor let a file changed by hand in.
//
// Per site key the ledger keeps the last COMMITTED digest and at most one unfinished INTENT digest.
// intent(site, digest) / committed(site, digest) record the two halves of one write; signedDigest(site) is the last
// committed digest (or undefined), pendingDigest(site) the unfinished intent (or undefined); events() is a plain array
// copy of {kind: 'intent'|'committed', site, digest} in order, and createSiteLedger.fromEvents(events) rebuilds exactly
// the same state, refusing (LEDGER_BAD_EVENT) an event with a bad kind, site key or digest. wire({hooks}) returns
// {signedDigest, pendingDigest, hooks} to spread into openSiteMemory, the caller's own hooks kept and its intent and
// committed called as well as the ledger's.
import { SiteStoreError } from './errors.mjs';
import { siteKeyProblem } from './subkey.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const KINDS = new Set(['intent', 'committed']);

/** Throws LEDGER_BAD_EVENT unless e is {kind, site, digest} with a known kind, a valid site key and 64 lower hex. */
function checkEvent(e, where) {
  const bad = (why) => { throw new SiteStoreError('LEDGER_BAD_EVENT', `${where}: ${why}`); };
  if (e === null || typeof e !== 'object' || Array.isArray(e)) bad('an event is an object {kind, site, digest}');
  if (!KINDS.has(e.kind)) bad('kind must be intent or committed');
  if (typeof e.site !== 'string' || e.site === '') bad('site must be a site key');
  const p = siteKeyProblem(e.site);
  if (p) bad(`site: ${p}`);
  if (typeof e.digest !== 'string' || !HEX64.test(e.digest)) bad('digest must be 64 lower-case hex (a sha256)');
}

/** @returns {{intent: Function, committed: Function, signedDigest: Function, pendingDigest: Function, events: Function, wire: Function}} */
export function createSiteLedger() {
  const signed = new Map();
  const pending = new Map();
  const log = [];

  const record = (kind, site, digest) => {
    const e = { kind, site, digest };
    checkEvent(e, `${kind} event ${log.length + 1}`);
    log.push(e);
    if (kind === 'intent') {
      // At most one unfinished intent per site: an older one belonged to a write that never reached the disk (or did,
      // and this write is built on it), so only the newest can be the file's next state. Replacing it is safe because
      // the store commits an intent the file already equals before announcing the next one.
      pending.set(site, digest);
    } else {
      // The write is finished: the file is now exactly this digest, so no earlier intent may excuse a mismatch.
      signed.set(site, digest);
      pending.delete(site);
    }
  };

  const ledger = {
    intent(site, digest) { record('intent', site, digest); },
    committed(site, digest) { record('committed', site, digest); },
    signedDigest(site) { return signed.get(site); },
    pendingDigest(site) { return pending.get(site); },
    /** A plain copy: changing it (or its objects) never changes the ledger. */
    events() { return log.map((e) => ({ kind: e.kind, site: e.site, digest: e.digest })); },
    /**
     * The options to spread into openSiteMemory. The caller's other hooks pass through; its intent / committed run
     * first (they may write the audit line, and if that throws the ledger must not claim the event), then the ledger's.
     */
    wire({ hooks } = {}) {
      const own = hooks !== null && typeof hooks === 'object' ? hooks : {};
      return {
        signedDigest: (site) => ledger.signedDigest(site),
        pendingDigest: (site) => ledger.pendingDigest(site),
        hooks: {
          ...own,
          intent: (site, digest) => {
            if (typeof own.intent === 'function') own.intent(site, digest);
            ledger.intent(site, digest);
          },
          committed: (site, digest) => {
            if (typeof own.committed === 'function') own.committed(site, digest);
            ledger.committed(site, digest);
          },
        },
      };
    },
  };
  return ledger;
}

/**
 * Rebuilds a ledger from its events (e.g. the audit lines read back after a restart). Every event is checked first,
 * so a bad one refuses the whole list (LEDGER_BAD_EVENT) and no half-rebuilt ledger is ever used.
 */
createSiteLedger.fromEvents = function fromEvents(events) {
  if (!Array.isArray(events)) throw new SiteStoreError('LEDGER_BAD_EVENT', 'fromEvents takes a list of events');
  events.forEach((e, i) => checkEvent(e, `event ${i + 1}`));
  const l = createSiteLedger();
  for (const e of events) l[e.kind](e.site, e.digest);
  return l;
};
