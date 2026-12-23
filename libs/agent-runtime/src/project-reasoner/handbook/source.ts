/**
 * §3.1: a handbook source is a CONFIG, not code. The pipeline (`text.ts`, `spans.ts`, `pages.ts`, `lint-lists.ts`,
 * `compile.ts`, `prompts.ts`, `verify.ts`, `replay.ts`) reads every source-specific value from one `HandbookSource`
 * and holds no handbook constant of its own. Each source is one file under `sources/`. A config is pure data (no
 * function), so a `PageDoc` that carries it stays deep-comparable.
 *
 * Naming (one grammar for every source; `<slug>` below is `HandbookSource.slug`):
 *   - source id `S.<slug>.<page>`, text file `S.<slug>.<page>.txt`, locator `S.<slug>.<page>.txt#<n>@<start>-<end>`;
 *   - unit reference `<page>#<n>`; phase id `<prefix><phase>`; fact key `<factPrefix><slug of the slice>`;
 *   - fact row id `<prefix>f.<k>`; check id `<prefix>c.<page>.<n>`. For `govuk-sm` these are exactly the names
 * (`S.gsm.alpha`, `gsm.alpha`, `gsm_…`, `gsm.f.1`, `gsm.c.alpha.24`).
 *
 * Not built in this step: `nestedItems: true`, phases cut from sections, `sequenceCues` and longest-first
 * case-sensitive phase words. Code that would need them THROWS for a config that asks for them, never silently does
 * the GOV.UK thing.
 */

import type { PdfTextConfig } from './pdf/config.js';

/** One phase of a source. */
export interface HandbookPhase {
  /** The phase name: the phase id is `<prefix><name>` (`gsm.alpha`). */
  name: string;
  /** The page the phase's units are on. */
  page: string;
  /**
   * The section heading line (verbatim) whose spans are this phase's units, or null when the phase is the whole page.
   * §3.2 / §9 M3; not built yet.
   */
  section: string | null;
}

export interface HandbookSource {
  /** The source id of the config and its replay folder (`HB/replay/<id>/`). */
  id: string;
  /** The kind label it ships as (`knowledge/<kind>.json`, `HB/golden/<kind>.golden.json`). */
  kind: string;
  /** The registry rank (`registry.ts` STATIC_KINDS holds the same value; the registry is not changed here). */
  rank: number;
  /** The phase id prefix, with its dot (`gsm.`). */
  prefix: string;
  /** The fact key prefix, with its underscore (`gsm_`). */
  factPrefix: string;
  /** The token in source ids, text files and locators (`S.<slug>.<page>`). */
  slug: string;
  /** The page slugs, in page order. */
  pages: readonly string[];
  /** The phases, in the source's own order. */
  phases: readonly HandbookPhase[];
  /** `phaseWords[i]` names `phases[i]` in the text. */
  phaseWords: readonly string[];
  /** Phase words match in any letter case. §3.4 (case-sensitive) is not built yet. */
  phaseWordsAnyCase: boolean;
  /**
   * `pageText` markers: the FIRST tag of `title` inside `<main>` starts the `# ` title line; every later tag of
   * `heading` starts a `## ` line.
   */
  headingMarkers: { title: readonly string[]; heading: readonly string[] };
  /** §9 M1: write a list item at depth d as d hyphens. Off for `govuk-sm`; not built yet (a config with it on throws). */
  nestedItems: boolean;
  /** LINT LIST: exit phrases that bind a lead-in anywhere in it, and only at the start of one of its sentences. */
  exitPhrases: { anywhere: readonly string[]; sentenceStart: readonly string[] };
  /** LINT LIST: sequence cues. Empty for `govuk-sm` (no sequence pointer); not built yet. */
  sequenceCues: readonly string[];
  /** The handbook's short name, on the sources rows and in the formalizer task ("GOV.UK Service Manual"). */
  short: string;
  /** The attribution line on every sources row and on the card. */
  attribution: string;
  /** The day the pages were fetched (the sources rows). */
  fetchedOn: string;
  /** The page URL, with `{page}` for the page slug. */
  pageUrlTemplate: string;
  /**
   * §12.1: a need/make quote may have fewer than 3 words only when it is a WHOLE list item under a label and has at
   * least this many words (PM²: 2). Unset: 3 (`govuk-sm`, unchanged), so no shorter quote is ever accepted.
   */
  wholeItemQuoteMinWords?: number;
  /** §12.3: the sample project the golden plan is derived on (V6). */
  sampleProject?: string;
  /**
   * Present for a PDF source (its text pipeline is `HB/pdf/`); absent for the HTML sources (`govuk-sm`), whose
   * behaviour is unchanged. With it, `assertBuilt` allows phases cut from chapter sections and case-sensitive phase
   * words.
   */
  pdf?: PdfTextConfig;
  /**
   * §13: how many times the reader plan is read, each read a blind ACP turn per batch in a new empty folder, all on
   * the SAME batch task bytes. A PDF source: 3 (a row is kept on 2 or more "yes"). Absent: 1 (`govuk-sm`, unchanged).
   */
  readerReads?: number;
  /**
   * §1, §7: per page, where its words come from (a multi-origin source). Absent: the source-level `short`,
   * `attribution`, `fetchedOn` and `pageUrlTemplate` hold for every page (`govuk-sm`, `pm2-guide`, unchanged).
   * Present: every page has one, and every licence is one of `HANDBOOK_LICENCES` (`assertBuilt`).
   */
  origins?: Readonly<Record<string, PageOrigin>>;
  /** §2.2, §13 B2: per page, the `pageText` / `pageWords` config (root, drop, markers, sections). Absent: `<main>`. */
  pageTextConfig?: Readonly<Record<string, PageTextConfig>>;
  /** §2.3: per page, how its kept text is made: `html` (`pageText`, the default) or `oscal` (`oscalText`). */
  pageFormat?: Readonly<Record<string, PageFormat>>;
  /** §2.2: a sentence never ends right after one of these (read by `sentencePieces` and `sentencesOf`). Absent: */
  noSentenceBreakAfter?: readonly string[];
  /** §4: the topics of the `covers` line, in the SOURCE's words, each with the pages it is counted from. */
  topics?: readonly SourceTopic[];
  /** §4 with §13 minor 1: the fixed, reviewed "no source in this rule set" list (never grows by code). */
  noSourceTopics?: readonly string[];
  /** §3, §13 M4: the formalizer's answer has only `checks` and `unsure`; no need, make or edge row is made. */
  checksOnly?: boolean;
  /** §3: the golden plan's verdict (absent: `needs_input`, GOV.UK and PM² unchanged). Set at P2 from a measurement. */
  goldenVerdict?: string;
  /** §5: the share of `must_check` spans that must be admitted (absent: 1, GOV.UK and PM² unchanged). */
  goldenMustCheckMinShare?: number;
  /** §13 M1: the reader plan steps its seed until every batch has a decoy (absent: no step, plans byte-identical). */
  readerSeedStep?: boolean;
}

/** §1: the licences a handbook origin may have (a CC BY-SA, unverified or unlisted licence is refused). */
export const HANDBOOK_LICENCES = Object.freeze(['CC-BY-4.0', 'CC0-1.0', 'PostgreSQL', 'OGL-UK-3.0'] as const);

/** §1, §7: one page's origin, printed on its sources row and card line. */
export interface PageOrigin {
  /** The origin's short name ("Google Cloud Architecture Framework"). */
  short: string;
  /** The page title as the origin gives it. */
  title?: string;
  /** The page URL (the row's link back to the original page). */
  url: string;
  fetchedOn: string;
  /** One of `HANDBOOK_LICENCES`. */
  licence: string;
  /** The notice the licence asks for (source, licence URL, change note, no-endorsement sentence). */
  attribution: string;
  /** A notice file the licence asks to be kept with the text, relative to `knowledge/sources-text/`. */
  noticeFile?: string;
}

/** §2.2, §13 B2: the root element of a page: a plain tag, or a tag with an id or a class. */
export type PageRoot = 'main' | 'article' | { readonly tag: string; readonly id: string } | { readonly tag: string; readonly class: string };
/** §2.2: an element removed with all its content: a tag name, or a tag with a class. */
export type DropRule = string | { readonly tag: string; readonly class: string };

/** §2.2: how one HTML page becomes text. Every field absent is the behaviour (the GOV.UK bytes stay pinned). */
export interface PageTextConfig {
  /** The element whose text is kept; its end is found by counting nested tags of the same name. Absent: first `<main>`. */
  root?: PageRoot;
  /** Elements removed with their content (after the root is taken), each end found by the same counting. */
  drop?: readonly DropRule[];
  /** The title and heading tags; absent: the source's `headingMarkers`. */
  markers?: { readonly title: readonly string[]; readonly heading: readonly string[] };
  /**
   * Verbatim heading texts. A listed heading keeps every line up to the next heading of the same or a higher level; the `# `
   * title line is always kept. A listed heading missing, or present more than once, throws. Absent: no cut.
   */
  sections?: readonly string[];
}

export type PageFormat = 'html' | 'oscal';

/** §4: a topic of the `covers` line. */
export interface SourceTopic { readonly topic: string; readonly pages: readonly string[] }

/** §2.2: the text config of one page. */
export const pageTextConfigOf = (src: HandbookSource, page: string): PageTextConfig | undefined => src.pageTextConfig?.[page];
/** §2.3: the format of one page (absent: `html`). */
export const pageFormatOf = (src: HandbookSource, page: string): PageFormat => src.pageFormat?.[page] ?? 'html';

/** §13: the number of reads of a source's reader plan (absent: 1). */
export const readerReadsOf = (src: HandbookSource): number =>
  src.readerReads ?? 1;

export const phaseIdOf = (src: HandbookSource, name: string): string => `${src.prefix}${name}`;
export const phaseIdsOf = (src: HandbookSource): string[] => src.phases.map((p) => phaseIdOf(src, p.name));
export const sourceIdFor = (src: HandbookSource, page: string): string => `S.${src.slug}.${page}`;
export const textFileFor = (src: HandbookSource, page: string): string => `S.${src.slug}.${page}.txt`;
/** The page URL: the page's origin URL when the source has origins, else the template. */
export const pageUrlFor = (src: HandbookSource, page: string): string => src.origins?.[page]?.url ?? src.pageUrlTemplate.split('{page}').join(page);
export const sourceIdsOf = (src: HandbookSource): string[] => src.pages.map((p) => sourceIdFor(src, p));

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = (xs: readonly string[]): string => xs.map(escape).join('|');

/** The locator grammar of a source: `S.<slug>.<page>.txt#<n>@<start>-<end>`. */
export const locatorReOf = (src: HandbookSource): RegExp =>
  new RegExp(`^S\\.${escape(src.slug)}\\.(${alternation(src.pages)})\\.txt#([1-9][0-9]*)@(0|[1-9][0-9]*)-([1-9][0-9]*)$`);

/** The unit reference grammar of a source: `<page>#<n>`. */
export const unitRefReOf = (src: HandbookSource): RegExp => new RegExp(`^(${alternation(src.pages)})#([1-9][0-9]*)$`);

/**
 * The phase-word pattern of a source: each word whole (no letter or digit on either side). Any-case sources keep the
 * pattern byte for byte. Case-sensitive sources are longest first, and a space inside a phase word matches any
 * whitespace run, so a word split by a PDF line break still matches.
 */
export const phaseWordReOf = (src: HandbookSource): RegExp =>
  src.phaseWordsAnyCase
    ? new RegExp(`(?<![\\p{L}\\p{N}])(${alternation(src.phaseWords)})(?![\\p{L}\\p{N}])`, 'giu')
    : new RegExp(`(?<![\\p{L}\\p{N}])(${longestFirst(src.phaseWords).map((w) => w.split(' ').map(escape).join('\\s+')).join('|')})(?![\\p{L}\\p{N}])`, 'gu');

const longestFirst = (xs: readonly string[]): string[] => [...xs].sort((a, b) => b.length - a.length);

/** The phase name a matched phase word names (`Alpha` -> `alpha` when the source matches any case). */
export function phaseOfWord(src: HandbookSource, word: string): string {
  const i = src.phaseWordsAnyCase
    ? src.phaseWords.findIndex((w) => w.toLowerCase() === word.toLowerCase())
    : src.phaseWords.indexOf(word.replace(/\s+/gu, ' '));
  if (i < 0) throw new Error(`phaseOfWord: "${word}" is not a phase word of ${src.id}`);
  return src.phases[i]!.name;
}

/**
 * The config refuses what this step has not built. runs only one-phase-per-page sources with flat lists and no
 * sequence pointer; anything else throws here, at the first use, rather than being run as if it were GOV.UK.
 */
export function assertBuilt(src: HandbookSource): void {
  const not: string[] = [];
  if (src.nestedItems) not.push('nestedItems');
  if (src.sequenceCues.length) not.push('sequence pointers');
  if (src.pdf === undefined) {
    // the HTML path: one phase per page, any-case words; the features below are built for PDF sources only
    if (src.phases.some((p) => p.section !== null)) not.push('phases cut from sections');
    if (!src.phaseWordsAnyCase) not.push('case-sensitive longest-first phase words');
    if (src.phases.length !== src.pages.length || src.phases.some((p, i) => p.page !== src.pages[i] || p.name !== p.page)) not.push('a phase that is not its own page');
  } else {
    // §9 M4: phases cut from chapter headings on ONE page; case-sensitive, longest-first phase words
    if (src.pages.length !== 1) not.push('a PDF source has exactly one page');
    if (src.phases.some((p) => p.page !== src.pages[0] || p.section === null)) not.push('every PDF phase is a chapter section of the one page');
    if (src.phaseWordsAnyCase) not.push('PDF phase words are case-sensitive');
    if (src.phases.length !== src.pdf.phaseChapters.length) not.push('pdf.phaseChapters must name the phases one for one');
  }
  if (src.phaseWords.length !== src.phases.length) not.push('phaseWords must name the phases one for one');
  // §7: the multi-origin HTML fields name only the source's pages, with values this step has built
  const isPage = (k: string): boolean => src.pages.includes(k);
  for (const [field, rec] of [['origins', src.origins], ['pageTextConfig', src.pageTextConfig], ['pageFormat', src.pageFormat]] as const) {
    if (rec !== undefined) for (const k of Object.keys(rec)) if (!isPage(k)) not.push(`${field} names "${k}", which is not a page`);
  }
  if (src.pdf !== undefined && (src.origins !== undefined || src.pageTextConfig !== undefined || src.pageFormat !== undefined)) not.push('origins, page text config and page format are built for HTML sources only');
  for (const [p, f] of Object.entries(src.pageFormat ?? {})) {
    if (f !== 'html' && f !== 'oscal') not.push(`page ${p}: format "${String(f)}" is not html or oscal`);
    if (f === 'oscal' && src.pageTextConfig?.[p] !== undefined) not.push(`page ${p} is an oscal page and has an HTML text config`);
  }
  for (const [p, c] of Object.entries(src.pageTextConfig ?? {})) {
    const secs = c.sections ?? [];
    if (secs.some((s) => typeof s !== 'string' || s.trim() === '' || s !== s.replace(/\s+/g, ' ').trim())) not.push(`page ${p}: a listed section is empty or not one line`);
    if (new Set(secs).size !== secs.length) not.push(`page ${p}: a section is listed twice`);
  }
  if ((src.noSentenceBreakAfter ?? []).some((w) => typeof w !== 'string' || w === '' || /\s/.test(w))) not.push('noSentenceBreakAfter holds an empty or spaced entry');
  const share = src.goldenMustCheckMinShare;
  if (share !== undefined && !(share > 0 && share <= 1)) not.push(`goldenMustCheckMinShare ${share} is not in (0, 1]`);
  if (not.length) throw new Error(`handbook source ${src.id}: not built in A27 step 1: ${not.join('; ')}`);
  // §1, §8 licence gate: every page of a multi-origin source has an origin, and its licence is allowed
  if (src.origins !== undefined) {
    for (const p of src.pages) {
      const o = src.origins[p];
      if (o === undefined) throw new Error(`handbook source ${src.id}: page ${p} has no origin`);
      if (!(HANDBOOK_LICENCES as readonly string[]).includes(o.licence)) throw new Error(`handbook source ${src.id}: page ${p} origin licence "${o.licence}" is not one of ${HANDBOOK_LICENCES.join(', ')}`);
    }
  }
}
