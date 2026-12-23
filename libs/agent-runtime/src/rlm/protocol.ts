/**
 * Parses a REPL cell's stdout into sub-call requests.
 *
 * The cell is untrusted model code. Its stdout is data: a line becomes a request only if it starts with
 * `SUBCALL_PREFIX` and its JSON validates. Everything else is ignored, and malformed request lines are reported
 * as `BAD_REQUEST` so the next cell can see them. Nothing here executes anything.
 */
import { RLM_LIMITS } from './limits.js';

export const SUBCALL_PREFIX = '@@RLM-SUBCALL ';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** `recursive`: RLM.rlm asked for a child RLM (its own REPL and budget share), not a plain helper question. */
export interface SubcallRequest { id: string; prompt: string; context: string; recursive?: boolean }
export interface ParsedCell {
  subcalls: SubcallRequest[];
  badRequests: Array<{ id: string | null; reason: string }>;
  /** Stdout as the model may see it: truncated to `cellOutputCharsToModel`. */
  modelOutput: string;
  truncated: boolean;
}

export function parseCellOutput(stdout: string): ParsedCell {
  const subcalls: SubcallRequest[] = [];
  const badRequests: ParsedCell['badRequests'] = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(SUBCALL_PREFIX)) continue;
    const parsed = parseRequest(line.slice(SUBCALL_PREFIX.length));
    if ('reason' in parsed) badRequests.push(parsed);
    else subcalls.push(parsed);
  }
  const truncated = stdout.length > RLM_LIMITS.cellOutputCharsToModel;
  const modelOutput = truncated ? stdout.slice(0, RLM_LIMITS.cellOutputCharsToModel) : stdout;
  return { subcalls, badRequests, modelOutput, truncated };
}

function parseRequest(json: string): SubcallRequest | { id: string | null; reason: string } {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return { id: null, reason: 'not JSON' }; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { id: null, reason: 'not an object' };
  const { id, prompt, context } = value as Record<string, unknown>;
  const label = typeof id === 'string' ? id : null;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { id: label, reason: 'id must match [A-Za-z0-9_-]{1,32}' };
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > RLM_LIMITS.subcallPromptChars) {
    return { id, reason: `prompt must be 1..${RLM_LIMITS.subcallPromptChars} chars` };
  }
  if (typeof context !== 'string' || context.length > RLM_LIMITS.subcallContextChars) {
    return { id, reason: `context must be at most ${RLM_LIMITS.subcallContextChars} chars` };
  }
  return { id, prompt, context, ...((value as Record<string, unknown>).recursive === true ? { recursive: true } : {}) };
}
