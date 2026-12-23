import { defineConnectorContract } from '../contract.js';

/**
 * Render contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-5). Drafted from the vendor README
 * (github.com/render-oss/render-mcp-server), NOT from a recorded tools/list:
 * `render.tools.docs.json` transcribes it.
 *
 * Eight reads are offered (services, deploys, events, logs, metrics). Hidden:
 * every create and update tool (services, static sites, cron jobs,
 * environment variables, deploys: `trigger_deploy`); the Postgres and key-value
 * create and list tools; and `query_render_postgres`, which the vendor calls
 * read-only but which runs arbitrary SQL, so it is a catch-all and excluded
 * (see catch-all.ts). Writes are a later item (KW-5b).
 */
export const RENDER_CONTRACT = defineConnectorContract({
  connectorId: 'render',
  tools: {
    list_services: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_service: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_deploys: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_deploy: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_events: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_logs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_log_label_values: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_metrics: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: {
    verifiedAgainstLiveList: false,
    docUrl: 'https://github.com/render-oss/render-mcp-server',
    readOn: '2026-10-27',
  },
});
