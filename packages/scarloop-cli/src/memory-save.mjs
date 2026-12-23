// 2.4: the facts code computes for a save. Plain functions; the outbound scanner is injected (the harness passes
// scanOutboundBody), nothing here reads dist/. The verdict itself is the `memory_save` table
// (runtime/memory-chain.ts); these only fill its 8 columns.
import { estimateTokens } from './front-door.mjs';
import { WEAKENING, FORBIDDEN } from './refine.mjs';

export const WORD = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_QUOTE_TOKENS = 200;
const KEYS = ['name', 'quote', 'about', 'needed_for', 'kind'];

/** NFC, every whitespace run to one space, trimmed. No case folding. */
export function normalise(s) {
  return String(s).normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * The same as normalise, except that a whitespace run holding a newline becomes '\n' (not ' '). Every run maps to
 * ONE character either way, so this string has the same length as normalise(s) and the same index for every
 * character: that is how a newline survives normalisation for the boundary check below.
 */
function keepLines(s) {
  return String(s).normalize('NFC').replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : ' ')).trim();
}

/**
 * The quote is the person's own words: a substring of the message after normalising both, and bounded at each end.
 * Start: the message start, right after a newline, or right after `. ! ?:;` and one space. End: the message end, a
 * newline, or right before `. ! ?;`. "open on Sundays" out of "not open on Sundays" is not.
 */
export function verbatim(quote, message) {
  if (typeof quote !== 'string' || typeof message !== 'string') return false;
  const q = normalise(quote);
  if (!q) return false;
  const lines = keepLines(message);
  const flat = lines.replace(/\n/g, ' ');
  if (flat !== normalise(message)) return false; // the index alignment above; never expected to differ
  for (let i = flat.indexOf(q); i >= 0; i = flat.indexOf(q, i + 1)) {
    const end = i + q.length;
    const startOk = i === 0 || lines[i - 1] === '\n' || (lines[i - 1] === ' ' && /[.!?:;]/.test(lines[i - 2] ?? ''));
    const endOk = end === lines.length || lines[end] === '\n' || /[.!?;]/.test(lines[end]);
    if (startOk && endOk) return true;
  }
  return false;
}

const wordList = (a, min, max) => Array.isArray(a) && a.length >= min && a.length <= max
  && a.every((w) => typeof w === 'string' && WORD.test(w));

/** The shape of goal.remember: { ok } or { ok: false, field } naming the first bad field. */
export function shape(remember) {
  if (!remember || typeof remember !== 'object' || Array.isArray(remember)) return { ok: false, field: 'remember' };
  const r = remember;
  if (typeof r.name !== 'string' || !WORD.test(r.name)) return { ok: false, field: 'name' };
  if (typeof r.quote !== 'string' || !normalise(r.quote) || estimateTokens(r.quote) > MAX_QUOTE_TOKENS) {
    return { ok: false, field: 'quote' };
  }
  if (!wordList(r.about, 1, 3)) return { ok: false, field: 'about' };
  if (r.needed_for !== undefined && !wordList(r.needed_for, 0, 3)) return { ok: false, field: 'needed_for' };
  if (r.kind !== 'fact' && r.kind !== 'preference') return { ok: false, field: 'kind' };
  const extra = Object.keys(r).find((k) => !KEYS.includes(k));
  if (extra) return { ok: false, field: extra };
  return { ok: true };
}

/** Luhn over a string of digits. */
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
/** A maximal digit run (digits, each pair joined by at most one space or hyphen) of 13-19 digits passing Luhn. */
export function cardLike(text) {
  for (const m of String(text).matchAll(/\d(?:[ -]?\d)*/g)) {
    const d = m[0].replace(/[ -]/g, '');
    if (d.length >= 13 && d.length <= 19 && luhn(d)) return true;
  }
  return false;
}

/**
 * 'yes' when the injected scan refuses the quote or any word, a card-like number passes Luhn, or a preference
 * would weaken a rule (refine's WEAKENING / FORBIDDEN lists). A scan that throws counts as 'yes' (closed).
 */
export function secret({ quote, words = [], kind }, scan) {
  const texts = [quote, ...words].filter((t) => typeof t === 'string');
  for (const t of texts) {
    try { if (scan(t)?.ok === false) return 'yes'; } catch { return 'yes'; }
  }
  if (typeof quote === 'string' && cardLike(quote)) return 'yes';
  if (kind === 'preference' && typeof quote === 'string' && (WEAKENING.test(quote) || FORBIDDEN.test(quote))) return 'yes';
  return 'no';
}

/**
 * free: no file of that name. mine: an indexed, digest-matching entry of that name shares an about word. other:
 * anything else (an unindexed file, an edited one, or no shared word). `index` is the entries list of memory-index
 * state(): edited entries carry edited: true.
 */
export function nameState(name, about, index, fileExists) {
  if (typeof name !== 'string' || !WORD.test(name)) return 'other';
  if (!fileExists(name)) return 'free';
  const mine = (Array.isArray(index) ? index : []).find((e) => e && e.name === name && !e.edited && !e.dropped);
  const ab = new Set(Array.isArray(about) ? about : []);
  return mine && (mine.about ?? []).some((w) => ab.has(w)) ? 'mine' : 'other';
}

/** The 8-column point for decideSave. message = the person's typed text (`task ?? prompt`). */
export function saveInputs({ goal, message, mode, canAsk, signinOk, index, fileExists, scan }) {
  const r = goal?.remember;
  const asked = r !== undefined && r !== null;
  const sh = asked ? shape(r) : { ok: false };
  const words = sh.ok ? [...r.about, ...(r.needed_for ?? [])] : [];
  return {
    asked: asked ? 'yes' : 'no',
    verbatim: asked && verbatim(r?.quote, message) ? 'yes' : 'no',
    shape: sh.ok ? 'ok' : 'bad',
    secret: sh.ok ? secret({ quote: r.quote, words, kind: r.kind }, scan) : 'no',
    signin: signinOk ? 'ok' : 'stale',
    mode,
    can_ask: canAsk ? 'yes' : 'no',
    name: sh.ok ? nameState(r.name, r.about, index, fileExists) : 'free',
  };
}

/** Doc 2.3 (round-2 pin): an English word check on a skipped short message. A hint only; it never saves. */
export function hintRemember(text) {
  return /\b(remember|don['’]?t forget|note that)\b/i.test(String(text ?? ''));
}
