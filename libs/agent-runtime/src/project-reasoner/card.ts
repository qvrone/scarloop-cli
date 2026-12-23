/**
 * The plan card: fixed templates fill it; the model writes no word of it. It prints, in this order: the project line,
 * the verdict line, the MISSING / ASK / SKIP lines, the forced order, the sources, and the validation contract
 * ("done-when", written before any work). Every line can be asked `why` (`why.ts`).
 *
 * Nothing here calls `evaluate` either. Where a line's facts came from is read from the derivation's OWN evaluation
 * (`proofTree` on `d.ev`), and only when the facts carry `origins`; without them the card is byte for byte as before.
 */
import { proofTree, trustOf, type ProofNode, type Tuple } from '../logic/datalog.js';
import { SEED_ATTRIBUTIONS } from '../procedure-seed/attribution.js';
import { classOfLeaf, overridesOf, PROJECT_CLASSES } from './classes.js';
import { allRows, kindOfPhase } from './knowledge.js';
import { answerChecked } from './registry.js';
import type { Derivation } from './reason.js';
import type { CheckDef, KnowledgeRow, KnowledgeSet } from './schema.js';
import { unitTextOf, type TextResolver } from './handbook/unit.js';
import { flagWordsIn, productWordIn } from './handbook/lint-lists.js';

/**
 * The notices owed when sourced content reaches a person: EPF, then each used source's own `attribution`, once each,
 * in first-use order.
 */
export const attributionForSources = (ids: readonly string[], ks?: KnowledgeSet): string[] => {
  const out: string[] = [];
  if (ids.includes('S.epf')) {
    const a = SEED_ATTRIBUTIONS['epf-1.5.1.5'];
    out.push('', a.text, ...a.links.map((l) => `${l.label}: ${l.url}`));
  }
  const notices: string[] = [];
  for (const id of ids) {
    const t = ks?.sources.sources.find((s) => s.id === id)?.attribution;
    if (typeof t === 'string' && t !== '' && !notices.includes(t)) notices.push(t);
  }
  if (notices.length) out.push('', ...notices);
  return out;
};

export const NO_RUNNER_NOTE = 'plan only; no runner for this kind yet';
/** §3.8 and §11 minor 4: a kind whose checks are the person's answer starts no mission. */
export const ANSWER_PLAN_NOTE = 'plan only: checks confirmed by the person';

/** Is this phase's kind one whose checks are confirmed by the person (the registry field `checks: 'answer'`)? */
export const answerPhase = (ks: KnowledgeSet, phase: string): boolean => answerChecked(kindOfPhase(ks).get(phase) ?? '');

const pad = (s: string, n: number): string => (s.length >= n ? `${s} ` : s.padEnd(n));
const uniq = <T,>(xs: readonly T[]): T[] => [...new Set(xs)];

/**
 * code review M3: is this a REFERENCE kind, a rule set cut from reference pages that each carry their own origin,
 * rather than one handbook (GOV.UK, PM²) or a hand-written kind (ml-model, llm-app)? Decided from the knowledge
 * alone: every source row its rows cite carries a `licence`. A reference kind's card says "the source says", marks
 * product names, and prints its unforced phases as "any order"; every other card is byte for byte what it was.
 */
export function isReferenceKind(ks: KnowledgeSet, kind: string): boolean {
  const file = ks.kinds.find((k) => k.kind === kind);
  if (file === undefined || file.facts.length === 0) return false;
  const rows = uniq(file.facts.map((r) => r.src.id)).map((id) => ks.sources.sources.find((s) => s.id === id));
  return rows.every((s) => s !== undefined && typeof s.licence === 'string' && s.licence !== '');
}
const referencePhase = (ks: KnowledgeSet, phase: string): boolean => isReferenceKind(ks, kindOfPhase(ks).get(phase) ?? '');
/** "the handbook says" or, for a reference kind, "the source says". */
const saysWords = (reference: boolean): string => (reference ? 'the source says' : 'the handbook says');

/** A reference-kind phase named by its source (code review M3): `<id> (<origin short>, "<page title>": <n> checks)`. */
function referenceLabel(d: Derivation, ks: KnowledgeSet, p: string): string {
  const row = allRows(ks).find((r) => r.rel === 'phase_of' && String(r.args[0]) === p);
  const src = row === undefined ? undefined : ks.sources.sources.find((s) => s.id === row.src.id);
  const n = d.due.filter(([dp]) => dp === p).length;
  return `${p} (${src?.short ?? row?.src.id ?? '?'}, "${src?.title ?? '?'}": ${n} checks)`;
}

/** The covers line's product note of a reference kind (code review M3): how many of its checks name a single-vendor product. */
function productNote(ks: KnowledgeSet, kind: string): string {
  if (!isReferenceKind(ks, kind)) return '';
  const file = ks.kinds.find((k) => k.kind === kind)!;
  const checks = file.facts.filter((r) => r.rel === 'check');
  const n = checks.filter((r) => productWordIn(file.check_def[String(r.args[1])]?.behaviour ?? '') !== null).length;
  return n > 0 ? `; ${n} of ${checks.length} checks name a product of one vendor; they may not apply to your stack` : '';
}

export interface CheckLine { phase: string; check: string; id: string; behaviour: string; source: string; shape: string; evidence: string }

const shortOf = (ks: KnowledgeSet, id: string): string => ks.sources.sources.find((s) => s.id === id)?.short ?? id;
const checkDef = (ks: KnowledgeSet, c: string): CheckDef | undefined => ks.kinds.map((k) => k.check_def[c]).find((x) => x !== undefined);

/** The ids `VAL-<phase>-<n>`: n counts the phase's checks in knowledge-file order, so an id never moves when a conditional check switches. */
export function checkIds(ks: KnowledgeSet): Map<string, string> {
  const ids = new Map<string, string>();
  const n = new Map<string, number>();
  for (const r of allRows(ks)) {
    if (r.rel !== 'check') continue;
    const [p, c] = [String(r.args[0]), String(r.args[1])];
    n.set(p, (n.get(p) ?? 0) + 1);
    ids.set(`${p}\u0000${c}`, `VAL-${p}-${n.get(p)}`);
  }
  return ids;
}

/** The due checks of the plan, in plan order (phase order, then knowledge order inside a phase). */
export function dueChecks(d: Derivation, ks: KnowledgeSet): CheckLine[] {
  const ids = checkIds(ks);
  const rowsOf = allRows(ks).filter((r) => r.rel === 'check');
  const out: CheckLine[] = [];
  for (const p of d.order) {
    for (const r of rowsOf.filter((x) => String(x.args[0]) === p)) {
      const c = String(r.args[1]);
      if (!d.due.some(([dp, dc]) => dp === p && dc === c)) continue;
      const def = checkDef(ks, c);
      out.push({
        phase: p, check: c, id: ids.get(`${p}\u0000${c}`)!, behaviour: def?.behaviour ?? c, source: `${shortOf(ks, r.src.id)}, ${r.src.locator}`,
        shape: def?.shape ?? '', evidence: def?.evidence ?? '',
      });
    }
  }
  return out;
}

/** Why a phase is forced after each direct predecessor, from the knowledge (the proof itself is `why edge P Q`). */
function forcedText(d: Derivation, p: string): string {
  const parts: string[] = [];
  const needs = new Map(d.need.filter(([x]) => x === p).map(([, f]) => [f, true] as const));
  for (const [x, q] of d.edges.filter(([a]) => a === p)) {
    const makes = d.ctx.observed.makes!.filter((m) => m[0] === q && needs.has(String(m[1])) && !d.facts.has.includes(String(m[1]))).map((m) => String(m[1]));
    const dep = d.ctx.observed.dep!.some((e) => e[0] === x && e[1] === q);
    const bits = [...makes.map((f) => `${q} makes ${f}`), ...(dep ? [`depends on ${q}`] : [])];
    parts.push(...bits);
  }
  return parts.length ? `(forced: ${uniq(parts).join('; ')})` : '';
}

/**
 * §12.1 E5 and m7: for a phase IN THE PLAN (`d.active`) with an admitted `open_end` row, the one done-when line, in
 * plan order. `<P>` is the phase id from the row; `<unit>` is cut from the pinned text, or the row's `src.quote`
 * without the text. It says "was found", never "the handbook states".
 */
export function openEndLines(d: Derivation, ks: KnowledgeSet, texts?: TextResolver): string[] {
  const out: string[] = [];
  const rows = allRows(ks).filter((r) => r.rel === 'open_end');
  for (const p of d.order) {
    if (!d.active.includes(p)) continue;
    for (const r of rows.filter((x) => String(x.args[0]) === p)) {
      const unit = unitTextOf(texts, r.src.id, r.src.locator) ?? r.src.quote;
      out.push(`${String(r.args[0])}  no done-check: no done-condition for this phase was found on the handbook page. The page says the work continues: "${unit}"  (${shortOf(ks, r.src.id)}, ${r.src.locator})`);
    }
  }
  return out;
}

/**
 * §3.4 and §3.8: an answer check's card text, "the person confirms: <unit>", plus "the handbook says: <flag words>"
 * when the unit holds any word of the labelled flag list (`lint-lists.ts`). code review M3: for a reference kind
 * (`reference`), "the source says: <flag words>", and "(names a product: <word>)" when the unit names a single-vendor
 * product (the LINT LIST `PRODUCT_WORDS`).
 */
export function confirmText(behaviour: string, reference = false): string {
  const flags = flagWordsIn(behaviour);
  const said = flags.length ? `  ${saysWords(reference)}: ${flags.join(', ')}` : '';
  const product = reference ? productWordIn(behaviour) : null;
  return `the person confirms: ${behaviour}${said}${product === null ? '' : `  (names a product: ${product})`}`;
}

const SKIP_BREAKS =(q: string, p: string, f: string) => `you skipped ${q}; ${p} needs ${f}: say you have ${f}, or unskip ${q}`;
const SKIP_DEP = (q: string, p: string) => `you skipped ${q}; ${p} depends on it: say ${q} is done, or unskip ${q}`;

export interface CardLine {
  kind: 'MISSING' | 'ASK' | 'SKIP'; key: string; text: string;
  /** The line's proof rests on a `has` / `lacks` fact the model stated and the person has not confirmed. */
  marked?: boolean;
  /** The proof nodes `trustOf` visited for this line (set only when the facts carry origins and the proof exists). */
  trustNodes?: number;
}

/** The suffix of a marked action line. */
export const MODEL_MARK = '  [the AI read this, you have not confirmed it]';

/**
 * Does the proof rest on a POSITIVE `has` / `lacks` leaf the model stated? `absent` nodes (`not has(F)`) are skipped
 * entirely (an unasked fact is not the model's claim), and `proj_kind` never marks (the kinds have their own CONFIRM
 * line). Shared subproofs are visited once (memoised by node identity).
 */
function restsOnModel(facts: Derivation['facts'], root: ProofNode): boolean {
  const seen = new Set<ProofNode>();
  const stack: ProofNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    if (n.kind === 'fact') {
      if ((n.pred === 'has' || n.pred === 'lacks') && classOfLeaf(facts, n.pred, n.args) === 'model') return true;
    } else if (n.kind === 'derived') {
      for (const c of n.children) stack.push(c);
    }
  }
  return false;
}

/**
 * The ASK line's text. For a phase of a `checks: 'answer'` kind, the handbook's own unit that states the need is
 * printed from the pinned text (the file holds no `texts`).
 */
function askText(ks: KnowledgeSet, p: string, f: string, rows: readonly KnowledgeRow[], texts: TextResolver | undefined): string {
  const plain = `needed by ${p}  (do you have it? yes/no)`;
  if (!answerPhase(ks, p)) return plain;
  const need = rows.find((r) => r.rel === 'needs' && String(r.args[0]) === p && String(r.args[1]) === f);
  const unit = need === undefined ? null : unitTextOf(texts, need.src.id, need.src.locator);
  return unit === null ? `${plain}  (the handbook's words: source text not on this machine)` : `needed by ${p}, ${saysWords(referencePhase(ks, p))}: "${unit}"  (do you have it? yes/no)`;
}

/** The lines a person has to act on, derived from the Evaluation (not from prose). Missing first, then asks, then skips. */
export function actionLines(d: Derivation, ks: KnowledgeSet, texts?: TextResolver): CardLine[] {
  const out: CardLine[] = [];
  const rows = allRows(ks);
  // With origins, each line's root fact is looked up in the derivation's own evaluation (no evaluate, no checkProof).
  // Without origins `trace` returns {} and every line is exactly the object it was before.
  const origins = d.facts.origins;
  const trustOptions = origins === undefined ? undefined : { overrides: overridesOf(d.facts), observed: Object.keys(d.ctx.observed) };
  const trace = (pred: string, args: Tuple): Pick<CardLine, 'marked' | 'trustNodes'> => {
    if (trustOptions === undefined) return {};
    const tree = proofTree(d.ev, d.ctx, pred, args);
    if (tree === null) return {};
    const trust = trustOf(tree, PROJECT_CLASSES, trustOptions);
    return { marked: restsOnModel(d.facts, tree), trustNodes: trust.nodes };
  };
  for (const [p, f] of d.missing) out.push({ kind: 'MISSING', key: f, text: `needed by ${p}  (you said you do not have it, and no phase in the plan makes it)`, ...trace('missing', [p, f]) });
  for (const [p, f] of d.ask) out.push({ kind: 'ASK', key: f, text: askText(ks, p, f, rows, texts), ...trace('ask', [p, f]) });
  for (const [p, g] of d.askCond) {
    const what = uniq(rows.filter((r) => r.rel === 'needs_when' && String(r.args[0]) === p && String(r.args[2]) === g).map((r) => String(r.args[1])));
    out.push({ kind: 'ASK', key: g, text: `decides whether ${p} needs ${what.join(', ')}  (yes/no?)`, ...trace('ask_cond', [p, g]) });
  }
  for (const [p, f] of d.askPhase) out.push({ kind: 'ASK', key: f, text: `decides whether phase ${p} is on  (yes/no?)`, ...trace('ask_phase', [p, f]) });
  for (const [p, c] of d.askCheck) {
    const unknown = rows.filter((r) => r.rel === 'check_when' && String(r.args[0]) === c).map((r) => String(r.args[1]))
      .filter((f) => !d.facts.has.includes(f) && !d.facts.lacks.includes(f));
    const fs = uniq(unknown);
    const extra = fs.length ? trace('ask_check', [p, c]) : {};
    for (const f of fs) out.push({ kind: 'ASK', key: f, text: `decides whether check ${c} applies  (yes/no?)`, ...extra });
  }
  for (const [p, q, f] of d.skipBreaks) out.push({ kind: 'SKIP', key: q, text: SKIP_BREAKS(q, p, f), ...trace('skip_breaks', [p, q, f]) });
  for (const [p, q] of d.skipDep) out.push({ kind: 'SKIP', key: q, text: SKIP_DEP(q, p), ...trace('skip_dep', [p, q]) });
  for (const f of d.contradictions) out.push({ kind: 'ASK', key: f, text: 'you said you both have it and lack it  (which is true? yes/no)', ...trace('contradiction', [f]) });
  const seen = new Set<string>();
  return out.filter((l) => { const k = `${l.kind}|${l.key}|${l.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

const HEADLINE: Record<string, string> = {
  plan_ready: 'PLAN READY', needs_input: 'NEEDS INPUT', blocked: 'BLOCKED', cannot: 'CANNOT', kb_refused: 'KNOWLEDGE REFUSED', unknown: 'UNKNOWN',
};

/** The sources of the facts the plan rests on, in first-use order (the rows of the planned kinds). */
export function sourcesUsed(d: Derivation, ks: KnowledgeSet): string[] {
  const rows = ks.kinds.filter((k) => d.planned.includes(k.kind)).flatMap((k) => k.facts);
  return uniq(rows.map((r: KnowledgeRow) => r.src.id));
}

/**
 * The plan card as plain text. Pure: same derivation (and resolver), same text. `texts` resolves a handbook source's
 * pinned text for the ASK lines of an answer-checked kind; the card itself reads no file.
 */
export function renderCard(d: Derivation, ks: KnowledgeSet, texts?: TextResolver): string {
  const L: string[] = [];
  const kinds = d.planned.length ? d.planned.join(', ') : 'none planned';
  const note = d.unplanned.length ? `  (${d.unplanned.map((k) => `${k}: no admitted knowledge yet; not planned`).join('; ')})` : '';
  L.push(`${pad(`project: ${d.facts.project}`, 34)}kinds: ${kinds}${note}`);
  // code review M3: a reference kind's covers line says how many of its checks name one vendor's product
  for (const k of ks.kinds.filter((x) => d.planned.includes(x.kind))) L.push(`${k.kind}: ${k.covers}${productNote(ks, k.kind)}`);

  const actions = d.complete ? actionLines(d, ks, texts) : [];
  const missingN = actions.filter((a) => a.kind === 'MISSING').length;
  const askN = actions.length - missingN;
  const head = HEADLINE[d.verdict] ?? 'UNKNOWN';
  // code review minor 12: a reference kind whose checks are all the person's answers says how many wait to be
  // confirmed
  const kindOf = kindOfPhase(ks);
  const toConfirm = d.planned.filter((k) => isReferenceKind(ks, k) && answerChecked(k))
    .map((k) => [k, d.due.filter(([p]) => kindOf.get(p) === k).length] as const).filter(([, n]) => n > 0)
    .map(([k, n]) => `; ${k}: ${n} checks to confirm`).join('');
  if (d.verdict === 'cannot') L.push(`${head}  no admitted knowledge for this project's kind; nothing is planned (the knowledge can be proposed, never guessed)`);
  else if (d.verdict === 'kb_refused') L.push(`${head}  Scarloop's own knowledge is inconsistent (a fault of ours, not of your project); nothing is planned`);
  else if (d.verdict === 'unknown') L.push(`${head}  the reasoner stopped at a limit${d.limit ? ` (${d.limit})` : ''}; nothing derived counts, so no plan is shown`);
  else if (d.verdict === 'plan_ready') L.push(`${head}  0 prerequisites missing, nothing to ask${toConfirm}`);
  else L.push(`${head}  ${missingN} prerequisites missing, ${askN} to ask${toConfirm}`);
  for (const a of actions) L.push(`  ${pad(a.kind, 8)} ${pad(a.key, 20)} ${a.text}${a.marked === true ? MODEL_MARK : ''}`);
  // card-only lines (never in `actions`, never counted in the headline); printed only when the facts carry origins
  const origins = d.facts.origins;
  if (origins !== undefined) {
    const unconfirmed = d.planned.filter((k) => origins.kinds[k] !== 'person');
    if (unconfirmed.length) L.push(`  ${pad('CONFIRM', 8)} ${pad('kinds', 20)} the AI chose these kinds: ${unconfirmed.join(', ')}  (say confirm_kinds if they are right)`);
    for (const c of origins.corrections) {
      L.push(`you corrected: ${c.fact} (the AI said you ${c.was === 'has' ? 'have it' : 'lack it'}; you said you ${c.was === 'has' ? 'lack it' : 'have it'})`);
    }
  }

  const showPlan = d.complete && d.planned.length > 0 && d.verdict !== 'kb_refused';
  // code review M3: a reference kind's phase is named by its source and page beside its id
  const label = (p: string): string => (referencePhase(ks, p) ? referenceLabel(d, ks, p) : p);
  if (showPlan && d.order.length) {
    L.push('order (forced = a proof exists, shown with `why`):');
    // code review M3: a reference kind's phase that no dep row and no needs/makes edge places is in no order: it is
    // listed once as "any order", never drawn with "->" (no reusable source says one concern comes before another)
    const anyOrder = d.order.filter((p) => referencePhase(ks, p) && !d.edges.some(([a, b]) => a === p || b === p));
    d.order.filter((p) => !anyOrder.includes(p)).forEach((p, i) => {
      const forced = forcedText(d, p);
      L.push(`  ${i === 0 ? '' : '-> '}${i + 1} ${label(p)}${forced ? ` ${forced}` : ''}`);
    });
    if (anyOrder.length) L.push(`  any order: ${anyOrder.map(label).join(', ')}`);
    L.push(`startable now: ${d.startable.length ? d.startable.join(', ') : 'none (waiting on the lines above)'}`);
  }
  if (d.facts.skip.length) L.push(`skipped by you: ${d.facts.skip.join(', ')}`);
  if (d.facts.done.length) L.push(`done: ${d.facts.done.join(', ')}`);
  if (d.planned.length && d.complete) {
    const used = sourcesUsed(d, ks);
    // code review round 1 minor 2: one name per source, not one per page of it
    L.push(`sources: ${uniq(used.map((id) => shortOf(ks, id))).join('; ')}`);
    L.push(...attributionForSources(used, ks));
  }
  if (showPlan && d.active.length) {
    const lines = dueChecks(d, ks);
    L.push('done-when (the validation contract, written before any work):');
    // §3.8: an answer check is the person's confirmation of the handbook's unit, never "done-when proven" code review
    // M3: a reference kind's phase gets one header line naming its source and page before its checks
    let header = '';
    for (const c of lines) {
      const ref = referencePhase(ks, c.phase);
      if (ref && c.phase !== header) L.push(`  ${referenceLabel(d, ks, c.phase)}:`);
      header = c.phase;
      L.push(`  ${pad(c.phase, 18)} ${pad(c.id, 23)} ${answerPhase(ks, c.phase) ? confirmText(c.behaviour, ref) : c.behaviour}  (${c.source})`);
    }
    // §12.1 E5: the open final phase's one line (no check, an admitted open_end row)
    for (const o of openEndLines(d, ks, texts)) L.push(`  ${o}`);
    if (lines.some((c) => answerPhase(ks, c.phase))) L.push(`  ${ANSWER_PLAN_NOTE}`);
    const pending = d.askCheck.map(([p, c]) => `${p} ${c}`);
    if (pending.length) L.push(`  pending your answer: ${uniq(pending).join('; ')}`);
    const na = d.naCheck.map(([p, c]) => `${p} ${c}`);
    if (na.length) L.push(`  not applicable (you said no): ${uniq(na).join('; ')}`);
    L.push(NO_RUNNER_NOTE);
    L.push('ask `why <relation> <args>` about any line, for example: why edge ml.prepare ml.acquire');
  }
  return L.join('\n') + '\n';
}
