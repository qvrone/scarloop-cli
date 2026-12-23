import { defineConnectorContract } from '../contract.js';

/**
 * Intercom contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from Intercom's MCP guide, NOT from a recorded tools/list:
 * `intercom.tools.docs.json` transcribes it.
 *
 * Eight of the fourteen core read tools are offered (the server's cap per
 * contract). Hidden: the article reads `list_articles` and `list_companies`,
 * `get_company`, and every write or Fin Operator tool. The one conversation
 * write, `add_internal_note`, is not under a contract: it needs its argument
 * schema and a read-back of the note (KW-1) before it can be offered. Fin
 * Operator's `apply_proposals` changes live configuration and stays hidden.
 */
export const INTERCOM_CONTRACT = defineConnectorContract({
  connectorId: 'intercom',
  tools: {
    search: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetch: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    search_conversations: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    get_conversation: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    search_contacts: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    get_contact: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    search_articles: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    get_article: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
  },
});
