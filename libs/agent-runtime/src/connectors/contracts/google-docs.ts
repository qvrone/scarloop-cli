import { defineConnectorContract } from '../contract.js';

/**
 * Google Docs contract: reads only.
 *
 * status: drafted 2026-10-26 (KW-2). Drafted from Google's published per-tool reference, NOT from a recorded
 * tools/list: `google-docs.tools.docs.json` transcribes it.
 *
 * The server lists two tools. `read_doc` is offered. `update_doc` is NOT:
 * it takes raw batchUpdate requests, many of which delete (deleteContentRange,
 * deleteTab, deleteTableRow, deleteHeader…), and `read_doc` returns the
 * document as a Struct whose shape Google does not document, so no read-back
 * could compare an edit. Being under a contract is what hides it: an app
 * without one keeps the uncontracted behaviour (annotations and owner
 * choices), where update_doc, labelled non-destructive, would be offered.
 * Docs cannot create a document; an empty Google Doc is created through the
 * Google Drive contract (`create_file`).
 */
export const GOOGLE_DOCS_CONTRACT = defineConnectorContract({
  connectorId: 'google-docs',
  tools: {
    read_doc: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
});
