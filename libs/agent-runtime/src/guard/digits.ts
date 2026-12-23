/**
 * GD-3 — every decimal digit, not only ASCII (BAR D2, VERDICT-4 F2).
 *
 * The guard's detectors read `\d`, which is ASCII. A Sarvam transcript can carry
 * native numerals (`२३४५ ६७८९ ०१२४`), and fullwidth digits arrive from pasted
 * text, so an Aadhaar in those digits was never a candidate and reached the
 * provider whole. Detection therefore runs on a scan form of the string in which
 * every `\p{Nd}` code point is its ASCII digit. The vault and the output keep the
 * original code units: the scan form decides, it is never sent.
 *
 * A BMP digit is one UTF-16 unit, so the scan form has the same offsets. An astral
 * digit (mathematical bold, Adlam, …) is two units mapped to one: `toText` maps
 * scan offsets back to the text.
 */

const ND = /\p{Nd}/u;
const NON_ASCII_ND = /(?![0-9])\p{Nd}/u;

/** Code point → its value 0–9, for every `\p{Nd}` code point. Built once, on the first non-ASCII digit. */
let table: Map<number, number> | undefined;

function ndTable(): Map<number, number> {
  if (table) return table;
  const t = new Map<number, number>();
  // Unicode keeps every decimal digit set contiguous and in order 0–9, so each maximal run of
  // `\p{Nd}` code points is a whole number of sets of ten. All of them lie below U+20000.
  let run = 0;
  for (let cp = 0; cp < 0x20000; cp++) {
    if (cp >= 0xd800 && cp < 0xe000) { run = 0; continue; }
    if (ND.test(String.fromCodePoint(cp))) t.set(cp, run++ % 10);
    else run = 0;
  }
  table = t;
  return t;
}

/** The value 0–9 of a `\p{Nd}` code point, −1 for anything else. */
export function ndValue(cp: number): number {
  if (cp >= 48 && cp <= 57) return cp - 48;
  if (cp < 0x80) return -1;
  return ndTable().get(cp) ?? -1;
}

/** `s` with every `\p{Nd}` code point replaced by its ASCII digit. */
export function asciiDigits(s: string): string {
  return NON_ASCII_ND.test(s) ? scanForm(s).scan : s;
}

export interface ScanForm {
  /** The text with every decimal digit as ASCII: what the detectors read. */
  scan: string;
  /** The text offset of scan offset `i` (0 ≤ i ≤ scan.length). */
  toText(i: number): number;
}

const identity = (i: number) => i;

/** The scan form of `text`. Text with no non-ASCII digit is returned as it is, with the identity map. */
export function scanForm(text: string): ScanForm {
  if (!NON_ASCII_ND.test(text)) return { scan: text, toText: identity };
  let scan = '';
  let astral = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    const v = cp >= 0x80 ? ndValue(cp) : -1;
    if (v >= 0) {
      scan += String.fromCharCode(48 + v);
      if (ch.length === 2) astral = true;
    } else scan += ch;
  }
  if (!astral) return { scan, toText: identity };
  const at = new Int32Array(scan.length + 1);
  let i = 0;
  let j = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (ch.length === 2 && ndValue(cp) >= 0) {
      at[i++] = j;
    } else {
      for (let k = 0; k < ch.length; k++) at[i++] = j + k;
    }
    j += ch.length;
  }
  at[i] = j;
  return { scan, toText: (n) => at[n] as number };
}
