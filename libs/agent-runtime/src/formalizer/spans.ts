/**
 * The span splitter: code, not the model, cuts the source into small numbered spans so F, R1 and R2 can cite them by
 * number. A source is split into lines; a bullet or numbered line is one unit; other lines join into sentences (split
 * after `.`, `!`, `?`). A sentence is then split
 *   - at a colon that introduces a list (a colon followed by a space and more words): the words before it are one span, and
 *     the list after it is split at its commas and semicolons (a leading "and" / "or" of a list item is dropped);
 *   - outside a list, at semicolons;
 *   - before " then " (the "then ..." part starts the next span).
 * Pure: no model, no clock, no file. `t.spans`: the section-0 sentence becomes 5 spans.
 */
import type { Span } from './candidate.js';

const BULLET = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/;
const tidy = (t: string): string => t.replace(/\s+/g, ' ').trim().replace(/^[,;:]+\s*/, '').replace(/[\s,;:.!?]+$/, '').trim();
const dropJoin = (t: string): string => t.replace(/^(?:and|or)\s+/i, '');

/** Split one sentence at " then " (case-insensitive): the second part keeps the word "then". */
function splitThen(t: string): string[] {
  const out: string[] = [];
  let rest = t;
  for (;;) {
    const m = / then /i.exec(rest);
    if (!m || m.index === 0) { out.push(rest); return out; }
    out.push(rest.slice(0, m.index));
    rest = rest.slice(m.index + 1);
  }
}

/** One sentence (or one bullet item) to its spans' texts. */
export function splitSentence(sentence: string): string[] {
  const parts: string[] = [];
  const colon = /:\s+(?=\S)/.exec(sentence);
  if (colon) {
    parts.push(sentence.slice(0, colon.index));
    const list = sentence.slice(colon.index + colon[0].length);
    for (const item of list.split(/[,;]/)) parts.push(dropJoin(tidy(item)));
  } else {
    for (const piece of sentence.split(';')) parts.push(piece);
  }
  return parts.flatMap(splitThen).map(tidy).filter((x) => x.length > 0);
}

/** Sentences of a block of running text: split after `.`, `!` or `?` followed by white space or the end. */
export function sentencesOf(text: string): string[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat ? flat.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean) : [];
}

/** The whole source to numbered spans (n from 1). */
export function splitSpans(source: string): Span[] {
  const units: string[] = [];
  let para: string[] = [];
  const flush = (): void => { if (para.length) { units.push(...sentencesOf(para.join(' '))); para = []; } };
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.trim()) { flush(); continue; }
    if (BULLET.test(line)) { flush(); units.push(line.replace(BULLET, '')); continue; }
    para.push(line.trim());
  }
  flush();
  const texts = units.flatMap(splitSentence);
  return texts.map((text, i) => ({ n: i + 1, text }));
}

/** The numbered source F, R1 and R2 are shown: one span a line, `[n] text`. */
export const numberSpans = (spans: readonly Span[]): string => spans.map((s) => `[${s.n}] ${s.text}`).join('\n');
