/**
 * GD-4 — outbound writes are scanned before they are sent.
 *
 * Two entries, one scan:
 *   - `guardOutboundPolicy(inner)` wraps the gateway's `PolicyEngine`. The gateway
 *     asks the engine about every tool call (registered tools and per-run
 *     connector tools alike) after validation and before credentials and the
 *     handler. A secret in the arguments is a denial with a `PolicyRuleHit`
 *     naming the GD-2 rule that found it, so the call comes back `blocked` and
 *     the signed audit record names the rule. The inner engine is not asked.
 *   - `guardOutboundFetch(fetch, channel)` for senders that do not go through
 *     the gateway (the software factory's pull requests go straight to GitHub
 *     through an injected `fetch`). A secret in the body throws before the inner
 *     fetch is called.
 *
 * Only a high-confidence SECRET refuses (the GD-3 decision): an outbound
 * message legitimately carries the customer's phone and email, and a bare
 * high-entropy shape is as often a commit SHA or a cursor as a key.
 *
 * Three passes per payload: every string and key as written; the same folded
 * (NFKC, format characters removed) so a zero-width or fullwidth key is still a
 * key; and the JSON text as a whole, so `{"api_key": "…"}` reads as the
 * labelled secret it is. Errors and decisions carry kind, rule, path and
 * offsets, never a value. BAR: evals/lanes/G/a98f0eb20e/BAR.md.
 */

import { MAX_DETECT_CHARS, detect } from './detect.js';
import { runOffLoop, scanWorkerHealthy } from './outbound-pool.js';
import type { GuardKind } from './rules.js';
import type { PolicyCheckInput, PolicyDecision, PolicyEngine, PolicyRuleHit } from '../policy/types.js';

// The backend reaches the log-safe error label through the package barrel, which re-exports this module.
export { logSafeError } from './log-safe.js';

export const OUTBOUND_RULE_TABLE = 'guard.outbound';
export const OUTBOUND_RULE_VERSION = 1;
export const MAX_OUTBOUND_CHARS = MAX_DETECT_CHARS;
/** Chunks of a file overlap by this many chars, so a key across a chunk edge is inside one chunk. */
export const MAX_OUTBOUND_OVERLAP = 16_384;
/**
 * INPUT bytes of a change set: the decoded file bytes plus the path bytes. Equal to backend-api MAX_CHANGESET_BYTES.
 * Decoded forms and NFKC folds are NOT charged: they are scanned in chunks whatever their length.
 */
export const MAX_OUTBOUND_INPUT_BYTES = 4 * 1024 * 1024;
/** UTF-8 bytes of all paths in one file set, under their own cap. */
export const MAX_OUTBOUND_PATH_BYTES = 64 * 1024;
/** UTF-8 bytes of one body: the base64 form of the largest accepted file, plus 64 KiB of envelope. */
export const MAX_OUTBOUND_BODY_BYTES = Math.ceil(MAX_OUTBOUND_INPUT_BYTES / 3) * 4 + 64 * 1024;
/** Time cap on one off-loop scan, from post to reply; fails closed. */
export const OUTBOUND_SCAN_TIMEOUT_MS = 10_000;
export const MAX_OUTBOUND_DEPTH = 64;
export const MAX_OUTBOUND_FINDINGS = 20;
export const OUTBOUND_RULE_TOO_LARGE = 'guard.outbound.too_large';
export const OUTBOUND_RULE_UNSCANNABLE = 'guard.outbound.unscannable';

export type OutboundRefusal = 'secret' | 'too_large' | 'unscannable';
export type OutboundForm = 'text' | 'folded' | 'json';

export interface OutboundFinding {
  path: string;
  start: number;
  end: number;
  kind: GuardKind;
  ruleId: string;
  form: OutboundForm;
}

// The `ok: true` members spell the other fields as absent so `!scan.ok`
// narrows under backend-api's non-strict config too (it compiles this file).
export type OutboundScan =
  | { ok: true; refusal?: undefined; ruleId?: undefined; findings?: undefined }
  | { ok: false; refusal: OutboundRefusal; ruleId: string; findings: OutboundFinding[] };

type OutboundCode = 'GUARD_OUTBOUND_SECRET' | 'GUARD_OUTBOUND_UNSCANNABLE';

const codeOf = (refusal: OutboundRefusal): OutboundCode => (refusal === 'secret' ? 'GUARD_OUTBOUND_SECRET' : 'GUARD_OUTBOUND_UNSCANNABLE');

function describe(scan: Exclude<OutboundScan, { ok: true }>, where: string): string {
  const listed = scan.findings.slice(0, 5).map((f) => `${f.kind}@${f.path}[${f.start},${f.end}) ${f.form} (rule ${f.ruleId})`).join(', ');
  const more = scan.findings.length > 5 ? ', …' : '';
  return `${codeOf(scan.refusal)}: ${listed ? `${listed}${more}` : `${scan.refusal} (rule ${scan.ruleId})`}; ${where} was not sent.`;
}

export class OutboundGuardError extends Error {
  readonly code: OutboundCode;
  readonly refusal: OutboundRefusal;
  readonly ruleId: string;
  readonly findings: readonly OutboundFinding[];

  constructor(readonly channel: string, scan: OutboundScan) {
    if (scan.ok !== false) throw new TypeError('OutboundGuardError needs a refused scan');
    super(describe(scan, channel));
    this.name = 'OutboundGuardError';
    this.code = codeOf(scan.refusal);
    this.refusal = scan.refusal;
    this.ruleId = scan.ruleId;
    this.findings = scan.findings;
  }
}

class Refused extends Error {
  constructor(readonly refusal: Exclude<OutboundRefusal, 'secret'>) {
    super(refusal);
  }
}

/** A key plain and short enough to name in a path; anything else is `{#i}` (a long key can itself be a value). */
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,23}$/;
const FORMAT_CHARS = /\p{Cf}/gu;

class Scanner {
  private chars = 0;
  readonly findings: OutboundFinding[] = [];

  private inputBytes = 0;

  /**
   * Non-chunked (arguments): `budget` caps the text charged across every pass. Chunked (files, bodies): `budget` caps
   * the INPUT bytes, charged once through `input()`; every pass is scanned in pieces of at most MAX_DETECT_CHARS,
   * overlapping by MAX_OUTBOUND_OVERLAP, whatever its length.
   */
  constructor(private readonly budget = MAX_OUTBOUND_CHARS, private readonly chunked = false) {}

  /** Charge `bytes` of input; refuses `too_large` over the budget. Chunked scans only. */
  input(bytes: number): void {
    this.inputBytes += bytes;
    if (this.inputBytes > this.budget) throw new Refused('too_large');
  }

  /** Findings in `text` under `path`, every pass; returns whether any was found. */
  text(text: string, path: string, form: 'text' | 'json' = 'text'): boolean {
    const before = this.findings.length;
    this.pass(text, path, form);
    if (form === 'text') {
      const folded = text.normalize('NFKC').replace(FORMAT_CHARS, '');
      if (folded !== text) this.pass(folded, path, 'folded');
    }
    return this.findings.length > before;
  }

  private pass(text: string, path: string, form: OutboundForm): void {
    if (!this.chunked) {
      this.chars += text.length;
      if (this.chars > this.budget) throw new Refused('too_large');
      this.detectIn(text, 0, 0, path, form);
      return;
    }
    // A chunk after the first skips a finding that ends inside the previous chunk: that chunk reported it.
    let previousEnd = 0;
    for (let at = 0; ; at += MAX_DETECT_CHARS - MAX_OUTBOUND_OVERLAP) {
      const end = Math.min(text.length, at + MAX_DETECT_CHARS);
      this.detectIn(text.slice(at, end), at, previousEnd, path, form);
      if (end >= text.length) break;
      previousEnd = end;
    }
  }

  private detectIn(part: string, offset: number, seenThrough: number, path: string, form: OutboundForm): void {
    for (const f of detect(part, { minConfidence: 'high' })) {
      if (f.class !== 'secret') continue;
      if (f.end + offset <= seenThrough) continue;
      this.findings.push({ path, start: f.start + offset, end: f.end + offset, kind: f.kind, ruleId: f.ruleId, form });
    }
  }

  value(input: unknown, path: string, depth: number): void {
    if (depth > MAX_OUTBOUND_DEPTH) throw new Refused('unscannable');
    if (typeof input === 'string') {
      this.text(input, path);
    } else if (typeof input === 'number') {
      this.text(String(input), path);
    } else if (Array.isArray(input)) {
      input.forEach((item, i) => this.value(item, `${path}[${i}]`, depth + 1));
    } else if (input !== null && typeof input === 'object') {
      Object.entries(input).forEach(([key, item], i) => {
        const hit = this.text(key, `${path}{#${i}}`);
        this.value(item, !hit && SAFE_KEY.test(key) ? `${path}.${key}` : `${path}{#${i}}`, depth + 1);
      });
    }
  }
}

/** Every JSON string literal in a JSON text, keys and shadowed duplicates included (outside a string a JSON text has no `"`). */
const JSON_STRING_TOKEN = /"(?:[^"\\]|\\.)*"/g;

/** Scan what `value` would put on the wire (its JSON form). Pure and synchronous; never throws. */
export function scanOutbound(value: unknown): OutboundScan {
  const scanner = new Scanner();
  try {
    const wire = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof wire !== 'string') return refused('unscannable', []);
    if (typeof value === 'string') {
      scanner.text(wire, '$');
    } else {
      scanner.value(JSON.parse(wire), '$', 0);
      scanner.text(wire, '$json', 'json');
    }
  } catch (error) {
    return refused(error instanceof Refused ? error.refusal : 'unscannable', scanner.findings);
  }
  if (scanner.findings.length === 0) return { ok: true };
  return { ok: false, refusal: 'secret', ruleId: scanner.findings[0].ruleId, findings: scanner.findings.slice(0, MAX_OUTBOUND_FINDINGS) };
}

/**
 * Scan a body exactly as it will be sent. The raw text itself; when it is JSON, the parsed value (for paths) AND
 * every string token decoded one by one, so a key that a parse would drop (a shadowed duplicate, at any depth,
 * escaped or not) is still scanned: whichever parse the receiver uses, what it can decode was read here. The budget
 * is the body's input bytes (MAX_OUTBOUND_BODY_BYTES); every pass is scanned in chunks whatever its length.
 * Synchronous, never throws: request paths use scanOutboundBodyAsync.
 */
export function scanOutboundBody(body: string): OutboundScan {
  // Chunked (GD-4 attempt 5): a blob POST carries a base64 file of up to 4 MiB. The budget is the body's INPUT bytes;
  // the raw text, its JSON tokens and its parsed values are all scanned in chunks and are not charged.
  const scanner = new Scanner(MAX_OUTBOUND_BODY_BYTES, true);
  try {
    scanner.input(Buffer.byteLength(body));
    scanner.text(body, '$raw');
    let parsed: unknown;
    let isJson = true;
    try {
      parsed = JSON.parse(body);
    } catch {
      isJson = false;
    }
    if (isJson) {
      let k = 0;
      for (const token of body.matchAll(JSON_STRING_TOKEN)) {
        const decoded: unknown = JSON.parse(token[0]);
        if (typeof decoded !== 'string') throw new Refused('unscannable');
        scanner.text(decoded, `$raw[${k++}]`);
      }
      if (parsed !== null && typeof parsed === 'object') scanner.value(parsed, '$', 0);
    }
  } catch (error) {
    return refused(error instanceof Refused ? error.refusal : 'unscannable', scanner.findings);
  }
  if (scanner.findings.length === 0) return { ok: true };
  return { ok: false, refusal: 'secret', ruleId: scanner.findings[0].ruleId, findings: scanner.findings.slice(0, MAX_OUTBOUND_FINDINGS) };
}

export interface OutboundFile {
  path: string;
  /** Base64 file content as a Git blob carries it, or null for a deletion. */
  contentBase64: string | null;
}

/**
 * Every text form a file's bytes may be read as: UTF-8, latin1 (every byte is one
 * char, so raw bytes stay visible), and UTF-16LE and UTF-16BE at byte offset 0 and
 * 1 (an odd leading byte shifts the alignment). Each form is scanned, so no
 * encoding decision can hide a key; a BOM or a NUL-byte pattern needs no detection.
 */
export function decodedForms(bytes: Buffer): string[] {
  const forms = [bytes.toString('utf8'), bytes.toString('latin1')];
  for (const offset of [0, 1]) {
    const aligned = bytes.subarray(offset);
    const even = Buffer.from(aligned.subarray(0, aligned.length - (aligned.length % 2)));
    forms.push(even.toString('utf16le'));
    even.swap16();
    forms.push(even.toString('utf16le'));
  }
  return forms;
}

/**
 * A change set as a Git provider will write it: every path as written, and every file's content DECODED from base64
 * in every text form (the form a blob carries, which the body scan cannot read). The INPUT bytes are charged against
 * MAX_OUTBOUND_INPUT_BYTES; every decoded form and fold is scanned in chunks whatever its length. Synchronous and
 * pure, never throws: request paths use scanOutboundFilesAsync. Findings name `$files[i].path` or
 * `$files[i].content`, never a value.
 */
export function scanOutboundFiles(files: readonly OutboundFile[]): OutboundScan {
  const scanner = new Scanner(MAX_OUTBOUND_INPUT_BYTES, true);
  // Base64 is at most 4/3 of its bytes: a longer string cannot decode within the input budget, so it is refused before
  // a decode copies it.
  const maxBase64 = Math.ceil(MAX_OUTBOUND_INPUT_BYTES / 3) * 4 + 4;
  let pathBytes = 0;
  try {
    files.forEach((file, i) => {
      // Paths have their own small cap, so the content budget matches the change set's (content bytes only).
      pathBytes += Buffer.byteLength(file.path);
      if (pathBytes > MAX_OUTBOUND_PATH_BYTES) throw new Refused('too_large');
      scanner.text(file.path, `$files[${i}].path`);
      if (file.contentBase64 !== null) {
        if (file.contentBase64.length > maxBase64) throw new Refused('too_large');
        const bytes = Buffer.from(file.contentBase64, 'base64');
        scanner.input(bytes.length);
        for (const form of decodedForms(bytes)) {
          scanner.text(form, `$files[${i}].content`);
        }
      }
    });
  } catch (error) {
    return refused(error instanceof Refused ? error.refusal : 'unscannable', scanner.findings);
  }
  if (scanner.findings.length === 0) return { ok: true };
  return { ok: false, refusal: 'secret', ruleId: scanner.findings[0].ruleId, findings: scanner.findings.slice(0, MAX_OUTBOUND_FINDINGS) };
}

export interface OutboundScanOptions {
  /** Time cap on the off-loop scan; defaults to OUTBOUND_SCAN_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * `scanOutboundFiles` on a worker thread, with a time cap. The same result as the sync scan. A timeout, a worker
 * failure or a worker that cannot start is `unscannable`; an over-size input is `too_large`. Never an empty pass.
 */
export function scanOutboundFilesAsync(files: readonly OutboundFile[], options: OutboundScanOptions = {}): Promise<OutboundScan> {
  // Refuse an over-size set before posting it: the worker would copy the whole input.
  const maxBase64Total = Math.ceil(MAX_OUTBOUND_INPUT_BYTES / 3) * 4 + 4 * files.length;
  const base64Total = files.reduce((n, f) => n + (f.contentBase64?.length ?? 0), 0);
  if (base64Total > maxBase64Total) return Promise.resolve(refused('too_large', []));
  // A failed startup self-check refuses; it never scans inline.
  return scanWorkerHealthy().then((healthy) =>
    healthy
      ? runOffLoop<OutboundScan>({ kind: 'files', files: [...files] }, options.timeoutMs ?? OUTBOUND_SCAN_TIMEOUT_MS, () => refused('unscannable', []))
      : refused('unscannable', []),
  );
}

/** `scanOutboundBody` on a worker thread, with a time cap. See scanOutboundFilesAsync. */
export function scanOutboundBodyAsync(body: string, options: OutboundScanOptions = {}): Promise<OutboundScan> {
  // Length in UTF-16 units is at most the UTF-8 byte length, so a longer string is over the body cap.
  if (body.length > MAX_OUTBOUND_BODY_BYTES) return Promise.resolve(refused('too_large', []));
  // A failed startup self-check refuses; it never scans inline.
  return scanWorkerHealthy().then((healthy) =>
    healthy
      ? runOffLoop<OutboundScan>({ kind: 'body', body }, options.timeoutMs ?? OUTBOUND_SCAN_TIMEOUT_MS, () => refused('unscannable', []))
      : refused('unscannable', []),
  );
}

/** A form body as sent (`toString()`, percent-encoded) and each key and value decoded, under one budget. */
function scanFormBody(form: URLSearchParams): OutboundScan {
  const pairs: string[] = [];
  form.forEach((value, key) => pairs.push(key, value));
  return scanOutbound([form.toString(), ...pairs]);
}

function refused(refusal: Exclude<OutboundRefusal, 'secret'>, findings: OutboundFinding[]): OutboundScan {
  return {
    ok: false,
    refusal,
    ruleId: refusal === 'too_large' ? OUTBOUND_RULE_TOO_LARGE : OUTBOUND_RULE_UNSCANNABLE,
    findings: findings.slice(0, MAX_OUTBOUND_FINDINGS),
  };
}

/** Throws `OutboundGuardError` when `value` may not be sent on `channel`. */
export function assertOutboundClean(value: unknown, channel: string): void {
  const scan = scanOutbound(value);
  if (scan.ok === false) throw new OutboundGuardError(channel, scan);
}

/** A guard denial always names its rule, so a caller can record it without a fallback. */
export type OutboundDenial = Extract<PolicyDecision, { allowed: false }> & { rule: PolicyRuleHit };

/** The gate's denial for a refused scan: the rule hit names the GD-2 rule (or the outbound guard's own). */
export function outboundDecision(scan: Exclude<OutboundScan, { ok: true }>, where: string): OutboundDenial {
  return {
    allowed: false,
    code: codeOf(scan.refusal),
    message: describe(scan, where),
    rule: { table: OUTBOUND_RULE_TABLE, version: OUTBOUND_RULE_VERSION, rule: scan.ruleId },
  };
}

/**
 * The gateway's policy engine with the outbound scan in front: a call whose
 * arguments hold a secret is denied before `inner` is asked; any other call
 * gets `inner`'s decision unchanged.
 */
export function guardOutboundPolicy(inner: PolicyEngine): PolicyEngine {
  const engine: PolicyEngine = {
    async check(input: PolicyCheckInput): Promise<PolicyDecision> {
      const scan = scanOutbound(input.args);
      if (scan.ok === false) return outboundDecision(scan, input.toolName);
      return inner.check(input);
    },
    invalidate: (workspaceId, name) => inner.invalidate(workspaceId, name),
  };
  if (inner.hasActiveTable) {
    const has = inner.hasActiveTable.bind(inner);
    engine.hasActiveTable = (workspaceId, name) => has(workspaceId, name);
  }
  return engine;
}

/**
 * `fetch` that scans the request body before sending. A body the scan cannot
 * read (a stream, a Blob, form data, a `Request` carrying a body) is refused,
 * never sent unread.
 */
export function guardOutboundFetch(inner: typeof fetch, channel: string): typeof fetch {
  const guarded = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const body = init?.body;
    let scan: OutboundScan = { ok: true };
    if (body === undefined || body === null) {
      if (typeof Request !== 'undefined' && input instanceof Request && input.body !== null) scan = refused('unscannable', []);
    } else if (typeof body === 'string') {
      // The exact string that is sent, never a re-serialisation of it (VERDICT-1 P2). Off the loop (GD-4 attempt 6).
      scan = await scanOutboundBodyAsync(body);
    } else if (body instanceof URLSearchParams) {
      scan = scanFormBody(body);
    } else {
      scan = refused('unscannable', []);
    }
    if (scan.ok === false) throw new OutboundGuardError(channel, scan);
    return inner(input, init);
  };
  return guarded as typeof fetch;
}

export const OUTBOUND_WITHHELD = '[withheld by guard.outbound]';

/**
 * AT-0b Q2: one finding the gate let through because the tool declares its argument path sensitive by design. Kind,
 * rule and position only, never the value; recorded in the call's signed audit record.
 */
export interface OutboundAllowed {
  path: string;
  rule: string;
  kind: GuardKind;
  form: OutboundForm;
  start: number;
  end: number;
}

export type OutboundGate =
  | { ok: true; decision?: undefined; safeArgs?: undefined; allowed?: readonly OutboundAllowed[] }
  | { ok: false; decision: OutboundDenial; safeArgs: Record<string, unknown>; allowed?: undefined };

/**
 * The gateway's own outbound check, for the call site BEFORE sensitive-argument
 * exposure, the approval gate and every blocked result (VERDICT-1 P3/P4): it
 * sees the arguments the handler will get, unredacted. A refusal comes with
 * `safeArgs`, the copy to use for the result, the audit and anything else that
 * stores or shows the call.
 */
export function outboundGate(args: unknown, where: string, declaredPaths: readonly string[] = []): OutboundGate {
  const scan = scanOutbound(args);
  if (scan.ok !== false) return { ok: true };
  const allowance = scan.refusal === 'secret' && declaredPaths.length > 0 ? allowDeclared(args, scan, declaredPaths) : null;
  if (allowance && allowance.residual === null) return { ok: true, allowed: allowance.allowed };
  return { ok: false, decision: outboundDecision(allowance?.residual ?? scan, where), safeArgs: withheldArgs(args, scan) };
}

/**
 * The audited allow contract. A tool may declare argument paths sensitive by design (`ToolDefinition.sensitiveArgs`,
 * its `appliesTo` already decided by the caller, failing closed). A finding is allowed only when its argument path is
 * EXACTLY one of those paths of THIS call: the same value in any other path, a nested path under a declared one, a
 * key, or another tool still refuses. Two conditions, both required: (a) every per-value finding (text or folded
 * form) sits at a declared path; (b) the arguments with the declared paths removed scan clean, so the
 *       whole-JSON pass (`$json`) finds nothing the declared values do not
 *       explain.
 * A listing cut at MAX_OUTBOUND_FINDINGS cannot be proven complete: refused.
 * `residual` is null when allowed, else the scan that refuses.
 */
function allowDeclared(
  args: unknown,
  scan: Exclude<OutboundScan, { ok: true }>,
  declaredPaths: readonly string[],
): { allowed: OutboundAllowed[]; residual: Exclude<OutboundScan, { ok: true }> | null } {
  const declared = new Set(
    declaredPaths.filter((p) => p.split('.').every((seg) => SAFE_KEY.test(seg))).map((p) => `$.${p}`),
  );
  const listing = (findings: OutboundFinding[]): Exclude<OutboundScan, { ok: true }> => ({ ok: false, refusal: 'secret', ruleId: findings[0].ruleId, findings });
  if (scan.findings.length >= MAX_OUTBOUND_FINDINGS || declared.size === 0 || args === null || typeof args !== 'object') {
    return { allowed: [], residual: scan };
  }
  const undeclared = scan.findings.filter((f) => f.form !== 'json' && !declared.has(f.path));
  if (undeclared.length > 0) return { allowed: [], residual: listing(undeclared) };
  let masked: unknown;
  try {
    masked = JSON.parse(JSON.stringify(args));
  } catch {
    return { allowed: [], residual: scan };
  }
  for (const path of declared) removePath(masked, path.slice(2).split('.'));
  const rest = scanOutbound(masked);
  if (rest.ok === false) return { allowed: [], residual: rest };
  return {
    allowed: scan.findings.map((f) => ({ path: f.path, rule: f.ruleId, kind: f.kind, form: f.form, start: f.start, end: f.end })),
    residual: null,
  };
}

function removePath(root: unknown, segments: string[]): void {
  let cursor: unknown = root;
  for (const seg of segments.slice(0, -1)) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) return;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  const last = segments[segments.length - 1];
  if (cursor !== null && typeof cursor === 'object' && !Array.isArray(cursor)) delete (cursor as Record<string, unknown>)[last];
}

/**
 * `args` with every flagged leaf and key withheld. By path, never by offset
 * (folded offsets are not offsets into the original). The copy is scanned
 * again: when it is still not clean (a finding only the whole-text pass saw,
 * more findings than were listed) the whole value is withheld. Too large or
 * unscannable: the whole value.
 */
function withheldArgs(args: unknown, scan: Exclude<OutboundScan, { ok: true }>): Record<string, unknown> {
  const whole = { [OUTBOUND_WITHHELD]: scan.ruleId };
  if (scan.refusal !== 'secret' || args === null || typeof args !== 'object') return whole;
  const flagged = new Set(scan.findings.map((f) => f.path));
  const copy = (input: unknown, path: string): unknown => {
    if (flagged.has(path)) return OUTBOUND_WITHHELD;
    if (Array.isArray(input)) return input.map((item, i) => copy(item, `${path}[${i}]`));
    if (input !== null && typeof input === 'object') {
      const out: Record<string, unknown> = {};
      Object.entries(input).forEach(([key, item], i) => {
        const keyPath = `${path}{#${i}}`;
        const [name, value] = flagged.has(keyPath)
          ? [`[withheld key #${i}]`, OUTBOUND_WITHHELD]
          : [key, copy(item, SAFE_KEY.test(key) ? `${path}.${key}` : keyPath)];
        // defineProperty: a `__proto__` key stays a key, as JSON.parse made it.
        Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
      });
      return out;
    }
    return input;
  };
  const safe = copy(args, '$') as Record<string, unknown>;
  return scanOutbound(safe).ok ? safe : whole;
}

export interface OutboundRefusalInfo {
  code: 'GUARD_OUTBOUND_SECRET' | 'GUARD_OUTBOUND_UNSCANNABLE';
  ruleId: string;
  refusal: OutboundRefusal;
  channel: string;
}

const MAX_CAUSE_DEPTH = 8;

/**
 * The outbound refusal inside `error` (itself or its `cause` chain), so an
 * adapter that wraps transport errors can keep the code and rule id instead of
 * calling it an upstream failure (VERDICT-1 P5). Matched by shape too, so a
 * second copy of this module still matches. Null for anything else.
 */
export function outboundRefusalOf(error: unknown): OutboundRefusalInfo | null {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current !== null && typeof current === 'object'; depth++) {
    const e = current as { name?: unknown; code?: unknown; ruleId?: unknown; refusal?: unknown; channel?: unknown; cause?: unknown };
    if (
      (current instanceof OutboundGuardError || e.name === 'OutboundGuardError')
      && (e.code === 'GUARD_OUTBOUND_SECRET' || e.code === 'GUARD_OUTBOUND_UNSCANNABLE')
      && typeof e.ruleId === 'string'
    ) {
      return {
        code: e.code,
        ruleId: e.ruleId,
        refusal: e.refusal === 'secret' || e.refusal === 'too_large' || e.refusal === 'unscannable' ? e.refusal : e.code === 'GUARD_OUTBOUND_SECRET' ? 'secret' : 'unscannable',
        channel: typeof e.channel === 'string' ? e.channel : '',
      };
    }
    current = e.cause;
  }
  return null;
}
