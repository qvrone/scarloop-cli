/**
 * Loading the shipped knowledge: read-only, hash-pinned files in `knowledge/`. Only a release (a person changing
 * `PINS.json` together with the file) changes what the reasoner knows.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BridgeFile, KindFile, KnowledgeRow, KnowledgeSet, Relation, SourcesFile } from './schema.js';
import { RELATIONS, RELATION_ARITY, SchemaError } from './schema.js';
import type { Tuple } from '../logic/datalog.js';

export const KNOWLEDGE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'knowledge');
const NOT_KIND_FILES = new Set(['PINS.json', 'sources.json', 'bridge.json']);

export const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

export class KnowledgePinError extends SchemaError {
  constructor(message: string) { super(message, 'knowledge_pin'); this.name = 'KnowledgePinError'; }
}

export interface RawKnowledge { files: Record<string, Buffer>; pins: Record<string, string> }

/** The bytes of every json file in a knowledge folder, and its PINS.json. */
export function readKnowledgeFolder(dir: string = KNOWLEDGE_DIR): RawKnowledge {
  const files: Record<string, Buffer> = {};
  for (const name of readdirSync(dir).sort()) if (name.endsWith('.json')) files[name] = readFileSync(join(dir, name));
  if (!files['PINS.json']) throw new KnowledgePinError('PINS.json is missing: nothing in this folder is pinned');
  const pins = (JSON.parse(files['PINS.json'].toString('utf8')) as { files?: Record<string, string> }).files ?? {};
  return { files, pins };
}

/** Verify every json file against the pins, parse the three kinds of file, and return the set. Throws on any mismatch. */
export function loadKnowledgeFrom(raw: RawKnowledge): KnowledgeSet {
  for (const [name, bytes] of Object.entries(raw.files)) {
    if (name === 'PINS.json') continue;
    const pin = raw.pins[name];
    if (!pin) throw new KnowledgePinError(`${name} is not pinned in PINS.json: a file in the shipped folder must be added by a release`);
    if (sha256(bytes) !== pin) throw new KnowledgePinError(`${name} does not match its pinned sha256: only a release changes shipped knowledge`);
  }
  for (const name of Object.keys(raw.pins)) if (!raw.files[name]) throw new KnowledgePinError(`${name} is pinned but missing`);
  const parse = <T>(name: string): T => JSON.parse(raw.files[name]!.toString('utf8')) as T;
  if (!raw.files['sources.json'] || !raw.files['bridge.json']) throw new KnowledgePinError('sources.json and bridge.json are required');
  const sources = parse<SourcesFile>('sources.json');
  const bridge = parse<BridgeFile>('bridge.json');
  const kinds = Object.keys(raw.files).filter((n) => !NOT_KIND_FILES.has(n)).sort().map((n) => parse<KindFile>(n));
  return { kinds, bridge, sources };
}

let cached: KnowledgeSet | null = null;
/** The shipped knowledge, pinned and parsed once. (Admission, `admit.ts`, is a separate step run in tests and at release.) */
export function loadShippedKnowledge(): KnowledgeSet {
  cached ??= loadKnowledgeFrom(readKnowledgeFolder());
  return cached;
}

/** Every knowledge row (kind files in order, then the bridge). */
export const allRows = (ks: KnowledgeSet): KnowledgeRow[] => [...ks.kinds.flatMap((k) => k.facts), ...ks.bridge.facts];

/** One row's tuple (id and src are not arguments). */
export const tupleOf = (r: KnowledgeRow): Tuple => [...r.args];

/** The observed knowledge relations, deterministic: rows sorted, duplicates removed, so the order of the input changes nothing. */
export function knowledgeTuples(ks: KnowledgeSet): Record<string, Tuple[]> {
  const out: Record<string, Map<string, Tuple>> = {};
  for (const rel of RELATIONS) out[rel] = new Map();
  // A malformed row (unknown relation, wrong arity) is skipped here; admission refuses it by name (`admit.ts`).
  for (const r of allRows(ks)) if (r.rel in RELATION_ARITY && Array.isArray(r.args) && r.args.length === RELATION_ARITY[r.rel as Relation]) out[r.rel as Relation]!.set(JSON.stringify(r.args), tupleOf(r));
  return Object.fromEntries(RELATIONS.map((rel) => [rel, [...out[rel]!.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, t]) => t)]));
}

export const kindOfPhase = (ks: KnowledgeSet): Map<string, string> => {
  const m = new Map<string, string>();
  for (const r of allRows(ks)) if (r.rel === 'phase_of') m.set(String(r.args[0]), String(r.args[1]));
  return m;
};
export const posOfPhase = (ks: KnowledgeSet): Map<string, number> => {
  const m = new Map<string, number>();
  for (const r of allRows(ks)) if (r.rel === 'phase_of') m.set(String(r.args[0]), Number(r.args[2]));
  return m;
};
export const factKeysOf = (ks: KnowledgeSet): Set<string> => new Set(allRows(ks).filter((r) => r.rel === 'fact_key').map((r) => String(r.args[0])));
export const shippedKinds = (ks: KnowledgeSet): string[] => ks.kinds.map((k) => k.kind);
