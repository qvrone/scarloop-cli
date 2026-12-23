// `scarloop steps` runner: what CODE observes about a run, never what the AI says about it.
//
//   the folder:  a bounded walk that fingerprints every file, taken after each step line of the run, so "which files changed" is a
//                comparison of two fingerprints and does not depend on which tool wrote them (a patch, an edit, a command).
//   the run:     the harness's own step lines (tool, state, a short label: a path or the command line) and, in the final result, the
//                signed lines' exit codes, which the harness only reports when the read-back digest is exactly the proof of that exit
//                code and output (harness.mjs commandSeen). A command with no such proof has no exit code here, and a missing exit
//                code is never read as success.
// All pure functions of their arguments, except the folder reads.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', 'coverage', '.pytest_cache', '.cache', '.turbo']);
const SKIP_FILES = new Set(['.DS_Store']);
const MAX_ENTRIES = 4000;
const MAX_DEPTH = 8;
const HASH_BELOW = 256 * 1024;
/** §8.3/§9.5: a `.sql` file (a migration) is hashed whatever its size, up to this. */
const HASH_SQL_BELOW = 8 * 1024 * 1024;
export const MAX_TEXT = 200_000;

/** The 64 hex of a `sha256:` signature, or null (an unhashed `<size>:<mtime>` signature, a missing file). */
export function shaOfSig(sig) {
  const m = typeof sig === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(sig) : null;
  return m ? m[1] : null;
}

/** path (relative, `/`) -> a fingerprint. Small files (and `.sql` files up to 8 MB) by content as `sha256:<hex>`; big ones by size and modified time. */
export function snapshotFolder(folder) {
  const out = new Map();
  let seen = 0;
  const walk = (dir, depth) => {
    let names;
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      if (seen >= MAX_ENTRIES) return;
      seen += 1;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth < MAX_DEPTH && !SKIP_DIRS.has(name)) walk(p, depth + 1); continue; }
      if (!st.isFile() || SKIP_FILES.has(name)) continue;
      let sig = `${st.size}:${Math.round(st.mtimeMs)}`;
      if (st.size <= HASH_BELOW || (name.toLowerCase().endsWith('.sql') && st.size <= HASH_SQL_BELOW)) {
        try { const fd = openSync(p, 'r'); const buf = Buffer.alloc(st.size); readSync(fd, buf, 0, st.size, 0); closeSync(fd); sig = 'sha256:' + createHash('sha256').update(buf).digest('hex'); } catch { /* keep size:mtime */ }
      }
      out.set(relative(folder, p).split('\\').join('/'), sig);
    }
  };
  walk(folder, 0);
  return out;
}

/** Paths that were added, changed or removed between two snapshots, sorted. */
export function diffSnapshots(a, b) {
  const out = [];
  for (const [p, sig] of b) if (a.get(p) !== sig) out.push(p);
  for (const p of a.keys()) if (!b.has(p)) out.push(p);
  return out.sort();
}

/** The first MAX_TEXT characters of a file in the folder (for the secret scan), or null when it is not a readable file inside the folder. */
export function readTextBounded(folder, rel) {
  const full = resolve(folder, rel);
  const r = relative(folder, full);
  if (r.startsWith('..') || isAbsolute(r)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile()) return null;
    const n = Math.min(st.size, MAX_TEXT);
    const fd = openSync(full, 'r'); const buf = Buffer.alloc(n); readSync(fd, buf, 0, n, 0); closeSync(fd);
    return buf.includes(0) ? null : buf.toString('utf8');
  } catch { return null; }
}

/**
 * What git says about changed paths: which it IGNORES (a tool or runtime artefact: npm's logs, a cache, build output) and which it TRACKS
 * (never an artefact, whatever its folder is called). Both from the folder's own repository, read only, with no user or system git config.
 * Not a repository, no git, a slow or failing git: both sets are empty and the reasoner's small fixed list (ARTEFACT_DIRS) decides alone.
 */
export function gitFacts(folder, paths) {
  const out = { ignored: new Set(), tracked: new Set() };
  const list = [...new Set(paths)].filter((p) => typeof p === 'string' && p !== '' && !p.includes('\0')).slice(0, 500);
  if (!list.length) return out;
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const git = (args, input) => {
    try {
      const r = spawnSync('git', ['-C', folder, ...args], { input, env, encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
      return r.error || r.signal ? null : r;
    } catch { return null; }
  };
  const ig = git(['check-ignore', '--stdin', '-z'], list.join('\0') + '\0');
  if (ig && (ig.status === 0 || ig.status === 1)) for (const p of ig.stdout.split('\0')) if (p) out.ignored.add(p);
  const tr = git(['ls-files', '-z', '--', ...list.map((p) => ':(literal)' + p)]);
  if (tr && tr.status === 0) for (const p of tr.stdout.split('\0')) if (p) out.tracked.add(p);
  return out;
}

/** A path a step line names, as a project-relative path with `/`, or null when it points outside the folder. */
export function relPath(folder, label) {
  if (typeof label !== 'string' || !label.trim()) return null;
  const full = isAbsolute(label) ? label : resolve(folder, label);
  const r = relative(folder, full);
  return r === '' || r.startsWith('..') || isAbsolute(r) ? null : r.split('\\').join('/');
}

/**
 * The run's observed events, in order, for the check world. `seen`: the harness's step lines (not PENDING) each with the paths the folder
 * showed changing at that line (`changed`); `calls`: the final result's toolCalls (the same lines, with the proven exit code of a command);
 * `tail`: paths that changed after the last line. `steps` is the reasoner bundle (it classifies paths and recognises the test command).
 * Returns { events, aligned }: when the two lists do not line up, no exit code is trusted (every command has exit null).
 */
export function observedEvents({ seen, calls, tail = [], tailShas = {}, folder, steps, cfg, facts = gitFacts }) {
  const aligned = Array.isArray(calls) && calls.length === seen.length && calls.every((c, i) => c.tool === seen[i].tool);
  const events = [];
  // A path git ignores is an artefact, not source (a step whose only change is npm's own log changed no source); a path git tracks never is.
  const git = facts(folder, [...seen.flatMap((e) => e.changed ?? []), ...tail]);
  // §8.3/§9.5: each change carries the file's sha256 before and after (null when unknown: a missing or unhashed file).
  const hex = (h) => (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) ? h : null);
  const change = (path, own, shas) => events.push({ kind: 'change', path, role: steps.classifyPath(path, { ignored: git.ignored.has(path), tracked: git.tracked.has(path) }), ...(own ? { own: -1 } : {}),
    sha256Before: hex(Array.isArray(shas) ? shas[0] : null), sha256After: hex(Array.isArray(shas) ? shas[1] : null) });
  seen.forEach((e, i) => {
    if (e.tool === 'shell.run' || e.tool === 'db.scratch_test') {
      const line = String(e.label ?? '');
      const proven = aligned && calls[i].state === 'VERIFIED';
      // db.scratch_test's own verdict, only from a proven call (harness.mjs commandSeen). could_not_run (a migration
      // that did not apply, a harness error) is NEVER red: its exit code is dropped, so no check reads it as a failing
      // test.
      const scratch = e.tool === 'db.scratch_test' && proven && ['passed', 'failed', 'could_not_run'].includes(calls[i].scratch) ? calls[i].scratch : null;
      const code = proven && Number.isInteger(calls[i].exitCode) && scratch !== 'could_not_run' ? calls[i].exitCode : null;
      const repo = steps.isRepoTestRun(line, cfg);
      // The last lines the command printed: only from a call whose read-back proved them (the harness leaves `tail` off otherwise).
      const out = aligned && (code !== null || scratch !== null) && typeof calls[i].tail === 'string'
        ? steps.commandTail(calls[i].tail + (typeof calls[i].summary === 'string' && calls[i].summary ? '\n' + calls[i].summary : '')) : '';
      // A scratch test run is a test run by construction (it exists only to run the project's test command against the database).
      const test = e.tool === 'db.scratch_test' || repo || steps.looksLikeTestRun(line);
      events.push({ kind: 'command', line, exit: code, test, repo, ...(out ? { tail: out } : {}), ...(scratch ? { scratch } : {}) });
      for (const p of e.changed ?? []) change(p, true, e.shas?.[p]);
      return;
    }
    for (const p of e.changed ?? []) change(p, false, e.shas?.[p]);
    // An allowed Claude Read in assigned mode (asked at the gate, path inside the job folder) is read evidence; steps
    // mode never asks reads, so it has none
    if ((e.tool === 'file.read' || e.tool === 'acp.read') && e.state !== 'DENIED') { const p = relPath(folder, e.label); if (p) events.push({ kind: 'read', path: p }); }
  });
  for (const p of tail) change(p, false, tailShas?.[p]);
  return { events, aligned };
}
