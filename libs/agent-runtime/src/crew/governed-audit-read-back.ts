import { randomBytes } from 'node:crypto';
import type { ToolBlockedResult, ToolInvocationResult } from '../gateway.js';
import type { RunContext } from '../types.js';

/**
 * TB-2c attempt 3. Main's loop calls governed commands through its run's tools, and the gateway writes the audit row
 * only after the handler returns. This gate proves each governed call left exactly one new audit row of its own, and
 * stops the run's governed commands when it did not.
 *
 * Lives beside the Crew runner's read-back (`tools/sandbox-governed-bash.ts`), which
 * is unchanged. No runtime import from `gateway.ts`: the gateway imports this file.
 */
export const GOVERNED_AUDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'sandbox.exec_by_rule',
  'sandbox.exec_by_approval',
]);

/**
 * Counts the gateway's audit rows for one call: its caller's idempotency key AND its own
 * audit correlation id (TB-2c attempt 4). The key is the caller's, unchanged; the correlation
 * is per call, so a replay or a repeated call counts only its own row.
 */
export interface GovernedAuditCounter {
  countRecords(query: { workspaceId: string; toolName: string; idempotencyKey: string; auditCorrelationId: string }): Promise<number>;
}

export type RawInvoke = (toolName: string, args: Record<string, unknown>, runContext: RunContext) => Promise<ToolInvocationResult>;

export interface GovernedAuditGate {
  invoke(raw: RawInvoke, toolName: string, args: Record<string, unknown>, runContext: RunContext): Promise<ToolInvocationResult>;
}

/**
 * One gate per run (per `forRun` object). Its nonce makes every key unique to this run,
 * so an approval given in one run can never replay in another. `poisoned` is sticky:
 * once a governed call has no audit row of its own, no later governed call runs.
 */
export function createGovernedAuditGate(readBack: GovernedAuditCounter | undefined): GovernedAuditGate {
  let poisoned = false;

  const blocked = (toolName: string, args: Record<string, unknown>, runContext: RunContext, reason: string): ToolBlockedResult => ({
    toolName,
    outcome: 'blocked',
    latencyMs: 0,
    workspaceId: runContext.workspaceId,
    riskClass: 'high_risk',
    args,
    code: 'AUDIT_UNCONFIRMED',
    reason,
  });

  return {
    async invoke(raw, toolName, args, runContext) {
      if (!readBack) {
        return blocked(toolName, args, runContext, 'no audit read-back is wired for governed commands; the command was not run');
      }
      if (poisoned) {
        return blocked(toolName, args, runContext, 'an earlier governed command in this run has no audit row of its own; no further governed command runs');
      }
      // The caller's key is the call's identity (replays, approvals, durable retries). Never replaced here.
      const idempotencyKey = runContext.idempotencyKey;
      if (!idempotencyKey) {
        return blocked(toolName, args, runContext, 'a governed command needs an idempotency key; the command was not run');
      }
      const auditCorrelationId = randomBytes(12).toString('hex');
      const query = { workspaceId: runContext.workspaceId, toolName, idempotencyKey, auditCorrelationId };
      const count = async (): Promise<number> => {
        try {
          const rows = await readBack.countRecords(query);
          return Number.isInteger(rows) && rows >= 0 ? rows : Number.NaN;
        } catch {
          return Number.NaN;
        }
      };
      const before = await count();
      if (Number.isNaN(before)) {
        poisoned = true;
        return blocked(toolName, args, runContext, 'the audit row for this command could not be read before it ran; the command was not run');
      }
      let result: ToolInvocationResult | undefined;
      let failure: unknown;
      let failed = false;
      try {
        result = await raw(toolName, args, { ...runContext, auditCorrelationId });
      } catch (error) {
        failed = true;
        failure = error;
      }
      const after = await count();
      if (after !== before + 1) {
        poisoned = true;
        return blocked(toolName, args, runContext, 'the command has no audit row of its own; it may have run unaudited, so no further governed command runs in this run');
      }
      if (failed) throw failure;
      return result as ToolInvocationResult;
    },
  };
}
