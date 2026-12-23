// The fact loader, the one gate between the store and the site rule. Each kind has exactly one builder (facts.mjs
// BUILDER_OF); a fact that names another builder, a kind with no builder, or a fact the fact check refuses is set
// aside with a reason, so the rule only ever reasons from facts the right code made. `call_proven` and `link_ok` are
// refused by name: they are booleans emitted in the run from counts (D9) and are never loaded, so one found in a store
// was written by something else.
//
// Retired facts (load({history: true}) gives them `validTo`) pass through with their validTo intact: whether a fact is
// live is the next step's question (edges.mjs liveEdges), not this one's. Reasons name the kind and the rule only,
// never an arg, because args may be content.
import { BUILDER_OF, factProblem, isLegacyFact } from './facts.mjs';

/** Kinds made in the run from counts, never read from the store (D9). */
const RUN_ONLY = new Set(['call_proven', 'link_ok']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const kindLabel = (k) => (typeof k === 'string' ? k.slice(0, 40) : '?');

/** Why this fact may not reach the rule, or null. */
function refusal(f) {
  if (!isObj(f)) return 'a fact must be a plain object';
  const k = f.kind;
  if (typeof k === 'string' && RUN_ONLY.has(k)) return `${k} is made in the run from counts and is never loaded from the store`;
  if (isLegacyFact(f)) return `${k} is a legacy shape that no builder makes any more, so it is not loaded`;
  if (typeof k !== 'string' || !Object.hasOwn(BUILDER_OF, k)) return 'no builder makes this kind, so it is not loaded';
  const want = BUILDER_OF[k];
  if (!isObj(f.builder) || f.builder.name !== want) return `kind ${k} is made only by ${want}; this one names another builder`;
  let checked = f;
  if (Object.hasOwn(f, 'validTo')) {
    if (!Number.isSafeInteger(f.validTo) || f.validTo < 0) return 'validTo must be epoch milliseconds';
    const { validTo: _validTo, ...rest } = f;
    checked = rest;
  }
  const p = factProblem(checked);
  return p ? `kind ${k} failed the fact check: ${p}` : null;
}

/**
 * Splits facts into those the rule may reason from and those set aside, in input order.
 * @param {object[]} facts
 * @returns {{accepted: object[], refused: Array<{kind: string, reason: string}>}}
 */
export function loadFacts(facts) {
  const accepted = [];
  const refused = [];
  if (!Array.isArray(facts)) return { accepted, refused };
  for (const f of facts) {
    const why = refusal(f);
    if (why === null) accepted.push(f);
    else refused.push({ kind: kindLabel(f?.kind), reason: why });
  }
  return { accepted, refused };
}
