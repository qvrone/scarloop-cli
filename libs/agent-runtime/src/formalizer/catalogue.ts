/**
 * Tool catalogue and capability vocabulary for the autoformalizer. Capability words come directly from the step
 * runner's CAPABILITY_TOOLS so F's vocabulary can never drift from what the runner resolves
 * (`t.vocab.same_as_runner`).
 */
import { CAPABILITY_TOOLS } from '../project-reasoner/step-runner.js';

export interface CatalogueTool {
  name: string;
  cls: 'read' | 'write';
  readBack: boolean;
}

export interface Catalogue {
  tools: readonly CatalogueTool[];
  capabilityWords: readonly string[];
}

export const FROZEN_PREFIXES: readonly string[] = Object.freeze([
  'learned__',
  'policy_',
  'approval_',
  'autonomy_',
  'continual_',
]);

/** A tool name intentionally absent from FIXTURE_CATALOGUE (used by bench case B6). */
export const ABSENT_TOOL = 'work_absent_tool';

const RUNNER_CAPABILITY_WORDS: readonly string[] = Object.freeze([...Object.keys(CAPABILITY_TOOLS)]);

/**
 * Fixture catalogue for slice 1:
 * - the step runner's capability words (`shell_run`, `code.search`)
 * - the tracker tools used by the shipped `triage` procedure (`uses` and `need_cap`)
 * - `fixture_write` (write, readBack: false) for weak-write checks (B6b)
 * - `fixture_write_rb` (write, readBack: true) for read-back-confirmed write checks
 */
export const FIXTURE_CATALOGUE: Catalogue = Object.freeze({
  capabilityWords: RUNNER_CAPABILITY_WORDS,
  tools: Object.freeze<readonly CatalogueTool[]>([
    Object.freeze({ name: 'work_item_read', cls: 'read', readBack: false }),
    Object.freeze({ name: 'work_triage_settings', cls: 'read', readBack: false }),
    Object.freeze({ name: 'work_triage_decide', cls: 'write', readBack: true }),
    Object.freeze({ name: 'tracker_write', cls: 'write', readBack: true }),
    Object.freeze({ name: 'fixture_write', cls: 'write', readBack: false }),
    Object.freeze({ name: 'fixture_write_rb', cls: 'write', readBack: true }),
  ]),
});

/** Names for ProcFacts.tool_offered (the host supplies this; Task v1 never states it). */
export function toolOffered(cat: Catalogue): string[] {
  return [...new Set([...cat.capabilityWords, ...cat.tools.map((t) => t.name)])];
}

/** Resolve a `uses` entry against the catalogue's capability words and offered tools. */
export function resolveUse(
  cat: Catalogue,
  name: string,
): { kind: 'capability' } | { kind: 'tool'; tool: CatalogueTool } | null {
  if (cat.capabilityWords.includes(name)) return { kind: 'capability' };
  const tool = cat.tools.find((t) => t.name === name);
  if (tool) return { kind: 'tool', tool };
  return null;
}
