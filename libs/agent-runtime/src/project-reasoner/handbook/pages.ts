/**
 * One page as the compiler, the reader and the prompts see it (pure; no file is read here).
 *
 * A page is its `.txt` (made by `pageText`) cut into the spans of `offsetSpans`. A UNIT is a non-nav span plus its
 * lead-in (the line directly before its list, if it ends with `:`) plus its section heading. The title span is nav
 * and is never a unit; it is only quoted by the `phase_of` row.
 *
 * Ids used by the prompts: a unit is cited as `<page>#<n>` (n = the span number); a heading is `H<n>` and a lead-in line is
 * `L<n>`, where n is the number of the heading span, or of the FIRST sentence span of the lead-in line.
 *
 * §3.1: a `PageDoc` carries its source config (`source`), so every stage that is handed docs reads the prefixes, the
 * phases, the phase words and the naming from it. Every function here takes the config, with `govuk-sm` as the
 * default.
 */
import { endsWithNoBreak, formatLocator, offsetSpans, sourceIdOf, type LineRef, type Phase, type Span, type SpanKind } from './spans.js';
import { assertBuilt, phaseIdOf, phaseOfWord, phaseWordReOf, unitRefReOf, type HandbookSource } from './source.js';
import { GOVUK_SM } from './sources/govuk-sm.js';
import { pdfPageDoc, type PdfDerived, type PdfDocInfo, type PdfUnitInfo } from './pdf/doc.js';

export type PhaseId = `gsm.${Phase}`;
export const phaseId = (p: Phase, src: HandbookSource = GOVUK_SM): PhaseId => phaseIdOf(src, p) as PhaseId;
/** The phase ids of a source, in its phase order. */
export const phaseIdsFor = (src: HandbookSource): readonly PhaseId[] => Object.freeze(src.phases.map((p) => phaseIdOf(src, p.name) as PhaseId));
export const PHASE_IDS: readonly PhaseId[] = phaseIdsFor(GOVUK_SM);
/** The page slug of a phase id, or null when the id is not one of the source's. */
export const phaseOfId = (id: string, src: HandbookSource = GOVUK_SM): Phase | null => (src.phases.find((p) => phaseIdOf(src, p.name) === id)?.name as Phase | undefined) ?? null;
/** The phase word of a phase id (`gsm.alpha` -> `alpha`). */
export const phaseWord = (id: PhaseId, src: HandbookSource = GOVUK_SM): Phase => id.slice(src.prefix.length) as Phase;
/** The source config of a set of page docs (every doc of one run carries the same one). */
export function sourceOfDocs(docs: Readonly<Partial<Record<Phase, PageDoc>>>): HandbookSource {
  const first = Object.values(docs).find((d): d is PageDoc => d !== undefined);
  return first === undefined ? GOVUK_SM : srcOf(first);
}

export interface PageUnit {
  page: Phase;
  n: number;
  /** `S.gsm.<page>.txt#<n>@<start>-<end>` */
  locator: string;
  sourceId: string;
  start: number;
  end: number;
  kind: SpanKind;
  /** The span text, `text.slice(start, end)`. */
  span: string;
  leadIn: string | null;
  leadInRef: LineRef | null;
  /** `L<n>` id of the lead-in line, or null. */
  leadInId: number | null;
  section: string | null;
  /** `H<n>` id of the section heading, or null. */
  sectionId: number | null;
  /** The whole unit as `unitAt` gives it: the lead-in (if any), a space, then the span. */
  unit: string;
  /** Present for a PDF source only (`pdf/doc.ts`): the PDF page, the phase, edges-only, table and gate marks. */
  pdf?: PdfUnitInfo;
}

export interface PageDoc {
  page: Phase;
  text: string;
  title: string;
  titleSpan: Span;
  spans: Span[];
  units: PageUnit[];
  unitByN: ReadonlyMap<number, PageUnit>;
  /** Heading spans (H ids), by span number. */
  headings: ReadonlyMap<number, string>;
  /** Lead-in lines (L ids): the line text and the numbers of its sentence spans. */
  leadIns: ReadonlyMap<number, { text: string; spans: number[] }>;
  /** §3.1: the source config the page belongs to (`pageDoc` always sets it; absent reads as `govuk-sm`, `srcOf`). */
  source?: HandbookSource;
  /** Present for a PDF source only: its pypdf pages (the V1 cross-extractor check), page markers and gate headings. */
  pdf?: PdfDocInfo;
}

/** The source config of one page doc. */
export const srcOf = (doc: Pick<PageDoc, 'source'>): HandbookSource => doc.source ?? GOVUK_SM;

/**
 * The phase a unit belongs to, as a phase NAME: the page for the sources (a phase per page); for a PDF source the
 * phase of its chapter range, or null when the unit is out of kind.
 */
export const unitPhaseName = (u: Pick<PageUnit, 'page' | 'pdf'>): string | null => (u.pdf === undefined ? u.page : u.pdf.phase);

export function pageDoc(page: Phase, text: string, src: HandbookSource = GOVUK_SM, derived?: PdfDerived): PageDoc {
  // A PDF source's one page is built from the P1 structure (`pdf/doc.ts`); the HTML path below is unchanged
  if (src.pdf !== undefined) { assertBuilt(src); return pdfPageDoc(page, text, src, derived); }
  const spans = offsetSpans(text, page, src);
  const titleSpan = spans.find((s) => s.title);
  if (titleSpan === undefined) throw new Error(`pageDoc: the ${page} text has no title line ("# ")`);
  const firstSpanAt = new Map<number, number>();
  for (const s of spans) if (!firstSpanAt.has(s.start)) firstSpanAt.set(s.start, s.n);
  const headings = new Map<number, string>();
  for (const s of spans) if (s.kind === 'heading') headings.set(s.n, text.slice(s.start, s.end));
  const leadIns = new Map<number, { text: string; spans: number[] }>();
  const units: PageUnit[] = [];
  for (const s of spans) {
    if (s.nav) continue;
    const leadIn = s.parent === null ? null : text.slice(s.parent.start, s.parent.end);
    const leadInId = s.parent === null ? null : firstSpanAt.get(s.parent.start) ?? null;
    if (s.parent !== null && leadInId !== null && !leadIns.has(leadInId)) {
      const p = s.parent;
      leadIns.set(leadInId, { text: leadIn ?? '', spans: spans.filter((x) => x.start >= p.start && x.end <= p.end && x.kind === 'line').map((x) => x.n) });
    }
    const span = text.slice(s.start, s.end);
    units.push({
      page, n: s.n, locator: formatLocator(page, s, src), sourceId: sourceIdOf(page, src), start: s.start, end: s.end, kind: s.kind,
      span, leadIn, leadInRef: s.parent, leadInId,
      section: s.section === null ? null : text.slice(s.section.start, s.section.end),
      sectionId: s.section === null ? null : firstSpanAt.get(s.section.start) ?? null,
      unit: leadIn === null ? span : `${leadIn} ${span}`,
    });
  }
  return {
    page, text, title: text.slice(titleSpan.start, titleSpan.end), titleSpan, spans, units,
    unitByN: new Map(units.map((u) => [u.n, u])), headings, leadIns, source: src,
  };
}

export const pageDocs = (texts: Readonly<Record<Phase, string>>, src: HandbookSource = GOVUK_SM, derived?: PdfDerived): Record<Phase, PageDoc> =>
  Object.fromEntries((src.pages as readonly Phase[]).map((p) => [p, pageDoc(p, texts[p], src, derived)])) as Record<Phase, PageDoc>;

// ---------------------------------------------------------------------------------------------------------------------------
// unit references `<page>#<n>`

/** The `govuk-sm` unit reference grammar (`unitRefReOf(GOVUK_SM)`: `^(discovery|alpha|beta|live)#([1-9][0-9]*)$`). */
export const UNIT_REF_RE = unitRefReOf(GOVUK_SM);
export const unitRef = (page: Phase, n: number): string => `${page}#${n}`;
export function parseUnitRef(s: unknown, src: HandbookSource = GOVUK_SM): { page: Phase; n: number } | null {
  if (typeof s !== 'string') return null;
  const m = (src.id === GOVUK_SM.id ? UNIT_REF_RE : unitRefReOf(src)).exec(s);
  return m === null ? null : { page: m[1] as Phase, n: Number(m[2]) };
}

// ---------------------------------------------------------------------------------------------------------------------------
// small text helpers (offsets are local to the string given)

export interface Piece { start: number; end: number }

/**
 * The sentences of a string, by the span rule: split after `.`, `!` or `?` followed by a space, except right after
 * one of the source's `noSentenceBreakAfter` entries.
 */
export function sentencesOf(s: string, src?: Pick<HandbookSource, 'noSentenceBreakAfter'>): Piece[] {
  const noBreak = src?.noSentenceBreakAfter ?? [];
  const out: Piece[] = [];
  let from = 0;
  for (let i = 0; i < s.length - 1; i++) {
    const c = s[i];
    if ((c === '.' || c === '!' || c === '?') && s[i + 1] === ' ' && !endsWithNoBreak(s, from, i + 1, noBreak)) {
      out.push({ start: from, end: i + 1 });
      let j = i + 1;
      while (j < s.length && s[j] === ' ') j += 1;
      from = j;
      i = j - 1;
    }
  }
  if (from < s.length) out.push({ start: from, end: s.length });
  return out;
}

/** The whitespace-separated words of a string, with their offsets. */
export function tokensOf(s: string): Piece[] {
  const out: Piece[] = [];
  for (const m of s.matchAll(/\S+/g)) { const at = m.index ?? 0; out.push({ start: at, end: at + m[0].length }); }
  return out;
}

/**
 * Each phase word of the source in a string, as a whole word (`govuk-sm`: "discovery", "alpha", "beta", "live", any case), with
 * the phase it names.
 */
export function phaseWordsIn(s: string, src: HandbookSource = GOVUK_SM): Array<Piece & { phase: Phase }> {
  const out: Array<Piece & { phase: Phase }> = [];
  for (const m of s.matchAll(phaseWordReOf(src))) {
    const at = m.index ?? 0;
    out.push({ start: at, end: at + m[0].length, phase: phaseOfWord(src, m[1]!) as Phase });
  }
  return out;
}

export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
