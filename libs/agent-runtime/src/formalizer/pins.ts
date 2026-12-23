/**
 * The pinned verifier: `FORMALIZER-PINS.json` holds two SEPARATE fields, never compared with each other:
 *   `sourceFiles` the sha256 of each verifier `.ts` file (verify, checks, scenarios, candidate, spans, family),
 *   checked by the repo
 *                   test `t.pins` and the build;
 *   `runtimeTables` the sha256 of the embedded rule tables and the stage list (canonical JSON), checked when the bundle loads (the
 *                   CLI ships `dist/*.mjs`, where the `.ts` files do not exist).
 * A change to the verifier is a reviewed release: the pins move with it, in the same change.
 *
 * Regenerate (the host, once, after a reviewed change): `FORMALIZER_WRITE_PINS=1 npx vitest run src/formalizer/pins.spec.ts`
 * writes the file from `computePins()`; then commit it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENVELOPE_BOUNDS, EVIDENCE, IGNORED_REASONS } from './candidate.js';
import { WILDCARD_RULES } from './checks.js';
import { ANTIGRAVITY_MODEL_FAMILY, FAMILY_TABLE } from './family.js';
import { CONDITION_STATES, EXTERNAL_STATES } from './scenarios.js';
import { BT_PRECEDENCE, CROSS_RULES, EXAMPLE_BOUNDS, LADDER_ORDER, LINT_FAULT_RULE, SHINGLE_WORDS, SOURCE_LIMITS, STAGES, STAGE_OF_RULE } from './verify.js';

export const FORMALIZER_DIR = dirname(fileURLToPath(import.meta.url));
export const PINS_PATH = join(FORMALIZER_DIR, 'FORMALIZER-PINS.json');
export const VERIFIER_FILES: readonly string[] = Object.freeze(['verify.ts', 'checks.ts', 'scenarios.ts', 'candidate.ts', 'spans.ts', 'family.ts', 'epf-audit.ts']);
export const PLACEHOLDER = '0'.repeat(64);

export interface PinsFile { v: 1; sourceFiles: Record<string, string>; runtimeTables: string }

export class FormalizerPinError extends Error {
  readonly code = 'formalizer_pin';
  constructor(message: string) { super(message); this.name = 'FormalizerPinError'; }
}

const sha256 = (t: string | Buffer): string => createHash('sha256').update(t).digest('hex');
/** JSON with keys sorted at every level, so the hash does not depend on the order a table was written in. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** The embedded tables the ladder decides by (data only: the same in the `.ts` sources and in the bundle). */
export function runtimeTables(): Record<string, unknown> {
  return {
    STAGE_OF_RULE, LADDER_ORDER, STAGES: Object.keys(STAGES), LINT_FAULT_RULE, CROSS_RULES, SOURCE_LIMITS, SHINGLE_WORDS, BT_PRECEDENCE, EXAMPLE_BOUNDS,
    WILDCARD_RULES: Object.keys(WILDCARD_RULES).sort(), EXTERNAL_STATES, CONDITION_STATES, ENVELOPE_BOUNDS, EVIDENCE, IGNORED_REASONS, FAMILY_TABLE,
    ANTIGRAVITY_MODEL_FAMILY,
  };
}
export const runtimeTablesHash = (tables: Record<string, unknown> = runtimeTables()): string => sha256(canonicalJson(tables));

/** The sha256 of each verifier source file (only where the `.ts` files exist: the repo, not the bundle). */
export function sourceFileHashes(dir: string = FORMALIZER_DIR): Record<string, string> {
  return Object.fromEntries(VERIFIER_FILES.map((f) => [f, sha256(readFileSync(join(dir, f)))]));
}

/** What the pin file must hold for the verifier as it is now. */
export function computePins(dir: string = FORMALIZER_DIR): PinsFile {
  return { v: 1, sourceFiles: sourceFileHashes(dir), runtimeTables: runtimeTablesHash() };
}

export function readPins(path: string = PINS_PATH): PinsFile {
  if (!existsSync(path)) throw new FormalizerPinError(`${path} is missing: the verifier is not pinned`);
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PinsFile>;
  const keys = Object.keys(raw).sort().join(',');
  if (keys !== 'runtimeTables,sourceFiles,v' || raw.v !== 1 || typeof raw.runtimeTables !== 'string' || !raw.sourceFiles || typeof raw.sourceFiles !== 'object') {
    throw new FormalizerPinError(`the pin file has exactly v, sourceFiles and runtimeTables (got ${keys})`);
  }
  return raw as PinsFile;
}

export const isPlaceholder = (p: PinsFile): boolean => p.runtimeTables === PLACEHOLDER || Object.values(p.sourceFiles).some((h) => h === PLACEHOLDER);

/** The bundle-load check: the embedded tables must hash to the pinned value. */
export function checkRuntimeTables(pins: PinsFile, tables: Record<string, unknown> = runtimeTables()): void {
  if (pins.runtimeTables === PLACEHOLDER) throw new FormalizerPinError('FORMALIZER-PINS.json holds placeholder zeros: the pins were never generated (FORMALIZER_WRITE_PINS=1, see pins.ts)');
  const got = runtimeTablesHash(tables);
  if (got !== pins.runtimeTables) throw new FormalizerPinError(`the verifier's embedded tables hash to ${got.slice(0, 12)}, the pin says ${pins.runtimeTables.slice(0, 12)}: a changed verifier is a reviewed release; the verifier is not loaded`);
}

/** The repo/build check: every verifier source file must hash to its pin. */
export function checkSourceFiles(pins: PinsFile, dir: string = FORMALIZER_DIR): void {
  for (const f of VERIFIER_FILES) {
    const want = pins.sourceFiles[f];
    if (!want) throw new FormalizerPinError(`${f} has no pin in FORMALIZER-PINS.json`);
    const got = sha256(readFileSync(join(dir, f)));
    if (got !== want) throw new FormalizerPinError(`${f} hashes to ${got.slice(0, 12)}, the pin says ${want.slice(0, 12)}: a changed verifier is a reviewed release`);
  }
  for (const f of Object.keys(pins.sourceFiles)) if (!VERIFIER_FILES.includes(f)) throw new FormalizerPinError(`${f} is pinned but is not a verifier file`);
}

/**
 * Load-time guard. In the bundle (`sources: false`) only the tables are checked; in the repo both. Throws `FormalizerPinError`.
 * `pins` and `tables` can be given (a test changes one embedded constant and sees the load refused).
 */
export function assertVerifierPins(opts: { pins?: PinsFile; tables?: Record<string, unknown>; sources?: boolean } = {}): PinsFile {
  const pins = opts.pins ?? readPins();
  checkRuntimeTables(pins, opts.tables ?? runtimeTables());
  if (opts.sources ?? true) checkSourceFiles(pins);
  return pins;
}
