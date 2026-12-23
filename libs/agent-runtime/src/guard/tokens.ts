/**
 * GD-3 — per-run tokens for personal identifiers.
 *
 * A `GuardVault` maps each value it has seen to a token such as `[AADHAAR_1]` and back. One vault lives for one run:
 * the same value always gets the same token in that run, on every step, in every field and in every surface form
 * (`234567890124` and `2345 6789 0124` are one value), so the model can still reason over "the customer's Aadhaar"
 * and the provider's own continuation checks see a stable prefix. A vault is never shared between runs.
 *
 * `guardText` decides, for one string, what is blocked and what is replaced.
 * It never returns or records a matched value except inside the vault.
 */

import { detect, type GuardFinding } from './detect.js';
import { detectGrouped, digitGroups, sweepIdentifiers } from './digit-groups.js';
import { asciiDigits, scanForm } from './digits.js';
import { detectLabelled, extendLabelled, LABELLED_RULES } from './labelled.js';
import { GuardAmbiguousError, GuardBudget } from './refusals.js';
import type { GuardKind } from './rules.js';

export const MAX_VAULT_ENTRIES = 4096;

/** A token this module issues. Kind labels are upper-case with `_`; the counter starts at 1. */
export const TOKEN_RE = /\[([A-Z][A-Z_]*)_([1-9]\d*)\]/g;

export function tokenLabel(kind: GuardKind): string {
  return kind.toUpperCase();
}

const DIGIT_KINDS = new Set<GuardKind>(['aadhaar', 'card_number', 'phone', 'digit_run']);
const CASELESS_KINDS = new Set<GuardKind>(['email', 'upi_vpa']);
const CODE_KINDS = new Set<GuardKind>(['pan', 'gstin', 'ifsc', 'passport_in', 'voter_id', 'id_number']);

/** What makes two surface forms one value; any decimal digit is its ASCII digit (D2). Kinds not listed compare exactly. */
export function normaliseValue(kind: GuardKind, raw: string): string {
  const value = asciiDigits(raw);
  if (DIGIT_KINDS.has(kind)) return value.replace(/\D/g, '');
  if (kind === 'mobile_in') return value.replace(/\D/g, '').slice(-10);
  if (CASELESS_KINDS.has(kind)) return value.toLowerCase();
  if (CODE_KINDS.has(kind)) return value.replace(/[\s./-]/g, '').toUpperCase();
  return value;
}

export { GuardAmbiguousError, GuardBudget, GuardBudgetError, MAX_GUARD_CANDIDATES, type GuardRefusal } from './refusals.js';

export class GuardVaultFullError extends Error {
  constructor() {
    super(`GUARD_VAULT_FULL: more than ${MAX_VAULT_ENTRIES} distinct values in one run`);
    this.name = 'GuardVaultFullError';
  }
}

interface ContinuationText {
  /** What the guard returned to the caller (rehydrated). */
  sent: string | null;
  /** What the provider produced (tokens). */
  original: string | null;
}

export class GuardVault {
  /** `kind \0 normalised value` → token. */
  private readonly byKey = new Map<string, string>();
  /** token → the first surface form seen in this run. */
  private readonly byToken = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  /** Keys in the order they were issued: what `rollback` undoes. */
  private readonly issued: string[] = [];
  private readonly continuations = new WeakMap<object, ContinuationText>();

  get size(): number {
    return this.byKey.size;
  }

  tokenFor(kind: GuardKind, value: string): string {
    const key = `${kind}\0${normaliseValue(kind, value)}`;
    const known = this.byKey.get(key);
    if (known !== undefined) return known;
    if (this.byKey.size >= MAX_VAULT_ENTRIES) throw new GuardVaultFullError();
    const label = tokenLabel(kind);
    const n = (this.counters.get(label) ?? 0) + 1;
    this.counters.set(label, n);
    const token = `[${label}_${n}]`;
    this.byKey.set(key, token);
    this.byToken.set(token, value);
    this.issued.push(key);
    return token;
  }

  /** A point to roll back to: a refused request leaves no token behind (BAR C4). */
  mark(): number {
    return this.issued.length;
  }

  /** Forget every value issued since `mark`; their numbers are issued again next time. */
  rollback(mark: number): void {
    while (this.issued.length > mark) {
      const key = this.issued.pop() as string;
      const token = this.byKey.get(key) as string;
      this.byKey.delete(key);
      this.byToken.delete(token);
      const label = token.slice(1, token.lastIndexOf('_'));
      this.counters.set(label, (this.counters.get(label) ?? 1) - 1);
    }
  }

  valueOf(token: string): string | undefined {
    return this.byToken.get(token);
  }

  /** Every token this vault issued, replaced by its value. Anything else is left as it is. */
  rehydrate(text: string): string {
    return text.replace(TOKEN_RE, (token) => this.byToken.get(token) ?? token);
  }

  rememberContinuation(handle: object, sent: string | null, original: string | null): void {
    this.continuations.set(handle, { sent, original });
  }

  /** The provider's own text for a message the guard handed out with `handle`, if the caller left it unchanged. */
  continuationText(handle: object, content: string | null): { original: string | null } | undefined {
    const record = this.continuations.get(handle);
    return record && record.sent === content ? { original: record.original } : undefined;
  }
}

/**
 * Which PII findings become tokens. `high`: high-confidence rules only. `low`: every PII rule (more tokens). `off`:
 * none; a secret is still blocked, and a protocol field is still checked.
 */
export type GuardPiiLevel = 'high' | 'low' | 'off';

export interface GuardTextOptions {
  pii: GuardPiiLevel;
  /** A protocol id or schema key: any high-confidence finding blocks, nothing is rewritten. */
  structural: boolean;
  /** The request's candidate budget (BAR C6); a fresh one per call when absent. */
  budget?: GuardBudget;
}

export interface GuardTextResult {
  text: string;
  /** Non-empty means the string must not be sent. */
  blocked: GuardFinding[];
}

/**
 * Detect, then block secrets and replace PII with this vault's tokens. Every detector reads the scan form (every
 * decimal digit as ASCII, BAR D2); offsets are mapped back and values are sliced from `text`.
 * Throws `GuardInputError` / `GuardVaultFullError` / `GuardAmbiguousError` / `GuardBudgetError`; every refusal
 * is raised before the first token of this string is allocated.
 */
export function guardText(text: string, vault: GuardVault, opts: GuardTextOptions): GuardTextResult {
  const blocked: GuardFinding[] = [];
  const replace: GuardFinding[] = [];
  const budget = opts.budget ?? new GuardBudget();
  const { scan, toText } = scanForm(text);
  const toTextSpan = <T extends { start: number; end: number }>(f: T): T => ({ ...f, start: toText(f.start), end: toText(f.end) });
  const groups = digitGroups(scan);
  // Grouped checksum findings first (spending the budget as they are found), then every GD-2 rule, then GD-3's own Aadhaar labels.
  for (const f of [...detectGrouped(scan, groups, budget), ...detect(scan), ...detectLabelled(scan)]) {
    if (f.class === 'secret') {
      if (f.confidence === 'high') blocked.push(f);
      else if (!opts.structural) replace.push(f);
    } else if (opts.structural) {
      if (f.confidence === 'high') blocked.push(f);
    } else if (opts.pii !== 'off' && (f.confidence === 'high' || opts.pii === 'low')) {
      replace.push(f);
    }
  }
  if (blocked.length > 0 || replace.length === 0) return { text, blocked: blocked.map(toTextSpan) };

  // Identifier candidates: every checksum window and every labelled read (complete, or refused: BAR C3).
  // None is chosen over another: the sweep accepts only a candidate nothing else overlaps (C2).
  const isCandidate = (f: GuardFinding) => CHECKSUMMED.has(f.kind) || LABELLED_RULES.has(f.ruleId);
  let ids: GuardFinding[];
  try {
    const candidates = replace.filter(isCandidate).map((f) => (LABELLED_RULES.has(f.ruleId) ? extendLabelled(scan, f) : f));
    budget.spend(candidates.filter((f) => !GROUPED_RULES.has(f.ruleId)).length); // grouped windows spent as found
    ids = sweepIdentifiers(candidates, scan);
  } catch (error) {
    if (error instanceof GuardAmbiguousError) throw new GuardAmbiguousError(error.refusal, error.findings.map(toTextSpan));
    throw error;
  }
  // Every other PII span keeps clear of the identifiers (B3).
  const others: Array<{ start: number; end: number; kind: GuardKind }> = [];
  for (const f of replace) {
    if (isCandidate(f)) continue;
    let start = f.start;
    let end = f.end;
    while (start > 0 && isDigit(scan, start - 1) && isDigit(scan, start)) start--;
    while (end < scan.length && isDigit(scan, end) && isDigit(scan, end - 1)) end++;
    others.push(...outside({ start, end, kind: f.kind }, ids, scan));
  }
  others.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number; kind: GuardKind }> = [];
  for (const f of others) {
    const last = merged[merged.length - 1];
    if (last && f.start <= last.end) last.end = Math.max(last.end, f.end);
    else merged.push({ ...f });
  }
  const spans = [...ids.map(({ start, end, kind }) => ({ start, end, kind })), ...merged].sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const span of spans) {
    const { start, end, kind } = toTextSpan(span);
    out += text.slice(at, start) + vault.tokenFor(kind, text.slice(start, end));
    at = end;
  }
  return { text: out + text.slice(at), blocked };
}

const CHECKSUMMED = new Set<GuardKind>(['aadhaar', 'card_number']);
const GROUPED_RULES = new Set(['gd3.aadhaar_grouped', 'gd3.card_grouped']);

function isDigit(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  return c >= 48 && c <= 57;
}

/** The parts of `span` outside every chosen identifier (sorted, disjoint); a part with no letter or digit is dropped. */
function outside<T extends { start: number; end: number }>(span: T, ids: readonly { start: number; end: number }[], text: string): T[] {
  const parts: T[] = [];
  let start = span.start;
  for (const id of ids) {
    if (id.end <= start) continue;
    if (id.start >= span.end) break;
    if (id.start > start) parts.push({ ...span, start, end: id.start });
    start = Math.max(start, id.end);
  }
  if (start < span.end) parts.push({ ...span, start, end: span.end });
  return parts.filter((p) => /[\p{L}\p{N}]/u.test(text.slice(p.start, p.end)));
}
