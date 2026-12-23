/**
 * Model provider seam.
 *
 * One interface, many implementations. Retrofitting this after model calls have
 * scattered is the expensive path — the backend already has raw Sarvam `fetch`
 * calls duplicated across five files, which is the shape this prevents.
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** Opaque, in-process handle. Providers retain signed content privately. */
export interface ProviderContinuation {
  readonly providerId: string;
  readonly modelId: string;
  /** Continuations cannot be persisted or restored from public transcripts. */
  toJSON(): never;
}

export interface ChatMessage {
  /** Provider-only continuation, attached non-enumerably; never UI/history data. */
  providerContinuation?: ProviderContinuation;
  role: ChatRole;
  content: string | null;
  /** Set on assistant turns that requested tools. */
  toolCalls?: ProviderToolCall[];
  /** Required on `tool` messages — ties the result to the request. */
  toolCallId?: string;
  /** Tools discovered by this result; native deferred-tool providers expand these references. */
  toolReferences?: readonly string[];
  /**
   * On a `system` message, the end of a prefix that stays identical across requests (a block of the business's stable
   * reference facts). A provider with prompt caching ends a cache entry here, so the next request with the same
   * prefix reads it instead of paying for it again. A provider without prompt caching ignores it. Never changes what
   * the model is told. On any message, the prompt prefix through it is shared with the next turn (the end of
   * history).
   */
  cacheBreakpoint?: boolean;
  name?: string;
}

export interface ProviderToolCall {
  id: string;
  name: string;
  /** Already parsed. Providers hand back a JSON string; parsing belongs here, once. */
  args: Record<string, unknown>;
  /**
   * Set when the model's raw arguments were not a JSON object (truncated, an array, a bare value). `args` is then `{}` and
   * must not be run: the loop answers the model with this message instead, so a broken call is never executed as an empty one.
   */
  argsError?: string;
}

/** JSON-Schema tool description, as the OpenAI-compatible wire format expects. */
export interface ProviderTool {
  /** Supply the schema to the provider, loading it into context only after discovery. */
  deferLoading?: boolean;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ProviderTool[];
  toolChoice?: 'auto' | 'none' | 'required';
  temperature?: number;
  maxTokens?: number;
  /** Provider-specific; Sarvam bills reasoning tokens as completion tokens. */
  reasoningEffort?: 'low' | 'medium' | 'high' | null;
  signal?: AbortSignal;
  /**
   * Show the model's text while it is generated. A provider that can stream calls `open()` once per call, before that
   * call's first text, passes each text delta, and calls `end()` when the call's text is complete. The returned
   * ChatResponse is exactly what the same call without this field returns (tool calls assembled), so a caller decides
   * on the whole response, never on a delta. A provider that cannot stream ignores it. Wrappers keep it by spreading
   * the request. Retries, failovers and escalations open again: each call has its own message.
   */
  textStream?: ChatTextStream;
}

/** The receiving side of a streamed call's text. */
export interface ChatTextStream {
  open(): ChatTextSink;
}

export interface ChatTextSink {
  delta(text: string): void;
  end(): void;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Included in promptTokens; retained separately to price Anthropic caching. */
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

export interface ChatResponse {
  /** Provider-only state for the next tool step. Never serialize this field. */
  providerContinuation?: ProviderContinuation;
  content: string | null;
  toolCalls: ProviderToolCall[];
  /** True when the model wants tools run before it can answer. */
  wantsTools: boolean;
  finishReason: string;
  usage: ChatUsage;
  model: string;
}

export interface LLMProvider {
  readonly name: string;
  /** Client-side search results may activate deferred schemas without changing the catalogue. */
  readonly supportsDeferredTools?: boolean;
  chat(request: ChatRequest): Promise<ChatResponse>;
}
