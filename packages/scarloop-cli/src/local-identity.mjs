// Working with no Qvrone server and no sign-in.
//
// The harness needs an id and a signing key either way: every line of the run audit is signed, and the notes, sessions
// and memory name a workspace. A signed-in computer has both from its sign-in (device-login.mjs). A computer with no
// sign-in makes its own here, once, and keeps them:
//   local.json            {v, deviceId, workspaceId, publicKeyFingerprint, keyIn, createdAt}. No secret, no server address.
//   the signing key       in the keychain (the same item a sign-in uses, so a later `scarloop login` keeps the key and the
//                         audit stays valid). Only where there is no working keychain (many Linux computers): the file
//                         local-device-key.pem, mode 0600, in the Scarloop home. Scarloop's own file tools and sandboxed
//                         commands may not read it. A connected agent (Claude Code, Codex) is a program of its own with the
//                         person's rights, so it could; a keychain is the stronger place where there is one.
//
// Rules:
//   LOCAL-1  a computer that IS signed in (device.json exists) never falls back to this: a broken or refused sign-in is an
//            error, as before. The person leaves the server on purpose, with `scarloop logout`.
//   LOCAL-2  nothing is sent to a Qvrone server in this mode (`cloudFetch` below refuses every such call).
//   LOCAL-3  a missing or changed local key is an error, never quietly replaced: a new key could not vouch for the old audit.
import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasSignIn, isThere, loadOrCreateDeviceKey, loadSignIn, publicKeyOf, SignInError } from './device-login.mjs';
import { DEVICE_KEY_NAME } from './keystore.mjs';

export const localFile = (home) => join(home, 'local.json');
export const localKeyFile = (home) => join(home, 'local-device-key.pem');

/** Said wherever a feature needs a server and there is none. */
export const NO_SERVER_WORDS = 'this computer works without a Qvrone server; to use one, sign in with scarloop login --api <origin> --workspace <id>';
export const isLocal = (signIn) => signIn?.local === true;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bad = (why) => new SignInError('NOT_SIGNED_IN', why);

const asSignIn = (r) => ({ v: 1, local: true, apiOrigin: null, workspaceId: r.workspaceId, deviceId: r.deviceId, publicKeyFingerprint: r.publicKeyFingerprint, pairedAt: r.createdAt });

const startAgain = (home) => 'To start again with a new key and a new audit, move ' + localFile(home) + (existsSync(localKeyFile(home)) ? ', ' + localKeyFile(home) : '') + ' and the data folder beside it away';

function readKeyFile(home) {
  try { chmodSync(localKeyFile(home), 0o600); } catch { /* read below says what is wrong */ }
  try { return createPrivateKey(readFileSync(localKeyFile(home), 'utf8')); } catch { return null; }
}

/** The identity made earlier on this computer, or null when there is none yet. Throws (LOCAL-3) when its key is gone or another. */
export async function readLocal(deps) {
  const path = localFile(deps.scarloopHome);
  if (!isThere(path)) return null;
  let r;
  try { r = JSON.parse(readFileSync(path, 'utf8')); } catch { throw bad('local.json is unreadable: ' + path + '. ' + startAgain(deps.scarloopHome)); }
  if (r?.v !== 1 || !UUID.test(r.deviceId) || !UUID.test(r.workspaceId) || typeof r.publicKeyFingerprint !== 'string' || !['keychain', 'file'].includes(r.keyIn)) {
    throw bad('local.json has an unknown shape: ' + path + '. ' + startAgain(deps.scarloopHome));
  }
  let privateKey = null;
  if (r.keyIn === 'file') privateKey = readKeyFile(deps.scarloopHome);
  else {
    const ks = deps.makeKeystore({ allowEphemeral: false });
    const stored = ks.mode === 'keychain' ? await ks.read(DEVICE_KEY_NAME) : null;
    if (stored) privateKey = createPrivateKey({ key: Buffer.from(stored, 'base64'), format: 'der', type: 'pkcs8' });
  }
  if (!privateKey || publicKeyOf(privateKey).fingerprint !== r.publicKeyFingerprint) {
    throw bad('the key that signs this computer\'s run audit is ' + (privateKey ? 'not the one it was made with' : 'missing') + ' ('
      + (r.keyIn === 'file' ? localKeyFile(deps.scarloopHome) : 'the keychain') + '). Put it back; or: ' + startAgain(deps.scarloopHome));
  }
  return { signIn: asSignIn(r), privateKey };
}

/** readLocal, or a new identity made and saved. The caller holds the harness lock, so one process makes it. */
export async function loadOrCreateLocal(deps) {
  const known = await readLocal(deps);
  if (known) return known;
  mkdirSync(deps.scarloopHome, { recursive: true, mode: 0o700 });
  let privateKey = null;
  let keyIn = 'keychain';
  try { privateKey = await loadOrCreateDeviceKey(deps.makeKeystore({ allowEphemeral: false })); } catch { keyIn = 'file'; }
  if (keyIn === 'file') {
    const path = localKeyFile(deps.scarloopHome);
    if (existsSync(path)) {
      privateKey = readKeyFile(deps.scarloopHome);
      if (!privateKey) throw bad('the signing key file is unreadable: ' + path + '. ' + startAgain(deps.scarloopHome));
    } else {
      ({ privateKey } = generateKeyPairSync('ed25519'));
      writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
      chmodSync(path, 0o600);
    }
    deps.print('scarloop: no working keychain on this computer, so the key that signs the run audit is in ' + path + ' (only you can read it)\n');
  }
  const r = { v: 1, deviceId: randomUUID(), workspaceId: randomUUID(), publicKeyFingerprint: publicKeyOf(privateKey).fingerprint, keyIn, createdAt: deps.now() };
  writeFileSync(localFile(deps.scarloopHome), JSON.stringify(r, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return { signIn: asSignIn(r), privateKey };
}

/** {signIn, privateKey} of this computer: its sign-in when it has one (LOCAL-1), else its own identity. Creates nothing. */
export async function loadIdentity(deps) {
  if (hasSignIn(deps)) return loadSignIn(deps);
  const local = await readLocal(deps);
  if (local) return local;
  throw bad('nothing has run on this computer yet: run scarloop start');
}

/**
 * May `scarloop logout` remove the signing key from the keychain? Not when this computer made it for itself before it signed
 * in, and not when runs here are signed with it: this computer goes back to working on its own, and a new key could not
 * vouch for those records (LOCAL-3).
 * The keychain item is one per person, not one per Scarloop home. With two homes, a logout in one that has no records of its
 * own still removes the key the other uses; that one then says so and changes nothing.
 */
export const ownsKey = (deps) => isThere(localFile(deps.scarloopHome)) || isThere(join(deps.scarloopHome, 'data', 'audit.jsonl'));

/** The fetch every module that talks to the Qvrone server gets: none of it leaves a computer with no server (LOCAL-2). */
export const cloudFetch = (signIn, fetch) => (isLocal(signIn) ? async () => { throw new Error(NO_SERVER_WORDS); } : fetch);
