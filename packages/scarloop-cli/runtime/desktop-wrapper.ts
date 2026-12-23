// The desktop run wrapper, the person's yes.
//
// Second in runToolsWrappers (placeDesktopWrapper), for tools named computer_use.* only; every other tool passes
// straight through. For computer_use.act, in this order:
//   The refusals before any card (2.2 step 4, 2.6): verb `type` (DESKTOP_VERB_NOT_IN_SLICE), any `address`
//      (DESKTOP_ADDRESS_NOT_IN_SLICE), a consent word in `perceivedName` (DESKTOP_CONSENT_NAME, CONSENT_NAMES of
//      src/desktop-deny.mjs). Each writes one DENIED line and returns a refusal: no gateway call, so no approval
//      record, no ask and nothing reaches agent-desktop.
//   The first tools.invoke. The gateway holds every act for an approval and throws InvocationApprovalRequiredError
//      (rebuilt by the CLI gateway, own name 'ApprovalRequiredError': recognised by isApprovalStop, FIX-U5).
//      Asked ONLY for reason `awaiting_decision` AND a record the store shows `pending` (R5-M1). Its id comes from
//      BoundedApprovalStore.pendingIdFor, never from the thrown error (the CLI gateway scrubs hex runs in it, U4b).
//      Every other reason is a refusal APPROVAL_<REASON> with a plain driver view and no second invoke.
//      A call that meets an ask already open for its own id joins it (a unit guard: NOT REACHABLE FROM A REAL RUN,
//      acts run one after another, design 2.2 step 7, I49b).
//   The card: fixed labels, every model- or screen-written string cut to 120, safeText, JSON.stringify (R6-m1).
//      personAsk(view) answers. Yes: store.resolve(approved); undefined -> APPROVAL_NOT_PENDING and no second invoke;
//      else tools.invoke again with {...context, approvalId} and the SAME options (R6-m5). No, a throw, no personAsk,
//      the drive cancelled or no answer in the ask timeout: rejected, never invoked again, a DENIED PERSON_DECLINED
//      line the way askBeforeChanges writes it.
//   Everything from the moment the card is stored sits in a try; the finally settles the record (R5-B1): still
//      pending -> rejected; approved and not consumed -> revoke (spent with nobody's name). The person's wait is
//      reported once with options.onPersonWait(ms).
//   The driver's view (2.4 step 7), built field by field, never the raw result: {status, said, code, reason,
//      readBack:{verdict, matches}}, every string through redactCredentialText; `replayed` first (R5-M2, R6-m3);
//      anything not in the map is unknown, never done (I23).
import { randomUUID } from 'node:crypto';
import { redactCredentialText } from '../../../libs/agent-runtime/src/computer-use/redact.js';
import { InvocationApprovalRequiredError, type ApprovalRefusalReason } from '../../../libs/agent-runtime/src/invocation-approval.js';
// Plain .mjs modules of the CLI (no declaration files); esbuild bundles them.
// @ts-ignore -- plain .mjs module without types
import { safeText } from '../src/safe-text.mjs';
// @ts-ignore -- plain .mjs module without types
import { isConsentName, normalizeAppName } from '../src/desktop-deny.mjs';

/** How long the person has to answer one card (2.2 step 5, R4-B1). U7 pins DESKTOP_ASK_TIMEOUT_MS + ACT_BUDGET_MS < DRIVE_STEP_WAIT_MS. */
export const DESKTOP_ASK_TIMEOUT_MS = 240_000;
/** One act after the yes: the act's 15 s timeout, the 3 s settle and margin (2.2 step 6). */
export const ACT_BUDGET_MS = 25_000;

export const DESKTOP_VERB_NOT_IN_SLICE = 'DESKTOP_VERB_NOT_IN_SLICE';
export const DESKTOP_ADDRESS_NOT_IN_SLICE = 'DESKTOP_ADDRESS_NOT_IN_SLICE';
export const DESKTOP_CONSENT_NAME = 'DESKTOP_CONSENT_NAME';
export const APPROVAL_NOT_PENDING = 'APPROVAL_NOT_PENDING';
/** The same code askBeforeChanges writes (local-runtime.ts PERSON_DECLINED); kept equal by a test. */
export const DESKTOP_PERSON_DECLINED = 'PERSON_DECLINED';
/** O7: the same code refuseWhenGuarded writes (local-runtime.ts SESSION_NOT_FRESH). */
export const DESKTOP_SESSION_NOT_FRESH = 'SESSION_NOT_FRESH';

/** A model- or screen-written string on the card is cut to this many characters first (2.4 step 5). */
export const DESKTOP_CARD_MAX_CHARS = 120;
/** The view's `reason` is cut to this many characters, each read-back match to DESKTOP_CARD_MAX_CHARS (2.4 step 7). */
export const DESKTOP_VIEW_REASON_MAX_CHARS = 200;

const ACT_TOOL = 'computer_use.act';
/** -addendum-1 A1b: the tool name of the signed line that carries a derived press's facts and rule (the `act` field). */
export const DESKTOP_DERIVE_TOOL = 'desktop.derive';
const SLICE_VERBS = ['click', 'check', 'uncheck', 'select'];

/** The fixed last line of every card (2.4 step 5). */
export const DESKTOP_CARD_FIXED_LINE = 'Cannot be undone. The screen is read again afterwards. The screen text goes to the company behind your driver model.';
/** The fixed labels, in card order; `Value:` only for `select`. */
export const DESKTOP_CARD_LABELS = ['Press:', 'Element:', 'App:', 'Value:'] as const;

/** What the person is shown: `card` is the text (labelled lines joined by newlines), `lines` the same lines. */
export interface DesktopAskView {
  toolName: string;
  card: string;
  lines: string[];
}
/** Answers one card: true is a yes; anything else (false, a throw, no answer) is a no. */
export type PersonAsk = (view: DesktopAskView) => Promise<boolean>;

export interface DesktopWrapperStats {
  /** Cards put to the person (personAsk calls). The red signal of I49. */
  asked: number;
  /** tools.invoke calls the wrapper made for computer_use.act (first and second). */
  invokes: number;
  /** Calls that joined an ask already open for their own approval id (I49b). */
  joined: number;
  /** -addendum-1 A1b: presses the act rule let go with no card (derive answered go and the store recorded the rule's yes). */
  derived?: number;
}

interface WrapperStore {
  find(workspaceId: string, approvalId: string): Promise<any>;
  resolve(input: { workspaceId: string; approvalId: string; status: 'approved' | 'rejected'; resolvedBy: string; decisionNote?: string }): Promise<any>;
  revoke(workspaceId: string, approvalId: string): Promise<any>;
  pendingIdFor(workspaceId: string, toolName: string): Promise<string | undefined>;
  /** -addendum-1 AD3: the act rule's yes; takes no label (the store writes `rule:act_rule@3`). */
  resolveByRule?(input: { workspaceId: string; approvalId: string; ruleId: string; ruleSha256: string; facts: unknown }): Promise<any>;
}

/**
 * -addendum-1 A1b (AD3, section 3.2): what the controller's derive function answers for one held press. `go: true`
 * only when the act rule decided ACT from facts code read; then `record` is the act field of the signed line
 * (actRecord) and `kind` the rule's kind. Anything else (go false, null, a throw) is not a go: the press is put to
 * the person exactly as today.
 */
export type DeriveAnswer =
  | { go: true; kind: string; ruleId: string; ruleVersion?: number; ruleSha256: string; facts: unknown; record: unknown; announce?: () => void }
  | { go: false; why?: string }
  | null;
export type DeriveGo = (input: { toolName: string; args: Record<string, unknown>; workspaceId: string; approvalId: string }) => Promise<DeriveAnswer>;

export interface DesktopWrapperOptions {
  /** Tests only: told the name of every call that reaches the desktop wrapper (its position in the chain is observable). */
  observe?: (toolName: string) => void;
  /** The gateway's BoundedApprovalStore (createLocalGateway passes it). Absent: no act can be asked, every act is declined. */
  approvalStore?: WrapperStore;
  /** The signed audit sink (createLocalGateway passes it): the wrapper's own DENIED lines. */
  sink?: { record(entry: Record<string, unknown>): Promise<unknown> };
  /** The OS-reported app of the last capture (the capture-deny decorator, R3-M4b). */
  reportedApp?: () => { requested: string; reported: string } | null;
  /** The person (U7: the watcher). Absent: no. */
  personAsk?: PersonAsk | null;
  /** The ask timeout; default DESKTOP_ASK_TIMEOUT_MS. */
  desktopAskTimeoutMs?: number;
  /** The drive's cancel signal (an aborted drive is a no). */
  signal?: () => AbortSignal | null | undefined;
  /** Injectable clock (the person's wait) and timers (the ask timeout), for a fake clock. */
  now?: () => number;
  timers?: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
  /** Tests: counters the wrapper increments. */
  stats?: DesktopWrapperStats;
  /** O7: why a yes may not be pressed right now (the sign-in is not fresh), or null; checked after the yes. */
  freshGuard?: () => string | null | Promise<string | null>;
  /**
   * -addendum-1 A1b (AD3): the controller's derive function. Given ONLY to a controller run's gateway by the harness
   * (never to a driven run: AI10). A go is resolved by the store's resolveByRule (label `rule:act_rule@3`, never the
   * person's), signed as one desktop.derive line carrying the act field, then pressed with no card. Not a go: today's
   * card.
   */
  derive?: DeriveGo | null;
}

// ---- small helpers -------------------------------------------------------------------------------------------------

/** A card field: cut to 120, then safeText, then JSON-quoted (so a quote, backslash or newline cannot end it). */
export function cardQuote(value: unknown): string {
  return JSON.stringify(safeText(String(value ?? '').slice(0, DESKTOP_CARD_MAX_CHARS)));
}

/** A view string: credential shapes replaced whole first, then cut. */
function viewText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  return redactCredentialText(String(value)).slice(0, max);
}

const sameApp = (a: unknown, b: unknown): boolean => {
  const x = normalizeAppName(a);
  const y = normalizeAppName(b);
  return x !== null && x === y;
};

/**
 * The card the person reads (2.4 step 5, R6-m1, R2-M2, R3-M4b). One fixed label per line, the fixed last line, and
 * every model- or screen-written string through cardQuote. The App line names the app the OS reported for this call
 * (when the last capture was for the requested name), with the driver's own string beside it when they differ.
 */
export function desktopCard(args: Record<string, unknown>, reported: { requested: string; reported: string } | null = null): DesktopAskView {
  const verb = String(args.verb ?? '');
  const lines: string[] = [];
  lines.push(`Press: ${SLICE_VERBS.includes(verb) ? verb : cardQuote(verb)}`);
  lines.push(`Element: role ${cardQuote(args.perceivedRole)}, name ${cardQuote(args.perceivedName)}`);
  const requested = String(args.app ?? '');
  const shown = reported && reported.requested === requested && typeof reported.reported === 'string' && reported.reported !== ''
    ? reported.reported : requested;
  lines.push(`App: ${cardQuote(shown)}${sameApp(shown, requested) ? '' : ` (your driver asked for: ${cardQuote(requested)})`}`);
  if (verb === 'select') lines.push(`Value: ${cardQuote(args.value)}`);
  lines.push(DESKTOP_CARD_FIXED_LINE);
  return { toolName: ACT_TOOL, card: lines.join('\n'), lines };
}

// ---- the driver's view (2.4 step 7) --------------------------------------------------------------------------------

export const DESKTOP_SAID = {
  verified: 'done: the screen was read again and shows it',
  OUTCOME_UNKNOWN: 'unknown: the click was sent, the screen did not prove it; do not repeat it',
  not_delivered: 'not done: nothing was sent',
  unknown: 'unknown: the result could not be read; do not repeat it',
  replayedVerified: 'not done this time: this exact call already ran and the screen showed it done; nothing was pressed again',
  replayedUnknown: 'not done this time: the first call was sent and the screen did not prove it; do not repeat it',
} as const;
const saidRefused = (code: string | null) => `not done: refused ${code ?? 'REFUSED'}`;
const saidReplayedRefused = (code: string | null) => `not done: the first call was refused: ${code ?? 'REFUSED'}; nothing ran, and your yes for it is used up; change \`expectedEffect\` to try again`;

export interface DesktopActView {
  status: string;
  said: string;
  code: string | null;
  reason: string | null;
  readBack?: { verdict: string | null; matches: string[] };
  /** agent-desktop's own word for the one delivery, when it says the press was delivered; null otherwise (not delivered, several, unknown) */
  delivery?: string | null;
  first?: { status: string; code: string | null };
}

function codeOf(value: any): string | null {
  if (!value || typeof value !== 'object') return null;
  if (value.status === 'refused') {
    const refusal = value.result && value.result.performed === false ? value.result.refusal : null;
    return viewText(refusal?.code ?? 'REFUSED', DESKTOP_CARD_MAX_CHARS);
  }
  return typeof value.code === 'string' ? viewText(value.code, DESKTOP_CARD_MAX_CHARS) : null;
}

function reasonOf(value: any): string | null {
  if (!value || typeof value !== 'object') return null;
  if (value.status === 'refused' && value.result?.performed === false) return viewText(value.result.refusal?.reason, DESKTOP_VIEW_REASON_MAX_CHARS);
  return viewText(value.verification?.proof, DESKTOP_VIEW_REASON_MAX_CHARS);
}

function deliveredOf(value: any): string | null {
  const d = Array.isArray(value?.dispositions) && value.dispositions.length === 1 ? value.dispositions[0]?.delivery : null;
  return d === 'delivered_verified' || d === 'delivered_unverified' ? d : null;
}

function matchesOf(value: any): string[] {
  const matches = value?.result?.performed === true ? value.result.outcome?.result?.matches : undefined;
  if (!Array.isArray(matches)) return [];
  return matches.slice(0, 10).map((el: any) => {
    const parts = [String(el?.role ?? ''), JSON.stringify(el?.name ?? null)];
    if (typeof el?.value === 'string') parts.push(`value ${JSON.stringify(el.value)}`);
    return viewText(parts.join(' '), DESKTOP_CARD_MAX_CHARS) ?? '';
  });
}

/**
 * The view of one returned act result (2.4 step 7). The replay case is checked FIRST (R5-M2): a repeat returns the
 * first call's stored value with outcome `replayed`, and reading its status alone would tell the driver a second
 * press happened. A returned refusal of the gateway (blocked, failure) is `refused` with its code.
 */
export function desktopActView(result: any): DesktopActView {
  const value = result?.value;
  if (result?.outcome === 'replayed') {
    const firstStatus = typeof value?.status === 'string' ? value.status : 'unknown';
    const code = codeOf(value);
    const said = firstStatus === 'verified' ? DESKTOP_SAID.replayedVerified
      : firstStatus === 'OUTCOME_UNKNOWN' ? DESKTOP_SAID.replayedUnknown
        : firstStatus === 'refused' || firstStatus === 'not_delivered' ? saidReplayedRefused(code ?? (firstStatus === 'not_delivered' ? 'not_delivered' : null))
          : DESKTOP_SAID.unknown;
    return { status: 'replayed', first: { status: viewText(firstStatus, DESKTOP_CARD_MAX_CHARS) ?? 'unknown', code }, said, code: null, reason: null };
  }
  if (result?.outcome === 'blocked' || result?.outcome === 'failure') {
    const code = viewText(result.code ?? 'REFUSED', DESKTOP_CARD_MAX_CHARS);
    return { status: 'refused', said: saidRefused(code), code, reason: viewText(result.reason ?? result.error, DESKTOP_VIEW_REASON_MAX_CHARS) };
  }
  const status = result?.outcome === 'success' && typeof value?.status === 'string' ? value.status : 'unknown';
  const code = codeOf(value);
  const said = status === 'verified' ? DESKTOP_SAID.verified
    : status === 'OUTCOME_UNKNOWN' ? DESKTOP_SAID.OUTCOME_UNKNOWN
      : status === 'not_delivered' ? DESKTOP_SAID.not_delivered
        : status === 'refused' ? saidRefused(code)
          : DESKTOP_SAID.unknown;
  const known = ['verified', 'OUTCOME_UNKNOWN', 'not_delivered', 'refused'].includes(status);
  return {
    status: known ? status : 'unknown',
    said,
    code,
    reason: reasonOf(value),
    readBack: { verdict: viewText(value?.verification?.status, DESKTOP_CARD_MAX_CHARS), matches: matchesOf(value) },
    delivery: deliveredOf(value),
  };
}

// ---- the refusal views ---------------------------------------------------------------------------------------------

const WITHDRAWN_TEXT = 'this exact call was declined, has expired or was withdrawn, and is not asked again; to be asked, change `expectedEffect` to the state you now expect';

const PLAIN_REFUSAL: Record<string, string> = {
  [DESKTOP_VERB_NOT_IN_SLICE]: 'typing is not in this slice (a typed value would be hidden from the person who approves it); use click, check, uncheck or select. Nothing was asked or sent.',
  [DESKTOP_ADDRESS_NOT_IN_SLICE]: 'an address is not in this slice: name the element by ref, perceivedRole and perceivedName exactly as computer_use.snapshot prints them. Nothing was asked or sent.',
  [DESKTOP_CONSENT_NAME]: 'the element is named with a consent word (accept, agree, continue, ok, yes, proceed, authorize, consent, allow access); that is the person\'s own step. Nothing was asked or sent.',
  [DESKTOP_PERSON_DECLINED]: 'the person did not say yes (no, no answer in time, the drive was cancelled, or nobody could be asked). Nothing was sent.',
  [APPROVAL_NOT_PENDING]: 'the question was no longer open when the yes arrived (it expired or was settled elsewhere). Nothing was sent.',
};

/** The plain driver text of an approval refusal reason (2.4 step 5, "asked only when it is a question"). */
export function approvalRefusalText(reason: string): string {
  if (reason === 'declined' || reason === 'expired' || reason === 'already_used') return WITHDRAWN_TEXT;
  return `not asked: ${String(reason).replace(/[^a-z_]/g, '')}. Nothing was sent.`;
}

/** `APPROVAL_<REASON>` for an approval refusal reason. */
export const approvalCode = (reason: string): string => `APPROVAL_${String(reason).replace(/[^a-z_]/g, '').toUpperCase()}`;

/** The thirteen ApprovalRefusalReason values (libs/agent-runtime/src/invocation-approval.ts). */
export const APPROVAL_REFUSAL_REASONS: readonly ApprovalRefusalReason[] = [
  'awaiting_decision', 'declined', 'expired', 'already_used', 'not_found', 'binding_mismatch', 'unbound_legacy',
  'resolver_not_actor', 'conflicting_id', 'binding_unavailable', 'store_cannot_bind', 'policy_changed', 'not_spendable',
];
const STOP_NAMES = ['ApprovalRequiredError', 'InvocationApprovalRequiredError'];

/**
 * The gateway's approval stop. The CLI gateway rethrows it through InvocationApprovalRequiredError.rebuild (a scrubbed
 * copy on the class prototype whose own `name` is the base class's, 'ApprovalRequiredError'), so the name alone does
 * not identify it: `instanceof` first, then a structural fallback (a known reason AND one of the two names). Anything
 * else is not a stop and is rethrown untouched.
 */
export const isApprovalStop = (error: unknown): boolean => {
  if (error instanceof InvocationApprovalRequiredError) return true;
  if (!error || typeof error !== 'object') return false;
  const e = error as { reason?: unknown; name?: unknown };
  return typeof e.reason === 'string' && (APPROVAL_REFUSAL_REASONS as readonly string[]).includes(e.reason)
    && typeof e.name === 'string' && STOP_NAMES.includes(e.name);
};

// ---- the wrapper ---------------------------------------------------------------------------------------------------

/**
 * The desktop run wrapper (design 2.4 step 5). See the header of this file for the order of things.
 */
export function desktopWrapper(opts: DesktopWrapperOptions = {}) {
  const stats: DesktopWrapperStats = opts.stats ?? { asked: 0, invokes: 0, joined: 0 };
  const now = opts.now ?? (() => Date.now());
  const timers = opts.timers ?? { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as any) };
  const askTimeoutMs = typeof opts.desktopAskTimeoutMs === 'number' && opts.desktopAskTimeoutMs > 0 ? opts.desktopAskTimeoutMs : DESKTOP_ASK_TIMEOUT_MS;
  /** Asks open in this wrapper, by `${workspace}\0${approvalId}`: a call for the same id joins (I49b). */
  const open = new Map<string, Promise<any>>();

  return async (tools: any, runContext: any) => {
    const exposed = (toolName: string, args: Record<string, unknown>): Record<string, unknown> | undefined => {
      try { return tools.exposeArgs ? tools.exposeArgs(toolName, args) : undefined; } catch { return undefined; }
    };
    /** One DENIED line with the code, written the way askBeforeChanges writes PERSON_DECLINED, and the refusal returned. */
    const refuse = async (toolName: string, args: Record<string, unknown>, workspaceId: string, code: string, reason: string) => {
      const shown = exposed(toolName, args);
      // The line's reason is the code and fixed text only: no model- or screen-written string reaches the audit.
      const error = `${code}: ${reason}`;
      await opts.sink?.record({
        callId: randomUUID(), // A fresh call id on every wrapper-written refusal
        toolName, args: shown ?? {}, outcome: 'blocked', latencyMs: 0, workspaceId, riskClass: 'high_risk',
        error, policy: { decision: 'denied', code },
      });
      const view: DesktopActView = { status: 'refused', said: saidRefused(code), code, reason };
      // No args in what the driver gets back: it sent them, and a refused `type` value is not echoed anywhere.
      return { toolName, outcome: 'blocked', code, reason: error, latencyMs: 0, workspaceId, riskClass: 'high_risk', value: view };
    };
    const withView = (result: any) => (result && typeof result === 'object'
      ? { ...result, value: desktopActView(result), ...(typeof result.reason === 'string' ? { reason: viewText(result.reason, DESKTOP_VIEW_REASON_MAX_CHARS) } : {}) }
      : result);

    /** The person's answer, bounded by the ask timeout and the drive's cancel; never throws. */
    const ask = async (view: DesktopAskView, options: any): Promise<boolean> => {
      const personAsk = opts.personAsk;
      if (typeof personAsk !== 'function') return false;
      const signal = opts.signal?.() ?? null;
      if (signal?.aborted) return false;
      let timer: unknown;
      let onAbort: (() => void) | undefined;
      const started = now();
      stats.asked += 1;
      try {
        const no = new Promise<boolean>((resolve) => {
          timer = timers.setTimeout(() => resolve(false), askTimeoutMs);
          if (signal) { onAbort = () => resolve(false); signal.addEventListener('abort', onAbort, { once: true }); }
        });
        const answer = Promise.resolve().then(() => personAsk(view)).then((yes) => yes === true, () => false);
        const yes = await Promise.race([answer, no]);
        return yes === true && !(opts.signal?.()?.aborted);
      } catch {
        return false;
      } finally {
        timers.clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        // The person's wait is not run time (R6-m5): reported once, by the wrapper itself.
        try { options?.onPersonWait?.(Math.max(0, now() - started)); } catch { /* a reporting hook never changes the call */ }
      }
    };

    /**
     * -addendum-1 A1b: the derive function's answer, or null for anything that is not a go (no function, no rule
     * method on the store, go false, a malformed answer, a throw). Null means today's card: a failure never adds a
     * go.
     */
    const deriveGo = async (toolName: string, args: Record<string, unknown>, workspaceId: string, approvalId: string) => {
      const derive = opts.derive;
      if (typeof derive !== 'function' || typeof opts.approvalStore?.resolveByRule !== 'function') return null;
      if (!opts.sink) return null; // a derived press is signed first-hand: with no signed sink there is no derive, the press asks as today
      if (opts.signal?.()?.aborted) return null; // a stopped run (the person typed stop) derives nothing; its ask is an immediate no
      let answer: DeriveAnswer = null;
      try { answer = await derive({ toolName, args, workspaceId, approvalId }); } catch { return null; }
      if (!answer || answer.go !== true || typeof answer.kind !== 'string' || typeof answer.ruleId !== 'string' || typeof answer.ruleSha256 !== 'string') return null;
      return answer;
    };

    /** From the stored card to the end: asked, answered, maybe run; the record is settled in the finally (R5-B1). */
    const askAndRun = async (toolName: string, args: Record<string, unknown>, context: any, options: any, workspaceId: string, approvalId: string) => {
      const store = opts.approvalStore!;
      try {
        // -addendum-1 A1b (AD3, section 3.2): the derived go. Only a go that the store records as the rule's yes is
        // pressed with no card.
        const derived = await deriveGo(toolName, args, workspaceId, approvalId);
        if (derived !== null) {
          // The fresh-sign-in guard runs after a derived go exactly as after a person's yes (DW:361): words, nothing pressed.
          const notFreshD = opts.freshGuard ? await opts.freshGuard() : null;
          if (notFreshD) return await refuse(toolName, args, workspaceId, DESKTOP_SESSION_NOT_FRESH, notFreshD);
          // The rule's yes is recorded FIRST, so a refused rule leaves no signed line for a press that never happened.
          const approvedD = await store.resolveByRule!({ workspaceId, approvalId, ruleId: derived.ruleId, ruleSha256: derived.ruleSha256, facts: derived.facts });
          if (!approvedD || approvedD.status !== 'approved') {
            return await refuse(toolName, args, workspaceId, APPROVAL_NOT_PENDING, PLAIN_REFUSAL[APPROVAL_NOT_PENDING]);
          }
          // The facts and the rule that derived the press, signed BEFORE the press's own intent line.
          await opts.sink?.record({
            callId: randomUUID(), toolName: DESKTOP_DERIVE_TOOL, args: { approvalId, kind: derived.kind }, outcome: 'success', latencyMs: 0, workspaceId,
            riskClass: 'read', policy: { decision: 'allowed', rules: [{ table: derived.ruleId, rule: derived.kind, version: Number.isInteger(derived.ruleVersion) ? derived.ruleVersion : 0 }] }, act: derived.record,
          });
          stats.derived = (stats.derived ?? 0) + 1;
          try { derived.announce?.(); } catch { /* the watch window line never changes the press */ }
          stats.invokes += 1;
          try {
            return withView(await tools.invoke(toolName, args, { ...context, approvalId }, options));
          } catch (error) {
            if (isApprovalStop(error)) {
              const reason = String((error as any).reason);
              return await refuse(toolName, args, workspaceId, approvalCode(reason), approvalRefusalText(reason));
            }
            throw error;
          }
        }
        const view = desktopCard(args, opts.reportedApp?.() ?? null);
        const yes = await ask(view, options);
        if (!yes) {
          await store.resolve({ workspaceId, approvalId, status: 'rejected', resolvedBy: 'person-terminal' });
          return await refuse(toolName, args, workspaceId, DESKTOP_PERSON_DECLINED, PLAIN_REFUSAL[DESKTOP_PERSON_DECLINED]);
        }
        // O7: the sign-in is checked again after the yes, before the approval resolves: words -> a signed DENIED
        // SESSION_NOT_FRESH line, nothing pressed (the finally rejects the still-pending record).
        const notFresh = opts.freshGuard ? await opts.freshGuard() : null;
        if (notFresh) return await refuse(toolName, args, workspaceId, DESKTOP_SESSION_NOT_FRESH, notFresh);
        const approved = await store.resolve({ workspaceId, approvalId, status: 'approved', resolvedBy: 'person-terminal' });
        if (!approved || approved.status !== 'approved') {
          return await refuse(toolName, args, workspaceId, APPROVAL_NOT_PENDING, PLAIN_REFUSAL[APPROVAL_NOT_PENDING]);
        }
        stats.invokes += 1;
        try {
          return withView(await tools.invoke(toolName, args, { ...context, approvalId }, options));
        } catch (error) {
          if (isApprovalStop(error)) {
            const reason = String((error as any).reason);
            return await refuse(toolName, args, workspaceId, approvalCode(reason), approvalRefusalText(reason));
          }
          throw error;
        }
      } finally {
        // Whatever happened: still pending -> rejected; approved and not spent -> revoked (spent, nobody's name).
        try {
          const record = await store.find(workspaceId, approvalId);
          if (record?.status === 'pending') {
            await store.resolve({ workspaceId, approvalId, status: 'rejected', resolvedBy: 'person-terminal', decisionNote: 'withdrawn' });
          } else if (record?.status === 'approved' && !record.consumedAt) {
            await store.revoke(workspaceId, approvalId);
          }
        } catch { /* the pinned approval TTL is the backstop (2.3 item 3) */ }
      }
    };

    return {
      ...tools,
      invoke: async (toolName: string, args: Record<string, unknown>, context: any, options?: any) => {
        try { opts.observe?.(toolName); } catch { /* a test hook never changes a call */ }
        // computer_use.snapshot is a read: no question. Every other tool is not this wrapper's.
        if (toolName !== ACT_TOOL) return tools.invoke(toolName, args, context, options);
        const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
        const workspaceId = String(context?.workspaceId ?? runContext?.workspaceId ?? '');
        // The refusals before any card (2.2 step 4, 2.6). No gateway call: no record, no ask, nothing sent.
        if (a.verb === 'type') return refuse(toolName, a, workspaceId, DESKTOP_VERB_NOT_IN_SLICE, PLAIN_REFUSAL[DESKTOP_VERB_NOT_IN_SLICE]);
        if (Object.prototype.hasOwnProperty.call(a, 'address') && a.address !== undefined) return refuse(toolName, a, workspaceId, DESKTOP_ADDRESS_NOT_IN_SLICE, PLAIN_REFUSAL[DESKTOP_ADDRESS_NOT_IN_SLICE]);
        if (isConsentName(a.perceivedName)) return refuse(toolName, a, workspaceId, DESKTOP_CONSENT_NAME, PLAIN_REFUSAL[DESKTOP_CONSENT_NAME]);
        // The first invoke: the gateway's own answer, or its approval stop.
        stats.invokes += 1;
        try {
          return withView(await tools.invoke(toolName, a, context, options));
        } catch (error) {
          if (!isApprovalStop(error)) throw error;
          const reason = String((error as any).reason);
          const store = opts.approvalStore;
          let approvalId: string | undefined;
          let pending = false;
          if (reason === 'awaiting_decision' && store) {
            approvalId = await store.pendingIdFor(workspaceId, toolName);
            const record = approvalId ? await store.find(workspaceId, approvalId) : undefined;
            pending = record?.status === 'pending';
          }
          if (!pending || !approvalId || !store) {
            return refuse(toolName, a, workspaceId, approvalCode(reason), approvalRefusalText(reason));
          }
          // A question. One open ask per approval id: a second call for the same id joins it (check and set with no
          // await between them, so two concurrent calls cannot both ask).
          const key = `${workspaceId}\u0000${approvalId}`;
          const already = open.get(key);
          if (already) {
            stats.joined += 1;
            return already;
          }
          const running = askAndRun(toolName, a, context, options, workspaceId, approvalId);
          open.set(key, running);
          try {
            return await running;
          } finally {
            open.delete(key);
          }
        }
      },
    };
  };
}
