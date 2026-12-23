import type { ToolDefinition } from './types.js';

/**
 * Tool search: a workspace may connect any number of apps, and each brings its own tools. Offering all of them on
 * every step floods the model's context and makes it pick worse. Past a threshold, the run's connector tools are held
 * back and the model gets `tool_search` instead: a search loads at most MAX_TOOLS_PER_SEARCH of them into the next
 * step.
 *
 * Search only decides what the model is SHOWN. It reads tool definitions the
 * run already has, reaches no app and no data, and every call to a tool it
 * loads still goes through the gateway like any other.
 *
 * Ranking is BM25 over the vendor's own tool name and description, split on camelCase, underscores and dashes,
 * lightly stemmed, with the app id as a weak extra signal. It is a fixed formula with no model and no embeddings: the
 * same query over the same tools gives the same result, so a run can be replayed.
 */

export const TOOL_SEARCH_NAME = 'tool_search';
/** More connector tools than this in one run, and they are searched rather than all offered. */
export const TOOL_SEARCH_THRESHOLD = 8;
/** Most tools one search loads. */
export const MAX_TOOLS_PER_SEARCH = 8;
/** Most searched tools offered at once; the earliest loaded drop out first. */
export const MAX_LOADED_TOOLS = 24;
export const MAX_QUERY_CHARS = 200;

const STOPWORDS = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'for', 'from', 'get', 'i', 'in', 'is', 'it',
  'me', 'my', 'of', 'on', 'or', 'our', 'please', 'some', 'that', 'the', 'this', 'to', 'tool', 'tools', 'use', 'with',
  'mcp',
]);

/**
 * Light stemming, the same on both sides: a plural (`ies` -> `y`, `s`), then a
 * trailing `ing`, `ed` or `e`, so create, creates, created and creating meet.
 */
function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

/**
 * Words of two or more characters, stopwords removed, stemmed. camelCase and
 * runs of capitals are split first (`createLeadsRecords` -> create, lead,
 * record; `ZohoCRM_get` -> zoho, crm, get), then anything that is not a letter
 * or digit separates words.
 */
export function searchTerms(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2 && !STOPWORDS.has(word))
    .map(stem);
}

/**
 * The few action verbs people use for the verbs tool names use. When a query
 * STARTS with one, it also searches for the tool verb, at `synonymWeight` of
 * its score; the word itself still counts in full. A fixed table, so ranking stays replayable.
 */
const VERB_SYNONYMS: Readonly<Record<string, string>> = Object.freeze({
  add: 'create', new: 'create', make: 'create', open: 'create', schedule: 'create', write: 'create', issue: 'create',
  start: 'create', initiate: 'create', book: 'create', draft: 'create', edit: 'update', change: 'update', modify: 'update',
  rename: 'update', remove: 'delete', erase: 'delete', find: 'search', lookup: 'search', look: 'search',
});

/** The stemmed tool verb a stemmed query word also searches for, if any. */
const SYNONYM_OF: ReadonlyMap<string, string> = new Map(
  Object.entries(VERB_SYNONYMS).map(([word, verb]) => [searchTermsRaw(word)[0] ?? word, searchTermsRaw(verb)[0] ?? verb]),
);

function searchTermsRaw(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2).map(stem);
}

export interface ToolSearchHit {
  name: string;
  score: number;
}

/**
 * What ranking reads of a tool. `vendorToolName` is the app's own name for it
 * (`ZohoCRM_createLeadsRecords`), carried by the connector source next to the
 * slugged name the model calls (which stays the key of every approval, recipe
 * and audit row); without it the slugged name is read. `vendor` (`mcp:<app>`)
 * gives the app id, a weak signal only.
 */
export type SearchableTool = Pick<ToolDefinition<any>, 'name' | 'description'> & {
  vendor?: string;
  vendorToolName?: string;
};

/** BM25's usual constants, the weight of a name word against a description word, the app id's fixed weight, a verb synonym's weight. */
export const BM25 = Object.freeze({ k1: 1.2, b: 0.75, nameWeight: 3, appWeight: 0.25, synonymWeight: 0.5 });

interface SearchDoc {
  name: string;
  exact: string;
  tf: Map<string, number>;
  length: number;
  app: ReadonlySet<string>;
}

function searchDocOf(tool: SearchableTool): SearchDoc {
  const vendor = String(tool.vendor ?? '');
  const app = new Set(searchTerms(vendor.startsWith('mcp:') ? vendor.slice(4) : ''));
  const tf = new Map<string, number>();
  let length = 0;
  const add = (terms: string[], weight: number) => {
    for (const term of terms) {
      tf.set(term, (tf.get(term) ?? 0) + weight);
      length += weight;
    }
  };
  add(searchTerms(tool.vendorToolName ?? tool.name), BM25.nameWeight);
  add(searchTerms(tool.description ?? ''), 1);
  return { name: tool.name, exact: tool.name.toLowerCase(), tf, length, app };
}

/**
 * The tools that best match `query`, best first, at most `limit`. Each query
 * word scores by BM25: inverse document frequency over the tools searched,
 * times a saturating, length-normalised term frequency in which a word of the
 * tool's own name counts `nameWeight` and a description word one. A word that
 * names the tool's app adds `appWeight`. The exact name of a tool counts above
 * everything, so a model can re-load a tool it used before by name. Ties go
 * to the name.
 */
export function rankTools(
  query: string,
  tools: readonly SearchableTool[],
  limit = MAX_TOOLS_PER_SEARCH,
): ToolSearchHit[] {
  const raw = query.slice(0, MAX_QUERY_CHARS).trim().toLowerCase();
  const asked = [...new Set(searchTerms(raw))];
  // Each query word at weight 1; the tool verb of a synonym at `synonymWeight`, unless it was asked itself.
  const weights = new Map<string, number>(asked.map((term) => [term, 1]));
  // Only the leading word is read as the action ("schedule a meeting"), never a later noun ("on-call schedules").
  const verb = asked.length > 0 ? SYNONYM_OF.get(asked[0]) : undefined;
  if (verb !== undefined && !weights.has(verb)) weights.set(verb, BM25.synonymWeight);
  const terms = [...weights.keys()];
  const docs = tools.map(searchDocOf);
  const n = docs.length;
  const avgLength = n === 0 ? 1 : Math.max(1, docs.reduce((sum, d) => sum + d.length, 0) / n);
  const idf = new Map<string, number>();
  for (const term of terms) {
    const df = docs.filter((d) => d.tf.has(term)).length;
    idf.set(term, weights.get(term)! * Math.log(1 + (n - df + 0.5) / (df + 0.5)));
  }
  const hits: ToolSearchHit[] = [];
  for (const doc of docs) {
    let matched = doc.exact === raw;
    let score = matched ? 1000 : 0;
    for (const term of terms) {
      const f = doc.tf.get(term);
      if (f !== undefined) {
        matched = true;
        score += idf.get(term)! * ((f * (BM25.k1 + 1)) / (f + BM25.k1 * (1 - BM25.b + (BM25.b * doc.length) / avgLength)));
      }
      if (weights.get(term) === 1 && doc.app.has(term)) {
        matched = true;
        score += BM25.appWeight;
      }
    }
    // Rounded, so the order never hangs on the last bits of a float.
    if (matched) hits.push({ name: doc.name, score: Math.round(score * 1e6) / 1e6 });
  }
  // Code-unit order for ties, the same on every host (localeCompare is not).
  hits.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return hits.slice(0, Math.max(0, limit));
}

/** The apps behind the held-back tools, from `vendor` (`mcp:<connector>`), for the search tool's description. */
export function connectedApps(tools: readonly Pick<ToolDefinition<any>, 'vendor'>[]): string[] {
  const apps = new Set<string>();
  for (const tool of tools) {
    const vendor = String(tool.vendor ?? '');
    apps.add(vendor.startsWith('mcp:') ? vendor.slice(4) : vendor);
  }
  return [...apps].filter(Boolean).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The definition the model sees for `tool_search`. */
export function toolSearchSchema(apps: readonly string[]): { name: string; description: string; parameters: Record<string, unknown> } {
  const where = apps.length ? ` Connected apps: ${apps.join(', ')}.` : '';
  return {
    name: TOOL_SEARCH_NAME,
    description:
      'Find tools in the apps this workspace connected, by what you want to do (for example "create payment link" or "find CRM contact"). ' +
      `Loads up to ${MAX_TOOLS_PER_SEARCH} matching tools, which you can call from your next step. Search again when you need a different one.${where}`,
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What you want to do, in a few words.', maxLength: MAX_QUERY_CHARS } },
      required: ['query'],
      additionalProperties: false,
    },
  };
}

/**
 * Most tools the model is SHOWN on the step after several searches in one step, everything counted: what the
 * searches loaded and the run's fixed tools (pinned, `defer`, `tool_search`, `read_spill`). A model often searches
 * several times in one step; with each search pushing out what the one before it found, the tool the first search
 * found was refused on the next step and the model searched again until the run ran out of steps (evals/agent/
 * meta-steps). The usual cap is MAX_VISIBLE_TOOLS (8), a model-accuracy limit (router/skills.ts); this lets a
 * multi-search step go 4 past it on the Main chat, never more, and the next step's search drops back under it.
 */
export const MAX_STEP_SHOWN_TOOLS = 12;

/**
 * Which held-back tools are loaded, in the order they were loaded. A tool
 * loaded again moves to the end; past the cap the earliest drop out, but only
 * tools an earlier step loaded: what this step's searches loaded (`thisStep`)
 * stays, so two searches in one step never undo each other. A step's searches
 * keep at most `stepCap` together; a search past that loads only what still
 * fits, best match first.
 */
export function loadTools(
  loaded: readonly string[],
  found: readonly string[],
  cap = MAX_LOADED_TOOLS,
  thisStep: readonly string[] = [],
  stepCap = cap,
): string[] {
  const step = new Set(thisStep);
  const room = Math.max(cap, stepCap);
  const admitted: string[] = [];
  for (const name of found) {
    if (!step.has(name) && step.size >= room) continue;
    step.add(name);
    admitted.push(name);
  }
  const next = loaded.filter((name) => !admitted.includes(name)).concat(admitted);
  let excess = next.length - cap;
  return next.filter((name) => {
    if (excess <= 0 || step.has(name)) return true;
    excess -= 1;
    return false;
  });
}
