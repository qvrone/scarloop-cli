import type { RawElement, RedactionReason, TreeAdapter } from '../types.js';
import type { CommittedAction, PerformAction } from '../verify-act.js';
import type { PerformGovernedActionResult } from '../act.js';
import { consumeGateReceipt, type ActionVerb } from '../gate.js';
import { checkPersonOnly } from '../browser/contract.js';
import { redactRawTree } from '../redact.js';
import { buildSnapshotWithSources, type SnapshotOptions } from '../snapshot.js';
import { isSuccess } from '../verify.js';
import { AccessibilityPermissionError } from './macos.js';
import {
  AgentDesktopCallRejectedError,
  AgentDesktopRefusedError,
  type AgentDesktopClient,
  type AgentDesktopDisposition,
  type AgentDesktopEnvelope,
  type AgentDesktopTool,
} from './agent-desktop-client.js';

/**
 * CU-AD steps 1-5 — `AgentDesktopAdapter`: agent-desktop as the `TreeAdapter` behind Scarloop's gate.
 *
 * capture(app)  desktop_snapshot -> RawElement, then `redactRawTree` BEFORE it
 *               leaves this class (the TreeAdapter contract: a real-screen
 *               adapter returns an already-redacted tree; `buildSnapshot`
 *               redacts again). agent-desktop does no snapshot redaction, so a
 *               password field's value never reaches the model through here.
 *               Their `secure` state is mapped onto our secure-entry rule.
 *               A partial tree (`complete: false`) or one whose refs are
 *               unproven (`identity_unproven`) is refused (`null`): a gate
 *               cannot prove "exactly one" over a tree that is missing parts.
 *
 * perform       Spends the gate receipt FIRST (nothing reaches the process
 *               without one), then binds the approved (role, name, path) to
 *               exactly one element of the capture the re-gate just
 *               evaluated, and sends THEIR ref for it. Their ref re-identifies
 *               the live element and refuses STALE_REF/AMBIGUOUS_TARGET.
 *
 * disposition   Recorded per governed call. Exactly one delivery, and our own
 *               fresh-snapshot read-back (`verify-act.ts`) matched with no
 *               retry and no escalation; then `verified` in two cases only,
 *               named in `verifiedBy`:
 *                 delivery_and_readback  their delivery is `delivered_verified`;
 *                 observed_transition    their delivery is `delivered_unverified`
 *                   (1.2.0 does not verify a plain button press) AND the
 *                   declared effect did NOT hold on the snapshot taken before
 *                   the first perform and DOES hold after it. A read-back alone
 *                   is not proof: `verifyEffect` judges `after` only, so an
 *                   effect that already held ("button 1 is present") matches
 *                   whether or not the click landed.
 *               Anything else (delivery `unknown`, more than one disposition,
 *               an effect that held or was ambiguous before, a reconcile or
 *               retry path) is `OUTCOME_UNKNOWN`. `not_delivered` throws (nothing
 *               landed). A second perform inside one governed call is refused
 *               unless every earlier one was `not_delivered` with
 *               `retry: safe` --- so `actAndVerify`'s retry-once never repeats
 *               an action that may have landed.
 */

export type AgentDesktopStatus = 'verified' | 'OUTCOME_UNKNOWN' | 'not_delivered';

/** Their delivery onto ours. The ONLY verified delivery is `delivered_verified`. */
export function mapDisposition(disposition: AgentDesktopDisposition | undefined): AgentDesktopStatus {
  if (!disposition) return 'OUTCOME_UNKNOWN';
  if (disposition.delivery === 'delivered_verified') return 'verified';
  if (disposition.delivery === 'not_delivered') return 'not_delivered';
  return 'OUTCOME_UNKNOWN';
}

/** May this action be sent again? Only when it was never delivered AND they say retry is safe. */
export function retryAllowed(disposition: AgentDesktopDisposition | undefined): boolean {
  return disposition?.delivery === 'not_delivered' && disposition.retry === 'safe';
}

export class AgentDesktopNotDeliveredError extends Error {
  constructor(readonly code: string, readonly disposition: AgentDesktopDisposition) {
    super(`agent-desktop did not deliver the action (${code}); retry: ${disposition.retry}`);
    this.name = 'AgentDesktopNotDeliveredError';
  }
}

/** The request was written but the pipe failed before a reply: outcome unknown, never repeated. */
export class AgentDesktopTransportFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentDesktopTransportFailedError';
  }
}

/**
 * Only `{delivery, retry}`, as strings, ever leave this adapter (to the ledger,
 * the tool result and so the model). Anything missing or malformed is unknown/unsafe.
 */
export function narrowDisposition(raw: unknown): AgentDesktopDisposition {
  const d = (typeof raw === 'object' && raw !== null ? raw : {}) as { delivery?: unknown; retry?: unknown };
  return {
    delivery: typeof d.delivery === 'string' && d.delivery.length <= 64 ? d.delivery : 'unknown',
    retry: typeof d.retry === 'string' && d.retry.length <= 64 ? d.retry : 'unsafe',
  };
}

export class AgentDesktopRetryRefusedError extends Error {
  constructor(readonly previous: AgentDesktopDisposition[]) {
    super('refusing to send the action again: an earlier attempt may have landed (delivery was not not_delivered/safe)');
    this.name = 'AgentDesktopRetryRefusedError';
  }
}

export class AgentDesktopTargetError extends Error {
  constructor(readonly code: 'NO_CAPTURE' | 'STALE' | 'AMBIGUOUS' | 'NO_REF' | 'VERB_UNSUPPORTED' | 'PERSON_ONLY', message: string) {
    super(message);
    this.name = 'AgentDesktopTargetError';
  }
}

/** One node as agent-desktop's snapshot emits it (commands-observation.md, envelope 2.6). */
interface AgentDesktopNode {
  ref_id?: string;
  role?: string;
  subrole?: string;
  name?: string;
  value?: string;
  description?: string;
  placeholder?: string;
  states?: string[];
  children?: AgentDesktopNode[];
}

interface LastCapture {
  app: string;
  window: string | null;
  windowRedacted?: RedactionReason;
  root: RawElement;
  refs: WeakMap<RawElement, string>;
}

export interface AgentDesktopAdapterOptions {
  maxDepth?: number;
  /** agent-desktop observation deadline per snapshot. */
  snapshotTimeoutMs?: number;
  /** Must match what the gate built its snapshots with, so paths agree. */
  snapshotOptions?: SnapshotOptions;
}

const pathKey = (path: readonly string[] | undefined) => (path ?? []).join('\u0000');

function toRaw(node: AgentDesktopNode, refs: Map<RawElement, string>): RawElement {
  const states = Array.isArray(node.states) ? node.states : [];
  const role = typeof node.role === 'string' ? node.role : 'unknown';
  const raw: RawElement = {
    // A `secure` text field is reported as one, so the gate's field rules and
    // `checkPersonOnly` see it by role, not only by its redacted value.
    role: states.includes('secure') && /^(?:ax)?textfield$/i.test(role) ? 'securetextfield' : role,
    // Their `secure` STATE is how a password field is marked; our rule 1 reads role/subrole.
    subrole: states.includes('secure') ? 'secure' : (node.subrole ?? null),
    name: node.name ?? null,
    value: node.value ?? null,
    // Redaction-rule-2 inputs only; `redactRawTree` strips them.
    placeholder: node.placeholder ?? null,
    label: node.description ?? null,
  };
  if (states.includes('disabled')) raw.enabled = false;
  else if (states.includes('enabled')) raw.enabled = true;
  if (states.includes('focused')) raw.focused = true;
  if (states.includes('selected') || states.includes('checked')) raw.selected = true;
  if (states.includes('expanded')) raw.expanded = true;
  else if (states.includes('collapsed')) raw.expanded = false;
  if (Array.isArray(node.children)) raw.children = node.children.map((c) => toRaw(c, refs));
  if (typeof node.ref_id === 'string') refs.set(raw, node.ref_id);
  return raw;
}

/** `redactRawTree` rebuilds every node in the same shape; carry the refs across by walking both. */
function carryRefs(source: RawElement, redacted: RawElement, from: Map<RawElement, string>, to: WeakMap<RawElement, string>): void {
  const ref = from.get(source);
  if (ref !== undefined) to.set(redacted, ref);
  const a = source.children ?? [];
  const b = redacted.children ?? [];
  for (let i = 0; i < a.length && i < b.length; i += 1) carryRefs(a[i], b[i], from, to);
}

export class AgentDesktopAdapter implements TreeAdapter {
  readonly platform = 'agent-desktop';
  private last: LastCapture | null = null;
  private ledger: AgentDesktopDisposition[] = [];
  private readonly maxDepth: number;
  private readonly snapshotTimeoutMs: number;
  private readonly snapshotOptions: SnapshotOptions | undefined;

  constructor(readonly client: AgentDesktopClient, options: AgentDesktopAdapterOptions = {}) {
    this.maxDepth = options.maxDepth ?? 12;
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? 5000;
    this.snapshotOptions = options.snapshotOptions;
  }

  async capture(app: string): Promise<{
    app: string; window: string | null; root: RawElement; windowRedacted?: RedactionReason;
  } | null> {
    this.last = null;
    // No interactive_only / compact: an adapter must not filter (types.ts).
    const env = await this.client.callTool('desktop_snapshot', { app, max_depth: this.maxDepth, timeout_ms: this.snapshotTimeoutMs });
    if (env.ok !== true) {
      if (env.error.code === 'PERM_DENIED') {
        throw new AccessibilityPermissionError('agent-desktop: macOS Accessibility permission is not granted to the host process.');
      }
      if (env.error.code === 'APP_NOT_FOUND' || env.error.code === 'WINDOW_NOT_FOUND') return null;
      throw new Error(`agent-desktop snapshot error: ${env.error.code}`);
    }
    const data = env.data as {
      app?: unknown; window?: { title?: unknown } | null; complete?: unknown; identity_unproven?: unknown; tree?: AgentDesktopNode;
    };
    if (data.complete !== true || data.identity_unproven === true || !data.tree) return null;

    const sourceRefs = new Map<RawElement, string>();
    const raw = toRaw(data.tree, sourceRefs);
    const title = data.window && typeof data.window.title === 'string' ? data.window.title : null;
    const redacted = redactRawTree(raw, title);
    const refs = new WeakMap<RawElement, string>();
    carryRefs(raw, redacted.root, sourceRefs, refs);
    const capturedApp = typeof data.app === 'string' ? data.app : app;
    this.last = { app: capturedApp, window: redacted.window, windowRedacted: redacted.windowRedacted, root: redacted.root, refs };
    return {
      app: capturedApp,
      window: redacted.window,
      root: redacted.root,
      ...(redacted.windowRedacted !== undefined ? { windowRedacted: redacted.windowRedacted } : {}),
    };
  }

  /** Start a governed call: clears the per-call disposition ledger. */
  beginGovernedCall(): void {
    this.ledger = [];
  }

  /** Dispositions recorded since `beginGovernedCall`, oldest first. */
  dispositions(): readonly AgentDesktopDisposition[] {
    return this.ledger;
  }

  async perform(action: CommittedAction): Promise<void> {
    // FIRST: no genuine, unspent receipt for exactly this action -> nothing reaches the process.
    consumeGateReceipt(action.receipt, action);
    if (this.ledger.length > 0 && !this.ledger.every(retryAllowed)) {
      throw new AgentDesktopRetryRefusedError([...this.ledger]);
    }
    const last = this.last;
    if (!last) throw new AgentDesktopTargetError('NO_CAPTURE', 'no fresh agent-desktop capture to bind the approved element to');
    const { snapshot, sources } = buildSnapshotWithSources(
      { app: last.app, window: last.window, root: last.root, windowRedacted: last.windowRedacted },
      this.snapshotOptions,
    );
    const want = pathKey(action.target.path);
    const hits: number[] = [];
    snapshot.elements.forEach((e, i) => {
      if (e.role === action.target.role && e.name === (action.target.name ?? null) && pathKey(e.path) === want) hits.push(i);
    });
    if (hits.length === 0) throw new AgentDesktopTargetError('STALE', 'the approved element is not in the latest capture');
    if (hits.length > 1) throw new AgentDesktopTargetError('AMBIGUOUS', 'the approved element matches more than one element');
    // Mirrors the browser dom-adapter (CU-3 line 2): whatever the caller decided, the
    // agent never acts on a person-only element. Checked on the element as bound in
    // the latest capture (redaction flags included), after the receipt, before the
    // pipe, so a caller that pairs evaluateGate with perform directly, skipping
    // act.ts, still sends nothing.
    const bound = snapshot.elements[hits[0]];
    const personOnly = checkPersonOnly(action.verb as ActionVerb, bound);
    if (personOnly !== null) throw new AgentDesktopTargetError('PERSON_ONLY', `${personOnly.detail}; nothing was sent`);
    const ref = last.refs.get(sources[hits[0]]);
    if (!ref) throw new AgentDesktopTargetError('NO_REF', 'agent-desktop exposed no actionable ref for the approved element');

    let tool: AgentDesktopTool;
    let args: Record<string, unknown>;
    switch (action.verb) {
      case 'click': tool = 'desktop_click'; args = { ref_id: ref }; break;
      // Semantic, headless value write. The value rides in the JSON-RPC body, never argv.
      case 'type': tool = 'desktop_set_value'; args = { ref_id: ref, value: action.payload ?? '' }; break;
      case 'select': tool = 'desktop_select'; args = { ref_id: ref, value: action.payload ?? '' }; break;
      case 'check': tool = 'desktop_check'; args = { ref_id: ref }; break;
      case 'uncheck': tool = 'desktop_uncheck'; args = { ref_id: ref }; break;
      default: throw new AgentDesktopTargetError('VERB_UNSUPPORTED', `verb ${JSON.stringify(action.verb)} has no agent-desktop mapping`);
    }
    let env: AgentDesktopEnvelope;
    try {
      env = await this.client.callTool(tool, args);
    } catch (error) {
      // Refused on our side: nothing was written to the pipe.
      if (error instanceof AgentDesktopRefusedError) throw error;
      // The MCP layer rejected it before the command ran.
      if (error instanceof AgentDesktopCallRejectedError) {
        const d: AgentDesktopDisposition = { delivery: 'not_delivered', retry: 'safe' };
        this.ledger.push(d);
        throw new AgentDesktopNotDeliveredError('CALL_REJECTED', d);
      }
      // Timeout, crash, oversized or off-contract reply AFTER the request was written:
      // it may have landed. Recorded so nothing repeats it, and surfaced as OUTCOME_UNKNOWN.
      this.ledger.push({ delivery: 'unknown', retry: 'unsafe' });
      throw new AgentDesktopTransportFailedError(error instanceof Error ? error.message : String(error));
    }
    const disposition = narrowDisposition(env.ok === true ? env.data.disposition : env.error.disposition);
    this.ledger.push(disposition);
    if (disposition.delivery === 'not_delivered') {
      throw new AgentDesktopNotDeliveredError(env.ok === true ? 'OK' : env.error.code, disposition);
    }
    // Anything else may have landed: return so the fresh read-back runs.
  }
}

/** The `PerformAction` the governed seam (`act.ts`) calls. */
export function createAgentDesktopPerform(adapter: AgentDesktopAdapter): PerformAction {
  return (action) => adapter.perform(action);
}

/** Which of the two cases made a desktop act `verified` (header, "disposition"). */
export type AgentDesktopVerifiedBy = 'delivery_and_readback' | 'observed_transition';

export type AgentDesktopActResult =
  | { status: 'refused'; result: PerformGovernedActionResult }
  | { status: 'verified'; verifiedBy: AgentDesktopVerifiedBy; result: PerformGovernedActionResult; dispositions: AgentDesktopDisposition[] }
  | { status: Exclude<AgentDesktopStatus, 'verified'>; result?: PerformGovernedActionResult; dispositions: AgentDesktopDisposition[]; retry?: string; code?: string };

/**
 * Our read-back AND either their postcondition or a transition we observed
 * ourselves. Verified only when the fresh snapshot matched the declared effect
 * (not escalated, not retried, not reconciled) over exactly one delivery, and
 * that delivery was `delivered_verified` (delivery_and_readback), or was
 * `delivered_unverified` with the effect NOT holding before the first perform
 * (observed_transition).
 */
export function combineOutcome(result: PerformGovernedActionResult, dispositions: readonly AgentDesktopDisposition[]): AgentDesktopActResult {
  if (result.performed !== true) return { status: 'refused', result };
  const o = result.outcome;
  const ours = !o.escalated && isSuccess(o.result.verdict);
  const only = dispositions.length === 1 ? dispositions[0] : undefined;
  const copy = [...dispositions];
  if (ours && mapDisposition(only) === 'verified') return { status: 'verified', verifiedBy: 'delivery_and_readback', result, dispositions: copy };
  const observedTransition = ours && o.retried === false && o.reconciled === false && o.beforeVerdict === 'mismatched';
  if (observedTransition && only?.delivery === 'delivered_unverified') {
    return { status: 'verified', verifiedBy: 'observed_transition', result, dispositions: copy };
  }
  return { status: 'OUTCOME_UNKNOWN', result, dispositions: copy };
}
