// 2.2: the memory index, <notes>/.index.json. Written by code only (the save path), 0600 in a 0700 folder, atomically,
// at most 100 entries. Dates are the caller's YYYY-MM-DD strings and are only ever compared as strings (never new
// Date(str)).
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const MAX_INDEX = 100;
export const MAX_TOPICS_CHARS = 1200;
export const INDEX_FILE = '.index.json';
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const strs = (a) => (Array.isArray(a) ? a.filter((w) => typeof w === 'string') : []);

/** One entry as stored: unknown keys dropped, a bad name refused (null). */
function clean(e) {
  if (!e || typeof e !== 'object' || typeof e.name !== 'string' || !NAME.test(e.name)) return null;
  return { name: e.name, about: strs(e.about), needed_for: strs(e.needed_for), kind: e.kind,
    saved: typeof e.saved === 'string' ? e.saved : null, digest: typeof e.digest === 'string' ? e.digest : null,
    lastUsed: typeof e.lastUsed === 'string' ? e.lastUsed : null,
    usedCount: Number.isInteger(e.usedCount) && e.usedCount >= 0 ? e.usedCount : 0 };
}

export function indexStore(notesDir) {
  const path = join(notesDir, INDEX_FILE);
  return {
    path,
    /** The entries, or [] when the file is missing or unreadable; at most MAX_INDEX. */
    load() {
      let raw;
      try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return []; }
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
      return list.map(clean).filter(Boolean).slice(0, MAX_INDEX);
    },
    /** Replaces the index. More than MAX_INDEX entries is refused (nothing is dropped silently). */
    save(entries) {
      if (!Array.isArray(entries)) throw new TypeError('entries must be a list');
      if (entries.length > MAX_INDEX) throw new RangeError(`the memory index holds at most ${MAX_INDEX} entries`);
      const rows = entries.map(clean);
      if (rows.some((r) => !r)) throw new TypeError('an entry has no valid name');
      mkdirSync(notesDir, { recursive: true, mode: 0o700 });
      chmodSync(notesDir, 0o700);
      const tmp = join(notesDir, `${INDEX_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
      try {
        writeFileSync(tmp, JSON.stringify({ v: 1, entries: rows }, null, 1) + '\n', { mode: 0o600, flag: 'wx' });
        chmodSync(tmp, 0o600);
        renameSync(tmp, path);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      return rows;
    },
  };
}

/**
 * Each entry checked against its file: missing -> dropped (by name); a sha256 that differs from the digest ->
 * { ...entry, edited: true } (never auto-used); a match -> indexed. untagged = .txt notes with no entry.
 * Read only: the index file is not rewritten here.
 */
export function state(notesDir) {
  const entries = indexStore(notesDir).load();
  const indexed = [];
  const edited = [];
  const dropped = [];
  for (const e of entries) {
    let bytes;
    try { bytes = readFileSync(join(notesDir, e.name + '.txt')); } catch { dropped.push(e.name); continue; }
    if (sha(bytes) === e.digest) indexed.push(e); else edited.push({ ...e, edited: true });
  }
  const known = new Set(entries.map((e) => e.name));
  let files = [];
  try { files = readdirSync(notesDir); } catch { files = []; }
  const untagged = files.filter((f) => f.endsWith('.txt') && NAME.test(f.slice(0, -4)) && !known.has(f.slice(0, -4))).length;
  return { entries: [...indexed, ...edited], indexed, edited, dropped, untagged };
}

const desc = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
/**
 * The `Topics:` words: about AND needed_for words of the usable (indexed, not edited) entries, unique, most recently
 * used first (lastUsed, then saved), ', '-joined, cut at a word to at most 1,200 chars.
 */
export function topicsLine(entries) {
  const usable = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.edited && !e.dropped)
    .map((e, i) => ({ e, i }))
    .sort((x, y) => desc(x.e.lastUsed ?? '', y.e.lastUsed ?? '') || desc(x.e.saved ?? '', y.e.saved ?? '') || x.i - y.i);
  const seen = new Set();
  let line = '';
  for (const { e } of usable) {
    for (const w of [...strs(e.about), ...strs(e.needed_for)]) {
      if (seen.has(w)) continue;
      seen.add(w);
      const next = line ? line + ', ' + w : w;
      if (next.length > MAX_TOPICS_CHARS) return line;
      line = next;
    }
  }
  return line;
}
