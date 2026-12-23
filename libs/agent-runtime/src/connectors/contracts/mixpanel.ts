import { defineConnectorContract } from '../contract.js';

/**
 * Mixpanel contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * docs.mixpanel.com/docs/mcp, read 2026-10-28; `mixpanel.tools.docs.json` transcribes it (64 tools listed).
 *
 * Eight reads are offered (projects, organizations, dashboards, metrics,
 * feature flags). Hidden, denied by default:
 * - `Run-Query`: runs arbitrary insights, funnels, flows and retention queries,
 *   which the contract cannot read back. Not a catch-all by the item's list,
 *   but not offered;
 * - every `Create-*`, `Update-*`, `Edit-*`, `Delete-*`, `Merge-*`, `Dismiss-*`,
 *   `Rename-*`, `Bulk-Edit-*` tool (writes, KW-5b).
 */
export const MIXPANEL_CONTRACT = defineConnectorContract({
  connectorId: 'mixpanel',
  tools: {
    'Get-Projects': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'List-Organizations': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'List-Dashboards': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'Get-Dashboard': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'List-Metrics': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'Get-Metric': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'List-Feature-Flags': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    'Get-Feature-Flag': { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: { verifiedAgainstLiveList: false, docUrl: 'https://docs.mixpanel.com/docs/mcp', readOn: '2026-10-28' },
});
