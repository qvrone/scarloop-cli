// agent.swarm. The LM and the rules engine split the work between them:
//
//   - the PARENT model writes the symbolic part: its own goal (goal.set), with one named rule per part of the work;
//     for each helper it gives a task in words and the NAMES of the parts it owns (or, rarely, a whole sub-goal).
//     The engine builds each helper's sub-goal from those rules (the part and every rule it uses), so the model
//     writes each condition once, in one program (live 2026-11-12: writing ten programs inside one tool call made
//     the model drop every string and write placeholders);
//   - CODE checks the plan before any helper starts, and refuses it with a reason the model can act on:
//       1. every sub-goal is a well-formed goal for this project (the same engine as goal.set);
//       2. no file is owned by two helpers (a file a sub-goal says will be changed, exist or contain text);
//       3. every change the parent goal still needs is covered by exactly one helper's sub-goal; what is left to the
//          parent is only checking commands (ran), which it runs itself once the helpers are done;
//   - up to MAX_SWARM helpers then run AT THE SAME TIME, each a full agent on the same gateway, rules, sandbox and
//     signed audit chain; a helper's write to a file another helper owns is refused (SWARM_PATH_OWNED);
//   - each helper's sub-goal is PROVEN by the engine from that helper's own observed steps (step-monitor factsFor);
//     a helper whose sub-goal is not proven is sent back like any run;
//   - the parent goal is proven from everything observed in the whole run, with the usual freshness: a test that ran
//     before a later change by any helper is not evidence, so the parent re-runs its checks after the swarm.
//
// Ownership comes from the goals the model wrote, not from a hand-written list: the symbolic plan IS the lock table.
import { relative, resolve } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import { deriveMissing, formatClause, DatalogError, type CheckedProgram, type Literal } from '../../../libs/agent-runtime/src/logic/datalog.js';
import { runKeyOf } from './coding-tools.js';
import { checkGoalProgram, goalOf, projectHost, type GoalFacts, type GoalReport } from './goal-tool.js';
import type { HelperResult } from './delegate-tool.js';

export const MAX_SWARM = 10;
export const SWARM_ANSWER_CHARS = 2_000;

// F3: the counts, which helpers were not proven and why, and the helper rule come first in the swarm's result, so they
// are in the head of the JSON (SWARM_HEAD_CHARS) even when a caller's smaller budget cuts the result into a preview
// (spill.ts: as little as the first 500 characters). The model reads the result inside the agent's own wrapper
// (libs/agent-runtime/src/agent.ts):  {"ok":true,"outcome":"success","value":<result>}  — 39 characters before the
// result (review Minor 9). The head, with the longest numbers (N <= MAX_SWARM, waves <= N):
//   {"ok":true,"outcome":"success","value":{"proven":10,"of":10,"waves":10,"summary":"<S>","instructions":"<I>","next"
//   "next" starts at 39 + (13 + 8 + 11 + 11 + S + 2 + 16 + I + 2) = 39 + 63 + S + I = 102 + S + I  <=  SWARM_HEAD_CHARS (500)
// The longest INSTRUCTION_RULES string (src/project-instructions.mjs, `replay`) is 89 characters, so S may be at most
// 500 - 102 - 89 = 309; SWARM_SUMMARY_CHARS is 305, and the shared instructions are given at the top only when they
// fit SWARM_TOP_INSTRUCTIONS_CHARS (500 - 102 - 305 = 93 >= 89). S and I are measured as JSON text (a quote or
// backslash counts twice).
export const SWARM_HEAD_CHARS = 500;
// The agent's wrapper before the result: {"ok":true,"outcome":"success","value":
export const SWARM_WRAPPER_CHARS = 39;
export const SWARM_SUMMARY_CHARS = 305;
export const SWARM_WHY_CHARS = 80;
export const SWARM_TOP_INSTRUCTIONS_CHARS = SWARM_HEAD_CHARS - SWARM_WRAPPER_CHARS - 63 - SWARM_SUMMARY_CHARS;
// Each of a helper's goal.because lines (at most 3) is cut to this many characters.
export const SWARM_BECAUSE_CHARS = 300;
// Agent.swarm declares its own result budget, so the parent model reads its swarm's whole outcome instead of a cut
// preview (a 10-helper result with real answers is far over the agent's 4,000-character default). A helper's fields
// other than its answer:
//   task <= 2,000 + goal.because 3 x 300 = 900 + error <= 300 + instructions <= 100 (the longest rule is 89)
//   + owns (paths from its goal) ~500 + keys, numbers, wave, dependsOn, endReason ~300 = 4,100, + 300 for JSON escaping
//   = SWARM_HELPER_OVERHEAD_CHARS 4,400
// SWARM_RESULT_BUDGET = 500 + 10 x (2,000 + 4,400) = 64,500. Text written mostly of quotes or backslashes (two JSON
// characters each), or a goal owning hundreds of files, can still go over; the result is then cut as usual and its head
// still carries the counts and the summary.
export const SWARM_HELPER_OVERHEAD_CHARS = 4_400;
export const SWARM_RESULT_BUDGET = SWARM_HEAD_CHARS + MAX_SWARM * (SWARM_ANSWER_CHARS + SWARM_HELPER_OVERHEAD_CHARS);

/** One helper's result as agent.swarm returns it. */
export type SwarmHelperResult = { helper: number; task: string; owns: string[] | undefined; proven: boolean; goal: { status: string; because: string[] } | null; answer: string | null; endReason: string | null; steps: number | unknown[]; wave?: number; dependsOn?: number[]; error?: string; instructions?: string };

// Control characters (C0, DEL, C1): a why is one line of plain text.
const SWARM_CONTROL = /[\x00-\x1f\x7f-\x9f]/g;
/** Length of a string once written as JSON (without the surrounding quotes). */
const jsonLen = (s: string) => JSON.stringify(s).length - 2;

function whyOf(r: Pick<SwarmHelperResult, 'error' | 'goal' | 'endReason'>): string {
  const given = [r.error, r.goal?.because?.[0], r.endReason].find((x): x is string => typeof x === 'string' && x.length > 0);
  const clean = (given ?? '').replace(SWARM_CONTROL, '');
  if (!clean) return 'no reason recorded';
  if (clean.length <= SWARM_WHY_CHARS) return clean;
  let cut = clean.slice(0, SWARM_WHY_CHARS - 1);
  // Never leave half of a surrogate pair (JSON would write it as \udXXX).
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * The swarm in one line, at most SWARM_SUMMARY_CHARS (as JSON text): "<P> of <N> helpers proven", and when some are not,
 * "; not proven: helper <i> (<why>), ..." in helper order, ending "; and <K> more not proven: see helpers" when the
 * rest do not fit.
 */
export function swarmSummary(results: ReadonlyArray<Pick<SwarmHelperResult, 'helper' | 'proven' | 'error' | 'goal' | 'endReason'>>): string {
  const proven = results.filter((r) => r.proven).length;
  const head = `${proven} of ${results.length} helpers proven`;
  const failed = results.filter((r) => !r.proven);
  if (!failed.length) return head;
  const parts = failed.map((r) => `helper ${r.helper} (${whyOf(r)})`);
  const text = (n: number) => `${head}; not proven: ${parts.slice(0, n).join(', ')}`;
  const ending = (k: number) => `; and ${k} more not proven: see helpers`;
  let n = 0;
  while (n < parts.length && jsonLen(text(n + 1)) <= SWARM_SUMMARY_CHARS) n++;
  if (n === parts.length) return text(n);
  while (n > 0 && jsonLen(text(n) + ending(parts.length - n)) > SWARM_SUMMARY_CHARS) n--;
  return n > 0 ? text(n) + ending(parts.length - n) : `${head}; not proven: see helpers`;
}

/**
 * The object agent.swarm returns, built from its helpers' results. Pure, so the key order and the hoisting of the
 * helper rule are tested on the real thing.
 *
 * F3: key order matters. The head of the JSON (SWARM_HEAD_CHARS) is the counts, the waves, the summary and the helper
 * rule, so a cut preview still shows them; the full detail is in `helpers`, last. The helper rule is given at the top
 * only when every helper carries the same one and it fits SWARM_TOP_INSTRUCTIONS_CHARS (as JSON text).
 */
export function swarmResult<R extends SwarmHelperResult>(results: R[], opts: { waves: number; seconds: number; parentKeeps: readonly string[] }) {
  const proven = results.filter((r) => r.proven).length;
  const rule = results[0]?.instructions;
  const shared = typeof rule === 'string' && results.every((r) => r.instructions === rule) && jsonLen(rule) <= SWARM_TOP_INSTRUCTIONS_CHARS;
  return {
    proven, of: results.length, waves: opts.waves, summary: swarmSummary(results),
    ...(shared ? { instructions: rule } : {}),
    next: proven === results.length
      ? 'Every helper\'s goal is proven. Now run your own checks again and finish once your goal is proven.'
      : 'Some helpers\' goals are not proven (see each one\'s goal.because): fix those parts yourself or start a smaller swarm for them.',
    seconds: opts.seconds,
    ...(opts.parentKeeps.length ? { yoursToRun: [...opts.parentKeeps] } : {}),
    helpers: results,
  };
}

/**
 * One helper's result from what its run returned (review Minor 18, m11): pure, so the cuts are tested. At most 3
 * goal.because lines, each cut to SWARM_BECAUSE_CHARS (SWARM_RESULT_BUDGET is computed from this cut), the answer cut
 * to SWARM_ANSWER_CHARS, the number of steps, and the helper rule when the run carried one.
 */
export function swarmHelperResult<B extends { helper: number; task: string; owns: string[] | undefined; wave?: number; dependsOn?: number[] }>(
  base: B,
  r: Pick<HelperResult, 'answer' | 'endReason' | 'steps'> & { goal?: GoalReport | null; instructions?: string },
): B & SwarmHelperResult {
  return { ...base, proven: r.goal?.status === 'proven', goal: r.goal ? { status: r.goal.status, because: r.goal.because.slice(0, 3).map((b) => b.slice(0, SWARM_BECAUSE_CHARS)) } : null,
    answer: r.answer ? r.answer.slice(0, SWARM_ANSWER_CHARS) : null, endReason: r.endReason, steps: r.steps.length,
    // m8: the helper rule reaches the parent.
    ...(typeof r.instructions === 'string' ? { instructions: r.instructions } : {}) };
}

/** Runs one swarm helper with its own run key and assigned goal; set by the harness per run. */
// m8: the helper rule reaches the parent.
export type SwarmRunner = (task: string, opts: { runKey: string; goal: string }) => Promise<HelperResult & { goal?: GoalReport | null; instructions?: string }>;

export interface SwarmSpec { task: string; goal?: string; parts?: string[] }
export type SwarmPlan =
  | { ok: true; owns: string[][]; parentKeeps: string[]; goals: string[]; dependsOn: number[][]; waves: number[][] }
  | { ok: false; code: 'SWARM_NO_PARENT_GOAL' | 'SWARM_BAD_GOAL' | 'SWARM_BAD_PART' | 'SWARM_OVERLAP' | 'SWARM_GAP' | 'SWARM_ALREADY_PROVEN' | 'SWARM_CYCLE'; why: string };

/**
 * A helper's sub-goal built from named parts of the parent goal: the rules for those parts and every rule they use,
 * then `done:- part, part.` A part must be a rule of the parent goal with no arguments (not `done` itself).
 *
 * Dependencies: a rule that uses a part owned by ANOTHER helper (`part_b:- part_a, ...`) depends on it. That part's
 * rules are not copied in (the other helper owns them); the condition is taken out of this helper's goal and this
 * helper starts only after the other helper's goal is proven (the parent's final proof still checks it all).
 */
export function subGoalFromParts(parent: CheckedProgram, parts: readonly string[], others: ReadonlySet<string> = new Set()): { goal: string; dependsOn: string[] } | { error: string } {
  const clauses = parent.program.clauses;
  const named = new Set(clauses.filter((c) => c.head.args.length === 0 && c.head.pred !== 'done').map((c) => c.head.pred));
  const bad = parts.filter((p) => !named.has(p));
  if (bad.length) return { error: `"${bad[0]}" is not a rule of your goal${named.size ? ` (its parts are: ${[...named].slice(0, 20).join(', ')})` : ': write one named rule per part in goal.set first'}` };
  const reach = new Set<string>();
  const dependsOn = new Set<string>();
  const queue = [...parts];
  while (queue.length) {
    const p = queue.pop()!;
    if (reach.has(p)) continue;
    reach.add(p);
    for (const c of clauses) if (c.head.pred === p) for (const l of c.body) {
      if (l.kind !== 'atom') continue;
      if (others.has(l.atom.pred)) {
        if (l.negated) return { error: `"${p}" uses "not ${l.atom.pred}", a part of another helper: a part may only depend on another part being done` };
        dependsOn.add(l.atom.pred);
        continue;
      }
      if (clauses.some((d) => d.head.pred === l.atom.pred)) queue.push(l.atom.pred);
    }
  }
  const own = clauses.filter((c) => reach.has(c.head.pred))
    .map((c) => ({ ...c, body: c.body.filter((l) => !(l.kind === 'atom' && others.has(l.atom.pred))) }));
  return { goal: [...own.map(formatClause), `done :- ${[...new Set(parts)].join(', ')}.`].join('\n'), dependsOn: [...dependsOn] };
}

const CHANGE_PREDS = new Set(['changed', 'file_contains', 'exists']);

const norm = (root: string, p: string) => relative(root, resolve(root, p)).split('\\').join('/');

/** The files a goal says will be changed, exist or contain text (positive literals, constant path): what it owns. */
export function ownedPaths(checked: CheckedProgram, root: string): string[] {
  const out = new Set<string>();
  for (const c of checked.program.clauses) for (const l of c.body) {
    if (l.kind !== 'atom' || l.negated || !CHANGE_PREDS.has(l.atom.pred)) continue;
    const a = l.atom.args[0];
    if (a?.kind === 'const' && typeof a.value === 'string') out.add(norm(root, a.value));
  }
  return [...out].filter((p) => p && !p.startsWith('..'));
}

/** A literal as a key for coverage: predicate and constants; every variable is the same "?". */
function keyOf(l: Literal): string {
  if (l.kind === 'atom') return `${l.negated ? 'not ' : ''}${l.atom.pred}(${l.atom.args.map((t) => (t.kind === 'const' ? JSON.stringify(t.value) : '?')).join(',')})`;
  const side = (t: { kind: string; value?: unknown }) => (t.kind === 'const' ? JSON.stringify(t.value) : '?');
  return `${side(l.left as any)}${l.op}${side(l.right as any)}`;
}
const keysOf = (checked: CheckedProgram) => new Set(checked.program.clauses.flatMap((c) => c.body.map(keyOf)));
const needsChange = (group: readonly Literal[]) => group.some((l) => l.kind === 'atom' && !l.negated && CHANGE_PREDS.has(l.atom.pred));

/**
 * Check a swarm plan before anything runs. Pure: the parent's checked goal, what was observed so far, the project, and
 * the helpers' tasks with their sub-goals.
 */
export function planSwarm(parent: CheckedProgram | null, facts: GoalFacts, root: string, specs: readonly SwarmSpec[]): SwarmPlan {
  if (!parent) return { ok: false, code: 'SWARM_NO_PARENT_GOAL', why: 'set your own goal with goal.set first: each helper\'s goal must cover part of it' };
  const checked: CheckedProgram[] = [];
  const goals: string[] = [];
  // Which helper owns which part: a part given to two helpers is refused.
  const partOwner = new Map<string, number>();
  for (const [i, s] of specs.entries()) for (const p of new Set(s.parts ?? [])) {
    const j = partOwner.get(p);
    if (j !== undefined && j !== i) return { ok: false, code: 'SWARM_BAD_PART', why: `"${p}" is given to helpers ${j + 1} and ${i + 1}: give each part to one helper` };
    partOwner.set(p, i);
  }
  const dependsOn: number[][] = [];
  for (const [i, s] of specs.entries()) {
    let goal = s.goal;
    dependsOn.push([]);
    if (s.parts?.length) {
      if (goal) return { ok: false, code: 'SWARM_BAD_PART', why: `helper ${i + 1}: give parts or a goal, not both` };
      const others = new Set([...partOwner].filter(([, j]) => j !== i).map(([p]) => p));
      const g = subGoalFromParts(parent, s.parts, others);
      if ('error' in g) return { ok: false, code: 'SWARM_BAD_PART', why: `helper ${i + 1}: ${g.error}` };
      goal = g.goal;
      dependsOn[i] = [...new Set(g.dependsOn.map((p) => partOwner.get(p)!))].sort((a, b) => a - b);
    }
    if (!goal) return { ok: false, code: 'SWARM_BAD_PART', why: `helper ${i + 1} has no parts: name the rules of your goal it owns, for example "parts": ["part_1"]` };
    goals.push(goal);
    try { checked.push(checkGoalProgram(goal, root)); } catch (e) {
      if (e instanceof DatalogError) return { ok: false, code: 'SWARM_BAD_GOAL', why: `helper ${i + 1}'s goal is refused: ${e.message}` };
      throw e;
    }
  }
  const owns = checked.map((c) => ownedPaths(c, root));
  const owner = new Map<string, number>();
  for (const [i, ps] of owns.entries()) for (const p of ps) {
    const j = owner.get(p);
    if (j !== undefined) return { ok: false, code: 'SWARM_OVERLAP', why: `helpers ${j + 1} and ${i + 1} both own "${p}": give each file to one helper` };
    owner.set(p, i);
  }
  const d = deriveMissing(parent, { observed: facts, host: projectHost(root) }, 'done');
  if (d.status === 'proven') return { ok: false, code: 'SWARM_ALREADY_PROVEN', why: 'your goal is already proven: there is nothing to hand out' };
  const keys = checked.map(keysOf);
  const parentKeeps: string[] = [];
  for (const group of d.missing) {
    const gk = group.map(keyOf);
    const by = keys.findIndex((k) => gk.every((x) => k.has(x)));
    if (by >= 0) continue;
    // A group with no change in it (a checking command) stays with the parent, which runs it after the helpers.
    if (!needsChange(group)) { parentKeeps.push(gk.join(', ')); continue; }
    return { ok: false, code: 'SWARM_GAP', why: `no helper's goal covers this part of your goal: ${gk.join(', ')}. Copy those conditions into one helper's goal` };
  }
  // Waves: helpers whose dependencies are all in earlier waves; a dependency cycle is refused.
  const waves: number[][] = [];
  const placed = new Set<number>();
  while (placed.size < specs.length) {
    const wave = specs.map((_, i) => i).filter((i) => !placed.has(i) && dependsOn[i]!.every((j) => placed.has(j)));
    if (!wave.length) {
      const left = specs.map((_, i) => i).filter((i) => !placed.has(i));
      return { ok: false, code: 'SWARM_CYCLE', why: `helpers ${left.map((i) => i + 1).join(', ')} depend on each other in a circle (through their parts): one of them must not need another's part` };
    }
    for (const i of wave) placed.add(i);
    waves.push(wave);
  }
  return { ok: true, owns, parentKeeps, goals, dependsOn, waves };
}

// The files each helper of the swarm in progress owns: path -> helper run key. One swarm at a time (runs are serialized).
const owners = new Map<string, string>();
let ownersRoot: string | null = null;

/** Before a write: the run key of ANOTHER helper that owns this path in the swarm in progress, or null. */
export function swarmOwnerOf(path: string, root: string, runKey: string | null): string | null {
  if (!owners.size || ownersRoot !== root) return null;
  const o = owners.get(norm(root, path));
  return o && o !== runKey ? o : null;
}

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };

export function swarmTool(getRunner: () => SwarmRunner | null, root: () => string | null, facts: () => GoalFacts): ToolDefinition<any> {
  return {
    name: 'agent.swarm',
    description: `Split the task between up to ${MAX_SWARM} helper agents that work AT THE SAME TIME. First set your own goal with goal.set, `
      + 'with one named rule per part of the work, for example  part_1 :- file_contains("src/a.js", "export"), ran(C, 0), contains(C, "test/a.test.js").  '
      + 'and  done :- part_1, part_2.  Then for each helper give a task in words and "parts": the names of the rules it owns (["part_1"]). '
      + 'The engine builds each helper\'s goal from those rules. Code checks the plan first: each change your goal still needs must be in exactly '
      + 'one helper\'s parts, and no file may be in two helpers\' parts. Each helper\'s goal is proven by the rules engine from its own steps. '
      + 'If a part needs another part done first (it imports it, it builds on it), say so in its rule:  part_2 :- part_1, file_contains(...).  '
      + 'The engine then runs part_1\'s helper first and part_2\'s helper once part_1 is proven; parts that do not depend on each other run at the same time. '
      + 'After the swarm, run your own checks again (a test that ran before a helper\'s change is not evidence) and finish.',
    argsSchema: z.object({
      helpers: z.array(z.object({
        task: z.string().min(5).max(2000),
        parts: z.array(z.string().min(1).max(80)).min(1).max(20).optional(),
        goal: z.string().min(1).max(4000).optional(),
      }).strict()).min(2).max(MAX_SWARM),
      ...SCOPED,
    }).strict() as unknown as ToolDefinition['argsSchema'],
    // The swarm itself changes nothing; every helper step is its own governed, audited call.
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 280_000,
    resultBudgetChars: SWARM_RESULT_BUDGET,
    handler: async ({ args: a, context, signal }: { args: { helpers: SwarmSpec[] }; context?: unknown; signal?: AbortSignal }) => {
      const run = getRunner();
      const dir = root();
      const parentKey = runKeyOf(context);
      if (!run || !dir || !parentKey) throw new Error('SWARM_UNAVAILABLE: a swarm can only be started from a top-level coding run');
      const plan = planSwarm(goalOf(parentKey)?.checked ?? null, facts(), dir, a.helpers);
      if (!plan.ok) throw new Error(`${plan.code}: ${plan.why}`);
      if (owners.size) throw new Error('SWARM_BUSY: a swarm is already running');
      const keys = a.helpers.map((_, i) => `${parentKey}-swarm-${i + 1}`);
      ownersRoot = dir;
      plan.owns.forEach((ps, i) => { for (const p of ps) owners.set(p, keys[i]!); });
      const started = Date.now();
      try {
        type Result = SwarmHelperResult;
        const results: Result[] = new Array(a.helpers.length);
        const one = async (h: SwarmSpec, i: number, w: number): Promise<Result> => {
          const deps = plan.dependsOn[i]!;
          const base = { helper: i + 1, task: h.task, owns: plan.owns[i], wave: w + 1, ...(deps.length ? { dependsOn: deps.map((j) => j + 1) } : {}) };
          if (signal?.aborted) return { ...base, proven: false, goal: null, answer: null, endReason: 'not_started', steps: [] };
          // A helper whose dependency was not proven does not start: its part would be built on something unproven.
          const unproven = deps.filter((j) => !results[j]?.proven);
          if (unproven.length) return { ...base, proven: false, goal: null, answer: null, endReason: 'not_started', steps: 0, error: `not started: it depends on helper ${unproven.map((j) => j + 1).join(', ')}, whose goal was not proven` };
          try {
            const r = await run(h.task, { runKey: keys[i]!, goal: plan.goals[i]! });
            return swarmHelperResult(base, r);
          } catch (e) {
            return { ...base, proven: false, goal: null, answer: null, endReason: 'error', steps: 0, error: String((e as Error).message ?? e).slice(0, 300) };
          }
        };
        // Wave by wave: everything in one wave at the same time; the next wave once this one has finished.
        for (const [w, wave] of plan.waves.entries()) {
          const done = await Promise.all(wave.map((i) => one(a.helpers[i]!, i, w)));
          wave.forEach((i, k) => { results[i] = done[k]!; });
        }
        return swarmResult(results, { waves: plan.waves.length, seconds: Math.round((Date.now() - started) / 1000), parentKeeps: plan.parentKeeps });
      } finally {
        owners.clear();
        ownersRoot = null;
      }
    },
  };
}
