/**
 * The person's step: the person reads the derived card of the first positive example, the examples the other reader
 * wrote, and what is not independently supported or not tested, and only THEN is shown a short code to type. The code
 * appears in the last line and in no earlier one, so it cannot be typed before the card is shown. Pure: no file, no
 * clock, no model.
 */
import { createHash } from 'node:crypto';
import type { FRecord } from './candidate.js';
import { compile } from './candidate.js';
import type { Catalogue } from './catalogue.js';
import { canonicalJson } from './pins.js';
import { splitSpans } from './spans.js';
import { SINGLE_FAMILY_NOTE } from './verify.js';

export interface PendingDraft {
  v: 1; id: string; class: string; sourceKind: 'person_words' | 'runbook'; source: string; sourceSha: string;
  f: FRecord; examples: { request: string; kind: 'positive' | 'negative' }[]; procedureHash: string; verifierHash: string;
  formalizer: string; reviewer: string | null; singleFamily: boolean; notes: string[]; card: string; code: string;
}
export interface ConfirmScreen { lines: string[]; code: string }

export const sha256hex = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');

/** The hash of the procedure a draft compiles to (the kind file `compile` makes from `f` and the source); null when it does not compile. */
export function procedureHashOf(f: FRecord, source: string, id: string, catalogue: Catalogue): string | null {
  const c = compile(f, splitSpans(source), source, catalogue, { id });
  if ('refused' in c) return null;
  return sha256hex(canonicalJson(c.ks.kinds[0]));
}

const READER_PREFIXES = ['checked by two readers:', 'not independently supported:', 'what is not tested:'];
const isReaderLine = (l: string): boolean => READER_PREFIXES.some((p) => l.startsWith(p)) || l === SINGLE_FAMILY_NOTE;
/** `"a" after "b"; "c" after "d"` -> one item per dependency (split only between a closing and an opening quote). */
const splitDeps = (list: string): string[] => list.split(/(?<=");\s(?=")/).map((x) => x.trim()).filter(Boolean);

/** Every line of the screen before the code line. */
function bodyLines(p: Omit<PendingDraft, 'code'>): string[] {
  const cardLines = p.card.replace(/\n$/, '').split('\n');
  const out: string[] = [];
  out.push(`New procedure for the job "${p.class.replace(/_/g, ' ')}": trial for you only; nothing runs by itself.`);
  // the derived card of the first positive example, verbatim (the readers' lines are placed below, as the verifier wrote them)
  for (const l of cardLines) if (!isReaderLine(l)) out.push(l);
  out.push(p.singleFamily ? 'Examples written by the same author (no second reader was available):' : 'Examples written by the other reader:');
  for (const e of p.examples) out.push(`  - ${e.kind}: ${e.request}`);
  const supported = cardLines.find((l) => l.startsWith('not independently supported:'));
  if (supported) for (const d of splitDeps(supported.slice('not independently supported:'.length))) out.push(`not independently supported: ${d}`);
  const untested = p.notes.filter((n) => n.startsWith('not tested:'));
  if (untested.length) out.push(...untested);
  else { const summary = cardLines.find((l) => l.startsWith('what is not tested:')); if (summary) out.push(summary); }
  if (p.singleFamily) out.push(SINGLE_FAMILY_NOTE);
  const checked = cardLines.find((l) => l.startsWith('checked by two readers:'));
  if (checked) out.push(checked);
  return out;
}

const codeLine = (code: string): string => `To keep this as a trial for you, type the code ${code} . Anything else drops it.`;

/**
 * The code: 4 lowercase hex characters of sha256(procedureHash + ':' + card). The FIRST 4-character window of that digest that
 * does not already occur in the screen's earlier lines is used, so the code is never visible before the last line.
 */
export function confirmCodeOf(p: Omit<PendingDraft, 'code'>): string {
  const digest = sha256hex(`${p.procedureHash}:${p.card}`);
  const before = bodyLines(p).join('\n').toLowerCase();
  for (let i = 0; i + 4 <= digest.length; i++) {
    const w = digest.slice(i, i + 4);
    if (!before.includes(w)) return w;
  }
  return digest.slice(0, 4);
}

export function renderConfirmScreen(p: Omit<PendingDraft, 'code'>): ConfirmScreen {
  const code = confirmCodeOf(p);
  const body = bodyLines(p);
  const lines = [...body, codeLine(code)];
  return { lines, code };
}

/** The typed code against the pending draft's: trimmed, any letter case, exact; an empty answer never matches. */
export function checkCode(p: PendingDraft, typed: string): boolean {
  const t = typeof typed === 'string' ? typed.trim().toLowerCase() : '';
  return t.length > 0 && p.code.length > 0 && t === p.code.toLowerCase();
}
