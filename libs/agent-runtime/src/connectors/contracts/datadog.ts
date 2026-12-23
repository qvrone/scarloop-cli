import { defineConnectorContract } from '../contract.js';

/**
 * Datadog contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * docs.datadoghq.com/mcp_server/tools/, read 2026-10-28; `datadog.tools.docs.json` transcribes the read and write
 * names from it (the page runs past its first 100000 characters; only the names above that point are transcribed).
 *
 * Eight reads are offered (monitors, logs, incidents, events, dashboards,
 * error tracking). Hidden: `execute_code`, a catch-all (it runs agent-written
 * code against the Datadog API), excluded (catch-all.ts); every `create_*`,
 * `update_*`, `delete_*`, `add_*`, `run_*` tool (writes, KW-5b). `analyze_datadog_logs`
 * and `aggregate_spans` are not offered: they take an arbitrary query language
 * the contract cannot read back, so they are denied by default.
 */
export const DATADOG_CONTRACT = defineConnectorContract({
  connectorId: 'datadog',
  tools: {
    search_datadog_monitors: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_datadog_logs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_datadog_incidents: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_datadog_incident: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_datadog_events: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_datadog_dashboards: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_datadog_dashboard: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_datadog_error_tracking_issues: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: { verifiedAgainstLiveList: false, docUrl: 'https://docs.datadoghq.com/mcp_server/tools/', readOn: '2026-10-28' },
});
