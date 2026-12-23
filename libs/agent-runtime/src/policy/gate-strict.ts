import { ZenDecisionContent, type ZenEngine } from '@gorules/zen-engine';
import { assertGateTable, readsOf } from './table-lint.js';
import { tableOf } from '../logic/table-check.js';
import type { PolicyDecision } from './types.js';

/**
 * The engine's defaults are generous: a no-match with `passThrough` true answers with the INPUT, an output of any shape
 * passes, a fact of any type is compared silently (a wrong-typed fact simply never matches a typed cell), and every key
 * of the context reaches the table. For a gate each of those is a way for a deny to become an allow. Stored JDM bytes
 * are never touched (no migration, hashes of the defaults stay equal); instead a DERIVED document is compiled:
 *
 *   `passThrough: false` on the table node: a no-match answers `{}`, never the input.
 *   An output schema: `allowed` is a boolean, `code` and `message` are strings, nothing else. A verdict of any other
 *      kind (`"yes"`, `null`, the text `"true"`) throws at the output node.
 *   An input schema built from what the table READS: a typed property for every fact the cells type, no other key.
 *      A wrong-typed fact throws at the input node.
 *   `projectFacts`: only the facts the table reads reach the engine, so a key it never reads cannot touch a verdict.
 *   Our own pre-check (`GateFactError`) names the failure before the engine's schema would, and the strict result
 *      parser names the rest. Every failure is a deny with its own code, in the signed ledger row.
 *
 * Failure mode of this design, named: a table that reads a fact no producer types as the cells expect is now DENIED
 * loudly (POLICY_FACT_TYPE) where it used to be silently mis-evaluated. That is the intended direction (fail closed),
 * and the cost is an outage for that table's tools until the producer is fixed, which is why `compileGateTable`'s
 * type derivation is conservative: a cell it cannot type leaves its fact unconstrained.
 */

export type FactType = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'null';
/** dotted fact path -> the types a value may have (`null` is always allowed: a fact may be absent or null). */
export type FactTypes = Map<string, Set<FactType>>;

/** Names a table's output may carry; a context key with one of these names must never reach a table that reads it. */
export const RESERVED_FACTS: readonly string[] = ['allowed', 'code', 'message'];

/**
 * Facts `buildEvaluationContext` ALWAYS sets, with the type each has when it does. `...facts` is spread last, so a
 * producer could still override one with the wrong type or `undefined`: that is what this registry catches.
 */
export const GUARANTEED_FACT_TYPES: Readonly<Record<string, readonly FactType[]>> = {
  toolName: ['string'],
  args: ['object'],
  workspaceId: ['string'],
  userId: ['string', 'null'],
  subjectId: ['string', 'null'],
  sessionId: ['string', 'null'],
  approvalId: ['string', 'null'],
  amount: ['number'],
  hasApproval: ['boolean'],
  identityVerified: ['boolean'],
  disclosesSensitive: ['boolean'],
  hour: ['number'],
  dayOfWeek: ['number'],
};

export class GateFactError extends Error {
  constructor(readonly code: 'POLICY_FACT_RESERVED' | 'POLICY_FACT_TYPE' | 'POLICY_VERDICT_OUT_OF_SET' | 'POLICY_EVALUATION_FAILED', detail: string) {
    super(detail);
    this.name = 'GateFactError';
  }
}

const PLAIN_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const NUM = '-?\\d+(?:\\.\\d+)?';
const LIT_STRING = /^"(?:[^"\\]|\\.)*"$/;

function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && quoted) { cur += ch + (text[i + 1] ?? ''); i++; continue; }
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * The value types a condition cell proves its fact has, or null when the cell says nothing about the type (an
 * expression, a `!=`, a type test): an untyped cell leaves the fact unconstrained. Deliberately small: only forms whose
 * meaning is unambiguous are typed.
 */
export function cellTypes(cell: string): Set<FactType> | null {
  const t = cell.trim();
  if (t === '') return null;
  // a comparison against a number or a named fact: the value must be a number
  if (new RegExp(`^(?:<=|>=|<|>)\\s*(?:${NUM}|[A-Za-z_][A-Za-z0-9_]*)$`).test(t)) return new Set<FactType>(['number']);
  // a list of literals
  const parts = splitTopLevel(t).map((p) => p.trim());
  const literal = parts.map((p): FactType | null =>
    LIT_STRING.test(p) ? 'string' : p === 'true' || p === 'false' ? 'boolean' : p === 'null' ? 'null' : new RegExp(`^${NUM}$`).test(p) ? 'number' : null);
  if (literal.every((x) => x !== null)) {
    const set = new Set(literal as FactType[]);
    set.delete('null');
    return set.size ? set : null;
  }
  // `$ == null or len($) == 0`, `$ != null and len($) > 20000`: a length is of a list or a text
  const clauses = t.split(/\s+(?:and|or)\s+/);
  const isNull = (c: string) => /^\$\s*(?:==|!=)\s*null$/.test(c.trim());
  const isLen = (c: string) => new RegExp(`^len\\(\\$\\)\\s*(?:==|!=|<=|>=|<|>)\\s*${NUM}$`).test(c.trim());
  if (clauses.every((c) => isNull(c) || isLen(c)) && clauses.some(isLen)) return new Set<FactType>(['array', 'string']);
  return null;
}

/** The types each plain-path fact of a table is typed with, derived from its OWN cells (never from the table's name). */
export function factTypesOf(jdm: unknown): FactTypes {
  const types: FactTypes = new Map();
  const t = tableOf(jdm);
  if (!t) return types;
  for (const col of t.inputs) {
    const field = col.field ?? '';
    if (!PLAIN_PATH.test(field)) continue;
    const union = new Set<FactType>();
    let typable = true;
    let any = false;
    for (const r of t.rules) {
      const cell = (r[col.id] ?? '').trim();
      if (cell === '') continue;
      any = true;
      const one = cellTypes(cell);
      if (!one) { typable = false; break; }
      for (const x of one) union.add(x);
    }
    if (!any || !typable) continue;
    const merged = types.get(field) ?? new Set<FactType>();
    for (const x of union) merged.add(x);
    types.set(field, merged);
  }
  for (const set of types.values()) set.add('null');
  return types;
}

const typeOf = (value: unknown): FactType => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : (typeof value as FactType));

function valueAt(context: Record<string, unknown>, path: string): unknown {
  let cur: unknown = context;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export interface CompiledGateTable {
  content: ZenDecisionContent;
  /** Every name the table may read: a deliberate superset (see `readsOf`). */
  reads: ReadonlySet<string>;
  types: FactTypes;
  /** The id of the input and output nodes of the derived graph (the engine names the node a schema failure is at). */
  inputNodeId: string;
  outputNodeId: string;
}

const schemaTypes = (set: Iterable<FactType>) => [...set];

/** The input schema: a closed object over what the table reads; typed where the cells (or the gate) say. */
export function inputSchemaOf(reads: ReadonlySet<string>, types: FactTypes): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const name of reads) properties[name] = {};
  for (const [name, allowed] of Object.entries(GUARANTEED_FACT_TYPES)) {
    if (reads.has(name)) properties[name] = { type: schemaTypes(allowed) };
  }
  for (const [path, set] of types) {
    const [root, ...rest] = path.split('.');
    if (!root || GUARANTEED_FACT_TYPES[root] && rest.length === 0) continue;
    if (rest.length === 0) { properties[root] = { type: schemaTypes(set) }; continue; }
    // a nested path: typed property under its root; the root's own type is not constrained here (args is, by the registry)
    let node = (properties[root] ??= {});
    for (let i = 0; i < rest.length; i++) {
      const props = ((node.properties as Record<string, Record<string, unknown>> | undefined) ??= {});
      const key = rest[i]!;
      props[key] ??= {};
      node = props[key]!;
    }
    node.type = schemaTypes(set);
  }
  return { type: 'object', additionalProperties: false, properties };
}

/** The output schema: the verdict is a boolean, code and message are strings, and nothing else may be answered. */
export function outputSchemaOf(outputFields: readonly string[]): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const f of outputFields) properties[f] = f === 'allowed' ? { type: 'boolean' } : f === 'code' || f === 'message' ? { type: 'string' } : {};
  return { type: 'object', additionalProperties: false, properties };
}

interface HardenedGraph { jdm: Record<string, unknown>; inputNodeId: string; outputNodeId: string }

/** A derived copy of the stored JDM: `passThrough` off, input and output schemas. The stored document is not changed. */
export function hardenGateJdm(jdm: unknown, steps: { passThrough?: boolean; inputSchema?: boolean; outputSchema?: boolean } = {}): HardenedGraph {
  const copy = structuredClone(jdm) as { nodes: Array<{ id: string; type: string; content?: Record<string, unknown> }> };
  const reads = readsOf(jdm);
  const types = factTypesOf(jdm);
  const table = tableOf(jdm);
  const outputFields = (table?.outputs ?? []).map((o) => o.field ?? '').filter(Boolean);
  let inputNodeId = '';
  let outputNodeId = '';
  for (const node of copy.nodes) {
    if (node.type === 'decisionTableNode' && steps.passThrough !== false) node.content = { ...node.content, passThrough: false };
    if (node.type === 'inputNode') {
      inputNodeId = node.id;
      if (steps.inputSchema !== false) node.content = { ...node.content, schema: JSON.stringify(inputSchemaOf(reads, types)) };
    }
    if (node.type === 'outputNode') {
      outputNodeId = node.id;
      if (steps.outputSchema !== false) node.content = { ...node.content, schema: JSON.stringify(outputSchemaOf(outputFields)) };
    }
  }
  return { jdm: copy as unknown as Record<string, unknown>, inputNodeId, outputNodeId };
}

/**
 * Lint, then derive and compile. Throws (a deny at the caller) for a table the lint refuses or the engine will not
 * compile. `steps` exist only so a spec can prove each layer is load-bearing by removing it; production passes none.
 */
export function compileGateTable(jdm: unknown, options: { name?: string; steps?: Parameters<typeof hardenGateJdm>[1] } = {}): CompiledGateTable {
  assertGateTable(jdm, { table: options.name });
  const hardened = hardenGateJdm(jdm, options.steps);
  return {
    content: new ZenDecisionContent(hardened.jdm as object),
    reads: readsOf(jdm),
    types: factTypesOf(jdm),
    inputNodeId: hardened.inputNodeId,
    outputNodeId: hardened.outputNodeId,
  };
}

/** Only the facts a table reads reach the engine. A plain copy: a smuggled key the table never reads cannot touch a verdict. */
export function projectFacts(reads: ReadonlySet<string>, context: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(context)) if (reads.has(key)) out[key] = context[key];
  return out;
}

/** Names the first fact problem of a projected context, or returns. Our own line before the engine's schema. */
export function checkFacts(compiled: Pick<CompiledGateTable, 'reads' | 'types'>, projected: Record<string, unknown>, options: { requireGuaranteed?: boolean } = {}): void {
  for (const name of RESERVED_FACTS) {
    if (projected[name] !== undefined) throw new GateFactError('POLICY_FACT_RESERVED', `the context carries "${name}", a name only a table's own answer may have`);
  }
  for (const [name, allowed] of Object.entries(GUARANTEED_FACT_TYPES)) {
    if (!compiled.reads.has(name)) continue;
    const value = projected[name];
    if (value === undefined) {
      if (options.requireGuaranteed) throw new GateFactError('POLICY_FACT_TYPE', `fact ${name} is missing (the gate always sets it)`);
      continue;
    }
    if (!allowed.includes(typeOf(value))) throw new GateFactError('POLICY_FACT_TYPE', `fact ${name} is ${typeOf(value)}, expected ${allowed.join(' or ')}`);
  }
  for (const [path, allowed] of compiled.types) {
    if (GUARANTEED_FACT_TYPES[path]) continue;
    const value = valueAt(projected, path);
    if (value === undefined || value === null) continue;
    if (!allowed.has(typeOf(value))) throw new GateFactError('POLICY_FACT_TYPE', `fact ${path} is ${typeOf(value)}, the table's cells expect ${[...allowed].filter((x) => x !== 'null').join(' or ')}`);
  }
}

/**
 * The verdict of a table's answer. Only the booleans `true` and `false` count (the text `'true'` is refused, as is
 * every other shape), and an empty object, which is what a no-match answers, has its own code.
 */
export function parseDecisionResultStrict(raw: unknown): PolicyDecision {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { allowed: false, code: 'POLICY_MALFORMED_RESULT', message: 'Policy decision returned an unreadable result; call denied.' };
  }
  const result = raw as Record<string, unknown>;
  if (Object.keys(result).length === 0) {
    return { allowed: false, code: 'POLICY_NO_ROW_MATCHED', message: 'No rule of the policy table matched this call; call denied.' };
  }
  if (result.allowed === true) return { allowed: true };
  if (result.allowed === false) {
    const code = typeof result.code === 'string' && result.code.trim() ? result.code : 'POLICY_DENIED';
    const message = typeof result.message === 'string' && result.message.trim() ? result.message : 'This tool call was denied by workspace policy.';
    return { allowed: false, code, message };
  }
  return { allowed: false, code: 'POLICY_MALFORMED_RESULT', message: 'Policy decision did not clearly allow this call; call denied.' };
}

/** The `_id` of the table row that matched, from the engine's trace; "unknown" when it has none. */
export function matchedRowId(trace: unknown): string {
  if (!trace || typeof trace !== 'object') return 'unknown';
  for (const node of Object.values(trace as Record<string, unknown>)) {
    const rule = (node as { traceData?: { rule?: { _id?: unknown } } } | null)?.traceData?.rule;
    if (rule && typeof rule._id === 'string' && rule._id) return rule._id;
  }
  return 'unknown';
}

export interface StrictAnswer { decision: PolicyDecision; row: string }

/**
 * One strict evaluation: project, pre-check, run, parse. Throws `GateFactError` for a fact problem or an engine failure
 * named by the node it happened at; the caller turns each into a deny with that code.
 */
export async function evaluateGateTable(zen: ZenEngine, compiled: CompiledGateTable, context: Record<string, unknown>, options: { requireGuaranteed?: boolean } = {}): Promise<StrictAnswer> {
  const projected = projectFacts(compiled.reads, context);
  checkFacts(compiled, projected, options);
  let response: { result: unknown; trace?: unknown };
  try {
    response = await zen.createDecision(compiled.content).evaluate(projected, { trace: true });
  } catch (e) {
    let nodeId: unknown;
    try { nodeId = (JSON.parse(String((e as { message?: unknown })?.message)) as { nodeId?: unknown }).nodeId; } catch { /* not a node error */ }
    if (nodeId !== undefined && nodeId === compiled.inputNodeId) throw new GateFactError('POLICY_FACT_TYPE', 'the engine refused a fact at the input node');
    if (nodeId !== undefined && nodeId === compiled.outputNodeId) throw new GateFactError('POLICY_VERDICT_OUT_OF_SET', 'the engine refused the answer at the output node');
    throw new GateFactError('POLICY_EVALUATION_FAILED', 'the engine failed to evaluate the table');
  }
  return { decision: parseDecisionResultStrict(response.result), row: matchedRowId(response.trace) };
}
