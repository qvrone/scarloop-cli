import { ALLOW_REST, buildDecisionTableJdm, FIRST_RULE_FIXTURES, POLICY_OUTPUTS, type JdmRule } from './fixtures.js';
import { FACTORY_AUTONOMY_OFF_JDM, FACTORY_AUTONOMY_TABLE } from './factory-autonomy.js';
import { SANDBOX_COMMANDS_TABLE } from '../tools/sandbox-command-policy.js';
import { CONTINUAL_PROMOTE_JDM, CONTINUAL_PROMOTE_TABLE } from './continual-promote.js';
import { HUMAN_HANDOFFS_JDM, HUMAN_HANDOFFS_TABLE } from './human-handoffs.js';

/**
 * Changes to an existing booking. A customer may cancel their own booking at any time; the tool itself checks the
 * booking is theirs. The table exists so that a cancellation, like every action, names the rule that allowed it.
 */
export const BOOKING_CHANGES_JDM = buildDecisionTableJdm({
  name: 'booking_changes',
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'Unused', field: 'unused' },
    { id: 'i3', name: 'Unused', field: 'unused' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'allow_cancel_booking',
      i1: '"cancel_booking"',
      i2: '',
      i3: '',
      o1: 'true',
      o2: '""',
      o3: '""',
    },
    ALLOW_REST,
  ],
});

/**
 * The allow-list for the four writes the legacy automation_rules engine makes (create a ticket, tag a customer,
 * escalate a session, schedule a callback). Each is a tool that names this table as its `governedBy`; the table
 * allows each by its own row, so an allowed action names the row that allowed it in the signed audit record. A tool
 * governed by this table with no row of its own is DENIED (`AUTOMATION_ACTION_UNLISTED`): deleting a row refuses that
 * action instead of letting it through. Every other tool falls to `allow_rest`, as in the other default tables.
 *
 * Seeded by migration 906 with its own seed function and trigger, NOT through
 * DEFAULT_DECISION_TABLES: other changes redefine default_decision_tables(), and a
 * second redefinition would drop their entries at merge (the migration 415 pattern).
 * automation-actions.spec.ts pins that the migration stores exactly this JDM.
 */
export const AUTOMATION_ACTIONS_TABLE = 'automation_actions';
export const AUTOMATION_ACTION_TOOL_NAMES = [
  'automation_rule_create_ticket',
  'automation_rule_tag_customer',
  'automation_rule_escalate_to_human',
  'automation_rule_schedule_callback',
] as const;
export const AUTOMATION_ACTIONS_JDM = buildDecisionTableJdm({
  name: AUTOMATION_ACTIONS_TABLE,
  inputs: [
    { id: 'i1', name: 'GovernedBy', field: 'governedBy' },
    { id: 'i2', name: 'Tool', field: 'toolName' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    ...AUTOMATION_ACTION_TOOL_NAMES.map((tool) => ({
      _id: `allow_${tool.replace(/^automation_/, '')}`,
      i1: `"${AUTOMATION_ACTIONS_TABLE}"`,
      i2: `"${tool}"`,
      o1: 'true',
      o2: '""',
      o3: '""',
    })),
    {
      _id: 'deny_automation_action_unlisted',
      i1: `"${AUTOMATION_ACTIONS_TABLE}"`,
      i2: '',
      o1: 'false',
      o2: '"AUTOMATION_ACTION_UNLISTED"',
      o3: '"This automation action has no rule in this workspace\'s automation_actions table, so it was not run."',
    },
    ALLOW_REST,
  ],
});

/**
 * TB-1 attempt 7: the default `sandbox_commands` table. It is evaluated for EVERY tool call in a workspace that has
 * it active, so it allows everything it does not govern (`ALLOW_REST`). For a sandbox command (facts from
 * `sandboxCommandTableFacts`): network → denied (SANDBOX_NETWORK_DENIED) safe → allowed; the runner routes it by rule
 * to the read-only twin destructive → allowed to the approval gate; a person decides (exec_by_approval) unclassified
 * → allowed to the approval gate; a person decides irreversible → allowed to the approval gate; a person decides
 * EVERY time (CS-3: no command rule and no
 *                  remembered grant ever matches it, matchCommandRule's floor; version 2, migration 1004)
 * The owner reviews this table before the TB-1 flag is turned on.
 */
export const SANDBOX_COMMANDS_JDM = buildDecisionTableJdm({
  name: SANDBOX_COMMANDS_TABLE,
  inputs: [{ id: 'i1', name: 'CommandClass', field: 'commandClass' }],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'deny_network',
      i1: '"network"',
      o1: 'false',
      o2: '"SANDBOX_NETWORK_DENIED"',
      o3: '"A network command is not allowed in the sandbox."',
    },
    { _id: 'allow_read_only', i1: '"safe"', o1: 'true', o2: '""', o3: '""' },
    {
      _id: 'approval_destructive',
      i1: '"destructive"',
      o1: 'true',
      o2: '""',
      o3: '"A person must approve this command."',
    },
    {
      _id: 'approval_unclassified',
      i1: '"unclassified"',
      o1: 'true',
      o2: '""',
      o3: '"A person must approve this command."',
    },
    // Its own row, so the table names the approval and the audit records it, not allow_rest.
    {
      _id: 'approval_irreversible',
      i1: '"irreversible"',
      o1: 'true',
      o2: '""',
      o3: '"A person must approve this command every time; no rule or remembered grant covers it."',
    },
    ALLOW_REST,
  ],
});

/**
 * OC-GATE: outbound contact. Judges only calls the gateway marked `outboundContact: true` (a tool with an R1
 * `recipient` argument), on facts it read itself (`connectors/outbound-contact.ts`); every other call reaches
 * `allow_rest`. First hit, in this order: facts that could not be read and an unknown zone DEFER (never send); a
 * suppressed recipient is refused; outside 08:00-21:00 recipient-local (09:00-20:00 when the zone is only the
 * workspace's, `tzSource: 'fallback'`) or on a workspace holiday DEFERS; 3 or more contacts in the last 24 hours is
 * refused. The window here and `contactWindow()` must agree (default-tables.spec.ts checks).
 */
const OUTBOUND_INPUTS = [
  { id: 'i1', name: 'OutboundContact', field: 'outboundContact' },
  { id: 'i2', name: 'FactsReadable', field: 'contactFactsReadable' },
  { id: 'i3', name: 'Suppressed', field: 'recipientSuppressed' },
  { id: 'i4', name: 'TzKnown', field: 'tzKnown' },
  { id: 'i5', name: 'TzSource', field: 'tzSource' },
  { id: 'i6', name: 'LocalHour', field: 'localHour' },
  { id: 'i7', name: 'Holiday', field: 'isHoliday' },
  { id: 'i8', name: 'ContactsInWindow', field: 'contactsInWindow' },
];
const ANY = { i1: '', i2: '', i3: '', i4: '', i5: '', i6: '', i7: '', i8: '' };
const DEFER = (message: string) => ({ o1: 'false', o2: '"OUTBOUND_DEFERRED"', o3: JSON.stringify(message) });
export const OUTBOUND_CONTACT_JDM = buildDecisionTableJdm({
  name: 'outbound_contact',
  inputs: OUTBOUND_INPUTS,
  outputs: [...POLICY_OUTPUTS],
  rules: [
    { _id: 'defer_facts_unreadable', ...ANY, i1: 'true', i2: 'false', ...DEFER('The contact history could not be read, so the send waits.') },
    { _id: 'deny_suppressed', ...ANY, i1: 'true', i3: 'true', o1: 'false', o2: '"OUTBOUND_SUPPRESSED"', o3: '"This recipient opted out or bounced; they are not contacted."' },
    { _id: 'defer_unknown_timezone', ...ANY, i1: 'true', i4: 'false', ...DEFER("The recipient's local time is unknown, so the send waits.") },
    { _id: 'defer_holiday', ...ANY, i1: 'true', i7: 'true', ...DEFER("It is a holiday in this workspace's list; the send waits.") },
    { _id: 'defer_fallback_early', ...ANY, i1: 'true', i5: '"fallback"', i6: '< 9', ...DEFER('Before 09:00 in the workspace zone (recipient zone unknown); the send waits.') },
    { _id: 'defer_fallback_late', ...ANY, i1: 'true', i5: '"fallback"', i6: '>= 20', ...DEFER('After 20:00 in the workspace zone (recipient zone unknown); the send waits.') },
    { _id: 'defer_before_window', ...ANY, i1: 'true', i6: '< 8', ...DEFER("Before 08:00 in the recipient's time; the send waits.") },
    { _id: 'defer_after_window', ...ANY, i1: 'true', i6: '>= 21', ...DEFER("After 21:00 in the recipient's time; the send waits.") },
    { _id: 'deny_over_cap', ...ANY, i1: 'true', i8: '>= 3', o1: 'false', o2: '"OUTBOUND_CAP"', o3: '"This recipient was contacted 3 times in the last 24 hours."' },
    { _id: 'allow_contact', ...ANY, i1: 'true', o1: 'true', o2: '""', o3: '""' },
    { _id: 'allow_rest', ...ANY, o1: 'true', o2: '""', o3: '""' },
  ],
});

/**
 * Outbound targets that came only from third-party text. Judges only calls the gateway marked `taintChecked: true` (a
 * committing or high-risk write with a non-exempt `recipient`, `url` or `channel` argument and taint facts from the
 * agent, `connectors/taint.ts`); every other call reaches `allow_rest`. When the run read third-party text and the
 * target came only from it (`tainted`) or from nowhere the run saw (`none`): an approved invocation runs; in shadow
 * mode it runs and the audit row says a person would have been asked; otherwise a person must approve.
 */
const TAINT_INPUTS = [
  { id: 'i1', name: 'TaintChecked', field: 'taintChecked' },
  { id: 'i2', name: 'UntrustedSeen', field: 'untrustedSeen' },
  { id: 'i3', name: 'ArgOrigin', field: 'argOrigin' },
  { id: 'i4', name: 'RiskClass', field: 'riskClass' },
  { id: 'i5', name: 'HasApproval', field: 'hasApproval' },
  { id: 'i6', name: 'TaintMode', field: 'taintMode' },
  { id: 'i7', name: 'TargetRole', field: 'targetRole' },
];
const TAINT_ANY = { i1: '', i2: '', i3: '', i4: '', i5: '', i6: '', i7: '' };
const TAINTED = { i1: 'true', i2: 'true', i3: '"tainted", "none"', i4: '"committing_write", "high_risk"' };
const ALLOW = { o1: 'true', o2: '""', o3: '""' };
export const OUTBOUND_TAINT_JDM = buildDecisionTableJdm({
  name: 'outbound_taint',
  inputs: TAINT_INPUTS,
  outputs: [...POLICY_OUTPUTS],
  rules: [
    { _id: 'tainted_target_approved', ...TAINT_ANY, ...TAINTED, i5: 'true', ...ALLOW },
    { _id: 'tainted_target_shadow', ...TAINT_ANY, ...TAINTED, i6: '"shadow"', ...ALLOW },
    {
      _id: 'tainted_target_needs_approval',
      ...TAINT_ANY,
      ...TAINTED,
      o1: 'false',
      o2: '"TAINTED_TARGET_NEEDS_APPROVAL"',
      o3: '"Where this goes came only from third-party content (an email, invite, note, page or ticket), so a person must approve it."',
    },
    { _id: 'allow_clean_target', ...TAINT_ANY, i1: 'true', ...ALLOW },
    { _id: 'allow_rest', ...TAINT_ANY, ...ALLOW },
  ],
});

/**
 * Tools of an app with no reviewed contract. Judges only calls the connector source marked `readPinChecked: true`
 * (`connectors/read-pin.ts`); every other call reaches `allow_rest`. A named read (registry `readTools`, or pinned by
 * the owner) runs; anything else needs a person. Its approval is required before this step (the tool is terminal), so
 * `read_requires_named_pin` denies only a call that reached policy unapproved.
 */
const READ_PIN_INPUTS = [
  { id: 'i1', name: 'ReadPinChecked', field: 'readPinChecked' },
  { id: 'i2', name: 'ReadBasis', field: 'readBasis' },
  { id: 'i3', name: 'HasApproval', field: 'hasApproval' },
];
const READ_PIN_ANY = { i1: '', i2: '', i3: '' };
export const CONNECTOR_READ_PIN_JDM = buildDecisionTableJdm({
  name: 'connector_read_pin',
  inputs: READ_PIN_INPUTS,
  outputs: [...POLICY_OUTPUTS],
  rules: [
    { _id: 'read_named_by_registry', ...READ_PIN_ANY, i1: 'true', i2: '"registry"', ...ALLOW },
    { _id: 'read_pinned_by_owner', ...READ_PIN_ANY, i1: 'true', i2: '"owner_pin"', ...ALLOW },
    { _id: 'read_requires_named_pin_approved', ...READ_PIN_ANY, i1: 'true', i3: 'true', ...ALLOW },
    {
      _id: 'read_requires_named_pin',
      ...READ_PIN_ANY,
      i1: 'true',
      o1: 'false',
      o2: '"READ_REQUIRES_NAMED_PIN"',
      o3: '"This app has no reviewed contract and no person has confirmed this tool as a read, so a person must approve it."',
    },
    { _id: 'allow_rest', ...READ_PIN_ANY, ...ALLOW },
  ],
});

/**
 * L1 (Linear build loops): the rules for every work-item tool. The table is evaluated for EVERY tool call of
 * a workspace, so each rule below first checks the fact `governedBy`: a tool this table does not govern is
 * allowed through `allow_not_governed`, and a tool it DOES govern but does not know is denied
 * (`deny_unknown_tool`, default-deny, so a new tool name can never be allowed by the lack of a rule).
 *
 * The facts after `governedBy` come from the work-item facts reader (work-items/work-item.policy-facts.ts),
 * read in the workspace's own scope just before the policy step:
 *   workRole                 the caller's membership role, null when not a member
 *   workItemArchived         the item the call names is archived
 *   workCompleting           the call moves an item INTO a completed state
 *   workAcceptanceOk         the item's acceptance_ok after the call
 *   workVerificationPassed   the item's verification_ref points to a passing run link of that item
 *   workCompletionOverride   a person asked for the explicit override (never the agent)
 *   workGuestItemAllowed     LN-11: the item the call names is in a team or project shared with the caller (a guest)
 *   workDelegateWithoutAccountable  LN-1: the update names a Crew agent as delegate and the item would have no
 *                            accountable person (assignee) after it
 *   workSkillShared          LN-7: a skill_save or skill_delete that writes a WORKSPACE skill (the save asks for scope
 *                            workspace, or the stored skill it names is one), read from the stored row
 * A gateway that supplies none of them reaches `deny_membership_unknown`: it fails closed.
 *
 * Moving to a completed state needs acceptance_ok and a passing run link, or a person's explicit override (recorded
 * in the item's history). A failed or skipped validation can never mark an item done.
 */
export const WORK_ITEM_GOVERNED = 'work_item_changes';
export const WORK_ITEM_KNOWN_TOOLS = [
  'work_item_create',
  'work_item_update',
  'work_item_comment',
  'work_item_archive',
  'work_group_create',
  'work_group_update',
  // Names reserved for the later loops, so none of them edits this table.
  'work_comment_update',
  'work_view_save',
  'work_relation_add',
  'work_relation_remove',
  'work_cycle_update',
  'work_triage_decide',
  'work_notification_update',
  'work_loop_create',
  'work_loop_update',
  'work_item_link_run',
  'workspace_invite_send',
  // LINEAR-GAP (v3): labels as objects. Project updates.
  'work_label_create',
  'work_label_update',
  'work_project_update_post',
  'work_project_update_edit',
  // LINEAR-GAP C (v4): connect and disconnect a GitHub repository, a team's GitHub rules.
  'work_github_repo_connect',
  'work_github_repo_disconnect',
  'work_github_rules_update',
  // Join by email domain and guest access, from the Members screen (owner or admin only).
  'workspace_join_domain_add',
  'workspace_join_domain_remove',
  'work_guest_access_grant',
  'work_guest_access_revoke',
  // A person's own agent sessions: rename, pin, unpin, delete, restore. The store refuses anyone else's session (its
  // user_id is the caller, never an argument); a viewer and a guest are refused like any write.
  'chat_session_update',
  // Settings > Developer: API keys and outbound webhooks (owner or admin only, deny_developer_admin_only).
  'developer_api_key_create',
  'developer_api_key_revoke',
  'developer_webhook_create',
  'developer_webhook_update',
  // Save as skill. A personal skill is its own person's; a workspace skill is an owner's or admin's
  // (deny_skill_shared_admin_only on the fact workSkillShared). A viewer and a guest are refused like any write.
  'skill_save',
  'skill_delete',
  // A team's guidance (quoted into the agent's work-item tool results as data). An owner or admin only
  // (deny_team_guidance_admin_only); a viewer and a guest are refused like any write.
  'team_guidance_update',
  // A member's monthly model spend cap (Settings > Usage). An owner or admin only (deny_member_spend_cap_admin_only);
  // a viewer and a guest are refused like any write.
  'member_spend_cap_set',
  // v12 (merge of linear-gaps v11 and inbox-parity v3): the inbox-parity line's tools. Its combined
  // work_project_update_change is retired and is NOT listed: the fact census (fact-census.ts) refuses a rule that names a
  // tool nothing registers, and the linear tools work_project_update_post / _edit carry the writes. work_project_follow
  // replaces its follow/unfollow half.
  'work_project_follow',
  'work_sla_rules_update',
  'work_document_change',
  // Restore, the way back from archive. Not in deny_archived: it is the one write an archived item accepts. The store
  // refuses an item that is not archived.
  'work_item_restore',
  // v14: the agent's three item writes (comment, link a document, report). Their target is resolved from the run by
  // the dispatch guard (no item id in the arguments); the rules below judge the person (role), like every work-item
  // write.
  'work_item_agent_comment',
  'work_item_agent_link',
  'work_item_agent_report',
  // v15: a person takes off a document link an agent added (a soft removal, read back).
  'work_item_link_remove',
  // Checks. Propose a rule (a draft version); change it (confirm and resume are a person's own click or approval,
  // refused by the store otherwise). work_check_run joins in slice 2, when it is registered.
  'work_check_propose',
  'work_check_update',
] as const;
/** LINEAR-GAP C (v4): the GitHub connection tools an owner or admin uses; a member is refused by the rule below. */
export const WORK_ITEM_ADMIN_TOOLS = ['work_github_repo_connect', 'work_github_repo_disconnect', 'work_github_rules_update'] as const;
/** Who may join by email domain, and what a guest sees: an owner or admin only. */
export const WORK_ITEM_ACCESS_TOOLS = ['workspace_join_domain_add', 'workspace_join_domain_remove', 'work_guest_access_grant', 'work_guest_access_revoke'] as const;
/**
 * API keys open the API and webhooks send workspace data out: an owner or admin only. Creating either (and
 * re-enabling a webhook) is also a person's own click only; the tools refuse an agent's call themselves.
 */
export const WORK_ITEM_DEVELOPER_TOOLS = ['developer_api_key_create', 'developer_api_key_revoke', 'developer_webhook_create', 'developer_webhook_update'] as const;
/** The skill writes. A member saves and deletes their own personal skills; a workspace skill needs an owner or admin. */
export const WORK_ITEM_SKILL_TOOLS = ['skill_save', 'skill_delete'] as const;
/** Team guidance reaches every agent run on that team's items, so only an owner or admin writes it. */
export const WORK_ITEM_GUIDANCE_TOOLS = ['team_guidance_update'] as const;
/** A member's monthly spend cap limits what that member's runs may cost, so only an owner or admin sets it. */
export const WORK_ITEM_SPEND_TOOLS = ['member_spend_cap_set'] as const;
/**
 * The one change a guest may make: a comment, on an item of a team or project they were added to
 * (`workGuestItemAllowed`, read from work_guest_access, never from the arguments). Everything else is refused.
 */
export const WORK_ITEM_GUEST_TOOLS = ['work_item_comment'] as const;
const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(', ');
const GOVERNED = `"${WORK_ITEM_GOVERNED}"`;
const wi = (rule: Record<string, string> & { _id: string }): JdmRule => ({ i1: '', i2: GOVERNED, i3: '', i4: '', i5: '', i6: '', i7: '', i8: '', i9: '', i10: '', i11: '', i12: '', ...rule });
export const WORK_ITEM_CHANGES_JDM = buildDecisionTableJdm({
  name: 'work_item_changes',
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'GovernedBy', field: 'governedBy' },
    { id: 'i3', name: 'Operator', field: 'userId' },
    { id: 'i4', name: 'Role', field: 'workRole' },
    { id: 'i5', name: 'Archived', field: 'workItemArchived' },
    { id: 'i6', name: 'Completing', field: 'workCompleting' },
    { id: 'i7', name: 'AcceptanceOk', field: 'workAcceptanceOk' },
    { id: 'i8', name: 'VerificationPassed', field: 'workVerificationPassed' },
    { id: 'i9', name: 'Override', field: 'workCompletionOverride' },
    { id: 'i10', name: 'GuestItemAllowed', field: 'workGuestItemAllowed' },
    { id: 'i11', name: 'DelegateWithoutAccountable', field: 'workDelegateWithoutAccountable' },
    { id: 'i12', name: 'SkillShared', field: 'workSkillShared' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    { _id: 'allow_not_governed', i1: '', i2: `!= ${GOVERNED}`, i3: '', i4: '', i5: '', i6: '', i7: '', i8: '', i9: '', i10: '', i11: '', i12: '', o1: 'true', o2: '""', o3: '""' },
    wi({ _id: 'deny_actor_missing', i3: 'null, ""', o1: 'false', o2: '"WORK_ITEM_ACTOR_REQUIRED"', o3: '"An operator is required."' }),
    wi({ _id: 'deny_membership_unknown', i4: 'null', o1: 'false', o2: '"WORK_ITEM_MEMBERSHIP_UNKNOWN"', o3: '"The operator is not a member of this workspace, or membership could not be read."' }),
    wi({ _id: 'deny_viewer', i4: '"viewer"', o1: 'false', o2: '"WORK_ITEM_VIEWER_DENIED"', o3: '"A viewer cannot change work items."' }),
    wi({ _id: 'deny_guest_item_not_shared', i1: quoted(WORK_ITEM_GUEST_TOOLS), i4: '"guest"', i10: 'false', o1: 'false', o2: '"WORK_ITEM_GUEST_NOT_SHARED"', o3: '"A guest can only comment on items of the teams and projects shared with them."' }),
    wi({ _id: 'deny_archived', i1: quoted(['work_item_update', 'work_item_comment', 'work_item_archive']), i5: 'true', o1: 'false', o2: '"WORK_ITEM_ARCHIVED"', o3: '"An archived work item cannot be changed."' }),
    // A Crew agent works an item only while a person stays accountable for it (Linear's delegate).
    wi({ _id: 'deny_delegate_without_accountable', i1: quoted(['work_item_update']), i11: 'true', o1: 'false', o2: '"WORK_ITEM_DELEGATE_NEEDS_ACCOUNTABLE"', o3: '"An item is delegated to an agent only while a person is accountable for it: assign it to someone first."' }),
    wi({ _id: 'deny_done_without_acceptance', i1: quoted(['work_item_update']), i6: 'true', i7: 'false', i9: 'false', o1: 'false', o2: '"WORK_ITEM_ACCEPTANCE_REQUIRED"', o3: '"Marking an item done needs its acceptance confirmed, or a person\'s explicit override."' }),
    wi({ _id: 'deny_done_without_passing_run', i1: quoted(['work_item_update']), i6: 'true', i8: 'false', i9: 'false', o1: 'false', o2: '"WORK_ITEM_VERIFICATION_REQUIRED"', o3: '"Marking an item done needs a passing run linked to it, or a person\'s explicit override."' }),
    wi({ _id: 'deny_github_admin_only', i1: quoted(WORK_ITEM_ADMIN_TOOLS), i4: '"member"', o1: 'false', o2: '"WORK_GITHUB_ADMIN_REQUIRED"', o3: '"Only a workspace owner or admin connects GitHub or changes its rules."' }),
    wi({ _id: 'deny_access_admin_only', i1: quoted(WORK_ITEM_ACCESS_TOOLS), i4: '"member"', o1: 'false', o2: '"WORK_ACCESS_ADMIN_REQUIRED"', o3: '"Only a workspace owner or admin changes who may join or what a guest sees."' }),
    wi({ _id: 'deny_developer_admin_only', i1: quoted(WORK_ITEM_DEVELOPER_TOOLS), i4: '"member"', o1: 'false', o2: '"WORK_DEVELOPER_ADMIN_REQUIRED"', o3: '"Only a workspace owner or admin manages API keys and webhooks."' }),
    // A workspace skill is quoted into every member's runs, so only an owner or admin writes one.
    wi({ _id: 'deny_skill_shared_admin_only', i1: quoted(WORK_ITEM_SKILL_TOOLS), i4: '"member"', i12: 'true', o1: 'false', o2: '"WORK_SKILL_ADMIN_REQUIRED"', o3: '"Only a workspace owner or admin saves, changes or deletes a workspace skill. Save it as a personal skill instead."' }),
    // A team's guidance is quoted into every agent run on its items, so only an owner or admin writes it.
    wi({ _id: 'deny_team_guidance_admin_only', i1: quoted(WORK_ITEM_GUIDANCE_TOOLS), i4: '"member"', o1: 'false', o2: '"WORK_TEAM_GUIDANCE_ADMIN_REQUIRED"', o3: '"Only a workspace owner or admin changes a team\'s guidance."' }),
    // A member's monthly spend cap decides which of their runs start, so only an owner or admin sets it.
    wi({ _id: 'deny_member_spend_cap_admin_only', i1: quoted(WORK_ITEM_SPEND_TOOLS), i4: '"member"', o1: 'false', o2: '"WORK_SPEND_CAP_ADMIN_REQUIRED"', o3: '"Only a workspace owner or admin sets a member\'s monthly spend cap."' }),
    wi({ _id: 'allow_guest_comment', i1: quoted(WORK_ITEM_GUEST_TOOLS), i4: '"guest"', i10: 'true', o1: 'true', o2: '""', o3: '""' }),
    wi({ _id: 'deny_guest', i4: '"guest"', o1: 'false', o2: '"WORK_ITEM_GUEST_COMMENT_ONLY"', o3: '"A guest can read and comment on the items shared with them, and change nothing else."' }),
    wi({ _id: 'allow_known_tool', i1: quoted(WORK_ITEM_KNOWN_TOOLS), o1: 'true', o2: '""', o3: '""' }),
    wi({ _id: 'deny_unknown_tool', o1: 'false', o2: '"WORK_ITEM_TOOL_UNKNOWN"', o3: '"This tool is not one the work item rules know, so it was not allowed."' }),
  ],
});

/**
 * The decision tables every workspace has. An effectful tool must name one of these as the table that governs it
 * (`governedBy`), or a connector contract's own table; the gate denies it otherwise.
 */
export const DEFAULT_DECISION_TABLES: ReadonlyArray<{
  name: string;
  jdm: Record<string, unknown>;
  version: number;
}> = [
  // Not `refund_threshold` (test fixture only; nothing in the registry produces it).
  ...FIRST_RULE_FIXTURES.filter((table) => table.name !== 'refund_threshold'),
  // v2 (L1): real rules and default-deny. The seed closes v1 and installs v2 (migration 491 does it for existing
  // workspaces). v3: the label and project-update tools are known tools; nothing else changed. v4 (LINEAR-GAP C,
  // migration 956): the GitHub tools are known tools, and deny_github_admin_only refuses a member. v5 (LN-11,
  // migration 970): guests (deny_guest_item_not_shared, allow_guest_comment, deny_guest; the fact
  // workGuestItemAllowed) and the access tools (deny_access_admin_only). v6 (LN-6a, migration 972):
  // chat_session_update is a known tool; nothing else changed. v7 (LN-1, migration 972b):
  // deny_delegate_without_accountable and the fact workDelegateWithoutAccountable. v8 (LN-6b, migration 972c): the
  // developer tools (API keys, webhooks) are known tools; deny_developer_admin_only. v9 (LN-7, migration 972d):
  // skill_save and skill_delete are known tools; deny_skill_shared_admin_only and the fact workSkillShared. v10
  // (LN-10, migration 972e): team_guidance_update is a known tool; deny_team_guidance_admin_only. v11 (LN-12,
  // migration 972f): member_spend_cap_set is a known tool; deny_member_spend_cap_admin_only. v12 (merge, migration
  // 1021): union of v3..v11 above and the inbox-parity v3 tools (work_project_follow, work_sla_rules_update,
  // work_document_change); no rule added or changed. v13: work_item_restore is a known tool; no rule added or changed.
  // v14: work_item_agent_comment, _link and _report are known tools; no rule added or changed. v15:
  // work_item_link_remove is a known tool; no rule added or changed. v16: work_check_propose and work_check_update are
  // known tools; no rule added or changed.
  { name: 'work_item_changes', jdm: WORK_ITEM_CHANGES_JDM, version: 16 },
  { name: 'booking_changes', jdm: BOOKING_CHANGES_JDM, version: 1 },
  // F3 NH-0: the factory autopilot, OFF. The owner turns it on with a newer
  // version (setFactoryAutopilot). Never raise this default's version without
  // a plan for workspaces that turned it on: the seed replaces older versions.
  { name: FACTORY_AUTONOMY_TABLE, jdm: FACTORY_AUTONOMY_OFF_JDM, version: 1 },
  // TB-1 attempt 7 (F7): the sandbox command table. Reviewed by the owner before the flag is on.
  { name: SANDBOX_COMMANDS_TABLE, jdm: SANDBOX_COMMANDS_JDM, version: 2 },
  // A learned harness change is promoted only on held-out margin, clean audit and a passed canary (tighten-only).
  { name: CONTINUAL_PROMOTE_TABLE, jdm: CONTINUAL_PROMOTE_JDM, version: 1 },
  // Outbound contact (recipient-local window, per-recipient cap, opt-out suppression).
  { name: 'outbound_contact', jdm: OUTBOUND_CONTACT_JDM, version: 1 },
  // Outbound targets that came only from third-party content need a person (shadow first).
  { name: 'outbound_taint', jdm: OUTBOUND_TAINT_JDM, version: 1 },
  // An uncontracted app's tool runs alone only when named a read (registry or owner pin).
  { name: 'connector_read_pin', jdm: CONNECTOR_READ_PIN_JDM, version: 1 },
  // Which escalations (denial limit, deferral) become a person's task.
  { name: HUMAN_HANDOFFS_TABLE, jdm: HUMAN_HANDOFFS_JDM, version: 1 },
];
