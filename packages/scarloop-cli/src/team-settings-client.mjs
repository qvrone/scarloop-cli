// The HARNESS side of the team settings. The harness holds the device key, so it (and only it) reads the person's two
// saved layers with the device-signed read of TS1 (`POST /api/computers/devices/:id/team-settings/read`) and writes
// the person's own row with the signed write. It keeps a cache on this computer, `<router home>/team-settings.json`
// (0600), with the time it was fetched, and says whether what it hands back is FRESH: fetched just now, or a cache
// fetched in the last 15 minutes. Nothing here ever waits long: a fetch is bounded (5 s) and a failure falls back to
// the cache, never to an error (D12). The resolver (team-settings.mjs) narrows review, review text and width when the
// answer is not fresh; this file only reports the facts honestly (a cache dated in the future is NOT fresh).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { signB64url } from './device-login.mjs';
import { isLocal } from './local-identity.mjs';

/** DESIGN (D12): a settings fetch is fresh for 15 minutes. */
export const SETTINGS_FRESH_MS = 15 * 60_000;
/** The bound on one cloud call: the team never waits longer than this for the server. */
export const SETTINGS_FETCH_TIMEOUT_MS = 5_000;
/** A cache dated further ahead than this (clock skew) is not trusted as fresh. */
export const SETTINGS_SKEW_MS = 60_000;

export const settingsCacheFile = (routerHome) => join(routerHome, 'team-settings.json');

/** Byte-identical to the backend's canonicalJson (device-progress.ts): sorted keys, undefined dropped. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    if (text === undefined) throw new TypeError('canonicalJson: value has no JSON form');
    return text;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

// ---- signed messages (byte-identical to apps/backend-api/src/modules/computers/device-team-settings.routes.ts) ----
export const settingsReadMessage = (deviceId, workspaceId, timestampMs) => `qvrone.team-settings-read.v1\n${deviceId}\n${workspaceId}\n${timestampMs}`;
export const settingsWriteHash = (expectedVersion, body) => createHash('sha256').update(canonicalJson({ expectedVersion, body }), 'utf8').digest('hex');
export const settingsWriteMessage = (deviceId, workspaceId, timestampMs, bodySha256Hex) => `qvrone.team-settings-write.v1\n${deviceId}\n${workspaceId}\n${timestampMs}\n${bodySha256Hex}`;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/**
 * A layer as the server sends it: {version, body, updatedAt} or null. The three answers are NOT the same: null or
 *   missing -> {layer: null, bad: false} nothing saved a well-formed layer -> {layer, bad: false} present but
 *   malformed -> {layer: null, bad: true} never "nothing saved": the caller makes the whole view not fresh
 */
export function layerState(v) {
  if (v === null || v === undefined) return { layer: null, bad: false };
  if (isObj(v) && Number.isInteger(v.version) && isObj(v.body)) return { layer: { version: v.version, body: v.body, updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : null }, bad: false };
  return { layer: null, bad: true };
}
export const malformedNote = (name) => `the saved ${name} settings were malformed and are not used, so review is off, review text is not shared and one agent runs at a time`;
export const cacheNote = (why) => `the settings cache kept on this computer was not trusted (${why}), so review is off, review text is not shared and one agent runs at a time`;

/**
 * The cache of THIS device and workspace, or null (missing, unreadable, another workspace or device, a shape that is
 * not ours). Integrity: the file must be a regular file (not a symlink), owned by this user, mode 0600; anything else
 * comes back as {untrusted: why} and the caller treats the cache as not fresh. No signature: a process running as
 * this user can read the device key and sign as well as we can, so a signature stops nothing; another local user or a
 * link planted in the folder is the real risk, and the owner and mode checks and the exclusive temp file stop those.
 */
export function readSettingsCache(file, { workspaceId, deviceId }) {
  let st;
  try { st = lstatSync(file); } catch { return null; }
  if (st.isSymbolicLink() || !st.isFile()) return { untrusted: 'it is not a plain file' };
  if (typeof process.getuid === 'function') {
    if (st.uid !== process.getuid()) return { untrusted: 'it is owned by another user' };
    if ((st.mode & 0o777) !== 0o600) return { untrusted: 'its permissions are not 0600' };
  }
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!isObj(parsed) || parsed.v !== 1 || parsed.workspaceId !== workspaceId || parsed.deviceId !== deviceId) return null;
  const at = Date.parse(parsed.fetchedAt);
  if (!Number.isFinite(at)) return null;
  const w = layerState(parsed.workspace);
  const p = layerState(parsed.personal);
  const problems = [...(w.bad ? [malformedNote('workspace')] : []), ...(p.bad ? [malformedNote('personal')] : [])];
  return { fetchedAtMs: at, fetchedAt: new Date(at).toISOString(), workspace: w.layer, personal: p.layer, problems };
}

export function writeSettingsCache(file, { workspaceId, deviceId, fetchedAtMs, workspace, personal }) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const record = { v: 1, workspaceId, deviceId, fetchedAt: new Date(fetchedAtMs).toISOString(), workspace, personal };
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw error;
  }
}

/**
 * The harness's settings feed. o {signIn, privateKey, fetch, now (ms), cacheFile, freshMs, timeoutMs}.
 *   view()  -> {fresh, source: 'server'|'cache'|'none', savedAt, workspace, personal}. Never throws, never waits past timeoutMs.
 *   save(expectedVersion, body) -> {status, body}: the signed write of this person's own row; status 0 when the cloud did not answer.
 */
export function createTeamSettingsFeed(o) {
  const { apiOrigin, workspaceId, deviceId } = o.signIn;
  const base = `${apiOrigin}/api/computers/devices/${deviceId}/team-settings`;
  const freshMs = Number.isInteger(o.freshMs) ? o.freshMs : SETTINGS_FRESH_MS;
  const timeoutMs = Number.isInteger(o.timeoutMs) ? o.timeoutMs : SETTINGS_FETCH_TIMEOUT_MS;
  // The cloud rejects a timestamp that is not newer than the last one it accepted for this device and route.
  let lastRead = 0;
  let lastWrite = 0;

  async function post(url, body) {
    try {
      const res = await o.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, body: isObj(json) ? json : {} };
    } catch {
      return { status: 0, body: {} };
    }
  }

  async function view() {
    // No server: there is no workspace and nobody else's settings, which is a complete answer (fresh), not a failed read.
    if (isLocal(o.signIn)) return { fresh: true, source: 'none', local: true, savedAt: null, workspace: null, personal: null };
    const t = o.now();
    const ts = Math.max(t, lastRead + 1);
    lastRead = ts;
    const signature = signB64url(o.privateKey, settingsReadMessage(deviceId, workspaceId, ts));
    const r = await post(`${base}/read`, { workspaceId, timestamp: ts, signature });
    if (r.status === 200 && ('workspace' in r.body || 'personal' in r.body)) {
      const w = layerState(r.body.workspace);
      const p = layerState(r.body.personal);
      const problems = [...(w.bad ? [malformedNote('workspace')] : []), ...(p.bad ? [malformedNote('personal')] : [])];
      // A malformed layer is NOT "nothing saved": the view is not fresh, and nothing is cached (a cache could only hold it as null).
      if (problems.length === 0) {
        try { writeSettingsCache(o.cacheFile, { workspaceId, deviceId, fetchedAtMs: t, workspace: w.layer, personal: p.layer }); } catch { /* a cache that cannot be written is not an error; the answer is still fresh */ }
      }
      return { fresh: problems.length === 0, source: 'server', savedAt: new Date(t).toISOString(), workspace: w.layer, personal: p.layer, ...(problems.length > 0 ? { problems } : {}) };
    }
    const cached = readSettingsCache(o.cacheFile, { workspaceId, deviceId });
    if (!cached) return { fresh: false, source: 'none', savedAt: null, workspace: null, personal: null };
    if (cached.untrusted) return { fresh: false, source: 'none', savedAt: null, workspace: null, personal: null, problems: [cacheNote(cached.untrusted)] };
    const age = t - cached.fetchedAtMs;
    // A cache dated in the future cannot be trusted as fresh (a changed clock must never widen anything).
    const fresh = age >= -SETTINGS_SKEW_MS && age <= freshMs && cached.problems.length === 0;
    return { fresh, source: 'cache', savedAt: cached.fetchedAt, workspace: cached.workspace, personal: cached.personal, ...(cached.problems.length > 0 ? { problems: cached.problems } : {}) };
  }

  async function save(expectedVersion, body) {
    const t = o.now();
    const ts = Math.max(t, lastWrite + 1);
    lastWrite = ts;
    const signature = signB64url(o.privateKey, settingsWriteMessage(deviceId, workspaceId, ts, settingsWriteHash(expectedVersion, body)));
    return post(`${base}/write`, { workspaceId, timestamp: ts, expectedVersion, body, signature });
  }

  return { view, save };
}
