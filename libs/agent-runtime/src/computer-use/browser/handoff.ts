/**
 * CU-3 — the hand-off, as pure code.
 *
 * CU-0 decided WHICH screens belong to the person (`contract.ts`
 * `detectHandoff`, `checkPersonOnly`). This file fixes what the two sides
 * exchange while the person has the page: the view the agent and the chat
 * read, the person's input (the only way a person's keystrokes reach the
 * browser), and a revealed key on its way to the credential store. No I/O.
 */
import { z } from 'zod';
import { adapterRedactionReason, findCredential, governingSecretLabel, inlineSecretOf, isSecureEntry, labelledNameReason, labelledValueReason, secretLabelContexts } from '../redact.js';
import type { RawElement, Snapshot, SnapshotElement } from '../types.js';
import { BROWSER_RUNNER_LIMITS, HANDOFF_REASONS, HANDOFF_REASON_MAP, personOnlyReasonOf, type HandoffDetection, type HandoffReason } from './contract.js';

export const HANDOFF_LIMITS = Object.freeze({
  /** CU-0 §4: how long the person has, ms. */
  timeoutMs: BROWSER_RUNNER_LIMITS.handoffTimeoutMs,
  /** CU-0 §4: one live-view token lives this long; a new one replaces it (one viewer). */
  liveViewTokenTtlMs: BROWSER_RUNNER_LIMITS.liveViewTokenTtlMs,
  liveViewTokenBytes: 32,
  /** Characters in one `type` input. */
  personTextChars: 256,
  /** Person inputs per hand-off (the DB CHECK is the floor). */
  personInputs: 600,
  frameWidth: BROWSER_RUNNER_LIMITS.screenshotWidth,
  frameHeight: BROWSER_RUNNER_LIMITS.screenshotHeight,
  frameMaxBytes: BROWSER_RUNNER_LIMITS.screenshotMaxBytes,
  scrollMax: 2_000,
  /** Revealed secrets read from one page, and the size of each. */
  revealedSecrets: 8,
  revealedValueChars: 512,
  revealedLabelChars: 80,
  /** Between two page checks while the agent's tool waits for the person. */
  watchIntervalMs: 2_000,
  /** Consecutive "complete" verdicts on ONE document before the agent gets the page back. */
  watchSettleChecks: 2,
  /** One tool call waits at most this long (inside the 15-minute hand-off window). */
  agentWaitMs: 300_000,
  /** Person steps (sign-in, then MFA, then a key …) one tool call waits through. */
  personStepsPerCall: 4,
});

export type HandoffStatus = 'open' | 'done' | 'timed_out' | 'cancelled';

/** What the agent (tool result) and the chat (route) see. Never a value from the page. */
export interface HandoffView {
  id: string;
  reason: HandoffReason;
  status: HandoffStatus;
  /** ISO 8601, UTC. */
  requestedAt: string;
  expiresAt: string;
  message: string;
  /** The integration whose saved sign-in expired (this hand-off asks the person to sign in again). */
  expiredIntegration?: string | null;
  /** When the agent stopped waiting and the person was told (once). */
  waitNotifiedAt?: string | null;
}

/** addendum 2 §3.2 (AH5): derived from the one reason map, unchanged (pinned in `handoff-reasons.spec.ts`). */
const MESSAGES: Readonly<Record<HandoffReason, string>> = Object.freeze(
  Object.fromEntries(HANDOFF_REASONS.map((reason) => [reason, HANDOFF_REASON_MAP[reason].message])) as Record<HandoffReason, string>,
);

/**
 * The fixed, value-free message for a reason. A sign-in that replaces an expired saved one says so, so the person
 * knows why they are asked again.
 */
export function handoffMessage(reason: HandoffReason, expiredIntegration?: string | null): string {
  if (reason === 'sign_in' && expiredIntegration) {
    return `Your saved sign-in to ${expiredIntegration} has expired. Please sign in again; the agent never types a password and continues after you finish.`;
  }
  return MESSAGES[reason];
}

/** What the agent is told when it stopped waiting and the person still has the page. */
export function agentHandoffNotice(view: HandoffView): string {
  return `${view.message} The browser is with the person until ${view.expiresAt}. `
    + 'The page is checked on its own: when they finish, the browser is yours again and the next computer_use__snapshot returns the page.';
}

/**
 * What the person is told, once, when the agent stops waiting. Only what will happen: the browser stays open, and a
 * later turn reuses it. Nothing resumes a run that has ended, so the person is asked to say so in the chat (defect
 * h). Once the step is done an unused browser closes after `idleCloseMs`, and the page goes with it, so the message
 * says how long "as you left it" holds.
 */
export function waitTimedOutMessage(view: Pick<HandoffView, 'expiresAt'>): string {
  const idleMinutes = Math.round(BROWSER_RUNNER_LIMITS.idleCloseMs / 60_000);
  return `I have stopped waiting for this step, but the browser stays open for you until ${view.expiresAt} (UTC). `
    + `When you have finished it, tell me in the chat within ${idleMinutes} minutes and I will pick the task up from the page `
    + `as you left it; after ${idleMinutes} minutes without use the browser closes.`;
}

/** How a hand-off was found finished. */
export type DoneEvidence = 'person_done' | 'signed_in_marker' | 'left_page' | 'key_stored';

/** What one page check concluded. */
export type HandoffAssessment =
  | { verdict: 'complete'; evidence: Exclude<DoneEvidence, 'person_done'> }
  | { verdict: 'person_step'; reason: HandoffReason }
  | { verdict: 'no_evidence' };

/** What the agent's waiting tool call ends with. */
export type HandoffWait =
  | { state: 'done'; evidence: DoneEvidence; waitedMs: number }
  /** `checkFailed`: a page check could not be journaled (its code); the hand-off stays open and nothing is resolved. */
  | { state: 'waiting'; view: HandoffView; waitedMs: number; tellPerson: string | null; checkFailed: string | null }
  | { state: 'closed'; status: 'timed_out' | 'cancelled' | 'gone'; waitedMs: number };

const AUTH_SEGMENT = /^(?:(?:log|sign)[-_]?(?:in|on|up)|login|signin|auth|authn|oauth2?|sso|saml|mfa|2fa|otp|totp|verify|verification|challenge|callback|consent|authorize|session|sessions|password|reset|forgot|checkout)$/i;

/**
 * The approval, check-email and magic-link steps that follow a password. A URL signal, matched per path segment,
 * never page wording.
 */
const VERIFY_SEGMENT = /^(?:approve|approval|approve-?device|device-?(?:approval|authori[sz]e|authori[sz]ation|verify)|notifications?|push|waiting|check-?(?:email|inbox)|email-?sent|magic-?link)$/i;

/**
 * The same vocabulary, matched per WORD of a segment, not per whole segment, so a compound step (`verify-phone`,
 * `two-factor`, `login_verification`, `verifyEmail`, `mfa-sms-challenge`) stays pending. A segment's words are split
 * on `-`, `_`, `.`, `~`, `+` and lower-to-upper case changes; a word, or two adjacent words joined (`sign`+`in`,
 * `two`+`factor`, `check`+`email`), is tested. Over-matching only makes the wait longer (the person may still press
 * Done); under-matching hands an unfinished sign-in to the agent, so the list errs wide.
 */
const AUTH_WORD = /^(?:login|logon|signin|signon|signup|logout|auth|authn|authenticate|authentication|oauth2?|sso|saml|mfa|2fa|otp|totp|twofactor|2step|twostep|verify|verification|challenge|callback|consent|authorize|authorization|session|sessions|password|passwordless|reset|forgot|checkout|checkpoint|webauthn|passkey|passkeys|captcha)$/i;

/** The words of one path segment (handover re-try): `verifyPhone` → verify, phone; `two-factor` → two, factor. */
export function segmentWords(segment: string): string[] {
  let decoded = segment;
  try { decoded = decodeURIComponent(segment); } catch { /* keep it raw */ }
  return decoded.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s\-_.~+]+/).filter((w) => w !== '').map((w) => w.toLowerCase());
}

function isAuthSegment(segment: string): boolean {
  if (AUTH_SEGMENT.test(segment) || VERIFY_SEGMENT.test(segment)) return true;
  const words = segmentWords(segment);
  const test = (w: string) => AUTH_WORD.test(w) || AUTH_SEGMENT.test(w) || VERIFY_SEGMENT.test(w);
  return words.some((w, i) => test(w) || (i + 1 < words.length && test(w + words[i + 1])));
}

/** A URL whose path is part of a sign-in, code, consent, approval or payment flow. Unparseable counts as one. */
export function isAuthPath(url: string): boolean {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return true;
  }
  return path.split('/').some(isAuthSegment);
}

/** The origin of a URL, or '' when it does not parse (a page with no origin is never the task's). */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** origin + pathname: the page, without its query (a query can carry a code or a token). */
export function pageKeyOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

const SIGNED_IN_CONTROL = /^\s*(?:(?:sign|log)[\s-]?out\b|logout\b)/i;
const MARKER_ROLES = new Set(['link', 'button', 'menuitem']);
/** Controls a page offers only to someone who can use it; the address bar is the browser's, not the page's. */
const PAGE_CONTROL_ROLES = new Set(['button', 'link', 'textfield', 'textarea', 'searchfield', 'checkbox', 'radiobutton', 'radio', 'combobox',
  'popupbutton', 'menubutton', 'menuitem', 'tab', 'switch', 'option', 'row', 'cell', 'listitem']);

/** The page offers a sign-out (only a signed-in person is offered one). */
export function hasSignedInMarker(snapshot: Snapshot): boolean {
  return snapshot.elements.some((e) => MARKER_ROLES.has(e.role) && typeof e.name === 'string' && SIGNED_IN_CONTROL.test(e.name));
}

/**
 * Is the person's step done, judged from the page alone? A person-only screen still showing is `person_step`; a key
 * step is complete only once a key reached the credential store. Otherwise the page must be on the TASK's origin
 * (`taskOrigin`), off every sign-in and verification path the hand-off saw (`authPaths`, `isAuthPath`), and have
 * controls. On such a page a signed-in marker completes it (`signed_in_marker`), and so does simply being there
 * (`left_page`). No wording is read: a phrase never completes or blocks. Anything else is `no_evidence` (keep
 * waiting). The caller also needs `watchSettleChecks` of these on one document. Known limit, recorded in the spec
 * (C7): pending copy on a non-auth path of the task origin completes.
 */
export function assessHandoff(input: {
  reason: HandoffReason;
  snapshot: Snapshot;
  raw: RawElement | null;
  url: string;
  authPaths: ReadonlySet<string>;
  keysStored: number;
  taskOrigin: string | null;
}): HandoffAssessment {
  const screen = detectHandoffScreen(input.snapshot, input.raw);
  if (screen) return { verdict: 'person_step', reason: screen.reason };
  if (input.reason === 'api_key') return input.keysStored > 0 ? { verdict: 'complete', evidence: 'key_stored' } : { verdict: 'no_evidence' };
  const key = pageKeyOf(input.url);
  const controls = input.snapshot.elements.some((e) => PAGE_CONTROL_ROLES.has(e.role));
  const onTask = input.taskOrigin !== null && originOf(input.url) === input.taskOrigin
    && key !== '' && !input.authPaths.has(key) && !isAuthPath(input.url) && controls;
  if (!onTask) return { verdict: 'no_evidence' };
  if (hasSignedInMarker(input.snapshot)) return { verdict: 'complete', evidence: 'signed_in_marker' };
  return { verdict: 'complete', evidence: 'left_page' };
}

export const PERSON_KEYS = ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'] as const;

/** The person's input while they hold the page. Coordinates are frame pixels (1280x800). */
export const PersonInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('click'),
    x: z.number().int().min(0).max(HANDOFF_LIMITS.frameWidth - 1),
    y: z.number().int().min(0).max(HANDOFF_LIMITS.frameHeight - 1),
  }).strict(),
  z.object({ kind: z.literal('type'), text: z.string().min(1).max(HANDOFF_LIMITS.personTextChars) }).strict(),
  z.object({ kind: z.literal('key'), key: z.enum(PERSON_KEYS) }).strict(),
  z.object({ kind: z.literal('scroll'), dy: z.number().int().min(-HANDOFF_LIMITS.scrollMax).max(HANDOFF_LIMITS.scrollMax) }).strict(),
]);
export type PersonInput = z.infer<typeof PersonInputSchema>;

/** A key the container read off the page after the person revealed it. Goes to the sink, never further. */
export interface RevealedSecret {
  label: string;
  value: string;
}

export type SecretField = 'apiKey' | 'keyId' | 'keySecret' | 'clientSecret' | 'webhookSecret';

/** Which `ConnectionSecrets` field a revealed key's label maps to. */
export function secretFieldFor(label: string): SecretField {
  if (/key[\s_-]*id/i.test(label)) return 'keyId';
  if (/webhook/i.test(label)) return 'webhookSecret';
  if (/client[\s_-]*secret/i.test(label)) return 'clientSecret';
  if (/secret/i.test(label)) return 'keySecret';
  return 'apiKey';
}

/** Validates a container's `reveal` reply. Anything malformed is dropped, never repaired. */
export function parseRevealed(reply: unknown): RevealedSecret[] {
  const list = (reply as { secrets?: unknown })?.secrets;
  if (!Array.isArray(list)) return [];
  const out: RevealedSecret[] = [];
  for (const item of list.slice(0, HANDOFF_LIMITS.revealedSecrets)) {
    const label = (item as { label?: unknown })?.label;
    const value = (item as { value?: unknown })?.value;
    if (typeof label !== 'string' || typeof value !== 'string') continue;
    if (value.length === 0 || value.length > HANDOFF_LIMITS.revealedValueChars) continue;
    out.push({ label: label.slice(0, HANDOFF_LIMITS.revealedLabelChars), value });
  }
  return out;
}

/** The credential token inside `text` (a key in a sentence), or the whole text for a multi-word shape (PEM, "Bearer …"). */
function credentialIn(text: string): string | null {
  const kind = findCredential(text);
  // A card number is the person's payment detail, never a key to keep.
  if (kind === null || kind === 'card_number') return null;
  for (const token of text.split(/\s+/)) {
    const k = findCredential(token);
    if (k !== null && k !== 'card_number') return token.replace(/[.,;:)\]}'"]+$/, '');
  }
  return text;
}

/**
 * The keys a page shows, read from its RAW tree (`runner.ts` runs this inside
 * the container; the fake channel runs the same function). A key is:
 *   - a field VALUE with a credential shape, or a secret-shaped value in a field
 *     labelled as a key;
 *   - TEXT with a credential shape, or secret-shaped text under a key label.
 * "Labelled" is redact.ts's structural rule (`secretLabelContexts`: own label,
 * table column header, preceding sibling, parent), the same map the snapshot
 * redacts with, so whatever is hidden from the model is what reaches the store.
 * The stored label is the governing one. Never a secure field (a password is
 * never read, here or anywhere), never a card number.
 */
export function findRevealedSecrets(root: RawElement): RevealedSecret[] {
  const out: RevealedSecret[] = [];
  const seen = new Set<string>();
  const contexts = secretLabelContexts(root);
  const add = (label: string | null | undefined, value: string) => {
    if (out.length >= HANDOFF_LIMITS.revealedSecrets || value.length > HANDOFF_LIMITS.revealedValueChars || seen.has(value)) return;
    seen.add(value);
    out.push({ label: (label?.trim() || 'API key').slice(0, HANDOFF_LIMITS.revealedLabelChars), value });
  };
  const visit = (el: RawElement, previous?: RawElement) => {
    if (isSecureEntry(el.role, el.subrole)) return;
    const value = typeof el.value === 'string' ? el.value.trim() : '';
    const name = typeof el.name === 'string' ? el.name.trim() : '';
    const label = governingSecretLabel(contexts, el);
    if (value) {
      const found = credentialIn(value);
      const inline = inlineSecretOf(value);
      // A field's own name labels a credential-shaped value ("Key Id"), even under a key label.
      if (found !== null) add(el.name ?? el.label ?? el.placeholder ?? label, found);
      else if (inline !== null) add(inline.label, inline.value);
      else if (labelledValueReason(contexts, el) !== null) add(label, value);
    } else if (name) {
      const found = credentialIn(name);
      // CU-3 attempt 3 (VERDICT-2 F1): "Key Secret: 9vJr…" in one name stores 9vJr… under "Key Secret".
      const inline = inlineSecretOf(name);
      if (found !== null) add(inline?.label ?? contexts.get(el) ?? previous?.name ?? null, found);
      else if (inline !== null) add(inline.label, inline.value);
      else if (labelledNameReason(contexts, el) !== null) add(contexts.get(el), name);
    }
    (el.children ?? []).forEach((child, i) => visit(child, i > 0 ? el.children![i - 1] : undefined));
  };
  visit(root);
  return out;
}

const FIELD_ROLES = new Set(['textfield', 'textarea', 'searchfield', 'securetextfield', 'combobox', 'spinbutton']);

/** A field, or an element whose value or name the snapshot layer hid as a secret. */
function isFieldOrRevealed(e: SnapshotElement): boolean {
  return FIELD_ROLES.has(e.role) || e.role.includes('secure') || e.redacted !== undefined;
}

/**
 * Is this a sign-in, MFA, API-key or payment SCREEN, which stops the agent on sight? `detectHandoff` (CU-0) over the
 * person-only FIELDS and revealed values only. A person-only BUTTON (pay, accept terms, allow access, generate key)
 * does not stop the agent on sight --- a dashboard with a "Pay now" banner is not a payment screen --- it is refused
 * when the agent tries to press it (`checkPersonOnly`), and that refusal opens the hand-off.
 *
 * CU-4 attempt 2 (VERDICT-1 F1): when no field matched, a site that no longer
 * accepts the sign-in and says so in words, with no form on the page, is a
 * sign-in screen too (`detectAuthExpiredMessage`). `raw` is the page's
 * redacted RAW tree: the snapshot prunes prose (a heading, a paragraph, an
 * unnamed alert), and that is where such a message is.
 */
export function detectHandoffScreen(snapshot: Snapshot, raw?: RawElement | null): HandoffDetection | null {
  const found = new Set<HandoffReason>();
  const refs: string[] = [];
  for (const e of snapshot.elements) {
    if (!isFieldOrRevealed(e)) continue;
    const r = personOnlyReasonOf(e);
    if (r === null) continue;
    found.add(r);
    refs.push(e.ref);
  }
  // CU-3 attempt 3 (VERDICT-2 F2): the snapshot prunes static text, so a key
  // the redactor hid there is not among its elements. Any RAW element redacted
  // as a credential is a revealed key: the screen stops the agent, and the
  // hand-off's finish path reads it into the credential store.
  // An explicit sign-in message still outranks it (sign_in precedes api_key).
  const keyInRaw = raw != null && hasRedactedCredential(raw);
  if (keyInRaw) found.add('api_key');
  if (refs.length > 0) {
    const reason = HANDOFF_REASONS.find((r) => found.has(r));
    if (reason !== undefined) return { reason, refs };
  }
  return detectAuthExpiredMessage(snapshot, raw) ?? (keyInRaw ? { reason: 'api_key', refs } : null);
}

/** A raw (already redacted) element whose name or value was hidden as a credential. A secure field is a sign-in, not a key. */
function hasRedactedCredential(el: RawElement): boolean {
  if (!isSecureEntry(el.role, el.subrole)
    && (adapterRedactionReason(el.redacted?.name) === 'credential_pattern' || adapterRedactionReason(el.redacted?.value) === 'credential_pattern')) return true;
  return (el.children ?? []).some(hasRedactedCredential);
}

/** Says, on its own, that the sign-in is no longer accepted. */
const AUTH_EXPIRED_STRONG: readonly RegExp[] = [
  /\b(?:sign|log)[\s-]?in\s+again\b/i,
  /\bre-?authenticat(?:e|ion|ing)\b/i,
  /\bre-(?:sign|log)[\s-]?in\b/i,
  /\byou(?:'ve|\s+have)\s+been\s+(?:signed|logged)\s+out\b/i,
  /\byou\s+were\s+(?:signed|logged)\s+out\b/i,
  /\byou(?:'re|\s+are)\s+(?:now\s+)?(?:signed|logged)\s+out\b/i,
  /\b(?:sign[\s-]?in|log[\s-]?in|login|authentication)\s+(?:session\s+)?(?:has\s+)?(?:expired|timed\s+out)\b/i,
];
/** An ended session: a sign-in only together with a sign-in control (a checkout session is not one). */
const SESSION_ENDED = /\b(?:your|the)\s+session\s+(?:has\s+)?(?:expired|timed\s+out|ended)\b|^\s*session\s+(?:has\s+)?(?:expired|timed\s+out)\W*$/i;
const SIGN_IN_CONTROL = /^\s*(?:sign[\s-]?in|log[\s-]?in|login)\b/i;
const CONTROL_ROLES = new Set(['link', 'button']);

/**
 * CU-4 attempt 2: an explicit "your sign-in is no longer accepted" MESSAGE ---
 * the page title, or the name of any element that is not a field, a secure
 * entry or a redacted value, in the snapshot or the raw tree. Never a field's
 * value. Fixed phrases only: a non-auth error ("Something went wrong", a 404,
 * an expired link, trial or checkout session) stays an ordinary page; wording
 * outside these phrases is still missed. Refs are the snapshot elements that
 * carried the message (empty when only pruned prose did).
 */
export function detectAuthExpiredMessage(snapshot: Snapshot, raw?: RawElement | null): HandoffDetection | null {
  let strong = false;
  let session = false;
  let control = false;
  const refs: string[] = [];
  const consider = (role: string, name: string | null | undefined, ref?: string) => {
    if (typeof name !== 'string' || name.trim() === '') return;
    const isStrong = AUTH_EXPIRED_STRONG.some((re) => re.test(name));
    const isSession = !isStrong && SESSION_ENDED.test(name);
    strong ||= isStrong;
    session ||= isSession;
    if ((isStrong || isSession) && ref) refs.push(ref);
    if (CONTROL_ROLES.has(role) && SIGN_IN_CONTROL.test(name)) control = true;
  };
  consider('window', snapshot.window);
  for (const e of snapshot.elements) {
    if (!isFieldOrRevealed(e)) consider(e.role, e.name, e.ref);
  }
  const visit = (el: RawElement) => {
    const role = el.role.toLowerCase().replace(/^ax/, '').replace(/[\s_-]/g, '');
    // A redacted ancestor (a key somewhere in its text) does not hide its children's message.
    if (!FIELD_ROLES.has(role) && !isSecureEntry(el.role, el.subrole) && el.redacted === undefined) consider(role, el.name);
    (el.children ?? []).forEach(visit);
  };
  if (raw) visit(raw);
  return strong || (session && control) ? { reason: 'sign_in', refs } : null;
}
