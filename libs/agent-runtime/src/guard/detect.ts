/**
 * GD-2 — `detect`: run every rule in `GUARD_RULES` over a text and report
 * where the secrets and personal identifiers are.
 *
 * A finding carries a kind, a class, the rule that fired and offsets. It never
 * carries the matched value, so findings can be logged, counted and stored
 * without becoming a leak themselves (GD-5).
 *
 * Pure, synchronous and deterministic: no I/O, no clock, no shared mutable
 * state (every call compiles fresh RegExps, so no `lastIndex` survives
 * between calls).
 */

import type { Detector } from './score.testkit.js';
import { GUARD_RULES, type GuardClass, type GuardConfidence, type GuardKind, type GuardRule } from './rules.js';

export const MAX_DETECT_CHARS = 1_048_576;

export class GuardInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardInputError';
  }
}

export interface GuardFinding {
  /** `[start, end)` UTF-16 offsets. */
  start: number;
  end: number;
  kind: GuardKind;
  class: GuardClass;
  ruleId: string;
  confidence: GuardConfidence;
}

export interface DetectOptions {
  /** `'low'` (default) runs every rule; `'high'` drops the bare-shape rules. */
  minConfidence?: GuardConfidence;
}

function compile(rule: GuardRule): RegExp {
  const re = rule.exec?.re ?? rule.re;
  const flags = new Set(re.flags);
  flags.add('g');
  flags.add('d');
  return new RegExp(re.source, [...flags].join(''));
}

function runRule(rule: GuardRule, text: string, out: GuardFinding[]): void {
  const re = compile(rule);
  const push = (start: number, end: number) => {
    out.push({ start, end, kind: rule.kind, class: rule.class, ruleId: rule.id, confidence: rule.confidence });
  };

  if (rule.tokenScan) {
    // `re` is the separator: every maximal run between separators is a token.
    let at = 0;
    const take = (end: number) => {
      if (end > at) {
        const token = text.slice(at, end);
        if (rule.validate?.(token, { text, start: at, end, groups: [token] })) push(at, end);
      }
    };
    for (const m of text.matchAll(re)) {
      take(m.index);
      at = m.index + m[0].length;
    }
    take(text.length);
    return;
  }

  if (rule.window) {
    const { run, need, maxRun } = rule.window;
    for (const w of text.matchAll(new RegExp(run.source, 'g'))) {
      if (!need.every((n) => n.test(w[0]))) continue;
      const from = w.index;
      const to = from + w[0].length;
      if (to - from > maxRun) {
        push(from, to);
        continue;
      }
      const lo = Math.max(0, from - 1);
      matchAll(rule, re, text.slice(lo, Math.min(text.length, to + 1)), lo, text, push);
    }
    return;
  }

  if (rule.cut) {
    // A qualifying run over the limit: one finding over the whole text, nothing scanned. No such run: `re` scans the
    // whole text, exactly as the raw regex would.
    const { run, need, maxRun } = rule.cut;
    for (const w of text.matchAll(new RegExp(run.source, 'g'))) {
      if (w[0].length > maxRun && need.every((n) => n.test(w[0]))) {
        push(0, text.length);
        return;
      }
    }
  }
  if (rule.tails) matchAllAtRunTails(rule, re, rule.tails, text, push);
  else matchAll(rule, re, text, 0, text, push);
}

/**
 * Matches of `re` in `slice` (which starts at `offset` in `text`), validated, pushed in `text` coordinates.
 * A match that fails `validate` does not use up its text: the scan resumes one character after
 * where it started, so `note: x.password=<secret>` still finds the secret after the rejected match.
 */
function matchAll(rule: GuardRule, re: RegExp, slice: string, offset: number, text: string, push: (start: number, end: number) => void): void {
  re.lastIndex = 0;
  for (let m = re.exec(slice); m !== null; m = re.exec(slice)) {
    if (!settle(rule, m, offset, text, push)) re.lastIndex = m.index + 1;
  }
}

/**
 * One match: pushes it when it is a finding. Returns false when the scan must resume one character
 * after the match's start (an empty match, or one `validate` rejected); true when the match's text is used up.
 */
function settle(rule: GuardRule, m: RegExpExecArray, offset: number, text: string, push: (start: number, end: number) => void): boolean {
  if (m[0].length === 0) return false;
  const group = rule.exec ? rule.exec.group : rule.group;
  let start = m.index;
  let end = start + m[0].length;
  if (group !== undefined) {
    const span = m.indices?.[group];
    if (!span) return true;
    [start, end] = span;
  }
  if (end <= start) return true;
  start += offset;
  end += offset;
  if (rule.validate && !rule.validate(text.slice(start, end), { text, start, end, groups: [...m] })) return false;
  push(start, end);
  return true;
}

/**
 * `matchAll` for a rule with `tails`: the raw regex tried at each start of the last `max` characters of every
 * maximal `run` (and nowhere else, as no other start can match), in order, resuming after a match or one
 * character after a rejected one, exactly as the whole-text scan does.
 */
function matchAllAtRunTails(rule: GuardRule, re: RegExp, tails: { run: RegExp; max: number }, text: string, push: (start: number, end: number) => void): void {
  const at = new RegExp(re.source, `${re.flags}y`);
  let next = 0;
  for (const run of text.matchAll(new RegExp(tails.run.source, 'g'))) {
    const runEnd = run.index + run[0].length;
    next = Math.max(next, run.index, runEnd - tails.max);
    while (next < runEnd) {
      at.lastIndex = next;
      const m = at.exec(text);
      if (m === null) next += 1;
      else next = settle(rule, m, 0, text, push) ? m.index + m[0].length : m.index + 1;
    }
  }
}

/** The findings of one rule on `text`, unsorted (the rule's own scan, with its window or cut). Same input checks as `detect`. */
export function scanRule(rule: GuardRule, text: string): GuardFinding[] {
  if (typeof text !== 'string') throw new GuardInputError('scanRule: input is not a string');
  if (text.length > MAX_DETECT_CHARS) throw new GuardInputError(`scanRule: input length ${text.length} exceeds ${MAX_DETECT_CHARS}`);
  const out: GuardFinding[] = [];
  runRule(rule, text, out);
  return out;
}

/** Every finding in `text`, sorted by start, then longest first, then rule id. Throws `GuardInputError`, never scans partially. */
export function detect(text: string, opts: DetectOptions = {}): GuardFinding[] {
  if (typeof text !== 'string') throw new GuardInputError('detect: input is not a string');
  if (text.length > MAX_DETECT_CHARS) throw new GuardInputError(`detect: input length ${text.length} exceeds ${MAX_DETECT_CHARS}`);
  const min = opts.minConfidence ?? 'low';
  if (min !== 'low' && min !== 'high') throw new GuardInputError('detect: minConfidence must be "high" or "low"');

  const out: GuardFinding[] = [];
  for (const rule of GUARD_RULES) {
    if (min === 'high' && rule.confidence !== 'high') continue;
    runRule(rule, text, out);
  }
  return out.sort((a, b) => a.start - b.start || b.end - a.end || (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
}

/** The sorted union of the findings' spans; overlapping or touching spans become one. */
export function mergeSpans(findings: readonly { start: number; end: number }[]): Array<{ start: number; end: number }> {
  const sorted = [...findings].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const { start, end } of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

/** `text` with each merged span replaced by one `mask` character. */
export function maskText(text: string, findings: readonly { start: number; end: number }[], mask = '█'): string {
  let out = '';
  let at = 0;
  for (const { start, end } of mergeSpans(findings)) {
    out += text.slice(at, start) + mask;
    at = end;
  }
  return out + text.slice(at);
}

/** `detect` in the GD-1 scorer's shape. */
export function asDetector(opts: DetectOptions = {}): Detector {
  return (text) => detect(text, opts);
}
