// Share my progress. Each test goes red when its rule breaks. Sabotage to try: read a changed file's text into the
// report; drop the HIDDEN_PATH filter; resend an unchanged status every tick; sign a different message than the
// contract's; forget to clear the timer on stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HIDDEN_PATH, MAX_CHANGED_FILES, PROGRESS_RESEND_MS, PROGRESS_TICK_MS, canonicalJson, createProgressSharer, parsePorcelainZ,
  parseShareRequest, progressMessage, progressShareStore, readFolderProgress, reportDigest, reportablePath,
} from '../src/progress-share.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const ISSUE = '33333333-3333-4333-8333-333333333333';
const SECRET = 'PLANTED-SECRET-sk_live_9f8e7d6c5b4a';

const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe' }).toString();

/** A git repository with one commit, then: a modified file holding the secret, a new file, a .env and a key file. */
function plantedRepo(root = mkdtempSync(join(tmpdir(), 'scarloop-progress-'))) {
  mkdirSync(root, { recursive: true });
  sh(root, 'init', '-q', '-b', 'feature/live');
  writeFileSync(join(root, 'app.js'), 'console.log(1);\n');
  writeFileSync(join(root, 'old.txt'), 'old\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-q', '-m', 'First commit: the app');
  writeFileSync(join(root, 'app.js'), `const key = "${SECRET}";\n`);
  writeFileSync(join(root, 'new.js'), `// ${SECRET}\n`);
  writeFileSync(join(root, '.env'), `API_KEY=${SECRET}\n`);
  writeFileSync(join(root, '.env.local'), `API_KEY=${SECRET}\n`);
  writeFileSync(join(root, 'server.pem'), SECRET);
  writeFileSync(join(root, 'id_ed25519'), SECRET);
  sh(root, 'rm', '-q', 'old.txt');
  return root;
}

const keys = () => generateKeyPairSync('ed25519');
const signIn = { apiOrigin: 'https://api.example.test', workspaceId: WS, deviceId: DEVICE };

function captureFetch(status = 200) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ stored: status === 200 }), { status: typeof status === 'function' ? status() : status }); };
  return { fetch, calls };
}

function memStore(folders) {
  const mapping = { folders };
  return { load: () => ({ folders: { ...mapping.folders } }), set: () => mapping };
}

const signatureOk = (publicKey, body) => verify(null,
  Buffer.from(progressMessage(DEVICE, WS, body.timestamp, reportDigest(body.projectId, body.report))), publicKey, Buffer.from(body.signature, 'base64url'));

test('canonical JSON sorts every key, keeps arrays in order and has no spaces', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: null }], c: 'x' } }), '{"a":{"c":"x","d":[3,{"y":null,"z":1}]},"b":1}');
  assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}');
});

test('the hidden-path rule leaves out .env, key files and .git, and keeps ordinary files', () => {
  for (const p of ['.env', '.env.local', 'config/.env', 'certs/server.pem', 'a/b.key', 'id_rsa', 'home/id_ed25519', '.git/config', 'sub/.git/HEAD']) {
    assert.equal(HIDDEN_PATH.test(p), true, p);
    assert.equal(reportablePath(p), false, p);
  }
  for (const p of ['src/app.ts', 'README.md', 'environment.ts', 'keyboard.js', 'docs/ids.md']) assert.equal(reportablePath(p), true, p);
  assert.equal(reportablePath('a\nb'), false, 'a name with a line break is never sent');
  assert.equal(reportablePath('x'.repeat(301)), false, 'over 300 characters is never sent');
});

test('git status -z is read as names and kinds; a rename names its new path only', () => {
  const out = ' M src/a.ts\0A  b.ts\0D  c.ts\0R  new.ts\0old.ts\0?? notes/\0';
  assert.deepEqual(parsePorcelainZ(out), [
    { path: 'src/a.ts', change: 'modified' }, { path: 'b.ts', change: 'added' }, { path: 'c.ts', change: 'deleted' },
    { path: 'new.ts', change: 'renamed' }, { path: 'notes/', change: 'untracked' },
  ]);
});

test('a report never holds file contents, .env names or key names (a secret is planted in changed files)', async () => {
  const repo = plantedRepo();
  const { gitRepo, report } = await readFolderProgress(repo);
  assert.equal(gitRepo, true);
  const text = JSON.stringify(report);
  assert.equal(text.includes(SECRET), false, 'the planted secret must never reach a report');
  assert.equal(text.includes('.env'), false, '.env files are never named');
  assert.equal(text.includes('server.pem'), false);
  assert.equal(text.includes('id_ed25519'), false);
  assert.equal(report.branch, 'feature/live');
  assert.equal(report.commitsAhead, null, 'no upstream: commits ahead is unknown, not zero');
  assert.equal(report.lastCommitSubject, 'First commit: the app');
  assert.ok(Number.isSafeInteger(report.lastCommitAt) && report.lastCommitAt > 0, 'ms since 1970');
  const byPath = Object.fromEntries(report.changedFiles.map((f) => [f.path, f.change]));
  assert.deepEqual(byPath, { 'app.js': 'modified', 'new.js': 'untracked', 'old.txt': 'deleted' });
  assert.equal(report.changedCount, 3);
  assert.ok(Number.isSafeInteger(report.lastActivityAt) && report.lastActivityAt > 0, 'ms since 1970');
});

test('commits ahead of the upstream are counted', async () => {
  const upstream = mkdtempSync(join(tmpdir(), 'scarloop-progress-up-'));
  sh(upstream, 'init', '-q', '--bare');
  const repo = mkdtempSync(join(tmpdir(), 'scarloop-progress-'));
  sh(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), '1');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'one');
  sh(repo, 'remote', 'add', 'origin', upstream);
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  writeFileSync(join(repo, 'a.txt'), '2');
  sh(repo, 'commit', '-q', '-am', 'two');
  writeFileSync(join(repo, 'a.txt'), '3');
  sh(repo, 'commit', '-q', '-am', 'three');
  assert.equal((await readFolderProgress(repo)).report.commitsAhead, 2);
});

test('a folder that is not a git repository reports branch "" and no changes, and says so', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'scarloop-progress-plain-'));
  writeFileSync(join(plain, 'a.txt'), SECRET);
  const r = await readFolderProgress(plain);
  assert.equal(r.gitRepo, false);
  assert.equal(r.report.branch, '');
  assert.equal(r.report.changedCount, 0);
  assert.deepEqual(r.report.changedFiles, []);
});

test('at most 200 changed names are sent; the count says how many there are', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'scarloop-progress-'));
  sh(repo, 'init', '-q', '-b', 'main');
  for (let i = 0; i < MAX_CHANGED_FILES + 5; i++) writeFileSync(join(repo, `f${i}.txt`), 'x');
  const { report } = await readFolderProgress(repo);
  assert.equal(report.changedFiles.length, MAX_CHANGED_FILES);
  assert.equal(report.changedCount, MAX_CHANGED_FILES + 5);
});

test('the POST is signed by the device key over the contract message; the public key verifies it', async () => {
  const repo = plantedRepo();
  const { privateKey, publicKey } = keys();
  const f = captureFetch();
  const sharer = createProgressSharer({ store: memStore({ [repo]: { projectId: PROJECT, workItemId: ISSUE } }), signIn, privateKey, fetch: f.fetch, now: () => 5_000_000 });
  assert.deepEqual(await sharer.tick(), { [repo]: 'sent' });
  assert.equal(f.calls.length, 1);
  const { url, init, body } = f.calls[0];
  assert.equal(url, `https://api.example.test/api/computers/devices/${DEVICE}/progress`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(Object.keys(body).sort(), ['projectId', 'report', 'signature', 'timestamp', 'workspaceId']);
  assert.equal(body.workspaceId, WS);
  assert.equal(body.projectId, PROJECT);
  // The cloud's report schema is strict: exactly the seven status fields, no issue (it comes from the sharing choice).
  assert.deepEqual(Object.keys(body.report).sort(), ['branch', 'changedCount', 'changedFiles', 'commitsAhead', 'lastActivityAt', 'lastCommitAt', 'lastCommitSubject']);
  assert.equal(body.timestamp, 5_000_000);
  assert.equal(signatureOk(publicKey, body), true, 'the signature must verify with the device public key');
  // A changed report under the same signature must not verify.
  assert.equal(signatureOk(publicKey, { ...body, report: { ...body.report, branch: 'main' } }), false);
  assert.equal(signatureOk(publicKey, { ...body, timestamp: body.timestamp + 1 }), false);
  assert.equal(init.body.includes(SECRET), false, 'the planted secret must never be sent');
  assert.equal(init.body.includes('.env'), false);
});

test('an unchanged status is not sent again until 10 minutes pass; a change is sent at once', async () => {
  const repo = plantedRepo();
  const { privateKey, publicKey } = keys();
  const f = captureFetch();
  let clock = 1_000_000;
  const sharer = createProgressSharer({ store: memStore({ [repo]: { projectId: PROJECT, workItemId: null } }), signIn, privateKey, fetch: f.fetch, now: () => clock });
  await sharer.tick();
  clock += PROGRESS_TICK_MS;
  assert.deepEqual(await sharer.tick(), { [repo]: 'unchanged' });
  assert.equal(f.calls.length, 1, 'nothing changed: nothing is resent');
  writeFileSync(join(repo, 'another.js'), 'x');
  clock += PROGRESS_TICK_MS;
  assert.deepEqual(await sharer.tick(), { [repo]: 'sent' });
  assert.equal(f.calls.length, 2);
  clock += PROGRESS_RESEND_MS;
  assert.deepEqual(await sharer.tick(), { [repo]: 'sent' }, 'after 10 minutes the same status is sent again (still live)');
  assert.ok(f.calls[2].body.timestamp > f.calls[1].body.timestamp);
  assert.equal(signatureOk(publicKey, f.calls[2].body), true);
});

test('a refused send is tried again at the next tick; timestamps always grow, even on one clock reading', async () => {
  const a = plantedRepo();
  const b = plantedRepo();
  const { privateKey } = keys();
  let status = 503;
  const f = captureFetch(() => status);
  const sharer = createProgressSharer({ store: memStore({ [a]: { projectId: PROJECT, workItemId: null }, [b]: { projectId: PROJECT, workItemId: null } }), signIn, privateKey, fetch: f.fetch, now: () => 42 });
  assert.deepEqual(Object.values(await sharer.tick()), ['refused', 'refused']);
  status = 200;
  assert.deepEqual(Object.values(await sharer.tick()), ['sent', 'sent']);
  const stamps = f.calls.map((c) => c.body.timestamp);
  assert.deepEqual(stamps, [...stamps].sort((x, y) => x - y));
  assert.equal(new Set(stamps).size, stamps.length, 'no two sends share a timestamp (the cloud refuses a replay)');
  assert.equal(sharer.view()[a].lastStatus, 200);
});

test('the local choice is kept in a 0600 file, read back, and turning sharing off removes the folder', () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-progress-home-'));
  const store = progressShareStore(home);
  const ask = parseShareRequest({ folder: '/Users/me/app', projectId: PROJECT.toUpperCase(), workItemId: null, enabled: true });
  assert.equal(ask.projectId, PROJECT);
  store.set(ask);
  assert.equal(statSync(store.file).mode & 0o777, 0o600);
  assert.deepEqual(store.load().folders, { '/Users/me/app': { projectId: PROJECT, workItemId: null } });
  store.set(parseShareRequest({ folder: '/Users/me/app', enabled: false }));
  assert.deepEqual(store.load().folders, {});
  for (const bad of [null, { folder: 'rel', enabled: true, projectId: PROJECT }, { folder: '/a', enabled: 'yes' }, { folder: '/a', enabled: true, projectId: 'x' },
    { folder: '/a', enabled: true, projectId: PROJECT, workItemId: 'nope' }]) {
    assert.throws(() => parseShareRequest(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
  writeFileSync(store.file, '{not json');
  assert.throws(() => store.load(), (e) => e.status === 503);
});

// ─── Through the harness socket ──────────────────────────────────────────────────

async function signedInHarness() {
  const home = tempHome();
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-progress-userhome-')));
  const kc = fakeKeychain();
  const { fetch, calls } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
    [/\/progress$/, { status: 200, body: { stored: true } }],
  ]);
  const opts = { home, homeDir, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 2_000_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = makeDeps(opts);
  const h = await startHarness(deps);
  return { h, deps, homeDir, calls, home };
}

test('the harness: PUT turns sharing on for a folder in home, GET shows it, the summary is sent signed; off removes it', async (t) => {
  const { h, deps, homeDir, calls, home } = await signedInHarness();
  t.after(() => h.stop());
  const repo = plantedRepo(join(homeDir, 'project'));
  const put = await harnessRequest(h.socketPath, 'PUT', '/v1/progress-share', { folder: repo, projectId: PROJECT, workItemId: ISSUE, enabled: true });
  assert.equal(put.status, 200);
  assert.equal(put.body.folder, repo);
  await h.tickProgress();
  const sent = calls.filter((c) => /\/progress$/.test(c.url));
  assert.equal(sent.length, 1);
  assert.equal(signatureOk(h.publicKey, sent[0].body), true);
  assert.equal(JSON.stringify(sent[0].body).includes(SECRET), false);
  const got = await harnessRequest(h.socketPath, 'GET', '/v1/progress-share');
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.folders, { [repo]: { projectId: PROJECT, workItemId: ISSUE } });
  assert.equal(got.body.sent[repo].lastStatus, 200);
  assert.equal(JSON.stringify(got.body).includes(SECRET), false);
  assert.equal(statSync(join(home, 'progress-share.json')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(home, 'progress-share.json'), 'utf8').includes(SECRET), false);

  const off = await harnessRequest(h.socketPath, 'PUT', '/v1/progress-share', { folder: repo, enabled: false });
  assert.equal(off.status, 200);
  assert.deepEqual((await harnessRequest(h.socketPath, 'GET', '/v1/progress-share')).body.folders, {});
  await h.tickProgress();
  assert.equal(calls.filter((c) => /\/progress$/.test(c.url)).length, 1, 'a folder no longer shared sends nothing');

  // The 60 s timer is started and cleared when the harness stops.
  // (Another timer may also tick every 60 s; every one of them must be cleared.)
  const minuteTimers = deps.timers.filter((x) => x.ms === PROGRESS_TICK_MS);
  assert.ok(minuteTimers.length >= 1, 'a 60 s progress timer must be started');
  await h.stop();
  assert.deepEqual(minuteTimers.map((x) => x.cleared === true), minuteTimers.map(() => true), 'stopping the harness stops the progress timer');
});

test('the harness refuses a folder outside home, ~/.scarloop, a bad body, and a project id that is not a UUID', async (t) => {
  const { h, homeDir, calls } = await signedInHarness();
  t.after(() => h.stop());
  const outside = mkdtempSync(join(tmpdir(), 'scarloop-progress-outside-'));
  mkdirSync(join(homeDir, 'project'), { recursive: true }); // a folder that may be shared, so only the id is wrong below
  for (const body of [
    { folder: outside, projectId: PROJECT, workItemId: null, enabled: true },
    { folder: homeDir, projectId: PROJECT, workItemId: null, enabled: true },
    { folder: join(homeDir, 'project'), projectId: 'not-a-uuid', workItemId: null, enabled: true },
    { folder: 'relative', projectId: PROJECT, workItemId: null, enabled: true },
  ]) {
    const r = await harnessRequest(h.socketPath, 'PUT', '/v1/progress-share', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.deepEqual((await harnessRequest(h.socketPath, 'GET', '/v1/progress-share')).body.folders, {});
  assert.equal(calls.filter((c) => /\/progress$/.test(c.url)).length, 0);
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/progress-share', {})).status, 404, 'only PUT changes the choice');
});
