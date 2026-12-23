import type {
  ChatRequest, ChatResponse, ChatTextStream, LLMProvider, ProviderToolCall,
} from './types.js';
import { SAME_NAMES, toolNameCodec } from './tool-wire-names.js';
import { longRunningFetch } from './long-running-fetch.js';
import { assertContinuationModel, kindForFetchFailure, kindForStatus, parseRetryAfter, ProviderError } from './errors.js';

/**
 * Sarvam AI chat provider.
 *
 * OpenAI-compatible, so `tools` / `tool_choice` follow the standard shape and
 * tool calls come back on `message.tool_calls` with `finish_reason: 'tool_calls'`.
 *
 * Sarvam's own models use v1; verified hosted beta models use v2. Both use
 * the configured Sarvam key and billing account.
 *
 * `sarvam-m` is **deprecated** and rejected by the API. Anything still sending it
 * is failing — see apps/backend-api/src/services/SarvamClient.ts.
 */

/** Every chat model in the catalogue supports tool calling. */
export type SarvamModel =
  | 'sarvam-105b'
  | 'sarvam-105b-conversations'
  | 'deepseekv4.1-flash'
  | 'deepseekv4.1-flash-1017'
  | 'deepseekv4.1-flash-1017-interactive'
  | 'gemma4'
  | 'glm5.3'
  | 'glm5.3-flash';

/**
 * Verified model routes. Prices are supplied by the owner in ModelPriceTable;
 * model support does not imply configured credentials or a known price.
 */
export const SARVAM_MODELS: Record<SarvamModel, {
  tools: boolean;
  apiVersion: 'v1' | 'v2';
  notes: string;
}> = {
  'sarvam-105b': {
    tools: true,
    apiVersion: 'v1',
    notes: 'Default tool-capable model. Reasoning, prompt caching, 128K context.',
  },
  'sarvam-105b-conversations': {
    tools: true,
    apiVersion: 'v1',
    notes: 'Dialogue tuned for realtime voice. Prompt caching, 128K context.',
  },
  'deepseekv4.1-flash': {
    tools: true,
    apiVersion: 'v2',
    notes: 'Hosted beta model; requires v2 access on the configured key.',
  },
  'glm5.3': {
    tools: true,
    apiVersion: 'v2',
    notes: 'Hosted beta model; requires v2 access on the configured key.',
  },
  gemma4: { tools: true, apiVersion: 'v2', notes: 'Hosted beta model; requires v2 access on the configured key.' },
  // Added 2026-11-09 from Sarvam's v2 model table; both answered a live call on our key.
  'deepseekv4.1-flash-1017': { tools: true, apiVersion: 'v2', notes: 'Serverless. Current ID for DeepSeek V4.1 Flash on Sarvam.' },
  'deepseekv4.1-flash-1017-interactive': { tools: true, apiVersion: 'v2', notes: 'Serverless. Faster-serving DeepSeek V4.1 Flash 1017 at a higher price.' },
  'glm5.3-flash': { tools: true, apiVersion: 'v2', notes: 'Serverless. Cheapest chat model on Sarvam (below sarvam-105b).' },
};

/**
 * The one default chat model. Any caller that does not deliberately choose a
 * model uses this name, not a literal of its own: `sarvam-m` stayed in about
 * ten places after the API stopped accepting it, because each caller had its
 * own copy. `sarvam-models.spec.ts` (backend-api) fails on any model literal
 * outside {@link SARVAM_MODELS}.
 *
 * sarvam-105b has reasoning on server-side by default. A caller that posts to
 * the API directly must send `reasoning_effort: null`, or a small `max_tokens`
 * is spent on thinking and the reply is empty (HTTP 200, `content: null`,
 * measured 2026-10-14).
 */
// Owner 2026-11-12: "use deepseek as the default model" (was sarvam-105b). One constant: every default reads it.
export const DEFAULT_SARVAM_CHAT_MODEL: SarvamModel = 'deepseekv4.1-flash-1017';

export function isSarvamModel(id: unknown): id is SarvamModel {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(SARVAM_MODELS, id);
}

/**
 * For a model id that came from stored config (a saved flow node, say) rather
 * than code: a catalogue id is kept, anything else (`sarvam-m`, the provider
 * label `sarvam`, empty) becomes the default. Sending an unknown id is a
 * guaranteed HTTP 400, so the caller should record which model actually ran.
 */
export function resolveSarvamChatModel(requested: unknown): SarvamModel {
  return isSarvamModel(requested) ? requested : DEFAULT_SARVAM_CHAT_MODEL;
}

export interface SarvamProviderOptions {
  apiKey: string;
  /**
   * A verified catalogue id. Runtime strings are checked before dispatch.
   */
  model?: SarvamModel | (string & {});
  baseUrl?: string;
  /**
   * Defaults to `null` — thinking off.
   *
   * Sarvam bills reasoning as completion tokens and has it on server-side by
   * default, so leaving it alone is a silent cost multiplier that can also
   * consume the whole token budget before producing any visible content.
   * Turn it on per call where the reasoning is actually worth paying for.
   */
  reasoningEffort?: 'low' | 'medium' | 'high' | null;
  /**
   * The transport. Defaults to the global `fetch` for v1 (voice: unchanged) and to
   * `longRunningFetch` for v2, whose reasoning models can send nothing for
   * minutes. Node's own fetch gives up after 300 s of silence.
   */
  fetch?: typeof fetch;
  /**
   * v2 only: the longest one call may take, end to end. Default 20 minutes.
   * v1 calls get no deadline from the provider; the caller's signal decides.
   */
  v2TimeoutMs?: number;
}

/** Long enough for a reasoning model on a large prompt; short enough that a wedged call still ends. */
export const DEFAULT_SARVAM_V2_TIMEOUT_MS = 20 * 60_000;

interface SarvamToolCallWire {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

/** The subset of the OpenAI-compatible response this provider reads. */
interface SarvamChatWire {
  model?: string;
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: string | null; tool_calls?: SarvamToolCallWire[] };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /** OpenAI-compatible: input tokens served from the prompt cache, part of `prompt_tokens`. */
    prompt_tokens_details?: { cached_tokens?: unknown } | null;
  };
}

/**
 * The cached input tokens Sarvam reported, or undefined when it reported none
 * (M1, ceb3d995b9). Missing is not zero: a response without the field says
 * nothing about the cache, so it must not be recorded as "nothing cached". A
 * value that is not a whole number within the prompt is treated as missing.
 */
export function readCachedTokens(usage: SarvamChatWire['usage']): number | undefined {
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  const prompt = usage?.prompt_tokens ?? 0;
  return typeof cached === 'number' && Number.isSafeInteger(cached) && cached >= 0 && cached <= prompt ? cached : undefined;
}

export class SarvamProvider implements LLMProvider {
  readonly name = 'sarvam';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly apiVersion: 'v1' | 'v2';
  private readonly reasoningEffort?: 'low' | 'medium' | 'high' | null;
  private readonly transport: typeof fetch;
  private readonly v2TimeoutMs: number;
  /**
   * Set when a streamed answer came back without its token counts. A call's cost is never guessed, so that call fails
   * and this instance stops asking for a stream.
   */
  private streamUsageMissing = false;

  constructor(options: SarvamProviderOptions) {
    if (!options.apiKey) throw new Error('SarvamProvider requires an apiKey');
    this.apiKey = options.apiKey;
    // sarvam-105b remains the configured default. Explicit model choice is
    // validated here; the multi-provider registry never normalizes an ID.
    this.model = options.model ?? DEFAULT_SARVAM_CHAT_MODEL;
    if (!isSarvamModel(this.model)) throw new ProviderError(this.name, 'bad_request', `Unknown Sarvam model: ${this.model}`);
    this.apiVersion = SARVAM_MODELS[this.model].apiVersion;
    this.baseUrl = (options.baseUrl ?? 'https://api.sarvam.ai').replace(/\/$/, '');
    this.reasoningEffort = options.reasoningEffort;
    this.transport = options.fetch ?? (this.apiVersion === 'v2' ? longRunningFetch : ((url, init) => fetch(url, init)));
    this.v2TimeoutMs = options.v2TimeoutMs ?? DEFAULT_SARVAM_V2_TIMEOUT_MS;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    assertContinuationModel(request.messages, this.name, this.model);
    // v2 rejects dots in tool names; v1 accepts them and is sent unchanged (tool-wire-names.ts).
    const names = this.apiVersion === 'v2'
      ? toolNameCodec([
          ...(request.tools ?? []).map((t) => t.name),
          ...request.messages.flatMap((m) => [...(m.toolCalls ?? []).map((tc) => tc.name), ...(m.name ? [m.name] : [])]),
        ])
      : SAME_NAMES;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        ...(m.name ? { name: names.toWire(m.name) } : {}),
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: names.toWire(tc.name), arguments: JSON.stringify(tc.args) },
              })),
            }
          : {}),
      })),
    };

    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: { name: names.toWire(t.name), description: t.description, parameters: t.parameters },
      }));
      // Sarvam rejects tool_choice when the tools list is empty, so it is only
      // ever sent alongside tools.
      if (request.toolChoice) body.tool_choice = request.toolChoice;
    }

    if (typeof request.temperature === 'number') body.temperature = request.temperature;
    if (typeof request.maxTokens === 'number') body.max_tokens = request.maxTokens;

    // Always sent, and off unless asked for.
    //
    // Sarvam has thinking on by default and bills reasoning as completion
    // tokens. Measured against sarvam-105b with the same prompt: reasoning off
    // returned "OK" in 3 completion tokens; reasoning on consumed the entire
    // 300-token budget on thinking and returned an EMPTY string. Leaving this
    // unset is therefore both ~100x the cost and a silently broken response.
    const effort =
      request.reasoningEffort !== undefined ? request.reasoningEffort : this.reasoningEffort;
    body.reasoning_effort = effort ?? null;

    // Stream only when asked, and ask for the token counts with it (the OpenAI-compatible `include_usage`).
    const textStream = request.textStream && !this.streamUsageMissing ? request.textStream : undefined;
    if (textStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }

    // The model catalogue fixes its API version, never a caller-supplied route.
    let response: Response;
    // v1 (voice): the caller's signal only, as before. v2: also the provider's own long deadline,
    // whose TimeoutError reads as `timeout`; a caller abort still reads as cancellation.
    let signal = request.signal;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (this.apiVersion === 'v2') {
      const limit = new AbortController();
      deadline = setTimeout(() => limit.abort(new DOMException('Sarvam v2 deadline', 'TimeoutError')), this.v2TimeoutMs);
      deadline.unref?.();
      signal = request.signal ? AbortSignal.any([request.signal, limit.signal]) : limit.signal;
    }
    try {
      response = await this.transport(`${this.baseUrl}/${this.apiVersion}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      // An abort is the run being stopped, not a provider fault: it goes up
      // untouched so cancellation is still recognised as cancellation.
      clearTimeout(deadline);
      const kind = kindForFetchFailure(error);
      if (kind === null) throw error;
      throw new ProviderError(this.name, kind, `Sarvam API ${kind}: request did not complete`, undefined, undefined, error);
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      clearTimeout(deadline);
      let detail = raw;
      try {
        detail = JSON.parse(raw)?.error?.message ?? raw;
      } catch {
        /* not JSON — use the raw body */
      }
      // The key must never reach the caller, a log, or a trace.
      throw new ProviderError(
        this.name,
        kindForStatus(response.status),
        `Sarvam API error (${response.status}): ${detail}`,
        response.status,
        parseRetryAfter(response.headers.get('retry-after'), Date.now()),
      );
    }

    let data: SarvamChatWire;
    try {
      // A server that ignores `stream` answers with plain JSON: read it as before (its text then arrives whole).
      const streamed = (response.headers.get('content-type') ?? '').includes('text/event-stream');
      data = textStream && streamed
        ? await this.readStream(response, textStream, request.signal)
        : (await response.json()) as SarvamChatWire;
    } finally {
      clearTimeout(deadline);
    }
    const choice = data.choices?.[0];
    const message = choice?.message ?? {};
    const rawToolCalls: SarvamToolCallWire[] = message.tool_calls ?? [];

    const toolCalls: ProviderToolCall[] = rawToolCalls.map((tc) => {
      // Arguments arrive as a JSON string. A malformed one is the model's fault, not the caller's, so it does not throw
      // mid-loop; it is marked (`argsError`) so the loop tells the model, and never runs the call with empty arguments.
      const parsed = parseArgs(tc.function?.arguments);
      return {
        id: tc.id,
        name: tc.function?.name === undefined ? tc.function?.name : names.fromWire(tc.function.name),
        args: parsed.args,
        ...(parsed.error ? { argsError: parsed.error } : {}),
      };
    });

    const cachedTokens = readCachedTokens(data.usage);
    return {
      content: message.content ?? null,
      toolCalls,
      wantsTools: choice?.finish_reason === 'tool_calls' || toolCalls.length > 0,
      finishReason: choice?.finish_reason ?? 'stop',
      usage: {
        promptTokens: data.usage?.prompt_tokens ?? 0,
        completionTokens: data.usage?.completion_tokens ?? 0,
        totalTokens: data.usage?.total_tokens ?? 0,
        ...(cachedTokens !== undefined ? { cacheReadInputTokens: cachedTokens } : {}),
      },
      model: data.model ?? this.model,
    };
  }

  /**
   * A streamed answer, assembled into the same wire shape as the plain JSON one so the rest of `chat()` is unchanged.
   * Text deltas go to the stream as they arrive; tool calls are only ever read from the whole answer.
   */
  private async readStream(response: Response, textStream: ChatTextStream, signal: AbortSignal | undefined): Promise<SarvamChatWire> {
    if (!response.body) throw new ProviderError(this.name, 'server', 'Sarvam stream had no body');
    let model: string | undefined;
    let content: string | null = null;
    let finish: string | undefined;
    let usage: SarvamChatWire['usage'];
    let done = false;
    const calls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> = [];
    let sink: ReturnType<ChatTextStream['open']> | undefined;
    try {
      for await (const data of sseData(response.body)) {
        if (data.trim() === '[DONE]') { done = true; break; }
        let chunk: SarvamStreamChunk;
        try {
          chunk = JSON.parse(data) as SarvamStreamChunk;
        } catch {
          throw new ProviderError(this.name, 'server', 'Sarvam stream sent a frame that is not JSON');
        }
        if (chunk.error) {
          const detail = typeof chunk.error === 'string' ? chunk.error : chunk.error.message ?? 'unknown';
          throw new ProviderError(this.name, 'server', `Sarvam stream error: ${detail}`);
        }
        if (chunk.model) model = chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        if (typeof delta?.content === 'string' && delta.content) {
          content = (content ?? '') + delta.content;
          sink ??= textStream.open();
          sink.delta(delta.content);
        }
        for (const part of delta?.tool_calls ?? []) {
          const at = part.index ?? calls.length;
          const call = (calls[at] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (part.id) call.id = part.id;
          if (part.type) call.type = part.type;
          if (part.function?.name) call.function.name += part.function.name;
          if (part.function?.arguments) call.function.arguments += part.function.arguments;
        }
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const kind = kindForFetchFailure(error);
      if (kind === null || signal?.aborted) throw error;
      throw new ProviderError(this.name, kind, `Sarvam API ${kind}: the stream was cut`, undefined, undefined, error);
    }
    // A stream that stopped before it said it was finished is a cut connection, not a short answer.
    if (!done && finish === undefined) throw new ProviderError(this.name, 'network', 'Sarvam API network: the stream ended early');
    if (!usage) {
      this.streamUsageMissing = true;
      throw new ProviderError(this.name, 'bad_request', 'Sarvam stream reported no token usage; its cost is unknown, so the call is refused and this provider stops streaming');
    }
    sink?.end();
    return {
      ...(model ? { model } : {}),
      choices: [{ finish_reason: finish ?? 'stop', message: { content, tool_calls: calls.filter(Boolean) } }],
      usage,
    };
  }
}

/** One OpenAI-compatible stream chunk, the subset read here. */
interface SarvamStreamChunk {
  model?: string;
  error?: { message?: string } | string;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
  usage?: SarvamChatWire['usage'] | null;
}

/** Each `data:` payload of an SSE body, in order. Frames may be split anywhere across chunks. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames = function* (final: boolean): Generator<string> {
    buffer = buffer.replace(/\r\n/g, '\n');
    let end = buffer.indexOf('\n\n');
    while (end >= 0 || (final && buffer.trim())) {
      const frame = end >= 0 ? buffer.slice(0, end) : buffer;
      buffer = end >= 0 ? buffer.slice(end + 2) : '';
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(line.startsWith('data: ') ? 6 : 5)).join('\n');
      if (data) yield data;
      end = buffer.indexOf('\n\n');
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      yield* frames(false);
    }
    buffer += decoder.decode();
    yield* frames(true);
  } finally {
    reader.releaseLock();
  }
}

/**
 * A SarvamProvider that is built on the first `chat()`, not at construction.
 *
 * The agent runtime holds a provider from the moment it is assembled, but not
 * every path through it calls a model: executing an already-approved tool,
 * or reading the tool surface, goes through the governed ToolGateway alone.
 * An eager provider refused to construct without a key and so took those
 * deterministic paths down with it. This one resolves its options — the key
 * included — when a model is actually needed, and fails THEN with the same
 * refusal. It never invents a key.
 */
export class LazySarvamProvider implements LLMProvider {
  readonly name = 'sarvam';
  private inner: SarvamProvider | null = null;

  constructor(private readonly resolveOptions: () => Partial<SarvamProviderOptions>) {}

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (!this.inner) {
      const options = this.resolveOptions();
      if (!options.apiKey) throw new Error('SARVAM_API_KEY is not set — the agent cannot reach a model');
      this.inner = new SarvamProvider({ ...options, apiKey: options.apiKey });
    }
    return this.inner.chat(request);
  }
}

/** Empty means a call with no arguments; anything else must be a JSON object, or the call is marked broken. */
function parseArgs(raw: string | undefined): { args: Record<string, unknown>; error?: string } {
  if (!raw || !raw.trim()) return { args: {} };
  const broken = {
    args: {},
    error: 'your arguments were not valid JSON (a JSON object was expected), so the tool was not run; call it again with a complete JSON object',
  };
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { args: parsed as Record<string, unknown> } : broken;
  } catch {
    return broken;
  }
}
