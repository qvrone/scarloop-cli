import { BUILTIN_NAMES } from '../logic/datalog.js';
import { SEED_RELATIONS, SeedError } from './types.js';

/** The base name of a file with no folder and no extension: `onet-31.0/task_statements.csv` -> `task_statements`. */
export function stem(relPath: string): string {
  const base = relPath.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/**
 * The record relation of one file: lower-case `source_stem`, every run outside [a-z0-9] made one `_`, and an `x` in
 * front when it would start with a digit or `_`. ('onet-31.0', 'onet-31.0/task_statements.csv') ->
 * 'onet_31_0_task_statements'.
 */
export function recordRelationName(source: string, relPath: string): string {
  const name = `${source}_${stem(relPath)}`.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return /^[0-9_]/.test(name) ? `x${name}` : name;
}

/** Names a record relation may never take: the curated seed relations, the engine's built-ins, and the Datalog keyword. */
export const RESERVED_NAMES: readonly string[] = Object.freeze([...Object.keys(SEED_RELATIONS), ...BUILTIN_NAMES, 'not']);
/** And any name with this prefix (kept for the library's own framing relations). */
export const RESERVED_PREFIX = 'src_';

export function isReservedName(name: string): boolean {
  return RESERVED_NAMES.includes(name) || name.startsWith(RESERVED_PREFIX);
}

/** Refuses two files whose record relations would share a name, and any reserved name. */
export function checkNames(pairs: ReadonlyArray<{ source: string; relPath: string }>): void {
  const seen = new Map<string, string>();
  for (const p of pairs) {
    const name = recordRelationName(p.source, p.relPath);
    if (isReservedName(name)) throw new SeedError('bad_library', `${p.source} ${p.relPath}: record relation "${name}" is a reserved name`);
    const first = seen.get(name);
    if (first !== undefined) throw new SeedError('bad_library', `${p.source} ${p.relPath}: record relation "${name}" is already taken by ${first}`);
    seen.set(name, `${p.source} ${p.relPath}`);
  }
}
