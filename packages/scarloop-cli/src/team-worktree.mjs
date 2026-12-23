// The host side of team mode's worktrees. One temporary `git worktree` per piece, inside the home folder (the harness
// accepts only folders there) but outside the project, ~/.scarloop and ~/Library: <home>/.cache/scarloop-team/<run
// id>/<n>-<piece>. Removed in a `finally`, then ONE `git worktree prune` (the add writes into the person's
// .git/worktrees). git is run with FIXED argument lists through the injected `git(folder, args)` (team-git.mjs
// defaultTeamGit: no shell), and never with text from the goal or the plan: the only variable arguments are paths this
// module builds and the base SHA.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultTeamGit } from './team-git.mjs';

export const DISK_FILE_CAP = 50_000;
export const DISK_FACTOR = 1.5;
const RUN_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/** Where every team run's worktrees live: <homeDir>/.cache/scarloop-team. */
export function worktreeRoot(homeDir) {
  return path.join(String(homeDir), '.cache', 'scarloop-team');
}

/** A piece id as a folder-name part: [A-Za-z0-9_-] only, at most 40 characters. */
export const dirPartOf = (id) => String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'piece';

// git's own words: stderr, else stdout (`||`, so an empty stderr still falls back)
const errText = (r) => plain(String((r?.stderr || r?.stdout) ?? '').trim()).slice(0, 300);

/**
 * Creates one detached worktree per piece at baseSha. Returns {dirOf(pieceId), add(pieceId) -> dir, drop(pieceId), dispose()
 * -> {notes}, notes, runDir}. `add` makes another (a retry's fresh worktree; the old one is dropped first by the caller);
 * `drop` removes one at once. dispose() is idempotent, never throws, and records every failed step in `notes`:
 * `git worktree remove --force` per live worktree, rm -rf of its folder, rm -rf of the run folder, then ONE prune.
 * A failure while creating disposes what was made and throws a plain error.
 */
export function createWorktrees({ repoTop, runId, pieceIds, baseSha, homeDir, git = defaultTeamGit }) {
  if (!RUN_ID_RE.test(String(runId ?? ''))) throw new Error('team mode: a bad run id for the worktrees');
  if (!SHA_RE.test(String(baseSha ?? ''))) throw new Error('team mode: a bad base commit for the worktrees');
  if (typeof homeDir !== 'string' || homeDir === '') throw new Error('team mode: no home folder for the worktrees');
  const runDir = path.join(worktreeRoot(homeDir), String(runId));
  const notes = [];
  const dirs = new Map();
  const live = new Set();
  let n = 0;
  let disposed = false;

  const removeOne = (abs) => {
    try {
      const r = git(repoTop, ['worktree', 'remove', '--force', abs]);
      if (!r || r.status !== 0) notes.push(`git worktree remove failed for ${plain(abs)}${errText(r) ? ': ' + errText(r) : ''}`);
    } catch (err) { notes.push('git worktree remove broke: ' + plain(err?.message ?? err).slice(0, 200)); }
    try { rmSync(abs, { recursive: true, force: true }); } catch (err) { notes.push('could not remove ' + plain(abs) + ': ' + plain(err?.code ?? err?.message)); }
    live.delete(abs);
  };
  const add = (pieceId) => {
    if (disposed) throw new Error('team mode: the worktrees were already removed');
    n += 1;
    const abs = path.join(runDir, `${n}-${dirPartOf(pieceId)}`);
    mkdirSync(runDir, { recursive: true });
    const r = git(repoTop, ['worktree', 'add', '--detach', abs, String(baseSha)]);
    if (!r || r.status !== 0) {
      try { rmSync(abs, { recursive: true, force: true }); } catch { /* the dispose below tries again */ }
      if (r && r.status === 127) throw new Error('git is not installed or not on your PATH; team mode needs git');
      throw new Error('git could not make a worktree for ' + plain(pieceId).slice(0, 60) + (errText(r) ? ': ' + errText(r) : ''));
    }
    dirs.set(pieceId, abs);
    live.add(abs);
    return abs;
  };
  const drop = (pieceId) => {
    const abs = dirs.get(pieceId);
    if (abs !== undefined && live.has(abs)) removeOne(abs);
    dirs.delete(pieceId);
  };
  const dispose = () => {
    if (disposed) return { notes };
    disposed = true;
    for (const abs of [...live]) removeOne(abs);
    try { rmSync(runDir, { recursive: true, force: true }); } catch (err) { notes.push('could not remove ' + plain(runDir) + ': ' + plain(err?.code ?? err?.message)); }
    try {
      const r = git(repoTop, ['worktree', 'prune']);
      if (!r || r.status !== 0) notes.push('git worktree prune failed' + (errText(r) ? ': ' + errText(r) : ''));
    } catch (err) { notes.push('git worktree prune broke: ' + plain(err?.message ?? err).slice(0, 200)); }
    return { notes };
  };

  try {
    for (const id of Array.isArray(pieceIds) ? pieceIds : []) add(id);
  } catch (err) {
    dispose();
    throw err;
  }
  return { dirOf: (id) => dirs.get(id) ?? null, add, drop, dispose, notes, runDir };
}

/**
 * Is there room for `count` worktrees? The sizes of the `git ls-files` files (the first 50 000; the rest count as their
 * average), times count, times 1.5, must be less than the free space of homeDir. Returns {ok, need, free, reason}.
 */
export function diskOk({ repoTop, count, homeDir, git = defaultTeamGit, statfs = statfsSync, lstat = lstatSync }) {
  const r = git(repoTop, ['ls-files', '-z']);
  if (!r || r.status !== 0) return { ok: false, need: null, free: null, reason: 'git ls-files failed, so the disk space a worktree needs is unknown' };
  const names = String(r.stdout ?? '').split('\u0000').filter(Boolean);
  let sum = 0;
  let seen = 0;
  for (const name of names) {
    if (seen >= DISK_FILE_CAP) break;
    try { sum += Number(lstat(path.join(repoTop, name)).size) || 0; } catch { /* a deleted tracked file costs nothing */ }
    seen += 1;
  }
  const estimate = names.length > seen && seen > 0 ? sum + (sum / seen) * (names.length - seen) : sum;
  const need = estimate * Math.max(1, Number(count) || 1) * DISK_FACTOR;
  let free;
  try {
    const s = statfs(homeDir);
    free = Number(s.bavail) * Number(s.bsize);
  } catch (err) {
    return { ok: false, need, free: null, reason: 'the free disk space of the home folder is unknown (' + plain(err?.code ?? err?.message) + ')' };
  }
  if (!Number.isFinite(free) || !(need < free)) {
    const mb = (x) => Math.ceil(x / (1024 * 1024));
    return { ok: false, need, free, reason: `not enough free disk for ${count} worktrees (about ${mb(need)} MB needed, ${mb(free)} MB free)` };
  }
  return { ok: true, need, free, reason: null };
}

/** True when `git status --porcelain -uall` lists nothing (ignored files do not count). */
export function cleanTree(repoTop, git = defaultTeamGit) {
  const r = git(repoTop, ['status', '--porcelain', '-uall']);
  return Boolean(r) && r.status === 0 && String(r.stdout ?? '').trim() === '';
}

function insideOf(root, abs) {
  const rel = path.relative(root, abs);
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

/**
 * Copies each file's bytes from the main run folder `from` into the worktree run folder `to` (parents made). Only regular
 * files: a link is refused (thrown), on either side; a path outside either folder is refused (thrown). A file that is no
 * longer in the main folder is skipped and listed. Returns {copied: [{path, sha256}], missing: [path]}.
 */
export function copyPredecessors({ from, to, files }) {
  const fromReal = realpathSync(from);
  const toReal = realpathSync(to);
  const copied = [];
  const missing = [];
  for (const rel of Array.isArray(files) ? files : []) {
    const p = String(rel ?? '');
    if (p === '' || path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) throw new Error('team mode: refused to copy ' + plain(p).slice(0, 200) + ' (not a path inside the folder)');
    const src = path.resolve(fromReal, p);
    const dst = path.resolve(toReal, p);
    if (!insideOf(fromReal, src) || !insideOf(toReal, dst)) throw new Error('team mode: refused to copy ' + plain(p).slice(0, 200) + ' (outside the folder)');
    let st;
    try { st = lstatSync(src); } catch (err) { if (err && err.code === 'ENOENT') { missing.push(p); continue; } throw err; }
    if (st.isSymbolicLink()) throw new Error('team mode: refused to copy ' + plain(p).slice(0, 200) + ' (a link)');
    if (!st.isFile()) throw new Error('team mode: refused to copy ' + plain(p).slice(0, 200) + ' (not a regular file)');
    // the source's real parent must still be inside the main folder (a linked parent folder is refused)
    if (!insideOf(fromReal, path.join(realpathSync(path.dirname(src)), path.basename(src)))) throw new Error('team mode: refused to copy ' + plain(p).slice(0, 200) + ' (through a link)');
    mkdirSync(path.dirname(dst), { recursive: true });
    if (!insideOf(toReal, path.join(realpathSync(path.dirname(dst)), path.basename(dst)))) throw new Error('team mode: refused to copy ' + plain(p).slice(0, 200) + ' (through a link in the worktree)');
    let dstSt = null;
    try { dstSt = lstatSync(dst); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    if (dstSt && !dstSt.isFile()) throw new Error('team mode: refused to copy over ' + plain(p).slice(0, 200) + ' (not a regular file in the worktree)');
    const buf = readFileSync(src);
    writeFileSync(dst, buf);
    copied.push({ path: p, sha256: createHash('sha256').update(buf).digest('hex') });
  }
  return { copied, missing };
}
