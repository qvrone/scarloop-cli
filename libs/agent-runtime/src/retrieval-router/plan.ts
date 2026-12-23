import { isIdentifiedLookup } from '../cag/resolve.js';
import type { ReferenceAttachment } from '../cag/types.js';
import { RouteSelector } from './table.js';
import type {
  NeedLabel, RetrievalCatalogue, RetrievalCatalogueEntry, RetrievalMode, RetrievalPlan, RetrievalRecord, RetrievalRouting, RetrievalUse,
  RoutableTool, RouteFeatures, RouteSelection,
} from './types.js';

/**
 * Turns one question's label into the plan the agent runs under: the chosen mode and rule, the retrieval tools of
 * that mode, the retrieval tools held back, and the message that tells the model the rule.
 *
 * Retrieval tools are the ones the catalogue (data, supplied by the composition root) lists; every other tool (booking,
 * payments, anything that writes) is untouched. Held back means not offered and refused if named (the agent narrows its
 * allow-list); the run's own allow-list is only ever narrowed, never widened.
 */

const entryServes = (entry: RetrievalCatalogueEntry, tool: RoutableTool): boolean =>
  (entry.names?.includes(tool.name) ?? false) || (entry.match?.(tool) ?? false);

/** The tool names that serve each mode among `offered`. */
export function toolsByMode(catalogue: RetrievalCatalogue, offered: readonly RoutableTool[]): Map<RetrievalMode, string[]> {
  const out = new Map<RetrievalMode, string[]>();
  for (const entry of catalogue) {
    for (const tool of offered) {
      if (!entryServes(entry, tool)) continue;
      const list = out.get(entry.mode) ?? [];
      if (!list.includes(tool.name)) list.push(tool.name);
      out.set(entry.mode, list);
    }
  }
  return out;
}

/** Graph modes share the graph tools. */
const modeTools = (byMode: Map<RetrievalMode, string[]>, mode: RetrievalMode): string[] => {
  if (mode === 'graph_local' || mode === 'graph_global') return byMode.get('graph_local') ?? byMode.get('graph_global') ?? [];
  if (mode === 'cag') return byMode.get('hybrid_rag') ?? []; // Past the cap, or without a block, the answer is document search
  return byMode.get(mode) ?? [];
};

/** Catalogue entries are written with `graph_local`/`graph_global` interchangeably; availability reads either. */
function availability(byMode: Map<RetrievalMode, string[]>): Omit<RouteFeatures, 'hasIdentifier' | 'need' | 'confidence' | 'labelFault' | 'referenceReady'> {
  const has = (...modes: RetrievalMode[]) => modes.some((m) => (byMode.get(m)?.length ?? 0) > 0);
  return {
    availExact: has('exact_lookup'), availSql: has('structured_sql'), availRag: has('hybrid_rag'), availGraph: has('graph_local', 'graph_global'),
    availCode: has('code_graph'), availEpisodic: has('episodic_memory'), availProspective: has('prospective_memory'),
    availProcedural: has('procedural_memory'), availExternal: has('web_connector'),
  };
}

export interface PlanDeps {
  selector: RouteSelector;
  catalogue: RetrievalCatalogue;
  /** RET-3's resolution of the reference block for this run's question. Called only when the route needs it. */
  reference?: () => Promise<ReferenceAttachment>;
}

export interface PlanQuestion {
  question: string;
  label: NeedLabel;
}

const HINTS: Partial<Record<RetrievalMode, string>> = {
  graph_local: 'Call graph_search with mode "local".',
  graph_global: 'Call graph_search with mode "global".',
  cag: 'The business\'s reference block is above; answer from it and cite its version.',
};

/** The system message. Rule id first: that is what the model and the ledger both see. */
export function routeMessage(plan: Pick<RetrievalPlan, 'selection' | 'need' | 'primaryTools' | 'deniedTools'>): string {
  const { selection } = plan;
  const lines = [`[retrieval route ${selection.rule}]`, `Mode: ${selection.mode} (question needs: ${plan.need}). Why: ${selection.reason}.`];
  if (selection.mode === 'agentic') {
    lines.push('Use whichever of your retrieval tools fits; nothing is held back.');
  } else {
    if (plan.primaryTools.length > 0) lines.push(`Look up with: ${plan.primaryTools.join(', ')}.${HINTS[selection.mode] ? ` ${HINTS[selection.mode]}` : ''}`);
    else if (HINTS[selection.mode]) lines.push(HINTS[selection.mode]!);
    if (plan.deniedTools.length > 0) {
      lines.push(selection.escalate
        ? `Held back for this question: ${plan.deniedTools.join(', ')}. If the lookup above finds nothing they are opened and you are told (RET1-ESCALATE-1).`
        : `Held back for this question: ${plan.deniedTools.join(', ')}. Do not look for the answer anywhere else; if it is not found, say so.`);
    }
  }
  lines.push('[/retrieval route]');
  return lines.join('\n');
}

/**
 * The plan for one run. Never throws. Order:
 *   1. identifier in the question (the harness's own test, `isIdentifiedLookup`), the label, which modes the run's tools serve;
 *   2. the table picks a row;
 *   3. a `cag` row needs the reference block: it is resolved only now, and a block that is not ready sends the question back
 *      through the table with `referenceReady: false` (the next row, RET1-REF-RAG), recorded as `fallbackFrom`;
 *   `agentic` also resolves the block, so a question the router did not route behaves exactly as it did under RET-3.
 */
export async function planRetrieval(deps: PlanDeps, offered: readonly RoutableTool[], input: PlanQuestion): Promise<RetrievalPlan> {
  const byMode = toolsByMode(deps.catalogue, offered);
  const retrievalTools = new Set([...byMode.values()].flat());
  const base: RouteFeatures = {
    hasIdentifier: isIdentifiedLookup(input.question),
    need: input.label.need,
    confidence: input.label.confidence,
    labelFault: input.label.source === 'fault',
    referenceReady: true,
    ...availability(byMode),
  };
  let selection: RouteSelection = await deps.selector.select(base);
  let reference: ReferenceAttachment | undefined;
  let fallbackFrom: RetrievalPlan['fallbackFrom'];

  if (selection.mode === 'cag' || selection.mode === 'agentic') {
    if (deps.reference) {
      try {
        reference = await deps.reference();
      } catch {
        reference = undefined;
      }
    }
    if (selection.mode === 'cag' && reference?.decision.mode !== 'cag') {
      const first = selection;
      selection = await deps.selector.select({ ...base, referenceReady: false });
      fallbackFrom = { rule: first.rule, why: reference ? `reference block not attached (${reference.decision.rule})` : 'no reference block resolver' };
    }
  }

  const primary = selection.mode === 'agentic' ? [] : modeTools(byMode, selection.mode);
  // Held back: every retrieval tool the chosen mode does not use. `agentic` holds back nothing (it is today's behaviour).
  const denied = selection.mode === 'agentic' ? [] : [...retrievalTools].filter((name) => !primary.includes(name));
  // A reference block is attached on a `cag` choice (the point of the mode) and on `agentic` (as before this item); for any
  // other mode only the over-the-cap note (text) is kept, since it tells the model to use document search.
  const keepReference = reference && (selection.mode === 'cag' || selection.mode === 'agentic' || reference.text !== '') ? reference : undefined;
  const plan: RetrievalPlan = {
    selection,
    need: input.label.need,
    confidence: input.label.confidence,
    label: { source: input.label.source, ...(input.label.fault ? { fault: input.label.fault } : {}), ...(input.label.model ? { model: input.label.model } : {}) },
    ...(fallbackFrom ? { fallbackFrom } : {}),
    primaryTools: primary,
    deniedTools: denied,
    message: '',
    ...(keepReference ? { reference: keepReference } : {}),
  };
  plan.message = routeMessage(plan);
  return plan;
}

/** Builds the agent's seam from deps and one question's label. */
export function retrievalRouting(deps: PlanDeps, input: PlanQuestion): RetrievalRouting {
  return {
    async plan({ offered }) {
      try {
        return await planRetrieval(deps, offered, input);
      } catch {
        // The router must never take a run down: a fault is an unrouted run, recorded as one.
        const selection: RouteSelection = {
          mode: 'agentic', rule: 'RET1-ERR-1', reason: 'the router failed before choosing a mode: no mode chosen, the model picks among the tools offered',
          escalate: true, table: 'retrieval_route', tableVersion: deps.selector.version, fault: null,
        };
        const plan: RetrievalPlan = {
          selection, need: input.label.need, confidence: input.label.confidence, label: { source: input.label.source },
          primaryTools: [], deniedTools: [], message: '',
        };
        plan.message = routeMessage(plan);
        return plan;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// What a retrieval tool returned: enough, or too little (RET1-ESCALATE-1), and what it read.

const LIST_KEYS = ['records', 'documents', 'results', 'customers', 'items', 'matches', 'passages', 'relations', 'communities', 'rows', 'hits', 'entities', 'definitions'] as const;
const MAX_CITATIONS = 5;

/** True when a tool's success value carries nothing: a not-found status, a zero count, or only empty lists. */
export function valueIsEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'string') return value.trim() === '';
  if (typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.found === false || v.found === 0) return true;
  if (v.status === 'not_found' || v.status === 'slow' || v.status === 'capped' || v.status === 'refused') return true;
  if (typeof v.found === 'number' && v.found > 0) return false;
  if (v.found === true) return false;
  if (typeof v.count === 'number') return v.count === 0 && listKeysEmpty(v);
  const present = LIST_KEYS.filter((k) => Array.isArray(v[k]));
  if (present.length === 0) return false;
  return present.every((k) => (v[k] as unknown[]).length === 0);
}

function listKeysEmpty(v: Record<string, unknown>): boolean {
  return LIST_KEYS.filter((k) => Array.isArray(v[k])).every((k) => (v[k] as unknown[]).length === 0);
}

function citationsOf(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const v = value as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['documents', 'sources', 'relations', 'communities', 'records'] as const) {
    const list = v[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (out.length >= MAX_CITATIONS) return out;
      if (item && typeof item === 'object') {
        const o = item as Record<string, unknown>;
        const name = [o.document, o.source, o.sourceId, o.chunkId, o.id, o.label].find((x) => typeof x === 'string' && x.length > 0);
        if (typeof name === 'string') out.push(name.slice(0, 80));
      } else if (typeof item === 'string') out.push(item.slice(0, 80));
    }
  }
  return out;
}

/** What one retrieval tool call came to, for the record. `result` is the gateway's result for the call. */
export function judgeRetrievalUse(tool: string, result: { outcome: string; value?: unknown }): RetrievalUse {
  if (result.outcome !== 'success' && result.outcome !== 'replayed') return { tool, outcome: 'failed' };
  const value = result.value;
  const rule = value && typeof value === 'object' && typeof (value as { rule?: unknown }).rule === 'string' ? (value as { rule: string }).rule.slice(0, 60) : undefined;
  const sources = citationsOf(value);
  return {
    tool, outcome: valueIsEmpty(value) ? 'empty' : 'ok',
    ...(rule ? { rule } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  };
}

/** The note appended to a tool result when the held-back tools are opened. */
export function escalationNote(after: string, opened: readonly string[]): string {
  return `[retrieval route RET1-ESCALATE-1] ${after} found nothing. These retrieval tools are now open: ${opened.join(', ')} (find them with tool_search if they are not listed). Use them, or say the information is not available.`;
}

/** The record a finished run reports (`AgentRunResult.retrieval`), and the signed audit row is written from. */
export function retrievalRecordOf(plan: RetrievalPlan, used: readonly RetrievalUse[], escalated: RetrievalRecord['escalated']): RetrievalRecord {
  const { selection } = plan;
  return {
    mode: selection.mode, rule: selection.rule, reason: selection.reason, need: plan.need, confidence: plan.confidence,
    labelSource: plan.label.source, ...(plan.label.fault ? { labelFault: plan.label.fault } : {}),
    ...(plan.fallbackFrom ? { fallbackFrom: plan.fallbackFrom } : {}),
    table: selection.table, tableVersion: selection.tableVersion, tableFault: selection.fault,
    primaryTools: [...plan.primaryTools], deniedTools: [...plan.deniedTools], escalate: selection.escalate,
    used: used.map((use) => ({ ...use })),
    ...(escalated ? { escalated } : {}),
    ...(plan.reference ? { reference: { mode: plan.reference.decision.mode, rule: plan.reference.decision.rule } } : {}),
  };
}
