// -addendum-1 A1a: the per-app CLASSES file. It sits beside the rules file (`desktop/classes/<sha256(bundle
// id)[:32]>.json`, keyed by the VERIFIED bundle id, never the reported name, same directory mode, atomic write, signed
// digest), because the rules file's `actionClasses` must stay empty (`rulesProblem` in desktop-store.mjs).
//
// What the file is: the probation counters of each element and its learned class (probation / promoted / demoted),
// keyed by a KEYED HASH of (app identity, role, name) so the file never holds the plain element name. The audit chain
// is the source of truth for demotions, promotions and resets; the file is a cache of them plus the counters:
//   - a demotion is a SIGNED AUDIT LINE FIRST (`desktop.class_demote:<appKey>`), then the file; a failed file write loses nothing;
//   - a reset is its own signed line (`desktop.class_reset:<appKey>`), a promotion too (`desktop.class_promote:<appKey>`);
//   - the file's digest is signed after every write (a line whose signKey is `classes:<appKey>`), and every read compares the bytes with
//     the latest signed digest. Nothing is cached: every read goes to disk.
// A file that is unreadable, unsigned, changed, missing after it was signed, invalid, or of another app, workspace or identity NEVER reads as
// empty: `read` answers { ok:false, code:'classes_unreadable' } with no view at all, and the run's desktop steps stop (`guide(classes_unreadable)`).
// Only "no file and nothing was ever signed for it" is a fresh app.
//
// Plain module, no bundle import. The audit is injected: { append(record), signedDigest(key), classLines(appKey) }; A1b wires the harness's
// verified chain to it. Nothing here is wired into the press path.
import { createHmac } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { DesktopStoreError, appFileId, appKey, desktopStore, sha256Hex } from './desktop-store.mjs';

export const CLASSES_KEYS = Object.freeze(['v', 'workspaceId', 'app', 'at', 'identity', 'state']);
export const UNIT_STATES = Object.freeze(['probation', 'promoted', 'demoted']);
const MAX_UNITS = 2000;
const MAX_COUNT = 1000;
const HASH32 = /^[0-9a-f]{32}$/;
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/;
const WORD = /^[a-z_]{1,64}$/;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const fail = (code, detail) => { throw new DesktopStoreError(code, detail); };

/** One learned row's key text: (app identity, role, name key). The classifier (press-class.ts `unitKey`) writes the same text. */
export const unitKeyOf = (u) => JSON.stringify([u.app, u.role, u.nameKey]);

/** The classes file's shape. Returns a problem text or null. */
export function classesProblem(v) {
  if (!isPlain(v)) return 'classes file is not an object';
  if (!exactKeys(v, CLASSES_KEYS)) return 'classes file keys must be exactly ' + CLASSES_KEYS.join(', ');
  if (v.v !== 1) return 'classes file version must be 1';
  if (typeof v.workspaceId !== 'string' || v.workspaceId === '') return 'workspaceId must be a non-empty string';
  if (typeof v.app !== 'string' || !BUNDLE_ID.test(v.app)) return 'app must be the verified bundle id';
  if (typeof v.at !== 'string' || v.at === '') return 'at must be a time string';
  if (!isPlain(v.identity) || !exactKeys(v.identity, ['bundleId']) || typeof v.identity.bundleId !== 'string' || !BUNDLE_ID.test(v.identity.bundleId)) return 'identity must be { bundleId } with a bundle id';
  return stateProblem(v.state);
}

export function stateProblem(s) {
  if (!isPlain(s) || !exactKeys(s, ['units', 'seedClean'])) return 'classes state must be exactly { units, seedClean }';
  if (!isPlain(s.units) || !isPlain(s.seedClean)) return 'classes state units and seedClean must be objects';
  const keys = Object.keys(s.units);
  if (keys.length > MAX_UNITS) return 'classes state holds too many units';
  for (const k of keys) {
    if (!HASH32.test(k)) return 'a unit key is not a keyed hash';
    const r = s.units[k];
    if (!isPlain(r)) return 'a unit record is not an object';
    if (Object.keys(r).some((x) => !['clean', 'state', 'reason', 'run'].includes(x))) return 'a unit record has an unknown field';
    if (!Number.isInteger(r.clean) || r.clean < 0 || r.clean > MAX_COUNT) return 'a unit record has a bad count';
    if (!UNIT_STATES.includes(r.state)) return 'a unit record has a state outside the closed list';
    if (r.reason !== undefined && (typeof r.reason !== 'string' || !WORD.test(r.reason))) return 'a unit record has a bad reason';
    if (r.run !== undefined && (typeof r.run !== 'string' || r.run.length > 100)) return 'a unit record has a bad run id';
  }
  for (const [k, n] of Object.entries(s.seedClean)) {
    if (!BUNDLE_ID.test(k)) return 'a seed key is not a bundle id';
    if (!Number.isInteger(n) || n < 0 || n > MAX_COUNT) return 'a seed count is bad';
  }
  return null;
}

const emptyState = () => ({ units: {}, seedClean: {} });
const bundleOf = (identity) => (identity && identity.status === 'read' && typeof identity.bundleId === 'string' && BUNDLE_ID.test(identity.bundleId) ? identity.bundleId : null);

/**
 * @param {object} o
 * @param {string} o.home  the scarloop home
 * @param {{ append(record: object): void, signedDigest(key: string): string | undefined, classLines(appKey: string): Array<{ op: 'demote' | 'reset' | 'promote', unit: string }> }} o.audit
 * @param {string} o.salt  this install's secret salt for the keyed hashes (never written to the file)
 * @param {object} [o.fs]  node:fs functions to replace (tests inject failures)
 * @param {() => number} [o.now]
 */
export function desktopClasses({ home, audit, salt, fs: fsHooks, now = () => Date.now() } = {}) {
  if (typeof home !== 'string' || home === '') throw new Error('desktopClasses needs a home');
  if (!audit || typeof audit.append !== 'function' || typeof audit.signedDigest !== 'function' || typeof audit.classLines !== 'function') throw new Error('desktopClasses needs an audit with append, signedDigest and classLines');
  if (typeof salt !== 'string' || salt === '') throw new Error('desktopClasses needs a salt');
  const fs = { ...nodeFs, ...(fsHooks ?? {}) };
  const base = desktopStore({ home, signedDigest: (k) => audit.signedDigest(k), fs: fsHooks });
  const dir = join(base.dir, 'classes');
  // Everything is keyed by the VERIFIED bundle id (what the OS reported), never by the name the adapter gave: `app` below is that id.
  const classesFile = (bundleId) => join(dir, appFileId(bundleId) + '.json');
  const signKey = (bundleId) => 'classes:' + appKey(bundleId);
  const keyOf = (unit) => createHmac('sha256', salt).update(unitKeyOf(unit)).digest('hex').slice(0, 32);

  const unreadable = (detail) => ({ ok: false, code: 'classes_unreadable', detail });

  /** The last signed line per unit (the audit is the source of truth). */
  const auditLast = (bundleId) => {
    const last = new Map();
    for (const line of audit.classLines(appKey(bundleId))) if (line && typeof line.unit === 'string') last.set(line.unit, line.op);
    return last;
  };
  const auditDemoted = ({ identity } = {}) => {
    const out = new Set();
    const bundle = bundleOf(identity);
    if (bundle === null) return out;
    for (const [unit, op] of auditLast(bundle)) if (op === 'demote') out.add(unit);
    return out;
  };

  const viewOf = (bundle, state) => {
    const last = auditLast(bundle);
    const demoted = (k) => (last.has(k) ? last.get(k) === 'demote' : state.units[k]?.state === 'demoted');
    return Object.freeze({
      readable: true,
      isDemoted: (unit) => demoted(keyOf(unit)),
      isPromoted: (unit) => { const k = keyOf(unit); return !demoted(k) && (last.get(k) === 'promote' || (last.get(k) !== 'reset' && state.units[k]?.state === 'promoted')); },
    });
  };

  /** Reads one app's classes strictly, on every call. Never returns an empty view for a file it could not trust. */
  function read({ workspaceId, identity } = {}) {
    const bundle = bundleOf(identity);
    if (bundle === null) return unreadable('the app identity could not be read, so there is no classes file to trust');
    let bytes = null;
    try { bytes = fs.readFileSync(classesFile(bundle)); } catch (e) { if (e?.code !== 'ENOENT') return unreadable('the classes file cannot be read'); }
    if (bytes === null) {
      if (audit.signedDigest(signKey(bundle)) !== undefined) return unreadable('the classes file was signed and is gone');
      const state = emptyState();
      return { ok: true, state, view: viewOf(bundle, state) };
    }
    const expected = audit.signedDigest(signKey(bundle));
    if (typeof expected !== 'string' || expected.replace(/^sha256:/, '') !== sha256Hex(bytes)) return unreadable('the classes file does not match the latest signed change');
    let v;
    try { v = JSON.parse(bytes.toString('utf8')); } catch { return unreadable('the classes file is not JSON'); }
    const p = classesProblem(v);
    if (p) return unreadable(p);
    if (v.app !== bundle || v.workspaceId !== workspaceId) return unreadable('the classes file belongs to another app or workspace');
    if (v.identity.bundleId !== bundle) return unreadable('the classes file was written for another app identity');
    return { ok: true, state: v.state, view: viewOf(bundle, v.state) };
  }

  /** Writes one app's state (shape checked first; nothing is written on a bad shape) and signs the digest. Returns { digest }. */
  function saveState({ workspaceId, identity, state }) {
    const bundle = bundleOf(identity);
    if (bundle === null) fail('CLASSES_INVALID', 'classes file cannot be written for an identity that was not read');
    const body = { v: 1, workspaceId, app: bundle, at: new Date(now()).toISOString(), identity: { bundleId: bundle }, state };
    const p = classesProblem(body);
    if (p) fail('CLASSES_INVALID', 'classes file refused: ' + p);
    const digest = base.atomicWrite(classesFile(bundle), Buffer.from(JSON.stringify(body, null, 2) + '\n'));
    audit.append({ ruleId: 'desktop.classes_write:' + appKey(bundle), signKey: signKey(bundle), readbackDigest: 'sha256:' + digest });
    return { digest };
  }

  /** The verified bundle id, or a refusal BEFORE any audit line or file: an identity that was not read has no classes at all. */
  const needBundle = (identity) => {
    const bundle = bundleOf(identity);
    if (bundle === null) fail('CLASSES_UNREADABLE', 'the app identity was not read: no classes are read or written');
    return bundle;
  };
  const current = (a) => {
    const r = read(a);
    if (!r.ok) fail('CLASSES_UNREADABLE', 'classes file cannot be trusted: ' + r.detail);
    return r.state;
  };
  const withUnit = (state, k, rec) => ({ ...state, units: { ...state.units, [k]: rec } });

  return {
    dir, classesFile, keyOf, read, saveState, auditDemoted,
    ensure: () => base.ensureDir(dir),

    /** A demotion: the signed audit line FIRST, then the classes file. A failed file write leaves the audit line, which is enough. */
    demote({ workspaceId, identity, unit, run, reason }) {
      const bundle = needBundle(identity);
      const k = keyOf(unit);
      audit.append({ ruleId: 'desktop.class_demote:' + appKey(bundle), unit: k, run: String(run ?? ''), reason: String(reason ?? '') });
      const state = current({ workspaceId, identity });
      const prev = state.units[k] ?? { clean: 0 };
      return saveState({ workspaceId, identity, state: withUnit(state, k, { clean: prev.clean, state: 'demoted', reason: String(reason), ...(run ? { run: String(run) } : {}) }) });
    },
    /** `scarloop desktop classes <app> --reset <element>`: a signed line, then the file. */
    reset({ workspaceId, identity, unit }) {
      const bundle = needBundle(identity);
      const k = keyOf(unit);
      audit.append({ ruleId: 'desktop.class_reset:' + appKey(bundle), unit: k });
      const state = current({ workspaceId, identity });
      return saveState({ workspaceId, identity, state: withUnit(state, k, { clean: 0, state: 'probation' }) });
    },
    /** Five surprise-free attended presses: a signed line, then the file. */
    promote({ workspaceId, identity, unit }) {
      const bundle = needBundle(identity);
      const k = keyOf(unit);
      audit.append({ ruleId: 'desktop.class_promote:' + appKey(bundle), unit: k });
      const state = current({ workspaceId, identity });
      const prev = state.units[k] ?? { clean: 0 };
      return saveState({ workspaceId, identity, state: withUnit(state, k, { clean: Math.max(prev.clean, 5), state: 'promoted' }) });
    },
  };
}
