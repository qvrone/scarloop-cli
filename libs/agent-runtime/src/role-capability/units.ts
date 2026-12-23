import { createHash } from 'node:crypto';

/**
 * E7 units. A unit ends:
 *   - at a line break;
 *   - at `;`;
 *   - at `,` or `.` when white space or the end of the brief follows;
 *   - at `+` when white space stands on both sides. There is no word list. "C++", "Node.js" and "v1.2" stay whole.
 * Each unit is trimmed of white space; its `at` is the character offset of its first character in the brief. Empty
 * pieces make no unit. Ids are `u1`, `u2`, … in order. The brief is pinned by its sha256 for the run.
 */

export interface Unit { id: string; n: number; text: string; at: number }
export interface PinnedBrief { text: string; sha256: string; units: Unit[] }

const WS = /\s/;

/** True when the character at i ends a unit (the character itself is not part of any unit). */
export function isCut(brief: string, i: number): boolean {
  const c = brief[i]!;
  if (c === '\n' || c === '\r' || c === ';') return true;
  const next = i + 1 < brief.length ? brief[i + 1]! : null;
  if (c === ',' || c === '.') return next === null || WS.test(next);
  if (c === '+') return i > 0 && WS.test(brief[i - 1]!) && next !== null && WS.test(next);
  return false;
}

export function cutUnits(brief: string): Unit[] {
  const out: Unit[] = [];
  let start = 0;
  const push = (end: number): void => {
    const piece = brief.slice(start, end);
    const lead = piece.length - piece.trimStart().length;
    const text = piece.trim();
    if (text !== '') out.push({ id: `u${out.length + 1}`, n: out.length + 1, text, at: start + lead });
  };
  for (let i = 0; i < brief.length; i++) {
    if (isCut(brief, i)) { push(i); start = i + 1; }
  }
  push(brief.length);
  return out;
}

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export function pinBrief(text: string): PinnedBrief {
  return { text, sha256: sha256Hex(text), units: cutUnits(text) };
}
