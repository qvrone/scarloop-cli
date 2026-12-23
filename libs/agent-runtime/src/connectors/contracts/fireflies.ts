import { defineConnectorContract } from '../contract.js';

/**
 * Fireflies contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from Fireflies' MCP tools overview
 * (docs.fireflies.ai/mcp-tools/overview.md), NOT from a recorded tools/list:
 * `fireflies.tools.docs.json` transcribes it. The page names 19 tools; eight
 * meeting and channel reads are offered. Hidden: the five writes (share, revoke
 * access, rename, move, create soundbite), `get_user`, `get_user_contacts`
 * (personal account and contact data), and the reads `get_channel`,
 * `get_soundbites`, `get_usergroups` and `get_rule_executions` (kept out to hold
 * the cap of eight; the Enterprise-only automation log is not needed yet).
 */
export const FIREFLIES_CONTRACT = defineConnectorContract({
  connectorId: 'fireflies',
  tools: {
    fireflies_search: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_get_transcripts: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_get_transcript: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_fetch: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_get_summary: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_get_active_meetings: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_get_analytics: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    fireflies_list_channels: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
});
