// T3 end to end: a real run changes files (file.write, file.patch); `scarloop undo` puts them back through the gate and
// the signed audit chain; the undo itself can be undone. Starts a harness, so it runs outside a run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = new URL('../../../target/release/scarloop-sandbox', import.meta.url).pathname;

test('CP-6: scarloop undo restores what a driven run changed, is audited, and can itself be undone', async (t) => {
  const home = tempHome();
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cpr-')));
  writeFileSync(join(proj, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(proj, 'b.js'), 'export const b = 1;\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: realpathSync(tmpdir()), sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { throw new Error('no model in this test'); } }));
  t.after(() => h.stop());
  const cli = async (...args) => main(args, makeDeps(opts));
  const drive = async (...args) => JSON.parse((await cli('drive', ...args)).stdout);
  const open = await drive('open', 'change a and b, add c');
  assert.ok(!open.tools.some((x) => x.name.startsWith('checkpoint.')), 'a model run is never offered undo');
  let turn = open.turn;
  const step = async (calls) => { const b = await drive('step', open.driveId, String(turn), JSON.stringify(calls)); turn = b.turn; return b; };
  await step([{ name: 'file.read', args: { path: 'a.js' } }, { name: 'file.read', args: { path: 'b.js' } }]);
  await step([{ name: 'file.write', args: { path: 'a.js', content: 'export const a = 2;\n' } }]);
  await step([{ name: 'file.patch', args: { changes: [{ path: 'b.js', oldText: 'b = 1', newText: 'b = 2' }, { path: 'c.js', content: 'export const c = 3;\n' }] } }]);
  const early = await cli('undo');
  assert.notEqual(early.code, 0, 'no undo while the run is still working');
  assert.match(early.stderr, /run is in progress/);
  await cli('drive', 'say', open.driveId, String(turn), 'done');
  await cli('drive', 'cancel', open.driveId);
  assert.equal(readFileSync(join(proj, 'a.js'), 'utf8'), 'export const a = 2;\n');

  const list = await cli('undo', '--list');
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /a\.js/);
  const undo = await cli('undo');
  assert.equal(undo.code, 0, undo.stdout + undo.stderr);
  assert.match(undo.stdout, /restored a\.js/);
  assert.match(undo.stdout, /restored b\.js/);
  assert.match(undo.stdout, /removed c\.js/);
  assert.equal(readFileSync(join(proj, 'a.js'), 'utf8'), 'export const a = 1;\n');
  assert.equal(readFileSync(join(proj, 'b.js'), 'utf8'), 'export const b = 1;\n');
  assert.equal(existsSync(join(proj, 'c.js')), false);
  const audit = readFileSync(h.paths.audit, 'utf8');
  assert.match(audit, /checkpoint\.restore/, 'the undo is on the audit chain');
  assert.equal(verifyAudit(audit, h.publicKey).ok, true);

  const redoKey = undo.stdout.match(/scarloop undo (\S+)/)[1];
  const redo = await cli('undo', redoKey);
  assert.equal(redo.code, 0, redo.stdout + redo.stderr);
  assert.equal(readFileSync(join(proj, 'a.js'), 'utf8'), 'export const a = 2;\n');
});
