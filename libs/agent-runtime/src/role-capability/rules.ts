import { checkProgram, evaluate, parseProgram, proofTree, type CheckedProgram, type EvalContext, type Evaluation, type ProofNode, type Tuple } from '../logic/datalog.js';
import type { RoleData, RoleFact, Src } from './facts.js';

/**
 * The rules: E4 with R1 and R2. Two program texts (16 skill clauses, 3 tech clauses), one skill evaluation and one
 * tech evaluation per task. Facts are never cut: a task's skill evaluation gets every `has_skill` row of every needed
 * skill, the `role_level` rows of the role levels that hold at least one needed skill (R1), the 4 `level_rank` rows
 * and the task's own rows. Its tech evaluation gets every `uses_tech` row of every touched tech (R2).
 */

export const SKILL_PROGRAM = `
holds(RL, S, L) :- has_skill(RL, S, L2), level_rank(L2, A), level_rank(L, B), A >= B.
has_level(T, S) :- task_level(T, S, _).
need(T, S, L) :- task_level(T, S, L).
need(T, S, L) :- task_needs(T, S), not has_level(T, S), level_rank(L, 1).
level_not_stated(T, S) :- task_needs(T, S), not has_level(T, S).
meets(RL, T, S) :- need(T, S, L), holds(RL, S, L).
lacks(RL, T, S) :- need(T, S, _), role_level(_, RL), not meets(RL, T, S).
short(RL, T) :- lacks(RL, T, _).
needy(T) :- need(T, _, _).
can_do(RL, T) :- needy(T), role_level(_, RL), not short(RL, T).
one_role(T) :- can_do(_, T).
split(T) :- needy(T), not one_role(T).
covers(R0, T, S) :- meets(RL, T, S), role_level(R0, RL).
held(T, S) :- meets(_, T, S).
skill_gap(T, S, L) :- need(T, S, L), not held(T, S).
role_can(R0, T) :- can_do(RL, T), role_level(R0, RL).
`;

export const TECH_PROGRAM = `
tech_used(N) :- uses_tech(_, N).
tech_gap(T, N) :- task_touches(T, N), not tech_used(N).
tech_user(C, T, N) :- task_touches(T, N), uses_tech(C, N).
`;

export const SKILL_SCHEMA = Object.freeze({ has_skill: 3, level_rank: 2, role_level: 2, task_needs: 2, task_level: 3 });
export const TECH_SCHEMA = Object.freeze({ uses_tech: 2, task_touches: 2 });

/** The cap, in engine steps (2x the measured worst case, 57,875 steps for the 4 most-held skills, no level). */
export const ROLE_EVAL_STEPS_MAX = 120_000;
/** At most 4 needs per unit; a fifth is refused and printed. */
export const MAX_NEEDS_PER_UNIT = 4;

let skillChecked: CheckedProgram | null = null;
let techChecked: CheckedProgram | null = null;
export const skillProgram = (): CheckedProgram => (skillChecked ??= checkProgram(parseProgram(SKILL_PROGRAM), SKILL_SCHEMA, {}));
export const techProgram = (): CheckedProgram => (techChecked ??= checkProgram(parseProgram(TECH_PROGRAM), TECH_SCHEMA, {}));

/** The kept rows a task brings (B2 fills them from the reader; B1 tests give them directly). */
export interface TaskRows {
  task: string;
  needs: string[];
  levels: Array<{ skill: string; level: string }>;
  touches: string[];
}

export type EvalOutcome =
  | { status: 'ok'; ev: Evaluation; ctx: EvalContext; steps: number; facts: number }
  | { status: 'unknown'; reason: 'unknown: too large' | 'unknown: engine limit'; steps: number; facts: number };

export interface TaskEval {
  task: string;
  /** Needs over the cap of 4, refused before any evaluation (R1). */
  refusedNeeds: string[];
  /** Levels whose need was not kept (R3: no `task_level` without its `task_needs`). */
  refusedLevels: Array<{ skill: string; level: string }>;
  keptNeeds: string[];
  skill: EvalOutcome | null;
  tech: EvalOutcome | null;
}

const tuples = (rows: RoleFact[]): Tuple[] => rows.map((r) => r.args);

/** The skill observations of one task (R1 holders-only; `allRoleLevels` is for the holders-slice test only). */
export function skillObserved(d: RoleData, t: TaskRows, needs: string[], levels: TaskRows['levels'], opts: { allRoleLevels?: boolean } = {}): Record<string, Tuple[]> {
  const want = new Set(needs);
  const hs = (d.byRel.get('has_skill') ?? []).filter((f) => want.has(String(f.args[1])));
  const holders = new Set(hs.map((f) => String(f.args[0])));
  const rl = (d.byRel.get('role_level') ?? []).filter((f) => opts.allRoleLevels || holders.has(String(f.args[1])));
  return {
    has_skill: tuples(hs),
    level_rank: tuples(d.byRel.get('level_rank') ?? []),
    role_level: tuples(rl),
    task_needs: needs.map((s) => [t.task, s]),
    task_level: levels.map((l) => [t.task, l.skill, l.level]),
  };
}

export function techObserved(d: RoleData, t: TaskRows): Record<string, Tuple[]> {
  const want = new Set(t.touches);
  return {
    uses_tech: tuples((d.byRel.get('uses_tech') ?? []).filter((f) => want.has(String(f.args[1])))),
    task_touches: t.touches.map((n) => [t.task, n]),
  };
}

/** Run once; if incomplete, once more; still incomplete is `unknown: engine limit`. Over the step cap is `unknown: too large`. Nothing is read from an unknown. */
export function runCapped(checked: CheckedProgram, observed: Record<string, Tuple[]>, cap = ROLE_EVAL_STEPS_MAX, evalFn: (c: CheckedProgram, x: EvalContext) => Evaluation = evaluate): EvalOutcome {
  const ctx: EvalContext = { observed, host: {} };
  const facts = Object.values(observed).reduce((n, v) => n + v.length, 0);
  let ev = evalFn(checked, ctx);
  if (!ev.complete) ev = evalFn(checked, ctx);
  if (!ev.complete) return { status: 'unknown', reason: 'unknown: engine limit', steps: ev.steps, facts };
  if (ev.steps > cap) return { status: 'unknown', reason: 'unknown: too large', steps: ev.steps, facts };
  return { status: 'ok', ev, ctx, steps: ev.steps, facts };
}

/** One task: the V1 caps, then one skill evaluation and one tech evaluation. */
export function evaluateTask(d: RoleData, t: TaskRows, opts: { cap?: number; allRoleLevels?: boolean } = {}): TaskEval {
  const uniq = [...new Set(t.needs)];
  const keptNeeds = uniq.slice(0, MAX_NEEDS_PER_UNIT);
  const refusedNeeds = uniq.slice(MAX_NEEDS_PER_UNIT);
  const kept = new Set(keptNeeds);
  const levels = t.levels.filter((l) => kept.has(l.skill));
  const refusedLevels = t.levels.filter((l) => !kept.has(l.skill));
  const skill = keptNeeds.length > 0 ? runCapped(skillProgram(), skillObserved(d, t, keptNeeds, levels, opts), opts.cap) : null;
  const tech = t.touches.length > 0 ? runCapped(techProgram(), techObserved(d, t), opts.cap) : null;
  return { task: t.task, refusedNeeds, refusedLevels, keptNeeds, skill, tech };
}

/** The derived rows of a predicate (empty for an unknown outcome: nothing is read from it). */
export function rows(o: EvalOutcome | null, pred: string): Tuple[] {
  return o && o.status === 'ok' ? o.ev.db.all(pred) : [];
}

// ------------------------------------------------------------------ why

export type WhyLeaf =
  | { kind: 'source'; rel: string; args: Tuple; src: Src }
  | { kind: 'task'; rel: string; args: Tuple }
  | { kind: 'absent'; pred: string; pattern: Array<string | number | null>; words: string };
export interface Why { fact: { pred: string; args: Tuple }; leaves: WhyLeaf[]; tree: ProofNode }

const TASK_RELS = new Set(['task_needs', 'task_level', 'task_touches']);

/**
 * The completeness words of an absent leaf; n is taken from the stored records, never from the slice. Review B1: the
 * words are decided by the PREDICATE, so each names the source the predicate really comes from (`has_level` is the
 * brief's, `meets`/`held` are roles.csv's, `tech_used` is O*NET's, `short`/`one_role` are derived).
 */
export function absentWords(d: RoleData, pred: string, pattern: Array<string | number | null>): string {
  const skill = pattern.find((v) => typeof v === 'string' && v.startsWith('ddat:') && d.skills.has(v)) as string | undefined;
  const tech = pattern.find((v) => typeof v === 'string' && v.startsWith('tech:')) as string | undefined;
  const key = pattern.map((v) => (v === null ? '_' : String(v))).join(', ');
  const name = (s: string): string => s.replace(/^ddat:/, '');
  switch (pred) {
    case 'has_level': return `the brief states no level for ${skill ? name(skill) : key}`;
    case 'held':
    case 'meets': {
      const s = skill ?? key;
      const who = pred === 'meets' && typeof pattern[0] === 'string' ? ` for ${name(String(pattern[0]))}` : '';
      return `no row${who} for ${name(s)} at the needed level or above in ${d.inputs.roles.relPath}; ${d.hasSkillRows.get(s) ?? 0} rows for ${name(s)} were read, all of them`;
    }
    case 'tech_used': return `no row for ${pred}(${key}) in ${d.inputs.softwareSkills.relPath}; ${tech ? d.usesTechRows.get(tech) ?? 0 : 0} rows for ${tech ?? key} were read, all of them`;
    case 'short': return `no needed skill is missing for ${typeof pattern[0] === 'string' ? name(pattern[0]) : 'this role level'}`;
    case 'one_role': return 'no role level holds all needs';
    default: return `no ${pred}(${key}) holds`;
  }
}

/** Review B1: the file an absent leaf's predicate is read from (null: derived or the brief's). Used by `role why-quotes`. */
export const absentSourceOf = (d: RoleData, pred: string): string | null =>
  pred === 'meets' || pred === 'held' ? d.inputs.roles.relPath : pred === 'tech_used' ? d.inputs.softwareSkills.relPath : null;

/**
 * Review B1 point 2: the positive witness of a role answer. For one role level RL of the role (the first that can do
 * the task), the proof of `meets(RL, T, S)` for every need S of the task, so its `has_skill` cell with quote and
 * locator is on the card beside the `not short` proof.
 */
export function roleWitness(d: RoleData, o: EvalOutcome, role: string, task: string): { roleLevel: string; meets: Array<{ skill: string; why: Why }> } | null {
  if (o.status !== 'ok') return null;
  const rls = o.ev.db.all('can_do').filter((r) => r[1] === task).map((r) => String(r[0]));
  // `role_level` is an observed (input) relation, not a derived one: read it from the evaluation's observations
  // (`db.all` held no role_level rows, so every witness was null: the `why-witness` "Dev: expected null" failure).
  const mine = new Set((o.ctx.observed.role_level ?? []).filter((r) => r[0] === role).map((r) => String(r[1])));
  const rl = rls.filter((x) => mine.has(x)).sort()[0];
  if (rl === undefined) return null;
  const needs = [...new Set(o.ev.db.all('need').filter((r) => r[0] === task).map((r) => String(r[1])))].sort();
  const meets: Array<{ skill: string; why: Why }> = [];
  for (const s of needs) {
    const why = explain(d, o, 'meets', [rl, task, s]);
    if (why) meets.push({ skill: s, why });
  }
  return { roleLevel: rl, meets };
}

/** `explain`: the proof of one derived fact, down to source facts with their quotes (and task rows, and absent leaves). */
export function explain(d: RoleData, o: EvalOutcome, pred: string, args: Tuple): Why | null {
  if (o.status !== 'ok') return null;
  const tree = proofTree(o.ev, o.ctx, pred, args);
  if (!tree) return null;
  const index = new Map<string, Src>();
  const srcOf = (rel: string, a: Tuple): Src | undefined => {
    const k = `${rel}\u0000${JSON.stringify(a)}`;
    if (!index.has(k)) {
      const f = (d.byRel.get(rel) ?? []).find((x) => JSON.stringify(x.args) === JSON.stringify(a));
      if (f) index.set(k, f.src);
    }
    return index.get(k);
  };
  const leaves: WhyLeaf[] = [];
  const seen = new Set<ProofNode>();
  const go = (n: ProofNode): void => {
    if (seen.has(n)) return;
    seen.add(n);
    if (n.kind === 'fact') {
      if (TASK_RELS.has(n.pred)) { leaves.push({ kind: 'task', rel: n.pred, args: n.args }); return; }
      const src = srcOf(n.pred, n.args);
      if (!src) throw new Error(`why: ${n.pred}(${n.args.join(', ')}) has no source fact`);
      leaves.push({ kind: 'source', rel: n.pred, args: n.args, src });
    } else if (n.kind === 'absent') leaves.push({ kind: 'absent', pred: n.pred, pattern: n.pattern, words: absentWords(d, n.pred, n.pattern) });
    else if (n.kind === 'derived') n.children.forEach(go);
  };
  go(tree);
  return { fact: { pred, args }, leaves, tree };
}
