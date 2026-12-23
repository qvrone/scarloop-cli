/**
 * The Project Reasoner's Datalog program, plus the three edits needs: the observed relations `off/1` and `denied/1`,
 * the changed `live` clause, and the two clauses `halted:- denied`, `any_ask:- denied, active`. In own use `off` and
 * `denied` are ALWAYS EMPTY, so the plan is the same as without them (test `t.a7.off_empty_is_a14`). §12.1 E2 adds
 * one more edit, recorded as a deviation from the reviewed scratch file: the observed relation `open_end/1` and `,
 * not open_end(P)` in the `no_exit_check` clause (still 71 clauses). A kind with no `open_end` row derives exactly
 * what it derived before (test `t.hb.open_end_empty_is_a14`).
 *
 * One engine: this is run by `logic/datalog.ts` unmodified (no second Datalog engine, no edit under `logic/`). The
 * text is a build-time constant: knowledge ids reach it only as observed tuples, never by string building.
 */
import { checkProgram, parseProgram, type CheckedProgram, type ObservedSchema } from '../logic/datalog.js';

/** Host-made relations (a program may not state them). Name to arity. */
export const OBSERVED: ObservedSchema = Object.freeze({
  lint: 0,
  phase_of: 3, dep: 2, needs: 2, needs_when: 3, makes: 2, phase_when: 2, check: 2, check_when: 2, external: 1, fact_key: 1,
  proj_kind: 1, has: 1, lacks: 1, skip_phase: 1, done: 1,
  off: 1, denied: 1,
  // §12.1 E2: a knowledge row "the source says work in P continues"; with no such row the plan is as before
  open_end: 1,
});

export const PROGRAM_TEXT = [
  '% which phases are on: kind chosen, not skipped, not done, not off (A7), every phase_when condition true (AND)',
  'pw(P) :- phase_when(P, _).',
  'pw_open(P) :- phase_when(P, F), not has(F), not lint.',
  'pw_off(P) :- phase_when(P, F), lacks(F).',
  'live(P) :- phase_of(P, K, _), proj_kind(K), not skip_phase(P), not done(P), not off(P).',
  'active(P) :- live(P), not pw(P).',
  'active(P) :- live(P), pw(P), not pw_open(P).',
  'ask_phase(P, F) :- live(P), phase_when(P, F), not has(F), not lacks(F), not pw_off(P).',
  'has_kind :- proj_kind(K), phase_of(_, K, _).',
  '',
  '% needs: unconditional, or conditional on facts (AND); an unknown condition is asked, not guessed',
  'nc(P, F) :- needs_when(P, F, _).',
  'nc_open(P, F) :- needs_when(P, F, G), not has(G), not lint.',
  'nc_off(P, F) :- needs_when(P, F, G), lacks(G).',
  'need(P, F) :- needs(P, F).',
  'need(P, F) :- nc(P, F), not nc_open(P, F).',
  'ask_cond(P, G) :- active(P), needs_when(P, F, G), not has(G), not lacks(G), not nc_off(P, F).',
  '',
  '% order: explicit deps, and who makes what a phase needs. A fact the person HAS forces no order.',
  'edge(P, Q) :- dep(P, Q), active(P), active(Q), not done(Q).',
  'edge(P, Q) :- need(P, F), makes(Q, F), not has(F), active(P), active(Q), P != Q.',
  'before(Q, P) :- edge(P, Q).',
  'before(R, P) :- edge(P, Q), before(R, Q).',
  'cycle(P) :- before(P, P).',
  'order_conflict(P, Q) :- edge(P, Q), phase_of(P, K, NP), phase_of(Q, K, NQ), NQ >= NP.',
  'dup_pos(P, Q) :- phase_of(P, K, N), phase_of(Q, K, N), P != Q.',
  'multi_producer(F) :- makes(P, F), makes(Q, F), P != Q.',
  '',
  '% prerequisites. supplied = promised by an active producer; whether the promise can be kept is `halted` below',
  'supplied(P, F) :- need(P, F), makes(Q, F), active(Q), Q != P.',
  'supplied(P, F) :- need(P, F), has(F).',
  'maybe_supplied(P, F) :- need(P, F), makes(Q, F), live(Q), pw_open(Q), not pw_off(Q), Q != P.',
  'missing(P, F) :- active(P), need(P, F), lacks(F), not supplied(P, F), not maybe_supplied(P, F).',
  'ask(P, F) :- active(P), need(P, F), not supplied(P, F), not lacks(F).',
  'skip_breaks(P, Q, F) :- skip_phase(Q), makes(Q, F), need(P, F), active(P), not has(F), not done(Q).',
  'skip_dep(P, Q) :- skip_phase(Q), dep(P, Q), active(P), not done(Q).',
  '',
  '% can it run? stuck = a missing prerequisite here or upstream; halted = stuck, or waiting on an ask / a refusal here or upstream',
  'stuck(P) :- missing(P, _).',
  'stuck(P) :- before(Q, P), stuck(Q).',
  'halted(P) :- stuck(P).',
  'halted(P) :- ask(P, _).',
  'halted(P) :- ask_cond(P, _).',
  'halted(P) :- ask_check(P, _).',
  'halted(P) :- skip_dep(P, _).',
  'halted(P) :- skip_breaks(P, _, _).',
  'halted(P) :- denied(P).',
  'halted(P) :- before(Q, P), halted(Q).',
  'has_pred(P) :- before(_, P).',
  'startable(P) :- active(P), not has_pred(P), not halted(P).',
  '',
  '% the validation contract: a check is due when ALL its conditions hold; asked when none is false and one is unknown',
  'cond(C) :- check_when(C, _).',
  'cond_open(C) :- check_when(C, F), not has(F).',
  'cond_off(C) :- check_when(C, F), lacks(F).',
  'due(P, C) :- active(P), check(P, C), not cond(C).',
  'due(P, C) :- active(P), check(P, C), cond(C), not cond_open(C).',
  'ask_check(P, C) :- active(P), check(P, C), cond_open(C), not cond_off(C).',
  'na_check(P, C) :- active(P), check(P, C), cond_off(C).',
  'has_check(P) :- check(P, _).',
  'no_exit_check(P) :- active(P), not has_check(P), not open_end(P).',
  '',
  '% knowledge consistency (also run in lint mode). Rows of ALL shipped kinds are always observed; only proj_kind picks the active ones',
  'made(F) :- makes(_, F).',
  'orphan_need(P, F) :- needs(P, F), not made(F), not external(F).',
  'orphan_need(P, F) :- needs_when(P, F, _), not made(F), not external(F).',
  'ext_made(F) :- external(F), made(F).',
  'contradiction(F) :- has(F), lacks(F).',
  '',
  '% flags for the verdict table',
  'any_missing :- missing(_, _).',
  'any_ask :- ask(_, _).',
  'any_ask :- ask_check(_, _).',
  'any_ask :- ask_phase(_, _).',
  'any_ask :- ask_cond(_, _).',
  'any_ask :- skip_breaks(_, _, _).',
  'any_ask :- skip_dep(_, _).',
  'any_ask :- contradiction(_).',
  'any_ask :- denied(P), active(P).',
  'kb_bad :- cycle(_).',
  'kb_bad :- order_conflict(_, _).',
  'kb_bad :- no_exit_check(_).',
  'kb_bad :- dup_pos(_, _).',
  'kb_bad :- multi_producer(_).',
  'kb_bad :- orphan_need(_, _).',
  'kb_bad :- ext_made(_).',
  '',
].join('\n');

/** Parsed, safe and stratified once at load: a program that does not check stops the module from loading. */
export const CHECKED: CheckedProgram = checkProgram(parseProgram(PROGRAM_TEXT), OBSERVED, {});

/** The predicates the host reads back (the rest are working relations). */
export const READ_BACK = [
  'active', 'live', 'edge', 'before', 'cycle', 'order_conflict', 'dup_pos', 'multi_producer', 'missing', 'ask', 'ask_cond',
  'ask_phase', 'ask_check', 'skip_breaks', 'skip_dep', 'stuck', 'halted', 'startable', 'due', 'na_check', 'no_exit_check',
  'orphan_need', 'ext_made', 'contradiction', 'maybe_supplied', 'supplied',
] as const;
