import { createHash } from 'node:crypto';
import { SeedError } from './types.js';

/**
 * The small, strict YAML-subset reader (2): GitHub Linguist `languages.yml` and the front matter of GitHub explore
 * `topics/<name>/index.md`. It never guesses: anything outside the subset is refused by name. Every value is the raw
 * UTF-8 bytes of its range, a string as written (no number, boolean, date or null typing). It writes LINE records
 * that tile each file and VALUE records whose range lies inside the line they name.
 */

export interface LineRec { file: string; n: number; kind: string; start: number; end: number; key: string }
export interface ValueRec { file: string; n: number; owner: string; key: string; ordinal: number; start: number; end: number; value: string }
export interface ParsedFile { file: string; bytes: number; lines: LineRec[]; values: ValueRec[] }

/** The only explore keys that become value records. The writer refuses any other. */
export const EXPLORE_FACT_KEYS: readonly string[] = Object.freeze(['topic', 'display_name', 'aliases', 'related']);
const EXPLORE_LIST_KEYS: ReadonlySet<string> = new Set(['aliases', 'related']);
export const LINGUIST_LINE_KINDS = Object.freeze(['header', 'doc_start', 'entry', 'field', 'item'] as const);
export const EXPLORE_LINE_KINDS = Object.freeze(['open', 'key', 'continuation', 'blank', 'comment', 'close', 'body'] as const);

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const refuse = (file: string, n: number, why: string): SeedError => new SeedError('bad_library', `${file} line ${n}: ${why}`);

interface RawLine { n: number; start: number; end: number; contentEnd: number; text: string }

/** Split into lines that run to the end of their LF or CRLF; the last may have none. The lines tile the file. */
export function splitLines(buf: Buffer, file: string): RawLine[] {
  const out: RawLine[] = [];
  let start = 0;
  let n = 1;
  while (start < buf.length) {
    const lf = buf.indexOf(0x0a, start);
    const end = lf === -1 ? buf.length : lf + 1;
    let contentEnd = lf === -1 ? buf.length : lf;
    if (lf !== -1 && contentEnd > start && buf[contentEnd - 1] === 0x0d) contentEnd -= 1;
    let text: string;
    try { text = UTF8.decode(buf.subarray(start, contentEnd)); } catch { throw refuse(file, n, 'is not valid UTF-8'); }
    out.push({ n, start, end, contentEnd, text });
    start = end;
    n += 1;
  }
  return out;
}

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
const FORBIDDEN_START = new Set(['[', '{', '|', '>', '&', '*', '!', '%', '@', '`']);

function lastNonSpace(s: string): number {
  let i = s.length - 1;
  while (i >= 0 && s[i] === ' ') i -= 1;
  return i;
}

/** A scalar from char index `from` of `line`: plain, `"…"` or `'…'` (the one decoding rule of 17.1 (2)). */
function scalar(line: RawLine, from: number, file: string): { start: number; end: number; value: string } {
  const s = line.text;
  let i = from;
  while (i < s.length && s[i] === ' ') i += 1;
  const last = lastNonSpace(s);
  const at = (ci: number): number => line.start + bytesOf(s.slice(0, ci));
  if (i > last) return { start: at(i), end: at(i), value: '' };
  const q = s[i];
  if (q === '"' || q === "'") {
    if (last === i || s[last] !== q) throw refuse(file, line.n, `a ${q === '"' ? 'double' : 'single'} quote does not close on its line`);
    const inner = s.slice(i + 1, last);
    if (q === '"' && inner.includes('\\')) throw refuse(file, line.n, 'a backslash inside double quotes');
    if (q === '"' && inner.includes('"')) throw refuse(file, line.n, 'a double quote inside double quotes');
    if (q === "'" && inner.includes("''")) throw refuse(file, line.n, "'' inside single quotes");
    if (q === "'" && inner.includes("'")) throw refuse(file, line.n, 'a single quote inside single quotes');
    return { start: at(i + 1), end: at(last), value: inner };
  }
  plainChecks(s.slice(i, last + 1), file, line.n);
  return { start: at(i), end: at(last + 1), value: s.slice(i, last + 1) };
}

function plainChecks(v: string, file: string, n: number): void {
  if (FORBIDDEN_START.has(v[0]!)) throw refuse(file, n, `a value that starts with "${v[0]}"`);
  if (v.includes(' #')) throw refuse(file, n, 'a " #" after a plain value');
}

// ---------------------------------------------------------------- Linguist

const LG_FIELD = /^ {2}([a-z_][a-z0-9_]*):(?: (.*))?$/;
const LG_ITEM = /^ {2}- (.*)$/;

/** Linguist `languages.yml`: header (the leading comment lines, one record), doc_start, entry, field, item. */
export function readLinguist(buf: Buffer, file: string): ParsedFile {
  const raw = splitLines(buf, file);
  const lines: LineRec[] = [];
  const values: ValueRec[] = [];
  let i = 0;
  while (i < raw.length && raw[i]!.text.startsWith('#')) i += 1;
  if (i > 0) lines.push({ file, n: 1, kind: 'header', start: 0, end: raw[i - 1]!.end, key: '' });
  let docStart = false;
  let entry: string | null = null;
  let listKey: string | null = null;
  let ordinal = 0;
  for (; i < raw.length; i += 1) {
    const l = raw[i]!;
    const s = l.text;
    if (s.includes('\t')) throw refuse(file, l.n, 'a tab');
    if (s === '---') {
      if (docStart) throw refuse(file, l.n, 'a second "---"');
      docStart = true;
      lines.push({ file, n: l.n, kind: 'doc_start', start: l.start, end: l.end, key: '' });
      continue;
    }
    if (!docStart) throw refuse(file, l.n, 'a Linguist line before "---" that is not a header comment');
    if (s.length > 0 && s[0] !== ' ' && s[0] !== '#' && s[0] !== '-' && s.endsWith(':')) {
      if (s[0] === '"' || s[0] === "'" || s[0] === '?') throw refuse(file, l.n, 'a quoted or multi-line Linguist entry name');
      const name = s.slice(0, -1);
      if (name === '' || name.includes(': ')) throw refuse(file, l.n, 'a Linguist line that is none of the five kinds');
      entry = name;
      listKey = null;
      lines.push({ file, n: l.n, kind: 'entry', start: l.start, end: l.end, key: name });
      values.push({ file, n: l.n, owner: name, key: '', ordinal: 0, start: l.start, end: l.start + bytesOf(name), value: name });
      continue;
    }
    const it = LG_ITEM.exec(s);
    if (it) {
      if (entry === null || listKey === null) throw refuse(file, l.n, 'a list item that is not under a list head');
      const v = scalar(l, 4, file);
      if (v.value === '') throw refuse(file, l.n, 'an empty list item');
      ordinal += 1;
      lines.push({ file, n: l.n, kind: 'item', start: l.start, end: l.end, key: listKey });
      values.push({ file, n: l.n, owner: entry, key: listKey, ordinal, ...v });
      continue;
    }
    const f = LG_FIELD.exec(s);
    if (f && entry !== null) {
      const key = f[1]!;
      lines.push({ file, n: l.n, kind: 'field', start: l.start, end: l.end, key });
      if (f[2] === undefined || f[2].trim() === '') {
        listKey = key;
        ordinal = 0;
      } else {
        listKey = null;
        const v = scalar(l, s.indexOf(':') + 1, file);
        values.push({ file, n: l.n, owner: entry, key, ordinal: 0, ...v });
      }
      continue;
    }
    throw refuse(file, l.n, 'a Linguist line that is none of the five kinds');
  }
  return { file, bytes: buf.length, lines, values };
}

// ---------------------------------------------------------------- explore

const EX_KEY = /^([A-Za-z0-9_-]+)( *):(.*)$/;

/** One explore topic file. `folder` is the topic folder's name; `topic` must equal it. */
export function readExplore(buf: Buffer, file: string, folder: string): ParsedFile {
  const raw = splitLines(buf, file);
  const lines: LineRec[] = [];
  if (raw.length === 0 || raw[0]!.text !== '---') throw refuse(file, 1, 'an explore file whose first line is not "---"');
  lines.push({ file, n: 1, kind: 'open', start: raw[0]!.start, end: raw[0]!.end, key: '' });
  let close = -1;
  for (let i = 1; i < raw.length; i += 1) if (raw[i]!.text === '---') { close = i; break; }
  if (close === -1) throw refuse(file, raw.length, 'an explore file with no closing "---"');
  interface Seg { line: RawLine; from: number }
  const segs = new Map<string, Seg[]>();
  const keyLine = new Map<string, number>();
  let cur: string | null = null;
  // A quoted value left open on its key line runs on, at any indent, until its closing quote (MEASURED: one, the
  // single-quoted created_by of opencomputers). Allowed only under a key that is not allow-listed.
  let openQuote: "'" | '"' | null = null;
  const closesQuote = (text: string, q: "'" | '"'): boolean =>
    q === "'" ? (text.replace(/''/g, '').match(/'/g) ?? []).length % 2 === 1 : (text.replace(/\\./g, '').match(/"/g) ?? []).length % 2 === 1;
  for (let i = 1; i < close; i += 1) {
    const l = raw[i]!;
    const s = l.text;
    if (openQuote !== null) {
      lines.push({ file, n: l.n, kind: 'continuation', start: l.start, end: l.end, key: cur! });
      if (closesQuote(s, openQuote)) openQuote = null;
      continue;
    }
    if (s.includes('\t')) throw refuse(file, l.n, 'a tab');
    if (s.trim() === '') { lines.push({ file, n: l.n, kind: 'blank', start: l.start, end: l.end, key: '' }); continue; }
    if (s[0] === '#') { lines.push({ file, n: l.n, kind: 'comment', start: l.start, end: l.end, key: '' }); continue; }
    if (s[0] === ' ') {
      if (cur === null) throw refuse(file, l.n, 'a continuation line before any key');
      if (cur === 'topic' || cur === 'display_name') throw refuse(file, l.n, `a continuation line under ${cur}`);
      lines.push({ file, n: l.n, kind: 'continuation', start: l.start, end: l.end, key: cur });
      if (EXPLORE_LIST_KEYS.has(cur)) segs.get(cur)!.push({ line: l, from: 0 });
      continue;
    }
    const m = EX_KEY.exec(s);
    if (!m || (m[3] !== '' && m[3]![0] !== ' ')) throw refuse(file, l.n, 'a front-matter line that is not a key, continuation, blank or comment line');
    const key = m[1]!;
    cur = key;
    lines.push({ file, n: l.n, kind: 'key', start: l.start, end: l.end, key });
    const v0 = m[3]!.trim();
    if ((v0[0] === "'" || v0[0] === '"') && !closesQuote(v0.slice(1), v0[0] as "'" | '"')) {
      if (EXPLORE_FACT_KEYS.includes(key)) throw refuse(file, l.n, `a quoted value of ${key} that runs onto the next line`);
      openQuote = v0[0] as "'" | '"';
    }
    if (EXPLORE_FACT_KEYS.includes(key)) {
      if (keyLine.has(key)) throw refuse(file, l.n, `the allow-listed key ${key} occurs twice`);
      keyLine.set(key, i);
      segs.set(key, [{ line: l, from: m[1]!.length + m[2]!.length + 1 }]);
    }
  }
  if (openQuote !== null) throw refuse(file, close + 1, 'a quoted value that is never closed before "---"');
  const cl = raw[close]!;
  lines.push({ file, n: cl.n, kind: 'close', start: cl.start, end: cl.end, key: '' });
  if (cl.end < buf.length) lines.push({ file, n: cl.n + 1, kind: 'body', start: cl.end, end: buf.length, key: '' });
  for (const need of ['topic', 'display_name']) if (!keyLine.has(need)) throw refuse(file, 0, `a missing ${need}`);
  const values: ValueRec[] = [];
  for (const key of EXPLORE_FACT_KEYS) {
    const list = segs.get(key);
    if (!list) continue;
    if (!EXPLORE_LIST_KEYS.has(key)) {
      const v = scalar(list[0]!.line, list[0]!.from, file);
      values.push({ file, n: list[0]!.line.n, owner: folder, key, ordinal: 0, ...v });
      continue;
    }
    let ordinal = 0;
    list.forEach((seg, si) => {
      const s = seg.line.text;
      let a = seg.from;
      while (a < s.length && s[a] === ' ') a += 1;
      const b = lastNonSpace(s) + 1;
      if (a >= b) return;
      const text = s.slice(a, b);
      if (text[0] === '"' || text[0] === "'") throw refuse(file, seg.line.n, `a quoted ${key} list`);
      plainChecks(text, file, seg.line.n);
      const pieces = text.split(',');
      let off = a;
      pieces.forEach((p, pi) => {
        const lead = p.length - p.trimStart().length;
        const item = p.trim();
        const ps = off + lead;
        off += p.length + 1;
        if (item === '') {
          const trailingBeforeContinuation = pi === pieces.length - 1 && si < list.length - 1 && pieces.length > 1;
          if (trailingBeforeContinuation) return;
          throw refuse(file, seg.line.n, `an empty ${key} list item`);
        }
        ordinal += 1;
        const start = seg.line.start + bytesOf(s.slice(0, ps));
        values.push({ file, n: seg.line.n, owner: folder, key, ordinal, start, end: start + bytesOf(item), value: item });
      });
    });
  }
  const topic = values.find((v) => v.key === 'topic');
  if (!topic || topic.value !== folder) throw refuse(file, topic?.n ?? 0, `an explore topic "${topic?.value ?? ''}" that differs from its folder name "${folder}"`);
  return { file, bytes: buf.length, lines, values };
}

// ---------------------------------------------------------------- rebuild targets (b) (c) and digests (e)

/** (b) the line records tile the file; every value range lies inside the line its record names. (c) value = raw slice. */
export function assertTiling(p: ParsedFile, buf: Buffer): void {
  const bad = (why: string): never => { throw new SeedError('bad_library', `${p.file}: ${why}`); };
  if (buf.length !== p.bytes) bad(`${buf.length} bytes, the records say ${p.bytes}`);
  let at = 0;
  for (const l of p.lines) {
    if (l.start !== at || l.end < l.start) bad(`line record ${l.n} (${l.kind}) starts at ${l.start}, expected ${at}`);
    at = l.end;
  }
  if (at !== buf.length) bad(`the line records end at ${at}, the file at ${buf.length}`);
  const byN = new Map(p.lines.map((l) => [l.n, l]));
  for (const v of p.values) {
    const l = byN.get(v.n);
    if (!l || v.start < l.start || v.end > l.end || v.end < v.start) bad(`value ${v.owner}/${v.key}/${v.ordinal} lies outside line ${v.n}`);
    let slice: string;
    try { slice = UTF8.decode(buf.subarray(v.start, v.end)); } catch { return bad(`value ${v.owner}/${v.key} is not valid UTF-8`); }
    if (slice !== v.value) bad(`value ${v.owner}/${v.key}/${v.ordinal} "${v.value}" is not its raw slice "${slice}"`);
  }
}

const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function digest(rows: readonly ValueRec[]): { lines: number; bytes: number; sha256: string } {
  const h = createHash('sha256');
  let bytes = 0;
  for (const v of rows) {
    const line = Buffer.from(`${v.owner}\t${v.key}\t${v.ordinal}\t${v.value}\n`, 'utf8');
    h.update(line);
    bytes += line.length;
  }
  return { lines: rows.length, bytes, sha256: h.digest('hex') };
}

/** (e) explore: folders in byte order, keys topic, display_name, aliases, related, items in ordinal order. */
export function exploreDigest(files: readonly ParsedFile[]): { lines: number; bytes: number; sha256: string } {
  const all = files.flatMap((f) => f.values);
  const keyOrder = (k: string): number => EXPLORE_FACT_KEYS.indexOf(k);
  const sorted = [...all].sort((a, b) => byteCmp(a.owner, b.owner) || keyOrder(a.key) - keyOrder(b.key) || a.ordinal - b.ordinal);
  return digest(sorted);
}

/** (e) Linguist: fields only (no entry-name lines), entries and keys in file order. */
export function linguistDigest(p: ParsedFile): { lines: number; bytes: number; sha256: string } {
  return digest(p.values.filter((v) => v.key !== ''));
}

// ---------------------------------------------------------------- counts (d)

const inc = (m: Record<string, number>, k: string, by = 1): void => { m[k] = (m[k] ?? 0) + by; };

export function linguistCounts(p: ParsedFile, buf: Buffer) {
  const kinds: Record<string, number> = {};
  for (const l of p.lines) inc(kinds, l.kind);
  const headerLines = p.lines.filter((l) => l.kind === 'header').reduce((n, l) => n + splitLines(buf.subarray(l.start, l.end), p.file).length, 0);
  const keys: Record<string, number> = {};
  const items: Record<string, number> = {};
  let scalars = 0; let quotedItems = 0; let plainItems = 0;
  for (const v of p.values) {
    if (v.key === '') continue;
    if (v.ordinal === 0) { scalars += 1; continue; }
    inc(items, v.key);
    if (buf[v.start - 1] === 0x22) quotedItems += 1; else plainItems += 1;
  }
  for (const l of p.lines) if (l.kind === 'field') inc(keys, l.key);
  const shared = (key: string) => {
    const by = new Map<string, Set<string>>();
    for (const v of p.values) if (v.key === key) { if (!by.has(v.value)) by.set(v.value, new Set()); by.get(v.value)!.add(v.owner); }
    return { distinct: by.size, shared: [...by.values()].filter((s) => s.size > 1).length };
  };
  return {
    bytes: buf.length, lines: splitLines(buf, p.file).length, headerLines, docStart: kinds.doc_start ?? 0, entries: kinds.entry ?? 0,
    fieldLines: kinds.field ?? 0, scalars, listHeads: (kinds.field ?? 0) - scalars, itemLines: kinds.item ?? 0, quotedItems, plainItems,
    keys, items, extensions: shared('extensions'), filenames: shared('filenames'),
  };
}

export function exploreCounts(files: readonly ParsedFile[], bufs: ReadonlyMap<string, Buffer>) {
  const filesByKey: Record<string, number> = {};
  const lineKinds: Record<string, number> = {};
  const items: Record<string, number> = {};
  const lists: Record<string, number> = {};
  let bytes = 0; let fmBytes = 0; let crlf = 0; let lfOnly = 0; let mixed = 0; let noFinalNewline = 0; let emptyBody = 0; let nonAscii = 0;
  let continuationItems = 0;
  const continuationLinesWithItems = new Set<string>();
  const topics = new Set(files.flatMap((f) => f.values.filter((v) => v.key === 'topic').map((v) => v.value)));
  let relatedNotTopic = 0;
  for (const f of files) {
    const buf = bufs.get(f.file)!;
    bytes += buf.length;
    const cl = f.lines.find((l) => l.kind === 'close')!;
    fmBytes += cl.end;
    let cr = 0; let lf = 0;
    for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0x0a) { lf += 1; if (i > 0 && buf[i - 1] === 0x0d) cr += 1; }
    if (lf > 0 && cr === lf) crlf += 1; else if (cr === 0) lfOnly += 1; else mixed += 1;
    if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) noFinalNewline += 1;
    if (!f.lines.some((l) => l.kind === 'body')) emptyBody += 1;
    if (buf.some((b) => b > 0x7f)) nonAscii += 1;
    const seen = new Set<string>();
    for (const l of f.lines) {
      inc(lineKinds, l.kind);
      if (l.kind === 'key') seen.add(l.key);
    }
    for (const k of seen) inc(filesByKey, k);
    const contN = new Set(f.lines.filter((l) => l.kind === 'continuation').map((l) => l.n));
    for (const k of EXPLORE_LIST_KEYS) {
      if (!seen.has(k)) continue;
      const vs = f.values.filter((v) => v.key === k);
      if (vs.length > 0) inc(lists, k); else inc(lists, `${k}Empty`);
      inc(items, k, vs.length);
      for (const v of vs) if (contN.has(v.n)) { continuationItems += 1; continuationLinesWithItems.add(`${f.file}:${v.n}`); }
      if (k === 'related') for (const v of vs) if (!topics.has(v.value)) relatedNotTopic += 1;
    }
  }
  return {
    files: files.length, bytes, fmBytes, bodyBytes: bytes - fmBytes, crlfFiles: crlf, lfFiles: lfOnly, mixedFiles: mixed,
    noFinalNewline, emptyBody, nonAsciiFiles: nonAscii, filesByKey, keyLines: lineKinds.key ?? 0,
    continuationLines: lineKinds.continuation ?? 0, blankLines: lineKinds.blank ?? 0, commentLines: lineKinds.comment ?? 0,
    items, lists, continuationItems, continuationItemLines: continuationLinesWithItems.size, relatedNotTopic,
    valueRecordsByKey: Object.fromEntries(EXPLORE_FACT_KEYS.map((k) => [k, files.reduce((n, f) => n + f.values.filter((v) => v.key === k).length, 0)])),
    valueKeys: [...new Set(files.flatMap((f) => f.values.map((v) => v.key)))].sort(),
  };
}
