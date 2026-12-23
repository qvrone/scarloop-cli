// NeSy for the scarloop CLI. The model WRITES the symbolic reasoning for the task: what "done" means, as a small Datalog
// program (goal.set). The engine (libs/agent-runtime/src/logic/datalog.ts) refuses a program that is not well formed,
// reads it back in plain words from templates (no model), and at the end of the run PROVES `done` from what code
// observed: the commands that ran and their exit codes, the files changed and read (step-monitor.ts facts), and the
// files as they are now. A run whose goal is not proven is sent back with the exact condition that failed, and the
// person sees the verdict.
//
// The model cannot state its own evidence: ran/changed/read are observed relations and a program that defines them is
// refused. It may define any predicate of its own.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import {
  checkProgram, deriveMissing, literalWords, parseProgram, proveGoal, readBack, wouldBreakGoal, DatalogError,
  type BuiltinHost, type CheckedProgram, type GoalVerdict, type Literal, type ObservedClasses, type Trust, type Tuple,
} from '../../../libs/agent-runtime/src/logic/datalog.js';
import { runKeyOf } from './coding-tools.js';
import { withKeptRules, type RuleEntry } from './rule-library.js';
import { lintGoal } from '../../../libs/agent-runtime/src/logic/goal-lint.js';
import { GOAL_CLAUSES_NOTE, goalClausesArg, goalProgramFromArgs, GoalJsonError } from '../../../libs/agent-runtime/src/logic/goal-json.js';

export const GOAL_OBSERVED = Object.freeze({ ran: 2, changed: 1, read: 1 });
export const GOAL_SEND_BACK_MAX = 2;
/** The three relations the harness records itself are what it SAW (datalog.ts SourceClass). */
export const GOAL_CLASSES: ObservedClasses = Object.freeze({ ran: 'seen', changed: 'seen', read: 'seen' });
/** A proven goal with no positive seen evidence is sent back this many times at most. */
export const GOAL_SEEN_SEND_BACK_MAX = 1;
export const GOAL_OWN_ONLY_NOTE = 'your goal is proven only by things you wrote yourself, not by anything the harness saw';
const MAX_FILE_BYTES = 2_000_000;

export interface RunGoal { program: string; checked: CheckedProgram; readBack: string; revisions: number; usedKept: string[] }
export type GoalFacts = { ran: Tuple[]; changed: Tuple[]; read: Tuple[] };
export interface GoalReport {
  program: string; readBack: string; revisions: number; usedKept: string[]; status: GoalVerdict['status']; because: string[];
  /** When not proven: the why-not trace (datalog.ts whyNot) down to the missing observed fact, in plain words. */
  whyNot?: string[];
  /** The trust of the checked proof (weakest leaf), or 'unchecked' when the proof was too large to check. */
  trust?: Trust | 'unchecked';
  /** proven, but no leaf of the proof is positive evidence the harness saw. */
  ownOnly?: boolean;
  trustNote?: string;
}
export const WHY_NOT_LINES = 24;

const goals = new Map<string, RunGoal>();
/** The person's own task per run (never the quoted project files): the goal lint checks the goal against it. */
const requests = new Map<string, string>();
export function setGoalRequest(runKey: string, request: string): void { requests.set(runKey, request); if (requests.size > 50) requests.delete(requests.keys().next().value!); }
export function goalOf(runKey: string): RunGoal | null { return goals.get(runKey) ?? null; }
export function endGoal(runKey: string): void { goals.delete(runKey); requests.delete(runKey); }

/**
 * agent.swarm: a helper's goal is ASSIGNED by the parent's plan (swarm-tool.ts), checked by the same engine, and set
 * before the helper's first step. Throws a DatalogError when the program is refused.
 */
export function presetGoal(runKey: string, program: string, root: string): RunGoal {
  const checked = checkGoalProgram(program, root);
  const g: RunGoal = { program, checked, readBack: readBack(checked, 'done'), revisions: 0, usedKept: [] };
  goals.set(runKey, g);
  if (goals.size > 50) goals.delete(goals.keys().next().value!);
  return g;
}

/** A swarm helper's first-turn note: its assigned goal in plain words. */
export function assignedGoalNote(g: RunGoal): string {
  return '<goal>You are one helper of a swarm. Your goal was set by the agent that split the task; the rules engine must prove it '
    + 'from YOUR steps before you may finish. Change only the files your task names (a file another helper owns is refused). Your goal:\n'
    + g.readBack.slice(0, 2_000) + '</goal>';
}

/** File checks over the project folder only: a path outside it (or a link out of it) is simply false. */
export function projectHost(root: string): BuiltinHost {
  const real = (() => { try { return realpathSync(root); } catch { return root; } })();
  const inside = (p: string) => {
    const abs = resolve(root, p);
    if (!existsSync(abs)) return null;
    let r: string;
    try { r = realpathSync(abs); } catch { return null; }
    const rel = relative(real, r);
    return rel.startsWith('..') || isAbsolute(rel) ? null : r;
  };
  return {
    exists: (p) => inside(p) !== null,
    fileContains: (p, text) => {
      const f = inside(p);
      if (!f) return false;
      try { return statSync(f).isFile() && statSync(f).size <= MAX_FILE_BYTES && readFileSync(f, 'utf8').includes(text); } catch { return false; }
    },
  };
}

/** Parse and check a program for this project; throws a DatalogError the model can read and fix. */
export function checkGoalProgram(program: string, root: string): CheckedProgram {
  const checked = checkProgram(parseProgram(program), GOAL_OBSERVED, projectHost(root), { done: 0 });
  // A goal that depends on nothing the harness observes (`done.`) would always be "proven": refused.
  const grounded = new Set<string>();
  const evidence = (pred: string) => pred in GOAL_OBSERVED || pred === 'exists' || pred === 'file_contains' || grounded.has(pred);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of checked.program.clauses) {
      if (!grounded.has(c.head.pred) && c.body.some((l) => l.kind === 'atom' && evidence(l.atom.pred))) { grounded.add(c.head.pred); grew = true; }
    }
  }
  const doneRules = checked.program.clauses.filter((c) => c.head.pred === 'done');
  if (!doneRules.every((c) => c.body.some((l) => l.kind === 'atom' && evidence(l.atom.pred)))) {
    throw new DatalogError('every `done` rule must check something the harness observes (ran, changed, read, exists or file_contains), directly or through your own predicates');
  }
  return checked;
}

/** The plain-words read-back of a program (templates only), or null when the program is refused. For the live view. */
export function goalReadBack(program: string, root: string, kept: readonly RuleEntry[] = []): string | null {
  try {
    const m = withKeptRules(program, kept);
    return readBack(checkGoalProgram(m.program, root), 'done', Object.fromEntries(m.used.map((n) => [n, 'kept rule'])));
  } catch { return null; }
}

/** The goal judged against what code observed, as a report for the person (null when no goal was set). */
export function judgeGoal(runKey: string, facts: GoalFacts, root: string): GoalReport | null {
  const g = goals.get(runKey);
  if (!g) return null;
  const v = proveGoal(g.checked, { observed: facts, host: projectHost(root) }, 'done', { whyNot: true, trust: { classes: GOAL_CLASSES } });
  const ownOnly = v.status === 'proven' && typeof v.trust === 'object' && v.trust !== null && v.trust.positiveSeen === false;
  return {
    program: g.program, readBack: g.readBack, revisions: g.revisions, usedKept: g.usedKept, status: v.status, because: v.because,
    ...(v.whyNotWords?.length ? { whyNot: v.whyNotWords.slice(0, WHY_NOT_LINES) } : {}),
    ...(v.trust !== undefined ? { trust: v.trust } : {}),
    ...(ownOnly ? { ownOnly: true, trustNote: GOAL_OWN_ONLY_NOTE } : {}),
    ...(v.trust === 'unchecked' ? { trustNote: 'trust not checked (proof too large)' } : {}),
  };
}

/** The send-back note when the goal is proven only by the model's own facts and rules. */
export function goalOwnProofNote(report: GoalReport): string {
  void report;
  return 'Not done yet: ' + GOAL_OWN_ONLY_NOTE + '. Add at least one condition on what the harness saw: a command\'s exit code '
    + '(ran), a changed or read file, or a file check (exists, file_contains) that is not negated. A "not" condition alone does '
    + 'not count. Revise the goal with goal.set, do the work it names, then answer.';
}

export const GOAL_SYNTAX = 'Datalog: facts `name("a").`, rules `head :- a, b.`, `not p(X)` for negation, comparisons '
  + '(= != < <= > >=), Variables start with a capital, `_` = any value, % starts a comment. Observed by the harness (you '
  + 'cannot state them): ran(Command, Exit) for each shell.run since your last file change, changed(Path), read(Path). Built in: '
  + 'exists(Path), file_contains(Path, Text), prefix(S, P), suffix(S, P), contains(S, Sub). Paths are relative to the '
  + 'project. Define `done` (no arguments); you may define helper predicates of your own. Put each reusable condition (for '
  + 'example "the tests pass") in its own named rule: a rule that is part of proven goals in two runs is kept for this project.';

export function goalTool(root: () => string | null, keptRules: () => readonly RuleEntry[] = () => []): ToolDefinition<any> {
  return {
    name: 'goal.set',
    description: 'Write what DONE means for this task as a small Datalog program, before you change anything. The harness '
      + 'checks it, reads it back to the person in plain words, and at the end PROVES `done` from what it observed; you '
      + 'cannot finish until it is proven (or you report why not). Call again to revise it when you learn more. '
      + GOAL_SYNTAX + ' Example: tests_pass :- ran(C, 0), contains(C, "npm test"). '
      + 'done :- tests_pass, file_contains("src/date.ts", "parseDate"), not changed("package.json"). ' + GOAL_CLAUSES_NOTE,
    argsSchema: z.object({ program: z.string().min(1).max(8_000).optional(), clauses: goalClausesArg.optional() }),
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 5_000,
    handler: async ({ args: a, context }: { args: { program?: string; clauses?: unknown }; context?: unknown }) => {
      const run = runKeyOf(context);
      if (!run) throw new Error('goal.set works inside an agent run only');
      const dir = root();
      if (!dir) throw new Error('goal.set needs a project folder');
      // Kept rules (rule-library.ts) the program uses by name are added; the program's own definitions win.
      let text: string;
      try { text = goalProgramFromArgs(a); } catch (e) {
        if (e instanceof GoalJsonError) throw new Error(`goal clauses refused: ${e.message}. Fix them and call goal.set again.`);
        throw e;
      }
      const merged = withKeptRules(text, keptRules());
      let checked: CheckedProgram;
      try {
        checked = checkGoalProgram(merged.program, dir);
      } catch (e) {
        if (e instanceof DatalogError) throw new Error(`goal program refused: ${e.message}. Fix it and call goal.set again.`);
        throw e;
      }
      const before = goals.get(run);
      const tags = Object.fromEntries(merged.used.map((n) => [n, 'kept rule']));
      const g: RunGoal = { program: merged.program, checked, readBack: readBack(checked, 'done', tags), revisions: (before?.revisions ?? -1) + 1, usedKept: merged.used };
      goals.set(run, g);
      if (goals.size > 50) goals.delete(goals.keys().next().value!);
      // Advice only: a value the person wrote (a quoted name, an id, an amount) that no condition checks.
      const request = requests.get(run);
      const gaps = request ? lintGoal(checked, { request }) : [];
      return {
        accepted: true, revision: g.revisions, readBack: g.readBack, ...(merged.used.length ? { keptRulesUsed: merged.used } : {}),
        ...(gaps.length ? { possibleGaps: gaps.slice(0, 8), gapsNote: 'Code found these possible gaps between the goal and the task. Revise the goal with goal.set if a gap is real; keep it if each point is intended.' } : {}),
      };
    },
  };
}

export const GOAL_FIRST_TURN_NOTE = '<goal>For a task that changes files or runs commands, your first step is goal.set: write what done '
  + 'means as a Datalog program (see the goal.set tool). A greeting or a plain question needs no goal.</goal>';

/** The send-back note when the goal is not proven, naming exactly what failed. */
export function goalNotProvenNote(report: GoalReport): string {
  return 'Not done yet: your goal is not proven by what the harness observed.\n'
    + report.because.map((b) => '- ' + b).join('\n')
    + (report.whyNot?.length ? '\nWhy (what held, then the first thing that did not):\n' + report.whyNot.map((l) => '  ' + l).join('\n') : '')
    + '\nDo the missing work and check it (for example run the tests with shell.run), then answer. If the goal itself was '
    + 'wrong, revise it with goal.set and say why in the answer. If it truly cannot be done, say so plainly.';
}

/** The kept rules a goal may use, as lines for the model's first-turn note. */
export function keptRulesNote(kept: readonly RuleEntry[]): string | null {
  if (!kept.length) return null;
  return '<kept_rules>Rules kept from earlier PROVEN goals in this project. Use them by name in goal.set (you need not define them; '
    + 'your own definition of the same name wins):\n' + kept.slice(0, 20).map((k) => `- ${k.name}${k.arity ? '/' + k.arity : ''}: ${k.readBack.split('\n')[0]}`).join('\n') + '</kept_rules>';
}

// ─── steps derived by the engine (NeSy: the engine works out what is left; the model writes the content) ─────

export interface DerivedStep { order: number; tool: string; text: string }
export interface DerivedSteps { status: 'proven' | 'open' | 'stuck' | 'unknown'; option: number; steps: DerivedStep[]; mustStayFalse: string[]; why?: string }

const lit = (l: Literal) => (l.kind === 'atom' ? l : null);
const constOf = (t: { kind: string; value?: unknown }) => (t.kind === 'const' ? String(t.value) : null);

/** One missing group of conditions as one step for a tool. Reads first, then changes, then the checking commands. */
export function stepFor(group: readonly Literal[]): DerivedStep {
  const atoms = group.map(lit).filter((a): a is Extract<Literal, { kind: 'atom' }> => a !== null && !a.negated);
  const ran = atoms.find((a) => a.atom.pred === 'ran');
  if (ran) {
    const v = ran.atom.args[0]!;
    const exitC = constOf(ran.atom.args[1] as any);
    const about = (pred: string) => atoms.filter((a) => a.atom.pred === pred && a.atom.args[0]!.kind === 'var' && v.kind === 'var' && (a.atom.args[0] as any).name === (v as any).name).map((a) => constOf(a.atom.args[1] as any)).filter(Boolean);
    const exact = v.kind === 'const' ? String(v.value)
      : group.filter((l) => l.kind === 'cmp' && l.op === '=').map((l: any) => (l.left.kind === 'var' && l.left.name === (v as any).name ? constOf(l.right) : l.right.kind === 'var' && l.right.name === (v as any).name ? constOf(l.left) : null)).find(Boolean) ?? null;
    const parts = [...about('contains').map((x) => `containing "${x}"`), ...about('prefix').map((x) => `starting with "${x}"`), ...about('suffix').map((x) => `ending with "${x}"`)];
    const what = exact ? `"${exact}"` : parts.length ? `a command ${parts.join(' and ')}` : 'a command';
    return { order: 3, tool: 'shell.run', text: `run ${what}${exitC !== null ? `; it must exit ${exitC}` : ''} (after your last change)` };
  }
  const one = atoms.length === 1 && group.length === 1 ? atoms[0]!.atom : null;
  const c = one ? one.args.map((t) => constOf(t as any)) : [];
  if (one && one.pred === 'read' && c[0]) return { order: 1, tool: 'file.read', text: `read file "${c[0]}"` };
  if (one && one.pred === 'file_contains' && c[0] && c[1]) return { order: 2, tool: 'file.write / file.edit', text: `make file "${c[0]}" contain "${c[1]}"` };
  if (one && one.pred === 'changed' && c[0]) return { order: 2, tool: 'file.write / file.edit', text: `change file "${c[0]}"` };
  if (one && one.pred === 'exists' && c[0]) return { order: 2, tool: 'file.write', text: `create file "${c[0]}"` };
  return { order: 2, tool: 'any', text: `make this true: ${group.map((l) => literalWords(l)).join(' and ')}` };
}

/** The steps still needed for this run's goal, from what was observed so far (null when no goal is set). */
export function deriveRunSteps(runKey: string, facts: GoalFacts, root: string): DerivedSteps | null {
  const g = goals.get(runKey);
  if (!g) return null;
  const d = deriveMissing(g.checked, { observed: facts, host: projectHost(root) }, 'done');
  const steps = d.missing.map(stepFor).map((s, i) => ({ ...s, i })).sort((a, b) => a.order - b.order || a.i - b.i).map(({ i: _i, ...s }) => s);
  return { status: d.status, option: d.option, steps, mustStayFalse: d.mustStayFalse.map((l) => literalWords(l)), ...(d.why ? { why: d.why } : {}) };
}

/** The steps for a program before anything ran (the live view, right after goal.set). */
export function initialSteps(program: string, root: string, kept: readonly RuleEntry[] = []): DerivedSteps | null {
  try {
    const checked = checkGoalProgram(withKeptRules(program, kept).program, root);
    const d = deriveMissing(checked, { observed: { ran: [], changed: [], read: [] }, host: projectHost(root) }, 'done');
    return { status: d.status, option: d.option, steps: d.missing.map(stepFor).sort((a, b) => a.order - b.order), mustStayFalse: d.mustStayFalse.map((l) => literalWords(l)) };
  } catch { return null; }
}

/** The derived steps as the model's per-turn note. */
export function derivedStepsNote(d: DerivedSteps | null): string | null {
  if (!d) return null;
  if (d.status === 'proven') return '<derived_steps>The rules engine finds your goal PROVEN by what it observed. Do not re-check: give the final answer.</derived_steps>';
  if (d.status === 'stuck') return `<derived_steps>The rules engine finds your goal can no longer be met (${d.why}). Revise it with goal.set if it was wrong, or say plainly why it cannot be done.</derived_steps>`;
  if (d.status !== 'open') return null;
  return '<derived_steps>Steps the rules engine derived from your goal and what it has observed so far (it re-derives after every step; '
    + 'you write the content):\n' + d.steps.map((s, i) => `${i + 1}. ${s.text} [${s.tool}]`).join('\n')
    + (d.mustStayFalse.length ? '\nMust stay false (a step that breaks one is refused): ' + d.mustStayFalse.join('; ') : '') + '</derived_steps>';
}

/** Before a file write or edit: would changing `path` make this run's goal impossible? The reason, or null. */
export function goalBlocksChange(runKey: string, facts: GoalFacts, root: string, path: string): string | null {
  return goalBlocksChanges(runKey, facts, root, [path]);
}

/**
 * Before a command whose rehearsal on a copy changed `paths`: would those changes, together, make this run's goal
 * impossible? The reason (naming the first file that alone breaks it, when one does), or null.
 */
export function goalBlocksChanges(runKey: string, facts: GoalFacts, root: string, paths: readonly string[]): string | null {
  const g = goals.get(runKey);
  if (!g) return null;
  const rels = [...new Set(paths.map((p) => relative(root, resolve(root, p)).split('\\').join('/')).filter((r) => r && !r.startsWith('..')))];
  if (!rels.length) return null;
  const ctx = { observed: facts, host: projectHost(root) };
  const all = wouldBreakGoal(g.checked, ctx, { changed: rels.map((r) => [r]) }, 'done');
  if (!all.breaks) return null;
  const one = rels.find((r) => wouldBreakGoal(g.checked, ctx, { changed: [[r]] }, 'done').breaks);
  return one ? `changing "${one}" would make your goal impossible (${all.why})`
    : `changing ${rels.slice(0, 5).map((r) => `"${r}"`).join(', ')} together would make your goal impossible (${all.why})`;
}

/**
 * Can any change make this run's goal impossible? Only through negation: without a `not`, more observed facts can
 * never take a proof away (Datalog without negation is monotone), so no command needs rehearsing for the goal.
 */
export function goalCanBeBrokenByChange(runKey: string): boolean {
  const g = goals.get(runKey);
  return Boolean(g && g.checked.program.clauses.some((c) => c.body.some((l) => l.kind === 'atom' && l.negated)));
}
