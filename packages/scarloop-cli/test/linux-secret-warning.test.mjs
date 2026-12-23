// The one open limit of the Linux sandbox is said where a person sees it (src/sandbox.mjs LINUX_SECRET_WARNING): in
// `scarloop doctor`, once on the first interactive session, and in the README. Never on macOS. The platform is passed in.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { main } from '../src/cli.mjs';
import { settingsStore } from '../src/compact.mjs';
import { LINUX_SECRET_WARNING } from '../src/sandbox.mjs';
import { fakeKeychain, makeDeps, tempHome } from './helpers.mjs';

const RUNNER = '/fake/scarloop-sandbox';
const count = (text) => text.split(LINUX_SECRET_WARNING).length - 1;
const depsFor = (home, platform, extra = {}) => ({
  ...makeDeps({ home, keychain: fakeKeychain(), sandboxBinary: RUNNER }), platform, env: {}, version: 'v', pathEnv: '',
  fsOps: { realpath: (p) => p, isExecutable: () => false }, ...extra,
});

/** `scarloop` on a terminal (tty) or a pipe, opened and closed at once: what it printed. */
async function session(home, platform, { tty = true, extra = {} } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  if (tty) { output.isTTY = true; output.columns = 400; }
  let text = '';
  output.on('data', (c) => { text += c; });
  const done = main([], depsFor(home, platform, { pretty: { color: false }, terminal: { input, output }, ...extra }));
  await wait(100);
  input.end();
  await done;
  return text;
}

test('LSW1 doctor says the Linux limit on Linux with a runner, and on no other platform', async () => {
  const run = (platform, extra) => main(['doctor'], depsFor(tempHome(), platform, extra));
  const linux = await run('linux');
  const mac = await run('darwin');
  assert.equal(count(linux.stdout), 1);
  assert.equal(count(mac.stdout + mac.stderr), 0);
  assert.equal(linux.code, mac.code, 'information, not a warning');
  assert.equal(count(linux.stderr), 0);
  assert.equal(count((await run('linux', { sandboxBinary: null })).stdout), 0, 'no runner: no command runs');
});

test('LSW2 the first Linux session says it, the second does not; settings keep the other keys', async () => {
  const home = tempHome();
  settingsStore(home).save({ frontDoor: 'off' });
  assert.equal(count(await session(home, 'linux')), 1);
  assert.equal(count(await session(home, 'linux')), 0);
  assert.equal(settingsStore(home).load().frontDoor, 'off');
});

test('LSW3 a session that cannot show it or cannot run a command does not use up the one time', async () => {
  const home = tempHome();
  assert.equal(count(await session(home, 'darwin')), 0, 'macOS');
  assert.equal(count(await session(home, 'linux', { tty: false })), 0, 'a pipe');
  assert.equal(count(await session(home, 'linux', { extra: { sandboxBinary: null } })), 0, 'no runner');
  assert.equal(count(await session(home, 'linux', { extra: { env: { SCARLOOP_SANDBOX_RUNNER_ENABLED: 'false' } } })), 0, 'sandbox switched off');
  assert.equal(count(await session(home, 'linux')), 1);
});

test('LSW4 the README says the same words', () => {
  assert.ok(readFileSync(new URL('../../../README.md', import.meta.url), 'utf8').includes(LINUX_SECRET_WARNING));
});
