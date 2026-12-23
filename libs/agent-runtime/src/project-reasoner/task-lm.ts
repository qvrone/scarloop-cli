/**
 * The ONE language-model step of the procedure reasoner: words to `Task v1` facts, `{v:1, class, has[], lacks[],
 * wants[]}`, behind the SAME `FactWriter` interface (`lm.ts`). In slice 1 the only writers are the FAKES in tests;
 * this module imports no provider, SDK or network (a static test refuses one). The model may state a class word, and
 * `has`/`lacks`/`wants` from the closed fact-key list. It may NEVER write `has_obs`, `done`, `failed_check`,
 * `attempts`, `denied`, `tool_offered`, `off`, a verdict or a rule: those are the host's. A class no procedure serves
 * is not an error here: it is the verdict `none` and the plain harness runs.
 */
import type { FactRequest, FactWriter } from './lm.js';
import { emptyProcFacts, type ProcFacts } from './derive.js';
import { allRows, factKeysOf } from './knowledge.js';
import type { KnowledgeSet } from './schema.js';

export interface TaskVocabulary { classes: readonly string[]; factKeys: readonly string[] }
export const taskVocabularyOf = (ks: KnowledgeSet): TaskVocabulary => ({
  classes: [...new Set(allRows(ks).filter((r) => r.rel === 'serves').map((r) => String(r.args[1])))].sort(),
  factKeys: [...factKeysOf(ks)].sort(),
});

export type TaskParse = { ok: true; facts: ProcFacts } | { ok: false; refused: string[] };
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function parseTaskFacts(raw: unknown, ks: KnowledgeSet): TaskParse {
  const refused: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, refused: ['the answer is not an object'] };
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['v', 'class', 'has', 'lacks', 'wants'].includes(k)) refused.push(`unknown field "${k}" (the model may only state v, class, has, lacks, wants)`);
  if (o.v !== 1) refused.push('v must be 1');
  if (o.class !== null && typeof o.class !== 'string') refused.push('class must be a registered word or null');
  for (const k of ['has', 'lacks', 'wants'] as const) if (!isStrings(o[k])) refused.push(`${k} must be a list of strings`);
  if (refused.length) return { ok: false, refused };
  const vocab = taskVocabularyOf(ks);
  const has = o.has as string[]; const lacks = o.lacks as string[]; const wants = o.wants as string[];
  if (typeof o.class === 'string' && !vocab.classes.includes(o.class)) refused.push(`unknown class "${o.class}"`);
  for (const f of [...has, ...lacks, ...wants]) if (!vocab.factKeys.includes(f)) refused.push(`unknown fact key "${f}"`);
  for (const f of has) if (lacks.includes(f)) refused.push(`"${f}" is stated both as had and as lacking`);
  if (refused.length) return { ok: false, refused: [...new Set(refused)].sort() };
  return { ok: true, facts: { ...emptyProcFacts(), task_class: (o.class as string | null) ?? null, has: [...new Set(has)].sort(), lacks: [...new Set(lacks)].sort(), want_stated: [...new Set(wants)].sort() } };
}

export type TaskFromWords = { ok: true; facts: ProcFacts; calls: number } | { ok: false; refused: string[]; calls: number };

/** Words in, `Task v1` facts out, or a refusal naming every problem. At most 2 writer calls (one turn, one repair). */
export async function taskFactsFromWords(words: string, writer: FactWriter, ks: KnowledgeSet): Promise<TaskFromWords> {
  const vocab = taskVocabularyOf(ks);
  const req = (repair?: string[]): FactRequest => ({ words, vocabulary: { kinds: vocab.classes, factKeys: vocab.factKeys }, ...(repair ? { repair } : {}) });
  let calls = 1;
  let first: unknown;
  try { first = await writer.write(req()); } catch (e) { return { ok: false, refused: [`the writer failed: ${(e as Error).message}`], calls }; }
  const a = parseTaskFacts(first, ks);
  if (a.ok) return { ok: true, facts: a.facts, calls };
  calls += 1;
  let second: unknown;
  try { second = await writer.write(req(a.refused)); } catch (e) { return { ok: false, refused: [...a.refused, `the repair turn failed: ${(e as Error).message}`], calls }; }
  const b = parseTaskFacts(second, ks);
  return b.ok ? { ok: true, facts: b.facts, calls } : { ok: false, refused: b.refused, calls };
}
