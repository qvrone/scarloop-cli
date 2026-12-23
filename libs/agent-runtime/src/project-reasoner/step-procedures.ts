/**
 * The shipped step procedures: how each planned project step is done. They live in `knowledge/step-procedures/`,
 * read-only and hash-pinned exactly like the other knowledge folders (`knowledge.ts`).
 */
import { join } from 'node:path';
import { KNOWLEDGE_DIR, loadKnowledgeFrom, readKnowledgeFolder } from './knowledge.js';
import type { KnowledgeSet } from './schema.js';

/**
 * The shipped step procedures, `knowledge/step-procedures/`, pinned like the other folders. Separate from
 *  `knowledge/procedures/`, so the job selection, its lint subsets and `loadShippedProcedures` are byte-unchanged.
 */
export const STEP_PROCEDURES_DIR = join(KNOWLEDGE_DIR, 'step-procedures');

let cached: KnowledgeSet | null = null;
export function loadShippedStepProcedures(): KnowledgeSet {
  cached ??= loadKnowledgeFrom(readKnowledgeFolder(STEP_PROCEDURES_DIR));
  return cached;
}

/** The step procedure for a project step, from its proc_for row; null when none. */
export function stepProcedureFor(ks: KnowledgeSet, stepId: string): string | null {
  for (const k of ks.kinds) for (const r of k.facts) if (r.rel === 'proc_for' && String(r.args[0]) === stepId) return String(r.args[1]);
  return null;
}
