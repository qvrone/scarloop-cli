// "Share my progress on this project".
//
// The person chooses, per folder, to share a small status of their work with the Code project's owner. Every 60 s the
// harness reads that folder with git (execFile, no shell, 5 s timeout per command) and, when something changed or 10
// minutes passed, sends ONE signed summary to the cloud: branch, commits ahead, last commit subject and time, the NAMES
// of changed files (key and .env files left out) and their count, and the newest change time.
//
// Never sent: file contents (no file is ever opened here; only git's name list and each file's modified time), .env
// files, key files, anything under .git, and test results (the harness cannot see tests run in the person's own
// terminal, so this phase reports none).
//
// The summary is signed with the device key the harness already holds for its heartbeats (device-login.mjs), over
//   qvrone.code-progress.v1\n{deviceId}\n{workspaceId}\n{timestamp}\n{sha256 hex of canonicalJson({projectId, report})}
// so the cloud can tell it came from this paired computer and was not changed or replayed.
//
// The local choice lives in <SCARLOOP_HOME>/progress-share.json (mode 0600):
//   {folders: {<absolute real folder>: {projectId, workItemId | null}}}
import { execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { signB64url } from './device-login.mjs';

export const PROGRESS_TICK_MS = 60_000;
/** Unchanged status is sent again only after this long (so the owner sees it is still live, not stale). */
export const PROGRESS_RESEND_MS = 10 * 60_000;
export const GIT_TIMEOUT_MS = 5_000;
export const GIT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const SEND_TIMEOUT_MS = 10_000;
export const MAX_CHANGED_FILES = 200;
export const MAX_PATH_CHARS = 300;
export const MAX_TEXT_CHARS = 200;
export const MAX_SHARED_FOLDERS = 50;
/** Paths never named in a report (the contract's pattern; the cloud refuses a report that names one). */
export const HIDDEN_PATH = /(^|\/)\.env|\.pem$|\.key$|(^|\/)id_[^/]*$|(^|\/)\.git\//;
export const CHANGE_KINDS = Object.freeze(['modified', 'added', 'deleted', 'renamed', 'untracked']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export class ProgressShareError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** JSON with every object's keys sorted (JavaScript's default string order) and no spaces: what the signature covers. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  if (typeof value === 'object') {
    return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
  return JSON.stringify(value);
}

export const progressMessage = (deviceId, workspaceId, timestamp, digestHex) =>
  `qvrone.code-progress.v1\n${deviceId}\n${workspaceId}\n${timestamp}\n${digestHex}`;

/** The digest the signature names: sha256 hex of the canonical JSON of {projectId, report}. */
export const reportDigest = (projectId, report) => sha256Hex(canonicalJson({ projectId, report }));

// ─── The local choice (progress-share.json) ────────────────────────────────────

/** A PUT /v1/progress-share body, checked: {folder, projectId, workItemId | null, enabled}. Throws ProgressShareError 400. */
export function parseShareRequest(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ProgressShareError(400, 'body must be {folder, projectId, workItemId, enabled}');
  if (typeof body.folder !== 'string' || !isAbsolute(body.folder) || body.folder.length > 4096 || CONTROL_CHARS.test(body.folder)) {
    throw new ProgressShareError(400, 'folder must be a full path');
  }
  if (typeof body.enabled !== 'boolean') throw new ProgressShareError(400, 'enabled must be true or false');
  if (!body.enabled) return { folder: body.folder, enabled: false, projectId: null, workItemId: null };
  if (typeof body.projectId !== 'string' || !UUID.test(body.projectId)) throw new ProgressShareError(400, 'projectId must be the Code project id (a UUID)');
  const wi = body.workItemId ?? null;
  if (wi !== null && (typeof wi !== 'string' || !UUID.test(wi))) throw new ProgressShareError(400, 'workItemId must be an issue id (a UUID) or null');
  return { folder: body.folder, enabled: true, projectId: body.projectId.toLowerCase(), workItemId: wi === null ? null : wi.toLowerCase() };
}

export function progressShareStore(scarloopHome) {
  const file = join(scarloopHome, 'progress-share.json');
  /** The mapping. A damaged file throws (nothing is shared from a file that cannot be read). */
  const load = () => {
    if (!existsSync(file)) return { folders: {} };
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new ProgressShareError(503, 'progress-share.json is damaged: remove it and share again'); }
    const folders = {};
    const raw = parsed && typeof parsed === 'object' && parsed.folders && typeof parsed.folders === 'object' ? parsed.folders : {};
    for (const [folder, v] of Object.entries(raw)) {
      // isAbsolute also keeps out "__proto__" and other non-path keys.
      if (!isAbsolute(folder) || !v || typeof v !== 'object' || typeof v.projectId !== 'string' || !UUID.test(v.projectId)) continue;
      const wi = typeof v.workItemId === 'string' && UUID.test(v.workItemId) ? v.workItemId.toLowerCase() : null;
      folders[folder] = { projectId: v.projectId.toLowerCase(), workItemId: wi };
    }
    return { folders };
  };
  const save = (mapping) => {
    mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
    const tmp = file + '.tmp-' + process.pid;
    writeFileSync(tmp, JSON.stringify(mapping, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  };
  /** Turn sharing on (or change its project/issue) or off for one folder, then read the file back to prove it. */
  const set = ({ folder, enabled, projectId, workItemId }) => {
    const mapping = load();
    if (enabled) {
      if (!(folder in mapping.folders) && Object.keys(mapping.folders).length >= MAX_SHARED_FOLDERS) {
        throw new ProgressShareError(409, 'at most ' + MAX_SHARED_FOLDERS + ' folders can be shared at once: stop sharing one first');
      }
      mapping.folders[folder] = { projectId, workItemId };
    } else {
      delete mapping.folders[folder];
    }
    save(mapping);
    const back = load();
    const entry = back.folders[folder];
    const confirmed = enabled ? entry?.projectId === projectId && entry?.workItemId === workItemId : entry === undefined;
    if (!confirmed) throw new ProgressShareError(500, 'the choice was written but did not read back the same: try again');
    return back;
  };
  return { file, load, set };
}

// ─── Reading a folder with git ─────────────────────────────────────────────────

/** One git command in `folder`, no shell, with a timeout. Resolves its stdout, or null when it failed. */
function git(folder, args, run) {
  return new Promise((resolve) => {
    // core.fsmonitor=false: a repository's own config must never make `git status` start a program.
    run('git', ['-c', 'core.fsmonitor=false', '-C', folder, ...args], {
      timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT_BYTES, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

const cleanText = (value) => {
  const t = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return t ? t.slice(0, MAX_TEXT_CHARS) : null;
};

const changeOf = (xy) => {
  if (xy === '??') return 'untracked';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('R')) return 'renamed';
  if (xy.includes('A') || xy.includes('C')) return 'added';
  return 'modified';
};

/** `git status --porcelain=v1 -z` → [{path, change}] (a rename names its new path; its old one is skipped). */
export function parsePorcelainZ(out) {
  const parts = String(out).split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length < 4 || p[2] !== ' ') continue;
    const xy = p.slice(0, 2);
    if (xy.includes('R') || xy.includes('C')) i++; // "XY new\0old\0"
    if (xy === '!!') continue;
    entries.push({ path: p.slice(3), change: changeOf(xy) });
  }
  return entries;
}

/** Whether a changed path may be named in a report: never a key/.env/.git path, never an odd or over-long name. */
export const reportablePath = (path) => typeof path === 'string' && path.length > 0 && path.length <= MAX_PATH_CHARS
  && !CONTROL_CHARS.test(path) && !HIDDEN_PATH.test(path);

const EMPTY_REPORT = Object.freeze({ branch: '', commitsAhead: null, lastCommitSubject: null, lastCommitAt: null, changedCount: 0, changedFiles: [], lastActivityAt: null });

/**
 * What the folder's status is now, from git only. {gitRepo, report}. A folder that is not a git repository reports
 * branch "" and no changes (gitRepo false says so). No file is opened: only names, and lstat for modified times.
 */
export async function readFolderProgress(folder, opts = {}) {
  const run = opts.execFile ?? nodeExecFile;
  const top = (await git(folder, ['rev-parse', '--show-toplevel'], run))?.trim();
  if (!top) return { gitRepo: false, report: { ...EMPTY_REPORT, changedFiles: [] } };
  const [branchOut, shortOut, aheadOut, logOut, statusOut] = await Promise.all([
    git(folder, ['symbolic-ref', '--short', '-q', 'HEAD'], run),
    git(folder, ['rev-parse', '--short', 'HEAD'], run),
    git(folder, ['rev-list', '--count', '@{upstream}..HEAD'], run),
    git(folder, ['log', '-1', '--format=%s%x00%ct'], run),
    // `-- .`: only this folder's part of the repository. Paths come back relative to the repository's top.
    git(folder, ['status', '--porcelain=v1', '-z', '--', '.'], run),
  ]);
  const branch = cleanText(branchOut ?? '') ?? (shortOut?.trim() ? cleanText('detached at ' + shortOut.trim()) : '') ?? '';
  const ahead = aheadOut !== null && /^\d+$/.test(aheadOut.trim()) ? Number(aheadOut.trim()) : null;
  let lastCommitSubject = null;
  let lastCommitAt = null;
  if (logOut) {
    const [subject, seconds] = logOut.replace(/\n$/, '').split('\0');
    lastCommitSubject = cleanText(subject ?? '');
    // %ct is seconds since 1970 (UTC by definition), never a naive local time.
    if (/^\d+$/.test(String(seconds ?? '').trim())) lastCommitAt = Number(seconds.trim()) * 1000; // ms since 1970: the cloud's report schema (device-progress.ts)
  }
  const shown = (statusOut === null ? [] : parsePorcelainZ(statusOut)).filter((e) => reportablePath(e.path));
  const changedFiles = shown.slice(0, MAX_CHANGED_FILES).map((e) => ({ path: e.path, change: e.change }));
  let newest = null;
  for (const e of changedFiles) {
    if (e.change === 'deleted') continue;
    try {
      const m = lstatSync(join(top, e.path)).mtimeMs; // lstat: a link is never followed out of the folder
      if (Number.isFinite(m) && (newest === null || m > newest)) newest = m;
    } catch { /* gone since git listed it */ }
  }
  return {
    gitRepo: true,
    report: {
      branch, commitsAhead: ahead, lastCommitSubject, lastCommitAt,
      changedCount: shown.length, changedFiles, lastActivityAt: newest === null ? null : Math.floor(newest),
    },
  };
}

// ─── Sending ───────────────────────────────────────────────────────────────────

/**
 * opts: {store, signIn: {apiOrigin, workspaceId, deviceId}, privateKey, fetch, now, execFile?, folderOk?(folder) → bool,
 * canSend?() → bool}. tick() reads every shared folder and sends what changed; one tick at a time.
 */
export function createProgressSharer(opts) {
  const sent = new Map(); // folder -> {digest, sentAt, status, gitRepo, attemptAt}
  let lastTimestamp = 0;
  let running = null;
  const url = `${opts.signIn.apiOrigin}/api/computers/devices/${encodeURIComponent(opts.signIn.deviceId)}/progress`;

  async function post(body) {
    try {
      const res = await opts.fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      return res.status;
    } catch {
      return 0;
    }
  }

  async function shareOne(folder, entry) {
    const prev = sent.get(folder);
    if (opts.folderOk && !opts.folderOk(folder)) {
      sent.set(folder, { digest: prev?.digest ?? null, sentAt: prev?.sentAt ?? null, status: 'folder_missing', gitRepo: prev?.gitRepo ?? false, attemptAt: opts.now() });
      return 'folder_missing';
    }
    const { gitRepo, report: read } = await readFolderProgress(folder, { execFile: opts.execFile });
    // The issue is part of the sharing choice the cloud already holds; the report carries the status fields only.
    const report = { ...read };
    const digest = reportDigest(entry.projectId, report);
    const t = opts.now();
    if (prev && prev.digest === digest && prev.sentAt !== null && t - prev.sentAt < PROGRESS_RESEND_MS) {
      sent.set(folder, { ...prev, gitRepo });
      return 'unchanged';
    }
    // The cloud refuses a timestamp that is not newer than this device's last one, so two sends never share one.
    const timestamp = Math.max(t, lastTimestamp + 1);
    lastTimestamp = timestamp;
    const signature = signB64url(opts.privateKey, progressMessage(opts.signIn.deviceId, opts.signIn.workspaceId, timestamp, digest));
    const status = await post({ workspaceId: opts.signIn.workspaceId, timestamp, projectId: entry.projectId, report, signature });
    const stored = status >= 200 && status < 300;
    sent.set(folder, { digest: stored ? digest : prev?.digest ?? null, sentAt: stored ? t : prev?.sentAt ?? null, status, gitRepo, attemptAt: t });
    return stored ? 'sent' : 'refused';
  }

  async function tickOnce() {
    if (opts.canSend && !opts.canSend()) return {};
    let mapping;
    try { mapping = opts.store.load(); } catch { return {}; }
    for (const folder of [...sent.keys()]) if (!(folder in mapping.folders)) sent.delete(folder);
    const results = {};
    for (const [folder, entry] of Object.entries(mapping.folders)) {
      try { results[folder] = await shareOne(folder, entry); } catch { results[folder] = 'failed'; }
    }
    return results;
  }

  const tick = () => {
    if (running) return running;
    running = tickOnce().finally(() => { running = null; });
    return running;
  };

  /** What the page may show per folder: when the last summary was stored, the last answer, whether it is a git repo. */
  const view = () => Object.fromEntries([...sent].map(([folder, s]) => [folder, {
    lastSentAt: s.sentAt === null ? null : new Date(s.sentAt).toISOString(),
    lastStatus: s.status, gitRepo: s.gitRepo,
  }]));

  const forget = (folder) => { sent.delete(folder); };

  return { tick, view, forget };
}
