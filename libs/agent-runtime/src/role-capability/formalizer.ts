import { TASK_MAX } from '../project-reasoner/handbook/prompts.js';
import { formalizerSkillList, skillListEntry, type RoleData } from './facts.js';
import { MAX_NEEDS_PER_UNIT } from './rules.js';
import type { PinnedBrief, Unit } from './units.js';

/**
 * the formalizer turn. Code builds the task text; the orchestrator runs the ACP turn. The model only POINTS: at a
 * unit, at a skill name from the code-made list, at a level name, at a verbatim span of the brief by its character
 * offset. It never writes a fact.
 *
 * The task holds: the numbered units, the whole brief, the R3 list of the held skills, and the four level names. The
 * level texts of the other skills are NOT sent (R3).
 */

export const ANSWER_LISTS = ['needs', 'level', 'mentions', 'unsure'] as const;
export type AnswerList = (typeof ANSWER_LISTS)[number];
/** §16.1 S3: the keys of a part's answer; `mentions` only in part 1. */
export const partAnswerLists = (i: number): readonly AnswerList[] => (i === 1 ? ANSWER_LISTS : ANSWER_LISTS.filter((k) => k !== 'mentions'));

export const ANSWER_RULE = 'End your reply with ONE fenced ```json block holding the object: it must be the LAST thing in your reply. Use no file and no tool.';

/** §16 + §16.1 S4: the pre-check of every formalizer part, repair and choose task. */
export const PART_MAX = TASK_MAX;

export const unitLine = (u: Unit): string => `[${u.id}] (at ${u.at}) ${u.text}`;

/** The schema text. `mentions: false` leaves the `mentions` key out of the text entirely. */
export function schemaText(levels: readonly string[], opts: { mentions?: boolean } = {}): string[] {
  const mentions = opts.mentions ?? true;
  return [
    'Answer with ONE JSON object with exactly these keys (each a list; an empty list is fine):',
    '  "needs":    [ { "unit": "<unit id>", "skill": "<skill name exactly as listed>" } ]',
    '      the part of the work needs this skill. Point only at skills in the list below.',
    `      At most ${MAX_NEEDS_PER_UNIT} needs per unit.`,
    '  "level":    [ { "unit": "<unit id>", "skill": "<skill name>", "level": "<level name>", "span": "<words of the brief>", "at": <offset> } ]',
    '      ONLY when the brief\'s own words state how deep the skill must go. The (unit, skill) must also be in "needs";',
    '      at most one level per (unit, skill). `span` is copied exactly from the brief and `at` is its character offset',
    '      in the brief (the first character of the brief is offset 0).',
    `      The level names: ${levels.join(', ')}.`,
    ...(mentions ? [
      '  "mentions": [ { "unit": "<unit id>", "span": "<words of the unit>", "at": <offset> } ]',
      '      the words of the unit that name one technology (a product, language, framework, service). One mention per',
      '      technology name; copy the span exactly, and `at` is its character offset in the brief.',
    ] : []),
    '  "unsure":   [ { "unit": "<unit id>", "about": "<at most 100 characters>" } ]',
    '      what you cannot decide about the unit.',
    '',
    'Rules:',
    '- You only point. Never write a rule, a role or a description: code copies every word from the brief and the framework.',
    '- Use a unit id only from the list of units. Use a skill name only from the skill list, copied exactly.',
    mentions ? '- A unit may have no need and no mention; leave it out, or say why in "unsure".' : '- A unit may have no need; leave it out, or say why in "unsure".',
    '- Never give a level the brief does not state in its own words.',
  ];
}

/** One skill list line: `- <name>: <description>` or `- <name>: the framework gives no description …`. */
export function skillLine(d: RoleData, id: string): string {
  const e = skillListEntry(d, id);
  return `- ${e.name}: ${e.text.replace(/\s*\n\s*/g, ' ')}`;
}

/** The skill list lines of every held skill, in `held` order. */
export function skillListLines(d: RoleData): string[] {
  return formalizerSkillList(d).map((e) => `- ${e.name}: ${e.text.replace(/\s*\n\s*/g, ' ')}`);
}

// ------------------------------------------------------------------ §16 + §16.1: the formalizer in P parts

/** §16.1 S5: the same bytes in every part (but for i and P). */
export const partLine = (i: number, P: number): string =>
  `This is part ${i} of ${P}. The other parts hold the rest of the skill list. Point at a skill only when the unit needs that skill itself; do not pick the nearest skill in this part. An empty list is a normal answer.`;

/** §16 step 1: the held skills in skill-id order (code-unit order of the `ddat:<name>` id). */
export const partSkillOrder = (d: RoleData): string[] => [...d.held].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export interface FormalizerPart { i: number; P: number; skills: string[]; task: string }

/** The whole task of part i of P: the whole brief, the numbered units, the part's schema, the S5 line and its slice. */
export function formalizerPartTaskText(d: RoleData, brief: PinnedBrief, i: number, P: number, skills: readonly string[]): string {
  const mentions = i === 1;
  return [
    ...(mentions ? [
      'You point at the parts of ONE work brief: which skills of the UK Digital, Data and Technology (DDaT) Capability',
      'Framework each part needs, which technology names it mentions, and a level only where the brief states one.',
    ] : [
      'You point at the parts of ONE work brief: which skills of the UK Digital, Data and Technology (DDaT) Capability',
      'Framework each part needs, and a level only where the brief states one.',
    ]),
    '',
    partLine(i, P),
    '',
    ...schemaText(d.levels, { mentions: i === 1 }),
    '',
    'The whole brief (offsets count from its first character, 0):',
    '"""',
    brief.text,
    '"""',
    '',
    'Units of the brief (cite by id):',
    ...brief.units.map(unitLine),
    '',
    `The skill list, part ${i} of ${P} (${skills.length} of the ${d.held.length} skills that a framework role holds; point only at these, by name):`,
    ...skills.map((s) => skillLine(d, s)),
    '',
    ANSWER_RULE,
  ].join('\n') + '\n';
}

/**
 * §16 step 1: a greedy split of the held skills, in skill-id order, so that each part's WHOLE task is at most `max`
 * characters. An entry is never cut. P is found by code: the split is redone with the "part i of P" line of the P it
 * gives, until it gives the same P. A skill that cannot fit even alone is a harness fault (thrown, never cut).
 */
export function formalizerParts(d: RoleData, brief: PinnedBrief, max: number = PART_MAX): FormalizerPart[] {
  const order = partSkillOrder(d);
  let P = 1;
  for (let round = 0; round < 8; round++) {
    const groups: string[][] = [];
    let acc: string[] = [];
    for (const s of order) {
      if (acc.length && formalizerPartTaskText(d, brief, groups.length + 1, P, [...acc, s]).length > max) { groups.push(acc); acc = []; }
      acc.push(s);
      if (acc.length === 1 && formalizerPartTaskText(d, brief, groups.length + 1, P, acc).length > max) {
        throw new Error(`formalizer parts: the skill ${s} alone makes a part task over ${max} characters; an entry is never cut`);
      }
    }
    if (acc.length) groups.push(acc);
    if (groups.length === P) return groups.map((skills, k) => ({ i: k + 1, P, skills, task: formalizerPartTaskText(d, brief, k + 1, P, skills) }));
    P = groups.length;
  }
  throw new Error('formalizer parts: P did not settle');
}

export function formalizerTaskText(d: RoleData, brief: PinnedBrief): string {
  return [
    'You point at the parts of ONE work brief: which skills of the UK Digital, Data and Technology (DDaT) Capability',
    'Framework each part needs, which technology names it mentions, and a level only where the brief states one.',
    '',
    ...schemaText(d.levels),
    '',
    'The whole brief (offsets count from its first character, 0):',
    '"""',
    brief.text,
    '"""',
    '',
    'Units of the brief (cite by id):',
    ...brief.units.map(unitLine),
    '',
    `The skill list (${d.held.length} skills that a framework role holds; point only at these, by name):`,
    ...skillListLines(d),
    '',
    ANSWER_RULE,
  ].join('\n') + '\n';
}

/** The measured size of the task text and its parts, printed for the report. */
export function formalizerTaskSize(d: RoleData, brief: PinnedBrief): { chars: number; skillListChars: number; levelTextEntries: number; levelTextChars: number } {
  const lines = skillListLines(d);
  const list = formalizerSkillList(d);
  const lt = list.map((e, i) => ({ e, line: lines[i]! })).filter((x) => x.e.form === 'level_texts');
  return {
    chars: formalizerTaskText(d, brief).length,
    skillListChars: lines.join('\n').length,
    levelTextEntries: lt.length,
    levelTextChars: lt.reduce((n, x) => n + x.line.length + 1, 0),
  };
}
