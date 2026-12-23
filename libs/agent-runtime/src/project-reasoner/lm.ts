/**
 * The ONE language-model step of the Project Reasoner: words to typed facts. It sits behind an interface,
 * `FactWriter`. This module imports no provider, no network and no SDK: in slice 1 the only writers are the FAKES in
 * tests, and a static test refuses any import of a model provider here. The writer may only use the closed
 * vocabulary; an unknown fact key or kind is refused by `parseLmFacts`, never coerced. One repair turn at most.
 */
import { parseLmFacts } from './facts.js';
import type { Vocabulary } from './facts.js';
import { vocabularyOf } from './facts.js';
import type { KnowledgeSet, ProjectFacts } from './schema.js';

export interface FactRequest {
  words: string;
  vocabulary: Vocabulary;
  /** Set on the single repair turn: what was wrong with the first answer, each item listed. */
  repair?: string[];
}
export interface FactWriter {
  /** Returns the model's answer as parsed JSON (anything: it is checked, not trusted). */
  write(request: FactRequest): Promise<unknown>;
}

export type FactsFromWords =
  | { ok: true; facts: ProjectFacts; calls: number }
  | { ok: false; refused: string[]; calls: number };

/** Words in, typed facts out, or a refusal naming every problem. At most 2 writer calls (one turn, one repair). */
export async function factsFromWords(words: string, writer: FactWriter, ks: KnowledgeSet): Promise<FactsFromWords> {
  const vocabulary = vocabularyOf(ks);
  let calls = 1;
  let first: unknown;
  try { first = await writer.write({ words, vocabulary }); } catch (e) { return { ok: false, refused: [`the writer failed: ${(e as Error).message}`], calls }; }
  const a = parseLmFacts(first, ks);
  if (a.ok) return { ok: true, facts: a.facts, calls };
  calls += 1;
  let second: unknown;
  try { second = await writer.write({ words, vocabulary, repair: a.refused }); } catch (e) { return { ok: false, refused: [...a.refused, `the repair turn failed: ${(e as Error).message}`], calls }; }
  const b = parseLmFacts(second, ks);
  return b.ok ? { ok: true, facts: b.facts, calls } : { ok: false, refused: b.refused, calls };
}
