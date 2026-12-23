import { seededRandom, seededShuffle, TASK_MAX, READER_SEED } from '../project-reasoner/handbook/prompts.js';
import { nearNames, normName, type RoleData } from './facts.js';
import type { Compiled, KeptLevel, KeptNeed, MentionRow } from './compile.js';
import type { TaskRows } from './rules.js';
import type { PinnedBrief } from './units.js';

/**
 * the blind reader. Zero-model: code builds the rows and reads the answers; the orchestrator runs each batch as its
 * own ACP turn in a new empty folder, three times (reads 1-3, the same task bytes).
 *
 * Rows (code-made, fixed templates; every row carries the whole brief as context, E7):
 *   need:    "In the brief '<brief>': the part '<unit>' needs the skill '<name>', which the framework describes as:
 *             '<description>'"; for a skill whose description is empty, "…, which the framework gives no description
 *             for; its level texts are: Awareness: '…'; Working: '…'; …" (every non-empty level text, labelled).
 *   level:   "In the brief '<brief>': the words '<span>' ask for the level '<Lv>' of the skill '<name>': '<level text>'"
 *   mention: "In this brief, the words '<span>' name the technology '<primary name as the source writes it>'." (E2; the
 *             brief is given in the row's lead-in.)
 * Decoys:
 *   - skill decoys (R4): two per need, the same unit with a skill drawn by the seed from the held skills that share no
 *     holder ROLE with the claimed skill and that the formalizer pointed at for no unit. A read's batch is INVALID only
 *     when EVERY skill decoy in it gets "yes". A skill decoy with "yes" in 2 of 3 reads is printed as "a possible need
 *     nobody pointed at"; no rule uses it.
 *   - mention decoy (E2, R4): the same span with another tech drawn by the seed, never one that shares a name, an alias
 *     or a near_name with the resolved tech. Strict: "no" in EVERY read.
 *   - level decoy (E3, R4): the same skill at the level two away. Strict: "no" in EVERY read.
 * Three reads (D4): a row is kept only on 2 of 3 "yes". A read with no answer or an INVALID batch: nothing of that batch
 * is kept. Only kept needs become `task_needs`; a level becomes `task_level` only when its need was kept; only kept
 * mentions become `task_touches`.
 */

export const READS = 3;
export type ReaderAnswer = 'yes' | 'no' | 'unclear';
const ANSWERS: readonly string[] = ['yes', 'no', 'unclear'];

export type RowKind = 'need' | 'level' | 'mention';
export type DecoyKind = 'skill_decoy' | 'mention_decoy' | 'level_decoy';
export interface ReaderItem {
  key: string;
  role: 'row' | 'decoy';
  kind: RowKind;
  why: DecoyKind | '';
  unit: string;
  /** The pointer ref of a row (need/level/mention); for a decoy, the ref of the row it shadows. */
  ref: string;
  /** For a skill decoy: the decoy skill id. */
  skill?: string;
  text: string;
}
export interface ReaderRow extends ReaderItem { rowId: string }
export interface ReaderBatch { k: number; task: string; rows: ReaderRow[] }
export interface ReaderPlan { seed: number; batches: ReaderBatch[] }

const skillName = (d: RoleData, id: string): string => d.skills.get(id)?.name ?? id.replace(/^ddat:/, '');

/** §14: the need-row tail of a skill: its description, or (empty description) every non-empty level text, labelled. */
export function skillClause(d: RoleData, id: string): { form: 'description' | 'level_texts'; text: string } {
  const s = d.skills.get(id);
  if (!s) throw new Error(`reader: unknown skill ${id}`);
  if (s.description.quote !== '') return { form: 'description', text: `which the framework describes as: '${s.description.quote}'` };
  const lv = s.levels.filter((l) => l.src.quote !== '');
  return { form: 'level_texts', text: `which the framework gives no description for; its level texts are: ${lv.map((l) => `${l.level}: '${l.src.quote}'`).join('; ')}` };
}

const lead = (brief: PinnedBrief): string => `In the brief '${brief.text}': `;
const unitText = (brief: PinnedBrief, unit: string): string => brief.units.find((u) => u.id === unit)?.text ?? unit;

export const needRowText = (d: RoleData, brief: PinnedBrief, unit: string, skill: string): string =>
  `${lead(brief)}the part '${unitText(brief, unit)}' needs the skill '${skillName(d, skill)}', ${skillClause(d, skill).text}`;

export const levelRowText = (d: RoleData, brief: PinnedBrief, span: string, skill: string, level: string): string => {
  const t = d.skills.get(skill)?.levels.find((l) => l.level === level)?.src.quote ?? '';
  return `${lead(brief)}the words '${span}' ask for the level '${level}' of the skill '${skillName(d, skill)}': '${t}'`;
};

/** The primary name of a tech as its first source entry writes it. */
export const techPrimaryName = (d: RoleData, tech: string): string => d.techs.get(tech)?.[0]?.primaries[0]?.name ?? tech.replace(/^tech:/, '');

export const mentionRowText = (brief: PinnedBrief, span: string, techName: string): string =>
  `In this brief ('${brief.text}'), the words '${span}' name the technology '${techName}'.`;

/** A small string hash, so each pointer draws its decoys from its own seeded stream. */
function hashKey(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** The roles (not role levels) that hold each skill. */
function holderRoles(d: RoleData): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const f of d.byRel.get('has_skill') ?? []) {
    const s = String(f.args[1]);
    if (!m.has(s)) m.set(s, new Set());
    m.get(s)!.add(String(f.args[0]).split('/')[0]!);
  }
  return m;
}

/** The pool of decoy skills of one need: held, sharing no holder role with it, pointed at by the formalizer for no unit. */
export function skillDecoyPool(d: RoleData, skill: string, pointed: ReadonlySet<string>): string[] {
  const h = holderRoles(d);
  const mine = h.get(skill) ?? new Set<string>();
  return d.held.filter((s) => s !== skill && !pointed.has(s) && ![...(h.get(s) ?? [])].some((r) => mine.has(r))).sort();
}

/** E2 + R4: the pool of decoy techs of one mention: every tech sharing no name, alias or near_name with the resolved one. */
export function mentionDecoyPool(d: RoleData, tech: string): string[] {
  const names = (t: string): Set<string> => new Set((d.techs.get(t) ?? []).flatMap((e) => [...e.primaries, ...e.aliases].map((x) => x.norm)));
  const mine = [...names(tech)];
  const near = new Set(nearNames(d, tech).map((x) => d.entries.find((e) => e.id === x.entry)?.tech ?? ''));
  // E6 both ways: a whole run of `-` tokens of one name inside the other
  const within = (a: string, b: string): boolean => `-${a}-`.includes(`-${b}-`);
  return [...d.techs.keys()].filter((t) => t !== tech && !near.has(t) && ![...names(t)].some((n) => mine.some((m) => within(m, n) || within(n, m)))).sort();
}

/** The level two away (rank k -> k+2, else k-2); with four levels one always exists. */
export function levelDecoy(levels: readonly string[], level: string): string | null {
  const k = levels.indexOf(level);
  if (k < 0) return null;
  return levels[k + 2] ?? levels[k - 2] ?? null;
}

/** The reader items: every compiled need, level and mention, then their decoys. */
export function readerItems(d: RoleData, brief: PinnedBrief, c: Pick<Compiled, 'needs' | 'levels' | 'mentions'>, seed: number = READER_SEED): ReaderItem[] {
  const items: ReaderItem[] = [];
  // `c` is the MERGED answer of all parts, so the pool leaves out every part's candidates.
  const pointed = new Set(c.needs.map((n) => n.skill));
  const pointedFor = (_n: KeptNeed): ReadonlySet<string> => pointed;
  for (const n of c.needs) {
    items.push({ key: n.ref, role: 'row', kind: 'need', why: '', unit: n.unit, ref: n.ref, text: needRowText(d, brief, n.unit, n.skill) });
    const pool = seededShuffle(skillDecoyPool(d, n.skill, pointedFor(n)), (seed ^ hashKey(n.ref)) >>> 0).slice(0, 2);
    for (const s of pool) items.push({ key: `decoy:skill:${n.ref}:${s}`, role: 'decoy', kind: 'need', why: 'skill_decoy', unit: n.unit, ref: n.ref, skill: s, text: needRowText(d, brief, n.unit, s) });
  }
  for (const l of c.levels) {
    items.push({ key: l.ref, role: 'row', kind: 'level', why: '', unit: l.unit, ref: l.ref, text: levelRowText(d, brief, l.span, l.skill, l.level) });
    const lv = levelDecoy(d.levels, l.level);
    if (lv) items.push({ key: `decoy:level:${l.ref}:${lv}`, role: 'decoy', kind: 'level', why: 'level_decoy', unit: l.unit, ref: l.ref, text: levelRowText(d, brief, l.span, l.skill, lv) });
  }
  for (const m of c.mentions) {
    items.push({ key: m.ref, role: 'row', kind: 'mention', why: '', unit: m.unit, ref: m.ref, text: mentionRowText(brief, m.span, techPrimaryName(d, m.tech)) });
    const pool = mentionDecoyPool(d, m.tech);
    if (pool.length) {
      const pick = pool[Math.floor(seededRandom((seed ^ hashKey(m.ref)) >>> 0)() * pool.length)]!;
      items.push({ key: `decoy:mention:${m.ref}:${pick}`, role: 'decoy', kind: 'mention', why: 'mention_decoy', unit: m.unit, ref: m.ref, text: mentionRowText(brief, m.span, techPrimaryName(d, pick)) });
    }
  }
  return items;
}

const READER_HEAD = [
  'You are a careful, independent reader. Each row below quotes one short work brief, then states one claim about it: that a',
  'part of the brief needs a skill of the UK DDaT Capability Framework (with the framework\'s own words for that skill), that some',
  'words of the brief ask for a level of a skill (with the framework\'s text for that level), or that some words of the brief',
  'name a technology. Judge each row alone, from the brief and the quoted framework text only.',
  'For each row answer:',
  '- "yes": the brief clearly calls for this (the skill is needed for that part; the words ask for that level; the words name',
  '  that technology);',
  '- "no": it does not, or it says something else;',
  '- "unclear": you cannot tell from the row alone.',
  'Use no file, no tool and no other text: the rows are all you need.',
].join('\n');
const READER_TAIL = [
  'End your reply with ONE fenced ```json block, the LAST thing in your reply, mapping EVERY row id above to "yes", "no" or',
  '"unclear", for example { "r001": "yes", "r002": "no" }.',
].join('\n');

const readerTask = (rows: readonly ReaderRow[], k: number, of: number): string =>
  [READER_HEAD, '', `Rows (batch ${k} of ${of}):`, ...rows.map((r) => `${r.rowId}: ${r.text}`), '', READER_TAIL].join('\n') + '\n';

/** The reader plan: items sorted by key, shuffled with the seed, numbered r001…, packed under the limit (19,000). */
export function readerPlan(d: RoleData, brief: PinnedBrief, c: Pick<Compiled, 'needs' | 'levels' | 'mentions'>, seed: number = READER_SEED, max: number = TASK_MAX): ReaderPlan {
  const sorted = readerItems(d, brief, c, seed).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const rows: ReaderRow[] = seededShuffle(sorted, seed).map((x, i) => ({ ...x, rowId: `r${String(i + 1).padStart(3, '0')}` }));
  const packs: ReaderRow[][] = [];
  let acc: ReaderRow[] = [];
  for (const r of rows) {
    if (acc.length && readerTask([...acc, r], 99, 99).length > max) { packs.push(acc); acc = []; }
    acc.push(r);
  }
  if (acc.length) packs.push(acc);
  return { seed, batches: packs.map((p, i) => ({ k: i + 1, rows: p, task: readerTask(p, i + 1, packs.length) })) };
}

/** A batch with no decoy, or a batch task over the limit, is a harness fault (reported; never reshuffled by hand). */
export function planFaults(plan: ReaderPlan, max: number = TASK_MAX): string[] {
  const out: string[] = [];
  for (const b of plan.batches) {
    if (!b.rows.some((r) => r.role === 'decoy')) out.push(`batch ${b.k} (${b.rows.length} rows) holds no decoy`);
    if (b.task.length > max) out.push(`batch ${b.k} is ${b.task.length} characters, over ${max} (one row cannot fit)`);
  }
  return out;
}

export type BatchRead = { status: 'valid'; answers: Map<string, ReaderAnswer> } | { status: 'invalid'; reasons: string[] };

/** One read of one batch, checked: one object mapping every row id to yes/no/unclear; strict decoys "no"; not EVERY skill decoy "yes". */
export function readBatch(batch: ReaderBatch, value: unknown): BatchRead {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { status: 'invalid', reasons: ['the answer is not one JSON object'] };
  const o = value as Record<string, unknown>;
  const ids = new Set(batch.rows.map((r) => r.rowId));
  const reasons: string[] = [];
  for (const k of Object.keys(o)) if (!ids.has(k)) reasons.push(`"${k}" is not a row id of batch ${batch.k}`);
  const answers = new Map<string, ReaderAnswer>();
  for (const r of batch.rows) {
    const v = o[r.rowId];
    if (v === undefined) reasons.push(`no answer for ${r.rowId}`);
    else if (typeof v !== 'string' || !ANSWERS.includes(v)) reasons.push(`${r.rowId}: ${JSON.stringify(v)} is not yes, no or unclear`);
    else answers.set(r.rowId, v as ReaderAnswer);
  }
  if (reasons.length) return { status: 'invalid', reasons };
  const strict = batch.rows.filter((r) => (r.why === 'mention_decoy' || r.why === 'level_decoy') && answers.get(r.rowId) !== 'no');
  for (const r of strict) reasons.push(`decoy ${r.rowId} (${r.why}) got "${answers.get(r.rowId)}", not "no"`);
  const skillDecoys = batch.rows.filter((r) => r.why === 'skill_decoy');
  const allYes = skillDecoys.length > 0 && skillDecoys.every((r) => answers.get(r.rowId) === 'yes');
  if (allYes) reasons.push(`every skill decoy (${skillDecoys.length}) got "yes": a yes-sayer`);
  if (reasons.length) return { status: 'invalid', reasons };
  return { status: 'valid', answers };
}

export interface ReaderOutcome {
  /** Refs of the kept rows (2 of 3 "yes"). */
  kept: string[];
  /** Rows not kept, with their three answers. */
  removed: Array<{ ref: string; unit: string; kind: RowKind; rowId: string; k: number; answers: ReaderAnswer[]; text: string }>;
  /** Skill decoys with "yes" in 2 of 3 reads: "a possible need nobody pointed at" (no rule uses it). */
  possibleNeeds: Array<{ unit: string; skill: string; answers: ReaderAnswer[] }>;
  invalid: Array<{ k: number; read: number; reasons: string[] }>;
  missing: Array<{ k: number; read: number }>;
  /** The three answers of every row (not decoy) of a fully read batch, by ref. */
  votes: Record<string, ReaderAnswer[]>;
}

/** Keep on more than half "yes" (2 of 3, D4). */
export const keepOn = (votes: readonly ReaderAnswer[]): boolean => 2 * votes.filter((v) => v === 'yes').length > votes.length;

/** Apply the three reads. `reads[j]` maps batch k to the parsed answer of read j+1 (undefined: that read is missing). */
export function applyReader(plan: ReaderPlan, reads: ReadonlyArray<ReadonlyMap<number, unknown> | undefined>): ReaderOutcome {
  const out: ReaderOutcome = { kept: [], removed: [], possibleNeeds: [], invalid: [], missing: [], votes: {} };
  for (const b of plan.batches) {
    const valid: Array<Map<string, ReaderAnswer>> = [];
    for (let j = 1; j <= READS; j++) {
      const m = reads[j - 1];
      if (m === undefined || !m.has(b.k)) { out.missing.push({ k: b.k, read: j }); continue; }
      const r = readBatch(b, m.get(b.k));
      if (r.status === 'invalid') { out.invalid.push({ k: b.k, read: j, reasons: r.reasons }); continue; }
      valid.push(r.answers);
    }
    if (valid.length < READS) continue; // nothing of a batch is kept on fewer than 3 valid reads
    for (const r of b.rows) {
      const votes = valid.map((m) => m.get(r.rowId)!);
      if (r.role === 'decoy') {
        if (r.why === 'skill_decoy' && keepOn(votes)) out.possibleNeeds.push({ unit: r.unit, skill: r.skill!, answers: votes });
        continue;
      }
      out.votes[r.ref] = votes;
      if (keepOn(votes)) out.kept.push(r.ref);
      else out.removed.push({ ref: r.ref, unit: r.unit, kind: r.kind, rowId: r.rowId, k: b.k, answers: votes, text: r.text });
    }
  }
  return out;
}

export interface KeptRows {
  rows: TaskRows[];
  keptNeeds: KeptNeed[];
  keptLevels: KeptLevel[];
  keptMentions: MentionRow[];
  /** Levels whose row was kept but whose need was removed: no `task_level` (R3). */
  levelsWithoutNeed: KeptLevel[];
}

/** Only kept rows become `task_needs` / `task_level` / `task_touches`; a candidate_not_pointed never does. */
export function keptTaskRows(brief: PinnedBrief, c: Compiled, o: Pick<ReaderOutcome, 'kept'>): KeptRows {
  const kept = new Set(o.kept);
  const keptNeeds = c.needs.filter((n) => kept.has(n.ref));
  const needKey = new Set(keptNeeds.map((n) => `${n.unit}\u0000${n.skill}`));
  const keptLevelRows = c.levels.filter((l) => kept.has(l.ref));
  const keptLevels = keptLevelRows.filter((l) => needKey.has(`${l.unit}\u0000${l.skill}`));
  const levelsWithoutNeed = keptLevelRows.filter((l) => !needKey.has(`${l.unit}\u0000${l.skill}`));
  const keptMentions = c.mentions.filter((m) => kept.has(m.ref));
  const rows: TaskRows[] = brief.units.map((u) => ({
    task: u.id,
    needs: keptNeeds.filter((n) => n.unit === u.id).map((n) => n.skill),
    levels: keptLevels.filter((l) => l.unit === u.id).map((l) => ({ skill: l.skill, level: l.level })),
    touches: [...new Set(keptMentions.filter((m) => m.unit === u.id).map((m) => m.tech))],
  }));
  return { rows, keptNeeds, keptLevels, keptMentions, levelsWithoutNeed };
}

/** Normalised-name helper for tests and the card: are two mentions the same words? */
export const sameWords = (a: string, b: string): boolean => normName(a) === normName(b);
