// The four write primitives of the job files, and nothing else. Every file under <home>/data/jobs is written by one
// of:
//   L1 appendLine   append one JSON line to a journal; before it, the last byte is checked to be a newline (a torn tail is cut back to the last
//                   newline and a `repaired` line records how many bytes); then one `a` write and a datasync
//   L2 replaceFile  temp file in the same folder (`wx`), fsync it, rename over the target, fsync the folder
//   L3 createOnce   temp file (`wx`), fsync it, `link` to the final name (EEXIST: someone made it first, the caller reads the winner), fsync the folder
//   L4 makeFolder `mkdir` without recursive (EEXIST: already made), fsync the parent Each takes a REQUIRED point name;
// `hooks.at(point + ':before', info)` runs first and `hooks.at(point + ':after', info)` last. The shipped CLI never
// sets deps.jobHooks. fsync of files and folders is for power loss: SIGKILL cannot show it red.
import { closeSync, constants, existsSync, fdatasyncSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync, ftruncateSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export class JournalWriteError extends Error {
  constructor(message, cause) { super(message); this.name = 'JournalWriteError'; this.cause = cause; this.code = cause?.code ?? 'EIO'; }
}

export function fsyncPath(path) {
  let fd = null;
  try { fd = openSync(path, 'r'); fsyncSync(fd); } catch { /* a folder that cannot be fsynced: stated, not proven */ } finally { if (fd !== null) try { closeSync(fd); } catch { /* gone */ } }
}

function needPoint(point) {
  if (typeof point !== 'string' || !/^[a-z][\w.:-]*$/.test(point)) throw new Error('a write primitive needs a point name (doc M10)');
}

/** Replaces `file` with `data` crash-safely (L2). Synchronous; also used by the schedules store. */
export function replaceSync(file, data, mode = 0o600, tmpName = null) {
  const dir = dirname(file);
  const tmp = tmpName ?? join(dir, '.tmp-' + randomBytes(6).toString('hex'));
  let fd = null;
  try {
    fd = openSync(tmp, 'w', mode);
    writeSync(fd, data);
    fsyncSync(fd);
  } catch (error) {
    if (fd !== null) { try { closeSync(fd); } catch { /* gone */ } fd = null; }
    try { unlinkSync(tmp); } catch { /* not made */ }
    throw error;
  }
  closeSync(fd);
  try { renameSync(tmp, file); } catch (error) { try { unlinkSync(tmp); } catch { /* gone */ } throw error; }
  fsyncPath(dir);
}

export function createIo({ hooks = null } = {}) {
  const hook = async (point, suffix, info) => { if (hooks && typeof hooks.at === 'function') await hooks.at(point + ':' + suffix, info ?? {}); };
  // `dirty` journals: one failed append makes the next one re-check the tail (it always does: see appendLine).
  const tailOf = (file) => {
    let fd = null;
    try {
      fd = openSync(file, 'r+');
      const size = fstatSync(fd).size;
      if (size === 0) return { size, fd, ok: true };
      const b = Buffer.alloc(1);
      readSync(fd, b, 0, 1, size - 1);
      return { size, fd, ok: b[0] === 0x0a };
    } catch (error) { if (fd !== null) closeSync(fd); if (error.code === 'ENOENT') return { size: 0, fd: null, ok: true }; throw error; }
  };
  return {
    async appendLine(point, file, obj, info) {
      needPoint(point);
      await hook(point, 'before', info);
      try {
        let repaired = 0;
        const t = tailOf(file);
        if (t.fd !== null) {
          try {
            if (!t.ok) {
              // A torn tail: cut back to the last whole line (never rewrite what is before it).
              const all = readFileSync(file);
              const keep = all.lastIndexOf(0x0a) + 1;
              ftruncateSync(t.fd, keep);
              fsyncSync(t.fd);
              repaired = t.size - keep;
            }
          } finally { closeSync(t.fd); }
        }
        const fd = openSync(file, 'a', 0o600);
        try {
          if (repaired > 0) writeSync(fd, JSON.stringify({ k: 'repaired', bytes: repaired, t: obj.t ?? null, ran: obj.ran ?? 0 }) + '\n');
          writeSync(fd, JSON.stringify(obj) + '\n');
          fdatasyncSync(fd);
        } finally { closeSync(fd); }
      } catch (error) { throw new JournalWriteError('the journal could not be written (' + (error.code ?? error.message) + '): ' + file, error); }
      await hook(point, 'after', info);
    },
    async replaceFile(point, file, data, info, mode = 0o600) {
      needPoint(point);
      await hook(point, 'before', info);
      replaceSync(file, data, mode);
      await hook(point, 'after', info);
    },
    /** Returns {created: true} or {created: false, existing: Buffer} (the winner's bytes). */
    async createOnce(point, file, data, info, mode = 0o600) {
      needPoint(point);
      await hook(point, 'before', info);
      const dir = dirname(file);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, '.tmp-' + randomBytes(6).toString('hex'));
      let fd = null;
      let out;
      try {
        fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
        writeSync(fd, data);
        fsyncSync(fd);
        closeSync(fd); fd = null;
        try { linkSync(tmp, file); out = { created: true }; } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          out = { created: false, existing: readFileSync(file) };
        }
      } finally {
        if (fd !== null) { try { closeSync(fd); } catch { /* gone */ } }
        try { unlinkSync(tmp); } catch { /* gone */ }
      }
      fsyncPath(dir);
      await hook(point, 'after', info);
      return out;
    },
    /** Returns true when this call made the folder, false when it already existed. */
    async makeFolder(point, dir, info) {
      needPoint(point);
      await hook(point, 'before', info);
      const parent = dirname(dir);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      let made = true;
      try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; made = false; }
      if (made) fsyncPath(parent);
      await hook(point, 'after', info);
      return made;
    },
    hook,
  };
}

/** Reads a journal file into parsed lines; a line that does not parse is {garbage: text}. Missing file: []. */
export function readJournalFile(file) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const out = [];
  const parts = text.split('\n');
  for (let i = 0; i < parts.length; i += 1) {
    const l = parts[i];
    if (l === '') continue;
    try { const o = JSON.parse(l); out.push(o && typeof o === 'object' ? o : { garbage: l }); } catch { out.push({ garbage: l }); }
  }
  return out;
}
export { statSync };
