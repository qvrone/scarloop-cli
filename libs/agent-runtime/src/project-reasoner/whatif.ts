/**
 * What-if: a fact changes and the card is re-derived from scratch (about 2 ms, no model); the two derivations are
 * compared AS SETS and every change is printed with the reason the reasoner gives for it: the proof of
 * `rel`/`off`/`covered`/`chosen`/`shadowed`, or the fact that a stated fact leaves its check as VERIFY. Nothing is
 * patched: the second derivation is a whole new derivation, so the diff can never say something the engine would not
 * say alone.
 */
import { proofTree, proofWords, type Tuple } from '../logic/datalog.js';
import { deriveProcedure, procFacts, type ProcDerivation, type ProcFacts } from './derive.js';
import type { KnowledgeSet } from './schema.js';

export type Change =
  | { has: string } | { lacks: string } | { has_obs: string } | { unset: string }
  | { task_class: string } | { tool_offered: string } | { tool_removed: string } | { skip: string } | { unskip: string };

const without = (xs: readonly string[], x: string): string[] => xs.filter((y) => y !== x);
const withx = (xs: readonly string[], x: string): string[] => [...new Set([...xs, x])];

/** The facts after one change. `unset` removes a statement (has, lacks and has_obs); asserting `has` after `lacks` replaces it, because a what-if asks "suppose the other were true". */
export function applyChange(f: ProcFacts, c: Change): ProcFacts {
  const n = procFacts({ ...f, has: [...f.has], has_obs: [...f.has_obs], lacks: [...f.lacks], tool_offered: [...f.tool_offered], skip: [...f.skip], attempts: { ...f.attempts } });
  if ('has' in c) { n.has = withx(n.has, c.has); n.lacks = without(n.lacks, c.has); }
  else if ('lacks' in c) { n.lacks = withx(n.lacks, c.lacks); n.has = without(n.has, c.lacks); n.has_obs = without(n.has_obs, c.lacks); }
  else if ('has_obs' in c) n.has_obs = withx(n.has_obs, c.has_obs);
  else if ('unset' in c) { n.has = without(n.has, c.unset); n.has_obs = without(n.has_obs, c.unset); n.lacks = without(n.lacks, c.unset); }
  else if ('task_class' in c) n.task_class = c.task_class;
  else if ('tool_offered' in c) n.tool_offered = withx(n.tool_offered, c.tool_offered);
  else if ('tool_removed' in c) n.tool_offered = without(n.tool_offered, c.tool_removed);
  else if ('skip' in c) n.skip = withx(n.skip, c.skip);
  else n.skip = without(n.skip, c.unskip);
  return n;
}

export interface PlanChange { kind: string; subject: string; text: string; proof: string[] }
export interface PlanDiff { changes: PlanChange[]; lines: string[]; before: string; after: string }

const set = (d: ProcDerivation, pred: string): Set<string> => new Set(d.p0(pred).map((t) => t.join('|')));
const pair = (x: string): string[] => x.split('|');
const proof = (d: ProcDerivation, pred: string, args: Tuple): string[] => {
  const p = proofTree(d.ev0, d.ctx0, pred, args);
  return p ? proofWords(p, 40) : [];
};

/** Compare two derivations as sets. `a` is before, `b` after; every change carries the reason from the AFTER derivation. */
export function diffPlans(a: ProcDerivation, b: ProcDerivation): PlanDiff {
  const out: PlanChange[] = [];
  const add = (kind: string, subject: string, text: string, pr: string[] = []) => out.push({ kind, subject, text, proof: pr });
  // procedures
  const ca = set(a, 'chosen'); const cb = set(b, 'chosen');
  for (const k of cb) if (!ca.has(k)) add('procedure_chosen', k, `procedure ${k} now applies`, proof(b, 'chosen', [k]));
  for (const k of ca) if (!cb.has(k)) {
    const why = b.p0('shadowed').some((t) => String(t[0]) === k) ? `${k} is shadowed (a refiner applies)` : b.p0('blocked').some((t) => String(t[0]) === k) ? `${k} is blocked (a tool it needs is not offered)` : `${k} no longer applies or is no longer chosen`;
    add('procedure_dropped', k, why, b.p0('shadowed').some((t) => String(t[0]) === k) ? proof(b, 'shadowed', [k]) : []);
  }
  // steps leaving or entering the plan (off) and the reason
  const oa = set(a, 'off'); const ob = set(b, 'off');
  for (const x of ob) if (!oa.has(x)) {
    const cov = b.p0('covered').find((t) => String(t[0]) === x);
    if (cov) add('step_off', x, `${x} leaves the plan (off; covered: it only makes ${String(cov[1])}, which a later step needs and ${b.facts.has_obs.includes(String(cov[1])) ? 'was observed' : 'you said you have'})`, proof(b, 'covered', cov));
    else add('step_off', x, `${x} leaves the plan (off: nothing relevant to this job needs it)`, proof(b, 'off', [x]));
  }
  for (const x of oa) if (!ob.has(x)) add('step_on', x, `${x} joins the plan`, proof(b, 'rel', [x]));
  // order and startable (pass 1)
  const sa = new Set(a.p1?.startable ?? []); const sb = new Set(b.p1?.startable ?? []);
  for (const x of sb) if (!sa.has(x)) add('startable_gained', x, `${x} is startable now`, []);
  for (const x of sa) if (!sb.has(x)) add('startable_lost', x, `${x} is no longer startable now`, []);
  const oaOrder = (a.p1?.order ?? []).join('>'); const obOrder = (b.p1?.order ?? []).join('>');
  if (oaOrder !== obOrder) add('order', 'order', `order: ${oaOrder || '(none)'}  ->  ${obOrder || '(none)'}`, []);
  // the contract: due checks, and checks a stated fact keeps as VERIFY
  const da = new Set((a.p1?.due ?? []).map(([p, c]) => `${p}|${c}`)); const db = new Set((b.p1?.due ?? []).map(([p, c]) => `${p}|${c}`));
  const va = set(a, 'verify_due'); const vb = set(b, 'verify_due');
  for (const x of db) if (!da.has(x)) add('check_added', pair(x)[1]!, `check ${pair(x)[1]} is now due (${pair(x)[0]})`, []);
  for (const x of da) if (!db.has(x)) {
    if (vb.has(x)) add('check_verify', pair(x)[1]!, `check ${pair(x)[1]} is NOT dropped: it becomes VERIFY (you said it, so the same check runs on your fact)`, []);
    else add('check_dropped', pair(x)[1]!, `check ${pair(x)[1]} (${pair(x)[0]}) is no longer due`, []);
  }
  for (const x of vb) if (!va.has(x) && !da.has(x) && !out.some((c) => c.kind === 'check_verify' && c.subject === pair(x)[1])) add('check_verify', pair(x)[1]!, `check ${pair(x)[1]} now runs as VERIFY on a fact you stated`, []);
  // verdict
  if (a.rule0 !== b.rule0 || (a.p1?.rule ?? '') !== (b.p1?.rule ?? '')) add('verdict', 'verdict', `verdict: ${a.rule0}${a.p1 ? ` / ${a.p1.rule}` : ''}  ->  ${b.rule0}${b.p1 ? ` / ${b.p1.rule}` : ''}`, []);
  // missing prerequisites
  const ma = new Set((a.p1?.missing ?? []).map((x) => x.join('|'))); const mb = new Set((b.p1?.missing ?? []).map((x) => x.join('|')));
  for (const x of mb) if (!ma.has(x)) add('missing', x, `${pair(x)[0]} is missing ${pair(x)[1]} (pr.r4.missing: blocked)`, []);
  for (const x of ma) if (!mb.has(x)) add('missing_cleared', x, `${pair(x)[0]} is no longer missing ${pair(x)[1]}`, []);
  const lines: string[] = [];
  for (const c of out) { lines.push(`  ${c.text}`); for (const l of c.proof.slice(0, 12)) lines.push(`      ${l}`); }
  return { changes: out, lines, before: `${a.rule0}${a.p1 ? ` / ${a.p1.rule}` : ''}`, after: `${b.rule0}${b.p1 ? ` / ${b.p1.rule}` : ''}` };
}

/** Derive, change one fact, derive again, compare. */
export async function whatIf(ks: KnowledgeSet, facts: ProcFacts, change: Change): Promise<{ before: ProcDerivation; after: ProcDerivation; diff: PlanDiff }> {
  const before = await deriveProcedure(ks, facts);
  const after = await deriveProcedure(ks, applyChange(facts, change));
  return { before, after, diff: diffPlans(before, after) };
}
