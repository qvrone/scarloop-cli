import { buildDecisionTableJdm, POLICY_OUTPUTS } from './fixtures.js';

/**
 * Which escalations become a person's task. Every one goes through the harness-only tool `request_human_handoff`
 * (modules/handoff/agent-handoff.tool.ts), and this table is its governing table, so each created task names the rule
 * that allowed it in the signed audit.
 *
 *   - a run the denial breaker ended (kind `denial_limit`) always hands off;
 *   - a deferral hands off only for the first slice's two categories,
 *     `outcome_unknown` and `needs_approval` (owner flood guard); any other
 *     category is denied DEFERRAL_NOT_ESCALATED and nobody is paged.
 *
 * The facts come from the harness (the tool's policyFacts read its arguments,
 * which only the agent loop supplies; the model can never call the tool).
 * `surface` is an input in every row and blank today: per-surface tuning is a
 * new version of this table, not new code.
 */
export const HUMAN_HANDOFFS_TABLE = 'human_handoffs';
export const HUMAN_HANDOFFS_TOOL = 'request_human_handoff';
export const DEFERRAL_NOT_ESCALATED = 'DEFERRAL_NOT_ESCALATED';
export const HANDOFF_KIND_UNKNOWN = 'HANDOFF_KIND_UNKNOWN';
/** The categories the first slice escalates. */
export const ESCALATED_DEFERRAL_CATEGORIES = ['outcome_unknown', 'needs_approval'] as const;

const TOOL = JSON.stringify(HUMAN_HANDOFFS_TOOL);
const ALLOW = { o1: 'true', o2: '""', o3: '""' };

export const HUMAN_HANDOFFS_JDM = buildDecisionTableJdm({
  name: HUMAN_HANDOFFS_TABLE,
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'Kind', field: 'kind' },
    { id: 'i3', name: 'Category', field: 'category' },
    { id: 'i4', name: 'CountInSession', field: 'countInSession' },
    { id: 'i5', name: 'Surface', field: 'surface' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    { _id: 'allow_handoff_denial_limit', i1: TOOL, i2: '"denial_limit"', i3: '', i4: '', i5: '', ...ALLOW },
    { _id: 'allow_deferral_outcome_unknown', i1: TOOL, i2: '"deferral"', i3: '"outcome_unknown"', i4: '>= 1', i5: '', ...ALLOW },
    { _id: 'allow_deferral_needs_approval', i1: TOOL, i2: '"deferral"', i3: '"needs_approval"', i4: '>= 1', i5: '', ...ALLOW },
    {
      _id: 'deny_deferral_not_escalated',
      i1: TOOL, i2: '"deferral"', i3: '', i4: '', i5: '',
      o1: 'false',
      o2: JSON.stringify(DEFERRAL_NOT_ESCALATED),
      o3: '"Only outcome_unknown and needs_approval deferrals become a person\'s task."',
    },
    {
      _id: 'deny_handoff_kind_unknown',
      i1: TOOL, i2: '', i3: '', i4: '', i5: '',
      o1: 'false',
      o2: JSON.stringify(HANDOFF_KIND_UNKNOWN),
      o3: '"A hand-off is created only for a denial limit or an escalated deferral."',
    },
    { _id: 'allow_rest', i1: '', i2: '', i3: '', i4: '', i5: '', ...ALLOW },
  ],
});

const FACT_TEXT = /^[a-z_]{1,40}$/;
const textFact = (value: unknown): string | null => (typeof value === 'string' && FACT_TEXT.test(value) ? value : null);

/**
 * The facts `human_handoffs` judges a call on, read from the call's arguments.
 * Only the agent loop supplies those arguments: the tool is harness-only, so the
 * gateway refuses it to a model or an MCP client before any fact is read. A value
 * that is not a short identifier (or a count) becomes null, and no allow row
 * matches null.
 */
export const humanHandoffTableFacts = async ({ args }: { args: Record<string, unknown> }): Promise<Record<string, unknown>> => ({
  kind: textFact(args.kind),
  category: textFact(args.category),
  countInSession: typeof args.countInSession === 'number' && Number.isInteger(args.countInSession) && args.countInSession >= 0
    ? args.countInSession
    : null,
  surface: textFact(args.surface),
});
