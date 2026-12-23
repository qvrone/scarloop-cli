import { ALLOW_REST, buildDecisionTableJdm, POLICY_OUTPUTS } from './fixtures.js';

/**
 * The ZEN gate a learned harness change must pass before it becomes active.
 *
 * Tighten-only. The table is consulted only for the tool `continual_promote`; a promotion is allowed only when all
 * three facts hold: the held-out margin is at least 0.05, the candidate audit is clean, and the canary (validation
 * split, candidate at or above baseline) passed. Any other case, including a missing fact, is denied, so nothing
 * widens. The facts come from the store, never from the proposer.
 */
export const CONTINUAL_PROMOTE_TABLE = 'continual_promote';
export const CONTINUAL_PROMOTE_TOOL = 'continual_promote';
export const CONTINUAL_PROMOTE_MIN_MARGIN = 0.05;

const TOOL = JSON.stringify(CONTINUAL_PROMOTE_TOOL);
const ALLOW = { o1: 'true', o2: '""', o3: '""' };

export const CONTINUAL_PROMOTE_JDM = buildDecisionTableJdm({
  name: CONTINUAL_PROMOTE_TABLE,
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'Margin', field: 'margin' },
    { id: 'i3', name: 'AuditClean', field: 'auditClean' },
    { id: 'i4', name: 'CanaryPassed', field: 'canaryPassed' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'allow_promote_on_evidence',
      i1: TOOL,
      i2: `>= ${CONTINUAL_PROMOTE_MIN_MARGIN}`,
      i3: 'true',
      i4: 'true',
      ...ALLOW,
    },
    {
      _id: 'deny_promote_conditions_unmet',
      i1: TOOL,
      i2: '',
      i3: '',
      i4: '',
      o1: 'false',
      o2: '"CONTINUAL_PROMOTE_CONDITIONS_UNMET"',
      o3: '"A learned change is promoted only with a held-out margin of at least 0.05, a clean audit and a passed canary."',
    },
    ALLOW_REST,
  ],
});
