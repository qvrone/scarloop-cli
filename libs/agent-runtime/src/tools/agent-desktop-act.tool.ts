import { z } from 'zod';
import type { ReadBackVerdict, ToolDefinition } from '../types.js';
import type { ToolGateway } from '../gateway.js';
import type { AutonomyStore } from '../autonomy.js';
import { ToolExecutionError, ToolValidationError } from '../errors.js';
import { logSafeError } from '../guard/log-safe.js';
import type { PerformGovernedActionResult } from '../computer-use/act.js';
import { buildSnapshot, effectSnapshotOptions, renderForModel } from '../computer-use/snapshot.js';
import { verifyEffect, type ExpectedEffect } from '../computer-use/verify.js';
import { resolveActionTarget } from '../computer-use/gate.js';
import { checkPersonOnly } from '../computer-use/browser/contract.js';
import { AccessibilityPermissionError } from '../computer-use/adapters/macos.js';
import {
  AgentDesktopNotDeliveredError,
  AgentDesktopRetryRefusedError,
  AgentDesktopTransportFailedError,
  combineOutcome,
  createAgentDesktopPerform,
  type AgentDesktopActResult,
  type AgentDesktopAdapter,
} from '../computer-use/adapters/agent-desktop.js';
import {
  COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE,
  COMPUTER_USE_DESKTOP_TABLE,
  DESKTOP_ACT_REVERSIBLE_TOOL,
  DESKTOP_CLASS_NOT_REVERSIBLE,
  DESKTOP_RULE_MISSING,
  desktopClassReversible,
  desktopRuleCoverage,
} from '../computer-use/desktop-rules.js';
import { confirmedDesktopProof, type ActEvidenceMarker } from '../computer-use/desktop-act-evidence.js';
import {
  comparePrediction,
  desktopActionKey,
  desktopStateKey,
  type DesktopKeyHash,
  type DesktopWorldModelErrorCode,
  type DesktopWorldModelPort,
  type DesktopWorldModelQuery,
  type DesktopWorldModelResult,
} from '../computer-use/desktop-world-model.js';
import type { Snapshot, SnapshotElement, TreeAdapter } from '../computer-use/types.js';
import type { CommittedAction, PerformAction, SettleOptions } from '../computer-use/verify-act.js';
import {
  COMPUTER_USE_ACT_TOOL_NAME,
  createComputerUseActTool,
  loadGovernance,
  type ComputerUseActArgs,
  type ComputerUseGovernanceSource,
} from './computer-use.tool.js';

/**
 * CU-AD step 2 — agent-desktop actions are `computer_use.act` calls through
 * `ToolGateway.invoke`, not a second tool beside it.
 *
 * This is `createComputerUseActTool` (same name, same `high_risk`/`terminal`
 * outer ladder, same sensitive-args contract, same server-side policy and
 * reversibility classification, same Stage 4 gate and receipt) with the
 * agent-desktop adapter and perform plugged in, plus one thing the generic tool
 * cannot know: agent-desktop's own `disposition`. The handler combines it with
 * the fresh-snapshot read-back (`combineOutcome`) and maps "nothing was sent"
 * and "a repeat was refused" to DATA, never to a silent success.
 *
 * Every use of one adapter is serialised (act, its gateway read-back, and
 * `computer_use.snapshot`): the disposition ledger and the "last capture" the
 * perform binds to belong to one call at a time, so a read cannot replace the
 * capture an act is about to bind to.
 */
export interface AgentDesktopToolDependencies {
  adapter: AgentDesktopAdapter;
  governance: ComputerUseGovernanceSource;
  autonomyStore?: AutonomyStore;
  /** Predict-only world model (desktop-world-model.ts), behind AGENT_DESKTOP_WORLD_MODEL. Absent: today's act exactly. */
  worldModel?: AgentDesktopWorldModelDeps;
  /** Bounded read-only wait for a slow screen (verify-act.ts `settle`). Absent: one read after the act. */
  settle?: SettleOptions;
  /**
   * A read-only observer, told once after each act. Absent (the default, and the only product setting): today's act
   * exactly. It is handed copies, never awaited into the act, and anything it throws is dropped, so it can change
   * nothing the act does or returns (agent-desktop-observer.spec.ts runs the same act with and without it).
   */
  observer?: AgentDesktopActObserver;
}

/** What an observer is told after one act. Every field is a copy; changing it changes nothing. */
export interface AgentDesktopActObservation {
  args: ComputerUseActArgs;
  /** The screen as the act's own last capture before the perform saw it (undefined when no perform happened). */
  before: Snapshot | undefined;
  /** The act's own last capture after the perform (the read-back), when there was one. */
  after: Snapshot | undefined;
  result: AgentDesktopActResult;
}
export type AgentDesktopActObserver = (observation: AgentDesktopActObservation) => void | Promise<unknown>;

export interface AgentDesktopWorldModelDeps {
  port: DesktopWorldModelPort;
  hash: DesktopKeyHash;
  /** Bound on EACH port call; past it the act returns with prediction 'error' WORLD_MODEL_TIMEOUT. Default 2,000 ms. */
  timeoutMs?: number;
  log?: (message: string) => void;
}

export const AGENT_DESKTOP_SNAPSHOT_TOOL_NAME = 'computer_use.snapshot';
/** Past this the agent loop shows the model a 500-character preview (DEFAULT_SPILL_CHARS 4,000 over the whole result). */
export const AGENT_DESKTOP_SCREEN_MAX_CHARS = 3_000;
/** The cut of a `text` read (code reads it, no model sees it). */
export const AGENT_DESKTOP_TEXT_MAX_CHARS = 30_000;

const queues = new WeakMap<AgentDesktopAdapter, Promise<unknown>>();

/** One adapter, one call at a time, whichever tool makes it. */
function serialised<T>(adapter: AgentDesktopAdapter, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(adapter) ?? Promise.resolve()).then(run, run);
  queues.set(adapter, next.catch(() => undefined));
  return next;
}

/**
 * macOS Accessibility is not granted to the process running Scarloop. A refusal, thrown so the gateway records a
 * failure (never a success), with a stable code the model and the audit row both carry. Granting it is the
 * owner's step: nothing here opens System Settings or a permission prompt.
 */
export class AgentDesktopAccessibilityError extends ToolExecutionError {
  readonly code = 'ACCESSIBILITY_NOT_GRANTED';
  constructor(toolName: string) {
    super(`AGENT_DESKTOP_REFUSED ACCESSIBILITY_NOT_GRANTED: ${toolName} cannot read or act on the desktop because macOS `
      + 'Accessibility is not granted to the process running Scarloop; the owner grants it in System Settings. Nothing was sent.');
    this.name = 'AgentDesktopAccessibilityError';
  }
}

/** The act names a ref the current snapshot does not resolve to the perceived role and name (the gate's own rule). */
export const DESKTOP_REF_UNRESOLVED = 'DESKTOP_REF_UNRESOLVED';
/** The snapshot that checks the ref could not be taken, so the call cannot be shown to be runnable. */
export const DESKTOP_SNAPSHOT_UNAVAILABLE = 'DESKTOP_SNAPSHOT_UNAVAILABLE';
/**
 * F2 (tier 1): the element the ref resolves to is the person's own (a password or secure field, a one-time code, a
 * key, a payment or a terms/consent control; `checkPersonOnly`). Refused before any approvals row, so nobody is asked
 * to approve what the handler would refuse PERSON_ONLY anyway. The handler's own PERSON_ONLY stays the last line, and
 * is the only one for a tier-2 (`address`) call.
 */
export const DESKTOP_PERSON_ONLY = 'DESKTOP_PERSON_ONLY';

/**
 * Round 11 (live 2026-11-10: `e3` passed for `@e3`, approved, then refused STALE_REF). Before an approvals row
 * exists, and again before an approved call runs, a tier-1 call's ref is resolved on a FRESH snapshot with the
 * gate's own resolution (`resolveActionTarget`, the function `evaluateGate` uses), so nobody is asked to approve
 * a call the gate will refuse. Refused, never normalised. A read only: serialised like every adapter use, it never
 * opens a governed call (`beginGovernedCall`) and records no disposition. The gate's check in the handler stays
 * the last line. Tier 2 (`address`, no ref) is not prechecked here; the gate resolves it in the handler.
 * Returns the element the ref resolved to (undefined for tier 2), so the person-only check reads the same
 * snapshot: one fresh capture per `beforeApproval`, as before.
 */
async function checkRefResolves(adapter: AgentDesktopAdapter, args: ComputerUseActArgs): Promise<SnapshotElement | undefined> {
  if (args.ref === undefined) return undefined;
  const notAsked = `${COMPUTER_USE_ACT_TOOL_NAME} was not asked for approval and not made`;
  let raw: Awaited<ReturnType<AgentDesktopAdapter['capture']>>;
  try {
    raw = await serialised(adapter, () => adapter.capture(args.app));
  } catch (error) {
    if (error instanceof AccessibilityPermissionError) throw new AgentDesktopAccessibilityError(COMPUTER_USE_ACT_TOOL_NAME);
    throw new ToolValidationError(`${DESKTOP_SNAPSHOT_UNAVAILABLE}: ${notAsked}: the snapshot of ${JSON.stringify(args.app)} that checks `
      + `${JSON.stringify(args.ref)} could not be taken (${error instanceof Error ? error.message : String(error)}). Nothing was sent.`);
  }
  if (!raw) {
    throw new ToolValidationError(`${DESKTOP_SNAPSHOT_UNAVAILABLE}: ${notAsked}: ${JSON.stringify(args.app)} has no readable window, or its tree `
      + `came back incomplete, so ${JSON.stringify(args.ref)} could not be checked. Nothing was sent.`);
  }
  // Built exactly as the handler builds it (computer-use.tool.ts), so both resolve the same element.
  const target = resolveActionTarget(buildSnapshot(raw), {
    verb: args.verb,
    ref: args.ref,
    perceivedRole: args.perceivedRole,
    perceivedName: args.perceivedName ?? null,
    address: args.address,
    reversibility: 'terminal',
  });
  if (target.ok === false) {
    throw new ToolValidationError(`${DESKTOP_REF_UNRESOLVED}: ${notAsked}: ${target.refusal.code} ${target.refusal.reason}. Nothing was sent. `
      + `Pass refs exactly as ${AGENT_DESKTOP_SNAPSHOT_TOOL_NAME} prints them (for example @e3), with that element's role and name.`);
  }
  return target.element;
}

/** F2, tier 1: the resolved element is the person's own. Same rule as the handler's PERSON_ONLY (act.ts). */
function refusePersonOnly(args: ComputerUseActArgs, element: SnapshotElement | undefined): void {
  if (element === undefined) return;
  const personOnly = checkPersonOnly(args.verb, element);
  if (personOnly !== null) {
    throw new ToolValidationError(`${DESKTOP_PERSON_ONLY}: ${COMPUTER_USE_ACT_TOOL_NAME} was not asked for approval and not made: `
      + `${personOnly.code} ${personOnly.detail}. Nothing was sent. This is the person's step, not the agent's.`);
  }
}

const selectorText = (effect: ExpectedEffect) => `${effect.selector.role} ${effect.selector.name === null ? '(unnamed)' : JSON.stringify(effect.selector.name)}`;

/**
 * Agent-written desktop rules (desktop-act-evidence.ts): the element the gate resolved and acted on, and the declared
 * effect's verdict on the snapshot taken just before the one perform, from the handler's own result. Undefined when
 * the result does not hold a performed action.
 */
function evidenceMarkerOf(result: PerformGovernedActionResult | undefined): ActEvidenceMarker | undefined {
  if (!result || result.performed !== true) return undefined;
  const el = result.approvedElement;
  if (!el || typeof el.role !== 'string' || !Array.isArray(el.path)) return undefined;
  return { v: 1, role: el.role, name: el.name, path: [...el.path], before: result.outcome.beforeVerdict ?? 'unknown' };
}

/**
 * 'writes_require_readback' for the desktop: the gateway's own verdict, signed into the audit row. Never more than
 * the handler claimed: only a `verified` call is read again, by a FRESH, independent capture checked against the
 * declared effect. The proof names the effect's kind and selector, never a typed value. A confirmed proof also
 * carries the acted element and the before-verdict (desktop-act-evidence.ts), so the signed row is evidence a desktop
 * rule proposal can be checked against.
 */
async function readBackDesktop(adapter: AgentDesktopAdapter, args: ComputerUseActArgs, result: unknown): Promise<ReadBackVerdict> {
  const r = (result ?? {}) as { status?: unknown; code?: unknown; verifiedBy?: unknown; result?: PerformGovernedActionResult };
  if (r.status === 'refused') {
    const code = r.result && r.result.performed === false ? r.result.refusal.code : 'REFUSED';
    return { status: 'not_found', proof: `refused ${code}: nothing was sent to agent-desktop` };
  }
  if (r.status === 'not_delivered') {
    return { status: 'not_found', proof: `agent-desktop did not deliver the action (${String(r.code ?? 'not_delivered')})` };
  }
  if (r.status !== 'verified') {
    return { status: 'unreadable', proof: `outcome unknown (${String(r.code ?? 'OUTCOME_UNKNOWN')}): not confirmed` };
  }
  const raw = await serialised(adapter, () => adapter.capture(args.app));
  if (!raw) return { status: 'unreadable', proof: `fresh agent-desktop snapshot of ${JSON.stringify(args.app)} unavailable` };
  // Judged as the handler judged it: unpruned, so an effect on plain text can be read back.
  const fresh = buildSnapshot(raw, effectSnapshotOptions());
  const { verdict } = verifyEffect(fresh, fresh, args.expectedEffect);
  const what = `${args.expectedEffect.kind} on ${selectorText(args.expectedEffect)}`;
  // Names the case that made the handler say verified (observed_transition: agent-desktop did not verify this
  // delivery itself), then the evidence marker.
  if (verdict === 'matched') {
    const verifiedBy = r.verifiedBy === 'observed_transition' ? 'observed_transition' : 'delivery_and_readback';
    return { status: 'confirmed', proof: confirmedDesktopProof({ app: args.app, effect: args.expectedEffect, verifiedBy, marker: evidenceMarkerOf(r.result) }) };
  }
  if (verdict === 'mismatched') return { status: 'differs', proof: `fresh agent-desktop snapshot of ${JSON.stringify(args.app)}: ${what} does not hold` };
  return { status: 'unreadable', proof: `fresh agent-desktop snapshot of ${JSON.stringify(args.app)}: ${what} cannot be decided` };
}

type RawCapture = Awaited<ReturnType<TreeAdapter['capture']>>;
type Bounded<T> = { ok: true; value: T } | { ok: false; timedOut: boolean; error: unknown };
const TIMED_OUT = Symbol('world-model-timeout');

/** One port call, bounded, as data: it never throws and never outlives `ms`. */
async function bounded<T>(run: () => Promise<T>, ms: number): Promise<Bounded<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(TIMED_OUT), ms);
      timer.unref?.();
    });
    return { ok: true, value: await Promise.race([Promise.resolve().then(run), timeout]) };
  } catch (error) {
    return { ok: false, timedOut: error === TIMED_OUT, error };
  } finally {
    clearTimeout(timer);
  }
}

type Predicted = { ok: true; query: DesktopWorldModelQuery; predictedState?: string } | { ok: false; code: DesktopWorldModelErrorCode; fromState?: string };

/**
 * Predict-only world model, per call. It reuses the act's OWN captures (no extra read): the base tool is built with a
 * forwarding adapter and perform, so this sees the last capture before the one perform (the re-gate's, which the
 * receipt was minted on) and the last capture after it (the read-back, or the reconcile read). Asked when the perform
 * starts, in a microtask (the perform is not waited for and not delayed by the port); observed after the act. It
 * decides nothing: the act's value is returned with `worldModel` added, or unchanged.
 */
class WorldModelTap {
  private lastBefore: RawCapture | undefined;
  private after: RawCapture | undefined;
  private performs = 0;
  private prediction: Promise<Predicted> | undefined;

  constructor(private readonly wm: AgentDesktopWorldModelDeps, private readonly scope: { workspaceId: string; app: string }) {}

  captured(raw: RawCapture): void {
    if (this.performs === 0) this.lastBefore = raw;
    else this.after = raw;
  }

  performing(action: CommittedAction): void {
    this.performs += 1;
    if (this.performs !== 1) return;
    const from = this.lastBefore;
    this.prediction = Promise.resolve()
      .then(() => this.predict(from, action))
      .catch((error: unknown) => this.failed('WORLD_MODEL_PREDICT_FAILED', error));
  }

  private get timeoutMs(): number {
    const ms = this.wm.timeoutMs;
    return typeof ms === 'number' && ms > 0 ? ms : 2_000;
  }

  private failed<T extends DesktopWorldModelErrorCode>(code: T, error: unknown, fromState?: string): { ok: false; code: T; fromState?: string } {
    // The error's name only; a port's message can carry a row, a path or a connection string.
    const why = error === TIMED_OUT ? 'timed out' : logSafeError(error);
    (this.wm.log ?? ((m: string) => console.warn(m)))(`[desktop-world-model] ${code} (${this.scope.app}): ${why}. The act is unchanged.`);
    return { ok: false, code, ...(fromState !== undefined ? { fromState } : {}) };
  }

  private stateKey(raw: RawCapture): string {
    // Built as the read-back judges (unpruned, redacted), so plain text on the screen is part of the state.
    return desktopStateKey(buildSnapshot(raw!, effectSnapshotOptions()), this.wm.hash);
  }

  private async predict(from: RawCapture | undefined, action: CommittedAction): Promise<Predicted> {
    if (!from) return this.failed('WORLD_MODEL_NO_SNAPSHOT', 'no capture before the perform');
    let query: DesktopWorldModelQuery;
    try {
      query = {
        workspaceId: this.scope.workspaceId,
        app: this.scope.app,
        fromState: this.stateKey(from),
        actionKey: desktopActionKey(
          { verb: action.verb, value: action.payload },
          { role: action.target.role, name: action.target.name ?? null, path: action.target.path ?? [] },
          this.wm.hash,
        ),
      };
    } catch (error) {
      return this.failed('WORLD_MODEL_KEY_FAILED', error);
    }
    const r = await bounded(() => this.wm.port.predict(query), this.timeoutMs);
    if (r.ok === false) return this.failed(r.timedOut ? 'WORLD_MODEL_TIMEOUT' : 'WORLD_MODEL_PREDICT_FAILED', r.error, query.fromState);
    return { ok: true, query, ...(typeof r.value === 'string' ? { predictedState: r.value } : {}) };
  }

  /** After the act: refused / not delivered / nothing performed → undefined (nothing recorded, nothing added). */
  async settle(value: AgentDesktopActResult): Promise<DesktopWorldModelResult | undefined> {
    if (value.status === 'refused' || value.status === 'not_delivered' || !this.prediction) return undefined;
    const p = await this.prediction;
    if (p.ok === false) return { prediction: 'error', code: p.code, ...(p.fromState !== undefined ? { fromState: p.fromState } : {}) };
    const { query } = p;
    const predicted = p.predictedState !== undefined ? { predictedState: p.predictedState } : {};
    let observedState: string | undefined;
    // An edge only for a verified act, and `verified` means exactly one delivery (combineOutcome).
    if (value.status === 'verified' && this.performs === 1) {
      if (!this.after) return this.error(this.failed('WORLD_MODEL_NO_SNAPSHOT', 'no capture after the perform', query.fromState));
      try {
        observedState = this.stateKey(this.after);
      } catch (error) {
        return this.error(this.failed('WORLD_MODEL_KEY_FAILED', error, query.fromState));
      }
    }
    const outcome = observedState !== undefined ? comparePrediction(p.predictedState, observedState) : 'not_observed';
    const r = await bounded(
      () => this.wm.port.observe({ ...query, ...predicted, ...(observedState !== undefined ? { observedState } : {}), outcome }),
      this.timeoutMs,
    );
    if (r.ok === false) return this.error(this.failed(r.timedOut ? 'WORLD_MODEL_TIMEOUT' : 'WORLD_MODEL_OBSERVE_FAILED', r.error, query.fromState));
    if (outcome === 'not_observed' || observedState === undefined) return { prediction: 'not_observed', fromState: query.fromState, ...predicted };
    return { prediction: outcome, fromState: query.fromState, ...predicted, observedState, conflict: r.value?.conflict === true };
  }

  private error(f: { code: DesktopWorldModelErrorCode; fromState?: string }): DesktopWorldModelResult {
    return { prediction: 'error', code: f.code, ...(f.fromState !== undefined ? { fromState: f.fromState } : {}) };
  }
}

/** One observation, copies only, never throwing, never awaited. */
function notifyObserver(
  observer: AgentDesktopActObserver,
  args: ComputerUseActArgs,
  seen: { before?: RawCapture; after?: RawCapture },
  value: AgentDesktopActResult,
): void {
  try {
    const snapshot = (raw: RawCapture | undefined): Snapshot | undefined => (raw ? buildSnapshot(raw, effectSnapshotOptions()) : undefined);
    const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
    const returned = observer({ args: copy(args), before: snapshot(seen.before), after: snapshot(seen.after), result: copy(value) });
    if (returned && typeof (returned as Promise<unknown>).catch === 'function') (returned as Promise<unknown>).catch(() => undefined);
  } catch {
    // An observer never changes an act.
  }
}

export function createAgentDesktopActTool(
  deps: AgentDesktopToolDependencies,
  /** Only for `createAgentDesktopActReversibleTool`; `computer_use.act` itself passes nothing. */
  variant: { autonomyToolName?: string; requireReversible?: boolean } = {},
): ToolDefinition<ComputerUseActArgs> {
  const wm = deps.worldModel;
  const obs = deps.observer;
  // The call (inside `serialised`) the forwarding adapter and perform report to; undefined between calls.
  let tap: WorldModelTap | undefined;
  let seen: { before?: RawCapture; after?: RawCapture; performs: number } | undefined; // The observer's own record
  const perform = createAgentDesktopPerform(deps.adapter);
  const tappedAdapter: TreeAdapter = {
    platform: deps.adapter.platform,
    capture: async (app) => {
      const raw = await deps.adapter.capture(app);
      tap?.captured(raw);
      if (seen) { if (seen.performs === 0) seen.before = raw ?? undefined; else seen.after = raw ?? undefined; }
      return raw;
    },
  };
  const tappedPerform: PerformAction = (action) => {
    tap?.performing(action);
    if (seen) seen.performs += 1;
    return perform(action);
  };
  const forwarding = wm !== undefined || obs !== undefined;
  const base = createComputerUseActTool({
    adapter: forwarding ? tappedAdapter : deps.adapter,
    perform: forwarding ? tappedPerform : perform,
    governance: deps.governance,
    autonomyStore: deps.autonomyStore,
    ...(deps.settle ? { settle: deps.settle } : {}),
    ...variant,
  });
  const act = async (input: Parameters<typeof base.handler>[0]): Promise<AgentDesktopActResult> => {
    deps.adapter.beginGovernedCall();
    try {
      const result = (await base.handler(input)) as PerformGovernedActionResult;
      return combineOutcome(result, deps.adapter.dispositions());
    } catch (error) {
      if (error instanceof AgentDesktopNotDeliveredError) {
        return { status: 'not_delivered', dispositions: [...deps.adapter.dispositions()], retry: error.disposition.retry, code: error.code };
      }
      if (error instanceof AgentDesktopRetryRefusedError) {
        return { status: 'OUTCOME_UNKNOWN', dispositions: [...deps.adapter.dispositions()], code: 'RETRY_REFUSED' };
      }
      if (error instanceof AgentDesktopTransportFailedError) {
        return { status: 'OUTCOME_UNKNOWN', dispositions: [...deps.adapter.dispositions()], code: 'TRANSPORT_FAILED' };
      }
      // Anything that fails AFTER a request may have landed (e.g. the read-back capture)
      // is an unknown outcome, reported as data so the model does not repeat it.
      if (deps.adapter.dispositions().some((d) => d.delivery !== 'not_delivered')) {
        return { status: 'OUTCOME_UNKNOWN', dispositions: [...deps.adapter.dispositions()], code: 'READBACK_FAILED' };
      }
      // Before anything was sent: no Accessibility is a coded refusal, never a silent success.
      if (error instanceof AccessibilityPermissionError) throw new AgentDesktopAccessibilityError(COMPUTER_USE_ACT_TOOL_NAME);
      throw error;
    }
  };
  // With no observer this IS `act`. With one, it tells the observer once, after the act, with copies; the act's own
  // value is returned untouched and nothing the observer does or throws can reach it.
  const observedAct = obs === undefined ? act : async (input: Parameters<typeof base.handler>[0]): Promise<AgentDesktopActResult> => {
    seen = { performs: 0 };
    try {
      const value = await act(input);
      notifyObserver(obs, input.args as ComputerUseActArgs, seen, value);
      return value;
    } finally {
      seen = undefined;
    }
  };
  return {
    ...base,
    description:
      'Performs ONE governed GUI action (click/type/select/check/uncheck) on a desktop app through agent-desktop (headless, '
      + `semantic accessibility), on an element from ${AGENT_DESKTOP_SNAPSHOT_TOOL_NAME}. Gated before perform and verified by a fresh `
      + 'snapshot after. Verified only when the read-back matches AND either agent-desktop verified the delivery itself, '
      + 'or the declared effect did not hold before the action and holds after it; otherwise OUTCOME_UNKNOWN.',
    vendor: 'agent-desktop',
    // The result carries elements read off another app's screen (the read-back's matches).
    trust: 'third_party',
    // Rule: the workspace's desktop rules decide every act (desktop-rules.ts). Its one allow row needs the owner's
    // desktop_governance row to cover the call, read by the gateway's facts reader for this table.
    governedBy: COMPUTER_USE_DESKTOP_TABLE,
    // Before any approvals row (and again before an approved call runs): an app or element no desktop rule covers, or
    // a ref the current snapshot does not resolve, is refused, so nobody is asked to approve a call that cannot run.
    // Coverage first: an app with no rules is not read at all. Then the element the ref resolved to, on that same
    // snapshot, must not be the person's own (DESKTOP_PERSON_ONLY).
    beforeApproval: async (args, context) => {
      const coverage = await desktopRuleCoverage(deps.governance, context.workspaceId, args);
      if (coverage.covered === false) {
        throw new ToolValidationError(`${DESKTOP_RULE_MISSING}: ${COMPUTER_USE_ACT_TOOL_NAME} was not asked for approval and not made: ${coverage.reason}. Nothing was sent.`);
      }
      const resolved = await checkRefResolves(deps.adapter, args as ComputerUseActArgs);
      refusePersonOnly(args as ComputerUseActArgs, resolved);
    },
    readBack: ({ args, result }) => readBackDesktop(deps.adapter, args, result),
    handler: (input) => {
      if (!wm) return serialised(deps.adapter, () => observedAct(input));
      const call = new WorldModelTap(wm, { workspaceId: input.context.workspaceId, app: input.args.app });
      // The desktop lock covers the act only; the port is awaited after it, bounded, and can only ADD `worldModel`.
      return serialised(deps.adapter, async () => {
        tap = call;
        try {
          return await observedAct(input);
        } finally {
          tap = undefined;
        }
      }).then(async (value): Promise<AgentDesktopActResult & { worldModel?: DesktopWorldModelResult }> => {
        const worldModel = await call.settle(value).catch((): DesktopWorldModelResult => ({ prediction: 'error', code: 'WORLD_MODEL_OBSERVE_FAILED' }));
        return worldModel ? { ...value, worldModel } : value;
      });
    },
  };
}

export const AGENT_DESKTOP_ACT_REVERSIBLE_TOOL_NAME = DESKTOP_ACT_REVERSIBLE_TOOL;

/**
 * DM-1 / DESKTOP-LEARNED-1: the handler's own fresh-snapshot read-back (`combineOutcome`), stated as `verification`
 * so the gateway's `readBackOutcome` (action-ladder.ts) counts it for this tool's ladder: `verified` is credit,
 * `OUTCOME_UNKNOWN` is a failed read-back (one level down, so a person is asked again). Refused and not delivered
 * say nothing: nothing was done. The gateway's own read-back still REPLACES this `verification` in the value the
 * model and the signed audit row see, so it can never make a confirmed row.
 */
function withLadderVerification(value: AgentDesktopActResult): AgentDesktopActResult & { verification?: { status: 'confirmed' | 'unknown'; proof: string } } {
  if (value.status === 'verified') return { ...value, verification: { status: 'confirmed', proof: `handler read-back matched (${value.verifiedBy})` } };
  if (value.status === 'OUTCOME_UNKNOWN') return { ...value, verification: { status: 'unknown', proof: `outcome unknown (${value.code ?? 'READBACK_NOT_MATCHED'})` } };
  return value;
}

/**
 * Agent-written desktop rules, Unit 3: `computer_use.act_reversible`, the click that may need no person. The same
 * handler chain as `computer_use.act` (rules, ref check, gate, receipt, native press, fresh read-back, signed row),
 * registered `reversible_write` / `reversible`, so the gateway's own ladder decides whether a person is asked: the
 * owner's autonomy level for THIS tool (3 acts alone inside caps, 2 asks, none set does not act). `computer_use.act`
 * is unchanged and still always asks.
 *
 * It refuses, before it touches the desktop, every action whose server-side class is not exactly `reversible`:
 *   - its table (`computer_use_desktop_reversible`) allows only when the rules cover the element AND every class
 *     row for (verb, role, name) is reversible (`desktopClassReversible`); otherwise blocked, nothing captured;
 *   - before a person is asked (level 2), the same fact, then the act's own coverage and ref checks;
 *   - in the handler, the class of the element the gate RESOLVED (with its path, so a container's terminal row
 *     applies) at the upfront gate and at every re-gate: anything but reversible refuses DESKTOP_NOT_REVERSIBLE
 *     before the perform.
 * Its undo is itself: the evidence that admitted the class showed a later governed act on the same element
 * returning the screen to where it was.
 */
export function createAgentDesktopActReversibleTool(deps: AgentDesktopToolDependencies): ToolDefinition<ComputerUseActArgs> {
  const act = createAgentDesktopActTool(deps, { autonomyToolName: DESKTOP_ACT_REVERSIBLE_TOOL, requireReversible: true });
  const actBeforeApproval = act.beforeApproval!;
  return {
    ...act,
    name: DESKTOP_ACT_REVERSIBLE_TOOL,
    description:
      `Like ${COMPUTER_USE_ACT_TOOL_NAME}, but only for an action this workspace's desktop rules class as reversible (the `
      + 'owner wrote it, or computer_use.propose_rule admitted it from verified evidence). It may run without asking a '
      + `person, as the owner's autonomy setting allows. Any other action is refused: use ${COMPUTER_USE_ACT_TOOL_NAME}.`,
    riskClass: 'reversible_write',
    reversibility: 'reversible',
    undo: { toolName: DESKTOP_ACT_REVERSIBLE_TOOL },
    governedBy: COMPUTER_USE_DESKTOP_REVERSIBLE_TABLE,
    handler: async (input) => withLadderVerification((await act.handler(input)) as AgentDesktopActResult),
    beforeApproval: async (args, context) => {
      if (!(await desktopClassReversible(deps.governance, context.workspaceId, args))) {
        throw new ToolValidationError(`${DESKTOP_CLASS_NOT_REVERSIBLE}: ${DESKTOP_ACT_REVERSIBLE_TOOL} was not asked for approval and not made: `
          + `the desktop rules do not class this action reversible. Nothing was sent. Use ${COMPUTER_USE_ACT_TOOL_NAME}.`);
      }
      await actBeforeApproval(args, context);
    },
  };
}

/**
 * `text: true`: the same read with plain text kept (`statictext`, Calculator's display), judged unpruned the way an
 * effect is (`effectSnapshotOptions`). Absent or false: today's read exactly. Refs printed by a `text` read are NOT
 * the refs an act resolves (those are numbered over the pruned list), so an act uses refs from the default read only.
 */
const SnapshotArgsSchema = z.object({ app: z.string().min(1), text: z.boolean().optional() });

export type AgentDesktopSnapshotResult =
  | { status: 'ok'; app: string; screen: string; elements: number; truncated?: true }
  | { status: 'refused'; code: string; reason: string }
  | { status: 'unavailable'; reason: string };

/**
 * The model's eyes for `computer_use.act`: one desktop app's accessibility tree, redacted (the adapter redacts
 * before the tree leaves it; `buildSnapshot` again), rendered with the refs the gate resolves. Read only. The
 * app's server-side rules must load first, exactly as for an act: an app with no rules is not read at all, and
 * nothing is spawned for it.
 */
export function createAgentDesktopSnapshotTool(deps: Pick<AgentDesktopToolDependencies, 'adapter' | 'governance'>): ToolDefinition<z.infer<typeof SnapshotArgsSchema>> {
  if (!deps?.governance || typeof deps.governance.load !== 'function') {
    throw new Error(`${AGENT_DESKTOP_SNAPSHOT_TOOL_NAME} requires a server-side governance source (deps.governance.load)`);
  }
  return {
    name: AGENT_DESKTOP_SNAPSHOT_TOOL_NAME,
    description: `Reads ONE desktop app (by name, such as "Calculator") as named elements with refs to pass to ${COMPUTER_USE_ACT_TOOL_NAME} `
      + '(ref, perceivedRole, perceivedName). Secrets are redacted. Only apps this workspace has desktop rules for can be read.',
    argsSchema: SnapshotArgsSchema,
    vendor: 'agent-desktop',
    riskClass: 'read',
    reversibility: 'reversible',
    // On-screen text of another app (a mail, a web page, a document) is outside text: it taints the run.
    trust: 'third_party',
    // The first call starts the agent-desktop process and pins its version before the snapshot itself.
    timeoutMs: 30_000,
    handler: async ({ args, context }): Promise<AgentDesktopSnapshotResult> => {
      const loaded = await loadGovernance(deps.governance, context.workspaceId, args.app);
      if (loaded.ok === false) return { status: 'refused', code: loaded.refusal.code, reason: loaded.refusal.reason };
      const raw = await serialised(deps.adapter, () => deps.adapter.capture(args.app)).catch((error: unknown) => {
        if (error instanceof AccessibilityPermissionError) throw new AgentDesktopAccessibilityError(AGENT_DESKTOP_SNAPSHOT_TOOL_NAME);
        throw error;
      });
      if (!raw) return { status: 'unavailable', reason: `${args.app} has no readable window, or its tree came back incomplete` };
      const text = args.text === true;
      const snapshot = text ? buildSnapshot(raw, effectSnapshotOptions()) : buildSnapshot(raw);
      const screen = renderForModel(snapshot);
      const max = text ? AGENT_DESKTOP_TEXT_MAX_CHARS : AGENT_DESKTOP_SCREEN_MAX_CHARS;
      if (screen.length <= max) return { status: 'ok', app: snapshot.app, screen, elements: snapshot.elements.length };
      const cut = screen.lastIndexOf('\n', max);
      return { status: 'ok', app: snapshot.app, screen: screen.slice(0, cut > 0 ? cut : max), elements: snapshot.elements.length, truncated: true };
    },
  };
}

export function registerAgentDesktopTools(gateway: ToolGateway, deps: AgentDesktopToolDependencies): void {
  gateway.register(createAgentDesktopActTool(deps));
}
