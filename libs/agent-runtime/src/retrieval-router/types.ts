import type { ReferenceAttachment } from '../cag/types.js';
import type { LoopRecord } from '../retrieval-loop/types.js';

/**
 * The NeSy retrieval router.
 *
 * A small model (the neural step) labels what KIND of information a question needs, with a confidence. A ZEN decision table
 * (the symbolic step, `table.ts`) maps that label, plus facts the harness computed itself, to ONE retrieval mode. The row that
 * fired is the rule id, and it is recorded with the mode, the reason and the sources the run read. The model proposes a
 * label; it never picks the mode, and a label it gets wrong can only send a question to a mode the table lists for that label.
 *
 * Rules (the table's row ids; the first row that matches wins):
 *   RET1-PII-EXACT      the question carries a phone number, e-mail, ID number or date of birth (found by the harness, not the
 *                       model): exact-match lookup only, never a vector or graph search. No escalation.
 *   RET1-LABEL-FAULT    the labelling model failed, timed out or answered unparseably: no label, so no mode is chosen.
 *   RET1-LOW-CONF       the label's confidence is under the floor: no mode is chosen.
 *   RET1-UNSURE         the model said it is unsure: no mode is chosen.
 *   RET1-EXACT-FACT / RET1-AGG-SQL / RET1-REF-CAG / RET1-REF-RAG / RET1-DOC-RAG / RET1-GRAPH-LOCAL / RET1-GRAPH-GLOBAL /
 *   RET1-CODE / RET1-PAST / RET1-FUTURE / RET1-HOWTO-PROC / RET1-HOWTO-RAG / RET1-EXTERNAL   a label to its mode, when the run is
 *                       offered a tool for that mode.
 *   RET1-NOTOOL         the label calls for a mode no offered tool serves: no mode is chosen.
 *   RET1-ESCALATE-1     the chosen mode's tools came back empty or failed: every retrieval tool the run was allowed is opened.
 * "No mode is chosen" is the mode `agentic`: the model picks among the retrieval tools it is offered, exactly as before this
 * item (RET-4 later puts a bounded plan-retrieve-check loop there).
 */

export const NEED_KINDS = [
  /** A fact about one identified person or record. */
  'exact_fact',
  /** A count, sum or list over the business's own data. */
  'aggregate',
  /** Needs current information from outside the business. */
  'external_current',
  /** A question about code or software structure. */
  'code_structure',
  /** Needs relations across several records. */
  'multi_hop',
  /** A view of a whole corpus (themes, main complaints). */
  'global_summary',
  /** A stable reference fact: a policy, a price, opening hours. */
  'stable_reference',
  /** One fact in one document, not stable reference. */
  'document_question',
  /** What happened in an earlier interaction. */
  'past_interaction',
  /** A future commitment, reminder or follow-up. */
  'future_commitment',
  /** How to do something: a procedure or playbook. */
  'how_to',
  'unsure',
] as const;
export type NeedKind = (typeof NEED_KINDS)[number];

export const RETRIEVAL_MODES = [
  'exact_lookup',
  'structured_sql',
  'cag',
  'hybrid_rag',
  'graph_local',
  'graph_global',
  'code_graph',
  'episodic_memory',
  'prospective_memory',
  'procedural_memory',
  'web_connector',
  'agentic',
] as const;
export type RetrievalMode = (typeof RETRIEVAL_MODES)[number];

/** What the neural step returns. `source: 'fault'` is a harness fault (never a verdict about the question). */
export interface NeedLabel {
  need: NeedKind;
  /** 0..1, the model's own; the table compares it with the floor. */
  confidence: number;
  source: 'model' | 'fault';
  /** Set when `source` is 'fault'. A fixed code, never text from the model. */
  fault?: 'LABEL_TIMEOUT' | 'LABEL_BAD_OUTPUT' | 'LABEL_ERROR' | 'LABEL_UNAVAILABLE';
  model?: string;
  /** What the labelling call cost in tokens (absent on a cache hit, a fault before an answer, or a labeller that does not report it). */
  usage?: { promptTokens: number; completionTokens: number };
}

export interface NeedLabeller {
  /** Never throws: a failure is a label with `source: 'fault'`. */
  label(question: string, signal?: AbortSignal): Promise<NeedLabel>;
}

/** The part of a tool definition the router reads. */
export interface RoutableTool {
  name: string;
  vendor?: string | undefined;
  riskClass?: string | undefined;
}

/** Which tools serve which mode. DATA, supplied by the composition root; a tool in no entry is not a retrieval tool. */
export interface RetrievalCatalogueEntry {
  mode: Exclude<RetrievalMode, 'agentic' | 'cag'>;
  names?: readonly string[];
  match?: (tool: RoutableTool) => boolean;
}
export type RetrievalCatalogue = readonly RetrievalCatalogueEntry[];

/** The features the table reads. All are facts: the label, and what the harness computed. */
export interface RouteFeatures {
  hasIdentifier: boolean;
  need: NeedKind;
  confidence: number;
  labelFault: boolean;
  /** A stable-reference block is ready to attach (RET-3). */
  referenceReady: boolean;
  availExact: boolean;
  availSql: boolean;
  availRag: boolean;
  availGraph: boolean;
  availCode: boolean;
  availEpisodic: boolean;
  availProspective: boolean;
  availProcedural: boolean;
  availExternal: boolean;
}

export type RouteTableFault = 'ROUTE_TABLE_MALFORMED' | 'ROUTE_TABLE_EVALUATION_FAILED' | 'ROUTE_TABLE_BAD_OUTPUT';

export interface RouteSelection {
  mode: RetrievalMode;
  /** The row's `_id`, or 'FAULT'. */
  rule: string;
  reason: string;
  /** When false, a chosen mode that comes back empty does not open the other retrieval tools (RET1-ESCALATE-1). */
  escalate: boolean;
  table: 'retrieval_route';
  tableVersion: number;
  fault: RouteTableFault | null;
}

/** A tool result the router judged: what each retrieval tool the run called returned. */
export interface RetrievalUse {
  tool: string;
  outcome: 'ok' | 'empty' | 'failed';
  /** The tool's own rule id, when its result names one. */
  rule?: string;
  /** Up to MAX_CITATIONS short source names the result carries. */
  sources?: string[];
}

/** What the agent is handed for one run. */
export interface RetrievalPlan {
  selection: RouteSelection;
  need: NeedKind;
  confidence: number;
  label: Pick<NeedLabel, 'source' | 'fault' | 'model'>;
  /** Set when the first row was replaced by a later one because its block was not ready (`referenceReady`). */
  fallbackFrom?: { rule: string; why: string };
  /** The retrieval tools of the chosen mode that this run is offered. */
  primaryTools: readonly string[];
  /** Retrieval tools held back for this run. */
  deniedTools: readonly string[];
  /** The system message that tells the model the route (rule id, mode, reason). */
  message: string;
  /** For a `cag` choice (and `agentic`, as before this item): the reference block RET-3 resolved. */
  reference?: ReferenceAttachment;
}

export interface RetrievalPlanInput {
  /** The tools this run may call, after its own allow-list. */
  offered: readonly RoutableTool[];
}

/** The agent's seam: asked once per run, after the run's tools are known. Never throws. */
export interface RetrievalRouting {
  plan(input: RetrievalPlanInput): Promise<RetrievalPlan>;
}

/** What a finished run reports about its route. */
export interface RetrievalRecord {
  mode: RetrievalMode;
  rule: string;
  reason: string;
  need: NeedKind;
  confidence: number;
  labelSource: 'model' | 'fault';
  labelFault?: string;
  fallbackFrom?: { rule: string; why: string };
  table: 'retrieval_route';
  tableVersion: number;
  tableFault: RouteTableFault | null;
  primaryTools: string[];
  deniedTools: string[];
  escalate: boolean;
  /** Retrieval tools the run called and what each returned. */
  used: RetrievalUse[];
  /** Set when a chosen mode came back empty and the held-back tools were opened (RET1-ESCALATE-1). */
  escalated?: { rule: 'RET1-ESCALATE-1'; after: string };
  /** The reference block's own decision when the route attached or considered one (RET-3 rules). */
  reference?: { mode: string; rule: string };
  /** Set by the caller that ran the bounded retrieval loop before this run (evidence table, claims, stop reason). */
  loop?: LoopRecord;
}
