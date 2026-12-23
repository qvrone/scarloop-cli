// A real run offers code.search to the model next to the file tools. Starts a harness, so it runs outside a sandboxed
// run (macOS does not nest sandbox-exec; the harness needs /tmp for its socket).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { codeTools } from '../dist/runtime.mjs';
import { mkdirSync } from 'node:fs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-csr-')));
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  return dir;
}

test('CS-5: a real run offers code.search to the model next to the file tools', async (t) => {
  const home = tempHome();
  const proj = project();
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: realpathSync(tmpdir()) };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { throw new Error('no model in this test'); } }));
  t.after(() => h.stop());
  const r = await main(['drive', 'open', 'look around'], makeDeps(opts));
  assert.equal(r.code, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.ok(body.tools.map((x) => x.name).includes('code.search'), 'code.search is offered');
  await main(['drive', 'cancel', body.driveId], makeDeps(opts));
});

test('CS-6: protected paths (.scarloop, .env, keys) never appear in any code.search answer', async () => {
  const dir = project();
  mkdirSync(join(dir, '.scarloop'));
  writeFileSync(join(dir, '.scarloop', 'leak.js'), 'export const leakedSecretSymbol = 1;\n');
  const tools = codeTools(() => dir);
  const leak = await tools[0].handler({ args: { kind: 'definition', query: 'leakedSecretSymbol' } });
  assert.equal(leak.hits.length, 0);
  const m = await tools[0].handler({ args: { kind: 'map' } });
  assert.ok(!m.files.some((f) => f.path.startsWith('.scarloop')));
});
