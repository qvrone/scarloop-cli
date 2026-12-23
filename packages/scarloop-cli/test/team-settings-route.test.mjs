import './temp-root.mjs';
// The harness route GET /v1/team-settings and its cache.
//   - the harness reads the person's two layers with the device-signed read of TS1 and keeps `<router home>/team-settings.json` (0600)
//   - offline, stale and missing follow D12: `fresh` is true only for a fetch just now or a cache fetched in the last 15 minutes
//   - the harness never waits long, never throws, and a cache of another workspace or dated in the future is never fresh
import test from 'node:test';
import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTES } from '../src/harness.mjs';
import { world, heartbeatFetch, T0 } from './job-helpers.mjs';
import {
  SETTINGS_FRESH_MS, canonicalJson, createTeamSettingsFeed, readSettingsCache, settingsCacheFile, settingsReadMessage, settingsWriteHash, settingsWriteMessage, writeSettingsCache,
} from '../src/team-settings-client.mjs';
import { loadSettingsView, notesOf, resolveFromView } from '../src/team-settings-use.mjs';
import { generateKeyPairSync } from 'node:crypto';

const WS = '11111111-1111-4111-8111-111111111111';
const MIN = 60_000;
const LAYER = (version, body) => ({ version, body, updatedAt: '2026-12-08T10:00:00.000000Z' });
const SERVER = { workspace: { ...LAYER(2, { maxAtOnce: 2 }), updatedBy: 'u' }, personal: LAYER(5, { mode: 'serial' }) };
const res = (status, body) => ({ status, json: async () => body, headers: { get: () => null } });

/** A fake cloud for the settings routes: `state.down` throws (offline), `state.hang` never answers (until aborted). Heartbeat and pairing as the other harness tests. */
function cloud(state) {
  const beat = heartbeatFetch().fetch;
  return async (url, init) => {
    if (/\/team-settings\/(read|write)$/.test(url)) {
      const kind = url.endsWith('/read') ? 'read' : 'write';
      state[kind === 'read' ? 'reads' : 'writes'].push(JSON.parse(init.body));
      if (state.down) throw new Error('offline');
      if (state.hang) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      if (kind === 'read') return res(200, state.layers);
      return state.writeAnswer ? res(state.writeAnswer.status, state.writeAnswer.body) : res(200, { scope: 'person', version: 6, body: JSON.parse(init.body).body, updatedAt: 'x', digest: 'd' });
    }
    return beat(url, init);
  };
}
async function settingsWorld(extra = {}) {
  const routerHome = mkdtempSync(join(tmpdir(), 'ts3-router-'));
  const state = { reads: [], writes: [], layers: SERVER, down: false, hang: false, ...extra };
  const w = await world({ env: { SCARLOOP_ROUTER_HOME: routerHome }, deps: { fetch: cloud(state) } });
  await w.beat();
  return { w, state, routerHome, cache: settingsCacheFile(routerHome) };
}
const get = (w) => w.req('GET', '/v1/team-settings');

test('TS3-T0 both settings routes are listed and refused while a planner is open', () => {
  const g = ROUTES.find((r) => r.method === 'GET' && r.path === '/v1/team-settings');
  const p = ROUTES.find((r) => r.method === 'POST' && r.path === '/v1/team-settings');
  assert.ok(g, 'GET /v1/team-settings is in ROUTES');
  assert.equal(g.planner, 'refuse');
  assert.ok(p, 'POST /v1/team-settings is in ROUTES');
  assert.equal(p.planner, 'refuse');
  assert.equal(p.route, 'team-settings-write');
});

test('TS3-T1 a fresh fetch: the two layers, fresh, a device-signed read, and a 0600 cache with the time it was fetched', async (t) => {
  const { w, state, cache } = await settingsWorld();
  t.after(() => w.stop());
  const r = await get(w);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fresh, true);
  assert.equal(r.body.source, 'server');
  assert.equal(r.body.workspace.version, 2);
  assert.deepEqual(r.body.personal.body, { mode: 'serial' });
  // the read the cloud received is signed by THIS device key over the read message, for this workspace and device
  assert.equal(state.reads.length, 1);
  const sent = state.reads[0];
  assert.equal(sent.workspaceId, WS);
  const dev = (await w.req('GET', '/v1/health')).body.deviceId;
  assert.ok(verify(null, Buffer.from(settingsReadMessage(dev, WS, sent.timestamp)), w.h.publicKey, Buffer.from(sent.signature, 'base64url')), 'the signature verifies over the read message');
  assert.ok(!verify(null, Buffer.from(settingsReadMessage(dev, 'ffffffff-ffff-4fff-8fff-ffffffffffff', sent.timestamp)), w.h.publicKey, Buffer.from(sent.signature, 'base64url')), 'and not over another workspace');
  // the cache
  assert.ok(existsSync(cache), 'the cache is written');
  assert.equal(statSync(cache).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(cache, 'utf8'));
  assert.equal(saved.fetchedAt, new Date(T0).toISOString());
  assert.equal(saved.workspaceId, WS);
});

test('TS3-T2 offline with a cache fetched less than 15 minutes ago: the cache, still fresh; the team is not narrowed (J7)', async (t) => {
  const { w, state } = await settingsWorld();
  t.after(() => w.stop());
  assert.equal((await get(w)).body.source, 'server');
  state.down = true;
  w.set(T0 + 14 * MIN);
  const r = await get(w);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.fresh, r.body.source], [true, 'cache']);
  assert.equal(r.body.savedAt, new Date(T0).toISOString());
  assert.deepEqual(r.body.personal.body, { mode: 'serial' });
});

test('TS3-T3 offline with a cache older than 15 minutes: the cache is handed back but NOT fresh (a stale cache never widens, J7)', async (t) => {
  const { w, state } = await settingsWorld();
  t.after(() => w.stop());
  await get(w);
  state.down = true;
  w.set(T0 + 16 * MIN);
  const r = await get(w);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.fresh, r.body.source], [false, 'cache']);
  assert.deepEqual(r.body.workspace.body, { maxAtOnce: 2 });
  // the boundary: exactly 15 minutes is still fresh, one millisecond more is not
  w.set(T0 + SETTINGS_FRESH_MS);
  assert.equal((await get(w)).body.fresh, true);
  w.set(T0 + SETTINGS_FRESH_MS + 1);
  assert.equal((await get(w)).body.fresh, false);
});

test('TS3-T4 offline with no cache: the route still answers, not fresh, no layers (the team starts on the built-in table, narrowed)', async (t) => {
  const { w } = await settingsWorld({ down: true });
  t.after(() => w.stop());
  const r = await get(w);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { fresh: false, source: 'none', savedAt: null, workspace: null, personal: null });
});

test('TS3-T5 the harness never waits on a cloud that does not answer: the bound is the timeout, then the cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts3-feed-'));
  const file = join(dir, 'team-settings.json');
  const keys = generateKeyPairSync('ed25519');
  const signIn = { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
  const hang = (_u, init) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  const feed = createTeamSettingsFeed({ signIn, privateKey: keys.privateKey, fetch: hang, now: () => T0, cacheFile: file, timeoutMs: 60 });
  const t0 = Date.now();
  const keep = setInterval(() => {}, 20); // AbortSignal.timeout's own timer does not hold the loop; a real hung socket does
  const v = await Promise.race([feed.view(), new Promise((r) => setTimeout(() => r('hung'), 3000))]).finally(() => clearInterval(keep));
  assert.notEqual(v, 'hung', 'the feed gave up at its own bound');
  assert.ok(Date.now() - t0 < 2000, 'answered at the bound, not at the cloud\'s pace');
  assert.deepEqual([v.fresh, v.source], [false, 'none']);
});

test('TS3-T6 a cache dated in the future is never fresh; a cache of another workspace or device is never read; a damaged cache is no cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts3-cache-'));
  const file = join(dir, 'team-settings.json');
  const keys = generateKeyPairSync('ed25519');
  const signIn = { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
  const down = async () => { throw new Error('offline'); };
  const write = (over) => { writeFileSync(file, JSON.stringify({ v: 1, workspaceId: WS, deviceId: signIn.deviceId, fetchedAt: new Date(T0).toISOString(), workspace: LAYER(1, { maxAtOnce: 1 }), personal: null, ...over }), { mode: 0o600 }); chmodSync(file, 0o600); };
  const feedAt = (ms) => createTeamSettingsFeed({ signIn, privateKey: keys.privateKey, fetch: down, now: () => ms, cacheFile: file });
  write({});
  assert.equal((await feedAt(T0 + MIN).view()).fresh, true, 'a one minute old cache is fresh');
  assert.equal((await feedAt(T0 - 5 * MIN).view()).fresh, false, 'a cache dated five minutes ahead of this clock is not fresh');
  assert.equal((await feedAt(T0 - 30_000).view()).fresh, true, 'a little skew is allowed');
  write({ workspaceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
  assert.deepEqual([(await feedAt(T0).view()).source], ['none']);
  write({ deviceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
  assert.deepEqual([(await feedAt(T0).view()).source], ['none']);
  writeFileSync(file, '{not json');
  chmodSync(file, 0o600);
  assert.equal(readSettingsCache(file, { workspaceId: WS, deviceId: signIn.deviceId }), null);
  assert.deepEqual([(await feedAt(T0).view()).source], ['none']);
  write({ fetchedAt: 'yesterday-ish' });
  assert.deepEqual([(await feedAt(T0).view()).source], ['none']);
});

test('TS3-T7 the signed write binds the body and the expectedVersion; two writes in the same millisecond get increasing timestamps', async (t) => {
  const { w, state } = await settingsWorld();
  t.after(() => w.stop());
  const dev = (await w.req('GET', '/v1/health')).body.deviceId;
  const body = { mode: 'parallel', maxAtOnce: 2 };
  const a = await w.req('POST', '/v1/team-settings', { expectedVersion: 5, body });
  const b = await w.req('POST', '/v1/team-settings', { expectedVersion: 6, body });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200);
  assert.equal(state.writes.length, 2);
  const [x, y] = state.writes;
  assert.ok(y.timestamp > x.timestamp, 'the cloud refuses a timestamp that is not newer');
  const ok = (m) => verify(null, Buffer.from(settingsWriteMessage(dev, WS, m.timestamp, settingsWriteHash(m.expectedVersion, m.body))), w.h.publicKey, Buffer.from(m.signature, 'base64url'));
  assert.ok(ok(x) && ok(y), 'each signature verifies over its own body and expectedVersion');
  assert.ok(!ok({ ...x, expectedVersion: 99 }), 'changing the version after signing breaks it');
  assert.ok(!ok({ ...x, body: { mode: 'serial' } }), 'changing the body after signing breaks it');
});

test('TS3-T8 the write route: a bad body is 400 before anything is sent; a cloud that does not answer is 502 and nothing is claimed saved; the cloud\'s refusals pass through', async (t) => {
  const { w, state } = await settingsWorld();
  t.after(() => w.stop());
  for (const bad of [{}, { expectedVersion: -1, body: {} }, { expectedVersion: 'x', body: {} }, { expectedVersion: 1, body: [] }, { expectedVersion: 1, body: null }, { expectedVersion: 1.5, body: {} }]) {
    const r = await w.req('POST', '/v1/team-settings', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(state.writes.length, 0);
  state.writeAnswer = { status: 409, body: { error: 'changed', code: 'SETTINGS_CHANGED', version: 9, body: {} } };
  const c = await w.req('POST', '/v1/team-settings', { expectedVersion: 1, body: {} });
  assert.deepEqual([c.status, c.body.code, c.body.version], [409, 'SETTINGS_CHANGED', 9]);
  state.down = true;
  const d = await w.req('POST', '/v1/team-settings', { expectedVersion: 1, body: {} });
  assert.deepEqual([d.status, d.body.code], [502, 'CLOUD']);
});

test('TS3-T9 canonicalJson is the backend\'s: sorted keys, undefined dropped, and the write hash is pinned', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }, null], e: 'x' }), '{"a":[{"d":1},null],"b":1,"e":"x"}');
  assert.equal(settingsWriteHash(3, { mode: 'serial', maxAtOnce: 2 }), settingsWriteHash(3, { maxAtOnce: 2, mode: 'serial' }));
  assert.equal(settingsWriteHash(3, { mode: 'serial', maxAtOnce: 2 }), 'de95c32916f33d2f7f5416fc6b06f827e908510c8c69c2c2eae2e772f6b9a3e4'); // sha256 of {"body":{"maxAtOnce":2,"mode":"serial"},"expectedVersion":3}, worked out outside this code
  assert.equal(settingsWriteMessage('D', 'W', 7, 'H'), 'qvrone.team-settings-write.v1\nD\nW\n7\nH');
  assert.equal(settingsReadMessage('D', 'W', 7), 'qvrone.team-settings-read.v1\nD\nW\n7');
});

// ---- review round 1: a malformed layer is not "nothing saved"; the cache file is only trusted when it is ours ----
const SIGN = { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
const feedOf = (file, fetchFn, ms = T0) => createTeamSettingsFeed({ signIn: SIGN, privateKey: generateKeyPairSync('ed25519').privateKey, fetch: fetchFn, now: () => ms, cacheFile: file });
const answering = (body) => async () => res(200, body);
const offline = async () => { throw new Error('offline'); };
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'ts3-rr1-')), 'team-settings.json');
const CAP = LAYER(3, { review: { on: false }, maxAtOnce: 1 }); // a workspace cap that must hold
const WIDE = LAYER(4, { review: { on: true, shareText: true }, maxAtOnce: 3 });
const MALFORMED = { 'a version that is a string': { version: '1', body: { maxAtOnce: 3 } }, 'a version that is not an integer': { version: 1.5, body: { maxAtOnce: 3 } }, 'a body that is an array': { version: 2, body: [] }, 'a body that is a string': { version: 2, body: 'x' }, 'junk': 'junk' };
const home0 = () => mkdtempSync(join(tmpdir(), 'ts3-rr1-home-'));
const narrowest = (r) => { assert.equal(r.effective.maxAtOnce, 1); assert.equal(r.effective.review.on, false); assert.equal(r.effective.review.shareText, false); };

test('TS3-R1 a layer that is present but malformed makes the view not fresh (width 1, review off, review text off) with a note naming the layer; only null means nothing saved', async () => {
  for (const [what, bad] of Object.entries(MALFORMED)) {
    // the cap is malformed, the personal layer tries to widen
    const a = await feedOf(tmpFile(), answering({ workspace: bad, personal: WIDE })).view();
    assert.equal(a.fresh, false, `workspace ${what}`);
    const ra = resolveFromView({ flags: {}, view: a, home: home0() });
    narrowest(ra);
    assert.ok(notesOf(ra, a).some((n) => /workspace/.test(n) && /malformed/.test(n)), `a note names the workspace layer (${what}): ${JSON.stringify(notesOf(ra, a))}`);
    // the personal layer is malformed, the workspace allows more
    const b = await feedOf(tmpFile(), answering({ workspace: WIDE, personal: bad })).view();
    assert.equal(b.fresh, false, `personal ${what}`);
    const rb = resolveFromView({ flags: {}, view: b, home: home0() });
    narrowest(rb);
    assert.ok(notesOf(rb, b).some((n) => /personal/.test(n) && /malformed/.test(n)), `a note names the personal layer (${what})`);
  }
  // a layer that is genuinely absent (null) is still "nothing saved": a fresh view
  const none = await feedOf(tmpFile(), answering({ workspace: null, personal: null })).view();
  assert.deepEqual([none.fresh, none.source, none.workspace, none.personal], [true, 'server', null, null]);
  assert.equal((none.problems ?? []).length, 0);
});

test('TS3-R2 a malformed layer is never written to the cache as "nothing saved"; a cache that already holds one is not fresh', async () => {
  const file = tmpFile();
  await feedOf(file, answering({ workspace: { version: '1', body: {} }, personal: null })).view();
  const afterBad = await feedOf(file, offline, T0 + MIN).view();
  assert.equal(afterBad.fresh, false, 'the bad answer left no cache that reads back as a fresh empty one');
  // a cache file that holds a malformed layer (written by anything else) is not fresh either, with a note
  writeFileSync(file, JSON.stringify({ v: 1, workspaceId: WS, deviceId: SIGN.deviceId, fetchedAt: new Date(T0).toISOString(), workspace: { version: 2, body: [] }, personal: null }), { mode: 0o600 });
  chmodSync(file, 0o600);
  const v = await feedOf(file, offline, T0 + MIN).view();
  assert.equal(v.fresh, false);
  assert.ok((v.problems ?? []).some((n) => /workspace/.test(n) && /malformed/.test(n)), JSON.stringify(v.problems));
  const r = resolveFromView({ flags: {}, view: v, home: home0() });
  narrowest(r);
});

test('TS3-R3 the command side (loadSettingsView): a fresh harness answer with a malformed layer is not fresh, with a note, and the layer is not used', async () => {
  for (const [what, bad] of Object.entries(MALFORMED)) {
    for (const which of ['workspace', 'personal']) {
      const body = { fresh: true, source: 'server', savedAt: '2026-11-26T09:59:00.000Z', workspace: WIDE, personal: WIDE, [which]: bad };
      const view = await loadSettingsView({ socket: '/x', harnessRequest: async () => ({ status: 200, body }) });
      assert.equal(view.fresh, false, `${which} ${what}`);
      assert.equal(view[which], null);
      const r = resolveFromView({ flags: {}, view, home: home0() });
      narrowest(r);
      assert.ok(notesOf(r, view).some((n) => n.includes(which) && /malformed/.test(n)), `${which} ${what}`);
    }
  }
  const absent = await loadSettingsView({ socket: '/x', harnessRequest: async () => ({ status: 200, body: { fresh: true, source: 'server', savedAt: 'x', workspace: null, personal: null } }) });
  assert.equal(absent.fresh, true);
});

const CACHE_ARGS = { workspaceId: WS, deviceId: SIGN.deviceId };
const goodCache = (file) => writeSettingsCache(file, { ...CACHE_ARGS, fetchedAtMs: T0, workspace: LAYER(2, { maxAtOnce: 1 }), personal: null });

test('TS3-R4 a good cache (a plain file of ours, mode 0600) is read and fresh', async () => {
  const file = tmpFile();
  goodCache(file);
  const v = await feedOf(file, offline, T0 + MIN).view();
  assert.deepEqual([v.fresh, v.source], [true, 'cache']);
  assert.equal(v.workspace.version, 2);
});

test('TS3-R5 a cache that is a symlink is not trusted: not fresh, no layers, a note', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts3-rr1-link-'));
  const real = join(dir, 'elsewhere.json');
  goodCache(real);
  const file = join(dir, 'team-settings.json');
  symlinkSync(real, file);
  const v = await feedOf(file, offline, T0 + MIN).view();
  assert.equal(v.fresh, false);
  assert.equal(v.workspace, null);
  assert.ok((v.problems ?? []).some((n) => /cache/.test(n)), JSON.stringify(v.problems));
  assert.equal(readSettingsCache(file, CACHE_ARGS)?.workspace ?? null, null, 'readSettingsCache hands back no layers for a symlink');
});

test('TS3-R6 a cache with mode 0644 is not trusted: not fresh, a note; narrowest values', async () => {
  const file = tmpFile();
  goodCache(file);
  chmodSync(file, 0o644);
  const v = await feedOf(file, offline, T0 + MIN).view();
  assert.equal(v.fresh, false);
  assert.ok((v.problems ?? []).some((n) => /cache/.test(n)), JSON.stringify(v.problems));
  narrowest(resolveFromView({ flags: {}, view: v, home: home0() }));
});

test('TS3-R7 a cache write leaves mode 0600 and no temp file, and never writes through a planted link at the old fixed temp name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts3-rr1-write-'));
  const file = join(dir, 'team-settings.json');
  const victim = join(dir, 'victim.txt');
  writeFileSync(victim, 'untouched');
  symlinkSync(victim, `${file}.tmp-${process.pid}`); // what a hostile process in a shared folder would plant
  goodCache(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(victim, 'utf8'), 'untouched', 'the write did not follow the planted link');
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp')).sort(), [`team-settings.json.tmp-${process.pid}`], 'only the planted link is left; the write left no temp file of its own');
});
