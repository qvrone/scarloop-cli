// NeSy item 3 (2026-11-14 symbolic tools plan): Cedar's analysis questions, answered exactly and without a new
// dependency. table-check.ts finds one-vs-one problems; this proves things about the WHOLE table by box arithmetic.
//
// A ZEN decision table under hit policy "first" is a list of rows; each row is a box: one condition per input
// column (cell kinds table-check.ts parses: any, list of values, comparison, !=). A column's set of accepted
// values is kept exactly: numbers as a union of intervals (open/closed ends), strings as a finite set or the
// complement of one, booleans and null as flags. A row fires on x when x is in its box and in no earlier box, so
// its "effective region" is its box minus the earlier boxes (box subtraction gives a list of boxes). From that:
//   1. canReach: can any input get an output you name (say allowed = true)? A concrete input when yes.
//   2. deadRows: rows that can never fire, including ones several earlier rows cover TOGETHER.
//   3. diffTables: inputs where a new version answers differently from the old one, with an example.
//   4. uncovered: an input no row matches (the engine then denies).
// Fail closed: a cell it cannot read (an expression, a cross-field comparison, a nested field) never counts as
// "safe". Answers are 'reachable' / 'unreachable' / 'cannot_prove', and "never" is only said when proved.
// How the two sides of that are kept sound: an unreadable row is treated as matching ANYTHING when asking what
// it can fire on (over-approximation), and as covering NOTHING when asking what later rows are shadowed by.
// Every concrete example is re-run through table-check's firstHit; a disagreement degrades to cannot_prove.
// Pure functions; no engine, no I/O. Tests compare against @gorules/zen-engine on random inputs.

import { firstHit, parseCell, type Cell, type TableContent } from './table-check.js';

// ---- column sets ---------------------------------------------------------------------------------------------

interface Iv { lo: number; loInc: boolean; hi: number; hiInc: boolean }
interface StrSet { neg: boolean; set: Set<string> }
/** The values one column accepts: strings, numbers, true, false, null. */
export interface ColSet { strs: StrSet; nums: Iv[]; t: boolean; f: boolean; nul: boolean }

const ivEmpty = (v: Iv) => v.lo > v.hi || (v.lo === v.hi && !(v.loInc && v.hiInc));
const ivAnd = (a: Iv, b: Iv): Iv => {
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  const loInc = a.lo === b.lo ? a.loInc && b.loInc : a.lo > b.lo ? a.loInc : b.loInc;
  const hiInc = a.hi === b.hi ? a.hiInc && b.hiInc : a.hi < b.hi ? a.hiInc : b.hiInc;
  return { lo, loInc, hi, hiInc };
};
function ivNormalize(list: Iv[]): Iv[] {
  const xs = list.filter((v) => !ivEmpty(v)).sort((a, b) => a.lo - b.lo || Number(b.loInc) - Number(a.loInc));
  const out: Iv[] = [];
  for (const v of xs) {
    const last = out[out.length - 1];
    if (last && (v.lo < last.hi || (v.lo === last.hi && (last.hiInc || v.loInc)))) {
      if (v.hi > last.hi || (v.hi === last.hi && v.hiInc)) { last.hi = v.hi; last.hiInc = v.hiInc; }
    } else out.push({ ...v });
  }
  return out;
}
function ivComplement(list: Iv[]): Iv[] {
  const out: Iv[] = [];
  let start = -Infinity;
  let startInc = false;
  for (const v of ivNormalize(list)) {
    const gap: Iv = { lo: start, loInc: startInc, hi: v.lo, hiInc: !v.loInc };
    if (!ivEmpty(gap)) out.push(gap);
    start = v.hi;
    startInc = !v.hiInc;
  }
  const tail: Iv = { lo: start, loInc: startInc, hi: Infinity, hiInc: false };
  if (!ivEmpty(tail)) out.push(tail);
  return out;
}

const FULL_NUMS = (): Iv[] => [{ lo: -Infinity, loInc: false, hi: Infinity, hiInc: false }];
export const fullSet = (): ColSet => ({ strs: { neg: true, set: new Set() }, nums: FULL_NUMS(), t: true, f: true, nul: true });
export const emptySet = (): ColSet => ({ strs: { neg: false, set: new Set() }, nums: [], t: false, f: false, nul: false });

export function setIsEmpty(s: ColSet): boolean {
  return !s.t && !s.f && !s.nul && !(s.strs.neg || s.strs.set.size > 0) && s.nums.every(ivEmpty);
}
export function setIsFull(s: ColSet): boolean {
  return s.t && s.f && s.nul && s.strs.neg && s.strs.set.size === 0 && ivComplement(s.nums).length === 0;
}
function setAnd(a: ColSet, b: ColSet): ColSet {
  const strs: StrSet = a.strs.neg && b.strs.neg ? { neg: true, set: new Set([...a.strs.set, ...b.strs.set]) }
    : !a.strs.neg && !b.strs.neg ? { neg: false, set: new Set([...a.strs.set].filter((x) => b.strs.set.has(x))) }
    : a.strs.neg ? { neg: false, set: new Set([...b.strs.set].filter((x) => !a.strs.set.has(x))) }
    : { neg: false, set: new Set([...a.strs.set].filter((x) => !b.strs.set.has(x))) };
  const nums: Iv[] = [];
  for (const x of a.nums) for (const y of b.nums) { const z = ivAnd(x, y); if (!ivEmpty(z)) nums.push(z); }
  return { strs, nums: ivNormalize(nums), t: a.t && b.t, f: a.f && b.f, nul: a.nul && b.nul };
}
const setNot = (a: ColSet): ColSet => ({ strs: { neg: !a.strs.neg, set: new Set(a.strs.set) }, nums: ivComplement(a.nums), t: !a.t, f: !a.f, nul: !a.nul });

/** A literal as written in a cell: "text" / number / true / false / null. */
function literalSet(lit: string): ColSet | null {
  const s = emptySet();
  if (lit === 'true') s.t = true;
  else if (lit === 'false') s.f = true;
  else if (lit === 'null') s.nul = true;
  else if (lit.startsWith('"')) {
    try { const v = JSON.parse(lit); if (typeof v !== 'string') return null; s.strs.set.add(v); } catch { return null; }
  } else {
    const n = Number(lit);
    if (!Number.isFinite(n)) return null;
    s.nums.push({ lo: n, loInc: true, hi: n, hiInc: true });
  }
  return s;
}
const setOr = (a: ColSet, b: ColSet): ColSet => setNot(setAnd(setNot(a), setNot(b)));

/** The set a parsed cell accepts, or null when the cell is not understood (the caller fails closed). */
export function cellSet(c: Cell): ColSet | null {
  switch (c.kind) {
    case 'any': return fullSet();
    case 'unparsed': return null;
    case 'compare': {
      const s = emptySet();
      s.nums.push(c.op === '<' ? { lo: -Infinity, loInc: false, hi: c.n, hiInc: false }
        : c.op === '<=' ? { lo: -Infinity, loInc: false, hi: c.n, hiInc: true }
        : c.op === '>' ? { lo: c.n, loInc: false, hi: Infinity, hiInc: false }
        : { lo: c.n, loInc: true, hi: Infinity, hiInc: false });
      return s;
    }
    case 'values': {
      let acc = emptySet();
      for (const v of c.values) { const l = literalSet(v); if (!l) return null; acc = setOr(acc, l); }
      return acc;
    }
    case 'not': {
      const inner = cellSet({ kind: 'values', values: c.values });
      return inner ? setNot(inner) : null;
    }
  }
}

const inIv = (v: Iv, x: number) => (x > v.lo || (x === v.lo && v.loInc)) && (x < v.hi || (x === v.hi && v.hiInc));
function numExample(v: Iv): number {
  if (v.lo === -Infinity && v.hi === Infinity) return 0;
  const cands = v.lo === -Infinity ? [v.hiInc ? v.hi : v.hi - 1]
    : v.hi === Infinity ? [v.loInc ? v.lo : v.lo + 1]
    : [v.loInc && Number.isInteger(v.lo) ? v.lo : undefined, Math.floor(v.lo) + 1, v.hiInc ? v.hi : undefined, (v.lo + v.hi) / 2];
  const pick = cands.find((x): x is number => x !== undefined && inIv(v, x));
  return pick ?? v.lo;
}
/** One concrete value in a non-empty set. */
export function setExample(s: ColSet): unknown {
  if (!s.strs.neg && s.strs.set.size > 0) return [...s.strs.set][0];
  const nv = s.nums.find((v) => !ivEmpty(v));
  if (nv) return numExample(nv);
  if (s.t) return true;
  if (s.f) return false;
  if (s.nul) return null;
  let k = 0;
  while (s.strs.set.has(`x${k}`)) k++;
  return `x${k}`;
}
const setHas = (s: ColSet, x: unknown): boolean =>
  typeof x === 'string' ? (s.strs.neg ? !s.strs.set.has(x) : s.strs.set.has(x))
    : typeof x === 'number' ? s.nums.some((v) => inIv(v, x))
    : x === true ? s.t : x === false ? s.f : x === null || x === undefined ? s.nul : false;

// ---- boxes and regions ---------------------------------------------------------------------------------------

/** One condition set per input field; a field that is absent accepts everything. */
export type Box = Map<string, ColSet>;
export type Region = Box[];

class Budget extends Error {}
const MAX_BOXES = 4000;

const boxEmpty = (b: Box) => [...b.values()].some(setIsEmpty);
function boxAnd(a: Box, b: Box): Box {
  const out: Box = new Map(a);
  for (const [k, s] of b) out.set(k, out.has(k) ? setAnd(out.get(k) as ColSet, s) : s);
  return out;
}
/** a minus b as disjoint boxes. */
function boxMinus(a: Box, b: Box): Region {
  const out: Region = [];
  let rest: Box = new Map(a);
  for (const [k, sb] of b) {
    if (setIsFull(sb)) continue;
    const sa = rest.get(k) ?? fullSet();
    const outside = setAnd(sa, setNot(sb));
    if (!setIsEmpty(outside)) { const piece = new Map(rest); piece.set(k, outside); if (!boxEmpty(piece)) out.push(piece); }
    rest = new Map(rest);
    rest.set(k, setAnd(sa, sb));
    if (setIsEmpty(rest.get(k) as ColSet)) return out;
  }
  return out;
}
function regionMinusBox(r: Region, b: Box): Region {
  const out: Region = [];
  for (const x of r) { for (const piece of boxMinus(x, b)) out.push(piece); if (out.length > MAX_BOXES) throw new Budget('region too large'); }
  return out;
}
function regionAnd(a: Region, b: Region): Region {
  const out: Region = [];
  for (const x of a) for (const y of b) { const z = boxAnd(x, y); if (!boxEmpty(z)) out.push(z); if (out.length > MAX_BOXES) throw new Budget('region too large'); }
  return out;
}
/** A concrete input in a box: constrained fields get a value; free fields are left out. */
function boxExample(b: Box): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, s] of b) if (!setIsFull(s)) out[k] = setExample(s);
  return out;
}
export const regionHas = (r: Region, input: Record<string, unknown>): boolean =>
  r.some((b) => [...b].every(([k, s]) => setHas(s, input[k])));

// ---- table analysis ------------------------------------------------------------------------------------------

const FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
export interface RowInfo {
  id: string;
  index: number;
  outputs: Record<string, string>;
  /** all of the row's own cells were read; false = its box is over-approximated as wider than it is. */
  readable: boolean;
  box: Box;
  /** what the row can fire on: its box minus every earlier readable box. */
  effective: Region;
  /** true when this row and every row before it were read, so `effective` is exact (not just a superset). */
  exact: boolean;
}
export interface Analysis {
  supported: boolean;
  reason?: string;
  rows: RowInfo[];
  /** inputs no row matches (a superset when any row was unreadable: `uncoveredExact` says which). */
  uncovered: Region;
  uncoveredExact: boolean;
  table: TableContent;
}

const idOf = (t: TableContent, i: number) => t.rules[i]._id ?? `row ${i + 1}`;

export function analyze(t: TableContent): Analysis {
  const refused = (reason: string): Analysis => ({ supported: false, reason, rows: [], uncovered: [], uncoveredExact: false, table: t });
  if ((t.hitPolicy ?? 'first') !== 'first') return refused(`hit policy ${t.hitPolicy}: only "first" is analysed`);
  try {
    const rows: RowInfo[] = [];
    const covered: Box[] = [];
    let allReadable = true;
    for (let i = 0; i < t.rules.length; i++) {
      const rule = t.rules[i];
      const box: Box = new Map();
      let readable = true;
      for (const inp of t.inputs) {
        const field = inp.field ?? inp.id;
        const set = FIELD.test(field) ? cellSet(parseCell(rule[inp.id])) : null;
        if (!set) { readable = false; continue; } // unreadable cell: the column is left wide open (over-approximation)
        box.set(field, box.has(field) ? setAnd(box.get(field) as ColSet, set) : set);
      }
      let effective: Region = boxEmpty(box) ? [] : [box];
      for (const c of covered) effective = regionMinusBox(effective, c);
      if (!readable) allReadable = false;
      rows.push({
        id: idOf(t, i), index: i, readable, box, effective, exact: allReadable,
        outputs: Object.fromEntries(t.outputs.map((o) => [o.field ?? o.id, (rule[o.id] ?? '').trim()])),
      });
      if (readable) covered.push(box);
    }
    let uncovered: Region = [new Map()];
    for (const c of covered) uncovered = regionMinusBox(uncovered, c);
    return { supported: true, rows, uncovered, uncoveredExact: allReadable, table: t };
  } catch (e) {
    if (e instanceof Budget) return refused('the table is too large for exact box arithmetic');
    throw e;
  }
}

/** A concrete input from a region, re-run through table-check's firstHit; null when the two disagree. */
function witness(a: Analysis, region: Region, expectRow: string): Record<string, unknown> | null {
  for (const box of region.slice(0, 20)) {
    const input = boxExample(box);
    if (firstHit(a.table, input) === expectRow) return input;
  }
  return null;
}

// ---- 1. can any input reach this output? --------------------------------------------------------------------

export type Verdict<E = Record<string, unknown>> =
  | { verdict: 'reachable'; row: string; example: E }
  | { verdict: 'unreachable' }
  | { verdict: 'cannot_prove'; reason: string };

/**
 * Can any input make the table give an output that `pred` accepts (it sees each row's output cells as written, e.g. {
 * allowed: 'true', code: 'reachable' carries an input that does it; 'unreachable' is a proof.
 */
export function canReach(t: TableContent | Analysis, pred: (outputs: Record<string, string>) => boolean): Verdict {
  const a = 'rows' in t ? t : analyze(t);
  if (!a.supported) return { verdict: 'cannot_prove', reason: a.reason ?? 'unsupported table' };
  let unsure: string | null = null;
  for (const row of a.rows) {
    if (!pred(row.outputs) || row.effective.length === 0) continue;
    if (!row.exact) { unsure ??= `row ${row.id} (or a row before it) has a cell this checker cannot read`; continue; }
    const example = witness(a, row.effective, row.id);
    if (!example) { unsure ??= `row ${row.id}: the example did not replay through table-check`; continue; }
    return { verdict: 'reachable', row: row.id, example };
  }
  return unsure ? { verdict: 'cannot_prove', reason: unsure } : { verdict: 'unreachable' };
}

/** An input that no row matches (the engine denies it), or a proof there is none. */
export function uncovered(t: TableContent | Analysis): Verdict {
  const a = 'rows' in t ? t : analyze(t);
  if (!a.supported) return { verdict: 'cannot_prove', reason: a.reason ?? 'unsupported table' };
  if (a.uncovered.length === 0) return { verdict: 'unreachable' };
  if (!a.uncoveredExact) return { verdict: 'cannot_prove', reason: 'a row has a cell this checker cannot read' };
  const example = witness(a, a.uncovered, 'none');
  return example ? { verdict: 'reachable', row: 'none', example } : { verdict: 'cannot_prove', reason: 'the example did not replay through table-check' };
}

// ---- 2. rows that can never fire ----------------------------------------------------------------------------

export interface DeadRow { rule: string; coveredBy: string[]; kind: 'one' | 'several' }
export interface DeadRows { supported: boolean; reason?: string; dead: DeadRow[]; live: string[]; cannotProve: Array<{ rule: string; reason: string }> }

/**
 * Rows that can never fire. kind 'one' = a single earlier row already covers the whole row (table-check's
 * finding); 'several' = only the earlier rows TOGETHER cover it. coveredBy lists the earlier rows overlapping it.
 */
export function deadRows(t: TableContent | Analysis): DeadRows {
  const a = 'rows' in t ? t : analyze(t);
  if (!a.supported) return { supported: false, reason: a.reason, dead: [], live: [], cannotProve: [] };
  const out: DeadRows = { supported: true, dead: [], live: [], cannotProve: [] };
  for (const row of a.rows) {
    if (row.effective.length === 0) {
      const earlier = a.rows.slice(0, row.index).filter((r) => r.readable);
      const overlapping = earlier.filter((r) => !boxEmpty(boxAnd(r.box, row.box)));
      const one = overlapping.some((r) => boxMinus(row.box, r.box).length === 0);
      out.dead.push({ rule: row.id, coveredBy: overlapping.map((r) => r.id), kind: one ? 'one' : 'several' });
    } else if (row.exact && witness(a, row.effective, row.id)) out.live.push(row.id);
    else out.cannotProve.push({ rule: row.id, reason: row.exact ? 'the example did not replay through table-check' : 'a cell in this row or an earlier row cannot be read' });
  }
  return out;
}

// ---- 3. table diff ------------------------------------------------------------------------------------------

export interface TableDifference { oldRow: string; newRow: string; oldOutput: string; newOutput: string; example: Record<string, unknown> }
export interface TableDiff {
  verdict: 'identical' | 'differs' | 'cannot_prove';
  differences: TableDifference[];
  unprovable: Array<{ oldRow: string; newRow: string; reason: string }>;
  reason?: string;
}

/** What a row answers, as one comparable string. null = no row matched. */
export type OutputKey = (outputs: Record<string, string> | null) => string;
export const wholeOutput: OutputKey = (o) => (o === null ? 'none' : JSON.stringify(Object.entries(o).sort()));
/** Compare only one output field (for example "allowed"); no match counts as `whenNone` (the engine denies: 'false'). */
export const outputField = (field: string, whenNone = 'false'): OutputKey => (o) => (o === null ? whenNone : o[field] ?? '');

/**
 * Inputs where `next` answers differently from `prev` (by `key`; default: every output cell), each with an
 * example. 'identical' only when it is proved: no input exists that the two tables answer differently.
 */
export function diffTables(prev: TableContent, next: TableContent, key: OutputKey = wholeOutput, maxDifferences = 50): TableDiff {
  const A = analyze(prev);
  const B = analyze(next);
  if (!A.supported || !B.supported) return { verdict: 'cannot_prove', differences: [], unprovable: [], reason: A.reason ?? B.reason };
  try {
    type Part = { id: string; output: string; outputs: Record<string, string> | null; region: Region; exact: boolean };
    const parts = (a: Analysis): Part[] => [
      ...a.rows.map((r) => ({ id: r.id, output: key(r.outputs), outputs: r.outputs, region: r.effective, exact: r.exact })),
      { id: 'none', output: key(null), outputs: null, region: a.uncovered, exact: a.uncoveredExact },
    ];
    const diffs: TableDifference[] = [];
    const unprovable: TableDiff['unprovable'] = [];
    for (const p of parts(A)) {
      if (p.region.length === 0) continue;
      for (const q of parts(B)) {
        if (q.region.length === 0 || p.output === q.output) continue;
        const both = regionAnd(p.region, q.region);
        if (both.length === 0) continue;
        if (!(p.exact && q.exact)) { unprovable.push({ oldRow: p.id, newRow: q.id, reason: 'a row has a cell this checker cannot read' }); continue; }
        const example = both.map(boxExample).find((x) => firstHit(prev, x) === p.id && firstHit(next, x) === q.id);
        if (!example) { unprovable.push({ oldRow: p.id, newRow: q.id, reason: 'the example did not replay through table-check' }); continue; }
        if (diffs.length < maxDifferences) diffs.push({ oldRow: p.id, newRow: q.id, oldOutput: p.output, newOutput: q.output, example });
      }
    }
    // A pair that differs but could not be shown is "cannot prove", and never hides a proved difference.
    return { verdict: diffs.length > 0 ? 'differs' : unprovable.length > 0 ? 'cannot_prove' : 'identical', differences: diffs, unprovable };
  } catch (e) {
    if (e instanceof Budget) return { verdict: 'cannot_prove', differences: [], unprovable: [], reason: 'the tables are too large for exact box arithmetic' };
    throw e;
  }
}
