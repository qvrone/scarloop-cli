/**
 * How big one model request is, by part.
 *
 * Sizes are characters (UTF-16 length), not tokens: the provider reports one
 * token count for the whole prompt and no tokenizer is guessed here. The parts
 * say where the prompt's size comes from (system prompt, tool schemas, history,
 * tool results), which is what a cache-friendly prompt (M2) has to shrink.
 *
 * Counts only, never content: the result goes on a trace span.
 */
import type { ChatRequest } from '../providers/types.js';

export interface PromptParts {
  systemChars: number;
  userChars: number;
  assistantChars: number;
  /** `tool` role messages: the tool results the model reads back. */
  toolResultChars: number;
  /** The JSON of the arguments on assistant tool calls. */
  toolCallChars: number;
  /** The JSON of each tool's name, description and parameters. */
  toolSchemaChars: number;
  messages: number;
  tools: number;
}

/** Throws only on an unserialisable tool schema or arguments (a cycle); the caller drops the parts then. */
export function measurePromptParts(request: Pick<ChatRequest, 'messages' | 'tools'>): PromptParts {
  const parts: PromptParts = {
    systemChars: 0, userChars: 0, assistantChars: 0, toolResultChars: 0, toolCallChars: 0, toolSchemaChars: 0,
    messages: request.messages.length, tools: request.tools?.length ?? 0,
  };
  for (const message of request.messages) {
    const chars = typeof message.content === 'string' ? message.content.length : 0;
    if (message.role === 'system') parts.systemChars += chars;
    else if (message.role === 'user') parts.userChars += chars;
    else if (message.role === 'assistant') parts.assistantChars += chars;
    else parts.toolResultChars += chars;
    for (const call of message.toolCalls ?? []) parts.toolCallChars += JSON.stringify(call.args ?? {}).length;
  }
  for (const tool of request.tools ?? []) {
    parts.toolSchemaChars += JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length;
  }
  return parts;
}

/** The span attribute for each part. */
export const PROMPT_PART_ATTRIBUTES: Readonly<Record<keyof PromptParts, string>> = Object.freeze({
  systemChars: 'scarloop.prompt.system_chars',
  userChars: 'scarloop.prompt.user_chars',
  assistantChars: 'scarloop.prompt.assistant_chars',
  toolResultChars: 'scarloop.prompt.tool_result_chars',
  toolCallChars: 'scarloop.prompt.tool_call_chars',
  toolSchemaChars: 'scarloop.prompt.tool_schema_chars',
  messages: 'scarloop.prompt.messages',
  tools: 'scarloop.prompt.tools',
});
