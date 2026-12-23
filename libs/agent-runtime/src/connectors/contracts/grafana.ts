import { defineConnectorContract } from '../contract.js';

/**
 * Grafana contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * github.com/grafana/mcp-grafana (its README tools table, under RBAC permissions), read 2026-10-28;
 * `grafana.tools.docs.json` transcribes it.
 *
 * Eight reads are offered (dashboards, datasources, Prometheus and Loki
 * queries, incidents, alert groups). Hidden, all excluded or not offered:
 * - catch-alls (catch-all.ts): `grafana_api_request` (any Grafana HTTP path),
 *   `query_sql` and `query_influxdb` (raw queries that can write);
 * - every write (`update_dashboard`, `create_incident`, `alerting_rules_write`,
 *   `ask_assistant`, ...): writes are KW-5b.
 * `query_prometheus` and `query_loki_logs` are offered: the README calls them
 * read-only, and each takes one PromQL or LogQL expression, not an API path.
 */
export const GRAFANA_CONTRACT = defineConnectorContract({
  connectorId: 'grafana',
  tools: {
    search_dashboards: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_dashboard_by_uid: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_datasources: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    query_prometheus: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_incidents: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_incident: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_alert_groups: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    query_loki_logs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: { verifiedAgainstLiveList: false, docUrl: 'https://github.com/grafana/mcp-grafana', readOn: '2026-10-28' },
});
