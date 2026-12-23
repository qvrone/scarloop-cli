/**
 * The procedure card: fixed templates fill it; the only model-written text is the validated 100-character `says` and
 * `ask_text` of the knowledge (written at WRITE time, printed by code). It prints, in this order: the job line and
 * the verdict, which procedures apply and why, the ASK lines, the derived order with the needs of each step, what is
 * startable, the done-when contract (written BEFORE any work), the verify and covered lines, and, after a failure,
 * the REPAIR block (what reopened and why). Every line can be asked `why` (`procWhy`). Nothing here calls
 * `checkProof`.
 */
import { proofTree, proofWords, whyNot, whyNotWords, type Tuple } from '../logic/datalog.js';
import type { ProcDerivation } from './derive.js';
import { explain } from './why.js';
import { allRows } from './knowledge.js';
import type { CheckDef, KindFile, KnowledgeRow, KnowledgeSet } from './schema.js';
import { parseLine } from './why.js';

const s = (v: unknown): string => String(v);
const uniq = <T,>(xs: readonly T[]): T[] => [...new Set(xs)];
const sortS = (xs: string[]): string[] => [...xs].sort();

interface Know {
  rows: KnowledgeRow[];
  rel(r: string): Array<Array<string | number>>;
  says(step: string): string;
  ask(fact: string): string | undefined;
  checkDef(c: string): CheckDef | undefined;
  stepOf(c: string): string | undefined;
  makerOf(f: string): string | undefined;
  kindOf(p: string): string | undefined;
  cap(p: string): number | undefined;
}
function know(ks: KnowledgeSet): Know {
  const rows = allRows(ks);
  const byRel = new Map<string, Array<Array<string | number>>>();
  for (const r of rows) byRel.set(r.rel, [...(byRel.get(r.rel) ?? []), r.args]);
  const rel = (r: string) => byRel.get(r) ?? [];
  const files: KindFile[] = ks.kinds;
  return {
    rows, rel,
    says: (p) => files.map((f) => f.texts?.says?.[p]).find((x) => x !== undefined) ?? p,
    ask: (f) => files.map((x) => x.texts?.ask_text?.[f]).find((x) => x !== undefined),
    checkDef: (c) => files.map((f) => f.check_def[c]).find((x) => x !== undefined),
    stepOf: (c) => rel('check').find((t) => s(t[1]) === c)?.[0] as string | undefined,
    makerOf: (f) => rel('makes').find((t) => s(t[1]) === f)?.[0] as string | undefined,
    kindOf: (p) => rel('phase_of').find((t) => s(t[0]) === p)?.[1] as string | undefined,
    cap: (p) => rel('retry_cap').find((t) => s(t[0]) === p)?.[1] as number | undefined,
  };
}

const evidenceText = (def: CheckDef | undefined): string => {
  if (!def?.evidence_kind) return 'evidence: not stated';
  if (def.evidence_kind === 'datalog') return `datalog: ${def.goal}`;
  return `${def.evidence_kind}: ${def.predicate}`;
};
const attemptsOf = (d: ProcDerivation, p: string): number => d.facts.attempts[p] ?? 0;
const q = (t: string | undefined, fallback: string): string => (t ? `"${t}"` : fallback);

/** Which procedures apply and why (ask `why <kind>`): one line per kind that serves the task's class. */
export function procedureLines(d: ProcDerivation, ks: KnowledgeSet): string[] {
  const k = know(ks);
  const cls = d.facts.task_class;
  if (cls === null) return [];
  const serving = sortS(uniq(k.rel('serves').filter((t) => s(t[1]) === cls).map((t) => s(t[0]))));
  const names = (pred: string) => new Set(d.p0(pred).map((t) => s(t[0])));
  const chosen = names('chosen'); const shadowed = names('shadowed'); const blocked = names('blocked'); const cand = names('cand'); const applies = names('applies'); const top = names('top');
  const clash = d.p0('clash').map((t) => [s(t[0]), s(t[1])]);
  const refinesOf = (kind: string) => k.rel('refines').filter((t) => s(t[0]) === kind).map((t) => s(t[1]));
  const lines: string[] = [];
  for (const kind of serving) {
    const lead = `  ${kind.padEnd(10)}`;
    const aw = k.rel('app_when').filter((t) => s(t[0]) === kind).map((t) => s(t[1]));
    const ex = k.rel('excl_when').filter((t) => s(t[0]) === kind).map((t) => s(t[1]));
    const eff = new Set(d.hasEff);
    if (shadowed.has(kind)) {
      const by = [...applies].filter((a) => closure(k, a).has(kind));
      lines.push(`${lead} shadowed: ${by.join(', ')} refines it and applies, so it is not asked about`);
    } else if (chosen.has(kind)) {
      const part = aw.length ? `; ${aw.map((f) => `${q(k.ask(f), f)} is yes`).join(', ')}` : '';
      lines.push(`${lead} applies: serves ${cls} [the AI's word, checked against the registered words]${part}; nothing excludes it`);
    } else if (blocked.has(kind)) {
      const miss = d.p0('cap_missing').filter((t) => s(t[0]) === kind).map((t) => s(t[1]));
      lines.push(`${lead} cannot run here: it needs the tool ${miss.join(', ')}, which is not offered; no other tool is substituted`);
    } else if (top.has(kind) && clash.some(([a, b]) => a === kind || b === kind)) {
      const other = uniq(clash.flatMap(([a, b]) => (a === kind ? [b] : b === kind ? [a] : []))).join(', ');
      lines.push(`${lead} clashes with ${other}: two unrelated procedures serve ${cls}; you choose`);
    } else if (cand.has(kind) && !applies.has(kind)) {
      const open = aw.filter((f) => !eff.has(f));
      const refines = refinesOf(kind);
      lines.push(`${lead} could apply: ${refines.length ? `it refines ${refines.join(', ')}, but only if ` : 'only if '}${open.map((f) => q(k.ask(f), f)).join(', ')}; you have not said`);
    } else if (ex.some((f) => eff.has(f))) {
      lines.push(`${lead} excluded: ${ex.filter((f) => eff.has(f)).map((f) => q(k.ask(f), f)).join(', ')} holds`);
    } else if (aw.some((f) => d.facts.lacks.includes(f))) {
      lines.push(`${lead} does not apply: you said no to ${aw.filter((f) => d.facts.lacks.includes(f)).map((f) => q(k.ask(f), f)).join(', ')}`);
    } else lines.push(`${lead} does not apply`);
  }
  return lines;
}
function closure(k: Know, kind: string): Set<string> {
  const out = new Set<string>();
  const go = (x: string): void => { for (const t of k.rel('refines')) if (s(t[0]) === x && !out.has(s(t[1]))) { out.add(s(t[1])); go(s(t[1])); } };
  go(kind);
  return out;
}

export interface AskLine { key: string; text: string; why: string }
/** What you are asked, from pass 0 (which procedure applies, a contradiction, a stated fact whose check is unknown, a skipped goal step) and then pass 1. */
export function askLines(d: ProcDerivation, ks: KnowledgeSet): AskLine[] {
  const k = know(ks);
  const out: AskLine[] = [];
  const text = (f: string, fallback: string): string => k.ask(f) ?? fallback;
  for (const t of d.p0('ask_apply')) out.push({ key: s(t[1]), text: text(s(t[1]), `Is ${s(t[1])} true? yes/no`), why: `it decides whether ${s(t[0])} applies` });
  for (const t of d.p0('contra')) out.push({ key: s(t[0]), text: `You said you both have and lack ${s(t[0])}. Which is true? yes/no`, why: 'a contradiction between what was said and what was observed' });
  for (const t of d.p0('verify_ask')) {
    const unknown = k.rel('check_when').filter((r) => s(r[0]) === s(t[1])).map((r) => s(r[1])).filter((f) => !d.hasEff.includes(f) && !d.facts.lacks.includes(f));
    for (const f of unknown) out.push({ key: f, text: text(f, `Is ${f} true? yes/no`), why: `it decides whether check ${s(t[1])} runs on the fact you stated` });
  }
  for (const t of d.p0('want_skipped')) out.push({ key: s(t[0]), text: `You skipped the step that makes ${s(t[0])}, which this job wants. Unskip it, or say you have ${s(t[0])}.`, why: 'a skipped goal step' });
  const p1 = d.p1;
  if (p1) {
    for (const [p, f] of p1.ask) out.push({ key: f, text: text(f, `Do you have ${f}? yes/no`), why: `${p} needs it` });
    for (const [p, g] of p1.askCond) out.push({ key: g, text: text(g, `Is ${g} true? yes/no`), why: `it changes what ${p} needs` });
    for (const [p, f] of p1.askPhase) out.push({ key: f, text: text(f, `Is ${f} true? yes/no`), why: `it decides whether step ${p} is on` });
    for (const [, c] of p1.askCheck) {
      for (const r of k.rel('check_when').filter((x) => s(x[0]) === c)) {
        const f = s(r[1]);
        if (!d.hasEff.includes(f) && !d.facts.lacks.includes(f)) out.push({ key: f, text: text(f, `Is ${f} true? yes/no`), why: `it changes the check ${c} and nothing else` });
      }
    }
    for (const [p, q2, f] of p1.skipBreaks) out.push({ key: q2, text: `You skipped ${q2}; ${p} needs ${f}. Say you have ${f}, or unskip ${q2}.`, why: 'a skipped step that something needs' });
    for (const [p, q2] of p1.skipDep) out.push({ key: q2, text: `You skipped ${q2}; ${p} depends on it. Say ${q2} is done, or unskip it.`, why: 'a skipped dependency' });
    for (const [p, x] of p1.missing) out.push({ key: x, text: `${p} needs ${x}, which you said you do not have, and nothing in the plan makes it.`, why: 'MISSING' });
  }
  const seen = new Set<string>();
  return out.filter((l) => { const key = `${l.key}|${l.why}`; if (seen.has(key)) return false; seen.add(key); return true; });
}

const HEADLINE: Record<string, string> = {
  plan_ready: 'PLAN READY', needs_input: 'NEEDS INPUT', blocked: 'BLOCKED', kb_refused: 'KNOWLEDGE REFUSED', unknown: 'UNKNOWN', none: 'NO PROCEDURE',
  choose: 'CHOOSE', escalate: 'ESCALATE', already_done: 'ALREADY DONE', go: 'GO', cannot: 'CANNOT',
};

/** The repair block: what reopened and why, derived from pass 0 (no second program). Empty when nothing failed. */
export function repairLines(d: ProcDerivation, ks: KnowledgeSet): string[] {
  const k = know(ks);
  const failed = d.facts.failed_check;
  const reopen = sortS(d.p0('reopen').map((t) => s(t[0])));
  const exhausted = d.p0('exhausted').map((t) => s(t[0]));
  const escalate = d.p0('escalate').map((t) => s(t[0]));
  if (!failed.length && !reopen.length && !escalate.length) return [];
  const L: string[] = [];
  const stale = sortS(d.p0('stale').map((t) => s(t[0])));
  const blamed = new Set(d.p0('blamed').map((t) => s(t[0])));
  const rootFacts = new Set(d.p0('stale_root').map((t) => s(t[0])));
  const applied = d.rule0 === 'p0.r8.go';
  for (const c of failed) L.push(`REPAIR${applied ? '' : ' (derived, not applied: the run stops before any step starts)'}  check ${c} is not proven (${k.checkDef(c)?.behaviour ?? c})`);
  const capText = (p: string) => `attempt ${attemptsOf(d, p)} of ${k.cap(p) ?? '?'}`;
  for (const p of reopen) {
    const reasons: string[] = [];
    if (blamed.has(p)) {
      const cs = failed.filter((c) => k.rel('blames').some((t) => s(t[0]) === c && s(t[1]) === p) || (k.stepOf(c) === p && !k.rel('blames').some((t) => s(t[0]) === c)));
      reasons.push(`${cs.join(', ')} failed and ${cs.some((c) => k.stepOf(c) === p) ? 'is its own check' : 'blames it'}`);
    }
    const madeRoot = k.rel('makes').filter((t) => s(t[0]) === p && rootFacts.has(s(t[1]))).map((t) => s(t[1]));
    for (const f of madeRoot) {
      const who = exhausted.filter((x) => k.rel('doubts').some((t) => s(t[0]) === x && s(t[1]) === f));
      if (who.length) reasons.push(`${who.join(', ')} is at its retry cap (${who.map((w) => `${attemptsOf(d, w)} of ${k.cap(w)}`).join(', ')}) and doubts ${f}, so ${f} is no longer trusted`);
      else if (!blamed.has(p)) reasons.push(`its product ${f} is no longer trusted`);
    }
    if (!reasons.length) {
      const built = stale.filter((f) => k.rel('needs').some((t) => s(t[0]) === p && s(t[1]) === f) || k.rel('needs_when').some((t) => s(t[0]) === p && s(t[1]) === f));
      if (built.length) reasons.push(`collateral: it was built on ${built.join(', ')}, which is no longer trusted (not counted as a failure of ${p})`);
      else reasons.push('something it depends on reopened (collateral)');
    }
    L.push(`  REOPEN ${p.padEnd(14)} ${reasons.join('; ')}   (${capText(p)})`);
  }
  for (const p of escalate) L.push(`  ESCALATE ${p}: at its retry cap (${attemptsOf(d, p)} of ${k.cap(p)}) and its knowledge names no premise to doubt: one question to you, never a guess`);
  if (stale.length) L.push(`  no longer trusted (stated or observed): ${stale.join(', ')}`);
  if (reopen.length && d.p1) L.push(`  plan now: ${d.p1.order.join(' -> ')}   startable: ${d.p1.startable.join(', ') || 'none'}`);
  return L;
}

export interface CardOptions { title?: string }

/** The card as plain text. Pure: the same derivation gives the same text. */
export function renderProcCard(d: ProcDerivation, ks: KnowledgeSet, options: CardOptions = {}): string {
  const k = know(ks);
  const L: string[] = [];
  const cls = d.facts.task_class ?? 'no class';
  L.push(`job: ${options.title ?? '(untitled)'}    class: ${cls}`);
  if (!d.complete) {
    L.push(`${HEADLINE.unknown}  the reasoner stopped at a limit${d.limit ? ` (${d.limit})` : ''}; nothing derived counts, so no plan is shown`);
    return L.join('\n') + '\n';
  }
  const verdictWord = d.p1 ? `${HEADLINE[d.p1.verdict] ?? d.p1.verdict}` : HEADLINE[d.verdict0] ?? d.verdict0;
  L.push(`${verdictWord}   [pass 0: ${d.rule0}${d.p1 ? `; pass 1: ${d.p1.rule}` : ''}]`);
  const proc = procedureLines(d, ks);
  if (proc.length) { L.push('procedures that apply (ask `why <procedure>`):'); L.push(...proc); }
  else if (d.verdict0 === 'none') L.push('  no registered procedure serves this class: the plain harness runs as today');
  const asks = askLines(d, ks);
  for (const a of asks) L.push(a.why === 'MISSING' ? `  MISSING  ${a.key.padEnd(20)} ${a.text}` : `  ASK  ${a.key.padEnd(20)} ${q(a.text, a.key)}   (${a.why})`);
  const p1 = d.p1;
  if (d.verdict0 === 'escalate') L.push('  nothing is started: the reasoner stops here and asks you once (below)');
  if (d.verdict0 === 'already_done') L.push('  every wanted fact is observed: no plan, nothing runs');
  if (p1 && p1.order.length) {
    const has = new Set(d.facts.has); const obs = new Set(d.facts.has_obs);
    const pos = new Map(p1.order.map((p, i) => [p, i + 1]));
    L.push('order, forced = a proof exists (`why <step>`):');
    for (const [i, p] of p1.order.entries()) {
      const needs = sortS(uniq([...k.rel('needs').filter((t) => s(t[0]) === p).map((t) => s(t[1])), ...p1.need.filter(([x]) => x === p).map(([, f]) => f)]));
      const needTxt = needs.map((f) => {
        const mk = k.makerOf(f);
        const label = d.facts.lacks.includes(f) ? 'you said you lack it' : obs.has(f) && !d.p0('stale').some((t) => s(t[0]) === f) ? 'found' : has.has(f) && !d.p0('stale').some((t) => s(t[0]) === f) ? 'you' : mk && pos.has(mk) ? `made by ${pos.get(mk)}` : 'unknown';
        return `${f} (${label})`;
      });
      const makes = sortS(k.rel('makes').filter((t) => s(t[0]) === p).map((t) => s(t[1])));
      L.push(`  ${i + 1} ${p.padEnd(14)} ${k.says(p)}${needTxt.length ? `   needs ${needTxt.join(', ')}` : ''}${makes.length ? `   makes ${makes.join(', ')}` : ''}`);
    }
    L.push(`startable now: ${p1.startable.length ? p1.startable.join(', ') : 'none (waiting on the lines above)'}`);
    const dueSet = new Set(p1.due.map(([p, c]) => `${p}|${c}`));
    L.push('done-when (the contract, written BEFORE any work):');
    for (const p of p1.order) for (const c of sortS(k.rel('check').filter((r) => s(r[0]) === p).map((t) => s(t[1])))) {
      if (!dueSet.has(`${p}|${c}`)) continue;
      const cond = k.rel('check_when').filter((r) => s(r[0]) === c).map((r) => s(r[1]));
      L.push(`  ${c.padEnd(20)} ${k.checkDef(c)?.behaviour ?? c}   (${evidenceText(k.checkDef(c))})${cond.length ? `\n  ${''.padEnd(20)} <- due only because ${cond.join(' and ')} holds` : ''}`);
    }
    for (const [p, c] of p1.naCheck) L.push(`  not applicable (you said no): ${c} of ${p}`);
    if (p1.askCheck.length) L.push(`  pending your answer: ${uniq(p1.askCheck.map(([, c]) => c)).join(', ')}`);
  }
  // pass 0 relevance: what is OFF and why, and what a stated fact must still verify
  const off = sortS(d.p0('off').map((t) => s(t[0])));
  const covered = d.p0('covered').map((t) => [s(t[0]), s(t[1])]);
  for (const p of d.verdict0 === 'already_done' ? [] : off) {
    const c = covered.find(([x]) => x === p);
    if (c) {
      const consumer = d.p0('rel').map((t) => s(t[0])).find((r) => k.rel('needs').concat(k.rel('needs_when')).some((t) => s(t[0]) === r && s(t[1]) === c[1]));
      const how = d.facts.has_obs.includes(c[1]!) ? 'observed' : 'you said you have it';
      L.push(`  OFF ${p}: covered, it only makes ${c[1]}, which ${consumer ?? 'a later step'} needs and ${how}`);
    } else L.push(`  OFF ${p}: nothing relevant to this job needs it`);
  }
  for (const t of d.p0('verify_due')) {
    const f = d.p0('said_only').filter((x) => s(x[0]) === s(t[0])).map((x) => s(x[1]));
    L.push(`  VERIFY ${s(t[1]).padEnd(14)} you said ${f.join(', ')} (stated, not observed), so ${s(t[0])} is skipped but this check still runs on it`);
  }
  L.push(...repairLines(d, ks));
  return L.join('\n') + '\n';
}

/** `why <line>`: the proof of any pass-0 or pass-1 line, in plain words (templates only, no model). */
export function procWhy(d: ProcDerivation, ks: KnowledgeSet, spec: string): { holds: boolean; lines: string[] } {
  const { pred, args } = parseLine(spec);
  const tuple = args as Tuple;
  if (!d.complete) return { holds: false, lines: [`the reasoner hit a limit (${d.limit ?? 'unknown'}); nothing derived counts, so there is no proof`] };
  const p = proofTree(d.ev0, d.ctx0, pred, tuple);
  if (p) return { holds: true, lines: [`${spec} holds:`, ...proofWords(p)] };
  if (d.p1) { const e = explain(d.p1, ks, spec); if (e.holds) return { holds: true, lines: e.lines }; }
  const wn = whyNot(d.checked0, d.ctx0, pred, tuple, d.ev0);
  return { holds: false, lines: [`${spec} does not hold:`, ...whyNotWords(wn)] };
}
