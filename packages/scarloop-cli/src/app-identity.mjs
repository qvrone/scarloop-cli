// -addendum-1 slice: who an app really is, read from the operating system and never from a model or a name.
//
// Why: a seed row ("these Calculator keys are scratch presses") must apply to Apple's Calculator and to nothing that merely
// calls itself "Calculator". So the identity is the bundle id the OS reports for the app's PID, and it counts only when the
// app's code signature agrees:
//   (a) the pid (from the adapter's app list) -> `lsappinfo info -only bundleid|bundlepath <pid>` -> bundle id and app path;
//   (b) `codesign -dv` on that path: the signing Identifier must equal the bundle id, and the signature is either Apple's own
//       (`codesign -R="anchor apple"` verifies) or carries a Team Identifier and verifies strictly;
//   (c) when the adapter's own list also gave a bundle id, it must equal (a) (a stricter cross-check than the design asks for).
// Any read that fails, times out, is ambiguous or disagrees makes the identity `unreadable`: seed rows do not apply and the
// press is GUIDE (fail closed, safe and slow).
//
// Runs in the harness (the CLI process). Every OS call is `execFile` with a fixed program path and fixed arguments (the pid
// is an integer and the app path comes from the OS, absolute, never starting with "-"): no shell string anywhere.
// Pure apart from the injected `execFile`, which tests replace; nothing here presses, opens or writes anything.
import { execFile as nodeExecFile } from 'node:child_process';

export const LSAPPINFO = '/usr/bin/lsappinfo';
export const CODESIGN = '/usr/bin/codesign';
export const EXEC_TIMEOUT_MS = 5000;
const MAX_BUFFER = 1024 * 1024;
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/;
const TEAM_ID = /^[A-Z0-9]{10}$/;

/** @typedef {{ status: 'read', bundleId: string, appPath: string, signature: { kind: 'apple' } | { kind: 'team', teamId: string }, adapterBundleId: string | null }} IdentityRead */
/** @typedef {{ status: 'unreadable', reason: string }} IdentityUnreadable */

export const unreadable = (reason) => ({ status: 'unreadable', reason: String(reason) });

/** The default runner: execFile with fixed arguments, a timeout and a buffer cap. Resolves { code, stdout, stderr }; never throws. */
export function defaultExecFile(file, args) {
  return new Promise((resolve) => {
    nodeExecFile(file, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
      const code = error === null || error === undefined ? 0 : (typeof error.code === 'number' ? error.code : (error.killed ? 'timeout' : 'error'));
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** `lsappinfo info -only <key> <pid>` prints `"<Key>"="<value>"`. Returns the value or null. */
export function lsappinfoValue(output, key) {
  const m = new RegExp('^\\s*"' + key + '"\\s*=\\s*"([^"\\n]*)"\\s*$', 'm').exec(String(output));
  return m === null ? null : m[1];
}

/** The fields `codesign -dv --verbose=4` prints to stderr. */
export function parseCodesign(text) {
  const out = { identifier: null, teamId: null, authorities: [] };
  for (const line of String(text).split('\n')) {
    const i = line.indexOf('=');
    if (i < 0) continue;
    const k = line.slice(0, i);
    const v = line.slice(i + 1).trim();
    if (k === 'Identifier' && out.identifier === null) out.identifier = v;
    else if (k === 'TeamIdentifier') out.teamId = v === 'not set' ? null : v;
    else if (k === 'Authority') out.authorities.push(v);
  }
  return out;
}

const okPid = (pid) => Number.isInteger(pid) && pid > 1 && pid < 4_194_304;
const okPath = (p) => typeof p === 'string' && p.startsWith('/') && p.endsWith('.app') && !p.includes('\n') && p.length < 1024;

/**
 * Reads one running app's identity from the OS and its signature.
 * @param {{ pid: number, adapterBundleId?: string | null, execFile?: (file: string, args: string[]) => Promise<{code: number | string, stdout: string, stderr: string}> }} o
 * @returns {Promise<IdentityRead | IdentityUnreadable>}
 */
export async function readAppIdentity({ pid, adapterBundleId = null, execFile = defaultExecFile } = {}) {
  if (!okPid(pid)) return unreadable('the app has no readable pid');
  if (adapterBundleId !== null && (typeof adapterBundleId !== 'string' || !BUNDLE_ID.test(adapterBundleId))) return unreadable('the adapter gave a malformed bundle id');
  const pidArg = String(pid);

  // (a) pid -> bundle id and app path, from the OS
  const idRun = await execFile(LSAPPINFO, ['info', '-only', 'bundleid', pidArg]);
  if (idRun.code !== 0) return unreadable('lsappinfo could not read the bundle id');
  const bundleId = lsappinfoValue(idRun.stdout, 'CFBundleIdentifier');
  if (bundleId === null || !BUNDLE_ID.test(bundleId)) return unreadable('the OS reported no usable bundle id for this pid');
  const pathRun = await execFile(LSAPPINFO, ['info', '-only', 'bundlepath', pidArg]);
  if (pathRun.code !== 0) return unreadable('lsappinfo could not read the app path');
  const appPath = lsappinfoValue(pathRun.stdout, 'LSBundlePath');
  if (!okPath(appPath)) return unreadable('the OS reported no usable app path for this pid');

  // (c) the adapter's own bundle id, when it gave one, must be the same
  if (adapterBundleId !== null && adapterBundleId !== bundleId) return unreadable('the adapter and the OS disagree on the bundle id');

  // (b) the code signature of that path must agree
  const dv = await execFile(CODESIGN, ['-dv', '--verbose=4', appPath]);
  if (dv.code !== 0) return unreadable('codesign could not read the signature');
  const sig = parseCodesign(dv.stderr + '\n' + dv.stdout);
  if (sig.identifier === null || sig.identifier !== bundleId) return unreadable('the code signature names another identifier than the bundle id');
  const apple = await execFile(CODESIGN, ['--verify', '--strict', '-R=anchor apple', appPath]);
  if (apple.code === 0) return { status: 'read', bundleId, appPath, signature: { kind: 'apple' }, adapterBundleId };
  if (sig.teamId === null || !TEAM_ID.test(sig.teamId)) return unreadable('the app is not Apple-signed and carries no team identifier');
  const strict = await execFile(CODESIGN, ['--verify', '--strict', appPath]);
  if (strict.code !== 0) return unreadable('the code signature does not verify');
  return { status: 'read', bundleId, appPath, signature: { kind: 'team', teamId: sig.teamId }, adapterBundleId };
}

/**
 * The pid (and the adapter's bundle id, when it has one) of one app in `agent-desktop list-apps` output. The name is compared
 * exactly; two entries of that name are ambiguous, so the answer is unreadable (never "the first one").
 * @param {unknown} listJson  the parsed envelope ({ ok, data: { apps: [...] } }) or just its `data`
 * @returns {{ pid: number, adapterBundleId: string | null } | IdentityUnreadable}
 */
export function appFromList(listJson, appName) {
  const data = listJson && typeof listJson === 'object' && 'data' in listJson ? listJson.data : listJson;
  const apps = data && typeof data === 'object' && Array.isArray(data.apps) ? data.apps : null;
  if (apps === null || typeof appName !== 'string' || appName === '') return unreadable('the app list could not be read');
  const hits = apps.filter((a) => a && typeof a === 'object' && a.name === appName);
  if (hits.length === 0) return unreadable('the app is not in the adapter\'s app list');
  if (hits.length > 1) return unreadable('two running apps carry this name');
  const [a] = hits;
  if (!okPid(a.pid)) return unreadable('the app has no readable pid');
  return { pid: a.pid, adapterBundleId: typeof a.bundle_id === 'string' ? a.bundle_id : null };
}

/**
 * One call for the harness: the app's name -> its identity. `listApps()` returns the parsed `list-apps` envelope.
 * @returns {Promise<IdentityRead | IdentityUnreadable>}
 */
export async function identityOfApp({ appName, listApps, execFile = defaultExecFile }) {
  let list;
  try { list = await listApps(); } catch { return unreadable('the app list could not be read'); }
  const found = appFromList(list, appName);
  if (found.status === 'unreadable') return found;
  return readAppIdentity({ pid: found.pid, adapterBundleId: found.adapterBundleId, execFile });
}

/** The key a seed row, a classes file and a demotion line use for an identity: the bundle id, or null when unreadable. */
export const identityKey = (identity) => (identity && identity.status === 'read' && typeof identity.bundleId === 'string' ? identity.bundleId : null);
