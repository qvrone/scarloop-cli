/**
 * `rlm.subcall`: the one gateway tool a recursive sub-call may use.
 *
 * The handler is the provider boundary. Before any model access it consumes an admitted node: the node must exist in
 * this tree, be an open sub-call, match the capability hash, and the lease fence must be current (`TreeLedger.consume`).
 * The raw provider is reachable only through `gatewayOnly` and a per-call `UsageLimitedProvider`, so a call outside
 * the handler throws `RLM_GATEWAY_BYPASS` and a call inside it always reserves against the workspace caps.
 *
 * `workspaceId` comes from RunContext (ToolGateway discards caller values). Node, tree and capability come from the
 * controller's admission; the handler never creates a node.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition, RunContext } from '../types.js';
import type { ChatMessage, ChatResponse, LLMProvider } from '../providers/types.js';
import { UsageLimitedProvider, withModelUsageScope, type ModelUsageStore } from '../model-routing/usage-limits.js';
import type { ModelPrice } from '../model-routing/prices.js';
import { RLM_LIMITS } from './limits.js';
import { chargedMicros, limiterContextTokens } from './cost.js';
import { ledgerError, type TreeLedger, type Usage } from './tree-ledger.js';

export const RLM_SUBCALL_TOOL_NAME = 'rlm.subcall';
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const inGatewayTool = new AsyncLocalStorage<true>();

/** The question and the slice the handler answers. Held in process memory per node, never in gateway args (G25). */
export interface StagedSubcall { prompt: string; context: string }

/**
 * Hands a sub-call's prompt and context to its handler without putting them in the gateway's args, so no audit,
 * result or idempotency copy can carry them. `put` is the controller's; `take` is the handler's, and only after
 * `consume` has admitted the node. `take` removes the entry, so one admitted node is answered from one stage only.
 */
export class SubcallStaging {
  private readonly staged = new Map<string, StagedSubcall>();
  put(nodeId: string, value: StagedSubcall): void { this.staged.set(nodeId, value); }
  take(nodeId: string): StagedSubcall | undefined {
    const value = this.staged.get(nodeId);
    this.staged.delete(nodeId);
    return value;
  }
  discard(nodeId: string): void { this.staged.delete(nodeId); }
}

export class RlmGatewayBypassError extends Error {
  readonly code = 'RLM_GATEWAY_BYPASS' as const;
  constructor() {
    super('RLM_GATEWAY_BYPASS: a sub-call model call must run inside rlm.subcall');
    this.name = 'RlmGatewayBypassError';
  }
}

/** Wraps a provider so it answers only while `rlm.subcall` is running. Any other caller gets RLM_GATEWAY_BYPASS. */
export function gatewayOnly(inner: LLMProvider): LLMProvider {
  return {
    name: inner.name,
    supportsDeferredTools: inner.supportsDeferredTools,
    chat(request) {
      if (inGatewayTool.getStore() !== true) return Promise.reject(new RlmGatewayBypassError());
      return inner.chat(request);
    },
  };
}

const SubcallArgsSchema = z.object({
  // ToolGateway injects these from RunContext; the handler never reads them (the context wins).
  workspaceId: z.string().min(1).optional(),
  workspace_id: z.string().min(1).optional(),
  treeId: z.string().min(1).max(200),
  nodeId: z.string().min(1).max(200),
  /** 32 random bytes, hex. Only its sha256 is stored in the ledger. */
  capability: z.string().regex(/^[0-9a-f]{64}$/),
  fence: z.number().int().positive(),
  maxOutputTokens: z.number().int().min(1).max(4096),
}).strict();

export type SubcallArgs = z.infer<typeof SubcallArgsSchema> & Record<string, unknown>;
/** Answer plus the verified usage the controller settles after checkpointing it. */
export interface SubcallValue { answer: string; usage: Usage }

export interface SubcallToolDependencies {
  /** The raw provider. Never called except through `gatewayOnly` and the per-call limiter below. */
  llm: LLMProvider;
  ledger: TreeLedger;
  staging: SubcallStaging;
  usageStore: ModelUsageStore;
  modelId: string;
  price: ModelPrice;
}

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The exact messages a sub-call sends. The controller estimates admission from the same function. */
export function subcallMessages(prompt: string, context: string): ChatMessage[] {
  return [
    { role: 'system', content: 'Answer the question using only the provided context slice. Be brief.' },
    { role: 'user', content: `${prompt}\n\n---\n${context}` },
  ];
}

export function createRlmSubcallTool(deps: SubcallToolDependencies): ToolDefinition<SubcallArgs> {
  return {
    name: RLM_SUBCALL_TOOL_NAME,
    description: 'Answer one bounded question about a slice of the context variable. Leaf call: no tools, no REPL.',
    argsSchema: SubcallArgsSchema,
    vendor: 'scarloop',
    riskClass: 'read',
    reversibility: 'reversible',
    // G25: the capability is a bearer credential, so it is declared sensitive and never reaches the audit record, the
    // result copy or the idempotency record. The prompt and context are not args at all (see SubcallStaging): a short
    // value declared here would be substring-scrubbed out of returned keys such as `micros`.
    sensitiveArgs: { paths: ['capability'] },
    timeoutMs: 120_000,
    handler: async ({ args, context, signal }: { args: SubcallArgs; context: RunContext; signal: AbortSignal }): Promise<SubcallValue> => {
      if (!context.workspaceId) throw new Error('rlm.subcall requires a workspace');
      if (deps.ledger.workspaceId !== undefined && deps.ledger.workspaceId !== context.workspaceId) throw ledgerError('RLM_WORKSPACE_MISMATCH');
      // Admission check first: nothing below runs for a node that was not admitted, consumed once, for this capability.
      await deps.ledger.consume(args.treeId, args.nodeId, sha256Hex(args.capability), args.fence);
      const staged = deps.staging.take(args.nodeId);
      if (!staged) {
        // Admitted and consumed but never staged: no model call was made, so the reservation is kept as failed.
        await deps.ledger.markFailed(args.treeId, args.nodeId, args.fence).catch(() => undefined);
        throw ledgerError('RLM_STAGE_MISSING');
      }
      const messages = subcallMessages(staged.prompt, staged.context);
      // One limiter per call, sized to this call's own bound, so the workspace reservation equals the tree's.
      const limited = new UsageLimitedProvider({
        inner: gatewayOnly(deps.llm), store: deps.usageStore, modelId: deps.modelId,
        contextTokens: limiterContextTokens(messages, args.maxOutputTokens), maxOutputTokens: args.maxOutputTokens, price: deps.price,
      });
      let response: ChatResponse;
      try {
        response = await withModelUsageScope({ workspaceId: context.workspaceId, treeId: args.treeId }, () =>
          inGatewayTool.run(true, () => limited.chat({ messages, maxTokens: args.maxOutputTokens, signal })));
      } catch (error) {
        // The vendor may have done work we cannot see: keep the reservation, mark the node failed.
        await deps.ledger.markFailed(args.treeId, args.nodeId, args.fence).catch(() => undefined);
        // FW-2 G-F10: a coded error, never the vendor's text, so the gateway's audit `error` field carries no provider
        // message. An error that carries an upper-case code (a limiter refusal such as BUDGET_EXCEEDED, a ledger code)
        // keeps that code and nothing else. This tool declares no retry, so the gateway's transient-error
        // classification does not apply to it.
        const code = (error as { code?: unknown }).code;
        throw ledgerError(typeof code === 'string' && ERROR_CODE.test(code) ? code : 'RLM_SUBCALL_PROVIDER_ERROR');
      }
      const usage: Usage = {
        tokens: response.usage.totalTokens,
        micros: chargedMicros(response.usage, deps.llm.name, deps.price),
      };
      return { answer: response.content ?? '', usage };
    },
  };
}
