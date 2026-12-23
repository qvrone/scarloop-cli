/**
 * Read grounding: the run's answer checked against what its READ tools returned.
 *
 * claim-check.ts backs every WRITE with its read-back. Nothing backed what the model SAID about a read: on
 * 2026-11-11 a real `scarloop run` listed three notes when note.list had returned one ("todo", "ideas" invented), and
 * on a second run listed one when it had returned three. The tool results were right both times; the answer was not.
 *
 * Symbolic and deterministic, no model call. From the answer it takes the spans a reader treats as named things:
 * `code` spans anywhere, **bold** spans that head a bullet, and every bullet head of a bullet block that is listing
 * something a read tool returned (at least one of its heads is an item of a returned list). Bold emphasis in prose
 * ("**Important**") and steps the model wrote itself ("1. Open Settings") are not names, so they are not checked.
 * A span is grounded when it appears in what this run read, wrote (successful calls only: the arguments of a
 * failed call are model text, not data), or was asked (all normalised). Two counts come out:
 *   - unfounded: named in the answer, found nowhere in the run;
 *   - missing:   the answer lists items from a list a read tool returned, but leaves some of that list out.
 * Like claim-check this is a flag plus one fixed line. It never removes or rewrites what the model said.
 *
 * COUNTS, NOT CONTENT: the line holds numbers and fixed words only, never a span, a tool name or a value.
 */
import type { ToolInvocationResult } from '../gateway.js';

export const READ_CHECK_PREFIX = 'Read check:';
export const READ_CHECK_LINE_MAX_CHARS = 200;
/** Bounds, so a huge result or answer cannot make the check slow. */
const MAX_CORPUS_CHARS = 200_000;
const MAX_SPANS = 200;
const MAX_SPAN_CHARS = 80;
const MAX_LIST_ITEMS = 200;
const MAX_ITEM_CHARS = 120;

export interface ReadGrounding {
  /** At least one read tool succeeded and the run has an answer: the check ran. */
  checked: boolean;
  /** Spans the check looked at. */
  spans: number;
  unfounded: number;
  missing: number;
}

export const UNCHECKED_READ_GROUNDING: Readonly<ReadGrounding> = Object.freeze({ checked: false, spans: 0, unfounded: 0, missing: 0 });

/** Lowercase, markdown and punctuation folded to spaces, whitespace collapsed. */
export function normalise(text: string): string {
  return text.toLowerCase().normalize('NFKC').replace(/[*_`~>#|"'“”‘’()[\]{}<>]/g, ' ').replace(/[.,;:!?]+(\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
}

function collectStrings(value: unknown, out: string[], budget: { left: number }, depth = 0): void {
  if (budget.left <= 0 || depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') { out.push(value.slice(0, budget.left)); budget.left -= value.length; return; }
  if (typeof value === 'number' || typeof value === 'boolean') { out.push(String(value)); return; }
  if (Array.isArray(value)) { for (const v of value) collectStrings(v, out, budget, depth + 1); return; }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) { out.push(k); collectStrings(v, out, budget, depth + 1); }
  }
}

/** Every array of short strings inside a read result (a list a tool returned). */
function collectLists(value: unknown, out: string[][], depth = 0): void {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    if (value.length > 0 && value.length <= MAX_LIST_ITEMS && value.every((v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ITEM_CHARS)) {
      out.push((value as string[]).map(normalise).filter(Boolean));
      return;
    }
    for (const v of value) collectLists(v, out, depth + 1);
    return;
  }
  for (const v of Object.values(value as Record<string, unknown>)) collectLists(v, out, depth + 1);
}

/**
 * The candidate spans of an answer. `code`: always checked. `blocks`: runs of adjacent bullet lines, each item's head
 * (the text before ":" or " — " / " - ") and whether that head was **bold**. Which bullets are checked depends on the
 * returned lists, so the caller decides (checkReadGrounding).
 */
export function answerSpans(answer: string): { code: string[]; blocks: Array<Array<{ head: string; bold: boolean }>> } {
  const code = new Set<string>();
  const blocks: Array<Array<{ head: string; bold: boolean }>> = [];
  let block: Array<{ head: string; bold: boolean }> | null = null;
  for (const line of answer.split('\n')) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (!m) { if (line.trim() !== '') block = null; continue; }
    const raw = m[1]!.split(/:\s|\s[—–-]\s/)[0]!.trim();
    const head = normalise(raw);
    if (!head || head.length > MAX_SPAN_CHARS || head.split(' ').length > 6) continue;
    if (!block) { block = []; blocks.push(block); }
    block.push({ head, bold: /^\*\*[^*]+\*\*$/.test(raw) });
  }
  for (const m of answer.matchAll(/`([^`\n]{1,80})`/g)) {
    const s = normalise(m[1]!);
    if (s && code.size < MAX_SPANS) code.add(s);
  }
  return { code: [...code], blocks };
}

export function checkReadGrounding(input: { answer: string | null; prompt: string; results: readonly ToolInvocationResult[] }): ReadGrounding {
  const reads = input.results.filter((r) => r.outcome === 'success' && r.riskClass === 'read');
  if (input.answer === null || reads.length === 0) return { ...UNCHECKED_READ_GROUNDING };

  const strings: string[] = [input.prompt];
  const budget = { left: MAX_CORPUS_CHARS };
  const lists: string[][] = [];
  for (const r of input.results) {
    if (r.outcome !== 'success' && r.outcome !== 'replayed') continue;
    collectStrings(r.args ?? {}, strings, budget);
    collectStrings((r as { value?: unknown }).value, strings, budget);
  }
  for (const r of reads) collectLists((r as { value?: unknown }).value, lists);
  const corpus = ` ${strings.map(normalise).join(' \u0000 ')} `;

  const { code, blocks } = answerSpans(input.answer);
  const inAnyList = (h: string) => lists.some((l) => l.includes(h));
  const checked = new Set(code);
  let missing = 0;
  for (const block of blocks) {
    const listing = block.some((b) => inAnyList(b.head));
    for (const b of block) if (listing || b.bold) checked.add(b.head);
    if (!listing) continue;
    // The block is listing a returned list: count what it left out of the list it draws from.
    for (const list of lists) {
      const named = new Set(block.map((b) => b.head).filter((h) => list.includes(h)));
      if (named.size > 0) missing += new Set(list).size - named.size;
    }
  }
  const spans = [...checked].slice(0, MAX_SPANS);
  const unfounded = spans.filter((s) => !corpus.includes(s)).length;
  return { checked: true, spans: spans.length, unfounded, missing };
}

/** What voice says when the check found something: one fixed sentence, no counts read aloud (as claim-check). */
export const READ_CHECK_VOICE_LINE = 'Some of what I said may not match what I looked up, so please check it.';

/** Something in the answer did not match what was read. */
export const readGroundingFailed = (check: ReadGrounding): boolean => check.checked && (check.unfounded > 0 || check.missing > 0);

/** The fixed line the harness adds, or null when nothing was found. Voice hears one fixed sentence instead. */
export function readGroundingLine(check: ReadGrounding, channel?: string | null): string | null {
  if (!readGroundingFailed(check)) return null;
  if (channel === 'voice') return READ_CHECK_VOICE_LINE;
  const parts: string[] = [];
  if (check.unfounded > 0) parts.push(`${check.unfounded} ${check.unfounded === 1 ? 'name' : 'names'} in this answer ${check.unfounded === 1 ? 'was' : 'were'} not in what the tools returned`);
  if (check.missing > 0) parts.push(`${check.missing} ${check.missing === 1 ? 'item' : 'items'} the tools returned ${check.missing === 1 ? 'was' : 'were'} left out`);
  return `${READ_CHECK_PREFIX} ${parts.join('; ')}. Check before relying on it.`.slice(0, READ_CHECK_LINE_MAX_CHARS);
}
