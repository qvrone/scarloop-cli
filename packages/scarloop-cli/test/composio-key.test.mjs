import test from 'node:test';
import assert from 'node:assert/strict';
// Namespace import: a missing named export fails an assertion, not the module link.
import * as keystore from '../src/keystore.mjs';
import { main } from '../src/cli.mjs';

const PLANTED = 'ak_planted_fixture_0123456789';

// Fake secret-tool: an in-memory map. Records argv and stdin of every call.
function fakeKeychain() {
  const items = new Map();
  const calls = [];
  const exec = async (file, args, { input }) => {
    calls.push({ file, args, input });
    const get = (flag) => args[args.indexOf(flag) + 1];
    if (args[0] === 'store') { items.set(get('account'), input); return { code: 0, stdout: '' }; }
    if (args[0] === 'lookup') {
      const v = items.get(get('account'));
      return v === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: v + '\n' };
    }
    if (args[0] === 'clear') { items.delete(get('account')); return { code: 0, stdout: '' }; }
    return { code: 9, stdout: '' };
  };
  return { exec, calls, items };
}
const linuxKeychain = (exec) => ({ platform: 'linux', which: () => true, exec });

function depsFor(kc) {
  return {
    version: 'x', pathEnv: '', fsOps: {},
    readStdin: async () => PLANTED,
    makeKeystore: (o) => keystore.createKeystore({ ...linuxKeychain(kc.exec), ...o, env: {} }),
  };
}

test('A53 S1a: SERVICE_KEY_NAMES is exactly COMPOSIO_API_KEY and frozen', () => {
  assert.deepEqual(keystore.SERVICE_KEY_NAMES, ['COMPOSIO_API_KEY']);
  assert.equal(Object.isFrozen(keystore.SERVICE_KEY_NAMES), true);
});

test('A53 S1a: KEY_NAMES stays the three model keys; the service key is never a model key', () => {
  assert.deepEqual(keystore.KEY_NAMES, ['SARVAM_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_COMPAT_API_KEY']);
});

test('A53 S1a: key set COMPOSIO_API_KEY stores the value via stdin only and never prints it', async () => {
  const kc = fakeKeychain();
  const set = await main(['key', 'set', 'COMPOSIO_API_KEY'], depsFor(kc));
  assert.equal(set.code, 0);
  const stores = kc.calls.filter((c) => c.args[0] === 'store');
  assert.equal(stores.length, 1);
  assert.equal(stores[0].input, PLANTED);
  for (const c of kc.calls) {
    for (const a of c.args) assert.equal(String(a).includes(PLANTED), false);
    assert.equal(String(c.file).includes(PLANTED), false);
  }
  assert.equal(kc.items.get('COMPOSIO_API_KEY'), PLANTED);
  assert.equal((set.stdout + set.stderr).includes(PLANTED), false);
  assert.ok(set.stdout.includes('COMPOSIO_API_KEY stored'));
});

test('A53 S1a: key status COMPOSIO_API_KEY reports presence only', async () => {
  const kc = fakeKeychain();
  const deps = depsFor(kc);
  const set = await main(['key', 'set', 'COMPOSIO_API_KEY'], deps);
  assert.equal(set.code, 0);
  const status = await main(['key', 'status', 'COMPOSIO_API_KEY'], deps);
  assert.equal(status.code, 0);
  assert.equal(status.stdout, 'COMPOSIO_API_KEY: present (keychain)\n');
  assert.equal((status.stdout + status.stderr).includes(PLANTED), false);
});

test('A53 S1a: key delete COMPOSIO_API_KEY removes the item', async () => {
  const kc = fakeKeychain();
  const deps = depsFor(kc);
  const set = await main(['key', 'set', 'COMPOSIO_API_KEY'], deps);
  assert.equal(set.code, 0);
  assert.equal(kc.items.has('COMPOSIO_API_KEY'), true);
  const del = await main(['key', 'delete', 'COMPOSIO_API_KEY'], deps);
  assert.equal(del.code, 0);
  assert.equal(kc.items.has('COMPOSIO_API_KEY'), false);
});

test('A53 S1a: a near name (COMPOSIO_KEY) is still refused before the keystore', async () => {
  const r = await main(['key', 'set', 'COMPOSIO_KEY'], {
    version: 'x', pathEnv: '', fsOps: {},
    readStdin: async () => PLANTED,
    makeKeystore: () => { throw new Error('must not be reached'); },
  });
  assert.equal(r.code, 2);
});

test('A53 S1a: createKeystore().read(COMPOSIO_API_KEY) returns the stored value (launcher path)', async () => {
  const kc = fakeKeychain();
  const ks = keystore.createKeystore(linuxKeychain(kc.exec));
  await ks.set('COMPOSIO_API_KEY', PLANTED);
  assert.equal(await ks.read('COMPOSIO_API_KEY'), PLANTED);
});
