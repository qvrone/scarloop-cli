import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { DEVICE_KEY_NAME } from '../src/keystore.mjs';
import { login, publicKeyOf, validateApiOrigin, SignInError } from '../src/device-login.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, anyFileContains, scriptedFetch } from './helpers.mjs';
import { startCloudFixture } from './contract/start-fixture.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const CODE = 'C'.repeat(43);
const okCloud = () => scriptedFetch([
  [/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', workspaceId: WS, pairedAt: 1 } }],
  [/\/heartbeat$/, { status: 204 }],
]);

test('L1: after sign-in the device private key is in the keychain only, never in a file', async () => {
  const home = tempHome();
  const kc = fakeKeychain();
  const { fetch } = okCloud();
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps({ home: join(home, '.scarloop'), keychain: kc, fetch, lines: [CODE] }));
  const stored = kc.items.get(DEVICE_KEY_NAME);
  assert.match(stored, /^[A-Za-z0-9+/=]{64}$/);
  const pkcs8Pem = createPrivateKey({ key: Buffer.from(stored, 'base64'), format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' }).toString();
  const rawB64 = pkcs8Pem.split('\n')[1];
  assert.equal(anyFileContains(home, stored), false, 'base64 DER of the key found in a file');
  assert.equal(anyFileContains(home, rawB64), false, 'PEM body of the key found in a file');
  const file = join(home, '.scarloop', 'device.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, '.scarloop')).mode & 0o777, 0o700);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), ['apiOrigin', 'deviceId', 'pairedAt', 'publicKeyFingerprint', 'v', 'workspaceId']);
});

test('L2: with no keychain, login is refused (exit 3) and nothing is written or sent', async () => {
  const home = tempHome();
  const { fetch, calls } = okCloud();
  const r = await main(['login', '--api', 'https://api.example.test', '--workspace', WS], makeDeps({ home, keychain: null, fetch, lines: [CODE] }));
  assert.equal(r.code, 3);
  assert.match(r.stderr, /needs a keychain/);
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(home, 'device.json')), false);
});

test('L3: a refused first heartbeat means no sign-in is recorded (exit 9)', async () => {
  const home = tempHome();
  const { fetch, calls } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 401 }],
  ]);
  const r = await main(['login', '--api', 'https://api.example.test', '--workspace', WS], makeDeps({ home, keychain: fakeKeychain(), fetch, lines: [CODE] }));
  assert.equal(r.code, 9);
  assert.equal(calls.length, 2);
  assert.equal(existsSync(join(home, 'device.json')), false);
});


test('L5: a retry reuses the keychain key, so the approved fingerprint stays the same', async () => {
  const kc = fakeKeychain();
  const fingerprints = [];
  for (let i = 0; i < 2; i += 1) {
    const deps = makeDeps({ home: tempHome(), keychain: kc, fetch: okCloud().fetch, lines: [CODE] });
    fingerprints.push((await login({ api: 'https://api.example.test', workspace: WS }, deps)).publicKeyFingerprint);
  }
  assert.equal(fingerprints[0], fingerprints[1]);
  const stored = kc.items.get(DEVICE_KEY_NAME);
  const pub = publicKeyOf(createPrivateKey({ key: Buffer.from(stored, 'base64'), format: 'der', type: 'pkcs8' }));
  assert.equal(pub.fingerprint, fingerprints[0]);
  assert.equal(createPublicKey(pub.publicKeyPem).asymmetricKeyType, 'ed25519');
});

test('L6: a malformed code is refused before any network call (exit 2)', async () => {
  for (const bad of ['', 'short', 'C'.repeat(42) + '!', 'C'.repeat(44)]) {
    const { fetch, calls } = okCloud();
    const r = await main(['login', '--api', 'https://api.example.test', '--workspace', WS], makeDeps({ home: tempHome(), keychain: fakeKeychain(), fetch, lines: [bad] }));
    assert.equal(r.code, 2, bad);
    assert.equal(calls.length, 0, bad);
  }
});

test('L7: the API origin must be https, or http on loopback, with no path or credentials', () => {
  assert.equal(validateApiOrigin('https://api.scarloop.example'), 'https://api.scarloop.example');
  assert.equal(validateApiOrigin('http://127.0.0.1:3001'), 'http://127.0.0.1:3001');
  assert.equal(validateApiOrigin('http://localhost:3001'), 'http://localhost:3001');
  for (const bad of ['http://evil.example', 'ftp://x.example', 'https://u:p@x.example', 'https://x.example/path', 'https://x.example/?q=1', 'not a url']) {
    assert.throws(() => validateApiOrigin(bad), SignInError, bad);
  }
});

test('the key command still refuses the device key name', async () => {
  const r = await main(['key', 'status', DEVICE_KEY_NAME], makeDeps({ home: tempHome(), keychain: fakeKeychain() }));
  assert.equal(r.code, 2);
});
