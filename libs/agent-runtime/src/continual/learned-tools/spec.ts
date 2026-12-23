/**
 * A learned tool, as the learner writes it.
 *
 * A learned tool is a small program: typed input and output, a declared risk class and reversibility, a contract
 * (the tools, tables and connectors it may reach), steps that each call one existing tool with arguments built from
 * the input or an earlier step, and the source runs that motivated it. The program has no other power: it can only
 * call tools, and only through the invoker it is handed (`program.ts`). That is what makes the contract check
 * symbolic: every effect a learned tool can have is a step, and every step is in the spec.
 *
 * `parseLearnedToolSpec` is strict: unknown keys, unknown types, a reference to a later step, an input no step uses or
 * a step output no one can name are all refused. It takes `unknown` because its input is a learner's stdout.
 */
import { createHash } from 'node:crypto';
import type { ReversibilityClass, RiskClass } from '../../types.js';

export type FieldType = 'string' | 'number' | 'integer' | 'boolean';
export interface ObjectSchema { type: 'object'; properties: Record<string, { type: FieldType }>; required: string[] }
export interface Ref { $ref: string }
export type ArgValue = Ref | string | number | boolean;
export interface LearnedStep { tool: string; args: Record<string, ArgValue> }

export interface LearnedToolSpec {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
  outputSchema: ObjectSchema;
  riskClass: RiskClass;
  reversibility: ReversibilityClass;
  contract: { tools: string[]; tables: string[]; connectors: string[] };
  steps: LearnedStep[];
  output: Record<string, Ref>;
  /** For a reversible write: the tool that takes it back (the gate requires one). The contract check binds it to the catalog. */
  undo?: { toolName: string };
  sourceRunIds: string[];
  motivation: 'repeated_pattern' | 'missing_capability';
}

export const RISK_ORDER: readonly RiskClass[] = Object.freeze(['read', 'reversible_write', 'committing_write', 'high_risk', 'escalate']);
export const REVERSIBILITY_ORDER: readonly ReversibilityClass[] = Object.freeze(['reversible', 'compensatable', 'terminal']);
export const LIMITS = Object.freeze({ maxSteps: 6, maxFields: 16, maxSourceRuns: 50, maxNameLength: 40, maxDescription: 400 });

const NAME = /^[a-z][a-z0-9_]{2,39}$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const TOOL = /^[a-z][a-z0-9_]{0,79}$/;
const ITEM = /^[a-z][a-z0-9_.-]{0,79}$/;
const REF = /^(input\.([a-z][a-z0-9_]{0,39})|steps\.(\d)\.(args|result)\.([a-z][a-z0-9_]{0,39}))$/;
const FIELD_TYPES: readonly string[] = ['string', 'number', 'integer', 'boolean'];

export class LearnedToolSpecError extends Error {
  readonly code = 'LEARNED_TOOL_SPEC_INVALID';
  constructor(readonly reasons: string[]) {
    super(`learned tool spec invalid: ${reasons.join('; ')}`);
    this.name = 'LearnedToolSpecError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRef = (v: unknown): v is Ref => isObject(v) && Object.keys(v).length === 1 && typeof v.$ref === 'string';

function onlyKeys(v: Record<string, unknown>, allowed: readonly string[], at: string, out: string[]): void {
  for (const k of Object.keys(v)) if (!allowed.includes(k)) out.push(`${at}: unknown key ${k}`);
}

function parseSchema(v: unknown, at: string, out: string[]): ObjectSchema {
  if (!isObject(v) || v.type !== 'object' || !isObject(v.properties) || !Array.isArray(v.required)) {
    out.push(`${at}: must be {type:'object', properties, required}`);
    return { type: 'object', properties: {}, required: [] };
  }
  onlyKeys(v, ['type', 'properties', 'required'], at, out);
  const properties: Record<string, { type: FieldType }> = {};
  const entries = Object.entries(v.properties);
  if (entries.length > LIMITS.maxFields) out.push(`${at}: over ${LIMITS.maxFields} fields`);
  for (const [k, p] of entries) {
    if (!KEY.test(k)) out.push(`${at}.${k}: bad field name`);
    if (!isObject(p) || Object.keys(p).length !== 1 || typeof p.type !== 'string' || !FIELD_TYPES.includes(p.type)) {
      out.push(`${at}.${k}: type must be one of ${FIELD_TYPES.join('|')}`);
      continue;
    }
    properties[k] = { type: p.type as FieldType };
  }
  const required = v.required.filter((r): r is string => typeof r === 'string');
  if (required.length !== v.required.length) out.push(`${at}.required: strings only`);
  for (const r of required) if (!(r in properties)) out.push(`${at}.required: ${r} is not a property`);
  return { type: 'object', properties, required };
}

function checkRef(ref: string, stepIndex: number, input: ObjectSchema, at: string, out: string[]): void {
  const m = REF.exec(ref);
  if (!m) { out.push(`${at}: bad reference ${ref}`); return; }
  if (m[2] !== undefined && !(m[2] in input.properties)) out.push(`${at}: ${ref} is not an input field`);
  if (m[3] !== undefined && Number(m[3]) >= stepIndex) out.push(`${at}: ${ref} names step ${m[3]}, not an earlier one`);
}

/** Parse a learner's output. Throws `LearnedToolSpecError` with every reason; never returns a partial spec. */
export function parseLearnedToolSpec(value: unknown): LearnedToolSpec {
  const out: string[] = [];
  if (!isObject(value)) throw new LearnedToolSpecError(['spec must be an object']);
  onlyKeys(value, ['name', 'description', 'inputSchema', 'outputSchema', 'riskClass', 'reversibility', 'contract', 'steps', 'output', 'undo', 'sourceRunIds', 'motivation'], 'spec', out);
  const name = typeof value.name === 'string' ? value.name : '';
  if (!NAME.test(name)) out.push('name: must match ^[a-z][a-z0-9_]{2,39}$');
  const description = typeof value.description === 'string' ? value.description : '';
  if (description.length < 1 || description.length > LIMITS.maxDescription) out.push('description: 1..400 chars');
  const inputSchema = parseSchema(value.inputSchema, 'inputSchema', out);
  const outputSchema = parseSchema(value.outputSchema, 'outputSchema', out);
  const riskClass = value.riskClass as RiskClass;
  if (!RISK_ORDER.includes(riskClass)) out.push('riskClass: unknown');
  const reversibility = value.reversibility as ReversibilityClass;
  if (!REVERSIBILITY_ORDER.includes(reversibility)) out.push('reversibility: unknown');

  const contract = { tools: [] as string[], tables: [] as string[], connectors: [] as string[] };
  if (!isObject(value.contract)) out.push('contract: must be an object');
  else {
    onlyKeys(value.contract, ['tools', 'tables', 'connectors'], 'contract', out);
    for (const key of ['tools', 'tables', 'connectors'] as const) {
      const list = value.contract[key];
      if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !(key === 'tools' ? TOOL : ITEM).test(x))) {
        out.push(`contract.${key}: a list of names`);
      } else contract[key] = [...new Set(list as string[])];
    }
  }

  const steps: LearnedStep[] = [];
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > LIMITS.maxSteps) {
    out.push(`steps: 1..${LIMITS.maxSteps}`);
  } else {
    for (const [i, s] of value.steps.entries()) {
      if (!isObject(s) || typeof s.tool !== 'string' || !TOOL.test(s.tool) || !isObject(s.args)) {
        out.push(`steps.${i}: must be {tool, args}`);
        continue;
      }
      onlyKeys(s, ['tool', 'args'], `steps.${i}`, out);
      const args: Record<string, ArgValue> = {};
      for (const [k, a] of Object.entries(s.args)) {
        if (!KEY.test(k)) out.push(`steps.${i}.args.${k}: bad name`);
        if (isRef(a)) { checkRef(a.$ref, i, inputSchema, `steps.${i}.args.${k}`, out); args[k] = { $ref: a.$ref }; }
        else if (typeof a === 'string' || typeof a === 'boolean' || (typeof a === 'number' && Number.isFinite(a))) args[k] = a;
        else out.push(`steps.${i}.args.${k}: a reference or a literal`);
      }
      steps.push({ tool: s.tool, args });
    }
  }

  const output: Record<string, Ref> = {};
  if (!isObject(value.output)) out.push('output: must be an object');
  else {
    for (const [k, r] of Object.entries(value.output)) {
      if (!(k in outputSchema.properties)) out.push(`output.${k}: not in outputSchema`);
      if (!isRef(r)) { out.push(`output.${k}: must be a reference`); continue; }
      checkRef(r.$ref, steps.length, inputSchema, `output.${k}`, out);
      output[k] = { $ref: r.$ref };
    }
    for (const r of outputSchema.required) if (!(r in output)) out.push(`output: required ${r} is not produced`);
  }

  let undo: { toolName: string } | undefined;
  if (value.undo !== undefined) {
    if (!isObject(value.undo) || Object.keys(value.undo).length !== 1 || typeof value.undo.toolName !== 'string' || !TOOL.test(value.undo.toolName)) {
      out.push('undo: must be {toolName}');
    } else undo = { toolName: value.undo.toolName };
  }

  const used = new Set<string>();
  for (const s of steps) for (const a of Object.values(s.args)) if (isRef(a) && a.$ref.startsWith('input.')) used.add(a.$ref.slice(6));
  for (const k of Object.keys(inputSchema.properties)) if (!used.has(k)) out.push(`inputSchema.${k}: no step uses it`);

  const sourceRunIds = Array.isArray(value.sourceRunIds) ? value.sourceRunIds.filter((r): r is string => typeof r === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(r)) : [];
  if (!Array.isArray(value.sourceRunIds) || sourceRunIds.length !== value.sourceRunIds.length || sourceRunIds.length < 1 || sourceRunIds.length > LIMITS.maxSourceRuns) {
    out.push(`sourceRunIds: 1..${LIMITS.maxSourceRuns} run ids`);
  }
  if (value.motivation !== 'repeated_pattern' && value.motivation !== 'missing_capability') out.push('motivation: repeated_pattern | missing_capability');

  if (out.length > 0) throw new LearnedToolSpecError(out);
  return {
    name, description, inputSchema, outputSchema, riskClass, reversibility, contract, steps, output, ...(undo ? { undo } : {}),
    sourceRunIds: [...new Set(sourceRunIds)], motivation: value.motivation as LearnedToolSpec['motivation'],
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  return value;
}

export function specDigest(spec: LearnedToolSpec): string {
  return createHash('sha256').update(JSON.stringify(canonical(spec))).digest('hex');
}
