/**
 * Find the same multi-step pattern in the run log.
 *
 * A pattern is a run of 2..3 adjacent calls (no other call between them) whose tools are the same AND whose data
 * flows the same way: an argument of a later step carries the value of an argument of an earlier one (the same file
 * read twice, read then edited). Tools alone are not a pattern: two unrelated reads in a row are not something to
 * name. A pattern counts once per run, so one long run cannot reach the bar alone; the bar is `minRuns` distinct
 * runs. Pure: the caller reads the log.
 */
export interface RunCall { tool: string; args: Record<string, unknown>; result: Record<string, unknown> }
export interface RunLog { runId: string; calls: RunCall[] }
export interface Occurrence { runId: string; calls: RunCall[] }
export interface Pattern {
  key: string;
  tools: string[];
  /** `j.k=i.k2`: argument k of step j carries argument k2 of step i. */
  flow: string[];
  occurrences: Occurrence[];
}

export const OTHER_CALL = 'other';
export const MINER_DEFAULTS = Object.freeze({ minRuns: 3, minLength: 2, maxLength: 3 });

function flowOf(calls: RunCall[]): string[] {
  const edges: string[] = [];
  for (let j = 1; j < calls.length; j++) {
    for (const [k, v] of Object.entries(calls[j]!.args)) {
      if (typeof v !== 'string' || v.length === 0) continue;
      let found: string | undefined;
      for (let i = 0; i < j && !found; i++) {
        for (const [k2, v2] of Object.entries(calls[i]!.args)) if (v2 === v) { found = `${j}.${k}=${i}.${k2}`; break; }
      }
      if (found) edges.push(found);
    }
  }
  return edges.sort();
}

export function minePatterns(runs: readonly RunLog[], options: Partial<typeof MINER_DEFAULTS> = {}): Pattern[] {
  const { minRuns, minLength, maxLength } = { ...MINER_DEFAULTS, ...options };
  const byKey = new Map<string, Pattern>();
  for (const run of runs) {
    const seen = new Set<string>();
    for (let start = 0; start < run.calls.length; start++) {
      for (let len = minLength; len <= maxLength; len++) {
        const window = run.calls.slice(start, start + len);
        if (window.length < len || window.some((c) => c.tool === OTHER_CALL)) break;
        const flow = flowOf(window);
        if (flow.length === 0) continue;
        const tools = window.map((c) => c.tool);
        const key = `${tools.join('>')}|${flow.join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const pattern = byKey.get(key) ?? { key, tools, flow, occurrences: [] };
        pattern.occurrences.push({ runId: run.runId, calls: window });
        byKey.set(key, pattern);
      }
    }
  }
  return [...byKey.values()]
    .filter((p) => p.occurrences.length >= minRuns)
    .sort((a, b) => b.occurrences.length - a.occurrences.length || a.key.localeCompare(b.key));
}
