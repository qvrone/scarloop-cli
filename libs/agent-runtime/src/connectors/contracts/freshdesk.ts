import { defineConnectorContract } from '../contract.js';

/**
 * Freshdesk contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from Freshdesk's MCP EAP article
 * (support.freshdesk.com, article 50000012670), NOT from a recorded tools/list:
 * `freshdesk.tools.docs.json` transcribes its 38-tool table.
 *
 * Eight of the 38 documented tools are offered. Hidden: every create, update,
 * reply and note tool. The write the needs table names (create_ticket) and the
 * ticket-note and reply writes have no recorded argument schema, so none can be
 * read back, and none is offered. Also hidden: the contact, agent, group,
 * company-write, and solution-article/folder reads not needed yet.
 */
export const FRESHDESK_CONTRACT = defineConnectorContract({
  connectorId: 'freshdesk',
  tools: {
    fetchTicket: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchTickets: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchSearchTickets: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchTicketConversations: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchContact: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchContacts: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchCompany: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
    fetchSolutionArticle: { riskClass: 'read', reversibility: 'reversible', trust: 'customer_authored' },
  },
});
