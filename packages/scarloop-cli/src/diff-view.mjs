// What a file.write or file.edit changed, as +/- lines for the person's own screen. The harness keeps the file as it
// was when the step starts (PENDING) and compares it with the file on disk when the step is confirmed (VERIFIED:
// written and read back). Only the live view gets it: never the model, never the audit. Secret files (the coding
// tools' protected list) and files over the tools' size cap are never read for this.
import { realpathSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const FILE_TOOLS = new Set(['file.write', 'file.edit']);
const MAX_BYTES = 512 * 1024;
const SECRET = /(^|\/)(\.git(\/|$)|\.env[^/]*$|\.scarloop(\/|$)|[^/]*\.(pem|key|p12|pfx)$|id_(rsa|ed25519|ecdsa)[^/]*$)/i;

/**
 * The changed lines between two texts: the common first and last lines are kept out, what is left in the middle is
 * removed (-) and added (+). That is exactly what one edit looks like; for a rewrite it is the whole middle.
 * Rows carry the line number in the new file (for + and for the first - row). At most `max` rows; `more` counts the rest.
 */
export function lineDiff(before, after, max = 14) {
  // An empty file has no lines (''.split gives one empty line, which was never there).
  const a = before === null || before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  if (a.length && before.endsWith('\n')) a.pop();
  if (b.length && after.endsWith('\n')) b.pop();
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  const rows = [
    ...removed.map((text, i) => ({ kind: '-', n: head + 1 + i, text })),
    ...added.map((text, i) => ({ kind: '+', n: head + 1 + i, text })),
  ];
  return { created: before === null, added: added.length, removed: removed.length, rows: rows.slice(0, max), more: Math.max(0, rows.length - max) };
}

/** The file's text, or null when it does not exist; undefined when it must not be read (outside, secret, too big, binary). */
export function readProjectFile(root, path) {
  if (!root || typeof path !== 'string' || path === '') return undefined;
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return undefined; }
  const abs = resolve(realRoot, path);
  const rel = relative(realRoot, abs);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || SECRET.test(rel.split(sep).join('/'))) return undefined;
  let real;
  try { real = realpathSync(abs); } catch { return null; }
  const relReal = relative(realRoot, real);
  if (relReal.startsWith('..') || isAbsolute(relReal) || SECRET.test(relReal.split(sep).join('/'))) return undefined;
  try {
    if (statSync(real).size > MAX_BYTES) return undefined;
    const text = readFileSync(real, 'utf8');
    return text.includes('\u0000') ? undefined : text;
  } catch { return undefined; }
}

/** Per-run memory of files as they were when a write or edit started; `observe` returns the diff on confirmation. */
export function createDiffTracker() {
  const before = new Map();
  // The first text each file had in the run in progress (null: none), by absolute path.
  const started = new Map();
  return {
    /** A new run begins: forget the files of the last one. */
    beginRun: () => started.clear(),
    /**
     * The project as it was before the agent acted, as a host for rule checks (P4). A file the run
     * wrote or edited answers from its text before the first change; a file changed some other way
     * (`unknown`, absolute paths) answers "not there", so a rule over it is never called
     * true-before; every other file is as it is now.
     */
    startHost(root, unknown = new Set()) {
      const text = (p) => {
        const abs = resolve(root, p);
        if (started.has(abs)) return started.get(abs);
        if (unknown.has(abs)) return null;
        const now = readProjectFile(root, p);
        return typeof now === 'string' ? now : null;
      };
      return {
        exists: (p) => text(p) !== null,
        fileContains: (p, t) => (text(p) ?? '').includes(t),
      };
    },
    observe(fields, entry, root) {
      if (!FILE_TOOLS.has(fields?.tool)) return null;
      const key = fields.runId ?? entry?.callId;
      const path = entry?.args?.path;
      if (fields.state === 'PENDING') {
        const text = readProjectFile(root, path);
        if (text !== undefined && key) before.set(key, text);
        const abs = typeof path === 'string' ? resolve(root, path) : null;
        if (text !== undefined && abs !== null && !started.has(abs)) started.set(abs, text);
        if (before.size > 200) before.delete(before.keys().next().value);
        return null;
      }
      if (!key || !before.has(key)) return null;
      const old = before.get(key);
      before.delete(key);
      if (fields.state !== 'VERIFIED') return null;
      const now = readProjectFile(root, path);
      if (typeof now !== 'string') return null;
      return lineDiff(old, now);
    },
  };
}
