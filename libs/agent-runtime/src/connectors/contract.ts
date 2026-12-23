import { createHash } from 'node:crypto';
import type { ZodType } from 'zod';
import type { ReversibilityClass, RiskClass, ToolTestRun } from '../types.js';
import { getConnector, type ConnectorEntry } from './registry.js';
import { CATCH_ALL_TOOLS } from './contracts/catch-all.js';
import type { McpCallResult } from './mcp-session.js';
import type { PaymentEventDoor } from './webhook.js';
import { DRY_RUN_ARG, isNoTargetRead, type DryRunSpec, type TargetReadDryRunSpec } from './dry-run.js';
import { validateArgRoles, type ArgRoles } from './arg-provenance.js';
import { validateTaintExempt } from './taint.js';
import { validateExactlyOnce, type ExactlyOnce } from './exactly-once.js';
import { TRUST_CLASSES, type TrustClass } from '../decision/taint.js';
import { validateModelFields } from '../decision/context-diet.js';
import { effectFieldProblems, type CommitVerb, type WriteEffect } from './commit-effects.js';

/**
 * The connector kit: what a connector must declare before Scarloop will offer its tools under a contract.
 *
 * A contract is the reviewed half of a connector. The vendor's MCP server says
 * which tools exist; the contract says which of them Scarloop offers at all (an
 * allowlist), how risky each one is, and, for every tool with an effect, how
 * that effect is read back from the app. The safe path is the only path:
 * `defineConnectorContract` refuses an effectful tool that has no read-back
 * or no governing rule table, so an unverifiable write cannot be declared.
 *
 * What a vendor's server says about its tools stays untrusted: its annotations
 * may raise a tool's risk (an explicit `destructiveHint`) but never lower it
 * below the contract's.
 */

/** The result of reading an effect back. Only `confirmed` means the effect happened as intended. */
export type VerifyOutcome =
  | { status: 'confirmed'; proof: string }
  | { status: 'refused'; reason: string }
  | { status: 'unknown'; reason: string };

/**
 * What a reconcile found when a write's response was lost (GAP 2 B1-7).
 * `happened` and `absent` must each be proven by a read; anything else is
 * `unknown`, and an unknown run stays blocked for a person. `absent` is not
 * yet permission to write again: the caller acts on it only after the settle
 * wait (B1-8), because an app's search can lag behind its writes.
 */
export type ReconcileOutcome =
  | { status: 'happened'; proof: string; resultForNextSteps: Record<string, unknown> }
  | { status: 'absent'; proof: string }
  | { status: 'unknown'; reason: string };

/**
 * Read access to the same connection, for verification only. Calling a tool
 * the contract does not mark `read` throws: a verifier can never write.
 */
export type ConnectorReader = (toolName: string, args: Record<string, unknown>) => Promise<McpCallResult>;

/**
 * A read the kernel runs BEFORE an effectful write, and what it must show
 * (KW-2 owner answer, Q2). The call names its state in the kernel-only
 * argument `arg`, required on every call of the tool: `'blank'` (the target
 * must hold nothing before the write: an append) or `'overwrite'` (no
 * precondition: the named target may hold values, and the read-back still
 * compares what was written). `arg` is removed before the app is reached and
 * is not in `readBack`.
 */
export interface WritePrecondition {
  /** The kernel-only argument. Plain name, not listed in `readBack`. */
  arg: string;
  /** A read tool of this contract, run with the call's own arguments before the write. */
  read: string;
  /**
   * What the write will touch, checked before the read (KW-2 attempt 2): null when the read
   * covers every cell the write can reach; otherwise the reason the write cannot be checked
   * against the read (refused, nothing read, the app not called). A reason names sizes or
   * positions, never a cell value. A precondition that reads only its named target must say
   * the write stays inside it: a write may reach beyond the range it names.
   */
  coverage: (args: Record<string, unknown>) => string | null;
  /** The read's arguments from the call, or null when the call does not name its target (refused, nothing read). */
  readArgs: (args: Record<string, unknown>) => Record<string, unknown> | null;
  /** The read's response. A response this refuses is a refusal: a target that cannot be read is never blank. */
  schema: ZodType;
  /**
   * True iff the parsed response names the target `readArgs` asked for (KW-2 attempt 3). Required: a read that
   * does not name its target cannot prove a blank grid is about it, so a reply that fails this is refused before
   * the grid is looked at. Fails closed: the check is the contract's, not the schema's.
   */
  echoes: (read: unknown, readArgs: Record<string, unknown>) => boolean;
  /** The top-level key of the read result holding the 2-D cell grid that must be blank. Absent counts as blank. */
  emptyAt: string;
}

/** The values a `WritePrecondition.arg` may take. Anything else refuses the call before the app is reached. */
export const PRECONDITION_STATES = ['blank', 'overwrite'] as const;

export interface ConnectorToolContract {
  riskClass: RiskClass;
  reversibility: ReversibilityClass;
  /**
   * Effectful tools: the decision table that must be installed in the
   * workspace for this tool to run. Required for every non-read tool.
   */
  governedBy?: string;
  /**
   * Effectful tools: the argument carrying the caller's own reference for
   * this effect (e.g. Razorpay's `reference_id`). A call without it is refused
   * before the app is reached.
   */
  idempotencyArg?: string;
  /**
   * Effectful tools whose app takes no caller reference: why it has none, and
   * what stands in for one. Every effectful tool declares exactly one of
   * `idempotencyArg` and this, so a missing reference is a reviewed choice,
   * never an omission. At least `MIN_NO_REFERENCE_REASON` characters.
   */
  noIdempotencyArg?: string;
  /**
   * Effectful tools: what the read-back must show, DECLARED (KW-1 attempt 4).
   * Required for every non-read tool. `defineConnectorContract` builds
   * `verify` (and `reconcile`, when `check.lookup` is declared) from it with
   * the one kernel; a contract cannot hand-write either.
   */
  check?: ReadBackCheck;
  /**
   * Built by `defineConnectorContract` from `check` (the kernel's
   * `checkedVerify`); a hand-written one is refused. Anything other than a
   * matching read returns `unknown`, never `confirmed`.
   */
  verify?: (input: { args: Record<string, unknown>; result: McpCallResult; read: ConnectorReader }) => Promise<VerifyOutcome>;
  /**
   * Effectful tools: every argument path `verify` compares with what it reads
   * back (`a.b` a key, `a[]` each element, `a.*` every key of an object). A
   * call carrying any other argument is refused before the app is reached, so
   * an effect the read-back does not compare can never be reported done.
   * Required for every non-read tool; must include `idempotencyArg`.
   */
  readBack?: readonly string[];
  /**
   * Effectful tools, optional: a read the kernel runs before the write, when
   * the call's kernel-only state is `'blank'` (see `WritePrecondition`).
   */
  precondition?: WritePrecondition;
  /**
   * The one-step dry run an irreversible or money-moving write must be planned with first (see dry-run.ts). The gate
   * in McpToolSource refuses such a write without a matching plan; this declares how the plan reads the target.
   */
  dryRun?: DryRunSpec;
  /**
   * Effectful tools, optional: how this write is TESTED on an app with no test account: the app's own validate or
   * preview tool (`validate`, a read tool of this contract), or an argument the app itself defines to validate
   * without performing (`noop_arg`). An automation test then calls this instead of the write, and records the step as
   * a dry run, never as verified. Declared per tool, never inferred; whether a dry run may let an automation go live
   * depends on the tool's risk class and reversibility, not on this declaration (automation/test-mode.ts).
   */
  testRun?: ToolTestRun;
  /**
   * Effectful tools, optional (GAP 2 B1-7): find this tool's effect when the
   * response was lost, from the declared arguments of the call alone (never
   * from its response). Without it a write whose outcome is unknown stays with
   * a person. Built from `check.lookup` by the kernel (`checkedReconcile`); a
   * hand-written one is refused. Needs `reconcileReads`.
   */
  reconcile?: (input: { args: Record<string, unknown>; effectKey: string; read: ConnectorReader }) => Promise<ReconcileOutcome>;
  /**
   * The read tools `reconcile` calls. Each must be a `read` tool in this
   * contract's allowlist or one of its `reconcileOnlyReads`: a reconcile that
   * reads a tool the contract does not declare would fail every time and leave
   * every run blocked, so it cannot be declared.
   */
  reconcileReads?: readonly string[];
  /** Effectful tools: caps over a rolling window, counted from the effects already recorded. */
  limits?: ConnectorToolLimits;
  /**
   * Effectful tools, optional (R1): which arguments name an existing object
   * (`ref`), a recipient or an amount. The agent refuses (enforce) or records
   * (shadow) a call whose `ref` value the run never saw (arg-provenance.ts).
   */
  argRoles?: ArgRoles;
  /**
   * Effectful tools, optional: outbound-target paths (a `recipient`, `url` or `channel` in `argRoles`) whose target
   * is fixed by this contract (the workspace's own channel, the record's own owner), path → why. The taint rule does
   * not judge them. Each one is a reviewed exception.
   */
  taintExempt?: Readonly<Record<string, string>>;
  /**
   * Read tools: the class of what this tool returns: `owner_authored`, `customer_authored` or `third_party`
   * (decision/taint.ts). A run that read anything but owner-authored content cannot send or commit outward to a place
   * the owner never named without asking (AA-TAINT). Every read tool of a shipped contract declares one (a census
   * spec fails on a missing label and pins the `owner_authored` set to a reviewed list); a read that does not is
   * treated as `third_party` at run time.
   */
  trust?: TrustClass;
  /**
   * Effectful tools, optional: argument paths (`a`, `a.b`, `a[]`) naming where the effect lands (a repository, a
   * channel, a payee). AA-TAINT compares them with what the owner named in the run.
   */
  egressTargets?: readonly string[];
  /**
   * Effectful tools, optional (R4): whether this write may run with no person
   * present: a vendor key, a documented in-flight bound with a by-key
   * reconcile read, or manual. Absent = manual (exactly-once.ts).
   */
  exactlyOnce?: ExactlyOnce;
  /**
   * The result fields the agent's model is shown, as dotted paths (`decision/context-diet.ts`). Absent, it sees the
   * whole result. Read-back, the ledger and the UI always get the whole result.
   */
  modelFields?: readonly string[];
  /**
   * What the write does to the world (the third axis beside riskClass and reversibility). Absent on reads, money
   * tools, and any write not classified yet (S1b). Checked by `effectFieldProblems` (commit-effects.ts).
   */
  effect?: WriteEffect;
  /** §3.4 "Binding": which generic verbs of the request grammar this write serves (never per app in the grammar). */
  verbs?: readonly CommitVerb[];
  /**
   * §3.6 item 1: the content fields that make the write's canonical content (each a check field or a read-back path).
   * `attachments` (S2a): those of `fields` whose values are base64 bytes; the digest takes the sha-256 of the bytes.
   */
  freeze?: Readonly<{ fields: readonly string[]; attachments?: readonly string[] }>;
  /** §3.1 (`bounded`, `inside_reach`): argument paths that notify people (assignees, mentions); counted as recipients. */
  notifies?: readonly string[];
  /** The name of this contract's stage sibling (a tool of the same contract whose effect is 'stage'). */
  staged?: string;
}

/**
 * How a tool's effects are counted over a rolling window (bar R12). The
 * counts reach the rules as facts (`windowCountForKey`, `windowTotalWithThis`);
 * the caps themselves are the owner's numbers in the rule table. Counted from
 * what the signed audit says already happened (successes, and outcomes that
 * may have happened). Counts that cannot be read deny the call.
 */
export interface ConnectorToolLimits {
  /** Rolling window, 1 to 168 hours. */
  windowHours: number;
  /** The key a call counts against (e.g. the customer); null = one shared "no key" bucket. */
  keyOf: (args: Record<string, unknown>) => string | null;
  /** What a call adds to the window's total (e.g. paise). */
  totalOf: (args: Record<string, unknown>) => number;
}

/**
 * The numbers the business owner sets for a connector (how much, how many),
 * with defaults and bounds, and the rule table built from them. A new set of
 * numbers is a new version of the same table.
 */
export interface ConnectorOwnerLimits {
  fields: Readonly<Record<string, { label: string; unit: 'paise' | 'count'; default: number; min: number; max: number }>>;
  rules(values: Readonly<Record<string, number>>): ConnectorRuleTable;
}

/** The owner's numbers, checked against the connector's bounds; unknown or out-of-range fields throw. */
export function ownerLimitValues(limits: ConnectorOwnerLimits, input: Readonly<Record<string, unknown>> = {}): Record<string, number> {
  const values: Record<string, number> = {};
  for (const name of Object.keys(input)) {
    if (!(name in limits.fields)) throw new ConnectorContractError(`unknown limit ${name}`);
  }
  for (const [name, field] of Object.entries(limits.fields)) {
    const raw = input[name] ?? field.default;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < field.min || raw > field.max) {
      throw new ConnectorContractError(`${field.label} must be a whole number from ${field.min} to ${field.max}`);
    }
    values[name] = raw;
  }
  return values;
}

/** A decision table shipped with a connector and installed per workspace on connect. */
export interface ConnectorRuleTable {
  name: string;
  /** GoRules JDM decision graph. Its rules must match on the fact `governedBy`, not on tool names. */
  jdm: unknown;
}

/**
 * A read only the background reconciler may call. It is NOT in `tools`, so it is never offered to the agent. Every
 * call must carry each of `requiredArgs` as a non-empty string: an unfiltered call (a list of everything) is refused
 * before the app is reached.
 */
export interface ReconcileOnlyRead {
  requiredArgs: readonly string[];
}

export interface ConnectorContract {
  connectorId: string;
  /** The allowlist. Only these tools are offered, whatever the server lists. */
  tools: Readonly<Record<string, ConnectorToolContract>>;
  /** Reads for `reconcile` only, never offered to the agent (see `ReconcileOnlyRead`). */
  reconcileOnlyReads?: Readonly<Record<string, ReconcileOnlyRead>>;
  /** The default rule tables; every `governedBy` must name one of them. */
  defaultRules?: readonly ConnectorRuleTable[];
  /** The payment-event door, for a connector whose app reports payments by webhook. */
  paymentEvents?: PaymentEventDoor;
  /** The owner's numbers for this connector and the rule table they build. */
  ownerLimits?: ConnectorOwnerLimits;
  /** Where the tool names came from (KW-5): the vendor page read, the date, and whether a live tools/list confirmed them. */
  provenance?: ContractProvenance;
  /**
   * The label of a synthetic contract, in the data. Only `defineSimulatedContract` makes one;
   * `defineConnectorContract` refuses it, so a simulated app is never a real one.
   */
  simulated?: typeof SIMULATED_LABEL;
}

/** The one label a synthetic contract carries. */
export const SIMULATED_LABEL = 'simulated' as const;
/** Every synthetic connector id starts `sim-`; no registry entry may. */
export const SIMULATED_CONNECTOR_ID = /^sim-[a-z][a-z0-9-]{1,40}$/;

/** Where a contract's tool names came from. `verifiedAgainstLiveList` stays false until a recorded live tools/list matches (KW-5b). */
export interface ContractProvenance {
  verifiedAgainstLiveList: boolean;
  /** The vendor page the names were read from (https). */
  docUrl: string;
  /** The date that page was read, YYYY-MM-DD. */
  readOn: string;
}

/** The shortest reason a contract may give for a write with no own reference: a reason, not a placeholder. */
export const MIN_NO_REFERENCE_REASON = 40;

const REFERENCE_ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const ARG_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const READ_BACK_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}(\[\])?(\.[A-Za-z_][A-Za-z0-9_-]{0,63}(\[\])?)*(\.\*)?$/;

/**
 * The argument paths of a call that no `readBack` pattern covers: each
 * non-null leaf (`'pages[].parent'`, `'attachments[].content'`) whose effect
 * the read-back would not compare. Empty means the read-back covers the call.
 * A key that is not a plain name is always outside, unless a `*` covers it.
 */
export function argsOutsideReadBack(args: Record<string, unknown>, readBack: readonly string[]): string[] {
  const covered = new Set(readBack);
  const outside: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (covered.has(path) || value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, `${path}[]`);
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const at = path === '' ? key : `${path}.${key}`;
        if (path !== '' && covered.has(`${path}.*`)) continue;
        if (!ARG_KEY.test(key)) outside.push(at);
        else walk(child, at);
      }
      return;
    }
    outside.push(path);
  };
  walk(args, '');
  return [...new Set(outside)];
}

/**
 * The arguments the app is called with. A precondition's kernel-only argument
 * is removed: the app never sees it, and the read-back gate never has to list it.
 */
export function serverArgsOf(tool: ConnectorToolContract, args: Record<string, unknown>): Record<string, unknown> {
  const arg = tool.precondition?.arg;
  const kernelOnly = [DRY_RUN_ARG, ...(arg === undefined ? [] : [arg])].filter((name) => Object.hasOwn(args, name));
  if (kernelOnly.length === 0) return args;
  const server = { ...args };
  for (const name of kernelOnly) delete server[name];
  return server;
}

/** A cell the precondition counts as blank: absent, null, or text that is only whitespace. Numbers and booleans never are. */
const isBlankCell = (cell: unknown): boolean => cell === undefined || cell === null || (typeof cell === 'string' && cell.trim() === '');

export type PreconditionOutcome = { status: 'held' } | { status: 'refused'; reason: string };

/**
 * Runs a precondition's read and decides whether the write may go ahead. Every
 * failure to read or to decide is `refused`: nothing has been written yet, so
 * the write is never sent. The reason names the first non-blank cell by its
 * position in the range, never its value (cells can hold personal data).
 */
export function checkedPrecondition(pre: WritePrecondition): (input: { args: Record<string, unknown>; read: ConnectorReader }) => Promise<PreconditionOutcome> {
  const refused = (reason: string): PreconditionOutcome => ({ status: 'refused', reason });
  return async ({ args, read }) => {
    // The write must stay inside what the read covers, or a blank read says nothing about the cells it writes.
    const uncovered = pre.coverage(args);
    if (uncovered !== null) return refused(`the write would reach cells the read does not cover: ${uncovered}`);
    const readArgs = pre.readArgs(args);
    if (readArgs === null) return refused(`${pre.arg} needs the target named`);
    let parsed;
    try {
      const result = await read(pre.read, readArgs);
      if (result.isError) return refused('the target could not be read');
      parsed = pre.schema.safeParse(resultObject(result));
      // A reply that does not name the target cannot hold the check, whatever its schema accepts (KW-2 attempt 3).
      if (parsed.success && !pre.echoes(parsed.data, readArgs)) {
        return refused('the target was read, but the read does not name the target it was asked for');
      }
    } catch {
      return refused('the target could not be read');
    }
    if (!parsed.success) return refused('the target was read in a shape its schema refuses');
    const grid = valueAt(parsed.data, pre.emptyAt);
    if (grid === undefined || grid === null) return { status: 'held' };
    if (!Array.isArray(grid) || !grid.every((row) => Array.isArray(row))) return refused('the target was read in a shape that is not a cell grid');
    for (let r = 0; r < grid.length; r += 1) {
      const row = grid[r] as unknown[];
      for (let c = 0; c < row.length; c += 1) {
        if (!isBlankCell(row[c])) return refused(`the target is not blank: a value at row ${r + 1}, column ${c + 1} of the range`);
      }
    }
    return { status: 'held' };
  };
}

/** A skill sees at most 8 tools. */
export const MAX_CONTRACT_TOOLS = 8;

export class ConnectorContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorContractError';
  }
}

const RISK_ORDER: readonly RiskClass[] = ['read', 'reversible_write', 'committing_write', 'high_risk', 'escalate'];
const REVERSIBILITY_ORDER: readonly ReversibilityClass[] = ['reversible', 'compensatable', 'terminal'];

export function stricterRisk(a: RiskClass, b: RiskClass): RiskClass {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

export function stricterReversibility(a: ReversibilityClass, b: ReversibilityClass): ReversibilityClass {
  return REVERSIBILITY_ORDER.indexOf(a) >= REVERSIBILITY_ORDER.indexOf(b) ? a : b;
}

/**
 * Check a contract once, when it is defined. Throws ConnectorContractError
 * on anything that would let an unreviewed or unverifiable tool through.
 */
export function defineConnectorContract(contract: ConnectorContract): ConnectorContract {
  // A synthetic contract is never a real app, whatever its id.
  if (contract.simulated !== undefined) throw new ConnectorContractError(`${contract.connectorId}: a simulated contract is never a real app; use defineSimulatedContract`);
  const entry = getConnector(contract.connectorId);
  if (!entry) throw new ConnectorContractError(`${contract.connectorId}: not in the connector registry`);
  return checkedContract(contract, entry);
}

/**
 * A synthetic contract for the scratch world (`connectors/simulated/`). The same checks as a real contract (the one
 * kernel builds every verify), but it carries the label `simulated` in its data, its id starts `sim-`, and it has no
 * registry entry: nothing can connect it, offer it or present it as a vendor's app.
 */
export function defineSimulatedContract(contract: ConnectorContract): ConnectorContract {
  if (contract.simulated !== SIMULATED_LABEL) throw new ConnectorContractError(`${contract.connectorId}: a simulated contract must carry the label ${SIMULATED_LABEL}`);
  if (typeof contract.connectorId !== 'string' || !SIMULATED_CONNECTOR_ID.test(contract.connectorId)) {
    throw new ConnectorContractError(`${String(contract.connectorId)}: a simulated connector id starts sim-`);
  }
  if (getConnector(contract.connectorId)) throw new ConnectorContractError(`${contract.connectorId}: a simulated contract cannot share an id with a registry entry`);
  if (contract.provenance !== undefined) throw new ConnectorContractError(`${contract.connectorId}: a simulated contract has no vendor provenance`);
  if (contract.paymentEvents !== undefined) throw new ConnectorContractError(`${contract.connectorId}: a simulated contract has no payment-event door`);
  const entry: Pick<ConnectorEntry, 'disabledTools' | 'events'> = { disabledTools: [], events: 'none' };
  return checkedContract(contract, entry);
}

function checkedContract(contract: ConnectorContract, entry: Pick<ConnectorEntry, 'disabledTools' | 'events'>): ConnectorContract {
  const names = Object.keys(contract.tools);
  if (names.length === 0) throw new ConnectorContractError(`${contract.connectorId}: a contract must allow at least one tool`);
  if (names.length > MAX_CONTRACT_TOOLS) {
    throw new ConnectorContractError(`${contract.connectorId}: ${names.length} tools; at most ${MAX_CONTRACT_TOOLS}`);
  }
  // A catch-all takes an arbitrary request, so no read-back can check it. No contract may name one, as an offered tool
  // or as a reconcile-only read: it stays excluded, never gated as a destructive write.
  const catchAlls = Object.hasOwn(CATCH_ALL_TOOLS, contract.connectorId) ? CATCH_ALL_TOOLS[contract.connectorId] : [];
  for (const name of [...names, ...Object.keys(contract.reconcileOnlyReads ?? {})]) {
    if (catchAlls.includes(name)) throw new ConnectorContractError(`${contract.connectorId}.${name}: a catch-all tool is excluded; no contract may name it (KW-5)`);
  }
  if (contract.provenance !== undefined) {
    const p = contract.provenance;
    if (typeof p.verifiedAgainstLiveList !== 'boolean') throw new ConnectorContractError(`${contract.connectorId}: provenance.verifiedAgainstLiveList must be a boolean`);
    if (typeof p.docUrl !== 'string' || !/^https:\/\/\S+$/.test(p.docUrl)) throw new ConnectorContractError(`${contract.connectorId}: provenance.docUrl must be an https URL`);
    if (typeof p.readOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.readOn)) throw new ConnectorContractError(`${contract.connectorId}: provenance.readOn must be a YYYY-MM-DD date`);
  }
  const reconcileOnly = contract.reconcileOnlyReads ?? {};
  for (const [name, spec] of Object.entries(reconcileOnly)) {
    if (Object.prototype.hasOwnProperty.call(contract.tools, name)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: a reconcile-only read cannot also be offered to the agent`);
    }
    if (entry.disabledTools?.includes(name)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: the vendor's hosted server does not offer this tool`);
    }
    if (!Array.isArray(spec?.requiredArgs) || spec.requiredArgs.length === 0
      || spec.requiredArgs.some((a) => typeof a !== 'string' || a.trim() === '')) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: a reconcile-only read needs the filter arguments every call must carry`);
    }
  }
  const shippedTables = new Set((contract.defaultRules ?? []).map((t) => t.name));
  if (shippedTables.size !== (contract.defaultRules ?? []).length) {
    throw new ConnectorContractError(`${contract.connectorId}: two default rule tables share a name`);
  }
  const built: Record<string, ConnectorToolContract> = {};
  for (const name of names) {
    const given = contract.tools[name];
    built[name] = given;
    if (entry.disabledTools?.includes(name)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: the vendor's hosted server does not offer this tool`);
    }
    if (!RISK_ORDER.includes(given.riskClass) || !REVERSIBILITY_ORDER.includes(given.reversibility)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: unknown risk or reversibility class`);
    }
    // The effect, verbs, freeze, notifies and staged fields agree with each other and with the tool (X10, X11).
    const [effectProblem] = effectFieldProblems(contract.connectorId, name, given, contract.tools);
    if (effectProblem !== undefined) throw new ConnectorContractError(effectProblem);
    // The model's view of a result, validated as dotted paths.
    if (given.modelFields !== undefined) {
      const invalid = validateModelFields(given.modelFields);
      if (invalid) throw new ConnectorContractError(`${contract.connectorId}.${name}: ${invalid}`);
    }
    if (given.trust !== undefined && !TRUST_CLASSES.includes(given.trust)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: unknown trust class ${String(given.trust)}`);
    }
    if (given.trust !== undefined && given.riskClass !== 'read') {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: only a read tool declares a trust class`);
    }
    if (given.egressTargets !== undefined) {
      if (given.riskClass === 'read') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect declares egressTargets`);
      }
      try {
        validateArgRoles(`${contract.connectorId}.${name}`, Object.fromEntries(given.egressTargets.map((path) => [path, 'free'])));
      } catch (error) {
        throw new ConnectorContractError((error as Error).message);
      }
    }
    if (given.riskClass === 'read') {
      if (given.idempotencyArg !== undefined || given.noIdempotencyArg !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect has an own reference`);
      }
      if (given.reconcile !== undefined || given.reconcileReads !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect can declare reconcile`);
      }
      if (given.dryRun !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect can declare a dry run`);
      }
      if (given.testRun !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect can declare a test run`);
      }
      if (given.readBack !== undefined || given.check !== undefined || given.verify !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect has a readBack, a check or a verify`);
      }
      if (given.argRoles !== undefined || given.taintExempt !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect has argRoles or taintExempt (reads are exempt)`);
      }
      if (given.exactlyOnce !== undefined) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: only a tool with an effect declares exactlyOnce`);
      }
      continue;
    }
    if (given.argRoles !== undefined) {
      try {
        validateArgRoles(`${contract.connectorId}.${name}`, given.argRoles);
      } catch (error) {
        throw new ConnectorContractError((error as Error).message);
      }
    }
    if (given.taintExempt !== undefined) validateTaintExempt(`${contract.connectorId}.${name}`, given.argRoles, given.taintExempt, (m) => new ConnectorContractError(m));
    // The one kernel: verify and reconcile are built from the declared check, never hand-written.
    refuseHandWritten(contract, name, given);
    const tool = given;
    // Lane K's check is the one way to declare a read-back. Lane I's `readBackSpec` (its Wave 0 `ReadBackContract`) is
    // refused by name, so it can never build a second verify.
    if (Object.hasOwn(tool, 'readBackSpec')) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: readBackSpec is gone; declare the read-back as check (the one kernel)`);
    }
    if (tool.check === undefined) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: a tool with an effect needs verify (read-back): declare its check`);
    }
    if (tool.check?.lookup !== undefined || tool.reconcileReads !== undefined) {
      if (tool.check?.lookup === undefined || !Array.isArray(tool.reconcileReads) || tool.reconcileReads.length === 0) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: reconcile needs both the function and the read tools it calls (reconcileReads)`);
      }
      for (const readTool of tool.reconcileReads) {
        if (contract.tools[readTool]?.riskClass !== 'read' && !Object.prototype.hasOwnProperty.call(reconcileOnly, readTool)) {
          throw new ConnectorContractError(
            `${contract.connectorId}.${name}: reconcile reads ${readTool}, which is neither a read tool nor a reconcile-only read in this contract`,
          );
        }
      }
    }
    if (!tool.governedBy || !/^[a-z][a-z0-9_]{2,62}$/.test(tool.governedBy)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: a tool with an effect needs governedBy (its rule table)`);
    }
    const lim = tool.limits;
    if (lim) {
      if (!Number.isInteger(lim.windowHours) || lim.windowHours < 1 || lim.windowHours > 168) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: limits need a window of 1 to 168 hours`);
      }
      if (typeof lim.keyOf !== 'function' || typeof lim.totalOf !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: limits need their counting functions`);
      }
    }
    if (!shippedTables.has(tool.governedBy)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: its rule table ${tool.governedBy} is not shipped in defaultRules`);
    }
    // The caller's own reference for the effect: the argument that carries it, or the reviewed reason there is none.
    if (tool.idempotencyArg !== undefined && tool.noIdempotencyArg !== undefined) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: declares both idempotencyArg and noIdempotencyArg`);
    }
    if (tool.idempotencyArg === undefined && tool.noIdempotencyArg === undefined) {
      throw new ConnectorContractError(
        `${contract.connectorId}.${name}: a tool with an effect needs its own reference: idempotencyArg, or noIdempotencyArg with the reason it has none`,
      );
    }
    if (tool.idempotencyArg !== undefined && (typeof tool.idempotencyArg !== 'string' || !REFERENCE_ARG_NAME.test(tool.idempotencyArg))) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: idempotencyArg must name one argument`);
    }
    if (tool.noIdempotencyArg !== undefined && (typeof tool.noIdempotencyArg !== 'string' || tool.noIdempotencyArg.trim().length < MIN_NO_REFERENCE_REASON)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: noIdempotencyArg needs a reason of at least ${MIN_NO_REFERENCE_REASON} characters`);
    }
    // What the read-back compares: every argument a call may carry.
    if (!Array.isArray(tool.readBack) || tool.readBack.length === 0) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: a tool with an effect needs readBack (the arguments its read-back compares)`);
    }
    for (const pattern of tool.readBack) {
      if (typeof pattern !== 'string' || !READ_BACK_PATTERN.test(pattern)) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: readBack ${String(pattern)} is not an argument path`);
      }
    }
    if (new Set(tool.readBack).size !== tool.readBack.length) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: readBack names an argument twice`);
    }
    if (tool.idempotencyArg !== undefined && !tool.readBack.includes(tool.idempotencyArg)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: readBack must compare its idempotencyArg ${tool.idempotencyArg}`);
    }
    if (tool.precondition !== undefined) {
      const pre = tool.precondition;
      if (!Object.hasOwn(contract.tools, pre.read) || contract.tools[pre.read]?.riskClass !== 'read') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: its precondition reads ${String(pre.read)}, which is not a read tool of this contract`);
      }
      if (typeof pre.arg !== 'string' || !ARG_KEY.test(pre.arg) || tool.readBack.includes(pre.arg)) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: precondition arg ${String(pre.arg)} must be a plain argument name that readBack does not list`);
      }
      if (typeof pre.readArgs !== 'function' || typeof pre.emptyAt !== 'string' || pre.emptyAt.trim() === '' || typeof pre.schema?.safeParse !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a precondition needs readArgs, a zod schema and the grid it reads (emptyAt)`);
      }
      if (typeof pre.coverage !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a precondition needs a coverage function (what the write touches, checked before the read)`);
      }
      if (typeof pre.echoes !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a precondition needs an echoes check (the read must name the target it was asked for)`);
      }
    }
    const declaredDryRun = tool.dryRun;
    if (declaredDryRun !== undefined && isNoTargetRead(declaredDryRun)) {
      // A dry run that reads nothing names why, predicts from the arguments, and carries no read.
      const dr = declaredDryRun as unknown as Record<string, unknown>;
      if (typeof dr.reason !== 'string' || dr.reason.trim() === '') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a dry run that reads nothing must say why no read can see the target (reason)`);
      }
      if (typeof dr.predict !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a dry run that reads nothing needs predict`);
      }
      const stray = ['read', 'readArgs', 'schema', 'absentWhen', 'referencesContent'].filter((key) => dr[key] !== undefined);
      if (stray.length > 0) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a dry run that reads nothing has no ${stray.join(', ')}`);
      }
    } else if (declaredDryRun !== undefined) {
      // Cast, not narrowed: apps/backend-api compiles this file under strict:false, where the else of `&&` does not narrow.
      const dr = declaredDryRun as TargetReadDryRunSpec;
      const kind: unknown = dr.kind;
      if (kind !== undefined && kind !== 'targetRead') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: unknown dry run kind ${String(kind)}`);
      }
      if (!Object.hasOwn(contract.tools, dr.read) || contract.tools[dr.read]?.riskClass !== 'read') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: its dry run reads ${String(dr.read)}, which is not a read tool of this contract`);
      }
      if (typeof dr.readArgs !== 'function' || typeof dr.predict !== 'function' || typeof dr.schema?.safeParse !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a dry run needs readArgs, predict and a zod schema for the read`);
      }
      if (dr.absentWhen !== undefined && typeof dr.absentWhen !== 'function') {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a dry run's absentWhen must be a function`);
      }
      // A read that returns the content the write lands says so, with why.
      const refs: unknown = dr.referencesContent;
      if (refs !== undefined && (typeof refs !== 'string' || refs.trim() === '')) {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: a dry run's referencesContent must say why the read returns the content that lands`);
      }
    }
    if (tool.testRun !== undefined) {
      const tr = tool.testRun;
      if (tr.kind === 'validate') {
        if (!Object.hasOwn(contract.tools, tr.tool) || contract.tools[tr.tool]?.riskClass !== 'read') {
          throw new ConnectorContractError(`${contract.connectorId}.${name}: its test run calls ${String(tr.tool)}, which is not a read tool of this contract`);
        }
        if (typeof tr.args !== 'function') {
          throw new ConnectorContractError(`${contract.connectorId}.${name}: a validate test run needs an args function`);
        }
      } else if (tr.kind === 'noop_arg') {
        if (typeof tr.arg !== 'string' || !ARG_KEY.test(tr.arg) || tool.readBack.includes(tr.arg) || tr.arg === DRY_RUN_ARG) {
          throw new ConnectorContractError(`${contract.connectorId}.${name}: its test-run argument ${String(tr.arg)} must be a plain argument name that readBack does not list`);
        }
        if (!['string', 'number', 'boolean'].includes(typeof tr.value)) {
          throw new ConnectorContractError(`${contract.connectorId}.${name}: its test-run argument needs a string, number or boolean value`);
        }
      } else {
        throw new ConnectorContractError(`${contract.connectorId}.${name}: unknown test run kind ${String((tr as { kind?: unknown }).kind)}`);
      }
    }
    // The write's exactly-once class (vendor key, in-flight bound with a by-key read, or manual).
    try {
      validateExactlyOnce(`${contract.connectorId}.${name}`, tool);
    } catch (error) {
      throw new ConnectorContractError((error as Error).message);
    }
    const kernel = withKernel(contract, name, tool);
    if (kernel.check!.lookup && !(kernel.reconcileReads ?? []).includes(kernel.check!.lookup.tool)) {
      throw new ConnectorContractError(`${contract.connectorId}.${name}: its lookup reads ${kernel.check!.lookup.tool}, which is not in reconcileReads`);
    }
    built[name] = kernel;
  }
  const frozenTools = Object.freeze(Object.fromEntries(names.map((name) => {
    const t = built[name];
    // The checked lists (reconcile reads, read-back paths, the model's fields) cannot be changed afterwards.
    return [name, Object.freeze({
      ...t,
      ...(t.reconcileReads ? { reconcileReads: Object.freeze([...t.reconcileReads]) } : {}),
      ...(t.readBack ? { readBack: Object.freeze([...t.readBack]) } : {}),
      ...(t.exactlyOnce ? { exactlyOnce: Object.freeze({ ...t.exactlyOnce }) } : {}),
      ...(t.modelFields ? { modelFields: Object.freeze([...t.modelFields]) } : {}),
    })];
  })));
  if (contract.ownerLimits) {
    const built = contract.ownerLimits.rules(ownerLimitValues(contract.ownerLimits));
    if (!shippedTables.has(built.name)) {
      throw new ConnectorContractError(`${contract.connectorId}: the owner's limits build ${built.name}, which is not a shipped rule table`);
    }
  }
  if (contract.paymentEvents && entry.events !== 'webhook') {
    throw new ConnectorContractError(`${contract.connectorId}: a payment-event door needs a connector that reports events by webhook`);
  }
  return Object.freeze({
    connectorId: contract.connectorId,
    tools: frozenTools,
    defaultRules: Object.freeze((contract.defaultRules ?? []).map((t) => Object.freeze({ ...t }))),
    ...(contract.reconcileOnlyReads
      ? {
          reconcileOnlyReads: Object.freeze(Object.fromEntries(Object.entries(contract.reconcileOnlyReads).map(([n, r]) =>
            [n, Object.freeze({ requiredArgs: Object.freeze([...r.requiredArgs]) })]))),
        }
      : {}),
    ...(contract.paymentEvents ? { paymentEvents: Object.freeze({ ...contract.paymentEvents }) } : {}),
    ...(contract.ownerLimits ? { ownerLimits: Object.freeze({ ...contract.ownerLimits }) } : {}),
    ...(contract.provenance ? { provenance: Object.freeze({ ...contract.provenance }) } : {}),
    ...(contract.simulated !== undefined ? { simulated: contract.simulated } : {}),
  });
}

/**
 * The only reader a background reconcile may be given (GAP 2 B1-7). It calls
 * the app through `call` only for the read tools `toolName`'s reconcile
 * declares, and refuses a reconcile-only read that lacks any of its filter
 * arguments, before the app is reached. Throws at once if the tool has no
 * reconcile.
 */
export function reconcileReader(
  contract: ConnectorContract,
  toolName: string,
  call: (readTool: string, args: Record<string, unknown>) => Promise<McpCallResult>,
): ConnectorReader {
  const tool = contract.tools[toolName];
  if (!tool || typeof tool.reconcile !== 'function' || !tool.reconcileReads) {
    throw new ConnectorContractError(`${contract.connectorId}.${toolName}: has no reconcile`);
  }
  const declared = new Set(tool.reconcileReads);
  return async (readTool, args) => {
    if (!declared.has(readTool)) {
      throw new ConnectorContractError(`${contract.connectorId}.${toolName}: its reconcile does not declare ${readTool}`);
    }
    const only = contract.reconcileOnlyReads?.[readTool];
    if (only) {
      for (const arg of only.requiredArgs) {
        const value = args[arg];
        if (typeof value !== 'string' || value.trim() === '') {
          throw new ConnectorContractError(`${contract.connectorId}.${readTool}: refused without its ${arg} filter`);
        }
      }
    }
    return call(readTool, args);
  };
}

/** The part of a decision-table store installing defaults needs. */
export interface RuleTableWriter {
  getActive(workspaceId: string, name: string): Promise<unknown | null>;
  upsert(input: { workspaceId: string; name: string; jdm: unknown; version: number }): Promise<unknown>;
}

/**
 * Install a connector's default rule tables in a workspace, on connect.
 * A table the workspace already has is left exactly as it is: the owner may
 * have tightened it, and a reconnect must never loosen it back.
 * Returns the names that were installed.
 */
export async function installConnectorDefaultRules(store: RuleTableWriter, workspaceId: string, contract: ConnectorContract): Promise<string[]> {
  if (!workspaceId) throw new ConnectorContractError('installing rules needs a workspace');
  const installed: string[] = [];
  for (const table of contract.defaultRules ?? []) {
    if ((await store.getActive(workspaceId, table.name)) !== null) continue;
    await store.upsert({ workspaceId, name: table.name, jdm: table.jdm, version: 1 });
    installed.push(table.name);
  }
  return installed;
}

/**
 * The parsed JSON object an app returned, from `structured` or the text.
 * Null when there is none: callers treat that as "cannot confirm".
 */
export function resultObject(result: McpCallResult): Record<string, unknown> | null {
  const asObject = (value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  const structured = asObject(result.structured);
  if (structured) return structured;
  try {
    return asObject(JSON.parse(result.text));
  } catch {
    return null;
  }
}

/** The stable prefix the agent and the ledger recognise for a write whose effect could not be confirmed. */
export const OUTCOME_UNKNOWN_PREFIX = 'OUTCOME_UNKNOWN:';

// --------------------------------------------------------------------------- The verification kernel. A contract only
// DECLARES what a write's read-back must show (`ReadBackCheck`); this is the one place that compares. Verify and
// recovery both use `compareRecord`, so a recovery can never accept what the read-back would not.
//
// Strict by structure: every check is declared or the contract cannot be defined. The read is parsed with its declared
// zod schema before anything is compared; nothing (absent, null, '', [], false) ever stands for another value; the
// read must name the record it was asked for; and an unverifiable field in the call means unknown, whatever its value.

type RawType = 'string' | 'number' | 'boolean';
type Norm = string | number | boolean;

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:(Z)|([+-])(\d{2}):(\d{2}))$/;

/** The `instant` normaliser: the UTC epoch milliseconds of an offset date-time, as digits; null for anything else. */
function instantOf(text: string): string | null {
  const m = INSTANT.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const s = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Number(m[7].padEnd(3, '0'));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  // Date.UTC reads a year below 100 as 19xx: no such year is a date-time a vendor returns.
  if (y < 1000 || mo < 1 || mo > 12 || d < 1 || d > days[mo - 1] || h > 23 || mi > 59 || s > 59) return null;
  let offset = 0;
  if (m[8] !== 'Z') {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 14 || om > 59) return null;
    offset = (m[9] === '-' ? -1 : 1) * (oh * 60 + om) * 60_000;
  }
  return String(Date.UTC(y, mo - 1, d, h, mi, s, ms) - offset);
}

/** At most this many significant digits survive a double round trip, and two distinct such decimals never collapse. */
const EXACT_DIGITS = 15;

/** Whether a JS number's value is certain (see the `number` normaliser). */
function exactNumber(v: number): boolean {
  if (!Number.isFinite(v)) return false;
  const text = String(Math.abs(v));
  if (!/^\d+(\.\d+)?$/.test(text)) return false; // exponent form
  if (Number.isInteger(v)) return Number.isSafeInteger(v);
  return text.replace('.', '').replace(/^0+/, '').replace(/0+$/, '').length <= EXACT_DIGITS;
}

/** The closed list of normalisers a field may name. Null = not a valid value: never matches. */
export const NORMALISERS = Object.freeze({
  exact: { accepts: ['string'], fn: (v: unknown): Norm | null => v as string },
  trim: { accepts: ['string'], fn: (v: unknown): Norm | null => (v as string).trim() },
  'lower-trim': { accepts: ['string'], fn: (v: unknown): Norm | null => (v as string).trim().toLowerCase() },
  /** `"Asha <Asha@Example.com>"` → `asha@example.com`; anything without one bare address is null. */
  email: {
    accepts: ['string'],
    fn: (v: unknown): Norm | null => {
      const inBrackets = /<([^<>]+)>\s*$/.exec(v as string);
      const bare = (inBrackets ? inBrackets[1] : (v as string)).trim().toLowerCase();
      return /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(bare) ? bare : null;
    },
  },
  /** E.164: separators dropped; `+` or `00` and 8 to 15 digits → `+digits`; anything else (bare digits too) null. */
  e164: {
    accepts: ['string'],
    fn: (v: unknown): Norm | null => {
      const m = /^(?:\+|00)(\d{8,15})$/.exec((v as string).replace(/[\s\-.()]/g, ''));
      return m ? `+${m[1]}` : null;
    },
  },
  /** LF line endings, no trailing spaces, no outer blank lines. */
  'body-text': {
    accepts: ['string'],
    fn: (v: unknown): Norm | null => (v as string).replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim(),
  },
  /** Runs of whitespace as one space, no outer spaces. */
  spaced: { accepts: ['string'], fn: (v: unknown): Norm | null => (v as string).replace(/\s+/g, ' ').trim() },
  /** The one `<content>…</content>` region of a Notion page's text, spaced; null unless exactly one of each tag. */
  'notion-content': {
    accepts: ['string'],
    fn: (v: unknown): Norm | null => {
      const text = v as string;
      const count = (tag: string) => text.split(tag).length - 1;
      if (count('<content>') !== 1 || count('</content>') !== 1) return null;
      const start = text.indexOf('<content>') + '<content>'.length;
      const end = text.indexOf('</content>');
      return end < start ? null : text.slice(start, end).replace(/\s+/g, ' ').trim();
    },
  },
  /** A numeric id as a number (a positive safe integer), as its digits. */
  'id-number': { accepts: ['number'], fn: (v: unknown): Norm | null => (Number.isSafeInteger(v) && (v as number) > 0 ? String(v) : null) },
  /** A numeric id as text: digits only, nothing else. */
  'id-digits': { accepts: ['string'], fn: (v: unknown): Norm | null => (/^\d+$/.test(v as string) ? (v as string) : null) },
  /**
   * An ISO 8601 date-time WITH an explicit offset (`Z` or `±hh:mm`) → its UTC
   * epoch milliseconds, as digits (KW-2: Google may return `15:00+05:30` as
   * `09:30Z`). Parsed field by field, never through `new Date(str)`; no
   * offset, a date alone, or an impossible date (`2026-02-30`, `24:00`) is null.
   */
  instant: { accepts: ['string'], fn: (v: unknown): Norm | null => instantOf(v as string) },
  /**
   * A number only in the exact range (AT-0b, lane I's G25/G26/G37 on this kernel): finite, written without an
   * exponent, a safe integer or at most 15 significant digits. Outside it two different values may already be
   * one double (2^53 and 2^53 + 1, or a wire `10000000000000001` parsed as 1e16), so it never matches.
   */
  number: { accepts: ['number'], fn: (v: unknown): Norm | null => (exactNumber(v as number) ? (v as number) : null) },
  boolean: { accepts: ['boolean'], fn: (v: unknown): Norm | null => v as boolean },
} satisfies Record<string, { accepts: readonly RawType[]; fn: (v: unknown) => Norm | null }>);

export type NormaliserName = keyof typeof NORMALISERS;

/**
 * The closed allow-list of fields a check may leave uncompared when the call does not set them: values the VENDOR
 * generates. Each kind names the normalisers it may use and the shape of the vendor's key, so a recipient list
 * (`set`), a cell map or any text normaliser (`trim`, `spaced`, `body-text`, `email`…) can never be declared
 * skippable.
 */
export const SKIPPABLE = Object.freeze({
  'vendor-id': Object.freeze({ normalisers: Object.freeze(['id-digits', 'id-number', 'exact'] as const), key: /(^id|Id|_id|ID)$/ }),
  timestamp: Object.freeze({ normalisers: Object.freeze(['exact', 'number'] as const), key: /(_at|At|_time|Time|timestamp|Timestamp)$/ }),
  etag: Object.freeze({ normalisers: Object.freeze(['exact'] as const), key: /^(etag|eTag|ETag|version)$/ }),
});
export type SkipKind = keyof typeof SKIPPABLE;
/** The most skipped fields one check may declare: the allow-list stays short. */
export const MAX_SKIPPED_FIELDS = 3;

/** One field a write sets, and how its read-back is judged. */
export interface MaterialField {
  /** The label used in reasons. */
  name: string;
  /** The argument path (a `readBack` pattern): `subject`, `pages[].content`, `records[].fields.*`. */
  arg: string;
  /** Where the ONE record read back holds it; `$.` reads from the whole read response (monday's `board.id`). */
  read?: string;
  /**
   * A normaliser; `set` = a list compared as an exact set of `each`; `map` = a
   * cell map (Airtable fields); `grid` = rows of cells (Sheets values), compared
   * row by row and cell by cell, typed exact, with the same shape.
   */
  as?: NormaliserName | 'set' | 'map' | 'grid';
  each?: NormaliserName;
  /**
   * The read side's normaliser when the app returns a derived representation
   * (Notion's body inside its page text); both sides must still produce the
   * same type. Default: `as`.
   */
  readAs?: NormaliserName;
  /**
   * The argument not in the call: `unknown` (default) cannot confirm; `absent` means the read must hold nothing there
   * either; `skip` compares nothing, and only for a vendor-generated field of a kind in `SKIPPABLE` (never recipients
   * or content). An absent ask is never an empty value.
   */
  askedAbsent?: 'unknown' | 'absent' | 'skip';
  /** Why a field not asked for may go uncompared. At least 20 characters; only with `askedAbsent: 'skip'`. */
  skipReason?: string;
  /** What the vendor generates there when nobody asks: a kind of `SKIPPABLE`. Required with `askedAbsent: 'skip'`, and only then. */
  skipKind?: SkipKind;
  /** The vendor cannot return it: why. Present in the call with ANY value (even '', false, '{}'), the write can never be confirmed. */
  unverifiable?: string;
  /** Not returned, but the read is scoped by it (passed in the read's arguments): why that proves it. */
  boundInRead?: string;
}

/** What a write's read-back must show, declared. The kernel does the rest. */
export interface ReadBackCheck {
  /** Where the write result holds the created id(s): `list` (array) of `{ <id> }` when `items` is set, else `id`. */
  created: {
    id: string;
    pattern: RegExp;
    list?: string;
    items?: string;
    /**
     * The key the app MAY wrap its record in (`{ method, issue: {…} }`). Holding an object there: that object is the
     * record; holding anything else there: no record; no such key: the answer is the record. Applies to the write's
     * result here and, as `read.envelope`, to the read response before its schema parses it.
     */
    envelope?: string;
    /**
     * How two ids are the same (GitHub's links are case-insensitive in owner and repository). A normaliser over text,
     * applied to the created id and to the id the record names; null on either side never matches. Default: exact.
     */
    idAs?: NormaliserName;
  };
  /**
   * The ONE read: `per-record` one call per id, the record at the response root;
   * `one-list` one call for every id, the records in `list`. Both REQUIRED:
   * `schema` (zod) parses the whole read response before anything is
   * compared, and must declare every material path at its normaliser's type,
   * never nullable, optional only for an `absent` or `skip` field, and with no
   * node whose parse can change a value (coerce, transform, trim…); `idPath` is where a
   * record names itself, and it must equal the created id.
   */
  read: {
    tool: string;
    args: (ids: string[], args: Record<string, unknown>) => Record<string, unknown>;
    mode: 'per-record' | 'one-list';
    list?: string;
    idPath: string;
    schema: ZodType;
    /** See `created.envelope`. */
    envelope?: string;
  };
  fields: readonly MaterialField[];
  /**
   * Record paths, declared as text in `read.schema`, whose values the proof names. Never compared and never a reason
   * to confirm; a value that is not a short plain token is named `not reported`.
   */
  proofNames?: readonly string[];
  /** Read-back only (not recovery): values a record must hold (e.g. status `created`), typed exact. */
  expect?: readonly { path: string; oneOf: readonly Norm[] }[];
  /**
   * Recovery of a lost response: one call to `tool`, parsed with `schema`
   * (required); the records in `list`; ours = those whose field `key` equals
   * the asked one. `nextSteps` = record paths passed on to later steps (scalars only).
   */
  lookup?: {
    tool: string;
    args: (args: Record<string, unknown>) => Record<string, unknown>;
    list: string;
    key: string;
    nextSteps: readonly string[];
    schema: ZodType;
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The value at a dotted path (own keys only); undefined when any step is missing or not an object. */
function valueAt(root: unknown, path: string): unknown {
  if (path === '') return root;
  let at: unknown = root;
  for (const key of path.split('.')) {
    if (!isObj(at) || !Object.hasOwn(at, key)) return undefined;
    at = at[key];
  }
  return at;
}

type Judged = { kind: 'skip' } | { kind: 'absent' } | { kind: 'bad'; why: string } | { kind: 'value'; value: Norm | readonly string[] | Record<string, unknown> | readonly unknown[][] };

/** A grid cell: text, a finite number or a boolean. Null, a list or an object is never a cell. */
const gridCell = (v: unknown): boolean => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

/** Two grids, typed exact: the same number of rows, each the same length, each cell the same type and value. */
function sameGrid(a: readonly unknown[][], b: readonly unknown[][]): boolean {
  return a.length === b.length && a.every((row, r) => row.length === b[r].length && row.every((cell, c) => typeof cell === typeof b[r][c] && cell === b[r][c]));
}

/** A map cell a write may ask for: text, a finite number, a boolean, or a list of distinct texts. Nothing else. */
const comparableCell = (v: unknown): boolean =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
  || (Array.isArray(v) && v.every((x) => typeof x === 'string') && new Set(v).size === v.length);

/**
 * One side of one field, judged strictly: a value of a type its normaliser
 * does not accept (an array for a scalar, a string for a number) is bad, never
 * coerced. Absent or null on the read side is always bad; absent on the asked
 * side is `skip` only where the field declares it, and never an empty value.
 */
function judge(field: MaterialField, raw: unknown, side: 'asked' | 'read'): Judged {
  if (field.as === undefined) return { kind: 'bad', why: `${field.name} has no normaliser` };
  if (raw === undefined) {
    if (side === 'asked' && field.askedAbsent === 'skip') return { kind: 'skip' };
    if (side === 'asked' && field.askedAbsent === 'absent') return { kind: 'absent' };
    return { kind: 'bad', why: `${field.name} missing` };
  }
  if (raw === null) return { kind: 'bad', why: `${field.name} is null` };
  if (field.as === 'grid') {
    if (!Array.isArray(raw)) return { kind: 'bad', why: `${field.name} is not a list of rows` };
    for (const [r, row] of raw.entries()) {
      if (!Array.isArray(row)) return { kind: 'bad', why: `${field.name} row ${r + 1} is not a list of cells` };
      if (!row.every(gridCell)) return { kind: 'bad', why: `${field.name} row ${r + 1} holds a cell that is not text, a finite number or a boolean` };
    }
    return { kind: 'value', value: raw as unknown[][] };
  }
  if (field.as === 'map') {
    if (!isObj(raw)) return { kind: 'bad', why: `${field.name} is not a map` };
    if (side === 'asked') {
      for (const [k, v] of Object.entries(raw)) {
        if (!comparableCell(v)) return { kind: 'bad', why: `${field.name}.${k} has a value the read-back cannot compare` };
      }
    }
    return { kind: 'value', value: raw };
  }
  if (field.as === 'set') {
    const n = NORMALISERS[field.each!];
    if (!Array.isArray(raw)) return { kind: 'bad', why: `${field.name} is not a list` };
    const out: string[] = [];
    for (const item of raw) {
      if (!(n.accepts as readonly string[]).includes(typeof item)) return { kind: 'bad', why: `${field.name} holds a ${item === null ? 'null' : typeof item}` };
      const v = n.fn(item);
      if (typeof v !== 'string') return { kind: 'bad', why: `${field.name} holds an invalid value` };
      out.push(v);
    }
    if (new Set(out).size !== out.length) return { kind: 'bad', why: `${field.name} repeats a value` };
    return { kind: 'value', value: out.sort() };
  }
  const n = NORMALISERS[side === 'read' && field.readAs !== undefined ? field.readAs : field.as];
  if (!(n.accepts as readonly string[]).includes(typeof raw)) return { kind: 'bad', why: `${field.name} is a ${Array.isArray(raw) ? 'list' : typeof raw}` };
  const v = n.fn(raw);
  return v === null ? { kind: 'bad', why: `${field.name} is not a valid value` } : { kind: 'value', value: v };
}

/** Typed exact equality, after normalising. Maps: every asked cell, typed exact (lists as exact sets). */
function sameValue(field: MaterialField, asked: Judged & { kind: 'value' }, read: Judged & { kind: 'value' }): boolean {
  const a = asked.value;
  const b = read.value;
  if (field.as === 'set') {
    const x = a as readonly string[];
    const y = b as readonly string[];
    return Array.isArray(y) && x.length === y.length && x.every((v, i) => typeof y[i] === 'string' && v === y[i]);
  }
  if (field.as === 'map') return mapDifference(a as Record<string, unknown>, b as Record<string, unknown>) === null;
  if (field.as === 'grid') return sameGrid(a as readonly unknown[][], b as readonly unknown[][]);
  return typeof a === typeof b && a === b;
}

/** The first cell where the read map and the asked map differ (an asked cell held otherwise, or a cell not asked), or null. */
function mapDifference(asked: Record<string, unknown>, held: Record<string, unknown>): string | null {
  for (const [k, w] of Object.entries(asked)) {
    const r = Object.hasOwn(held, k) ? held[k] : undefined;
    if (!sameCell(w, r)) return k;
  }
  // The read holds exactly the asked cells: one more is a read of something else.
  for (const k of Object.keys(held)) if (!Object.hasOwn(asked, k)) return k;
  return null;
}

/**
 * One cell, typed exact: the same JS type and the same value; a list of text
 * is the same texts, each once, in any order. `false`, `''`, `0`, `[]`, null
 * and absent are six different values; none stands for another.
 */
function sameCell(w: unknown, r: unknown): boolean {
  if (Array.isArray(w)) {
    return Array.isArray(r) && r.length === w.length && r.every((x) => typeof x === 'string')
      && new Set(r).size === r.length && w.every((x) => r.includes(x));
  }
  return typeof r === typeof w && r === w;
}

/**
 * A field the call did not set reads back as nothing: missing, or exactly the
 * typed empty of the field (`[]` for a set, `{}` for a map, `''` for a text
 * normaliser; a number or boolean has no empty). `null` is not nothing: the
 * schema never declares it, and nothing stands for another value.
 */
function holdsNothing(field: MaterialField, raw: unknown): boolean {
  if (raw === undefined) return true;
  if (field.as === 'set') return Array.isArray(raw) && raw.length === 0;
  if (field.as === 'map') return isObj(raw) && Object.keys(raw).length === 0;
  if (field.as === 'grid') return Array.isArray(raw) && raw.length === 0;
  const n = NORMALISERS[(field.readAs ?? field.as)!];
  return raw === '' && (n.accepts as readonly string[]).includes('string');
}

type Asked = Map<MaterialField, Judged & { kind: 'value' | 'absent' }>;
interface Prepared { call: Asked; items: Asked[] | null }

/** Whether a field belongs to each asked item (`pages[].content`) or to the call, and its path there. */
function fieldScope(check: ReadBackCheck, field: MaterialField): { scope: 'call' | 'item'; path: string } {
  const path = field.as === 'map' ? field.arg.slice(0, -2) : field.arg;
  const prefix = check.created.items ? `${check.created.items}[].` : null;
  return prefix && path.startsWith(prefix) ? { scope: 'item', path: path.slice(prefix.length) } : { scope: 'call', path };
}

/** Every material field of the call, judged before anything is read; a reason string when the write cannot be confirmed. */
function prepareAsked(check: ReadBackCheck, args: Record<string, unknown>): Prepared | string {
  let items: Record<string, unknown>[] | null = null;
  if (check.created.items) {
    const raw = valueAt(args, check.created.items);
    if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isObj)) return 'no items were asked for';
    items = raw as Record<string, unknown>[];
  }
  const prepared: Prepared = { call: new Map(), items: items ? items.map(() => new Map()) : null };
  for (const field of check.fields) {
    const { scope, path } = fieldScope(check, field);
    const sources = scope === 'call' ? [args] : items!;
    for (let i = 0; i < sources.length; i += 1) {
      const raw = valueAt(sources[i], path);
      if (field.unverifiable !== undefined) {
        // Any value, '' and false and '{}' included: the owner granted no exemption (VERDICT-4 finding 4).
        if (raw !== undefined) return `${field.name} was set, and it cannot be read back (${field.unverifiable})`;
        continue;
      }
      if (field.boundInRead !== undefined) {
        if (!((typeof raw === 'string' && raw.trim() !== '') || (typeof raw === 'number' && Number.isFinite(raw)))) return `${field.name} missing`;
        continue;
      }
      const judged = judge(field, raw, 'asked');
      if (judged.kind === 'bad') return `asked ${judged.why}`;
      if (judged.kind === 'value' || judged.kind === 'absent') (scope === 'call' ? prepared.call : prepared.items![i]).set(field, judged);
    }
  }
  return prepared;
}

/**
 * THE comparison: every material field of one record read back against what
 * was asked, typed exact after its normaliser. The differences, by field;
 * empty means the record matches. Used by verify and recovery alike.
 */
export function compareRecord(check: ReadBackCheck, asked: Prepared, item: number | null, record: Record<string, unknown>, response: unknown): string[] {
  const differs: string[] = [];
  for (const field of check.fields) {
    if (field.read === undefined) continue;
    const want = fieldScope(check, field).scope === 'call' ? asked.call.get(field) : asked.items?.[item ?? -1]?.get(field);
    if (!want) continue;
    const raw = field.read.startsWith('$.') ? valueAt(response, field.read.slice(2)) : valueAt(record, field.read);
    if (want.kind === 'absent') {
      if (!holdsNothing(field, raw)) differs.push(`${field.name} was not asked for, and the read holds one`);
      continue;
    }
    const held = judge(field, raw, 'read');
    if (held.kind === 'bad') differs.push(held.why);
    else if (held.kind !== 'value') differs.push(`${field.name} missing`);
    else if (field.as === 'map') {
      const cell = mapDifference(want.value as Record<string, unknown>, held.value as Record<string, unknown>);
      if (cell !== null) differs.push(`${field.name}.${cell} differs`);
    } else if (!sameValue(field, want, held)) differs.push(`${field.name} differs`);
  }
  return differs;
}

// ---------------------------------------------------------------------------: the canonical content a `freeze` names,
// built here, beside the kernel that compares read-backs, so decision, landing and read-back can use ONE
// normalisation. Each check field is normalised exactly as the kernel compares it (`set`, `trim`, `body-text`, ...);
// every string is Unicode NFC first (canonicalJson does not normalise); a field of `freeze.attachments` is the sha-256
// of its decoded bytes. Pure. The digest is commit-view.ts's.

/** Every string (keys included) in Unicode NFC, at every depth. */
export function nfcDeep(value: unknown): unknown {
  if (typeof value === 'string') return value.normalize('NFC');
  if (Array.isArray(value)) return value.map((v) => nfcDeep(v));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.normalize('NFC'), nfcDeep(v)]));
  return value;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The values at a read-back pattern (`a`, `a.b`, `a[]`, `a[].b`, `a.*`): arrays fanned out by `[]`; `.*` takes the object whole. */
function valuesAtPattern(root: unknown, pattern: string): unknown[] {
  const path = pattern.endsWith('.*') ? pattern.slice(0, -2) : pattern;
  let current: unknown[] = [root];
  for (const segment of path.split('.')) {
    const many = segment.endsWith('[]');
    const key = many ? segment.slice(0, -2) : segment;
    const next: unknown[] = [];
    for (const node of current) {
      if (!isObj(node) || !Object.hasOwn(node, key) || node[key] === undefined) continue;
      const value = node[key];
      if (many && Array.isArray(value)) next.push(...value);
      else next.push(value);
    }
    current = next;
  }
  return current;
}

/** One frozen field of one scope: its normalised value, `{ absent: true }` when not asked, or a reason. */
function frozenValue(field: MaterialField, raw: unknown): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (field.unverifiable !== undefined) {
    return raw === undefined ? { ok: true, value: { absent: true } } : { ok: false, reason: `${field.name} was set, and it cannot be read back` };
  }
  if (field.boundInRead !== undefined) {
    if ((typeof raw === 'string' && raw.trim() !== '') || (typeof raw === 'number' && Number.isFinite(raw))) return { ok: true, value: raw };
    return { ok: false, reason: `${field.name} missing` };
  }
  const judged = judge(field, raw, 'asked');
  if (judged.kind === 'bad') return { ok: false, reason: judged.why };
  if (judged.kind !== 'value') return { ok: true, value: { absent: true } };
  return { ok: true, value: nfcDeep(judged.value) };
}

export type FreezeContent = { ok: true; content: Record<string, unknown> } | { ok: false; reason: string };

/**
 * §3.6 item 1: the canonical content of one call, from its server arguments (`serverArgsOf`), as the contract's
 * `freeze` names it. A failure is a reason, never a partial content: no `freeze`, a value the kernel could not
 * compare, or an attachment that is not base64 bytes.
 */
export function freezeContent(tool: ConnectorToolContract, serverArgs: Record<string, unknown>): FreezeContent {
  const freeze = tool.freeze;
  if (freeze === undefined || !Array.isArray(freeze.fields) || freeze.fields.length === 0) return { ok: false, reason: 'the contract declares no freeze' };
  const args = nfcDeep(serverArgs) as Record<string, unknown>;
  const attachments = new Set(freeze.attachments ?? []);
  const check = tool.check;
  const content: Record<string, unknown> = {};
  for (const name of freeze.fields) {
    if (attachments.has(name)) {
      const hashes: string[] = [];
      for (const value of valuesAtPattern(args, name)) {
        if (typeof value !== 'string') return { ok: false, reason: `attachment ${name} is not base64 bytes` };
        const text = value.replace(/\s+/g, '');
        if (text.length % 4 !== 0 || !BASE64.test(text)) return { ok: false, reason: `attachment ${name} is not base64 bytes` };
        hashes.push(createHash('sha256').update(Buffer.from(text, 'base64')).digest('hex'));
      }
      content[name] = { sha256: hashes };
      continue;
    }
    const field = check?.fields.find((f) => f.name === name || f.arg === name);
    if (field === undefined) {
      // A read-back path with no check field: its values exactly, NFC.
      content[name] = { exact: valuesAtPattern(args, name) };
      continue;
    }
    const { scope, path } = fieldScope(check!, field);
    if (scope === 'call') {
      const one = frozenValue(field, valueAt(args, path));
      if ('reason' in one) return { ok: false, reason: one.reason };
      content[name] = one.value;
      continue;
    }
    const items = valueAt(args, check!.created.items!);
    // As `prepareAsked`: an empty list is no items asked for, so the kernel could not compare it either.
    if (!Array.isArray(items) || items.length === 0 || !items.every(isObj)) return { ok: false, reason: 'no items were asked for' };
    const values: unknown[] = [];
    for (const item of items) {
      const one = frozenValue(field, valueAt(item, path));
      if ('reason' in one) return { ok: false, reason: one.reason };
      values.push(one.value);
    }
    content[name] = values;
  }
  return { ok: true, content };
}

/** A perfect pairing of records to asked items (each item once), or null. */
function pairAll(n: number, fits: (record: number, item: number) => boolean): number[] | null {
  const owner = new Array<number>(n).fill(-1);
  const tryRecord = (r: number, seen: boolean[]): boolean => {
    for (let i = 0; i < n; i += 1) {
      if (seen[i] || !fits(r, i)) continue;
      seen[i] = true;
      if (owner[i] < 0 || tryRecord(owner[i], seen)) {
        owner[i] = r;
        return true;
      }
    }
    return false;
  };
  for (let r = 0; r < n; r += 1) if (!tryRecord(r, new Array<boolean>(n).fill(false))) return null;
  return owner;
}

const KERNEL_MADE = new WeakSet<object>();

/** The record inside an answer that may wrap it at `key` (see `created.envelope`). */
function unwrapped(value: Record<string, unknown> | null, key: string | undefined): unknown {
  if (key === undefined || value === null) return value;
  if (isObj(value[key])) return value[key];
  return Object.hasOwn(value, key) ? null : value;
}

/** A value the proof may name: a short plain token, else `not reported`. */
const PROOF_TOKEN = /^[\w.\-/:#]{1,80}$/;

/** Whether the id a record names is the created id, under the declared `idAs` (exact by default). */
function sameId(check: ReadBackCheck, named: unknown, id: string): boolean {
  if (typeof named !== 'string') return false;
  if (check.created.idAs === undefined) return named === id;
  const n = NORMALISERS[check.created.idAs].fn;
  const a = n(named);
  const b = n(id);
  return typeof a === 'string' && a !== '' && a === b;
}
const unknown = (reason: string) => ({ status: 'unknown' as const, reason });
/** The most of a vendor's value a reason echoes (AT-0b, lane I's read-back rule). */
const ECHO_MAX = 64;
const echo = (text: string): string => (text.length > ECHO_MAX ? `${text.slice(0, ECHO_MAX)}…` : text);


/** The read-back of a declared write. The only `verify` a contract can have. */
export function checkedVerify(check: ReadBackCheck): NonNullable<ConnectorToolContract['verify']> {
  const verify: NonNullable<ConnectorToolContract['verify']> = async ({ args, result, read }) => {
    const asked = prepareAsked(check, args);
    if (typeof asked === 'string') return unknown(asked);
    const created = unwrapped(resultObject(result), check.created.envelope);
    const idOk = (v: unknown): v is string => typeof v === 'string' && check.created.pattern.test(v);
    let ids: string[];
    if (asked.items) {
      const list = valueAt(created, check.created.list ?? '');
      if (!Array.isArray(list)) return unknown('the app returned no list of what it created');
      ids = list.map((e) => valueAt(e, check.created.id)).filter(idOk);
      if (ids.length !== list.length || ids.length !== asked.items.length || new Set(ids).size !== ids.length) {
        return unknown(`the app reported ${new Set(ids).size} distinct valid id(s) for ${asked.items.length} asked`);
      }
    } else {
      const id = valueAt(created, check.created.id);
      if (!idOk(id)) return unknown('the app did not return the created id');
      ids = [id];
    }

    // ONE read per record (per-record) or one read for all (one-list): a record is never stitched from two reads.
    // Every response is parsed with the declared schema first; only the parsed value is compared.
    const records: { record: Record<string, unknown>; response: unknown }[] = [];
    try {
      if (check.read.mode === 'per-record') {
        for (const id of ids) {
          const parsed = check.read.schema.safeParse(unwrapped(resultObject(await read(check.read.tool, check.read.args([id], args))), check.read.envelope));
          if (!parsed.success) return unknown(`${id} read back in a shape its schema refuses`);
          const record = parsed.data as Record<string, unknown>;
          const named = valueAt(record, check.read.idPath);
          if (!sameId(check, named, id)) return unknown(`${id} read back as another record`);
          records.push({ record, response: record });
        }
      } else {
        const parsed = check.read.schema.safeParse(unwrapped(resultObject(await read(check.read.tool, check.read.args(ids, args))), check.read.envelope));
        if (!parsed.success) return unknown('the records read back in a shape their schema refuses');
        const list = valueAt(parsed.data, check.read.list ?? '');
        if (!Array.isArray(list) || !list.every(isObj)) return unknown('the records read back as no list');
        if (list.length !== ids.length) return unknown(`${list.length} record(s) read back for ${ids.length} created`);
        for (const id of ids) {
          const found = list.filter((r) => {
            return sameId(check, valueAt(r, check.read.idPath), id);
          });
          if (found.length !== 1) return unknown(`record ${id} read back ${found.length} time(s)`);
          records.push({ record: found[0] as Record<string, unknown>, response: parsed.data });
        }
      }
    } catch {
      return unknown('could not read the effect back');
    }

    const expectFails = (record: Record<string, unknown>) => (check.expect ?? []).flatMap((e) => {
      const v = valueAt(record, e.path);
      return e.oneOf.some((o) => typeof o === typeof v && o === v) ? [] : [`${e.path} ${typeof v === 'string' ? echo(v) : v === undefined ? 'missing' : typeof v}`];
    });
    if (asked.items) {
      for (const { record } of records) {
        const fails = expectFails(record);
        if (fails.length > 0) return unknown(`read back as ${fails.join(', ')}`);
      }
      const pairing = pairAll(records.length, (r, i) => compareRecord(check, asked, i, records[r].record, records[r].response).length === 0);
      if (!pairing) return unknown(`${ids[0]} read back differently: ${compareRecord(check, asked, 0, records[0].record, records[0].response).join(', ') || 'no one-to-one match'}`);
    } else {
      const differs = [...expectFails(records[0].record), ...compareRecord(check, asked, null, records[0].record, records[0].response)];
      if (differs.length > 0) return unknown(`${ids[0]} read back differently: ${differs.join(', ')}`);
    }
    const compared = check.fields.filter((f) => asked.call.has(f) || asked.items?.some((i) => i.has(f))).map((f) => f.name);
    const named = (check.proofNames ?? []).map((p) => {
      const v = valueAt(records[0].record, p);
      return `${p} ${typeof v === 'string' && PROOF_TOKEN.test(v) ? v : 'not reported'}`;
    });
    return { status: 'confirmed', proof: `read back ${ids.join(', ')}: ${compared.join(', ')} matched${named.length > 0 ? `; ${named.join(', ')}` : ''}` };
  };
  KERNEL_MADE.add(verify);
  return verify;
}

/** The recovery of a declared write whose response was lost. The only `reconcile` a contract can have. */
export function checkedReconcile(check: ReadBackCheck): NonNullable<ConnectorToolContract['reconcile']> {
  const reconcile: NonNullable<ConnectorToolContract['reconcile']> = async ({ args, read }) => {
    const lookup = check.lookup!;
    const asked = prepareAsked(check, args);
    if (typeof asked === 'string') return unknown(asked);
    const keyField = check.fields.find((f) => f.name === lookup.key)!;
    const key = asked.call.get(keyField);
    if (!key || key.kind !== 'value' || (typeof key.value === 'string' && key.value.trim() === '')) return unknown(`the lost call carried no ${lookup.key}, so there is nothing to look it up by`);
    let listed: McpCallResult;
    try {
      listed = await read(lookup.tool, lookup.args(args));
    } catch {
      return unknown(`could not look up ${lookup.key} ${String(key.value)}`);
    }
    if (listed.isError) return unknown(`the app refused the lookup for ${lookup.key} ${String(key.value)}`);
    const parsed = lookup.schema.safeParse(resultObject(listed));
    if (!parsed.success) return unknown(`the lookup for ${lookup.key} ${String(key.value)} read back in a shape its schema refuses`);
    const list = valueAt(parsed.data, lookup.list);
    if (!Array.isArray(list)) return unknown(`the lookup for ${lookup.key} ${String(key.value)} read back as no list`);
    if (list.length === 0) return { status: 'absent', proof: `${lookup.tool} by ${lookup.key} ${String(key.value)} returned nothing` };
    const ours = list.filter((r) => {
      if (!isObj(r)) return false;
      const held = judge(keyField, valueAt(r, keyField.read!), 'read');
      return held.kind === 'value' && sameValue(keyField, key as Judged & { kind: 'value' }, held);
    }) as Record<string, unknown>[];
    if (ours.length === 0) return unknown(`${list.length} returned, none with ${lookup.key} ${String(key.value)}: the filter was not applied`);
    if (ours.length > 1) return unknown(`${ours.length} carry ${lookup.key} ${String(key.value)}`);
    const record = ours[0];
    const id = valueAt(record, check.read.idPath);
    const differs = [...(typeof id === 'string' && check.created.pattern.test(id) ? [] : ['id']), ...compareRecord(check, asked, null, record, record)];
    if (differs.length > 0) return unknown(`the record with ${lookup.key} ${String(key.value)} differs from the lost call: ${differs.join(', ')}`);
    const resultForNextSteps: Record<string, unknown> = {};
    for (const p of lookup.nextSteps) {
      const v = valueAt(record, p);
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') resultForNextSteps[p.split('.').at(-1)!] = v;
    }
    return { status: 'happened', proof: `found ${String(id)} by ${lookup.key} ${String(key.value)}: every read-back field matched`, resultForNextSteps };
  };
  KERNEL_MADE.add(reconcile);
  return reconcile;
}

const MIN_FIELD_REASON = 20;

/** The part of a zod 4 schema's own definition the declaration check walks. */
interface ZDef { type: string; shape?: Record<string, unknown>; innerType?: unknown; element?: unknown; keyType?: unknown; valueType?: unknown; checks?: unknown; catchall?: unknown }
const zdef = (schema: unknown): ZDef | null => {
  const def = (schema as { _zod?: { def?: ZDef } } | null | undefined)?._zod?.def;
  return def && typeof def.type === 'string' ? def : null;
};

/**
 * The schema of a material path, walked from `start`: every step an object,
 * nothing nullable, optional only where `optionalOk` (an `absent` or `skip` field). A
 * reason string when the schema does not declare it that way.
 */
function schemaAt(start: ZDef, path: string, optionalOk: boolean): ZDef | string {
  const plain = (d: ZDef | null, at: string): ZDef | string => {
    if (!d) return `${at} has no schema`;
    if (d.type === 'nullable') return `${at} is nullable in the schema`;
    if (d.type !== 'optional') return d;
    if (!optionalOk) return `${at} is optional in the schema`;
    const inner = zdef(d.innerType);
    if (!inner || inner.type === 'nullable' || inner.type === 'optional') return `${at} is nullable in the schema`;
    return inner;
  };
  let at: ZDef = start;
  let walked = '';
  for (const key of path === '' ? [] : path.split('.')) {
    walked = walked === '' ? key : `${walked}.${key}`;
    if (at.type !== 'object' || !at.shape || !Object.hasOwn(at.shape, key)) return `${walked} is not in the schema`;
    const next = plain(zdef(at.shape[key]), walked);
    if (typeof next === 'string') return next;
    at = next;
  }
  return at;
}

/** Node kinds whose parse can produce a value other than the one read (transform, preprocess, codec, default, catch…). */
const REFUSED_KINDS = new Set(['pipe', 'transform', 'default', 'prefault', 'catch', 'lazy', 'promise', 'custom']);
/** Checks that only accept or reject. Anything else (`overwrite`: trim, toLowerCase…; `custom`: refine, check) is refused. */
const SAFE_CHECKS = new Set(['min_length', 'max_length', 'length_equals', 'string_format', 'greater_than', 'less_than', 'multiple_of', 'number_format', 'min_size', 'max_size', 'size_equals']);

/**
 * The first node of a schema, anywhere in its tree, whose parse can change the value it reads, as `<path>: <why>`;
 * null when every node only accepts or rejects. A node this walk does not know is refused, never trusted.
 */
function mutatingNode(schema: unknown, at = '(root)'): string | null {
  const d = zdef(schema) as (ZDef & Record<string, unknown>) | null;
  if (!d) return `${at}: not a zod schema`;
  if ((d as { coerce?: unknown }).coerce === true) return `${at}: coerces`;
  if (REFUSED_KINDS.has(d.type)) return `${at}: is a ${d.type}`;
  for (const c of (Array.isArray(d.checks) ? d.checks : []) as unknown[]) {
    const kind = (c as { _zod?: { def?: { check?: unknown } } })?._zod?.def?.check;
    if (typeof kind !== 'string' || !SAFE_CHECKS.has(kind)) return `${at}: has a ${String(kind)} check`;
  }
  const kids: [string, unknown][] = [];
  switch (d.type) {
    case 'string': case 'number': case 'boolean': case 'bigint': case 'literal': case 'enum':
    case 'null': case 'undefined': case 'unknown': case 'any': case 'never': case 'date': case 'nan':
      break;
    case 'object':
      for (const [k, v] of Object.entries(d.shape ?? {})) kids.push([at === '(root)' ? k : `${at}.${k}`, v]);
      if (d.catchall !== undefined) kids.push([`${at}.*`, d.catchall]);
      break;
    case 'array': kids.push([`${at}[]`, d.element]); break;
    case 'record': kids.push([`${at} key`, d.keyType], [`${at}.*`, d.valueType]); break;
    case 'optional': case 'nullable': case 'readonly': case 'nonoptional': kids.push([at, d.innerType]); break;
    case 'union': for (const [i, o] of ((d.options as unknown[]) ?? []).entries()) kids.push([`${at}|${i}`, o]); break;
    case 'intersection': kids.push([at, d.left], [at, d.right]); break;
    case 'tuple':
      for (const [i, o] of ((d.items as unknown[]) ?? []).entries()) kids.push([`${at}.${i}`, o]);
      if (d.rest !== undefined && d.rest !== null) kids.push([`${at}.*`, d.rest]);
      break;
    default:
      return `${at}: is a ${d.type}, which the declaration check cannot walk`;
  }
  for (const [p, k] of kids) {
    const bad = mutatingNode(k, p);
    if (bad) return bad;
  }
  return null;
}

/** Whether a schema leaf is exactly the raw type a normaliser takes: no union, any, unknown, transform or default. */
function leafFits(leaf: ZDef, field: MaterialField): boolean {
  if (field.as === 'map') return leaf.type === 'record' && zdef(leaf.keyType)?.type === 'string';
  if (field.as === 'grid') {
    const row = leaf.type === 'array' ? zdef(leaf.element) : null;
    const cell = row?.type === 'array' ? zdef(row.element) : null;
    const scalar = (d: ZDef | null) => d !== null && ['string', 'number', 'boolean'].includes(d.type);
    return scalar(cell) || (cell?.type === 'union' && ((cell as { options?: unknown[] }).options ?? []).length > 0
      && ((cell as { options?: unknown[] }).options ?? []).every((o) => scalar(zdef(o))));
  }
  if (field.as === 'set') return leaf.type === 'array' && zdef(leaf.element)?.type === 'string' && NORMALISERS[field.each!].accepts.includes('string' as never);
  const n = NORMALISERS[field.readAs ?? field.as!];
  return n.accepts.length === 1 && leaf.type === n.accepts[0];
}

/** The record schema inside a response schema: the root, or the element of the list at `list`. */
function recordSchema(response: ZDef, list: string | undefined): ZDef | string {
  if (list === undefined) return response.type === 'object' ? response : 'the response is not an object in the schema';
  const arr = schemaAt(response, list, false);
  if (typeof arr === 'string') return arr;
  if (arr.type !== 'array') return `${list} is not a list in the schema`;
  const el = zdef(arr.element);
  return el && el.type === 'object' ? el : `${list} does not hold objects in the schema`;
}

/** Check a declared read-back once, at definition, and freeze it. */
function checkedDeclaration(contract: ConnectorContract, name: string, tool: ConnectorToolContract): ReadBackCheck {
  const where = `${contract.connectorId}.${name}`;
  const fail = (why: string): never => {
    throw new ConnectorContractError(`${where}: check ${why}`);
  };
  const c = tool.check!;
  if (!isObj(c) || !isObj(c.created) || !isObj(c.read) || !Array.isArray(c.fields)) fail('needs created, read and fields');
  if (typeof c.created.id !== 'string' || !(c.created.pattern instanceof RegExp)) fail('needs where the created id is and its pattern');
  if ((c.created.items === undefined) !== (c.created.list === undefined)) fail('names both the asked items and the created list, or neither');
  if (contract.tools[c.read.tool]?.riskClass !== 'read') fail(`reads ${String(c.read.tool)}, which is not a read tool of this contract`);
  if (c.read.mode !== 'per-record' && c.read.mode !== 'one-list') fail('needs read mode per-record or one-list');
  if (typeof c.read.args !== 'function') fail('needs the read arguments');
  if (c.read.mode === 'one-list' && typeof c.read.list !== 'string') fail('one-list needs where the list is');
  if (c.fields.length === 0) fail('needs at least one material field');
  // Structural (KW-1 attempt 5): no schema or no identity, no contract.
  const responseSchema = zdef(c.read.schema);
  if (!responseSchema || typeof (c.read.schema as { safeParse?: unknown })?.safeParse !== 'function') fail('needs read.schema, the zod schema of the read response');
  if (typeof c.read.idPath !== 'string' || !/^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(c.read.idPath)) fail('needs read.idPath, where the record read back names itself');
  for (const [where, key] of [['created.envelope', c.created.envelope], ['read.envelope', c.read.envelope]] as const) {
    if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z_][\w-]*$/.test(key))) fail(`${where} must be one key`);
  }
  if (c.created.idAs !== undefined && (!Object.hasOwn(NORMALISERS, c.created.idAs) || !(NORMALISERS[c.created.idAs].accepts as readonly string[]).includes('string'))) {
    fail(`created.idAs ${String(c.created.idAs)} is not a normaliser over text`);
  }
  const rewrites = mutatingNode(c.read.schema);
  if (rewrites) fail(`read.schema: ${rewrites}, so the read would be compared after the parse changed it`);
  const record = recordSchema(responseSchema!, c.read.mode === 'one-list' ? c.read.list : undefined);
  if (typeof record === 'string') fail(`read.schema: ${record}`);
  const idLeaf = schemaAt(record as ZDef, c.read.idPath, false);
  if (typeof idLeaf === 'string' || idLeaf.type !== 'string') fail(`read.schema: idPath ${c.read.idPath} ${typeof idLeaf === 'string' ? idLeaf.replace(/^\S+ /, '') : 'is not text'}`);
  const prefix = c.created.items ? `${c.created.items}[].` : null;
  const seen = new Set<string>();
  for (const f of c.fields) {
    if (!isObj(f) || typeof f.name !== 'string' || f.name.trim() === '' || seen.has(f.name)) fail('needs a distinct name for every field');
    seen.add(f.name);
    if (typeof f.arg !== 'string' || !READ_BACK_PATTERN.test(f.arg)) fail(`${f.name}: ${String(f.arg)} is not an argument path`);
    const ways = [f.read, f.unverifiable, f.boundInRead].filter((v) => v !== undefined);
    if (ways.length !== 1) fail(`${f.name}: is read back, unverifiable or bound in the read: exactly one`);
    for (const reason of [f.unverifiable, f.boundInRead]) {
      if (reason !== undefined && (typeof reason !== 'string' || reason.trim().length < MIN_FIELD_REASON)) fail(`${f.name}: needs a reason of at least ${MIN_FIELD_REASON} characters`);
    }
    if (f.read !== undefined && (typeof f.read !== 'string' || !/^(\$\.)?[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(f.read))) fail(`${f.name}: ${String(f.read)} is not a record path`);
    const known = (n: unknown) => typeof n === 'string' && Object.hasOwn(NORMALISERS, n);
    if (Object.hasOwn(f, 'readAbsent')) fail(`${f.name}: readAbsent is gone: a value missing from the read is never an empty value`);
    if (f.read === undefined && (f.as !== undefined || f.askedAbsent !== undefined || f.skipReason !== undefined || f.skipKind !== undefined)) fail(`${f.name}: only a read-back field has a normaliser or absence policy`);
    if (f.read !== undefined && (f.as === 'set' ? !known(f.each) : f.as !== 'map' && f.as !== 'grid' && !known(f.as))) fail(`${f.name}: unknown normaliser ${String(f.as === 'set' ? f.each : f.as)}`);
    if (f.readAs !== undefined && (f.as === 'set' || f.as === 'map' || f.as === 'grid' || !known(f.readAs) || f.read === undefined)) fail(`${f.name}: readAs needs a read-back scalar field and a known normaliser`);
    if ((f.as === 'map') !== f.arg.endsWith('.*')) fail(`${f.name}: a map and only a map is an argument path ending in .*`);
    const rest = prefix && f.arg.startsWith(prefix) ? f.arg.slice(prefix.length) : f.arg;
    if (rest.includes('[]')) fail(`${f.name}: a list argument must be the asked items (${String(c.created.items)})`);
    if (f.askedAbsent !== undefined && f.askedAbsent !== 'unknown' && f.askedAbsent !== 'skip' && f.askedAbsent !== 'absent') fail(`${f.name}: unknown absence policy ${String(f.askedAbsent)}`);
    if ((f.askedAbsent === 'skip') !== (f.skipReason !== undefined)) fail(`${f.name}: askedAbsent skip and its skipReason go together`);
    if (f.skipReason !== undefined && (typeof f.skipReason !== 'string' || f.skipReason.trim().length < MIN_FIELD_REASON)) fail(`${f.name}: needs a skipReason of at least ${MIN_FIELD_REASON} characters`);
    // Owner, 2026-10-21: skip only for a vendor-generated kind on the allow-list; recipients and content never.
    if ((f.askedAbsent === 'skip') !== (f.skipKind !== undefined)) fail(`${f.name}: askedAbsent skip needs its skipKind (${Object.keys(SKIPPABLE).join(', ')}), and only skip has one`);
    if (f.askedAbsent === 'skip') {
      const kind = Object.hasOwn(SKIPPABLE, f.skipKind as string) ? SKIPPABLE[f.skipKind!] : null;
      if (!kind) fail(`${f.name}: ${String(f.skipKind)} is not a skippable kind; only ${Object.keys(SKIPPABLE).join(', ')} the vendor generates`);
      const norms = [f.as, f.readAs].filter((n) => n !== undefined);
      if (!norms.every((n) => (kind!.normalisers as readonly string[]).includes(n as string))) fail(`${f.name}: a ${String(f.skipKind)} is never compared as ${norms.join(' / ')}; recipients and content cannot be skipped`);
      const key = typeof f.read === 'string' ? f.read.split('.').at(-1)! : '';
      if (!kind!.key.test(key)) fail(`${f.name}: ${key || 'no read path'} is not the key of a ${String(f.skipKind)}`);
    }
    if (f.read !== undefined) {
      const fromRoot = f.read.startsWith('$.');
      const leaf = schemaAt(fromRoot ? responseSchema! : (record as ZDef), fromRoot ? f.read.slice(2) : f.read, f.askedAbsent === 'skip' || f.askedAbsent === 'absent');
      if (typeof leaf === 'string') fail(`${f.name}: read.schema: ${leaf}`);
      if (!leafFits(leaf as ZDef, f)) fail(`${f.name}: read.schema declares ${f.read} as ${(leaf as ZDef).type}, not what ${String(f.as === 'set' ? `a set of ${f.each}` : f.readAs ?? f.as)} takes`);
    }
  }
  if (c.fields.filter((f) => f.askedAbsent === 'skip').length > MAX_SKIPPED_FIELDS) fail(`skips more than ${MAX_SKIPPED_FIELDS} fields; the allow-list stays short`);
  if (Array.isArray(tool.readBack)) {
    const args = c.fields.map((f) => f.arg);
    if (new Set(args).size !== args.length || args.length !== tool.readBack.length || !tool.readBack.every((p) => args.includes(p))) {
      fail(`fields compare ${[...args].sort().join(', ')}; readBack declares ${[...tool.readBack].sort().join(', ')}: they must be the same`);
    }
  }
  if (c.proofNames !== undefined && (!Array.isArray(c.proofNames) || c.created.items !== undefined)) fail('proofNames is a list, for a write of one record');
  for (const p of c.proofNames ?? []) {
    const leaf = typeof p === 'string' ? schemaAt(record as ZDef, p, true) : 'not a path';
    if (typeof leaf === 'string' || leaf.type !== 'string') fail(`proofNames ${String(p)}: read.schema must declare it as text`);
  }
  for (const e of c.expect ?? []) {
    if (!isObj(e) || typeof e.path !== 'string' || !Array.isArray(e.oneOf) || e.oneOf.length === 0) fail('expect needs a path and the values it may hold');
    const leaf = schemaAt(record as ZDef, e.path, false);
    if (typeof leaf === 'string' || !e.oneOf.every((o) => typeof o === leaf.type)) fail(`expect ${e.path}: read.schema must declare it, of the type of its values`);
  }
  if (c.lookup !== undefined) {
    const l = c.lookup;
    if (c.created.items) fail('lookup is for a write of one record');
    if (!isObj(l) || typeof l.tool !== 'string' || typeof l.args !== 'function' || typeof l.list !== 'string' || !Array.isArray(l.nextSteps)) fail('lookup needs its tool, arguments, list and next steps');
    const key = c.fields.find((f) => f.name === l.key);
    if (!key || key.read === undefined || key.read.startsWith('$.') || fieldScope(c, key).scope !== 'call') fail(`lookup key ${String(l.key)} must be a field read back from the record`);
    const lookupSchema = zdef(l.schema);
    if (!lookupSchema || typeof (l.schema as { safeParse?: unknown })?.safeParse !== 'function') fail('lookup needs its schema, the zod schema of the lookup response');
    const lookupRewrites = mutatingNode(l.schema);
    if (lookupRewrites) fail(`lookup.schema: ${lookupRewrites}, so the record found would be compared after the parse changed it`);
    const found = recordSchema(lookupSchema!, l.list);
    if (typeof found === 'string') fail(`lookup.schema: ${found}`);
    const foundId = schemaAt(found as ZDef, c.read.idPath, false);
    if (typeof foundId === 'string' || foundId.type !== 'string') fail(`lookup.schema: idPath ${c.read.idPath} must be declared as text`);
    for (const f of c.fields) {
      if (f.read === undefined) continue;
      if (f.read.startsWith('$.')) fail(`${f.name}: a recovered record has no response around it to read ${f.read} from`);
      const leaf = schemaAt(found as ZDef, f.read, f.askedAbsent === 'skip' || f.askedAbsent === 'absent');
      if (typeof leaf === 'string' || !leafFits(leaf, f)) fail(`${f.name}: lookup.schema must declare ${f.read} as read.schema does`);
    }
  }
  return Object.freeze({
    ...c,
    created: Object.freeze({ ...c.created }),
    read: Object.freeze({ ...c.read }),
    ...(c.proofNames ? { proofNames: Object.freeze([...c.proofNames]) } : {}),
    fields: Object.freeze(c.fields.map((f) => Object.freeze({ ...f }))),
    ...(c.expect ? { expect: Object.freeze(c.expect.map((e) => Object.freeze({ ...e, oneOf: Object.freeze([...e.oneOf]) }))) } : {}),
    ...(c.lookup ? { lookup: Object.freeze({ ...c.lookup, nextSteps: Object.freeze([...c.lookup.nextSteps]) }) } : {}),
  });
}

/** An effect's verify and reconcile, built by the kernel from its check. Hand-written ones are refused. */
function refuseHandWritten(contract: ConnectorContract, name: string, tool: ConnectorToolContract): void {
  const where = `${contract.connectorId}.${name}`;
  if (tool.verify !== undefined && !KERNEL_MADE.has(tool.verify)) {
    throw new ConnectorContractError(`${where}: verify is built by the kernel from the declared check; a contract cannot hand-write one`);
  }
  if (tool.reconcile !== undefined && !KERNEL_MADE.has(tool.reconcile)) {
    throw new ConnectorContractError(`${where}: reconcile is built by the kernel from check.lookup; a contract cannot hand-write one`);
  }
}

function withKernel(contract: ConnectorContract, name: string, tool: ConnectorToolContract): ConnectorToolContract {
  refuseHandWritten(contract, name, tool);
  const check = checkedDeclaration(contract, name, tool);
  const { reconcile: _old, ...rest } = tool;
  return { ...rest, check, verify: checkedVerify(check), ...(check.lookup ? { reconcile: checkedReconcile(check) } : {}) };
}
