import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  MAX_TRIGGER_PAYLOAD_BYTES,
  isValidRecipePath,
  recipeDefinitionProblem,
  recipeValueAt,
  type RecipeBinding,
  type RecipeDefinition,
  type RecipeTrigger,
} from '../connectors/recipes.js';

/**
 * Steps pass data to each other (bindings, for-each, if).
 *
 * Before this, a plan step carried literal arguments only, so no step could use
 * what an earlier step read or what the trigger delivered, and nothing could
 * repeat or be skipped. This file is the whole vocabulary, kept deterministic:
 *
 * - an argument is bound by putting ONE object in place of its value:
 *   `{fromStep: 2, path: ["items","0","id"]}` (step 2's result, 1-based as the person
 *   reads it), `{trigger: true, path: [...]}` (the trigger's data) or
 *   `{item: true, path: [...]}` (the current item of this step's for-each);
 * - `forEach` repeats the step for each item of a list at a path, with a cap the plan declares, at most 20;
 * - `if` is a predicate over the same sources. No model is asked at run time.
 *
 * Bindings reuse the recipe engine's `slot` (trigger) and `step` (earlier result)
 * bindings and its path walk; this file only translates and checks them. A step's
 * result is usable by a later step only when it is a READ: a write's result is not
 * kept anywhere a resumed run could read it back from.
 *
 * Every decision names a rule: `flow:bind@v1`, `flow:for-each@v1`, `flow:if@v1`.
 */

export const FLOW_RULES = Object.freeze({
  bind: 'flow:bind@v1',
  forEach: 'flow:for-each@v1',
  if: 'flow:if@v1',
  /** A recipient or an amount is bound only from data a READ step got from the app, never from the trigger's. */
  provenance: 'flow:bind-provenance@v1',
});

export const FLOW_LIMITS = Object.freeze({
  /**
   * The hard ceiling on items one for-each runs in one run; a plan may declare less, never more. A longer list runs
   * its first `max` items and the run records that the cap was reached (`capReached`), never a silent cut.
   */
  forEachMax: 20,
  /** Characters of the canonical JSON of one kept step result (the run holds it in memory and hashes it). */
  outputChars: 1_000_000,
  /** Characters of a trigger sample (an example of the trigger's data, used by the test only). */
  sampleChars: 4096,
  /** Values one `one_of` can list. */
  oneOf: 20,
  /** Characters of a string value in a predicate. */
  valueChars: 200,
  /** Bound arguments on one step (the recipe engine's own limit). */
  bindingsPerStep: 32,
});

export const FLOW_OPS = ['exists', 'equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'contains', 'one_of'] as const;
export type FlowOp = (typeof FLOW_OPS)[number];

export type FlowSource =
  | { fromStep: number; path: string[] }
  | { trigger: true; path: string[] }
  | { item: true; path: string[] };

export type FlowScalar = string | number | boolean;

export interface FlowForEach {
  /** Exactly one of `fromStep` (1-based) or `trigger`. */
  fromStep?: number;
  trigger?: true;
  path: string[];
  max: number;
}

export interface FlowPredicate {
  /** Exactly one of `fromStep` (1-based), `trigger` or `item` (inside a for-each). */
  fromStep?: number;
  trigger?: true;
  item?: true;
  path: string[];
  op: FlowOp;
  value?: FlowScalar | FlowScalar[];
}

/** What a stored step adds to carry data between steps. */
export interface FlowStepFields {
  /** Bound arguments, keyed by argument name; disjoint from the step's literal `args`. */
  bindings?: Record<string, FlowSource>;
  forEach?: FlowForEach;
  if?: FlowPredicate;
}

const pathSchema = z.array(z.string().min(1).max(100)).min(1).max(8);

export const flowForEachSchema = z.object({
  fromStep: z.number().int().min(1).max(20).optional()
    .describe('The number of an earlier READ step (as in "step 1") whose result holds the list. Give this or trigger.'),
  trigger: z.literal(true).optional().describe('Set to true when the list is in the trigger\'s data. Give this or fromStep.'),
  path: pathSchema.describe('Where the list is, as segments: ["items"] or ["data","leads"]. An array position is a string such as "0".'),
  max: z.number().int().min(1).max(FLOW_LIMITS.forEachMax)
    .describe(`The most items this step will run for in one run (at most ${FLOW_LIMITS.forEachMax}). A longer list runs its first max items and the run reports the rest as not run.`),
});

const scalarSchema = z.union([z.string().max(FLOW_LIMITS.valueChars), z.number(), z.boolean()]);

export const flowIfSchema = z.object({
  fromStep: z.number().int().min(1).max(20).optional().describe('The number of an earlier READ step whose result is tested.'),
  trigger: z.literal(true).optional().describe('Set to true to test the trigger\'s data.'),
  item: z.literal(true).optional().describe('Set to true, in a step with forEach, to test the current item (the step then runs only for items that pass).'),
  path: pathSchema.describe('Which value is tested, as segments.'),
  op: z.enum(FLOW_OPS).describe('exists, equals, not_equals, gt, gte, lt, lte (numbers), contains (text or list), one_of (value is a list).'),
  value: z.union([scalarSchema, z.array(scalarSchema).max(FLOW_LIMITS.oneOf)]).optional()
    .describe('What it is compared with. Not used by exists.'),
});

export type FlowForEachInput = z.infer<typeof flowForEachSchema>;
export type FlowIfInput = z.infer<typeof flowIfSchema>;

// ── Arguments ───────────────────────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const SOURCE_KEYS: readonly string[] = ['fromStep', 'trigger', 'item'];

/** Whether `value` is shaped like a binding: only `path` plus at least one source key. */
function bindingShaped(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.includes('path') && keys.some((k) => SOURCE_KEYS.includes(k)) && keys.every((k) => k === 'path' || SOURCE_KEYS.includes(k));
}

function sourceOfShape(value: Record<string, unknown>): FlowSource | string {
  const present = SOURCE_KEYS.filter((k) => value[k] !== undefined);
  if (present.length !== 1) return 'a binding names exactly one of fromStep, trigger or item';
  if (!Array.isArray(value.path) || !isValidRecipePath(value.path)) return 'its path must be 1 to 8 text segments';
  const path = [...(value.path as string[])];
  if (present[0] === 'fromStep') {
    return Number.isInteger(value.fromStep) && (value.fromStep as number) >= 1 ? { fromStep: value.fromStep as number, path } : 'fromStep is a step number, 1 or more';
  }
  if (present[0] === 'trigger') return value.trigger === true ? { trigger: true, path } : 'trigger must be true';
  return value.item === true ? { item: true, path } : 'item must be true';
}

function nestedBinding(value: unknown, depth: number): boolean {
  if (depth > 6) return false;
  if (bindingShaped(value)) return true;
  if (Array.isArray(value)) return value.some((v) => nestedBinding(v, depth + 1));
  if (isRecord(value)) return Object.values(value).some((v) => nestedBinding(v, depth + 1));
  return false;
}

export interface SplitArgs {
  literals: Record<string, unknown>;
  bindings: Record<string, FlowSource>;
  problems: string[];
}

/**
 * A step's planned arguments, split into the literal ones and the bound ones. A
 * binding must be the WHOLE value of an argument: one nested inside a value is
 * refused rather than sent to a tool as if it were data.
 */
export function splitFlowArgs(args: Record<string, unknown> | undefined): SplitArgs {
  const out: SplitArgs = { literals: {}, bindings: {}, problems: [] };
  for (const [key, value] of Object.entries(args ?? {})) {
    if (bindingShaped(value)) {
      const source = sourceOfShape(value);
      if (typeof source === 'string') out.problems.push(`argument "${key}": ${source}`);
      else out.bindings[key] = source;
      continue;
    }
    if (nestedBinding(value, 0)) {
      out.problems.push(`argument "${key}": a binding must be the whole value of an argument, not part of one`);
      continue;
    }
    out.literals[key] = value;
  }
  return out;
}

/** The source of a for-each or an if, from its stored fields. Null when it does not name exactly one. */
export function flowSourceOf(o: { fromStep?: number; trigger?: true; item?: true; path: string[] }): FlowSource | null {
  const named = [o.fromStep !== undefined, o.trigger === true, o.item === true].filter(Boolean).length;
  if (named !== 1) return null;
  if (o.fromStep !== undefined) return { fromStep: o.fromStep, path: o.path };
  if (o.trigger === true) return { trigger: true, path: o.path };
  return { item: true, path: o.path };
}

/** Whether a step carries anything from this file. */
export function hasFlow(step: FlowStepFields): boolean {
  return step.bindings !== undefined && Object.keys(step.bindings).length > 0 || step.forEach !== undefined || step.if !== undefined;
}

/** The recipe-engine bindings of a step: every literal a `const`, `{trigger}` a `slot`, `{fromStep}` a `step`. `{item}` only when its value is given. */
export function flowRecipeBindings(
  step: { args: Record<string, unknown> } & FlowStepFields,
  itemValues?: Readonly<Record<string, unknown>>,
): Record<string, RecipeBinding> {
  const out: Record<string, RecipeBinding> = {};
  for (const [key, value] of Object.entries(step.args ?? {})) out[key] = { kind: 'const', value };
  for (const [key, source] of Object.entries(step.bindings ?? {})) {
    if ('fromStep' in source) out[key] = { kind: 'step', step: source.fromStep - 1, path: source.path };
    else if ('trigger' in source) out[key] = { kind: 'slot', path: source.path };
    else if (itemValues && Object.prototype.hasOwnProperty.call(itemValues, key)) out[key] = { kind: 'const', value: itemValues[key] };
  }
  return out;
}

/** A recipe definition for the steps: `item` bindings are left out (they are filled per item). */
export function flowDefinition(id: string, revision: string, steps: readonly ({ tool: string; args: Record<string, unknown> } & FlowStepFields)[]): RecipeDefinition {
  return { id, revision, steps: steps.map((s) => ({ tool: s.tool, bindings: flowRecipeBindings(s) })) };
}

// ── Plan-time checks ────────────────────────────────────────────────────────

/** The roles (R1 `argRoles`) that name who a write reaches or how much money it moves. */
const PROVENANCE_ROLES: ReadonlySet<string> = new Set(['recipient', 'amount']);

/**
 * `flow:bind-provenance@v1`: a bound argument that is (or holds) a recipient or an amount, by the tool's own contract
 * roles, may come only from an earlier READ step's result or the current item of a list such a step (or the plan)
 * gave: data the app returned when asked. The trigger's data is what an outside sender delivered, unchecked, so a
 * recipient or an amount bound to it is refused; the plan reads the record first and binds from that read. A literal
 * value is the person's own and is not judged here. Roles key on argument paths (`to`, `to[]`, `payee.email`); the
 * argument's whole value is bound, so any role under it counts.
 */
export function flowProvenanceIssues(
  label: string,
  step: Pick<FlowStepFields, 'bindings' | 'forEach'>,
  argRoles: Readonly<Record<string, string>> | undefined,
): string[] {
  if (!argRoles) return [];
  const issues: string[] = [];
  const listFromTrigger = step.forEach?.trigger === true;
  for (const [key, source] of Object.entries(step.bindings ?? {})) {
    const roles = Object.entries(argRoles)
      .filter(([path, role]) => PROVENANCE_ROLES.has(role) && (path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[]`)))
      .map(([, role]) => role);
    if (roles.length === 0) continue;
    const fromTrigger = 'trigger' in source || ('item' in source && listFromTrigger);
    if (fromTrigger) {
      issues.push(`${label}: argument "${key}" is a ${roles[0]}, and it may not come from the trigger's data; `
        + `read the record with a step first and take it from that step (${FLOW_RULES.provenance})`);
    }
  }
  return issues;
}

export interface FlowCheckStep extends FlowStepFields {
  tool: string;
  args: Record<string, unknown>;
  effect: 'read' | 'write';
}

export interface FlowCheckTrigger {
  /** The trigger's kind; null when the caller does not know it (a run checking stored steps): trigger sources are then not judged. */
  kind: string | null;
  sample?: Record<string, unknown> | null;
}

function checkSource(
  label: string,
  where: string,
  source: FlowSource,
  index: number,
  steps: readonly FlowCheckStep[],
  trigger: FlowCheckTrigger,
  hasForEach: boolean,
  allowItem: boolean,
  issues: string[],
): void {
  if (!isValidRecipePath(source.path)) {
    issues.push(`${label}: ${where}: its path must be 1 to 8 text segments`);
    return;
  }
  if ('fromStep' in source) {
    const n = source.fromStep;
    if (!Number.isInteger(n) || n < 1 || n > index) {
      issues.push(`${label}: ${where}: fromStep ${String(n)} is not an earlier step (a step can only use steps 1 to ${index})`);
      return;
    }
    if (steps[n - 1]!.effect !== 'read') {
      issues.push(`${label}: ${where}: step ${n} changes things, and a result of a step that changes things is not kept for later steps; use a step that reads`);
    }
    return;
  }
  if ('trigger' in source) {
    if (trigger.kind === null) return;
    if (trigger.kind !== 'event' && trigger.kind !== 'condition') {
      issues.push(`${label}: ${where}: a ${trigger.kind} trigger carries no data to read`);
      return;
    }
    if (!trigger.sample) {
      issues.push(`${label}: ${where}: set trigger.sample to an example of the trigger's data, so the test can try the step`);
      return;
    }
    if (recipeValueAt(trigger.sample, source.path) === undefined) {
      issues.push(`${label}: ${where}: the example in trigger.sample has no value at ${source.path.join('.')}`);
    }
    return;
  }
  if (!allowItem || !hasForEach) issues.push(`${label}: ${where}: item is only for a step that has forEach`);
}

/**
 * Why these steps' flow fields cannot be saved, as sentences (none: they can). Each
 * step may use only earlier READ steps, the trigger's data (with a sample for the test)
 * and, in a step with forEach, the current item.
 */
export function flowIssues(steps: readonly FlowCheckStep[], trigger: FlowCheckTrigger): string[] {
  const issues: string[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    const label = `step ${index + 1}`;
    const bound = Object.entries(step.bindings ?? {});
    if (bound.length > FLOW_LIMITS.bindingsPerStep) issues.push(`${label}: at most ${FLOW_LIMITS.bindingsPerStep} bound arguments`);
    for (const [key, source] of bound) {
      checkSource(label, `argument "${key}"`, source, index, steps, trigger, step.forEach !== undefined, true, issues);
    }
    if (step.forEach) {
      const source = flowSourceOf(step.forEach);
      if (!source || 'item' in source) issues.push(`${label}: forEach names exactly one of fromStep or trigger`);
      else checkSource(label, 'forEach', source, index, steps, trigger, false, false, issues);
      if (!Number.isInteger(step.forEach.max) || step.forEach.max < 1 || step.forEach.max > FLOW_LIMITS.forEachMax) {
        issues.push(`${label}: forEach.max is 1 to ${FLOW_LIMITS.forEachMax}`);
      }
    }
    if (step.if) {
      const source = flowSourceOf(step.if);
      if (!source) issues.push(`${label}: if names exactly one of fromStep, trigger or item`);
      else checkSource(label, 'if', source, index, steps, trigger, step.forEach !== undefined, true, issues);
      const { op, value } = step.if;
      if (!FLOW_OPS.includes(op)) issues.push(`${label}: if.op is one of ${FLOW_OPS.join(', ')}`);
      else if (op === 'exists') {
        if (value !== undefined) issues.push(`${label}: if with exists takes no value`);
      } else if (op === 'one_of') {
        if (!Array.isArray(value) || value.length === 0) issues.push(`${label}: if with one_of needs a list of values`);
      } else if (value === undefined || Array.isArray(value)) {
        issues.push(`${label}: if with ${op} needs one value`);
      } else if ((op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') && typeof value !== 'number') {
        issues.push(`${label}: if with ${op} compares numbers`);
      }
    }
  }
  if (issues.length === 0 && steps.some(hasFlow)) {
    // The recipe engine's own rules for the names and paths it will be asked to bind.
    const problem = recipeDefinitionProblem(flowDefinition('plan', 'plan', steps));
    if (problem) issues.push(problem);
  }
  return issues;
}

/**
 * The data a run's `{trigger}` bindings read, in the shape the recipe engine's `slot` binding takes. This is NOT a
 * structured trigger entry point (`recipeTrigger`, which a replay's door uses): it only carries the payload of a run
 * that already exists, so a bound argument can be read from it. A payload that is not a plain object, or is over the
 * engine's size limit, is refused.
 */
export function flowTrigger(eventId: string, payload: unknown): RecipeTrigger {
  if (!isRecord(payload)) throw new RangeError('the trigger data is not an object');
  if (stable(payload).length > MAX_TRIGGER_PAYLOAD_BYTES) throw new RangeError('the trigger data is too large');
  return { connector: 'automation', eventType: 'run', eventId, payload };
}

// ── Run-time evaluation ─────────────────────────────────────────────────────

const MAX_TEXT_ANSWER = 100_000;

function jsonObjectOf(text: unknown): object | undefined {
  if (typeof text !== 'string' || text.length > MAX_TEXT_ANSWER) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A tool's answer as later steps read it. A connector tool answers `{source, text, structured?}` (or, from a raw
 * MCP server, `{content: [{type: 'text', text}]}`): the structured part is the answer when there is one, else the
 * text when it is JSON. Any other answer is read as it is. The test of a plan runs the real tool, so a path that does
 * not exist in the real answer fails there, not in a customer's run.
 */
export function flowOutputOf(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if (value.structured !== null && typeof value.structured === 'object') return value.structured;
  const fromText = jsonObjectOf(value.text);
  if (fromText !== undefined && typeof value.source === 'string') return fromText;
  if (Array.isArray(value.content) && value.content.length === 1) {
    const part: unknown = value.content[0];
    if (isRecord(part) && part.type === 'text') {
      const parsed = jsonObjectOf(part.text);
      if (parsed !== undefined) return parsed;
    }
  }
  return value;
}

function stable(value: unknown, depth = 0): string {
  if (depth > 64) throw new RangeError('nested too deep');
  if (Array.isArray(value)) return `[${value.map((v) => stable(v, depth + 1)).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable(value[k], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** sha256 of a result's canonical JSON, or null when it is too large (or too deep) to keep. */
export function flowSum(value: unknown): string | null {
  try {
    const text = stable(value);
    return text.length > FLOW_LIMITS.outputChars ? null : createHash('sha256').update(text).digest('hex');
  } catch {
    return null;
  }
}

/** String-tagged (not a boolean flag) so the backend's looser typecheck narrows it. */
export type FlowDecision = { kind: 'decided'; value: boolean } | { kind: 'error'; detail: string };

/**
 * `flow:if@v1`: the predicate over a value the caller read. Deterministic, no model. A test that
 * cannot be made (no value, or the wrong kind of value for the operator) is an error, never a quiet
 * false, so a mistyped path stops the run instead of silently skipping a step.
 */
export function evaluateFlowPredicate(predicate: FlowPredicate, read: (source: FlowSource) => unknown): FlowDecision {
  const source = flowSourceOf(predicate);
  if (!source) return { kind: 'error', detail: 'its test names no single source' };
  const actual = read(source);
  const at = predicate.path.join('.');
  if (predicate.op === 'exists') return { kind: 'decided', value: actual !== undefined && actual !== null };
  if (actual === undefined) return { kind: 'error', detail: `there is no value at ${at}` };
  const wanted = predicate.value;
  switch (predicate.op) {
    case 'equals':
    case 'not_equals': {
      if (wanted === undefined || Array.isArray(wanted) || (actual !== null && typeof actual === 'object')) {
        return { kind: 'error', detail: `the value at ${at} is not a single value to compare` };
      }
      return { kind: 'decided', value: (actual === wanted) === (predicate.op === 'equals') };
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof actual !== 'number' || !Number.isFinite(actual) || typeof wanted !== 'number') {
        return { kind: 'error', detail: `the value at ${at} is not a number` };
      }
      const hit = predicate.op === 'gt' ? actual > wanted : predicate.op === 'gte' ? actual >= wanted : predicate.op === 'lt' ? actual < wanted : actual <= wanted;
      return { kind: 'decided', value: hit };
    }
    case 'contains': {
      if (typeof wanted === 'string' && typeof actual === 'string') return { kind: 'decided', value: actual.includes(wanted) };
      if (Array.isArray(actual) && wanted !== undefined && !Array.isArray(wanted)) return { kind: 'decided', value: actual.some((v) => v === wanted) };
      return { kind: 'error', detail: `the value at ${at} is not text or a list that can contain that` };
    }
    case 'one_of': {
      if (!Array.isArray(wanted) || (actual !== null && typeof actual === 'object')) return { kind: 'error', detail: `the value at ${at} is not a single value to look up` };
      return { kind: 'decided', value: (wanted as unknown[]).some((v) => v === actual) };
    }
    default:
      return { kind: 'error', detail: 'its operator is unknown' };
  }
}

const sourceText = (source: FlowSource): string => {
  const at = source.path.join('.');
  if ('fromStep' in source) return `step ${source.fromStep}'s result at ${at}`;
  if ('trigger' in source) return `the trigger's data at ${at}`;
  return `the current item at ${at}`;
};

/** The step's flow in plain words, for the person reviewing the plan. */
export function describeFlow(step: FlowStepFields): string[] {
  const lines: string[] = [];
  if (step.forEach) {
    const source = flowSourceOf(step.forEach);
    if (source) lines.push(`Repeats for each item in ${sourceText(source)}, at most ${step.forEach.max}.`);
  }
  if (step.if) {
    const source = flowSourceOf(step.if);
    if (source) {
      const value = step.if.value === undefined ? '' : ` ${JSON.stringify(step.if.value)}`;
      lines.push(`Runs only if ${sourceText(source)} ${step.if.op.replace('_', ' ')}${value}.`);
    }
  }
  for (const [key, source] of Object.entries(step.bindings ?? {})) lines.push(`"${key}" comes from ${sourceText(source)}.`);
  return lines;
}
