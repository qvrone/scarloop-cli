// In a real run, file.patch is offered, and the goal guard sees EVERY path it changes: a patch that touches a file the
// goal says must not change is refused, like file.write would be. Starts a harness, so it runs outside a run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = new URL('../../../target/release/scarloop-sandbox', import.meta.url).pathname;

test('FP-6: file.patch is offered; a patch touching a file the goal keeps unchanged is refused and nothing lands', async (t) => {
  const home = tempHome();
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-fpr-')));
  writeFileSync(join(proj, 'stats.js'), 'export const sum = 1;\n');
  writeFileSync(join(proj, 'stats.test.js'), '// the test\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: realpathSync(tmpdir()), sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { throw new Error('no model in this test'); } }));
  t.after(() => h.stop());
  const drive = async (...args) => { const r = await main(['drive', ...args], makeDeps(opts)); return JSON.parse(r.stdout); };
  const open = await drive('open', 'change stats.js only');
  assert.ok(open.tools.map((x) => x.name).includes('file.patch'), 'file.patch is offered');
  let turn = open.turn;
  const step = async (calls) => { const b = await drive('step', open.driveId, String(turn), JSON.stringify(calls)); turn = b.turn; return b; };
  await step([{ name: 'goal.set', args: { program: 'done :- file_contains("stats.js", "2"), not changed("stats.test.js").' } }]);
  await step([{ name: 'file.read', args: { path: 'stats.js' } }, { name: 'file.read', args: { path: 'stats.test.js' } }]);
  const b = await step([{ name: 'file.patch', args: { changes: [{ path: 'stats.js', content: 'export const sum = 2;\n' }, { path: 'stats.test.js', content: '// weakened\n' }] } }]);
  assert.match(b.view, /GOAL_WOULD_BE_IMPOSSIBLE|stats\.test\.js/);
  assert.equal(readFileSync(join(proj, 'stats.test.js'), 'utf8'), '// the test\n');
  assert.equal(readFileSync(join(proj, 'stats.js'), 'utf8'), 'export const sum = 1;\n');
  await drive('cancel', open.driveId);
});
