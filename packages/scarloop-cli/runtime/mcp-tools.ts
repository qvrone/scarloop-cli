// The tools of the local stdio MCP servers the owner added with `scarloop mcp add`, registered on the SAME ToolGateway
// as every other local tool, so each call is gated by the ZEN tables and lands as a signed audit line.
//
// The risk class comes only from the owner's reviewed classification (`scarloop mcp trust <server> <tool> read|write`,
// bound to the tool's exact schema by src/mcp-client.mjs). Nothing a server says about its own tools (readOnlyHint and
// the rest) loosens it. A tool without a reviewed class is `high_risk`: the gateway holds every high_risk call for a
// person's approval, and the local harness runs in full auto with no approval store, so such a call is refused.
// A trusted write is a `committing_write`: there is no general way to read an outside server's write back, so its
// outcome is recorded as not confirmed (UNCERTAIN), never claimed as verified.
import { z } from 'zod';
import { ALLOW_REST, POLICY_OUTPUTS, buildDecisionTableJdm } from '../../../libs/agent-runtime/src/policy/fixtures.js';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';

export const LOCAL_MCP_TABLE = 'local_mcp';
export const MAX_MCP_ARGS_BYTES = 32 * 1024;
export const MAX_MCP_RESULT_CHARS = 16_000;
export const MAX_MCP_DESCRIPTION = 600;

export type McpClass = 'read' | 'write' | null;

export interface McpToolSpec {
  /** The local name, mcp__<server>__<tool> (src/mcp-client.mjs localToolName). */
  name: string;
  server: string;
  /** The server's own tool name, sent on tools/call. */
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The owner's reviewed class for this exact schema, or null (never reviewed, or the schema changed since). */
  trusted: McpClass;
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>;
}

export function riskOfClass(trusted: McpClass): 'read' | 'committing_write' | 'high_risk' {
  return trusted === 'read' ? 'read' : trusted === 'write' ? 'committing_write' : 'high_risk';
}

/**
 * The table every MCP tool call meets (the engine evaluates every installed table on every call, so its rows name
 * MCP tools only and everything else reaches allow_rest). One allow row per tool the owner reviewed (read or write),
 * then a deny row for every other mcp__ tool: a call to an MCP tool with no reviewed class is refused by this table
 * too, not only by the gate's high_risk hold.
 */
export function localMcpJdm(reviewedToolNames: readonly string[]) {
  return buildDecisionTableJdm({
    name: LOCAL_MCP_TABLE,
    inputs: [
      { id: 'i1', name: 'Tool', field: 'toolName' },
      { id: 'i2', name: 'Unused', field: 'unused' },
      { id: 'i3', name: 'Unused', field: 'unused' },
    ],
    outputs: [...POLICY_OUTPUTS],
    rules: [
      ...[...reviewedToolNames].sort().map((n) => ({ _id: 'trusted_' + n, i1: JSON.stringify(n), i2: '', i3: '', o1: 'true', o2: '""', o3: '""' })),
      { _id: 'untrusted_mcp', i1: 'startsWith($, "mcp__")', i2: '', i3: '', o1: 'false', o2: '"MCP_UNTRUSTED"', o3: '"this MCP tool has no reviewed class: scarloop mcp trust <server> <tool> read|write"' },
      ALLOW_REST,
    ],
  });
}

export function localMcpTable(specs: readonly McpToolSpec[]) {
  return { name: LOCAL_MCP_TABLE, jdm: localMcpJdm(specs.filter((s) => s.trusted !== null).map((s) => s.name)), version: 1 };
}

// The gateway writes the run's workspace into every registered tool's arguments; it is not the server's, so it is
// taken out before the call.
const SCOPED = ['workspaceId', 'workspace_id'];
const argsSchema = z.record(z.string(), z.unknown()).superRefine((a, ctx) => {
  if (Buffer.byteLength(JSON.stringify(a), 'utf8') > MAX_MCP_ARGS_BYTES) ctx.addIssue({ code: 'custom', message: `arguments are over ${MAX_MCP_ARGS_BYTES} bytes` });
}) as unknown as ToolDefinition['argsSchema'];

function modelSchema(schema: Record<string, unknown>) {
  const s = schema && typeof schema === 'object' && schema.type === 'object' ? schema : { type: 'object', properties: {} };
  const properties = { ...(s.properties as Record<string, unknown> | undefined) };
  for (const k of SCOPED) delete properties[k];
  return { ...s, properties };
}

export function mcpTools(specs: readonly McpToolSpec[]): ToolDefinition<any>[] {
  return specs.map((s) => {
    const risk = riskOfClass(s.trusted);
    const note = s.trusted === null
      ? ` (not reviewed yet: refused in full auto until the owner runs "scarloop mcp trust ${s.server} ${s.tool} read|write")`
      : '';
    return {
      name: s.name,
      description: (`[MCP server ${s.server}] ` + String(s.description ?? '').replace(/[\x00-\x1f\x7f]/g, ' ')).slice(0, MAX_MCP_DESCRIPTION) + note,
      argsSchema,
      parametersJsonSchema: modelSchema(s.inputSchema),
      vendor: 'mcp:' + s.server,
      riskClass: risk,
      reversibility: risk === 'read' ? 'reversible' : 'terminal',
      ...(risk === 'read' ? {} : { governedBy: LOCAL_MCP_TABLE }),
      // Reached only through the gate's high_risk hold (an unreviewed tool): says why, before any approval is sought.
      ...(risk === 'high_risk' ? {
        beforeApproval: async () => {
          throw new Error(`MCP_UNREVIEWED: ${s.name} has no reviewed class, so it is refused in full auto; the owner can review it with: scarloop mcp trust ${s.server} ${s.tool} read|write`);
        },
      } : {}),
      timeoutMs: 30_000,
      handler: async ({ args, signal }: { args: Record<string, unknown>; signal?: AbortSignal }) => {
        const out: Record<string, unknown> = { ...args };
        for (const k of SCOPED) delete out[k];
        const r = await s.call(s.tool, out, signal);
        const text = String(r.text ?? '');
        // A server-reported error is a failed call, never a result the model could read as done.
        if (r.isError) throw new Error(('MCP_TOOL_ERROR: ' + text).slice(0, 500));
        return { server: s.server, tool: s.tool, text: text.slice(0, MAX_MCP_RESULT_CHARS), truncated: text.length > MAX_MCP_RESULT_CHARS };
      },
    } as ToolDefinition<any>;
  });
}
