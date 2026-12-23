import { NOT_VALID_JSON, STACK_LIMITS } from './stack.js';
import { nearNames, ONET_SCOPE_PREFIX, techLabel, type RoleData, type Src } from './facts.js';
import { evaluateTask, explain, roleWitness, rows, type TaskEval, type TaskRows, type Why } from './rules.js';
import type { StackRead } from './stack.js';

/**
 * The per-task card (E4, R5, m6, m7, m9, E12). The seam for B2: `buildCard` takes the KEPT `task_needs` /
 * `task_level` / `task_touches` rows (plus the gap lists the formalizer and reader stages produce) and returns the card.
 * Role names are printed exactly as the source writes them; role levels in file order; no "lowest sufficient" claim.
 */

export type GapKind =
  | 'skill_gap' | 'tech_gap' | 'unresolved_mention' | 'ambiguous_mention' | 'unresolved_name' | 'ambiguous_name' | 'no_need_no_mention'
  | 'unsure' | 'reader_removed' | 'need_refused_over_4' | 'unknown' | 'need_not_chosen';
export interface Gap { kind: GapKind; task?: string; subject: string; reason: string; why?: Why | null; near?: string[] }

export interface CardInput {
  units: Array<{ id: string; text: string }>;
  rows: TaskRows[];
  unresolvedMentions?: Array<{ unit: string; span: string }>;
  ambiguousMentions?: Array<{ unit: string; span: string; techs: string[] }>;
  /** `part` (S3, review minor 2): the formalizer part that said it; `cut`: the text was cut at 100 characters. */
  unsure?: Array<{ unit: string; about: string; part?: number; P?: number; cut?: boolean }>;
  readerRemoved?: Array<{ unit: string; what: string; answers: string[] }>;
  /**
   * Review B1 point 4 (R5 positive task leaves): one line per kept need, level and mention, under its task: who pointed
   * it (formalizer part i) and the reader's three answers; a mention also says primary or alias. Built by the caller.
   */
  taskLeaves?: Array<{ unit: string; line: string }>;
  stack?: StackRead;
  cap?: number;
  /**
   * §16.1 S4 (B3): units whose skills answer is `unknown` before any evaluation (for example "unknown: too many
   * candidates"). Their needs are not evaluated; their mentions still are. Never a gap, never a partial list.
   */
  unknownSkills?: Array<{ unit: string; reason: string }>;
}

export interface TaskCard {
  task: string;
  text: string;
  answer: 'one_role' | 'split' | 'unknown' | 'no_needs';
  unknown?: string;
  /** `witness` (review B1): for one role level, the proof of `meets` for every need, down to its `has_skill` cell. */
  roles: Array<{ role: string; levels: string[]; why: Why | null; witness: ReturnType<typeof roleWitness> }>;
  /** `first` (review B1): the first `has_skill` row in file order that backs the line, and how many more do. */
  covers: Array<{ skill: string; roles: string[]; onlyHolder: boolean; first?: Src; more: number }>;
  levelNotStated: Array<{ skill: string; question: string }>;
  /** `first` (review B1): the first `uses_tech` row in file order, and how many more there are. */
  techUsers: Array<{ tech: string; inScope: string[]; outsideCount: number; first?: Src; more: number }>;
  eval: TaskEval;
}

export interface Card { tasks: TaskCard[]; gaps: Gap[]; notes: string[]; lines: string[] }

export const LEVEL_QUESTION = 'the brief does not say how deep; answered at the lowest level';
export const TWO_SYSTEMS_NOTE = 'DDaT roles have skills and no tech; O*NET occupations have tech and no DDaT skills; no sourced crosswalk links them, so they are kept apart.';
export const RANK_NOTE = 'level order is the skills.csv column order (Awareness, Working, Practitioner, Expert); that it is ascending is our reading.';

const strip = (id: string): string => id.replace(/^ddat:/, '');

export function buildCard(d: RoleData, input: CardInput): Card {
  const gaps: Gap[] = [];
  const tasks: TaskCard[] = [];
  const holdersOf = new Map<string, Set<string>>();
  for (const f of d.byRel.get('has_skill') ?? []) {
    const s = String(f.args[1]);
    if (!holdersOf.has(s)) holdersOf.set(s, new Set());
    holdersOf.get(s)!.add(String(f.args[0]).split('/')[0]!);
  }
  const roleOfLevel = new Map((d.byRel.get('role_level') ?? []).map((f) => [String(f.args[1]), String(f.args[0])]));
  const levelOrder = new Map((d.byRel.get('role_level') ?? []).map((f, i) => [String(f.args[1]), i]));
  const byUnit = new Map(input.rows.map((r) => [r.task, r]));
  const unknownOf = new Map((input.unknownSkills ?? []).map((x) => [x.unit, x.reason]));
  for (const u of input.units) {
    const given = byUnit.get(u.id);
    const uk = unknownOf.get(u.id);
    if (uk === undefined && (!given || (given.needs.length === 0 && given.touches.length === 0))) {
      gaps.push({ kind: 'no_need_no_mention', task: u.id, subject: u.text, reason: 'no kept need and no kept mention: the data says nothing for this part' });
      continue;
    }
    const base: TaskRows = given ?? { task: u.id, needs: [], levels: [], touches: [] };
    const r: TaskRows = uk === undefined ? base : { ...base, needs: [], levels: [] };
    const ev = evaluateTask(d, r, { cap: input.cap });
    for (const s of ev.refusedNeeds) gaps.push({ kind: 'need_refused_over_4', task: u.id, subject: strip(s), reason: 'need refused: over 4' });
    const card: TaskCard = { task: u.id, text: u.text, answer: 'no_needs', roles: [], covers: [], levelNotStated: [], techUsers: [], eval: ev };
    const sk = ev.skill;
    if (uk !== undefined) {
      card.answer = 'unknown';
      card.unknown = uk;
      gaps.push({ kind: 'unknown', task: u.id, subject: 'skills', reason: `${uk}: never a gap, never a partial list` });
    } else if (sk && sk.status === 'unknown') {
      card.answer = 'unknown';
      card.unknown = sk.reason;
      gaps.push({ kind: 'unknown', task: u.id, subject: 'skills', reason: `${sk.reason} (${sk.facts} facts, ${sk.steps} steps): never a gap, never a partial list` });
    } else if (sk) {
      for (const [, s, l] of rows(sk, 'skill_gap')) {
        gaps.push({ kind: 'skill_gap', task: u.id, subject: `${strip(String(s))} at ${l}`, reason: 'no sourced role level holds this skill at this level', why: explain(d, sk, 'skill_gap', [u.id, s!, l!]) });
      }
      const oneRole = rows(sk, 'one_role').length > 0;
      card.answer = oneRole ? 'one_role' : rows(sk, 'split').length > 0 ? 'split' : 'no_needs';
      if (oneRole) {
        const can = rows(sk, 'can_do').map(([rl]) => String(rl)).sort((a, b) => (levelOrder.get(a) ?? 0) - (levelOrder.get(b) ?? 0));
        const byRole = new Map<string, string[]>();
        for (const rl of can) { const r0 = roleOfLevel.get(rl)!; if (!byRole.has(r0)) byRole.set(r0, []); byRole.get(r0)!.push(strip(rl).slice(strip(r0).length + 1)); }
        for (const [r0, levels] of byRole) card.roles.push({ role: strip(r0), levels, why: explain(d, sk, 'role_can', [r0, u.id]), witness: roleWitness(d, sk, r0, u.id) });
      }
      const cov = new Map<string, string[]>();
      for (const [r0, , s] of rows(sk, 'covers')) { const k = String(s); if (!cov.has(k)) cov.set(k, []); if (!cov.get(k)!.includes(strip(String(r0)))) cov.get(k)!.push(strip(String(r0))); }
      for (const [s, roles] of cov) {
        // Review B1 point 3: the has_skill rows of the role levels that meet this need, in file order.
        const rls = new Set(rows(sk, 'meets').filter((m) => m[1] === u.id && m[2] === s).map((m) => String(m[0])));
        const backing = (d.byRel.get('has_skill') ?? []).filter((f) => f.args[1] === s && rls.has(String(f.args[0])));
        card.covers.push({ skill: strip(s), roles, onlyHolder: (holdersOf.get(s)?.size ?? 0) === 1, ...(backing[0] ? { first: backing[0].src } : {}), more: Math.max(0, backing.length - 1) });
      }
      for (const [, s] of rows(sk, 'level_not_stated')) card.levelNotStated.push({ skill: strip(String(s)), question: LEVEL_QUESTION });
    }
    const te = ev.tech;
    if (te && te.status === 'unknown') {
      gaps.push({ kind: 'unknown', task: u.id, subject: 'tech', reason: `${te.reason} (${te.facts} facts, ${te.steps} steps)` });
    } else if (te) {
      for (const [, n] of rows(te, 'tech_gap')) {
        const near = nearNames(d, String(n)).filter((x) => x.source === 'onet-31.0').map((x) => x.name);
        gaps.push({ kind: 'tech_gap', task: u.id, subject: techLabel(d, String(n)), reason: 'no O*NET occupation lists this tech', why: explain(d, te, 'tech_gap', [u.id, n!]), near });
      }
      const users = new Map<string, string[]>();
      for (const [c, , n] of rows(te, 'tech_user')) { const k = String(n); if (!users.has(k)) users.set(k, []); users.get(k)!.push(String(c)); }
      for (const [n, cs] of users) {
        const uniq = [...new Set(cs)].sort();
        const inScope = uniq.filter((c) => c.startsWith(`onet:${ONET_SCOPE_PREFIX}`));
        const backing = (d.byRel.get('uses_tech') ?? []).filter((f) => f.args[1] === n);
        card.techUsers.push({ tech: n, inScope, outsideCount: uniq.length - inScope.length, ...(backing[0] ? { first: backing[0].src } : {}), more: Math.max(0, backing.length - 1) });
      }
    }
    tasks.push(card);
  }
  for (const m of input.unresolvedMentions ?? []) gaps.push({ kind: 'unresolved_mention', task: m.unit, subject: m.span, reason: 'no source lists this as a primary name or an alias' });
  for (const m of input.ambiguousMentions ?? []) gaps.push({ kind: 'ambiguous_mention', task: m.unit, subject: m.span, reason: `aliases of more than one tech: ${m.techs.join(', ')}` });
  for (const m of input.unsure ?? []) {
    // `task` stays the unit id (gaps are filtered by task); the part number leads the subject: "GAP unsure u1 (part 2 of 4) …".
    const where = m.part === undefined ? '' : `(part ${m.part}${m.P ? ` of ${m.P}` : ''}) `;
    gaps.push({ kind: 'unsure', task: m.unit, subject: `${where}${m.about}${m.cut ? ' [cut at 100]' : ''}`, reason: 'the formalizer was unsure' });
  }
  for (const m of input.readerRemoved ?? []) gaps.push({ kind: 'reader_removed', task: m.unit, subject: m.what, reason: `removed by the reader (${m.answers.join(', ')})` });
  if (input.stack) {
    const n = input.stack.unresolved.length;
    if (n > 0) gaps.push({ kind: 'unresolved_name', subject: `${n} repository name(s)`, reason: `no source knows these names: ${input.stack.unresolved.map((x) => `${x.name} (${x.file})`).join(', ')}` });
    // Review M4: an ambiguous repository name is a stated gap, as an ambiguous brief mention is (E2).
    const a = input.stack.ambiguousNames;
    if (a.length > 0) gaps.push({ kind: 'ambiguous_name', subject: `${a.length} repository name(s)`, reason: `aliases of more than one tech, none used: ${a.map((x) => `${x.name} (${x.file}) -> ${x.techs.join(' | ')}`).join(', ')}` });
  }
  const notes = [TWO_SYSTEMS_NOTE, RANK_NOTE];
  return { tasks, gaps, notes, lines: renderCard(d, tasks, gaps, notes, input.stack, input.taskLeaves) };
}

/**
 * Review M4: the repository stack block. The PARTIAL line first (live check 2026-11-24: the walk stopped at the file
 * limit; a partial stack must say so), then the counts, the uses grouped per tech (E10: primary, alias, filename or
 * extension; first file), the ambiguous extensions counted per extension, and the manifests that did not parse.
 */
export function stackLines(d: RoleData, stack: StackRead): string[] {
  const out: string[] = [];
  if (stack.truncated) out.push(`GAP stack_truncated: the walk stopped at ${STACK_LIMITS.files} files (${stack.skipped.filter((x) => x.why.startsWith('over ') && x.why.endsWith(' files')).length} files not read); this stack is PARTIAL, not the whole repository`);
  const invalid = stack.skipped.filter((x) => x.why === NOT_VALID_JSON);
  out.push(`stack: ${stack.files} files read, ${stack.uses.length} uses, ${stack.unresolved.length} unresolved names, ${stack.ambiguousNames.length} ambiguous names, ${stack.extAmbiguous.length} files with an ambiguous extension, ${stack.skipped.length} skipped`);
  const byTech = new Map<string, { files: Set<string>; how: Set<string>; first: string }>();
  for (const u of stack.uses) {
    let g = byTech.get(u.tech);
    if (!g) { g = { files: new Set(), how: new Set(), first: u.file }; byTech.set(u.tech, g); }
    g.files.add(u.file);
    g.how.add(u.how);
  }
  for (const [tech, g] of byTech) out.push(`  stack tech ${techLabel(d, tech)}: ${g.files.size} file(s), by ${[...g.how].join(' | ')}, first: ${g.first}`);
  const perExt = new Map<string, number>();
  for (const x of stack.extAmbiguous) perExt.set(x.ext, (perExt.get(x.ext) ?? 0) + 1);
  if (perExt.size) out.push(`  stack ambiguous extensions (more than one Linguist language; no use made): ${[...perExt].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([e, n]) => `${e} ${n.toLocaleString('en-US')}`).join('; ')}`);
  if (invalid.length) out.push(`  GAP stack_manifest_invalid ${invalid.length} file(s) did not parse, no names read from them: ${invalid.map((x) => `${x.path} (${x.why})`).join(', ')}`);
  return out;
}

const srcText = (s: Src): string => `"${s.quote}" (${s.source} ${s.locator})`;

export function renderCard(d: RoleData, tasks: TaskCard[], gaps: Gap[], notes: string[], stack?: StackRead, taskLeaves: Array<{ unit: string; line: string }> = []): string[] {
  const out: string[] = [];
  const quoteLines = (w: Why | null | undefined, ind: string): void => {
    for (const l of w?.leaves ?? []) {
      if (l.kind === 'source') out.push(`${ind}${l.rel}: ${srcText(l.src)}`);
      else if (l.kind === 'absent') out.push(`${ind}${l.words}`);
    }
  };
  for (const t of tasks) {
    out.push(`task ${t.task}: "${t.text}"`);
    // Review B1 point 4: the kept rows of this task with the reader's three answers (R5 positive task leaves).
    for (const l of taskLeaves.filter((x) => x.unit === t.task)) out.push(`  ${l.line}`);
    const tg = gaps.filter((g) => g.task === t.task && g.kind === 'skill_gap');
    for (const g of tg) { out.push(`  GAP skill_gap ${g.subject}: ${g.reason}`); quoteLines(g.why, '    '); }
    if (t.answer === 'unknown') out.push(`  ${t.unknown}`);
    const lowest = t.levelNotStated.length > 0 ? ' (at the lowest level where the brief states none)' : '';
    if (t.answer === 'one_role') {
      for (const r of t.roles) {
        out.push(`  role ${r.role}: levels ${r.levels.join(', ')}: holds every needed skill at the needed level${lowest}`);
        quoteLines(r.why, '    ');
        // Review B1 point 2: the positive witness, one has_skill cell per need, for one named role level.
        if (r.witness) {
          out.push(`    witness: role level ${strip(r.witness.roleLevel)} meets every need:`);
          for (const m of r.witness.meets) for (const l of m.why.leaves) if (l.kind === 'source' && l.rel === 'has_skill') out.push(`      ${strip(m.skill)}: has_skill ${srcText(l.src)}`);
        }
      }
    }
    if (t.answer === 'split' || tg.length > 0) {
      if (t.answer === 'split') out.push('  no single role holds all of this');
      for (const c of t.covers) {
        out.push(`  ${c.skill}: ${c.roles.join(', ')}${c.onlyHolder ? ' (only holder of this skill)' : ''}`);
        if (c.first) out.push(`    has_skill ${srcText(c.first)}${c.more ? `; ${c.more} more row(s) back this line` : ''}`);
      }
    }
    for (const q of t.levelNotStated) out.push(`  QUESTION ${q.skill}: ${q.question}`);
    for (const u of t.techUsers) {
      out.push(`  tech ${techLabel(d, u.tech)}: used by ${u.inScope.length} occupation(s) in 15-12 (${u.inScope.map((c) => `${c.slice(5)} ${d.onetTitles.get(c.slice(5)) ?? ''}`.trim()).join('; ')}); ${u.outsideCount} outside`);
      if (u.first) out.push(`    uses_tech ${srcText(u.first)}${u.more ? `; ${u.more} more row(s)` : ''}`);
    }
    for (const g of gaps.filter((x) => x.task === t.task && x.kind === 'tech_gap')) {
      out.push(`  GAP tech_gap ${g.subject}: ${g.reason}`);
      quoteLines(g.why, '    ');
      if (g.near && g.near.length) out.push(`    names in O*NET that contain this one, NOT merged: ${g.near.join('; ')}`);
    }
  }
  for (const g of gaps.filter((x) => x.kind !== 'skill_gap' && x.kind !== 'tech_gap')) out.push(`GAP ${g.kind}${g.task ? ` ${g.task}` : ''} ${g.subject}: ${g.reason}`);
  if (stack) out.push(...stackLines(d, stack));
  out.push(...notes.map((n) => `note: ${n}`));
  return out;
}
