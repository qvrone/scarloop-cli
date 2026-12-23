/**
 * -addendum-1 A1a: `actRecord(facts, proof)`. One pure function so S1c (the terminal chain) can reuse it. It builds
 * the `act` field of a signed audit line; A1b step 0 confirms the audit schema accepts it. Nothing here writes
 * anything.
 *
 * Bounds: at most 16 facts (17 is refused, never cut); fact names are a CLOSED list; each argument is short plain text (at most 128
 * characters, no control character); the proof is plain JSON of at most 8 KB. A typed value never rides in: the caller passes the
 * values it typed as `secrets` and any argument or proof text that contains one is refused (AI8, AI9 item 6: the line carries the
 * field's address, the value's length and a keyed hash, never the text).
 */
export const ACT_RECORD_MAX_FACTS = 16;
export const ACT_RECORD_MAX_ARG = 128;
export const ACT_RECORD_MAX_PROOF = 8 * 1024;
/** Copied from packages/scarloop-cli/runtime/act-rule-core.ts (a test pins the three against it). */
export const ACT_RECORD_RULE = Object.freeze({
  ruleId: 'act_rule' as const,
  ruleVersion: 3 as const,
  ruleSha256: '43861f9ad7f2b310819a64a5ad35e7f108d702fbd1bac3620a6d55bb2d52d609',
});

/** The rule's own facts, `kind`, and the identity and typing facts the record adds. */
export const ACT_RECORD_FACTS = Object.freeze([
  'kind', 'inside_project', 'undoable', 'contained', 'read_back', 'person_clear', 'person_kind', 'taint_clear', 'url_grounded', 'query_bounded',
  'interactive_session', 'graduated', 'standing', 'has_goal', 'goal_intact',
  'app_identity', 'press_class', 'press_row', 'press_why', 'field_address', 'value_len', 'value_hash',
] as const);

export class ActRecordError extends Error {
  readonly code: string;
  constructor(code: string, detail: string) { super(`${code}: ${detail}`); this.name = 'ActRecordError'; this.code = code; }
}

export interface RecordFactInput { fact: string; arg?: unknown }
export interface ActRecord {
  readonly ruleId: 'act_rule';
  readonly ruleVersion: number;
  readonly ruleSha256: string;
  /** Each fact as [name] or [name, argument]. */
  readonly facts: ReadonlyArray<readonly string[]>;
  readonly proof: unknown;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    for (const v of Object.values(o as object)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export function actRecord(facts: readonly RecordFactInput[], proof: unknown, o: { secrets?: readonly string[]; rule?: { ruleId: string; ruleVersion: number; ruleSha256: string } } = {}): ActRecord {
  // The rule the record names is the LOADED rule's (its exported id, version and sha-256, passed in); ACT_RECORD_RULE is only the default of
  // a caller that has none (and a test pins it against the pinned rule). A new rule version moves the record with it.
  const rule = o.rule ?? ACT_RECORD_RULE;
  if (rule.ruleId !== 'act_rule' || !Number.isInteger(rule.ruleVersion) || rule.ruleVersion < 1 || !/^[0-9a-f]{64}$/.test(rule.ruleSha256)) throw new ActRecordError('bad_rule', 'the rule is not act_rule with an integer version and a sha-256');
  if (!Array.isArray(facts)) throw new ActRecordError('bad_facts', 'facts is not a list');
  if (facts.length > ACT_RECORD_MAX_FACTS) throw new ActRecordError('too_many_facts', `${facts.length} facts; at most ${ACT_RECORD_MAX_FACTS}`);
  const secrets = (o.secrets ?? []).filter((s): s is string => typeof s === 'string' && s !== '');
  const leaks = (text: string): boolean => secrets.some((s) => text.includes(s));
  const rows: string[][] = [];
  for (const f of facts) {
    if (f === null || typeof f !== 'object' || Array.isArray(f)) throw new ActRecordError('bad_fact', 'a fact is not an object');
    const keys = Object.keys(f);
    if (keys.some((k) => k !== 'fact' && k !== 'arg')) throw new ActRecordError('bad_fact', 'a fact has a field other than fact and arg (shape)');
    if (!(ACT_RECORD_FACTS as readonly string[]).includes(f.fact)) throw new ActRecordError('fact_not_closed', `fact ${JSON.stringify(String(f.fact)).slice(0, 40)} is not on the closed list`);
    if (f.arg === undefined) { rows.push([f.fact]); continue; }
    const a = f.arg;
    if (typeof a !== 'string' || a.length > ACT_RECORD_MAX_ARG || CONTROL.test(a)) throw new ActRecordError('bad_argument', `the argument of ${f.fact} is not short plain text`);
    if (leaks(a)) throw new ActRecordError('typed_value', `the argument of ${f.fact} holds a typed value`);
    rows.push([f.fact, a]);
  }
  if (hasFunction(proof)) throw new ActRecordError('bad_proof', 'the proof holds a function');
  let text: string | undefined;
  try { text = JSON.stringify(proof === undefined ? null : proof); } catch { throw new ActRecordError('bad_proof', 'the proof is not plain data'); }
  if (typeof text !== 'string') throw new ActRecordError('bad_proof', 'the proof is not plain data');
  if (text.length > ACT_RECORD_MAX_PROOF) throw new ActRecordError('bad_proof', `the proof is larger than ${ACT_RECORD_MAX_PROOF} characters`);
  // JSON.stringify escapes a quote or backslash, so a typed value that has one would slip past a check on the text: check every string
  // leaf (object keys too) as it is, before and not instead of the text.
  if (stringLeaves(proof).some(leaks) || leaks(text)) throw new ActRecordError('typed_value', 'the proof holds a typed value');
  return deepFreeze({ ruleId: rule.ruleId as 'act_rule', ruleVersion: rule.ruleVersion, ruleSha256: rule.ruleSha256, facts: rows, proof: JSON.parse(text) as unknown });
}

/** Deepest nesting a proof may have. Deeper is refused, never skipped: a leaf below the cap would go unchecked. */
const ACT_RECORD_MAX_DEPTH = 32;

function tooDeep(): never {
  throw new ActRecordError('bad_proof', `the proof is nested deeper than ${ACT_RECORD_MAX_DEPTH} levels`);
}

/** Every string in the value, keys included, as written (not as JSON would escape it). */
function stringLeaves(v: unknown, depth = 0, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v !== null && typeof v === 'object') {
    if (depth > ACT_RECORD_MAX_DEPTH) tooDeep();
    for (const [k, x] of Object.entries(v as object)) { out.push(k); stringLeaves(x, depth + 1, out); }
  }
  return out;
}

function hasFunction(v: unknown, depth = 0): boolean {
  if (typeof v === 'function') return true;
  if (v === null || typeof v !== 'object') return false;
  if (depth > ACT_RECORD_MAX_DEPTH) tooDeep();
  return Object.values(v as object).some((x) => hasFunction(x, depth + 1));
}
