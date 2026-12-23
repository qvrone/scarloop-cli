import { findRedactionSpans } from '../memory/scrub.js';

/**
 * CAG-PII-1 / CAG-PII-2: no personal contact or identity value in the block.
 *
 * Removed, wherever they appear in a source: phone, e-mail, ID number, date of birth, address. They are found by the memory scrubber's own rules (`findRedactionSpans`), so the block, the memory store and
 * the graph agree on what is sensitive. Kept: money amounts (a price list is what the block is for) and ordinary words,
 * including capitalised product and staff names. The scrubber's NAME rules are NOT used: they read any capitalised word as a
 * name and would destroy a catalogue ("Deep Tissue Massage" becomes "a name"). Names are handled by what may enter the block
 * at all: only documents and facts the owner marked stable, never a customer record, a transcript or an appointment row.
 *
 * After removal the text is scanned again. A value that survives (one the first pass found but could not replace, or a number /
 * e-mail / address line the first pass missed) drops the source from the block (CAG-PII-2): fail closed, with the source id
 * recorded.
 */

export const REMOVED_CATEGORIES: ReadonlySet<string> = new Set(['EMAIL', 'PHONE', 'ID_NUMBER', 'DOB', 'ADDRESS']);

/**
 * Not removed, on purpose: DOSAGE, ALLERGEN, MEDICATION (health words) and AMOUNT. The first three are cue-driven guesses in the
 * scrubber that take ordinary words ("Sundays", "Enterprise" read as a medication in a first measurement of this block), and a
 * business's reference text names its services and products, not a person's health. A person's health lives in customer records,
 * which can never be a source (CAG-SRC-1). AMOUNT stays because a price list is the point.
 */

/** An ID number has at least this many digits ("AES-256" is a cipher, not an ID; a PAN has four, a passport seven, an Aadhaar twelve). */
export const MIN_ID_DIGITS = 4;

function isRemovable(span: { category: string; value: string }): boolean {
  if (!REMOVED_CATEGORIES.has(span.category) || span.value.length === 0) return false;
  if (span.category === 'ID_NUMBER' && span.value.replace(/\D/g, '').length < MIN_ID_DIGITS) return false;
  return true;
}

/** Written in place of a removed value. Contains no digit and nothing the scrubber reads as a value. */
export const REMOVED_MARK = '[removed]';

export interface ScrubbedReference {
  text: string;
  /** Count of removed values by scrubber category. */
  removed: Record<string, number>;
  /** False when a value of a removed category is still present after removal (CAG-PII-2). */
  clean: boolean;
}

function valuesToRemove(text: string): Array<{ value: string; category: string }> {
  const seen = new Map<string, string>();
  for (const span of findRedactionSpans(text)) {
    if (isRemovable(span) && !seen.has(span.value)) seen.set(span.value, span.category);
  }
  // Longest first: "14 MG Road" must go whole before "14 MG" is looked for inside what is left.
  return [...seen].map(([value, category]) => ({ value, category })).sort((a, b) => b.value.length - a.value.length);
}

/**
 * The independent check CAG-PII-2 runs on whatever a scrubber returned: does the text still hold a number, e-mail or address
 * line the detector can see? (The same detector, a second look at the output, so a scrubber that is swapped out or broken
 * cannot hand a value through.)
 */
export function holdsContactValue(text: string): boolean {
  return valuesToRemove(text).some((v) => /[0-9@]/.test(v.value));
}

export function scrubReference(raw: string): ScrubbedReference {
  let text = raw;
  const removed: Record<string, number> = {};
  const first = valuesToRemove(raw);
  for (const { value, category } of first) {
    let count = 0;
    let at = text.indexOf(value);
    while (at >= 0) {
      text = text.slice(0, at) + REMOVED_MARK + text.slice(at + value.length);
      count += 1;
      at = text.indexOf(value, at + REMOVED_MARK.length);
    }
    if (count > 0) removed[category] = (removed[category] ?? 0) + count;
  }
  // What counts as "still there": a value found in the first pass that is still in the text, or any value with a digit or an @
  // (a number, an address line, an e-mail). A bare word found only on the second pass is the scrubber reading its own marker
  // ("allergic to [removed]" makes "to" look like an allergen), not a value that got through.
  const firstValues = new Set(first.map((v) => v.value));
  const clean = !valuesToRemove(text).some((v) => firstValues.has(v.value) || /[0-9@]/.test(v.value));
  return { text, removed, clean };
}
