/**
 * Snapshot redaction — architecture spec §2.4.
 *
 * Capture reads whatever is on screen. A native-binding capture once surfaced
 * a plaintext API key sitting in a Notes window: nothing was wrong, the key was
 * simply on screen. So the snapshot layer is where the consequence is
 * contained, and `buildSnapshot` applies this module to EVERY element, with no
 * option to turn it off --- an opt-out would be exactly the "code path that
 * obtains an unredacted snapshot" §2.4 forbids.
 *
 * This file is pure: patterns and decisions only. `snapshot.ts` applies them
 * and records what it did (per-element flags and a snapshot-level count), so a
 * redacted field can never be mistaken for an empty one.
 *
 * The three rules, in the order they are applied to an element's VALUE (the
 * first that fires is the recorded reason):
 *
 *   1. secure_field        role or subrole marks secure entry. The value is
 *                          replaced even when empty --- whether a password
 *                          field is empty is itself not reported.
 *   2. password_like_field the element's NAME, PLACEHOLDER or LABEL reads like
 *                          a secret's label, regardless of role (an app may
 *                          use a plain textfield for a secret). Replaces a
 *                          present value.
 *   3. credential_pattern  the value itself contains a known credential shape.
 *
 * NAMES and the window title get rule 3 only. A name that contains a
 * credential (a statictext's name IS its displayed value, `ax-helper.py`) is
 * replaced whole; the element keeps its ref, role, state and path, so the
 * structure the gate reasons about survives.
 *
 * WHOLE-FIELD replacement, never span replacement: a PEM header matched inside
 * a note would otherwise leave the key body beside it, and a high-entropy
 * token split across a line break would leave half a secret. The cost is
 * losing the rest of that field's text, which is the safe direction.
 *
 * STATED LIMITS:
 *   - A secret with no recognisable shape in a field with no secret-like label
 *     (a password typed into an unlabelled plain textfield, a PIN shown as
 *     static text) is not detectable here. The native helper reads the
 *     placeholder and the label (`AXPlaceholderValue`, `AXTitleUIElement`) on
 *     text-entry roles; the osascript baseline adapter reads the placeholder
 *     but cannot resolve the label (measured live).
 *   - English labels only.
 *   - False positives are possible (a 16-digit order number that passes Luhn,
 *     a 32+ hex checksum). They fail closed: a redacted value cannot satisfy a
 *     constraint or a `value` expectation.
 */

import type { ElementRedaction, RawElement, RedactionReason } from './types.js';

export type { RedactionReason };

export const REDACTION_REASONS: readonly RedactionReason[] = ['secure_field', 'password_like_field', 'credential_pattern'];

/** What replaces a redacted field. Deliberately unlike any real value, and self-describing to a model. */
export function redactionPlaceholder(reason: RedactionReason): string {
  return `[REDACTED:${reason}]`;
}

/** Normalised the same way `snapshot.ts` normalises roles (`AXSecureTextField` -> `securetextfield`). */
const normalise = (role: string | null | undefined): string =>
  typeof role === 'string' ? role.toLowerCase().replace(/^ax/, '').replace(/[\s_-]/g, '') : '';

/**
 * Rule 1. macOS reports a password field as role `AXTextField` with SUBROLE
 * `AXSecureTextField`; other platforms and adapters may put it in the role.
 * Either counts. `secure` anywhere in the normalised string is broad on
 * purpose --- a false positive here costs one hidden value.
 */
export function isSecureEntry(role: string | null | undefined, subrole: string | null | undefined): boolean {
  return normalise(role).includes('secure') || normalise(subrole).includes('secure');
}

/**
 * Rule 2 --- labels that mark a secret. Word-bounded so "Passport",
 * "Compass" and "Bypass" do not match. `pin` matches a "Pin" button too; that
 * is harmless, because only a VALUE is ever replaced and buttons rarely have
 * one.
 */
const PASSWORD_LIKE_NAME = new RegExp(
  '\\b(?:'
    + 'pass(?:word|code|phrase)s?|passwd|pwd'
    + '|pin(?:\\s*(?:code|number))?'
    + '|secret(?:\\s*(?:key|answer))?|security[\\s_-]*(?:answer|code)'
    + '|one[\\s-]*time[\\s-]*(?:code|password|passcode)|otp|cvv|cvc|csc'
    + '|api[\\s_-]*key|(?:access|auth|refresh|bearer|api|session)[\\s_-]*token|private[\\s_-]*key'
    + ')\\b',
  'i',
);

export function isPasswordLikeName(name: string | null | undefined): boolean {
  return typeof name === 'string' && PASSWORD_LIKE_NAME.test(name);
}

/**
 * Labels a dashboard puts beside a revealed key (Razorpay's "Key Secret", "API key", "Client secret"). Narrower than
 * `PASSWORD_LIKE_NAME`: a password, PIN, OTP or card code is never a key to keep.
 */
// CU-3 attempt 2: a bare "Token" or "Secret" ("Signing secret", "Secret")
// labels a key too; "Secret answer/question" is the person's, never a key.
const SECRET_LABEL = /\b(?:api[\s_-]*(?:key|secret)|key[\s_-]*secret|secret[\s_-]*key|client[\s_-]*secret|webhook[\s_-]*secret|(?:access|auth|refresh|bearer|api)[\s_-]*token|private[\s_-]*key|tokens?|secrets?(?![\s_-]*(?:answer|question)))\b/i;

export function isSecretLabel(name: string | null | undefined): boolean {
  return typeof name === 'string' && SECRET_LABEL.test(name);
}

/** One token, 16-512 chars, letters AND digits: what a key looks like when it has no known prefix. */
function isSecretShapedToken(text: string | null): boolean {
  return text !== null && text.length >= 16 && text.length <= 512 && !/\s/.test(text) && /[A-Za-z]/.test(text) && /\d/.test(text);
}

/**
 * CU-3 sibling rule: a key with no known shape, shown as TEXT (no value)
 * straight after a secret label ("Key Secret" | "9vJr…"), is redacted as a
 * credential. Names otherwise get rule 3 only, which a 24-char random secret
 * does not trip.
 */
export function isLabelledSecret(previousSiblingName: string | null | undefined, el: Pick<RawElement, 'name' | 'value'>): boolean {
  return isSecretLabel(previousSiblingName) && trimmed(el.value) === null && isSecretShapedToken(trimmed(el.name));
}

const ROW_ROLE = /^(?:ax)?row$/i;
const CELL_ROLE = /^(?:ax)?(?:cell|gridcell|columnheader|rowheader)$/i;
const HEADER_CELL_ROLE = /^(?:ax)?columnheader$/i;
const ROWGROUP_ROLE = /^(?:ax)?rowgroup$/i;
const LABEL_TEXT_DEPTH = 3;

/**
 * The text an element shows nearest to what follows it: its LAST named
 * descendant's (≤ 3 levels), else its own name. A container's own name
 * ("Credentials") is further from the next element than its last line.
 */
function labelTextOf(el: RawElement, depth = 0): string | null {
  const kids = depth < LABEL_TEXT_DEPTH ? el.children ?? [] : [];
  for (let i = kids.length - 1; i >= 0; i -= 1) {
    const text = labelTextOf(kids[i], depth + 1);
    if (text !== null) return text;
  }
  return trimmed(el.name);
}

const cellsOf = (row: RawElement): RawElement[] => (row.children ?? []).filter((c) => CELL_ROLE.test(c.role));

/** The table's rows in order, through one `rowgroup` level. */
function rowsOf(table: RawElement): RawElement[] {
  const rows: RawElement[] = [];
  for (const child of table.children ?? []) {
    if (ROW_ROLE.test(child.role)) rows.push(child);
    else if (ROWGROUP_ROLE.test(child.role)) for (const r of child.children ?? []) if (ROW_ROLE.test(r.role)) rows.push(r);
  }
  return rows;
}

/** The header row: the first row holding a `columnheader`, else the first row. */
function headerRowOf(table: RawElement): RawElement | null {
  const rows = rowsOf(table);
  return rows.find((r) => cellsOf(r).some((c) => HEADER_CELL_ROLE.test(c.role))) ?? rows[0] ?? null;
}

/**
 * CU-3 attempt 2 (VERDICT-handover 1): the secret label that GOVERNS each
 * element of the page, resolved from its structure, so a key is paired with
 * its label however the page lays it out. Per element, the first that applies:
 *   1. a table cell with a header row: the header cell in the same column
 *      DECIDES (a "Key Id" column never borrows a "Key Secret" label);
 *   2. the nearest preceding sibling that shows text (`labelTextOf`) decides;
 *   3. else the parent's label, inherited down the subtree.
 * Only labels that pass `isSecretLabel` are kept. Raw-tree redaction, snapshot
 * redaction and the revealed-key reader all use this one map. Keyed by the
 * caller's own element objects.
 */
export function secretLabelContexts(root: RawElement): Map<RawElement, string> {
  const out = new Map<RawElement, string>();
  const visit = (el: RawElement, parent: RawElement | null, grandparent: RawElement | null, ancestors: RawElement[], previous: RawElement[], inherited: string | null) => {
    let label: string | null = inherited;
    let decided = false;
    if (parent !== null && ROW_ROLE.test(parent.role) && CELL_ROLE.test(el.role)) {
      const table = grandparent !== null && ROWGROUP_ROLE.test(grandparent.role) ? ancestors[ancestors.length - 3] ?? null : grandparent;
      const header = table ? headerRowOf(table) : null;
      if (header !== null && header !== parent) {
        const index = cellsOf(parent).indexOf(el);
        const headerCell = cellsOf(header)[index];
        if (headerCell !== undefined) {
          const text = labelTextOf(headerCell);
          label = text !== null && isSecretLabel(text) ? text : null;
          decided = true;
        }
      }
    }
    if (!decided) {
      for (let i = previous.length - 1; i >= 0; i -= 1) {
        const text = labelTextOf(previous[i]);
        if (text === null) continue;
        if (isSecretLabel(text)) { label = text; break; }
        // An earlier secret-shaped sibling (a key) is skipped: "Key Secret | key1 | key2" pairs both.
        if (!isSecretShapedToken(text)) break;
      }
    }
    if (label !== null) out.set(el, label);
    const kids = el.children ?? [];
    const path = [...ancestors, el];
    kids.forEach((child, i) => visit(child, el, parent, path, kids.slice(0, i), label));
  };
  visit(root, null, null, [], [], null);
  return out;
}

/**
 * CU-3 attempt 3 (VERDICT-2 F1): a key label and the key in ONE string
 * ("Key Secret: 9vJr…", "API key = 9vJr…", "Your token is 9vJr…"): a secret
 * label, an optional separator (`:` `=` a dash, "is", "was"), then one
 * secret-shaped token. The structural map pairs label and
 * key across elements; this is the same "label, then key" rule inside a node.
 *
 * CU-3 attempt 4 (VERDICT-3 F1): a label may run on into more label words ("API key secret: K", "API key: secret: K",
 * "Secret token K") or be a bare "key:" ("Access key ID key: The words after a label are walked, skipping separators
 * and label words, and the first secret-shaped word is the key. A label followed later by any word that no clean cut
 * found fails closed (attempt 5: whatever its shape): the rest of the text from that word is the value, so the node
 * is redacted, the hand-off opens and the store holds the rest.
 */
const INLINE_LABEL = new RegExp(`${SECRET_LABEL.source}|\\b(?:keys?|passwords?|apikeys?)\\s*[:=]`, 'gi');
const INLINE_DELIMITED_LABEL = /[:=]\s*$/;
const INLINE_DELIMITER = /^\s*[:=\-\u2013\u2014]/;
const INLINE_SEPARATORS = /^[\s:=\-\u2013\u2014]+/;
const INLINE_FILLER = /^(?:[:=\-\u2013\u2014]*|is|was|secrets?|tokens?|keys?|passwords?|api[_-]?keys?)$/i;

/** One word with separators, quotes and brackets stripped from both ends. */
function cleanWord(word: string): string {
  return word.replace(/^[:=\-\u2013\u2014'"`([{<]+/, '').replace(/[.,;:=)\]}>'"`]+$/, '');
}

export function inlineSecretOf(text: string | null | undefined): { label: string; value: string } | null {
  if (typeof text !== 'string') return null;
  const labels = [...text.matchAll(INLINE_LABEL)];
  const labelOf = (from: number, to: number) => text.slice(from, to).trim().replace(/(?:\s+(?:is|was))?[\s:=\-\u2013\u2014]*$/i, '');
  for (const m of labels) {
    const start = m.index! + m[0].length;
    for (const w of text.slice(start).matchAll(/\S+/g)) {
      const word = cleanWord(w[0]);
      if (word === '' || INLINE_FILLER.test(word)) continue;
      if (isSecretShapedToken(word)) return { label: labelOf(m.index!, start + w.index!), value: word };
      break;
    }
  }
  // CU-3 attempt 5 (VERDICT-4 F1, D-0050): no clean cut, so the shape of what follows is NOT asked.
  // Any word after the label that is not a separator or a label word fails closed, whatever it looks like.
  // CU-3 attempt 6 (VERDICT-5 F1, D-0051): after an explicit delimiter ("API key: K", "key = K") any nonempty value
  // fails closed, even one that is a filler word ("API key: password"). Filler skipping applies only without one.
  for (const m of labels) {
    const start = m.index! + m[0].length;
    const rest = text.slice(start);
    if (INLINE_DELIMITED_LABEL.test(m[0]) || INLINE_DELIMITER.test(rest)) {
      const value = rest.replace(INLINE_SEPARATORS, '').trim();
      if (value !== '') return { label: labelOf(m.index!, start), value };
      continue;
    }
    const first = [...rest.matchAll(/\S+/g)].find((w) => { const word = cleanWord(w[0]); return word !== '' && !INLINE_FILLER.test(word); });
    if (first !== undefined) return { label: labelOf(m.index!, start), value: rest.slice(first.index!).trim() };
  }
  return null;
}

/** A NAME shown as text, no value, one secret-shaped token, under a secret label; or a label and key in the name itself. */
export function labelledNameReason(contexts: Map<RawElement, string>, el: RawElement): RedactionReason | null {
  if (inlineSecretOf(el.name) !== null) return 'credential_pattern';
  return contexts.has(el) && trimmed(el.value) === null && isSecretShapedToken(trimmed(el.name)) ? 'credential_pattern' : null;
}

/** A secret-shaped VALUE in a field labelled as a key, by its own name/label/placeholder or by the page structure; or a label and key in the value itself. */
export function labelledValueReason(contexts: Map<RawElement, string>, el: RawElement): RedactionReason | null {
  if (inlineSecretOf(el.value) !== null) return 'credential_pattern';
  if (!isSecretShapedToken(trimmed(el.value))) return null;
  const labelled = contexts.has(el) || isSecretLabel(el.name) || isSecretLabel(el.label) || isSecretLabel(el.placeholder);
  return labelled ? 'credential_pattern' : null;
}

/** The label that governs `el` for storage: its own key label, else the structural one. */
export function governingSecretLabel(contexts: Map<RawElement, string>, el: RawElement): string | null {
  for (const own of [el.name, el.label, el.placeholder]) if (trimmed(own) !== null && isSecretLabel(own)) return trimmed(own);
  return contexts.get(el) ?? null;
}

/** Rule 3 --- known credential shapes, searched ANYWHERE in the text (a key pasted mid-note is the motivating case). */
const CREDENTIAL_PATTERNS: ReadonlyArray<{ kind: string; re: RegExp }> = [
  { kind: 'private_key_pem', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { kind: 'bearer_token', re: /\bbearer\s+[A-Za-z0-9\-._~+/]{16,}=*/i },
  { kind: 'aws_access_key_id', re: /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|APKA)[A-Z0-9]{16}\b/ },
  // sk-/pk-/rk- style: `sk-proj-…`, `sk-ant-api03-…`, `sk_live_…`, `pk_test_…`.
  // Not preceded by an alphanumeric, so "task-…"/"desk_…" never start a match.
  { kind: 'prefixed_api_key', re: /(?<![A-Za-z0-9])(?:sk|pk|rk)[-_](?:[A-Za-z0-9]+[-_])*[A-Za-z0-9]{16,}/ },
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
  { kind: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}/ },
  // A Razorpay key id (`rzp_test_…`, `rzp_live_…`): 23 chars, under the entropy floor below.
  { kind: 'razorpay_key', re: /(?<![A-Za-z0-9])rzp_(?:test|live)_[A-Za-z0-9]{14,}/ },
];

/** 13-19 digits, optionally grouped by single spaces or hyphens, not part of a longer digit run. */
const CARD_CANDIDATE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function containsCardNumber(text: string): boolean {
  for (const match of text.matchAll(CARD_CANDIDATE)) {
    const digits = match[0].replace(/[ -]/g, '');
    // One digit repeated (0000…) is not a card; same rule as the guard's (guard/checksums.ts allSameDigit).
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits) && !/^(\d)\1*$/.test(digits)) return true;
  }
  return false;
}

function shannonEntropy(token: string): number {
  const counts = new Map<string, number>();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / token.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * "Long high-entropy strings". A token is a run of base64/url-safe characters
 * at least 32 long --- `.` is deliberately NOT in the set, so file names,
 * domains and dotted versions never form a token. It is a credential when it
 * is (a) hex with both letters and digits (a hex secret or digest), or (b) has
 * upper, lower AND digits with at least 4 bits/char of entropy. Lowercase- or
 * uppercase-only hyphenated strings (UUIDs) fail (b) by construction.
 */
const TOKEN_SPLIT = /[\s"'`,;:()<>[\]{}|]+/;
const TOKEN_SHAPE = /^[A-Za-z0-9+/=_-]{32,}$/;

function isHighEntropyToken(token: string): boolean {
  if (!TOKEN_SHAPE.test(token)) return false;
  if (/^[0-9a-fA-F]+$/.test(token)) return /[a-fA-F]/.test(token) && /\d/.test(token);
  return /[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token) && shannonEntropy(token) >= 4;
}

/** The kind of the first credential found in `text`, or `null`. */
export function findCredential(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  for (const { kind, re } of CREDENTIAL_PATTERNS) {
    if (re.test(text)) return kind;
  }
  if (containsCardNumber(text)) return 'card_number';
  for (const token of text.split(TOKEN_SPLIT)) {
    if (isHighEntropyToken(token)) return 'high_entropy';
  }
  return null;
}

/**
 * The value rule, all three checks in order. `value` is the already-normalised
 * value (`null` when the element exposes none). A secure field is redacted
 * even when it has no value; the other two only when there is one to hide.
 */
export function valueRedactionReason(
  element: { role: string; subrole?: string | null; name: string | null; placeholder?: string | null; label?: string | null },
  value: string | null,
): RedactionReason | null {
  if (isSecureEntry(element.role, element.subrole)) return 'secure_field';
  if (value === null) return null;
  if (isPasswordLikeName(element.name) || isPasswordLikeName(element.placeholder) || isPasswordLikeName(element.label)) {
    return 'password_like_field';
  }
  if (findCredential(value) !== null) return 'credential_pattern';
  return null;
}

/**
 * Reads a redaction marker an ADAPTER attached before its process boundary
 * (`RawElement.redacted`, `windowRedacted`). Absent -> `null` (apply the rules
 * here as usual). A known reason -> that reason. ANYTHING ELSE that is present
 * -> `'credential_pattern'`: a marker we cannot read still redacts, because
 * the field it sits on already holds something other than the platform value.
 */
export function adapterRedactionReason(marker: unknown): RedactionReason | null {
  if (marker === undefined || marker === null) return null;
  return (REDACTION_REASONS as readonly unknown[]).includes(marker) ? (marker as RedactionReason) : 'credential_pattern';
}

/** The name/title rule: credential shapes, or a key label with its key in the same text. A label like "Password" is not itself secret. */
export function nameRedactionReason(name: string | null): RedactionReason | null {
  return name !== null && (findCredential(name) !== null || inlineSecretOf(name) !== null) ? 'credential_pattern' : null;
}

/**
 * Applies the same rules as `buildSnapshot` to a RAW tree, node by node,
 * returning a new tree with every replacement marked (`redacted`) --- the form
 * `TreeAdapter.capture()` must return (see its contract in `types.ts`). Used by
 * adapters whose platform output reaches Node unredacted (the osascript
 * adapter), and as defence in depth by the native adapter, whose helper has
 * already redacted. Idempotent: an already-marked field keeps its marker.
 */
export function redactRawTree(
  root: RawElement,
  window: string | null,
  windowMarker?: unknown,
): { root: RawElement; window: string | null; windowRedacted?: RedactionReason } {
  const contexts = secretLabelContexts(root);
  const visit = (el: RawElement): RawElement => {
    const out: RawElement = { ...el };
    const redacted: ElementRedaction = { ...(el.redacted ?? {}) };
    const rawName = trimmed(el.name);

    const nameReason = adapterRedactionReason(el.redacted?.name) ?? nameRedactionReason(rawName)
      ?? labelledNameReason(contexts, el);
    if (nameReason !== null) {
      out.name = redactionPlaceholder(nameReason);
      redacted.name = nameReason;
    }
    const valueReason = adapterRedactionReason(el.redacted?.value)
      ?? valueRedactionReason(
        { role: el.role, subrole: el.subrole, name: rawName, placeholder: el.placeholder, label: el.label },
        trimmed(el.value),
      )
      ?? labelledValueReason(contexts, el);
    if (valueReason !== null) {
      out.value = redactionPlaceholder(valueReason);
      redacted.value = valueReason;
    }
    // Rule-2 inputs, consumed here: never part of what capture() returns.
    delete out.placeholder;
    delete out.label;
    if (redacted.name !== undefined || redacted.value !== undefined) out.redacted = redacted;
    else delete out.redacted;
    if (el.children) out.children = el.children.map((child) => visit(child));
    return out;
  };

  const windowReason = adapterRedactionReason(windowMarker) ?? nameRedactionReason(trimmed(window));
  return windowReason === null
    ? { root: visit(root), window }
    : { root: visit(root), window: redactionPlaceholder(windowReason), windowRedacted: windowReason };
}

function trimmed(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  return t.length ? t : null;
}

/**
 * For instruments that print RAW capture data (`adapters/native-binding-bar.ts`
 * compares two adapters' raw trees and prints the difference). Replaces any
 * string containing a credential shape, whole. Not a substitute for
 * `buildSnapshot` --- it only knows rule 3, because a raw diff line has no role.
 */
export function redactCredentialText(text: string): string {
  return findCredential(text) === null && inlineSecretOf(text) === null ? text : redactionPlaceholder('credential_pattern');
}
