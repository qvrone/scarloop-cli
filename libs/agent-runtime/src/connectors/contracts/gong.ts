import { defineConnectorContract } from '../contract.js';

/**
 * Gong contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from Gong's MCP server page, NOT from a recorded tools/list:
 * `gong.tools.docs.json` transcribes it. Gong says the server is read-only and names three tools, all offered. Gong's
 * API has write endpoints (call upload, engagement) but the server does not expose them, and no line needs one
 * (WRITE-COVERAGE: not_needed).
 */
export const GONG_CONTRACT = defineConnectorContract({
  connectorId: 'gong',
  tools: {
    ask_account: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    ask_deal: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    generate_brief: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
});
