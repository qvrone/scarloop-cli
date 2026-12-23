// One improve loop. The harness improves itself three ways: kept RULES (rule-library.ts), /refine LESSONS
// (src/refine.mjs) and learned TOOLS (tool-library.ts). Each used to decide "keep it?" its own way. Now every
// candidate goes through this one admission pipeline, with one held-out scorer:
//
//   shape    → is it well formed (a rule that parses and checks, a one-sentence lesson, a strict tool spec)?
//   safety   → can it weaken nothing (no boundary-weakening lesson, no tool outside the contract or touching a frozen path)?
//   evidence → is it backed by enough real runs it was learned from (2 proven runs, a cited task that went wrong, 3 runs)?
//   held_out → does it pass cases it was NOT learned from, scored by IMPROVE_SCORER below?
//
// The stage checks are the existing ones, unchanged (each caller passes its own); the pipeline fixes their order, stops
// at the first that refuses, and applies the one scorer. The scorer is deep-frozen and its digest is pinned in
// test/nesy-improve.test.mjs: changing it is a reviewed code change, never something a rule, a lesson or a tool does
// (none of them can write outside the project, and this file is not in any project).
import { createHash } from 'node:crypto';

export type ImprovementKind = 'rule' | 'lesson' | 'tool';
export type ImproveStage = 'shape' | 'safety' | 'evidence' | 'held_out';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** The one held-out scorer's settings. A candidate is kept only when ALL its held-out cases pass, and there are enough. */
export const IMPROVE_SCORER = deepFreeze({
  version: 1,
  stages: ['shape', 'safety', 'evidence', 'held_out'] as const,
  /**
   * Fewest held-out cases per kind: a rule must hold in at least one later proven run it was not first seen in; a
   * lesson must make BOTH replays of its task better; a tool must reproduce at least one recorded run it never saw.
   */
  minHeldOutCases: { rule: 1, lesson: 2, tool: 1 } as const,
  /** Every case must pass: one lucky case among failures is never enough. */
  passRule: 'all' as const,
});
export const IMPROVE_SCORER_DIGEST = createHash('sha256').update(JSON.stringify(IMPROVE_SCORER)).digest('hex');

export interface HeldOutCase { id: string; passed: boolean; why?: string }
export interface HeldOutScore { cases: number; passed: number; ok: boolean; why: string | null }

/** The one held-out scorer. */
export function scoreHeldOut(kind: ImprovementKind, cases: readonly HeldOutCase[]): HeldOutScore {
  const min = IMPROVE_SCORER.minHeldOutCases[kind];
  const passed = cases.filter((c) => c.passed === true).length;
  // A failed case is named first (it is the reason); then too few cases refuses on its own.
  const failed = cases.find((c) => c.passed !== true);
  if (failed) return { cases: cases.length, passed, ok: false, why: `held-out case ${failed.id} did not pass${failed.why ? ': ' + failed.why : ''}` };
  if (cases.length < min) return { cases: cases.length, passed, ok: false, why: `${cases.length} held-out case(s); at least ${min} needed` };
  return { cases: cases.length, passed, ok: true, why: null };
}

export interface ImprovementCandidate {
  kind: ImprovementKind;
  name: string;
  /** Each returns null (passes) or why it refuses, in plain words. A missing stage passes (the kind has no such check). */
  shape?: () => string | null;
  safety?: () => string | null;
  evidence?: () => string | null;
  /** The cases the candidate was not learned from (run only after every other stage passed: they can cost a model run). */
  heldOut: () => Promise<readonly HeldOutCase[]> | readonly HeldOutCase[];
}

export interface ImprovementVerdict {
  kind: ImprovementKind;
  name: string;
  kept: boolean;
  /** The stage that refused, or 'kept'. */
  stage: ImproveStage | 'kept';
  why: string | null;
  heldOut: HeldOutScore | null;
  scorer: string;
}

const verdictOf = (c: { kind: ImprovementKind; name: string }, stage: ImprovementVerdict['stage'], why: string | null, heldOut: HeldOutScore | null = null): ImprovementVerdict => ({
  kind: c.kind, name: c.name, kept: stage === 'kept', stage, why, heldOut, scorer: IMPROVE_SCORER_DIGEST.slice(0, 16),
});

/** shape → safety → evidence, in this order; the first refusal, or null when all pass. */
function earlyStages(c: Omit<ImprovementCandidate, 'heldOut'>): ImprovementVerdict | null {
  for (const stage of ['shape', 'safety', 'evidence'] as const) {
    let why: string | null;
    try { why = c[stage]?.() ?? null; } catch (e) { why = `the ${stage} check failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`; }
    if (why) return verdictOf(c, stage, why);
  }
  return null;
}

const scored = (c: { kind: ImprovementKind; name: string }, cases: readonly HeldOutCase[]) => {
  const score = scoreHeldOut(c.kind, cases);
  return score.ok ? verdictOf(c, 'kept', null, score) : verdictOf(c, 'held_out', score.why, score);
};
const failedHeldOut = (c: { kind: ImprovementKind; name: string }, e: unknown) => verdictOf(c, 'held_out', `the held-out cases could not run: ${String((e as Error)?.message ?? e).slice(0, 200)}`);

/** The one admission pipeline. Never throws for a candidate: a check that throws refuses at its stage. */
export async function admitImprovement(c: ImprovementCandidate): Promise<ImprovementVerdict> {
  const early = earlyStages(c);
  if (early) return early;
  let cases: readonly HeldOutCase[];
  try { cases = await c.heldOut(); } catch (e) { return failedHeldOut(c, e); }
  return scored(c, cases);
}

/** The same pipeline for a candidate whose held-out cases are already in hand (kept rules: no model run needed). */
export function admitImprovementNow(c: Omit<ImprovementCandidate, 'heldOut'> & { heldOut: () => readonly HeldOutCase[] }): ImprovementVerdict {
  const early = earlyStages(c);
  if (early) return early;
  let cases: readonly HeldOutCase[];
  try { cases = c.heldOut(); } catch (e) { return failedHeldOut(c, e); }
  return scored(c, cases);
}
