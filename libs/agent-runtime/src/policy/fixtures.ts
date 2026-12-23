/**
 * Minimal GoRules JDM decision-graph helpers for fixture tables.
 * Rules use column ids as keys; `_id` is the rule id.
 */

import { assertGateTable } from './table-lint.js';

export type JdmRule = Record<string, string> & { _id: string };

export interface DecisionTableSpec {
  name: string;
  inputs: Array<{ id: string; name: string; field: string }>;
  outputs: Array<{ id: string; name: string; field: string }>;
  rules: JdmRule[];
}

export function buildDecisionTableJdm(spec: DecisionTableSpec): Record<string, unknown> {
  const jdm = buildGraph(spec);
  // BUILD line of the gate-table lint: a table with a cell the engine cannot read or reads differently cannot be built, so
  // it cannot exist at import. A table with no `allowed` column is not a gate table (retrieval routes, guard policies).
  assertGateTable(jdm, { gate: spec.outputs.some((o) => o.field === 'allowed'), table: spec.name });
  return jdm;
}

function buildGraph(spec: DecisionTableSpec): Record<string, unknown> {
  return {
    nodes: [
      {
        id: 'input',
        type: 'inputNode',
        name: 'Request',
        position: { x: 0, y: 0 },
      },
      {
        id: 'table',
        type: 'decisionTableNode',
        name: spec.name,
        position: { x: 250, y: 0 },
        content: {
          hitPolicy: 'first',
          inputs: spec.inputs,
          outputs: spec.outputs,
          rules: spec.rules,
        },
      },
      {
        id: 'output',
        type: 'outputNode',
        name: 'Response',
        position: { x: 500, y: 0 },
      },
    ],
    edges: [
      { id: 'e1', sourceId: 'input', type: 'edge', targetId: 'table' },
      { id: 'e2', sourceId: 'table', type: 'edge', targetId: 'output' },
    ],
  };
}

export const POLICY_OUTPUTS = [
  { id: 'o1', name: 'Allowed', field: 'allowed' },
  { id: 'o2', name: 'Code', field: 'code' },
  { id: 'o3', name: 'Message', field: 'message' },
] as const;

export const ALLOW_REST: JdmRule = {
  _id: 'allow_rest',
  i1: '',
  i2: '',
  i3: '',
  o1: 'true',
  o2: '""',
  o3: '""',
};

/**
 * Refunds above threshold require approval. A TEST fixture since: no tool `issue_refund` exists, so it is no longer a
 * default table (the real money tool, Cashfree `create_refund`, is governed by `cashfree_refunds`).
 */
export const REFUND_THRESHOLD_JDM = buildDecisionTableJdm({
  name: 'refund_threshold',
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'Amount', field: 'amount' },
    { id: 'i3', name: 'HasApproval', field: 'hasApproval' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'deny_high_refund',
      i1: '"issue_refund"',
      i2: '> 1000',
      i3: 'false',
      o1: 'false',
      o2: '"REFUND_REQUIRES_APPROVAL"',
      o3: '"Refunds above the threshold require approval."',
    },
    // An allowed refund (under the threshold, or approved) names this row, not the catch-all.
    { _id: 'allow_issue_refund', i1: '"issue_refund"', i2: '', i3: '', o1: 'true', o2: '""', o3: '""' },
    ALLOW_REST,
  ],
});

/**
 * Disclosure of sensitive info requires verified identity.
 *
 * Both facts come from the gate (`policy/identity.ts`): `disclosesSensitive`
 * from the tool's definition, `identityVerified` from the run's verified
 * subject (signed-in operator; or a caller the server verified, for their own
 * records only). Version 1 also had `deny_unverified_disclosure` for a tool
 * named `disclose_sensitive`, which no registry has: unreachable, so removed
 * (the flag row covers it). A verified disclosure names its own row.
 */
export const SENSITIVE_DISCLOSURE_JDM = buildDecisionTableJdm({
  name: 'sensitive_disclosure',
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'DisclosesSensitive', field: 'disclosesSensitive' },
    { id: 'i3', name: 'IdentityVerified', field: 'identityVerified' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'deny_flag_without_identity',
      i1: '',
      i2: 'true',
      i3: 'false',
      o1: 'false',
      o2: '"IDENTITY_VERIFICATION_REQUIRED"',
      o3: '"Disclosure of sensitive information requires a verified identity."',
    },
    { _id: 'allow_verified_disclosure', i1: '', i2: 'true', i3: 'true', o1: 'true', o2: '""', o3: '""' },
    ALLOW_REST,
  ],
});

/** The table that governs `book_appointment` (its `governedBy`). */
export const BOOKING_HOURS_TABLE = 'booking_hours';

const GOVERNED_BY_BOOKING_HOURS = JSON.stringify(BOOKING_HOURS_TABLE);
const OUTSIDE_HOURS = '"BOOKING_OUTSIDE_HOURS"';

/**
 * A booking outside its own workspace's opening hours is refused.
 *
 * Judged on the booking, never the clock. The facts come from the gate's
 * `governingTableFacts` for this table, which the booking side reads from that
 * workspace's `business_hours` and `timezone`: the booking's local start and
 * end in minutes past local midnight (the end may pass 1440), and that local
 * day's `dayEnabled`, `dayOpenMinutes`, `dayCloseMinutes`. Version 1 read an
 * `hour` the live tool never sends, so it judged the server's UTC hour against
 * a hard-coded 09-17, for a tool name (`create_booking`) that does not exist.
 *
 * Rows match the gate's own `governedBy` fact, so the table governs exactly
 * the tools that name it. Inside hours is an explicit row, so the audit names
 * the rule that allowed it; a governed call no facts reached is refused by
 * `deny_hours_unknown`, never let through by the catch-all below it.
 */
export const BOOKING_HOURS_JDM = buildDecisionTableJdm({
  name: BOOKING_HOURS_TABLE,
  inputs: [
    { id: 'i1', name: 'GovernedBy', field: 'governedBy' },
    { id: 'i2', name: 'DayEnabled', field: 'dayEnabled' },
    { id: 'i3', name: 'BookingStart', field: 'bookingStartMinutes' },
    { id: 'i4', name: 'BookingEnd', field: 'bookingEndMinutes' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    {
      _id: 'deny_day_closed',
      i1: GOVERNED_BY_BOOKING_HOURS,
      i2: 'false',
      i3: '',
      i4: '',
      o1: 'false',
      o2: OUTSIDE_HOURS,
      o3: '"Requested time is outside business hours: the business is closed that day."',
    },
    {
      _id: 'deny_before_open',
      i1: GOVERNED_BY_BOOKING_HOURS,
      i2: 'true',
      i3: '< dayOpenMinutes',
      i4: '',
      o1: 'false',
      o2: OUTSIDE_HOURS,
      o3: '"Requested time is outside business hours: it starts before opening time that day."',
    },
    {
      _id: 'deny_after_close',
      i1: GOVERNED_BY_BOOKING_HOURS,
      i2: 'true',
      i3: '',
      i4: '> dayCloseMinutes',
      o1: 'false',
      o2: OUTSIDE_HOURS,
      o3: '"Requested time is outside business hours: it would end after closing time that day."',
    },
    {
      _id: 'allow_within_hours',
      i1: GOVERNED_BY_BOOKING_HOURS,
      i2: 'true',
      i3: '>= dayOpenMinutes',
      i4: '<= dayCloseMinutes',
      o1: 'true',
      o2: '""',
      o3: '""',
    },
    {
      _id: 'deny_hours_unknown',
      i1: GOVERNED_BY_BOOKING_HOURS,
      i2: '',
      i3: '',
      i4: '',
      o1: 'false',
      o2: '"BOOKING_HOURS_UNKNOWN"',
      o3: '"The business hours for that time could not be checked, so the booking was not made."',
    },
    { ...ALLOW_REST, i4: '' },
  ],
});

export const FIRST_RULE_FIXTURES: Array<{
  name: string;
  jdm: Record<string, unknown>;
  version: number;
}> = [
  { name: 'refund_threshold', jdm: REFUND_THRESHOLD_JDM, version: 1 },
  { name: 'sensitive_disclosure', jdm: SENSITIVE_DISCLOSURE_JDM, version: 2 },
  // Version 2: new content. The engine caches a compiled table by (workspace, name, version), so new content under an
  // old version would not be seen by a running engine.
  { name: BOOKING_HOURS_TABLE, jdm: BOOKING_HOURS_JDM, version: 2 },
];
