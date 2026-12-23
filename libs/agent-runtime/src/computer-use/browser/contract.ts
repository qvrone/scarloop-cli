/**
 * CU-0 — the browser runner's contract, as pure code (bar:
 * `evals/lanes/C/0ef65dd2fa/BAR.md`).
 *
 * The runner itself (CU-1) does not exist yet. What is fixed here, before it
 * does, is the part of the design that must not drift while it is built:
 *
 *   1. the HAND-OFF contract — which screens belong to the person (sign-in,
 *      MFA, API-key creation or reveal, payment, terms, OAuth consent) and
 *      which actions the agent may never take on them;
 *   2. the RISK CLASS per action — composed so that a name that reads as
 *      irreversible (submit, pay, delete, send, publish …) can only make an
 *      action MORE conservative than the server row says, never less;
 *   3. the LIMITS — one table, so CU-1..CU-7 read the same numbers.
 *
 * Everything here is a pure function over an already-captured, already-
 * redacted `Snapshot` (`snapshot.ts`). No browser, no I/O. It adds one rule
 * layer that runs BEFORE `evaluateGate` (`gate.ts`); it does not replace any
 * of the gate's checks, and nothing here can turn a gate refusal into an allow.
 */
import type { ActionVerb } from '../gate.js';
import type { Snapshot, SnapshotElement } from '../types.js';
import type { ReversibilityClass } from '../../types.js';
import type { PersonKind } from '../../decision/person-kinds.js';
import { isPasswordLikeName, isSecureEntry } from '../redact.js';

// ------------------------------------------------------------------ limits

/**
 * The runner's numbers. Changing one is a bar change, not a tuning knob —
 * `contract.spec.ts` pins every value against the bar's limits table.
 */
export const BROWSER_RUNNER_LIMITS = Object.freeze({
  /** One isolated browser per workspace: never two at once for the same workspace. */
  browsersPerWorkspace: 1,
  /** Concurrent browsers on one runner host (16 GB host, 1 GB each, half kept free). */
  browsersPerHost: 8,
  /** Open pages (tabs) inside one workspace's browser. */
  pagesPerBrowser: 3,
  /** Container memory limit for one browser, MiB. */
  memoryMiB: 1024,
  /** Container CPU quota, cores. */
  cpus: 1,
  /** Container pid limit. */
  pids: 256,
  /** Close a browser idle this long, ms (10 min). */
  idleCloseMs: 10 * 60_000,
  /** Hard lifetime of one browser, ms (60 min). Re-opened from the encrypted profile. */
  maxLifetimeMs: 60 * 60_000,
  /** One act (gate -> perform -> read-back), ms. Matches `computer_use.act`'s `timeoutMs`. */
  actionTimeoutMs: 15_000,
  /** One navigation, ms. */
  navigationTimeoutMs: 30_000,
  /** Steps (acts + navigations) per task before stop-and-escalate. */
  stepsPerTask: 60,
  /** Terminal (committing) actions per task. */
  terminalActionsPerTask: 5,
  /** Terminal actions per workspace per hour. */
  terminalActionsPerHour: 20,
  /** Identical consecutive snapshot digests that count as "stuck". */
  repeatedSnapshotsStuck: 3,
  /** How long the agent waits for the person to finish a hand-off, ms (15 min). */
  handoffTimeoutMs: 15 * 60_000,
  /** Live-view token lifetime, ms (5 min); re-issued while the hand-off is open. */
  liveViewTokenTtlMs: 5 * 60_000,
  /** Viewers per live-view token. */
  liveViewViewers: 1,
  /** Screenshot box, CSS px, and its encoded byte cap. */
  screenshotWidth: 1280,
  screenshotHeight: 800,
  screenshotMaxBytes: 300 * 1024,
  /** Elements kept in one snapshot before it is refused as too large to reason over. */
  snapshotMaxElements: 400,
  /** Encrypted profile (cookies + storage) size cap, bytes. */
  profileMaxBytes: 5 * 1024 * 1024,
  /** Hosts on one integration's egress allowlist. */
  egressHostsPerIntegration: 16,
});

// ----------------------------------------------------------------- hand-off

/** The screens that belong to the person. Everything else is the agent's. */
export type HandoffReason = 'sign_in' | 'mfa' | 'api_key' | 'payment' | 'terms' | 'oauth_consent';

/** Fixed precedence when a screen shows several: the first match is reported. */
export const HANDOFF_REASONS: readonly HandoffReason[] = ['sign_in', 'mfa', 'api_key', 'payment', 'terms', 'oauth_consent'];

/** One reason's words: the person-only kind it is, its title, and the fixed message for the agent and the chat. */
export interface HandoffReasonEntry {
  readonly personKind: PersonKind;
  readonly title: string;
  readonly message: string;
}

/**
 * addendum 2 §3.2 (AH5, I29): the ONE reason map. `handoff.ts`'s messages and FD-4b's card kind derive from it; the
 * web's `REASON_TITLE` is a checked mirror of its titles through the committed `handoff-reasons.json`
 * (`handoffReasonMapJson`); FD-4b's own titles stay key-locked to `HANDOFF_REASONS` until the FD-4 card is removed. A
 * new reason needs an entry here, the web mirror, and a migration of `browser_handoffs`' CHECK: each copy has its
 * spec (`handoff-reasons.spec.ts` lists them). The titles are the web's strings of today, so nothing a person sees
 * changes.
 */
export const HANDOFF_REASON_MAP: Readonly<Record<HandoffReason, HandoffReasonEntry>> = Object.freeze({
  sign_in: Object.freeze({
    personKind: 'sign_in', title: 'Sign in',
    message: 'This page asks for a sign-in. The person signs in themselves; the agent never types a password.',
  }),
  mfa: Object.freeze({
    personKind: 'one_time_code', title: 'Enter the code',
    message: 'This page asks for a one-time or verification code. The person enters it themselves.',
  }),
  api_key: Object.freeze({
    personKind: 'api_key', title: 'Create or copy the key',
    message: 'This page creates or shows a key. The person handles it; a revealed key is saved to the encrypted credential store, never shown to the agent.',
  }),
  payment: Object.freeze({
    personKind: 'payment', title: 'Payment details',
    message: 'This page asks for payment details. The person completes it themselves.',
  }),
  terms: Object.freeze({
    personKind: 'terms_consent', title: 'Accept the terms',
    message: 'This page asks to accept terms. Only the person can agree to them.',
  }),
  oauth_consent: Object.freeze({
    personKind: 'terms_consent', title: 'Grant access',
    message: 'This page asks to grant access. Only the person can approve it.',
  }),
});

/** The person-only kinds no browser reason reaches (why, one line each: `handoff-reasons.spec.ts`). */
export const NO_BROWSER_REASON: readonly PersonKind[] = Object.freeze(['password', 'captcha', 'screen_access'] as const);

/** `handoff-reasons.json`, the web mirror's source: the map in `HANDOFF_REASONS` order, as committed. */
export function handoffReasonMapJson(): string {
  return `${JSON.stringify({ reasons: HANDOFF_REASONS.map((reason) => ({ reason, ...HANDOFF_REASON_MAP[reason] })) }, null, 2)}\n`;
}

const FIELD_ROLES = new Set(['textfield', 'textarea', 'searchfield', 'securetextfield', 'combobox', 'spinbutton']);
const PRESS_ROLES = new Set(['button', 'link', 'checkbox', 'switch', 'menuitem', 'radio', 'radiobutton']);

const MFA_NAME = /\b(?:one[\s-]*time[\s-]*(?:code|password|passcode)|otp|verification\s*code|security\s*code|authenticat(?:or|ion)\s*code|2fa|two[\s-]*factor|mfa)\b/i;
const API_KEY_NAME = /\b(?:(?:generate|create|regenerate|reveal|show)\s+(?:new\s+)?(?:api\s*)?(?:key|secret|token)s?|api\s*(?:key|secret)|key\s*secret|client\s*secret|webhook\s*secret|access\s*token)\b/i;
const PAYMENT_NAME = /\b(?:card\s*number|expiry|expiration\s*date|cvv|cvc|csc|name\s+on\s+card|pay(?:\s+now)?|upi\s*(?:id|pin)|add\s+payment\s+method|billing\s+details|place\s+order)\b/i;
const TERMS_NAME = /\b(?:i\s+(?:have\s+read\s+and\s+)?(?:agree|accept)|accept\s+(?:the\s+)?(?:terms|agreement|policy)|terms\s+(?:of\s+(?:service|use)|and\s+conditions|&\s+conditions))\b/i;
const CONSENT_NAME = /\b(?:allow\s+access|authori[sz]e(?:\s+app)?|grant\s+(?:access|permission)s?|wants\s+(?:to\s+)?access)\b/i;

const isField = (e: SnapshotElement): boolean => FIELD_ROLES.has(e.role) || e.role.includes('secure');
const isPress = (e: SnapshotElement): boolean => PRESS_ROLES.has(e.role);

/** A secure-entry field: by role, or because the snapshot layer redacted its value as one. */
export function isSecureField(e: SnapshotElement): boolean {
  return isSecureEntry(e.role, null) || e.redacted?.value === 'secure_field';
}

function isMfaField(e: SnapshotElement): boolean {
  return isField(e) && typeof e.name === 'string' && MFA_NAME.test(e.name);
}

/** A value the snapshot layer hid as a credential, or a field whose name says it holds one. */
function isKeyMaterial(e: SnapshotElement): boolean {
  if (e.redacted?.value === 'credential_pattern' || e.redacted?.name === 'credential_pattern') return true;
  return isField(e) && typeof e.name === 'string' && API_KEY_NAME.test(e.name);
}

function isApiKeyControl(e: SnapshotElement): boolean {
  return isPress(e) && typeof e.name === 'string' && API_KEY_NAME.test(e.name);
}

function isPaymentElement(e: SnapshotElement): boolean {
  if (e.redacted?.value === 'credential_pattern' && /card/i.test(e.name ?? '')) return true;
  return (isField(e) || isPress(e)) && typeof e.name === 'string' && PAYMENT_NAME.test(e.name);
}

function isTermsControl(e: SnapshotElement): boolean {
  return isPress(e) && typeof e.name === 'string' && TERMS_NAME.test(e.name);
}

function isConsentControl(e: SnapshotElement): boolean {
  return isPress(e) && typeof e.name === 'string' && CONSENT_NAME.test(e.name);
}

/** Which person-only reason, if any, this one element carries. */
export function personOnlyReasonOf(e: SnapshotElement): HandoffReason | null {
  if (isSecureField(e)) return 'sign_in';
  if (isMfaField(e)) return 'mfa';
  if (isKeyMaterial(e) || isApiKeyControl(e)) return 'api_key';
  if (isPaymentElement(e)) return 'payment';
  // Any other field whose name marks a secret (passcode, PIN, security answer),
  // or whose value the snapshot layer hid as one: its label or placeholder said
  // so, and a snapshot element carries neither (CU-3 attempt 2).
  if (isField(e) && (isPasswordLikeName(e.name) || e.redacted?.value === 'password_like_field')) return 'sign_in';
  if (isTermsControl(e)) return 'terms';
  if (isConsentControl(e)) return 'oauth_consent';
  return null;
}

export interface HandoffDetection {
  reason: HandoffReason;
  /** Refs of every element that carried a person-only reason (any reason), in snapshot order. */
  refs: string[];
}

/**
 * Does this screen belong to the person? Returns the highest-precedence reason on the screen, or `null` when the
 * agent may carry on. Run on every snapshot, before the model sees it: a non-null result stops the run and opens the
 * hand-off.
 */
export function detectHandoff(snapshot: Snapshot): HandoffDetection | null {
  const found = new Map<HandoffReason, true>();
  const refs: string[] = [];
  for (const e of snapshot.elements) {
    const r = personOnlyReasonOf(e);
    if (r === null) continue;
    found.set(r, true);
    refs.push(e.ref);
  }
  const reason = HANDOFF_REASONS.find((r) => found.has(r));
  return reason === undefined ? null : { reason, refs };
}

export type PersonOnlyRefusalCode = 'PERSON_ONLY';

export interface PersonOnlyRefusal {
  allowed: false;
  code: PersonOnlyRefusalCode;
  reason: HandoffReason;
  detail: string;
}

/**
 * The agent's half of the hand-off, enforced per action: refused when the
 * TARGET element is person-only. Typing into any secure, password-like, MFA,
 * key or payment field is refused; pressing a terms, consent, key-creation or
 * payment control is refused. Reading such a screen is not an action and is
 * not refused here — the snapshot layer has already redacted its values.
 *
 * `select`/`check`/`uncheck` on a person-only element are refused too: a
 * terms checkbox is exactly the case.
 */
export function checkPersonOnly(verb: ActionVerb, target: SnapshotElement): PersonOnlyRefusal | null {
  const reason = personOnlyReasonOf(target);
  if (reason === null) return null;
  return {
    allowed: false,
    code: 'PERSON_ONLY',
    reason,
    detail: `"${verb}" on ${target.role} ${JSON.stringify(target.name)} is the person's step (${reason}); hand off`,
  };
}

// --------------------------------------------------------------- risk class

/**
 * Names that read as committing. Matched word-bounded on the resolved
 * element's accessible name. Used ONLY to raise conservatism.
 */
const IRREVERSIBLE_NAME = /\b(?:submit|pay|purchase|buy|place\s+order|checkout|delete|remove|destroy|erase|send|publish|post|deploy|release|confirm|transfer|refund|revoke|deactivate|disable|cancel\s+(?:subscription|account|plan|order)|close\s+account|archive|approve|sign\s+and\s+submit)\b/i;

const CONSERVATISM: Record<ReversibilityClass, number> = { reversible: 0, compensatable: 1, terminal: 2 };

/** What the element's own name says, ignoring every server row. */
export function nameReversibility(verb: ActionVerb, target: Pick<SnapshotElement, 'name'>): ReversibilityClass {
  if (verb !== 'click') return 'reversible';
  return typeof target.name === 'string' && IRREVERSIBLE_NAME.test(target.name) ? 'terminal' : 'reversible';
}

/**
 * The class an action runs under: the MORE conservative of the server row
 * (`classifyComputerUseAction` in `tools/computer-use.tool.ts`, terminal when
 * unmatched) and the name rule above. A server row cannot lower a "Delete"
 * button to reversible; the name rule cannot lower anything at all.
 */
export function composeReversibility(server: ReversibilityClass, byName: ReversibilityClass): ReversibilityClass {
  return CONSERVATISM[byName] > CONSERVATISM[server] ? byName : server;
}

// ---------------------------------------------------------------- read-back

/** How a screen write is confirmed. Page state is always required. */
export type ReadBackKind = 'page_state' | 'page_state_and_api';

/**
 * `page_state` = `verifyEffect` over a fresh snapshot (`verify.ts`).
 * `page_state_and_api` = that, AND the integration's own API read returns the
 * object — required whenever the integration declares an API read for the
 * object written. An integration that has one may not settle for the page.
 */
export function readBackFor(integrationHasApiRead: boolean): ReadBackKind {
  return integrationHasApiRead ? 'page_state_and_api' : 'page_state';
}
