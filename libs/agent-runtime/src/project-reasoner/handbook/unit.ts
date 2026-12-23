/**
 * §3.2 "the unit of meaning" and §3.8: the span plus its lead-in plus its section heading, cut from a page's `.txt`
 * by the offsets of a locator. Pure: the text comes from a resolver passed in by the caller, never read here.
 */
import { offsetSpans, parseLocator, type Span } from './spans.js';

/**
 * What a resolver says about a source id's text: `ok` with the text, `missing` (not on this machine) or `changed`
 * (its sha256 is not the pinned one, so nothing is shown). A string status, so no boolean narrowing is needed.
 */
export type SourceTextLookup = { status: 'ok'; text: string } | { status: 'missing' } | { status: 'changed' };
export type TextResolver = (sourceId: string) => SourceTextLookup;

export const TEXT_MISSING_LINE = 'source text not on this machine';
export const TEXT_CHANGED_LINE = 'source text changed: not shown';

export interface UnitText {
  status: 'ok';
  span: string;
  leadIn: string | null;
  section: string | null;
  /** The whole unit: the lead-in (if any), a space, then the span. */
  unit: string;
  title: boolean;
}
export type UnitLookup = UnitText | { status: 'bad_locator' } | { status: 'mismatch' };

let cache: { text: string; page: string; spans: Span[] } | null = null;
const spansFor = (text: string, page: string): Span[] => {
  if (cache === null || cache.text !== text || cache.page !== page) cache = { text, page, spans: offsetSpans(text, page) };
  return cache.spans;
};

/** The unit a locator points at. `mismatch` when the text's span `n` does not have the locator's offsets (the text moved). */
export function unitAt(text: string, locator: string): UnitLookup {
  const loc = parseLocator(locator);
  if (loc === null) return { status: 'bad_locator' };
  const s = spansFor(text, loc.page).find((x) => x.n === loc.n);
  if (s === undefined || s.start !== loc.start || s.end !== loc.end) return { status: 'mismatch' };
  const span = text.slice(s.start, s.end);
  const leadIn = s.parent === null ? null : text.slice(s.parent.start, s.parent.end);
  const section = s.section === null ? null : text.slice(s.section.start, s.section.end);
  return { status: 'ok', span, leadIn, section, unit: leadIn === null ? span : `${leadIn} ${span}`, title: s.title };
}

/** The lines `why` and the card print for a handbook-sourced row: the unit cut from the text, or one line saying why not. */
export function unitLines(texts: TextResolver | undefined, sourceId: string, locator: string): string[] {
  if (texts === undefined) return [TEXT_MISSING_LINE];
  const t = texts(sourceId);
  if (t.status === 'missing') return [TEXT_MISSING_LINE];
  if (t.status === 'changed') return [TEXT_CHANGED_LINE];
  if (t.status !== 'ok') return [TEXT_MISSING_LINE];
  const u = unitAt(t.text, locator);
  if (u.status !== 'ok') return [TEXT_CHANGED_LINE];
  return [
    `source text, ${locator}:`,
    ...(u.section === null ? [] : [`section: ${u.section}`]),
    ...(u.leadIn === null ? [] : [`lead-in: ${u.leadIn}`]),
    `span: ${u.span}`,
  ];
}

/** The unit text alone (for the card's ASK line), or null when it cannot be shown. */
export function unitTextOf(texts: TextResolver | undefined, sourceId: string, locator: string): string | null {
  if (texts === undefined) return null;
  const t = texts(sourceId);
  if (t.status !== 'ok') return null;
  const u = unitAt(t.text, locator);
  return u.status === 'ok' ? u.unit : null;
}
