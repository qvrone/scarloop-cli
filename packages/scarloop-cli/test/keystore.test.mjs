import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeystore, KeystoreError } from '../src/keystore.mjs';
import { main } from '../src/cli.mjs';

const PLANTED = 'sk-planted-fixture-1234567890';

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
const noKeychain = { platform: 'linux', which: () => false };

function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(p));
    else if (statSync(p).isFile()) out.push(p);
  }
  return out;
}
function anyFileContains(dir, needle) {
  return filesUnder(dir).some((f) => readFileSync(f, 'utf8').includes(needle));
}

test('G-1.3c: the value reaches secret-tool on stdin, never on argv', async () => {
  const kc = fakeKeychain();
  const ks = createKeystore(linuxKeychain(kc.exec));
  await ks.set('SARVAM_API_KEY', PLANTED);
  assert.equal(kc.calls.length, 1);
  assert.equal(kc.calls[0].input, PLANTED);
  assert.equal(kc.calls[0].args.some((a) => a.includes(PLANTED)), false);
});

test('G-1.3a: key set writes no file; the value appears in no file under the temp home', async () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-home-'));
  // Code that writes under os.homedir() reads process.env.HOME. The scan must cover
  // that same directory, so HOME is pointed at it for this test only.
  const realHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const kc = fakeKeychain();
    const code = await main(['key', 'set', 'ANTHROPIC_API_KEY'], {
      version: 'x', pathEnv: '', fsOps: {},
      readStdin: async () => PLANTED,
      makeKeystore: (o) => createKeystore({ ...linuxKeychain(kc.exec), ...o, env: { HOME: home } }),
    });
    assert.equal(code.code, 0);
    assert.equal(kc.items.get('ANTHROPIC_API_KEY'), PLANTED);
    assert.equal(anyFileContains(home, PLANTED), false);
    // Shipped code only: this test file itself contains the planted literal.
    assert.equal(anyFileContains(new URL('../src', import.meta.url).pathname, PLANTED), false);
    assert.equal(anyFileContains(new URL('../bin', import.meta.url).pathname, PLANTED), false);
  } finally {
    if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// N3 / G-2.4: the macOS backend has no run here, but its argv and quoting are testable
// with a fake exec. The value must travel on `security -i` stdin, never in argv.
test('G-2.4: darwin store sends the value on security -i stdin, never in argv, with " and \\ escaped', async () => {
  const calls = [];
  const exec = async (file, args, { input }) => { calls.push({ file, args, input }); return { code: 0, stdout: '' }; };
  const ks = createKeystore({ platform: 'darwin', which: () => true, exec });
  assert.equal(ks.backend, 'macos-security');
  const tricky = 'a"b\\c' + PLANTED;
  await ks.set('SARVAM_API_KEY', tricky);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'security');
  assert.deepEqual(calls[0].args, ['-i']);
  assert.equal(calls[0].args.some((a) => a.includes(PLANTED)), false);
  assert.equal(calls[0].input, 'add-generic-password -U -s Scarloop -a SARVAM_API_KEY -w "a\\"b\\\\c' + PLANTED + '"\n');
});

test('G-1.3b: ephemeral mode refuses set and writes nothing', async () => {
  const ks = createKeystore({ ...noKeychain, env: {} });
  assert.equal(ks.mode, 'ephemeral');
  await assert.rejects(ks.set('SARVAM_API_KEY', PLANTED), (e) => e instanceof KeystoreError && e.code === 'NO_KEYCHAIN');
  const none = createKeystore({ ...noKeychain, allowEphemeral: false, env: {} });
  assert.equal(none.mode, 'none');
  await assert.rejects(none.set('SARVAM_API_KEY', PLANTED), (e) => e.code === 'NO_KEYCHAIN');
});

test('G-1.3d: key set and key status never print the value; status reports presence only', async () => {
  const kc = fakeKeychain();
  const deps = {
    version: 'x', pathEnv: '', fsOps: {},
    readStdin: async () => PLANTED,
    makeKeystore: (o) => createKeystore({ ...linuxKeychain(kc.exec), ...o, env: {} }),
  };
  const set = await main(['key', 'set', 'SARVAM_API_KEY'], deps);
  const status = await main(['key', 'status', 'SARVAM_API_KEY'], deps);
  assert.equal(set.code, 0);
  assert.equal(status.code, 0);
  assert.equal(status.stdout, 'SARVAM_API_KEY: present (keychain)\n');
  for (const out of [set, status]) assert.equal((out.stdout + out.stderr).includes(PLANTED), false);
});

test('G-keys: only the two model key names are accepted', async () => {
  const r = await main(['key', 'set', 'FOO'], { version: 'x', pathEnv: '', fsOps: {}, readStdin: async () => PLANTED, makeKeystore: () => { throw new Error('must not be reached'); } });
  assert.equal(r.code, 2);
});

test('empty and control-character values are refused', async () => {
  const ks = createKeystore(linuxKeychain(fakeKeychain().exec));
  await assert.rejects(ks.set('SARVAM_API_KEY', ''), (e) => e.code === 'BAD_VALUE');
  await assert.rejects(ks.set('SARVAM_API_KEY', 'a\nb'), (e) => e.code === 'BAD_VALUE');
});
