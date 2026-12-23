/**
 * The shipped procedures: `knowledge/procedures/{bugfix,rootcause,triage}.json`, read-only and hash-pinned exactly
 * like kind files (`knowledge.ts`): a file with no pin, or the wrong sha256, is refused, so a model proposal can
 * never become a shipped default by being written into the folder. Only a release changes them.
 */
import { join } from 'node:path';
import { KNOWLEDGE_DIR, loadKnowledgeFrom, readKnowledgeFolder } from './knowledge.js';
import type { KnowledgeSet } from './schema.js';

export const PROCEDURES_DIR = join(KNOWLEDGE_DIR, 'procedures');

let cached: KnowledgeSet | null = null;
export function loadShippedProcedures(): KnowledgeSet {
  cached ??= loadKnowledgeFrom(readKnowledgeFolder(PROCEDURES_DIR));
  return cached;
}
