/**
 * §2 / §9 / §10: the per-source numbers and LITERALS of a PDF handbook source. Pure data. Every value here is a
 * config number or a hand-written literal named by the algorithm doc, labelled as such; none produces a rule.
 *
 * P1 builds the text pipeline only; the PM² source config itself (`sources/pm2.ts`) is P2 and will carry one of these.
 */
export interface PdfTextConfig {
  /** §10.2: the footer string, a config literal (code does not search for it). */
  footerString: string;
  /** §10.2: the footer string must be a substring of a line on at least this many pages (PM²: 100). */
  footerMinPages: number;
  /** §9 B1: the blank-page furniture literal (hand-written, labelled). */
  blankPageLiteral: string;
  /** §9 M3: the first non-empty line of a Contents page. */
  contentsLabel: string;
  /** §9 B2 §2.5: a line continues onto the next only when it is at least this many characters long (code points). */
  wrapMin: number;
  /** §9 M5: a one-line block of at most this many words directly before a list is its lead-in (label). */
  listLabelMaxWords: number;
  /** §10.5 (D9): the table header lines, a hand-written list. */
  tableHeaders: readonly string[];
  /** §9 M3: the "Phase Gate" lint phrase, matched as whole words at the start of a heading title in a phase chapter. */
  gateLintPhrase: string;
  /** The chapter numbers that are phase chapters (PM²: 5, 6, 7, 8), in phase order. */
  phaseChapters: readonly string[];
  /** §9 M3: the section range whose spans may be cited by single-span edges only (PM²: */
  edgeOnlyRange: string;
}

/**
 * The PM² Guide 3.1 values, exactly §9/§10 measured them. Exported for P1's tests and for P2's source config.
 */
export const PM2_PDF_TEXT: PdfTextConfig = Object.freeze({
  footerString: 'The PM² Methodology Guide v3.1',
  footerMinPages: 100,
  blankPageLiteral: 'This page is intentionally left blank',
  contentsLabel: 'Table of Contents',
  wrapMin: 70,
  listLabelMaxWords: 4,
  // §12.2: the marks these give are pinned by `table-marks-measured`
  tableHeaders: Object.freeze([
    'Key Participants Description',
    'RAM (RASCI) AGB PSC PO BM BIG SP PM PCT',
    'RAM/RASCI AGB PSC PO BM BIG SP PM PCT',
  ]),
  gateLintPhrase: 'Phase Gate',
  phaseChapters: Object.freeze(['5', '6', '7', '8']),
  edgeOnlyRange: '3.2',
});

/** One refusal of the PDF text pipeline. */
export interface PdfRefusal {
  id:
    | 'hb.furniture_zone'
    | 'hb.furniture_footer'
    | 'hb.config_title'
    | 'hb.quote_cross_extractor'
    | 'hb.quote_private_use'
    | 'hb.extractor_omission'
    | 'hb.reverse_miss_stale'
    | 'hb.table_span';
  page: number | null;
  detail: string;
}

/** "whitespace" is every character matched by `\s` with the `u` flag. */
export const stripWs = (s: string): string => s.replace(/\s/gu, '');

/** §9 M2: a private-use character (U+E000-U+F8FF; PM²'s U+F052 tick). Written with escapes. */
export const PRIVATE_USE_RE = new RegExp('[\\uE000-\\uF8FF]', 'u');