/**
 * The RLM tree controller.
 *
 * Context is a variable in the isolated REPL: the host writes it once and re-verifies its digest before every cell.
 * The root model is called only through a usage-limited provider built here, so the proposer receives `chat` and
 * nothing else. A cell can only PRINT sub-call requests; each one is admitted by the ledger and then dispatched through
 * `deps.gateway.invoke('rlm.subcall')`, whose handler consumes the admitted node before any provider access.
 *
 * One controller owns a tree at a time: `acquireLease` returns a fence and every write carries it. A failure latches:
 * no further dequeue or admission, started calls drain, pending checkpoints drain, then the tree is marked failed.
 */
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import type { RunContext } from '../types.js';
import type { ToolInvocationResult } from '../gateway.js';
import type { ChatRequest, ChatResponse, LLMProvider } from '../providers/types.js';
import { UsageLimitedProvider, withModelUsageScope, type ModelUsageStore } from '../model-routing/usage-limits.js';
import type { ModelPrice } from '../model-routing/prices.js';
import { RLM_LIMITS } from './limits.js';
import { parseCellOutput, type SubcallRequest } from './protocol.js';
import { replPrelude } from './prelude.js';
import { chargedMicros, limiterContextTokens, reservationMicros } from './cost.js';
import { ledgerError, TREE_ALLOWANCE, type TreeLedger, type Candidate, type Usage } from './tree-ledger.js';
import { RLM_SUBCALL_TOOL_NAME, sha256Hex, subcallMessages, type SubcallStaging, type SubcallValue } from './subcall-tool.js';
import type { Checkpoint, CellPayload, StartPayload, SubcallOutcome, SubcallPayload } from './types.js';

/** The sandbox surface the controller uses. `IsolatedSandbox` + `WorkspaceEditingSandbox` satisfy it. */
export interface RlmSandbox {
  /** The controller refuses any sandbox that does not report one of `ISOLATED_KINDS` (G-F1). */
  readonly isolation: string;
  /** Where the sandbox's files are, as the cell sees them; default /workspace (the Docker sandbox's mount). */
  readonly workspaceRoot?: string;
  writeWorkspaceFile(relativePath: string, content: Buffer, precondition: { kind: 'create' }, options?: { maxBytes?: number }): Promise<unknown>;
  collectWorkspaceFile(relativePath: string, options?: { maxBytes?: number }): Promise<{ sha256: string }>;
  exec(request: { command: string; args?: readonly string[]; timeoutMs?: number; maxOutputBytes?: number }, signal?: AbortSignal):
    Promise<{ exitCode: number | null; stdout: string; timedOut: boolean; sandboxTerminated: boolean }>;
  release(): Promise<void>;
}

export interface RlmGateway {
  invoke(toolName: string, args: Record<string, unknown>, runContext: RunContext): Promise<ToolInvocationResult>;
}

export type SubcallResult = SubcallOutcome;
export interface TranscriptEntry { cellIndex: number; modelOutput: string; exitCode: number | null; timedOut: boolean; results: SubcallResult[] }
export type RootAction = { kind: 'cell'; code: string } | { kind: 'final'; answer: string };

/** The root model and its usage store. The controller wraps it; the proposer never sees the raw provider. */
export interface RootModel { llm: LLMProvider; store: ModelUsageStore; modelId: string; price: ModelPrice }

/** A child RLM run (recursion on): its own tree, REPL and allowance; `used` is read back from its ledger. */
export type ChildRun = (request: { question: string; context: string; allowance: Usage; depth: number; signal?: AbortSignal }) =>
  Promise<{ status: string; answer?: string; code?: string; used: Usage }>;

export interface RlmDeps {
  allocate(): Promise<RlmSandbox>;
  /** Recursion: present only when the host turns it on. Absent, RLM.rlm requests are refused DEPTH_LIMIT. */
  child?: ChildRun;
  /**
   * Builds the root prompt from `input` and calls the model only through `chat`. The estimate reserved for a turn is
   * the transcript and question bytes plus `promptOverheadBytes`, so the system prompt must fit in that overhead.
   */
  propose(input: { question: string; transcript: readonly TranscriptEntry[]; maxOutputTokens: number; timeoutMs: number; signal?: AbortSignal; recursion?: boolean },
    chat: (request: ChatRequest) => Promise<ChatResponse>): Promise<RootAction>;
  gateway: RlmGateway;
  ledger: TreeLedger;
  /** Shared with the `rlm.subcall` handler: where a sub-call's prompt and context wait until the handler takes them. */
  staging: SubcallStaging;
  runContext: RunContext;
  rootModel: RootModel;
  now?: () => number;
}

export interface RlmInput {
  /** Recursion depth of this tree (0 = the root); set by the parent for a child. */
  depth?: number;
  /** The tree's allowance; a child's is its parent's reserved share. Absent: the root allowance. */
  allowance?: Usage;
  treeId: string; question: string; context: string; signal?: AbortSignal;
  /** A caller's own wall clock for a fresh tree, clamped to `wallClockMsPerTree`. A resume keeps its stored deadline. */
  wallClockMs?: number;
}

/** The isolation kinds `IsolatedExecutionProvider` reports. Anything else (a host runner, a missing field) is refused. */
// 'os-sandbox': the Rust runner (crates/scarloop-sandbox: sandbox-exec on macOS, Landlock + seccomp on Linux) with no
// network and writes only in the tree's own folder, as the scarloop CLI runs it (packages/scarloop-cli/runtime/rlm-local.ts).
const ISOLATED_KINDS: ReadonlySet<string> = new Set(['container', 'microvm', 'os-sandbox']);

export type RlmOutcome =
  | { status: 'final'; treeId: string; answer: string }
  | { status: 'budget_stopped' | 'cell_limit' | 'wall_clock' | 'aborted'; treeId: string; code?: string }
  | { status: 'failed'; treeId: string; code: string };

/** Errors the controller turns into a `failed` outcome. Anything else is a bug and propagates. */
const TREE_FAILURES = new Set([
  'CHECKPOINT_FAILED', 'RLM_USAGE_INVALID', 'SANDBOX_TERMINATED', 'CONTEXT_TAMPERED', 'CELL_TOO_LARGE',
  'RLM_LEASE_LOST', 'RLM_TREE_BUSY', 'RLM_CHECKPOINT_SEQ', 'RLM_NODE_UNKNOWN', 'RLM_TURN_CALL_LIMIT', 'RLM_NOT_ISOLATED',
]);

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const refusal = (code: string): never => { throw ledgerError(code); };

export async function runRlmTree(input: RlmInput, deps: RlmDeps): Promise<RlmOutcome> {
  const { treeId, question, context, signal } = input;
  const now = deps.now ?? Date.now;
  if (bytes(context) > RLM_LIMITS.contextBytes) throw new Error('CONTEXT_TOO_LARGE');
  const contextSha = sha256(context);

  // G27: a ledger bound to another workspace is refused before any lease, node or model call. Nothing is written.
  if (deps.ledger.workspaceId !== undefined && deps.ledger.workspaceId !== deps.runContext.workspaceId) {
    return { status: 'failed', treeId, code: 'RLM_WORKSPACE_MISMATCH' };
  }

  // One owner at a time. A busy tree is refused before any spend.
  let fence: number;
  try {
    fence = await deps.ledger.acquireLease(treeId, now(), input.allowance);
  } catch (error) {
    return { status: 'failed', treeId, code: (error as { code?: string }).code ?? 'RLM_TREE_BUSY' };
  }

  let writes: Promise<void> = Promise.resolve();
  let sandbox: RlmSandbox | undefined;
  // Latch: set by the first failure. No dequeue, admission or model call starts once it is set (G20).
  let stopCode: string | undefined;
  try {
    const state = await deps.ledger.treeState(treeId);
    if (state.status === 'failed') return { status: 'failed', treeId, code: state.failureCode ?? 'FAILED' };

    const prior = await deps.ledger.checkpoints(treeId);
    const startCp = prior.find((cp) => cp.kind === 'start');
    const startPayload = startCp?.payload as StartPayload | undefined;
    if (startPayload && startPayload.contextSha256 !== contextSha) return { status: 'failed', treeId, code: 'CONTEXT_TAMPERED' };
    const finalCp = prior.find((cp) => cp.kind === 'final');
    if (finalCp) return { status: 'final', treeId, answer: (finalCp.payload as { answer: string }).answer };

    // The deadline is absolute and fixed at first start; resume restores it (G24).
    const window = Math.min(RLM_LIMITS.wallClockMsPerTree, Math.max(1, input.wallClockMs ?? RLM_LIMITS.wallClockMsPerTree));
    const deadline = startPayload?.deadlineMs ?? now() + window;

    const transcript: TranscriptEntry[] = [];
    const paid = new Map<string, SubcallResult>();
    let cellIndex = 0;
    for (const cp of prior) {
      if (cp.kind === 'subcall_result') {
        const p = cp.payload as SubcallPayload;
        paid.set(p.key, p.status === 'ok' ? { id: p.subcallId, status: 'ok', answer: p.answer ?? '' } : { id: p.subcallId, status: 'refused', code: p.code ?? 'SUBCALL_FAILED' });
      } else if (cp.kind === 'cell') {
        const p = cp.payload as CellPayload;
        cellIndex = p.cellIndex;
        transcript.push({ cellIndex: p.cellIndex, modelOutput: p.stdout, exitCode: p.exitCode, timedOut: p.timedOut, results: p.results });
      }
    }

    // Checkpoints are written one at a time, in order. `seq` stays gap-free under concurrent sub-calls.
    let seq = prior.length;
    const persist = (cp: Omit<Checkpoint, 'seq'>): Promise<void> => {
      const write = writes.then(() => deps.ledger.checkpoint(treeId, { ...cp, seq: ++seq }, fence));
      writes = write.catch(() => undefined);
      return write.catch(() => refusal('CHECKPOINT_FAILED'));
    };

    const timeLeft = (): number => deadline - now();
    const stopped = (): boolean => signal?.aborted === true || timeLeft() <= 0;

    if (prior.length === 0) {
      await persist({ nodeId: null, kind: 'start', digest: contextSha, payload: { contextSha256: contextSha, deadlineMs: deadline } satisfies StartPayload });
    }
    sandbox = await deps.allocate();
    // The REPL runs only in an isolated environment. Checked before the context is written or any cell runs.
    if (!ISOLATED_KINDS.has(String(sandbox.isolation))) refusal('RLM_NOT_ISOLATED');
    await sandbox.writeWorkspaceFile('rlm/context.txt', Buffer.from(context, 'utf8'), { kind: 'create' }, { maxBytes: RLM_LIMITS.contextBytes });

    /**
     * Recursion (RLM.rlm): a child RLM over the given text, with its own REPL and a share of this tree's remaining
     * allowance. The share is admitted here as one sub-call node (so this tree's budget covers it), the child's tree is
     * created with exactly that share as its allowance, and the node is settled with the child's spend read back from
     * the ledger: a child can never spend more than it was given, and the parent never more than its own allowance.
     */
    let childAdmissions: Promise<void> = Promise.resolve();
    const dispatchChild = async (req: SubcallRequest, key: string): Promise<SubcallResult> => {
      const depth = (input.depth ?? 0) + 1;
      const finish = async (result: SubcallResult, nodeId: string | null): Promise<SubcallResult> => {
        await persist({ nodeId, kind: 'subcall_result', digest: key, payload: { subcallId: req.id, nodeId, key, status: result.status === 'ok' ? 'ok' : 'refused', ...(result.status === 'ok' ? { answer: result.answer } : { code: result.code }) } as SubcallPayload });
        paid.set(key, result);
        return result;
      };
      if (!deps.child || depth > RLM_LIMITS.maxRecursionDepth) return finish({ id: req.id, status: 'refused', code: 'DEPTH_LIMIT' }, null);
      // Sibling children start together (one cell may start several): their shares are computed and admitted one at a
      // time, so each sees the reservations of the ones before it (otherwise all would claim half of the same rest).
      const turn = childAdmissions.then(() => admitChild(req, key));
      childAdmissions = turn.then(() => undefined, () => undefined);
      const admitted = await turn;
      if ('result' in admitted) return admitted.result;
      const { nodeId, share } = admitted;
      let out: Awaited<ReturnType<ChildRun>>;
      try {
        out = await deps.child({ question: req.prompt, context: req.context, allowance: share, depth, signal });
      } catch {
        await deps.ledger.markFailed(treeId, nodeId, fence).catch(() => undefined);
        return finish({ id: req.id, status: 'refused', code: 'CHILD_FAILED' }, nodeId);
      }
      const used: Usage = { tokens: Math.min(share.tokens, Math.max(0, Math.floor(out.used.tokens))), micros: Math.min(share.micros, Math.max(0, Math.floor(out.used.micros))) };
      await deps.ledger.settle(treeId, nodeId, used, fence);
      return finish(out.status === 'final' && typeof out.answer === 'string'
        ? { id: req.id, status: 'ok', answer: out.answer }
        : { id: req.id, status: 'refused', code: `CHILD_${String(out.code ?? out.status).toUpperCase().replace(/[^A-Z0-9_:]/g, '_').slice(0, 60)}` }, nodeId);
    };
    /** One child's share, admitted as a sub-call node (called one at a time, see childAdmissions). */
    const admitChild = async (req: SubcallRequest, key: string): Promise<{ nodeId: string; share: Usage } | { result: SubcallResult }> => {
      const refuse = async (code: string) => {
        const result: SubcallResult = { id: req.id, status: 'refused', code };
        await persist({ nodeId: null, kind: 'subcall_result', digest: key, payload: { subcallId: req.id, nodeId: null, key, status: 'refused', code } as SubcallPayload });
        paid.set(key, result);
        return { result };
      };
      const allowance = input.allowance ?? TREE_ALLOWANCE;
      const nodes = await deps.ledger.nodes(treeId);
      const reservedTokens = nodes.reduce((n, x) => n + x.reservedTokens, 0);
      const reservedMicros = nodes.reduce((n, x) => n + x.reservedMicros, 0);
      // Half of what is left, so a child never takes the whole tree and the root can still answer.
      const share: Usage = { tokens: Math.floor((allowance.tokens - reservedTokens) / 2), micros: Math.floor((allowance.micros - reservedMicros) / 2) };
      if (share.tokens < RLM_LIMITS.minChildTokens || share.micros < 1) return refuse('TREE_BUDGET_EXCEEDED');
      const nodeId = randomUUID();
      const capability = randomBytes(RLM_LIMITS.capabilityBytes).toString('hex');
      const admission = await deps.ledger.admit(treeId, {
        id: nodeId, parentId: treeId, depth: 1, kind: 'subcall', estTokens: share.tokens, estMicros: share.micros, requestKey: key, capabilitySha256: sha256Hex(capability),
      }, fence);
      if (!admission.ok) return refuse((admission as { code: string }).code);
      await deps.ledger.consume(treeId, nodeId, sha256Hex(capability), fence);
      return { nodeId, share };
    };

    const dispatch = async (req: SubcallRequest): Promise<SubcallResult> => {
      if (stopCode !== undefined) return { id: req.id, status: 'refused', code: 'TREE_STOPPED' };
      const key = sha256(`${req.id}\0${req.prompt}\0${req.context}`);
      const reused = paid.get(key);
      if (reused) return reused;
      if (stopped()) return { id: req.id, status: 'refused', code: signal?.aborted ? 'ABORTED' : 'WALL_CLOCK' };
      if (req.recursive) return dispatchChild(req, key);

      const nodeId = randomUUID();
      const capability = randomBytes(RLM_LIMITS.capabilityBytes).toString('hex');
      const maxOut = RLM_LIMITS.subcallMaxOutputTokens;
      const ctx = limiterContextTokens(subcallMessages(req.prompt, req.context), maxOut);
      const candidate: Candidate = {
        id: nodeId, parentId: treeId, depth: 1, kind: 'subcall',
        estTokens: ctx + maxOut,
        estMicros: reservationMicros(ctx, maxOut, deps.rootModel.llm.name, deps.rootModel.price),
        requestKey: key, capabilitySha256: sha256Hex(capability),
      };
      // The admission is the one atomic test: a key already on any node (this run, a crashed run, a racing sibling) is
      // refused SUBCALL_UNKNOWN under the root lock, so it is never admitted or paid again (G22, G26).
      const admission = await deps.ledger.admit(treeId, candidate, fence);
      // Cast, not narrowing: the backend compiles this file with strict:false, where `!admission.ok` does not narrow.
      if (!admission.ok) return { id: req.id, status: 'refused', code: (admission as { code: string }).code };

      // The gateway rethrows a handler error (consume refusal, provider error): that is one refused sub-call, not a tree failure.
      // G25: prompt and context travel through the stage, not the gateway args. The stage entry is discarded either way.
      deps.staging.put(nodeId, { prompt: req.prompt, context: req.context });
      const invoked = await deps.gateway.invoke(RLM_SUBCALL_TOOL_NAME, {
        treeId, nodeId, capability, fence, maxOutputTokens: maxOut,
      }, deps.runContext).catch(() => undefined).finally(() => deps.staging.discard(nodeId));
      // A failed call is final for its key: it may have spent tokens we cannot see, so it is never retried.
      if (invoked?.outcome !== 'success') {
        const result: SubcallResult = { id: req.id, status: 'refused', code: 'SUBCALL_FAILED' };
        await persist({ nodeId, kind: 'subcall_result', digest: key, payload: { subcallId: req.id, nodeId, key, status: 'refused', code: 'SUBCALL_FAILED' } satisfies SubcallPayload });
        paid.set(key, result);
        return result;
      }
      const value = invoked.value as SubcallValue;
      const result: SubcallResult = { id: req.id, status: 'ok', answer: value.answer };
      // Checkpoint before settle: a settle failure must not lose a paid answer.
      await persist({ nodeId, kind: 'subcall_result', digest: sha256(value.answer), payload: { subcallId: req.id, nodeId, key, status: 'ok', answer: value.answer } satisfies SubcallPayload });
      paid.set(key, result);
      await deps.ledger.settle(treeId, nodeId, value.usage, fence);
      return result;
    };

    for (let i = cellIndex + 1; i <= RLM_LIMITS.cellsPerTree; i++) {
      if (signal?.aborted) return { status: 'aborted', treeId };
      if (timeLeft() <= 0) return { status: 'wall_clock', treeId };
      await deps.ledger.renewLease(treeId, fence, now());

      // Admit the root turn with the limiter's own bound, then ask the model through the limited `chat` only.
      const turnId = randomUUID();
      const rootMessages = JSON.stringify({ question, transcript });
      const turnMax = RLM_LIMITS.turnMaxOutputTokens;
      const turnCtx = bytes(rootMessages) + RLM_LIMITS.promptOverheadBytes + turnMax;
      const turn = await deps.ledger.admit(treeId, {
        id: turnId, parentId: treeId, depth: 0, kind: 'turn', estTokens: turnCtx + turnMax,
        estMicros: reservationMicros(turnCtx, turnMax, deps.rootModel.llm.name, deps.rootModel.price),
        requestKey: null, capabilitySha256: null,
      }, fence);
      if (!turn.ok) return { status: 'budget_stopped', treeId, code: (turn as { code: string }).code };
      const limited = new UsageLimitedProvider({
        inner: deps.rootModel.llm, store: deps.rootModel.store, modelId: deps.rootModel.modelId,
        contextTokens: turnCtx, maxOutputTokens: turnMax, price: deps.rootModel.price,
      });
      // Settlement follows the call's lifecycle, not the proposer's return value. `started` is set before the vendor
      // call; `spent` only from a returned response (a verified receipt). A started call with no receipt (a provider
      // error the proposer caught, or a BUDGET_EXCEEDED thrown after the store settled) keeps its full reservation.
      let started = false;
      let spent: Usage | undefined;
      // G29: the turn's reservation is sized for ONE model call (`turnCtx`). A second call would be paid by the workspace
      // store but never admitted by the tree, so it is refused before any reservation or vendor call.
      let calls = 0;
      const chat = async (request: ChatRequest): Promise<ChatResponse> => {
        if (++calls > 1) refusal('RLM_TURN_CALL_LIMIT');
        started = true;
        const response = await withModelUsageScope({ workspaceId: deps.runContext.workspaceId!, treeId }, () =>
          limited.chat({ ...request, maxTokens: turnMax, signal }));
        spent = { tokens: response.usage.totalTokens, micros: chargedMicros(response.usage, deps.rootModel.llm.name, deps.rootModel.price) };
        return response;
      };
      let proposal: RootAction;
      try {
        proposal = await deps.propose({ question, transcript, maxOutputTokens: turnMax, timeoutMs: Math.max(1, timeLeft()), signal, recursion: deps.child !== undefined && (input.depth ?? 0) < RLM_LIMITS.maxRecursionDepth }, chat);
      } catch (error) {
        await deps.ledger.markFailed(treeId, turnId, fence).catch(() => undefined);
        throw error;
      }
      if (started && spent === undefined) await deps.ledger.markFailed(treeId, turnId, fence);
      else await deps.ledger.settle(treeId, turnId, spent ?? { tokens: 0, micros: 0 }, fence);
      if (proposal.kind === 'final') {
        await persist({ nodeId: turnId, kind: 'final', digest: sha256(proposal.answer), payload: { answer: proposal.answer } });
        return { status: 'final', treeId, answer: proposal.answer };
      }

      // Verify the context variable is still what the host wrote, then run the cell.
      const code = proposal.code;
      if (bytes(code) > RLM_LIMITS.cellCodeBytes) return { status: 'failed', treeId, code: 'CELL_TOO_LARGE' };
      if ((await sandbox.collectWorkspaceFile('rlm/context.txt')).sha256 !== contextSha) refusal('CONTEXT_TAMPERED');
      const file = `rlm/cell-${i}.js`;
      await sandbox.writeWorkspaceFile(file, Buffer.from(replPrelude(i, sandbox.workspaceRoot) + code, 'utf8'), { kind: 'create' });
      const timeoutMs = Math.min(RLM_LIMITS.cellTimeoutMs, Math.max(1, timeLeft()));
      const run = await sandbox.exec({ command: 'node', args: [file], timeoutMs, maxOutputBytes: RLM_LIMITS.cellOutputBytesRead }, signal);
      if (run.sandboxTerminated) refusal('SANDBOX_TERMINATED');

      // Dispatch the cell's sub-calls: at most `maxConcurrentSubcalls` in flight. Results keep request order.
      const parsed = parseCellOutput(run.stdout);
      const badResults: SubcallResult[] = parsed.badRequests.map((b) => ({ id: b.id ?? '?', status: 'refused', code: 'BAD_REQUEST' }));
      const outcomes: SubcallResult[] = new Array(parsed.subcalls.length);
      const queue = parsed.subcalls.map((req, index) => ({ req, index }));
      const workers = Array.from({ length: Math.min(RLM_LIMITS.maxConcurrentSubcalls, queue.length) }, async () => {
        // Dequeue only while no failure has latched (G20). A thrown error latches and is rethrown after the drain.
        for (let next = queue.shift(); next && stopCode === undefined; next = queue.shift()) {
          try {
            outcomes[next.index] = await dispatch(next.req);
          } catch (error) {
            stopCode ??= (error as { code?: string }).code ?? 'RLM_UNEXPECTED';
            throw error;
          }
        }
      });
      const drained = await Promise.allSettled(workers);
      const failure = drained.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failure) throw failure.reason;
      const results: SubcallResult[] = [...badResults, ...outcomes.filter(Boolean)];

      await sandbox.writeWorkspaceFile(`rlm/results-${i}.json`, Buffer.from(JSON.stringify({ results }), 'utf8'), { kind: 'create' });
      const cellPayload: CellPayload = { cellIndex: i, codeSha256: sha256(code), stdout: parsed.modelOutput, exitCode: run.exitCode, timedOut: run.timedOut, results };
      await persist({ nodeId: null, kind: 'cell', digest: sha256(JSON.stringify(cellPayload)), payload: cellPayload });
      transcript.push({ cellIndex: i, modelOutput: parsed.modelOutput, exitCode: run.exitCode, timedOut: run.timedOut, results });
    }
    return { status: 'cell_limit', treeId };
  } catch (error) {
    const raw = (error as { code?: string }).code;
    if (raw !== undefined && TREE_FAILURES.has(raw)) {
      // Drain pending checkpoints, then record the terminal state. Best effort: a lost lease cannot write it.
      await writes.catch(() => undefined);
      await deps.ledger.failTree(treeId, raw, fence).catch(() => undefined);
      return { status: 'failed', treeId, code: raw };
    }
    // G28: an uncoded error (a proposer outage, a bug) ends THIS call with a coded outcome. The message is not
    // returned. The tree is NOT marked failed: its checkpoints stay, and it resumes once the lease lapses.
    await writes.catch(() => undefined);
    return { status: 'failed', treeId, code: 'RLM_UNEXPECTED' };
  } finally {
    await writes.catch(() => undefined);
    await sandbox?.release();
  }
}
