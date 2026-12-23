import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * CU-AD step 1 — ONE long-lived, pinned `agent-desktop mcp` process, spoken to over stdio JSON-RPC.
 *
 * agent-desktop (vercel-labs, Apache-2.0) is Scarloop's OS layer: eyes and hands.
 * It has no policy, approval, audit or tenant isolation, so this client is
 * deliberately narrow and refuses, before a byte reaches the process:
 *
 *   - any tool not in `ALLOWED_TOOLS` (no close-app, no press, no clipboard,
 *     no mouse-*, no launch): Scarloop exposes only the read and the five
 *     semantic verbs its gate understands;
 *   - `desktop_permissions` with `guide`/`request`, which would open System
 *     Settings or raise a system prompt;
 *   - `--headed` (physical input, focus and cursor side effects) unless a
 *
 * PIN: the server's `serverInfo.version` and `desktop_version`'s
 * `data.version` must both be `AGENT_DESKTOP_PINNED_VERSION`, and EVERY
 * envelope must carry `version: AGENT_DESKTOP_ENVELOPE_VERSION`. Anything else
 * kills the process and throws `AgentDesktopContractError`: a silent shape
 * change in the layer that touches the screen is the failure this exists to
 * make loud.
 *
 * Typed values travel inside the JSON-RPC request on the child's stdin, never
 * in the argv of a spawned process; the child's argv is fixed at spawn and
 * never contains a call argument.
 */

export const AGENT_DESKTOP_PINNED_VERSION = '1.2.0';
export const AGENT_DESKTOP_ENVELOPE_VERSION = '2.6';
export const AGENT_DESKTOP_DEFAULT_BIN = '/opt/homebrew/bin/agent-desktop';
const MCP_PROTOCOL_VERSION = '2025-06-18';

export const ALLOWED_TOOLS = Object.freeze([
  'desktop_snapshot',
  'desktop_click',
  'desktop_set_value',
  'desktop_select',
  'desktop_check',
  'desktop_uncheck',
  'desktop_version',
  'desktop_permissions',
] as const);
export type AgentDesktopTool = (typeof ALLOWED_TOOLS)[number];

/** A server-side rule that allows physical (headed) input. Never from model input. */
export interface HeadedOwnerRule {
  id: string;
  allowsHeaded: true;
}

export interface AgentDesktopClientOptions {
  /** Executable. Default: the Homebrew agent-desktop binary. Tests point this at `node`. */
  command?: string;
  /** Arguments placed before `mcp` (a fake server's script path, in tests). Must not contain `--headed`. */
  prefixArgs?: string[];
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout. A timed-out request kills the process (fail closed; the next call starts a fresh one). */
  timeoutMs?: number;
  /** Largest reply line accepted. Past it the process is killed and pending calls fail closed. */
  maxLineBytes?: number;
  /** Physical input. Refused unless `headedOwnerRule` allows it. */
  headed?: boolean;
  headedOwnerRule?: HeadedOwnerRule;
}

export interface AgentDesktopDisposition {
  delivery: string;
  retry: string;
}

export interface AgentDesktopError {
  code: string;
  message?: string;
  disposition?: AgentDesktopDisposition;
  details?: Record<string, unknown>;
}

export type AgentDesktopEnvelope =
  | { version: string; ok: true; command: string; data: Record<string, unknown> }
  | { version: string; ok: false; command: string; error: AgentDesktopError };

export type AgentDesktopRefusalCode =
  | 'HEADED_WITHOUT_OWNER_RULE'
  | 'TOOL_NOT_ALLOWED'
  | 'PERMISSION_PROMPT_REFUSED';

/** Refused on Scarloop's side; nothing was sent to agent-desktop. */
export class AgentDesktopRefusedError extends Error {
  constructor(readonly code: AgentDesktopRefusalCode, message: string) {
    super(message);
    this.name = 'AgentDesktopRefusedError';
  }
}

/** The binary is not the pinned one, or spoke an envelope we did not pin. The process is killed. */
export class AgentDesktopContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentDesktopContractError';
  }
}

/** The MCP layer rejected the call before the command ran (plain-text result) or a JSON-RPC error. Nothing was delivered. */
export class AgentDesktopCallRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentDesktopCallRejectedError';
  }
}

/** The pipe failed mid-call (timeout, crash). Whether the action landed is unknown. */
export class AgentDesktopTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentDesktopTransportError';
  }
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class AgentDesktopClient {
  private readonly command: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly timeoutMs: number;
  private readonly maxLineBytes: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private buffer = '';
  private stderrTail = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  /**
   * How many processes this client has spawned. One per HEALTHY lifetime is the
   * contract: a crash, a timed-out request or an oversized reply kills the
   * process, and the next call starts a fresh one (and re-pins it).
   */
  spawnCount = 0;

  constructor(options: AgentDesktopClientOptions = {}) {
    const prefix = options.prefixArgs ?? [];
    if (prefix.includes('--headed')) {
      throw new AgentDesktopRefusedError('HEADED_WITHOUT_OWNER_RULE', '--headed may only be enabled through the headed option and an owner rule');
    }
    if (options.headed === true) {
      const rule = options.headedOwnerRule;
      if (!rule || rule.allowsHeaded !== true || typeof rule.id !== 'string' || rule.id.length === 0) {
        throw new AgentDesktopRefusedError(
          'HEADED_WITHOUT_OWNER_RULE',
          'headed (physical) input needs a server-side owner rule that allows it; computer use is headless by default',
        );
      }
    }
    this.command = options.command ?? AGENT_DESKTOP_DEFAULT_BIN;
    this.args = [...prefix, 'mcp', ...(options.headed === true ? ['--headed'] : [])];
    this.env = options.env;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxLineBytes = options.maxLineBytes ?? 16 * 1024 * 1024;
  }

  /** The argv the child was (or will be) started with. Never contains a call argument. */
  get spawnArgs(): readonly string[] {
    return this.args;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Spawn, handshake and pin. Idempotent; concurrent callers share one start. */
  start(): Promise<void> {
    if (this.child && !this.starting) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.startOnce().then(
      () => { this.starting = null; },
      async (error: unknown) => {
        this.starting = null;
        await this.dispose();
        throw error;
      },
    );
    return this.starting;
  }

  /**
   * Per-process stream state. Cleared when a process starts and when it is disposed, so a reply cut off mid-line by a
   * kill cannot be glued onto the next process's first reply.
   */
  private resetStreams(): void {
    this.buffer = '';
    this.stderrTail = '';
  }

  private async startOnce(): Promise<void> {
    this.resetStreams();
    const child = spawn(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'], env: this.env ?? process.env });
    this.spawnCount += 1;
    this.child = child;
    child.stdout.setEncoding('utf8');
    // Bound to THIS child: a late chunk from a killed process never reaches its successor.
    child.stdout.on('data', (chunk: string) => { if (this.child === child) this.onStdout(chunk); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { if (this.child === child) this.stderrTail = (this.stderrTail + chunk).slice(-2000); });
    child.stdin.on('error', () => undefined);
    const failAll = (error: Error) => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(error);
      }
      this.pending.clear();
    };
    // Only the CURRENT process may fail pending requests. A disposed process's late
    // exit must not reject its successor's calls (dispose already failed its own).
    child.once('error', (error) => {
      if (this.child !== child) return;
      this.child = null;
      failAll(error);
    });
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      failAll(new AgentDesktopTransportError(`agent-desktop mcp exited (code ${code}, signal ${signal}). stderr tail: ${this.stderrTail || '(empty)'}`));
    });

    const init = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'scarloop-agent-runtime', version: '0' },
    });
    const meta = (init._meta ?? {}) as Record<string, { version?: unknown } | undefined>;
    const serverVersion = meta['io.modelcontextprotocol/serverInfo']?.version ?? (init.serverInfo as { version?: unknown } | undefined)?.version;
    if (serverVersion !== AGENT_DESKTOP_PINNED_VERSION) {
      throw new AgentDesktopContractError(
        `agent-desktop server version ${JSON.stringify(serverVersion)} is not the pinned ${AGENT_DESKTOP_PINNED_VERSION}; refusing to drive it`,
      );
    }
    this.notify('notifications/initialized');
    const version = await this.callUnchecked('desktop_version', {});
    const binaryVersion = version.ok === true ? version.data.version : undefined;
    if (binaryVersion !== AGENT_DESKTOP_PINNED_VERSION) {
      throw new AgentDesktopContractError(
        `agent-desktop binary reports ${JSON.stringify(binaryVersion)}, not the pinned ${AGENT_DESKTOP_PINNED_VERSION}`,
      );
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    const nlAt = this.buffer.lastIndexOf('\n');
    if (this.buffer.length - (nlAt + 1) > this.maxLineBytes) {
      // One reply line past the cap: no partial parse, no unbounded memory. Kill and fail closed.
      this.buffer = '';
      const error = new AgentDesktopContractError(`agent-desktop reply line exceeded ${this.maxLineBytes} bytes; process stopped`);
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(error);
      }
      this.pending.clear();
      void this.dispose();
      return;
    }
    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf('\n');
      if (!line) continue;
      let msg: { id?: unknown; result?: Record<string, unknown>; error?: { code?: unknown; message?: unknown } };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id !== 'number') continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new AgentDesktopCallRejectedError(`JSON-RPC error ${String(msg.error.code)}: ${String(msg.error.message)}`));
      else p.resolve(msg.result ?? {});
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('agent-desktop mcp is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentDesktopTransportError(`agent-desktop ${method} timed out after ${this.timeoutMs}ms; process stopped`));
        // A hung process is not reused: its late reply could be read as another call's.
        void this.dispose();
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private notify(method: string): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  /** Raw tools/call + envelope pin. No allow-list: used by start() and callTool only. */
  private async callUnchecked(name: AgentDesktopTool, args: Record<string, unknown>): Promise<AgentDesktopEnvelope> {
    const result = await this.request('tools/call', { name, arguments: args });
    const envelope = result.structuredContent as AgentDesktopEnvelope | undefined;
    if (!envelope || typeof envelope !== 'object') {
      const content = result.content as Array<{ text?: unknown }> | undefined;
      const text = Array.isArray(content) ? content.map((c) => String(c.text ?? '')).join(' ') : '';
      throw new AgentDesktopCallRejectedError(`agent-desktop rejected ${name} before running it: ${text || '(no text)'}`);
    }
    if (envelope.version !== AGENT_DESKTOP_ENVELOPE_VERSION) {
      const got = JSON.stringify(envelope.version);
      await this.dispose();
      throw new AgentDesktopContractError(
        `agent-desktop envelope version ${got} is not the pinned ${AGENT_DESKTOP_ENVELOPE_VERSION}; process stopped`,
      );
    }
    if (typeof envelope.ok !== 'boolean') throw new AgentDesktopContractError(`agent-desktop ${name} envelope has no boolean ok`);
    return envelope;
  }

  /** One allow-listed tool call. Refusals happen here, before the process is started or written to. */
  async callTool(name: string, args: Record<string, unknown>): Promise<AgentDesktopEnvelope> {
    if (!(ALLOWED_TOOLS as readonly string[]).includes(name)) {
      throw new AgentDesktopRefusedError('TOOL_NOT_ALLOWED', `agent-desktop tool ${JSON.stringify(name)} is not exposed by Scarloop`);
    }
    if (name === 'desktop_permissions' && (args.guide !== undefined || args.request !== undefined)) {
      throw new AgentDesktopRefusedError('PERMISSION_PROMPT_REFUSED', 'opening System Settings or permission prompts is the owner\'s step, never the agent\'s');
    }
    await this.start();
    return this.callUnchecked(name as AgentDesktopTool, args);
  }

  /** MCP tools/list, for the contract test. Read-only. */
  async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    await this.start();
    const result = await this.request('tools/list', {});
    return (result.tools ?? []) as Array<{ name: string; description?: string; inputSchema?: unknown }>;
  }

  /** Accessibility state as agent-desktop reports it (read-only; never opens a prompt). */
  async accessibilityState(): Promise<string> {
    const env = await this.callTool('desktop_permissions', {});
    if (env.ok !== true) return 'unknown';
    const a = (env.data.accessibility ?? {}) as { state?: unknown };
    return typeof a.state === 'string' ? a.state : 'unknown';
  }

  /** Kill the child and wait for it. Every test teardown and every script must call this. */
  async dispose(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.resetStreams();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('agent-desktop client disposed'));
    }
    this.pending.clear();
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      t.unref();
      child.once('exit', () => { clearTimeout(t); resolve(); });
      child.kill();
    });
  }
}
