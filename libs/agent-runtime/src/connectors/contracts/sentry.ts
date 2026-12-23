import { defineConnectorContract } from '../contract.js';

/**
 * Sentry contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * github.com/getsentry/sentry-mcp, read 2026-10-28; `sentry.tools.docs.json` transcribes it. The official docs page
 * (docs.sentry.io/product/sentry-mcp) redirects and names no tools.
 *
 * Four search reads are offered. Hidden: `execute_sentry_tool` (a catch-all,
 * excluded: see catch-all.ts) and every tool the page does not name. The page
 * lists these with "etc.", so the list is incomplete and a missing read is
 * simply not offered.
 */
export const SENTRY_CONTRACT = defineConnectorContract({
  connectorId: 'sentry',
  tools: {
    search_issues: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_errors: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_traces: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_logs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: { verifiedAgainstLiveList: false, docUrl: 'https://github.com/getsentry/sentry-mcp', readOn: '2026-10-28' },
});
