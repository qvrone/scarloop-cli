// Checkpoints a person can restore, in the CLI.
//
// Every file.write / file.edit the agent makes in a project goes through `write` here: the file's bytes as they are
// now and the bytes about to be written are stored first (a shadow history OUTSIDE the project and its git, under
// ~/.scarloop/checkpoints/<project key>/), then the file is replaced atomically. `/checkpoints` lists the history and
// `/restore N` puts every file a checkpoint at or after N touched back to the bytes it had just before N. A restore is
// itself a checkpoint, so `/restore <that number>` undoes it.
//
// Layout of one project's history:
//   project.txt   the project's real path (for people; the folder name is a hash of it)
//   objects/<sha256>   every content once, written atomically, checked against its name on every read
//   log.jsonl     one line per checkpoint: { seq, kind, at, restoredTo?, run?, tool?, files: [{ path, before, after }] }
//   pending.json  temp files being renamed into the project; a crash between write and rename leaves one, and the next
//                 open of the store removes it, so no half-written file survives in the project
//   lock/         one writer at a time (the harness and the REPL are separate processes)
//
// The rule for "restore to N" is the same as the backend's (libs/agent-runtime/src/coding-worker/checkpoint-history.ts).
// The CLI reads each file's current bytes from disk instead of trusting the log, so a checkpoint whose write never
// happened (a crash after the log line) changes nothing: its `before` is what the file really held then.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { controlRoots, insideTop, isControlAt, projectTop } from './project-root.mjs';

export const TMP_SUFFIX = '.scarloop-tmp';
/** A lock older than this was left by a process that died; it is taken over. */
const STALE_LOCK_MS = 30_000;
/** The most checkpoints `/checkpoints` shows (newest last). */
export const LIST_LIMIT = 50;

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SHA = /^[0-9a-f]{64}$/;

export class CheckpointError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = 'CheckpointError'; }
}

/** The shadow folder of one project: outside the project, keyed by the project's real path. */
export function checkpointDir(scarloopHome, projectRoot) {
  const real = realpathSync(projectRoot);
  return { real, dir: join(scarloopHome, 'checkpoints', sha(real).slice(0, 32)) };
}

function fsyncFile(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Write bytes to `path` through a temp file in the same folder, fsynced, then one rename. Never a half file at `path`. */
function atomicWrite(path, bytes, journal, hooks) {
  const tmp = join(dirname(path), '.' + basename(path) + '.' + randomBytes(6).toString('hex') + TMP_SUFFIX);
  journal?.add(tmp);
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    hooks?.beforeRename?.(tmp, path);
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* not there */ }
    throw error;
  } finally {
    journal?.remove(tmp);
  }
}

export function checkpointStore(scarloopHome, projectRoot, hooks = {}) {
  const { real: root, dir } = checkpointDir(scarloopHome, projectRoot);
  const objects = join(dir, 'objects');
  const log = join(dir, 'log.jsonl');
  const pendingFile = join(dir, 'pending.json');
  const lockDir = join(dir, 'lock');

  const ensure = () => {
    mkdirSync(objects, { recursive: true, mode: 0o700 });
    if (!existsSync(join(dir, 'project.txt'))) writeFileSync(join(dir, 'project.txt'), root + '\n', { mode: 0o600 });
  };
  // An unreadable or malformed list counts as empty, and only string entries are kept: a damaged pending.json must
  // never stop every write and restore of the project.
  const readPending = () => {
    let list;
    try { list = JSON.parse(readFileSync(pendingFile, 'utf8')); } catch { return []; }
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  };
  const savePending = (list) => atomicWrite(pendingFile, Buffer.from(JSON.stringify(list)), null, null);
  const journal = {
    add: (tmp) => savePending([...readPending(), tmp]),
    remove: (tmp) => savePending(readPending().filter((p) => p !== tmp)),
  };
  /** Removes temp files a crashed write left in the project. Only names this store made, only inside the project. */
  const sweep = () => {
    const left = readPending();
    if (!left.length) return;
    for (const tmp of left) {
      if (typeof tmp !== 'string' || !isAbsolute(tmp) || !tmp.endsWith(TMP_SUFFIX)) continue;
      if (!insideTop(projectTop(root), tmp)) continue;
      try { unlinkSync(tmp); } catch { /* already gone */ }
    }
    savePending([]);
  };

  /** A lock whose process is gone (killed mid-write), or that is older than STALE_LOCK_MS, is stale. */
  const stale = () => {
    let pid = NaN;
    try { pid = Number(readFileSync(join(lockDir, 'pid'), 'utf8')); } catch { /* not written yet, or gone */ }
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
    }
    return Date.now() - statSync(lockDir).mtimeMs > STALE_LOCK_MS;
  };
  const lock = () => {
    ensure();
    for (let i = 0; ; i += 1) {
      try { mkdirSync(lockDir, { mode: 0o700 }); writeFileSync(join(lockDir, 'pid'), String(process.pid), { mode: 0o600 }); return; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try { if (stale()) { rmSync(lockDir, { recursive: true, force: true }); continue; } } catch { continue; }
        if (i > 200) throw new CheckpointError('LOCKED', 'the checkpoint history is busy (another scarloop is writing); try again');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  };
  const unlock = () => { try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* best effort */ } };
  const locked = (work) => {
    lock();
    try { sweep(); return work(); } finally { unlock(); }
  };

  const putObject = (bytes) => {
    if (bytes === null) return null;
    const name = sha(bytes);
    const path = join(objects, name);
    if (!existsSync(path)) atomicWrite(path, bytes, null, null);
    return name;
  };
  const getObject = (name) => {
    if (name === null) return null;
    if (!SHA.test(name)) throw new CheckpointError('CORRUPT', 'the checkpoint history names an invalid content');
    let bytes;
    try { bytes = readFileSync(join(objects, name)); } catch { throw new CheckpointError('CORRUPT', `a saved content (${name.slice(0, 8)}) is missing; nothing was restored`); }
    if (sha(bytes) !== name) throw new CheckpointError('CORRUPT', `a saved content (${name.slice(0, 8)}) does not match its hash; nothing was restored`);
    return bytes;
  };
  const entries = () => {
    let text = '';
    try { text = readFileSync(log, 'utf8'); } catch { return []; }
    // A line cut short by a crash is not a checkpoint (it never finished being recorded).
    return text.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  };
  const append = (entry) => {
    const fd = openSync(log, 'a', 0o600);
    try { writeSync(fd, JSON.stringify(entry) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  };
  const nextSeq = (all) => (all.length ? all[all.length - 1].seq + 1 : 1);
  // The project is the git toplevel of the folder this store is keyed by, so a file above the opened folder but inside
  // the repository is checkpointed and restored like any other; Scarloop's own control folders never are.
  const absOf = (rel) => {
    const top = projectTop(root);
    const abs = resolve(root, rel);
    if (abs === top || !insideTop(top, abs) || isControlAt(controlRoots(root), abs)) throw new CheckpointError('OUTSIDE', `${rel} is not inside the project`);
    return abs;
  };
  const current = (abs) => { try { return readFileSync(abs); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

  return {
    dir, root,
    /**
     * The checkpointed write: record the file's current bytes and the new bytes, then replace the file atomically and
     * read it back. `rel` is project-relative (already checked by the caller's boundary).
     */
    write(rel, content, meta = {}) {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const abs = absOf(rel);
      const seq = locked(() => {
        const before = current(abs);
        let recorded = null;
        if (!before || !before.equals(bytes)) {
          const entry = { seq: nextSeq(entries()), kind: 'edit', at: new Date().toISOString(), ...(meta.run ? { run: String(meta.run) } : {}), ...(meta.tool ? { tool: String(meta.tool) } : {}),
            files: [{ path: rel.split(sep).join('/'), before: putObject(before), after: putObject(bytes) }] };
          append(entry);
          recorded = entry.seq;
        }
        mkdirSync(dirname(abs), { recursive: true });
        atomicWrite(abs, bytes, journal, hooks);
        return recorded;
      });
      const expectedDigest = sha(bytes);
      let readbackDigest = null;
      try { readbackDigest = sha(readFileSync(abs)); } catch { readbackDigest = null; }
      return { seq, expectedDigest, readbackDigest, match: readbackDigest === expectedDigest };
    },

    /** The newest `limit` checkpoints, oldest first. */
    list(limit = LIST_LIMIT) {
      const all = entries();
      return all.slice(Math.max(0, all.length - limit));
    },

    /**
     * Restore to step n. Every content is loaded and checked before any file is touched; the restore is logged as one
     * checkpoint (with each file's real current bytes as `before`), then each file is replaced atomically and read back.
     */
    restore(n, meta = {}) {
      return locked(() => {
        const all = entries();
        if (!Number.isInteger(n) || !all.some((entry) => entry.seq === n)) throw new CheckpointError('NO_SUCH_STEP', `there is no checkpoint ${n}`);
        const target = new Map();
        for (const entry of all) {
          if (entry.seq < n) continue;
          for (const file of entry.files) if (!target.has(file.path)) target.set(file.path, file.before);
        }
        const plan = [];
        for (const [path, to] of target) {
          const abs = absOf(path);
          const now = current(abs);
          const from = now === null ? null : sha(now);
          if (from !== to) plan.push({ path, abs, from, to, now, bytes: getObject(to) });
        }
        if (!plan.length) return { seq: null, files: [] };
        plan.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const entry = { seq: nextSeq(all), kind: 'restore', restoredTo: n, at: new Date().toISOString(), ...(meta.run ? { run: String(meta.run) } : {}),
          files: plan.map((step) => ({ path: step.path, before: putObject(step.now), after: step.to })) };
        append(entry);
        for (const step of plan) {
          if (step.bytes === null) { try { unlinkSync(step.abs); } catch (error) { if (error.code !== 'ENOENT') throw error; } continue; }
          mkdirSync(dirname(step.abs), { recursive: true });
          atomicWrite(step.abs, step.bytes, journal, hooks);
          if (sha(readFileSync(step.abs)) !== step.to) throw new CheckpointError('READBACK', `${step.path} did not read back as restored`);
        }
        return { seq: entry.seq, files: plan.map(({ path, from, to }) => ({ path, from, to })) };
      });
    },

    /** Removes temp files a crashed write left behind (also done before every write and restore; the REPL calls it on open). */
    recover() { if (existsSync(dir)) locked(() => undefined); },
  };
}

/** `/checkpoints` lines: number, what, files, when. */
export function checkpointLines(list) {
  if (!list.length) return ['no checkpoints yet: one is kept before every file the AI writes or edits in this project'];
  return list.map((entry) => {
    const what = entry.kind === 'restore' ? `restore to ${entry.restoredTo}` : 'edit';
    const files = entry.files.map((file) => file.path + (file.before === null ? ' (new)' : file.after === null ? ' (removed)' : '')).join(', ');
    return `${String(entry.seq).padStart(3)}  ${what.padEnd(14)} ${files}  ${String(entry.at ?? '').slice(0, 19).replace('T', ' ')}`;
  });
}
