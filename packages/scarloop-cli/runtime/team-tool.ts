// Retained helper agents and agent-to-agent messages. No Prime Agent code is copied; only the idea (named sub-agents
// that live across turns, and messages between them).
//
// A session's own agent (the parent) may keep named helpers: agent.spawn starts one (named, read or write, its first
// task), agent.message talks to one (or, from a helper, to the parent or a sibling), agent.helpers lists them and
// agent.stop ends one. A helper keeps its record across the session's tasks (what it was asked, how each turn ended, its
// inbox), held by the harness in the session's own helpers file.
//
// Nothing here gives a helper a power its parent lacks:
//   - every helper step is an ordinary call on this same gateway, rules, Rust sandbox and signed audit chain;
//   - a helper turn runs only inside its parent's run, with the time left before the parent's deadline and a helper
//     budget (src/helpers.mjs); none outlives the run;
//   - depth 1: a helper is offered agent.message and agent.helpers only (no spawn, stop, delegate or swarm), and its
//     message to a sibling or the parent is delivered, never run, so no chain of agents can start another;
//   - who may talk to whom is checked BEFORE the gateway (teamBoundary): parent <-> its own helpers, helper <-> sibling,
//     nobody else; a refused call is one signed DENIED line naming TEAM_BOUNDARY;
//   - every change to the record (a helper started, a message, a reply, a stop) is the gated write helper.record
//     (local_files.allow_helper_record), written, read back from disk and VERIFIED only when the read-back matches.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import type { AuditSink } from '../../../libs/agent-runtime/src/stores.js';
import { runKeyOf } from './coding-tools.js';

export const TEAM_TOOLS = Object.freeze(['agent.spawn', 'agent.message', 'agent.helpers', 'agent.stop']);
/** What a retained helper is offered of the team tools (depth 1: it can talk, never start or stop an agent). */
export const HELPER_TEAM_TOOLS = Object.freeze(['agent.message', 'agent.helpers']);
export const TEAM_BOUNDARY = 'TEAM_BOUNDARY';
export const HELPER_RECORD = 'helper.record';

/** The harness's side, set per run (it knows the session, the parent's run key and its helpers' run keys). */
export interface TeamRunner {
  /** Why this call may not go ahead (who may talk to whom, names, limits), or null. Checked before the gateway. */
  refusal(tool: string, args: Record<string, unknown>, runKey: string | null): string | null;
  spawn(runKey: string | null, a: { name: string; mode: 'read' | 'write'; task: string }, signal?: AbortSignal): Promise<unknown>;
  message(runKey: string | null, a: { to: string; text: string }, signal?: AbortSignal): Promise<unknown>;
  list(runKey: string | null): unknown;
  stop(runKey: string | null, a: { name: string }): Promise<unknown>;
}
/** Applies one change to a session's helpers file and reads it back from disk (src/helpers.mjs applyRecord). */
export type TeamRecorder = (args: Record<string, unknown>) => { expectedDigest: string; readbackDigest: string | null; value: unknown };

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };
const NAME = z.string().regex(/^[a-z][a-z0-9-]{1,23}$/, 'a helper name is 2-24 lowercase letters, digits or -, starting with a letter');
const TEXT = z.string().min(1).max(2000);
const strict = (shape: Record<string, z.ZodType>) => z.object({ ...shape, ...SCOPED }).strict() as unknown as ToolDefinition['argsSchema'];

export function teamTools(getRunner: () => TeamRunner | null): ToolDefinition<any>[] {
  const runner = () => {
    const r = getRunner();
    if (!r) throw new Error('TEAM_UNAVAILABLE: retained helpers belong to a session run in a project folder');
    return r;
  };
  // The orchestration tools change nothing themselves (riskClass read, like agent.delegate): each change they cause is
  // its own gated, read-back helper.record call, and each helper step its own governed call.
  const base = { vendor: 'scarloop' as const, riskClass: 'read' as const, reversibility: 'reversible' as const };
  return [
    {
      ...base, name: 'agent.spawn', timeoutMs: 280_000,
      description: 'Start a named helper agent that stays with this session across tasks. mode "read": it can only look; mode "write": it can change files. '
        + 'It does its first task now and answers; later, ask it more with agent.message (it remembers its earlier turns).',
      argsSchema: strict({ name: NAME, mode: z.enum(['read', 'write']), task: TEXT }),
      handler: async ({ args: a, context, signal }: { args: { name: string; mode: 'read' | 'write'; task: string }; context?: unknown; signal?: AbortSignal }) =>
        runner().spawn(runKeyOf(context), a, signal),
    },
    {
      ...base, name: 'agent.message', timeoutMs: 280_000,
      description: 'Send a message to one of this session\'s helpers (it works on it now and answers), or, from a helper, to "parent" or a sibling helper (delivered; they read it at their next turn).',
      argsSchema: strict({ to: z.string().min(1).max(24), text: TEXT }),
      handler: async ({ args: a, context, signal }: { args: { to: string; text: string }; context?: unknown; signal?: AbortSignal }) =>
        runner().message(runKeyOf(context), a, signal),
    },
    {
      ...base, name: 'agent.helpers', timeoutMs: 5_000,
      description: 'List this session\'s helper agents (name, mode, state, turns, last answer) and the latest messages between them.',
      argsSchema: strict({}),
      handler: async ({ context }: { context?: unknown }) => runner().list(runKeyOf(context)),
    },
    {
      ...base, name: 'agent.stop', timeoutMs: 10_000,
      description: 'Stop one of this session\'s helpers for good (a turn it is doing now is cancelled).',
      argsSchema: strict({ name: NAME }),
      handler: async ({ args: a, context }: { args: { name: string }; context?: unknown }) => runner().stop(runKeyOf(context), a),
    },
  ];
}

/**
 * helper.record: the one write behind every team change. harnessOnly (never offered to a model or an MCP client), governed
 * by local_files (its own row), written by the harness, read back from disk; VERIFIED only on a matching read-back.
 */
export function helperRecordTool(record: TeamRecorder, governedBy: string): ToolDefinition<any> {
  const OPT = (t: z.ZodType) => t.optional();
  return {
    name: HELPER_RECORD,
    description: 'Record a change to a session\'s retained helpers (harness only).',
    argsSchema: strict({
      op: z.enum(['spawn', 'message', 'reply', 'stop', 'seen']),
      sessionId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      name: OPT(NAME), mode: OPT(z.enum(['read', 'write'])), task: OPT(TEXT), by: OPT(z.enum(['parent', 'you'])),
      from: OPT(z.string().max(24)), to: OPT(z.string().max(24)), text: OPT(TEXT),
      turnId: OPT(z.string().max(64)), state: OPT(z.string().max(40)), answer: OPT(z.string().max(2000)),
      seenThrough: OPT(z.number().int().min(0)), parentSeen: OPT(z.number().int().min(0)), at: z.number().int().min(0),
    }),
    vendor: 'scarloop', riskClass: 'reversible_write', reversibility: 'reversible', governedBy, harnessOnly: true, timeoutMs: 5_000,
    // A local bookkeeping write, corrected only by a later helper.record (the record is append-and-mark, never erased).
    undo: { toolName: HELPER_RECORD },
    handler: async ({ args }: { args: Record<string, unknown> }) => {
      const { workspaceId: _w, workspace_id: _w2, ...a } = args;
      const r = record(a);
      const match = r.readbackDigest !== null && r.readbackDigest === r.expectedDigest;
      // Only a matching read-back is a confirmed verification; anything else is reported, never claimed.
      return { ...(r.value as object), expectedDigest: r.expectedDigest, readbackDigest: r.readbackDigest, match,
        ...(match ? { verification: { status: 'confirmed', proof: 'sha256:' + r.readbackDigest } } : {}) };
    },
  };
}

/**
 * Who may talk to whom, before the gateway: a team call the runner refuses never reaches the gate or its handler; one
 * DENIED line naming TEAM_BOUNDARY (and the reason) is written to the same signed chain.
 */
export function teamBoundary(getRunner: () => TeamRunner | null, sink: AuditSink) {
  return async (tools: any, runContext: any) => ({
    ...tools,
    invoke: async (toolName: string, args: Record<string, unknown>, context: any, options?: any) => {
      const r = TEAM_TOOLS.includes(toolName) ? getRunner() : null;
      const def = r ? tools.list().find((d: any) => d.name === toolName) : null;
      if (!r || !def) return tools.invoke(toolName, args, context, options);
      const shown = tools.exposeArgs(toolName, args);
      const why = r.refusal(toolName, shown, runKeyOf(context));
      if (!why) return tools.invoke(toolName, args, context, options);
      await sink.record({
        callId: randomUUID(), // A fresh call id on every wrapper-written refusal
        toolName, args: shown, outcome: 'blocked', latencyMs: 0, workspaceId: runContext.workspaceId,
        riskClass: def.riskClass, error: why, policy: { decision: 'denied', code: TEAM_BOUNDARY } as any,
      } as any);
      return { toolName, outcome: 'blocked', code: TEAM_BOUNDARY, reason: why, latencyMs: 0, workspaceId: runContext.workspaceId, riskClass: def.riskClass, args: shown };
    },
  });
}
