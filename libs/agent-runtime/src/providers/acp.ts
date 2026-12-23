/**
 * ACP model for Code builds.
 *
 * An LLMProvider whose model is the person's own Claude, reached through Scarloop's own ACP client. Model id
 * `acp:claude`, provider id `acp`.
 *
 * Isolation (the posture of procedure-fit/acp-ask.ts, not imported from it): every session is NEW, in a NEW empty
 * folder outside the repository that is removed afterwards; the client refuses every file read, write and permission;
 * and any tool call the agent still makes in its own process ends the call with ACP_TOOL_USED (its answer may not be
 * its own). The agent gets only a small allow-list of the server's environment, never Scarloop's keys or database URLs.
 *
 * Tool fidelity: the request's tools are written into the prompt and the agent must reply with ONE JSON object,
 * `{"tool_calls":[{"name","args"}]}` or `{"content":"..."}`. Only FORM is repaired (up to 2 re-asks); after that the
 * text is returned with no tool call. A call is never invented.
 *
 * At most ACP_MAX_CONCURRENT_SESSIONS agent processes run at once in this server.
 *
 * One session per run: inside a `withModelUsageScope` that names a usage tree (`acceptance:<session>`,
 * `test-the-test:<session>`, a build run id) the first round opens the session and later rounds of the SAME
 * conversation send only the new turn into it. It closes when the scope settles (success, error, timeout or cancel),
 * on any failed round, and after an idle spell. Same gate, same empty folder, same ACP_TOOL_USED check on every
 * round. A request that is not the next turn of the pooled conversation (a parallel candidate lane, other tools)
 * opens its own session: a session never carries two conversations. Idle sessions give way: when the cap is full, the
 * longest-idle pooled session of any run is closed (its next round reopens with the whole conversation), so two runs
 * never wait on each other for a slot. A session whose process ended between rounds is reopened, not reused.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AcpAgentSpec, AcpClient } from '../qa-goals/acp-answer.js';
import { currentModelUsageScope, onModelUsageScopeSettled } from '../model-routing/usage-limits.js';
import { AcpHarnessError } from './acp-error.js';
import type { ChatMessage, ChatRequest, ChatResponse, LLMProvider, ProviderTool, ProviderToolCall } from './types.js';

export { AcpHarnessError, isAcpHarnessError, type AcpHarnessCode } from './acp-error.js';

export const ACP_MODEL_ID = 'acp:claude';
export const ACP_PROVIDER_ID = 'acp';
/** acp-client.mjs:258-264 and the existing ACP clients: 240 s per session. */
export const ACP_SESSION_TIMEOUT_MS = 240_000;
/** Owner 2026-11-15: two agent processes at most, server-wide. */
export const ACP_MAX_CONCURRENT_SESSIONS = 2;
/** Form repairs after the first answer (acp-ask.ts: 2). */
export const ACP_FORM_REPAIRS = 2;

/** What this provider needs of Scarloop's ACP client. `onPath` is the client's own PATH lookup (acp-client.mjs). */
export type AcpModelClient = AcpClient & {
  onPath?: (command: string, env?: NodeJS.ProcessEnv) => string | null;
  /** acp-client.mjs `openAcpSession`: the agent stays up and takes more prompts. Absent: no pooling, one session per call. */
  openAcpSession?: (options: Record<string, unknown>) => Promise<AcpOpenSession>;
};
/** An open ACP session: `prompt` sends one more turn into it, `close` ends the agent process. */
export interface AcpOpenSession {
  prompt(text: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ stopReason?: string }>;
  close(): void;
  /** True once the agent process has ended (crash, sign-out, timeout, close). A closed session is never reused. */
  readonly closed?: boolean;
}

/**
 * The environment the client path is read from: the process's, or a caller's typed subset. A union, not one weak
 * type: backend-api compiles this file with `strict: false`, where NodeJS.ProcessEnv is "no properties in common"
 * with an all-optional object type (TS2559).
 */
export type AcpClientEnv = NodeJS.ProcessEnv | { SCARLOOP_ACP_CLIENT?: string };

/** The ACP client file: SCARLOOP_ACP_CLIENT, else the repo's own (same resolution as qa-goals/acp-answer.ts loadAcp). */
export function acpClientPath(env: AcpClientEnv = process.env): string {
  return (env as { SCARLOOP_ACP_CLIENT?: string }).SCARLOOP_ACP_CLIENT ?? fileURLToPath(new URL('../../../../packages/scarloop-cli/src/acp-client.mjs', import.meta.url));
}

/** Loads the ACP client; a missing or broken file is ACP_UNAVAILABLE with the path named. */
export async function loadAcpClient(env: AcpClientEnv = process.env): Promise<AcpModelClient> {
  const path = acpClientPath(env);
  if (!existsSync(path)) throw new AcpHarnessError('ACP_UNAVAILABLE', `Scarloop's ACP client is not at ${path} (set SCARLOOP_ACP_CLIENT)`);
  try {
    return (await import(pathToFileURL(path).href)) as AcpModelClient;
  } catch (error) {
    throw new AcpHarnessError('ACP_UNAVAILABLE', `Scarloop's ACP client at ${path} could not be loaded: ${messageOf(error)}`, { cause: error });
  }
}

/** A server-wide cap on running agent sessions. A waiter whose signal aborts leaves the queue (ACP_TIMEOUT). */
export class AcpSessionLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(readonly max: number) {
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('An ACP session limit must be a whole number of 1 or more.');
  }
  get inUse(): number { return this.active; }
  get queued(): number { return this.waiting.length; }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(stoppedError());
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiting.indexOf(grant);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new AcpHarnessError('ACP_TIMEOUT', `the call was stopped while it waited for a free ACP session (at most ${this.max} run at once)`));
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        this.active += 1;
        resolve(this.releaser());
      };
      this.waiting.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiting.shift()?.();
    };
  }
}

/** A pooled session left idle this long is closed (a run whose scope never settled must not hold a process for ever). */
export const ACP_POOL_IDLE_MS = 10 * 60_000;

let idleCounter = 0;

/** One open agent process for one conversation of one run, with the folder and cap slot it holds. close() gives all three back, once. */
class PooledSession {
  handle: AcpOpenSession | null = null;
  /** What the current round has seen: tool use anywhere in it voids the answer. Reset at the start of each round. */
  round: { used: string[]; text: string } = { used: [], text: '' };
  /** The request messages (each as JSON) the session has been sent, up to and including the last answered round. */
  sent: string[] = [];
  /**
   * What this session answered last round: its tool-call ids (random per reply) or, with none, its text. The next
   *  round is this session's only if the program's assistant message is exactly that reply, so two lanes whose
   *  conversations open with the same bytes never take each other's session.
   */
  reply: { callIds: string[]; content: string | null } | null = null;
  closed = false;
  /** A round is in flight: nobody else may send into this session or evict it. */
  busy = true;
  /** Order of going idle (bigger = more recent), for evicting the longest-idle session. */
  idleOrder = 0;
  private idle: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly dir: string, public toolsKey: string, private readonly releaseSlot: () => void) {}
  startIdle(ms: number): void {
    this.stopIdle();
    this.busy = false;
    this.idleOrder = (idleCounter += 1);
    this.idle = setTimeout(() => this.close(), ms);
    this.idle.unref?.();
  }
  stopIdle(): void { if (this.idle) clearTimeout(this.idle); this.idle = undefined; }
  closeFiles(): void { rmSync(this.dir, { recursive: true, force: true }); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopIdle();
    try { this.handle?.close(); } catch { /* the process is already gone */ }
    this.closeFiles();
    this.releaseSlot();
  }
}

interface PoolSlot { sessions: Set<PooledSession>; released: boolean }

let poolCounter = 0;

/**
 * Agent sessions per run, keyed by workspace and usage tree id; each session carries one conversation (a run with two
 * candidate lanes holds two). The key is never shared: another run, another workspace or another tree id is another
 * session. `release(key)` (run settled) closes the run's processes and gives back their cap slots and folders.
 */
export class AcpSessionPool {
  readonly id = (poolCounter += 1);
  private readonly slots = new Map<string, PoolSlot>();
  /** Open sessions, for tests and for health: a run that ended must not leave one here. */
  get open(): number { let n = 0; for (const slot of this.slots.values()) for (const s of slot.sessions) if (!s.closed) n += 1; return n; }
  /** @internal */
  slot(key: string): PoolSlot {
    let slot = this.slots.get(key);
    if (!slot) { slot = { sessions: new Set(), released: false }; this.slots.set(key, slot); }
    return slot;
  }
  release(key: string): void {
    const slot = this.slots.get(key);
    this.slots.delete(key);
    if (!slot) return;
    slot.released = true;
    for (const s of slot.sessions) s.close();
    slot.sessions.clear();
  }
  /** Closes the longest-idle session that has no round in flight (any run); true when one was closed. */
  evictIdle(): boolean {
    let oldest: PooledSession | null = null;
    let from: PoolSlot | null = null;
    for (const slot of this.slots.values()) {
      for (const s of slot.sessions) {
        if (s.closed || s.busy) continue;
        if (!oldest || s.idleOrder < oldest.idleOrder) { oldest = s; from = slot; }
      }
    }
    if (!oldest || !from) return false;
    from.sessions.delete(oldest);
    oldest.close();
    return true;
  }
}

/**
 * One id per usage scope (per run): a tree id is per Code session, so two drafts of one session (two tabs, a re-click)
 *  share it, and keying by it alone let the first draft's release close the second's session mid-round.
 */
const runIds = new WeakMap<object, string>();

/** The pool key of the run this call belongs to, and the hook that frees it (once per run); null when the call has no usage tree. */
function poolKeyOfCurrentRun(pool: AcpSessionPool): string | null {
  const scope = currentModelUsageScope();
  if (!scope?.workspaceId || !scope.treeId) return null;
  let runId = runIds.get(scope);
  if (!runId) { runId = randomUUID(); runIds.set(scope, runId); }
  const key = `${scope.workspaceId}\u0000${scope.treeId}\u0000${runId}`;
  return onModelUsageScopeSettled(() => pool.release(key), `acp-pool:${pool.id}:${key}`) ? key : null;
}

/**
 * The messages that are new since the pooled session was last answered, or null when this request is not the next turn
 * of that conversation: the sent messages must be an exact prefix, then the program's own record of the agent's reply
 * (an assistant message, which the session already holds), then at least one new message.
 */
function continuation(session: Pick<PooledSession, 'sent' | 'reply'>, now: readonly string[], messages: readonly ChatMessage[]): ChatMessage[] | null {
  const { sent, reply } = session;
  if (sent.length === 0 || !reply || now.length <= sent.length + 1) return null;
  for (let i = 0; i < sent.length; i += 1) if (sent[i] !== now[i]) return null;
  const answer = messages[sent.length];
  if (answer?.role !== 'assistant') return null;
  // The assistant message must be THIS session's reply, not a sibling lane's answer to the same opening.
  const ids = (answer.toolCalls ?? []).map((call) => call.id);
  if (reply.callIds.length > 0) {
    if (ids.length !== reply.callIds.length || ids.some((id, i) => id !== reply.callIds[i])) return null;
  } else if (ids.length > 0 || (answer.content ?? null) !== reply.content) {
    return null;
  }
  return messages.slice(sent.length + 1);
}

/**
 * The identity rule. The real Agent rewrites its history between rounds (folding, masking old results, a turn note on
 * the newest message), so the exact-prefix rule above never holds for it. A pooled session already holds everything
 * it was sent; all that must be true is that THIS request continues THAT conversation, and the test is identity, not
 * content: the LAST assistant message of the request that is exactly this session's last reply (its tool-call ids,
 * unique per reply; for a text reply, its text). What is new is what follows it. Failure mode: a message the Agent
 * edits in place that the model should see changed is not re-sent.
 */
function continuationById(session: Pick<PooledSession, 'reply'>, messages: readonly ChatMessage[]): ChatMessage[] | null {
  const { reply } = session;
  if (!reply) return null;
  for (let i = messages.length - 2; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'assistant') continue;
    const ids = (message.toolCalls ?? []).map((call) => call.id);
    const same = reply.callIds.length > 0
      ? ids.length === reply.callIds.length && ids.every((id, index) => id === reply.callIds[index])
      : ids.length === 0 && (message.content ?? null) === reply.content;
    // The newest assistant message is this session's reply, or the request is another conversation (a sibling lane).
    return same ? messages.slice(i + 1) : null;
  }
  return null;
}

const SHARED_LIMITER = new AcpSessionLimiter(ACP_MAX_CONCURRENT_SESSIONS);
/**
 * Server-wide, like the limiter: production builds a provider per draft and per build job, so a per-provider pool
 *  could not see (or evict) another run's idle session, and two idle sessions would hold both cap slots.
 */
const SHARED_POOL = new AcpSessionPool();

export interface AcpProviderOptions {
  agent: 'claude';
  modelId: typeof ACP_MODEL_ID;
  /** The ACP client, or a loader for it (called on the first chat; a failed load is ACP_UNAVAILABLE and is retried next call). */
  client: AcpModelClient | (() => Promise<AcpModelClient>);
  /** Per session. Default 240 s. */
  timeoutMs?: number;
  /** Where each session's empty folder is made. Default: the OS temp folder. */
  scratchRoot?: string;
  /** Tests only: a private limiter. Default: the server-wide one (ACP_MAX_CONCURRENT_SESSIONS). */
  limiter?: AcpSessionLimiter;
  /** Tests only: a private pool. Default: the server-wide one, shared by every provider (as the limiter is). */
  pool?: AcpSessionPool;
  /** Close a pooled session this long after its last round (a run that never settled). Default 10 min. */
  idleMs?: number;
  /** The environment the agent's own is taken from (allow-listed, see ACP_AGENT_ENV_KEYS). Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /**
   * How a later round finds its pooled session. 'prefix' (default, the backend): every message already sent must be
   * byte-identical. 'ids' (the CLI harness): the request must continue the session's own last reply by id, whatever the
   * Agent did to older messages (see continuationById).
   */
  continuationMatch?: 'prefix' | 'ids';
}

/**
 * The only server variables the agent process gets. Never Scarloop's keys, secrets or database URLs: the agent is the
 * person's own Claude on their own sign-in (no ANTHROPIC_API_KEY either, or it would spend a key this server holds).
 */
export const ACP_AGENT_ENV_KEYS: readonly string[] = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR']);

const ONLY_TEXT = 'You are the model behind a program. Answer from your own knowledge in ONE reply. Do not use any tool of your own: '
  + 'do not read, search, list, edit, fetch or run anything. Your folder is empty on purpose, and any tool you use voids the answer. '
  + 'Everything you need is in the conversation below.';

export class AcpProvider implements LLMProvider {
  readonly name = ACP_PROVIDER_ID;
  private readonly timeoutMs: number;
  private readonly scratchRoot: string;
  private readonly limiter: AcpSessionLimiter;
  readonly pool: AcpSessionPool;
  private readonly idleMs: number;
  private loaded: AcpModelClient | undefined;

  constructor(private readonly options: AcpProviderOptions) {
    if (options.agent !== 'claude' || options.modelId !== ACP_MODEL_ID) throw new Error('Only acp:claude (agent claude) is supported.');
    this.timeoutMs = options.timeoutMs ?? ACP_SESSION_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new RangeError('An ACP timeout must be a positive whole number of ms.');
    this.scratchRoot = options.scratchRoot ?? tmpdir();
    this.limiter = options.limiter ?? SHARED_LIMITER;
    this.pool = options.pool ?? SHARED_POOL;
    this.idleMs = options.idleMs ?? ACP_POOL_IDLE_MS;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (request.signal?.aborted) throw stoppedError();
    const client = await this.client();
    const spec = client.ACP_AGENTS?.[this.options.agent];
    if (!spec) throw new AcpHarnessError('ACP_UNAVAILABLE', `the ACP client at ${acpClientPath(this.options.env ?? process.env)} offers no "${this.options.agent}" agent`);
    const env = agentBaseEnv(this.options.env ?? process.env);
    if (typeof client.onPath === 'function' && !client.onPath(spec.command, env)) {
      throw new AcpHarnessError('ACP_UNAVAILABLE', `${spec.label}'s ACP adapter "${spec.command}" is not on PATH (${String(env.PATH ?? '').slice(0, 300)}); install it and sign in`);
    }

    const tools = request.toolChoice === 'none' ? [] : request.tools ?? [];
    const runKey = typeof client.openAcpSession === 'function' ? poolKeyOfCurrentRun(this.pool) : null;
    if (runKey) return this.pooledChat(client, spec, env, request, tools, runKey);
    const release = await this.limiter.acquire(request.signal);
    try {
      let transcript = renderPrompt(request.messages, tools, request.toolChoice);
      let promptChars = 0;
      let completionChars = 0;
      for (let attempt = 0; attempt <= ACP_FORM_REPAIRS; attempt += 1) {
        const text = await this.session(client, spec, env, transcript, request.signal);
        promptChars += transcript.length;
        completionChars += text.length;
        const reply = parseReply(text, tools, request.toolChoice);
        if (reply.ok) return this.respond(reply.content, reply.toolCalls, promptChars, completionChars);
        if (attempt === ACP_FORM_REPAIRS) {
          // Out of repairs: the text as it is, with no tool call (never an invented one). Never empty text.
          if (!text.trim()) throw new AcpHarnessError('ACP_PROTOCOL', `the agent returned no text in ${attempt + 1} attempts`);
          return this.respond(text, [], promptChars, completionChars);
        }
        // `in`, not `reply.ok`: backend-api compiles this with strict off, where a boolean discriminant does not narrow.
        transcript += `\n\nYour previous reply:\n${text}\n\n${'feedback' in reply ? reply.feedback : ''}`;
      }
      throw new AcpHarnessError('ACP_PROTOCOL', 'unreachable');
    } finally {
      release();
    }
  }

  /** The pooled path: one open session per conversation of a run; only the new turn is sent after the first round. */
  private async pooledChat(client: AcpModelClient, spec: AcpAgentSpec, env: NodeJS.ProcessEnv, request: ChatRequest, tools: ProviderTool[], key: string): Promise<ChatResponse> {
    if (request.signal?.aborted) throw stoppedError();
    const slot = this.pool.slot(key);
    const byIds = this.options.continuationMatch === 'ids';
    // By ids the key is the SET of offered tool names: a changed set (masking can add read_spill) is re-sent in the turn.
    const toolsKey = byIds ? JSON.stringify(tools.map((tool) => tool.name).sort()) : JSON.stringify(tools.map((tool) => [tool.name, tool.description, tool.parameters]));
    const rendered = request.messages.map((message) => JSON.stringify(message));
    let entry: PooledSession | null = null;
    let nextTurn: ChatMessage[] | null = null;
    // Find this conversation's open session. No await between finding and marking it busy: nobody else can take it.
    for (const candidate of [...slot.sessions]) {
      if (candidate.closed) { slot.sessions.delete(candidate); continue; }
      if (candidate.busy) continue;
      if (candidate.handle?.closed) { candidate.close(); slot.sessions.delete(candidate); continue; } // the process ended between rounds: reopen
      if (byIds) {
        const next = continuationById(candidate, request.messages);
        if (next && next.length > 0) { entry = candidate; nextTurn = next; break; }
        continue;
      }
      if (candidate.toolsKey !== toolsKey) continue;
      const next = continuation(candidate, rendered, request.messages);
      if (next) { entry = candidate; nextTurn = next; break; }
    }
    if (entry) {
      entry.busy = true;
      entry.stopIdle();
    } else {
      // The cap slot is taken once here and held until the session closes: at most `max` processes in all. When the cap
      // is full, an idle session of any run gives way (its next round reopens with the whole conversation).
      if (this.limiter.inUse >= this.limiter.max) this.pool.evictIdle();
      const release = await this.limiter.acquire(request.signal);
      try {
        entry = await this.openPooled(client, spec, env, toolsKey, release);
      } catch (error) {
        release();
        throw error;
      }
      slot.sessions.add(entry);
    }
    const mine = entry;
    try {
      if (request.signal?.aborted) throw stoppedError();
      const toolsChanged = Boolean(nextTurn) && byIds && mine.toolsKey !== toolsKey;
      if (byIds) mine.toolsKey = toolsKey;
      let transcript = nextTurn ? renderTurn(nextTurn, tools, request.toolChoice, toolsChanged) : renderPrompt(request.messages, tools, request.toolChoice);
      let promptChars = 0;
      let completionChars = 0;
      for (let attempt = 0; attempt <= ACP_FORM_REPAIRS; attempt += 1) {
        const text = await this.pooledTurn(mine, spec, transcript, request.signal);
        promptChars += transcript.length;
        completionChars += text.length;
        const reply = parseReply(text, tools, request.toolChoice);
        if (reply.ok) { this.endRound(slot, mine, rendered, reply.content, reply.toolCalls); return this.respond(reply.content, reply.toolCalls, promptChars, completionChars); }
        if (attempt === ACP_FORM_REPAIRS) {
          if (!text.trim()) throw new AcpHarnessError('ACP_PROTOCOL', `the agent returned no text in ${attempt + 1} attempts`);
          this.endRound(slot, mine, rendered, text, []);
          return this.respond(text, [], promptChars, completionChars);
        }
        // The session already holds the conversation and its own bad reply: only the refusal goes in.
        transcript = 'feedback' in reply ? reply.feedback : '';
      }
      throw new AcpHarnessError('ACP_PROTOCOL', 'unreachable');
    } catch (error) {
      // Any failed round (tool used, timeout, cancel, protocol, sign-in) ends the process: it is never reused after a fault.
      mine.close();
      slot.sessions.delete(mine);
      throw error;
    }
  }

  /** A round was answered: the session now holds `rendered`, goes idle, and gives way at once if someone waits for a slot. */
  private endRound(slot: PoolSlot, entry: PooledSession, rendered: string[], content: string | null, toolCalls: ProviderToolCall[]): void {
    entry.sent = rendered;
    entry.reply = { callIds: toolCalls.map((call) => call.id), content };
    if (slot.released) { entry.close(); slot.sessions.delete(entry); return; } // the run settled while this round ran
    entry.startIdle(this.idleMs);
    if (this.limiter.queued > 0) this.pool.evictIdle();
  }

  private async openPooled(client: AcpModelClient, spec: AcpAgentSpec, env: NodeJS.ProcessEnv, toolsKey: string, releaseSlot: () => void): Promise<PooledSession> {
    const dir = mkdtempSync(join(this.scratchRoot, 'acp-model-'));
    const entry = new PooledSession(dir, toolsKey, releaseSlot);
    try {
      entry.handle = await client.openAcpSession!({
        command: spec.command, args: spec.args, askMode: spec.askMode ?? null, sessionMeta: spec.sessionMeta ?? null,
        cwd: dir, env: client.agentEnv(env, spec), timeoutMs: this.timeoutMs,
        gate: {
          read: async () => { entry.round.used.push('fs/read refused'); throw Object.assign(new Error('no files here'), { code: -32602 }); },
          write: async () => { entry.round.used.push('fs/write refused'); throw Object.assign(new Error('no writing here'), { code: -32602 }); },
          permission: async ({ title }: { title: string }) => { entry.round.used.push(`permission refused: ${String(title ?? '').slice(0, 120)}`); return false; },
        },
        onUpdate: (u: { sessionUpdate?: string; content?: { type?: string; text?: string }; title?: string; kind?: string } | null) => {
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') entry.round.text += u.content.text ?? '';
          if (u?.sessionUpdate === 'tool_call') entry.round.used.push(`${u.kind ?? 'tool'}: ${String(u.title ?? '').slice(0, 120)}`);
        },
      });
    } catch (error) {
      entry.closeFiles();
      throw error instanceof AcpHarnessError ? error : classify(error, spec.label);
    }
    return entry;
  }

  /** One prompt into the open session: the same refusal and timeout rules as a one-shot session. */
  private async pooledTurn(entry: PooledSession, spec: AcpAgentSpec, prompt: string, signal: AbortSignal | undefined): Promise<string> {
    entry.round = { used: [], text: '' };
    const round = entry.round;
    const stop = new AbortController();
    const sessionSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const run = entry.handle!.prompt(prompt, { signal: sessionSignal, timeoutMs: this.timeoutMs });
      run.catch(() => undefined);
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stop.abort();
          reject(new AcpHarnessError('ACP_TIMEOUT', `${spec.label} did not answer within ${Math.round(this.timeoutMs / 1000)} s`));
        }, this.timeoutMs);
      });
      const stopped = new Promise<never>((_, reject) => {
        if (!signal) return;
        onAbort = () => reject(stoppedError());
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      let result: { stopReason?: string };
      try {
        result = await Promise.race([run, timedOut, stopped]);
      } catch (error) {
        if (round.used.length) throw toolUsed(round.used);
        if (error instanceof AcpHarnessError) throw error;
        throw classify(error, spec.label);
      }
      if (round.used.length) throw toolUsed(round.used);
      if (result?.stopReason === 'cancelled') throw new AcpHarnessError('ACP_PROTOCOL', `${spec.label} cancelled the turn`);
      return round.text;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      stop.abort();
    }
  }

  private async client(): Promise<AcpModelClient> {
    if (this.loaded) return this.loaded;
    const source = this.options.client;
    if (typeof source !== 'function') return (this.loaded = source);
    try {
      this.loaded = await source();
    } catch (error) {
      throw error instanceof AcpHarnessError ? error : new AcpHarnessError('ACP_UNAVAILABLE', `the ACP client could not be loaded: ${messageOf(error)}`, { cause: error });
    }
    return this.loaded;
  }

  /** One new session in one new empty folder. Resolves with the agent's text, or throws an AcpHarnessError. */
  private async session(client: AcpModelClient, spec: AcpAgentSpec, env: NodeJS.ProcessEnv, prompt: string, signal: AbortSignal | undefined): Promise<string> {
    const dir = mkdtempSync(join(this.scratchRoot, 'acp-model-'));
    const used: string[] = [];
    let text = '';
    const stop = new AbortController();
    const sessionSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const run = client.runAcpSession({
        command: spec.command, args: spec.args, askMode: spec.askMode ?? null, sessionMeta: spec.sessionMeta ?? null,
        cwd: dir, env: client.agentEnv(env, spec), prompt, timeoutMs: this.timeoutMs, signal: sessionSignal,
        gate: {
          read: async () => { used.push('fs/read refused'); throw Object.assign(new Error('no files here'), { code: -32602 }); },
          write: async () => { used.push('fs/write refused'); throw Object.assign(new Error('no writing here'), { code: -32602 }); },
          permission: async ({ title }: { title: string }) => { used.push(`permission refused: ${String(title ?? '').slice(0, 120)}`); return false; },
        },
        onUpdate: (u: { sessionUpdate?: string; content?: { type?: string; text?: string }; title?: string; kind?: string } | null) => {
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text ?? '';
          if (u?.sessionUpdate === 'tool_call') used.push(`${u.kind ?? 'tool'}: ${String(u.title ?? '').slice(0, 120)}`);
        },
      });
      run.catch(() => undefined);
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stop.abort();
          reject(new AcpHarnessError('ACP_TIMEOUT', `${spec.label} did not answer within ${Math.round(this.timeoutMs / 1000)} s`));
        }, this.timeoutMs);
      });
      const stopped = new Promise<never>((_, reject) => {
        if (!signal) return;
        onAbort = () => reject(stoppedError());
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      let result: { stopReason?: string };
      try {
        result = await Promise.race([run, timedOut, stopped]);
      } catch (error) {
        if (used.length) throw toolUsed(used);
        if (error instanceof AcpHarnessError) throw error;
        throw classify(error, spec.label);
      }
      if (used.length) throw toolUsed(used);
      if (result?.stopReason === 'cancelled') throw new AcpHarnessError('ACP_PROTOCOL', `${spec.label} cancelled the turn`);
      return text;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      stop.abort();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private respond(content: string | null, toolCalls: ProviderToolCall[], promptChars: number, completionChars: number): ChatResponse {
    // ESTIMATE, not a count: the agent reports no tokens, so prompt and completion are chars/4 over every attempt
    // actually sent (form repairs included). Never zero: zero usage would hide spend (UsageLimitedProvider refuses it).
    const promptTokens = Math.max(1, Math.ceil(promptChars / 4));
    const completionTokens = Math.max(1, Math.ceil(completionChars / 4));
    return {
      content, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
      // build-cost.ts keys on this: it must be the catalogue id.
      model: this.options.modelId,
    };
  }
}

function agentBaseEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(ACP_AGENT_ENV_KEYS.filter((key) => typeof env[key] === 'string').map((key) => [key, env[key]]));
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

function stoppedError(): AcpHarnessError {
  return new AcpHarnessError('ACP_TIMEOUT', 'the call was stopped before the agent answered (a gateway timeout or a cancel)');
}

function toolUsed(used: string[]): AcpHarnessError {
  return new AcpHarnessError('ACP_TOOL_USED', `the agent used tools, so the answer may not be its own: ${used.join(' | ').slice(0, 400)}`);
}

/** A failure inside the client, by what it says. Sign-in first: an exit often carries the sign-in message in stderr. */
function classify(error: unknown, label: string): AcpHarnessError {
  const message = messageOf(error);
  const detail = `${label}: ${message}`;
  if (/auth|sign[\s-]?in|log[\s-]?in|unauthori[sz]ed|credential/i.test(message)) {
    return new AcpHarnessError('ACP_UNAVAILABLE', `${detail} (sign in to ${label} on this computer first)`, { cause: error });
  }
  if (/could not start|exited|ENOENT|spawn/i.test(message)) return new AcpHarnessError('ACP_UNAVAILABLE', detail, { cause: error });
  if (/did not finish within|^cancelled$/i.test(message)) return new AcpHarnessError('ACP_TIMEOUT', detail, { cause: error });
  return new AcpHarnessError('ACP_PROTOCOL', detail, { cause: error });
}

function renderPrompt(messages: readonly ChatMessage[], tools: readonly ProviderTool[], toolChoice: ChatRequest['toolChoice']): string {
  const parts = [ONLY_TEXT];
  if (tools.length > 0) {
    parts.push(
      'The program offers the tools below. You cannot run them: to use one, ask the program in your reply, and it answers '
        + 'with the result in the next message.',
      `TOOLS:\n${tools.map((tool) => JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })).join('\n')}`,
      'Reply with ONE JSON object and nothing else (no prose, no code fence):\n'
        + '  {"tool_calls":[{"name":"<tool name>","args":{...}}]}  to have the program run one or more tools, or\n'
        + '  {"content":"<your answer>"}  to answer without a tool.'
        + (toolChoice === 'required' ? '\nThis reply must call at least one tool.' : ''),
    );
  } else {
    parts.push('Reply with your answer as plain text.');
  }
  parts.push('CONVERSATION:');
  for (const message of messages) parts.push(renderMessage(message));
  return parts.join('\n\n');
}

function renderMessage(message: ChatMessage): string {
  if (message.role === 'tool') return `=== TOOL RESULT (${message.name ?? 'tool'}, call ${message.toolCallId ?? '?'}) ===\n${message.content ?? ''}`;
  if (message.role === 'assistant' && message.toolCalls?.length) {
    const calls = message.toolCalls.map((call) => ({ id: call.id, name: call.name, args: call.args }));
    return `=== ASSISTANT ===\n${JSON.stringify({ ...(message.content ? { content: message.content } : {}), tool_calls: calls })}`;
  }
  return `=== ${message.role.toUpperCase()} ===\n${message.content ?? ''}`;
}

/** The next turn of a conversation the session already holds: only what is new, and the reply form again. */
function renderTurn(messages: readonly ChatMessage[], tools: readonly ProviderTool[], toolChoice: ChatRequest['toolChoice'], toolsChanged = false): string {
  const offered = toolsChanged && tools.length > 0
    ? [`The tools the program offers now (this replaces the earlier list):\nTOOLS:\n${tools.map((tool) => JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })).join('\n')}`]
    : [];
  const form = tools.length > 0
    ? 'Reply with ONE JSON object and nothing else, as before: {"tool_calls":[{"name":"<tool name>","args":{...}}]} or {"content":"<your answer>"}.'
      + (toolChoice === 'required' ? '\nThis reply must call at least one tool.' : '')
    : 'Reply with your answer as plain text.';
  return ['The conversation continues. The same rules hold: do not use any tool of your own.', ...offered, ...messages.map(renderMessage), form].join('\n\n');
}

type Reply = { ok: true; content: string | null; toolCalls: ProviderToolCall[] } | { ok: false; feedback: string };

/** The first JSON object in the reply: the whole text, a fenced block, or the span from the first { to the last }. */
function jsonObjectOf(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)?.[1];
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  for (const candidate of [trimmed, fenced, first >= 0 && last > first ? trimmed.slice(first, last + 1) : undefined]) {
    if (!candidate) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* the next candidate */ }
  }
  return null;
}

/** FORM only: is the reply one of the two shapes, naming offered tools with object arguments? Meaning is never repaired. */
function parseReply(text: string, tools: readonly ProviderTool[], toolChoice: ChatRequest['toolChoice']): Reply {
  if (tools.length === 0) {
    return text.trim() ? { ok: true, content: text.trim(), toolCalls: [] } : { ok: false, feedback: 'Your reply was empty. Reply again with your answer.' };
  }
  const again = 'Reply again with the JSON object only.';
  const value = jsonObjectOf(text);
  if (!value) return { ok: false, feedback: `Your reply was refused: it is not one JSON object. ${again}` };
  const names = new Set(tools.map((tool) => tool.name));
  if (Array.isArray(value.tool_calls)) {
    if (value.tool_calls.length === 0) return { ok: false, feedback: `Your reply was refused: "tool_calls" is empty. ${again}` };
    const batch = randomUUID().slice(0, 8);
    const calls: ProviderToolCall[] = [];
    for (const [index, raw] of value.tool_calls.entries()) {
      const call = raw as { name?: unknown; args?: unknown } | null;
      if (!call || typeof call !== 'object' || typeof call.name !== 'string' || !names.has(call.name)) {
        return { ok: false, feedback: `Your reply was refused: tool call ${index + 1} does not name one of the offered tools (${[...names].join(', ')}). ${again}` };
      }
      const args = call.args === undefined ? {} : call.args;
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, feedback: `Your reply was refused: the "args" of tool call ${index + 1} (${call.name}) is not a JSON object. ${again}` };
      }
      calls.push({ id: `acp_${batch}_${index + 1}`, name: call.name, args: args as Record<string, unknown> });
    }
    return { ok: true, content: typeof value.content === 'string' && value.content.trim() ? value.content : null, toolCalls: calls };
  }
  if (typeof value.content === 'string' && value.content.trim()) {
    if (toolChoice === 'required') return { ok: false, feedback: `Your reply was refused: this reply must call at least one tool. ${again}` };
    return { ok: true, content: value.content, toolCalls: [] };
  }
  return { ok: false, feedback: `Your reply was refused: it has neither "tool_calls" nor a non-empty "content". ${again}` };
}
