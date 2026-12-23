// "Share my changes for review".
//
// Two things, both started by a person's own click and never by a timer:
//
//  POST /v1/progress-share/diff {folder}: for a folder the person already shares, compute the uncommitted change as
//  one
//     unified diff (`git diff HEAD` for tracked files, plus the text of new files), sign it with the device key and send
//     it to POST /api/computers/devices/:id/progress/diff. What is never put in the diff, and is counted as "left out":
//     secret paths (.env, .pem, .key, id_*, .git), binary files, files over 50 KB, anything past a 256 KB total, any
//     path with an odd name. The answer says what was left out, by name, to the person only; the cloud gets a count.
//
//  PUT /v1/review-workspace {id, diff}: the project owner's side. Writes the diff they chose to review to
//     <SCARLOOP_HOME>/reviews/<id>/changes.diff in a FRESH folder (never an existing one), mode 0600 in a 0700 folder, and
//     answers its path, so the app can open it with the agent dock in "Ask before changing files" mode. Nothing runs by
//     itself. The folder is only ever created directly under <SCARLOOP_HOME>/reviews/ with a UUID name.
//
// The signature is over
//   qvrone.code-progress-diff.v1\n{deviceId}\n{workspaceId}\n{timestamp}\n{sha256 hex of canonicalJson({projectId, share})}
// (its own prefix: a progress report's signature is never accepted for a diff). Logic lives here so harness.mjs needs
// only one router line.
import { execFile as nodeExecFile } from 'node:child_process';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { signB64url } from './device-login.mjs';
import { HIDDEN_PATH, canonicalJson, parsePorcelainZ, sha256Hex } from './progress-share.mjs';

export const DIFF_FILE_MAX_BYTES = 50 * 1024;
export const DIFF_TOTAL_MAX_BYTES = 256 * 1024;
export const DIFF_MAX_FILES = 200;
export const DIFF_MAX_PATH_CHARS = 300;
export const REQUEST_MAX_BYTES = 2 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 10_000;
export const GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const SEND_TIMEOUT_MS = 20_000;
/** git's well-known empty tree: the base for a repository with no commit yet. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
export const REVIEWS_DIR = 'reviews';
export const REVIEW_FILE = 'changes.diff';

export class ReviewError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const diffMessage = (deviceId, workspaceId, timestamp, digestHex) =>
  `qvrone.code-progress-diff.v1\n${deviceId}\n${workspaceId}\n${timestamp}\n${digestHex}`;
export const shareDigest = (projectId, share) => sha256Hex(canonicalJson({ projectId, share }));

/**
 * The paths named by the "diff --git a/P b/P" lines, or null when a header is not exactly that shape. Only a real file
 * header starts "diff --git " (a line inside a hunk starts with a space, +, - or a backslash). Names only.
 */
export function diffHeaderPaths(diff) {
  const paths = [];
  for (const line of String(diff).split('\n')) {
    if (!line.startsWith('diff --git ')) continue;
    const rest = line.slice(11);
    const n = rest.length;
    if (n < 7 || (n - 5) % 2 !== 0 || !rest.startsWith('a/')) return null;
    const p = (n - 5) / 2;
    const a = rest.slice(2, 2 + p);
    if (rest.slice(p + 2, p + 5) !== ' b/' || a !== rest.slice(p + 5) || CONTROL.test(a)) return null;
    paths.push(a);
  }
  return paths;
}

// ─── Reading the change with git ───────────────────────────────────────────────

function git(folder, args, run) {
  return new Promise((resolveGit) => {
    // core.fsmonitor=false: a repository's own config must never make git start a program. quotePath=false: names as they are.
    run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-C', folder, ...args], {
      timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT_BYTES, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }, (error, stdout) => resolveGit(error ? null : String(stdout)));
  });
}

/** A name this feature never carries: control characters, quotes and backslashes (git would quote them), over-long. */
const oddName = (path) => path.length === 0 || path.length > DIFF_MAX_PATH_CHARS || CONTROL.test(path) || /["\\]/.test(path) || path.startsWith('/');

/** Reads one file as text without following a link; null when it is not a plain small text file. */
function readTextFile(abs) {
  let fd;
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return { reason: st.isSymbolicLink() ? 'link' : 'not a file' };
    if (st.size > DIFF_FILE_MAX_BYTES) return { reason: 'too_big' };
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return { reason: 'not a file' };
    const buf = Buffer.alloc(Math.min(st.size, DIFF_FILE_MAX_BYTES) + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > DIFF_FILE_MAX_BYTES) return { reason: 'too_big' };
    const bytes = buf.subarray(0, n);
    if (bytes.includes(0)) return { reason: 'binary' };
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) return { reason: 'binary' };
    return { text };
  } catch {
    return { reason: 'unreadable' };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

/** A new file as a unified diff against nothing. */
export function newFileDiff(path, text) {
  const lines = text === '' ? [] : text.split('\n');
  const noNewline = lines.length > 0 && lines[lines.length - 1] !== '';
  if (!noNewline && lines.length > 0) lines.pop();
  const head = `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`;
  if (lines.length === 0) return head;
  return head + `@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => '+' + l).join('\n') + '\n' + (noNewline ? '\\ No newline at end of file\n' : '');
}

/**
 * The folder's uncommitted change as one diff. {gitRepo, diff, files:[{path, change}], leftOut:[{path, reason}]}.
 * reason is one of: secret, odd_name, binary, too_big, link, unreadable, total_cap, too_many.
 * A planted secret never reaches the diff: a secret PATH is never read, and no other file's text is read beyond its own diff.
 */
export async function collectChanges(folder, opts = {}) {
  const run = opts.execFile ?? nodeExecFile;
  const top = (await git(folder, ['rev-parse', '--show-toplevel'], run))?.trim();
  if (!top) return { gitRepo: false, diff: '', files: [], leftOut: [] };
  const hasHead = (await git(folder, ['rev-parse', '--verify', '-q', 'HEAD'], run)) !== null;
  const base = hasHead ? 'HEAD' : EMPTY_TREE;
  const status = await git(folder, ['status', '--porcelain=v1', '-z', '-uall', '--', '.'], run);
  const entries = (status === null ? [] : parsePorcelainZ(status)).sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  const parts = [];
  const files = [];
  const leftOut = [];
  let total = 0;
  const skip = (path, reason) => leftOut.push({ path, reason });
  for (const entry of entries) {
    const { path, change } = entry;
    if (HIDDEN_PATH.test(path)) { skip(path, 'secret'); continue; }
    if (oddName(path)) { skip(path, 'odd_name'); continue; }
    if (files.length >= DIFF_MAX_FILES) { skip(path, 'too_many'); continue; }
    let piece;
    if (change === 'untracked') {
      const read = readTextFile(join(top, path));
      if (read.reason) { skip(path, read.reason); continue; }
      piece = newFileDiff(path, read.text);
    } else {
      if (change !== 'deleted') {
        const read = readTextFile(join(top, path));
        if (read.reason && read.reason !== 'unreadable') { skip(path, read.reason); continue; }
      }
      const out = await git(top, ['diff', base, '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--', `:(literal)${path}`], run);
      if (out === null || out === '') { skip(path, 'unreadable'); continue; }
      if (/^Binary files .* differ$/m.test(out) || out.includes('GIT binary patch')) { skip(path, 'binary'); continue; }
      piece = out.endsWith('\n') ? out : out + '\n';
    }
    // The only file header must be the one expected: anything else is a name this feature does not understand.
    const named = diffHeaderPaths(piece);
    if (!named || named.length !== 1 || named[0] !== path) { skip(path, 'odd_name'); continue; }
    const size = Buffer.byteLength(piece, 'utf8');
    if (size > DIFF_FILE_MAX_BYTES) { skip(path, 'too_big'); continue; }
    if (total + size > DIFF_TOTAL_MAX_BYTES) { skip(path, 'total_cap'); continue; }
    total += size;
    parts.push(piece);
    files.push({ path, change });
  }
  return { gitRepo: true, diff: parts.join(''), files, leftOut };
}

/** What the person is told was left out, in words. */
export const REASON_WORDS = Object.freeze({
  secret: 'a secret file (.env, key)', odd_name: 'a file name it cannot carry safely', binary: 'not a text file',
  too_big: 'over 50 KB', link: 'a link', unreadable: 'could not be read', total_cap: 'the 256 KB total was full', too_many: 'more than 200 files',
});

// ─── The routes ────────────────────────────────────────────────────────────────

function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) { over = true; reject(new ReviewError(413, 'body over ' + limit + ' bytes')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (over) return; try { resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new ReviewError(400, 'body is not JSON')); } });
    req.on('error', () => reject(new ReviewError(400, 'the request broke off')));
  });
}

const lastTimestamp = new Map(); // deviceId -> the newest timestamp this harness signed for a diff

/**
 * Writes the diff the owner chose to review into a fresh folder under <scarloopHome>/reviews/<id>/. Refuses a diff that
 * names a secret path, is over the cap, or is not a diff; refuses an id that is not a UUID or a folder that exists.
 * Reads the file back before answering.
 */
export function writeReviewWorkspace(scarloopHome, id, diff) {
  if (typeof id !== 'string' || !UUID.test(id)) throw new ReviewError(400, 'id must be a UUID');
  if (typeof diff !== 'string' || diff === '' || diff.includes('\u0000')) throw new ReviewError(400, 'diff must be the shared text');
  if (Buffer.byteLength(diff, 'utf8') > DIFF_TOTAL_MAX_BYTES) throw new ReviewError(400, 'diff is over 256 KB');
  const named = diffHeaderPaths(diff);
  if (!named || named.length === 0) throw new ReviewError(400, 'diff has no file headers');
  if (named.some((path) => HIDDEN_PATH.test(path))) throw new ReviewError(400, 'diff names a secret file: it is not written');
  const root = join(scarloopHome, REVIEWS_DIR);
  mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
  try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if (error?.code !== 'EEXIST') throw new ReviewError(500, 'the review folder could not be made'); }
  // The root must be a real folder (never a link someone planted), and the new folder must sit directly inside it.
  if (!lstatSync(root).isDirectory()) throw new ReviewError(500, 'the review folder is not a folder');
  const realRoot = realpathSync(root);
  const dir = join(realRoot, id.toLowerCase());
  if (resolve(dir) !== dir || !dir.startsWith(realRoot + sep) || dir.slice(realRoot.length + 1).includes(sep)) throw new ReviewError(400, 'id does not make a folder under reviews');
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) {
    if (error?.code === 'EEXIST') throw new ReviewError(409, 'a review with that id already exists: start a new one');
    throw new ReviewError(500, 'the review folder could not be made');
  }
  chmodSync(dir, 0o700);
  const file = join(dir, REVIEW_FILE);
  writeFileSync(file, diff, { flag: 'wx', mode: 0o600 });
  if (readFileSync(file, 'utf8') !== diff) throw new ReviewError(500, 'the diff was written but did not read back the same');
  return { folder: dir, file: REVIEW_FILE, bytes: Buffer.byteLength(diff, 'utf8'), files: named.length };
}

/**
 * The router line's handler. Returns true when it took the request (it then answers asynchronously), false for any
 * other request. ctx: {scarloopHome, homeDir?, store, projectDirOf(folder), signIn, privateKey, fetch, now, canSend, send}.
 */
export function handleReviewRoute(req, res, ctx) {
  const share = req.method === 'POST' && req.url === '/v1/progress-share/diff';
  const review = req.method === 'PUT' && req.url === '/v1/review-workspace';
  if (!share && !review) return false;
  (async () => {
    try {
      const body = await readBody(req, REQUEST_MAX_BYTES);
      if (review) {
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ReviewError(400, 'body must be {id, diff}');
        return ctx.send(res, 200, writeReviewWorkspace(ctx.scarloopHome ?? join(homedir(), '.scarloop'), body.id, body.diff));
      }
      if (typeof body !== 'object' || body === null || typeof body.folder !== 'string') throw new ReviewError(400, 'body must be {folder}');
      if (ctx.canSend && !ctx.canSend()) throw new ReviewError(409, 'this computer is signed out: run scarloop login');
      const folder = ctx.projectDirOf(body.folder);
      const entry = folder ? ctx.store.load().folders[folder] : undefined;
      if (!folder || !entry) throw new ReviewError(409, 'this folder is not shared: choose "Share my progress" first');
      const found = await collectChanges(folder, { execFile: ctx.execFile });
      if (!found.gitRepo) throw new ReviewError(409, 'this folder is not a git repository, so there is no change to share');
      if (found.files.length === 0) {
        throw new ReviewError(409, found.leftOut.length ? 'every changed file was left out (' + found.leftOut.length + '): nothing is shareable' : 'there is no uncommitted change to share');
      }
      const payload = { diff: found.diff, files: found.files, leftOutCount: found.leftOut.length };
      const digest = shareDigest(entry.projectId, payload);
      const t = ctx.now();
      const deviceId = ctx.signIn.deviceId;
      const timestamp = Math.max(t, (lastTimestamp.get(deviceId) ?? 0) + 1);
      lastTimestamp.set(deviceId, timestamp);
      const signature = signB64url(ctx.privateKey, diffMessage(deviceId, ctx.signIn.workspaceId, timestamp, digest));
      let status = 0;
      try {
        const r = await ctx.fetch(`${ctx.signIn.apiOrigin}/api/computers/devices/${encodeURIComponent(deviceId)}/progress/diff`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId: ctx.signIn.workspaceId, timestamp, projectId: entry.projectId, share: payload, signature }),
          redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        status = r.status;
      } catch { status = 0; }
      if (status === 403) throw new ReviewError(409, 'sharing is not turned on for this project in the cloud: choose "Share my progress" again');
      if (status < 200 || status >= 300) throw new ReviewError(502, status === 0 ? 'the cloud did not answer: nothing was shared' : 'the cloud refused the change (' + status + '): nothing was shared');
      return ctx.send(res, 200, {
        shared: true, files: found.files.length, bytes: Buffer.byteLength(found.diff, 'utf8'),
        leftOut: found.leftOut.map((l) => ({ path: l.path, reason: l.reason, why: REASON_WORDS[l.reason] ?? l.reason })),
        at: new Date(t).toISOString(),
      });
    } catch (error) {
      if (error instanceof ReviewError) return ctx.send(res, error.status, { error: error.message });
      return ctx.send(res, 500, { error: 'the request failed' });
    }
  })();
  return true;
}
