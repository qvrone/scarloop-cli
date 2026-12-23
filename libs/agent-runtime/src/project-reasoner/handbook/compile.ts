/**
 * V0 and V1: the model's pointer object to rows, by code, with ALL refusals of a stage collected. No model, no file.
 *
 * - V0: one JSON object; closed keys (`checks`, `edges`, `needs`, `makes`, `unsure`; a missing list is an empty list); closed
 *   item keys and values; bounds (at most 40 checks, 20 edges, 60 needs, 30 makes, 60 unsure; `about` at most 100 characters);
 *   every `span` is a unit `<page>#<n>` of the page the answer is for (`hb.span_unknown` otherwise: nav, unknown, other page).
 * - V1, the anchors: `hb.check_wrong_page`, `hb.edge_words`, `hb.edge_window`, `hb.quote_short`, `hb.quote_long`,
 *   `hb.quote_not_in_unit`, `hb.need_phase` (by `expectedPhase`), `hb.make_wrong_page`, `hb.unit_long`, `hb.key_collision`,
 *   `hb.key_empty`.
 * - Every stored quote is an exact slice of the page's `.txt`, cut by offsets; never the model's string. Matching a `needs` /
 *   `makes` quote ignores only runs of whitespace, inside the span or inside its lead-in, never across the join.
 * - Fact keys: `gsm_` + the slug of the slice (lower case, non-`[a-z0-9]` runs to `_`), the slug cut at 40 characters on a
 *   word edge. Any two different slices that give one key are refused (`hb.key_collision`), whatever their relations.
 * - The flag words (a labelled lint list, `lint-lists.ts`) are copied onto each row.
 *
 * `buildKindFile` (used by V5) turns the rows that survived the reader into the `govuk-service` kind file, with `external` rows
 * for the needs that nothing makes.
 *
 * §3.1: the kind, the prefixes, the page list, the phase words, the naming and the attribution are read from the
 * source config the docs carry (`sourceOfDocs` / `srcOf`); the exported constants below are `govuk-sm`'s values.
 *
 * A `checksOnly` source refuses each pointer of an edges, needs or makes list as its own failure
 * (`hb.rel_not_in_slice`; an empty list passes) and makes no row from it; a source with `origins` writes one sources
 * row per page from its origin, and a source with `topics` gets the topics `covers` line; a phase the empty-phase
 * rule dropped gets no `phase_of` row and its sources row is left out by the caller.
 */
import type { CheckDef, KindFile, KnowledgeRow, SourceEntry } from '../schema.js';
import { sha256 } from '../knowledge.js';
import { kindInfo } from '../registry.js';
import { formatLocator, sourceIdOf, textFileOf, type Phase } from './spans.js';
import {
  escapeRe, parseUnitRef, phaseId, phaseIdsFor, phaseWordsIn, sentencesOf, sourceOfDocs, srcOf, tokensOf, unitPhaseName, unitRef,
  type PageDoc, type PageUnit, type PhaseId,
} from './pages.js';
import { flagWordsIn } from './lint-lists.js';
import { pageUrlFor, phaseIdOf, type HandbookSource } from './source.js';
import { GOVUK_SM } from './sources/govuk-sm.js';
import { edgeMentions } from './pdf/phase-words.js';
import { crossCheckQuote } from './pdf/cross.js';
import { pageAtOffset } from './pdf/doc.js';

export interface HbRefusal { id: string; where: string; detail: string }

export const BOUNDS = Object.freeze({ checks: 40, edges: 20, needs: 60, makes: 30, unsure: 60 });
export const QUOTE_MIN_WORDS = 3;
export const QUOTE_MAX_WORDS = 15;
export const EDGE_WINDOW_MAX = 15;
/** §10 NB1: the behaviour cap of the kind; a longer unit is refused before compile. */
export const UNIT_MAX = 600;
export const KEY_SLUG_MAX = 40;
export const ABOUT_MAX = 100;

export const POINTER_LISTS = Object.freeze(['checks', 'edges', 'needs', 'makes', 'unsure'] as const);
export type PointerList = (typeof POINTER_LISTS)[number];
const ITEM_KEYS: Readonly<Record<PointerList, string>> = Object.freeze({
  checks: 'phase,span', edges: 'after,before,span', needs: 'phase,quote,span', makes: 'phase,quote,span', unsure: 'about,span',
});
export type Rel = 'check' | 'edge' | 'need' | 'make';
const REL_OF: Readonly<Record<Exclude<PointerList, 'unsure'>, Rel>> = Object.freeze({ checks: 'check', edges: 'edge', needs: 'need', makes: 'make' });
const REL_ORDER: readonly Rel[] = ['check', 'edge', 'need', 'make'];

/** The refusal ids of V0 (everything else compile returns is V1). */
export const V0_IDS: ReadonlySet<string> = new Set(['hb.parse', 'hb.keys', 'hb.bounds', 'hb.span_unknown']);

export interface PointerAnswer {
  page: Phase;
  /** The parsed JSON value of the answer (`lastJsonBlock`), or a refusal-shaped value that V0 refuses. */
  value: unknown;
}

export interface CompiledRow {
  /** A stable id of the row: relation, unit and arguments. */
  ref: string;
  rel: Rel;
  page: Phase;
  n: number;
  locator: string;
  sourceId: string;
  /** check / need / make: the phase; edge: `after`. */
  phase: PhaseId;
  /** edge: `before`; null for the other relations. */
  before: PhaseId | null;
  /** The stored quote: an exact slice of the page's `.txt`. */
  quote: string;
  quoteStart: number;
  quoteEnd: number;
  /** need / make: the fact key; null otherwise. */
  key: string | null;
  unit: PageUnit;
  flags: string[];
  from: { answer: number; list: PointerList; index: number; pointer: unknown };
}

export interface UnsureItem { page: Phase; n: number; locator: string; about: string; unit: string }

export interface PointerFailure { page: Phase; answer: number; list: PointerList; index: number; pointer: unknown; refusals: HbRefusal[] }

export interface CompileResult {
  rows: CompiledRow[];
  unsure: UnsureItem[];
  refusals: HbRefusal[];
  failures: PointerFailure[];
  /** Every unit `<page>#<n>` some pointer named with a valid span (refused or not). */
  named: string[];
  duplicates: number;
}

// ---------------------------------------------------------------------------------------------------------------------------
// the pure anchors

/**
 * §10 N-M4 as fixed by §11 R3-M2: the phase a `needs` row of this unit must name. Take the LAST sentence of the lead-in; if it
 * names exactly one phase word, and that phase is not the page's, it is that phase; otherwise the page's phase.
 */
export function expectedPhase(page: Phase, leadIn: string | null, src: HandbookSource = GOVUK_SM): PhaseId {
  if (leadIn === null) return phaseId(page, src);
  const ss = sentencesOf(leadIn);
  const last = ss[ss.length - 1];
  if (last === undefined) return phaseId(page, src);
  const named = [...new Set(phaseWordsIn(leadIn.slice(last.start, last.end), src).map((w) => w.phase))];
  if (named.length === 1 && named[0] !== page) return phaseId(named[0]!, src);
  return phaseId(page, src);
}

/** §3.3: the fact prefix (`gsm_`) + the slug of the slice, the slug cut at 40 characters on a word edge. */
export function factKeyOf(slice: string, src: HandbookSource = GOVUK_SM): string {
  const slug = slice.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `${src.factPrefix}${cutOnWordEdge(slug, KEY_SLUG_MAX)}`;
}
function cutOnWordEdge(s: string, max: number): string {
  if (s.length <= max) return s;
  if (s[max] === '_') return s.slice(0, max);
  const i = s.lastIndexOf('_', max);
  return i > 0 ? s.slice(0, i) : s.slice(0, max);
}

export type Anchor = { status: 'ok'; start: number; end: number; words: number } | { status: 'refused'; id: string; detail: string };

/**
 * §11 R3-M1: both phase words inside ONE span (a lead-in line is itself a span; a bullet never inherits words from its lead-in
 * or heading), and the shortest window holding both is at most 15 words, counting both. The quote is that window, cut from the
 * text by offsets (from the first phase word to the last).
 */
export function edgeAnchor(u: PageUnit, after: PhaseId, before: PhaseId, src: HandbookSource = GOVUK_SM): Anchor {
  const a = after.slice(src.prefix.length);
  const b = before.slice(src.prefix.length);
  if (a === b) return { status: 'refused', id: 'hb.edge_words', detail: 'an edge joins two different phases' };
  // §9 M1 (D8): a PDF source's edge rule also counts the bare first words, only next to a full word of another phase
  const words = src.pdf === undefined ? phaseWordsIn(u.span, src) : edgeMentions(u.span, src);
  const as = words.filter((w) => w.phase === a);
  const bs = words.filter((w) => w.phase === b);
  if (as.length === 0 || bs.length === 0) return { status: 'refused', id: 'hb.edge_words', detail: `the span itself must name both "${a}" and "${b}" (a bullet never borrows the words of its lead-in or heading)` };
  const toks = tokensOf(u.span);
  const tokAt = (pos: number): number => toks.findIndex((t) => pos >= t.start && pos < t.end);
  let best: { w: number; s: number; e: number } | null = null;
  for (const x of as) for (const y of bs) {
    const w = Math.abs(tokAt(x.start) - tokAt(y.start)) + 1;
    const s = Math.min(x.start, y.start);
    const e = Math.max(x.end, y.end);
    if (best === null || w < best.w || (w === best.w && s < best.s)) best = { w, s, e };
  }
  const win = best!;
  if (win.w > EDGE_WINDOW_MAX) return { status: 'refused', id: 'hb.edge_window', detail: `the shortest window holding "${a}" and "${b}" is ${win.w} words; at most ${EDGE_WINDOW_MAX}` };
  return { status: 'ok', start: u.start + win.s, end: u.start + win.e, words: win.w };
}

/** §12.1: the private-use range (U+E000-U+F8FF), written with escapes. */
const PRIVATE_USE_G = new RegExp('[\\uE000-\\uF8FF]', 'gu');
const isPrivateUse = (c: string | undefined): boolean => c !== undefined && c.charCodeAt(0) >= 0xe000 && c.charCodeAt(0) <= 0xf8ff;

/** §12.1: the ITEM TEXT of a span: every private-use character (PM²'s tick U+F052) removed, whitespace trimmed. */
export const itemTextOf = (span: string): string => span.replace(PRIVATE_USE_G, '').trim();

/**
 * §12.1: may this unit be quoted WHOLE (fewer than 3 words)? It is an `item` of a PDF source with a lead-in (a list
 * label), the only span of its item block (`pdf.wholeItem`), in kind, not `table`, not `edgeOnly`. Code checks it;
 * nothing reads words.
 */
export function isWholeItemUnit(u: PageUnit): boolean {
  if (u.pdf === undefined || u.kind !== 'item') return false;
  if (u.leadIn === null || u.leadInRef === null) return false;
  if (!u.pdf.wholeItem) return false;
  return u.pdf.phase !== null && !u.pdf.table && !u.pdf.edgeOnly;
}

/** The words of a unit's item text. */
const itemWords = (u: PageUnit): string[] => itemTextOf(u.span).split(/\s+/u).filter((w) => w !== '');

/**
 * §12.1: the anchor of a quote of fewer than 3 words, or null. Accepted only when the unit is a whole item
 * (`isWholeItemUnit`), the quote's words equal the item text's words one for one (only runs of whitespace may
 * differ), and it has at least `wholeItemQuoteMinWords` words (unset: 3, so never). The stored slice runs from the
 * first word to the last word of the span, so it never holds the tick.
 */
export function wholeItemAnchor(u: PageUnit, toks: readonly string[], src: HandbookSource = GOVUK_SM): Anchor | null {
  if (!isWholeItemUnit(u)) return null;
  const min = src.wholeItemQuoteMinWords ?? QUOTE_MIN_WORDS;
  if (toks.length < min) return null;
  const words = itemWords(u);
  if (words.length !== toks.length || words.some((w, i) => w !== toks[i])) return null;
  let a = 0;
  let b = u.span.length;
  while (a < b && (/\s/u.test(u.span[a]!) || isPrivateUse(u.span[a]))) a += 1;
  while (b > a && (/\s/u.test(u.span[b - 1]!) || isPrivateUse(u.span[b - 1]))) b -= 1;
  if (b <= a) return null;
  return { status: 'ok', start: u.start + a, end: u.start + b, words: toks.length };
}

/** §12.1: the eligible spans: whole-item units whose item text has fewer than 3 and at least `wholeItemQuoteMinWords` words. */
export function wholeItemEligible(doc: PageDoc): PageUnit[] {
  const min = srcOf(doc).wholeItemQuoteMinWords ?? QUOTE_MIN_WORDS;
  return doc.units.filter((u) => {
    if (!isWholeItemUnit(u)) return false;
    const n = itemWords(u).length;
    return n >= min && n < QUOTE_MIN_WORDS;
  });
}

/**
 * §3.4: a 3-15 word quote that occurs exactly (apart from runs of whitespace) inside the span, or else inside its
 * lead-in. §12.1: a shorter quote is accepted only as a whole list item (`wholeItemAnchor`; `govuk-sm` never: its
 * minimum is 3).
 */
export function quoteAnchor(u: PageUnit, quote: string, src: HandbookSource = GOVUK_SM): Anchor {
  const toks = quote.trim().split(/\s+/).filter((t) => t !== '');
  const whole = toks.length < QUOTE_MIN_WORDS ? wholeItemAnchor(u, toks, src) : null;
  if (whole !== null) return whole;
  if (toks.length < QUOTE_MIN_WORDS) return { status: 'refused', id: 'hb.quote_short', detail: `a quote is ${QUOTE_MIN_WORDS} to ${QUOTE_MAX_WORDS} words (got ${toks.length})` };
  if (toks.length > QUOTE_MAX_WORDS) return { status: 'refused', id: 'hb.quote_long', detail: `a quote is ${QUOTE_MIN_WORDS} to ${QUOTE_MAX_WORDS} words (got ${toks.length})` };
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${toks.map(escapeRe).join('\\s+')}(?![\\p{L}\\p{N}])`, 'u');
  const inSpan = re.exec(u.span);
  if (inSpan !== null) return { status: 'ok', start: u.start + inSpan.index, end: u.start + inSpan.index + inSpan[0].length, words: toks.length };
  if (u.leadIn !== null && u.leadInRef !== null) {
    const inLead = re.exec(u.leadIn);
    if (inLead !== null) return { status: 'ok', start: u.leadInRef.start + inLead.index, end: u.leadInRef.start + inLead.index + inLead[0].length, words: toks.length };
  }
  return { status: 'refused', id: 'hb.quote_not_in_unit', detail: 'the quote is not, word for word, inside the span or its lead-in (only runs of whitespace may differ)' };
}

/**
 * Code review round 1 minor 7: the locator a need / make quote is stored under. A quote inside the span is the span's own
 * locator; a quote found in the lead-in is stored under the lead-in SENTENCE SPAN that holds it (a lead-in line is itself made
 * of spans), so every stored quote lies inside its own locator's span. Null when no single lead-in span holds it.
 */
export function quoteLocator(doc: PageDoc, u: PageUnit, q: { start: number; end: number }): string | null {
  if (q.start >= u.start && q.end <= u.end) return u.locator;
  const lead = u.leadInRef;
  if (lead === null) return null;
  const s = doc.spans.find((x) => x.start >= lead.start && x.end <= lead.end && x.kind === 'line' && q.start >= x.start && q.end <= x.end);
  return s === undefined ? null : formatLocator(u.page, s, srcOf(doc));
}

/** A check's stored quote: the first 15 words of its span, as an exact slice. */
export function checkQuote(u: PageUnit): { start: number; end: number } {
  const toks = tokensOf(u.span);
  const last = toks[Math.min(QUOTE_MAX_WORDS, toks.length) - 1];
  return { start: u.start, end: u.start + (last === undefined ? u.span.length : last.end) };
}


const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPhaseIdOf = (ids: readonly PhaseId[]) => (v: unknown): v is PhaseId => typeof v === 'string' && (ids as readonly string[]).includes(v);

/** need / make rows carry the slice's offsets too, so two different slices with one key stay two rows (and collide). */
const rowRef = (rel: Rel, page: Phase, n: number, phase: PhaseId, before: PhaseId | null, key: string | null, q: { start: number; end: number }): string =>
  `${rel}:${unitRef(page, n)}:${phase}${before === null ? '' : `>${before}`}${key === null ? '' : `:${key}@${q.start}-${q.end}`}`;

/** Compile every pointer of every answer. Returns the rows that passed V0 and V1, and every refusal (none dropped). */
export function compilePointers(docs: Readonly<Record<Phase, PageDoc>>, answers: readonly PointerAnswer[]): CompileResult {
  const src = sourceOfDocs(docs);
  const PHASE_IDS = phaseIdsFor(src);
  const isPhaseId = isPhaseIdOf(PHASE_IDS);
  const refusals: HbRefusal[] = [];
  const failures: PointerFailure[] = [];
  const rows: CompiledRow[] = [];
  const unsure: UnsureItem[] = [];
  const named = new Set<string>();
  const seen = new Set<string>();
  let duplicates = 0;

  answers.forEach((ans, ai) => {
    const whereA = `${ans.page} answer ${ai + 1}`;
    const doc = docs[ans.page];
    if (!isObj(ans.value)) { refusals.push({ id: 'hb.parse', where: whereA, detail: 'the answer is not one JSON object' }); return; }
    const o = ans.value;
    for (const k of Object.keys(o)) if (!(POINTER_LISTS as readonly string[]).includes(k)) refusals.push({ id: 'hb.keys', where: whereA, detail: `unknown key "${k}" (the keys are ${POINTER_LISTS.join(', ')})` });
    for (const list of POINTER_LISTS) {
      const xs = o[list];
      if (xs === undefined) continue;
      if (!Array.isArray(xs)) { refusals.push({ id: 'hb.keys', where: `${whereA} ${list}`, detail: `${list} must be a list` }); continue; }
      if (xs.length > BOUNDS[list]) refusals.push({ id: 'hb.bounds', where: `${whereA} ${list}`, detail: `at most ${BOUNDS[list]} ${list} (got ${xs.length})` });
      xs.forEach((p, index) => {
        const fail: HbRefusal[] = [];
        const where = `${ans.page} answer ${ai + 1} ${list}[${index}]`;
        const r = (id: string, detail: string): void => { fail.push({ id, where, detail }); };
        const done = (): void => {
          if (fail.length === 0) return;
          failures.push({ page: ans.page, answer: ai + 1, list, index, pointer: p, refusals: fail });
          refusals.push(...fail);
        };
        // §13 M4: a checks-only source makes no edge, need or make row. Each pointer in such a list is its OWN failure
        // (so a repair turn can drop it), never an answer-level key refusal; an empty or absent list passes.
        if (src.checksOnly === true && list !== 'checks' && list !== 'unsure') { r('hb.rel_not_in_slice', `${src.id} is a checks-only source: it has no ${list}; drop this pointer (the answer has checks and unsure only)`); done(); return; }
        // --- V0: the item's shape
        if (!isObj(p)) { r('hb.keys', 'a pointer is an object'); done(); return; }
        const got = Object.keys(p).sort().join(',');
        if (got !== ITEM_KEYS[list]) { r('hb.keys', `a ${list} pointer has exactly ${ITEM_KEYS[list].split(',').join(', ')} (got ${got})`); done(); return; }
        const ref = parseUnitRef(p.span, src);
        if (ref === null) r('hb.keys', `span must be "<page>#<n>" (got ${JSON.stringify(p.span)})`);
        for (const k of ['phase', 'after', 'before'] as const) if (k in p && !isPhaseId(p[k])) r('hb.keys', `${k} must be one of ${PHASE_IDS.join(', ')} (got ${JSON.stringify(p[k])})`);
        if ('quote' in p && typeof p.quote !== 'string') r('hb.keys', 'quote must be a string');
        if ('about' in p && (typeof p.about !== 'string' || p.about.trim() === '' || p.about.length > ABOUT_MAX)) r('hb.bounds', `about is a non-empty string of at most ${ABOUT_MAX} characters`);
        if (ref === null || fail.length) { done(); return; }
        const u = ref.page === ans.page ? doc.unitByN.get(ref.n) : undefined;
        if (u === undefined) { r('hb.span_unknown', ref.page === ans.page ? `${unitRef(ref.page, ref.n)} is not a unit of the page (nav, title, heading or no such span)` : `${unitRef(ref.page, ref.n)} is a unit of another page; cite only units of ${ans.page}`); done(); return; }
        named.add(unitRef(u.page, u.n));
        if (list === 'unsure') {
          unsure.push({ page: u.page, n: u.n, locator: u.locator, about: String(p.about), unit: u.unit });
          return;
        }
        // --- V1: the anchors
        const rel = REL_OF[list];
        if (u.unit.length > UNIT_MAX) r('hb.unit_long', `the unit is ${u.unit.length} characters; at most ${UNIT_MAX}`);
        // A PDF source: the unit's phase is its chapter's (null: out of kind); 3.2 is edges only; a table span is
        // unsure only
        const own = unitPhaseName(u);
        if (u.pdf !== undefined) {
          if (u.pdf.table) r('hb.table_span', 'a table span (two table cells read as one line) may be cited as unsure only');
          else if (u.pdf.edgeOnly && rel !== 'edge') r('hb.edge_only', `section ${u.pdf.sectionNumber ?? '?'} (range ${src.pdf!.edgeOnlyRange}) may be cited by single-span edges only`);
          else if (own === null && !u.pdf.edgeOnly) r('hb.out_of_kind', `section ${u.pdf.sectionNumber ?? '(front matter)'} is outside the phase chapters ${src.pdf!.phaseChapters.join(', ')}: out of kind`);
          if (fail.length) { done(); return; }
        }
        const pagePhase = own === null ? null : phaseId(own as Phase, src);
        let phase: PhaseId = pagePhase ?? phaseId(u.page, src);
        let before: PhaseId | null = null;
        let q: { start: number; end: number } | null = null;
        if (rel === 'check') {
          phase = p.phase as PhaseId;
          if (phase !== pagePhase) r('hb.check_wrong_page', u.pdf === undefined ? `a check of ${phase} cited on the ${u.page} page; a check is a check of its own page's phase` : `a check of ${phase} cited in section ${u.pdf.sectionNumber ?? '?'} of ${String(pagePhase)}; a check is a check of its own chapter's phase`);
          q = checkQuote(u);
        } else if (rel === 'edge') {
          phase = p.after as PhaseId;
          before = p.before as PhaseId;
          const a = edgeAnchor(u, phase, before, src);
          if (a.status === 'ok') q = { start: a.start, end: a.end }; else r(a.id, a.detail);
        } else {
          phase = p.phase as PhaseId;
          const a = quoteAnchor(u, String(p.quote), src);
          if (a.status === 'ok') q = { start: a.start, end: a.end }; else r(a.id, a.detail);
          if (rel === 'need') {
            const want = expectedPhase((own ?? u.page) as Phase, u.leadIn, src);
            if (phase !== want) r('hb.need_phase', `a need of this unit belongs to ${want} (the last sentence of its lead-in, else the page); got ${phase}`);
          } else if (phase !== pagePhase) r('hb.make_wrong_page', `a makes row of this unit belongs to the page's phase ${String(pagePhase)}; got ${phase}`);
        }
        if (fail.length || q === null) { done(); return; }
        // minor 7: a need / make quote found in the lead-in is stored under the lead-in span's locator
        const locator = rel === 'need' || rel === 'make' ? quoteLocator(doc, u, q) : u.locator;
        if (locator === null) { r('hb.quote_not_in_unit', 'the quote crosses two sentences of the lead-in; quote words from one sentence'); done(); return; }
        const stored = doc.text.slice(q.start, q.end);
        // §2.3 (c), §10.6: a PDF source's stored quote, and a check's behaviour, must be read by pypdf on the SAME
        // page
        if (doc.pdf !== undefined && u.pdf !== undefined) {
          const info = doc.pdf;
          const pieces: Array<[string, number]> = [[stored, pageAtOffset(info, q.start)]];
          if (rel === 'check') {
            pieces.push([u.span, u.pdf.page]);
            if (u.leadIn !== null && u.pdf.leadInPage !== null) pieces.push([u.leadIn, u.pdf.leadInPage]);
          }
          for (const [s, pg] of pieces) { const x = crossCheckQuote(s, pg, info.pypdf); if (x !== null) r(x.id, x.detail); }
          if (fail.length) { done(); return; }
        }
        const key = rel === 'need' || rel === 'make' ? factKeyOf(stored, src) : null;
        if (key === src.factPrefix) { r('hb.key_empty', 'the quote has no letter or digit a key can be made of'); done(); return; }
        const id = rowRef(rel, u.page, u.n, phase, before, key, q);
        if (seen.has(id)) { duplicates += 1; return; }
        seen.add(id);
        rows.push({
          ref: id, rel, page: u.page, n: u.n, locator, sourceId: u.sourceId, phase, before,
          quote: stored, quoteStart: q.start, quoteEnd: q.end, key, unit: u, flags: flagWordsIn(u.unit),
          from: { answer: ai + 1, list, index, pointer: p },
        });
      });
    }
  });

  // §11 minor 3: ANY two different slices that give one key are refused (need/need, make/make, need/make)
  const slicesOf = new Map<string, Set<string>>();
  for (const r of rows) if (r.key !== null) slicesOf.set(r.key, new Set([...(slicesOf.get(r.key) ?? []), r.quote]));
  const clash = new Set([...slicesOf].filter(([, s]) => s.size > 1).map(([k]) => k));
  const kept: CompiledRow[] = [];
  for (const r of rows) {
    if (r.key === null || !clash.has(r.key)) { kept.push(r); continue; }
    const others = [...slicesOf.get(r.key)!].filter((s) => s !== r.quote).map((s) => JSON.stringify(s)).join(', ');
    const f: HbRefusal = { id: 'hb.key_collision', where: `${r.page} answer ${r.from.answer} ${r.from.list}[${r.from.index}]`, detail: `"${r.quote}" gives key ${r.key}, which ${others} also gives` };
    failures.push({ page: r.page, answer: r.from.answer, list: r.from.list, index: r.from.index, pointer: r.from.pointer, refusals: [f] });
    refusals.push(f);
  }
  // §12.5 `hb.label_mixed` (V1, a PDF source, by code, no vocabulary): among the need/make rows cited on a label item,
  // group by the label's text; when one label text has both needs and makes, the rows of the relation with fewer rows
  // are refused (equal counts: both). Code never reads what the label says.
  const final = src.pdf === undefined ? kept : labelMixed(kept, src, failures, refusals);
  return { rows: sortRows(final, src), unsure, refusals, failures, named: [...named].sort(), duplicates };
}

/**
 * §12.5: a unit is a LABEL ITEM when it is an `item` of a PDF source whose lead-in is a one-line label of at most
 * `listLabelMaxWords` words (the need/make rows on these give the `need_make_swapped` decoys and are grouped by
 * `hb.label_mixed`).
 */
export function isLabelItem(u: PageUnit, src: HandbookSource): boolean {
  if (u.pdf === undefined || src.pdf === undefined || u.kind !== 'item' || u.leadIn === null) return false;
  if (/\n/u.test(u.leadIn)) return false;
  return tokensOf(u.leadIn).length <= src.pdf.listLabelMaxWords;
}

function labelMixed(rows: readonly CompiledRow[], src: HandbookSource, failures: PointerFailure[], refusals: HbRefusal[]): CompiledRow[] {
  const byLabel = new Map<string, { need: CompiledRow[]; make: CompiledRow[] }>();
  for (const r of rows) {
    if ((r.rel !== 'need' && r.rel !== 'make') || !isLabelItem(r.unit, src)) continue;
    const g = byLabel.get(r.unit.leadIn!) ?? { need: [], make: [] };
    g[r.rel].push(r);
    byLabel.set(r.unit.leadIn!, g);
  }
  const drop = new Set<string>();
  for (const [label, g] of byLabel) {
    if (g.need.length === 0 || g.make.length === 0) continue;
    const out = g.need.length < g.make.length ? g.need : g.make.length < g.need.length ? g.make : [...g.need, ...g.make];
    for (const r of out) {
      drop.add(r.ref);
      const f: HbRefusal = { id: 'hb.label_mixed', where: `${r.page} answer ${r.from.answer} ${r.from.list}[${r.from.index}]`, detail: `the items under the label "${label}" are pointed as ${g.need.length} needs and ${g.make.length} makes; the ${r.rel === 'need' ? 'needs' : 'makes'} (the fewer, or both when equal) are refused: point every item of one label with one relation` };
      failures.push({ page: r.page, answer: r.from.answer, list: r.from.list, index: r.from.index, pointer: r.from.pointer, refusals: [f] });
      refusals.push(f);
    }
  }
  return rows.filter((r) => !drop.has(r.ref));
}

// ---------------------------------------------------------------------------------------------------------------------------
// the open-end pointer

/** The page of the open-end turn: the LAST phase's page (m6: an open_end is never pointed on another page, so never on beta). */
export const openEndPageOf = (src: HandbookSource): Phase => src.phases[src.phases.length - 1]!.page as Phase;
export const OPEN_END_PAGE: Phase = openEndPageOf(GOVUK_SM);

/** The open_end row before the reader: the pointed unit, its phase (the page's) and the stored quote (an exact slice). */
export interface OpenEndRow {
  ref: string;
  page: Phase;
  n: number;
  locator: string;
  sourceId: string;
  phase: PhaseId;
  /** The first 15 words of the span, an exact slice of the page's `.txt` (as for a check). */
  quote: string;
  quoteStart: number;
  quoteEnd: number;
  unit: PageUnit;
}

export type OpenEndCompiled =
  | { status: 'row'; row: OpenEndRow; refusals: HbRefusal[] }
  | { status: 'none'; refusals: HbRefusal[] }
  | { status: 'refused'; refusals: HbRefusal[] };

/**
 * §12.1 E3: the answer is exactly `{ "open_end": "<page>#<n>" }` or `{ "open_end": null }`; any other key or shape is `hb.keys`.
 * `null` makes no row and gets no retry (m3). A pointed unit gets the V1 anchors: a unit of THIS page and not nav
 * (`hb.span_unknown`), at most 600 characters (`hb.unit_long`, m4). It is not a V3 exit-bound item (coverage never reads it).
 */
export function compileOpenEnd(doc: PageDoc, value: unknown): OpenEndCompiled {
  const where = `${doc.page} open-end`;
  const refused = (id: string, detail: string): OpenEndCompiled => ({ status: 'refused', refusals: [{ id, where, detail }] });
  if (!isObj(value) || Object.keys(value).join(',') !== 'open_end') return refused('hb.keys', `the answer is one object with exactly one key, "open_end" (got ${JSON.stringify(value)})`);
  const v = value.open_end;
  if (v === null) return { status: 'none', refusals: [] };
  const src = srcOf(doc);
  const ref = parseUnitRef(v, src);
  if (ref === null) return refused('hb.keys', `open_end must be "<page>#<n>" or null (got ${JSON.stringify(v)})`);
  const u = ref.page === doc.page ? doc.unitByN.get(ref.n) : undefined;
  if (u === undefined) return refused('hb.span_unknown', ref.page === doc.page ? `${unitRef(ref.page, ref.n)} is not a unit of the page (nav, title, heading or no such span)` : `${unitRef(ref.page, ref.n)} is a unit of another page; cite only units of ${doc.page}`);
  if (u.unit.length > UNIT_MAX) return refused('hb.unit_long', `the unit is ${u.unit.length} characters; at most ${UNIT_MAX}`);
  const q = checkQuote(u);
  const phase = phaseId(u.page, src);
  return {
    status: 'row', refusals: [],
    row: { ref: `open_end:${unitRef(u.page, u.n)}:${phase}`, page: u.page, n: u.n, locator: u.locator, sourceId: u.sourceId, phase, quote: doc.text.slice(q.start, q.end), quoteStart: q.start, quoteEnd: q.end, unit: u },
  };
}

/** Rows in page order (the rows' source's pages; `govuk-sm` by default), then span, relation and ref. */
export const sortRows = (rows: readonly CompiledRow[], src: HandbookSource = GOVUK_SM): CompiledRow[] => {
  const pages = src.pages as readonly string[];
  return [...rows].sort((x, y) =>
    pages.indexOf(x.page) - pages.indexOf(y.page) || x.n - y.n || REL_ORDER.indexOf(x.rel) - REL_ORDER.indexOf(y.rel) || (x.ref < y.ref ? -1 : x.ref > y.ref ? 1 : 0));
};

// ---------------------------------------------------------------------------------------------------------------------------
// the kind file (V5's input)

/** The `govuk-sm` values. */
export const KIND = GOVUK_SM.kind;
export const SOURCE_SHORT = GOVUK_SM.short;
export const OGL_LINE = GOVUK_SM.attribution;
export const FETCHED_ON = GOVUK_SM.fetchedOn;
export const pageUrl = (p: Phase, src: HandbookSource = GOVUK_SM): string => pageUrlFor(src, p);
export const checkIdOf = (page: Phase, n: number, src: HandbookSource = GOVUK_SM): string => `${src.prefix}c.${page}.${n}`;

/** The need keys that no `makes` row produces: each becomes an `external` row, asked of the person. */
export function externalKeys(rows: readonly CompiledRow[]): string[] {
  const made = new Set(rows.filter((r) => r.rel === 'make').map((r) => r.key));
  return [...new Set(rows.filter((r) => r.rel === 'need' && !made.has(r.key)).map((r) => r.key!))].sort();
}

/**
 * §4 with §13 minor 1: the `covers` line of a source with `topics`, from the rows that survived the reader. Parts,
 * each left out when it is empty, joined by " | ": "sourced checks: <topic> <N> (<origin short>); ..." (the topics
 * with N > 0 check rows on their pages), "no sourced check: <topic>; ..." (the topics with 0), "no source in this
 * rule set: <noSourceTopics joined by '; '>" (the fixed, reviewed list; code never adds to it).
 */
export function topicsCovers(src: HandbookSource, survivors: readonly Pick<CompiledRow, 'rel' | 'page'>[]): string {
  const counted: string[] = [];
  const none: string[] = [];
  for (const t of src.topics ?? []) {
    const n = survivors.filter((r) => r.rel === 'check' && t.pages.includes(r.page)).length;
    const shorts = [...new Set(t.pages.map((p) => src.origins?.[p]?.short ?? src.short))].join(', ');
    if (n > 0) counted.push(`${t.topic} ${n} (${shorts})`); else none.push(t.topic);
  }
  const parts: string[] = [];
  if (counted.length) parts.push(`sourced checks: ${counted.join('; ')}`);
  if (none.length) parts.push(`no sourced check: ${none.join('; ')}`);
  if ((src.noSourceTopics ?? []).length) parts.push(`no source in this rule set: ${(src.noSourceTopics ?? []).join('; ')}`);
  return parts.join(' | ');
}

/**
 * §11 R3-M3 and N-M7: `covers` = the four title lines joined by "; ". §4: a source with `topics` covers its topics,
 * counted on `survivors` (`topicsCovers`).
 */
export const coversOf = (docs: Readonly<Record<Phase, PageDoc>>, survivors: readonly Pick<CompiledRow, 'rel' | 'page'>[] = []): string => {
  const src = sourceOfDocs(docs);
  if (src.topics !== undefined) return topicsCovers(src, survivors);
  const pages = src.pages as readonly Phase[];
  // §12.7: a PDF source covers its phase chapters' titles
  const one = docs[pages[0]!];
  if (src.pdf !== undefined && one.pdf !== undefined) return one.pdf.chapters.map((c) => one.text.slice(c.span.start, c.span.end)).join('; ');
  return pages.map((p) => docs[p].title).join('; ');
};

/**
 * The `SourceEntry` rows, one per page: the sha256 is of the committed `.txt`. Key order is the shipped order.
 * round-3 minor 5: a PDF source's row title is the config's `short` (its one page has no page title); the HTML
 * sources keep the page title (`govuk-sm` byte-identical).
 */
export function sourceEntries(docs: Readonly<Record<Phase, PageDoc>>, pages?: readonly Phase[]): SourceEntry[] {
  const src = sourceOfDocs(docs);
  // §1, §7: a multi-origin source's row is the page's origin: short, the `# ` title, url, fetched_on, file, sha256,
  // attribution, licence and (when the origin has one) notice_file. §3.2: `pages` leaves out a phase the empty-phase
  // rule dropped.
  if (src.origins !== undefined) {
    return (src.pages as readonly Phase[]).filter((p) => pages === undefined || pages.includes(p)).map((p) => {
      const o = src.origins![p];
      if (o === undefined) throw new Error(`sourceEntries: page ${p} of ${src.id} has no origin`);
      return { id: sourceIdOf(p, src), short: o.short, title: docs[p].title, url: o.url, fetched_on: o.fetchedOn, file: textFileOf(p, src),
        sha256: sha256(Buffer.from(docs[p].text, 'utf8')), attribution: o.attribution, licence: o.licence,
        ...(o.noticeFile === undefined ? {} : { notice_file: o.noticeFile }) };
    });
  }
  return (src.pages as readonly Phase[]).map((p) => ({
    id: sourceIdOf(p, src),
    short: src.short, title: src.pdf === undefined ? docs[p].title : src.short, url: pageUrl(p, src), fetched_on: src.fetchedOn, file: textFileOf(p, src),
    sha256: sha256(Buffer.from(docs[p].text, 'utf8')), attribution: src.attribution,
  }));
}

/**
 * The kind file from the rows that survived the reader, with `Pos` computed from the surviving edges (V2). `openEnd`
 * is the open_end row the open-end reader kept, or null: it is the last row, and its `src.id` and `basis` are those
 * of its phase's `phase_of` row.
 */
export function buildKindFile(docs: Readonly<Record<Phase, PageDoc>>, survivors: readonly CompiledRow[], pos: Readonly<Record<PhaseId, number>>, openEnd: OpenEndRow | null = null): KindFile {
  const src = sourceOfDocs(docs);
  const rows = sortRows(survivors, src);
  let id = 0;
  const facts: KnowledgeRow[] = [];
  const add = (rel: KnowledgeRow['rel'], args: Array<string | number>, from: { sourceId: string; locator: string; quote: string }): void => {
    facts.push({ id: `${src.prefix}f.${(id += 1)}`, rel, args, src: { id: from.sourceId, locator: from.locator, quote: from.quote, basis: 'stated' } });
  };
  const pdfDoc = src.pdf === undefined ? undefined : docs[(src.pages as readonly Phase[])[0]!];
  if (pdfDoc?.pdf !== undefined) {
    // §12.7: one phase_of row per PHASE, quoting its chapter heading line
    for (const c of pdfDoc.pdf.chapters) {
      const pid = phaseIdOf(src, c.phase) as PhaseId;
      const title = pdfDoc.text.slice(c.span.start, c.span.end);
      const t = tokensOf(title);
      const last = t[Math.min(QUOTE_MAX_WORDS, t.length) - 1];
      add('phase_of', [pid, src.kind, pos[pid]], { sourceId: sourceIdOf(pdfDoc.page, src), locator: formatLocator(pdfDoc.page, c.span, src), quote: title.slice(0, last === undefined ? title.length : last.end) });
    }
  }
  for (const p of (pdfDoc?.pdf !== undefined ? [] : src.pages) as readonly Phase[]) {
    // §3.2 with §13 B3: a checks-only phase that the empty-phase rule dropped has no Pos, so no phase_of row
    if (src.checksOnly === true && !Object.prototype.hasOwnProperty.call(pos, phaseId(p, src))) continue;
    const d = docs[p];
    const t = tokensOf(d.title);
    const last = t[Math.min(QUOTE_MAX_WORDS, t.length) - 1];
    add('phase_of', [phaseId(p, src), src.kind, pos[phaseId(p, src)]], { sourceId: sourceIdOf(p, src), locator: formatLocator(p, d.titleSpan, src), quote: d.title.slice(0, last === undefined ? d.title.length : last.end) });
  }
  const deps = rows.filter((r) => r.rel === 'edge');
  for (const r of deps) add('dep', [r.phase, r.before!], r);
  const checkDef: Record<string, CheckDef> = {};
  for (const r of rows.filter((x) => x.rel === 'check')) {
    const cid = checkIdOf(r.page, r.n, src);
    add('check', [r.phase, cid], r);
    checkDef[cid] = { behaviour: r.unit.unit, evidence_kind: 'answer', predicate: 'answered' };
  }
  const pairSeen = new Set<string>();
  for (const r of rows.filter((x) => x.rel === 'need' || x.rel === 'make')) {
    const k = `${r.rel}|${r.phase}|${r.key}`;
    if (pairSeen.has(k)) continue;
    pairSeen.add(k);
    add(r.rel === 'need' ? 'needs' : 'makes', [r.phase, r.key!], r);
  }
  const keyRow = new Map<string, CompiledRow>();
  for (const r of rows) if (r.key !== null && !keyRow.has(r.key)) keyRow.set(r.key, r);
  for (const [k, r] of [...keyRow].sort(([a], [b]) => (a < b ? -1 : 1))) add('fact_key', [k], r);
  for (const k of externalKeys(rows)) add('external', [k], rows.find((r) => r.rel === 'need' && r.key === k)!);
  if (openEnd !== null) {
    const own = facts.find((f) => f.rel === 'phase_of' && f.args[0] === openEnd.phase)!;
    facts.push({ id: `${src.prefix}f.${(id += 1)}`, rel: 'open_end', args: [openEnd.phase], src: { id: own.src.id, locator: openEnd.locator, quote: openEnd.quote, basis: own.src.basis } });
  }
  return { kind: src.kind, kindRank: kindInfo(null, src.kind)?.rank ?? 99, covers: coversOf(docs, rows), check_def: checkDef, facts };
}
