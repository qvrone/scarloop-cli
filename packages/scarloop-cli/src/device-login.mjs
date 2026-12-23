// Device sign-in (SDK-1c). Reuses the cloud pairing routes in
// apps/backend-api/src/modules/computers/computers.routes.ts:
//   the owner creates a code and approves this device's public key in the panel,
//   the CLI redeems the code with a signature, then proves the sign-in with one signed heartbeat.
// The private key lives in the keychain only. device.json holds no secret.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICE_KEY_NAME } from './keystore.mjs';

export const CLOUD_TIMEOUT_MS = 10_000;
export const MAX_LINE_BYTES = 256;

export class SignInError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // USAGE | NO_KEYCHAIN | NOT_SIGNED_IN | CLOUD
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function validateApiOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new SignInError('USAGE', 'the API origin is not a URL'); }
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) throw new SignInError('USAGE', 'the API origin must be https (or http on localhost)');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new SignInError('USAGE', 'the API origin must be an origin only, with no path or credentials');
  }
  return url.origin;
}

export function validateWorkspaceId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new SignInError('USAGE', 'the workspace id must be a UUID');
  }
  return value.toLowerCase();
}

export function validateCode(value) {
  const code = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new SignInError('USAGE', 'the pairing code must be the 43-character one-use code from the panel');
  return code;
}

export const heartbeatMessage = (deviceId, workspaceId, timestampMs) =>
  `qvrone.device-heartbeat.v1\n${deviceId}\n${workspaceId}\n${timestampMs}`;

export function publicKeyOf(privateKey) {
  const publicKey = createPublicKey(privateKey);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    fingerprint: createHash('sha256').update(der).digest('hex'),
  };
}

export const signB64url = (privateKey, message) => sign(null, Buffer.from(message), privateKey).toString('base64url');

function keyFromStored(stored) {
  return createPrivateKey({ key: Buffer.from(stored, 'base64'), format: 'der', type: 'pkcs8' });
}

export async function loadOrCreateDeviceKey(ks, ownKey = null) {
  if (ks.mode !== 'keychain') throw new SignInError('NO_KEYCHAIN', 'device sign-in needs a keychain; none is available on this computer');
  const stored = await ks.read(DEVICE_KEY_NAME);
  if (stored) {
    const key = keyFromStored(stored);
    if (ownKey && publicKeyOf(key).fingerprint !== publicKeyOf(ownKey).fingerprint) {
      throw new SignInError('NO_KEYCHAIN', 'the keychain holds the key of another Scarloop folder of yours, and this one signs its records with its own: sign in from that folder, or sign it out first');
    }
    return key;
  }
  const privateKey = ownKey ?? generateKeyPairSync('ed25519').privateKey;
  await ks.set(DEVICE_KEY_NAME, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'));
  return privateKey;
}

const deviceFile = (home) => join(home, 'device.json');
/** Does this computer have a sign-in to a Qvrone server (good or broken)? If not, it works on its own (local-identity.mjs). */
export const hasSignIn = (deps) => isThere(deviceFile(deps.scarloopHome));
/** Only "no such file" counts as not there. A broken link, or a folder that cannot be read, is there: its reader then says what is wrong. */
export function isThere(path) {
  try { lstatSync(path); return true; } catch (error) { return error?.code !== 'ENOENT'; }
}

function writePrivateJson(path, value) {
  const tmp = path + '.tmp-' + process.pid;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

async function post(deps, url, body) {
  try {
    const res = await deps.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } catch {
    return { status: 0, body: {} };
  }
}

// One signed heartbeat. Returns the HTTP status (204 = accepted, 0 = unreachable).
export async function heartbeat(signIn, privateKey, deps) {
  const timestamp = deps.now();
  const signature = signB64url(privateKey, heartbeatMessage(signIn.deviceId, signIn.workspaceId, timestamp));
  const r = await post(deps, `${signIn.apiOrigin}/api/computers/devices/${signIn.deviceId}/heartbeat`,
    { workspaceId: signIn.workspaceId, timestamp, signature });
  return r.status;
}

// opts: {api, workspace}. The code is read from stdin (never argv). `ownKey`: the key this computer made for itself (local-identity.mjs).
export async function login(opts, deps, { ownKey = null } = {}) {
  const apiOrigin = validateApiOrigin(opts.api);
  const workspaceId = validateWorkspaceId(opts.workspace);
  const ks = deps.makeKeystore({ allowEphemeral: false });
  const privateKey = await loadOrCreateDeviceKey(ks, ownKey);
  const { publicKeyPem, fingerprint } = publicKeyOf(privateKey);
  deps.print([
    'This computer\'s public key (fingerprint ' + fingerprint.slice(0, 16) + '…):',
    publicKeyPem.trimEnd(),
    'In the Scarloop panel, open Agents → Devices, create a pairing code, paste this key and approve it.',
    'Then paste the one-use code here and press Enter:',
  ].join('\n') + '\n');
  const code = validateCode(await deps.readLine(MAX_LINE_BYTES));
  const redeem = await post(deps, `${apiOrigin}/api/computers/pairings/redeem`,
    { token: code, workspaceId, publicKeyPem, signature: signB64url(privateKey, code) });
  if (redeem.status !== 201 || typeof redeem.body.deviceId !== 'string') {
    throw new SignInError('CLOUD', redeem.status === 0
      ? 'the Qvrone cloud did not answer'
      : 'the cloud refused the code (status ' + redeem.status + '): approve this key first, or create a new code');
  }
  const signIn = { v: 1, apiOrigin, workspaceId, deviceId: redeem.body.deviceId, publicKeyFingerprint: fingerprint, pairedAt: redeem.body.pairedAt ?? deps.now() };
  // Read-back: the sign-in counts only once the cloud accepts a heartbeat signed by this key.
  const beat = await heartbeat(signIn, privateKey, deps);
  if (beat !== 204) throw new SignInError('CLOUD', 'paired, but the cloud refused the first heartbeat (status ' + beat + '); run scarloop login again with a new code');
  mkdirSync(deps.scarloopHome, { recursive: true, mode: 0o700 });
  chmodSync(deps.scarloopHome, 0o700);
  writePrivateJson(deviceFile(deps.scarloopHome), signIn);
  return signIn;
}

/** `keepKey`: this computer's own records are signed with the key (local-identity.mjs ownsKey): only the sign-in is forgotten. */
export async function logout(deps, { keepKey = false } = {}) {
  const ks = deps.makeKeystore({ allowEphemeral: false });
  rmSync(deviceFile(deps.scarloopHome), { force: true });
  if (!keepKey) await ks.remove(DEVICE_KEY_NAME);
}

// Returns {signIn, privateKey} or throws NOT_SIGNED_IN. The keychain key must match the recorded fingerprint.
export async function loadSignIn(deps) {
  const path = deviceFile(deps.scarloopHome);
  if (!existsSync(path)) throw new SignInError('NOT_SIGNED_IN', 'not signed in: run scarloop login');
  let signIn;
  try { signIn = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new SignInError('NOT_SIGNED_IN', 'device.json is unreadable: run scarloop login'); }
  if (signIn?.v !== 1 || typeof signIn.deviceId !== 'string' || typeof signIn.publicKeyFingerprint !== 'string') {
    throw new SignInError('NOT_SIGNED_IN', 'device.json has an unknown shape: run scarloop login');
  }
  validateApiOrigin(signIn.apiOrigin);
  validateWorkspaceId(signIn.workspaceId);
  const ks = deps.makeKeystore({ allowEphemeral: false });
  if (ks.mode !== 'keychain') throw new SignInError('NOT_SIGNED_IN', 'no keychain: the device key cannot be read');
  const stored = await ks.read(DEVICE_KEY_NAME);
  if (!stored) throw new SignInError('NOT_SIGNED_IN', 'the device key is missing from the keychain: run scarloop login');
  const privateKey = keyFromStored(stored);
  if (publicKeyOf(privateKey).fingerprint !== signIn.publicKeyFingerprint) {
    throw new SignInError('NOT_SIGNED_IN', 'the keychain key does not match this sign-in: run scarloop login');
  }
  return { signIn, privateKey };
}
