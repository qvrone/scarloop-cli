/**
 * §10.1 steps (3)-(5), pure: on the KEPT text (`pdfFurniture(...).kept`), mark headings from the Contents, build
 * blocks across wrapped lines, and cut spans from blocks: sentences, items, list labels and table spans. The text is
 * never rewritten; every span is `[start, end)` into it (UTF-16 indices) and may hold a line break (a line break
 * inside a block counts as one space for splitting and phase words).
 */
import { onlyPrivateUse, textLines, entryTitleText, type Contents, type ContentsEntry, type TextLine } from './furniture.js';
import type { PdfRefusal, PdfTextConfig } from './config.js';

export type PdfLineKind = 'marker' | 'empty' | 'heading' | 'nav' | 'contents' | 'tick' | 'item' | 'plain';
export type PdfSpanKind = 'heading' | 'item' | 'line';

export interface PdfHeading { line: number; start: number; end: number; title: string; number: string | null; page: number }

export interface PdfBlock {
  /** 0-based, in text order. */
  b: number;
  page: number;
  /** Kept-text line indices, first to last. */
  lines: number[];
  start: number;
  end: number;
  kind: 'heading' | 'nav' | 'item' | 'plain';
}

export interface PdfSpan {
  n: number;
  page: number;
  start: number;
  end: number;
  kind: PdfSpanKind;
  block: number;
  nav: boolean;
  /** The nearest preceding heading (any), or null. */
  section: PdfHeading | null;
  /** §9 M5: the lead-in (label) block of the list this item is in, or null. */
  parent: { start: number; end: number } | null;
  /** §10.5: inside a table; may be `unsure` only (`hb.table_span`). */
  table: boolean;
}

export interface PdfStructure {
  lines: TextLine[];
  kinds: PdfLineKind[];
  headings: PdfHeading[];
  blocks: PdfBlock[];
  spans: PdfSpan[];
  refusals: PdfRefusal[];
}

/** "• ", "o " or `<digits>. ` at the start of a line. The marker is a separator. */
export const ITEM_MARKER_RE = /^(?:•|o|[0-9]+\.) +/u;
const END_MARK_RE = /[.!?:]$/u;

const cpLen = (s: string): number => Array.from(s).length;
const wordsOf = (s: string): string[] => s.trim().split(/\s+/u).filter((w) => w !== '');

/** Step (3): headings. Numbered entries exactly once in the body, in Contents order; appendix entries first-occurrence only. */
function markHeadings(lines: readonly TextLine[], contents: Contents): { headings: PdfHeading[]; nav: Set<number>; refusals: PdfRefusal[] } {
  const refusals: PdfRefusal[] = [];
  const lastContents = Math.max(0, ...contents.pages);
  const body = lines.filter((l) => !l.marker && l.page > lastContents);
  const at = new Map<string, TextLine[]>();
  for (const l of body) {
    const t = l.text.trim();
    if (t === '') continue;
    const xs = at.get(t) ?? [];
    xs.push(l);
    at.set(t, xs);
  }
  const headings: PdfHeading[] = [];
  const nav = new Set<number>();
  let lastLine = -1;
  const mk = (l: TextLine, e: ContentsEntry): PdfHeading => {
    const lead = l.text.length - l.text.trimStart().length;
    return { line: l.i, start: l.start + lead, end: l.start + l.text.trimEnd().length, title: e.title, number: e.number, page: l.page };
  };
  for (const e of contents.entries) {
    if (e.kind === 'other') continue;
    const hits = at.get(e.title) ?? [];
    if (e.kind === 'numbered') {
      if (hits.length !== 1) { refusals.push({ id: 'hb.config_title', page: null, detail: `"${e.title}" occurs ${hits.length} times in the body (once required)` }); continue; }
      if (hits[0]!.i <= lastLine) refusals.push({ id: 'hb.config_title', page: hits[0]!.page, detail: `"${e.title}" is out of Contents order` });
      lastLine = hits[0]!.i;
      headings.push(mk(hits[0]!, e));
    } else {
      if (hits.length === 0) { refusals.push({ id: 'hb.config_title', page: null, detail: `appendix entry "${e.title}" is missing from the body` }); continue; }
      headings.push(mk(hits[0]!, e));
      for (const h of hits.slice(1)) nav.add(h.i);
    }
  }
  headings.sort((a, b) => a.line - b.line);
  return { headings, nav, refusals };
}

/** Is a span's section inside section range `N`: its nearest heading is numbered `N` or `N.…`. */
export const inRange = (section: Pick<PdfHeading, 'number'> | null, n: string): boolean =>
  section !== null && section.number !== null && (section.number === n || section.number.startsWith(`${n}.`));

/** Sentence pieces of `[from, to)`: split after `.`, `!` or `?` followed by whitespace (a line break counts as a space). */
function sentencePieces(text: string, from: number, to: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const push = (s: number, e: number): void => {
    while (s < e && /\s/u.test(text[s]!)) s += 1;
    while (e > s && /\s/u.test(text[e - 1]!)) e -= 1;
    if (e > s) out.push({ start: s, end: e });
  };
  let s = from;
  for (let i = from; i < to - 1; i++) {
    const c = text[i];
    if ((c === '.' || c === '!' || c === '?') && /\s/u.test(text[i + 1]!)) {
      push(s, i + 1);
      s = i + 1;
    }
  }
  push(s, to);
  return out;
}

export function pdfStructure(kept: string, contents: Contents, cfg: PdfTextConfig): PdfStructure {
  const lines = textLines(kept);
  const { headings, nav, refusals } = markHeadings(lines, contents);
  const headingAt = new Map(headings.map((h) => [h.line, h]));
  const contentsPages = new Set(contents.pages);

  const kinds: PdfLineKind[] = lines.map((l) => {
    if (l.marker) return 'marker';
    if (l.text.trim() === '') return 'empty';
    if (headingAt.has(l.i)) return 'heading';
    if (nav.has(l.i)) return 'nav';
    if (contentsPages.has(l.page)) return 'contents';
    if (onlyPrivateUse(l.text)) return 'tick';
    return ITEM_MARKER_RE.test(l.text) ? 'item' : 'plain';
  });

  // Step (4): blocks. L2 continues L1 when neither is a marker/heading/nav, L2 is not an item, L1 has no end mark and
  // is at least `wrapMin` code points long. (Furniture is gone from the kept text; it only ever sat next to a page
  // marker.)
  const blocks: PdfBlock[] = [];
  let cur: PdfBlock | null = null;
  const joinable = (k: PdfLineKind): boolean => k === 'plain' || k === 'item';
  lines.forEach((l, i) => {
    const k = kinds[i]!;
    if (!(joinable(k) || k === 'heading' || k === 'nav')) { cur = null; return; }
    const prev = i > 0 ? lines[i - 1]! : null;
    const prevKind = i > 0 ? kinds[i - 1]! : 'marker';
    const t1 = prev === null ? '' : prev.text.trimEnd();
    const continues = cur !== null && joinable(k) && k !== 'item' && joinable(prevKind) && !END_MARK_RE.test(t1) && cpLen(t1) >= cfg.wrapMin;
    if (continues && cur !== null) {
      const c: PdfBlock = cur;
      c.lines.push(i);
      c.end = l.start + l.text.trimEnd().length;
      return;
    }
    const lead = l.text.length - l.text.trimStart().length;
    const nb: PdfBlock = { b: blocks.length, page: l.page, lines: [i], start: l.start + lead, end: l.start + l.text.trimEnd().length, kind: k === 'item' ? 'item' : k === 'heading' ? 'heading' : k === 'nav' ? 'nav' : 'plain' };
    blocks.push(nb);
    cur = k === 'heading' || k === 'nav' ? null : nb;
  });

  // list labels: the block directly before the first item block of a list (empty, tick and marker lines skipped), when
  // it is plain and ends with ':' or is one line of at most `listLabelMaxWords` words
  const blockText = (b: PdfBlock): string => kept.slice(b.start, b.end);
  const isLabel = (b: PdfBlock | undefined): boolean =>
    b !== undefined && b.kind === 'plain' && (blockText(b).endsWith(':') || (b.lines.length === 1 && wordsOf(blockText(b)).length <= cfg.listLabelMaxWords && cfg.listLabelMaxWords > 0));
  const labelOf = new Map<number, PdfBlock | null>();
  const labelBlocks = new Set<number>();
  blocks.forEach((b, k) => {
    if (b.kind !== 'item') return;
    const prev = blocks[k - 1];
    if (prev !== undefined && prev.kind === 'item') { labelOf.set(k, labelOf.get(k - 1) ?? null); return; }
    const lab = isLabel(prev) ? prev! : null;
    labelOf.set(k, lab);
    if (lab !== null) labelBlocks.add(lab.b);
  });

  // tables: from a block holding a line equal to a table header (that block included) to before the next list label or
  // heading
  const headers = new Set(cfg.tableHeaders);
  const inTable = new Set<number>();
  let open = false;
  for (const b of blocks) {
    if (b.kind === 'heading' || labelBlocks.has(b.b)) open = false;
    if (b.lines.some((i) => headers.has(lines[i]!.text.trim()))) open = true;
    if (open) inTable.add(b.b);
  }

  // Step (5): spans
  const spans: PdfSpan[] = [];
  let section: PdfHeading | null = null;
  let n = 0;
  for (const b of blocks) {
    if (b.kind === 'heading') {
      section = headingAt.get(b.lines[0]!)!;
      n += 1;
      spans.push({ n, page: b.page, start: b.start, end: b.end, kind: 'heading', block: b.b, nav: true, section: null, parent: null, table: false });
      continue;
    }
    let from = b.start;
    if (b.kind === 'item') {
      const m = ITEM_MARKER_RE.exec(kept.slice(b.start, b.end));
      if (m !== null) from = b.start + m[0].length;
    }
    const lab = labelOf.get(b.b) ?? null;
    for (const p of sentencePieces(kept, from, b.end)) {
      n += 1;
      spans.push({
        n, page: b.page, start: p.start, end: p.end, kind: b.kind === 'item' ? 'item' : 'line', block: b.b,
        nav: b.kind === 'nav', section,
        parent: b.kind === 'item' && lab !== null ? { start: lab.start, end: lab.end } : null,
        table: inTable.has(b.b),
      });
    }
  }
  return { lines, kinds, headings, blocks, spans, refusals };
}

/** The committed `S.<slug>.<page>.blocks.json`: every multi-line block with its page and offsets (stable JSON, a final newline). */
export const blocksJson = (s: Pick<PdfStructure, 'blocks'>, kept: string): string =>
  `${JSON.stringify({ blocks: s.blocks.filter((b) => b.lines.length > 1).map((b) => ({ page: b.page, start: b.start, end: b.end, lines: b.lines.length, text: kept.slice(b.start, b.end) })) }, null, 1)}\n`;

/** §9 M3: is a heading a "Phase Gate" heading: the lint phrase as whole words at the start of the title, in a phase chapter. */
export function isGateHeading(h: Pick<PdfHeading, 'title' | 'number'>, cfg: PdfTextConfig): boolean {
  if (h.number === null || !cfg.phaseChapters.some((c) => inRange({ number: h.number }, c))) return false;
  const t = entryTitleText(h);
  return t.startsWith(cfg.gateLintPhrase) && !/[\p{L}\p{N}]/u.test(t.charAt(cfg.gateLintPhrase.length));
}

/** The phase (index into `cfg.phaseChapters`) a span belongs to, or null (out of kind). */
export function phaseIndexOf(span: Pick<PdfSpan, 'section'>, cfg: PdfTextConfig): number | null {
  const i = cfg.phaseChapters.findIndex((c) => inRange(span.section, c));
  return i < 0 ? null : i;
}

/** A span may be cited by single-span edges only (section range `edgeOnlyRange`). */
export const edgeOnly = (span: Pick<PdfSpan, 'section'>, cfg: PdfTextConfig): boolean => inRange(span.section, cfg.edgeOnlyRange);
