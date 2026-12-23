/**
 * AG-UI events — what the agent says while it is still running.
 *
 * Until this existed, `Agent.run()` was silent until it returned: the caller got
 * one object at the end, and the UI could only show a spinner. Everything we
 * want on top of the agent — streamed text, a slot picker rendered from a real
 * tool result, a cancel button that knows what it is cancelling — needs the loop
 * to be able to talk mid-run. This is that channel.
 *
 * The names and shapes follow the AG-UI protocol (https://docs.ag-ui.com/)
 * rather than being invented here. Conforming costs nothing today and means an
 * AG-UI-compatible frontend can be pointed at this later without a rewrite.
 * AG-UI is the user-facing sibling of MCP: MCP gives an agent tools, AG-UI gives
 * an agent users.
 *
 * WHAT THIS IS NOT, YET
 *
 * Without `streamText` on the run, TEXT_MESSAGE_CONTENT carries the entire message as a single delta. With it, a
 * provider that can stream (Sarvam, Anthropic) sends the text as it is generated, and TEXT_MESSAGE_END may say
 * `discarded` (text-stream.ts). Do not read a single CONTENT event as evidence that streaming works.
 */
import type { RunOutcomeState } from './run-outcome.js';
import type { PromptParts } from './tracing/prompt-parts.js';

/** Discriminator values, matching AG-UI's event names exactly. */
import { logSafeError } from './guard/log-safe.js';

export type AgentEventType =
  | 'RUN_STARTED'
  | 'RUN_FINISHED'
  | 'RUN_ERROR'
  | 'STEP_STARTED'
  | 'STEP_FINISHED'
  | 'TEXT_MESSAGE_START'
  | 'TEXT_MESSAGE_CONTENT'
  | 'TEXT_MESSAGE_END'
  | 'TOOL_CALL_START'
  | 'TOOL_CALL_ARGS'
  | 'TOOL_CALL_END'
  | 'TOOL_CALL_RESULT';

export interface RunStartedEvent {
  type: 'RUN_STARTED';
  /** The conversation this run belongs to. Null for a one-off run. */
  threadId: string | null;
  runId: string | null;
}

export interface RunFinishedEvent {
  type: 'RUN_FINISHED';
  threadId: string | null;
  runId: string | null;
  /** Why the loop stopped: answered, budget exhausted, aborted. */
  endReason: string;
  /**
   * Whether what the run tried to do happened, read back from the signed record. `completed` with `unverified` is a
   * run that ran and was never confirmed: never show it as done.
   */
  outcome: RunOutcomeState;
}

export interface RunErrorEvent {
  type: 'RUN_ERROR';
  message: string;
  code?: string;
}

/** One pass of the reason → call tools → reason loop. */
export interface StepStartedEvent {
  type: 'STEP_STARTED';
  stepName: string;
}

export interface StepFinishedEvent {
  type: 'STEP_FINISHED';
  stepName: string;
  /** The model that served this step, when a model call was made (AN-3 step tracing). */
  model?: string;
  /**
   * That call's token counts, when a model call was made (AN-3 step tracing).
   * `cacheReadInputTokens` only when the provider reported it (M1).
   */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number; cacheReadInputTokens?: number };
  /** The request's size by part, in characters, when a model call was made (M1). Counts only. */
  promptParts?: PromptParts;
}

export interface TextMessageStartEvent {
  type: 'TEXT_MESSAGE_START';
  messageId: string;
  role: 'assistant';
}

export interface TextMessageContentEvent {
  type: 'TEXT_MESSAGE_CONTENT';
  messageId: string;
  /** The whole message, or one piece of it when the run streams text. */
  delta: string;
}

export interface TextMessageEndEvent {
  type: 'TEXT_MESSAGE_END';
  messageId: string;
  /**
   * The streamed text of this message does not stand (its model call was retried, failed over, escalated, cancelled,
   * or ended other than as streamed). A client removes it. Not an AG-UI field: a stock client keeps the text, which
   * the run's final answer then supersedes.
   */
  discarded?: true;
}

export interface ToolCallStartEvent {
  type: 'TOOL_CALL_START';
  toolCallId: string;
  toolCallName: string;
  parentMessageId: string | null;
}

export interface ToolCallArgsEvent {
  type: 'TOOL_CALL_ARGS';
  toolCallId: string;
  /** JSON-encoded arguments the model asked for. */
  delta: string;
}

export interface ToolCallEndEvent {
  type: 'TOOL_CALL_END';
  toolCallId: string;
}

/**
 * The tool's actual outcome.
 *
 * This is the event generative UI renders from. `outcome` is carried separately
 * from `content` on purpose: a blocked or failed call must be visibly blocked or
 * failed in the UI, not quietly absent. A card drawn from a failure that looked
 * like a success is the interface version of a silent no-op.
 */
export interface ToolCallResultEvent {
  type: 'TOOL_CALL_RESULT';
  toolCallId: string;
  toolCallName: string;
  outcome: string;
  /** Result payload, JSON-encoded. Empty string when the call produced none. */
  content: string;
  /**
   * The call's place in its step, the same numbers the gateway signs into every audit row of this call
   * (`authority.callIndex`). Absent for a call that never reached the gateway, which has no audit row to name.
   */
  callIndex?: { step: number; index: number };
}

export type AgentEvent =
  | RunStartedEvent
  | RunFinishedEvent
  | RunErrorEvent
  | StepStartedEvent
  | StepFinishedEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | ToolCallStartEvent
  | ToolCallArgsEvent
  | ToolCallEndEvent
  | ToolCallResultEvent;

/**
 * core-2: AG-UI's ACTIVITY_SNAPSHOT, the envelope a generative-UI surface travels in.
 *
 * Deliberately NOT a member of `AgentEvent`. The agent never emits one: server code builds a surface from stored facts
 * (`genui/surface-frame.ts`), and only `RunStream.surface` writes it, unmasked for the run's owner (D12). The stream's
 * redaction (`redactStreamEvent`) keeps dropping any ACTIVITY_SNAPSHOT that arrives on the agent path. The assignment
 * below fails the type check if someone adds this type to the union.
 */
export interface ActivitySnapshotEvent {
  type: 'ACTIVITY_SNAPSHOT';
  messageId: string;
  activityType: string;
  content: Record<string, unknown>;
  /** True replaces the content kept under `messageId`. */
  replace?: boolean;
}

const activityStaysOffTheAgentPath: [Extract<AgentEvent, { type: 'ACTIVITY_SNAPSHOT' }>] extends [never] ? true : never = true;
void activityStaysOffTheAgentPath;

/**
 * Where events go. Synchronous and returns nothing: a sink must not be able to
 * slow the turn down or make the loop wait on a socket.
 */
export type AgentEventSink = (event: AgentEvent) => void;

/**
 * Wrap a sink so it can never take down a run.
 *
 * A UI channel is the least important thing in a turn. If a socket has gone away
 * or a consumer throws, the caller must still get their answer — losing the
 * live view is an inconvenience, losing the booking is not.
 *
 * Errors are reported through `onError` rather than swallowed, because a sink
 * that is quietly failing looks exactly like an agent that is quietly doing
 * nothing, and this codebase has paid for that confusion repeatedly.
 */
export function safeSink(
  sink: AgentEventSink | undefined,
  onError?: (error: unknown, event: AgentEvent) => void,
): AgentEventSink {
  if (!sink) return () => {};
  return (event) => {
    try {
      sink(event);
    } catch (error) {
      if (onError) onError(error, event);
      else console.warn('[agent] event sink threw', { type: event.type, error: logSafeError(error) });
    }
  };
}
