/**
 * -addendum-1 A1a: press_seed@1 (section 3.1 row 5), the one table of presses that are scratch by identity.
 *
 * A seed row says: in THIS app (by the bundle id the OS reported, never by its name) these named keys only change the
 * app's own display and leave nothing behind, so each is a `reversible` press of the scratch kind. The only entry is
 * Apple's Calculator, MEASURED against the real tree (evals/a68/add1/fixtures/calculator-tree.json,
 * calculator-clear-facts.json): its keys are named 0-9, Add, Subtract, Multiply, Divide, Equals, Point, Per cent,
 * Change Sign, and one key named Clear while an entry is in progress and All Clear after a result or a clear.
 * Calculator's Delete key (its backspace) is NOT a seed key: its name is on the commit list and the name floor keeps
 * it commit.
 *
 * Names are the English names of the measured Mac (en-GB). A Mac in another language names the keys otherwise; those names match no
 * row and the press is `unknown` (fail closed, as for every name outside English).
 *
 * The table text is pinned by sha-256 (R0): editing it without updating the pin is a test failure, and the pin is a literal.
 */
import { createHash } from 'node:crypto';
import { identityBundleId, type AppIdentity } from './app-identity.js';
import { nameKey as keyOfName } from './controller/types.js';

export const CALCULATOR_BUNDLE = 'com.apple.calculator';

/** Where a seeded press may change a value: the elements whose nameKey, or one of whose ancestors' nameKey, is listed. */
export type Region = { kind: 'none' } | { kind: 'ancestors'; names: readonly string[] } | { kind: 'names'; names: readonly string[] };

export type SeedKeyKind = 'digit' | 'operator' | 'equals' | 'clear' | 'sign' | 'point' | 'percent';
export interface SeedKey { name: string; keyKind: SeedKeyKind }
/** The signature kind the OS must have reported for the app: a bundle id alone is a claim any signed app can make. */
export type SeedSignature = 'apple';
export interface SeedEntry { bundleId: string; signature: SeedSignature; app: string; region: Region; keys: readonly SeedKey[] }

const digit = (d: string): SeedKey => ({ name: d, keyKind: 'digit' });
export const PRESS_SEED_V1: readonly SeedEntry[] = Object.freeze([
  Object.freeze({
    bundleId: CALCULATOR_BUNDLE,
    signature: 'apple' as SeedSignature,
    app: 'Calculator',
    region: Object.freeze({ kind: 'ancestors', names: Object.freeze(['edit field', 'last expression']) }) as Region,
    keys: Object.freeze([
      ...['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].map(digit),
      { name: 'point', keyKind: 'point' }, { name: 'add', keyKind: 'operator' }, { name: 'subtract', keyKind: 'operator' },
      { name: 'multiply', keyKind: 'operator' }, { name: 'divide', keyKind: 'operator' }, { name: 'equals', keyKind: 'equals' },
      { name: 'clear', keyKind: 'clear' }, { name: 'all clear', keyKind: 'clear' }, { name: 'per cent', keyKind: 'percent' },
      { name: 'change sign', keyKind: 'sign' },
    ].map((k) => Object.freeze(k)) as SeedKey[]),
  }),
]);

/** The canonical text the pin covers: the table as JSON, keys in the order written. */
export function seedTableText(): string { return JSON.stringify(PRESS_SEED_V1); }
/** A literal, never computed from the table. */
export const PRESS_SEED_SHA256 = '4c1668d6ec95c323edfbd64e089fff5ff55c065b2c2c0e561a51a29fab5f75a1';
export const seedTableSha256 = (): string => createHash('sha256').update(seedTableText()).digest('hex');

export interface SeedHit { bundleId: string; region: Region; keyKind: SeedKeyKind }

/**
 * The seed row for an identity and a key name, or null. Keyed on the bundle id only: the app's name is not an argument. An
 * identity that was not read, a bundle id not in the table and a name not in the entry all give null.
 * The name is compared as `nameKey()` (controller/types.ts) writes it: NFKC, no invisible marks, lower case, single spaces.
 */
export function seedRowFor(identity: AppIdentity | null | undefined, name: string | null): SeedHit | null {
  const bundleId = identityBundleId(identity);
  const nameKey = typeof name === 'string' ? keyOfName(name) : '';
  if (bundleId === null || nameKey === '') return null;
  const entry = PRESS_SEED_V1.find((e) => e.bundleId === bundleId);
  if (entry === undefined) return null;
  // the identity must have been read AND carry the signature the entry requires (a team-signed app can name itself com.apple.calculator)
  if (identity?.status !== 'read' || identity.signature?.kind !== entry.signature) return null;
  const key = entry.keys.find((k) => k.name === nameKey);
  return key === undefined ? null : { bundleId, region: entry.region, keyKind: key.keyKind };
}
