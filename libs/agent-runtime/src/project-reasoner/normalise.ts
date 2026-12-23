/**
 * `normaliseQuote`: the one function both sides of the quote check go through. Unicode NFKC (so a `fi` ligature in a
 * PDF extract equals `fi`); curly quotes and dashes to plain; soft hyphens removed; every run of whitespace, line
 * breaks included, to one space; lower case (the recipe of `normaliseName`, procedure-seed/library.ts). A hyphen at a
 * line end is tried BOTH ways by `quoteInSource`: joined (`evalu-\nation` = `evaluation`) and kept
 * (`state-\nof-the-art` = `state-of-the-art`); either match admits the quote.
 */
import { MAX_QUOTE_WORDS } from './schema.js';

const CURLY_SINGLE = /[\u2018\u2019\u201A\u201B\u2032]/g;
const CURLY_DOUBLE = /[\u201C\u201D\u201E\u201F\u2033]/g;
const DASHES = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g;
const SOFT_HYPHEN = /\u00AD/g;

export function normaliseQuote(s: string): string {
  return s.normalize('NFKC')
    .replace(SOFT_HYPHEN, '')
    .replace(CURLY_SINGLE, "'")
    .replace(CURLY_DOUBLE, '"')
    .replace(DASHES, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Words after normalising (the 15-word cap is counted here, not on the raw text). */
export const quoteWords = (s: string): number => {
  const n = normaliseQuote(s);
  return n === '' ? 0 : n.split(' ').length;
};
export const quoteTooLong = (s: string): boolean => quoteWords(s) > MAX_QUOTE_WORDS;

/** The pinned source text as it may be matched: once with line-end hyphens joined, once with them kept. */
export function sourceVariants(text: string): [string, string] {
  const prepared = text.normalize('NFKC').replace(SOFT_HYPHEN, '').replace(DASHES, '-');
  const joined = prepared.replace(/-[ \t]*\r?\n[ \t]*/g, '');
  const kept = prepared.replace(/-[ \t]*\r?\n[ \t]*/g, '-');
  return [normaliseQuote(joined), normaliseQuote(kept)];
}

/** Is the quote a substring of the source after both are normalised? A deterministic check; a quote not found refuses the fact. */
export function quoteInSource(quote: string, variants: readonly string[]): boolean {
  const q = normaliseQuote(quote);
  if (q === '') return false;
  return variants.some((v) => v.includes(q));
}
