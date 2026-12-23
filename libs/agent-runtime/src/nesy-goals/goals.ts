/**
 * NeSy goals for the backend (business-automation) agent, the same mechanism as the scarloop CLI
 * (packages/scarloop-cli/runtime/goal-tool.ts), over what the gateway records instead of files and commands.
 *
 * The model WRITES what "done" means as a small Datalog program (`goal_set`). The engine (logic/datalog.ts):
 *   - refuses a badly formed program, one that states an observed fact itself (called/read/confirmed/wrote), and a
 *     goal whose rules check nothing the harness observes;
 *   - reads the program back in plain words from templates (no model);
 *   - every turn, derives the steps still missing from what was observed so far, and shows them to the model;
 *   - refuses, BEFORE it runs, a call whose success would make the goal impossible (a `not ...` the goal relies on),
 *     with a signed `blocked` audit row naming GOAL_WOULD_BE_IMPOSSIBLE;
 *   - at the final answer, PROVES `done` from the observed facts (observed.ts), or sends the run back naming the
 *     condition that failed (at most GOAL_SEND_BACK_MAX times; then the answer carries a status line).
 *
 * Wiring uses only existing hooks: the tool goes through the gateway like any read tool, `wrapper` is a gateway
 * RunToolsWrapper, and `wrapRun` adds `turnNote` and `beforeFinish` to the agent's run options (composing with any the
 * caller set). The pre-run refusal is stricter than the gateway, never looser: it never lets a call through.
 * Nothing here is active unless the caller builds it (backend flag NESY_GOALS_ENABLED, default off).
 */
import { z } from 'zod';
import type { AgentRunOptions, AgentRunResult } from '../agent.js';
import type { RunTools, RunToolsWrapper, ToolInvocationResult } from '../gateway.js';
import type { ReadSuccessRow } from '../run-outcome.js';
import type { AuditSink } from '../stores.js';
import type { RunContext, ToolDefinition } from '../types.js';
import {
  checkProgram, deriveMissing, DatalogError, literalWords, parseProgram, proveGoal, readBack, wouldBreakGoal,
  type BuiltinHost, type CheckedProgram, type GoalVerdict, type Literal, type ObservedSchema,
} from '../logic/datalog.js';
import { fieldPathsOf, lintGoal, requiredFieldsOf } from '../logic/goal-lint.js';
import { GOAL_CLAUSES_NOTE, goalClausesArg, goalProgramFromArgs, GoalJsonError } from '../logic/goal-json.js';
import { createFactLog, factsIfSucceeds, GOAL_OBSERVED, observeCall, type FactLog, type GoalFacts } from './observed.js';
import type { ReasoningFinalInput, ReasoningHook } from './reasoning-hook.js';

export const GOAL_TOOL_NAME = 'goal_set';
export const GOAL_SEND_BACK_MAX = 2;
export const GOAL_REFUSED_CODE = 'GOAL_WOULD_BE_IMPOSSIBLE';
const MAX_SESSIONS = 200;
/** No file system on the backend: only the string built-ins (prefix, suffix, contains) are available. */
const HOST: BuiltinHost = Object.freeze({});

export interface RunGoal { program: string; checked: CheckedProgram; readBack: string; revisions: number }
export interface GoalReport {
  program: string; readBack: string; revisions: number; status: GoalVerdict['status']; because: string[];
  /** When not proven: the why-not trace (datalog.ts whyNot) down to the missing observed fact, in plain words. */
  whyNot?: string[];
}
/** How many trace lines go back to the model: enough to reach the missing fact of a small goal. */
export const WHY_NOT_LINES = 24;
export interface DerivedStep { order: number; tool: string; text: string }
export interface DerivedSteps { status: 'proven' | 'open' | 'stuck' | 'unknown'; option: number; steps: DerivedStep[]; mustStayFalse: string[]; why?: string }

/** Parse and check a goal program; throws a DatalogError the model can read and fix. */
export function checkGoalProgram(program: string): CheckedProgram {
  return checkGroundedGoal(program, GOAL_OBSERVED);
}

/** The same check over another set of observed relations. */
export function checkGroundedGoal(program: string, observed: ObservedSchema): CheckedProgram {
  const checked = checkProgram(parseProgram(program), observed, HOST, { done: 0 });
  // A goal that depends on nothing the harness observes (`done.`) would always be "proven": refused.
  const grounded = new Set<string>();
  const evidence = (pred: string) => pred in observed || grounded.has(pred);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of checked.program.clauses) {
      if (!grounded.has(c.head.pred) && c.body.some((l) => l.kind === 'atom' && !l.negated && evidence(l.atom.pred))) { grounded.add(c.head.pred); grew = true; }
    }
  }
  const doneRules = checked.program.clauses.filter((c) => c.head.pred === 'done');
  if (!doneRules.every((c) => c.body.some((l) => l.kind === 'atom' && !l.negated && evidence(l.atom.pred)))) {
    throw new DatalogError('every `done` rule must check something the harness observes (called, read, confirmed or wrote), directly or through your own predicates, and not only through `not`');
  }
  return checked;
}

export const GOAL_SYNTAX = 'Datalog: facts `name("a").`, rules `head :- a, b.`, `not p(X)` for negation, comparisons '
  + '(= != < <= > >=). Variables start with a capital, `_` = any value, % starts a comment. Observed by the harness (you '
  + 'cannot state them): called(Tool, Outcome) for every tool call (Outcome: success, failure, blocked, replayed, escalated); '
  + 'read(Tool, Field, Value) for each field a read tool returned (nested fields as "a.b"); confirmed(Tool) for a write whose '
  + 'read-back confirmed it; wrote(Tool, Field, Value) for each argument of such a confirmed write (nested fields as "a.b", deletes included). Built in: prefix(S, P), '
  + 'suffix(S, P), contains(S, Sub). Define `done` (no arguments); you may define helper predicates of your own.';

const lit = (l: Literal) => (l.kind === 'atom' ? l : null);
const constOf = (t: { kind: string; value?: unknown }) => (t.kind === 'const' ? String(t.value) : null);

/** One missing group of conditions as one step for a tool: reads first, then writes, then anything else. */
export function stepFor(group: readonly Literal[]): DerivedStep {
  const atoms = group.map(lit).filter((a): a is Extract<Literal, { kind: 'atom' }> => a !== null && !a.negated);
  const one = atoms.length === 1 && group.length === 1 ? atoms[0]!.atom : null;
  const c = one ? one.args.map((t) => constOf(t as { kind: string; value?: unknown })) : [];
  const tool = (x: string | null | undefined) => (x ? `"${x}"` : 'a tool');
  if (one?.pred === 'read') return { order: 1, tool: c[0] ?? 'a read tool', text: `look it up with ${tool(c[0])}${c[1] ? ` so it returns ${c[1]}${c[2] ? ` = ${c[2]}` : ''}` : ''}` };
  if (one?.pred === 'wrote') return { order: 2, tool: c[0] ?? 'a write tool', text: `use ${tool(c[0])}${c[1] ? ` with ${c[1]}${c[2] ? ` = ${c[2]}` : ''}` : ''}; its read-back must confirm it` };
  if (one?.pred === 'confirmed') return { order: 2, tool: c[0] ?? 'a write tool', text: `make a write with ${tool(c[0])} that its read-back confirms` };
  if (one?.pred === 'called') return { order: one && c[1] === 'success' ? 2 : 3, tool: c[0] ?? 'a tool', text: `call ${tool(c[0])}${c[1] ? `; its result must be ${c[1]}` : ''}` };
  return { order: 3, tool: 'any', text: `make this true: ${group.map((l) => literalWords(l)).join(' and ')}` };
}

/** The derived steps as the model's per-turn note. */
export function derivedStepsNote(d: DerivedSteps | null): string | null {
  if (!d) return null;
  if (d.status === 'proven') return '<derived_steps>The rules engine finds your goal PROVEN by what the harness observed. Give the final answer.</derived_steps>';
  if (d.status === 'stuck') return `<derived_steps>The rules engine finds your goal can no longer be met (${d.why}). Revise it with goal_set if it was wrong, or say plainly why it cannot be done.</derived_steps>`;
  if (d.status !== 'open') return null;
  return '<derived_steps>Steps the rules engine derived from your goal and what the harness observed so far (it re-derives after every step; '
    + 'you choose the arguments):\n' + d.steps.map((s, i) => `${i + 1}. ${s.text} [${s.tool}]`).join('\n')
    + (d.mustStayFalse.length ? '\nMust stay false (a call that breaks one is refused): ' + d.mustStayFalse.join('; ') : '') + '</derived_steps>';
}

export const GOAL_FIRST_TURN_NOTE = '<goal>For a request that changes something (creates, books, updates, sends, cancels), your first step is '
  + 'goal_set: write what done means as a Datalog program (if goal_set is not among your tools, load it with tool search). '
  + 'A greeting or a plain question needs no goal.</goal>';

/** The send-back note when the goal is not proven, naming exactly what failed. */
export function goalNotProvenNote(report: GoalReport): string {
  return 'Not done yet: your goal is not proven by what the harness observed.\n'
    + report.because.map((b) => '- ' + b).join('\n')
    + whyNotBlock(report)
    + '\nDo the missing work (the read-back of each write must confirm it), then answer. If the goal itself was wrong, '
    + 'revise it with goal_set and say why in the answer. If it truly cannot be done, say so plainly.';
}

/** The why-not trace as part of a send-back note ('' when there is none). */
export function whyNotBlock(report: Pick<GoalReport, 'whyNot'>): string {
  return report.whyNot?.length ? '\nWhy (what held, then the first thing that did not):\n' + report.whyNot.map((l) => '  ' + l).join('\n') : '';
}

/** The line the person sees under an answer whose goal was not proven. */
export function goalStatusLine(report: GoalReport): string {
  return `Status: the goal for this request is NOT proven by what was recorded (${report.because.join('; ')}).`;
}

interface Session {
  facts: FactLog;
  goal: RunGoal | null;
  /** The person's request and each tool's required fields, for the goal lint (logic/goal-lint.ts). */
  request?: string;
  required?: Map<string, string[]>;
  /** Every field each tool accepts (rules 4 and 5 of the lint). */
  fields?: Map<string, string[]>;
  /** `goal_set` calls the engine refused, and the last refusal's sentence (the report's `refused_only`). */
  refusals: number;
  lastRefusal?: string;
  /** The run's report hook, kept with the session so the `goal_set` handler (which has no run options) can call it. */
  hook?: ReasoningHook;
}

export interface NesyGoalsOptions {
  /** Reads a call's signed success row (the run-outcome reader). Absent: no write is ever `confirmed`. */
  readSuccessRow?: ReadSuccessRow;
  /** Where a refused goal-breaking call is recorded (the gateway's signed sink). */
  auditSink?: AuditSink;
}

export type GoalRunResult = AgentRunResult & { goal: GoalReport | null };

export function createNesyGoals(options: NesyGoalsOptions = {}) {
  const sessions = new Map<string, Session>();
  const keyOf = (ctx: Pick<RunContext, 'workspaceId' | 'idempotencyKey'> | undefined) =>
    ctx && typeof ctx.idempotencyKey === 'string' && ctx.idempotencyKey && ctx.workspaceId ? `${ctx.workspaceId}\u0000${ctx.idempotencyKey}` : null;
  const sessionOf = (ctx: RunContext | undefined) => { const k = keyOf(ctx); return k ? sessions.get(k) : undefined; };
  // A handler sees the call's INTENT key (`<runKey>:<16 hex>`, gateway.ts intentKeyFor), not the run key.
  const sessionOfHandler = (ctx: RunContext) => {
    const m = typeof ctx.idempotencyKey === 'string' ? /^(.*):[0-9a-f]{16}$/.exec(ctx.idempotencyKey) : null;
    return (m ? sessionOf({ ...ctx, idempotencyKey: m[1] }) : undefined) ?? sessionOf(ctx);
  };

  const judge = (s: Session): GoalReport | null => {
    if (!s.goal) return null;
    const v = proveGoal(s.goal.checked, { observed: s.facts.snapshot(), host: HOST }, 'done', { whyNot: true });
    return {
      program: s.goal.program, readBack: s.goal.readBack, revisions: s.goal.revisions, status: v.status, because: v.because,
      ...(v.whyNotWords?.length ? { whyNot: v.whyNotWords.slice(0, WHY_NOT_LINES) } : {}),
    };
  };
  const derive = (s: Session): DerivedSteps | null => {
    if (!s.goal) return null;
    const d = deriveMissing(s.goal.checked, { observed: s.facts.snapshot(), host: HOST }, 'done');
    const only = (g: Literal[]) => (g.length === 1 && g[0]!.kind === 'atom' && !g[0]!.negated ? g[0]!.atom.pred : null);
    const all = d.missing.map((g, i) => ({ ...stepFor(g), i, pred: only(g) }));
    // `confirmed(T)` is implied by a `wrote(T, ...)` step for the same tool: one step, not two.
    const writes = new Set(all.filter((x) => x.pred === 'wrote').map((x) => x.tool));
    const steps = all.filter((x) => !(x.pred === 'confirmed' && writes.has(x.tool)))
      .sort((a, b) => a.order - b.order || a.i - b.i).map(({ i: _i, pred: _p, ...x }) => x);
    return { status: d.status, option: d.option, steps, mustStayFalse: d.mustStayFalse.map((l) => literalWords(l)), ...(d.why ? { why: d.why } : {}) };
  };

  const tool: ToolDefinition<{ program?: string; clauses?: unknown }> = {
    name: GOAL_TOOL_NAME,
    description: 'Write what DONE means for this request as a small Datalog program, before you change anything. The harness '
      + 'checks it, reads it back in plain words, and at the end PROVES `done` from what the gateway recorded and read back; '
      + 'you cannot finish until it is proven (or you say why not). Call again to revise it. '
      + GOAL_SYNTAX + ' Example: booked :- wrote("book_appointment", "service", "Haircut"), confirmed("book_appointment"). '
      + 'done :- booked, not called("cancel_appointment", "success"). ' + GOAL_CLAUSES_NOTE,
    argsSchema: z.object({ program: z.string().min(1).max(8_000).optional(), clauses: goalClausesArg.optional() }),
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 5_000,
    handler: async ({ args, context }) => {
      const s = sessionOfHandler(context);
      if (!s) throw new Error('goal_set is not on for this run');
      let checked: CheckedProgram;
      let program: string;
      try {
        program = goalProgramFromArgs(args);
        checked = checkGoalProgram(program);
      } catch (e) {
        if (e instanceof GoalJsonError || e instanceof DatalogError) { s.refusals += 1; s.lastRefusal = e.message.slice(0, 600); }
        if (e instanceof GoalJsonError) throw new Error(`goal clauses refused: ${e.message}. Fix them and call goal_set again.`);
        if (e instanceof DatalogError) throw new Error(`goal program refused: ${e.message}. Fix it and call goal_set again.`);
        throw e;
      }
      s.goal = { program, checked, readBack: readBack(checked, 'done'), revisions: (s.goal?.revisions ?? -1) + 1 };
      const accepted = s.goal;
      // Advice only (never a refusal): gaps between the goal and the request, found by code from the request and the
      // tools' schemas. The model may keep its goal.
      const gaps = s.request ? lintGoal(checked, {
        request: s.request, writes: { confirmed: 'confirmed', wrote: 'wrote', calls: 'called' },
        requiredFields: (t) => byTool(s.required, t),
        fields: (t) => byTool(s.fields, t),
      }) : [];
      // An accepted goal is told to the report's hook, with a copy of the facts, and the hook never changes what this
      // handler returns (the caller defers its own work, so `goal_set` is not held). A hook that throws changes
      // nothing.
      if (s.hook) {
        const hook = s.hook;
        try {
          hook('goal_accepted', {
            state: 'judged', checked: accepted.checked, goalRevision: accepted.revisions, facts: s.facts.snapshot(), request: s.request ?? '',
            ...(s.required ? { required: s.required } : {}), ...(s.fields ? { fields: s.fields } : {}),
            refusals: s.refusals, ...(s.lastRefusal !== undefined ? { lastRefusal: s.lastRefusal } : {}),
          });
        } catch { /* the report is never load-bearing */ }
      }
      return {
        accepted: true, revision: s.goal.revisions, readBack: s.goal.readBack.slice(0, 3_000),
        ...(gaps.length ? { possibleGaps: gaps.slice(0, 8), gapsNote: 'Code found these possible gaps between the goal and the request. Revise the goal with goal_set if a gap is real; keep it if each point is intended.' } : {}),
      };
    },
  };

  const wrapper: RunToolsWrapper = async (tools: RunTools) => ({
    ...tools,
    invoke: async (toolName, args, context, invokeOptions) => {
      const s = sessionOf(context);
      const def = tools.list().find((d) => d.name === toolName);
      // The goal lint needs each tool's required fields; the wrapper is where the run's tool list is known.
      if (s && !s.required) ({ required: s.required, fields: s.fields } = fieldsByTool(tools.list()));
      if (!s || !def || toolName === GOAL_TOOL_NAME) return tools.invoke(toolName, args, context, invokeOptions);
      const shown = tools.exposeArgs(toolName, args);
      if (s.goal) {
        const v = wouldBreakGoal(s.goal.checked, { observed: s.facts.snapshot(), host: HOST }, factsIfSucceeds(toolName, def.riskClass, shown), 'done');
        if (v.breaks) {
          const reason = `this call would make your goal impossible (${v.why}): revise the goal with goal_set if it was wrong`;
          try {
            await options.auditSink?.record({
              toolName, args: shown, outcome: 'blocked', latencyMs: 0, workspaceId: context.workspaceId, riskClass: def.riskClass,
              ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}), error: reason, policy: { decision: 'denied', code: GOAL_REFUSED_CODE },
            });
          } catch { /* the refusal stands whether or not its row was written */ }
          const blocked: ToolInvocationResult = { toolName, outcome: 'blocked', code: GOAL_REFUSED_CODE, reason, latencyMs: 0, workspaceId: context.workspaceId, riskClass: def.riskClass, args: shown };
          s.facts.add('called', [toolName, 'blocked']);
          return blocked;
        }
      }
      const result = await tools.invoke(toolName, args, context, invokeOptions);
      await observeCall(s.facts, { result, riskClass: def.riskClass, workspaceId: context.workspaceId, runKey: context.idempotencyKey, ...(options.readSuccessRow ? { readSuccessRow: options.readSuccessRow } : {}) });
      return result;
    },
  });

  /** Run the agent with goals on: the per-turn note, the proof at the final answer, the verdict on the result. */
  async function wrapRun(runOptions: AgentRunOptions, run: (o: AgentRunOptions) => Promise<AgentRunResult>): Promise<GoalRunResult> {
    const key = keyOf(runOptions.runContext);
    if (!key || sessions.has(key)) {
      // The early-return path has no session and no `finally`; the hook still hears of it, after the run.
      const early = { ...(await run(runOptions)), goal: null };
      hear(runOptions, { state: key ? 'in_flight' : 'no_key', refusals: 0 });
      return early;
    }
    const s: Session = {
      facts: createFactLog(), goal: null, request: typeof runOptions.prompt === 'string' ? runOptions.prompt : '', refusals: 0,
      ...(runOptions.onReasoning ? { hook: runOptions.onReasoning } : {}),
    };
    sessions.set(key, s);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    let first = true;
    let sentBack = 0;
    const theirNote = runOptions.turnNote;
    const theirFinish = runOptions.beforeFinish;
    try {
      const result = await run({
        ...runOptions,
        turnNote: () => {
          const parts = [theirNote?.() ?? null, first ? GOAL_FIRST_TURN_NOTE : null, derivedStepsNote(derive(s))].filter(Boolean);
          first = false;
          return parts.length ? parts.join('\n') : null;
        },
        beforeFinish: (answer, info) => {
          const theirs = theirFinish?.(answer, info) ?? null;
          if (theirs) return theirs;
          // Doing the work and answering again takes at least two more steps; with fewer left the answer goes through.
          if (info.stepsLeft < 2) return null;
          const report = judge(s);
          if (report && report.status !== 'proven' && sentBack < GOAL_SEND_BACK_MAX) { sentBack += 1; return goalNotProvenNote(report); }
          return null;
        },
      });
      // The verdict, judged once more on everything observed by the end of the run.
      const goal = judge(s);
      const answer = goal && goal.status !== 'proven' && result.answer !== null ? `${result.answer}\n\n${goalStatusLine(goal)}` : result.answer;
      return { ...result, answer, goal };
    } finally {
      // The run's final facts, before the session goes. Never changes the run: a failing hook is swallowed.
      hear(runOptions, {
        state: s.goal ? 'judged' : 'no_goal', refusals: s.refusals, ...(s.lastRefusal !== undefined ? { lastRefusal: s.lastRefusal } : {}),
        ...(s.goal ? { checked: s.goal.checked, goalRevision: s.goal.revisions } : {}),
        facts: s.facts.snapshot(), request: s.request ?? '',
        ...(s.required ? { required: s.required } : {}), ...(s.fields ? { fields: s.fields } : {}),
      });
      sessions.delete(key);
    }
  }

  /** The report's hook, if this run's options carry one. Its errors are never the run's. */
  function hear(runOptions: AgentRunOptions, input: ReasoningFinalInput): void {
    try { runOptions.onReasoning?.('final', input); } catch { /* the report is never load-bearing */ }
  }

  return {
    tool, wrapper, wrapRun,
    /** Inspection (tests, scripts): the facts observed so far in a live run, or null. */
    factsOf: (ctx: Pick<RunContext, 'workspaceId' | 'idempotencyKey'>): GoalFacts | null => { const k = keyOf(ctx); return k ? sessions.get(k)?.facts.snapshot() ?? null : null; },
  };
}
export type NesyGoals = ReturnType<typeof createNesyGoals>;

/** Required and accepted fields of every tool in the run, from its argument schema (dotted for nested objects). */
function fieldsByTool(defs: readonly ToolDefinition<any>[]): { required: Map<string, string[]>; fields: Map<string, string[]> } {
  const required = new Map<string, string[]>();
  const fields = new Map<string, string[]>();
  for (const d of defs) {
    try {
      const schema = (z.toJSONSchema as (s: unknown) => Record<string, unknown>)(d.argsSchema);
      required.set(d.name, requiredFieldsOf(schema));
      fields.set(d.name, fieldPathsOf(schema));
    } catch { /* a schema zod cannot render: no fields known, so no lint for that tool */ }
  }
  return { required, fields };
}

/** A tool's entry, found without case (the engine normalises the program's constants). */
function byTool(m: Map<string, string[]> | undefined, t: string): string[] | null {
  return m?.get(t) ?? [...(m ?? new Map<string, string[]>()).entries()].find(([k]) => k.toLowerCase() === t.toLowerCase())?.[1] ?? null;
}
