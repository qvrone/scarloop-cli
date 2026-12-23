// NeSy item 1 (2026-11-11 research, "a checker for the rule tables themselves"): the decision tables decide every
// step, so the tables need checking too. This reads a ZEN decision table (JDM) as data and reports, without running
// anything:
//   - shadowed rows: under hit policy `first`, a row that an earlier row always beats (it can never fire);
//   - conflicts: a shadowed row whose answer differs from the row that beats it (someone meant something else);
//   - duplicates: the same conditions and the same answer twice;
//   - gaps: no catch-all last row, so some requests match no row (the engine then denies: a gap, not a hole);
//   - cells it cannot read (an expression it does not model): listed, never guessed.
// It also replays recorded decisions through today's table (first hit), so a table edit shows which past
// decisions would now come out differently. Pure functions; no engine, no I/O.

/** One condition cell, as far as the checker understands it. */
export type Cell =
  | { kind: 'any' }
  | { kind: 'values'; values: string[] }
  | { kind: 'compare'; op: '<' | '<=' | '>' | '>='; n: number }
  | { kind: 'not'; values: string[] }
  | { kind: 'unparsed'; text: string };

const LITERAL = /^\s*(?:"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?)|true|false|null)\s*$/;

/**
 * A number spelled the way JavaScript prints it (`5`, `5.5`, `-1`; not `-0`, `1.0`, `5.50`, `007`). The engine compares
 * numbers by value, this checker compares the text of a literal, so only a canonical spelling means the same to both.
 */
const canonicalNumber = (text: string) => String(Number(text)) === text;

/**
 * A cell's text as the checker understands it: '' = any; "a" / "a", "b" / 5 / true = values; > 5 = compare.
 *
 * Anything the real engine reads differently from the way this reads it is `unparsed`, never guessed (the standing
 * differential `table-check.engine-diff.spec.ts` is what proves each of these): a bare `-` (the engine never matches
 * it), `!= "a", "b"` (the engine reads it as `!= "a"` OR `"b"`), a number in a non-canonical spelling, a string with a
 * backslash escape (the engine keeps it as written).
 */
export function parseCell(text: string | undefined): Cell {
  const t = (text ?? '').trim();
  if (t === '') return { kind: 'any' };
  if (t === '-') return { kind: 'unparsed', text: t };
  const cmp = /^(<=|>=|<|>)\s*(-?\d+(?:\.\d+)?)$/.exec(t);
  if (cmp) return { kind: 'compare', op: cmp[1] as '<' | '<=' | '>' | '>=', n: Number(cmp[2]) };
  const neg = /^!=\s*(.+)$/.exec(t);
  if (neg) {
    if (splitTopLevel(neg[1]!).length > 1) return { kind: 'unparsed', text: t };
    const inner = parseCell(neg[1]);
    return inner.kind === 'values' ? { kind: 'not', values: inner.values } : { kind: 'unparsed', text: t };
  }
  const parts = splitTopLevel(t);
  const values: string[] = [];
  for (const p of parts) {
    const m = LITERAL.exec(p);
    if (!m) return { kind: 'unparsed', text: t };
    if (m[1] !== undefined && m[1].includes('\\')) return { kind: 'unparsed', text: t };
    if (m[2] !== undefined && !canonicalNumber(m[2])) return { kind: 'unparsed', text: t };
    values.push(m[1] !== undefined ? `"${m[1]}"` : p.trim());
  }
  return { kind: 'values', values };
}

/** Split on commas outside quotes. */
function splitTopLevel(t: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '\\' && quoted) { cur += ch + (t[i + 1] ?? ''); i++; continue; }
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const holds = (op: string, x: number, n: number) => (op === '<' ? x < n : op === '<=' ? x <= n : op === '>' ? x > n : x >= n);

/**
 * Does cell `a` match every value cell `b` matches? true / false, or null when the checker cannot tell (an unparsed
 * cell, or two comparisons it does not relate).
 */
export function covers(a: Cell, b: Cell): boolean | null {
  if (a.kind === 'any') return true;
  if (b.kind === 'any') return false;
  if (a.kind === 'unparsed' || b.kind === 'unparsed') return null;
  // != x covers a list that avoids x, and a wider != (it excludes less); a list never covers != (an open set).
  if (a.kind === 'not' && b.kind === 'values') return b.values.every((v) => !a.values.includes(v));
  if (a.kind === 'not' && b.kind === 'not') return a.values.every((v) => b.values.includes(v));
  if (b.kind === 'not' || a.kind === 'not') return a.kind === 'not' && b.kind === 'compare' ? null : false;
  if (a.kind === 'values' && b.kind === 'values') return b.values.every((v) => a.values.includes(v));
  if (a.kind === 'compare' && b.kind === 'values') return b.values.every((v) => Number.isFinite(Number(v)) && holds(a.op, Number(v), a.n));
  if (a.kind === 'values' && b.kind === 'compare') return false; // a finite list never covers an open range
  if (a.kind === 'compare' && b.kind === 'compare') {
    const up = (op: string) => op === '>' || op === '>=';
    if (up(a.op) !== up(b.op)) return false;
    // a: > 5 covers b: > 7; a: >= 5 covers b: > 5; a: > 5 does not cover b: >= 5
    if (up(a.op)) return b.n > a.n || (b.n === a.n && (a.op === '>=' || b.op === '>'));
    return b.n < a.n || (b.n === a.n && (a.op === '<=' || b.op === '<'));
  }
  return null;
}

/** Does a cell match one concrete input value (JSON-ish: a string is quoted)? null when it cannot tell. */
export function matches(cell: Cell, value: unknown): boolean | null {
  if (cell.kind === 'any') return true;
  if (cell.kind === 'unparsed') return null;
  if (cell.kind === 'compare') return typeof value === 'number' ? holds(cell.op, value, cell.n) : false;
  if (cell.kind === 'not') return !cell.values.includes(typeof value === 'string' ? JSON.stringify(value) : value === null || value === undefined ? 'null' : String(value));
  const lit = typeof value === 'string' ? JSON.stringify(value) : value === null || value === undefined ? 'null' : String(value);
  return cell.values.includes(lit);
}

export interface TableContent {
  hitPolicy?: string;
  inputs: ReadonlyArray<{ id: string; field?: string; name?: string }>;
  outputs: ReadonlyArray<{ id: string; field?: string; name?: string }>;
  rules: ReadonlyArray<Record<string, string | undefined> & { _id?: string }>;
}

export type Finding =
  | { kind: 'shadowed'; rule: string; by: string }
  | { kind: 'conflict'; rule: string; by: string }
  | { kind: 'duplicate'; rule: string; of: string }
  | { kind: 'gap'; detail: string }
  | { kind: 'unparsed'; rule: string; input: string; text: string }
  | { kind: 'hit_policy'; detail: string };

/** The decision table inside a JDM document (the first decisionTableNode), or null. */
export function tableOf(jdm: unknown): TableContent | null {
  const nodes = (jdm as { nodes?: Array<{ type?: string; content?: TableContent }> })?.nodes ?? [];
  return nodes.find((n) => n.type === 'decisionTableNode')?.content ?? null;
}

export function checkTable(t: TableContent): Finding[] {
  const findings: Finding[] = [];
  const policy = t.hitPolicy ?? 'first';
  if (policy !== 'first') findings.push({ kind: 'hit_policy', detail: `hit policy ${policy}: shadowing is checked for "first" only` });
  const idOf = (r: TableContent['rules'][number], i: number) => r._id ?? `row ${i + 1}`;
  const cells = t.rules.map((r) => t.inputs.map((inp) => parseCell(r[inp.id])));
  const outs = t.rules.map((r) => t.outputs.map((o) => (r[o.id] ?? '').trim()).join('\u0000'));
  t.rules.forEach((r, j) => {
    t.inputs.forEach((inp, k) => {
      const c = cells[j][k];
      if (c.kind === 'unparsed') findings.push({ kind: 'unparsed', rule: idOf(r, j), input: inp.field ?? inp.name ?? inp.id, text: c.text });
    });
  });
  if (policy === 'first') {
    for (let j = 1; j < t.rules.length; j++) {
      for (let i = 0; i < j; i++) {
        const all = cells[i].map((a, k) => covers(a, cells[j][k]));
        if (all.every((x) => x === true)) {
          const same = cells[i].every((a, k) => JSON.stringify(a) === JSON.stringify(cells[j][k]));
          if (same && outs[i] === outs[j]) findings.push({ kind: 'duplicate', rule: idOf(t.rules[j], j), of: idOf(t.rules[i], i) });
          else if (outs[i] !== outs[j]) findings.push({ kind: 'conflict', rule: idOf(t.rules[j], j), by: idOf(t.rules[i], i) });
          else findings.push({ kind: 'shadowed', rule: idOf(t.rules[j], j), by: idOf(t.rules[i], i) });
          break;
        }
      }
    }
  }
  const last = cells[cells.length - 1];
  if (!last || !last.every((c) => c.kind === 'any')) findings.push({ kind: 'gap', detail: 'no catch-all last row: a request that matches no row gets no answer (the engine denies it)' });
  return findings;
}

/** The first row a concrete input matches (hit policy first): its id, 'none', or 'unknown' when a cell is unreadable. */
export function firstHit(t: TableContent, input: Record<string, unknown>): string {
  for (let i = 0; i < t.rules.length; i++) {
    const r = t.rules[i];
    let all: boolean | null = true;
    for (const inp of t.inputs) {
      const field = inp.field ?? inp.id;
      const m = matches(parseCell(r[inp.id]), input[field]);
      if (m === null) { all = null; break; }
      if (!m) { all = false; break; }
    }
    if (all === null) return 'unknown';
    if (all) return r._id ?? `row ${i + 1}`;
  }
  return 'none';
}

export interface ReplayItem { input: Record<string, unknown>; recorded: string }
export interface ReplayResult { replayed: number; changed: Array<{ input: Record<string, unknown>; recorded: string; now: string }>; unknown: number }

/** Replays recorded decisions through today's table: which would now hit a different row? */
export function replayDecisions(t: TableContent, items: readonly ReplayItem[]): ReplayResult {
  const changed: ReplayResult['changed'] = [];
  let unknown = 0;
  for (const it of items) {
    const now = firstHit(t, it.input);
    if (now === 'unknown') { unknown++; continue; }
    if (now !== it.recorded) changed.push({ input: it.input, recorded: it.recorded, now });
  }
  return { replayed: items.length - unknown, changed, unknown };
}
