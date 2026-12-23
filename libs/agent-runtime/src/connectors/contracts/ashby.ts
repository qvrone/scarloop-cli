import { defineConnectorContract } from '../contract.js';

/**
 * Ashby contract: reads only.
 *
 * status: drafted 2026-10-27 (KW-4). Drafted from Ashby's MCP beta page
 * (docs.ashbyhq.com/ashby-mcp-server-beta), NOT from a recorded tools/list:
 * `ashby.tools.docs.json` transcribes it. The beta says tool inputs and outputs
 * may change without notice.
 *
 * Eight of the 17 documented tools are offered. Hidden: the four writes
 * (`create_candidate`, `add_note_to_candidate`, `change_application_stage`,
 * `consider_candidate_for_job`), `get_candidate` (resume, feedback, emails,
 * transcripts: personal data, read only once a rule allows it), the
 * `describe_object_fields` helper, and `submit_mcp_feedback`. The registry says
 * candidate records are personal data and read only until rules say otherwise.
 */
export const ASHBY_CONTRACT = defineConnectorContract({
  connectorId: 'ashby',
  tools: {
    search_records_by_name: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    filter_records: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_record_details: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_job_pipeline: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_upcoming_interviews: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_pending_tasks: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    get_interview_plan: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    search_product_docs: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
  },
});
