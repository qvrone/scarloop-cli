/**
 * §9 M1 (D8), pure: phase words in a span of a PDF source. Case-sensitive, longest first; a space in a phase word
 * matches a line break.
 *   - FULL words ("Planning Phase") place units and set the expected phase.
 *   - BARE first words ("Planning", capital first letter) count ONLY for the edge rule, and only in a span that also holds a full
 *     phase word of a DIFFERENT phase. A hand-written rule, labelled as such (D8). A bare word never places a unit.
 */
import { phaseOfWord, phaseWordReOf, type HandbookSource } from '../source.js';

export interface PhaseMention { phase: string; start: number; end: number; full: boolean }

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The full phase words of `text`, in text order. */
export function fullMentions(text: string, src: HandbookSource): PhaseMention[] {
  const out: PhaseMention[] = [];
  for (const m of text.matchAll(phaseWordReOf(src))) {
    const s = m.index ?? 0;
    out.push({ phase: phaseOfWord(src, m[0]), start: s, end: s + m[0].length, full: true });
  }
  return out;
}

/** The mentions the single-span EDGE rule may use: the full words, plus bare words under D8. In text order. */
export function edgeMentions(text: string, src: HandbookSource): PhaseMention[] {
  const full = fullMentions(text, src);
  const out = [...full];
  src.phaseWords.forEach((w, i) => {
    const bare = w.split(' ')[0]!;
    const phase = src.phases[i]!.name;
    // D8: only when a full word of a DIFFERENT phase is in the span
    if (!full.some((f) => f.phase !== phase)) return;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(bare)}(?![\\p{L}\\p{N}])`, 'gu');
    for (const m of text.matchAll(re)) {
      const s = m.index ?? 0;
      if (full.some((f) => s >= f.start && s < f.end)) continue;
      out.push({ phase, start: s, end: s + bare.length, full: false });
    }
  });
  return out.sort((a, b) => a.start - b.start);
}
