/**
 * pass 0: which procedures apply and why, what is stale after a failure, which steps are relevant. Real Datalog, run
 * by `logic/datalog.ts` unmodified. The text below is the scratch program `pass0.pl` that Gemini reviewed (76
 * clauses, sha256 prefix e900284c), byte for byte; `select-program.spec.ts` pins the hash.
 *
 * It DERIVES (cand, applies, shadowed, top, clash, chosen, blocked, want, rel, off, covered, said_only, verify_due,
 * stale, reopen, pending, exhausted, escalate). It never judges one tool call, so no head is named `admit`, `refuse`,
 * `deny` or `allow` (test `no-referee`); `denied` reaches pass 1 only as an observed INPUT from the safety layer. Ids
 * reach the program only as observed tuples, never by string building.
 */
import { checkProgram, parseProgram, type CheckedProgram, type ObservedSchema, type Tuple } from '../logic/datalog.js';
import { allRows } from './knowledge.js';
import type { KnowledgeSet } from './schema.js';

/** Host-made relations of pass 0 (a program may not state them, `datalog.ts:197`). Name to arity. */
export const P0_OBSERVED: ObservedSchema = Object.freeze({
  dep: 2, phase_when: 2, check_when: 2, skip_phase: 1, phase_of: 3, needs: 2, needs_when: 3, makes: 2, check: 2, serves: 2, refines: 2,
  app_when: 2, excl_when: 2, goal_of: 2, need_cap: 2, blames: 2, doubts: 2, retry_cap: 2,
  task_class: 1, want_stated: 1, has: 1, has_obs: 1, lacks: 1, tool_offered: 1, done: 1, failed_check: 1, attempts: 2,
});

export const P0_TEXT = [
  "% A7 pass 0 (round 4): which procedures apply, what is stale after a failure, which steps are relevant",
  "cls_hit(K) :- serves(K, C), task_class(C).",
  "aw_open(K) :- app_when(K, F), not has_eff(F).",
  "aw_off(K) :- app_when(K, F), lacks(F).",
  "ex_on(K) :- excl_when(K, F), has_eff(F).",
  "cand(K) :- cls_hit(K), not ex_on(K), not aw_off(K).",
  "cap_missing(K, T) :- need_cap(K, T), not tool_offered(T).",
  "capb(K) :- cap_missing(K, _).",
  "ask_apply(K, F) :- cand(K), app_when(K, F), not has_eff(F), not lacks(F), not capb(K), not shadowed(K).",
  "applies(K) :- cand(K), not aw_open(K).",
  "rt(K, J) :- refines(K, J).",
  "rt(K, J) :- refines(K, M), rt(M, J).",
  "ref_cycle(K) :- rt(K, K).",
  "shadowed(J) :- applies(K), rt(K, J).",
  "top(K) :- applies(K), not shadowed(K).",
  "clash(K, J) :- top(K), top(J), K != J, serves(K, C), serves(J, C).",
  "in_clash(K) :- clash(K, _).",
  "blocked(K) :- top(K), capb(K).",
  "chosen(K) :- top(K), not blocked(K), not in_clash(K).",
  "contra(F) :- has(F), lacks(F).",
  "contra(F) :- has_obs(F), lacks(F).",
  "has_blames(C) :- blames(C, _).",
  "blamed(P) :- failed_check(C), blames(C, P).",
  "blamed(P) :- failed_check(C), check(P, C), not has_blames(C).",
  "pending(P) :- blamed(P).",
  "pending(P) :- reopen_root(P).",
  "exhausted(P) :- pending(P), attempts(P, N), retry_cap(P, M), N >= M.",
  "has_doubt(P) :- doubts(P, _).",
  "escalate(P) :- exhausted(P), not has_doubt(P), phase_of(P, K, _), chosen(K).",
  "stale_root(F) :- blamed(P), makes(P, F).",
  "stale_root(F) :- exhausted(P), doubts(P, F).",
  "stale(F) :- stale_root(F).",
  "stale(G) :- stale(F), needs(P, F), makes(P, G), done(P).",
  "stale(G) :- stale(F), needs_when(P, F, _), makes(P, G), done(P), not nw_off(P, F).",
  "stale(G) :- reopen(Q), dep(P, Q), makes(P, G), done(P).",
  "reopen_root(P) :- done(P), makes(P, F), stale_root(F).",
  "reopen_root(P) :- blamed(P), done(P).",
  "reopen(P) :- done(P), makes(P, F), stale(F).",
  "reopen(P) :- blamed(P), done(P).",
  "has_eff(F) :- has(F), not stale(F).",
  "obs_eff(F) :- has_obs(F), not stale(F).",
  "has_eff(F) :- obs_eff(F).",
  "done_eff(P) :- done(P), not reopen(P).",
  "want(F) :- chosen(K), goal_of(K, F).",
  "want(F) :- want_stated(F), chosen(K), phase_of(P, K, _), makes(P, F).",
  "pw_off(P) :- phase_when(P, G), lacks(G).",
  "pw_open(P) :- phase_when(P, G), not has_eff(G).",
  "want(F) :- chosen(K), phase_of(P, K, _), phase_when(P, _), makes(P, F), not pw_off(P).",
  "want_open(F) :- want(F), not obs_eff(F).",
  "nw_off(P, F) :- needs_when(P, F, G), lacks(G).",
  "rel(P) :- want_open(F), makes(P, F).",
  "rel(Q) :- rel(P), needs(P, F), makes(Q, F), not has_eff(F), not pw_open(P).",
  "rel(Q) :- rel(P), needs_when(P, F, _), makes(Q, F), not has_eff(F), not nw_off(P, F), not pw_open(P).",
  "rel(Q) :- rel(P), dep(P, Q), not done_eff(Q), not pw_open(P).",
  "off(P) :- phase_of(P, K, _), chosen(K), not rel(P), not done_eff(P).",
  "needed(F) :- rel(P), needs(P, F), not pw_open(P).",
  "needed(F) :- rel(P), needs_when(P, F, _), not nw_off(P, F), not pw_open(P).",
  "covered(P, F) :- off(P), makes(P, F), has_eff(F), needed(F).",
  "said_only(P, F) :- off(P), makes(P, F), has(F), needed(F), not obs_eff(F), not stale(F), any_open.",
  "vcond(C) :- check_when(C, _).",
  "vc_open(C) :- check_when(C, F), not has_eff(F).",
  "vc_off(C) :- check_when(C, F), lacks(F).",
  "verify_due(P, C) :- said_only(P, _), check(P, C), not vcond(C).",
  "verify_due(P, C) :- said_only(P, _), check(P, C), vcond(C), not vc_open(C).",
  "verify_ask(P, C) :- said_only(P, _), check(P, C), vc_open(C), not vc_off(C).",
  "want_skipped(F) :- skip_phase(P), makes(P, F), want_open(F).",
  "any_class :- cls_hit(_).",
  "any_ask_apply :- ask_apply(_, _).",
  "any_ask_apply :- verify_ask(_, _).",
  "any_ask_apply :- contra(_).",
  "any_ask_apply :- want_skipped(_).",
  "any_clash :- clash(_, _).",
  "any_escalate :- escalate(_).",
  "any_chosen :- chosen(_).",
  "any_blocked :- blocked(_).",
  "any_open :- want_open(_).",
  "any_kb :- ref_cycle(_)."
].join('\n') + '\n';

/** Parsed, safe and stratified once at load: a program that does not check stops the module from loading. */
export const P0_CHECKED: CheckedProgram = checkProgram(parseProgram(P0_TEXT), P0_OBSERVED, {});

/** The knowledge relations pass 0 reads (the rows of every kind in the set, sorted and de-duplicated, so the order of the files changes nothing). */
export const P0_KNOWLEDGE_RELATIONS = Object.freeze([
  'dep', 'phase_when', 'check_when', 'phase_of', 'needs', 'needs_when', 'makes', 'check', 'serves', 'refines', 'app_when', 'excl_when',
  'goal_of', 'need_cap', 'blames', 'doubts', 'retry_cap',
] as const);

export function procTuples(ks: KnowledgeSet): Record<string, Tuple[]> {
  const out: Record<string, Map<string, Tuple>> = {};
  for (const rel of P0_KNOWLEDGE_RELATIONS) out[rel] = new Map();
  for (const r of allRows(ks)) if (r.rel in out && Array.isArray(r.args)) out[r.rel]!.set(JSON.stringify(r.args), [...r.args]);
  return Object.fromEntries(P0_KNOWLEDGE_RELATIONS.map((rel) => [rel, [...out[rel]!.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, t]) => t)]));
}

/** The predicates the host reads back from pass 0 (the rest are working relations). */
export const P0_READ_BACK = Object.freeze([
  'cand', 'applies', 'shadowed', 'top', 'clash', 'blocked', 'chosen', 'capb', 'cap_missing', 'ask_apply', 'contra', 'has_eff', 'obs_eff', 'done_eff',
  'stale', 'stale_root', 'blamed', 'pending', 'exhausted', 'escalate', 'reopen', 'reopen_root', 'want', 'want_open', 'rel', 'off', 'needed',
  'covered', 'said_only', 'verify_due', 'verify_ask', 'want_skipped', 'ref_cycle',
] as const);
