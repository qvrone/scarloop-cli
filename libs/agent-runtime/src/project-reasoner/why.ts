/**
 * `why` for any line of the card: the rule and the source facts that proved it, from the engine's own `proofTree`, in
 * plain words from templates (no model). A knowledge fact at the bottom of a proof carries its source (short name,
 * locator).
 */
import { checkProof, proofTree, whyNot, whyNotWords, type ProofCheck, type ProofNode, type Tuple, type Value } from '../logic/datalog.js';
import type { Derivation } from './reason.js';
import type { KnowledgeRow, KnowledgeSet } from './schema.js';
import { allRows } from './knowledge.js';
import { parseLocator } from './handbook/spans.js';
import { unitLines, type TextResolver } from './handbook/unit.js';

const q = (v: Value | null): string => (v === null ? 'anything' : String(v));

/** `"missing ml.train heldout_split"` to a predicate and its arguments. Numbers stay numbers (a `phase_of` position). */
export function parseLine(spec: string): { pred: string; args: Value[] } {
  const parts = spec.trim().split(/\s+/);
  const pred = parts.shift() ?? '';
  return { pred, args: parts.map((p) => (/^-?\d+$/.test(p) ? Number(p) : p)) };
}

const FACT_PHRASE: Record<string, (a: Tuple) => string> = {
  phase_of: ([p, k, n]) => `${q(p!)} is phase ${q(n!)} of ${q(k!)}`,
  dep: ([p, x]) => `${q(p!)} depends on ${q(x!)}`,
  needs: ([p, f]) => `${q(p!)} needs ${q(f!)}`,
  makes: ([p, f]) => `${q(p!)} makes ${q(f!)}`,
  needs_when: ([p, f, g]) => `${q(p!)} needs ${q(f!)} when ${q(g!)}`,
  phase_when: ([p, f]) => `${q(p!)} is only on when ${q(f!)}`,
  check: ([p, c]) => `${q(p!)} must pass check ${q(c!)}`,
  check_when: ([c, f]) => `check ${q(c!)} applies only when ${q(f!)}`,
  external: ([f]) => `${q(f!)} is supplied by the person; no phase makes it`,
  fact_key: ([f]) => `${q(f!)} is a known project fact`,
  proj_kind: ([k]) => `the project is a ${q(k!)}`,
  has: ([f]) => `you have ${q(f!)}`,
  lacks: ([f]) => `you do not have ${q(f!)}`,
  skip_phase: ([p]) => `you skipped ${q(p!)}`,
  done: ([p]) => `${q(p!)} is done`,
  off: ([p]) => `${q(p!)} is switched off`,
  denied: ([p]) => `the safety layer refused ${q(p!)}`,
  lint: () => 'the knowledge is being linted',
  // §12.1 m2: its meaning is only that the source says work in the phase continues (never that the phase has no end)
  open_end: ([p]) => `the source says work in ${q(p!)} continues`,
};
const DERIVED_PHRASE: Record<string, (a: Tuple) => string> = {
  active: ([p]) => `${q(p!)} is in the plan`,
  live: ([p]) => `${q(p!)} is a phase of a chosen kind, not skipped, not done`,
  edge: ([p, x]) => `${q(p!)} must come after ${q(x!)}`,
  before: ([x, p]) => `${q(x!)} comes before ${q(p!)}`,
  need: ([p, f]) => `${q(p!)} needs ${q(f!)} in this project`,
  supplied: ([p, f]) => `${q(f!)}, needed by ${q(p!)}, is made by a phase in the plan or you have it`,
  maybe_supplied: ([p, f]) => `${q(f!)}, needed by ${q(p!)}, may be made by a phase whose condition is not yet known`,
  missing: ([p, f]) => `${q(p!)} needs ${q(f!)}, which you do not have and nothing in the plan makes`,
  ask: ([p, f]) => `${q(p!)} needs ${q(f!)}, and it is not known whether you have it`,
  ask_cond: ([p, g]) => `whether ${q(p!)} needs something depends on ${q(g!)}, which is not known`,
  ask_phase: ([p, f]) => `whether phase ${q(p!)} is on depends on ${q(f!)}, which is not known`,
  ask_check: ([p, c]) => `whether check ${q(c!)} of ${q(p!)} applies is not known`,
  skip_breaks: ([p, x, f]) => `you skipped ${q(x!)}, which makes ${q(f!)}, needed by ${q(p!)}`,
  skip_dep: ([p, x]) => `you skipped ${q(x!)}, which ${q(p!)} depends on`,
  stuck: ([p]) => `${q(p!)} cannot run: something it needs is missing here or upstream`,
  halted: ([p]) => `${q(p!)} waits: a missing prerequisite, an answer or a refusal here or upstream`,
  startable: ([p]) => `${q(p!)} can start now`,
  due: ([p, c]) => `${q(p!)} must pass ${q(c!)} before it counts as done`,
  na_check: ([p, c]) => `check ${q(c!)} of ${q(p!)} does not apply`,
  cycle: ([p]) => `${q(p!)} comes before itself (a cycle in the knowledge)`,
  kb_bad: () => 'the shipped knowledge is inconsistent',
  any_missing: () => 'something is missing',
  any_ask: () => 'something needs an answer',
  has_kind: () => 'at least one chosen kind has admitted knowledge',
};
const ABSENT_PHRASE: Record<string, (p: Array<Value | null>) => string> = {
  has: ([f]) => `you did not say you have ${q(f!)}`,
  lacks: ([f]) => `you did not say you lack ${q(f!)}`,
  skip_phase: ([p]) => `${q(p!)} is not skipped`,
  done: ([p]) => `${q(p!)} is not done`,
  off: ([p]) => `${q(p!)} is not switched off`,
  lint: () => 'this is not a lint run',
  pw: ([p]) => `${q(p!)} has no phase_when condition`,
  pw_open: ([p]) => `no phase_when condition of ${q(p!)} is still unknown`,
  pw_off: ([p]) => `no phase_when condition of ${q(p!)} is false`,
  nc_open: ([p, f]) => `no condition of ${q(p!)}'s need ${q(f!)} is unknown`,
  nc_off: ([p, f]) => `no condition of ${q(p!)}'s need ${q(f!)} is false`,
  supplied: ([p, f]) => `nothing in the plan supplies ${q(f!)} for ${q(p!)}`,
  maybe_supplied: ([p, f]) => `no undecided phase could make ${q(f!)} for ${q(p!)}`,
  has_pred: ([p]) => `${q(p!)} has nothing before it`,
  halted: ([p]) => `${q(p!)} is not waiting on anything`,
  cond: ([c]) => `check ${q(c!)} has no condition`,
  cond_open: ([c]) => `no condition of check ${q(c!)} is unknown`,
  cond_off: ([c]) => `no condition of check ${q(c!)} is false`,
  made: ([f]) => `no phase makes ${q(f!)}`,
  external: ([f]) => `${q(f!)} is not declared as supplied by the person`,
  has_check: ([p]) => `${q(p!)} has no exit check`,
  open_end: ([p]) => `no source row says work in ${q(p!)} continues`,
  nc_: () => 'no such condition',
};

/** The source of a knowledge fact, for a leaf of a proof: `[short name: locator]`, or '' when the tuple is not a knowledge row. */
export function citationFor(ks: KnowledgeSet, pred: string, args: Tuple): string {
  const row = allRows(ks).find((r: KnowledgeRow) => r.rel === (pred as KnowledgeRow['rel']) && JSON.stringify(r.args) === JSON.stringify(args));
  if (!row) return '';
  const short = ks.sources.sources.find((s) => s.id === row.src.id)?.short ?? row.src.id;
  return ` [${short}: ${row.src.locator}${row.src.basis === 'inferred' ? '; inferred' : ''}]`;
}

/**
 * §3.8: for a row whose locator is a handbook span (`S.gsm.<phase>.txt#n@start-end`), the lines under its leaf: the
 * locator, the section, the lead-in and the FULL span, cut from the pinned text by the offsets; or one line saying
 * the text is not on this machine, or changed. Other rows print nothing more (unchanged). code review round 1 minor
 * 1: EVERY handbook row that states the tuple is printed (one block per row, in knowledge order), not only the first:
 * `dep(gsm.live, gsm.beta)` is stated by three units, and each is a source of the line.
 */
export function sourceTextLines(ks: KnowledgeSet, pred: string, args: Tuple, texts: TextResolver | undefined): string[] {
  const rows = allRows(ks).filter((r: KnowledgeRow) => r.rel === (pred as KnowledgeRow['rel']) && JSON.stringify(r.args) === JSON.stringify(args) && parseLocator(r.src.locator) !== null);
  const out: string[] = [];
  for (const row of rows) {
    const block = unitLines(texts, row.src.id, row.src.locator);
    // a one-line "not on this machine" / "changed" notice is printed once, not once per row
    if (block.length === 1 && out.includes(block[0]!)) continue;
    out.push(...block);
  }
  return out;
}

/** A proof tree as indented plain words with the knowledge sources at the leaves (and, given a resolver, the handbook text). */
export function proofLines(ks: KnowledgeSet, node: ProofNode, maxLines = 120, texts?: TextResolver): string[] {
  const lines: string[] = [];
  const go = (n: ProofNode, indent: string): void => {
    if (lines.length >= maxLines) return;
    if (n.kind === 'fact') {
      lines.push(`${indent}- ${(FACT_PHRASE[n.pred] ?? ((a: Tuple) => `${n.pred}(${a.join(', ')})`))(n.args)}${citationFor(ks, n.pred, n.args)}`);
      for (const t of sourceTextLines(ks, n.pred, n.args, texts)) lines.push(`${indent}    ${t}`);
    } else if (n.kind === 'cmp') lines.push(`${indent}- ${n.left} ${n.op} ${n.right}`);
    else if (n.kind === 'builtin') lines.push(`${indent}- ${n.pred}(${n.args.join(', ')})`);
    else if (n.kind === 'absent') lines.push(`${indent}- ${(ABSENT_PHRASE[n.pred] ?? ((p: Array<Value | null>) => `no ${n.pred}(${p.map(q).join(', ')})`))(n.pattern)}`);
    else {
      lines.push(`${indent}- ${(DERIVED_PHRASE[n.pred] ?? ((a: Tuple) => `${n.pred}(${a.join(', ')})`))(n.args)}${n.children.length ? ', because' : ''}`);
      for (const c of n.children) go(c, `${indent}    `);
    }
  };
  go(node, '');
  if (lines.length >= maxLines) lines.push('  ... (proof shortened)');
  return lines;
}

export interface Explanation { spec: string; holds: boolean; lines: string[]; proof: ProofNode | null }

/** Why does this line hold (its proof), or why not (the first thing that stops each rule)? One line of the card, one explanation. */
export function explain(d: Derivation, ks: KnowledgeSet, spec: string, texts?: TextResolver): Explanation {
  const { pred, args } = parseLine(spec);
  if (!d.complete) return { spec, holds: false, lines: [`the reasoner hit a limit (${d.limit ?? 'unknown'}); nothing derived counts, so there is no proof`], proof: null };
  const proof = proofTree(d.ev, d.ctx, pred, args);
  if (proof) return { spec, holds: true, lines: [`${spec} holds:`, ...proofLines(ks, proof, 120, texts)], proof };
  const wn = whyNot(d.checked, d.ctx, pred, args, d.ev);
  return { spec, holds: false, lines: [`${spec} does not hold:`, ...whyNotWords(wn)], proof: null };
}

/** The independent re-check of one proof (`project why --check`): never called while a card is built. */
export function explainCheck(d: Derivation, ks: KnowledgeSet, spec: string): ProofCheck {
  const e = explain(d, ks, spec);
  if (!e.proof) return { ok: false, reason: e.holds ? 'no proof' : 'the line does not hold, so there is nothing to check' };
  return checkProof(d.checked, d.ctx, e.proof);
}
