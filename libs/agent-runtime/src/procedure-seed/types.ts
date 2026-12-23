/**
 * Seed library: facts about how work is done, written by other people and loaded read-only (step 2 of the procedure
 * knowledge work). Every fact says where it came from: source, licence, file, the sha256 of that file, and the place
 * in the file. A fact without that is refused (`auditFacts`), not shown.
 */

export type SeedSource = 'epf-1.5.1.5' | 'onet-31.0' | 'ddat-framework-2026-11-24' | 'github-linguist-cfd7a011' | 'github-explore-6ffcdaf4';
export type SeedLicence = 'EPL-1.0' | 'CC-BY-4.0' | 'OGL-UK-3.0' | 'MIT';

/** The licence each source is published under. A fact whose licence does not match its source is refused. */
export const SOURCE_LICENCE: Readonly<Record<SeedSource, SeedLicence>> = Object.freeze({
  'epf-1.5.1.5': 'EPL-1.0',
  'onet-31.0': 'CC-BY-4.0',
  // UK Government Digital and Data Profession Capability Framework, the snapshot fetched 2026-11-24.
  'ddat-framework-2026-11-24': 'OGL-UK-3.0',
  // and 17.1: GitHub Linguist languages.yml (MIT) and GitHub explore topics (CC BY 4.0), plain member libraries.
  'github-linguist-cfd7a011': 'MIT',
  'github-explore-6ffcdaf4': 'CC-BY-4.0',
});

export interface SeedProvenance {
  source: SeedSource;
  licence: SeedLicence;
  /** The pinned file, relative to the sources folder. */
  file: string;
  /** The sha256 the file was checked against when it was read. */
  sha256: string;
  /** Where in the file: for EPF `<path inside the zip>#<xmi:id>`, for O*NET `line <n>` (the header is line 1). */
  locator: string;
}

export type SeedArg = string | number;

/** How many arguments each relation takes. */
export const SEED_RELATIONS = Object.freeze({
  step: 2, // step(TaskGuid, Name)
  artifact: 2, // artifact(Guid, Name)
  role: 2, // role(RoleGuid | SocCode, Name | Title)
  needs: 3, // needs(TaskGuid, ArtifactGuid, 'mandatory' | 'optional')
  produces: 2, // produces(TaskGuid, ArtifactGuid)
  performs: 3, // performs(RoleGuid, TaskGuid, 'primary' | 'additional')
  responsible: 2, // responsible(RoleGuid, ArtifactGuid): the role owns the work product (EPF responsibleFor). Added to the spec's list.
  task_of: 4, // task_of(SocCode, TaskId, TaskText, 'Core' | 'Supplemental' | 'Unrated'); 'Unrated' = the file leaves Task Type empty
  activity: 4, // activity(DwaId, DwaName, IwaId, GwaId)
  task_activity: 3, // task_activity(SocCode, TaskId, DwaId)
} as const);
export type SeedRelation = keyof typeof SEED_RELATIONS;

export interface SeedFact {
  relation: SeedRelation;
  args: SeedArg[];
  prov: SeedProvenance;
}

/** Why the loader refused. Every refusal names the file or fact it is about. */
export type SeedErrorCode =
  | 'missing_file'
  | 'pin_mismatch'
  | 'bad_zip'
  | 'bad_xml'
  | 'bad_csv'
  | 'bad_header'
  | 'bad_epf'
  | 'bad_onet'
  | 'bad_fact'
  | 'bad_licence'
  | 'bad_library';

export class SeedError extends Error {
  constructor(readonly code: SeedErrorCode, message: string) {
    super(message);
    this.name = 'SeedError';
  }
}

const SHA256 = /^[0-9a-f]{64}$/;

/** Throws on the first fact that is not whole: unknown relation, wrong argument count or type, or no provenance. */
export function auditFact(f: SeedFact, where = 'fact'): void {
  const arity = (SEED_RELATIONS as Record<string, number>)[f.relation];
  if (arity === undefined) throw new SeedError('bad_fact', `${where}: unknown relation "${String(f.relation)}"`);
  if (!Array.isArray(f.args) || f.args.length !== arity) {
    throw new SeedError('bad_fact', `${where}: ${f.relation} takes ${arity} arguments, got ${Array.isArray(f.args) ? f.args.length : 'none'}`);
  }
  f.args.forEach((a, i) => {
    const ok = (typeof a === 'string' && a.length > 0) || (typeof a === 'number' && Number.isFinite(a));
    if (!ok) throw new SeedError('bad_fact', `${where}: ${f.relation} argument ${i + 1} is empty or not a string or number`);
  });
  auditProv(f.prov, where, () => `${f.relation}(${f.args.join(', ')})`);
}

/** The provenance checks shared by `auditFact` and `auditRecordFact`. `what` names the fact in the message. */
function auditProv(p: SeedProvenance | undefined, where: string, what: () => string): void {
  if (!p || typeof p !== 'object') throw new SeedError('bad_fact', `${where}: ${what()} has no provenance`);
  const licence = (SOURCE_LICENCE as Record<string, string>)[p.source];
  if (!licence) throw new SeedError('bad_fact', `${where}: provenance names an unknown source "${String(p.source)}"`);
  if (p.licence !== licence) throw new SeedError('bad_fact', `${where}: source ${p.source} is ${licence}, provenance says "${String(p.licence)}"`);
  if (typeof p.file !== 'string' || !p.file) throw new SeedError('bad_fact', `${where}: provenance has no file`);
  if (typeof p.locator !== 'string' || !p.locator) throw new SeedError('bad_fact', `${where}: provenance has no locator`);
  if (typeof p.sha256 !== 'string' || !SHA256.test(p.sha256)) throw new SeedError('bad_fact', `${where}: provenance sha256 is not 64 hex characters`);
}

export function auditFacts(facts: readonly SeedFact[]): void {
  facts.forEach((f, i) => auditFact(f, `fact ${i + 1}`));
}

/**
 * One record of a dataset file, kept whole: `args` = [the record's start line, ...every cell as the file has it].
 * Cells are the file's own strings: an empty cell is allowed, nothing is trimmed or turned into a number. The
 * relation is the record relation of the file (see names.ts), never a SEED_RELATIONS key.
 */
export interface RecordFact {
  relation: string;
  args: string[];
  prov: SeedProvenance;
}

/**
 * The registered record relations of a module licence source, and their source. Their records carry the `<member
 * path>#<start>-<end>` locator; every other record relation keeps `line N`. Must equal EPF_MEMBER_RELATION and
 * EPF_XMI_RELATIONS in epf-members.ts (checked by the test `epf fx module-relations:`).
 */
export const MODULE_RECORD_RELATIONS: Readonly<Record<string, SeedSource>> = Object.freeze({
  epf_1_5_1_5_member: 'epf-1.5.1.5',
  epf_1_5_1_5_xmi_token: 'epf-1.5.1.5',
  epf_1_5_1_5_xmi_element: 'epf-1.5.1.5',
  epf_1_5_1_5_xmi_attribute: 'epf-1.5.1.5',
  epf_1_5_1_5_xmi_text: 'epf-1.5.1.5',
});
const MODULE_LOCATOR = /^(.+)#(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/;
/** The sources that have module relations: a record of one of them exists ONLY under its registered relations. */
const MODULE_SOURCES: ReadonlySet<string> = new Set(Object.values(MODULE_RECORD_RELATIONS));

/**
 * The ONE table of the module relations' shape: how many cells each has, and which argument holds the start and the
 * end byte of its locator (`args[0]` is the locator). The member relation has no start cell (its locator is
 * `#0-<bytes>`). Must equal XMI_COLUMNS in epf-records.ts (test `epf fx module-relations:`).
 */
export const MODULE_RELATION_SHAPE: Readonly<Record<string, { cells: number; start: number | null; end: number }>> = Object.freeze({
  epf_1_5_1_5_member: { cells: 5, start: null, end: 2 }, // path, bytes, sha256, crc32, method
  epf_1_5_1_5_xmi_token: { cells: 6, start: 4, end: 5 }, // file, k, kind, start, end, element
  epf_1_5_1_5_xmi_element: { cells: 7, start: 6, end: 7 }, // file, n, parent, depth, name, start, end
  epf_1_5_1_5_xmi_attribute: { cells: 7, start: 5, end: 6 }, // file, element, i, name, start, end, value
  epf_1_5_1_5_xmi_text: { cells: 6, start: 4, end: 5 }, // file, element, k, start, end, value
});
/** The number of cells of each module relation (auditRecordFact takes it from here, never from the caller). */
export const MODULE_COLUMN_COUNT: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(Object.entries(MODULE_RELATION_SHAPE).map(([r, s]) => [r, s.cells])),
);

/**
 * 17.1 B4: the registered record relations of the PLAIN member libraries (member-library.ts), with their source and
 * shape, for the byte-range locator `<member path>#<start>-<end>`. Separate from MODULE_RECORD_RELATIONS: whether a
 * source is a module is decided by LICENCE_CLASS alone, never by these tables. A relation may not be in both tables.
 * Shapes: member (path, bytes, sha256); line (file, n, kind, start, end, key); value (file, n, owner, key, ordinal,
 * start, end, value). Indexes are into `args` (args[0] is the locator).
 */
export const RANGE_RECORD_RELATIONS: Readonly<Record<string, { source: SeedSource; cells: number; start: number | null; end: number }>> = Object.freeze({
  github_linguist_cfd7a011_member: { source: 'github-linguist-cfd7a011', cells: 3, start: null, end: 2 },
  github_linguist_cfd7a011_line: { source: 'github-linguist-cfd7a011', cells: 6, start: 4, end: 5 },
  github_linguist_cfd7a011_value: { source: 'github-linguist-cfd7a011', cells: 8, start: 6, end: 7 },
  github_explore_6ffcdaf4_member: { source: 'github-explore-6ffcdaf4', cells: 3, start: null, end: 2 },
  github_explore_6ffcdaf4_line: { source: 'github-explore-6ffcdaf4', cells: 6, start: 4, end: 5 },
  github_explore_6ffcdaf4_value: { source: 'github-explore-6ffcdaf4', cells: 8, start: 6, end: 7 },
});
const RANGE_SOURCES: ReadonlySet<string> = new Set(Object.values(RANGE_RECORD_RELATIONS).map((r) => r.source));

/** A member path may not be absolute, climb out, hold a backslash or NUL, or have an empty part. */
export function memberPathProblem(path: string): string | null {
  if (path === '' || path.startsWith('/')) return 'is empty or absolute';
  if (path.includes('\\') || path.includes('\0')) return 'holds a backslash or NUL';
  const parts = path.replace(/\/$/, '').split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return 'has an empty, "." or ".." part';
  return null;
}

const RECORD_RELATION = /^[a-z][a-z0-9_]*$/;
const RECORD_LINE = /^[1-9][0-9]*$/;

function recordArityError(f: RecordFact, columnCount: number, where: string): SeedError {
  const got = Array.isArray(f.args) ? f.args.length : 'none';
  return new SeedError('bad_fact', `${where}: ${f.relation} takes ${1 + columnCount} arguments (the record line and ${columnCount} cells), got ${got}`);
}

/** Throws on the first record fact that is not whole: bad relation name, wrong arity, a non-string, or bad provenance. */
export function auditRecordFact(f: RecordFact, columnCount: number, where = 'record'): void {
  if (!f || typeof f !== 'object') throw new SeedError('bad_fact', `${where}: not a record fact`);
  if (typeof f.relation !== 'string' || !RECORD_RELATION.test(f.relation)) {
    throw new SeedError('bad_fact', `${where}: record relation "${String(f.relation)}" is not a lower-case name`);
  }
  const moduleSource = Object.prototype.hasOwnProperty.call(MODULE_RECORD_RELATIONS, f.relation) ? MODULE_RECORD_RELATIONS[f.relation] : undefined;
  // A module relation's cell count comes from the registered table, not from the caller (code review M3).
  const range = Object.prototype.hasOwnProperty.call(RANGE_RECORD_RELATIONS, f.relation) ? RANGE_RECORD_RELATIONS[f.relation] : undefined;
  if (moduleSource !== undefined && range !== undefined) throw new SeedError('bad_fact', `${where}: ${f.relation} is in both MODULE_RECORD_RELATIONS and RANGE_RECORD_RELATIONS`);
  const cols = moduleSource !== undefined ? MODULE_COLUMN_COUNT[f.relation]! : range !== undefined ? range.cells : columnCount;
  if (!Array.isArray(f.args) || f.args.length !== 1 + cols) throw recordArityError(f, cols, where);
  f.args.forEach((a, i) => {
    if (typeof a !== 'string') throw new SeedError('bad_fact', `${where}: ${f.relation} argument ${i + 1} is not a string`);
  });
  if (moduleSource !== undefined) {
    // A module relation (16.1 M3): argument 1 and the locator are `<member path>#<start>-<end>` (bytes), the path is prov.file.
    auditProv(f.prov, where, () => `${f.relation}(${f.args[0]})`);
    if (f.prov.source !== moduleSource) throw new SeedError('bad_fact', `${where}: ${f.relation} is a relation of ${moduleSource}, provenance says ${f.prov.source}`);
    const m = MODULE_LOCATOR.exec(f.prov.locator);
    if (!m || m[1] !== f.prov.file || Number(m[2]) > Number(m[3])) {
      throw new SeedError('bad_fact', `${where}: provenance locator "${f.prov.locator}" is not "${f.prov.file}#<start>-<end>"`);
    }
    if (f.args[0] !== f.prov.locator) throw new SeedError('bad_fact', `${where}: ${f.relation} argument 1 "${f.args[0]}" is not its locator`);
    const pathWhy = memberPathProblem(f.prov.file);
    if (pathWhy) throw new SeedError('bad_fact', `${where}: ${f.relation} member path "${f.prov.file}" ${pathWhy}`);
    if (!Number.isSafeInteger(Number(m[2])) || !Number.isSafeInteger(Number(m[3]))) throw new SeedError('bad_fact', `${where}: ${f.relation} locator "${f.prov.locator}" holds a byte offset that is not a safe integer`);
    if (f.args[1] !== f.prov.file) throw new SeedError('bad_fact', `${where}: ${f.relation} file cell "${f.args[1]}" is not the locator's member "${f.prov.file}"`);
    const shape = MODULE_RELATION_SHAPE[f.relation]!;
    const startCell = shape.start === null ? '0' : f.args[shape.start];
    if (startCell !== m[2] || f.args[shape.end] !== m[3]) throw new SeedError('bad_fact', `${where}: ${f.relation} start/end cells "${startCell}", "${f.args[shape.end]}" are not the locator's ${m[2]}-${m[3]}`);
    return;
  }
  if (range !== undefined) {
    // 17.1 B4: a plain range relation, with the same locator rules as a module relation.
    auditProv(f.prov, where, () => `${f.relation}(${f.args[0]})`);
    if (f.prov.source !== range.source) throw new SeedError('bad_fact', `${where}: ${f.relation} is a relation of ${range.source}, provenance says ${f.prov.source}`);
    const m = MODULE_LOCATOR.exec(f.prov.locator);
    if (!m || m[1] !== f.prov.file || Number(m[2]) > Number(m[3])) {
      throw new SeedError('bad_fact', `${where}: provenance locator "${f.prov.locator}" is not "${f.prov.file}#<start>-<end>"`);
    }
    if (f.args[0] !== f.prov.locator) throw new SeedError('bad_fact', `${where}: ${f.relation} argument 1 "${f.args[0]}" is not its locator`);
    const pathWhy = memberPathProblem(f.prov.file);
    if (pathWhy) throw new SeedError('bad_fact', `${where}: ${f.relation} member path "${f.prov.file}" ${pathWhy}`);
    if (!Number.isSafeInteger(Number(m[2])) || !Number.isSafeInteger(Number(m[3]))) throw new SeedError('bad_fact', `${where}: ${f.relation} locator "${f.prov.locator}" holds a byte offset that is not a safe integer`);
    if (f.args[1] !== f.prov.file) throw new SeedError('bad_fact', `${where}: ${f.relation} file cell "${f.args[1]}" is not the locator's member "${f.prov.file}"`);
    const startCell = range.start === null ? '0' : f.args[range.start];
    if (startCell !== m[2] || f.args[range.end] !== m[3]) throw new SeedError('bad_fact', `${where}: ${f.relation} start/end cells "${startCell}", "${f.args[range.end]}" are not the locator's ${m[2]}-${m[3]}`);
    return;
  }
  if (!RECORD_LINE.test(f.args[0]!)) throw new SeedError('bad_fact', `${where}: ${f.relation} argument 1 "${f.args[0]}" is not a record line number`);
  auditProv(f.prov, where, () => `${f.relation}(line ${f.args[0]})`);
  // 16.1 M1: a module source has only its registered relations; no record of it lives under any other name.
  if (MODULE_SOURCES.has(f.prov.source)) throw new SeedError('bad_fact', `${where}: ${f.relation} is not a registered relation of the module source ${f.prov.source} (a module source has only its registered relations)`);
  if (RANGE_SOURCES.has(f.prov.source)) throw new SeedError('bad_fact', `${where}: ${f.relation} is not a registered relation of the range source ${f.prov.source} (it has only its registered relations)`);
  if (f.prov.locator !== `line ${f.args[0]}`) {
    throw new SeedError('bad_fact', `${where}: provenance locator "${f.prov.locator}" is not "line ${f.args[0]}"`);
  }
}
