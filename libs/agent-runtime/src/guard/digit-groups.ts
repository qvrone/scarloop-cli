/**
 * GD-3 — checksummed numeric IDs in whatever grouping they arrive.
 *
 * GD-2's `guard.aadhaar` rule knows the printed 4-4-4 shape. A voice transcript
 * groups digits however the caller read them (`234 567 890 124`), and a pasted
 * card breaks lines (`2345\n6789\n0124`). So the guard looks at digit GROUPS:
 * maximal runs of digits joined by short separator runs. Every run-aligned
 * window is reduced to its digits and decided by its checksum alone:
 * 12 digits, Verhoeff-valid → Aadhaar; 13–19 digits, Luhn-valid → card.
 *
 * A checksum-valid window is a complete value: it is replaced exactly, never
 * grown over the numbers around it (VERDICT-2 F2). Windows that overlap are
 * never chosen between: the string is refused (`sweepIdentifiers`, BAR C2).
 *
 * Comma is not a separator: JSON arrays and amounts would become one group.
 */

import { allSameDigit, luhnValid, verhoeffValid } from './checksums.js';
import type { GuardFinding } from './detect.js';
import { GuardAmbiguousError, type GuardBudget } from './refusals.js';

/** Space, tab, CR, LF, NBSP, figure, thin, narrow no-break and ideographic space, `-`, `.`, `/`, en dash, em dash. */
export const GROUP_SEPARATOR = '[ \\t\\r\\n\\u00a0\\u2007\\u2009\\u202f\\u3000./\\-\\u2013\\u2014]';
export const MAX_GROUP_SEPARATOR = 3;
export const MAX_GROUP_WINDOW_DIGITS = 19;

export interface DigitGroup {
  start: number;
  end: number;
  runs: Array<{ start: number; end: number }>;
}

/** Every maximal digit group in `text`, in order. Linear: digits and separators are disjoint classes. */
export function digitGroups(text: string): DigitGroup[] {
  const groups: DigitGroup[] = [];
  const re = new RegExp(`\\d+(?:${GROUP_SEPARATOR}{1,${MAX_GROUP_SEPARATOR}}\\d+)*`, 'g');
  for (const m of text.matchAll(re)) {
    const runs: DigitGroup['runs'] = [];
    for (const r of m[0].matchAll(/\d+/g)) runs.push({ start: m.index + r.index, end: m.index + r.index + r[0].length });
    groups.push({ start: m.index, end: m.index + m[0].length, runs });
  }
  return groups;
}

function finding(start: number, end: number, kind: 'aadhaar' | 'card_number', ruleId: string): GuardFinding {
  return { start, end, kind, class: 'pii', ruleId, confidence: 'high' };
}

/** Aadhaar and card numbers inside digit groups, any grouping. Sorted by start, then longest. */
export function detectGrouped(text: string, groups: readonly DigitGroup[] = digitGroups(text), budget?: GuardBudget): GuardFinding[] {
  const out: GuardFinding[] = [];
  for (const { runs } of groups) {
    for (let i = 0; i < runs.length; i++) {
      let digits = '';
      for (let j = i; j < runs.length; j++) {
        digits += text.slice(runs[j].start, runs[j].end);
        if (digits.length > MAX_GROUP_WINDOW_DIGITS) break;
        const start = runs[i].start;
        const end = runs[j].end;
        let f: GuardFinding | undefined;
        if (digits.length === 12 && digits[0] >= '2' && verhoeffValid(digits)) f = finding(start, end, 'aadhaar', 'gd3.aadhaar_grouped');
        else if (digits.length >= 13 && luhnValid(digits) && !allSameDigit(digits)) f = finding(start, end, 'card_number', 'gd3.card_grouped');
        if (f) {
          budget?.spend();
          out.push(f);
        }
      }
    }
  }
  return out.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** True when offset `i` sits between two digits: an edge there would split a digit run. */
function splitsRun(text: string, i: number): boolean {
  return i > 0 && i < text.length && /\d/.test(text[i - 1]) && /\d/.test(text[i]);
}

/**
 * The identifier candidates to replace (BAR C2). No reading is chosen: every candidate is an interval, and one
 * sort-and-sweep accepts a candidate only when no other candidate overlaps it and both its edges are on
 * digit-run boundaries. Anything else refuses the whole string (`GuardAmbiguousError`), before any token is
 * allocated. Identical (start, end, kind) candidates are one. O(n log n). Result sorted by start, disjoint.
 */
export function sweepIdentifiers(candidates: readonly GuardFinding[], text: string): GuardFinding[] {
  const seen = new Set<string>();
  const list: GuardFinding[] = [];
  for (const c of candidates) {
    const key = `${c.start}:${c.end}:${c.kind}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push(c);
    }
  }
  list.sort((a, b) => a.start - b.start || a.end - b.end);
  const accepted: GuardFinding[] = [];
  const overlapping: GuardFinding[] = [];
  const split: GuardFinding[] = [];
  for (let i = 0; i < list.length;) {
    let j = i + 1;
    let end = list[i].end;
    while (j < list.length && list[j].start < end) end = Math.max(end, list[j++].end);
    const c = list[i];
    if (j - i > 1) overlapping.push(...list.slice(i, j));
    else if (splitsRun(text, c.start) || splitsRun(text, c.end)) split.push(c);
    else accepted.push(c);
    i = j;
  }
  if (overlapping.length > 0) throw new GuardAmbiguousError('overlap', overlapping);
  if (split.length > 0) throw new GuardAmbiguousError('split_run', split);
  return accepted;
}
