import { z } from 'zod';
import { isValidRecipePath, recipeValueAt } from '../connectors/recipes.js';
import { FLOW_LIMITS, FLOW_OPS, evaluateFlowPredicate, type FlowOp, type FlowScalar } from './flow.js';
import type { StoredStep } from './contract.js';

/**
 * A condition trigger for ANY read tool.
 *
 * A condition is a READ step run on a schedule plus a deterministic test over what it returned, both declared in the
 * plan the person approves. No model is asked when it is evaluated. The trigger fires on the edge (the test went from
 * false to true), not on every tick the test holds, and at most `maxFiresPerDay` times a day.
 *
 * Every decision names a rule, recorded in the run's payload and in the saved state:
 * - `ANY5-READ-ONLY-1`  only a tool that declares itself a read, on a connected account, can be a condition's read;
 * - `ANY5-PREDICATE-1`  the test is the flow predicate language (`flow:if@v1`) over the read's answer, plus a count
 *                       over a list; a value it cannot read is an error, never a quiet false;
 * - `ANY5-EDGE-1`       fire on false to true only; the state keeps the last answer;
 * - `ANY5-CAP-1`        at most N fires per day in the workspace's time zone; the edge a full day suppresses stays
 *                       pending and fires the next day if the test still holds.
 *
 * This file is pure: the read itself, the day and the saved state belong to the runtime that evaluates it.
 */

export const CONDITION_RULES = Object.freeze({
  read: 'ANY5-READ-ONLY-1',
  predicate: 'ANY5-PREDICATE-1',
  edge: 'ANY5-EDGE-1',
  cap: 'ANY5-CAP-1',
});

export const CONDITION_LIMITS = Object.freeze({
  maxFiresPerDay: 24,
  defaultMaxFiresPerDay: 3,
  /** Items of a counted list handed on to the run as `matches`. */
  matches: 10,
  /** Characters of the read's answer handed on whole to the run; a longer answer is left out (the run gets `value` and `matches`). */
  outputChars: 6000,
});

export const CONDITION_COUNT_OPS = ['count_gt', 'count_gte', 'count_lt', 'count_lte', 'count_equals'] as const;
export type ConditionCountOp = (typeof CONDITION_COUNT_OPS)[number];

const pathSchema = z.array(z.string().min(1).max(100)).min(1).max(8);
const scalarSchema = z.union([z.string().max(FLOW_LIMITS.valueChars), z.number(), z.boolean()]);
const valueSchema = z.union([scalarSchema, z.array(scalarSchema).max(FLOW_LIMITS.oneOf)]);

export const conditionWhenSchema = z.object({
  path: pathSchema.describe('Where in the read\'s answer the tested value is, as segments: ["open_tickets"] or ["data","items"]. An array position is a string such as "0".'),
  op: z.enum([...FLOW_OPS, ...CONDITION_COUNT_OPS]).describe(
    'The test. exists, equals, not_equals, gt, gte, lt, lte (numbers), contains (text or list), one_of: on the value at path. '
    + 'count_gt, count_gte, count_lt, count_lte, count_equals: path is a LIST and the test is on how many of its items pass `where` (all of them when there is no where).',
  ),
  value: valueSchema.optional().describe('What it is compared with (a whole number for the count_ tests). Not used by exists.'),
  where: z.object({
    path: pathSchema.describe('Which value of each list item is tested.'),
    op: z.enum(FLOW_OPS),
    value: valueSchema.optional(),
  }).optional().describe('Only with a count_ test: counts only the items whose value passes this test.'),
});

export type ConditionWhen = z.infer<typeof conditionWhenSchema>;

/** What a stored condition trigger carries, inside the plan hash: the read, the test and the daily cap. */
export interface StoredCondition {
  /** A READ step (a tool, its account and its fingerprint as planned); it takes literal arguments only. */
  read: StoredStep;
  when: ConditionWhen;
  maxFiresPerDay: number;
}

const isCountOp = (op: string): op is ConditionCountOp => (CONDITION_COUNT_OPS as readonly string[]).includes(op);

/** Why this test cannot be saved, as sentences (none: it can). */
export function conditionWhenIssues(when: ConditionWhen, label = 'condition'): string[] {
  const issues: string[] = [];
  if (!isValidRecipePath(when.path)) issues.push(`${label}: its path must be 1 to 8 text segments`);
  if (isCountOp(when.op)) {
    if (!Number.isSafeInteger(when.value) || (when.value as number) < 0) issues.push(`${label}: ${when.op} compares with a whole number, 0 or more`);
    if (when.where) {
      if (!isValidRecipePath(when.where.path)) issues.push(`${label}: where.path must be 1 to 8 text segments`);
      const needsValue = when.where.op !== 'exists';
      if (needsValue && when.where.value === undefined) issues.push(`${label}: where.${when.where.op} needs a value`);
    }
  } else {
    if (when.where) issues.push(`${label}: where is only for a count_ test`);
    if (when.op !== 'exists' && when.value === undefined) issues.push(`${label}: ${when.op} needs a value`);
    if (when.op === 'one_of' && !Array.isArray(when.value)) issues.push(`${label}: one_of needs a list of values`);
  }
  return issues;
}

export type ConditionDecision =
  | {
      kind: 'decided';
      holds: boolean;
      /** The scalar the test looked at (the count for a count_ test), when it is small and plain. */
      observed?: FlowScalar | null;
      /** A count_ test: the first items that passed `where` (at most `CONDITION_LIMITS.matches`). */
      matches?: unknown[];
      /** A count_ test: items `where` could not be read on (not counted as passing). */
      unreadable?: number;
    }
  | { kind: 'error'; detail: string };

const plain = (v: unknown): v is FlowScalar => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/**
 * `ANY5-PREDICATE-1`: the test over the read's answer (already read as a tool's answer is, see `flowOutputOf`).
 * Deterministic: no model, no clock. A value it cannot read for the operator is an `error`, so a mistyped path or a tool
 * whose answer changed shape stops the check loudly instead of reading as "not true".
 */
export function evaluateCondition(when: ConditionWhen, output: unknown): ConditionDecision {
  const at = when.path.join('.');
  if (!isCountOp(when.op)) {
    const decision = evaluateFlowPredicate(
      { fromStep: 1, path: when.path, op: when.op as FlowOp, ...(when.value !== undefined ? { value: when.value } : {}) },
      (source) => recipeValueAt(output, source.path),
    );
    if (decision.kind === 'error') return { kind: 'error', detail: decision.detail };
    const seen = recipeValueAt(output, when.path);
    return { kind: 'decided', holds: decision.value, ...(plain(seen) ? { observed: seen } : {}) };
  }
  const list = recipeValueAt(output, when.path);
  if (!Array.isArray(list)) return { kind: 'error', detail: `there is no list at ${at}` };
  const matches: unknown[] = [];
  let passed = 0;
  let unreadable = 0;
  for (const item of list) {
    if (!when.where) {
      passed += 1;
      if (matches.length < CONDITION_LIMITS.matches) matches.push(item);
      continue;
    }
    const decision = evaluateFlowPredicate(
      { item: true, path: when.where.path, op: when.where.op, ...(when.where.value !== undefined ? { value: when.where.value } : {}) },
      (source) => recipeValueAt(item, source.path),
    );
    if (decision.kind === 'error') {
      unreadable += 1;
      continue;
    }
    if (decision.value) {
      passed += 1;
      if (matches.length < CONDITION_LIMITS.matches) matches.push(item);
    }
  }
  // Every item unreadable: the path is wrong or the answer changed shape. Some unreadable (an untracked product): not counted.
  if (list.length > 0 && unreadable === list.length) {
    return { kind: 'error', detail: `where.${when.where!.path.join('.')} is unreadable on all ${list.length} items of ${at}` };
  }
  const wanted = when.value as number;
  const holds = when.op === 'count_gt' ? passed > wanted
    : when.op === 'count_gte' ? passed >= wanted
      : when.op === 'count_lt' ? passed < wanted
        : when.op === 'count_lte' ? passed <= wanted
          : passed === wanted;
  return { kind: 'decided', holds, observed: passed, matches, ...(unreadable > 0 ? { unreadable } : {}) };
}

/** What a condition remembers between ticks: the last answer of the test, and today's fires. */
export interface ConditionState {
  prev: boolean;
  /** The workspace-local day (YYYY-MM-DD) `fires` counts. */
  day: string;
  fires: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The saved state, or null when there is none (or it is not one: then the test starts from "not true"). */
export function readConditionState(state: unknown): ConditionState | null {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return null;
  const { prev, day, fires } = state as Record<string, unknown>;
  if (typeof prev !== 'boolean' || typeof day !== 'string' || !DAY.test(day)) return null;
  if (typeof fires !== 'number' || !Number.isSafeInteger(fires) || fires < 0) return null;
  return { prev, day, fires };
}

export type EdgeDecision =
  | { fire: true; next: ConditionState; rule: typeof CONDITION_RULES.edge }
  | { fire: false; next: ConditionState; rule: typeof CONDITION_RULES.edge | typeof CONDITION_RULES.cap; why: 'steady' | 'not_true' | 'cap' };

/**
 * `ANY5-EDGE-1` and `ANY5-CAP-1`. Fire only when the test is true now and was not true at the last check; no saved state
 * reads as "was not true", so a condition that is already true when it is switched on fires once. The count of fires restarts
 * each workspace-local `day`. When the cap is reached the edge is NOT consumed: the state stays "not true", so the next
 * day's first check fires if the test still holds, instead of the change being lost.
 *
 * The saved state is committed by the runtime only when the run this fire starts succeeds, so a failed run does not
 * consume the change (it is tried again at the next check).
 */
export function decideEdge(input: { state: unknown; holds: boolean; day: string; maxFiresPerDay: number }): EdgeDecision {
  const saved = readConditionState(input.state);
  const prev = saved?.prev === true;
  const fires = saved && saved.day === input.day ? saved.fires : 0;
  if (!input.holds) return { fire: false, next: { prev: false, day: input.day, fires }, rule: CONDITION_RULES.edge, why: 'not_true' };
  if (prev) return { fire: false, next: { prev: true, day: input.day, fires }, rule: CONDITION_RULES.edge, why: 'steady' };
  if (fires >= input.maxFiresPerDay) {
    return { fire: false, next: { prev: false, day: input.day, fires }, rule: CONDITION_RULES.cap, why: 'cap' };
  }
  return { fire: true, next: { prev: true, day: input.day, fires: fires + 1 }, rule: CONDITION_RULES.edge };
}

const OP_WORDS: Record<string, string> = {
  exists: 'exists', equals: 'is', not_equals: 'is not', gt: 'is more than', gte: 'is at least', lt: 'is less than',
  lte: 'is at most', contains: 'contains', one_of: 'is one of',
};

/** The condition in plain words, for the person reviewing the plan and for the audit. */
export function describeCondition(condition: Pick<StoredCondition, 'when' | 'maxFiresPerDay'> & { read: Pick<StoredStep, 'tool' | 'summary'> }): string {
  const { when } = condition;
  const text = (op: string, value: unknown) => `${OP_WORDS[op.replace(/^count_/, '')] ?? op}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`;
  const subject = isCountOp(when.op)
    ? `the number of items in ${when.path.join('.')}${when.where ? ` whose ${when.where.path.join('.')} ${text(when.where.op, when.where.value)}` : ''}`
    : when.path.join('.');
  return `${condition.read.summary}: runs when ${subject} ${text(when.op, when.value)}; once each time it becomes true, at most ${condition.maxFiresPerDay} a day.`;
}
