import { defineConnectorContract } from '../contract.js';

/**
 * Rootly contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * github.com/Rootly-AI-Labs/Rootly-MCP-server, read 2026-10-28; `rootly.tools.docs.json` transcribes it.
 *
 * Eight reads are offered (incidents, alerts, services, schedules, the
 * current user). Hidden, all excluded or not offered:
 * - `execute`, a catch-all (the Code Mode endpoint runs up to 50 tool calls
 *   per invocation), excluded (catch-all.ts);
 * - `create_incident`, `update_incident` and every other `update_*` tool
 *   (writes, KW-5b);
 * - `list_endpoints` and `suggest_solutions`, which the page does not
 *   classify, so they are denied by default.
 */
export const ROOTLY_CONTRACT = defineConnectorContract({
  connectorId: 'rootly',
  tools: {
    list_incidents: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_incident: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_incidents: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_alerts: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_alert: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_services: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_schedules: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_current_user: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: {
    verifiedAgainstLiveList: false,
    docUrl: 'https://github.com/Rootly-AI-Labs/Rootly-MCP-server',
    readOn: '2026-10-28',
  },
});
