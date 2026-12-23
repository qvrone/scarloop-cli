/**
 * Shared allowance and ownership for one RLM tree.
 *
 * Admission is the one place a model call may be reserved. The handler for `rlm.subcall` consumes an admitted node
 * (one use, bound to its capability hash and fence) before any provider access. Every mutating call presents the
 * tree's lease generation (`fence`): a takeover bumps it, and a stale controller is refused `RLM_LEASE_LOST`.
 *
 * Migration 309 caps workspace and provider totals; the tree caps (tokens and micros) live here.
 * `ledger.postgres.ts` runs the same `admitNode` math under a row lock on the root node.
 */
import { RLM_LIMITS } from './limits.js';
import type { Checkpoint } from './types.js';

export type NodeKind = 'root' | 'turn' | 'subcall';
export type NodeStatus = 'open' | 'in_flight' | 'done' | 'failed';
export type AdmitCode = 'SUBCALL_LIMIT' | 'DEPTH_LIMIT' | 'TREE_BUDGET_EXCEEDED' | 'SUBCALL_UNKNOWN';

export interface NodeRecord {
  id: string;
  parentId: string | null;
  depth: number;
  kind: NodeKind;
  status: NodeStatus;
  reservedTokens: number;
  usedTokens: number;
  reservedMicros: number;
  usedMicros: number;
  /** sha256 of id + prompt + context for a sub-call; null for turns. A paid key is never re-admitted. */
  requestKey: string | null;
  /** sha256 of the handler capability; null for turns. */
  capabilitySha256: string | null;
}

export interface Candidate {
  id: string;
  parentId: string | null;
  depth: number;
  kind: NodeKind;
  estTokens: number;
  estMicros: number;
  requestKey: string | null;
  capabilitySha256: string | null;
}

export interface Usage { tokens: number; micros: number }
/** The allowance of a root tree. A child RLM's tree gets its parent's reserved share instead (acquireLease). */
export const TREE_ALLOWANCE: Usage = Object.freeze({ tokens: RLM_LIMITS.treeTokenAllowance, micros: RLM_LIMITS.treeCostAllowanceMicros });
export type Admission = { ok: true } | { ok: false; code: AdmitCode };
export interface TreeState { status: 'absent' | 'running' | 'failed'; failureCode?: string }

/** Pure admission math. `nodes` are the tree's existing nodes. Order of checks is fixed by BAR §4 and §13.3. */
export function admitNode(nodes: readonly NodeRecord[], candidate: Candidate, parentDepth: number | undefined, allowance: Usage = TREE_ALLOWANCE): Admission {
  // G26: a request key is admitted once, in any status. Checked here, under the same lock as every other test, so two
  // identical requests racing in one cell cannot both be admitted (the controller no longer pre-checks).
  if (candidate.requestKey !== null && nodes.some((n) => n.requestKey === candidate.requestKey)) {
    return { ok: false, code: 'SUBCALL_UNKNOWN' };
  }
  if (candidate.kind === 'subcall') {
    if (parentDepth === undefined || candidate.depth !== parentDepth + 1 || candidate.depth > RLM_LIMITS.maxDepth) {
      return { ok: false, code: 'DEPTH_LIMIT' };
    }
    const subcalls = nodes.filter((n) => n.kind === 'subcall').length;
    if (subcalls + 1 > RLM_LIMITS.maxSubcallsPerTree) return { ok: false, code: 'SUBCALL_LIMIT' };
  }
  if (!Number.isSafeInteger(candidate.estTokens) || candidate.estTokens <= 0) return { ok: false, code: 'TREE_BUDGET_EXCEEDED' };
  if (!Number.isSafeInteger(candidate.estMicros) || candidate.estMicros <= 0) return { ok: false, code: 'TREE_BUDGET_EXCEEDED' };
  const tokens = nodes.reduce((sum, n) => sum + n.reservedTokens, 0);
  const micros = nodes.reduce((sum, n) => sum + n.reservedMicros, 0);
  if (tokens + candidate.estTokens > allowance.tokens) return { ok: false, code: 'TREE_BUDGET_EXCEEDED' };
  if (micros + candidate.estMicros > allowance.micros) return { ok: false, code: 'TREE_BUDGET_EXCEEDED' };
  return { ok: true };
}

/** A ledger failure carries `.code` so the controller can map it to a tree outcome. */
export function ledgerError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

export interface TreeLedger {
  /** The workspace this ledger is bound to. Undefined only for the in-memory test ledger. */
  readonly workspaceId?: string;
  /** Creates the tree's root if absent and takes the lease. Returns the fence (generation). Busy while a lease is live. */
  acquireLease(treeId: string, nowMs: number, allowance?: Usage): Promise<number>;
  /** Extends a live lease. A stale fence is refused `RLM_LEASE_LOST`. */
  renewLease(treeId: string, fence: number, nowMs: number): Promise<void>;
  /** Admits and records a node atomically, or refuses with a code and records nothing. */
  admit(treeId: string, candidate: Candidate, fence: number): Promise<Admission>;
  /** Handler step: `open` sub-call with a matching capability becomes `in_flight`, once. Throws a coded error otherwise. */
  consume(treeId: string, nodeId: string, capabilitySha256: string, fence: number): Promise<void>;
  /** Replaces the node's reservation with its measured usage and marks it `done`. */
  settle(treeId: string, nodeId: string, used: Usage, fence: number): Promise<void>;
  /** Marks a node `failed` and keeps its reservation: the spend is unknown, so it is never released. */
  markFailed(treeId: string, nodeId: string, fence: number): Promise<void>;
  /** Appends a checkpoint. `seq` must be the next integer; a gap or repeat throws. */
  checkpoint(treeId: string, cp: Checkpoint, fence: number): Promise<void>;
  checkpoints(treeId: string): Promise<Checkpoint[]>;
  nodes(treeId: string): Promise<NodeRecord[]>;
  /** Any sub-call node already admitted for this request key, in any status. */
  findSubcall(treeId: string, requestKey: string): Promise<NodeRecord | undefined>;
  treeState(treeId: string): Promise<TreeState>;
  /** Terminal: the tree answers `failed` from now on and spends nothing. */
  failTree(treeId: string, code: string, fence: number): Promise<void>;
  /**
   * FW-2 retention: deletes the nodes and checkpoints of at most `limit` trees in this ledger's workspace that have
   * been idle longer than `retentionSeconds` and hold no live lease. Returns the trees deleted.
   */
  purgeStale(retentionSeconds: number, nowMs: number, limit: number): Promise<number>;
}

interface TreeRecord {
  nodes: Map<string, NodeRecord>;
  cps: Checkpoint[];
  generation: number;
  lease?: { generation: number; expiresMs: number };
  status: 'running' | 'failed';
  failureCode?: string;
  /** Fixed when the tree is created; never raised later. */
  allowance: Usage;
}

export class InMemoryTreeLedger implements TreeLedger {
  private readonly trees = new Map<string, TreeRecord>();
  /** Test seam: when set, the next checkpoint write rejects. Never set in production code. */
  failNextCheckpoint = false;

  constructor(readonly workspaceId?: string) {}

  private tree(treeId: string): TreeRecord {
    let t = this.trees.get(treeId);
    if (!t) {
      t = { nodes: new Map(), cps: [], generation: 0, status: 'running', allowance: TREE_ALLOWANCE };
      this.trees.set(treeId, t);
    }
    return t;
  }

  /** In memory the last activity is the lease's last expiry (every renewal moves it); the process holds nothing longer. */
  async purgeStale(retentionSeconds: number, nowMs: number, limit: number): Promise<number> {
    let purged = 0;
    for (const [id, t] of this.trees) {
      if (purged >= limit) break;
      const expires = t.lease?.expiresMs ?? 0;
      if (expires <= nowMs - retentionSeconds * 1000) { this.trees.delete(id); purged++; }
    }
    return purged;
  }

  private fenced(treeId: string, fence: number): TreeRecord {
    const t = this.tree(treeId);
    if (!t.lease || t.lease.generation !== fence) throw ledgerError('RLM_LEASE_LOST');
    return t;
  }

  async acquireLease(treeId: string, nowMs: number, allowance?: Usage): Promise<number> {
    const fresh = !this.trees.has(treeId);
    const t = this.tree(treeId);
    // A child tree's allowance is its parent's reserved share, set once at creation and never above the root's.
    if (fresh && allowance) t.allowance = { tokens: Math.min(allowance.tokens, TREE_ALLOWANCE.tokens), micros: Math.min(allowance.micros, TREE_ALLOWANCE.micros) };
    if (t.lease && t.lease.expiresMs > nowMs) throw ledgerError('RLM_TREE_BUSY');
    // The root row is created here, as in the Postgres ledger, so children always have a parent to check.
    if (!t.nodes.has(treeId)) {
      t.nodes.set(treeId, {
        id: treeId, parentId: null, depth: 0, kind: 'root', status: 'open', reservedTokens: 0, usedTokens: 0,
        reservedMicros: 0, usedMicros: 0, requestKey: null, capabilitySha256: null,
      });
    }
    t.generation += 1;
    t.lease = { generation: t.generation, expiresMs: nowMs + RLM_LIMITS.leaseTtlMs };
    return t.generation;
  }

  async renewLease(treeId: string, fence: number, nowMs: number): Promise<void> {
    const t = this.fenced(treeId, fence);
    t.lease = { generation: fence, expiresMs: nowMs + RLM_LIMITS.leaseTtlMs };
  }

  async admit(treeId: string, candidate: Candidate, fence: number): Promise<Admission> {
    const t = this.fenced(treeId, fence);
    const existing = [...t.nodes.values()];
    const parent = candidate.parentId === null ? undefined : t.nodes.get(candidate.parentId)?.depth;
    const verdict = admitNode(existing, candidate, parent, t.allowance);
    if (!verdict.ok) return verdict;
    t.nodes.set(candidate.id, {
      id: candidate.id, parentId: candidate.parentId, depth: candidate.depth, kind: candidate.kind, status: 'open',
      reservedTokens: candidate.estTokens, usedTokens: 0, reservedMicros: candidate.estMicros, usedMicros: 0,
      requestKey: candidate.requestKey, capabilitySha256: candidate.capabilitySha256,
    });
    return { ok: true };
  }

  async consume(treeId: string, nodeId: string, capabilitySha256: string, fence: number): Promise<void> {
    const t = this.fenced(treeId, fence);
    const node = t.nodes.get(nodeId);
    if (!node || node.kind !== 'subcall') throw ledgerError('RLM_NODE_UNKNOWN');
    if (node.status !== 'open') throw ledgerError('RLM_NODE_CONSUMED');
    if (node.capabilitySha256 !== capabilitySha256) throw ledgerError('RLM_CAPABILITY_INVALID');
    node.status = 'in_flight';
  }

  async settle(treeId: string, nodeId: string, used: Usage, fence: number): Promise<void> {
    const t = this.fenced(treeId, fence);
    const node = t.nodes.get(nodeId);
    if (!node) throw ledgerError('RLM_NODE_UNKNOWN');
    if (!Number.isSafeInteger(used.tokens) || used.tokens < 0 || used.tokens > node.reservedTokens) throw ledgerError('RLM_USAGE_INVALID');
    if (!Number.isSafeInteger(used.micros) || used.micros < 0 || used.micros > node.reservedMicros) throw ledgerError('RLM_USAGE_INVALID');
    node.usedTokens = used.tokens;
    node.reservedTokens = used.tokens;
    node.usedMicros = used.micros;
    node.reservedMicros = used.micros;
    node.status = 'done';
  }

  async markFailed(treeId: string, nodeId: string, fence: number): Promise<void> {
    const t = this.fenced(treeId, fence);
    const node = t.nodes.get(nodeId);
    if (!node) throw ledgerError('RLM_NODE_UNKNOWN');
    node.status = 'failed';
  }

  async checkpoint(treeId: string, cp: Checkpoint, fence: number): Promise<void> {
    const t = this.fenced(treeId, fence);
    if (this.failNextCheckpoint) {
      this.failNextCheckpoint = false;
      throw ledgerError('CHECKPOINT_FAILED');
    }
    if (cp.seq !== t.cps.length + 1) throw ledgerError('RLM_CHECKPOINT_SEQ');
    t.cps.push(cp);
  }

  async checkpoints(treeId: string): Promise<Checkpoint[]> {
    return [...this.tree(treeId).cps];
  }

  async nodes(treeId: string): Promise<NodeRecord[]> {
    return [...this.tree(treeId).nodes.values()].map((n) => ({ ...n }));
  }

  async findSubcall(treeId: string, requestKey: string): Promise<NodeRecord | undefined> {
    const node = [...this.tree(treeId).nodes.values()].find((n) => n.kind === 'subcall' && n.requestKey === requestKey);
    return node ? { ...node } : undefined;
  }

  async treeState(treeId: string): Promise<TreeState> {
    const t = this.trees.get(treeId);
    if (!t) return { status: 'absent' };
    return { status: t.status, failureCode: t.failureCode };
  }

  async failTree(treeId: string, code: string, fence: number): Promise<void> {
    const t = this.fenced(treeId, fence);
    t.status = 'failed';
    t.failureCode = code;
  }
}
