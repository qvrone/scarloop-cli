/**
 * The fixed words a masked value may be shown as, and nothing else. A `masked` segment's `kind` is one of
 * `MASK_KINDS` (the schema refuses any other text), so no value can ride in it. pii a redaction category as
 * memory/scrub.ts renders it ("a phone number"), or "personal data" undeclared "a value of an undeclared field"; a
 * goal state's free text: "a reason in free text" stated the goal lint's kinds of a value the person wrote
 * (logic/goal-lint.ts StatedValue) Pure data; imports nothing but the redaction vocabulary.
 */
import type { StatedValue } from '../logic/goal-lint.js';
import { SCRUB_VOCABULARY } from '../memory/scrub.js';

export const MASK_WORDS = Object.freeze({
  pii: 'personal data',
  undeclared: 'a value of an undeclared field',
  freeText: 'a reason in free text',
  statedOther: 'a value',
});

/** A redaction category -> the words scrub.ts renders it with. */
export const PII_WORDS: ReadonlyMap<string, string> = new Map(SCRUB_VOCABULARY.map((v) => [v.category, v.renders]));

/** A stated value's kind (phone and email in scrub.ts's words). */
export const STATED_KIND_WORDS: Readonly<Record<StatedValue['kind'], string>> = Object.freeze({
  amount: 'an amount', number: 'a number', email: PII_WORDS.get('EMAIL')!, phone: PII_WORDS.get('PHONE')!, id: 'an id', quoted: 'a quoted text',
});

/** Every word a masked segment's kind may be. */
export const MASK_KINDS = Object.freeze([...new Set([...PII_WORDS.values(), ...Object.values(MASK_WORDS), ...Object.values(STATED_KIND_WORDS)])]) as readonly [string, ...string[]];
