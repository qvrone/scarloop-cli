/**
 * The `said` tokenizer (section 3.3a step 1). Code, no model: it pulls out of the person's words the constants any
 * plan or goal must carry. Quoted strings, host names, file names, installed-app names, numbers.
 */
import { nameKey } from './types.js';

const HOST = /\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|in|edu|gov|co|ai|app)\b/gi;
const FILE = /\b[\w-]+\.(?=[a-z0-9]{1,5}\b)[a-z0-9]*[a-z][a-z0-9]*\b/gi;
// Numbers in any script (\p{Nd}); a number glued to letters is part of a word (COVID19, 10k, 1e5), never a number.
const EXPONENT = /(?<![\p{L}\p{N}_])\p{Nd}+(?:\.\p{Nd}+)?e[+-]?\p{Nd}+(?![\p{L}\p{N}_])/giu;
const MIXED_WORD = /(?<![\p{L}\p{N}_])(?=[\p{L}_]*\p{Nd})(?=\p{N}*[\p{L}_])[\p{L}\p{N}_]+/gu;
const NUMBER = /(?<![\p{L}\p{N}_])\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?(?![\p{L}_])/gu;

/** The ASCII digit of any Unicode decimal digit: a digit block starts at its zero, so the place in the run of digits is the value. */
function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (ch) => {
    if (ch >= '0' && ch <= '9') return ch;
    let at = ch.codePointAt(0)!;
    const here = at;
    while (at > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(at - 1))) at -= 1;
    return String((here - at) % 10);
  });
}

export interface SaidOptions { /** names of the apps installed on this computer (a fact, read by code) */ installedApps?: readonly string[] }

/** The constants, in the order they appear, each once. Numbers have their thousands commas removed. */
export function saidConstantsOf(words: string, options: SaidOptions = {}): string[] {
  let rest = words.normalize('NFKC');
  const found: Array<{ at: number; text: string }> = [];
  const take = (re: RegExp, pick: (m: RegExpExecArray) => string | null) => {
    for (const m of [...rest.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))]) {
      const text = pick(m as RegExpExecArray);
      if (text === null || text === '') continue;
      found.push({ at: m.index ?? 0, text });
      rest = `${rest.slice(0, m.index)}${' '.repeat(m[0].length)}${rest.slice((m.index ?? 0) + m[0].length)}`;
    }
  };
  take(/"([^"\n]{1,200})"|“([^”\n]{1,200})”|(?<![\w])'([^'\n]{1,200})'(?![\w])/g, (m) => (m[1] ?? m[2] ?? m[3] ?? '').trim());
  take(HOST, (m) => m[0].toLowerCase());
  take(FILE, (m) => m[0]);
  for (const app of [...(options.installedApps ?? [])].sort((a, b) => b.length - a.length)) {
    if (app.trim() === '') continue;
    const esc = app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    take(new RegExp(`(?<![\\w])${esc}(?![\\w])`, 'gi'), () => app);
  }
  take(EXPONENT, (m) => asciiDigits(m[0]).toLowerCase());
  take(MIXED_WORD, (m) => m[0]);
  take(NUMBER, (m) => asciiDigits(m[0]).replace(/,/g, '').replace(/\.$/, ''));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of found.sort((a, b) => a.at - b.at)) {
    const k = nameKey(f.text);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(f.text);
  }
  return out;
}
