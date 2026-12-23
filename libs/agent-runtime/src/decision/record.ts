/**
 * The decision record every proposed tool call carries.
 *
 * Five parts, each a field a person or a verifier can read without the model:
 * what the call is meant to achieve (`intendedOutcome`), whether it can be
 * undone (`reversibility`), how far it reaches (`blastRadius`), what it rests
 * on (`evidence`) and which rule let it through or stopped it (`gateRule`).
 * It rides inside the signed `policy` document of the audit chain, so it needs
 * no table of its own.
 *
 * The record carries argument KEYS, never values: phone numbers, names and
 * amounts already live in the audit row's (scrubbed) `args`, and the record is
 * also shown on approval cards.
 */
import type { ReversibilityClass, RiskClass, ToolDefinition } from '../types.js';
import { isConnectorVendor } from '../connectors/vendor.js';

export type AskAct = 'ask' | 'act';

export interface BlastRadius {
  /** Records the call changes; null when nothing says. */
  records: number | null;
  /** People outside the workspace the call reaches (messages, emails, calls); null when nothing says. */
  externalRecipients: number | null;
  /** Money moved, in minor units; 0 when none; null when nothing says. */
  amountMinor: number | null;
  /** The effect leaves our own system (an outside API or a connector). */
  external: boolean;
  /** `declared` when the boundary's declaration for the tool supplied any field. */
  source: 'declared' | 'derived';
}

export interface DecisionEvidence {
  kind: 'argument' | 'declared_fact' | 'owner_setting' | 'policy_rule' | 'second_model' | 'failure' | 'provenance';
  ref: string;
}

export interface GateTableRule { table: string; version: number; rule: string }

export interface DecisionRecord {
  version: 1;
  toolName: string;
  intendedOutcome: string;
  riskClass: RiskClass;
  reversibility: ReversibilityClass;
  blastRadius: BlastRadius;
  evidence: DecisionEvidence[];
  /** `askAct`: the ask/act rule id; `tables`: the decision-table rows that allowed the call, filled in when the audit row is built. */
  gateRule: { askAct: string; tables: GateTableRule[] };
  verdict: AskAct;
  decidedBy: 'rule' | 'second_model' | 'fail_closed';
}

export const INTENDED_OUTCOME_MAX = 300;

const MONEY_ARGS = ['amount', 'amountMinor', 'amount_minor', 'amountPaise', 'amount_paise', 'refundAmount', 'refund_amount'];
const RECIPIENT_ARGS = ['to', 'recipients', 'recipient', 'phones', 'phone', 'emails', 'email', 'phoneNumbers'];
const RECORD_ARGS = ['ids', 'recordIds', 'appointmentIds', 'customerIds'];

type ToolFacts = Pick<ToolDefinition, 'name' | 'description' | 'riskClass' | 'reversibility' | 'argsScoping'> & {
  vendor?: string;
  decidesOn?: ToolDefinition['decidesOn'];
};
type Reach = Pick<ToolDefinition, 'argsScoping'> & { vendor?: string };

/** True when the call's effect leaves our own system. */
export function isExternalTool(definition: Reach): boolean {
  return definition.argsScoping === 'external' || isConnectorVendor(definition.vendor);
}

/**
 * How far a call reaches, from its arguments alone. Deliberately literal: a
 * known argument name with a value says something; anything else is null for a
 * tool that talks to an outside system (we cannot know what it does there) and
 * the smallest effect for one of our own tools (one call, one record, nobody
 * outside messaged, no money).
 */
export function deriveBlastRadius(definition: Reach, args: Record<string, unknown>): BlastRadius {
  const external = isExternalTool(definition);
  const own = (key: string) => Object.prototype.hasOwnProperty.call(args, key);

  let amountMinor: number | null = external ? null : 0;
  for (const key of MONEY_ARGS) {
    const value = own(key) ? args[key] : undefined;
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) { amountMinor = n; break; }
  }

  let externalRecipients: number | null = external ? null : 0;
  for (const key of RECIPIENT_ARGS) {
    const value = own(key) ? args[key] : undefined;
    if (Array.isArray(value)) { externalRecipients = value.length; break; }
    if (typeof value === 'string' && value.trim() !== '') { externalRecipients = 1; break; }
  }

  let records: number | null = external ? null : 1;
  for (const key of RECORD_ARGS) {
    const value = own(key) ? args[key] : undefined;
    if (Array.isArray(value)) records = Math.max(records ?? 0, value.length);
  }

  return { records, externalRecipients, amountMinor, external, source: 'derived' };
}

/** What the call means to achieve: the tool, its own first sentence, and the argument KEYS. */
export function intendedOutcomeFor(definition: Pick<ToolDefinition, 'name' | 'description'>, args: Record<string, unknown>): string {
  const sentence = (definition.description ?? '').split(/(?<=[.!?])\s/)[0]!.trim();
  // The tenant keys the gateway scopes every internal call with say nothing about intent.
  const keys = Object.keys(args).filter((key) => key !== 'workspaceId' && key !== 'workspace_id').sort();
  const text = `${definition.name}: ${sentence || 'no description'}${keys.length ? ` (with ${keys.join(', ')})` : ''}`;
  return text.length > INTENDED_OUTCOME_MAX ? `${text.slice(0, INTENDED_OUTCOME_MAX - 1)}…` : text;
}

/** The evidence a call rests on before any gate runs: the arguments it names and the world facts it declares. */
export function baseEvidence(definition: ToolFacts, args: Record<string, unknown>): DecisionEvidence[] {
  const evidence: DecisionEvidence[] = Object.keys(args).sort().map((key) => ({ kind: 'argument' as const, ref: key }));
  for (const fact of definition.decidesOn ?? []) {
    evidence.push({ kind: 'declared_fact', ref: JSON.stringify(fact) });
  }
  return evidence;
}

const RISK: ReadonlySet<string> = new Set(['read', 'reversible_write', 'committing_write', 'high_risk', 'escalate']);
const REVERSIBILITY: ReadonlySet<string> = new Set(['reversible', 'compensatable', 'terminal']);
const DECIDED_BY: ReadonlySet<string> = new Set(['rule', 'second_model', 'fail_closed']);

const countOk = (n: unknown) => n === null || (typeof n === 'number' && Number.isFinite(n) && n >= 0);

/** Throws when any of the five parts is missing or malformed. An invalid record never decides `act`. */
export function assertDecisionRecord(record: unknown): asserts record is DecisionRecord {
  const r = record as Partial<DecisionRecord> | null;
  const fail = (why: string): never => { throw new Error(`invalid decision record: ${why}`); };
  if (!r || typeof r !== 'object') fail('not an object');
  if (r!.version !== 1) fail('version');
  if (typeof r!.toolName !== 'string' || !r!.toolName) fail('toolName');
  if (typeof r!.intendedOutcome !== 'string' || !r!.intendedOutcome.trim() || r!.intendedOutcome.length > INTENDED_OUTCOME_MAX) fail('intendedOutcome');
  if (!RISK.has(r!.riskClass as string)) fail('riskClass');
  if (!REVERSIBILITY.has(r!.reversibility as string)) fail('reversibility');
  const b = r!.blastRadius;
  if (!b || typeof b !== 'object' || !countOk(b.records) || !countOk(b.externalRecipients) || !countOk(b.amountMinor)
    || typeof b.external !== 'boolean' || (b.source !== 'declared' && b.source !== 'derived')) fail('blastRadius');
  if (!Array.isArray(r!.evidence) || r!.evidence.some((e) => !e || typeof e.kind !== 'string' || typeof e.ref !== 'string')) fail('evidence');
  if (r!.riskClass !== 'read' && r!.evidence!.length === 0) fail('evidence (empty for an action)');
  const g = r!.gateRule;
  if (!g || typeof g.askAct !== 'string' || !g.askAct || !Array.isArray(g.tables)) fail('gateRule');
  if (r!.verdict !== 'ask' && r!.verdict !== 'act') fail('verdict');
  if (!DECIDED_BY.has(r!.decidedBy as string)) fail('decidedBy');
  if (r!.decidedBy === 'fail_closed' && r!.verdict !== 'ask') fail('fail_closed must ask');
}

/** The record as the audit row stores it: with the decision-table rows that allowed the call. */
export function withGateTables(record: DecisionRecord, tables: readonly GateTableRule[] | undefined): DecisionRecord {
  return { ...record, gateRule: { ...record.gateRule, tables: [...(tables ?? [])] } };
}
