/**
 * `rlm_query`: the bounded RLM as a tool the agent can call (FW-2, BAR `evals/lanes/P/8f6f5228a4/BAR.md`).
 *
 * The agent calls it through its own ToolGateway like any other tool. The handler runs one RLM tree (`runRlmTree`):
 * the context is a variable in an isolated REPL, the root model writes cells, and each sub-call a cell prints is
 * admitted by the tree ledger (the tree's own budget) and dispatched through a SECOND ToolGateway whose only tool is
 * `rlm.subcall`. That gateway shares the host's audit sink and workspace assertion, so every sub-call is an audited
 * gateway call, and `rlm.subcall` is never offered to the agent's model.
 *
 * Isolation is not optional: there is no host runner here. The controller refuses a sandbox that does not report an
 * isolated kind (G-F1), and the app registers the tool only with a digest-pinned sandbox image (G-F13).
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ToolGateway, type PreDispatchGuard } from '../gateway.js';
import { InMemoryCredentialResolver } from '../credentials.js';
import type { AuditSink } from '../stores.js';
import type { AuditRecord } from '../types.js';
import type { RunContext, ToolDefinition } from '../types.js';
import type { ChatRequest, ChatResponse, LLMProvider } from '../providers/types.js';
import type { ModelUsageStore } from '../model-routing/usage-limits.js';
import type { ModelPrice } from '../model-routing/prices.js';
import { RLM_LIMITS } from './limits.js';
import { runRlmTree, type RlmDeps, type RlmGateway, type RlmOutcome, type RlmSandbox, type RootAction, type RootModel, type TranscriptEntry } from './controller.js';
import { createRlmSubcallTool, SubcallStaging } from './subcall-tool.js';
import type { TreeLedger } from './tree-ledger.js';

export const RLM_TOOL_NAME = 'rlm_query';

/** BAR §5. The tree allowance itself stays in `RLM_LIMITS`. */
export const RLM_TOOL_LIMITS = Object.freeze({
  questionChars: 4_000,
  /**
   * Inline `context` is a sensitive arg, and the gateway scrubs a sensitive value with one RegExp built from it; V8
   * refuses a pattern much past 32K chars ("Regular expression too large"). Larger text comes from a `source`, which
   * the host resolves server-side, so it never travels through the gateway's args at all.
   */
  inlineContextChars: 24_000,
  sourceRefChars: 500,
  /** Inside the agent loop's 60 s default wall clock. */
  wallClockMs: 50_000,
  timeoutMs: 60_000,
  rateLimit: { maxRequests: 6, windowMs: 60_000 },
  /** 30 days. */
  retentionSeconds: 30 * 24 * 60 * 60,
  purgeLimit: 20,
  systemPromptMaxBytes: 2_048,
});

/** A coded tool failure. The message holds the code only: no provider text, no context. */
export class RlmToolError extends Error {
  constructor(readonly code: string) {
    super(`rlm_query stopped: ${code}`);
    this.name = 'RlmToolError';
  }
}

/** What the controller needs from the sub-call side. Built once per process, on the first call. */
export interface RlmSubcallRuntime { gateway: RlmGateway; staging: SubcallStaging; rootModel: RootModel }

export interface RlmSubcallRuntimeDeps {
  /** The raw provider and its catalogue entry. The sub-call tool only ever sees it through `gatewayOnly`. */
  llm: LLMProvider;
  modelId: string;
  price: ModelPrice;
  usageStore: ModelUsageStore;
  /** Bound to the calling workspace; the sub-call handler refuses a mismatch. */
  ledgerFor(workspaceId: string): TreeLedger;
  /** The host's audit, workspace assertion and guards: the sub-call gateway is governed like the agent's. */
  auditSink?: AuditSink;
  onAuditError?: (error: unknown, entry: AuditRecord) => void;
  assertWorkspaceContext: (workspaceId: string) => void;
  preDispatchGuards?: PreDispatchGuard[];
  /** The host's decision tables, so a sub-call is decided by the same rules as the host's calls (the CLI passes its own). */
  policyEngine?: ConstructorParameters<typeof ToolGateway>[0]['policyEngine'];
}

/**
 * The sub-call gateway: its own ToolGateway with `rlm.subcall` as its only tool, one per workspace ledger. The root
 * model gets the raw provider only inside the controller, which wraps it in a per-turn limiter before the proposer
 * sees a `chat` function.
 */
export function createRlmSubcallRuntime(deps: RlmSubcallRuntimeDeps): (workspaceId: string) => RlmSubcallRuntime {
  const staging = new SubcallStaging();
  const byWorkspace = new Map<string, RlmSubcallRuntime>();
  return (workspaceId) => {
    const existing = byWorkspace.get(workspaceId);
    if (existing) return existing;
    const gateway = new ToolGateway({
      credentialResolver: new InMemoryCredentialResolver(),
      auditSink: deps.auditSink,
      onAuditError: deps.onAuditError,
      assertWorkspaceContext: deps.assertWorkspaceContext,
      preDispatchGuards: deps.preDispatchGuards,
      ...(deps.policyEngine ? { policyEngine: deps.policyEngine } : {}),
    });
    gateway.register(createRlmSubcallTool({
      llm: deps.llm, ledger: deps.ledgerFor(workspaceId), staging, usageStore: deps.usageStore, modelId: deps.modelId, price: deps.price,
    }));
    const runtime: RlmSubcallRuntime = {
      gateway, staging,
      rootModel: { llm: deps.llm, store: deps.usageStore, modelId: deps.modelId, price: deps.price },
    };
    byWorkspace.set(workspaceId, runtime);
    return runtime;
  };
}

/**
 * A host-side resolver for a large context (a repository read, a long upload). It runs inside the handler with the
 * caller's RunContext, so it is scoped to the calling workspace like any tool read; the text it returns goes straight
 * into the sandbox and is never part of the gateway's args, audit or result.
 */
export interface RlmContextSource {
  readonly kind: string;
  /** One line for the tool description: what `ref` names. */
  readonly describe: string;
  resolve(ref: string, context: RunContext, signal: AbortSignal): Promise<string>;
}

export interface RlmToolDeps {
  /** Allocates one isolated sandbox per tree. The controller checks the reported `isolation` (G-F1). */
  allocate(taskId: string): Promise<RlmSandbox>;
  ledgerFor(workspaceId: string): TreeLedger;
  /** Lazy: the model key is needed on the first call, not at registration. */
  runtime(workspaceId: string): RlmSubcallRuntime | Promise<RlmSubcallRuntime>;
  /** Large-context sources by kind. None is required; without one, only inline `context` is accepted. */
  sources?: readonly RlmContextSource[];
  propose?: RlmDeps['propose'];
  now?: () => number;
  /**
   * Recursion (RLM.rlm): a cell may start a child RLM over a slice, with its own REPL and a share of the parent's
   * remaining allowance, up to RLM_LIMITS.maxRecursionDepth. Off unless set (the server keeps leaf sub-calls only).
   */
  recursion?: boolean;
  /** The tool's wall clock for the whole tree, children included; default RLM_TOOL_LIMITS.wallClockMs. */
  wallClockMs?: number;
}

const SOURCE_KIND = /^[a-z][a-z0-9_]{0,39}$/;

const ArgsSchema = z.object({
  // ToolGateway injects these from RunContext; the handler reads the context's workspace, never these.
  workspaceId: z.string().min(1).optional(),
  workspace_id: z.string().min(1).optional(),
  question: z.string().min(1).max(RLM_TOOL_LIMITS.questionChars),
  context: z.string().min(1).max(RLM_TOOL_LIMITS.inlineContextChars).optional(),
  source: z.object({
    kind: z.string().regex(SOURCE_KIND),
    ref: z.string().min(1).max(RLM_TOOL_LIMITS.sourceRefChars),
  }).strict().optional(),
}).strict().refine((a) => (a.context === undefined) !== (a.source === undefined), { message: 'pass exactly one of context or source' });
type RlmToolArgs = z.infer<typeof ArgsSchema> & Record<string, unknown>;

export interface RlmToolValue {
  treeId: string;
  answer: string;
  spend: { tokens: number; micros: number };
  allowance: { tokens: number; micros: number };
}

export function createRlmTool(deps: RlmToolDeps): ToolDefinition<RlmToolArgs> {
  const sources = new Map<string, RlmContextSource>();
  for (const source of deps.sources ?? []) {
    if (!SOURCE_KIND.test(source.kind) || sources.has(source.kind)) throw new Error(`rlm_query: bad or duplicate source kind ${source.kind}`);
    sources.set(source.kind, source);
  }
  const sourceLines = [...sources.values()].map((s) => ` source.kind "${s.kind}": ${s.describe}`).join(';');
  return {
    name: RLM_TOOL_NAME,
    description:
      'Answer a question about a text too large to read directly (a repository, a long upload). The text is loaded ' +
      'into an isolated sandbox and examined with code and bounded sub-questions, under its own token budget. Pass ' +
      `the question and either \`context\` (inline text, at most ${RLM_TOOL_LIMITS.inlineContextChars} characters) or ` +
      `\`source\` ({kind, ref}) naming text the server loads.${sourceLines ? ` Sources:${sourceLines}.` : ' No sources are configured.'}`,
    argsSchema: ArgsSchema,
    vendor: 'scarloop',
    riskClass: 'read',
    // The answer is drawn from a repository or an upload, text other people wrote.
    trust: 'third_party',
    reversibility: 'reversible',
    // The customer's text reaches the handler and nothing else (audit, idempotency, result copies).
    sensitiveArgs: { paths: ['context'] },
    timeoutMs: RLM_TOOL_LIMITS.timeoutMs,
    rateLimit: { ...RLM_TOOL_LIMITS.rateLimit },
    handler: async ({ args, context, signal }: { args: RlmToolArgs; context: RunContext; signal: AbortSignal }): Promise<RlmToolValue> => {
      const workspaceId = context.workspaceId;
      if (!workspaceId) throw new RlmToolError('RLM_WORKSPACE_REQUIRED');
      const now = deps.now ?? Date.now;
      const text = args.context ?? await resolveSource(sources, args.source!, context, signal);
      if (Buffer.byteLength(text, 'utf8') > RLM_LIMITS.contextBytes) throw new RlmToolError('RLM_CONTEXT_TOO_LARGE');
      if (text.length === 0) throw new RlmToolError('RLM_CONTEXT_EMPTY');
      const ledger = deps.ledgerFor(workspaceId);
      // Retention runs before a tree starts, and a failure refuses the call rather than letting rows accumulate.
      try {
        await ledger.purgeStale(RLM_TOOL_LIMITS.retentionSeconds, now(), RLM_TOOL_LIMITS.purgeLimit);
      } catch {
        throw new RlmToolError('RLM_RETENTION_FAILED');
      }
      const runtime = await deps.runtime(workspaceId);
      const treeId = `rlm-${randomUUID()}`;
      const wallClockMs = deps.wallClockMs ?? RLM_TOOL_LIMITS.wallClockMs;
      // One absolute deadline for the whole tree: a child gets only the time its parent has left.
      const deadline = now() + wallClockMs;
      const treeDeps = (id: string): RlmDeps => ({
        allocate: () => deps.allocate(id),
        propose: deps.propose ?? defaultRlmProposer,
        gateway: runtime.gateway,
        ledger,
        staging: runtime.staging,
        runContext: context,
        rootModel: runtime.rootModel,
        now: deps.now,
        ...(deps.recursion ? {
          child: async (request) => {
            const childId = `${id}-c${request.depth}-${randomUUID().slice(0, 8)}`;
            const childOutcome = await runRlmTree(
              { treeId: childId, question: request.question, context: request.context, signal: request.signal, depth: request.depth, allowance: request.allowance, wallClockMs: Math.max(1, deadline - now()) },
              treeDeps(childId),
            );
            // The child's spend, read back from the ledger like the root's (G-F8).
            const childNodes = await ledger.nodes(childId);
            const used = childNodes.reduce((sum, n) => ({
              tokens: sum.tokens + (n.status === 'done' ? n.usedTokens : n.reservedTokens),
              micros: sum.micros + (n.status === 'done' ? n.usedMicros : n.reservedMicros),
            }), { tokens: 0, micros: 0 });
            return { status: childOutcome.status, used, ...(childOutcome.status === 'final' ? { answer: childOutcome.answer } : { code: (childOutcome as { code?: string }).code }) };
          },
        } : {}),
      });
      const outcome = await runRlmTree(
        // The tool's own wall clock, not the tree maximum.
        { treeId, question: args.question, context: text, signal, wallClockMs },
        treeDeps(treeId),
      );
      if (outcome.status !== 'final') throw new RlmToolError(stopCode(outcome));
      if (outcome.answer.trim() === '') throw new RlmToolError('RLM_EMPTY_ANSWER');
      // Spend is read back from the ledger, not reported by the proposer.
      const nodes = await ledger.nodes(treeId);
      const spend = nodes.reduce((sum, n) => ({
        tokens: sum.tokens + (n.status === 'done' ? n.usedTokens : n.reservedTokens),
        micros: sum.micros + (n.status === 'done' ? n.usedMicros : n.reservedMicros),
      }), { tokens: 0, micros: 0 });
      // With recursion, the children's trees count too (each child's spend was also settled on its parent's node).
      return {
        treeId, answer: outcome.answer, spend,
        allowance: { tokens: RLM_LIMITS.treeTokenAllowance, micros: RLM_LIMITS.treeCostAllowanceMicros },
      };
    },
  };
}

async function resolveSource(sources: ReadonlyMap<string, RlmContextSource>, ref: { kind: string; ref: string }, context: RunContext, signal: AbortSignal): Promise<string> {
  const source = sources.get(ref.kind);
  if (!source) throw new RlmToolError('RLM_SOURCE_UNKNOWN');
  let text: unknown;
  try {
    text = await source.resolve(ref.ref, context, signal);
  } catch {
    // The resolver's message may name paths or rows; the model gets the code only.
    throw new RlmToolError('RLM_SOURCE_FAILED');
  }
  if (typeof text !== 'string') throw new RlmToolError('RLM_SOURCE_FAILED');
  return text;
}

function stopCode(outcome: Exclude<RlmOutcome, { status: 'final' }>): string {
  switch (outcome.status) {
    case 'budget_stopped': return `RLM_BUDGET_STOPPED:${outcome.code ?? 'TREE_BUDGET_EXCEEDED'}`;
    case 'cell_limit': return 'RLM_CELL_LIMIT';
    case 'wall_clock': return 'RLM_WALL_CLOCK';
    case 'aborted': return 'RLM_ABORTED';
    default: return `RLM_FAILED:${outcome.code ?? 'RLM_UNEXPECTED'}`;
  }
}

/** The root model's instructions. Must stay under `systemPromptMaxBytes` (G-F15), inside turn overhead reserve. */
export const RLM_ROOT_SYSTEM_PROMPT = [
  'You answer a question about a large text you cannot see directly. The text is held in a sandboxed Node.js REPL',
  '(no network, no files except your own). Each turn, reply with exactly one of:',
  '1. One JavaScript cell in a ```js fenced block. In the cell:',
  '   - RLM.context() returns the whole text as a string.',
  `   - Whatever the cell prints with console.log is shown to you next turn (the first ${RLM_LIMITS.cellOutputCharsToModel} characters).`,
  `   - RLM.sub(id, prompt, slice) asks a helper model one question about a slice of at most ${RLM_LIMITS.subcallContextChars}`,
  `     characters (id: letters, digits, _ or -, at most 32). At most ${RLM_LIMITS.maxSubcallsPerTree} per task; answers`,
  '     arrive next turn in the transcript and from RLM.results().',
  '2. A line "FINAL: <answer>" when you can answer.',
  `You have at most ${RLM_LIMITS.cellsPerTree} cells and a fixed token budget. Prefer code (search, slice, count) to`,
  'sub-calls, and answer as soon as you can.',
].join('\n');

/** BAR §2 grammar. A FINAL line before any fence wins; else the first fenced block is the cell; else the reply is final. */
export function parseRootReply(content: string): RootAction {
  const fence = /```(?:js|javascript|node)?[^\S\n]*\n([\s\S]*?)```/.exec(content);
  const finalLine = /^[^\S\n]*FINAL:[^\S\n]*([\s\S]*)$/m.exec(content);
  if (finalLine && (!fence || finalLine.index < fence.index)) return { kind: 'final', answer: finalLine[1]!.trim() };
  if (fence) return { kind: 'cell', code: fence[1]! };
  return { kind: 'final', answer: content.trim() };
}

/**
 * The default proposer: one `chat` call per turn, the system prompt above, and the question and transcript as one
 * JSON user message, which is what the controller's admission estimate measures.
 */
/** Added to the root prompt when recursion is on for this tree (and depth is left). */
export const RLM_RECURSION_PROMPT = [
  '   - RLM.rlm(id, question, slice) starts a CHILD RLM over the slice: a whole RLM with its own REPL and part of your',
  '     budget, for a part too big or too complex for one helper question (e.g. one chapter of a book). Its answer',
  '     arrives like a sub() answer. Split big problems into parts with rlm(), and combine their answers in code.',
].join('\n');

export async function defaultRlmProposer(
  input: { question: string; transcript: readonly TranscriptEntry[]; maxOutputTokens: number; timeoutMs: number; signal?: AbortSignal; recursion?: boolean },
  chat: (request: ChatRequest) => Promise<ChatResponse>,
): Promise<RootAction> {
  const system = input.recursion ? RLM_ROOT_SYSTEM_PROMPT.replace('\n2. A line "FINAL:', '\n' + RLM_RECURSION_PROMPT + '\n2. A line "FINAL:') : RLM_ROOT_SYSTEM_PROMPT;
  const response = await chat({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: JSON.stringify({ question: input.question, transcript: input.transcript }) },
    ],
    maxTokens: input.maxOutputTokens,
    signal: input.signal,
  });
  return parseRootReply(response.content ?? '');
}
