/**
 * The typed fact schema. The model's ONE turn (words to facts) may only use names from the closed lists below: fact
 * keys from the shipped knowledge and the known kind names. After the card, the PERSON adds answers (`has`, `lacks`,
 * `skip_phase`) and the runner adds `done`; a fact stated both ways is refused at entry (`contradiction(F)` in the
 * program is only the backstop).
 */
import type { Answer, FactOrigins, FactSource, KnowledgeSet, LmFacts, ProjectFacts } from './schema.js';
import { KNOWN_KINDS, SchemaError, emptyFacts } from './schema.js';
import { allRows, factKeysOf, kindOfPhase } from './knowledge.js';
import { isKnownKind } from './registry.js';

/** The names the model may use, handed to the fake or real writer as its whole vocabulary. */
export interface Vocabulary { kinds: readonly string[]; factKeys: readonly string[] }
export const vocabularyOf = (ks: KnowledgeSet): Vocabulary => ({ kinds: [...KNOWN_KINDS], factKeys: [...factKeysOf(ks)].sort() });

export const phaseIdsOf = (ks: KnowledgeSet): Set<string> => new Set(allRows(ks).filter((r) => r.rel === 'phase_of').map((r) => String(r.args[0])));

const uniq = (xs: readonly string[]): string[] => [...new Set(xs)].sort();
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export type LmParse = { ok: true; facts: ProjectFacts } | { ok: false; refused: string[] };

/**
 * Strict read of what the writer returned: exactly `{v:1, project, kinds[], has[], lacks[]}`. Every problem is listed
 * (not only the first) so the one repair turn can fix them all; nothing is coerced.
 */
export function parseLmFacts(raw: unknown, ks: KnowledgeSet): LmParse {
  const refused: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, refused: ['the answer is not an object'] };
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['v', 'project', 'kinds', 'has', 'lacks'].includes(k)) refused.push(`unknown field "${k}" (the model may only state v, project, kinds, has, lacks)`);
  if (o.v !== 1) refused.push('v must be 1');
  if (typeof o.project !== 'string' || o.project.trim() === '' || o.project.length > 80) refused.push('project must be a short non-empty string');
  const arrays: Array<'kinds' | 'has' | 'lacks'> = ['kinds', 'has', 'lacks'];
  for (const k of arrays) if (!isStringArray(o[k])) refused.push(`${k} must be a list of strings`);
  if (refused.length) return { ok: false, refused };
  const lm = o as unknown as LmFacts;
  const keys = factKeysOf(ks);
  for (const kind of lm.kinds) if (!(KNOWN_KINDS as readonly string[]).includes(kind)) refused.push(`unknown kind "${kind}"`);
  for (const f of [...lm.has, ...lm.lacks]) if (!keys.has(f)) refused.push(`unknown fact key "${f}"`);
  for (const f of lm.has) if (lm.lacks.includes(f)) refused.push(`"${f}" is stated both as had and as lacking`);
  if (refused.length) return { ok: false, refused: uniq(refused) };
  const kinds = uniq(lm.kinds);
  const has = uniq(lm.has);
  const lacks = uniq(lm.lacks);
  // Everything the model's turn kept is stated by the model.
  const byModel = (xs: readonly string[]): Record<string, FactSource> => Object.fromEntries(xs.map((x) => [x, 'model' as const]));
  const origins: FactOrigins = { has: byModel(has), lacks: byModel(lacks), kinds: byModel(kinds), corrections: [] };
  return { ok: true, facts: { ...emptyFacts(lm.project.trim()), kinds, has, lacks, origins } };
}

/** A deep copy of the origins, so applying answers never changes the facts it was given. */
const copyOrigins = (o: FactOrigins): FactOrigins => ({
  has: { ...o.has }, lacks: { ...o.lacks }, kinds: { ...o.kinds }, corrections: o.corrections.map((c) => ({ ...c })),
});

/** The same closed-list check for facts built by code (tests, the runner): throws a `SchemaError` that names the rule. */
export function validateFacts(ks: KnowledgeSet, f: ProjectFacts): void {
  const keys = factKeysOf(ks);
  const phases = phaseIdsOf(ks);
  for (const kind of f.kinds) if (!(KNOWN_KINDS as readonly string[]).includes(kind) && !isKnownKind(ks, kind)) throw new SchemaError(`unknown kind "${kind}"`, 'unknown_kind');
  for (const k of [...f.has, ...f.lacks]) if (!keys.has(k)) throw new SchemaError(`unknown fact key "${k}"`, 'unknown_fact');
  for (const p of [...f.skip, ...f.done, ...f.off, ...f.denied]) if (!phases.has(p)) throw new SchemaError(`unknown phase "${p}"`, 'unknown_phase');
  for (const k of f.has) if (f.lacks.includes(k)) throw new SchemaError(`"${k}" is stated both ways`, 'contradiction');
}

/**
 * The person's answers after seeing the card, and the runner's `done`. Returns NEW facts; the old ones are untouched.
 * A fact stated the other way is refused (the person must unskip or restate in a new project; a silent flip would
 * hide that an earlier answer was wrong).
 */
export function applyAnswers(ks: KnowledgeSet, facts: ProjectFacts, answers: readonly Answer[]): ProjectFacts {
  const next: ProjectFacts = { ...facts, has: [...facts.has], lacks: [...facts.lacks], skip: [...facts.skip], done: [...facts.done], off: [...facts.off], denied: [...facts.denied] };
  // Origins are copied only when present; without them every branch behaves exactly as before.
  if (facts.origins) next.origins = copyOrigins(facts.origins);
  const keys = factKeysOf(ks);
  const phases = phaseIdsOf(ks);
  for (const a of answers) {
    const origins = next.origins;
    if ('has' in a) {
      if (!keys.has(a.has)) throw new SchemaError(`unknown fact key "${a.has}"`, 'unknown_fact');
      if (next.lacks.includes(a.has)) {
        // The person may correct what the MODEL stated; a person's own earlier answer is never flipped silently.
        if (!origins || origins.lacks[a.has] !== 'model') throw new SchemaError(`"${a.has}" was already stated as lacking`, 'contradiction');
        next.lacks = next.lacks.filter((f) => f !== a.has);
        delete origins.lacks[a.has];
        origins.corrections.push({ fact: a.has, was: 'lacks' });
      }
      next.has = uniq([...next.has, a.has]);
      if (origins) origins.has[a.has] = 'person';
    } else if ('lacks' in a) {
      if (!keys.has(a.lacks)) throw new SchemaError(`unknown fact key "${a.lacks}"`, 'unknown_fact');
      if (next.has.includes(a.lacks)) {
        if (!origins || origins.has[a.lacks] !== 'model') throw new SchemaError(`"${a.lacks}" was already stated as had`, 'contradiction');
        next.has = next.has.filter((f) => f !== a.lacks);
        delete origins.has[a.lacks];
        origins.corrections.push({ fact: a.lacks, was: 'has' });
      }
      next.lacks = uniq([...next.lacks, a.lacks]);
      if (origins) origins.lacks[a.lacks] = 'person';
    } else if ('confirm_kinds' in a) {
      // The person confirms the kinds; without origins nothing is tracked, so nothing changes.
      if (origins) for (const k of next.kinds) origins.kinds[k] = 'person';
    } else if ('skip_phase' in a) {
      if (!phases.has(a.skip_phase)) throw new SchemaError(`unknown phase "${a.skip_phase}"`, 'unknown_phase');
      next.skip = uniq([...next.skip, a.skip_phase]);
    } else if ('unskip_phase' in a) {
      if (!phases.has(a.unskip_phase)) throw new SchemaError(`unknown phase "${a.unskip_phase}"`, 'unknown_phase');
      next.skip = next.skip.filter((p) => p !== a.unskip_phase);
    } else {
      if (!phases.has(a.done)) throw new SchemaError(`unknown phase "${a.done}"`, 'unknown_phase');
      next.done = uniq([...next.done, a.done]);
    }
  }
  return next;
}

/** The kinds that have a shipped, admitted file, and what the project asked for besides. */
export function splitKinds(ks: KnowledgeSet, wanted: readonly string[]): { planned: string[]; unplanned: string[] } {
  const shipped = new Set(ks.kinds.map((k) => k.kind));
  const w = uniq(wanted);
  return { planned: w.filter((k) => shipped.has(k)), unplanned: w.filter((k) => !shipped.has(k)) };
}

export { kindOfPhase };
