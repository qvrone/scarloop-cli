import { defineConnectorContract } from '../contract.js';

/**
 * HubSpot contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from HubSpot's remote MCP page
 * (developers.hubspot.com/.../integrate-with-the-remote-hubspot-mcp-server),
 * NOT from a recorded tools/list: `hubspot.tools.docs.json` transcribes it.
 *
 * Eight of the 32 documented tools are offered (the cap per contract). Hidden
 * here: every write (`manage_crm_objects`, `manage_segment`,
 * `manage_custom_properties`, `manage_custom_pipelines`,
 * `manage_campaign_objects`, `manage_marketing_email`, `manage_landing_page`,
 * `manage_website_page`, `manage_aeo_prompts`, `manage_aeo_recommendations`,
 * `manage_blog_post`), and the reads not needed yet. `manage_crm_objects`, the
 * write the needs table names (create_contact, update_contact_or_deal), has no
 * recorded argument schema, so it cannot be read back and is not offered.
 */
export const HUBSPOT_CONTRACT = defineConnectorContract({
  connectorId: 'hubspot',
  tools: {
    get_user_details: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    discover_hubspot_schema: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    search_crm_objects: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    get_crm_objects: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    query_crm_data: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    search_properties: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    get_properties: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    search_owners: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
  },
});
