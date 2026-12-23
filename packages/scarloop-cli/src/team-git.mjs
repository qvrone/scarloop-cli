// What one team piece changed in the main folder, computed by the host. A snapshot is HEAD + the `git status
// --porcelain -uall` lines + the sha256 of every path those lines name; two snapshots are compared path by path.
// Ignored folders (node_modules, ...) are not in the status, so they are not checked (the team output says so). Host
// side only: git is run with fixed argument lists, never through a shell, never with text from the goal or a plan.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

const STATUS_ARGS = Object.freeze(['status', '--porcelain=v1', '-z', '-uall']);
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/** git in the folder with a fixed argument list: {status, stdout, stderr}. status is 127 when git cannot be started. */
export function defaultTeamGit(folder, args) {
  const r = spawnSync('git', [...args], { cwd: folder, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024 });
  if (r.error && r.error.code === 'ENOENT') return { status: 127, stdout: '', stderr: 'git is not installed or not on your PATH' };
  return {
    status: typeof r.status === 'number' ? r.status : 1,
    stdout: typeof r.stdout === 'string' ? r.stdout : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : (r.error ? String(r.error.message ?? r.error) : ''),
  };
}

/** The bytes a snapshot hashes for one path: a link is its target text, a missing path is null. */
export function defaultReadFile(abs) {
  let st;
  try { st = lstatSync(abs); } catch (err) { if (err && err.code === 'ENOENT') return null; return Buffer.from('unreadable:' + String(err?.code ?? 'error')); }
  if (st.isSymbolicLink()) return Buffer.from('link:' + readlinkSync(abs));
  if (st.isDirectory()) return Buffer.from('folder');
  try { return readFileSync(abs); } catch (err) { return Buffer.from('unreadable:' + String(err?.code ?? 'error')); }
}

export function defaultHash(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function gitLine(git, folder, args, failText) {
  const r = git(folder, args);
  if (!r || r.status !== 0) {
    if (r && r.status === 127) throw new Error('git is not installed or not on your PATH; team mode needs git');
    throw new Error(failText);
  }
  return String(r.stdout ?? '');
}

/** The `-z` porcelain v1 output to [code, path] entries; a rename or copy gives both of its paths. */
export function parsePorcelainZ(out) {
  const parts = String(out ?? '').split('\u0000');
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const e = parts[i];
    if (!e || e.length < 4) continue;
    const code = e.slice(0, 2);
    entries.push([code, e.slice(3)]);
    if (/[RC]/.test(code)) {
      const from = parts[i + 1];
      i += 1;
      if (from) entries.push([code, from]);
    }
  }
  return entries;
}

/**
 * One snapshot of the folder's repository: {head, status: [porcelain lines], files: Map(path -> sha256 | null when absent),
 * codes: Map(path -> status code), top, prefix}. Paths are relative to the repository top; prefix is the folder's place in it
 * ('' at the top, else 'sub/'). Throws a plain error when the folder is not in a git work tree or the repo has no commit.
 */
export function gitSnapshot(folder, { git = defaultTeamGit, readFile = defaultReadFile, hash = defaultHash } = {}) {
  const inside = gitLine(git, folder, ['rev-parse', '--is-inside-work-tree'], 'team mode needs the folder to be inside a git repository (git init, then commit once)');
  if (inside.trim() !== 'true') throw new Error('team mode needs the folder to be inside a git work tree');
  const head = gitLine(git, folder, ['rev-parse', '--verify', '-q', 'HEAD'], 'team mode needs a git repository with at least one commit (commit once, then try again)').trim();
  if (!head) throw new Error('team mode needs a git repository with at least one commit (commit once, then try again)');
  const top = gitLine(git, folder, ['rev-parse', '--show-toplevel'], 'git did not name the top of the repository').trim();
  const prefix = gitLine(git, folder, ['rev-parse', '--show-prefix'], 'git did not name the folder inside the repository').trim();
  const out = gitLine(git, folder, STATUS_ARGS, 'git status failed in ' + plain(folder).slice(0, 200));
  const codes = new Map();
  for (const [code, p] of parsePorcelainZ(out)) {
    const had = codes.get(p);
    codes.set(p, had === undefined ? code : had + '|' + code);
  }
  const files = new Map();
  for (const p of codes.keys()) {
    const buf = readFile(path.join(top, p));
    files.set(p, buf === null || buf === undefined ? null : hash(buf));
  }
  const status = [...codes.entries()].map(([p, c]) => c + ' ' + p).sort();
  return { head, status, files, codes, top, prefix };
}

/**
 * What changed between two snapshots of the same folder: {headMoved, changed: [folder-relative paths, sorted],
 * outside: [repository paths outside the folder, sorted]}. A path is changed when only one status lists it, its status
 * code differs, or its sha256 differs. Every `outside` path is a stray.
 */
export function snapshotDiff(before, after) {
  const headMoved = (before?.head ?? null) !== (after?.head ?? null);
  const bc = before?.codes instanceof Map ? before.codes : new Map();
  const ac = after?.codes instanceof Map ? after.codes : new Map();
  const bf = before?.files instanceof Map ? before.files : new Map();
  const af = after?.files instanceof Map ? after.files : new Map();
  const all = new Set([...bc.keys(), ...ac.keys()]);
  const raw = [];
  for (const p of all) {
    if (!bc.has(p) || !ac.has(p) || bc.get(p) !== ac.get(p) || bf.get(p) !== af.get(p)) raw.push(p);
  }
  const prefix = typeof after?.prefix === 'string' ? after.prefix : (typeof before?.prefix === 'string' ? before.prefix : '');
  const changed = [];
  const outside = [];
  for (const p of raw) {
    if (prefix === '') changed.push(p);
    else if (p.startsWith(prefix) && p.length > prefix.length) changed.push(p.slice(prefix.length));
    else outside.push(p);
  }
  return { headMoved, changed: changed.sort(), outside: outside.sort() };
}

function normEntry(w) {
  let t = String(w ?? '').trim().replace(/\/+$/, '');
  if (t === '' || t === '.' || t === './') return '.';
  t = path.posix.normalize(t).replace(/\/+$/, '');
  if (t.startsWith('./')) t = t.slice(2);
  return t === '' ? '.' : t.toLowerCase();
}

/** True when the folder-relative path is one of the piece's writes, or under one of them; '.' holds everything. Case-folded. */
export function insideWrites(p, writes) {
  const file = path.posix.normalize(String(p ?? '')).replace(/^\.\//, '').toLowerCase();
  for (const w of Array.isArray(writes) ? writes : []) {
    const e = normEntry(w);
    if (e === '.') return true;
    if (file === e || file.startsWith(e + '/')) return true;
  }
  return false;
}
