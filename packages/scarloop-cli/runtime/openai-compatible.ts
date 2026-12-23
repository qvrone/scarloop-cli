// A model behind any OpenAI-compatible chat endpoint (a local llama-server or vLLM, a hosted gateway), chosen with
// /login. It is only a model: every tool call it proposes still meets the same gate, read-back and signed audit.
// Shaped like SarvamProvider (libs/agent-runtime/src/providers/sarvam.ts) without Sarvam's model catalogue, API
// versions or reasoning field: the person names the endpoint and its model ids, and nothing here guesses either.
//
// - The key travels only in the Authorization header of a request to the base URL the person typed (https, or http on
//   this computer only: checked again here, not only at /login). Redirects are refused, so the key never follows one.
// - A response without token counts is refused: a call's cost is never guessed (the same rule as Sarvam's stream).
// - Dotted tool names (file.read) go on the wire through the same codec Sarvam v2 uses; the gate only sees real names.
import type { ChatRequest, ChatResponse, LLMProvider, ProviderToolCall } from '../../../libs/agent-runtime/src/providers/types.js';
import { toolNameCodec } from '../../../libs/agent-runtime/src/providers/tool-wire-names.js';
import { assertContinuationModel, kindForFetchFailure, kindForStatus, parseRetryAfter, ProviderError } from '../../../libs/agent-runtime/src/providers/errors.js';

export const OPENAI_COMPATIBLE = 'openai-compatible';
/** One call's longest wait, end to end (a local model on a laptop can be slow; a wedged one still ends). */
export const OPENAI_COMPATIBLE_TIMEOUT_MS = 10 * 60_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** The base URL as it will be used, or an error message: https anywhere, http only on this computer; no credentials, query or fragment. */
export function checkEndpoint(raw: unknown): { url: string } | { error: string } {
  if (typeof raw !== 'string' || raw.length > 300) return { error: 'the endpoint must be a URL of at most 300 characters' };
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { error: 'the endpoint is not a URL' }; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) return { error: 'the endpoint must use https (http only on this computer: 127.0.0.1 or localhost)' };
  if (u.username || u.password) return { error: 'the endpoint must not carry a user name or password (the key is asked for separately)' };
  if (u.search || u.hash) return { error: 'the endpoint must not have a query or fragment' };
  return { url: u.toString().replace(/\/+$/, '') };
}

export interface OpenAICompatibleOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface WireCall { id?: string; function?: { name?: string; arguments?: string } }
interface Wire {
  model?: string;
  choices?: Array<{ finish_reason?: string | null; message?: { content?: string | null; tool_calls?: WireCall[] } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: unknown } | null };
}

function parseArgs(raw: string | undefined): { args: Record<string, unknown>; error?: string } {
  if (!raw || !raw.trim()) return { args: {} };
  const broken = { args: {}, error: 'your arguments were not valid JSON (a JSON object was expected), so the tool was not run; call it again with a complete JSON object' };
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { args: parsed as Record<string, unknown> } : broken;
  } catch {
    return broken;
  }
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = OPENAI_COMPATIBLE;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly transport: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenAICompatibleOptions) {
    if (!options.apiKey) throw new Error('OpenAICompatibleProvider requires an apiKey');
    const checked = checkEndpoint(options.baseUrl);
    if ('error' in checked) throw new ProviderError(OPENAI_COMPATIBLE, 'bad_request', checked.error);
    if (typeof options.model !== 'string' || !/^[A-Za-z0-9._:/@-]{1,128}$/.test(options.model)) throw new ProviderError(OPENAI_COMPATIBLE, 'bad_request', 'the model id is not valid');
    this.apiKey = options.apiKey;
    this.baseUrl = checked.url;
    this.model = options.model;
    this.transport = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? OPENAI_COMPATIBLE_TIMEOUT_MS;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    assertContinuationModel(request.messages, this.name, this.model);
    const names = toolNameCodec([
      ...(request.tools ?? []).map((t) => t.name),
      ...request.messages.flatMap((m) => [...(m.toolCalls ?? []).map((tc) => tc.name), ...(m.name ? [m.name] : [])]),
    ]);
    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map((m) => ({
        role: m.role, content: m.content,
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        ...(m.name ? { name: names.toWire(m.name) } : {}),
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: names.toWire(tc.name), arguments: JSON.stringify(tc.args) } })) } : {}),
      })),
    };
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({ type: 'function', function: { name: names.toWire(t.name), description: t.description, parameters: t.parameters } }));
      if (request.toolChoice) body.tool_choice = request.toolChoice;
    }
    if (typeof request.temperature === 'number') body.temperature = request.temperature;
    if (typeof request.maxTokens === 'number') body.max_tokens = request.maxTokens;

    const limit = new AbortController();
    const deadline = setTimeout(() => limit.abort(new DOMException('endpoint deadline', 'TimeoutError')), this.timeoutMs);
    deadline.unref?.();
    const signal = request.signal ? AbortSignal.any([request.signal, limit.signal]) : limit.signal;
    let response: Response;
    let data: Wire;
    try {
      try {
        response = await this.transport(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal,
        });
      } catch (error) {
        const kind = kindForFetchFailure(error);
        if (kind === null) throw error;
        throw new ProviderError(this.name, kind, `endpoint ${kind}: request did not complete`, undefined, undefined, error);
      }
      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        let detail = raw;
        try { detail = JSON.parse(raw)?.error?.message ?? raw; } catch { /* not JSON */ }
        // The key is never part of the message: only the status and the server's own words, cut short.
        throw new ProviderError(this.name, kindForStatus(response.status), `endpoint error (${response.status}): ${String(detail).slice(0, 300)}`,
          response.status, parseRetryAfter(response.headers.get('retry-after'), Date.now()));
      }
      try { data = (await response.json()) as Wire; } catch { throw new ProviderError(this.name, 'server', 'the endpoint answered with something that is not JSON'); }
    } finally {
      clearTimeout(deadline);
    }
    const u = data.usage;
    if (!u || !Number.isSafeInteger(u.prompt_tokens) || !Number.isSafeInteger(u.completion_tokens)) {
      throw new ProviderError(this.name, 'bad_request', 'the endpoint reported no token usage; the call\'s cost is unknown, so it is refused');
    }
    const choice = data.choices?.[0];
    const message = choice?.message ?? {};
    const toolCalls: ProviderToolCall[] = (message.tool_calls ?? []).map((tc, i) => {
      const parsed = parseArgs(tc.function?.arguments);
      return { id: tc.id ?? `call_${i}`, name: names.fromWire(String(tc.function?.name ?? '')), args: parsed.args, ...(parsed.error ? { argsError: parsed.error } : {}) };
    });
    const cached = u.prompt_tokens_details?.cached_tokens;
    return {
      content: message.content ?? null,
      toolCalls,
      wantsTools: choice?.finish_reason === 'tool_calls' || toolCalls.length > 0,
      finishReason: choice?.finish_reason ?? 'stop',
      usage: {
        promptTokens: u.prompt_tokens!, completionTokens: u.completion_tokens!,
        totalTokens: Number.isSafeInteger(u.total_tokens) ? u.total_tokens! : u.prompt_tokens! + u.completion_tokens!,
        ...(typeof cached === 'number' && Number.isSafeInteger(cached) && cached >= 0 && cached <= u.prompt_tokens! ? { cacheReadInputTokens: cached } : {}),
      },
      model: data.model ?? this.model,
    };
  }
}

/**
 * P7 models.json: a context window the person set for a model. A request that would not fit (its text over 4
 * characters a token, plus the room it asks for its answer) is refused before it is sent, with the numbers, so the run
 * ends with a clear reason instead of the endpoint's. The count is an estimate and is named one.
 */
export function withContextWindow(provider: LLMProvider, modelId: string, windowTokens: number): LLMProvider {
  const guarded: LLMProvider = {
    name: provider.name,
    ...(provider.supportsDeferredTools ? { supportsDeferredTools: true } : {}),
    async chat(request: ChatRequest) {
      const chars = JSON.stringify(request.messages).length + JSON.stringify(request.tools ?? []).length;
      const about = Math.ceil(chars / 4) + (request.maxTokens ?? 0);
      if (about > windowTokens) {
        throw new ProviderError(provider.name, 'bad_request', `the request (about ${about.toLocaleString('en-US')} tokens) does not fit the context window set for ${modelId} in models.json (${windowTokens.toLocaleString('en-US')} tokens)`);
      }
      return provider.chat(request);
    },
  };
  return guarded;
}
