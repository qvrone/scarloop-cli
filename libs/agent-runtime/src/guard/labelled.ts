/**
 * GD-3 — a labelled value is read from its label (BAR B2).
 *
 * GD-2's `scrub.ID_NUMBER_labelled` stops its value at the first character
 * outside `[A-Za-z0-9-]`, so `Aadhaar no: 2345<NBSP>6789<NBSP>0124` is found as
 * `2345` alone. The label is strong evidence that the digits after it are one
 * value, so the guard reads on from the labelled span across any Unicode space
 * and common punctuation, and replaces the complete value:
 * - a checksum-valid identifier when the whole read is one (an Aadhaar label
 *   admits only a Verhoeff-valid 12-digit Aadhaar); a read with two checksum
 *   readings, or with digits after its only one, is refused, not cut;
 * - otherwise the whole read, when it keeps one format (the same connector each
 *   time); a read whose connector changes (`account no: 1234.5678.9012 500`) is
 *   refused, never cut to its prefix with the rest sent beside the token.
 * A read that stops at a bound is not a value: it is refused (BAR C3), never
 * replaced as a prefix with the rest of the identifier sent beside the token.
 */

import { luhnValid, verhoeffValid } from './checksums.js';
import type { GuardFinding } from './detect.js';
import { GuardAmbiguousError } from './refusals.js';

/** Every Unicode space (JS `\s`), `,`, `.`, `/`, `:`, `-`, en dash, em dash. */
export const LABEL_CONNECTOR = '[\\s,./:\\-\\u2013\\u2014]';
export const MAX_LABEL_CONNECTOR = 4;
/** The only bound on a read: a run has at least one digit, so no separate run bound is needed (19 one-digit runs read whole). */
export const MAX_LABEL_DIGITS = 19;
/** How far past a stopped read the guard looks for a connector run that leads to more digits. */
export const LABEL_TAIL_SCAN = 64;
const LABEL_LOOKBACK = 40;
export const AADHAAR_LABEL_RE = /\b(?:aadhaa?r|uid(?:ai)?)\b[^\n]{0,24}$/i;

/** An Aadhaar label, its optional words, then the first digit of the value. Every repetition bounded: linear. */
const AADHAAR_LABEL_VALUE_RE = /\b(?:aadhaa?r|uid(?:ai)?)\b(?:[^\S\n]{0,4}(?:card|number|num|no\.?|#)){0,3}[^\S\n]{0,4}(?:is|:|-)?[^\S\n]{0,4}(\d+)/gi;

/** Labels GD-3 reads itself: an Aadhaar label whose value starts with any number of digits (GD-2 needs 4). */
export function detectLabelled(text: string): GuardFinding[] {
  const out: GuardFinding[] = [];
  for (const m of text.matchAll(AADHAAR_LABEL_VALUE_RE)) {
    const end = m.index + m[0].length;
    out.push({ start: end - m[1].length, end, kind: 'id_number', class: 'pii', ruleId: 'gd3.aadhaar_label', confidence: 'high' });
  }
  return out;
}

/** Findings whose value `extendLabelled` reads on. */
export const LABELLED_RULES = new Set(['scrub.ID_NUMBER_labelled', 'gd3.aadhaar_label']);

interface Piece {
  start: number;
  end: number;
  connector: string;
}

const STEP_RE = new RegExp(`(${LABEL_CONNECTOR}{1,${MAX_LABEL_CONNECTOR}})(\\d+)`, 'y');
/** Past a stopped read: a connector run (any length up to the scan) and then a digit, or a scan that never ends. */
const TAIL_RE = new RegExp(`${LABEL_CONNECTOR}{1,${LABEL_TAIL_SCAN}}(?=\\d)|${LABEL_CONNECTOR}{${LABEL_TAIL_SCAN}}`, 'y');

/** The labelled finding `f` grown to its complete value. Never starts before `f.start`. Throws `GuardAmbiguousError('label_bound')`. */
export function extendLabelled(text: string, f: GuardFinding): GuardFinding {
  // GD-2's value class admits `-`, so its span can already hold several runs (`2345-6789-0124`): read them as runs.
  const pieces: Piece[] = /^\d+(?:-\d+)+$/.test(text.slice(f.start, f.end))
    ? [...text.slice(f.start, f.end).matchAll(/\d+/g)].map((r, k) => ({ start: f.start + r.index, end: f.start + r.index + r[0].length, connector: k === 0 ? '' : '-' }))
    : [{ start: f.start, end: f.end, connector: '' }];
  let digits = text.slice(f.start, f.end).replace(/\D/g, '').length;
  let at = f.end;
  for (;;) {
    STEP_RE.lastIndex = at;
    const m = STEP_RE.exec(text);
    if (!m) {
      // Stopped on a connector run longer than the read admits that still leads to digits: not complete.
      TAIL_RE.lastIndex = at;
      if (TAIL_RE.test(text)) throw new GuardAmbiguousError('label_bound', [f]);
      break;
    }
    digits += m[2].length;
    if (digits > MAX_LABEL_DIGITS) throw new GuardAmbiguousError('label_bound', [f]);
    pieces.push({ start: at + m[1].length, end: at + m[0].length, connector: m[1] });
    at += m[0].length;
  }

  if (pieces.every((p) => /^\d+$/.test(text.slice(p.start, p.end)))) {
    // Every run-aligned prefix that passes a checksum is a reading. None is chosen over another: one reading
    // that is the whole read is the value; two readings, or one that leaves read digits after it, refuse.
    const aadhaarOnly = AADHAAR_LABEL_RE.test(text.slice(Math.max(0, f.start - LABEL_LOOKBACK), f.start));
    const readings: GuardFinding[] = [];
    let d = '';
    for (const p of pieces) {
      d += text.slice(p.start, p.end);
      if (d.length === 12 && d[0] >= '2' && verhoeffValid(d)) readings.push({ ...f, end: p.end, kind: 'aadhaar', ruleId: 'gd3.aadhaar_labelled' });
      else if (!aadhaarOnly && d.length >= 13 && luhnValid(d)) readings.push({ ...f, end: p.end, kind: 'card_number', ruleId: 'gd3.card_labelled' });
    }
    // The error names the competing intervals (offsets only): the readings, or the one reading and the whole read.
    if (readings.length > 1) throw new GuardAmbiguousError('overlap', readings);
    if (readings.length === 1 && readings[0].end !== at) throw new GuardAmbiguousError('overlap', [readings[0], { ...f, end: at }]);
    if (readings.length === 1) return readings[0];
  }

  // No checksum reading: the value is the whole read in one format. A read whose connector changes holds two readings
  // (the same-connector prefix, or all of it); none is chosen: refused.
  let end = f.end;
  for (let j = 1; j < pieces.length && pieces[j].connector === pieces[1].connector; j++) end = pieces[j].end;
  if (end !== at) throw new GuardAmbiguousError('label_bound', [f]);
  return { ...f, end, kind: 'id_number', ruleId: 'gd3.id_labelled' };
}
