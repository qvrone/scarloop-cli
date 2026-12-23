// solver tools: the single door through which project input (facts file, model file, conditions file) enters.
// Implements design D4 ("read through the existing gated file.read"), binding row B2 (all three inputs go through it)
// and guard S24 (never read the disk directly: this module, like every solver module except run.mjs, imports no
// file-system module; the bytes come only from the injected `readRange`, which in production is the harness's gated
// file.read and throws for paths outside the project or secret files).
import { createHash } from 'node:crypto';

const START_CHUNK = 200;

function refuse(code, message) {
  return { ok: false, code, message };
}

/** SHA-256 hex of the UTF-8 bytes of a string. */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Read a whole project file through `readRange(path, fromLine, toLine)` (1-based, inclusive), which returns
 * `{ text, lines, truncated }` where `lines` is the file's total line count.
 * Returns `{ ok: true, text, sha256 }` or a refusal `{ ok: false, code, message }`.
 */
export async function readProjectInput(readRange, path, { maxBytes = 2 * 1024 * 1024 } = {}) {
  if (typeof readRange !== 'function') return refuse('READ_REFUSED', 'No gated reader was given, so the file cannot be read.');
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) {
    return refuse('INPUT_PATH_INVALID', 'The input path must be a non-empty project-relative path.');
  }
  const parts = [];
  let from = 1;
  let chunk = START_CHUNK;
  let total = null;
  let bytes = 0;
  // A hard ceiling on calls so a misbehaving reader can never loop forever.
  let calls = 0;
  const maxCalls = 4 * (maxBytes + 1) + 64;

  while (total === null || from <= total) {
    if (++calls > maxCalls) return refuse('READ_BAD_RESULT', 'The reader did not finish the file within the allowed number of reads.');
    const to = from + chunk - 1;
    let res;
    try {
      res = await readRange(path, from, to);
    } catch (err) {
      const msg = String(err && typeof err === 'object' && 'message' in err ? err.message : err).slice(0, 200);
      return refuse('READ_REFUSED', msg);
    }
    if (!res || typeof res !== 'object' || typeof res.text !== 'string' || !Number.isInteger(res.lines) || res.lines < 0) {
      return refuse('READ_BAD_RESULT', 'The reader returned something that is not { text, lines, truncated }.');
    }
    if (total === null) total = res.lines;
    else if (res.lines !== total) return refuse('READ_BAD_RESULT', 'The file changed length while it was being read.');
    if (total === 0) break;

    if (res.truncated === true) {
      if (chunk === 1) return refuse('INPUT_LINE_TOO_LONG', `Line ${from} of ${path} is longer than the reader can return in one piece.`);
      chunk = Math.max(1, Math.floor(chunk / 2));
      continue;
    }

    const want = Math.min(to, total) - from + 1;
    const lines = res.text.split('\n');
    if (lines.length === want + 1 && lines[want] === '') lines.pop();
    if (lines.length !== want) {
      return refuse('READ_BAD_RESULT', `The reader returned ${lines.length} lines for lines ${from}-${from + want - 1}, expected ${want}.`);
    }
    for (const line of lines) {
      bytes += Buffer.byteLength(line, 'utf8') + 1;
      if (bytes - 1 > maxBytes) return refuse('INPUT_TOO_LARGE', `${path} is larger than ${maxBytes} bytes.`);
      parts.push(line);
    }
    from += want;
    chunk = Math.min(START_CHUNK, chunk * 2);
  }

  const text = parts.join('\n');
  return { ok: true, text, sha256: sha256Hex(text) };
}
