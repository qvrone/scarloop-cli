// Spec 2026-11-15 Part 2: the harness opens the editor. A fake spawn stands in for code-server: it listens on the
// socket startCodeWorkspace asks for, so the real startCodeWorkspace and its gate run, without the 200 MB download.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeEditors, CodeEditorError, EDITOR_NOT_INSTALLED } from '../src/code-editors.mjs';
import { LOGIN_PARAM } from '../src/code-workspace.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { anyFileContains, fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

function fakeSpawn() {
  const children = [];
  const spawn = (_bin, args) => {
    const socketPath = args[args.indexOf('--socket') + 1];
    const server = http.createServer((_req, res) => res.end('workbench'));
    server.listen(socketPath);
    const child = new EventEmitter();
    child.pid = 40_000 + children.length;
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      server.close(() => child.emit('exit', 0));
    };
    children.push({ child, folder: args[args.length - 1], socketPath });
    return child;
  };
  return { spawn, children };
}

/** A person's home with a project in it, a Scarloop home, and an editor hub on a fake spawn. */
function setup({ find = () => '/fake/code-server', env } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'qh-'));
  const project = join(home, 'proj');
  mkdirSync(project);
  const fake = fakeSpawn();
  const hub = codeEditors({ scarloopHome: join(home, '.scarloop'), homeDir: home, find, spawn: fake.spawn, ...(env ? { env } : {}) });
  return { home, project, hub, ...fake };
}

const status = (p) => p.then(() => 200, (e) => (e instanceof CodeEditorError ? e.status : 'not a CodeEditorError: ' + e));
const keyOf = (url) => new URL(url).searchParams.get(LOGIN_PARAM);

test('code: a folder outside the home, a relative path, a missing folder, a file or the home itself is refused 400; nothing starts', async (t) => {
  const s = setup();
  t.after(() => s.hub.stopAll());
  const outside = mkdtempSync(join(tmpdir(), 'qo-'));
  const file = join(s.home, 'notes.txt');
  writeFileSync(file, 'x');
  const link = join(s.home, 'escape');
  symlinkSync(outside, link); // a link inside home that points outside it is still outside
  for (const folder of [outside, 'proj', join(s.home, 'nope'), file, s.home, join(s.project, '..', '..'), link, undefined, 42]) {
    assert.equal(await status(s.hub.open(folder)), 400, String(folder));
  }
  assert.equal(s.children.length, 0);
  assert.equal(await status(s.hub.open(s.project)), 200);
  assert.equal(s.children.length, 1);
});

test('code: the same folder reuses one editor (also asked twice at once, or by another spelling); another folder gets its own', async (t) => {
  const s = setup();
  t.after(() => s.hub.stopAll());
  const [a, b] = await Promise.all([s.hub.open(s.project), s.hub.open(s.project)]);
  const c = await s.hub.open(s.project + '/');
  assert.equal(s.children.length, 1);
  assert.equal(a.url, b.url);
  assert.equal(a.url, c.url);
  assert.equal(a.folder, realpathSync(s.project));
  assert.ok(keyOf(a.url)?.length >= 32);

  const other = join(s.home, 'other');
  mkdirSync(other);
  const d = await s.hub.open(other);
  assert.equal(s.children.length, 2);
  assert.notEqual(d.url, a.url);
  // Each editor has its own socket, so the second did not remove the first one's.
  assert.notEqual(s.children[0].socketPath, s.children[1].socketPath);
  assert.ok(existsSync(s.children[0].socketPath));

  // Stopped, then asked again: a fresh editor.
  assert.equal(await s.hub.stop(s.project), true);
  assert.equal(s.children[0].child.killed, true);
  assert.equal(await s.hub.stop(s.project), false);
  await s.hub.open(s.project);
  assert.equal(s.children.length, 3);
});

test('code: no editor installed is 412 with the words to fix it', async () => {
  // The real findCodeServer, on an empty Scarloop home and no SCARLOOP_CODE_SERVER_BIN.
  const home = mkdtempSync(join(tmpdir(), 'qh-'));
  mkdirSync(join(home, 'proj'));
  const fake = fakeSpawn();
  const hub = codeEditors({ scarloopHome: join(home, '.scarloop'), homeDir: home, env: {}, spawn: fake.spawn });
  const error = await hub.open(join(home, 'proj')).then(() => null, (e) => e);
  assert.ok(error instanceof CodeEditorError);
  assert.equal(error.status, 412);
  assert.equal(error.message, EDITOR_NOT_INSTALLED);
  assert.equal(EDITOR_NOT_INSTALLED, 'Run `scarloop code` once to install the editor.');
  assert.equal(fake.children.length, 0);
});

// ---- through the harness socket

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

async function signedInHarness(extra) {
  const scarloopHome = tempHome();
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home: scarloopHome, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = makeDeps({ ...opts, ...extra });
  return { scarloopHome, deps, h: await startHarness(deps) };
}

test('harness /v1/code: POST returns the link once; GET lists folder, port and start time, never the key; nothing logs it; stop ends editors', async (t) => {
  const s = setup();
  const { scarloopHome, deps, h } = await signedInHarness({ codeEditors: s.hub });
  t.after(() => h.stop());

  const outside = await harnessRequest(h.socketPath, 'POST', '/v1/code', { folder: mkdtempSync(join(tmpdir(), 'qo-')) });
  assert.equal(outside.status, 400);
  assert.equal(s.children.length, 0);

  const opened = await harnessRequest(h.socketPath, 'POST', '/v1/code', { folder: s.project });
  assert.equal(opened.status, 200);
  assert.deepEqual(Object.keys(opened.body).sort(), ['folder', 'url']);
  const key = keyOf(opened.body.url);
  assert.ok(key?.length >= 32);
  const again = await harnessRequest(h.socketPath, 'POST', '/v1/code', { folder: s.project });
  assert.equal(again.body.url, opened.body.url);
  assert.equal(s.children.length, 1);

  const listed = await harnessRequest(h.socketPath, 'GET', '/v1/code');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.editors.length, 1);
  assert.deepEqual(Object.keys(listed.body.editors[0]).sort(), ['folder', 'port', 'startedAt']);
  assert.equal(listed.body.editors[0].folder, realpathSync(s.project));
  const text = JSON.stringify(listed.body);
  assert.equal(text.includes(key), false);
  assert.equal(text.includes(LOGIN_PARAM), false);

  // Never printed, never in the run log: no file the harness keeps (audit, logs, notes) holds it.
  assert.equal(deps.printed.join('').includes(key), false);
  assert.equal(anyFileContains(scarloopHome, key), false);

  const stopped = await harnessRequest(h.socketPath, 'POST', '/v1/code/stop', { folder: s.project });
  assert.equal(stopped.status, 200);
  assert.equal(s.children[0].child.killed, true);
  assert.deepEqual((await harnessRequest(h.socketPath, 'GET', '/v1/code')).body, { editors: [] });
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/code/stop', { folder: s.project })).status, 404);

  // Editors stop when the harness stops.
  await harnessRequest(h.socketPath, 'POST', '/v1/code', { folder: s.project });
  assert.equal(s.children.length, 2);
  await h.stop();
  assert.equal(s.children[1].child.killed, true);
});

test('harness /v1/code: 412 with the install words when code-server is not installed', async (t) => {
  const s = setup({ find: () => null });
  const { h } = await signedInHarness({ codeEditors: s.hub });
  t.after(() => h.stop());
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/code', { folder: s.project });
  assert.equal(r.status, 412);
  assert.equal(r.body.error, EDITOR_NOT_INSTALLED);
});
