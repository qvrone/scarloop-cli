/**
 * pure: the ONE page doc of a PDF source, built from the P1 structure (`pdfStructure` on the kept text), so the
 * compiler (V0/V1) and V3 run on it unchanged in shape.
 *
 * - The kept text alone has lost the Contents label, so the Contents are read from the RAW text rebuilt from the kept
 *   text and the committed furniture list. The furniture and the pypdf pages are therefore inputs (`PdfDerived`); a
 *   PDF page doc cannot be built without them.
 * - Spans and units: every P1 span is a span; headings are nav; every non-nav span is a unit. Each unit carries `pdf`: its PDF
 *   page, its phase (from the chapter section range, null when out of kind), whether it is in the edges-only range 3.2, a table
 *   span, or a "Phase Gate" section sentence. V1 reads these; nothing here refuses.
 * - The title span is the heading of the first phase chapter ("5 Initiating Phase"). P2b decides the `phase_of` quotes (one per
 *   chapter heading); nothing in P2a ships.
 */
import type { LineRef, Phase, Span } from '../spans.js';
import { formatLocator, sourceIdOf } from '../spans.js';
import type { HandbookSource } from '../source.js';
import type { PageDoc, PageUnit } from '../pages.js';
import { PAGE_MARKER_RE, rawFromKept, readContents, textLines, type FurnitureLine } from './furniture.js';
import { edgeOnly, inRange, isGateHeading, pdfStructure, phaseIndexOf, type PdfStructure } from './structure.js';
import type { PypdfPages } from './cross.js';

/** The committed derived files a PDF page doc is built with. */
export interface PdfDerived { furniture: readonly FurnitureLine[]; pypdf: PypdfPages }

/** What a unit of a PDF source carries for V1 and V3. */
export interface PdfUnitInfo {
  /** The PDF page (from the nearest preceding page marker). */
  page: number;
  /** The PDF page of the lead-in (label) block, or null. */
  leadInPage: number | null;
  /** The phase name (`initiating` …) of the chapter range the span is in, or null: out of kind. */
  phase: string | null;
  /** In section range `edgeOnlyRange` (3.2): may be cited by single-span edges only. */
  edgeOnly: boolean;
  /** §10.5: a table span; may be `unsure` only. */
  table: boolean;
  /** The number of the "Phase Gate" section the span is in (5.5, 6.9, 7.6), or null. */
  gate: string | null;
  /** The section heading's number, or null. */
  sectionNumber: string | null;
  /** §12.1: the unit is an `item` and the ONLY span of its item block (`PdfSpan.block`). No span is renumbered or re-marked. */
  wholeItem: boolean;
}

/** What a PDF page doc carries beyond the doc. */
export interface PdfDocInfo {
  pypdf: PypdfPages;
  /** The page-marker offsets, in text order: the page of an offset is the last marker at or before it. */
  markers: { start: number; page: number }[];
  /** The "Phase Gate" headings (number, PDF page, the heading span n). */
  gates: { number: string; page: number; n: number }[];
  /** §12.7: each phase chapter's heading span, in phase order (the `phase_of` quote and locator). */
  chapters: { phase: string; span: Span }[];
  /** The P1 structure's refusals (headings from the Contents). */
  refusals: PdfStructure['refusals'];
}

/** The PDF page of an offset of the kept text. */
export function pageAtOffset(info: Pick<PdfDocInfo, 'markers'>, offset: number): number {
  let page = 0;
  for (const m of info.markers) { if (m.start > offset) break; page = m.page; }
  return page;
}

export function pdfPageDoc(page: Phase, kept: string, src: HandbookSource, derived: PdfDerived | undefined): PageDoc {
  const cfg = src.pdf;
  if (cfg === undefined) throw new Error(`pdfPageDoc: ${src.id} is not a PDF source`);
  if (derived === undefined) throw new Error(`pdfPageDoc: ${src.id} needs its committed furniture and pypdf files (PdfDerived)`);
  const contents = readContents(rawFromKept(kept, derived.furniture), cfg);
  const st = pdfStructure(kept, contents, cfg);
  const markers = textLines(kept).filter((l) => l.marker).map((l) => ({ start: l.start, page: Number(PAGE_MARKER_RE.exec(l.text)![1]) }));
  const gateHeads = st.headings.filter((h) => isGateHeading(h, cfg));
  const headingSpanN = new Map<number, number>();
  for (const s of st.spans) if (s.kind === 'heading') headingSpanN.set(s.start, s.n);

  const spans: Span[] = st.spans.map((s) => ({
    n: s.n, page, start: s.start, end: s.end,
    parent: s.parent as LineRef | null,
    section: s.section === null ? null : { start: s.section.start, end: s.section.end },
    nav: s.nav || s.kind === 'heading', title: false, kind: s.kind,
  }));
  const firstChapter = cfg.phaseChapters[0];
  const titleHead = st.headings.find((h) => h.number === firstChapter);
  const titleSpan = titleHead === undefined ? undefined : spans.find((s) => s.start === titleHead.start && s.kind === 'heading');
  if (titleSpan === undefined) throw new Error(`pdfPageDoc: no heading of chapter ${String(firstChapter)} (the title span)`);

  const firstSpanAt = new Map<number, number>();
  for (const s of spans) if (!firstSpanAt.has(s.start)) firstSpanAt.set(s.start, s.n);
  const headings = new Map<number, string>();
  for (const s of spans) if (s.kind === 'heading') headings.set(s.n, kept.slice(s.start, s.end));
  const leadIns = new Map<number, { text: string; spans: number[] }>();
  const info = { markers };
  // §12.1: the number of spans of each block (a whole item is the only span of its item block)
  const spansInBlock = new Map<number, number>();
  for (const s of st.spans) spansInBlock.set(s.block, (spansInBlock.get(s.block) ?? 0) + 1);
  const units: PageUnit[] = [];
  st.spans.forEach((ps, i) => {
    const s = spans[i]!;
    if (s.nav) return;
    const leadIn = s.parent === null ? null : kept.slice(s.parent.start, s.parent.end);
    const leadInId = s.parent === null ? null : firstSpanAt.get(s.parent.start) ?? null;
    if (s.parent !== null && leadInId !== null && !leadIns.has(leadInId)) {
      const p = s.parent;
      leadIns.set(leadInId, { text: leadIn ?? '', spans: spans.filter((x) => x.start >= p.start && x.end <= p.end && x.kind === 'line').map((x) => x.n) });
    }
    const pi = phaseIndexOf(ps, cfg);
    const gate = gateHeads.find((h) => inRange(ps.section, h.number!));
    const span = kept.slice(s.start, s.end);
    const pdf: PdfUnitInfo = {
      page: ps.page,
      leadInPage: s.parent === null ? null : pageAtOffset(info, s.parent.start),
      phase: pi === null ? null : src.phases[pi]!.name,
      edgeOnly: edgeOnly(ps, cfg),
      table: ps.table,
      gate: gate === undefined ? null : gate.number,
      sectionNumber: ps.section?.number ?? null,
      wholeItem: ps.kind === 'item' && spansInBlock.get(ps.block) === 1,
    };
    units.push({
      page, n: s.n, locator: formatLocator(page, s, src), sourceId: sourceIdOf(page, src), start: s.start, end: s.end, kind: s.kind,
      span, leadIn, leadInRef: s.parent, leadInId,
      section: s.section === null ? null : kept.slice(s.section.start, s.section.end),
      sectionId: s.section === null ? null : headingSpanN.get(s.section.start) ?? null,
      unit: leadIn === null ? span : `${leadIn} ${span}`,
      pdf,
    });
  });
  const pdfInfo: PdfDocInfo = {
    pypdf: derived.pypdf, markers,
    gates: gateHeads.map((h) => ({ number: h.number!, page: h.page, n: headingSpanN.get(h.start)! })),
    chapters: cfg.phaseChapters.map((c, i) => {
      const h = st.headings.find((x) => x.number === c);
      const sp = h === undefined ? undefined : spans.find((x) => x.start === h.start && x.kind === 'heading');
      if (sp === undefined) throw new Error(`pdfPageDoc: no heading of chapter ${String(c)}`);
      return { phase: src.phases[i]!.name, span: sp };
    }),
    refusals: st.refusals,
  };
  return {
    page, text: kept, title: kept.slice(titleSpan.start, titleSpan.end), titleSpan, spans, units,
    unitByN: new Map(units.map((u) => [u.n, u])), headings, leadIns, source: src, pdf: pdfInfo,
  };
}
