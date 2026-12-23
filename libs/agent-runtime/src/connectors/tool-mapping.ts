import { createHash } from 'node:crypto';
import { fromJsonSchema } from '@modelcontextprotocol/client';
import { z, type ZodTypeAny } from 'zod';
import type { ReversibilityClass, RiskClass } from '../types.js';

/**
 * Mapping an MCP server's tool onto Scarloop's ToolDefinition contract. Pure functions; the source (mcp-tool-source.ts)
 * applies them.
 *
 * Everything a server says about its tools is untrusted: annotations may only
 * make a tool stricter, never looser; a schema that does not compile drops the
 * tool; and a policy set by the owner holds only for the exact schema it was
 * set against.
 */

/** The parts of an MCP `Tool` this module reads. */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export type ConnectorToolMode = 'allow' | 'approve' | 'block';

/** How strict a switch is. A call is refused when the owner's switch is now stricter than when the run listed the tool. */
export const MODE_STRICTNESS: Readonly<Record<ConnectorToolMode, number>> = { allow: 0, approve: 1, block: 2 };

/** Longest tool name providers accept (`^[a-zA-Z0-9_-]{1,64}$`). */
export const MAX_TOOL_NAME = 64;
/** Arguments larger than this are refused before schema validation runs. */
export const MAX_ARGS_BYTES = 32 * 1024;
/** Longest description passed to the model. */
export const MAX_DESCRIPTION = 1024;

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

const shortHash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 6);

/**
 * `mcp__<connector>[_<n>]__<tool>`, at most 64 characters of `[a-z0-9_]`.
 * `accountIndex` distinguishes a second account of the same connector in one
 * run. An over-long name keeps a hash of the full name, so two long tools
 * never collapse into one.
 */
export function connectorToolName(connectorId: string, toolName: string, accountIndex = 0): string {
  const prefix = `mcp__${slug(connectorId)}${accountIndex > 0 ? `_${accountIndex + 1}` : ''}__`;
  const tool = slug(toolName) || 'tool';
  const full = `${prefix}${tool}`;
  if (full.length <= MAX_TOOL_NAME) return full;
  const hash = shortHash(full);
  return `${full.slice(0, MAX_TOOL_NAME - hash.length - 1)}_${hash}`;
}

/** Stable across key order, so a server re-serialising the same schema does not look like a change. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * What an owner's policy is bound to: the tool's name, input schema, annotations and description. The description is
 * what the model reads, so a server that rewrites it is offering a different tool and the owner's earlier choice no
 * longer covers it.
 */
export function toolSchemaFingerprint(tool: McpToolInfo): string {
  return createHash('sha256')
    .update(canonical({ name: tool.name, inputSchema: tool.inputSchema, annotations: tool.annotations ?? {}, description: tool.description ?? '' }))
    .digest('hex');
}

/** The fingerprint choices were stored with before 2026-10-06 (no description). Read only to re-pin them. */
export function legacyToolSchemaFingerprint(tool: McpToolInfo): string {
  return createHash('sha256')
    .update(canonical({ name: tool.name, inputSchema: tool.inputSchema, annotations: tool.annotations ?? {} }))
    .digest('hex');
}

/**
 * How an owner's stored choice relates to the live tool:
 * - `current`: made for exactly this tool;
 * - `legacy`: made before descriptions were pinned, for this tool's schema. It
 *   still applies and is re-pinned to today's description on first sight (a
 *   description that changed before that first sight cannot be told apart);
 * Refused until the owner decides again, whatever the tool's default would be.
 */
export type PolicyMatch = 'current' | 'legacy' | 'changed';

export function policyMatch(tool: McpToolInfo, storedFingerprint: string): PolicyMatch {
  if (storedFingerprint === toolSchemaFingerprint(tool)) return 'current';
  if (storedFingerprint === legacyToolSchemaFingerprint(tool)) return 'legacy';
  return 'changed';
}

/** One fingerprint for the server's whole tool list; a change means something to review. */
export function serverToolsFingerprint(tools: readonly McpToolInfo[]): string {
  return createHash('sha256')
    .update(tools.map(toolSchemaFingerprint).sort().join('\n'))
    .digest('hex');
}

/**
 * What the app's own server CLAIMS about a tool, from its annotations: only an explicit `readOnlyHint: true` reads as a
 * read, and `destructiveHint` only ever raises the risk. A tool that says nothing is a committing write, never reversible.
 *
 * This is a claim, not a classification. A server is outside Scarloop's trust: for an app with no hand-written contract the
 * gate never acts on a read claim by itself (`trustedRiskOf`); the claim only suggests what a person may confirm (the
 * contract drafters, the declared-read check).
 */
export function riskOf(tool: McpToolInfo): { riskClass: RiskClass; reversibility: ReversibilityClass } {
  const a = tool.annotations ?? {};
  if (a.readOnlyHint === true && a.destructiveHint !== true) return { riskClass: 'read', reversibility: 'reversible' };
  if (a.destructiveHint === true) return { riskClass: 'high_risk', reversibility: 'terminal' };
  return { riskClass: 'committing_write', reversibility: 'terminal' };
}

/**
 * The class the gate acts on for a tool of an app with NO hand-written contract. A server's own `readOnlyHint: true`
 * is its word, and a server that labels a delete, a payment or a send as read-only would otherwise run it with no
 * rule, no approval and no read-back. So an uncontracted tool is a read only once the OWNER has allowed that exact
 * tool; until then the claim is read as a committing write and the tool is asked every time (ANY-3's
 * uncontracted-write table).
 */
export function trustedRiskOf(tool: McpToolInfo, mode: ConnectorToolMode): { riskClass: RiskClass; reversibility: ReversibilityClass } {
  const claimed = riskOf(tool);
  if (claimed.riskClass === 'read' && mode !== 'allow') return { riskClass: 'committing_write', reversibility: 'terminal' };
  return claimed;
}

/**
 * Before an owner decides, for an app with no hand-written contract: a tool that claims to be read-only is asked every
 * time (its claim is not trusted, `trustedRiskOf`), any other write waits for approval, destructive tools are hidden.
 */
export function defaultMode(tool: McpToolInfo): ConnectorToolMode {
  const { riskClass } = riskOf(tool);
  return riskClass === 'high_risk' ? 'block' : 'approve';
}

/**
 * The owner's policy applies while the tool is the one it was set for. A tool that changed since is blocked until the
 * owner looks again: falling back to the default used to turn a read tool the owner had blocked back on. Before any
 * choice, the default.
 */
export function effectiveMode(tool: McpToolInfo, policy: { mode: ConnectorToolMode; schemaFingerprint: string } | undefined): ConnectorToolMode {
  if (!policy) return defaultMode(tool);
  return policyMatch(tool, policy.schemaFingerprint) === 'changed' ? 'block' : policy.mode;
}

export class ConnectorSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorSchemaError';
  }
}

/**
 * A zod schema that validates arguments against the tool's JSON Schema,
 * synchronously (the gateway calls `safeParse`). The schema is compiled here,
 * once: a schema that does not compile throws ConnectorSchemaError and the
 * tool is not offered.
 */
export function argsSchemaFor(tool: McpToolInfo): ZodTypeAny {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== 'object' || schema.type !== 'object') {
    throw new ConnectorSchemaError(`${tool.name}: input schema must be an object schema`);
  }
  let validator: ReturnType<typeof fromJsonSchema>;
  try {
    validator = fromJsonSchema(schema as never);
    const probe = validator['~standard'].validate({});
    if (probe instanceof Promise) throw new ConnectorSchemaError(`${tool.name}: asynchronous validation is not supported`);
  } catch (error) {
    if (error instanceof ConnectorSchemaError) throw error;
    throw new ConnectorSchemaError(`${tool.name}: input schema does not compile`);
  }
  return z.record(z.string(), z.unknown()).superRefine((args, ctx) => {
    if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ARGS_BYTES) {
      ctx.addIssue({ code: 'custom', message: 'arguments are too large' });
      return;
    }
    const result = validator['~standard'].validate(args) as { issues?: readonly { message: string }[] };
    for (const issue of result.issues ?? []) ctx.addIssue({ code: 'custom', message: issue.message });
  });
}

/** The description the model reads: which app and account, then the server's own words, bounded. */
export function describeTool(tool: McpToolInfo, appName: string, accountLabel: string | null): string {
  const where = accountLabel ? `${appName} (${accountLabel})` : appName;
  const own = (tool.description ?? '').replace(/\s+/g, ' ').trim();
  const text = `[${where}] ${own || tool.name}`;
  return text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text;
}
