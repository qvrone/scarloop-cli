/**
 * Wave B (live walk 2026-11-10): the rules table that governs the desktop `computer_use.act`
 * (agent-desktop-act.tool.ts), so rule lets it reach the approval stop on the live gateway instead of refusing it
 * POLICY_UNGOVERNED.
 *
 * The owner writes desktop rules in ONE place: `desktop_governance` (migration 922), through
 * PUT /api/desktop-rules/:app. This table holds no per-app rows. Its one allow row reads a fact,
 * `desktopRuleCovers`, which `agentDesktopTableFacts` computes from that same source: true only when the
 * workspace has a readable rules row for the app and (for a tier-1 action) the element the model names is not
 * outside that row's allow-list. Anything else that names this table is denied, and a gateway with no facts
 * reader sends no fact, so the table denies (fail closed).
 *
 * Covered is never acceptance. The handler's own gate still resolves the real element and checks it exactly
 * against the same row; this only decides whether a person is asked at all, and which rule allowed the call.
 */
import { buildDecisionTableJdm } from '../policy/fixtures.js';
import type { RuleTableWriter } from '../connectors/contract.js';
import type { GoverningTableFacts } from '../gateway.js';
import { loadGovernance, type ComputerUseGovernanceSource } from '../tools/computer-use.tool.js';

export const COMPUTER_USE_DESKTOP_TABLE = 'computer_use_desktop';
/** The desktop act's name (computer-use.tool.ts COMPUTER_USE_ACT_TOOL_NAME); a literal here to keep this module import-light. */
const DESKTOP_ACT_TOOL = 'computer_use.act';

export const COMPUTER_USE_DESKTOP_RULE = {
  /** The only row that allows: the owner's desktop rules cover this app and element, and a person approved. */
  allowCovered: 'allow_desktop_act_owner_rules',
  denyUncovered: 'deny_desktop_act_no_rule',
  /** Catch-all for every other tool (`allow_not_` prefix: never a specific rule, policy/specific-rule.ts). */
  allowNotDesktop: 'allow_not_computer_use_desktop',
} as const;

export const DESKTOP_RULE_MISSING = 'DESKTOP_RULE_MISSING';

const q = (value: string) => JSON.stringify(value);

export const COMPUTER_USE_DESKTOP_JDM = buildDecisionTableJdm({
  name: COMPUTER_USE_DESKTOP_TABLE,
  inputs: [
    { id: 'i1', name: 'Governed by', field: 'governedBy' },
    { id: 'i2', name: 'Tool', field: 'toolName' },
    { id: 'i3', name: 'Desktop rules cover it', field: 'desktopRuleCovers' },
    { id: 'i4', name: 'Has approval', field: 'hasApproval' },
  ],
  outputs: [
    { id: 'o1', name: 'Allowed', field: 'allowed' },
    { id: 'o2', name: 'Code', field: 'code' },
    { id: 'o3', name: 'Message', field: 'message' },
  ],
  rules: [
    {
      _id: COMPUTER_USE_DESKTOP_RULE.allowCovered,
      i1: q(COMPUTER_USE_DESKTOP_TABLE), i2: q(DESKTOP_ACT_TOOL), i3: 'true', i4: 'true',
      o1: 'true', o2: '""', o3: '""',
    },
    {
      _id: COMPUTER_USE_DESKTOP_RULE.denyUncovered,
      i1: q(COMPUTER_USE_DESKTOP_TABLE), i2: '', i3: '', i4: '',
      o1: 'false', o2: q(DESKTOP_RULE_MISSING),
      o3: q(`No desktop rule of this workspace covers this action, so it was not made (rule ${COMPUTER_USE_DESKTOP_RULE.denyUncovered}).`),
    },
    {
      _id: COMPUTER_USE_DESKTOP_RULE.allowNotDesktop,
      i1: '', i2: '', i3: '', i4: '',
      o1: 'true', o2: '""', o3: '""',
    },
  ],
});

export const COMPUTER_USE_DESKTOP_RULE_TABLE = Object.freeze({ name: COMPUTER_USE_DESKTOP_TABLE, jdm: COMPUTER_USE_DESKTOP_JDM, version: 1 });

/**
 * Install the table iff the workspace has none. A table the workspace already has is left exactly as it is:
 * it may have been tightened, and this must never loosen it back.
 */
export async function installComputerUseDesktopRules(store: RuleTableWriter, workspaceId: string): Promise<boolean> {
  if (!workspaceId) throw new Error('installing desktop rules needs a workspace');
  if ((await store.getActive(workspaceId, COMPUTER_USE_DESKTOP_TABLE)) !== null) return false;
  await store.upsert({ workspaceId, name: COMPUTER_USE_DESKTOP_TABLE, jdm: COMPUTER_USE_DESKTOP_RULE_TABLE.jdm, version: COMPUTER_USE_DESKTOP_RULE_TABLE.version });
  return true;
}

export type DesktopRuleCoverage =
  | { covered: true }
  | { covered: false; reason: string };

/**
 * Whether the workspace's desktop rules cover this act. Keyed on the TRUSTED workspace id, never an argument.
 * Not covered: the rules for the app cannot be read (none written, an unreadable store, a malformed row), or a
 * tier-1 action names an element outside the row's allow-list. That second case is one the gate would refuse
 * anyway (it requires the resolved element to equal the named one, then checks the allow-list); refusing it
 * here only stops a person being asked to approve a call that cannot run. A tier-2 address is left to the gate.
 */
export async function desktopRuleCoverage(
  governance: ComputerUseGovernanceSource,
  workspaceId: string,
  args: Record<string, unknown>,
): Promise<DesktopRuleCoverage> {
  const app = typeof args.app === 'string' ? args.app : '';
  if (!workspaceId || !app) return { covered: false, reason: 'the call names no workspace or app' };
  const loaded = await loadGovernance(governance, workspaceId, app);
  if (loaded.ok === false) return { covered: false, reason: loaded.refusal.reason };
  const allowed = (loaded.governance.policy as { allowedElementNames?: unknown } | undefined)?.allowedElementNames;
  if (Array.isArray(allowed) && allowed.length > 0 && args.perceivedName !== undefined) {
    const name = args.perceivedName;
    if (typeof name !== 'string' || !allowed.includes(name)) {
      return { covered: false, reason: `the desktop rules for ${JSON.stringify(app)} do not list the element ${JSON.stringify(name)}` };
    }
  }
  return { covered: true };
}

/**
 * Agent-written desktop rules (Unit 2): the table that governs `computer_use.propose_rule`. Its one allow row needs
 * the owner to have written rules for the app first (`desktopRuleCovers`; a proposal names no `perceivedName`, so this
 * is "the app has a readable rules row"). Whether the proposal is admitted is not decided here: the handler's
 * deterministic checker (desktop-rule-admission.ts) decides, over evidence the server loads.
 */
export const COMPUTER_USE_DESKTOP_LEARNING_TABLE = 'computer_use_desktop_learning';
export const DESKTOP_PROPOSE_RULE_TOOL = 'computer_use.propose_rule';
export const COMPUTER_USE_DESKTOP_LEARNING_RULE = {
  allowProposal: 'allow_desktop_rule_proposal_owner_rules',
  denyUncovered: 'deny_desktop_rule_proposal_no_rule',
  allowNotLearning: 'allow_not_computer_use_desktop_learning',
} as const;

export const COMPUTER_USE_DESKTOP_LEARNING_JDM = buildDecisionTableJdm({
  name: COMPUTER_USE_DESKTOP_LEARNING_TABLE,
  inputs: [
    { id: 'i1', name: 'Governed by', field: 'governedBy' },
    { id: 'i2', name: 'Tool', field: 'toolName' },
    { id: 'i3', name: 'Desktop rules cover the app', field: 'desktopRuleCovers' },
  ],
  outputs: [
    { id: 'o1', name: 'Allowed', field: 'allowed' },
    { id: 'o2', name: 'Code', field: 'code' },
    { id: 'o3', name: 'Message', field: 'message' },
  ],
  rules: [
    {
      _id: COMPUTER_USE_DESKTOP_LEARNING_RULE.allowProposal,
      i1: q(COMPUTER_USE_DESKTOP_LEARNING_TABLE), i2: q(DESKTOP_PROPOSE_RULE_TOOL), i3: 'true',
      o1: 'true', o2: '""', o3: '""',
    },
    {
      _id: COMPUTER_USE_DESKTOP_LEARNING_RULE.denyUncovered,
      i1: q(COMPUTER_USE_DESKTOP_LEARNING_TABLE), i2: '', i3: '',
      o1: 'false', o2: q(DESKTOP_RULE_MISSING),
      o3: q(`The owner has written no desktop rules for this app, so no rule can be proposed for it (rule ${COMPUTER_USE_DESKTOP_LEARNING_RULE.denyUncovered}).`),
    },
    {
      _id: COMPUTER_USE_DESKTOP_LEARNING_RULE.allowNotLearning,
      i1: '', i2: '', i3: '',
      o1: 'true', o2: '""', o3: '""',
    },
  ],
});

export const COMPUTER_USE_DESKTOP_LEARNING_RULE_TABLE = Object.freeze({ name: COMPUTER_USE_DESKTOP_LEARNING_TABLE, jdm: COMPUTER_USE_DESKTOP_LEARNING_JDM, version: 1 });

/** Install iff missing, like `installComputerUseDesktopRules`: an existing table is never replaced. */
export async function installComputerUseDesktopLearningRules(store: RuleTableWriter, workspaceId: string): Promise<boolean> {
  if (!workspaceId) throw new Error('installing desktop rule-learning rules needs a workspace');
  if ((await store.getActive(workspaceId, COMPUTER_USE_DESKTOP_LEARNING_TABLE)) !== null) return false;
  await store.upsert({ workspaceId, name: COMPUTER_USE_DESKTOP_LEARNING_TABLE, jdm: COMPUTER_USE_DESKTOP_LEARNING_RULE_TABLE.jdm, version: COMPUTER_USE_DESKTOP_LEARNING_RULE_TABLE.version });
  return true;
}

/**
 * Agent-written desktop rules (Unit 3): the table that governs `computer_use.act_reversible`, the act that may run
 * without a person. Its one allow row needs the app's rules to cover the element AND the server fact "the class of
 * this action is reversible" (`desktopClassReversible`). No `hasApproval`: whether a person is asked is the
 * gateway's ladder for this tool (reversible_write: level 3 acts alone inside caps, level 2 asks, unset does not
 * act). The handler re-classifies the element the gate resolves and refuses anything not exactly reversible.
 */
export const COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE = 'computer_use_desktop_reversible';
export const DESKTOP_ACT_REVERSIBLE_TOOL = 'computer_use.act_reversible';
export const DESKTOP_CLASS_NOT_REVERSIBLE = 'DESKTOP_CLASS_NOT_REVERSIBLE';
export const COMPUTER_USE_DESKTOP_REVERSIBLE_RULE = {
  allowReversible: 'allow_desktop_act_reversible_class',
  denyNotReversible: 'deny_desktop_act_reversible_not_reversible',
  allowNotReversibleTable: 'allow_not_computer_use_desktop_reversible',
} as const;

export const COMPUTER_USE_DESKTOP_REVERSIBLE_JDM = buildDecisionTableJdm({
  name: COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE,
  inputs: [
    { id: 'i1', name: 'Governed by', field: 'governedBy' },
    { id: 'i2', name: 'Tool', field: 'toolName' },
    { id: 'i3', name: 'Desktop rules cover it', field: 'desktopRuleCovers' },
    { id: 'i4', name: 'Its class is reversible', field: 'desktopClassReversible' },
  ],
  outputs: [
    { id: 'o1', name: 'Allowed', field: 'allowed' },
    { id: 'o2', name: 'Code', field: 'code' },
    { id: 'o3', name: 'Message', field: 'message' },
  ],
  rules: [
    {
      _id: COMPUTER_USE_DESKTOP_REVERSIBLE_RULE.allowReversible,
      i1: q(COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE), i2: q(DESKTOP_ACT_REVERSIBLE_TOOL), i3: 'true', i4: 'true',
      o1: 'true', o2: '""', o3: '""',
    },
    {
      _id: COMPUTER_USE_DESKTOP_REVERSIBLE_RULE.denyNotReversible,
      i1: q(COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE), i2: '', i3: '', i4: '',
      o1: 'false', o2: q(DESKTOP_CLASS_NOT_REVERSIBLE),
      o3: q(`The desktop rules of this workspace do not make this action reversible, so it was not made without a person (rule ${COMPUTER_USE_DESKTOP_REVERSIBLE_RULE.denyNotReversible}); use computer_use.act.`),
    },
    {
      _id: COMPUTER_USE_DESKTOP_REVERSIBLE_RULE.allowNotReversibleTable,
      i1: '', i2: '', i3: '', i4: '',
      o1: 'true', o2: '""', o3: '""',
    },
  ],
});

export const COMPUTER_USE_DESKTOP_REVERSIBLE_RULE_TABLE = Object.freeze({ name: COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE, jdm: COMPUTER_USE_DESKTOP_REVERSIBLE_JDM, version: 1 });

/** Install iff missing: an existing table is never replaced. */
export async function installComputerUseDesktopReversibleRules(store: RuleTableWriter, workspaceId: string): Promise<boolean> {
  if (!workspaceId) throw new Error('installing desktop reversible-act rules needs a workspace');
  if ((await store.getActive(workspaceId, COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE)) !== null) return false;
  await store.upsert({ workspaceId, name: COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE, jdm: COMPUTER_USE_DESKTOP_REVERSIBLE_RULE_TABLE.jdm, version: COMPUTER_USE_DESKTOP_REVERSIBLE_RULE_TABLE.version });
  return true;
}

const CONSERVATISM = { reversible: 0, compensatable: 1, terminal: 2 } as const;

/**
 * Whether the server-side class of this act is `reversible`, BEFORE the element is resolved: a tier-1 call only
 * (`perceivedRole` and `perceivedName`, no `address`), over EVERY class row with that verb, role and name whatever its
 * container, most conservative first, so a narrow `terminal` row anywhere makes it false. No row: false (unmatched
 * is terminal). The handler classifies the element the gate actually resolves (with its path) and refuses anything
 * not exactly reversible; this only decides whether the table allows the call at all.
 */
export async function desktopClassReversible(
  governance: ComputerUseGovernanceSource,
  workspaceId: string,
  args: Record<string, unknown>,
): Promise<boolean> {
  const app = typeof args.app === 'string' ? args.app : '';
  if (!workspaceId || !app || args.address !== undefined || typeof args.perceivedRole !== 'string') return false;
  const name = args.perceivedName;
  if (name !== null && typeof name !== 'string') return false;
  const loaded = await loadGovernance(governance, workspaceId, app);
  if (loaded.ok === false) return false;
  const rows = (loaded.governance.actionClasses ?? []).filter((c) => c.verb === args.verb && c.role === args.perceivedRole && c.name === name);
  if (rows.length === 0) return false;
  return rows.every((c) => CONSERVATISM[c.reversibility] === CONSERVATISM.reversible);
}

/** The gateway's `governingTableFacts` entries for the desktop tables, reading the same rules source the handlers read. */
export function agentDesktopTableFacts(governance: ComputerUseGovernanceSource): Record<string, GoverningTableFacts> {
  const covers: GoverningTableFacts = async ({ args, context }) => ({
    desktopRuleCovers: (await desktopRuleCoverage(governance, context.workspaceId, args)).covered,
  });
  return {
    [COMPUTER_USE_DESKTOP_TABLE]: covers,
    [COMPUTER_USE_DESKTOP_LEARNING_TABLE]: covers,
    [COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE]: async ({ args, context }) => ({
      desktopRuleCovers: (await desktopRuleCoverage(governance, context.workspaceId, args)).covered,
      desktopClassReversible: await desktopClassReversible(governance, context.workspaceId, args),
    }),
  };
}
