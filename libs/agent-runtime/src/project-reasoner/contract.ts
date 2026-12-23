/**
 * The seal of a plan and the DRAFT contract that feeds CLI Missions. The reasoner supplies M0a with a pre-derived
 * draft; M0a stays the owner of `contract.json`. The draft's `interface` slot is left EMPTY and marked `owner:
 *
 * Not here (kept honest): signing the seal into the signed chain as an `signedChange` (kind `local.project@1`) needs
 * signer; `sealPlan` returns the canonical text and its sha256, which is what gets signed.
 */
import { createHash } from 'node:crypto';
import { ANSWER_PLAN_NOTE, answerPhase, dueChecks } from './card.js';
import type { Derivation } from './reason.js';
import type { KnowledgeSet } from './schema.js';

/** caps a contract at 12 assertions (4.4b): a mission takes the next phase group. */
export const MAX_ASSERTIONS = 12;

export interface DraftAssertion {
  id: string;
  phase: string;
  check: string;
  behaviour: string;
  tool: 'shell';
  evidence: string;
  /** The check shape the validator session uses to know what instrument to write; never a command. */
  shape: string;
  source: string;
}
export interface DraftContract {
  v: 1;
  project: string;
  /** sha256 of the sealed plan this draft came from (the parent of every later mission). */
  plan_sha256: string;
  assertions: DraftAssertion[];
  interface: { owner: 'M0a'; entries: never[] };
  /** Phases whose checks are left for a later mission (the cap). */
  deferred_phases: string[];
  /**
   * §10 minor 2 and §11 minor 4: present ONLY when answer checks (a `checks: 'answer'` kind) were left out, because
   * they are confirmed by the person, not shell assertions. Absent otherwise, so every existing draft is unchanged.
   */
  note?: string;
}

/** Canonical JSON: keys sorted, so the same derivation always seals to the same bytes. */
export function canonical(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])]));
    return x;
  };
  return JSON.stringify(sort(v));
}

export interface SealedPlan { json: string; sha256: string }

/** `plan.json`: what was derived, in a form that can be signed. Only a derivation that completed can be sealed. */
export function sealPlan(d: Derivation, ks: KnowledgeSet): SealedPlan {
  if (!d.complete) throw new Error('a derivation that hit a limit cannot be sealed');
  const plan = {
    v: 1, project: d.facts.project, planned: d.planned, unplanned: d.unplanned,
    facts: { has: d.facts.has, lacks: d.facts.lacks, skip: d.facts.skip, done: d.facts.done },
    verdict: d.verdict, rule: d.rule, order: d.order, startable: d.startable,
    missing: d.missing, ask: d.ask, due: dueChecks(d, ks).map((c) => c.id),
  };
  const json = canonical(plan);
  return { json, sha256: createHash('sha256').update(json).digest('hex') };
}

/** The draft contract of a READY plan (null for any other verdict: a plan that needs input or is blocked starts no mission). */
export function draftContract(d: Derivation, ks: KnowledgeSet): DraftContract | null {
  if (d.verdict !== 'plan_ready') return null;
  const due = dueChecks(d, ks);
  // §3.8: an answer check is never a shell assertion; it is left out and the draft says why
  const all = due.filter((c) => !answerPhase(ks, c.phase));
  const leftOut = due.length - all.length;
  const phases = [...new Set(all.map((c) => c.phase))];
  const kept: string[] = [];
  let n = 0;
  for (const p of phases) {
    const k = all.filter((c) => c.phase === p).length;
    if (kept.length > 0 && n + k > MAX_ASSERTIONS) break;
    kept.push(p);
    n += k;
  }
  const take = all.filter((c) => kept.includes(c.phase));
  return {
    v: 1,
    project: d.facts.project,
    plan_sha256: sealPlan(d, ks).sha256,
    assertions: take.map((c) => ({ id: c.id, phase: c.phase, check: c.check, behaviour: c.behaviour, tool: 'shell', evidence: c.evidence, shape: c.shape, source: c.source })),
    interface: { owner: 'M0a', entries: [] },
    deferred_phases: phases.filter((p) => !kept.includes(p)),
    ...(leftOut > 0 ? { note: ANSWER_PLAN_NOTE } : {}),
  };
}
