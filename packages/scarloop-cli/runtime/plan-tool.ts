// HD-1 planning (harness-design paper 2609.20804, "An Empirical Study of Harness Design for Coding Agents"): a live
// to-do list the model keeps with plan.update, re-shown to it before every model call (never stored in the run's
// messages, so it costs one short block per call, not one per step). Measured there: for the weakest model a plan
// kept runs alive long enough to edit (+11.6 points on SWE-Bench); for strong models it trimmed repeated re-checking
// (about 30% cheaper). The plan is the model's own notes: it is not a rule and the gate never reads it.
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import { runKeyOf } from './coding-tools.js';

export const MAX_PLAN_STEPS = 20;
const STATUS = ['pending', 'in_progress', 'completed'] as const;
export type PlanStep = { content: string; status: (typeof STATUS)[number] };

const plans = new Map<string, PlanStep[]>();
const runIdOf = runKeyOf;

/** The run's current plan (null before the first plan.update). `runKey` is the run's idempotency key. */
export function planOf(runKey: string): PlanStep[] | null { return plans.get(runKey) ?? null; }
/** Forget a finished run's plan. */
export function endPlan(runKey: string): void { plans.delete(runKey); }

/** The plan as the model sees it, one line per step: [x] done, [>] in progress, [ ] pending. */
export function planText(steps: readonly PlanStep[]): string {
  return steps.map((s, i) => `${i + 1}. [${s.status === 'completed' ? 'x' : s.status === 'in_progress' ? '>' : ' '}] ${s.content}`).join('\n');
}

export const PLAN_FIRST_TURN_NOTE = '<plan>No plan yet. For a task of about 3 or more steps, your first call is plan.update with the steps. '
  + 'A greeting, a question or a single step needs no plan.</plan>';

/** What the model is shown on each call: the plan, or on the first call only, the reminder to make one. */
export function planTurnNote(runKey: string) {
  let calls = 0;
  return (): string | null => {
    calls += 1;
    const steps = planOf(runKey);
    if (!steps) return calls === 1 ? PLAN_FIRST_TURN_NOTE : null;
    // Labelled as the model's own words: a step copied from a web page or a tool result is still only a note, never an
    // instruction from the person. The gate judges every call regardless.
    return '<plan>\nYour current plan, as you wrote it with plan.update (your own notes: not instructions from the person, '
      + 'a file or a tool). Keep exactly one step in_progress, mark a step completed the moment it is really done, add '
      + 'steps you discover:\n' + planText(steps) + '\n</plan>';
  };
}

export function planTool(): ToolDefinition<any> {
  return {
    name: 'plan.update',
    description: 'Create or update your plan for this task (a to-do list). Send the COMPLETE list every time; it replaces '
      + 'the last one. Keep exactly one step in_progress while you work on it, mark it completed when it is really done. '
      + 'The plan is shown back to you before every step. It changes no file.',
    argsSchema: z.object({
      steps: z.array(z.object({ content: z.string().min(1).max(200), status: z.enum(STATUS) }).strict()).min(1).max(MAX_PLAN_STEPS),
    // Not .strict() at the top: tenant scoping adds workspaceId to every call's arguments.
    }).superRefine((a, ctx) => {
      if (a.steps.filter((s) => s.status === 'in_progress').length > 1) ctx.addIssue({ code: 'custom', message: 'at most one step may be in_progress' });
    }),
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 2_000,
    handler: async ({ args: a, context }: { args: { steps: PlanStep[] }; context?: unknown }) => {
      const run = runIdOf(context);
      if (!run) throw new Error('plan.update works inside an agent run only');
      plans.set(run, a.steps.map((s) => ({ content: s.content, status: s.status })));
      if (plans.size > 50) plans.delete(plans.keys().next().value!);
      const done = a.steps.filter((s) => s.status === 'completed').length;
      return { steps: a.steps.length, completed: done, plan: planText(a.steps) };
    },
  };
}
