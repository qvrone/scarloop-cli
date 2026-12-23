// "Share my changes for review". Each test goes red when its rule breaks. Sabotage to try: drop the HIDDEN_PATH check
// in collectChanges; raise DIFF_FILE_MAX_BYTES / DIFF_TOTAL_MAX_BYTES; sign with the progress prefix; let
// writeReviewWorkspace write outside reviews/ or into an existing folder; drop the .scarloop/reviews exception check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectChanges, diffHeaderPaths, diffMessage, newFileDiff, shareDigest, writeReviewWorkspace,
} from '../src/review-diff.mjs';
import { progressMessage } from '../src/progress-share.mjs';
import { login } from '../src/device-login.mjs';
import { projectDirOf, startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

// The contract's caps, written out (not read from the code they check): 50 KB a file, 256 KB in all.
const DIFF_FILE_MAX_BYTES = 50 * 1024;
const DIFF_TOTAL_MAX_BYTES = 256 * 1024;

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const SECRET = 'PLANTED-SECRET-sk_live_9f8e7d6c5b4a';
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe' }).toString();

/** A repository with one commit, then: edits, a new file, a deleted file, and secret / binary / huge files that must stay out. */
function plantedRepo(root = mkdtempSync(join(tmpdir(), 'scarloop-review-'))) {
  mkdirSync(root, { recursive: true });
  sh(root, 'init', '-q', '-b', 'feature/review');
  writeFileSync(join(root, 'app.js'), 'console.log(1);\nconsole.log(2);\n');
  writeFileSync(join(root, 'old.txt'), 'old\n');
  writeFileSync(join(root, 'has space.txt'), 'a\n');
  writeFileSync(join(root, '.env.tracked'), 'FIRST=1\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-q', '-m', 'First commit: the app');
  writeFileSync(join(root, 'app.js'), 'console.log(1);\nconsole.log("changed");\n');
  writeFileSync(join(root, 'has space.txt'), 'a\nb\n');
  writeFileSync(join(root, 'new.js'), 'export const x = 1;\n');
  writeFileSync(join(root, 'no-newline.txt'), 'last line');
  sh(root, 'rm', '-q', 'old.txt');
  // Must never be read or sent.
  writeFileSync(join(root, '.env.tracked'), `API_KEY=${SECRET}\n`);
  writeFileSync(join(root, '.env'), `API_KEY=${SECRET}\n`);
  writeFileSync(join(root, '.env.local'), `API_KEY=${SECRET}\n`);
  mkdirSync(join(root, 'deploy'), { recursive: true });
  writeFileSync(join(root, 'deploy', 'server.pem'), SECRET);
  writeFileSync(join(root, 'deploy', 'signing.key'), SECRET);
  writeFileSync(join(root, 'id_ed25519'), SECRET);
  // Binary and too big.
  writeFileSync(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
  writeFileSync(join(root, 'huge.txt'), 'x'.repeat(DIFF_FILE_MAX_BYTES + 1));
  return root;
}

const reasonOf = (found, path) => found.leftOut.find((l) => l.path === path)?.reason;

test('the diff holds the changed text, never a secret path; binary and big files are named as left out', async () => {
  const root = plantedRepo();
  const found = await collectChanges(root);
  assert.equal(found.gitRepo, true);
  assert.deepEqual(found.files.map((f) => f.path).sort(), ['app.js', 'has space.txt', 'new.js', 'no-newline.txt', 'old.txt']);
  assert.deepEqual(Object.fromEntries(found.files.map((f) => [f.path, f.change])), { 'app.js': 'modified', 'has space.txt': 'modified', 'new.js': 'untracked', 'no-newline.txt': 'untracked', 'old.txt': 'deleted' });
  // The planted secret is only in secret-named files, so it must not appear anywhere.
  assert.equal(found.diff.includes(SECRET), false, 'the planted secret must never be in the diff');
  assert.equal(found.diff.includes('.env'), false);
  assert.equal(found.diff.includes('server.pem'), false);
  for (const p of ['.env', '.env.local', '.env.tracked', 'deploy/server.pem', 'deploy/signing.key', 'id_ed25519']) assert.equal(reasonOf(found, p), 'secret', p);
  assert.equal(reasonOf(found, 'logo.png'), 'binary');
  assert.equal(reasonOf(found, 'huge.txt'), 'too_big');
  // The headers name exactly the listed files, and the text is the real change.
  assert.deepEqual(diffHeaderPaths(found.diff).sort(), found.files.map((f) => f.path).sort());
  assert.match(found.diff, /\+console\.log\("changed"\);/);
  assert.match(found.diff, /-console\.log\(2\);/);
  assert.match(found.diff, /diff --git a\/has space\.txt b\/has space\.txt/);
  assert.match(found.diff, /deleted file mode/);
  assert.match(found.diff, /new file mode 100644\n--- \/dev\/null\n\+\+\+ b\/new\.js\n@@ -0,0 \+1,1 @@\n\+export const x = 1;\n/);
  assert.match(found.diff, /\+last line\n\\ No newline at end of file\n/);
  assert.ok(Buffer.byteLength(found.diff) <= DIFF_TOTAL_MAX_BYTES);
});

test('a repository with no commit yet, and a folder that is not a repository', async () => {
  const fresh = mkdtempSync(join(tmpdir(), 'scarloop-review-fresh-'));
  sh(fresh, 'init', '-q');
  writeFileSync(join(fresh, 'a.txt'), 'hello\n');
  sh(fresh, 'add', 'a.txt');
  writeFileSync(join(fresh, 'b.txt'), 'there\n');
  const found = await collectChanges(fresh);
  assert.deepEqual(found.files.map((f) => f.path), ['a.txt', 'b.txt']);
  assert.match(found.diff, /\+hello/);
  const plain = mkdtempSync(join(tmpdir(), 'scarloop-review-plain-'));
  assert.deepEqual(await collectChanges(plain), { gitRepo: false, diff: '', files: [], leftOut: [] });
});

test('the total stops at 256 KB and says what was left out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scarloop-review-cap-'));
  sh(root, 'init', '-q');
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-q', '-m', 'seed');
  for (let i = 0; i < 9; i += 1) writeFileSync(join(root, `part-${i}.txt`), `${i}\n`.repeat(DIFF_FILE_MAX_BYTES / 4)); // each just under 50 KB
  const found = await collectChanges(root);
  assert.ok(Buffer.byteLength(found.diff) <= DIFF_TOTAL_MAX_BYTES, 'over the total cap');
  assert.ok(found.files.length >= 1 && found.files.length < 9);
  assert.equal(found.files.length + found.leftOut.length, 9);
  assert.ok(found.leftOut.every((l) => l.reason === 'total_cap'));
  assert.deepEqual(diffHeaderPaths(found.diff).sort(), found.files.map((f) => f.path).sort());
});

test('a new file is a diff against nothing; an empty file is a header only', () => {
  assert.equal(newFileDiff('a.txt', 'one\ntwo\n'), 'diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n');
  assert.equal(newFileDiff('e.txt', ''), 'diff --git a/e.txt b/e.txt\nnew file mode 100644\n--- /dev/null\n+++ b/e.txt\n');
  assert.deepEqual(diffHeaderPaths('diff --git a/x y b/x y\n+diff --git a/p b/p\n'), ['x y']);
  assert.equal(diffHeaderPaths('diff --git a/x b/y\n'), null);
});

// ─── Through the harness socket ──────────────────────────────────────────────────

async function signedInHarness(replyStatus = 200) {
  const home = tempHome();
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-review-userhome-')));
  const kc = fakeKeychain();
  const { fetch, calls } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
    [/\/progress\/diff$/, { status: replyStatus, body: { stored: replyStatus === 200 } }],
    [/\/progress$/, { status: 200, body: { stored: true } }],
  ]);
  const opts = { home, homeDir, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 2_000_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = makeDeps(opts);
  const h = await startHarness(deps);
  return { h, deps, homeDir, calls, home };
}

const diffCalls = (calls) => calls.filter((c) => /\/progress\/diff$/.test(c.url));

test('the harness shares the change signed, with no secret in the body, and says what it left out', async (t) => {
  const { h, homeDir, calls } = await signedInHarness();
  t.after(() => h.stop());
  const repo = plantedRepo(join(homeDir, 'project'));
  assert.equal((await harnessRequest(h.socketPath, 'PUT', '/v1/progress-share', { folder: repo, projectId: PROJECT, workItemId: null, enabled: true })).status, 200);
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: repo });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.shared, true);
  assert.equal(r.body.files, 5);
  assert.deepEqual(r.body.leftOut.map((l) => l.path).sort(), ['.env', '.env.local', '.env.tracked', 'deploy/server.pem', 'deploy/signing.key', 'huge.txt', 'id_ed25519', 'logo.png']);
  const sent = diffCalls(calls);
  assert.equal(sent.length, 1);
  const { url, body } = sent[0];
  const raw = JSON.stringify(body);
  assert.equal(url, `https://api.example.test/api/computers/devices/${DEVICE}/progress/diff`);
  assert.deepEqual(Object.keys(body).sort(), ['projectId', 'share', 'signature', 'timestamp', 'workspaceId']);
  assert.deepEqual(Object.keys(body.share).sort(), ['diff', 'files', 'leftOutCount']);
  assert.equal(body.share.leftOutCount, 8);
  assert.equal(raw.includes(SECRET), false, 'the planted secret must never be sent');
  assert.equal(raw.includes('.env'), false, 'no secret path may be named in the request');
  assert.equal(raw.includes('server.pem'), false);
  assert.equal(raw.includes('logo.png'), false, 'what was left out is a count, not a name');
  // Signed by the device key over the diff prefix, and over nothing else.
  const msg = (prefix) => Buffer.from(prefix(DEVICE, WS, body.timestamp, shareDigest(body.projectId, body.share)));
  assert.equal(verify(null, msg(diffMessage), h.publicKey, Buffer.from(body.signature, 'base64url')), true);
  assert.equal(verify(null, msg(progressMessage), h.publicKey, Buffer.from(body.signature, 'base64url')), false, 'not a progress-report signature');
  assert.equal(verify(null, Buffer.from(diffMessage(DEVICE, WS, body.timestamp, shareDigest(body.projectId, { ...body.share, leftOutCount: 0 }))), h.publicKey, Buffer.from(body.signature, 'base64url')), false);
  // A second share signs a newer timestamp even on the same clock reading.
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: repo })).status, 200);
  assert.ok(diffCalls(calls)[1].body.timestamp > body.timestamp);
});

test('the harness refuses a folder that is not shared, a bad body, a cloud refusal, and says so', async (t) => {
  const { h, homeDir, calls } = await signedInHarness(403);
  t.after(() => h.stop());
  const repo = plantedRepo(join(homeDir, 'project'));
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: repo })).status, 409, 'not shared yet');
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { nope: 1 })).status, 400);
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: mkdtempSync(join(tmpdir(), 'scarloop-review-out-')) })).status, 409);
  assert.equal(diffCalls(calls).length, 0, 'nothing is sent for a folder that is not shared');
  await harnessRequest(h.socketPath, 'PUT', '/v1/progress-share', { folder: repo, projectId: PROJECT, workItemId: null, enabled: true });
  const refused = await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: repo });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /not turned on/);
  assert.equal((await harnessRequest(h.socketPath, 'GET', '/v1/progress-share/diff')).status, 404, 'only POST shares');
});

test('a folder with nothing shareable says so and sends nothing', async (t) => {
  const { h, homeDir, calls } = await signedInHarness();
  t.after(() => h.stop());
  const repo = join(homeDir, 'clean');
  mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'a');
  await harnessRequest(h.socketPath, 'PUT', '/v1/progress-share', { folder: repo, projectId: PROJECT, workItemId: null, enabled: true });
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: repo })).status, 409);
  writeFileSync(join(repo, '.env'), `K=${SECRET}\n`);
  const onlySecret = await harnessRequest(h.socketPath, 'POST', '/v1/progress-share/diff', { folder: repo });
  assert.equal(onlySecret.status, 409);
  assert.equal(JSON.stringify(onlySecret.body).includes(SECRET), false);
  assert.equal(diffCalls(calls).length, 0);
});

// ─── The owner's side: the review folder ────────────────────────────────────────

const goodDiff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';

test('the review folder is created only under <home>/reviews/<uuid>, fresh, private, and read back', () => {
  const home = tempHome();
  const made = writeReviewWorkspace(home, ID.toUpperCase(), goodDiff);
  assert.equal(made.folder, join(realpathSync(join(home, 'reviews')), ID));
  assert.equal(readFileSync(join(made.folder, 'changes.diff'), 'utf8'), goodDiff);
  assert.equal(statSync(made.folder).mode & 0o777, 0o700);
  assert.equal(statSync(join(made.folder, 'changes.diff')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(made.folder), ['changes.diff']);
  // Fresh: the same id again is refused and the first stays as it was.
  assert.throws(() => writeReviewWorkspace(home, ID, goodDiff.replace('new', 'newer')), (e) => e.status === 409);
  assert.equal(readFileSync(join(made.folder, 'changes.diff'), 'utf8'), goodDiff);
  // Nothing is created anywhere but reviews/<id>.
  assert.deepEqual(readdirSync(home).filter((n) => n === 'reviews'), ['reviews']);
  assert.deepEqual(readdirSync(join(home, 'reviews')), [ID]);
});

test('a review id that is not a UUID (a path, a climb, a name) is refused and creates nothing', () => {
  const home = tempHome();
  for (const id of ['../escape', '..', '.', 'reviews/x', ID + '/..', '/etc', 'not-a-uuid', '', null, 7, `${ID}\u0000`, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/../../x']) {
    assert.throws(() => writeReviewWorkspace(home, id, goodDiff), (e) => e.status === 400, String(id));
  }
  assert.equal(existsSync(join(home, 'reviews')) ? readdirSync(join(home, 'reviews')).length : 0, 0);
  assert.equal(existsSync(join(home, '..', 'escape')), false);
});

test('a diff that names a secret path, is over the cap, or is not a diff is never written', () => {
  const home = tempHome();
  const none = () => (existsSync(join(home, 'reviews')) ? readdirSync(join(home, 'reviews')).length : 0);
  for (const path of ['.env', 'cfg/.env.production', 'a/server.pem', 'k/signing.key', '.ssh/id_ed25519', '.git/config']) {
    const bad = `diff --git a/${path} b/${path}\n+${SECRET}\n`;
    assert.throws(() => writeReviewWorkspace(home, ID, bad), (e) => e.status === 400 && /secret/.test(e.message), path);
    assert.throws(() => writeReviewWorkspace(home, ID, goodDiff + bad), (e) => e.status === 400, 'next to a good file: ' + path);
  }
  assert.throws(() => writeReviewWorkspace(home, ID, 'diff --git a/x b/x\n' + 'y'.repeat(DIFF_TOTAL_MAX_BYTES)), (e) => e.status === 400 && /256/.test(e.message));
  for (const bad of ['', 'just text', 'diff --git a/x b/y\n', goodDiff + '\u0000', 7, null]) assert.throws(() => writeReviewWorkspace(home, ID, bad), (e) => e.status === 400);
  assert.equal(none(), 0, 'a refused diff must not leave a folder behind');
});

test('the harness route writes the review folder; a bad id or a secret diff is refused', async (t) => {
  const { h, home } = await signedInHarness();
  t.after(() => h.stop());
  const ok = await harnessRequest(h.socketPath, 'PUT', '/v1/review-workspace', { id: ID, diff: goodDiff });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.folder, join(realpathSync(join(home, 'reviews')), ID));
  assert.equal(readFileSync(join(ok.body.folder, 'changes.diff'), 'utf8'), goodDiff);
  assert.equal((await harnessRequest(h.socketPath, 'PUT', '/v1/review-workspace', { id: ID, diff: goodDiff })).status, 409);
  assert.equal((await harnessRequest(h.socketPath, 'PUT', '/v1/review-workspace', { id: '../x', diff: goodDiff })).status, 400);
  assert.equal((await harnessRequest(h.socketPath, 'PUT', '/v1/review-workspace', { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', diff: 'diff --git a/.env b/.env\n+x\n' })).status, 400);
  assert.equal((await harnessRequest(h.socketPath, 'PUT', '/v1/review-workspace', 'nope')).status, 400);
  assert.deepEqual(readdirSync(join(home, 'reviews')), [ID]);
  assert.equal((await harnessRequest(h.socketPath, 'POST', '/v1/review-workspace', { id: ID, diff: goodDiff })).status, 404, 'only PUT');
});

test('only a review folder under ~/.scarloop/reviews/<uuid> may be opened as a project; the rest of ~/.scarloop stays shut', () => {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-review-proj-')));
  const q = join(homeDir, '.scarloop');
  for (const sub of ['', 'run', 'reviews', `reviews/${ID}`, 'reviews/not-a-uuid', `reviews/${ID}/sub`, 'audit']) mkdirSync(join(q, sub), { recursive: true });
  const dirOf = (p) => projectDirOf(p, homeDir, q);
  assert.equal(dirOf(join(q, 'reviews', ID)), join(q, 'reviews', ID));
  assert.equal(dirOf(join(q, 'reviews', ID, 'sub')), join(q, 'reviews', ID, 'sub'));
  for (const p of [q, join(q, 'run'), join(q, 'reviews'), join(q, 'reviews', 'not-a-uuid'), join(q, 'audit'), homeDir]) assert.equal(dirOf(p), null, p);
});
