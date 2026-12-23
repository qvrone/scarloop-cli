import { ZenDecisionContent, ZenEngine } from '@gorules/zen-engine';
import { z } from 'zod';
import { buildDecisionTableJdm } from '../policy/fixtures.js';
import { RETRIEVAL_MODES, type RouteFeatures, type RouteSelection, type RouteTableFault } from './types.js';

/**
 * RET-1 symbolic step: the decision table that maps a need label (plus the harness's own facts) to one retrieval mode.
 *
 * The features are facts: the label the small model produced and what the harness itself computed (an identifier in the
 * question, which tools this run is offered, whether a reference block is ready). The table only chooses among modes; it
 * cannot invent a tool, an answer or a source. Hit policy `first`, so row order IS the precedence: the identifier row is
 * above every row that reads the model's label, which is why a model cannot be argued out of an exact-match lookup.
 *
 * A table that is malformed, that fails to evaluate, or that names a mode this code does not know is a FAULT, not a choice:
 * the run goes to `agentic` (today's behaviour, still fully gated) with the rule 'FAULT' and the fault code recorded.
 */

export const ROUTE_TABLE = 'retrieval_route' as const;
export const ROUTE_TABLE_VERSION = 1;
/** Under this a label is not acted on (RET1-LOW-CONF). The floor is a number in the table, not in code. */
export const CONFIDENCE_FLOOR = 0.6;

const INPUT_IDS: Record<keyof RouteFeatures, string> = {
  hasIdentifier: 'i01', labelFault: 'i02', confidence: 'i03', need: 'i04', referenceReady: 'i05', availExact: 'i06', availSql: 'i07',
  availRag: 'i08', availGraph: 'i09', availCode: 'i10', availEpisodic: 'i11', availProspective: 'i12', availProcedural: 'i13', availExternal: 'i14',
};

function row(
  id: string,
  when: Partial<Record<keyof RouteFeatures, string>>,
  mode: string,
  reason: string,
  escalate: boolean,
): { _id: string } & Record<string, string> {
  const cells: Record<string, string> = {};
  for (const input of Object.values(INPUT_IDS)) cells[input] = '';
  for (const [feature, expression] of Object.entries(when)) cells[INPUT_IDS[feature as keyof RouteFeatures]] = expression as string;
  return { _id: id, ...cells, o1: JSON.stringify(mode), o2: JSON.stringify(reason), o3: String(escalate) };
}

export const ROUTE_TABLE_JDM = buildDecisionTableJdm({
  name: ROUTE_TABLE,
  inputs: [
    { id: 'i01', name: 'Identifier in the question', field: 'hasIdentifier' },
    { id: 'i02', name: 'Label fault', field: 'labelFault' },
    { id: 'i03', name: 'Confidence', field: 'confidence' },
    { id: 'i04', name: 'Need', field: 'need' },
    { id: 'i05', name: 'Reference block ready', field: 'referenceReady' },
    { id: 'i06', name: 'Exact tool offered', field: 'availExact' },
    { id: 'i07', name: 'SQL tool offered', field: 'availSql' },
    { id: 'i08', name: 'Document search offered', field: 'availRag' },
    { id: 'i09', name: 'Graph search offered', field: 'availGraph' },
    { id: 'i10', name: 'Code graph offered', field: 'availCode' },
    { id: 'i11', name: 'Episodic memory offered', field: 'availEpisodic' },
    { id: 'i12', name: 'Prospective memory offered', field: 'availProspective' },
    { id: 'i13', name: 'Procedural memory offered', field: 'availProcedural' },
    { id: 'i14', name: 'External read offered', field: 'availExternal' },
  ],
  outputs: [
    { id: 'o1', name: 'Mode', field: 'mode' },
    { id: 'o2', name: 'Reason', field: 'reason' },
    { id: 'o3', name: 'Escalate when empty', field: 'escalate' },
  ],
  rules: [
    // The harness found an identifier: exact-match only. Above every row that reads the model's label.
    row('RET1-PII-EXACT', { hasIdentifier: 'true' }, 'exact_lookup', 'the question carries a phone number, e-mail, ID number or date of birth: an exact-match lookup of one record, never a vector or graph search', false),
    // No usable label: no mode is chosen.
    row('RET1-LABEL-FAULT', { labelFault: 'true' }, 'agentic', 'the labelling model failed or answered unusably: no mode chosen, the model picks among the retrieval tools offered', true),
    row('RET1-LOW-CONF', { confidence: `< ${CONFIDENCE_FLOOR}` }, 'agentic', 'the label is under the confidence floor: no mode chosen, the model picks among the retrieval tools offered', true),
    row('RET1-UNSURE', { need: '"unsure"' }, 'agentic', 'the labelling model is unsure what the question needs: no mode chosen, the model picks among the retrieval tools offered', true),
    // A label to its mode, when a tool for that mode is offered on this run.
    row('RET1-EXACT-FACT', { need: '"exact_fact"', availExact: 'true' }, 'exact_lookup', 'a fact about one identified person or record: exact-match lookup (SQL or the memory exact side), never a vector search', false),
    row('RET1-AGG-SQL', { need: '"aggregate"', availSql: 'true' }, 'structured_sql', 'an aggregate over the business\'s own data: structured read-only SQL', true),
    row('RET1-REF-CAG', { need: '"stable_reference"', referenceReady: 'true' }, 'cag', 'a stable reference fact (policy, price, hours) and the owner\'s reference block is ready: cache-augmented answer', true),
    row('RET1-REF-RAG', { need: '"stable_reference"', availRag: 'true' }, 'hybrid_rag', 'a stable reference fact, but no reference block is ready (none marked, too large, or the question shares no term with it): hybrid document search', true),
    row('RET1-DOC-RAG', { need: '"document_question"', availRag: 'true' }, 'hybrid_rag', 'one fact in one document: hybrid search (keyword and vector) over the uploaded documents', true),
    row('RET1-GRAPH-LOCAL', { need: '"multi_hop"', availGraph: 'true' }, 'graph_local', 'a question that connects several records: GraphRAG, a bounded walk from the named things', true),
    row('RET1-GRAPH-GLOBAL', { need: '"global_summary"', availGraph: 'true' }, 'graph_global', 'a view of a whole corpus: GraphRAG, community summaries', true),
    row('RET1-CODE', { need: '"code_structure"', availCode: 'true' }, 'code_graph', 'a question about code or software structure: the code graph tools', true),
    row('RET1-PAST', { need: '"past_interaction"', availEpisodic: 'true' }, 'episodic_memory', 'what happened in an earlier interaction: episodic memory', true),
    row('RET1-FUTURE', { need: '"future_commitment"', availProspective: 'true' }, 'prospective_memory', 'a future commitment or reminder: prospective memory', true),
    row('RET1-HOWTO-PROC', { need: '"how_to"', availProcedural: 'true' }, 'procedural_memory', 'how to do something: procedural memory and playbooks', true),
    row('RET1-HOWTO-RAG', { need: '"how_to"', availRag: 'true' }, 'hybrid_rag', 'how to do something, and no procedural memory is offered: hybrid search over the uploaded documents', true),
    row('RET1-EXTERNAL', { need: '"external_current"', availExternal: 'true' }, 'web_connector', 'current information from outside the business: a connected app\'s read tool (still gated)', true),
    // The label calls for a mode no offered tool serves.
    row('RET1-NOTOOL', {}, 'agentic', 'the label calls for a mode no tool offered on this run serves: no mode chosen, the model picks among the tools offered', true),
  ],
});

const OutputSchema = z.object({
  mode: z.enum(RETRIEVAL_MODES),
  reason: z.string().min(1).max(400),
  escalate: z.boolean(),
});

/** The `_id` of the row that matched, from the ZEN trace; null when the trace has none. */
function matchedRowId(trace: unknown): string | null {
  if (!trace || typeof trace !== 'object') return null;
  for (const node of Object.values(trace as Record<string, unknown>)) {
    const rule = (node as { traceData?: { rule?: { _id?: unknown } } } | null)?.traceData?.rule;
    if (rule && typeof rule._id === 'string' && rule._id) return rule._id;
  }
  return null;
}

export class RouteSelector {
  private readonly zen = new ZenEngine();
  private readonly content: ZenDecisionContent | null;

  constructor(jdm: Record<string, unknown> = ROUTE_TABLE_JDM, readonly version: number = ROUTE_TABLE_VERSION) {
    let content: ZenDecisionContent | null = null;
    try {
      content = new ZenDecisionContent(jdm as object);
    } catch {
      content = null;
    }
    this.content = content;
  }

  async select(features: RouteFeatures): Promise<RouteSelection> {
    if (!this.content) return this.fault('ROUTE_TABLE_MALFORMED');
    let raw: unknown;
    let rule: string | null;
    try {
      const response = await this.zen.createDecision(this.content).evaluate({ ...features }, { trace: true });
      raw = response.result;
      rule = matchedRowId(response.trace);
    } catch {
      return this.fault('ROUTE_TABLE_EVALUATION_FAILED');
    }
    const parsed = OutputSchema.safeParse(raw);
    if (!parsed.success || !rule) return this.fault('ROUTE_TABLE_BAD_OUTPUT');
    return { ...parsed.data, rule, table: ROUTE_TABLE, tableVersion: this.version, fault: null };
  }

  private fault(fault: RouteTableFault): RouteSelection {
    return {
      mode: 'agentic', rule: 'FAULT', reason: `the routing table could not be used (${fault}): no mode chosen, the model picks among the tools offered`,
      escalate: true, table: ROUTE_TABLE, tableVersion: this.version, fault,
    };
  }

  dispose(): void {
    this.zen.dispose();
  }
}
