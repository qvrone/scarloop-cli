/**
 * The one predicate that says whether a tool's `vendor` is a connector's, and which.
 *
 * Three kinds reach a run as connector tools, and each names its vendor differently:
 * - `mcp:<connectorId>`        a registry app (Gmail, Linear, ...), one connector id for all its accounts;
 * - `custom-mcp:<id>`          a custom MCP server a workspace added by URL (KW-7);
 * - `custom-api:<id>`          a REST API a workspace imported from an OpenAPI spec (KW-8, ANY-6).
 *
 * The planner (which account a step is bound to), the recipe executor (is a failed write external), the capability
 * registry (is this an external write), the capped catalog (which sign-in a tool acts on) and the taint and egress
 * rules ask THIS function. They used to ask `vendor.startsWith('mcp:')` each, so a custom tool counted as a built-in:
 * it planned with no account pin and was not marked as an external write.
 *
 * `app` is what a plan calls the app and what keys `RunContext.connectionPins`: the registry connector id for a
 * registry app, and the whole vendor string for a custom connection (it is exactly one account of itself).
 */

export type ConnectorVendorKind = 'registry' | 'custom_mcp' | 'custom_api';

export interface ConnectorVendor {
  kind: ConnectorVendorKind;
  /** The planner's app id and the key of `connectionPins`. */
  app: string;
  /** The connection id for a custom connector; the connector id for a registry app. */
  id: string;
}

const PREFIXES: ReadonlyArray<readonly [string, ConnectorVendorKind]> = [
  ['mcp:', 'registry'],
  ['custom-mcp:', 'custom_mcp'],
  ['custom-api:', 'custom_api'],
];

export const CUSTOM_MCP_VENDOR_PREFIX = 'custom-mcp:';
export const CUSTOM_API_VENDOR_PREFIX = 'custom-api:';

/**
 * A custom connection has one immutable identity: connecting "again" creates a new row with a new id, and no path
 * rewrites its credentials under the same id. So its sign-in generation never moves. What can change under a stored
 * plan is the tool itself, and that is held by the step's tool fingerprint (plan.ts `toolFingerprint`).
 */
export const CUSTOM_CONNECTION_GENERATION = 1;

/** Which connector a tool's vendor names, or null when it is not a connector's (a built-in, `native:`, ...). */
export function connectorVendor(vendor: string | undefined | null): ConnectorVendor | null {
  if (typeof vendor !== 'string') return null;
  for (const [prefix, kind] of PREFIXES) {
    if (!vendor.startsWith(prefix)) continue;
    const id = vendor.slice(prefix.length);
    if (id.length === 0) return null;
    return { kind, app: kind === 'registry' ? id : vendor, id };
  }
  return null;
}

export function isConnectorVendor(vendor: string | undefined | null): boolean {
  return connectorVendor(vendor) !== null;
}

/** The planner's app for a tool, or null for a built-in. */
export function connectorAppOf(vendor: string | undefined | null): string | null {
  return connectorVendor(vendor)?.app ?? null;
}

/** A custom connection (MCP or API) is exactly one account of itself; a registry app has accounts of its own. */
export function isCustomConnectorVendor(vendor: string | undefined | null): boolean {
  const kind = connectorVendor(vendor)?.kind;
  return kind === 'custom_mcp' || kind === 'custom_api';
}

/** The vendor string of a custom connection. */
export function customVendor(kind: 'custom_mcp' | 'custom_api', connectionId: string): string {
  return `${kind === 'custom_mcp' ? CUSTOM_MCP_VENDOR_PREFIX : CUSTOM_API_VENDOR_PREFIX}${connectionId}`;
}

/** A tool that changes something in an outside system through a connector. */
export function isExternalConnectorWrite(tool: { vendor?: string; riskClass: string }): boolean {
  return isConnectorVendor(tool.vendor) && tool.riskClass !== 'read';
}

/** A vendor outside Scarloop: any connector, or a `native:` source. Its write is fenced by its own key, not by our rollback. */
export function isExternalVendor(vendor: string | undefined | null): boolean {
  return isConnectorVendor(vendor) || (typeof vendor === 'string' && vendor.startsWith('native:'));
}

/**
 * Whether a run sees this custom connection. Without pins every connection is visible. In a pinned run (an automation
 * step, a test, a capped run) a custom connection is visible only when the pins name exactly it at its generation,
 * the same rule `pinConnections` applies to a registry app's accounts.
 */
export function customConnectionVisible(
  pins: Readonly<Record<string, { id: string; generation: number }>> | undefined,
  vendor: string,
  connectionId: string,
): boolean {
  if (!pins) return true;
  const pin = pins[vendor];
  return pin !== undefined && pin.id === connectionId && pin.generation === CUSTOM_CONNECTION_GENERATION;
}
