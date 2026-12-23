/**
 * §3.2, §10 N-M7 and §10 minor 8: numbered spans of one page's `.txt` (made by `pageText`), by code.
 *
 * - One span per line; a line holding more than one sentence is split after `.`, `!` or `?` followed by a space. The title
 *   line (`# `) and heading lines (`## `) are never split.
 * - `start`/`end` are UTF-16 code units into the page's `.txt` (JavaScript string indices), so `text.slice(start, end)` is the
 *   span. The `# ` / `## ` / `- ` markers, the space after a sentence end and the line breaks are separators, never inside a span.
 * - `parent` (minor 8): for a `- ` item, the line directly before its list, if that line ends with `:`; otherwise null.
 * - `section`: the nearest preceding `## ` heading line (the "Contents" label is not a section).
 * - `nav`: code sets it, and a nav span is never cited: the title and heading lines, the "Contents" label and the list right
 *   after it, any line equal to a heading of the same page, and the page chrome before the title (for example the
 *   "Agile delivery" caption). `title` marks the title line: it is nav, and exempt from nav for `phase_of` only (N-M7).
 *
 * The locator (one grammar, tested): `S.gsm.<phase>.txt#<n>@<start>-<end>`. §3.2 wrote the file as `S.govuk-sm-<phase>.txt`;
 * §10 N-M1 and §11 R3-M5 name the files `S.gsm.<phase>.txt`, and §10 overrides §3, so the locator names the file that exists.
 *
 * §3.1: the page list, the source ids, the text files and the locator grammar come from the source config
 * (`source.ts`; `S.<slug>.<page>`). Every function takes it, with `govuk-sm` as the default, so an caller is
 * unchanged.
 */
import { assertBuilt, locatorReOf, sourceIdFor, textFileFor, type HandbookSource } from './source.js';
import { GOVUK_SM, GOVUK_SM_PAGES } from './sources/govuk-sm.js';

/** The `govuk-sm` pages, in page order: `GOVUK_SM.pages`. */
export const PHASES = Object.freeze([...GOVUK_SM_PAGES] as const);
export type Phase = (typeof GOVUK_SM_PAGES)[number];

/** The source id and the committed text file of a page. */
export const sourceIdOf = (page: Phase, src: HandbookSource = GOVUK_SM): string => sourceIdFor(src, page);
export const textFileOf = (page: Phase, src: HandbookSource = GOVUK_SM): string => textFileFor(src, page);

/** A whole line of the text, without its marker. */
export interface LineRef { start: number; end: number }
export type SpanKind = 'title' | 'heading' | 'item' | 'line';

export interface Span {
  /** 1-based, in text order. */
  n: number;
  page: string;
  start: number;
  end: number;
  /** The lead-in line of a list item (the line directly before the list, ending with `:`), or null. */
  parent: LineRef | null;
  /** The nearest preceding `## ` heading line, or null. */
  section: LineRef | null;
  nav: boolean;
  title: boolean;
  kind: SpanKind;
}

interface Line { start: number; cstart: number; end: number; kind: SpanKind }

function linesOf(text: string): Line[] {
  const out: Line[] = [];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl;
    if (end > pos) {
      const s = text.slice(pos, end);
      const kind: SpanKind = s.startsWith('## ') ? 'heading' : s.startsWith('# ') ? 'title' : s.startsWith('- ') ? 'item' : 'line';
      const mark = kind === 'heading' ? 3 : kind === 'title' || kind === 'item' ? 2 : 0;
      if (end > pos + mark) out.push({ start: pos, cstart: pos + mark, end, kind });
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return out;
}

/**
 * §2.2: does the text in [from, end) end with one of the `noSentenceBreakAfter` entries (`...`, `vs.`)? An entry that
 * starts with a letter or digit must start a word there (no letter or digit right before it). An empty list: never.
 */
export function endsWithNoBreak(text: string, from: number, end: number, list: readonly string[]): boolean {
  for (const w of list) {
    const at = end - w.length;
    if (w === '' || at < from || text.slice(at, end) !== w) continue;
    if (/^[\p{L}\p{N}]/u.test(w) && at > from && /[\p{L}\p{N}]/u.test(text[at - 1]!)) continue;
    return true;
  }
  return false;
}

/**
 * Sentence pieces of one line's content: split after `.`, `!` or `?` followed by a space (the space is a separator),
 * except right after a `noSentenceBreakAfter` entry of the source.
 */
function sentencePieces(text: string, from: number, to: number, noBreak: readonly string[] = []): LineRef[] {
  const out: LineRef[] = [];
  let s = from;
  for (let i = from; i < to - 1; i++) {
    const c = text[i];
    if ((c === '.' || c === '!' || c === '?') && text[i + 1] === ' ' && !endsWithNoBreak(text, s, i + 1, noBreak)) {
      out.push({ start: s, end: i + 1 });
      let j = i + 1;
      while (j < to && text[j] === ' ') j += 1;
      s = j;
      i = j - 1;
    }
  }
  if (s < to) out.push({ start: s, end: to });
  return out;
}

export function offsetSpans(text: string, page: string, src: HandbookSource = GOVUK_SM): Span[] {
  // §9 M1 (nested items) is not built: a config that asks for it throws here
  assertBuilt(src);
  const noBreak = src.noSentenceBreakAfter ?? [];
  const lines = linesOf(text);
  const content = (l: Line): string => text.slice(l.cstart, l.end);
  const headingTexts = new Set(lines.filter((l) => l.kind === 'heading' || l.kind === 'title').map(content));
  const titleAt = lines.findIndex((l) => l.kind === 'title');

  // the "Contents" label and the item run right after it
  const contentsNav = new Set<number>();
  lines.forEach((l, i) => {
    if (content(l) !== 'Contents') return;
    contentsNav.add(i);
    for (let j = i + 1; j < lines.length && lines[j]!.kind === 'item'; j++) contentsNav.add(j);
  });

  const spans: Span[] = [];
  let section: LineRef | null = null;
  let parent: LineRef | null = null;
  let n = 0;
  lines.forEach((l, i) => {
    // the "Contents" label is page navigation, not a section of the text
    if (l.kind === 'heading' && content(l) !== 'Contents') section = { start: l.cstart, end: l.end };
    if (l.kind === 'item') {
      const prev = lines[i - 1];
      // the first item of a list: its lead-in is the line directly before it, if that line ends with ':'
      if (prev === undefined || prev.kind !== 'item') parent = prev !== undefined && prev.kind === 'line' && content(prev).endsWith(':') ? { start: prev.cstart, end: prev.end } : null;
    } else parent = null;
    const isTitle = l.kind === 'title';
    const nav = isTitle || l.kind === 'heading' || contentsNav.has(i) || headingTexts.has(content(l)) || (titleAt >= 0 && i < titleAt);
    const pieces = isTitle || l.kind === 'heading' ? [{ start: l.cstart, end: l.end }] : sentencePieces(text, l.cstart, l.end, noBreak);
    for (const p of pieces) {
      n += 1;
      spans.push({
        n, page, start: p.start, end: p.end,
        parent: l.kind === 'item' ? parent : null,
        section: l.kind === 'heading' || isTitle ? null : section,
        nav, title: isTitle, kind: l.kind,
      });
    }
  });
  return spans;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The locator grammar

/**
 * The `govuk-sm` locator grammar, written out.
 */
export const LOCATOR_RE = /^S\.gsm\.(discovery|alpha|beta|live)\.txt#([1-9][0-9]*)@(0|[1-9][0-9]*)-([1-9][0-9]*)$/;

const locatorRe = (src: HandbookSource): RegExp => (src.id === GOVUK_SM.id ? LOCATOR_RE : locatorReOf(src));

export interface Locator { page: Phase; n: number; start: number; end: number }

export const formatLocator = (page: Phase, span: Pick<Span, 'n' | 'start' | 'end'>, src: HandbookSource = GOVUK_SM): string => `${textFileOf(page, src)}#${span.n}@${span.start}-${span.end}`;

/** The parts of a locator, or null when it does not match the grammar (or `start` is not before `end`). */
export function parseLocator(s: string, src: HandbookSource = GOVUK_SM): Locator | null {
  const m = locatorRe(src).exec(s);
  if (m === null) return null;
  const start = Number(m[3]);
  const end = Number(m[4]);
  if (!(start < end)) return null;
  return { page: m[1] as Phase, n: Number(m[2]), start, end };
}
