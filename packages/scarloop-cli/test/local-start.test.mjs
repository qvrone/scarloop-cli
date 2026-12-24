// The CLI with no Qvrone server and no sign-in. Real harness, real CLI entry, a fake keychain (or none), and a fetch
// that records every call. No model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { DEVICE_KEY_NAME } from '../src/keystore.mjs';
import { hasSignIn, login } from '../src/device-login.mjs';
import { localFile, localKeyFile, loadIdentity } from '../src/local-identity.mjs';
import { startHarness, harnessPaths } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { progressShareStore } from '../src/progress-share.mjs';
import { PLAN_REFRESH_MS } from '../src/plan-feed.mjs';
import { createSecretResolver } from '../src/env-set.mjs';
import { makeModelProvider, NoModelKey } from '../src/providers.mjs';
import { main } from '../src/cli.mjs';
import { anyFileContains, fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PLANTED = 'sk-planted-model-key-0123456789';
const HOUR = 3_600_000;

/** A computer that never signed in. `calls`: every request anything here tried to send. */
function computer({ keychain = fakeKeychain(), env = {}, home = tempHome() } = {}) {
  const calls = [];
  const clock = { now: 1_800_000_000_000 };
  const fetch = async (url) => { calls.push(String(url)); return new Response('{}', { status: 404 }); };
  const deps = (extra = {}) => ({ ...makeDeps({ home, keychain, env, fetch, now: () => clock.now, ...extra }), env });
  return { home, keychain, calls, clock, deps };
}
const note = (h, name) => harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name, text: 'hello' } });
const health = async (h) => (await harnessRequest(h.socketPath, 'GET', '/v1/health')).body;

test('LS-1: no sign-in: the harness starts, a write is allowed, read back and signed, the audit verifies, and nothing is sent anywhere', async (t) => {
  const c = computer();
  const deps = c.deps();
  const h = await startHarness(deps);
  t.after(() => h.stop());
  assert.match(deps.printed.join(''), /scarloop harness ready: on this computer only, no Qvrone server/);
  assert.equal((await note(h, 'first')).body.state, 'VERIFIED');
  // Hours later (the computer slept): the work goes on, with no server to ask. And the beat of the timer sends nothing.
  c.clock.now += 5 * HOUR;
  assert.equal((await note(h, 'later')).body.state, 'VERIFIED');
  assert.equal(await h.beatNow(), 'READY');
  const b = await health(h);
  assert.equal(b.local, true);
  assert.equal(b.state, 'READY');
  const v = await main(['audit', 'verify'], c.deps());
  assert.equal(v.code, 0, v.stderr);
  assert.match(v.stdout, /2 write\(s\), 2 verified by its read-back/);
  const s = await main(['status'], c.deps());
  assert.match(s.stdout, /on this computer only, no Qvrone server/);
  assert.match(s.stdout, /plan: none needed \(no Qvrone server\)/);
  assert.deepEqual(c.calls, [], 'no request of any kind left this computer');
});

test('LS-2: the features of a server send nothing and say why: a shared folder, assigned work, the plan, team settings, a stored key', async (t) => {
  const c = computer();
  const folder = join(c.home, 'work');
  mkdirSync(folder, { recursive: true });
  progressShareStore(c.home).set({ folder, enabled: true, projectId: WS, workItemId: null });
  await main(['assigned-work', 'on'], c.deps());
  const deps = c.deps({ homeDir: c.home });
  const h = await startHarness(deps);
  t.after(() => h.stop());
  assert.match(deps.printed.join(''), /assigned-work is on, but this computer works without a Qvrone server/);
  for (const timer of deps.timers.filter((x) => !x.cleared)) timer.fn(); // every timer of the harness, once
  assert.deepEqual(await h.tickProgress(), {}, 'the shared folder is not even read');
  assert.deepEqual(deps.timers.filter((x) => x.ms === PLAN_REFRESH_MS || /assignedWork|computerUseJobs/.test(String(x.fn))).length, 0, 'no work, jobs or plan are asked for');
  await wait(50);
  const settings = await harnessRequest(h.socketPath, 'GET', '/v1/team-settings');
  assert.deepEqual(settings.body, { fresh: true, source: 'none', local: true, savedAt: null, workspace: null, personal: null });
  const saved = await harnessRequest(h.socketPath, 'POST', '/v1/team-settings', { expectedVersion: 0, body: {} });
  assert.equal(saved.status, 502);
  assert.match(saved.body.error, /works without a Qvrone server.*nothing was saved/);
  assert.match((await main(['plan'], c.deps())).stdout, /^No plan: this computer works without a Qvrone server/);
  const { signIn, privateKey } = await loadIdentity(c.deps());
  await assert.rejects(createSecretResolver({ signIn, privateKey, fetch: deps.fetch, now: deps.now })('vault:a/b'), /kept by a Qvrone server/);
  assert.deepEqual(c.calls, [], 'nothing was sent');
});

test('LS-3 (LOCAL-1): a computer that IS signed in never falls back: a server that is down or refuses, a broken file and a lost key all stop the start', async () => {
  const kc = fakeKeychain();
  const home = tempHome();
  let beat = 204;
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }], [/\/heartbeat$/, () => ({ status: beat })]]);
  const deps = () => makeDeps({ home, keychain: kc, fetch, lines: ['C'.repeat(43)] });
  await login({ api: 'https://api.example.test', workspace: WS }, deps());
  for (const [status, code] of [[401, 5], [503, 9]]) {
    beat = status;
    const r = await Promise.race([main(['start'], deps()), wait(3000, { code: 'it started' })]);
    assert.equal(r.code, code, 'the server answers ' + status);
  }
  beat = 204;
  const key = kc.items.get(DEVICE_KEY_NAME);
  kc.items.delete(DEVICE_KEY_NAME);
  assert.equal((await main(['start'], deps())).code, 5, 'the key is gone');
  kc.items.set(DEVICE_KEY_NAME, key);
  writeFileSync(join(home, 'device.json'), '{ not json');
  assert.equal((await main(['start'], deps())).code, 5, 'the file is broken');
  assert.equal((await main(['audit', 'verify'], deps())).code, 5);
  assert.equal(existsSync(localFile(home)), false, 'and no identity of its own was made on the side');
});

test('LS-4: with a keychain the signing key is only there; without one it is in one private file, and a model key is never in a file', async (t) => {
  const a = computer();
  const h1 = await startHarness(a.deps());
  t.after(() => h1.stop());
  assert.ok(a.keychain.items.get(DEVICE_KEY_NAME));
  assert.equal(existsSync(localKeyFile(a.home)), false);
  assert.equal(anyFileContains(a.home, a.keychain.items.get(DEVICE_KEY_NAME)), false);

  const b = computer({ keychain: null, env: { ANTHROPIC_API_KEY: PLANTED } });
  const deps = b.deps();
  const h2 = await startHarness(deps);
  t.after(() => h2.stop());
  assert.equal(statSync(localKeyFile(b.home)).mode & 0o777, 0o600);
  assert.equal(statSync(localFile(b.home)).mode & 0o777, 0o600);
  assert.match(deps.printed.join(''), /no working keychain on this computer, so the key that signs the run audit is in/);
  assert.equal((await note(h2, 'n')).body.state, 'VERIFIED');
  assert.equal((await main(['audit', 'verify'], b.deps())).code, 0);
  assert.equal((await health(h2)).keys.ANTHROPIC_API_KEY, true, 'the model key comes from the environment');
  assert.equal(anyFileContains(b.home, PLANTED), false, 'and is written nowhere');
  // A keychain that is there but refuses to store (no desktop session) is the same as none.
  const broken = computer({ keychain: { items: new Map(), exec: async (_f, args) => ({ code: args[0] === 'store' ? 1 : 1, stdout: '' }) } });
  const h3 = await startHarness(broken.deps());
  t.after(() => h3.stop());
  assert.ok(existsSync(localKeyFile(broken.home)));
});

test('LS-5 (LOCAL-3): the identity is made once and kept; a missing or other key is refused, never replaced', async () => {
  for (const keychain of [fakeKeychain(), null]) {
    const c = computer({ keychain });
    const first = await startHarness(c.deps());
    await note(first, 'one');
    const id = (await health(first)).deviceId;
    await first.stop();
    const again = await startHarness(c.deps());
    assert.equal((await health(again)).deviceId, id);
    await note(again, 'two');
    await again.stop();
    assert.equal((await main(['audit', 'verify'], c.deps())).code, 0, 'one audit over both starts');
    const before = readFileSync(localFile(c.home), 'utf8');
    if (keychain) keychain.items.delete(DEVICE_KEY_NAME); else renameSync(localKeyFile(c.home), localKeyFile(c.home) + '.away');
    const r = await main(['start'], c.deps());
    assert.equal(r.code, 5);
    assert.match(r.stderr, /the key that signs this computer's run audit is missing/);
    assert.equal(readFileSync(localFile(c.home), 'utf8'), before);
    assert.equal(keychain ? keychain.items.has(DEVICE_KEY_NAME) : existsSync(localKeyFile(c.home)), false, 'no new key was made');
    // Another key in its place is refused too.
    const { privateKey } = generateKeyPairSync('ed25519');
    if (keychain) keychain.items.set(DEVICE_KEY_NAME, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'));
    else writeFileSync(localKeyFile(c.home), privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const other = await main(['start'], c.deps());
    assert.equal(other.code, 5);
    assert.match(other.stderr, /not the one it was made with/);
  }
});

test('LS-6: signing in to a server later keeps the key, so the audit stays valid; signing out goes back to working on its own', async () => {
  const kc = fakeKeychain();
  const c = computer({ keychain: kc });
  const own = await startHarness(c.deps());
  await note(own, 'alone');
  await own.stop();
  assert.match((await main(['logout'], c.deps())).stdout, /not signed in to a Qvrone server/);
  const key = kc.items.get(DEVICE_KEY_NAME);
  assert.ok(key, 'a logout with no sign-in removes nothing');
  const server = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }], [/\/heartbeat$/, { status: 204 }]]);
  const signed = () => c.deps({ fetch: server.fetch, lines: ['C'.repeat(43)] });
  assert.equal((await main(['login', '--api', 'https://api.example.test', '--workspace', WS], signed())).code, 0);
  const h = await startHarness(signed());
  assert.equal((await loadIdentity(signed())).signIn.workspaceId, WS, 'the sign-in counts, not the identity made before it');
  const b = await health(h);
  assert.equal(b.local, false);
  assert.equal(b.workspaceId, WS);
  await note(h, 'with-a-server');
  await h.stop();
  assert.ok(server.calls.some((x) => /\/heartbeat$/.test(x.url)), 'signed in, the server is asked as before');
  assert.equal((await main(['logout'], signed())).code, 0);
  assert.equal(kc.items.get(DEVICE_KEY_NAME), key, 'the key this computer made for itself stays');
  const back = await startHarness(c.deps());
  assert.equal((await health(back)).local, true);
  await note(back, 'alone-again');
  await back.stop();
  const v = await main(['audit', 'verify'], c.deps());
  assert.equal(v.code, 0, v.stderr);
  assert.match(v.stdout, /3 write\(s\), 3 verified/);
});

test('LS-7: on a computer with no keychain a model server that needs no key is connected and used; a typed key is refused with the way to give it', async (t) => {
  const asked = [];
  const server = createServer((req, res) => { asked.push(req.headers.authorization ?? null); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'my-model' }] })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  const c = computer({ keychain: null });
  const deps = (extra = {}) => c.deps({ fetch: globalThis.fetch, ...extra });
  const typed = await main(['connect', url], deps({ stdin: PLANTED }));
  assert.notEqual(typed.code, 0);
  assert.match(typed.stderr, /no keychain.*set OPENAI_COMPAT_API_KEY as an environment variable/);
  assert.equal(anyFileContains(c.home, PLANTED), false);
  const r = await main(['connect', url], deps({ stdin: '' }));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /default model my-model\nno key needed; settings read back confirmed/);
  const settings = JSON.parse(readFileSync(join(c.home, 'settings.json'), 'utf8'));
  assert.equal(settings.endpoint.noKey, true);
  class OpenAICompatibleProvider { constructor(o) { this.o = o; } }
  const make = (env, s = settings) => makeModelProvider({ runtime: { OpenAICompatibleProvider }, keys: makeDeps({ home: c.home, keychain: null, env }).makeKeystore({ allowEphemeral: true }), settings: s, env });
  assert.equal((await make({})).o.apiKey, 'none');
  await assert.rejects(make({}, { ...settings, endpoint: { ...settings.endpoint, noKey: undefined } }), (e) => e instanceof NoModelKey && /set it as an environment variable/.test(e.message));
  // A key in the environment is used, sent to the server, and saved nowhere.
  const env = { OPENAI_COMPAT_API_KEY: PLANTED };
  const w = await main(['connect', url, '--env-key'], { ...deps({ stdin: '', env }), env });
  assert.match(w.stdout, /key taken from the environment \(OPENAI_COMPAT_API_KEY\); settings read back confirmed/);
  assert.equal(asked.at(-1), 'Bearer ' + PLANTED);
  assert.equal(JSON.parse(readFileSync(join(c.home, 'settings.json'), 'utf8')).endpoint.noKey, undefined);
  assert.equal(anyFileContains(c.home, PLANTED), false);
});

test('LS-8: bare `scarloop` on a terminal starts the harness itself when there is no server; a signed-in computer is left as it was', async (t) => {
  const open = async (c) => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
    let text = '';
    output.on('data', (d) => { text += d; });
    let spawned = 0;
    let h = null;
    const deps = { ...c.deps(), pretty: { color: false }, terminal: { input, output }, version: 'v',
      spawnHarness: () => { spawned += 1; startHarness(c.deps()).then((x) => { h = x; }); return { pid: process.pid, exited: new Promise(() => {}) }; } };
    const done = main([], deps);
    for (let i = 0; i < 100 && !/session [0-9a-f]{8}/.test(text); i += 1) await wait(50);
    input.end();
    await done;
    await h?.stop();
    return { text, spawned };
  };
  const alone = await open(computer());
  assert.equal(alone.spawned, 1);
  assert.match(alone.text, /Scarloop started in the background on this computer \(no server\)/);
  assert.match(alone.text, /, on this computer · session /);
  const c = computer();
  writeFileSync(join(c.home, 'device.json'), '{}');
  assert.equal((await open(c)).spawned, 0, 'signed in: scarloop start stays the person\'s own step');
});

/** A model server that keeps the Authorization header of every request it got. */
async function modelServer(t, { needsKey = false } = {}) {
  const got = [];
  const server = createServer((req, res) => {
    got.push(req.headers.authorization ?? null);
    res.statusCode = needsKey && req.headers.authorization !== 'Bearer ' + PLANTED ? 401 : 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'my-model' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { got, url: 'http://127.0.0.1:' + server.address().port + '/v1' };
}

test('LS-9 (KEY-1): with no keychain, the key in the environment goes only to the server it belongs to; another address gets none unless the person says --env-key', async (t) => {
  const mine = await modelServer(t, { needsKey: true });
  const other = await modelServer(t);
  const env = { OPENAI_COMPAT_API_KEY: PLANTED };
  const c = computer({ keychain: null });
  const connect = (words, stdin = '') => main(['connect', ...words], c.deps({ fetch: globalThis.fetch, stdin, env }));
  const endpoint = () => JSON.parse(readFileSync(join(c.home, 'settings.json'), 'utf8')).endpoint;
  // The first time no server is known to own the key, so it is held back, and the words say what to do.
  const first = await connect([mine.url]);
  assert.notEqual(first.code, 0);
  assert.match(first.stderr, /the key in OPENAI_COMPAT_API_KEY was not sent to 127\.0\.0\.1:\d+; if it is meant for that server, add --env-key; nothing was saved/);
  assert.equal(mine.got.some((h) => h.includes(PLANTED)), false);
  assert.equal((await connect([mine.url, '--env-key'])).code, 0);
  assert.equal(mine.got.at(-1), 'Bearer ' + PLANTED);
  // From then on Enter is enough for that same server.
  const again = await connect([mine.url]);
  assert.match(again.stdout, /key taken from the environment/);
  assert.equal(endpoint().noKey, undefined);
  // Another server (same computer, another port): it never sees the key, by the command or in the session.
  const typo = await connect([other.url]);
  assert.equal(typo.code, 0, typo.stderr);
  assert.match(typo.stdout, /no key needed.*\n.*was not sent to/s);
  assert.equal(endpoint().noKey, true);
  assert.equal((await connect([mine.url, '--env-key'])).code, 0);
  const said = await inSession(c, env, ['/connect ' + other.url, '']);
  assert.match(said, /was not sent to 127\.0\.0\.1/);
  assert.equal(endpoint().baseUrl, other.url, 'the session did connect');
  assert.deepEqual([...new Set(other.got)], ['Bearer none'], 'the other server got no key');
  // And a run on that server sends none either, though the environment still holds one.
  class OpenAICompatibleProvider { constructor(o) { this.o = o; } }
  const keys = c.deps({ env }).makeKeystore({ allowEphemeral: true });
  const settings = { provider: 'openai', endpoint: endpoint() };
  assert.equal((await makeModelProvider({ runtime: { OpenAICompatibleProvider }, keys, settings, env })).o.apiKey, 'none');
  // No other way leads there either: a login that keeps the key, a settings file edited by hand, a keychain that
  // stopped working.
  assert.equal((await connect([mine.url, '--env-key'])).code, 0);
  const kept = await main(['login', 'openai', '--url', other.url, '--models', 'my-model'], c.deps({ fetch: globalThis.fetch, stdin: '', env }));
  assert.notEqual(kept.code, 0);
  assert.match(kept.stderr, /the key in OPENAI_COMPAT_API_KEY was not given for 127\.0\.0\.1:\d+/);
  assert.equal(endpoint().baseUrl, mine.url, 'nothing changed');
  assert.equal((await main(['login', 'openai', '--url', mine.url, '--models', 'my-model'], c.deps({ fetch: globalThis.fetch, stdin: '', env }))).code, 0, 'its own server keeps it');
  const run = (e) => makeModelProvider({ runtime: { OpenAICompatibleProvider }, keys, settings: { provider: 'openai', endpoint: e }, env });
  assert.equal((await run(endpoint())).o.apiKey, PLANTED);
  await assert.rejects(run({ ...endpoint(), baseUrl: other.url }), (e) => e instanceof NoModelKey && /was not given for/.test(e.message));
  const kc = fakeKeychain();
  const k = computer({ keychain: kc });
  assert.equal((await main(['connect', other.url], k.deps({ fetch: globalThis.fetch, stdin: '' }))).code, 0);
  const saved = JSON.parse(readFileSync(join(k.home, 'settings.json'), 'utf8')).endpoint;
  await assert.rejects(run(saved), /was not given for/, 'connected with a keychain that is gone now');
  // In a keychain too, "keep the key" never moves it to another server.
  assert.equal((await main(['connect', mine.url], k.deps({ fetch: globalThis.fetch, stdin: PLANTED }))).code, 0);
  assert.match((await main(['login', 'openai', '--url', other.url, '--models', 'my-model'], k.deps({ fetch: globalThis.fetch, stdin: '' }))).stderr, /the stored key was given for/);
  assert.deepEqual([...new Set(other.got)], ['Bearer none']);
  // The flag is refused where it means nothing.
  assert.match((await main(['connect', other.url, '--env-key'], c.deps({ fetch: globalThis.fetch, stdin: '', env: {} }))).stderr, /OPENAI_COMPAT_API_KEY is not set/);
  assert.match((await connect([other.url, '--env-key'], 'sk-typed')).stderr, /not both/);
  assert.match((await main(['connect', other.url, '--env-key'], computer({ env }).deps({ fetch: globalThis.fetch, stdin: '' }))).stderr, /here, type the key/);
});

/** Types `lines` in a real session on a fake terminal, one after the other, and returns what it showed. */
async function inSession(c, env, lines) {
  const input = new PassThrough();
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 200, rows: 30 });
  let text = '';
  output.on('data', (d) => { text += d; });
  const done = main([], { ...c.deps({ fetch: globalThis.fetch, env }), pretty: { color: false }, terminal: { input, output }, version: 'v' });
  for (let i = 0; i < 100 && !/session [0-9a-f]{8}/.test(text); i += 1) await wait(50);
  for (const line of lines) { input.write(line + '\r'); await wait(400); }
  input.end();
  await done;
  return text;
}

test('LS-10: signed in first, then signed out: the key that signed the runs stays, so working alone goes on in one valid audit', async () => {
  const kc = fakeKeychain();
  const c = computer({ keychain: kc });
  const server = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }], [/\/heartbeat$/, { status: 204 }]]);
  const signed = () => c.deps({ fetch: server.fetch, lines: ['C'.repeat(43)] });
  assert.equal((await main(['login', '--api', 'https://api.example.test', '--workspace', WS], signed())).code, 0);
  // Nothing signed yet: the key goes with the sign-in, as before.
  assert.equal((await main(['logout'], signed())).code, 0);
  assert.equal(kc.items.has(DEVICE_KEY_NAME), false);
  assert.equal((await main(['login', '--api', 'https://api.example.test', '--workspace', WS], signed())).code, 0);
  const h = await startHarness(signed());
  await note(h, 'with-a-server');
  await h.stop();
  assert.match((await main(['logout'], signed())).stdout, /The key that signs its run records stays/);
  const alone = await startHarness(c.deps());
  await note(alone, 'alone');
  await alone.stop();
  const v = await main(['audit', 'verify'], c.deps());
  assert.equal(v.code, 0, v.stderr);
  assert.match(v.stdout, /2 write\(s\), 2 verified/);
});

test('LS-11 (LOCAL-1): a sign-in file that is there but cannot be read is a broken sign-in, never "no sign-in"', async () => {
  const c = computer();
  symlinkSync(join(c.home, 'gone.json'), join(c.home, 'device.json'));
  assert.equal(hasSignIn(c.deps()), true);
  await assert.rejects(startHarness(c.deps()), /not signed in/);
  assert.equal(existsSync(localFile(c.home)), false);
});

/** `secret-tool` is installed and nothing is behind it (a server, SSH, WSL): every store fails, and a lookup answers "absent". */
const deadKeychain = () => ({ items: new Map(), exec: async () => ({ code: 1, stdout: '' }) });

test('LS-12: a keychain that is installed but does not work is the same as none: a server with no key connects, and a key in the environment is used', async (t) => {
  const server = await modelServer(t);
  const c = computer({ keychain: deadKeychain() });
  const r = await main(['connect', server.url], c.deps({ fetch: globalThis.fetch, stdin: '' }));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /no key needed/);
  const h = await startHarness(c.deps({ env: { ANTHROPIC_API_KEY: PLANTED } }));
  assert.equal((await health(h)).keys.ANTHROPIC_API_KEY, true);
  await h.stop();
  // One that works is used as before, and the check leaves nothing in it.
  const kc = fakeKeychain();
  const w = await main(['connect', server.url], computer({ keychain: kc }).deps({ fetch: globalThis.fetch, stdin: 'sk-typed-1' }));
  assert.equal(w.code, 0, w.stderr);
  assert.deepEqual([...kc.items.keys()], ['OPENAI_COMPAT_API_KEY']);
});

test('LS-13 (LOCAL-3): started with no keychain, one appears, then a sign-in: it signs in with the same key, so the audit stays valid; another folder\'s key is not taken', async () => {
  const c = computer({ keychain: null });
  const own = await startHarness(c.deps());
  await note(own, 'alone');
  await own.stop();
  const server = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }], [/\/heartbeat$/, { status: 204 }]]);
  const signIn = (keychain) => main(['login', '--api', 'https://api.example.test', '--workspace', WS], c.deps({ keychain, fetch: server.fetch, lines: ['C'.repeat(43)] }));
  const taken = fakeKeychain();
  taken.items.set(DEVICE_KEY_NAME, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'));
  assert.match((await signIn(taken)).stderr, /holds the key of another Scarloop folder/);
  const kc = fakeKeychain();
  assert.equal((await signIn(kc)).code, 0);
  const h = await startHarness(c.deps({ keychain: kc, fetch: server.fetch }));
  await note(h, 'with-a-server');
  await h.stop();
  const v = await main(['audit', 'verify'], c.deps({ keychain: kc }));
  assert.equal(v.code, 0, v.stderr);
  assert.match(v.stdout, /2 write\(s\), 2 verified/);
});
