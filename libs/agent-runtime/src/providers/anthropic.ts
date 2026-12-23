import Anthropic from '@anthropic-ai/sdk';
import type {
  ChatMessage, ChatRequest, ChatResponse, ChatTextSink, ChatTextStream, LLMProvider, ProviderContinuation, ProviderTool,
} from './types.js';
import { assertContinuationModel, kindForStatus, parseRetryAfter, ProviderContinuationError, ProviderError } from './errors.js';

/** Pinned supported IDs. Limits below are conservative local operating ceilings. */
export const ANTHROPIC_MODELS = {
  'claude-fable-5-1': { maxOutputTokens: 16384, supportsTemperature: false, adaptiveThinking: true, contextWindowTokens: 200000, forcedTools: false },
  'claude-opus-5-5': { maxOutputTokens: 16384, supportsTemperature: false, adaptiveThinking: true, contextWindowTokens: 200000, forcedTools: false },
  'claude-sonnet-5-5': { maxOutputTokens: 16384, supportsTemperature: false, adaptiveThinking: true, contextWindowTokens: 200000, forcedTools: false },
  'claude-haiku-5-5': { maxOutputTokens: 16384, supportsTemperature: false, adaptiveThinking: true, contextWindowTokens: 100000, forcedTools: true },
  'claude-opus-4-8': { maxOutputTokens: 16384, supportsTemperature: false },
  'claude-opus-4-7': { maxOutputTokens: 16384, supportsTemperature: false },
  'claude-sonnet-4-6': { maxOutputTokens: 16384, supportsTemperature: true },
  'claude-haiku-4-5-20251001': { maxOutputTokens: 8192, supportsTemperature: true },
} as const;
export type AnthropicModel = keyof typeof ANTHROPIC_MODELS;
export const DEFAULT_ANTHROPIC_CHAT_MODEL: AnthropicModel = 'claude-opus-4-8';
export function isAnthropicModel(id: unknown): id is AnthropicModel {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(ANTHROPIC_MODELS, id);
}

export interface AnthropicProviderOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  /** Transport injection for tests/proxies; the official SDK still owns protocol handling. */
  fetch?: typeof globalThis.fetch;
  /** Five-minute automatic prompt caching by default. */
  promptCaching?: boolean;
  /** Local total input + output ceiling, independently enforced before generation. */
  contextWindowTokens?: number;
}

function badRequest(message: string): ProviderError {
  return new ProviderError('anthropic', 'bad_request', message);
}

/** Translate only the harness's governed client tools; no Anthropic-hosted tools run here. */
function nativeTools(tools: ProviderTool[]): Anthropic.Tool[] {
  return [...tools].sort((a, b) => a.name.localeCompare(b.name)).map((tool) => {
    if (tool.parameters.type !== undefined && tool.parameters.type !== 'object') {
      throw badRequest('Anthropic tool parameters must be an object schema');
    }
    return {
      name: tool.name, description: tool.description,
      ...(tool.deferLoading ? { defer_loading: true } : {}),
      input_schema: { ...tool.parameters, type: 'object' },
    };
  });
}

function nativeMessages(history: ChatMessage[], deferred: ReadonlySet<string>, restore?: (message: ChatMessage, prefix: string) => Anthropic.ContentBlockParam[], caching = false): { system: Anthropic.TextBlockParam[]; messages: Anthropic.MessageParam[] } {
  const system: Anthropic.TextBlockParam[] = history.filter((message) => message.role === 'system' && message.content).map((message) => ({
    type: 'text', text: message.content!,
    // See the breakpoint note below.
    ...(caching && message.cacheBreakpoint ? { cache_control: { type: 'ephemeral' as const } } : {}),
  }));
  const messages: Anthropic.MessageParam[] = [];
  let pendingToolIds = new Set<string>();
  for (const message of history) {
    if (message.role === 'system') {
      continue;
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const blocks: Anthropic.ContentBlockParam[] = [];
    if (message.role === 'assistant' && restore) {
      blocks.push(...restore(message, JSON.stringify({ system, messages })));
    }
    if (message.role === 'tool') {
      if (!message.toolCallId) throw badRequest('Anthropic tool result requires toolCallId');
      if (!pendingToolIds.delete(message.toolCallId)) throw new ProviderContinuationError();
      const references: Anthropic.ToolReferenceBlockParam[] = (message.toolReferences ?? []).map((name) => {
        if (!deferred.has(name)) throw badRequest('Tool reference requires a permitted deferred schema');
        return { type: 'tool_reference', tool_name: name };
      });
      blocks.push({ type: 'tool_result', tool_use_id: message.toolCallId,
        // Native discovery expands references into definitions. The API rejects
        // those definitions mixed with ordinary text in the same tool result.
        content: references.length ? references : message.content ?? '',
      });
    } else if (blocks.length === 0) {
      if (message.content) blocks.push({ type: 'text', text: message.content });
      if (message.role === 'assistant') {
        for (const call of message.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
        }
      }
    }
    if (message.role !== 'tool') {
      pendingToolIds = new Set(message.role === 'assistant' ? (message.toolCalls ?? []).map((call) => call.id) : []);
    }
    if (blocks.length === 0) throw badRequest('Anthropic messages must have content or tool use');
    // An explicit breakpoint where the caller says the prefix is shared with the next turn (the end of history).
    // Thinking blocks cannot carry one.
    if (caching && message.cacheBreakpoint) {
      const last = blocks[blocks.length - 1];
      if (last.type === 'text' || last.type === 'tool_use' || last.type === 'tool_result') {
        last.cache_control = { type: 'ephemeral' };
      }
    }
    const previous = messages[messages.length - 1];
    // Native tool results belong together in a user message, immediately after
    // the assistant's tool_use blocks. Merge adjacent roles without losing IDs.
    if (previous?.role === role && Array.isArray(previous.content)) previous.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  if (messages.length === 0) throw badRequest('Anthropic requires conversation messages');
  return { system, messages };
}

export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';
  readonly supportsDeferredTools = true;
  private readonly client: Anthropic;
  private readonly model: AnthropicModel;
  private readonly promptCaching: boolean;
  private readonly contextWindowTokens: number;
  // Handles contain no signed content. Raw blocks and their exact native prefix
  // live only here, tied to this provider instance (including its billing account).
  private readonly continuations = new WeakMap<ProviderContinuation, {
    prefix: string; configuration: string; content: Anthropic.ContentBlock[];
    text: string | null; calls: string;
  }>();

  constructor(options: AnthropicProviderOptions) {
    if (!options.apiKey?.trim()) throw new Error('AnthropicProvider requires an apiKey');
    const model = options.model ?? DEFAULT_ANTHROPIC_CHAT_MODEL;
    if (!isAnthropicModel(model)) throw badRequest(`Unknown Anthropic model: ${model}`);
    this.model = model;
    this.promptCaching = options.promptCaching !== false;
    const limits = ANTHROPIC_MODELS[model];
    const ceiling = 'contextWindowTokens' in limits ? limits.contextWindowTokens : 200000;
    this.contextWindowTokens = options.contextWindowTokens ?? ceiling;
    if (!Number.isSafeInteger(this.contextWindowTokens) || this.contextWindowTokens <= 0 || this.contextWindowTokens > ceiling) {
      throw badRequest(`Anthropic contextWindowTokens must be a positive ceiling at most ${ceiling}`);
    }
    // Usage admission wraps each chat dispatch. SDK retries would bypass it.
    this.client = new Anthropic({
      apiKey: options.apiKey, maxRetries: 0,
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (request.signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
    assertContinuationModel(request.messages, this.name, this.model);
    const limits = ANTHROPIC_MODELS[this.model];
    const adaptive = 'adaptiveThinking' in limits && limits.adaptiveThinking;
    if (!adaptive && request.reasoningEffort != null) {
      // Legacy models retain their existing disabled-thinking interface.
      throw badRequest('Anthropic reasoning is unavailable on this message interface');
    }
    const maxTokens = request.maxTokens ?? Math.min(16000, limits.maxOutputTokens);
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > limits.maxOutputTokens) {
      throw badRequest('Anthropic maxTokens is outside the model operating limit');
    }
    const native = request.tools?.length ? nativeTools(request.tools) : undefined;
    const thinking: Anthropic.ThinkingConfigParam = adaptive ? { type: 'adaptive', display: 'omitted' } : { type: 'disabled' };
    const effort = adaptive ? request.reasoningEffort ?? 'low' : undefined;
    const configuration = JSON.stringify({ tools: native, thinking, effort });
    const deferred = new Set((native ?? []).filter((tool) => tool.defer_loading).map((tool) => tool.name));
    const converted = nativeMessages(request.messages, deferred, (message, prefix) => {
      const handle = message.providerContinuation;
      if (!handle) {
        // Public transcripts cannot resume a signed tool turn. Refuse instead
        // of inventing unsigned history after serialization or compaction.
        if (adaptive && message.toolCalls?.length) throw new ProviderContinuationError();
        return [];
      }
      const state = this.continuations.get(handle);
      const calls = JSON.stringify((message.toolCalls ?? []).map(({ id, name }) => ({ id, name })));
      if (!state || state.prefix !== prefix || state.configuration !== configuration || state.text !== message.content || state.calls !== calls) {
        throw new ProviderContinuationError();
      }
      return structuredClone(state.content) as Anthropic.ContentBlockParam[];
    }, this.promptCaching);
    const body: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model, max_tokens: maxTokens, messages: converted.messages,
      thinking,
      ...(effort ? { output_config: { effort } } : {}),
      ...(converted.system.length ? { system: converted.system } : {}),
      ...(this.promptCaching ? { cache_control: { type: 'ephemeral' } } : {}),
    };
    if (request.tools?.length) {
      body.tools = native;
      if ('forcedTools' in limits && !limits.forcedTools && request.toolChoice === 'required') throw badRequest('This Anthropic model does not support forced tool use');
      if (request.toolChoice) body.tool_choice = { type: request.toolChoice === 'required' ? 'any' : request.toolChoice };
    } else if (request.toolChoice === 'required') throw badRequest('Required tool choice requires tools');
    if (limits.supportsTemperature && typeof request.temperature === 'number') body.temperature = request.temperature;

    let response: Anthropic.Message;
    try {
      const counted = await this.client.messages.countTokens({
        model: body.model, messages: body.messages,
        ...(body.system ? { system: body.system } : {}),
        ...(body.tools ? { tools: body.tools } : {}),
        ...(body.tool_choice ? { tool_choice: body.tool_choice } : {}),
        ...(body.cache_control ? { cache_control: body.cache_control } : {}),
        thinking: body.thinking,
      }, { signal: request.signal, maxRetries: 0 });
      if (!Number.isSafeInteger(counted.input_tokens) || counted.input_tokens < 0) {
        throw new ProviderError(this.name, 'server', 'Anthropic token count was invalid');
      }
      if (counted.input_tokens + maxTokens > this.contextWindowTokens) {
        throw badRequest('Anthropic input exceeds the local model context ceiling');
      }
      if (request.signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
      response = request.textStream
        ? await this.streamed(body, request.textStream, request.signal)
        : await this.client.messages.create(body, { signal: request.signal, maxRetries: 0 });
    } catch (error) {
      if (request.signal?.aborted || error instanceof Anthropic.APIUserAbortError) {
        throw new DOMException('Request aborted', 'AbortError');
      }
      if (error instanceof Anthropic.APIConnectionTimeoutError) {
        throw new ProviderError(this.name, 'timeout', 'Anthropic request timed out');
      }
      if (error instanceof Anthropic.APIConnectionError) {
        throw new ProviderError(this.name, 'network', 'Anthropic connection failed');
      }
      if (error instanceof Anthropic.APIError) {
        // Body/message can echo user text or credentials; retain only typed facts.
        throw new ProviderError(this.name, kindForStatus(error.status ?? 500),
          `Anthropic API error (${error.status ?? 'unknown'})`, error.status,
          parseRetryAfter(error.headers?.get('retry-after'), Date.now()));
      }
      throw error;
    }
    const text = response.content.filter((block): block is Anthropic.TextBlock => block.type === 'text').map((block) => block.text);
    const toolCalls = response.content.filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use').map((block) => {
      if (!block.input || typeof block.input !== 'object' || Array.isArray(block.input)) {
        throw new ProviderError(this.name, 'server', 'Anthropic returned malformed tool input');
      }
      return { id: block.id, name: block.name, args: block.input as Record<string, unknown> };
    });
    const cacheCreationInputTokens = response.usage.cache_creation_input_tokens ?? 0;
    const cacheReadInputTokens = response.usage.cache_read_input_tokens ?? 0;
    const promptTokens = response.usage.input_tokens + cacheCreationInputTokens + cacheReadInputTokens;
    const completionTokens = response.usage.output_tokens;
    const result: ChatResponse = {
      content: text.length ? text.join('\n') : null,
      toolCalls, wantsTools: response.stop_reason === 'tool_use' || toolCalls.length > 0,
      finishReason: response.stop_reason ?? 'stop', model: response.model,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, cacheCreationInputTokens, cacheReadInputTokens },
    };
    if (adaptive && (toolCalls.length || response.content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking'))) {
      const handle: ProviderContinuation = Object.freeze({
        providerId: this.name, modelId: this.model,
        toJSON(): never { throw new ProviderContinuationError(); },
      });
      this.continuations.set(handle, {
        prefix: JSON.stringify({ system: converted.system, messages: converted.messages }), configuration,
        content: structuredClone(response.content), text: result.content,
        calls: JSON.stringify(toolCalls.map(({ id, name }) => ({ id, name }))),
      });
      Object.defineProperty(result, 'providerContinuation', { value: handle });
    }
    return result;
  }

  /**
   * The same message as `create`, streamed. Text deltas go out as they arrive, with the newline `chat()` joins
   * separate text blocks with, so the streamed text ends equal to the response's content. Tool input is never
   * streamed: it is read from the finished message only.
   */
  private async streamed(body: Anthropic.MessageCreateParamsNonStreaming, textStream: ChatTextStream, signal: AbortSignal | undefined): Promise<Anthropic.Message> {
    const stream = this.client.messages.stream(body, { signal, maxRetries: 0 });
    let sink: ChatTextSink | undefined;
    let textBlocks = 0;
    stream.on('streamEvent', (event) => {
      if (event.type === 'content_block_start' && event.content_block.type === 'text') {
        textBlocks += 1;
        if (textBlocks > 1 && sink) sink.delta('\n');
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text) {
        sink ??= textStream.open();
        sink.delta(event.delta.text);
      }
    });
    const message = await stream.finalMessage();
    sink?.end();
    return message;
  }
}
