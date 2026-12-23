import { defineConnectorContract } from '../contract.js';

/**
 * Cloudflare contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * developers.cloudflare.com, MCP servers for Cloudflare, read 2026-10-28; `cloudflare.tools.docs.json` transcribes
 * it.
 *
 * One read is offered: `docs`, which searches Cloudflare's developer
 * documentation. Hidden: `execute`, a catch-all (it calls any API endpoint),
 * excluded (see catch-all.ts). `search` is not offered: the page does not
 * classify it, and it runs agent-written JavaScript against the API spec, so
 * it is not a documented read.
 */
export const CLOUDFLARE_CONTRACT = defineConnectorContract({
  connectorId: 'cloudflare',
  tools: {
    docs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: {
    verifiedAgainstLiveList: false,
    docUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/',
    readOn: '2026-10-28',
  },
});
