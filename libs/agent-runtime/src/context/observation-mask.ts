import type { ChatMessage } from '../providers/types.js';

export interface ObservationMaskOptions {
  /** How many most-recent tool observations stay verbatim. */
  keepLast: number;
  /**
   * Also keep more recent observations while their bodies fit in this many characters together (at least `keepLast`
   * are kept either way). Twenty small files read in two steps stay visible; a few huge ones are still cut. Absent:
   * the count alone decides (2026-11-12: a coding run that read 20 files in two steps lost the first 10 to a count
   * of 12 and re-read them until its steps ran out).
   */
  keepChars?: number;
}

/**
 * Keep tool *calls* (assistant turns) intact; replace older tool *results*
 * with a stub. Matches arXiv:2508.21433 (observation masking).
 *
 * Results the model has not been shown yet (every tool message after the last
 * assistant turn) are never masked, whatever `keepLast` says. A step with two
 * tool calls produces two tool messages; counting messages masked the first
 * before the model had read it.
 */
export function maskOldObservations(
  messages: ChatMessage[],
  options: ObservationMaskOptions = { keepLast: 1 },
): ChatMessage[] {
  const keepLast = Math.max(0, options.keepLast);
  const toolIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') toolIndexes.push(i);
  }
  if (toolIndexes.length <= keepLast) return messages;
  // Newest first: the count keeps keepLast; the character budget may keep more, while they fit.
  const byBudget: number[] = [];
  if (options.keepChars !== undefined) {
    let used = 0;
    for (let k = toolIndexes.length - 1; k >= 0; k--) {
      const len = messages[toolIndexes[k]!]!.content?.length ?? 0;
      if (used + len > options.keepChars) break;
      used += len;
      byBudget.push(toolIndexes[k]!);
    }
  }

  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') { lastAssistant = i; break; }
  }
  const keep = new Set([
    ...(keepLast > 0 ? toolIndexes.slice(-keepLast) : []),
    ...byBudget,
    ...toolIndexes.filter((i) => i > lastAssistant),
  ]);
  if (keep.size === toolIndexes.length) return messages;
  return messages.map((message, index) => {
    if (message.role !== 'tool' || keep.has(index)) return message;
    const chars = message.content?.length ?? 0;
    return {
      ...message,
      content: `[omitted observation name=${message.name ?? 'tool'} chars=${chars} call=${message.toolCallId ?? ''}]`,
    };
  });
}
