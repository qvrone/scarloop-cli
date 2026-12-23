import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SEED_ATTRIBUTIONS } from './attribution.js';
import { readPinned, sha256Hex } from './files.js';
import { checkLicenceGate, isModuleLicence, licenceRecordFor } from './licences.js';
import { REAL_EXPLORE_PINS, REAL_LINGUIST_PINS } from './pins.js';
import { auditRecordFact, memberPathProblem, RANGE_RECORD_RELATIONS, SeedError, SOURCE_LICENCE, type RecordFact, type SeedSource } from './types.js';
import { EXPLORE_FACT_KEYS, readExplore, readLinguist, type LineRec, type ParsedFile, type ValueRec } from './yaml-subset.js';

/**
 * A PLAIN member library: `LIB/<source>/` holds `members/` (every pinned file, unchanged), the member table, one
 * record file per registered range relation, and `MANIFEST.json` with `kind: "members"` and NO `module` key. It
 * refuses a source whose licence is of class `module` and refuses to open a folder whose MANIFEST has a `module` key.
 * It does not touch the EPF module writer, opener or gates.
 */

export const LINGUIST_SOURCE: SeedSource = 'github-linguist-cfd7a011';
export const EXPLORE_SOURCE: SeedSource = 'github-explore-6ffcdaf4';
export const PLAIN_KIND = 'members';
export const PLAIN_CONVERTER = 'scarloop-member-library/1';
const MEMBERS_DIR = 'members';
const MEMBER_TABLE = 'members.table.jsonl';
const NL = '\n';

/** The members whose absence makes `openMemberLibrary` refuse: how the MIT notice and the CC BY credit travel. */
export const REQUIRED_NOTICE_MEMBERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'github-linguist-cfd7a011': Object.freeze(['LICENSE']),
  'github-explore-6ffcdaf4': Object.freeze(['notices.md', 'LICENSE.txt']),
});

const libError = (why: string): SeedError => new SeedError('bad_library', why);
const rel = (source: SeedSource, kind: 'member' | 'line' | 'value'): string => `${source.replace(/-/g, '_')}_${kind}`;

export interface PlainMember { path: string; bytes: number; sha256: string }
export interface MemberLibrary {
  dir: string;
  source: SeedSource;
  licence: string;
  attribution: string;
  members: readonly PlainMember[];
  /** relation -> its records (already audited by auditRecordFact). */
  records: ReadonlyMap<string, readonly RecordFact[]>;
}

export interface PlainInput {
  source: SeedSource;
  root: string;
  /** Each pinned file: its path under `<root>/<source>/` and its sha256. */
  pins: ReadonlyArray<{ path: string; sha256: string }>;
  /** Parse one member into line and value records, or return null for a member that is kept but not parsed. */
  parse: (path: string, bytes: Buffer) => ParsedFile | null;
}

const locator = (path: string, start: number, end: number): string => `${path}#${start}-${end}`;
const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function lineArgs(l: LineRec): string[] { return [locator(l.file, l.start, l.end), l.file, String(l.n), l.kind, String(l.start), String(l.end), l.key]; }
function valueArgs(v: ValueRec): string[] { return [locator(v.file, v.start, v.end), v.file, String(v.n), v.owner, v.key, String(v.ordinal), String(v.start), String(v.end), v.value]; }

/** Write a plain member library. Same input, same bytes. */
export function writeMemberLibrary(libDir: string, input: PlainInput): void {
  const { source } = input;
  const licence = SOURCE_LICENCE[source];
  if (isModuleLicence(licence)) throw libError(`${source} is a module licence source (${licence}): the plain member library refuses it`);
  if (!Object.values(RANGE_RECORD_RELATIONS).some((r) => r.source === source)) throw libError(`${source} has no registered range relations`);
  checkLicenceGate(input.root, licenceRecordFor(source), source);
  const dir = join(libDir, source);
  mkdirSync(join(dir, MEMBERS_DIR), { recursive: true });
  const members: PlainMember[] = [];
  const lines: string[] = [];
  const values: string[] = [];
  const memberRows: string[] = [];
  for (const pin of [...input.pins].sort((a, b) => byteCmp(a.path, b.path))) {
    const why = memberPathProblem(pin.path);
    if (why) throw libError(`member path "${pin.path}" ${why}`);
    const bytes = readPinned(input.root, `${source}/${pin.path}`, pin.sha256);
    const out = join(dir, MEMBERS_DIR, ...pin.path.split('/'));
    mkdirSync(join(out, '..'), { recursive: true });
    writeFileSync(out, bytes);
    const m = { path: pin.path, bytes: bytes.length, sha256: sha256Hex(bytes) };
    members.push(m);
    memberRows.push(JSON.stringify([locator(m.path, 0, m.bytes), m.path, String(m.bytes), m.sha256]));
    const p = input.parse(pin.path, bytes);
    if (!p) continue;
    for (const l of p.lines) lines.push(JSON.stringify(lineArgs(l)));
    for (const v of p.values) {
      if (source === EXPLORE_SOURCE && !EXPLORE_FACT_KEYS.includes(v.key)) throw libError(`refused: an explore value record for key "${v.key}" (only ${EXPLORE_FACT_KEYS.join(', ')})`);
      values.push(JSON.stringify(valueArgs(v)));
    }
  }
  const listed: Array<[string, string]> = [];
  const put = (name: string, rows: string[]): void => {
    const buf = Buffer.from(rows.map((r) => r + NL).join(''), 'utf8');
    writeFileSync(join(dir, name), buf);
    listed.push([name, sha256Hex(buf)]);
  };
  put(MEMBER_TABLE, members.map((m) => JSON.stringify(m)));
  put(`${rel(source, 'member')}.jsonl`, memberRows);
  put(`${rel(source, 'line')}.jsonl`, lines);
  put(`${rel(source, 'value')}.jsonl`, values);
  const manifest = { converter: PLAIN_CONVERTER, kind: PLAIN_KIND, source, licence, files: Object.fromEntries(listed), attribution: SEED_ATTRIBUTIONS[source].text };
  writeFileSync(join(dir, 'MANIFEST.json'), JSON.stringify(manifest) + NL);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function walk(root: string): string[] {
  const files: string[] = [];
  const go = (relPath: string): void => {
    for (const e of readdirSync(join(root, ...relPath.split('/').filter(Boolean)), { withFileTypes: true })) {
      const p = relPath + e.name;
      if (e.isDirectory()) go(p + '/'); else if (e.isFile()) files.push(p); else throw libError(`members/${p} is neither a file nor a folder`);
    }
  };
  go('');
  return files;
}

/** Open a plain member library, refusing a `module` key, a changed or missing listed file, extra members, or a missing notice member. */
export function openMemberLibrary(libDir: string, source: SeedSource): MemberLibrary {
  const dir = join(libDir, source);
  let m: unknown;
  try { m = JSON.parse(readFileSync(join(dir, 'MANIFEST.json'), 'utf8')); } catch { throw libError(`no readable MANIFEST.json in ${dir}`); }
  if (!isObject(m)) throw libError('MANIFEST.json is not an object');
  if (Object.prototype.hasOwnProperty.call(m, 'module')) throw libError(`MANIFEST.json of ${source} has a "module" key: a plain member library never opens a module`);
  if (m.converter !== PLAIN_CONVERTER || m.kind !== PLAIN_KIND) throw libError(`MANIFEST.json is not a plain member library from ${PLAIN_CONVERTER}`);
  if (m.source !== source) throw libError(`MANIFEST.json is for ${String(m.source)}, not ${source}`);
  if (m.licence !== SOURCE_LICENCE[source] || isModuleLicence(String(m.licence))) throw libError(`MANIFEST.json says licence ${String(m.licence)}`);
  if (!isObject(m.files)) throw libError('MANIFEST.json lists no files');
  const bufs = new Map<string, Buffer>();
  for (const [name, sha] of Object.entries(m.files)) {
    if (typeof sha !== 'string' || name.includes('/') || name.startsWith('.') || name === MEMBERS_DIR) throw libError(`MANIFEST.json has a bad entry "${name}"`);
    let buf: Buffer;
    try { buf = readFileSync(join(dir, name)); } catch { throw libError(`${name} is listed in MANIFEST.json but is missing`); }
    if (sha256Hex(buf) !== sha) throw libError(`${name} does not match its sha256 in MANIFEST.json`);
    bufs.set(name, buf);
  }
  for (const e of readdirSync(dir)) if (e !== 'MANIFEST.json' && e !== MEMBERS_DIR && !bufs.has(e)) throw libError(`${e} is in the library folder but not listed in MANIFEST.json`);
  const table = bufs.get(MEMBER_TABLE);
  if (!table) throw libError(`the library has no ${MEMBER_TABLE}`);
  const members: PlainMember[] = table.toString('utf8').split(NL).filter((x) => x !== '').map((x) => JSON.parse(x) as PlainMember);
  for (const mm of members) { const why = memberPathProblem(mm.path); if (why) throw libError(`${MEMBER_TABLE}: "${mm.path}" ${why}`); }
  const want = new Set(members.map((x) => x.path));
  let found: string[];
  try { found = walk(join(dir, MEMBERS_DIR)); } catch (e) { if (e instanceof SeedError) throw e; throw libError(`the library has no ${MEMBERS_DIR}/ folder`); }
  const extra = found.filter((f) => !want.has(f));
  if (extra.length > 0) throw libError(`${MEMBERS_DIR}/ holds files the table does not list: ${extra.slice(0, 3).join(', ')}`);
  const missing = [...want].filter((f) => !found.includes(f));
  if (missing.length > 0) throw libError(`${MEMBERS_DIR}/ is missing listed members: ${missing.slice(0, 3).join(', ')}`);
  for (const need of REQUIRED_NOTICE_MEMBERS[source] ?? []) if (!want.has(need)) throw libError(`the ${source} library has no ${need} member: its notice must travel with the records`);
  const shaOf = new Map(members.map((x) => [x.path, x.sha256]));
  const records = new Map<string, RecordFact[]>();
  for (const kind of ['member', 'line', 'value'] as const) {
    const relation = rel(source, kind);
    const shape = RANGE_RECORD_RELATIONS[relation];
    if (!shape) throw libError(`${relation} is not a registered range relation`);
    const buf = bufs.get(`${relation}.jsonl`);
    if (!buf) throw libError(`the library has no ${relation}.jsonl`);
    const rows: RecordFact[] = [];
    buf.toString('utf8').split(NL).filter((x) => x !== '').forEach((x, i) => {
      const args = JSON.parse(x) as string[];
      const file = String(args[1]);
      const f: RecordFact = { relation, args, prov: { source, licence: SOURCE_LICENCE[source], file, sha256: shaOf.get(file) ?? '', locator: String(args[0]) } };
      auditRecordFact(f, shape.cells, `${relation}.jsonl row ${i + 1}`);
      if (kind === 'value' && source === EXPLORE_SOURCE && !EXPLORE_FACT_KEYS.includes(args[4]!)) throw libError(`${relation}.jsonl row ${i + 1}: an explore value record for key "${args[4]}"`);
      rows.push(f);
    });
    records.set(relation, rows);
  }
  return { dir, source, licence: String(m.licence), attribution: String(m.attribution), members, records };
}

/** The stored bytes of one member (no check; `assertMembers` checks). */
export function readStoredMember(lib: MemberLibrary, path: string): Buffer {
  return readFileSync(join(lib.dir, MEMBERS_DIR, ...path.split('/')));
}

/** Rebuild target (a): each stored member equals its table row and its pin, byte for byte (by sha256 and length). */
export function assertMembers(lib: MemberLibrary, pins: ReadonlyArray<{ path: string; sha256: string }>): void {
  if (pins.length !== lib.members.length) throw libError(`${lib.source}: the table lists ${lib.members.length} members, the pins ${pins.length}`);
  const pinOf = new Map(pins.map((p) => [p.path, p.sha256]));
  for (const row of lib.members) {
    const b = readStoredMember(lib, row.path);
    if (b.length !== row.bytes) throw libError(`members/${row.path}: ${b.length} bytes, the table says ${row.bytes}`);
    const sha = sha256Hex(b);
    if (sha !== row.sha256) throw libError(`members/${row.path}: sha256 differs from the table`);
    if (pinOf.get(row.path) !== sha) throw libError(`members/${row.path}: sha256 differs from its pin`);
  }
}

/** The parsed files, rebuilt from the STORED line and value records (for rebuild targets (b) (c) and the digests). */
export function parsedFromLibrary(lib: MemberLibrary): ParsedFile[] {
  const by = new Map<string, ParsedFile>();
  const sizeOf = new Map(lib.members.map((x) => [x.path, x.bytes]));
  const get = (file: string): ParsedFile => {
    let p = by.get(file);
    if (!p) { p = { file, bytes: sizeOf.get(file) ?? -1, lines: [], values: [] }; by.set(file, p); }
    return p;
  };
  for (const r of lib.records.get(rel(lib.source, 'line')) ?? []) {
    const a = r.args;
    get(a[1]!).lines.push({ file: a[1]!, n: Number(a[2]), kind: a[3]!, start: Number(a[4]), end: Number(a[5]), key: a[6]! });
  }
  for (const r of lib.records.get(rel(lib.source, 'value')) ?? []) {
    const a = r.args;
    get(a[1]!).values.push({ file: a[1]!, n: Number(a[2]), owner: a[3]!, key: a[4]!, ordinal: Number(a[5]), start: Number(a[6]), end: Number(a[7]), value: a[8]! });
  }
  return [...by.values()].sort((a, b) => byteCmp(a.file, b.file));
}

// ---------------------------------------------------------------- the two real sources

/** Linguist: LICENSE, SOURCE.txt and languages.yml are members; only languages.yml is parsed. */
export function linguistInput(root: string): PlainInput {
  return {
    source: LINGUIST_SOURCE,
    root,
    pins: REAL_LINGUIST_PINS.members.map((m) => ({ path: m.path, sha256: m.sha256 })),
    parse: (path, bytes) => (path === 'languages.yml' ? readLinguist(bytes, path) : null),
  };
}

/** The explore topic pins, read from `SRC/SHA256SUMS` (the file that pins them one by one). */
export function exploreTopicPins(root: string): Array<{ path: string; sha256: string }> {
  const { sumsFile, prefix, files } = REAL_EXPLORE_PINS.topics;
  const out: Array<{ path: string; sha256: string }> = [];
  for (const line of readFileSync(join(root, sumsFile), 'utf8').split('\n')) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (m && m[2]!.startsWith(prefix)) out.push({ path: m[2]!.slice(EXPLORE_SOURCE.length + 1), sha256: m[1]! });
  }
  if (out.length !== files) throw libError(`${sumsFile} pins ${out.length} explore topic files, not ${files}`);
  return out;
}

const TOPIC_FILE = /^topics\/([^/]+)\/index\.md$/;

/** explore: every pinned file is a member; each `topics/<folder>/index.md` is parsed, with `topic` checked against `<folder>`. */
export function exploreInput(root: string, topicPins = exploreTopicPins(root)): PlainInput {
  return {
    source: EXPLORE_SOURCE,
    root,
    pins: [...REAL_EXPLORE_PINS.members.map((m) => ({ path: m.path, sha256: m.sha256 })), ...topicPins],
    parse: (path, bytes) => {
      const m = TOPIC_FILE.exec(path);
      return m ? readExplore(bytes, path, m[1]!) : null;
    },
  };
}
