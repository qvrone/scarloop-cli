/**
 * §8: the HAND-WRITTEN lists of part B. They are LINT LISTS, labelled as such: none of them produces a rule. They
 * only flag a row, require coverage, or list a unit on the review sheet. Every match runs after the one normaliser
 * (`normaliseQuote`), so `you’ll` and `you'll` are the same.
 */
import { normaliseQuote } from '../normalise.js';
import { escapeRe, sentencesOf } from './pages.js';
import type { HandbookSource } from './source.js';
import { GOVUK_SM } from './sources/govuk-sm.js';

/** LINT LIST: modal and negation words. A row whose unit holds one is flagged, printed and sent to the reader; never refused. */
export const FLAG_WORDS: readonly string[] = Object.freeze([
  'not', 'no', 'never', "don't", 'may', 'might', 'can', 'could', 'should', 'need to', 'if', 'unless', 'except', 'when', 'before',
]);

/**
 * LINT LIST: exit phrases that bind a lead-in when they occur ANYWHERE in it. §3.1: a per-source list, held by the
 * source config; these are `govuk-sm`'s.
 */
export const EXIT_ANYWHERE: readonly string[] = GOVUK_SM.exitPhrases.anywhere;
/** LINT LIST: exit phrases that bind a lead-in only at the START of one of its sentences (`govuk-sm`'s). */
export const EXIT_SENTENCE_START: readonly string[] = GOVUK_SM.exitPhrases.sentenceStart;

/**
 * LINT LIST: role words. The three the doc names, plus the other people words found by reading the four pages. A unit
 * that names one is listed on the review sheet; a role relation is a later doc.
 */
export const ROLE_WORDS: readonly string[] = Object.freeze([
  'service owner', 'delivery manager', 'user researcher',
  'operational delivery colleagues', 'operations colleagues', 'operations staff', 'support staff', 'service team', 'content team',
  'auditor', 'advisors',
]);

/**
 * code review M3: single-vendor product names found in the eight kept texts (S.ss.*.txt), counted by the orchestrator
 * 2026-11-25. LINT LIST: reviewed, never a rule.
 */
export const PRODUCT_WORDS: readonly string[] = Object.freeze([
  'Apigee', 'IAP', 'Cloud Monitoring', 'Cloud Build', 'Cloud Deploy', 'Cloud Storage', 'Google Cloud Billing', 'Google Cloud Observability',
  'Google Cloud', 'BigQuery', 'Data Studio', 'Model Armor', 'Sensitive Data Protection', 'FinOps hub', 'VPC Service Controls', 'VM Manager',
  'Model Registry', 'Gemini Enterprise Agent Platform', 'Gemini', 'Agent Studio', 'Agent Platform Pipelines', 'CodeQL', 'GitHub Marketplace',
]);

const wordRe = (w: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}'])${escapeRe(w)}(?![\\p{L}\\p{N}'])`, 'u');
const FLAG_RES = FLAG_WORDS.map((w) => [w, wordRe(w)] as const);
const ROLE_RES = ROLE_WORDS.map((w) => [w, wordRe(w)] as const);
/** Longest first (a stable sort keeps list order between equal lengths), so "Google Cloud Billing" wins over "Google Cloud". */
const PRODUCT_RES = [...PRODUCT_WORDS].sort((a, b) => b.length - a.length).map((w) => [w, wordRe(w)] as const);

/**
 * The single-vendor product a unit names, or null: whole words, case-sensitive, on the raw unit (no normaliser: it
 * folds no case, but the match is kept on the printed text), the LONGEST entry that matches.
 */
export function productWordIn(unit: string): string | null {
  for (const [w, re] of PRODUCT_RES) if (re.test(unit)) return w;
  return null;
}

/** The flag words in a unit, in list order. */
export function flagWordsIn(unit: string): string[] {
  const n = normaliseQuote(unit);
  return FLAG_RES.filter(([, re]) => re.test(n)).map(([w]) => w);
}

/** The role words in a text, in list order. */
export function roleWordsIn(text: string): string[] {
  const n = normaliseQuote(text);
  return ROLE_RES.filter(([, re]) => re.test(n)).map(([w]) => w);
}

/** The exit phrase a lead-in line matches, or null when it binds nothing. */
export function exitPhraseOf(leadIn: string, src: HandbookSource = GOVUK_SM): string | null {
  const whole = normaliseQuote(leadIn);
  for (const p of src.exitPhrases.anywhere) if (whole.includes(p)) return p;
  for (const s of sentencesOf(leadIn)) {
    const sentence = normaliseQuote(leadIn.slice(s.start, s.end));
    for (const p of src.exitPhrases.sentenceStart) if (sentence.startsWith(p)) return p;
  }
  return null;
}
