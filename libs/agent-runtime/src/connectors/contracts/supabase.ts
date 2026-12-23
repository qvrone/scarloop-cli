import { defineConnectorContract } from '../contract.js';

/**
 * Supabase contract: reads only.
 *
 * Owner decision 2026-10-28: built from documented names, not verified against a live tools/list (KW-5b). Source:
 * supabase.com/mcp, read 2026-10-28; `supabase.tools.docs.json` transcribes it.
 *
 * Eight reads are offered (database metadata, advisors, projects, docs).
 * Hidden, all excluded or not offered:
 * - catch-alls (catch-all.ts): `execute_sql` (raw SQL), `apply_migration`
 *   (a write), `create_project` (a write that costs money);
 * - `query_logs`: arbitrary SQL against logs, so denied by default;
 * - every other write (`create_branch`, `deploy_edge_function`, `pause_project`,
 *   `update_storage_config`, ...): writes are KW-5b.
 */
export const SUPABASE_CONTRACT = defineConnectorContract({
  connectorId: 'supabase',
  tools: {
    list_tables: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_extensions: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_migrations: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_advisors: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_projects: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_project: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_organizations: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_docs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
  provenance: { verifiedAgainstLiveList: false, docUrl: 'https://supabase.com/mcp', readOn: '2026-10-28' },
});
