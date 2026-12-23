/**
 * Running a learned tool.
 *
 * The interpreter is the only thing that executes a learned tool, and it holds the contract at run time, not only at
 * admission: before each step it refuses a tool the contract does not list, a frozen tool, and any string argument
 * naming a frozen path. The step is then sent through the invoker it was handed (in production the gateway, so every
 * step is gated, audited and approved like any other call). The interpreter has no other way to act.
 */
import { isFrozenPath, isFrozenTool } from './frozen.js';
import type { ArgValue, LearnedToolSpec, ObjectSchema, Ref } from './spec.js';

export type StepInvoker = (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export class LearnedToolContractError extends Error {
  readonly code = 'LEARNED_TOOL_OUTSIDE_CONTRACT';
  constructor(message: string) {
    super(message);
    this.name = 'LearnedToolContractError';
  }
}

export class LearnedToolIoError extends Error {
  readonly code = 'LEARNED_TOOL_IO_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'LearnedToolIoError';
  }
}

const isRef = (v: ArgValue): v is Ref => typeof v === 'object' && v !== null;

function fits(value: unknown, type: string): boolean {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

export function checkAgainst(schema: ObjectSchema, value: Record<string, unknown>, what: string): void {
  for (const r of schema.required) if (value[r] === undefined) throw new LearnedToolIoError(`${what}: ${r} is required`);
  for (const [k, v] of Object.entries(value)) {
    const field = schema.properties[k];
    if (!field) throw new LearnedToolIoError(`${what}: ${k} is not declared`);
    if (v !== undefined && !fits(v, field.type)) throw new LearnedToolIoError(`${what}: ${k} must be ${field.type}`);
  }
}

interface Trace { args: Record<string, unknown>[]; results: Record<string, unknown>[] }

function resolve(ref: string, input: Record<string, unknown>, trace: Trace): unknown {
  const parts = ref.split('.');
  if (parts[0] === 'input') return input[parts[1]!];
  const step = Number(parts[1]);
  const bag = parts[2] === 'args' ? trace.args[step] : trace.results[step];
  return bag?.[parts[3]!];
}

/** Run `spec` on `input`. Throws `LearnedToolContractError` before a step that leaves the contract; nothing is invoked then. */
export async function runProgram(spec: LearnedToolSpec, input: Record<string, unknown>, invoke: StepInvoker): Promise<Record<string, unknown>> {
  checkAgainst(spec.inputSchema, input, 'input');
  const trace: Trace = { args: [], results: [] };
  for (const [i, step] of spec.steps.entries()) {
    if (!spec.contract.tools.includes(step.tool)) {
      throw new LearnedToolContractError(`step ${i}: ${step.tool} is not in the contract of ${spec.name}`);
    }
    if (isFrozenTool(step.tool)) throw new LearnedToolContractError(`step ${i}: ${step.tool} is frozen`);
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step.args)) args[k] = isRef(v) ? resolve(v.$ref, input, trace) : v;
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' && isFrozenPath(v)) throw new LearnedToolContractError(`step ${i}: ${k} names a frozen path`);
    }
    trace.args.push(args);
    const result = await invoke(step.tool, args);
    trace.results.push(result && typeof result === 'object' ? result : {});
  }
  const output: Record<string, unknown> = {};
  for (const [k, ref] of Object.entries(spec.output)) output[k] = resolve(ref.$ref, input, trace);
  checkAgainst(spec.outputSchema, output, 'output');
  return output;
}
