import { defineConnectorContract } from '../contract.js';

/**
 * Statsig contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-5). Drafted from Statsig's MCP tool reference
 * (docs.statsig.com/integrations/mcp/tool-reference), NOT from a recorded
 * tools/list: `statsig.tools.docs.json` transcribes it.
 *
 * Five `*_read` tools are offered (gates, experiments, dynamic configs,
 * metrics, logs). Not offered: `get_context`, `search` and `fetch` (the source
 * gives them no class); the `*_create` and `*_update` tools (writes; KW-5b);
 * `discover_tools`; and `api_read`, `api_write`, `api_destructive`, which are
 * generic API paths, catch-alls, excluded (see catch-all.ts).
 */
export const STATSIG_CONTRACT = defineConnectorContract({
  connectorId: 'statsig',
  tools: {
    gate_read: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    experiment_read: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    dynamic_config_read: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    metric_read: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    log_read: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: {
    verifiedAgainstLiveList: false,
    docUrl: 'https://docs.statsig.com/integrations/mcp/tool-reference',
    readOn: '2026-10-27',
  },
});
