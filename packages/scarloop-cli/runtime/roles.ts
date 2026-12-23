// The bundle entry of the role card (dist/roles.mjs): the role-capability library, re-exported unchanged, and one
// stamp helper. No provider, no gateway, no network: the model turns are run by src/roles-live.mjs, over ACP, on the
// person's own Claude, outside this bundle. Built by scripts/build-runtime.mjs.
import { createHash } from 'node:crypto';
import type { RoleData } from '../../../libs/agent-runtime/src/role-capability/facts.js';

export {
  BRIEF_FILE, CHOOSE_FILE, LOG_TASK_HEADER, MANIFEST_FILE, checkLogs, checkManifest, compileParts, mergedAnswer, partFile,
  partRepairFailuresFile, partRepairFile, pipeline, readReplay, readerFile, repairFailuresOf, scopeOf, taskShas,
} from '../../../libs/agent-runtime/src/role-capability/replay.js';
export { PART_MAX, formalizerParts, formalizerTaskSize } from '../../../libs/agent-runtime/src/role-capability/formalizer.js';
export { READS, applyReader, planFaults, readerPlan } from '../../../libs/agent-runtime/src/role-capability/reader.js';
export { choosePlan } from '../../../libs/agent-runtime/src/role-capability/choose.js';
export { repairTaskText } from '../../../libs/agent-runtime/src/role-capability/compile.js';
export { buildRoleData, loadRealInputs } from '../../../libs/agent-runtime/src/role-capability/facts.js';
export { pinBrief, sha256Hex } from '../../../libs/agent-runtime/src/role-capability/units.js';
export { defaultSeedRoot } from '../../../libs/agent-runtime/src/procedure-seed/pins.js';
export { lastJsonBlock } from '../../../libs/agent-runtime/src/project-reasoner/handbook/prompts.js';

/**
 * m11: the stamp of the role data a card was made from (every fact's relation, arguments, locator and quote). A
 * cached card whose stamp differs from the data loaded now is refused ("the role data changed since this card").
 */
export function roleDataStamp(d: RoleData): string {
  const h = createHash('sha256');
  for (const f of d.facts) h.update(JSON.stringify([f.rel, f.args, f.src.locator, f.src.quote]) + '\n', 'utf8');
  return h.digest('hex');
}
