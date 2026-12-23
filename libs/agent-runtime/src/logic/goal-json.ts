/**
 * Goals as a JSON clause list (symbolic-tools plan item 5; the Outlines / Guidance idea, without their libraries).
 *
 * Where a provider can force its answer to match a JSON schema, the model fills in clauses and CODE prints the
 * Datalog text, so a broken bracket, a missing full stop or an unquoted path cannot happen. This fixes FORM only: a
 * well-formed goal can still mean the wrong thing, which the frozen scorer judges as before.
 *
 * Four parts, none of which calls a model:
 *   GOAL_JSON_RESPONSE_FORMAT   what to send as the provider's response_format (JSON Schema, strict-mode friendly)
 *   validateGoalJson            a strict check of whatever came back (a provider's schema mode is never trusted alone)
 *   renderGoalJson              the checked clauses printed as Datalog text that datalog.ts parses
 *   goalJsonOf                  the other direction (Datalog text to JSON), used by the round-trip tests
 *   goalClausesArg / goalProgramFromArgs   the live goal tools (backend goal_set, CLI goal.set) take `clauses` as an
 *                               alternative to `program`: tool arguments are already JSON the provider constrains
 *
 * ACP agents (Claude Code, Codex over ACP) return free text and have no response_format, so they cannot use this.
 */
import { z } from 'zod';
import { formatClause, parseProgram, DATALOG_LIMITS, type Atom, type Clause, type Literal, type Term } from './datalog.js';

export type JsonTerm = { var: string } | { str: string } | { num: number };
export interface JsonAtom { pred: string; args: JsonTerm[] }
export type JsonLiteral = { atom: JsonAtom; negated: boolean } | { cmp: { op: '=' | '!=' | '<' | '<=' | '>' | '>='; left: JsonTerm; right: JsonTerm } };
export interface JsonClause { head: JsonAtom; body: JsonLiteral[] }
/** `abstain` is a sentence when the request cannot be turned into a goal; then `clauses` is empty. */
export interface GoalJson { abstain: string | null; clauses: JsonClause[] }

const OPS = ['=', '!=', '<', '<=', '>', '>='] as const;

const term = {
  anyOf: [
    { type: 'object', properties: { var: { type: 'string' } }, required: ['var'], additionalProperties: false },
    { type: 'object', properties: { str: { type: 'string' } }, required: ['str'], additionalProperties: false },
    { type: 'object', properties: { num: { type: 'number' } }, required: ['num'], additionalProperties: false },
  ],
};
const atom = {
  type: 'object',
  properties: { pred: { type: 'string' }, args: { type: 'array', items: term } },
  required: ['pred', 'args'],
  additionalProperties: false,
};
/** The JSON Schema a provider is asked to enforce. No recursion, no $ref: the smallest dialect constrained decoders accept. */
export const GOAL_JSON_SCHEMA = {
  type: 'object',
  properties: {
    abstain: { type: ['string', 'null'] },
    clauses: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          head: atom,
          body: {
            type: 'array',
            items: {
              anyOf: [
                { type: 'object', properties: { atom, negated: { type: 'boolean' } }, required: ['atom', 'negated'], additionalProperties: false },
                {
                  type: 'object',
                  properties: { cmp: { type: 'object', properties: { op: { type: 'string', enum: [...OPS] }, left: term, right: term }, required: ['op', 'left', 'right'], additionalProperties: false } },
                  required: ['cmp'],
                  additionalProperties: false,
                },
              ],
            },
          },
        },
        required: ['head', 'body'],
        additionalProperties: false,
      },
    },
  },
  required: ['abstain', 'clauses'],
  additionalProperties: false,
} as const;

/** The `response_format` value for an OpenAI-compatible chat call (Sarvam documents this exact shape). */
export const GOAL_JSON_RESPONSE_FORMAT = { type: 'json_schema', json_schema: { name: 'datalog_goal', strict: true, schema: GOAL_JSON_SCHEMA } } as const;

export class GoalJsonError extends Error {
  constructor(readonly path: string, message: string) { super(`${path}: ${message}`); this.name = 'GoalJsonError'; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function exactKeys(o: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new GoalJsonError(path, `unknown field "${k}"`);
  for (const k of keys) if (!(k in o)) throw new GoalJsonError(path, `missing field "${k}"`);
}
const VAR = /^[A-Z_][A-Za-z0-9_]*$/;
const PRED = /^[a-z][A-Za-z0-9_]*$/;
// A control character other than newline/tab cannot be written back in a string the Datalog reader understands.
// eslint-disable-next-line no-control-regex
const BAD_STRING = /[\u0000-\u0008\u000b-\u001f\u007f]/;

function checkTerm(t: unknown, path: string): JsonTerm {
  if (!isObj(t)) throw new GoalJsonError(path, 'a term must be an object');
  const keys = Object.keys(t);
  if (keys.length !== 1) throw new GoalJsonError(path, 'a term has exactly one of var, str, num');
  const k = keys[0]!;
  const v = t[k];
  if (k === 'var') {
    if (typeof v !== 'string' || !VAR.test(v)) throw new GoalJsonError(path, `a variable starts with a capital letter or _ (got ${JSON.stringify(v)})`);
    return { var: v };
  }
  if (k === 'str') {
    if (typeof v !== 'string') throw new GoalJsonError(path, 'str must be a string');
    if (BAD_STRING.test(v)) throw new GoalJsonError(path, 'a string holds a control character');
    return { str: v };
  }
  if (k === 'num') {
    if (typeof v !== 'number' || !Number.isFinite(v) || !/^-?\d+(\.\d+)?$/.test(String(v))) throw new GoalJsonError(path, `num must be a plain decimal number (got ${String(v)})`);
    return { num: v };
  }
  throw new GoalJsonError(path, `unknown term kind "${k}"`);
}
function checkAtom(a: unknown, path: string): JsonAtom {
  if (!isObj(a)) throw new GoalJsonError(path, 'an atom must be an object');
  exactKeys(a, ['pred', 'args'], path);
  if (typeof a.pred !== 'string' || !PRED.test(a.pred)) throw new GoalJsonError(`${path}.pred`, `a predicate starts with a lowercase letter (got ${JSON.stringify(a.pred)})`);
  if (a.pred === 'not') throw new GoalJsonError(`${path}.pred`, '"not" is not a predicate name');
  if (!Array.isArray(a.args)) throw new GoalJsonError(`${path}.args`, 'args must be a list');
  return { pred: a.pred, args: a.args.map((t, i) => checkTerm(t, `${path}.args[${i}]`)) };
}
function checkLiteral(l: unknown, path: string): JsonLiteral {
  if (!isObj(l)) throw new GoalJsonError(path, 'a body item must be an object');
  if ('cmp' in l) {
    exactKeys(l, ['cmp'], path);
    const c = l.cmp;
    if (!isObj(c)) throw new GoalJsonError(`${path}.cmp`, 'cmp must be an object');
    exactKeys(c, ['op', 'left', 'right'], `${path}.cmp`);
    if (typeof c.op !== 'string' || !(OPS as readonly string[]).includes(c.op)) throw new GoalJsonError(`${path}.cmp.op`, `op is one of ${OPS.join(' ')}`);
    return { cmp: { op: c.op as typeof OPS[number], left: checkTerm(c.left, `${path}.cmp.left`), right: checkTerm(c.right, `${path}.cmp.right`) } };
  }
  exactKeys(l, ['atom', 'negated'], path);
  if (typeof l.negated !== 'boolean') throw new GoalJsonError(`${path}.negated`, 'negated must be true or false');
  return { atom: checkAtom(l.atom, `${path}.atom`), negated: l.negated };
}

/** Strict check of a parsed JSON answer; throws GoalJsonError naming the path of the first problem. */
export function validateGoalJson(value: unknown): GoalJson {
  if (!isObj(value)) throw new GoalJsonError('$', 'the answer must be a JSON object');
  exactKeys(value, ['abstain', 'clauses'], '$');
  if (value.abstain !== null && typeof value.abstain !== 'string') throw new GoalJsonError('$.abstain', 'abstain is a sentence or null');
  if (!Array.isArray(value.clauses)) throw new GoalJsonError('$.clauses', 'clauses must be a list');
  if (value.clauses.length > DATALOG_LIMITS.clauses) throw new GoalJsonError('$.clauses', `more than ${DATALOG_LIMITS.clauses} clauses`);
  const clauses = value.clauses.map((c, i): JsonClause => {
    const path = `$.clauses[${i}]`;
    if (!isObj(c)) throw new GoalJsonError(path, 'a clause must be an object');
    exactKeys(c, ['head', 'body'], path);
    if (!Array.isArray(c.body)) throw new GoalJsonError(`${path}.body`, 'body must be a list');
    return { head: checkAtom(c.head, `${path}.head`), body: c.body.map((l, j) => checkLiteral(l, `${path}.body[${j}]`)) };
  });
  if (typeof value.abstain === 'string') {
    if (clauses.length) throw new GoalJsonError('$', 'an abstain answer has no clauses');
    if (!value.abstain.trim()) throw new GoalJsonError('$.abstain', 'abstain needs a reason');
  } else if (!clauses.length) throw new GoalJsonError('$.clauses', 'a goal needs at least one clause (or abstain with a reason)');
  return { abstain: value.abstain as string | null, clauses };
}

const toTerm = (t: JsonTerm): Term => ('var' in t ? { kind: 'var', name: t.var } : { kind: 'const', value: 'str' in t ? t.str : t.num });
const toAtom = (a: JsonAtom): Atom => ({ pred: a.pred, args: a.args.map(toTerm) });
const toLiteral = (l: JsonLiteral): Literal => ('cmp' in l ? { kind: 'cmp', op: l.cmp.op, left: toTerm(l.cmp.left), right: toTerm(l.cmp.right) } : { kind: 'atom', atom: toAtom(l.atom), negated: l.negated });

/** Datalog text for a checked answer: one clause per line. An abstain answer renders as the runner's `ABSTAIN: reason` line. */
export function renderGoalJson(value: unknown): string {
  const g = validateGoalJson(value);
  if (g.abstain !== null) return `ABSTAIN: ${g.abstain.replace(/\s+/g, ' ').trim()}`;
  return g.clauses.map((c) => formatClause({ head: toAtom(c.head), body: c.body.map(toLiteral), line: 0 } as Clause)).join('\n');
}

/** Datalog text to the JSON form (what a schema-constrained model would have written). */
export function goalJsonOf(datalog: string): GoalJson {
  const jt = (t: Term): JsonTerm => (t.kind === 'var' ? { var: /^_\d+$/.test(t.name) ? '_' : t.name } : typeof t.value === 'number' ? { num: t.value } : { str: t.value });
  const ja = (a: Atom): JsonAtom => ({ pred: a.pred, args: a.args.map(jt) });
  return {
    abstain: null,
    clauses: parseProgram(datalog).clauses.map((c) => ({
      head: ja(c.head),
      body: c.body.map((l): JsonLiteral => (l.kind === 'cmp' ? { cmp: { op: l.op, left: jt(l.left), right: jt(l.right) } } : { atom: ja(l.atom), negated: l.negated })),
    })),
  };
}

// ─── the live goal tools' `clauses` argument ────────────────────────────────

const zTerm = z.union([z.object({ var: z.string() }).strict(), z.object({ str: z.string() }).strict(), z.object({ num: z.number() }).strict()]);
const zAtom = z.object({ pred: z.string(), args: z.array(zTerm) }).strict();
const zLiteral = z.union([
  z.object({ atom: zAtom, negated: z.boolean() }).strict(),
  z.object({ cmp: z.object({ op: z.enum(['=', '!=', '<', '<=', '>', '>=']), left: zTerm, right: zTerm }).strict() }).strict(),
]);
/** The `clauses` argument of goal_set / goal.set: the shape the provider sees. validateGoalJson still checks it strictly. */
export const goalClausesArg = z.array(z.object({ head: zAtom, body: z.array(zLiteral) }).strict()).min(1).max(DATALOG_LIMITS.clauses);

export const GOAL_CLAUSES_NOTE = 'Instead of `program` you may give `clauses`, the same goal as a JSON list (code prints the Datalog, '
  + 'so a syntax slip cannot happen): each clause {"head": {"pred", "args"}, "body": [...]}; a term is {"var": "X"}, {"str": "text"} '
  + 'or {"num": 3}; a body item is {"atom": {...}, "negated": false} or {"cmp": {"op": "=", "left": term, "right": term}}. Give one of the two.';

/** The goal text from a goal tool's arguments: `program` as written, or `clauses` printed as Datalog. Throws GoalJsonError. */
export function goalProgramFromArgs(a: { program?: string; clauses?: unknown }): string {
  const hasProgram = typeof a.program === 'string' && a.program.trim() !== '';
  if (hasProgram === (a.clauses !== undefined)) throw new GoalJsonError('$', 'give exactly one of `program` (Datalog text) or `clauses` (the JSON list)');
  if (hasProgram) return a.program!;
  const text = renderGoalJson({ abstain: null, clauses: a.clauses });
  if (text.startsWith('ABSTAIN:')) throw new GoalJsonError('$', 'a goal cannot abstain');
  return text;
}
