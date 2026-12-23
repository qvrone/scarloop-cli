// end to end: a run keeps the computer awake until it ends (also when cancelled), and a run that slept does not end on
// its time limit for the slept time. Starts a harness, so it runs outside a run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = new URL('../../../target/release/scarloop-sandbox', import.meta.url).pathname;

async function setup(extra) {
  const home = tempHome();
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-sl-')));
  writeFileSync(join(proj, 'a.js'), 'export const a = 1;\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: realpathSync(tmpdir()), sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, ...extra, makeProvider: () => { throw new Error('no model in this test'); } }));
  const drive = async (...args) => JSON.parse((await main(['drive', ...args], makeDeps(opts))).stdout);
  return { h, drive };
}
const holdsLog = () => {
  const log = [];
  return { log, keepAwake: { supported: true, hold: (cap) => { log.push(['hold', cap]); return () => log.push(['release']); } } };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('SL-1: a run holds the computer awake until it ends, and a cancelled run releases it too', async (t) => {
  const aw = holdsLog();
  const c = await setup({ keepAwake: aw.keepAwake });
  t.after(() => c.h.stop());
  const a = await c.drive('open', 'first');
  assert.deepEqual(aw.log.map((x) => x[0]), ['hold'], 'held while the run works');
  assert.ok(aw.log[0][1] > 60 * 60_000, 'capped at the run deadline');
  await c.drive('cancel', a.driveId);
  for (let i = 0; i < 50 && aw.log.length < 2; i++) await wait(50);
  assert.deepEqual(aw.log.map((x) => x[0]), ['hold', 'release'], 'released in a finally when the run is cancelled');
});

async function slowStep(slept) {
  const clock = { now: 0, sleptMs: () => clock.now, sleeps: () => 0, tick: () => {}, stop: () => {} };
  const c = await setup({ driveDeadlineMs: 3_000, sleepClock: clock, keepAwake: holdsLog().keepAwake });
  const open = await c.drive('open', 'read a.js');
  await wait(4_000);
  clock.now = slept;
  const b = await c.drive('step', open.driveId, String(open.turn), JSON.stringify([{ name: 'file.read', args: { path: 'a.js' } }]));
  await c.drive('cancel', open.driveId).catch(() => {});
  await c.h.stop();
  return b;
}

test('SL-2: a run whose computer slept keeps going; the same wait awake ends it on its time limit', async () => {
  const slept = await slowStep(60_000);
  assert.equal(slept.kind, 'turn', 'slept time is not the run\'s: the run continues');
  const awake = await slowStep(0);
  assert.equal(awake.kind, 'end', 'the control: 4 s awake against a 3 s limit ends the run');
});
