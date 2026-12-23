/**
 * Agent-written desktop rules, Unit 1: the admission checker. Pure and deterministic, no I/O.
 *
 * The model PROPOSES one class row for one desktop element ("click on button "Bold" in TextEdit is reversible");
 * this decides, from facts the server loaded (signed `tool_call_audit` rows of past `computer_use.act` calls, and the
 * app's current rules), whether it is admitted, at what reversibility, and the merged rules to write. Generation is
 * not acceptance: nothing the model says is evidence, only rows it cannot write.
 *
 * Admitted only when ALL hold, otherwise `{ admitted: false, code, reason }`:
 *   1. every evidence row is a `computer_use.act` success row of THIS workspace and THIS app whose signature was
 *      verified server-side, whose gateway read-back is `confirmed` under writes_require_readback, and whose signed
 *      proof carries the element the gate resolved (desktop-act-evidence.ts) equal to the proposal's verb, role and
 *      name (and, when the proposal names a container, inside it);
 *   2. at least 2 such rows from at least 2 different calls (`policy.callId`);
 *   `reversible` or `compensatable` only with return-path evidence: some row's effect P did NOT hold just before
 *      that act (its signed before-verdict is `mismatched`) and held after it, and a LATER row of another call on the
 *      same element confirmed the exact complement of P (present/absent of the same selector, or one state flag had
 *      and then lacked). Without that, at most `terminal`: the element is allowed, a person is still asked;
 *   4. a name with a word on NEVER_ALONE is at most `terminal`;
 *   5. never loosens, and never changes an existing class: if any current class has the same verb, role and name
 *      (any container), the classes are left exactly as they are, and a proposal admitted MORE conservatively than
 *      that class is refused (allowing its name would put an action the evidence calls terminal under a looser
 *      class). Per-class provenance is not recorded (desktop_governance.updated_by is per row and the agent's own
 *      write sets it to null), so every existing class is treated as owner-written;
 *   6. bounded: at most MAX_CLASSES classes and MAX_NAMES allow-listed names per app (migration 922, the route).
 *
 * On admit: the merged rules (a class row only for a non-terminal admission; the name added to the allow-list only
 * when the app has one) and what changed. `changes: []` means there is nothing to write.
 */
import type { ComputerUseActionClass } from '../tools/computer-use.tool.js';
import type { ReversibilityClass } from '../types.js';
import { readActEvidence, type ReadActEvidence } from './desktop-act-evidence.js';
import type { ExpectedEffect } from './verify.js';

export const DESKTOP_ACT_TOOL_NAME = 'computer_use.act';
export const MAX_CLASSES = 200;
export const MAX_NAMES = 500;
export const MIN_EVIDENCE_CALLS = 2;

/** Words that are never admitted as anything but terminal (case-insensitive, whole words). */
export const NEVER_ALONE = Object.freeze([
  'delete', 'remove', 'erase', 'send', 'pay', 'buy', 'purchase', 'submit', 'confirm', 'format', 'empty', 'quit',
  'sign out', 'log out', 'uninstall', 'transfer', 'share', 'publish', 'post', 'install', 'allow', 'grant',
]);
const NEVER_ALONE_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${NEVER_ALONE.map((w) => w.replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}_])`,
  'iu',
);

export function isNeverAloneName(name: string | null): boolean {
  return name !== null && NEVER_ALONE_PATTERN.test(name);
}

const VERBS = new Set(['click', 'type', 'select', 'check', 'uncheck']);
const REVERSIBILITY = new Set<string>(['reversible', 'compensatable', 'terminal']);
const CONSERVATISM: Record<ReversibilityClass, number> = { reversible: 0, compensatable: 1, terminal: 2 };

export interface DesktopRuleProposal {
  app: string;
  verb: ComputerUseActionClass['verb'];
  role: string;
  name: string | null;
  container?: string;
  reversibility: ReversibilityClass;
}

/** The rules as `desktop_governance` holds them (backend `DesktopRules`). */
export interface DesktopRulesShape {
  actionClasses: ComputerUseActionClass[];
  allowedElementNames?: string[];
}

/** One `tool_call_audit` row as the server loaded it, and whether its hash and signature verified with the key. */
export interface DesktopActAuditEvidence {
  auditId: string;
  seq: number;
  workspaceId: string;
  toolName: string;
  outcome: string;
  signatureVerified: boolean;
  args: Record<string, unknown>;
  policy: Record<string, unknown>;
}

export type DesktopRuleRefusalCode =
  | 'PROPOSAL_INVALID'
  | 'EVIDENCE_INVALID'
  | 'TOO_FEW_CALLS'
  | 'CLASS_CONFLICT'
  | 'UNNAMED_WITH_ALLOW_LIST'
  | 'RULES_BOUND';

export type DesktopRuleAdmission =
  | {
    admitted: true;
    claimed: ReversibilityClass;
    reversibility: ReversibilityClass;
    /** Why the admitted class is what it is, in one line. */
    basis: string;
    rules: DesktopRulesShape;
    changes: string[];
    evidenceAuditIds: string[];
  }
  | { admitted: false; code: DesktopRuleRefusalCode; reason: string; evidenceAuditIds: string[] };

interface Checked { row: DesktopActAuditEvidence; ev: ReadActEvidence; callId: string }

function proposalProblem(p: DesktopRuleProposal): string | null {
  if (typeof p !== 'object' || p === null) return 'the proposal is not an object';
  if (typeof p.app !== 'string' || p.app.length === 0) return 'app is empty';
  if (!VERBS.has(p.verb)) return `verb ${JSON.stringify(p.verb)} is not a desktop verb`;
  if (typeof p.role !== 'string' || p.role.length === 0) return 'role is empty';
  if (p.name !== null && (typeof p.name !== 'string' || p.name.length === 0)) return 'name must be a non-empty string or null';
  if (p.container !== undefined && (typeof p.container !== 'string' || p.container.length === 0)) return 'container must be a non-empty string';
  if (!REVERSIBILITY.has(p.reversibility)) return `reversibility ${JSON.stringify(p.reversibility)} is not a class`;
  return null;
}

/** Why this row is not evidence for the proposal, or null when it is. */
function rowProblem(row: DesktopActAuditEvidence, workspaceId: string, p: DesktopRuleProposal): string | { checked: Checked } {
  const at = `audit row ${row.auditId} (seq ${row.seq})`;
  if (typeof row.workspaceId !== 'string' || row.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) return `${at} is another workspace's`;
  if (row.toolName !== DESKTOP_ACT_TOOL_NAME) return `${at} is ${JSON.stringify(row.toolName)}, not ${DESKTOP_ACT_TOOL_NAME}`;
  if (row.outcome !== 'success') return `${at} is outcome ${JSON.stringify(row.outcome)}, not success`;
  if (row.signatureVerified !== true) return `${at} did not verify against the audit signing key`;
  const args = row.args ?? {};
  if (args.app !== p.app) return `${at} acted on app ${JSON.stringify(args.app)}, not ${JSON.stringify(p.app)}`;
  if (args.verb !== p.verb) return `${at} was a ${JSON.stringify(args.verb)}, not a ${JSON.stringify(p.verb)}`;
  const readBack = (row.policy ?? {}).readBack as { rule?: unknown; status?: unknown; proof?: unknown } | undefined;
  if (readBack?.rule !== 'writes_require_readback' || readBack.status !== 'confirmed') return `${at} has no confirmed read-back`;
  const ev = readActEvidence(args, readBack.proof);
  if (!ev) return `${at} carries no acted-element evidence in its signed read-back`;
  if (ev.marker.role !== p.role || ev.marker.name !== p.name) {
    return `${at} acted on ${ev.marker.role} ${JSON.stringify(ev.marker.name)}, not ${p.role} ${JSON.stringify(p.name)}`;
  }
  if (p.container !== undefined && !ev.marker.path.includes(p.container)) return `${at} acted outside ${JSON.stringify(p.container)}`;
  const callId = (row.policy ?? {}).callId;
  if (typeof callId !== 'string' || callId.length === 0) return `${at} names no call`;
  return { checked: { row, ev, callId } };
}

function sameSelector(a: ExpectedEffect['selector'], b: ExpectedEffect['selector']): boolean {
  return a.role === b.role && a.name === b.name && JSON.stringify(a.path ?? null) === JSON.stringify(b.path ?? null);
}

/** True when `later` asserts exactly the negation of `first`: present/absent, or one state flag had/lacked. */
export function isComplementEffect(first: ExpectedEffect, later: ExpectedEffect): boolean {
  if (!sameSelector(first.selector, later.selector)) return false;
  if (first.kind === 'present') return later.kind === 'absent';
  if (first.kind === 'absent') return later.kind === 'present';
  if (first.kind !== 'state' || later.kind !== 'state') return false;
  const flag = (e: { has?: string[]; lacks?: string[] }, side: 'has' | 'lacks') => {
    const other = side === 'has' ? 'lacks' : 'has';
    return (e[side]?.length ?? 0) === 1 && (e[other]?.length ?? 0) === 0 ? e[side]![0] : undefined;
  };
  const hadThenLacked = flag(first, 'has') !== undefined && flag(first, 'has') === flag(later, 'lacks');
  const lackedThenHad = flag(first, 'lacks') !== undefined && flag(first, 'lacks') === flag(later, 'has');
  return hadThenLacked || lackedThenHad;
}

/** A cycle: an act whose effect did not hold before it, then a later call's confirmed complement. */
function returnPath(rows: Checked[]): string | null {
  const bySeq = [...rows].sort((a, b) => a.row.seq - b.row.seq);
  for (const [i, first] of bySeq.entries()) {
    if (first.ev.marker.before !== 'mismatched') continue;
    for (const later of bySeq.slice(i + 1)) {
      if (later.callId === first.callId) continue;
      if (isComplementEffect(first.ev.effect, later.ev.effect)) {
        return `seq ${first.row.seq} changed "${first.ev.effect.kind}" from not holding to holding; seq ${later.row.seq} confirmed it returned`;
      }
    }
  }
  return null;
}

/**
 * The rows of an app's act history that are ABOUT the proposed element: the verb matches and the signed read-back
 * names that element (inside the container, when one is proposed). Selection only, by what the row itself signs;
 * every selected row still has to pass `admitDesktopRule`'s checks, so a row whose signature fails is kept here and
 * refuses the proposal there. Rows that name no element (written before the marker existed) are not about anything.
 */
export function evidenceCandidates(rows: readonly DesktopActAuditEvidence[], p: Pick<DesktopRuleProposal, 'verb' | 'role' | 'name' | 'container'>): DesktopActAuditEvidence[] {
  return rows.filter((row) => {
    if (row.args?.verb !== p.verb) return false;
    const readBack = (row.policy ?? {}).readBack as { proof?: unknown } | undefined;
    const ev = readActEvidence(row.args ?? {}, readBack?.proof);
    return ev !== null && ev.marker.role === p.role && ev.marker.name === p.name
      && (p.container === undefined || ev.marker.path.includes(p.container));
  });
}

export function admitDesktopRule(input: {
  /** The TRUSTED workspace (the run's context), never an argument. */
  workspaceId: string;
  proposal: DesktopRuleProposal;
  evidence: readonly DesktopActAuditEvidence[];
  current: DesktopRulesShape;
}): DesktopRuleAdmission {
  const { proposal: p } = input;
  const ids = input.evidence.map((r) => r.auditId);
  const refuse = (code: DesktopRuleRefusalCode, reason: string): DesktopRuleAdmission => ({ admitted: false, code, reason, evidenceAuditIds: ids });

  if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0) return refuse('PROPOSAL_INVALID', 'no trusted workspace');
  const invalid = proposalProblem(p);
  if (invalid) return refuse('PROPOSAL_INVALID', invalid);

  const checked: Checked[] = [];
  for (const row of input.evidence) {
    const result = rowProblem(row, input.workspaceId, p);
    if (typeof result === 'string') return refuse('EVIDENCE_INVALID', result);
    checked.push(result.checked);
  }
  const calls = new Set(checked.map((c) => c.callId));
  if (calls.size < MIN_EVIDENCE_CALLS) {
    return refuse('TOO_FEW_CALLS', `${calls.size} verified call(s) on ${p.role} ${JSON.stringify(p.name)}; at least ${MIN_EVIDENCE_CALLS} different calls are needed`);
  }

  let reversibility: ReversibilityClass = p.reversibility;
  let basis = `${calls.size} verified calls`;
  if (reversibility !== 'terminal') {
    const cycle = returnPath(checked);
    if (isNeverAloneName(p.name)) {
      reversibility = 'terminal';
      basis = `${JSON.stringify(p.name)} names an action that is never taken alone: at most terminal`;
    } else if (!cycle) {
      reversibility = 'terminal';
      basis = 'no return-path evidence (no effect seen to change and then return): at most terminal';
    } else if (p.container === undefined) {
      // A class row with no container matches the element everywhere in the app (classifyComputerUseAction), so an
      // "OK" proven in one dialog would be pressed alone in every other. Acting alone is admitted only inside the
      // container every evidence row acted in (rowProblem checks each row's path).
      reversibility = 'terminal';
      basis = 'no container named: a class that acts alone must be bound to the container the evidence acted in: at most terminal';
    } else {
      basis = `return path: ${cycle}`;
    }
  }

  const current = input.current ?? { actionClasses: [] };
  const classes = Array.isArray(current.actionClasses) ? current.actionClasses : [];
  const names = current.allowedElementNames;
  if (classes.length > MAX_CLASSES || (names?.length ?? 0) > MAX_NAMES) return refuse('RULES_BOUND', 'the current rules are already over their bounds');

  const changes: string[] = [];
  let nextClasses = classes;
  const existing = classes.filter((c) => c.verb === p.verb && c.role === p.role && c.name === p.name);
  if (existing.length > 0) {
    const loosest = existing.reduce((a, c) => (CONSERVATISM[c.reversibility] < CONSERVATISM[a] ? c.reversibility : a), 'terminal' as ReversibilityClass);
    if (CONSERVATISM[reversibility] > CONSERVATISM[loosest]) {
      return refuse('CLASS_CONFLICT', `an existing class makes ${p.verb} on ${p.role} ${JSON.stringify(p.name)} ${loosest}, looser than the ${reversibility} the evidence supports; existing classes are never changed`);
    }
  } else if (reversibility !== 'terminal') {
    if (classes.length + 1 > MAX_CLASSES) return refuse('RULES_BOUND', `the app already has ${MAX_CLASSES} classes`);
    const row: ComputerUseActionClass = { verb: p.verb, role: p.role, name: p.name, ...(p.container !== undefined ? { container: p.container } : {}), reversibility };
    nextClasses = [...classes, row];
    changes.push(`class added: ${p.verb} ${p.role} ${JSON.stringify(p.name)}${p.container !== undefined ? ` in ${JSON.stringify(p.container)}` : ''} is ${reversibility}`);
  }

  let nextNames = names;
  if (names !== undefined) {
    if (p.name === null) return refuse('UNNAMED_WITH_ALLOW_LIST', 'the app has a named-element allow-list, which can never allow an unnamed element');
    if (!names.includes(p.name)) {
      if (names.length + 1 > MAX_NAMES) return refuse('RULES_BOUND', `the app already allows ${MAX_NAMES} names`);
      nextNames = [...names, p.name];
      changes.push(`name allowed: ${JSON.stringify(p.name)}`);
    }
  }

  return {
    admitted: true,
    claimed: p.reversibility,
    reversibility,
    basis,
    rules: { actionClasses: nextClasses, ...(nextNames !== undefined ? { allowedElementNames: nextNames } : {}) },
    changes,
    evidenceAuditIds: ids,
  };
}
