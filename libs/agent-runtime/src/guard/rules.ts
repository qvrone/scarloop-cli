/**
 * GD-2 — the one rule table every guard detector reads.
 *
 * It REUSES the three pattern sets that grew up separately:
 *   - `apps/backend-api/src/modules/software/software.artifacts.ts` SECRET_PATTERNS (source A)
 *   - `libs/agent-runtime/src/computer-use/redact.ts` CREDENTIAL_PATTERNS, card and entropy (source B)
 *   - `libs/agent-runtime/src/memory/scrub.ts` RULES and the digit/date RESIDUAL checks (source C)
 * Each inherited regex is carried here with its `source` and `flags` IDENTICAL
 * to the original. `parity.spec.ts` extracts the originals from those files'
 * source text and fails if one is missing, altered, added or removed upstream,
 * and then proves on 15 000+ inputs that no old set catches what this table
 * misses. Source A lives in the backend app and imports the database pool, so
 * a copy checked against the original is the only way the library can reuse it.
 *
 * Then it adds what none of them had: Razorpay, Sarvam, Anthropic, OpenAI and
 * Exotel shapes, URL passwords, labelled secrets gated by entropy, and Indian
 * identifiers gated by their checksums (Verhoeff for Aadhaar, mod-36 for GSTIN,
 * the holder-type letter for PAN).
 *
 * Tier, pinned in evals/lanes/G/c9c32144a4/BAR.md §2.2 before measurement:
 *   high = a vendor prefix, a structural marker, a checksum or an explicit label;
 *   low  = a bare shape with none of those.
 */

import { allSameDigit, gstinCheckChar, luhnValid, shannonEntropy, verhoeffValid } from './checksums.js';

export type GuardClass = 'secret' | 'pii';
export type GuardConfidence = 'high' | 'low';
export type RuleSource = 'software.artifacts' | 'computer-use/redact' | 'memory/scrub' | 'guard';

export type GuardSecretKind =
  | 'private_key' | 'github_token' | 'gitlab_token' | 'aws_access_key' | 'slack_token' | 'stripe_key'
  | 'jwt' | 'bearer_token' | 'prefixed_api_key' | 'google_api_key' | 'high_entropy'
  | 'razorpay_key_id' | 'razorpay_key_secret' | 'sarvam_api_key' | 'anthropic_api_key' | 'openai_api_key'
  | 'exotel_credentials' | 'url_password' | 'labelled_secret';

export type GuardPiiKind =
  | 'card_number' | 'email' | 'phone' | 'id_number' | 'dob' | 'dosage' | 'amount' | 'allergen' | 'medication'
  | 'digit_run' | 'date_fragment' | 'address'
  | 'aadhaar' | 'pan' | 'gstin' | 'ifsc' | 'upi_vpa' | 'mobile_in' | 'passport_in' | 'voter_id';

export type GuardKind = GuardSecretKind | GuardPiiKind;

export interface RuleMatch {
  /** The whole input. */
  text: string;
  /** The finding's span (the group's, when the rule has one). */
  start: number;
  end: number;
  /** Capture groups of the match, index 0 = whole match. */
  groups: ReadonlyArray<string | undefined>;
}

export interface GuardRule {
  /** `<source-short>.<name>`, unique. */
  id: string;
  kind: GuardKind;
  class: GuardClass;
  confidence: GuardConfidence;
  source: RuleSource;
  re: RegExp;
  /** The finding is this capture group's span, not the whole match. */
  group?: number;
  /** A match is a finding only when this returns true. */
  validate?: (value: string, m: RuleMatch) => boolean;
  /** `re` splits the text into tokens (redact.ts TOKEN_SPLIT); `validate` tests each token. */
  tokenScan?: true;
  /**
   * Run `re` only inside maximal runs of `run`'s characters that satisfy every
   * `need`, each with one character of context either side (so `\b` reads the
   * same as on the whole text). Every match of `re` lies inside such a run, so
   * the matches are identical; the point is time. A run longer than `maxRun` is
   * one finding as a whole (fail closed), never scanned.
   */
  window?: { run: RegExp; need: readonly RegExp[]; maxRun: number };
  /**
   * For a rule whose match can hold characters a window cannot follow (blanks, `.`, `$`): if any maximal run of `run`
   * longer than `maxRun` satisfies every `need`, the rule reports ONE finding over the whole text and scans nothing
   * (fail closed). Its old matches can reach unboundedly far past such a run (`\s*`, digit runs), so no local finding
   * is provably complete. With no such run, `re` scans the whole text, so the matches are identical.
   */
  cut?: { run: RegExp; need: readonly RegExp[]; maxRun: number };
  /**
   * Run this regex instead of `re` (finding = `exec.group`'s span). `re` stays the
   * verbatim original; `parity.spec` proves `exec` finds the same spans on every input.
   */
  exec?: { re: RegExp; group?: number };
  /**
   * For a rule whose match STARTS inside a long run and must END where that run ends: `run` is the
   * run's characters, `max` the longest stretch of it the match can begin with. A start more than
   * `max` characters before its run's end can never match (the match would have to stop inside the
   * run), so only the last `max` starts of each maximal run are tried, each exactly where the raw
   * regex would try it. The matches are identical; the cost is `max` starts per run, not one per
   * character. `rules-tails.spec` proves the matches equal the raw regex's.
   */
  tails?: { run: RegExp; max: number };
}

/** Longest run a windowed rule scans; beyond it the run is flagged whole. */
export const MAX_WINDOW_RUN = 4096;

// ------------------------------------------------------------- source B helpers (redact.ts, same logic)

/** redact.ts `TOKEN_SHAPE`, verbatim. */
export const REDACT_TOKEN_SHAPE = /^[A-Za-z0-9+/=_-]{32,}$/;

/** redact.ts `isHighEntropyToken`, same decision. */
function isHighEntropyToken(token: string): boolean {
  if (!REDACT_TOKEN_SHAPE.test(token)) return false;
  if (/^[0-9a-fA-F]+$/.test(token)) return /[a-fA-F]/.test(token) && /\d/.test(token);
  return /[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token) && shannonEntropy(token) >= 4;
}

/** redact.ts `containsCardNumber`, per candidate. */
function isCardNumber(candidate: string): boolean {
  const digits = candidate.replace(/[ -]/g, '');
  return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) && !allSameDigit(digits);
}

// ------------------------------------------------------------- new-rule helpers

/** Values that hold the place of a secret without being one. */
const PLACEHOLDER = /^(?:password|passwd|pass|changeme|change_me|secret|example|dummy|test|null|none|undefined|x+|\*+|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\})$/i;

/** Identifier words that make the value after them a secret (redact.ts's label vocabulary, as identifier segments). */
const SECRET_WORDS = new Set([
  'secret', 'token', 'password', 'passwd', 'passcode', 'passphrase', 'pwd', 'key', 'apikey', 'auth', 'credential', 'credentials',
]);

function isSecretIdentifier(identifier: string): boolean {
  const lower = identifier.toLowerCase();
  return lower.split(/[_.\-]+/).some((seg) => SECRET_WORDS.has(seg) || /(?:secret|token|password|key)$/.test(seg));
}

export const LABELLED_MIN_ENTROPY = 3.0;

function isSecretValue(value: string): boolean {
  if (PLACEHOLDER.test(value)) return false;
  const classes = Number(/[A-Z]/.test(value)) + Number(/[a-z]/.test(value)) + Number(/\d/.test(value));
  return classes >= 2 && shannonEntropy(value) >= LABELLED_MIN_ENTROPY;
}

const distinct = (s: string) => new Set(s).size;

/** Indian UPI payment-service-provider handles (NPCI-published PSP suffixes). */
const UPI_HANDLES = [
  'okicici', 'oksbi', 'okaxis', 'okhdfcbank', 'ybl', 'ibl', 'axl', 'paytm', 'pthdfc', 'ptsbi', 'ptaxis', 'ptyes', 'upi',
  'apl', 'yapl', 'axisbank', 'icici', 'sbi', 'hdfcbank', 'kotak', 'yesbank', 'idfcbank', 'federal', 'indus', 'pnb',
  'boi', 'cnrb', 'barodampay', 'ikwik', 'freecharge', 'jupiteraxis', 'fbl', 'airtel', 'waaxis', 'wahdfcbank', 'wasbi',
  'waicici', 'axisb', 'aubank', 'rbl', 'dbs', 'hsbc', 'sc', 'citi', 'unionbank', 'mahb', 'kbl', 'kvb', 'tjsb',
];

// ------------------------------------------------------------- the table

const A = 'software.artifacts' as const;
const B = 'computer-use/redact' as const;
const C = 'memory/scrub' as const;
const G = 'guard' as const;

export const GUARD_RULES: readonly GuardRule[] = Object.freeze([
  // ---- source A: software.artifacts.ts SECRET_PATTERNS (7), verbatim
  { id: 'artifacts.private_key', kind: 'private_key', class: 'secret', confidence: 'high', source: A, re: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'artifacts.github_token', kind: 'github_token', class: 'secret', confidence: 'high', source: A, re: /gh[pousr]_[A-Za-z0-9]{30,}/ },
  { id: 'artifacts.github_pat', kind: 'github_token', class: 'secret', confidence: 'high', source: A, re: /github_pat_[A-Za-z0-9_]{22,}/ },
  { id: 'artifacts.gitlab_token', kind: 'gitlab_token', class: 'secret', confidence: 'high', source: A, re: /glpat-[A-Za-z0-9_-]{20,}/ },
  { id: 'artifacts.aws_access_key', kind: 'aws_access_key', class: 'secret', confidence: 'high', source: A, re: /AKIA[0-9A-Z]{16}/ },
  { id: 'artifacts.slack_token', kind: 'slack_token', class: 'secret', confidence: 'high', source: A, re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { id: 'artifacts.stripe_live_key', kind: 'stripe_key', class: 'secret', confidence: 'high', source: A, re: /[sr]k_live_[A-Za-z0-9]{16,}/ },

  // ---- source B: computer-use/redact.ts CREDENTIAL_PATTERNS (8), verbatim
  { id: 'redact.private_key_pem', kind: 'private_key', class: 'secret', confidence: 'high', source: B, re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  // Quadratic on "-eyJ" repeated (sweep/raw.txt): windowed.
  {
    id: 'redact.jwt', kind: 'jwt', class: 'secret', confidence: 'high', source: B, re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    window: { run: /[A-Za-z0-9_.-]+/g, need: [/eyJ/, /\./], maxRun: MAX_WINDOW_RUN },
  },
  { id: 'redact.bearer_token', kind: 'bearer_token', class: 'secret', confidence: 'high', source: B, re: /\bbearer\s+[A-Za-z0-9\-._~+/]{16,}=*/i },
  { id: 'redact.aws_access_key_id', kind: 'aws_access_key', class: 'secret', confidence: 'high', source: B, re: /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|APKA)[A-Z0-9]{16}\b/ },
  // Quadratic on "sk-" repeated (20 s on 200 000 chars, VERDICT-1): windowed.
  {
    id: 'redact.prefixed_api_key', kind: 'prefixed_api_key', class: 'secret', confidence: 'high', source: B, re: /(?<![A-Za-z0-9])(?:sk|pk|rk)[-_](?:[A-Za-z0-9]+[-_])*[A-Za-z0-9]{16,}/,
    window: { run: /[A-Za-z0-9_-]+/g, need: [/(?:sk|pk|rk)[-_]/], maxRun: MAX_WINDOW_RUN },
  },
  { id: 'redact.github_token', kind: 'github_token', class: 'secret', confidence: 'high', source: B, re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
  { id: 'redact.slack_token', kind: 'slack_token', class: 'secret', confidence: 'high', source: B, re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: 'redact.google_api_key', kind: 'google_api_key', class: 'secret', confidence: 'high', source: B, re: /\bAIza[0-9A-Za-z_-]{35}/ },
  // Lane C's CU-3 added Razorpay's key id to CREDENTIAL_PATTERNS (9th entry). Low, not high: it also matches the all-X
  // placeholder key id (rzp_live_ + 14 X) that GD-4's outbound gate passes (G3b); the high-tier rule for a real key id
  // is `guard.razorpay_key_id` (exactly 14, at least 6 distinct characters).
  { id: 'redact.razorpay_key', kind: 'razorpay_key_id', class: 'secret', confidence: 'low', source: B, re: /(?<![A-Za-z0-9])rzp_(?:test|live)_[A-Za-z0-9]{14,}/ },
  // redact.ts CARD_CANDIDATE + Luhn, and TOKEN_SPLIT + TOKEN_SHAPE + entropy
  { id: 'redact.card_number', kind: 'card_number', class: 'pii', confidence: 'high', source: B, re: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, validate: isCardNumber },
  { id: 'redact.high_entropy', kind: 'high_entropy', class: 'secret', confidence: 'low', source: B, re: /[\s"'`,;:()<>[\]{}|]+/, tokenScan: true, validate: isHighEntropyToken },

  // ---- source C: memory/scrub.ts RULES, the 11 regex literals, verbatim (AT-0b: lane S's identity rewrite
  // reshaped ALLERGEN and ID_NUMBER and added two literal ADDRESS rules; its other ADDRESS and NAME rules are
  // built with `new RegExp` and refined by code, so they are not literals and are not carried)
  // Quadratic on a long [\w.+-] run (9 s on 200 000 chars, measured): windowed, see `window`.
  {
    id: 'scrub.EMAIL', kind: 'email', class: 'pii', confidence: 'high', source: C, re: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g,
    window: { run: /[\w.+@-]+/g, need: [/@/], maxRun: MAX_WINDOW_RUN },
  },
  // Quadratic on "allergic" + a long blank run (21 s on 200 000 chars, measured): windowed.
  {
    id: 'scrub.ALLERGEN', kind: 'allergen', class: 'pii', confidence: 'high', source: C, re: /\b(allerg(?:ic|y|ies)(?:[ \t]*to)?[ \t:]+)([A-Za-z][\w-]*(?:[ \t]+[a-z][\w-]*){0,2})/gi, group: 2,
    window: { run: /[\w \t:-]+/g, need: [/allerg/i], maxRun: MAX_WINDOW_RUN },
  },
  { id: 'scrub.MEDICATION', kind: 'medication', class: 'pii', confidence: 'low', source: C, re: /\b(taking|prescribed|takes|on)\s+([A-Z][a-z]{4,}|amoxicillin|penicillin|metformin|warfarin|ibuprofen|paracetamol)\b/g, group: 2 },
  // Lane S's two literal ADDRESS rules. Tier low for both, a listed product decision (RESULT): outbound reads `high`,
  // and a business's own address ("pincode 560038") is ordinary outbound text.
  { id: 'scrub.ADDRESS_postcode', kind: 'address', class: 'pii', confidence: 'low', source: C, re: /\b[A-Z]{1,2}\d[A-Z\d]?[ \t]?\d[A-Z]{2}\b/g },
  { id: 'scrub.ADDRESS_pin', kind: 'address', class: 'pii', confidence: 'low', source: C, re: /\b(?:pin(?:[ \t]*code)?|pincode|postcode|post[ \t]+code|zip(?:[ \t]*code)?)[ \t]*(?:(?:is|:|-)[ \t]*)?(\d{5,6})\b/gi, group: 1 },
  { id: 'scrub.DOSAGE', kind: 'dosage', class: 'pii', confidence: 'low', source: C, re: /\b\d+(?:\.\d+)?\s?(?:mg|mcg|ml|g|iu|units?|tablets?)\b/gi },
  // Quadratic on "1," repeated (VERDICT-1). A match can hold a blank, so it is cut at long [\d,] runs, not windowed.
  {
    id: 'scrub.AMOUNT', kind: 'amount', class: 'pii', confidence: 'low', source: C, re: /(?:(?:[₹$£€]|\b(?:rs|inr|usd|gbp|eur)\.?)\s?\d[\d,]*(?:\.\d+)?)|(?:\b\d[\d,]*(?:\.\d+)?\s?(?:rupees|pounds|dollars|euros)\b)/gi,
    cut: { run: /[\d,]+/g, need: [/\d,/], maxRun: MAX_WINDOW_RUN },
  },
  { id: 'scrub.DOB', kind: 'dob', class: 'pii', confidence: 'low', source: C, re: /\b(?:\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4})\b/gi },
  // Cubic on "pan" + blanks (3.1 s on 2 000 chars) and quadratic on "pan-" repeated (sweep/raw.txt).
  // `exec` makes each \s* atomic: no token after a \s* can start with a blank, so giving blanks back
  // never finds a match the greedy take missed, and the first match is the same. The cut bounds the
  // lookahead's scan across a long [A-Za-z0-9-] run (whole-input finding when it fires).
  {
    id: 'scrub.ID_NUMBER_labelled', kind: 'id_number', class: 'pii', confidence: 'high', source: C, re: /\b(?:aadhaar|aadhar|pan|passport|nhs|ssn|policy|account)\s*(?:(?:number|no\.?|#)\s*)?(?:(?:is|:)\s*)?((?=[A-Za-z0-9-]*\d)[A-Za-z0-9][A-Za-z0-9-]{3,})/gi, group: 1,
    exec: { re: /\b(?:aadhaar|aadhar|pan|passport|nhs|ssn|policy|account)(?=(\s*))\1(?:number|no\.?|#)?(?=(\s*))\2(?:is|:)?(?=(\s*))\3((?=[A-Za-z0-9-]*\d)[A-Za-z0-9][A-Za-z0-9-]{3,})/gi, group: 4 },
    cut: { run: /[A-Za-z0-9-]+/g, need: [/aadhaar|aadhar|pan|passport|nhs|ssn|policy|account/i], maxRun: MAX_WINDOW_RUN },
  },
  // Quadratic on a long [A-Z0-9-] run (33 s on 200 000 chars, measured): windowed.
  {
    id: 'scrub.ID_NUMBER_bare', kind: 'id_number', class: 'pii', confidence: 'low', source: C, re: /\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,}-?[A-Z0-9]{3,}\b/g,
    window: { run: /[A-Z0-9-]+/g, need: [/\d/, /[A-Z]/], maxRun: MAX_WINDOW_RUN },
  },
  { id: 'scrub.PHONE', kind: 'phone', class: 'pii', confidence: 'low', source: C, re: /\+?\d[\d\s-]{6,}\d/g },
  // scrub.ts RESIDUAL predicates 1-2, verbatim regexes
  { id: 'scrub.residual_digits', kind: 'digit_run', class: 'pii', confidence: 'low', source: C, re: /\d{5,}/ },
  { id: 'scrub.residual_date', kind: 'date_fragment', class: 'pii', confidence: 'low', source: C, re: /\b\d{1,2}[\/-]\d{1,2}\b/ },

  // ---- new: secrets none of the three knew
  {
    id: 'guard.pem_block', kind: 'private_key', class: 'secret', confidence: 'high', source: G,
    // Header through its END line; no END line means the rest of the text (fail closed).
    re: /-----BEGIN [A-Z0-9 ]{0,200}PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]{0,200}PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/,
  },
  {
    id: 'guard.razorpay_key_id', kind: 'razorpay_key_id', class: 'secret', confidence: 'high', source: G,
    re: /(?<![A-Za-z0-9])rzp_(?:live|test)_[A-Za-z0-9]{14}(?![A-Za-z0-9])/, validate: (v) => distinct(v.slice(9)) >= 6,
  },
  {
    id: 'guard.razorpay_pair_secret', kind: 'razorpay_key_secret', class: 'secret', confidence: 'high', source: G,
    re: /(?<![A-Za-z0-9])rzp_(?:live|test)_[A-Za-z0-9]{14}:([A-Za-z0-9]{24})(?![A-Za-z0-9])/, group: 1,
  },
  {
    id: 'guard.sarvam_api_key', kind: 'sarvam_api_key', class: 'secret', confidence: 'high', source: G,
    re: /(?<![A-Za-z0-9])sk_[a-z0-9]{8}_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/,
  },
  {
    id: 'guard.anthropic_api_key', kind: 'anthropic_api_key', class: 'secret', confidence: 'high', source: G,
    re: /(?<![A-Za-z0-9])sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,}/,
  },
  {
    id: 'guard.openai_api_key', kind: 'openai_api_key', class: 'secret', confidence: 'high', source: G,
    re: /(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/,
  },
  {
    id: 'guard.exotel_credentials', kind: 'exotel_credentials', class: 'secret', confidence: 'high', source: G,
    re: /(?<![A-Za-z0-9])https?:\/\/([A-Za-z0-9]{16,}:[A-Za-z0-9]{16,})@[A-Za-z0-9.-]*exotel\.(?:com|in)\b/i, group: 1,
  },
  {
    id: 'guard.url_password', kind: 'url_password', class: 'secret', confidence: 'high', source: G,
    // No `"` in the user or password part, so one match cannot run across JSON fields
    // (`"https://host","id":"…","value":"a@b"` is not a URL with a password). With G's start boundary, so a URL glued
    // after `_` is still found (RP-G).
    re: /(?<![A-Za-z0-9])[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"]{1,256}:([^\s/@"]{1,256})@/i, group: 1,
    validate: (v) => !PLACEHOLDER.test(v),
  },
  {
    id: 'guard.labelled_secret', kind: 'labelled_secret', class: 'secret', confidence: 'high', source: G,
    re: /([A-Za-z][A-Za-z0-9_.-]{0,63})["']?(?:\s+is\s+|\s*[:=]\s*)["']?([A-Za-z0-9+/_\-.~]{16,512})/, group: 2,
    // The label ends at a quote, a blank, `:` or `=`, none of which is a label character: it starts at most 64 characters before its run's end.
    tails: { run: /[A-Za-z0-9_.-]+/, max: 64 },
    validate: (v, m) => isSecretIdentifier(m.groups[1] ?? '') && isSecretValue(v),
  },

  // ---- new: Indian identifiers, checksum-gated where a checksum exists
  {
    id: 'guard.aadhaar', kind: 'aadhaar', class: 'pii', confidence: 'high', source: G,
    re: /(?<![\dA-Za-z])[2-9]\d{3}([ -]?)\d{4}\1\d{4}(?![\dA-Za-z])/,
    validate: (v) => verhoeffValid(v.replace(/[ -]/g, '')),
  },
  { id: 'guard.pan', kind: 'pan', class: 'pii', confidence: 'high', source: G, re: /\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b/ },
  {
    id: 'guard.gstin', kind: 'gstin', class: 'pii', confidence: 'high', source: G,
    re: /\b(?:0[1-9]|[12]\d|3[0-8])[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/,
    validate: (v) => gstinCheckChar(v.slice(0, 14)) === v[14],
  },
  { id: 'guard.ifsc', kind: 'ifsc', class: 'pii', confidence: 'high', source: G, re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/ },
  {
    id: 'guard.upi_vpa', kind: 'upi_vpa', class: 'pii', confidence: 'high', source: G,
    re: new RegExp(`(?<![A-Za-z0-9._-])[A-Za-z0-9._-]{2,256}@(?:${UPI_HANDLES.join('|')})(?![A-Za-z0-9]|\\.[A-Za-z])`, 'i'),
  },
  {
    id: 'guard.mobile_in', kind: 'mobile_in', class: 'pii', confidence: 'high', source: G,
    re: /(?<![\d+])(?:\+91[ -]?|91[ -]?|0)?[6-9]\d{4}[ -]?\d{5}(?!\d)/,
  },
  { id: 'guard.passport_in', kind: 'passport_in', class: 'pii', confidence: 'high', source: G, re: /\b[A-PR-WY][1-9]\d{5}[1-9]\b/ },
  { id: 'guard.voter_id', kind: 'voter_id', class: 'pii', confidence: 'high', source: G, re: /\b[A-Z]{3}\d{7}\b/ },
] satisfies GuardRule[]);
