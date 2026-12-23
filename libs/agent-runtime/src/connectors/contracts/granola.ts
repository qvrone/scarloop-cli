import { defineConnectorContract } from '../contract.js';

/**
 * Granola contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from Granola's MCP help page
 * (docs.granola.ai/help-center/sharing/integrations/mcp), NOT from a recorded
 * tools/list: `granola.tools.docs.json` transcribes it. The page lists nine
 * tools and does not say which of them writes; the admin switch "Make changes
 * over MCP" is not mapped to any tool. Seven are offered. `switch_workspace`
 * and `sign_out` are hidden: they change account and session state, not notes.
 * Registry notes (2026-10-08) said all six then-listed tools were reads.
 */
export const GRANOLA_CONTRACT = defineConnectorContract({
  connectorId: 'granola',
  tools: {
    query_granola_meetings: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_meeting_folders: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_meetings: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_meetings: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_meeting_attachment: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_meeting_transcript: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_account_info: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
});
