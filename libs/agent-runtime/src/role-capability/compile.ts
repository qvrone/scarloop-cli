import { normName, resolveName, skillId, type RoleData, type Src } from './facts.js';
import { ANSWER_LISTS, partAnswerLists, schemaText, type AnswerList } from './formalizer.js';
import { MAX_NEEDS_PER_UNIT } from './rules.js';
import type { PinnedBrief, Unit } from './units.js';

/**
 * V1 (E2, E3, R1, R3): code checks every pointer of the formalizer's answer. Nothing the model wrote becomes a fact:
 *   - needs:    the unit exists; the skill is in the R3 list (a held skill; the 22 holder-less ones are refused); at most 4
 *               per unit (a fifth is "need refused: over 4", a stated gap, not repaired);
 *   - level:    the level is one of the four; the (unit, skill) is in `needs`; at most one per (unit, skill); the span is
 *               verbatim in the brief at `at`; the evidence is that skill's level text, taken by code, non-empty;
 *   - mentions: the span is verbatim in the unit at `at`; code resolves it by E5 to a tech, or to `unresolved_mention`,
 *               or to `ambiguous_mention`;
 *   - code also lists every exact name or alias in the brief that no mention covers, as `candidate_not_pointed` (printed;
 *     no rule reads it). A failed pointer gets ONE repair turn: the failures are computed here, by code.
 */

export type RcRefusalId =
  | 'rc.shape' | 'rc.unit_unknown' | 'rc.skill_unknown' | 'rc.skill_unheld' | 'rc.level_bad' | 'rc.level_no_need'
  | 'rc.level_twice' | 'rc.span_not_verbatim' | 'rc.level_text_empty' | 'rc.parse'
  | 'role.skill_not_in_part' | 'role.mention_not_part_1';
export interface RcRefusal { id: RcRefusalId; detail: string }
export interface RcFailure { list: AnswerList; index: number; pointer: unknown; refusals: RcRefusal[]; part?: number }

/** §16: the part an answer belongs to: part i of P and the skill ids of its slice. */
export interface PartScope { i: number; P: number; skills: readonly string[] }

/** `part`: the formalizer part that pointed it. */
export interface KeptNeed { ref: string; unit: string; skill: string; part?: number }
export interface KeptLevel { ref: string; unit: string; skill: string; level: string; span: string; at: number; evidence: Src }
export interface MentionRow { ref: string; unit: string; span: string; at: number; tech: string; how: 'primary' | 'alias' }
export interface Candidate { unit: string; name: string; at: number; tech: string }

export interface Compiled {
  needs: KeptNeed[];
  levels: KeptLevel[];
  mentions: MentionRow[];
  unresolvedMentions: Array<{ unit: string; span: string; at: number }>;
  ambiguousMentions: Array<{ unit: string; span: string; at: number; techs: string[] }>;
  candidatesNotPointed: Candidate[];
  /** `part`: the formalizer part that said it. */
  unsure: Array<{ unit: string; about: string; part?: number; cut?: boolean }>;
  overFour: Array<{ unit: string; skill: string; part?: number }>;
  failures: RcFailure[];
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const int = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** The held skill named exactly as in the list (name -> ddat id), or why not. */
function skillOf(d: RoleData, name: unknown, scope?: { i: number; set: ReadonlySet<string> }): { ok: true; id: string } | { ok: false; refusal: RcRefusal } {
  if (!str(name)) return { ok: false, refusal: { id: 'rc.shape', detail: '"skill" is not a non-empty string' } };
  const id = skillId(name);
  if (!d.skills.has(id)) return { ok: false, refusal: { id: 'rc.skill_unknown', detail: `"${name}" is not a skill of the framework` } };
  if (!d.held.includes(id)) return { ok: false, refusal: { id: 'rc.skill_unheld', detail: `"${name}" is held by no role and has no level text; it is not in the list` } };
  if (scope && !scope.set.has(id)) return { ok: false, refusal: { id: 'role.skill_not_in_part', detail: `"${name}" is not in part ${scope.i} of the skill list; point only at the skills of this part` } };
  return { ok: true, id };
}

/** The longest `unsure.about` kept; longer text is cut and marked `[cut at 100]` on the card. */
export const UNSURE_MAX = 100;

const emptyCompiled = (): Compiled => ({ needs: [], levels: [], mentions: [], unresolvedMentions: [], ambiguousMentions: [], candidatesNotPointed: [], unsure: [], overFour: [], failures: [] });

/**
 * V1 on one answer. With `scope`, the answer is part i's: a need or level on a skill of another part is refused
 * `role.skill_not_in_part`; in parts 2..P a `mentions` key is refused `role.mention_not_part_1` and no
 * candidate_not_pointed is listed (the mention task is part 1's); `unsure` is kept with its part number. The 4-need
 * limit is checked on this answer (S5: "per part answer"); the merge does not re-cap before the reader (S1).
 */
export function compileAnswer(d: RoleData, brief: PinnedBrief, answer: unknown, scope?: PartScope): Compiled {
  const out = emptyCompiled();
  const inPart = scope ? { i: scope.i, set: new Set(scope.skills) } : undefined;
  const mentionsAllowed = !scope || scope.i === 1;
  const partTag: { part?: number } = scope ? { part: scope.i } : {};
  const unitById = new Map(brief.units.map((u) => [u.id, u]));
  const fail = (list: AnswerList, index: number, pointer: unknown, ...refusals: RcRefusal[]): void => { out.failures.push({ list, index, pointer, refusals }); };
  if (!isObj(answer)) {
    out.failures.push({ list: 'needs', index: -1, pointer: answer, refusals: [{ id: 'rc.shape', detail: 'the answer is not one JSON object' }] });
    return out;
  }
  const obj: Record<string, unknown> = answer;
  const listOf = (k: AnswerList): unknown[] => {
    const v = obj[k];
    if (v === undefined) return [];
    if (!Array.isArray(v)) { fail(k, -1, v, { id: 'rc.shape', detail: `"${k}" is not a list` }); return []; }
    return v;
  };
  // an extra key: index -2 (the merge drops extra keys; it never drops a list for it)
  for (const k of Object.keys(answer)) if (!(ANSWER_LISTS as readonly string[]).includes(k)) fail('unsure', -2, { [k]: answer[k] }, { id: 'rc.shape', detail: `"${k}" is not a key of the answer (${ANSWER_LISTS.join(', ')})` });
  const unitOf = (v: unknown): Unit | null => (str(v) ? unitById.get(v) ?? null : null);

  // needs
  const perUnit = new Map<string, string[]>();
  listOf('needs').forEach((p, i) => {
    if (!isObj(p)) return fail('needs', i, p, { id: 'rc.shape', detail: 'a need is { unit, skill }' });
    const u = unitOf(p.unit);
    const s = skillOf(d, p.skill, inPart);
    const refusals: RcRefusal[] = [];
    if (!u) refusals.push({ id: 'rc.unit_unknown', detail: `"${String(p.unit)}" is not a unit id` });
    if (!s.ok) refusals.push(s.refusal);
    if (refusals.length || !u || !s.ok) return fail('needs', i, p, ...refusals);
    const have = perUnit.get(u.id) ?? [];
    if (have.includes(s.id)) return; // the same need twice is one need
    if (have.length >= MAX_NEEDS_PER_UNIT) { out.overFour.push({ unit: u.id, skill: s.id, ...partTag }); return; } // "need refused: over 4"
    have.push(s.id);
    perUnit.set(u.id, have);
    out.needs.push({ ref: `need:${u.id}:${s.id}`, unit: u.id, skill: s.id, ...partTag });
  });

  // level
  const levelSeen = new Set<string>();
  listOf('level').forEach((p, i) => {
    if (!isObj(p)) return fail('level', i, p, { id: 'rc.shape', detail: 'a level is { unit, skill, level, span, at }' });
    const u = unitOf(p.unit);
    const s = skillOf(d, p.skill, inPart);
    const refusals: RcRefusal[] = [];
    if (!u) refusals.push({ id: 'rc.unit_unknown', detail: `"${String(p.unit)}" is not a unit id` });
    if (!s.ok) refusals.push(s.refusal);
    if (!str(p.level) || !d.levels.includes(p.level)) refusals.push({ id: 'rc.level_bad', detail: `"${String(p.level)}" is not one of ${d.levels.join(', ')}` });
    const spanOk = str(p.span) && int(p.at) && brief.text.slice(p.at, p.at + p.span.length) === p.span;
    if (!spanOk) refusals.push({ id: 'rc.span_not_verbatim', detail: `the span ${JSON.stringify(p.span)} is not in the brief at offset ${String(p.at)}` });
    if (u && s.ok && !(perUnit.get(u.id) ?? []).includes(s.id)) refusals.push({ id: 'rc.level_no_need', detail: `(${u.id}, ${p.skill}) is not in "needs"` });
    const key = u && s.ok ? `${u.id}\u0000${s.id}` : null;
    if (key && levelSeen.has(key)) refusals.push({ id: 'rc.level_twice', detail: `a second level for (${u!.id}, ${String(p.skill)})` });
    let evidence: Src | undefined;
    if (s.ok && str(p.level)) {
      evidence = d.skills.get(s.id)!.levels.find((l) => l.level === p.level)?.src;
      if (evidence && evidence.quote === '') refusals.push({ id: 'rc.level_text_empty', detail: `the framework has no ${p.level} text for ${String(p.skill)}` });
    }
    if (refusals.length || !u || !s.ok || !evidence) return fail('level', i, p, ...refusals);
    levelSeen.add(key!);
    out.levels.push({ ref: `level:${u.id}:${s.id}`, unit: u.id, skill: s.id, level: p.level as string, span: p.span as string, at: p.at as number, evidence });
  });

  // mentions
  const mentionSeen = new Set<string>();
  // (an empty list is what the repair merge leaves after dropping a refused list; it carries nothing)
  const carriesMentions = obj.mentions !== undefined && !(Array.isArray(obj.mentions) && obj.mentions.length === 0);
  if (carriesMentions && !mentionsAllowed) fail('mentions', -1, obj.mentions, { id: 'role.mention_not_part_1', detail: `"mentions" is asked only in part 1; this is part ${scope!.i} of ${scope!.P}` });
  else listOf('mentions').forEach((p, i) => {
    if (!isObj(p)) return fail('mentions', i, p, { id: 'rc.shape', detail: 'a mention is { unit, span, at }' });
    const u = unitOf(p.unit);
    if (!u) return fail('mentions', i, p, { id: 'rc.unit_unknown', detail: `"${String(p.unit)}" is not a unit id` });
    const inUnit = str(p.span) && int(p.at) && p.at >= u.at && p.at + p.span.length <= u.at + u.text.length && brief.text.slice(p.at, p.at + p.span.length) === p.span;
    if (!inUnit) return fail('mentions', i, p, { id: 'rc.span_not_verbatim', detail: `the span ${JSON.stringify(p.span)} is not in unit ${u.id} at offset ${String(p.at)}` });
    const span = p.span as string;
    const at = p.at as number;
    const key = `${at}\u0000${span}`;
    if (mentionSeen.has(key)) return;
    mentionSeen.add(key);
    const r = resolveName(d, span);
    if (r.kind === 'primary' || r.kind === 'alias') out.mentions.push({ ref: `mention:${u.id}:${at}:${span}`, unit: u.id, span, at, tech: r.tech, how: r.kind });
    else if (r.kind === 'ambiguous') out.ambiguousMentions.push({ unit: u.id, span, at, techs: r.techs });
    else out.unresolvedMentions.push({ unit: u.id, span, at });
  });

  // unsure
  listOf('unsure').forEach((p, i) => {
    if (!isObj(p) || !str(p.about)) return fail('unsure', i, p, { id: 'rc.shape', detail: 'an unsure is { unit, about }' });
    const u = unitOf(p.unit);
    if (!u) return fail('unsure', i, p, { id: 'rc.unit_unknown', detail: `"${String(p.unit)}" is not a unit id` });
    // Review minor 1: a text over 100 characters is cut AND marked (`cut`, printed "[cut at 100]"), never cut
    // silently.
    const about = p.about as string;
    out.unsure.push({ unit: u.id, about: about.slice(0, UNSURE_MAX), ...partTag, ...(about.length > UNSURE_MAX ? { cut: true } : {}) });
  });

  // candidate_not_pointed: every exact name or alias in a unit that no pointed mention covers (the mention part only)
  if (!mentionsAllowed) return out;
  const pointed = [...out.mentions, ...out.unresolvedMentions, ...out.ambiguousMentions].map((m) => [m.at, m.at + m.span.length] as const);
  for (const c of nameCandidates(d, brief)) {
    if (pointed.some(([a, b]) => c.at < b && a < c.at + c.name.length)) continue;
    out.candidatesNotPointed.push(c);
  }
  return out;
}

const EDGE_PUNCT = /^[("'`[{]+|[)"'`\]}:!?]+$/g;

/**
 * Every whole-word run of 1..5 white-space tokens of a unit (end punctuation stripped) whose E5 resolution is one tech.
 * Longest first at each start; a shorter run inside a found one is not listed again.
 */
export function nameCandidates(d: RoleData, brief: PinnedBrief): Candidate[] {
  const out: Candidate[] = [];
  for (const u of brief.units) {
    const toks = [...u.text.matchAll(/\S+/g)].map((m) => ({ s: m[0], at: u.at + m.index! }));
    let coveredTo = -1;
    for (let i = 0; i < toks.length; i++) {
      for (let len = Math.min(5, toks.length - i); len >= 1; len--) {
        const a = toks[i]!.at;
        const last = toks[i + len - 1]!;
        const raw = brief.text.slice(a, last.at + last.s.length);
        const lead = raw.length - raw.replace(/^[("'`[{]+/, '').length;
        const name = raw.replace(EDGE_PUNCT, '');
        if (name === '' || normName(name) === '-') continue;
        const at = a + lead;
        if (at + name.length <= coveredTo) continue;
        const r = resolveName(d, name);
        if (r.kind === 'primary' || r.kind === 'alias') { out.push({ unit: u.id, name, at, tech: r.tech }); coveredTo = at + name.length; break; }
      }
    }
  }
  return out;
}

/** The repair task: only the refused pointers, their refusal ids, and the unit texts. */
export function repairTaskText(d: RoleData, brief: PinnedBrief, failures: readonly RcFailure[], scope?: PartScope): string {
  const unitById = new Map(brief.units.map((u) => [u.id, u]));
  const keys = scope ? partAnswerLists(scope.i) : ANSWER_LISTS;
  const lines: string[] = [
    'A repair of your earlier answer for ONE work brief (DDaT skills, technology mentions, levels).',
    ...(scope ? [`Your earlier answer was for part ${scope.i} of ${scope.P} of the skill list. Point only at the skills of that part; these are its skill names: ${scope.skills.map((s) => d.skills.get(s)?.name ?? s).join('; ')}.`] : []),
    'Code refused the pointers below. Replace ONLY these pointers (leave one out to drop it), with the same schema:',
    '',
    ...schemaText(d.levels, { mentions: keys.includes('mentions') }),
    '',
    'The whole brief (offsets count from its first character, 0):',
    '"""',
    brief.text,
    '"""',
    '',
  ];
  failures.forEach((f, i) => {
    lines.push(`Refused pointer ${i + 1}, in "${f.list}": ${JSON.stringify(f.pointer)}`);
    for (const r of f.refusals) lines.push(`  refused: ${r.id}: ${r.detail}`);
    const uid = isObj(f.pointer) ? f.pointer.unit : undefined;
    const u = typeof uid === 'string' ? unitById.get(uid) : undefined;
    lines.push(u ? `  unit ${u.id} (at ${u.at}): ${u.text}` : '  (the pointer names no unit of this brief)');
    lines.push('');
  });
  lines.push(`Answer with ONE JSON object with the keys ${keys.join(', ')}, holding only the replacements.`);
  lines.push('Skill names must be copied exactly from the skill list of your earlier task.');
  lines.push('End your reply with ONE fenced ```json block holding the object: it must be the LAST thing in your reply. Use no file and no tool.');
  return lines.join('\n') + '\n';
}

/**
 * §16 + §16.1 S1: merge the compiled parts (each after its own repair). Every kept pointer is a candidate; the slices
 * are disjoint, so need refs stay unique. Nothing is re-capped here: the reader reads every candidate, and the 4-need
 * limit is applied again after the reader, by the choose turn (choose.ts). Failures keep their part number.
 */
export function mergeParts(parts: ReadonlyArray<{ part: PartScope; compiled: Compiled }>): Compiled {
  const out = emptyCompiled();
  for (const { part, compiled: c } of parts) {
    out.needs.push(...c.needs.map((n) => ({ ...n, part: part.i })));
    out.levels.push(...c.levels);
    out.mentions.push(...c.mentions);
    out.unresolvedMentions.push(...c.unresolvedMentions);
    out.ambiguousMentions.push(...c.ambiguousMentions);
    out.candidatesNotPointed.push(...c.candidatesNotPointed);
    out.unsure.push(...c.unsure.map((u) => ({ ...u, part: part.i })));
    out.overFour.push(...c.overFour.map((o) => ({ ...o, part: part.i })));
    out.failures.push(...c.failures.map((f) => ({ ...f, part: part.i })));
  }
  return out;
}

/**
 * Merge one repair answer in code: drop the pointers the failures name (by list and index), then append the repair's
 * lists. A failure with index -1 (a whole list or the answer refused) drops that whole list.
 */
export function mergeRepair(first: unknown, failures: ReadonlyArray<Pick<RcFailure, 'list' | 'index'>>, repair: unknown): unknown {
  const base: Record<string, unknown> = isObj(first) ? { ...first } : {};
  const add: Record<string, unknown> = isObj(repair) ? repair : {};
  for (const list of ANSWER_LISTS) {
    const fs = failures.filter((f) => f.list === list);
    const whole = fs.some((f) => f.index === -1) || !isObj(first);
    const drop = new Set(fs.map((f) => f.index));
    const had = Array.isArray(base[list]) && !whole ? (base[list] as unknown[]).filter((_, j) => !drop.has(j)) : [];
    const more = Array.isArray(add[list]) ? (add[list] as unknown[]) : [];
    if (base[list] === undefined && add[list] === undefined) continue;
    base[list] = [...had, ...more];
  }
  for (const k of Object.keys(base)) if (!(ANSWER_LISTS as readonly string[]).includes(k)) delete base[k];
  return base;
}
