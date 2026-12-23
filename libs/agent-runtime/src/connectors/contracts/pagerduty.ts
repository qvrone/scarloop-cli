import { defineConnectorContract } from '../contract.js';

/**
 * PagerDuty contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-5). Drafted from PagerDuty's MCP server page, NOT from a recorded tools/list:
 * `pagerduty.tools.docs.json` transcribes it.
 *
 * Eight `browse_*` reads are offered. Hidden: every `manage_*` tool (incidents,
 * services, schedules, teams, event orchestrations, alert grouping, status
 * pages): each is a multiplexed write that creates, updates or notes. Writes
 * are a later item (KW-5b) with their own read-back per action. No catch-all
 * exists in the documented list.
 */
export const PAGERDUTY_CONTRACT = defineConnectorContract({
  connectorId: 'pagerduty',
  tools: {
    browse_incidents: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_services: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_schedules: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_teams: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_escalation_policies: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_users: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_change_events: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    browse_activity: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: {
    verifiedAgainstLiveList: false,
    docUrl: 'https://support.pagerduty.com/main/docs/pagerduty-mcp-server',
    readOn: '2026-10-27',
  },
});
