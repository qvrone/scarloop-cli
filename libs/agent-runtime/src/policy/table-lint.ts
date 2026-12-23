import { evaluateExpressionSync, evaluateUnaryExpressionSync } from '@gorules/zen-engine';
import { checkTable, tableOf, type TableContent } from '../logic/table-check.js';
import { analyze, deadRows, uncovered } from '../logic/table-prove.js';

/**
 * The engine is quiet about its own mistakes: a condition cell that does not parse never matches (no error), an output
 * cell with a syntax error makes the row skip as if it had not matched, `!= "a", "b"` means `!= "a"` OR `"b"`. For a
 * deny row that is the difference between a refusal and an allow. This lint refuses a table in which any of that can
 * happen, and it uses the ENGINE to decide what a cell means (`evaluateUnaryExpressionSync` is the call row matching
 * itself makes), never our own reading: our checker only declines what it cannot read, it does not judge.
 *
 * Pure: no I/O, no database, no clock. It runs at build (`buildDecisionTableJdm`), at install (both stores' `upsert`,
 * candidate creation and promotion) and at compile (`ZenPolicyEngine.getCompiled`, the line that holds for a row
 * written by a SQL migration or by hand). Any `error` refuses the table; `warn` and `info` are listed, never refused.
 */

export type LintSeverity = 'error' | 'warn' | 'info';
export type LintRule =
  | 'structure'
  | 'cell-unparseable'
  | 'cell-never-matches'
  | 'cell-ambiguous'
  | 'cell-reads-root'
  | 'output-unparseable'
  | 'output-not-literal'
  | 'row-dead'
  | 'row-duplicate'
  | 'no-catch-all'
  | 'typed-args-cell';

export interface LintProblem { rule: LintRule; severity: LintSeverity; where: string; detail: string }

/** Thrown by an install path that refuses a table. Its `code` is the one named deny the audit row carries. */
export class GateTableLintError extends Error {
  readonly code = 'POLICY_TABLE_LINT_FAILED';
  constructor(readonly problems: readonly LintProblem[], readonly table?: string) {
    super(`Decision table${table ? ` "${table}"` : ''} refused: ${problems.map((p) => `${p.rule} at ${p.where} (${p.detail})`).join('; ')}`);
    this.name = 'GateTableLintError';
  }
}

const KEYWORDS = new Set(['true', 'false', 'null', 'and', 'or', 'not', 'in', 'matches', 'NaN', 'Infinity', 'undefined']);
/** The engine reports one of these classes for every kind of cell it cannot evaluate. */
type EngineErrorClass = 'parserError' | 'compilerError' | 'vmError' | 'other';

/** Values a cell is probed with: absent-like, number, text, boolean and list. A readable cell evaluates for at least one. */
const PROBES: readonly unknown[] = [null, 0, 1.5, 'a', '', true, ['a'], {}];

const errorClass = (e: unknown): EngineErrorClass => {
  const message = String((e as { message?: unknown })?.message ?? e);
  try {
    const type = (JSON.parse(message) as { type?: unknown }).type;
    if (type === 'parserError' || type === 'compilerError' || type === 'vmError') return type;
  } catch {
    /* not JSON: fall through to the text test */
  }
  return /parserError/.test(message) ? 'parserError' : /compilerError/.test(message) ? 'compilerError' : /vmError/.test(message) ? 'vmError' : 'other';
};

/** The text with every string literal blanked out (single or double quoted); `null` when a quote or a backtick never closes. */
function blankStrings(text: string): { blanked: string; backtick: boolean; unclosed: boolean } {
  let out = '';
  let quote: string | null = null;
  let backtick = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') { i++; out += '  '; continue; }
      if (ch === quote) { quote = null; out += ' '; continue; }
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ' '; continue; }
    if (ch === '`') backtick = true;
    out += ch;
  }
  return { blanked: out, backtick, unclosed: quote !== null };
}

/**
 * Every identifier-like token in a text, INCLUDING tokens inside strings and after dots. This is a deliberate
 * superset: it is what `readsOf` is built from, and a fact the engine's own analysis misses (`$root.x`) is still in
 * it. Over-including only keeps a fact that is not read; under-including would drop one that is.
 */
export function tokensOf(text: string): string[] {
  return text.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
}

interface Column { id: string; name?: string; field?: string }
interface Node { id?: unknown; type?: unknown; content?: unknown }

const nodesOf = (jdm: unknown): Node[] => {
  const nodes = (jdm as { nodes?: unknown } | null)?.nodes;
  return Array.isArray(nodes) ? (nodes as Node[]) : [];
};

/**
 * Every fact name a table may read, as a superset: the tokens of every input column field, every input cell and every
 * output cell. Derived from the TEXT, never from the engine's parse (2.0.2 has no identifier API, and the one
 * candidate, `Workspace.inputs`, misses `$root.x`). `cell-reads-root` below makes `$root`, `$nodes`, `$env` and `#`
 * impossible in a table that reaches the engine, so no read can hide from this set.
 */
export function readsOf(jdm: unknown): Set<string> {
  const reads = new Set<string>();
  const t = tableOf(jdm);
  if (!t) return reads;
  const outputs = new Set(t.outputs.map((o) => o.id));
  for (const col of t.inputs) for (const tok of tokensOf(col.field ?? '')) reads.add(tok);
  for (const r of t.rules) {
    for (const col of t.inputs) for (const tok of tokensOf(r[col.id] ?? '')) reads.add(tok);
    for (const id of outputs) for (const tok of tokensOf(r[id] ?? '')) reads.add(tok);
  }
  reads.delete('$');
  return reads;
}

/** Every fact name the text reads, bound to the probe value (so `< dayOpenMinutes` is evaluated, not an undefined-variable error). Constants and function names are not facts. */
const probeContext = (cell: string, field: string, value: unknown): Record<string, unknown> => {
  const ctx: Record<string, unknown> = {};
  const text = `${cell} ${field}`;
  const calls = new Set([...text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]!));
  for (const tok of tokensOf(text)) if (tok !== '$' && !KEYWORDS.has(tok) && !calls.has(tok)) ctx[tok] = value;
  return ctx;
};

/** null = the cell evaluates for at least one probe; otherwise the engine's error classes (it failed for every probe). */
function failsEveryProbe(evaluate: (value: unknown) => unknown): EngineErrorClass[] | null {
  const classes: EngineErrorClass[] = [];
  for (const value of PROBES) {
    try {
      evaluate(value);
      return null;
    } catch (e) {
      classes.push(errorClass(e));
    }
  }
  return classes;
}

const NUMBER = /-?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/g;
const NONDETERMINISTIC = /\b(?:rand|now|today)\s*\(|\bd\s*\(\s*\)/;
const JSON_STRING = /^"(?:[^"\\]|\\.)*"$/;
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Is a minus sign at `at` a negation (start of an operand) and not a subtraction? */
const isNegation = (text: string, at: number): boolean => {
  const before = text.slice(0, at).trimEnd();
  return before === '' || /[(\[,<>=!&|+\-*/%?:]$/.test(before) || /\b(?:and|or|not|in)$/.test(before);
};

/** Numbers written in a way the engine and a person could read differently: */
function nonCanonicalNumbers(blanked: string): string[] {
  const bad: string[] = [];
  for (const m of blanked.matchAll(NUMBER)) {
    const start = m.index!;
    // a number glued to a name (`x1`, `a.5`) is not a number literal
    if (start > 0 && /[A-Za-z0-9_.]/.test(blanked[start - 1]!) && !m[0].startsWith('-')) continue;
    let text = m[0];
    if (text.startsWith('-') && !isNegation(blanked, start)) text = text.slice(1);
    if (String(Number(text)) !== text) bad.push(text);
  }
  return bad;
}

/** A comparison (`!=`, `<`, `>`, `<=`, `>=`) followed by a comma at the top level of the cell. */
function comparisonThenList(blanked: string): boolean {
  if (!/^\s*(?:!=|<=|>=|<|>)/.test(blanked)) return false;
  let depth = 0;
  for (const ch of blanked) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) return true;
  }
  return false;
}

function lintText(text: string, where: string, problems: LintProblem[]): { blanked: string } {
  const { blanked, backtick, unclosed } = blankStrings(text);
  if (backtick) problems.push({ rule: 'cell-reads-root', severity: 'error', where, detail: 'a template string can run an expression inside a literal' });
  if (unclosed) problems.push({ rule: 'cell-unparseable', severity: 'error', where, detail: 'a string literal is never closed' });
  const root = /\$[A-Za-z_]/.exec(blanked);
  if (root || blanked.includes('#')) {
    problems.push({ rule: 'cell-reads-root', severity: 'error', where, detail: root ? `${root[0]}... reads outside the input facts` : '# reads a closure item, not a fact' });
  }
  return { blanked };
}

function lintConditionCell(cell: string, field: string, where: string, problems: LintProblem[]): void {
  const { blanked } = lintText(cell, where, problems);
  const hasField = field.trim() !== '';
  const classes = failsEveryProbe((value) =>
    hasField
      ? evaluateUnaryExpressionSync(cell, { ...probeContext(cell, field, value), $: value })
      : evaluateExpressionSync(cell, probeContext(cell, field, value)));
  if (classes) {
    const unreadable = classes.every((c) => c === 'parserError' || c === 'compilerError');
    problems.push({
      rule: unreadable ? 'cell-unparseable' : 'cell-never-matches',
      severity: 'error',
      where,
      detail: `the engine reports ${[...new Set(classes)].join('/')} for every probe value, so this cell ${unreadable ? 'cannot be read' : 'can never match'}: ${JSON.stringify(cell)}`,
    });
  }
  if (comparisonThenList(blanked)) problems.push({ rule: 'cell-ambiguous', severity: 'error', where, detail: `a comparison followed by a list is read as OR, not "neither": ${JSON.stringify(cell)}` });
  const numbers = nonCanonicalNumbers(blanked);
  if (numbers.length) problems.push({ rule: 'cell-ambiguous', severity: 'error', where, detail: `non-canonical number ${numbers.join(', ')} (write ${numbers.map((n) => String(Number(n))).join(', ')})` });
  if (NONDETERMINISTIC.test(blanked)) problems.push({ rule: 'cell-ambiguous', severity: 'error', where, detail: 'a clock or random call makes the verdict depend on when it ran' });
}

function lintField(field: string, where: string, problems: LintProblem[]): void {
  if (field.trim() === '') return;
  const { blanked } = lintText(field, where, problems);
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(field)) return;
  const classes = failsEveryProbe((value) => evaluateExpressionSync(field, probeContext(field, '', value)));
  if (classes) problems.push({ rule: 'cell-unparseable', severity: 'error', where, detail: `the column's field expression cannot be evaluated (${[...new Set(classes)].join('/')}): ${JSON.stringify(field)}` });
  if (NONDETERMINISTIC.test(blanked)) problems.push({ rule: 'cell-ambiguous', severity: 'error', where, detail: 'a clock or random call in a field expression' });
}

function lintOutputCell(cell: string, outputField: string, where: string, problems: LintProblem[]): void {
  const text = cell.trim();
  if (text === '') {
    if (outputField === 'allowed') problems.push({ rule: 'output-not-literal', severity: 'error', where, detail: 'the verdict cell is empty: a row that matches would answer nothing' });
    return;
  }
  lintText(text, where, problems);
  try {
    evaluateExpressionSync(text, {});
  } catch (e) {
    problems.push({ rule: 'output-unparseable', severity: 'error', where, detail: `the engine cannot parse this output cell (${errorClass(e)}), so the row would be SKIPPED as if it had not matched: ${JSON.stringify(text)}` });
    return;
  }
  const literal = text === 'true' || text === 'false' || text === 'null' || JSON_STRING.test(text) || JSON_NUMBER.test(text);
  if (!literal) {
    problems.push({ rule: 'output-not-literal', severity: 'error', where, detail: `an output cell must be a literal, not a computed value: ${JSON.stringify(text)}` });
    return;
  }
  if (outputField === 'allowed' && text !== 'true' && text !== 'false') problems.push({ rule: 'output-not-literal', severity: 'error', where, detail: `the verdict must be the literal true or false: ${JSON.stringify(text)}` });
  if ((outputField === 'code' || outputField === 'message') && !JSON_STRING.test(text)) problems.push({ rule: 'output-not-literal', severity: 'error', where, detail: `${outputField} must be a string literal: ${JSON.stringify(text)}` });
}

function lintStructure(jdm: unknown, gate: boolean, problems: LintProblem[]): TableContent | null {
  const add = (detail: string, where = 'graph') => problems.push({ rule: 'structure', severity: 'error', where, detail });
  const doc = jdm as { nodes?: unknown; edges?: unknown } | null;
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) {
    add('a decision graph needs a nodes list and an edges list');
    return null;
  }
  const nodes = doc.nodes as Node[];
  const edges = doc.edges as Array<{ sourceId?: unknown; targetId?: unknown }>;
  const ids = nodes.map((n) => n?.id);
  if (ids.some((id) => typeof id !== 'string' || id === '') || new Set(ids).size !== ids.length) add('every node needs a unique id');
  const tables = nodes.filter((n) => n?.type === 'decisionTableNode');
  const inputs = nodes.filter((n) => n?.type === 'inputNode');
  const outputs = nodes.filter((n) => n?.type === 'outputNode');
  if (tables.length === 0) { add('no decision table node'); return null; }
  if (gate && tables.length !== 1) add(`a gate table is exactly one decision table node (found ${tables.length})`);
  if (inputs.length !== 1) add(`a graph needs exactly one input node (found ${inputs.length})`);
  if (outputs.length < 1) add('a graph needs an output node');
  if (gate) for (const n of nodes) if (!['inputNode', 'outputNode', 'decisionTableNode'].includes(String(n?.type))) add(`node type ${String(n?.type)} is not allowed in a gate table`, String(n?.id));
  // Every table node must be reachable from the input node and reach an output node, or it never runs (H5).
  const next = new Map<string, string[]>();
  const prev = new Map<string, string[]>();
  for (const e of edges) {
    if (typeof e?.sourceId !== 'string' || typeof e?.targetId !== 'string' || !ids.includes(e.sourceId) || !ids.includes(e.targetId)) { add('an edge names a node that does not exist'); continue; }
    next.set(e.sourceId, [...(next.get(e.sourceId) ?? []), e.targetId]);
    prev.set(e.targetId, [...(prev.get(e.targetId) ?? []), e.sourceId]);
  }
  const walk = (starts: string[], adj: Map<string, string[]>) => {
    const seen = new Set<string>(starts);
    const stack = [...starts];
    while (stack.length) for (const n of adj.get(stack.pop()!) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
    return seen;
  };
  const fromInput = walk(inputs.map((n) => String(n.id)), next);
  const toOutput = walk(outputs.map((n) => String(n.id)), prev);
  for (const table of tables) {
    if (!fromInput.has(String(table.id)) || !toOutput.has(String(table.id))) add('the table node is not on a path from the input node to the output node, so it never runs', String(table.id));
  }
  const content = (tables[0]!.content ?? null) as (TableContent & { passThrough?: unknown }) | null;
  if (!content || !Array.isArray(content.inputs) || !Array.isArray(content.outputs) || !Array.isArray(content.rules)) { add('the table has no inputs, outputs and rules lists', String(tables[0]!.id)); return null; }
  if ((content.hitPolicy ?? 'first') !== 'first') add(`hit policy ${String(content.hitPolicy)}: a gate table must be "first" (collect cannot name the row that decided)`, 'hitPolicy');
  const columnIds = [...content.inputs, ...content.outputs].map((c) => c?.id);
  if (columnIds.some((id) => typeof id !== 'string' || id === '') || new Set(columnIds).size !== columnIds.length) add('every column needs a unique id', 'columns');
  for (const out of content.outputs) if (typeof out?.field !== 'string' || out.field === '') add(`output column ${String(out?.id)} names no field`, 'columns');
  if (gate && !content.outputs.some((o) => o.field === 'allowed')) add('a gate table needs an `allowed` output column', 'columns');
  const rowIds = content.rules.map((r) => r?._id);
  if (content.rules.length === 0) add('a table with no rows answers nothing', 'rules');
  if (rowIds.some((id) => typeof id !== 'string' || id === '') || new Set(rowIds).size !== rowIds.length) add('every row needs a unique non-empty _id', 'rules');
  const known = new Set<string>(columnIds as string[]);
  for (const r of content.rules) {
    for (const [key, value] of Object.entries(r)) {
      if (key === '_id' || known.has(key)) continue;
      const empty = typeof value === 'string' && value.trim() === '';
      problems.push({
        rule: 'structure', severity: empty ? 'info' : 'error', where: `${String(r._id)}.${key}`,
        detail: empty ? 'an empty cell for a column that does not exist (the engine ignores it)' : `a condition for a column that does not exist is silently ignored: ${JSON.stringify(value)}`,
      });
    }
  }
  if (content.passThrough === true) problems.push({ rule: 'structure', severity: 'info', where: 'passThrough', detail: 'stored passThrough:true is overridden: a gate table never passes its input through' });
  return content;
}

/** Is the cell one the gate types by value (a comparison against a number, a literal list)? Reported, not refused. */
const TYPED_CELL = /^(?:[<>]=?\s*-?\d|-?\d|"|true$|false$|len\()/;

export function lintGateTable(jdm: unknown, options: { gate?: boolean } = {}): LintProblem[] {
  const gate = options.gate ?? true;
  const problems: LintProblem[] = [];
  const content = lintStructure(jdm, gate, problems);
  // A structurally broken table is refused on that alone: its cells cannot be attributed to columns.
  if (!content || problems.some((p) => p.severity === 'error')) return problems;
  for (const col of content.inputs as Column[]) lintField(col.field ?? '', `${col.id}.field`, problems);
  const outField = new Map(content.outputs.map((o) => [o.id, o.field ?? ''] as const));
  const typedArgs = new Set<string>();
  for (const r of content.rules) {
    for (const col of content.inputs as Column[]) {
      const cell = (r[col.id] ?? '').trim();
      if (cell === '') continue;
      lintConditionCell(cell, col.field ?? '', `${String(r._id)}.${col.field || col.id}`, problems);
      if ((col.field ?? '').startsWith('args.') && TYPED_CELL.test(cell)) typedArgs.add(`${String(r._id)}.${col.field}`);
    }
    for (const [id, field] of outField) lintOutputCell(r[id] ?? '', field, `${String(r._id)}.${field}`, problems);
  }
  if (typedArgs.size) problems.push({ rule: 'typed-args-cell', severity: 'warn', where: [...typedArgs].join(','), detail: 'a cell types a model-controlled args value: a wrong-typed value throws POLICY_FACT_TYPE (see gate-strict.ts)' });
  if (problems.some((p) => p.severity === 'error')) return problems;
  // Exact proofs on the cells that parsed (unknown stays unknown: a row the prover cannot read is never reported dead).
  const analysis = analyze(content);
  const dead = deadRows(analysis);
  const allowedCol = content.outputs.find((o) => o.field === 'allowed')?.id;
  const verdictOf = (id: string) => (allowedCol ? (content.rules.find((r) => r._id === id)?.[allowedCol] ?? '').trim() : '');
  if (dead.supported) {
    for (const d of dead.dead) {
      // Only a DENY that an earlier ALLOW always beats is a refusal: it reads as protection that does not exist. A dead
      // row that is covered by a row with the same verdict (a "pause everything" row above older rules) or is itself an
      // allow changes no answer, so it is reported, never refused: a hygiene finding must not take a workspace offline.
      const shadowedDeny = verdictOf(d.rule) === 'false' && d.coveredBy.some((id) => verdictOf(id) === 'true');
      problems.push({ rule: 'row-dead', severity: shadowedDeny ? 'error' : 'warn', where: d.rule, detail: `can never fire: ${d.kind === 'one' ? 'covered by' : 'covered together by'} ${d.coveredBy.join(', ')}` });
    }
  }
  for (const f of checkTable(content)) if (f.kind === 'duplicate') problems.push({ rule: 'row-duplicate', severity: 'warn', where: f.rule, detail: `repeats ${f.of}` });
  const gap = uncovered(analysis);
  if (gap.verdict === 'reachable') problems.push({ rule: 'no-catch-all', severity: 'warn', where: 'rules', detail: 'some input matches no row: the gate answers POLICY_NO_ROW_MATCHED (a denial)' });
  return problems;
}

export const lintErrors = (problems: readonly LintProblem[]): LintProblem[] => problems.filter((p) => p.severity === 'error');

/** Throws `GateTableLintError` (code POLICY_TABLE_LINT_FAILED) when the table has any error. */
export function assertGateTable(jdm: unknown, options: { gate?: boolean; table?: string } = {}): void {
  const errors = lintErrors(lintGateTable(jdm, options));
  if (errors.length) throw new GateTableLintError(errors, options.table);
}
