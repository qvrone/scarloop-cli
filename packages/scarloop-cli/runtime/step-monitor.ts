// NeSy items 2 and 3 for the scarloop CLI: a run's steps are judged against its history (logic/monitor.ts), and the
// "where did this file come from" chains are answered by the Datalog engine (logic/reach.ts, crates/scarloop-logic).
//
// Tags: each step is described by tags computed here from its tool, its arguments and (after it ran) its observed
// result: code_change, test_run / test_pass / test_fail, code_run, git_commit, untrusted_read, runs_file, and
// runs_untrusted_code when the Datalog engine finds a chain from untrusted text to the file a command would run.
//
// Provenance (per project, for the life of the harness, so a chain can span runs): after a write, every source read
// earlier in the run gets an edge to the written file (file:R -> file:W); after an untrusted read (web, a third-party
// MCP tool), every later write in that run gets an edge from `untrusted`. So web -> a.js, then a.js read and b.js
// written, then running b.js: untrusted -> a.js -> b.js, found by recursion over the edges, with the proof.
// If the engine cannot answer (no addon, too many facts) and the file has any recorded source, the step is treated
// as untrusted: fail closed.
import { relative, resolve, isAbsolute } from 'node:path';
import { createMonitor, type MonitorRule, type OpenObligation } from '../../../libs/agent-runtime/src/logic/monitor.js';
import { type LogicEdge } from '../../../libs/agent-runtime/src/logic/reach.js';
import { answerLogic } from './native-logic.js';

/** The CLI's own rules. Each only ever refuses or reports: none lets anything through that the gate would refuse. */
export const CLI_MONITOR_RULES: readonly MonitorRule[] = Object.freeze([
  { id: 'no_untrusted_code', kind: 'never', forbid: 'runs_untrusted_code', why: 'this file traces back to untrusted text (web or a third-party tool); it is not run' },
  { id: 'commit_needs_passing_test', kind: 'requires', action: 'git_commit', require: 'test_pass', reset: 'code_change', why: 'code changed since the last passing test: run the tests, then commit' },
  { id: 'changed_code_is_run', kind: 'obligation', trigger: 'code_change', must: 'code_run', why: 'code was changed but never run, built or tested in this run' },
] as MonitorRule[]);

const CODE_FILE = /\.(rs|ts|tsx|js|mjs|cjs|jsx|py|go|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh)$/i;
const TEST = /(^|[\s;&|])(cargo\s+(test|t)\b|npm\s+(test|run\s+test)\b|pnpm\s+test\b|yarn\s+test\b|node\s+--test\b|pytest\b|python3?\s+-m\s+(unittest|pytest)\b|go\s+test\b|make\s+test\b)/;
const BUILD = /(^|[\s;&|])(cargo\s+(build|run|check|b|r|c)\b|npm\s+run\s+build\b|tsc\b|go\s+(build|run)\b|make\b)/;
const GIT_COMMIT = /(^|[\s;&|])git\s+(-c\s+\S+\s+)*commit\b/;
const RUNNER = /^(?:node|python3?|bash|sh|deno|ruby|perl)$/;
const MAX_EDGES = 20_000;

/** The project paths a step changes: file.write and file.edit name one, file.patch (T2) names each of its changes. */
export function changedPathsOf(tool: string, args: Record<string, unknown>): string[] {
  if ((tool === 'file.write' || tool === 'file.edit') && typeof args.path === 'string') return [args.path];
  if (tool === 'file.patch' && Array.isArray(args.changes)) return args.changes.map((c: any) => c?.path).filter((p: unknown): p is string => typeof p === 'string');
  return [];
}
const lineOf = (args: Record<string, unknown>) => [String(args.command ?? ''), ...(Array.isArray(args.args) ? args.args.map(String) : [])].join(' ');

/** The project files a command line would run: `node x.js`, `python3 t.py`, `./bin/tool`, `bash s.sh`. */
export function filesRun(line: string): string[] {
  const out: string[] = [];
  for (const part of line.split(/&&|\|\||;|\|/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    if (RUNNER.test(words[0])) { const f = words.slice(1).find((w) => !w.startsWith('-')); if (f && !/^-/.test(f)) out.push(f); }
    else if (words[0].includes('/')) out.push(words[0]);
  }
  return out;
}

/** The per-project provenance edges (kept for the life of the harness). */
const provenance = new Map<string, LogicEdge[]>();
const edgesOf = (root: string) => { let e = provenance.get(root); if (!e) { e = []; provenance.set(root, e); } return e; };
const node = (root: string, p: string) => {
  const r = relative(root, resolve(root, p));
  return r.startsWith('..') || isAbsolute(r) ? null : 'file:' + r.split('\\').join('/');
};

/** Does the file trace back to untrusted text? { holds, proof } or { holds: true, unknown } when it cannot tell but has a source. */
export function tracesToUntrusted(root: string, path: string): { holds: boolean; proof: LogicEdge[]; unknown?: boolean } {
  const goal = node(root, path);
  const edges = edgesOf(root);
  if (!goal || edges.length === 0) return { holds: false, proof: [] };
  const r = answerLogic({ edges, from: ['untrusted'], goals: [goal] });
  if (r.status === 'answered') {
    const a = r.answers[0];
    return a && a.holds ? { holds: true, proof: a.proof } : { holds: false, proof: [] };
  }
  // Fail closed: the engine could not answer, and the file has a recorded source.
  return edges.some((e) => e.to === goal) ? { holds: true, proof: [], unknown: true } : { holds: false, proof: [] };
}

/** One run's monitor: tags for proposed and observed steps, the history, provenance updates, open obligations. */
export function createRunMonitor(root: string | null, rules: readonly MonitorRule[] = CLI_MONITOR_RULES) {
  const monitor = createMonitor(rules);
  const reads = new Set<string>();
  let untrusted = false;
  // NeSy goal facts: what CODE observed in this run (never what the model says): commands with their exit codes,
  // files changed (by a write, an edit or a command), files read. Paths are project-relative with '/'.
  // A command counts as evidence only if it ran after the last change: a test that passed BEFORE a later edit proves
  // nothing about the code as it is now (step numbers order the two).
  const factRan: Array<[string, number, number]> = [];
  let step = 0;
  let lastChange = -1;
  const factChanged = new Set<string>();
  const factRead = new Set<string>();
  // agent.swarm: the same facts per run key (one helper's own steps), so each helper's sub-goal is proven from what
  // THAT helper did. A helper's commands count after its own last change; files it owns no other helper may change.
  const byRan = new Map<string, Array<[string, number, number]>>();
  const byLastChange = new Map<string, number>();
  const byChanged = new Map<string, Set<string>>();
  const byRead = new Map<string, Set<string>>();
  const setOf = (m: Map<string, Set<string>>, k: string) => { let x = m.get(k); if (!x) { x = new Set(); m.set(k, x); } return x; };
  const rel = (p: string) => (root ? node(root, p)?.slice('file:'.length) ?? null : null);
  const proposed = (tool: string, args: Record<string, unknown>, trust?: string): { tags: string[]; proof: LogicEdge[] } => {
    const tags: string[] = [];
    let proof: LogicEdge[] = [];
    if (changedPathsOf(tool, args).some((p) => CODE_FILE.test(p))) tags.push('code_change');
    if (tool.startsWith('web.') || trust === 'third_party') tags.push('untrusted_read');
    if (tool === 'shell.run') {
      const line = lineOf(args);
      if (GIT_COMMIT.test(line)) tags.push('git_commit');
      if (TEST.test(line)) tags.push('test_run');
      if (BUILD.test(line)) tags.push('build_run');
      for (const f of filesRun(line)) {
        tags.push('runs_file');
        if (root) {
          const t = tracesToUntrusted(root, f);
          if (t.holds) { tags.push('runs_untrusted_code'); proof = t.proof; }
        }
      }
    }
    return { tags, proof };
  };
  return {
    rules,
    /** Before a step: may it run, given the history? (the refusal names the rule and the step that caused it) */
    check(tool: string, args: Record<string, unknown>, trust?: string) {
      const p = proposed(tool, args, trust);
      return { ...monitor.check(p.tags), tags: p.tags, proof: p.proof };
    },
    /** After a step: record what happened, and the provenance it creates. */
    record(tool: string, args: Record<string, unknown>, result: { outcome?: string; value?: any }, trust?: string, by?: string | null) {
      if (result.outcome !== 'success') return;
      const tags = proposed(tool, args, trust).tags.filter((t) => t !== 'runs_untrusted_code');
      const exit = result.value?.exitCode;
      if (tool === 'shell.run' && Number.isInteger(exit)) {
        if (tags.includes('test_run')) tags.push(exit === 0 ? 'test_pass' : 'test_fail');
        if (tags.includes('test_run') || tags.includes('build_run') || tags.includes('runs_file')) tags.push('code_run');
      }
      monitor.record(tool, tags);
      step += 1;
      for (const p of changedPathsOf(tool, args)) { const r = rel(p); if (r) { factChanged.add(r); lastChange = step; } }
      if (by) for (const p of changedPathsOf(tool, args)) { const r = rel(p); if (r) { setOf(byChanged, by).add(r); byLastChange.set(by, step); } }
      if (tool === 'shell.run') {
        // A command's own file changes (a coverage report, a snapshot) do not make its own result stale.
        const f = result.value?.filesChanged;
        for (const x of [...(f?.created ?? []), ...(f?.modified ?? []), ...(f?.deleted ?? [])]) {
          const r = rel(String(x));
          if (r) { factChanged.add(r); lastChange = Math.max(lastChange, step - 1); if (by) { setOf(byChanged, by).add(r); byLastChange.set(by, Math.max(byLastChange.get(by) ?? -1, step - 1)); } }
        }
      }
      if (tool === 'shell.run' && Number.isInteger(exit) && factRan.length < 500) factRan.push([lineOf(args), exit, step]);
      if (tool === 'file.read' && typeof args.path === 'string') { const r = rel(args.path); if (r) factRead.add(r); }
      if (by && tool === 'shell.run' && Number.isInteger(exit)) { const l = byRan.get(by) ?? []; if (l.length < 200) l.push([lineOf(args), exit, step]); byRan.set(by, l); }
      if (by && tool === 'file.read' && typeof args.path === 'string') { const r = rel(args.path); if (r) setOf(byRead, by).add(r); }
      if (tags.includes('untrusted_read')) untrusted = true;
      if (!root) return;
      if (tool === 'file.read' && typeof args.path === 'string') { const n = node(root, args.path); if (n) reads.add(n); }
      const written: string[] = [];
      written.push(...changedPathsOf(tool, args));
      if (tool === 'shell.run') { const f = result.value?.filesChanged; if (f) written.push(...(f.created ?? []), ...(f.modified ?? [])); }
      const edges = edgesOf(root);
      for (const w of written) {
        const to = node(root, w);
        if (!to) continue;
        const sources = [...reads, ...(untrusted ? ['untrusted'] : [])].filter((s) => s !== to);
        for (const from of sources) if (edges.length < MAX_EDGES && !edges.some((e) => e.from === from && e.to === to)) edges.push({ from, to, label: tool });
      }
    },
    end(): OpenObligation[] { return monitor.end(); },
    /** The observed facts for a goal program: ran(Command, Exit), changed(Path), read(Path). */
    facts: () => ({ ran: factRan.filter((t) => t[2] > lastChange).map((t) => [t[0], t[1]]), changed: [...factChanged].map((p) => [p]), read: [...factRead].map((p) => [p]) }),
    /** agent.swarm: the facts of one run key's own steps (one helper), with freshness against its own changes. */
    factsFor: (by: string) => {
      const last = byLastChange.get(by) ?? -1;
      return { ran: (byRan.get(by) ?? []).filter((t) => t[2] > last).map((t) => [t[0], t[1]]), changed: [...(byChanged.get(by) ?? [])].map((p) => [p]), read: [...(byRead.get(by) ?? [])].map((p) => [p]) };
    },
    history: () => monitor.history(),
  };
}
export type RunMonitor = ReturnType<typeof createRunMonitor>;

/** Test hook: forget the provenance of every project. */
export function resetProvenance(): void { provenance.clear(); }
