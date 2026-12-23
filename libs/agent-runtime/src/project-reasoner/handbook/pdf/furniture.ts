/**
 * §10.1 steps (1) and (2), pure: read the Contents and check the footer string on the RAW PDFKit text (the output of
 * `HB/tools/pdf-text.swift`), then remove page furniture by POSITION, which gives the kept text.
 *
 * The kept text is the raw text with the furniture lines (and only those) taken out, line breaks included: no line is
 * rewritten, nothing is inserted. Page marker lines `⟦page N⟧` are kept and are never a span. No line is dropped
 * because of how often it repeats.
 */
import { PRIVATE_USE_RE, type PdfRefusal, type PdfTextConfig } from './config.js';

export const PAGE_MARKER_RE = /^⟦page ([1-9][0-9]*)⟧$/u;

/** One line of a text: `[start, end)` into it (no line break), its 0-based index, and the PDF page it is on (0 before the first marker). */
export interface TextLine { i: number; start: number; end: number; text: string; page: number; marker: boolean }

export function textLines(text: string): TextLine[] {
  const out: TextLine[] = [];
  let pos = 0;
  let page = 0;
  let i = 0;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl;
    const s = text.slice(pos, end);
    const m = PAGE_MARKER_RE.exec(s);
    if (m !== null) page = Number(m[1]);
    // every line, the last (possibly empty) one included, so `lines.map(text).join('\n')` is the text again
    out.push({ i, start: pos, end, text: s, page, marker: m !== null });
    i += 1;
    if (nl < 0) break;
    pos = nl + 1;
  }
  return out;
}

/** The lines of each page (marker excluded), by page number. */
export function linesByPage(lines: readonly TextLine[]): Map<number, TextLine[]> {
  const out = new Map<number, TextLine[]>();
  for (const l of lines) {
    if (l.marker || l.page === 0) continue;
    const xs = out.get(l.page) ?? [];
    xs.push(l);
    out.set(l.page, xs);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The Contents

export type EntryKind = 'numbered' | 'appendix' | 'other';
export interface ContentsEntry { title: string; number: string | null; kind: EntryKind; page: number }
export interface Contents { pages: number[]; entries: ContentsEntry[] }

/** An entry line: `<title><dot leader of 2+ dots><page label>`; the dots and the label are cut off. */
const ENTRY_RE = /^(.+?)[\s.]*\.{2,}[\s.]*([A-Z] - [0-9]+|[0-9]+|[IVXLCivxlc]+)\s*$/u;
/** `<digits>(.<digits>)*` or `<one letter A-G>.<digits>`, then a space. */
const NUMBERED_RE = /^([0-9]+(?:\.[0-9]+)*|[A-G]\.[0-9]+(?:\.[0-9]+)*) /u;
const APPENDIX_RE = /^Appendix [A-G]:/u;

const firstNonEmpty = (ls: readonly TextLine[]): TextLine | undefined => ls.find((l) => l.text.trim() !== '');

export function readContents(raw: string, cfg: PdfTextConfig): Contents {
  const byPage = linesByPage(textLines(raw));
  const pages: number[] = [];
  const entries: ContentsEntry[] = [];
  for (const [page, ls] of byPage) {
    if (firstNonEmpty(ls)?.text.trim() !== cfg.contentsLabel) continue;
    pages.push(page);
    for (const l of ls) {
      const m = ENTRY_RE.exec(l.text.trim());
      if (m === null) continue;
      const title = m[1]!.trim();
      const num = NUMBERED_RE.exec(title);
      const kind: EntryKind = num !== null ? 'numbered' : APPENDIX_RE.test(title) ? 'appendix' : 'other';
      entries.push({ title, number: num === null ? null : num[1]!, kind, page });
    }
  }
  return { pages, entries };
}

/** The title of a numbered entry without its number (`5.5 Phase Gate RfP` -> `Phase Gate RfP`). */
export const entryTitleText = (e: Pick<ContentsEntry, 'title' | 'number'>): string => (e.number === null ? e.title : e.title.slice(e.number.length + 1));

/** §9 B1: the running-header forms of the Contents: `<N>. <title>` for a chapter entry `<N> <title>`, every appendix entry, the label. */
export function runningHeaders(c: Contents, cfg: PdfTextConfig): Set<string> {
  const out = new Set<string>([cfg.contentsLabel]);
  for (const e of c.entries) {
    if (e.kind === 'appendix') out.add(e.title);
    if (e.kind === 'numbered' && e.number !== null && /^[0-9]+$/u.test(e.number)) out.add(`${e.number}. ${entryTitleText(e)}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The footer string

export interface FooterStats {
  /** Pages with a line holding the footer string. */
  pages: number;
  /** The most pages on which the footer string extended by one character on the left / on the right occurs in a line. */
  maxLeft: number;
  maxRight: number;
}

export function footerStats(raw: string, footer: string): FooterStats {
  const byPage = linesByPage(textLines(raw));
  let pages = 0;
  const left = new Map<string, number>();
  const right = new Map<string, number>();
  for (const ls of byPage.values()) {
    const l = new Set<string>();
    const r = new Set<string>();
    let any = false;
    for (const line of ls) {
      let at = line.text.indexOf(footer);
      while (at >= 0) {
        any = true;
        // one CODE POINT on either side
        const before = Array.from(line.text.slice(0, at)).pop();
        const after = Array.from(line.text.slice(at + footer.length))[0];
        if (before !== undefined) l.add(before);
        if (after !== undefined) r.add(after);
        at = line.text.indexOf(footer, at + 1);
      }
    }
    if (any) pages += 1;
    for (const c of l) left.set(c, (left.get(c) ?? 0) + 1);
    for (const c of r) right.set(c, (right.get(c) ?? 0) + 1);
  }
  const max = (m: Map<string, number>): number => Math.max(0, ...m.values());
  return { pages, maxLeft: max(left), maxRight: max(right) };
}

/** §10.2: the footer string is on `footerMinPages`+ pages and is maximal (one more character either side is on fewer). */
export function footerRefusals(raw: string, cfg: PdfTextConfig): PdfRefusal[] {
  const st = footerStats(raw, cfg.footerString);
  const out: PdfRefusal[] = [];
  if (st.pages < cfg.footerMinPages) out.push({ id: 'hb.furniture_footer', page: null, detail: `the footer string is on ${st.pages} pages (< ${cfg.footerMinPages})` });
  if (st.maxLeft >= cfg.footerMinPages || st.maxRight >= cfg.footerMinPages) out.push({ id: 'hb.furniture_footer', page: null, detail: `the footer string is not maximal (one more character: left ${st.maxLeft}, right ${st.maxRight} pages)` });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Furniture

export type FurnitureRule = 'running_header' | 'footer_zone' | 'blank_page';
/** One dropped line: its page, its 0-based line index in the RAW text, its text (verbatim), and the rule. */
export interface FurnitureLine { page: number; rawLine: number; text: string; rule: FurnitureRule }

export interface FurnitureResult {
  kept: string;
  furniture: FurnitureLine[];
  /** Pages that lost a footer zone, with the zone's non-empty line count. */
  zones: { page: number; lines: number }[];
  refusals: PdfRefusal[];
  contents: Contents;
}

/** `^(A -)?[0-9]+$` or `^[IVXLC]+$`. */
export const PAGE_LABEL_RE = /^(?:A - )?[0-9]+$|^[IVXLC]+$/u;

/** §9 B1 / §10.2: the word characters of a zone apart from the footer string, page labels and every `Guide` (also inside a token). */
export function zoneWordChars(lines: readonly string[], footer: string): number {
  let n = 0;
  for (const raw of lines) {
    const t = raw.trim();
    if (PAGE_LABEL_RE.test(t)) continue;
    const rest = t.split(footer).join(' ').split('Guide').join(' ').replace(/A - (?=[0-9])/gu, ' ');
    for (const tok of rest.split(/\s+/u)) {
      if (tok === '' || /^[0-9]+$/u.test(tok) || /^[IVXLC]+$/u.test(tok)) continue;
      n += (tok.match(/[\p{L}\p{N}]/gu) ?? []).length;
    }
  }
  return n;
}

const ZONE_MAX_LINES = 4;
const ZONE_MAX_WORD_CHARS = 6;
const ZONE_BEFORE_MAX = 2;

/**
 * `pdfFurniture`: §10.1 steps (1) and (2). Reads the Contents and checks the footer string on the RAW text, then drops, per page:
 * the running header, the footer zone, the blank-page literal. A refused zone is listed and NOT dropped.
 */
export function pdfFurniture(raw: string, cfg: PdfTextConfig): FurnitureResult {
  const contents = readContents(raw, cfg);
  const refusals: PdfRefusal[] = [...footerRefusals(raw, cfg)];
  const headers = runningHeaders(contents, cfg);
  const lines = textLines(raw);
  const drop = new Map<number, FurnitureRule>();
  const zones: { page: number; lines: number }[] = [];
  for (const [page, ls] of linesByPage(lines)) {
    const first = firstNonEmpty(ls);
    if (first !== undefined && headers.has(first.text.trim())) drop.set(first.i, 'running_header');
    for (const l of ls) if (l.text.trim() === cfg.blankPageLiteral) drop.set(l.i, 'blank_page');
    let at = -1;
    for (let k = ls.length - 1; k >= 0; k--) if (ls[k]!.text.includes(cfg.footerString)) { at = k; break; }
    if (at < 0) continue;
    const zone: TextLine[] = ls.slice(at);
    // up to two lines directly before the footer line, each only a page label or exactly `Guide`
    let before = 0;
    for (let k = at - 1; k >= 0 && before < ZONE_BEFORE_MAX; k--) {
      const t = ls[k]!.text.trim();
      if (!(PAGE_LABEL_RE.test(t) || t === 'Guide')) break;
      zone.unshift(ls[k]!);
      before += 1;
    }
    const nonEmpty = zone.filter((l) => l.text.trim() !== '');
    const words = zoneWordChars(nonEmpty.map((l) => l.text), cfg.footerString);
    if (nonEmpty.length > ZONE_MAX_LINES || words > ZONE_MAX_WORD_CHARS) {
      refusals.push({ id: 'hb.furniture_zone', page, detail: `zone of ${nonEmpty.length} lines, ${words} word characters` });
      continue;
    }
    for (const l of zone) if (!drop.has(l.i)) drop.set(l.i, 'footer_zone');
    zones.push({ page, lines: nonEmpty.length });
  }
  const furniture: FurnitureLine[] = [];
  const keptLines: string[] = [];
  for (const l of lines) {
    const rule = drop.get(l.i);
    if (rule === undefined) keptLines.push(l.text);
    else furniture.push({ page: l.page, rawLine: l.i, text: l.text, rule });
  }
  return { kept: keptLines.join('\n'), furniture, zones, refusals, contents };
}

/**
 * The raw text again, from the committed kept text and furniture list (each furniture line put back at its raw line index).
 * `pdfFurniture(rawFromKept(k, f))` must give `k` and `f` back: the furniture list is complete and every listed line is furniture.
 */
export function rawFromKept(kept: string, furniture: readonly FurnitureLine[]): string {
  const keptLines = kept.split('\n');
  const total = keptLines.length + furniture.length;
  const at = new Map(furniture.map((f) => [f.rawLine, f.text]));
  const out: string[] = [];
  let k = 0;
  for (let i = 0; i < total; i++) out.push(at.get(i) ?? keptLines[k++] ?? '');
  return out.join('\n');
}

/** The committed `S.<slug>.<page>.furniture.json` (stable JSON, a final newline). */
export const furnitureJson = (r: Pick<FurnitureResult, 'furniture'>): string => `${JSON.stringify({ furniture: r.furniture }, null, 1)}\n`;

/** True when the line is only private-use characters (PM²'s lone U+F052 tick): never a span. */
export const onlyPrivateUse = (s: string): boolean => {
  const t = s.trim();
  return t !== '' && Array.from(t).every((c) => PRIVATE_USE_RE.test(c));
};
