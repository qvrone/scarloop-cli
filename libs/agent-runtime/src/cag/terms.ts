/**
 * Words, not values. CAG-ROUTE-1/2 compare a question with a block by their distinctive words. The stop list is
 * ordinary English question words (no domain, no business, no product), and the stem is "drop a common ending": the
 * same function runs on the block and the question, so both sides agree even where the stem is not a word.
 */

const STOP = new Set(`
about above after again also always another because been before being between both cannot could does doing done down during each
either else even ever every from give have having here hers himself into just like made make many might more most much must need
only other ours please really said same should since some such take tell than that their theirs them then there these they this
those through under until upon very want was were what when where which while whom whose will with within without would your yours
how why who can may are the and for not you our any all has had its let say see too use get got one two
`.split(/\s+/).filter(Boolean));

export const MAX_TERMS = 6_000;

/** Drop one common ending so "refunds" / "refund", "booking" / "booked", "cancellation" / "cancel" can meet. */
export function stem(word: string): string {
  for (const ending of ['ations', 'ation', 'ings', 'ing', 'ies', 'ied', 'ed', 'es', 's']) {
    if (word.length - ending.length >= 4 && word.endsWith(ending)) return word.slice(0, word.length - ending.length);
  }
  return word;
}

/** The distinctive stems of `text`: lower case, letters/digits, at least 4 characters, not a stop word. */
export function termsOf(text: string, max = MAX_TERMS): Set<string> {
  const out = new Set<string>();
  for (const raw of text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 4 || STOP.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(stem(raw));
    if (out.size >= max) break;
  }
  return out;
}

/** Terms two sets share, sorted (so a recorded reason is stable). */
export function sharedTerms(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const small = a.size <= b.size ? a : b;
  const big = small === a ? b : a;
  return [...small].filter((t) => big.has(t)).sort();
}
