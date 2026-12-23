/**
 * Postgres `TreeLedger` for. Writes `rlm_nodes` and `rlm_checkpoints` (migration 400).
 *
 * Every operation runs in one transaction that first locks the tree's root row (`id = treeId`, `FOR UPDATE`). That lock
 * serialises admissions, consumption, settlement and checkpoints for a tree, and every mutating call compares the lease
 * generation (`fence`) under the lock, so a stale controller is refused before it writes.
 *
 * Every transaction sets `app.workspace_id` with a transaction-local `set_config(..., true)`, so the canonical RLS
 * policy scopes each statement. The ledger is bound to one workspace at construction.
 */
import type { SqlClient, SqlPool } from '../memory/sql.js';
import { admitNode, ledgerError, type Admission, type Candidate, type NodeRecord, type TreeLedger, type TreeState, type Usage } from './tree-ledger.js';
import { RLM_LIMITS } from './limits.js';
import type { Checkpoint } from './types.js';

/** Upper bounds on rows read per tree: 1 root + 20 turns + 32 sub-calls = 53 nodes; start + 20 cells + 32 results + final ≤ 54 checkpoints. */
const NODE_READ_LIMIT = 200;
const CHECKPOINT_READ_LIMIT = 500;

interface NodeRow {
  id: string;
  parent_id: string | null;
  depth: number;
  kind: NodeRecord['kind'];
  status: NodeRecord['status'];
  reserved_tokens: string;
  used_tokens: string;
  reserved_micros: string;
  used_micros: string;
  request_key: string | null;
  capability_sha256: string | null;
}

export class PostgresTreeLedger implements TreeLedger {
  constructor(private readonly pool: SqlPool, readonly workspaceId: string) {
    if (!workspaceId) throw new Error('rlm ledger requires a workspaceId');
  }

  async acquireLease(treeId: string, nowMs: number): Promise<number> {
    return this.inTree(async (client) => {
      await client.query(
        `INSERT INTO rlm_nodes (workspace_id, id, tree_id, parent_id, depth, kind, status, tree_status)
         VALUES (current_setting('app.workspace_id', true)::uuid, $1, $1, NULL, 0, 'root', 'open', 'running')
         ON CONFLICT (workspace_id, id) DO NOTHING`,
        [treeId],
      );
      const root = await client.query<{ lease_generation: string; lease_expires_ms: string }>(
        `SELECT lease_generation, lease_expires_ms FROM rlm_nodes WHERE tree_id = $1 AND id = $1 FOR UPDATE`,
        [treeId],
      );
      const row = root.rows[0];
      if (!row) throw ledgerError('RLM_NODE_UNKNOWN');
      if (Number(row.lease_expires_ms) > nowMs) throw ledgerError('RLM_TREE_BUSY');
      const updated = await client.query<{ lease_generation: string }>(
        `UPDATE rlm_nodes SET lease_generation = lease_generation + 1, lease_expires_ms = $2, updated_at = now()
         WHERE tree_id = $1 AND id = $1 RETURNING lease_generation`,
        [treeId, nowMs + RLM_LIMITS.leaseTtlMs],
      );
      return Number(updated.rows[0]!.lease_generation);
    });
  }

  async renewLease(treeId: string, fence: number, nowMs: number): Promise<void> {
    await this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      await client.query(
        `UPDATE rlm_nodes SET lease_expires_ms = $2, updated_at = now() WHERE tree_id = $1 AND id = $1`,
        [treeId, nowMs + RLM_LIMITS.leaseTtlMs],
      );
    });
  }

  async admit(treeId: string, candidate: Candidate, fence: number): Promise<Admission> {
    return this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      const nodes = await this.readNodes(client, treeId);
      const parent = candidate.parentId === null ? undefined : nodes.find((n) => n.id === candidate.parentId)?.depth;
      const verdict = admitNode(nodes, candidate, parent);
      if (!verdict.ok) return verdict;
      await client.query(
        `INSERT INTO rlm_nodes (workspace_id, id, tree_id, parent_id, depth, kind, status, reserved_tokens, reserved_micros, request_key, capability_sha256)
         VALUES (current_setting('app.workspace_id', true)::uuid, $1, $2, $3, $4, $5, 'open', $6, $7, $8, $9)`,
        [candidate.id, treeId, candidate.parentId, candidate.depth, candidate.kind, candidate.estTokens, candidate.estMicros,
          candidate.requestKey, candidate.capabilitySha256],
      );
      return { ok: true };
    });
  }

  async consume(treeId: string, nodeId: string, capabilitySha256: string, fence: number): Promise<void> {
    await this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      const node = await this.findNode(client, treeId, nodeId);
      if (!node || node.kind !== 'subcall') throw ledgerError('RLM_NODE_UNKNOWN');
      if (node.status !== 'open') throw ledgerError('RLM_NODE_CONSUMED');
      if (node.capability_sha256 !== capabilitySha256) throw ledgerError('RLM_CAPABILITY_INVALID');
      await client.query(`UPDATE rlm_nodes SET status = 'in_flight', updated_at = now() WHERE tree_id = $1 AND id = $2`, [treeId, nodeId]);
    });
  }

  async settle(treeId: string, nodeId: string, used: Usage, fence: number): Promise<void> {
    await this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      const node = await this.findNode(client, treeId, nodeId);
      if (!node) throw ledgerError('RLM_NODE_UNKNOWN');
      const reservedTokens = Number(node.reserved_tokens);
      const reservedMicros = Number(node.reserved_micros);
      if (!Number.isSafeInteger(used.tokens) || used.tokens < 0 || used.tokens > reservedTokens) throw ledgerError('RLM_USAGE_INVALID');
      if (!Number.isSafeInteger(used.micros) || used.micros < 0 || used.micros > reservedMicros) throw ledgerError('RLM_USAGE_INVALID');
      await client.query(
        `UPDATE rlm_nodes SET used_tokens = $3, reserved_tokens = $3, used_micros = $4, reserved_micros = $4, status = 'done', updated_at = now()
         WHERE tree_id = $1 AND id = $2`,
        [treeId, nodeId, used.tokens, used.micros],
      );
    });
  }

  async markFailed(treeId: string, nodeId: string, fence: number): Promise<void> {
    await this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      const node = await this.findNode(client, treeId, nodeId);
      if (!node) throw ledgerError('RLM_NODE_UNKNOWN');
      await client.query(`UPDATE rlm_nodes SET status = 'failed', updated_at = now() WHERE tree_id = $1 AND id = $2`, [treeId, nodeId]);
    });
  }

  async checkpoint(treeId: string, cp: Checkpoint, fence: number): Promise<void> {
    await this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      const last = await client.query<{ max: string | null }>(`SELECT max(seq) AS max FROM rlm_checkpoints WHERE tree_id = $1`, [treeId]);
      const next = (last.rows[0]?.max === null || last.rows[0]?.max === undefined ? 0 : Number(last.rows[0].max)) + 1;
      // Gap or repeat is refused before the insert, so the row order is the order of progress.
      if (cp.seq !== next) throw ledgerError('RLM_CHECKPOINT_SEQ');
      await client.query(
        `INSERT INTO rlm_checkpoints (workspace_id, tree_id, seq, node_id, kind, digest, payload)
         VALUES (current_setting('app.workspace_id', true)::uuid, $1, $2, $3, $4, $5, $6::jsonb)`,
        [treeId, cp.seq, cp.nodeId, cp.kind, cp.digest, JSON.stringify(cp.payload)],
      );
    });
  }

  async checkpoints(treeId: string): Promise<Checkpoint[]> {
    return this.inTree(async (client) => {
      const res = await client.query<{ seq: number; node_id: string | null; kind: Checkpoint['kind']; digest: string; payload: Checkpoint['payload'] }>(
        `SELECT seq, node_id, kind, digest, payload FROM rlm_checkpoints WHERE tree_id = $1 ORDER BY seq ASC LIMIT $2`,
        [treeId, CHECKPOINT_READ_LIMIT],
      );
      return res.rows.map((r) => ({ seq: r.seq, nodeId: r.node_id, kind: r.kind, digest: r.digest, payload: r.payload }));
    });
  }

  async nodes(treeId: string): Promise<NodeRecord[]> {
    return this.inTree((client) => this.readNodes(client, treeId));
  }

  async findSubcall(treeId: string, requestKey: string): Promise<NodeRecord | undefined> {
    return this.inTree(async (client) => {
      const res = await client.query<NodeRow>(
        `SELECT id, parent_id, depth, kind, status, reserved_tokens, used_tokens, reserved_micros, used_micros, request_key, capability_sha256
         FROM rlm_nodes WHERE tree_id = $1 AND kind = 'subcall' AND request_key = $2 LIMIT 1`,
        [treeId, requestKey],
      );
      return res.rows[0] ? toRecord(res.rows[0]) : undefined;
    });
  }

  async treeState(treeId: string): Promise<TreeState> {
    return this.inTree(async (client) => {
      const res = await client.query<{ tree_status: string | null; failure_code: string | null }>(
        `SELECT tree_status, failure_code FROM rlm_nodes WHERE tree_id = $1 AND id = $1 LIMIT 1`,
        [treeId],
      );
      const row = res.rows[0];
      if (!row) return { status: 'absent' };
      return row.tree_status === 'failed' ? { status: 'failed', failureCode: row.failure_code ?? 'FAILED' } : { status: 'running' };
    });
  }

  async failTree(treeId: string, code: string, fence: number): Promise<void> {
    await this.inTree(async (client) => {
      await this.lockRoot(client, treeId, fence);
      await client.query(
        `UPDATE rlm_nodes SET tree_status = 'failed', failure_code = $2, updated_at = now() WHERE tree_id = $1 AND id = $1`,
        [treeId, code],
      );
    });
  }

  /**
   * FW-2 retention (G-F9): a tree is idle when its root's lease has lapsed and no node was updated and no checkpoint
   * written within `retentionSeconds`. The cutoff is computed by the database (`now() - interval`), never from a
   * client clock string. RLS scopes every statement to this ledger's workspace; `SKIP LOCKED` leaves a tree a live
   * controller holds alone. Checkpoints go first, then nodes, in the same transaction.
   */
  async purgeStale(retentionSeconds: number, nowMs: number, limit: number): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds <= 0) throw new Error('retentionSeconds must be a positive integer');
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) throw new Error('limit must be 1..100');
    return this.inTree(async (client) => {
      const stale = await client.query<{ tree_id: string }>(
        `SELECT r.tree_id FROM rlm_nodes r
         WHERE r.kind = 'root' AND r.lease_expires_ms < $2
           AND r.updated_at < now() - make_interval(secs => $1)
           AND NOT EXISTS (SELECT 1 FROM rlm_nodes n WHERE n.tree_id = r.tree_id AND n.updated_at >= now() - make_interval(secs => $1))
           AND NOT EXISTS (SELECT 1 FROM rlm_checkpoints c WHERE c.tree_id = r.tree_id AND c.created_at >= now() - make_interval(secs => $1))
         ORDER BY r.updated_at ASC
         LIMIT $3
         FOR UPDATE OF r SKIP LOCKED`,
        [retentionSeconds, nowMs, limit],
      );
      const ids = stale.rows.map((row) => row.tree_id);
      if (ids.length === 0) return 0;
      await client.query(`DELETE FROM rlm_checkpoints WHERE tree_id = ANY($1::text[])`, [ids]);
      await client.query(`DELETE FROM rlm_nodes WHERE tree_id = ANY($1::text[])`, [ids]);
      return ids.length;
    });
  }

  /** Locks the root row and refuses a stale fence before any write. Every mutating call runs this first (G21). */
  private async lockRoot(client: SqlClient, treeId: string, fence: number): Promise<void> {
    const root = await client.query<{ lease_generation: string }>(
      `SELECT lease_generation FROM rlm_nodes WHERE tree_id = $1 AND id = $1 FOR UPDATE`,
      [treeId],
    );
    const row = root.rows[0];
    if (!row) throw ledgerError('RLM_NODE_UNKNOWN');
    if (Number(row.lease_generation) !== fence) throw ledgerError('RLM_LEASE_LOST');
  }

  private async findNode(client: SqlClient, treeId: string, nodeId: string): Promise<NodeRow | undefined> {
    const res = await client.query<NodeRow>(
      `SELECT id, parent_id, depth, kind, status, reserved_tokens, used_tokens, reserved_micros, used_micros, request_key, capability_sha256
       FROM rlm_nodes WHERE tree_id = $1 AND id = $2 LIMIT 1`,
      [treeId, nodeId],
    );
    return res.rows[0];
  }

  private async readNodes(client: SqlClient, treeId: string): Promise<NodeRecord[]> {
    const res = await client.query<NodeRow>(
      `SELECT id, parent_id, depth, kind, status, reserved_tokens, used_tokens, reserved_micros, used_micros, request_key, capability_sha256
       FROM rlm_nodes WHERE tree_id = $1 ORDER BY id ASC LIMIT $2`,
      [treeId, NODE_READ_LIMIT],
    );
    return res.rows.map(toRecord);
  }

  /** One transaction with `app.workspace_id` set transaction-locally. Mirrors `PostgresMemoryStore.withWorkspace`. */
  private async inTree<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Third arg true = local to this transaction. Never pass false.
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [this.workspaceId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // the original error is the one that matters
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

function toRecord(r: NodeRow): NodeRecord {
  return {
    id: r.id, parentId: r.parent_id, depth: r.depth, kind: r.kind, status: r.status,
    reservedTokens: Number(r.reserved_tokens), usedTokens: Number(r.used_tokens),
    reservedMicros: Number(r.reserved_micros), usedMicros: Number(r.used_micros),
    requestKey: r.request_key, capabilitySha256: r.capability_sha256,
  };
}
