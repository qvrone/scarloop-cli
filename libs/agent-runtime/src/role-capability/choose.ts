import { skillId, type RoleData } from './facts.js';
import { ANSWER_RULE, PART_MAX, skillLine } from './formalizer.js';
import type { Compiled, KeptNeed } from './compile.js';
import type { ReaderAnswer, ReaderOutcome } from './reader.js';
import { MAX_NEEDS_PER_UNIT } from './rules.js';
import type { PinnedBrief } from './units.js';

/**
 * §16 step 3 as replaced by §16.1 S1, S2, S4: the choose turn. It runs AFTER the reader, only for a unit with more
 * than 4 reader-kept needs, and chooses among the kept ones only. The cap of 4 exists for the engine (R1), not for
 * the reader.
 *   - One choose turn covers every over-full unit when its task fits under 19,000 characters (`choose.pointers.json`);
 *     otherwise one turn per unit (`choose.<unit>.pointers.json`). A unit whose own choose task does not fit is
 *     `unknown: too many candidates`; the list is never shortened to make it fit (S4).
 *   - V1 on the answer: the unit is one of the turn's; each chosen skill is one of that unit's candidates
 *     (`role.choose_not_candidate`); more than 4 for one unit refuses that unit's whole choice (`role.choose_over_4`,
 *     the unit is `unknown: choose refused`): code never picks which 4 to keep.
 *   - Every kept need the turn does not pick is "need not chosen: over 4", printed with its reader answers (S2). A level
 *     stays only if its skill is chosen.
 */

export const CHOOSE_FILE = 'choose.pointers.json';
export const chooseUnitFile = (unit: string): string => `choose.${unit}.pointers.json`;
export const TOO_MANY = 'unknown: too many candidates';
export const CHOOSE_REFUSED = 'unknown: choose refused';
export const CHOOSE_MISSING = 'unknown: the choose turn has no answer';

export interface ChooseUnit { unit: string; candidates: string[]; refs: string[] }
export interface ChooseTurn { file: string; units: ChooseUnit[]; task: string }
export interface ChoosePlan { over: ChooseUnit[]; turns: ChooseTurn[]; tooMany: Array<{ unit: string; chars: number }> }

/** The units with more than 4 READER-KEPT needs, each with its kept needs (skill ids in id order). */
export function overFullUnits(brief: PinnedBrief, c: Pick<Compiled, 'needs'>, readerKept: readonly string[]): ChooseUnit[] {
  const k = new Set(readerKept);
  const keptNeedsOf = (u: string): KeptNeed[] => c.needs.filter((n) => n.unit === u && k.has(n.ref));
  return brief.units.map((u) => ({ u, ns: keptNeedsOf(u.id) }))
    .filter((x) => x.ns.length > MAX_NEEDS_PER_UNIT)
    .map((x) => {
      const ns = [...x.ns].sort((a, b) => (a.skill < b.skill ? -1 : a.skill > b.skill ? 1 : 0));
      return { unit: x.u.id, candidates: ns.map((n) => n.skill), refs: ns.map((n) => n.ref) };
    });
}

/** The choose task: only the over-full unit(s), the whole brief, and the candidate skills' list entries. */
export function chooseTaskText(d: RoleData, brief: PinnedBrief, units: readonly ChooseUnit[]): string {
  const byId = new Map(brief.units.map((u) => [u.id, u]));
  const lines = [
    'You choose skills for parts of ONE work brief. For each part below, a blind reader confirmed more than',
    `${MAX_NEEDS_PER_UNIT} skills of the UK Digital, Data and Technology (DDaT) Capability Framework that the part needs; the engine`,
    `takes at most ${MAX_NEEDS_PER_UNIT} per part. For each part, choose the skills it needs most, at most ${MAX_NEEDS_PER_UNIT}, only from that part's list.`,
    '',
    'Answer with ONE JSON object with exactly this key:',
    '  "choose": [ { "unit": "<unit id>", "skill": "<skill name exactly as listed for that unit>" } ]',
    '',
    'The whole brief (offsets count from its first character, 0):',
    '"""',
    brief.text,
    '"""',
    '',
  ];
  for (const u of units) {
    const bu = byId.get(u.unit);
    lines.push(`Unit [${u.unit}] (at ${bu?.at ?? '?'}) ${bu?.text ?? ''}: ${u.candidates.length} confirmed skills:`);
    lines.push(...u.candidates.map((s) => skillLine(d, s)));
    lines.push('');
  }
  lines.push(ANSWER_RULE);
  return lines.join('\n') + '\n';
}

/** The choose plan: no turn when no unit is over-full; one turn when it fits; else one per unit, or `too many`. */
export function choosePlan(d: RoleData, brief: PinnedBrief, c: Pick<Compiled, 'needs'>, readerKept: readonly string[], max: number = PART_MAX): ChoosePlan {
  const over = overFullUnits(brief, c, readerKept);
  if (over.length === 0) return { over, turns: [], tooMany: [] };
  const all = chooseTaskText(d, brief, over);
  if (all.length <= max) return { over, turns: [{ file: CHOOSE_FILE, units: over, task: all }], tooMany: [] };
  const turns: ChooseTurn[] = [];
  const tooMany: ChoosePlan['tooMany'] = [];
  for (const u of over) {
    const t = chooseTaskText(d, brief, [u]);
    if (t.length <= max) turns.push({ file: over.length === 1 ? CHOOSE_FILE : chooseUnitFile(u.unit), units: [u], task: t });
    else tooMany.push({ unit: u.unit, chars: t.length }); // Never shortened
  }
  return { over, turns, tooMany };
}

export type ChooseRefusalId = 'rc.shape' | 'rc.unit_unknown' | 'role.choose_not_candidate' | 'role.choose_over_4';
export interface ChooseFailure { file: string; index: number; pointer: unknown; refusals: Array<{ id: ChooseRefusalId; detail: string }> }

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** V1 on one choose answer. */
export function compileChoose(d: RoleData, turn: ChooseTurn, answer: unknown): { chosen: Map<string, string[]>; failures: ChooseFailure[]; refusedUnits: Array<{ unit: string; reason: string }> } {
  const chosen = new Map<string, string[]>(turn.units.map((u) => [u.unit, []]));
  const failures: ChooseFailure[] = [];
  const refusedUnits: Array<{ unit: string; reason: string }> = [];
  const fail = (index: number, pointer: unknown, id: ChooseRefusalId, detail: string): void => { failures.push({ file: turn.file, index, pointer, refusals: [{ id, detail }] }); };
  if (!isObj(answer) || !Array.isArray(answer.choose)) {
    fail(-1, answer, 'rc.shape', 'the answer is not one JSON object with a "choose" list');
    for (const u of turn.units) refusedUnits.push({ unit: u.unit, reason: CHOOSE_REFUSED });
    chosen.clear();
    return { chosen, failures, refusedUnits };
  }
  for (const k of Object.keys(answer)) if (k !== 'choose') fail(-2, { [k]: answer[k] }, 'rc.shape', `"${k}" is not a key of the answer (choose)`);
  const cands = new Map(turn.units.map((u) => [u.unit, new Set(u.candidates)]));
  const list = answer.choose as unknown[];
  /** Review M2: a unit with any refused pointer refuses its whole choice (a harness or model fault is never printed as a choice). */
  const faulty = new Set<string>();
  list.forEach((p, i) => {
    if (!isObj(p) || typeof p.unit !== 'string' || typeof p.skill !== 'string') {
      if (isObj(p) && typeof p.unit === 'string' && cands.has(p.unit)) faulty.add(p.unit);
      return fail(i, p, 'rc.shape', 'a choice is { unit, skill }');
    }
    const set = cands.get(p.unit);
    if (!set) return fail(i, p, 'rc.unit_unknown', `"${p.unit}" is not a unit of this choose turn`);
    const id = skillId(p.skill);
    if (!set.has(id)) { faulty.add(p.unit); return fail(i, p, 'role.choose_not_candidate', `"${p.skill}" is not one of the reader-kept needs of ${p.unit}`); }
    const have = chosen.get(p.unit)!;
    if (!have.includes(id)) have.push(id);
  });
  for (const [unit, have] of chosen) {
    // Review M2: zero valid choices (the unit left out, "choose": [], or every choice refused), or any refused
    // pointer, is `unknown: choose refused`; it never drops the unit's needs as "not chosen".
    if (have.length === 0 || faulty.has(unit)) {
      refusedUnits.push({ unit, reason: CHOOSE_REFUSED });
      chosen.delete(unit);
      continue;
    }
    if (have.length > MAX_NEEDS_PER_UNIT) {
      failures.push({ file: turn.file, index: -1, pointer: { unit, chosen: have.map((s) => d.skills.get(s)?.name ?? s) }, refusals: [{ id: 'role.choose_over_4', detail: `${have.length} chosen for ${unit}, more than ${MAX_NEEDS_PER_UNIT}; code never picks which to keep` }] });
      refusedUnits.push({ unit, reason: CHOOSE_REFUSED });
      chosen.delete(unit);
    }
  }
  return { chosen, failures, refusedUnits };
}

export interface ChooseOutcome {
  plan: ChoosePlan;
  /** Whether a choose turn is planned (S7: printed in the report). */
  ran: boolean;
  /** The need refs left after the choose turn: the reader's kept refs minus the needs not chosen and the needs of unknown units. */
  finalKept: string[];
  notChosen: Array<{ unit: string; skill: string; ref: string; answers: ReaderAnswer[] }>;
  unknown: Array<{ unit: string; reason: string }>;
  failures: ChooseFailure[];
}

/** Apply the choose answers (`answers`: answer file -> parsed answer) to the reader's outcome. */
export function applyChoose(d: RoleData, plan: ChoosePlan, reader: Pick<ReaderOutcome, 'kept' | 'votes'>, answers: ReadonlyMap<string, unknown>): ChooseOutcome {
  const finalKept = new Set(reader.kept);
  const notChosen: ChooseOutcome['notChosen'] = [];
  const unknown: ChooseOutcome['unknown'] = plan.tooMany.map((t) => ({ unit: t.unit, reason: `${TOO_MANY} (the choose task is ${t.chars} characters, over ${PART_MAX})` }));
  const failures: ChooseFailure[] = [];
  const unknownUnits = new Set(plan.tooMany.map((t) => t.unit));
  for (const turn of plan.turns) {
    const a = answers.get(turn.file);
    if (a === undefined) { for (const u of turn.units) { unknown.push({ unit: u.unit, reason: CHOOSE_MISSING }); unknownUnits.add(u.unit); } continue; }
    const c = compileChoose(d, turn, a);
    failures.push(...c.failures);
    for (const r of c.refusedUnits) { unknown.push(r); unknownUnits.add(r.unit); }
    for (const u of turn.units) {
      const pick = c.chosen.get(u.unit);
      if (!pick) continue;
      u.candidates.forEach((s, j) => {
        if (pick.includes(s)) return;
        const ref = u.refs[j]!;
        finalKept.delete(ref);
        notChosen.push({ unit: u.unit, skill: s, ref, answers: reader.votes[ref] ?? [] });
      });
    }
  }
  for (const u of plan.over) if (unknownUnits.has(u.unit)) for (const ref of u.refs) finalKept.delete(ref);
  return { plan, ran: plan.turns.length > 0, finalKept: reader.kept.filter((r) => finalKept.has(r)), notChosen, unknown, failures };
}
