// agent.delegate (2026-11-11): the agent hands parts of a task to helper agents (sub-agents). Each helper is a full
// agent run on the SAME gateway, rules, sandbox and signed audit chain, in the same project: it gets no power the
// parent lacks, and every step it takes is decided and recorded like the parent's.
//
//   - mode 'read': up to 4 helpers run IN PARALLEL with read-only tools (look, search, read the web). Safe to run
//                    together because none of them can change anything.
//   - mode 'write': helpers run ONE AFTER ANOTHER with the coding tools, so two helpers never edit the same file at
// once. Helpers cannot delegate further (depth 1), get a smaller budget, and each returns its answer, how its run
// ended (its own run outcome: what it changed and whether each change was read back) and the steps it took.
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';

export const MAX_HELPERS = 4;
export const HELPER_ANSWER_CHARS = 6_000;

export interface HelperResult {
  answer: string | null;
  endReason: string | null;
  outcome: { state: string; effects: number; verified: number; unverified: number; notDone: number } | null;
  steps: Array<{ tool: string; outcome: string }>;
  /** The helper agent file this helper ran with, when one was named. */
  agent?: unknown;
  instructions?: string;
}
/** Runs one helper; set by the harness per run (it holds the model and the gateway). */
export type HelperRunner = (task: string, mode: 'read' | 'write', agent?: string) => Promise<HelperResult>;

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };

export function delegateTool(getRunner: () => HelperRunner | null): ToolDefinition<any> {
  return {
    name: 'agent.delegate',
    description: 'Hand parts of the task to helper agents. mode "read": up to 4 helpers look things up in parallel (read-only tools). '
      + 'mode "write": helpers change files one after another. Give each helper one clear, self-contained task. Returns each helper\'s answer and what it changed. '
      + 'Optionally name one helper agent file with agent (the names you may use are listed in your task); its tools can only be fewer than the mode gives.',
    argsSchema: z.object({
      tasks: z.array(z.string().min(5).max(2000)).min(1).max(MAX_HELPERS),
      mode: z.enum(['read', 'write']),
      // Any name the run did not offer is refused by the harness (AGENT_REFUSED, with the offered names listed). m4: a
      // name over 40 characters fails the schema and never reaches the agent lookup.
      agent: z.string().max(40).optional(),
      ...SCOPED,
    }).strict() as unknown as ToolDefinition['argsSchema'],
    // The delegation itself changes nothing; every helper step is its own governed, audited call.
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 280_000,
    handler: async ({ args: a, signal }: { args: { tasks: string[]; mode: 'read' | 'write'; agent?: string }; signal?: AbortSignal }) => {
      const run = getRunner();
      if (!run) throw new Error('DELEGATION_UNAVAILABLE: helpers can only be started from a top-level run');
      const one = async (task: string, i: number) => {
        // A stopped delegation (timeout, cancelled run) starts no further helper.
        if (signal?.aborted) return { helper: i + 1, task, answer: null, endReason: 'not_started', outcome: null, steps: [], error: 'the delegation was stopped before this helper started' };
        try {
          const r = await run(task, a.mode, a.agent);
          return { helper: i + 1, task, ...r, answer: r.answer ? r.answer.slice(0, HELPER_ANSWER_CHARS) : null };
        } catch (e) {
          // An agent the run cannot use refuses the whole delegation (read mode: Promise.all rejects; write mode: the
          // loop stops); it never falls back to a plain helper.
          if (String((e as Error)?.message ?? '').startsWith('AGENT_REFUSED')) throw e;
          return { helper: i + 1, task, answer: null, endReason: 'error', outcome: null, steps: [], error: String((e as Error).message ?? e).slice(0, 300) };
        }
      };
      const helpers = [];
      if (a.mode === 'read') helpers.push(...(await Promise.all(a.tasks.map(one))));
      else for (const [i, t] of a.tasks.entries()) helpers.push(await one(t, i));
      return { mode: a.mode, helpers };
    },
  };
}
