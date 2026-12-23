import { DDAT_HEADERS } from '../procedure-seed/ddat.js';
import { readPinned } from '../procedure-seed/files.js';
import { checkLicenceGate, licenceRecordFor } from '../procedure-seed/licences.js';
import { EXPLORE_SOURCE, exploreInput, LINGUIST_SOURCE, linguistInput, parsedFromLibrary, type MemberLibrary } from '../procedure-seed/member-library.js';
import { ONET_HEADERS, ONET_MORE_HEADERS } from '../procedure-seed/onet.js';
import { REAL_DDAT_PINS, REAL_ONET_MORE_PINS, REAL_ONET_PINS } from '../procedure-seed/pins.js';
import { convertCsv, type ConvertedCsv } from '../procedure-seed/records.js';
import type { SeedSource } from '../procedure-seed/types.js';
import type { ParsedFile } from '../procedure-seed/yaml-subset.js';

/**
 * role-capability facts. Every fact is `{rel, args, src: {source, locator, quote}}`; the quote is the stored record's
 * cell or value, and `verifyQuote` re-reads it from the records it came from. Data comes only from procedure-seed's
 * converters (`convertCsv`) and its YAML-subset readers (through `linguistInput` / `exploreInput` or an opened member
 * library). Nothing here is a hand list: level names come from the skills.csv header, the 15-12 scope from the SOC
 * code.
 */

export const DDAT = 'ddat-framework-2026-11-24';
export const ONET = 'onet-31.0';
/** D2: the dataset's own SOC minor group "Computer Occupations". */
export const ONET_SCOPE_PREFIX = '15-12';
/** DDaT's value for an unused role level / skill level. */
export const NOT_IN_USE = 'NOT IN USE';

export interface Src { source: string; locator: string; quote: string }
export type Arg = string | number;
export interface RoleFact { rel: string; args: Arg[]; src: Src }

/** The part of a converted CSV the facts read (a `ConvertedCsv` fits; fixtures build one by hand). */
export type CsvTable = Pick<ConvertedCsv, 'source' | 'relPath' | 'columns' | 'records'>;

export interface SkillInfo {
  id: string;
  name: string;
  description: Src;
  /** The four level texts in header order (the text may be empty). */
  levels: Array<{ level: string; src: Src }>;
}

export interface TechName { name: string; norm: string; src: Src }
export interface TechEntry { id: string; source: string; primaries: TechName[]; aliases: TechName[]; tech: string }
export type Resolution =
  | { kind: 'primary'; tech: string }
  | { kind: 'alias'; tech: string }
  | { kind: 'ambiguous'; techs: string[] }
  | { kind: 'unresolved' };

export interface RoleData {
  facts: RoleFact[];
  byRel: Map<string, RoleFact[]>;
  /** Level names in skills.csv header order (rank 1..4). */
  levels: string[];
  skills: Map<string, SkillInfo>;
  /** Skill ids held by at least one role level (has_skill), in first-seen order. */
  held: string[];
  /** Skill ids in skills.csv held by no role level. */
  unheld: string[];
  /** has_skill rows per skill id (R5: the n of an absent leaf). */
  hasSkillRows: Map<string, number>;
  /** uses_tech rows per tech id (R5). */
  usesTechRows: Map<string, number>;
  onetTitles: Map<string, string>;
  entries: TechEntry[];
  /** tech id -> its entries. */
  techs: Map<string, TechEntry[]>;
  primaryIndex: Map<string, string>;
  aliasIndex: Map<string, Set<string>>;
  /** Linguist extension (as written) -> Linguist tech ids listing it. */
  extensions: Map<string, Set<string>>;
  /** Linguist filename (as written) -> Linguist tech ids listing it. */
  filenames: Map<string, Set<string>>;
  /** Linguist entry counts by extension owner (for the 1,505 / 174 measure). */
  extensionOwners: Map<string, Set<string>>;
  inputs: SourceInputs;
}

export interface SourceInputs {
  roles: CsvTable;
  skills: CsvTable;
  occupations: CsvTable;
  softwareSkills: CsvTable;
  linguist: ParsedFile[];
  explore: ParsedFile[];
}

/** NFC, lowercase, runs of space, `-` and `_` to one `-`. */
export function normName(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/[\s_-]+/g, '-');
}

const fail = (why: string): never => { throw new Error(`role facts: ${why}`); };

function col(t: CsvTable, name: string): number {
  const i = t.columns.findIndex((c) => c.name === name);
  if (i < 0) fail(`${t.relPath} has no column "${name}"`);
  return i;
}

/** CSV locator: the file, the record (`rec`, the line it starts on) and the column index. */
export const csvLocator = (relPath: string, rec: string, ci: number): string => `${relPath}#rec=${rec}&col=${ci}`;
const cellSrc = (t: CsvTable, rec: { rec: string; cells: string[] }, ci: number): Src =>
  ({ source: t.source, locator: csvLocator(t.relPath, rec.rec, ci), quote: rec.cells[ci]! });
/** YAML value locator, the same form as the member library's: `<file>#<start>-<end>`. */
const valueSrc = (source: string, v: { file: string; start: number; end: number; value: string }): Src =>
  ({ source, locator: `${v.file}#${v.start}-${v.end}`, quote: v.value });

export const roleId = (r: string): string => `ddat:${r}`;
export const roleLevelId = (r: string, l: string): string => `ddat:${r}/${l}`;
export const skillId = (s: string): string => `ddat:${s}`;
export const occId = (c: string): string => `onet:${c}`;

export function buildRoleData(inputs: SourceInputs): RoleData {
  const facts: RoleFact[] = [];
  const add = (rel: string, args: Arg[], src: Src): void => { facts.push({ rel, args, src }); };

  // ---- DDaT skills.csv: the level names are the header columns between the description and the roles list.
  const sk = inputs.skills;
  const descCol = col(sk, 'Skill Description');
  const rolesCol = col(sk, 'Roles that require Skill');
  const levelCols = sk.columns.slice(descCol + 1, rolesCol);
  if (levelCols.length !== 4) fail(`skills.csv has ${levelCols.length} level columns, not 4`);
  const levels = levelCols.map((c) => c.name);
  levelCols.forEach((c, k) => {
    const rank = k + 1;
    add('level_rank', [c.name, rank], { source: sk.source, locator: csvLocator(sk.relPath, '1', c.index), quote: c.name });
  });
  const skills = new Map<string, SkillInfo>();
  const nameCol = col(sk, 'Skill Name');
  for (const r of sk.records) {
    const id = skillId(r.cells[nameCol]!);
    if (skills.has(id)) fail(`skills.csv lists ${r.cells[nameCol]} twice`);
    skills.set(id, { id, name: r.cells[nameCol]!, description: cellSrc(sk, r, descCol), levels: levelCols.map((c) => ({ level: c.name, src: cellSrc(sk, r, c.index) })) });
  }

  // ---- DDaT roles.csv.
  const ro = inputs.roles;
  const [cRole, cLevel, cSkill, cSkillLevel] = ['Role', 'Role Level', 'Skill Name', 'Skill Level'].map((n) => col(ro, n)) as [number, number, number, number];
  const seenRole = new Set<string>();
  const seenRL = new Set<string>();
  const held: string[] = [];
  const heldSet = new Set<string>();
  const hasSkillRows = new Map<string, number>();
  for (const r of ro.records) {
    const role = r.cells[cRole]!;
    const level = r.cells[cLevel]!;
    if (!seenRole.has(role)) { seenRole.add(role); add('role', [roleId(role)], cellSrc(ro, r, cRole)); }
    const rl = roleLevelId(role, level);
    if (level !== NOT_IN_USE && !seenRL.has(rl)) { seenRL.add(rl); add('role_level', [roleId(role), rl], cellSrc(ro, r, cLevel)); }
    const lv = r.cells[cSkillLevel]!;
    if (!levels.includes(lv)) continue; // "NOT IN USE" and anything else that is not a header level makes no has_skill
    const s = skillId(r.cells[cSkill]!);
    if (!skills.has(s)) fail(`roles.csv rec ${r.rec}: skill "${r.cells[cSkill]}" is not in skills.csv`);
    add('has_skill', [rl, s, lv], cellSrc(ro, r, cSkillLevel));
    hasSkillRows.set(s, (hasSkillRows.get(s) ?? 0) + 1);
    if (!heldSet.has(s)) { heldSet.add(s); held.push(s); }
  }
  const unheld = [...skills.keys()].filter((s) => !heldSet.has(s));

  // ---- O*NET occupations: role(onet:C) for the 15-12 minor group.
  const oc = inputs.occupations;
  const cCode = col(oc, 'O*NET-SOC Code');
  const cTitle = col(oc, 'Title');
  const onetTitles = new Map<string, string>();
  for (const r of oc.records) {
    onetTitles.set(r.cells[cCode]!, r.cells[cTitle]!);
    if (r.cells[cCode]!.startsWith(ONET_SCOPE_PREFIX)) add('role', [occId(r.cells[cCode]!)], cellSrc(oc, r, cCode));
  }

  // ---- tech entries (E5): O*NET Workplace Example, Linguist key + aliases, explore topic + display_name + aliases.
  const entries: TechEntry[] = [];
  const nm = (name: string, src: Src): TechName => ({ name, norm: normName(name), src });
  const ss = inputs.softwareSkills;
  const [sCode, sEx, sEl, sHot, sDem] = ['O*NET-SOC Code', 'Workplace Example', 'Element Name', 'Hot Technology', 'In Demand'].map((n) => col(ss, n)) as [number, number, number, number, number];
  const onetEntry = new Map<string, TechEntry>();
  for (const r of ss.records) {
    const ex = r.cells[sEx]!;
    if (!onetEntry.has(ex)) {
      const e: TechEntry = { id: `onet-example:${ex}`, source: ONET, primaries: [nm(ex, cellSrc(ss, r, sEx))], aliases: [], tech: '' };
      onetEntry.set(ex, e);
      entries.push(e);
    }
  }
  const linguistEntry = new Map<string, TechEntry>();
  for (const f of inputs.linguist) for (const v of f.values) {
    if (v.key === '') {
      const e: TechEntry = { id: `linguist:${v.owner}`, source: LINGUIST_SOURCE, primaries: [nm(v.value, valueSrc(LINGUIST_SOURCE, v))], aliases: [], tech: '' };
      linguistEntry.set(v.owner, e);
      entries.push(e);
    } else if (v.key === 'aliases') linguistEntry.get(v.owner)?.aliases.push(nm(v.value, valueSrc(LINGUIST_SOURCE, v)));
  }
  // §15 "topic = folder used": the entry is the topic FOLDER (the value records' owner); readExplore refuses a topic
  // that differs from it.
  const exploreEntry = new Map<string, TechEntry>();
  for (const f of inputs.explore) for (const v of f.values) {
    let e = exploreEntry.get(v.owner);
    if (!e) { e = { id: `explore:${v.owner}`, source: EXPLORE_SOURCE, primaries: [], aliases: [], tech: '' }; exploreEntry.set(v.owner, e); entries.push(e); }
    if (v.key === 'topic' || v.key === 'display_name') e.primaries.push(nm(v.value, valueSrc(EXPLORE_SOURCE, v)));
    else if (v.key === 'aliases') e.aliases.push(nm(v.value, valueSrc(EXPLORE_SOURCE, v)));
  }

  // Union-find over equal normalised PRIMARY names only. An alias never merges two entries.
  const parent = entries.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; } return i; };
  const firstByName = new Map<string, number>();
  const mergeNames = (e: TechEntry): TechName[] => e.primaries;
  entries.forEach((e, i) => {
    for (const p of mergeNames(e)) {
      const j = firstByName.get(p.norm);
      if (j === undefined) firstByName.set(p.norm, i); else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, TechEntry[]>();
  entries.forEach((e, i) => { const g = find(i); if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(e); });
  const techs = new Map<string, TechEntry[]>();
  const primaryIndex = new Map<string, string>();
  const aliasIndex = new Map<string, Set<string>>();
  for (const list of groups.values()) {
    const names = list.flatMap((e) => e.primaries.map((p) => p.norm)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const id = `tech:${names[0] ?? list[0]!.id}`;
    if (techs.has(id)) fail(`two tech groups share the id ${id}`);
    techs.set(id, list);
    for (const e of list) {
      e.tech = id;
      for (const p of e.primaries) primaryIndex.set(p.norm, id);
    }
  }
  for (const e of entries) for (const a of e.aliases) {
    if (!aliasIndex.has(a.norm)) aliasIndex.set(a.norm, new Set());
    aliasIndex.get(a.norm)!.add(e.tech);
  }

  // ---- O*NET software_skills.csv: uses_tech (arity 2, R2), tech_flag, tech_category; one per row.
  const usesTechRows = new Map<string, number>();
  for (const r of ss.records) {
    const t = onetEntry.get(r.cells[sEx]!)!.tech;
    const c = occId(r.cells[sCode]!);
    add('uses_tech', [c, t], cellSrc(ss, r, sEx));
    add('tech_flag', [c, t, r.cells[sHot]!, r.cells[sDem]!], cellSrc(ss, r, sHot));
    add('tech_category', [t, `onet-cat:${r.cells[sEl]!}`], cellSrc(ss, r, sEl));
    usesTechRows.set(t, (usesTechRows.get(t) ?? 0) + 1);
  }

  // ---- tech_relates (m3: derives nothing; a hint line), extensions and filenames.
  const nameOrTech = (value: string, topicOwner: Map<string, TechEntry>): string => topicOwner.get(value)?.tech ?? `name:${value}`;
  for (const f of inputs.explore) for (const v of f.values) {
    if (v.key === 'related') add('tech_relates', [exploreEntry.get(v.owner)!.tech, nameOrTech(v.value, exploreEntry), 'related'], valueSrc(EXPLORE_SOURCE, v));
  }
  const extensions = new Map<string, Set<string>>();
  const filenames = new Map<string, Set<string>>();
  const extensionOwners = new Map<string, Set<string>>();
  const put = (m: Map<string, Set<string>>, k: string, v: string): void => { if (!m.has(k)) m.set(k, new Set()); m.get(k)!.add(v); };
  for (const f of inputs.linguist) for (const v of f.values) {
    const e = linguistEntry.get(v.owner);
    if (!e) continue;
    if (v.key === 'group') add('tech_relates', [e.tech, nameOrTech(v.value, linguistEntry), 'group'], valueSrc(LINGUIST_SOURCE, v));
    if (v.key === 'extensions') {
      add('extension_of', [v.value, e.tech], valueSrc(LINGUIST_SOURCE, v));
      put(extensions, v.value, e.tech);
      put(extensionOwners, v.value, v.owner);
    }
    if (v.key === 'filenames') {
      add('filename_of', [v.value, e.tech], valueSrc(LINGUIST_SOURCE, v));
      put(filenames, v.value, e.tech);
    }
  }
  const firstExt = new Map<string, Src>();
  for (const x of facts) if (x.rel === 'extension_of' && !firstExt.has(String(x.args[0]))) firstExt.set(String(x.args[0]), x.src);
  for (const [ext, owners] of extensionOwners) if (owners.size > 1) add('ext_ambiguous', [ext], firstExt.get(ext)!);

  const byRel = new Map<string, RoleFact[]>();
  for (const x of facts) { if (!byRel.has(x.rel)) byRel.set(x.rel, []); byRel.get(x.rel)!.push(x); }
  return { facts, byRel, levels, skills, held, unheld, hasSkillRows, usesTechRows, onetTitles, entries, techs, primaryIndex, aliasIndex, extensions, filenames, extensionOwners, inputs };
}

/** E5: a name resolves to the tech with that primary name; else to the one tech listing it as an alias; else none. */
export function resolveName(d: RoleData, name: string): Resolution {
  const n = normName(name);
  const p = d.primaryIndex.get(n);
  if (p) return { kind: 'primary', tech: p };
  const a = d.aliasIndex.get(n);
  if (!a || a.size === 0) return { kind: 'unresolved' };
  if (a.size === 1) return { kind: 'alias', tech: [...a][0]! };
  return { kind: 'ambiguous', techs: [...a].sort() };
}

/** E6: entries outside tech N whose normalised primary name contains a name of N as a whole run of `-` tokens. Shown, never used. */
export function nearNames(d: RoleData, tech: string): Array<{ entry: string; source: string; name: string }> {
  const own = d.techs.get(tech) ?? [];
  const names = new Set(own.flatMap((e) => [...e.primaries, ...e.aliases].map((x) => x.norm)));
  const out: Array<{ entry: string; source: string; name: string }> = [];
  for (const e of d.entries) {
    if (e.tech === tech) continue;
    for (const p of e.primaries) {
      const hay = `-${p.norm}-`;
      if ([...names].some((n) => n !== p.norm && hay.includes(`-${n}-`))) { out.push({ entry: e.id, source: e.source, name: p.name }); break; }
    }
  }
  return out;
}

/** The primary name of a tech as its first source entry writes it, with the source (m4: every name is labelled). */
export function techLabel(d: RoleData, tech: string): string {
  const list = d.techs.get(tech);
  if (!list) return tech.startsWith('name:') ? `${tech.slice(5)} (not a topic: unresolved)` : tech;
  return list.map((e) => `${e.primaries[0]?.name ?? e.id} [${e.id}]`).join(' = ');
}

/** §14 + addendum: the formalizer list entry of one held skill (the description, or the labelled level texts when it is empty). */
export function skillListEntry(d: RoleData, id: string): { id: string; name: string; form: 'description' | 'level_texts'; text: string; quotes: Src[] } {
  const s = d.skills.get(id) ?? fail(`unknown skill ${id}`);
  if (s.description.quote !== '') return { id, name: s.name, form: 'description', text: s.description.quote, quotes: [s.description] };
  const lv = s.levels.filter((l) => l.src.quote !== '');
  return {
    id, name: s.name, form: 'level_texts',
    text: `the framework gives no description for this skill; its level texts are: ${lv.map((l) => `${l.level}: '${l.src.quote}'`).join('; ')}`,
    quotes: lv.map((l) => l.src),
  };
}

/** The formalizer's skill list: the held skills only. */
export function formalizerSkillList(d: RoleData): ReturnType<typeof skillListEntry>[] {
  return d.held.map((s) => skillListEntry(d, s));
}

/** Re-read a fact's quote from the records it names; true only when it is the stored cell or value exactly. */
export function verifyQuote(d: RoleData, src: Src): boolean {
  const csv = /^(.+)#rec=(\d+)&col=(\d+)$/.exec(src.locator);
  if (csv) {
    const t = [d.inputs.roles, d.inputs.skills, d.inputs.occupations, d.inputs.softwareSkills].find((x) => x.relPath === csv[1]);
    if (!t || t.source !== src.source) return false;
    const ci = Number(csv[3]);
    if (csv[2] === '1') return t.columns[ci]?.name === src.quote;
    const r = t.records.find((x) => x.rec === csv[2]);
    return r !== undefined && r.cells[ci] === src.quote;
  }
  const y = /^(.+)#(\d+)-(\d+)$/.exec(src.locator);
  if (!y) return false;
  const files = src.source === LINGUIST_SOURCE ? d.inputs.linguist : src.source === EXPLORE_SOURCE ? d.inputs.explore : [];
  const f = files.find((x) => x.file === y[1]);
  return f?.values.some((v) => v.start === Number(y[2]) && v.end === Number(y[3]) && v.value === src.quote) ?? false;
}

// ------------------------------------------------------------------ the real sources (no library written)

export const ROLE_DDAT_FILES = { roles: REAL_DDAT_PINS.roles, skills: REAL_DDAT_PINS.skills } as const;

/**
 * Read the real records in memory: DDaT and O*NET through `convertCsv` (licence gate, pin, header), Linguist and
 * explore through their member-library inputs' parse functions on the pinned bytes, after the licence gate. Nothing is
 * written to disk. `libs` may instead give opened member libraries (their stored records are used).
 */
export function loadRealInputs(root: string, libs: { linguist?: MemberLibrary; explore?: MemberLibrary } = {}): SourceInputs {
  const plain = (input: ReturnType<typeof linguistInput>): ParsedFile[] => {
    checkLicenceGate(input.root, licenceRecordFor(input.source), input.source);
    const out: ParsedFile[] = [];
    for (const pin of input.pins) {
      const p = input.parse(pin.path, readPinned(root, `${input.source}/${pin.path}`, pin.sha256));
      if (p) out.push(p);
    }
    return out;
  };
  return {
    roles: convertCsv(root, DDAT as SeedSource, REAL_DDAT_PINS.roles, DDAT_HEADERS.roles),
    skills: convertCsv(root, DDAT as SeedSource, REAL_DDAT_PINS.skills, DDAT_HEADERS.skills),
    occupations: convertCsv(root, ONET as SeedSource, REAL_ONET_PINS.occupations, ONET_HEADERS.occupations),
    softwareSkills: convertCsv(root, ONET as SeedSource, REAL_ONET_MORE_PINS.softwareSkills, ONET_MORE_HEADERS.softwareSkills),
    linguist: libs.linguist ? parsedFromLibrary(libs.linguist) : plain(linguistInput(root)),
    explore: libs.explore ? parsedFromLibrary(libs.explore) : plain(exploreInput(root)),
  };
}
