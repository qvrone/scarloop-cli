// The building blocks of governed computer use in the CLI. Pure factories only; U4b wires them into createLocalGateway
// (the `desktop` option), the run wrapper and the harness.
//
// What is here, and the design item each one carries:
//   - BoundedApprovalStore (2.3 item 3, "Why an in-memory approval store is acceptable"): InMemoryApprovalStore with a
//     bound (a fresh inner store once APPROVAL_STORE_RESET_AFTER requests were made and none is open), `revoke` for the
//     wrapper's finally (2.4 step 5) and counters.
//   - createDesktopGovernanceSource (2.3 items 1 and 8, 2.1, 2.6): the file-backed ComputerUseGovernanceSource.
//     DESKTOP_NO_RUN first on every call, then the signed-in workspace, the config (read on every call, no cache), the
//     hard deny-list (requested name and recorded host), then the person's rules file. actionClasses is always empty,
//     so every act is classed terminal (R4-B3). Any problem is a throw, which the library turns into POLICY_UNREADABLE.
//   - narrowedActTool (2.2 step 4, 2.3 item 7, 2.9): computer_use.act with the narrowed args schema (no `type`, no
//     `address`, ref/perceivedRole/perceivedName required), the extended description (I16b) and its own
//     parametersJsonSchema with no workspaceId (I31, I4b).
//   - guardedSnapshotTool (2.3 item 6): computer_use.snapshot that THROWS on a returned refusal or unavailable result, so
//     the sink never signs "no rule, no look" as an allowed read (I6c).
//   - createCaptureDeny (2.6, R2-m7, R3-M3, R4-M2): the deny-list at the capture leg, on the requested name and on the
//     app name the OS layer reports; keeps the last reported name for the card (R3-M4b).
//   - createDesktopRuntime (2.3, R5-m2, I28): one AgentDesktopClient, the adapter built exactly as the SDK builds it
//     (agent-desktop.registration.ts), the two tools from the library factories, and dispose().
//
// No autonomy store is passed anywhere (2.3 item 5): with no class rows every act is terminal and needs only the
// approval token.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import { stepTapFromEnv } from '../../../libs/agent-runtime/src/computer-use/step-tap.js';
import { ToolExecutionError } from '../../../libs/agent-runtime/src/errors.js';
import {
  InMemoryApprovalStore,
  type ApprovalRecord,
  type ApprovalStore,
  type CreateApprovalInput,
  type ResolveApprovalInput,
} from '../../../libs/agent-runtime/src/stores.js';
import type { BoundApprovalRequest, ConsumeApprovalInput } from '../../../libs/agent-runtime/src/invocation-approval.js';
import { AgentDesktopClient } from '../../../libs/agent-runtime/src/computer-use/adapters/agent-desktop-client.js';
import { AgentDesktopAdapter } from '../../../libs/agent-runtime/src/computer-use/adapters/agent-desktop.js';
import { agentDesktopSettle, agentDesktopSnapshotDepth } from '../../../libs/agent-runtime/src/computer-use/adapters/agent-desktop-config.js';
import type { SettleOptions } from '../../../libs/agent-runtime/src/computer-use/verify-act.js';
import type { AppIdentity } from '../../../libs/agent-runtime/src/computer-use/app-identity.js';
import type { RawElement } from '../../../libs/agent-runtime/src/computer-use/types.js';
// -addendum-1 A1b: the rule's label is built from the PINNED rule's own id and version constants (never a literal), so
// a new rule version moves the label with it and a stale stamp fails closed (resolveByRule compares the pinned sha).
import { ACT_RULE_ID, ACT_RULE_SHA256, ACT_RULE_VERSION } from './act-rule.js';
import {
  createAgentDesktopActTool,
  createAgentDesktopSnapshotTool,
  type AgentDesktopSnapshotResult,
} from '../../../libs/agent-runtime/src/tools/agent-desktop-act.tool.js';
import {
  COMPUTER_USE_ACT_TOOL_NAME,
  ComputerUseActArgsSchema,
  type ComputerUseActArgs,
  type ComputerUseGovernance,
  type ComputerUseGovernanceSource,
} from '../../../libs/agent-runtime/src/tools/computer-use.tool.js';

import type { DesktopWrapperOptions } from './desktop-wrapper.js';

// The library pieces the tests (and U4b) build with, from this one bundle, so a test's client is the bundle's class.
export { AgentDesktopClient, AgentDesktopAdapter, createAgentDesktopActTool, createAgentDesktopSnapshotTool };

/** After this many approval requests, with none open, the inner store is swapped for a fresh one (I27). */
export const APPROVAL_STORE_RESET_AFTER = 200;
/**
 * How long a stored yes can live (2.3 item 3, R5-m6). Set explicitly so a later library default (1 hour) cannot widen
 * it. Equal to DRIVE_STEP_WAIT_MS (300,000) and longer than the 240 s ask, so a normal yes does not expire between the
 * card and the press. A backstop under the wrapper's revoke, not the guard.
 */
export const DESKTOP_APPROVAL_TTL_MS = 300_000;

/** A coded desktop refusal. The message starts with the code, so the audit's code token (`reasonOf`) is the code. */
export class DesktopRefusedError extends ToolExecutionError {
  readonly code: string;
  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'DesktopRefusedError';
    this.code = code;
  }
}

/** A model- or screen-written string inside a refusal: cut and quoted, never raw. */
const quoted = (value: unknown) => JSON.stringify(String(value).slice(0, 120));

// ---- BoundedApprovalStore ------------------------------------------------------------------------------------------

/**
 * InMemoryApprovalStore with a bound (design 2.3). Used for one person, in one process, where the ask is answered
 * inside the same call; a lost record authorises nothing (`consume` of an unknown id returns undefined).
 *
 * The inner store has no eviction and looks records up linearly, so once APPROVAL_STORE_RESET_AFTER requests have
 * been made and NONE is open, the next request first swaps in a fresh inner store. Open = requested and not yet
 * consumed or rejected (and not expired: an expired record can be neither decided nor spent, so it holds nothing up).
 * An open approval is therefore never dropped; a dropped record fails closed.
 */
/** -addendum-1 AD3: the only label a rule's yes carries, written by resolveByRule alone; resolve() refuses any label with this prefix. */
export const RULE_LABEL_PREFIX = 'rule:';
export const RULE_RESOLVED_BY = `${RULE_LABEL_PREFIX}${ACT_RULE_ID}@${ACT_RULE_VERSION}`;

export class BoundedApprovalStore implements ApprovalStore {
  private inner: InMemoryApprovalStore;
  private readonly clock: () => number;
  /** Every (workspace, approval id) the current inner store holds. */
  private readonly held = new Map<string, { workspaceId: string; approvalId: string }>();
  private sinceReset = 0;
  /** Requests made, ever. */
  requests = 0;
  /** How many times the inner store was swapped. */
  resets = 0;

  constructor(options: { now?: () => number } = {}) {
    this.clock = options.now ?? Date.now;
    this.inner = this.freshInner();
  }

  private freshInner(): InMemoryApprovalStore {
    return new InMemoryApprovalStore({ now: () => this.clock() });
  }

  private hold(workspaceId: string, approvalId: string): void {
    this.held.set(`${workspaceId}\u0000${approvalId}`, { workspaceId, approvalId });
  }

  private expired(record: ApprovalRecord): boolean {
    if (!record.expiresAt) return true;
    const at = Date.parse(record.expiresAt);
    return !Number.isFinite(at) || at <= this.clock();
  }

  /** How many held records are still open (pending, or approved and not consumed, and not expired). */
  async openCount(): Promise<number> {
    let open = 0;
    for (const { workspaceId, approvalId } of this.held.values()) {
      const record = await this.inner.find(workspaceId, approvalId);
      if (!record || this.expired(record)) continue;
      if (record.status === 'pending' || (record.status === 'approved' && !record.consumedAt)) open += 1;
    }
    return open;
  }

  /** How many records the current inner store holds. */
  size(): number {
    return this.held.size;
  }

  private async maybeReset(): Promise<void> {
    if (this.sinceReset >= APPROVAL_STORE_RESET_AFTER && (await this.openCount()) === 0) this.reset();
  }

  private reset(): void {
    this.inner = this.freshInner();
    this.held.clear();
    this.sinceReset = 0;
    this.resets += 1;
  }

  get(workspaceId: string, toolName: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    return this.inner.get(workspaceId, toolName, approvalId);
  }

  /** One approval by id, whatever its tool (the wrapper reads `pending` here, 2.4 step 5). */
  find(workspaceId: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    return this.inner.find(workspaceId, approvalId);
  }

  async create(input: CreateApprovalInput): Promise<ApprovalRecord> {
    await this.maybeReset();
    this.requests += 1;
    this.sinceReset += 1;
    this.hold(input.workspaceId, input.approvalId);
    return this.inner.create(input);
  }

  async request(input: BoundApprovalRequest): Promise<ApprovalRecord> {
    await this.maybeReset();
    this.requests += 1;
    this.sinceReset += 1;
    this.hold(input.workspaceId, input.approvalId);
    return this.inner.request(input);
  }

  /**
   * A person's (or a withdrawal's) answer. -addendum-1 AD3: a label that starts with `rule:` is REFUSED here, so a
   * person's path can never write a rule's label; only resolveByRule writes one.
   */
  resolve(input: ResolveApprovalInput): Promise<ApprovalRecord | undefined> {
    if (typeof input?.resolvedBy === 'string' && input.resolvedBy.startsWith(RULE_LABEL_PREFIX)) {
      return Promise.reject(Object.assign(new Error('RULE_LABEL_REFUSED: a rule\'s label is written only by resolveByRule'), { code: 'RULE_LABEL_REFUSED' }));
    }
    return this.inner.resolve(input);
  }

  /**
   * -addendum-1 AD3: the act rule's yes. It takes NO label: the store writes `rule:<id>@<version>` of the PINNED rule
   * itself (today rule:act_rule@3), and only for the pinned rule's id and sha-256. Anything else changes nothing and
   * answers undefined. The facts are the caller's; they ride on the signed desktop.derive line, not here (a record
   * holds a short note: the rule and its sha).
   */
  resolveByRule(input: { workspaceId: string; approvalId: string; ruleId: string; ruleSha256: string; facts: unknown }): Promise<ApprovalRecord | undefined> {
    if (input?.ruleId !== ACT_RULE_ID || input?.ruleSha256 !== ACT_RULE_SHA256) return Promise.resolve(undefined);
    return this.inner.resolve({
      workspaceId: input.workspaceId, approvalId: input.approvalId, status: 'approved',
      resolvedBy: RULE_RESOLVED_BY, decisionNote: `${ACT_RULE_ID}@${ACT_RULE_VERSION} sha256:${ACT_RULE_SHA256}`,
    });
  }

  consume(input: ConsumeApprovalInput): Promise<ApprovalRecord | undefined> {
    return this.inner.consume(input);
  }

  /**
   * Withdraw a yes that was not spent (2.4 step 5, R5-B1): still pending becomes rejected; approved and not consumed is
   * spent with nobody's name (`consumedBy: null`, the CLI's null actor), exactly the gateway's own spend call, so an
   * identical repeat meets a spent record. Anything else (consumed, rejected, unknown) is left as it is.
   */
  async revoke(workspaceId: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    const record = await this.inner.find(workspaceId, approvalId);
    if (!record) return undefined;
    if (record.status === 'pending') {
      return this.inner.resolve({ workspaceId, approvalId, status: 'rejected', resolvedBy: 'person-terminal', decisionNote: 'withdrawn' });
    }
    if (record.status === 'approved' && !record.consumedAt && typeof record.bindingDigest === 'string') {
      return this.inner.consume({ workspaceId, approvalId, bindingDigest: record.bindingDigest, consumedBy: null });
    }
    return undefined;
  }

  /**
   * The approval id of the newest record this store holds that is still pending for `toolName` in `workspaceId`, else
   * undefined. This is how a wrapper learns the id of the stop it just caused: acts run one at a time (design 2.2
   * step 7, R6-B1), so the newest pending computer_use.act record is the one.
   *
   * Do NOT take the id from the thrown InvocationApprovalRequiredError instead (measured 2026-11-23, fix U4b): the CLI
   * gateway's secret scrubber rewrites hex runs in the error and its card, so `thrown.approval.approvalId` came back as
   * 'apr_96d[REDACTED:sensitive_arg]b52...' while the store held 'apr_96d1b52eb63b...'. The store's id is the real one.
   */
  async pendingIdFor(workspaceId: string, toolName: string): Promise<string | undefined> {
    // `held` is a Map, so its order is insertion order: reversed, the newest record comes first.
    const newestFirst = [...this.held.values()].reverse();
    for (const entry of newestFirst) {
      if (entry.workspaceId !== workspaceId) continue;
      const record = await this.inner.find(entry.workspaceId, entry.approvalId);
      if (record && record.toolName === toolName && record.status === 'pending') return record.approvalId;
    }
    return undefined;
  }

  counters(): { requests: number; sinceReset: number; resets: number; size: number } {
    return { requests: this.requests, sinceReset: this.sinceReset, resets: this.resets, size: this.held.size };
  }
}

// ---- the file-backed governance source -----------------------------------------------------------------------------

/** What the source reads rules through: desktop-store.mjs `readRules` (throws a coded error on any problem). */
export interface DesktopRulesReader {
  readRules(input: { app: string; workspaceId: string }): { actionClasses?: unknown; allowedElementNames?: unknown };
}

/** The part of config.json the source reads (desktop-store.mjs `readConfig`, already signed-digest checked). */
export interface DesktopConfigView {
  enabled?: boolean;
  workspaceId: string;
  hostApp?: string | null;
}

export interface DesktopGovernanceOptions {
  store: DesktopRulesReader;
  /** The in-process marker `activeDesktopRun` is set (2.3 item 8). */
  activeRun: () => boolean;
  /** The hard deny-list: desktop-deny.mjs `isDeniedApp(app, hostApp)`. */
  isDenied: (app: string, hostApp: string | null) => boolean;
  /** Reads config.json on every call for this workspace (store.readConfig); throws a coded error on any problem. */
  getConfig: (workspaceId: string) => DesktopConfigView;
  /** The signed-in workspace of the harness (read on every call, so a switch fails closed on the next call). */
  workspaceId: string | (() => string | undefined);
}

export type DesktopGovernanceSource = ComputerUseGovernanceSource & {
  /** Throws DESKTOP_NO_RUN when no desktop run is open. The tools call it first, so the code reaches the driver as is. */
  requireRun(): void;
};

/**
 * The file-backed ComputerUseGovernanceSource (2.3 item 1). Order, on EVERY call (nothing cached): DESKTOP_NO_RUN;
 * the call's workspace is the signed-in one; config.json (enabled, signed, same workspace); the deny-list on the
 * requested name and the recorded host (DESKTOP_APP_DENIED: no rule file can override it); the app's rules file. A
 * rules body whose actionClasses is not the empty list, or whose allowed-names list is missing or empty, is
 * POLICY_UNREADABLE. Every refusal is a throw; `loadGovernance` turns it into POLICY_UNREADABLE with this text as the
 * reason, so nothing is spawned for it.
 */
export function createDesktopGovernanceSource(o: DesktopGovernanceOptions): DesktopGovernanceSource {
  for (const key of ['activeRun', 'isDenied', 'getConfig'] as const) {
    if (typeof o?.[key] !== 'function') throw new Error(`createDesktopGovernanceSource needs ${key}`);
  }
  if (typeof o.store?.readRules !== 'function') throw new Error('createDesktopGovernanceSource needs store.readRules');
  const assertRun = (): void => {
    if (o.activeRun() !== true) {
      throw new DesktopRefusedError('DESKTOP_NO_RUN', 'no desktop run is open (computer use exists only inside `scarloop drive open --desktop`). Nothing was sent.');
    }
  };
  const signedIn = (): string | undefined => (typeof o.workspaceId === 'function' ? o.workspaceId() : o.workspaceId);
  return {
    requireRun: assertRun,
    async load({ workspaceId, app }): Promise<ComputerUseGovernance> {
      assertRun();
      const ws = signedIn();
      if (typeof ws !== 'string' || ws === '' || workspaceId !== ws) {
        throw new DesktopRefusedError('DESKTOP_WORKSPACE_MISMATCH', 'this call is not for the signed-in workspace. Nothing was sent.');
      }
      const config = o.getConfig(ws);
      if (!config || typeof config !== 'object' || config.enabled === false) {
        throw new DesktopRefusedError('DESKTOP_DISABLED', 'desktop control is turned off. Nothing was sent.');
      }
      if (config.workspaceId !== ws) {
        throw new DesktopRefusedError('DESKTOP_WORKSPACE_MISMATCH', 'desktop control was enabled for another workspace. Nothing was sent.');
      }
      if (o.isDenied(app, typeof config.hostApp === 'string' ? config.hostApp : null)) {
        throw new DesktopRefusedError('DESKTOP_APP_DENIED', `${quoted(app)} is on the desktop deny-list: it is never read or pressed, whatever the rules say. Nothing was sent.`);
      }
      const rules = o.store.readRules({ app, workspaceId: ws });
      if (!rules || typeof rules !== 'object' || !Array.isArray(rules.actionClasses) || rules.actionClasses.length !== 0) {
        throw new DesktopRefusedError('POLICY_UNREADABLE', 'the rules carry actionClasses, which this slice does not read (every act is asked about). Nothing was sent.');
      }
      const names = rules.allowedElementNames;
      if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === 'string' && n.length > 0)) {
        throw new DesktopRefusedError('POLICY_UNREADABLE', 'the rules list no element names. Nothing was sent.');
      }
      return { actionClasses: [], policy: { allowedElementNames: [...(names as string[])] } };
    },
  };
}

// ---- computer_use.act, narrowed ------------------------------------------------------------------------------------

/** The verbs this slice covers (2.2 step 4): no `type`, whose value a person could not see on the card. */
export const DESKTOP_ACT_VERBS = ['click', 'check', 'uncheck', 'select'] as const;

/**
 * The narrowed args schema (2.2 step 4, R5-B2). `address: z.never().optional()`: a call without an address passes, a
 * call with one is refused (`.omit` would silently strip it instead, and `z.never()` alone refuses every call).
 * `policy` and `reversibility` stay the library's own `never` fields. Tier 1 only: ref, perceivedRole and
 * perceivedName are required non-empty strings (2.9), so an unnamed element can never be resolved.
 */
export const DesktopActArgsSchema = ComputerUseActArgsSchema.extend({
  verb: z.enum(DESKTOP_ACT_VERBS),
  ref: z.string().min(1),
  perceivedRole: z.string().min(1),
  perceivedName: z.string().min(1),
  address: z.never({ error: 'address is not in this slice: name the element by ref, perceivedRole and perceivedName' }).optional(),
});

/** Added to the library's description (2.3 item 7, R3-m5, I16b). */
export const DESKTOP_ACT_DESCRIPTION_EXTRA = ' Pressing the same control twice in one run with identical arguments is answered as `replayed` and not '
  + 'pressed again; to press it again change `expectedEffect` to the state you now expect (for example the display after '
  + 'the second press). Verbs here: click, check, uncheck, select (no typing). Name the element by ref with its '
  + 'perceivedRole and perceivedName exactly as computer_use.snapshot prints them (all three required; no address). '
  + 'Every act asks the person first.';

/**
 * The driver's JSON schema of the act (2.3 item 7, R6-m2): the narrowed schema without `workspaceId` (the gateway
 * scopes it from the run before parsing), and without the fields nobody can fill (`address`, `policy`,
 * `reversibility`: each is refused when sent). Validation still uses the zod schema, which sees the scoped workspaceId.
 */
export function desktopActParametersJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(DesktopActArgsSchema.omit({ workspaceId: true })) as unknown as Record<string, unknown>;
  delete schema.$schema;
  const properties = { ...((schema.properties ?? {}) as Record<string, unknown>) };
  for (const hidden of ['address', 'policy', 'reversibility', 'stepId']) delete properties[hidden];
  return { ...schema, properties };
}

/**
 * Re-registers computer_use.act (2.3 item 7) with the narrowed schema, the extended description and its own
 * parametersJsonSchema. `requireRun` (the governance source's) runs first in the precheck and the handler, so a call
 * with no desktop run is DESKTOP_NO_RUN with nothing read or spawned.
 */
export function narrowedActTool(
  lib: ToolDefinition<ComputerUseActArgs>,
  o: { requireRun?: () => void } = {},
): ToolDefinition<ComputerUseActArgs> {
  if (lib?.name !== COMPUTER_USE_ACT_TOOL_NAME) throw new Error(`narrowedActTool wraps ${COMPUTER_USE_ACT_TOOL_NAME} only`);
  const requireRun = o.requireRun ?? (() => undefined);
  const before = lib.beforeApproval;
  return {
    ...lib,
    description: `${lib.description}${DESKTOP_ACT_DESCRIPTION_EXTRA}`,
    argsSchema: DesktopActArgsSchema as unknown as ToolDefinition<ComputerUseActArgs>['argsSchema'],
    parametersJsonSchema: desktopActParametersJsonSchema() as ToolDefinition<ComputerUseActArgs>['parametersJsonSchema'],
    beforeApproval: async (args, context) => {
      requireRun();
      if (before) await before(args, context);
    },
    handler: async (input) => {
      requireRun();
      return lib.handler(input);
    },
  };
}

// ---- computer_use.snapshot, guarded --------------------------------------------------------------------------------

/**
 * Re-registers computer_use.snapshot (2.3 item 6, R3-m1): a returned `{status:'refused'}` is thrown as
 * `SNAPSHOT_REFUSED: <code>: ...` and `{status:'unavailable'}` as `SNAPSHOT_UNAVAILABLE: ...`, because a returned
 * refusal is a `success` the sink would sign as an allowed read. Any other non-ok shape is thrown as unavailable
 * (fail closed). `requireRun` first: no desktop run is DESKTOP_NO_RUN, nothing read.
 */
export function guardedSnapshotTool<T extends Record<string, unknown>>(
  lib: ToolDefinition<T>,
  o: { requireRun?: () => void } = {},
): ToolDefinition<T> {
  const requireRun = o.requireRun ?? (() => undefined);
  return {
    ...lib,
    handler: async (input) => {
      requireRun();
      const result = (await lib.handler(input)) as AgentDesktopSnapshotResult;
      if (!result || typeof result !== 'object') throw new DesktopRefusedError('SNAPSHOT_UNAVAILABLE', 'the snapshot returned nothing readable');
      if (result.status === 'refused') throw new DesktopRefusedError('SNAPSHOT_REFUSED', `${result.code}: ${result.reason}`);
      if (result.status !== 'ok') {
        throw new DesktopRefusedError('SNAPSHOT_UNAVAILABLE', result.status === 'unavailable' ? result.reason : 'the snapshot returned no screen');
      }
      return result;
    },
  };
}

// ---- the capture-leg deny check ------------------------------------------------------------------------------------

export interface ReportedApp {
  requested: string;
  reported: string;
  /**
   * -addendum-1 A1a: the app's identity as the OS reports it (bundle id, checked by the code signature), or
   * `unreadable`. Absent until A1b's harness step reads it (`carryIdentity` in computer-use/app-identity.ts puts it
   * here); nothing reads it on the press path yet.
   */
  identity?: AppIdentity;
}

export type DeniedCaptureAdapter = AgentDesktopAdapter & { lastReportedApp(): ReportedApp | null };

/**
 * The deny-list at the capture leg (2.6, R2-m7, R3-M3, R4-M2), around `capture` ONLY: the requested name is checked
 * before anything is spawned or read, and the app name the OS layer reports (`capturedApp`) after the read and before
 * the tree is returned, so an alias (`term` for Terminal) is refused too. A denied reported app also forgets the
 * adapter's bound capture, so no press can bind to that tree. `perform` is not wrapped: it carries no app name and
 * needs a gate receipt, which only an allowed snapshot can produce.
 *
 * The decorator is applied to the adapter instance itself (its `capture` is replaced), because the library's act and
 * snapshot tools serialise on the instance and call `beginGovernedCall`/`dispositions`/`perform` on it.
 * `isDenied` closes over the recorded host app (the caller reads config.json for it).
 */
export function createCaptureDeny(adapter: AgentDesktopAdapter, o: { isDenied: (app: string) => boolean }): DeniedCaptureAdapter {
  if (typeof o?.isDenied !== 'function') throw new Error('createCaptureDeny needs isDenied');
  const original = adapter.capture.bind(adapter);
  let last: ReportedApp | null = null;
  const capture: AgentDesktopAdapter['capture'] = async (app) => {
    last = null;
    if (o.isDenied(app)) {
      throw new DesktopRefusedError('DESKTOP_APP_DENIED', `${quoted(app)} is on the desktop deny-list: it is never read or pressed. Nothing was sent.`);
    }
    const raw = await original(app);
    if (raw && o.isDenied(raw.app)) {
      // Fail closed: the adapter keeps the last capture for `perform`; a denied app's tree must not be the one.
      (adapter as unknown as { last: unknown }).last = null;
      throw new DesktopRefusedError('DESKTOP_APP_DENIED', `the app the OS reported for ${quoted(app)} is on the desktop deny-list: it is never read or pressed. Nothing was sent.`);
    }
    if (raw) last = { requested: app, reported: raw.app };
    return raw;
  };
  adapter.capture = capture;
  return Object.assign(adapter, { lastReportedApp: (): ReportedApp | null => last });
}

// ---- the runtime: one client, one adapter, two tools ---------------------------------------------------------------

export interface DesktopRuntimeOptions {
  env?: Record<string, string | undefined>;
  /** Appends to the harness log; tests pass a collecting log (2.3, R2-m4). */
  log?: (message: string) => void;
  /** The verified realpath from config.json (2.1). The client is built now and spawns nothing until the first call. */
  binPath: string;
  governance: ComputerUseGovernanceSource;
  /** The deny-list for the capture leg (closes over the recorded host app). */
  isDenied: (app: string) => boolean;
  /** The governance source's `requireRun` (DESKTOP_NO_RUN before anything is read). */
  requireRun?: () => void;
  /** Tests: the client, so the fake server is spawned instead of the binary. */
  client?: (binPath: string) => AgentDesktopClient;
}

export interface DesktopRuntime {
  client: AgentDesktopClient;
  adapter: DeniedCaptureAdapter;
  /** What the adapter was built with (the library's own functions, I28). */
  maxDepth: number;
  settle: SettleOptions | undefined;
  act: ToolDefinition<ComputerUseActArgs>;
  snapshot: ToolDefinition<Record<string, unknown>>;
  lastReportedApp(): ReportedApp | null;
  /**
   * -addendum-1 A1b: one fresh capture of `app` through the deny-checked adapter, as the raw tree (every node, every
   * ancestor) that probation judges. A read: nothing is pressed. Null when the app has no readable window.
   */
  wholeCapture(app: string): Promise<{ app: string; root: RawElement } | null>;
  /** Kills the agent-desktop child and waits (run end, disable, binary change, harness stop; R5-m2, I48). */
  dispose(): Promise<void>;
}

/**
 * Builds the CLI's desktop tools exactly as the SDK builds them (agent-desktop.registration.ts): one client, the
 * adapter with `maxDepth: agentDesktopSnapshotDepth(env, log)` and `settle: agentDesktopSettle(env, log)` (I28), the
 * library act and snapshot factories, then the CLI's narrowing and guard. No autonomy store (2.3 item 5).
 */
export function createDesktopRuntime(o: DesktopRuntimeOptions): DesktopRuntime {
  if (typeof o?.binPath !== 'string' || o.binPath === '') throw new Error('createDesktopRuntime needs binPath');
  if (!o.governance || typeof o.governance.load !== 'function') throw new Error('createDesktopRuntime needs a governance source');
  const env = o.env ?? process.env;
  const log = o.log ?? ((message: string) => console.error(message));
  const client = o.client ? o.client(o.binPath) : new AgentDesktopClient({ command: o.binPath });
  const maxDepth = agentDesktopSnapshotDepth(env, log);
  const settle = agentDesktopSettle(env, log);
  const adapter = createCaptureDeny(new AgentDesktopAdapter(client, { maxDepth }), { isDenied: o.isDenied });
  const requireRun = o.requireRun;
  // A read-only step tap, only when SCARLOOP_A68_TAP names a directory (off by default; changes no behaviour).
  const stepTap = stepTapFromEnv(env, log);
  const act = narrowedActTool(
    createAgentDesktopActTool({ adapter, governance: o.governance, ...(settle ? { settle } : {}), ...(stepTap ? { observer: stepTap } : {}) }),
    { requireRun },
  );
  const snapshot = guardedSnapshotTool(
    createAgentDesktopSnapshotTool({ adapter, governance: o.governance }) as unknown as ToolDefinition<Record<string, unknown>>,
    { requireRun },
  );
  return {
    client, adapter, maxDepth, settle, act, snapshot,
    lastReportedApp: () => adapter.lastReportedApp(),
    wholeCapture: async (app: string) => {
      const raw = await adapter.capture(app);
      return raw ? { app: raw.app, root: raw.root } : null;
    },
    dispose: () => client.dispose(),
  };
}

// ---- U4b: what createLocalGateway's `desktop` option carries, and the run-wrapper slot ----------------------------

/** The desktop tools' names start with this; the wrappers that must leave them alone test it (design 2.3, R2-M8). */
export const DESKTOP_TOOL_PREFIX = 'computer_use.';
export const isDesktopTool = (toolName: string): boolean => typeof toolName === 'string' && toolName.startsWith(DESKTOP_TOOL_PREFIX);

let processApprovalKey: Uint8Array | null = null;
/**
 * The approval binding key of the desktop gateway (2.3 item 3): 32 random bytes, made once per process. A restart
 * makes a new key, so no stored yes outlives the process (a lost record authorises nothing).
 */
export function desktopApprovalKey(): Uint8Array {
  if (!processApprovalKey) processApprovalKey = randomBytes(32);
  return processApprovalKey;
}

/** createLocalGateway's `desktop` option (design 2.3): given only on a `--desktop` driven run. */
export interface LocalDesktopOption {
  /** createDesktopRuntime's tools (the narrowed act and the guarded snapshot), and the OS-reported app for the card. */
  runtime: Pick<DesktopRuntime, 'act' | 'snapshot'> & Partial<Pick<DesktopRuntime, 'lastReportedApp'>>;
  /** The file-backed governance source the tools were built with; the gateway's table facts read the same one. */
  governance: ComputerUseGovernanceSource;
  /** The gateway's approval store (only the desktop wrapper resolves approvals, and only for computer_use.*). */
  approvalStore: BoundedApprovalStore;
  wrapper?: DesktopWrapperOptions;
}

/**
 * Where the desktop wrapper sits in `runToolsWrappers` (array order, first = innermost; design 2.3, R2-M8): second,
 * directly after checkpointSteps, so the checkpoint stays innermost and every other wrapper (ask, rehearse, monitor,
 * team, secret handle, write guard) sits outside it and sees only its final result. Index 1 when checkpoints are on,
 * 0 when they are off (still directly inside everything else).
 */
export const DESKTOP_WRAPPER_POSITION = 1;

/** Puts the desktop wrapper at its position (DESKTOP_WRAPPER_POSITION); `wrappers` is the chain without it. */
export function placeDesktopWrapper<T>(wrappers: readonly T[], desktop: T | null, checkpointOn: boolean): T[] {
  if (!desktop) return [...wrappers];
  const at = checkpointOn ? DESKTOP_WRAPPER_POSITION : 0;
  return [...wrappers.slice(0, at), desktop, ...wrappers.slice(at)];
}

// The desktop run wrapper itself (2.4 steps 5 and 7, U5) lives in desktop-wrapper.ts: the `type`/`address`/consent
// refusals, the person's question, the yes, the withdrawal in a `finally`, and the driver's view.
export {
  desktopWrapper, desktopCard, desktopActView, cardQuote, approvalCode, approvalRefusalText,
  DESKTOP_ASK_TIMEOUT_MS, ACT_BUDGET_MS, DESKTOP_VERB_NOT_IN_SLICE, DESKTOP_ADDRESS_NOT_IN_SLICE, DESKTOP_CONSENT_NAME,
  APPROVAL_NOT_PENDING, DESKTOP_PERSON_DECLINED, DESKTOP_CARD_MAX_CHARS, DESKTOP_VIEW_REASON_MAX_CHARS,
  DESKTOP_CARD_FIXED_LINE, DESKTOP_CARD_LABELS, DESKTOP_SAID,
} from './desktop-wrapper.js';
export type { DesktopWrapperOptions, DesktopWrapperStats, DesktopAskView, PersonAsk, DesktopActView } from './desktop-wrapper.js';
