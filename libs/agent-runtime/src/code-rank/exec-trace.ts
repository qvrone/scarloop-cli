/**
 * PC-9 — real execution traces fed into repair.
 *
 * Bar: evals/lanes/N/e4b97684ea/BAR.md. A failing test run already reaches the
 * repair prompt as raw output, cut to its first 8 KiB (coding-loop.ts). Test
 * runners print the failure near the END, after every passing test, so with
 * enough passing tests the model is handed no failure at all; and when it fits
 * the frames are absolute container paths mixed with node internals.
 *
 * This parses the trace the run actually produced — error, expected/actual,
 * frames — maps each frame back to a workspace file, reads the source line that
 * executed (±2), labels frames in protected test files, and formats a bounded
 * digest that leads the repair prompt, the way PC-1 does for type errors.
 *
 * Formats read: V8 stacks (`at fn (path:l:c)`, also under a TAP `# ` prefix),
 * node:test TAP YAML blocks (`name:`, `error:`, `expected:`, `actual:`,
 * `stack:`), vitest's `❯ path:l:c` frames, and Python tracebacks. Anything else
 * yields no trace and the caller keeps today's text.
 */
// Like stripAnsi in coding-worker/type-diagnostics.ts, but also strips cursor
// codes; local so the bench CLI can load this file under plain `node`.
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
const stripAnsi = (text: string): string => text.replace(ANSI, '');

export const MAX_TRACE_INPUT_BYTES = 256 * 1024;
export const MAX_TRACES = 5;
export const MAX_FRAMES_PARSED = 30;
export const MAX_FRAMES_SHOWN = 6;
export const MAX_EXCERPT_FRAMES_PER_TRACE = 2;
export const EXCERPT_RADIUS = 2;
export const MAX_SUFFIX_SEGMENTS = 8;
export const TRACE_DIGEST_MAX_BYTES = 4096;
const MAX_LINE_CHARS = 200;
const MAX_MESSAGE_CHARS = 300;
const MAX_VALUE_CHARS = 120;
/** Non-frame lines allowed between an error header and its first frame (vitest prints a diff there). */
const MAX_GAP_BEFORE_FRAMES = 20;

export interface TraceFrame {
  fn: string | null;
  rawPath: string;
  line: number;
  col: number | null;
  external: boolean;
}

export interface ExecTrace {
  test: string | null;
  error: string;
  message: string;
  expected: string | null;
  actual: string | null;
  /** Innermost first. */
  frames: TraceFrame[];
  count: number;
}

export interface ResolvedFrame extends TraceFrame {
  path: string | null;
  protected: boolean;
  excerpt: string | null;
}

export interface ResolvedTrace extends Omit<ExecTrace, 'frames'> {
  frames: ResolvedFrame[];
  hiddenFrames: number;
}

/** Returns the workspace file's text, or null (or throws) when it cannot be read. */
export type FileReader = (relPath: string) => Promise<string | null>;

const collapse = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const ERROR_HEADER = /^(?:Uncaught\s+)?([A-Za-z_$][\w$.]*(?:Error|Exception)|Error)(?:\s*\[[A-Z0-9_]+\])?:\s?(.*)$/;
const V8_FRAME = /^at\s+(?:(.*?)\s+\()?((?:file:\/\/)?[^\s()]+?):(\d+):(\d+)\)?(?:\s*\{)?$/;
const TAP_STACK_FRAME = /^(?:(.*?)\s+\()?((?:file:\/\/)?[^\s()]+?):(\d+):(\d+)\)?$/;
const VITEST_FRAME = /^❯\s+(?:(\S+)\s+)?((?:file:\/\/)?[^\s()]+?):(\d+):(\d+)$/;
/** `at Array.reduce (<anonymous>)`: a real frame with no file — hidden, counted. */
const V8_NO_FILE_FRAME = /^at\s+(.+?)\s+\((<anonymous>|native)\)$/;
const PY_FRAME = /^File "(.+?)", line (\d+)(?:, in (.+))?$/;
const TEST_LABELS: RegExp[] = [
  /^FAIL\s+(.+)$/,              // vitest
  /^●\s+(.+)$/,                 // jest
  /^not ok \d+ - (.+)$/,        // TAP
  /^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/, // node:test spec
  /^×\s+(.+?)(?:\s+\d+m?s)?$/,  // vitest list
  /^\d+\)\s+(.+?):?$/,          // mocha
];

export function isExternalPath(rawPath: string): boolean {
  return rawPath.startsWith('node:') || rawPath.startsWith('internal/') || rawPath === '<anonymous>' ||
    rawPath.includes('/node_modules/') || rawPath.includes('site-packages/') || /\/lib\/python[\d.]*\//.test(rawPath);
}

function frame(fn: string | undefined, rawPath: string, line: string, col: string | undefined): TraceFrame {
  return { fn: fn ? fn.trim() : null, rawPath, line: Number(line), col: col === undefined ? null : Number(col), external: isExternalPath(rawPath) };
}

function testLabel(line: string): string | null {
  for (const re of TEST_LABELS) {
    const m = re.exec(line);
    if (m) return collapse(m[1], MAX_MESSAGE_CHARS);
  }
  return null;
}

/** `'x'`, `"x"`, `3,` (a V8 error property) → the bare value. */
const cleanValue = (v: string): string => collapse(v.trim().replace(/,$/, '').replace(/^'(.*)'$|^"(.*)"$/, '$1$2'), MAX_VALUE_CHARS);

function valueOf(line: string, keys: RegExp): string | null {
  const m = keys.exec(line);
  return m ? cleanValue(m[1]) : null;
}
const EXPECTED = /^[-+]?\s*(?:expected|Expected):\s+(.+)$/;
const ACTUAL = /^[-+]?\s*(?:actual|Actual|received|Received):\s+(.+)$/;

/** Parses one node:test TAP YAML block (lines between `---` and `...`). */
function parseTapYaml(lines: string[], test: string | null): ExecTrace | null {
  let name: string | null = null;
  let message = '';
  let expected: string | null = null;
  let actual: string | null = null;
  const frames: TraceFrame[] = [];
  let mode: 'error' | 'stack' | null = null;
  for (const raw of lines) {
    const key = /^ {2}(\w+):\s?(.*)$/.exec(raw);
    if (key) {
      mode = null;
      const [, k, v] = key;
      if (k === 'name') name = cleanValue(v);
      else if (k === 'error') { if (v === '|-' || v === '|') mode = 'error'; else message = cleanValue(v); }
      else if (k === 'expected') expected = cleanValue(v);
      else if (k === 'actual') actual = cleanValue(v);
      else if (k === 'stack' && (v === '|-' || v === '|')) mode = 'stack';
      continue;
    }
    const body = raw.trim();
    if (mode === 'error' && body) message += `${message ? ' ' : ''}${body}`;
    if (mode === 'stack' && frames.length < MAX_FRAMES_PARSED) {
      const m = TAP_STACK_FRAME.exec(body);
      if (m) frames.push(frame(m[1], m[2], m[3], m[4]));
      else if (/^(.+?)\s+\((<anonymous>|native)\)$/.test(body)) frames.push(frame(body.replace(/\s+\(.*$/, ''), '<anonymous>', '0', undefined));
    }
  }
  if (!name && frames.length === 0) return null;
  if (name === null && /^'?test failed'?$/.test(message)) return null; // a file-level wrapper, not the failure
  return { test, error: name ?? 'Error', message: collapse(message, MAX_MESSAGE_CHARS), expected, actual, frames, count: 1 };
}

const traceKey = (t: ExecTrace): string => {
  const top = t.frames.find((f) => !f.external);
  return JSON.stringify([t.error, t.message, top ? [top.rawPath, top.line] : null]);
};

/** Parses every failure trace in a test run's output. Pure. */
export function parseExecutionTraces(output: string): ExecTrace[] {
  const buf = Buffer.from(output, 'utf8');
  const text = stripAnsi(buf.byteLength > MAX_TRACE_INPUT_BYTES ? buf.subarray(buf.byteLength - MAX_TRACE_INPUT_BYTES).toString('utf8') : output);
  const lines = text.split(/\r?\n/);
  const found: ExecTrace[] = [];
  let currentTest: string | null = null;
  let open: (ExecTrace & { gap: number; ctx: number; diff?: boolean }) | null = null;
  let python: TraceFrame[] | null = null;

  const close = () => {
    if (open && open.frames.length > 0) {
      const { gap: _gap, ctx: _ctx, diff: _diff, ...trace } = open;
      found.push(trace);
    }
    open = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.replace(/^#\s?/, '').trim();

    if (/^ {2}---\s*$/.test(rawLine) && /^not ok /.test(lines[i - 1]?.trim() ?? '')) {
      close();
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !/^ {2}\.\.\.\s*$/.test(lines[j])) { body.push(lines[j]); j += 1; }
      const trace = parseTapYaml(body, currentTest);
      if (trace) found.push(trace);
      i = j;
      continue;
    }

    if (line === 'Traceback (most recent call last):') { close(); python = []; continue; }
    if (python) {
      const pm = PY_FRAME.exec(line);
      if (pm) { if (python.length < MAX_FRAMES_PARSED) python.push(frame(pm[3], pm[1], pm[2], undefined)); continue; }
      const header = /^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt)):\s?(.*)$/.exec(line);
      if (header) {
        found.push({ test: currentTest, error: header[1], message: collapse(header[2], MAX_MESSAGE_CHARS), expected: null, actual: null, frames: python.reverse(), count: 1 });
        python = null;
      }
      continue; // source lines and carets between frames
    }

    const label = testLabel(line);
    if (label !== null) { close(); currentTest = label; continue; }

    const header = ERROR_HEADER.exec(line);
    if (header) {
      close();
      open = { test: currentTest, error: header[1], message: header[2], expected: null, actual: null, frames: [], count: 1, gap: 0, ctx: 0 };
      for (let b = Math.max(0, i - 6); b < i; b += 1) {
        const prev = lines[b].trim();
        open.expected ??= valueOf(prev, EXPECTED);
        open.actual ??= valueOf(prev, ACTUAL);
      }
      continue;
    }
    if (!open) continue;

    const vm = V8_FRAME.exec(line) ?? VITEST_FRAME.exec(line);
    if (vm) {
      if (open.frames.length < MAX_FRAMES_PARSED) open.frames.push(frame(vm[1], vm[2], vm[3], vm[4]));
      continue;
    }
    const nf = V8_NO_FILE_FRAME.exec(line);
    if (nf) {
      if (open.frames.length < MAX_FRAMES_PARSED) open.frames.push(frame(nf[1], '<anonymous>', '0', undefined));
      continue;
    }
    if (open.frames.length > 0) {
      // A frame list ends at the first non-frame line; vitest's code frame and
      // a V8 error's `{ … }` properties both come after, so read values there too.
      if (/^\d+\|/.test(line) || /^\|/.test(line)) continue;
      const exp = valueOf(line, EXPECTED);
      const act = valueOf(line, ACTUAL);
      const prop = /^(expected|actual):\s+(.+?),?$/.exec(line);
      if (exp || act || prop) {
        if (prop?.[1] === 'expected' || exp) open.expected ??= exp ?? cleanValue(prop![2]);
        if (prop?.[1] === 'actual' || act) open.actual ??= act ?? cleanValue(prop![2]);
        continue;
      }
      if (/^[\w$]+:\s|^\}$/.test(line)) continue; // other error properties
      close();
      continue;
    }
    // Between the header and the first frame: message continuation, expected/actual, a diff.
    open.gap += 1;
    if (open.gap > MAX_GAP_BEFORE_FRAMES) { open = null; continue; }
    const exp = valueOf(line, EXPECTED);
    const act = valueOf(line, ACTUAL);
    if (exp) open.expected ??= exp;
    if (act) open.actual ??= act;
    if (/^- Expected$/.test(line)) { open.diff = true; continue; }
    if (open.diff) {
      // vitest/jest diff: `- <expected>` then `+ <received>`, one line each in the simple case.
      const d = /^([-+]) (.+)$/.exec(line);
      if (d && d[2] !== 'Received') {
        if (d[1] === '-') open.expected ??= cleanValue(d[2]);
        else open.actual ??= cleanValue(d[2]);
      }
      continue;
    }
    if (!exp && !act && line && open.ctx < 3 && !/^[-+]\s/.test(line)) {
      open.message += ` ${line}`;
      open.ctx += 1;
    }
  }
  close();

  const folded: ExecTrace[] = [];
  const byKey = new Map<string, ExecTrace>();
  for (const trace of found) {
    trace.message = collapse(trace.message, MAX_MESSAGE_CHARS);
    const key = traceKey(trace);
    const seen = byKey.get(key);
    if (seen) { seen.count += 1; seen.test ??= trace.test; continue; }
    byKey.set(key, trace);
    if (folded.length < MAX_TRACES) folded.push(trace);
  }
  return folded;
}

function candidatePaths(rawPath: string): string[] {
  let path = rawPath;
  if (path.startsWith('file://')) path = path.slice('file://'.length);
  try { path = decodeURIComponent(path); } catch { /* keep as printed */ }
  const segments = path.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..') || segments.length === 0) return [];
  if (!path.startsWith('/')) return [segments.join('/')];
  const out: string[] = [];
  const longest = Math.min(segments.length, MAX_SUFFIX_SEGMENTS);
  for (let n = longest; n >= 1; n -= 1) out.push(segments.slice(segments.length - n).join('/'));
  return out;
}

function isProtected(path: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some((entry) => {
    const p = entry.replace(/^\.\//, '').replace(/\/+$/, '');
    return p.length > 0 && (path === p || path.startsWith(`${p}/`));
  });
}

function excerptOf(text: string, line: number): string | null {
  const lines = text.split(/\r?\n/);
  if (line < 1 || line > lines.length) return null;
  const from = Math.max(1, line - EXCERPT_RADIUS);
  const to = Math.min(lines.length, line + EXCERPT_RADIUS);
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n += 1) {
    const body = lines[n - 1].length > MAX_LINE_CHARS ? `${lines[n - 1].slice(0, MAX_LINE_CHARS - 1)}…` : lines[n - 1];
    out.push(`${n === line ? '>' : ' '} ${String(n).padStart(width)} | ${body}`);
  }
  return out.join('\n');
}

/** Maps frames to workspace files (longest existing suffix first) and reads the executed lines. */
export async function resolveTraceFrames(traces: readonly ExecTrace[], reader: FileReader, protectedPaths: readonly string[]): Promise<ResolvedTrace[]> {
  const cache = new Map<string, { path: string; text: string } | null>();
  const read = async (rel: string): Promise<string | null> => {
    try { return await reader(rel); } catch { return null; }
  };
  const locate = async (rawPath: string) => {
    if (cache.has(rawPath)) return cache.get(rawPath)!;
    let hit: { path: string; text: string } | null = null;
    for (const candidate of candidatePaths(rawPath)) {
      const text = await read(candidate);
      if (text !== null) { hit = { path: candidate, text }; break; }
    }
    cache.set(rawPath, hit);
    return hit;
  };

  const out: ResolvedTrace[] = [];
  for (const trace of traces) {
    const shown = trace.frames.filter((f) => !f.external).slice(0, MAX_FRAMES_SHOWN);
    const frames: ResolvedFrame[] = [];
    let excerpts = 0;
    const excerpted = new Set<string>();
    for (const f of shown) {
      const hit = await locate(f.rawPath);
      const at = hit ? `${hit.path}:${f.line}` : '';
      // One excerpt per file:line in a trace; a second frame on the same line adds nothing.
      const excerpt = hit && excerpts < MAX_EXCERPT_FRAMES_PER_TRACE && !excerpted.has(at) ? excerptOf(hit.text, f.line) : null;
      if (excerpt) { excerpts += 1; excerpted.add(at); }
      frames.push({ ...f, path: hit?.path ?? null, protected: hit ? isProtected(hit.path, protectedPaths) : false, excerpt });
    }
    out.push({ ...trace, frames, hiddenFrames: trace.frames.length - shown.length });
  }
  return out;
}

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

function formatOne(trace: ResolvedTrace, index: number): string {
  const lines: string[] = [];
  lines.push(`#${index}${trace.count > 1 ? ` (×${trace.count})` : ''}${trace.test ? ` test: ${trace.test}` : ''}`);
  lines.push(`   ${trace.error}${trace.message ? `: ${trace.message}` : ''}`);
  if (trace.expected !== null || trace.actual !== null) {
    lines.push(`   expected: ${trace.expected ?? '?'} · actual: ${trace.actual ?? '?'}`);
  }
  for (const f of trace.frames) {
    const where = `${f.path ?? f.rawPath}:${f.line}${f.col === null ? '' : `:${f.col}`}`;
    const tag = f.path === null ? ' [not in the workspace]' : f.protected ? ' [protected test file]' : '';
    lines.push(`   at ${f.fn ? `${f.fn} (${where})` : where}${tag}`);
    if (f.excerpt) lines.push(f.excerpt.split('\n').map((l) => `     ${l}`).join('\n'));
  }
  if (trace.hiddenFrames > 0) lines.push(`   (${trace.hiddenFrames} frame${trace.hiddenFrames === 1 ? '' : 's'} in node internals / node_modules hidden)`);
  return lines.join('\n');
}

/** Formats whole traces while they fit in `maxBytes`; never longer than `maxBytes`. */
export function formatTraceDigest(traces: readonly ResolvedTrace[], maxBytes = TRACE_DIGEST_MAX_BYTES): string | null {
  if (traces.length === 0) return null;
  const total = traces.reduce((n, t) => n + t.count, 0);
  const head = `Execution trace of the failing run (${total} failure${total === 1 ? '' : 's'}):`;
  if (bytes(head) > maxBytes) return null;
  let text = head;
  let kept = 0;
  for (const [i, trace] of traces.entries()) {
    const block = `\n${formatOne(trace, i + 1)}`;
    const left = traces.length - i - 1;
    const tail = left > 0 ? `\n(${left} more failure${left === 1 ? '' : 's'} left out)` : '';
    if (bytes(text) + bytes(block) + bytes(tail) > maxBytes) break;
    text += block;
    kept += 1;
  }
  if (kept === 0) return null;
  const left = traces.length - kept;
  const tail = left > 0 ? `\n(${left} more failure${left === 1 ? '' : 's'} left out)` : '';
  return bytes(text + tail) <= maxBytes ? text + tail : text;
}

/** Parse → resolve → format. `null` = no trace in this output. */
export async function buildTraceDigest(output: string, reader: FileReader, protectedPaths: readonly string[], maxBytes = TRACE_DIGEST_MAX_BYTES): Promise<string | null> {
  const traces = parseExecutionTraces(output);
  if (traces.length === 0) return null;
  return formatTraceDigest(await resolveTraceFrames(traces, reader, protectedPaths), maxBytes);
}
