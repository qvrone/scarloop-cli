// E3 tab completion: /v1/complete sends the text before the cursor ONLY to a model on this computer, and never a
// protected file or text the outbound scan finds a secret in. Starts a harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

async function setup(extra = {}) {
  const home = tempHome();
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cpl-')));
  writeFileSync(join(proj, 'a.js'), 'function add(a, b) {\n');
  const sent = [];
  const completionFetch = extra.completionFetch ?? (async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ content: '  return a + b;\n}' }) }; });
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: realpathSync(tmpdir()), completionFetch, ...extra };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { throw new Error('no model in this test'); } }));
  const complete = (body) => harnessRequest(h.paths.socket, 'POST', '/v1/complete', { cwd: proj, ...body });
  return { h, sent, complete };
}

test('CPL-1: a completion comes from the local model; only the text before the cursor is sent', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.complete({ path: 'a.js', prefix: 'function add(a, b) {\n' });
  assert.equal(r.status, 200);
  assert.equal(r.body.text, '  return a + b;\n}');
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0].url, 'http://127.0.0.1:8091/completion');
  assert.equal(c.sent[0].body.prompt, 'function add(a, b) {\n');
});

test('CPL-2: never sent: a protected file, a file outside the project, text holding a secret, a model off this computer', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  assert.equal((await c.complete({ path: '.env', prefix: 'TOKEN=' })).status, 403);
  assert.equal((await c.complete({ path: '../elsewhere.js', prefix: 'x' })).status, 403);
  // A made-up key, assembled here so no secret-shaped text sits in the source (the guard and secret scanners read it).
  const fakeKey = ['sk', 'live', 'q8Zr2LxP0vNw5TjY7bKc3MdF6hGs1Ae4'].join('_');
  const secret = await c.complete({ path: 'a.js', prefix: 'const apiKey = "' + fakeKey + '";\n' });
  assert.equal(secret.status, 403);
  assert.match(secret.body.error, /secret/);
  assert.equal(c.sent.length, 0, 'nothing reached the model');
  const remote = await setup({ completionUrl: 'https://completions.example.com' });
  t.after(() => remote.h.stop());
  assert.equal((await remote.complete({ path: 'a.js', prefix: 'x' })).status, 403);
  assert.equal(remote.sent.length, 0);
});

test('CPL-3: no model running is a clear 503, never a hang or a crash', async (t) => {
  const c = await setup({ completionFetch: async () => { throw new Error('ECONNREFUSED'); } });
  t.after(() => c.h.stop());
  const r = await c.complete({ path: 'a.js', prefix: 'x' });
  assert.equal(r.status, 503);
  assert.match(r.body.error, /no completion model is running at http:\/\/127\.0\.0\.1:8091/);
});
