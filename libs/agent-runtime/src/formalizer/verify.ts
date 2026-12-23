/**
 * The verification ladder: a draft of F is admitted only through these stages, cheapest first, and the first stage
 * that refuses stops the ladder (all refusals of that stage are listed; the lowest stage's are reported first).
 *
 *   S0 words only (before any model): no SKILL.md, no front-matter fence, size bound       src.*
 *   S1 strict envelope parse                                                                env.*
 *   S2 compile to rows by code                                                              compile.*
 *   S3 admitKnowledge (shape, references, fixed texts) + tool vocabulary + the weak-write rule shape.* ref.* proc.* kind.* text.* vocab.*
 *   S4 copy guard (6-word runs of the source) and cited spans exist; source rules             copy.* source.*
 *   S5 lint: the candidate alone, then the cross-kind pairs [candidate, shipped_j]             lint.*
 *   S6 checks can fail                                                                       check.*
 *   S7 derived plan sweep                                                                    derive.*
 *   -- only now the model calls to ANOTHER family (R1 blind tests, R2 grounding); the family check comes first --
 *   S8 grounding against F's spans and its lint-mode `before` closure, by code over integers  bt.*
 *   S9 example-as-test in the full loaded set (shipped + candidate); Task v1 types each example example.*
 *
 * No model is called here: R2, the single-family fallback and Task v1 are INJECTED functions. Reviewer agreement
 * never admits anything: R1 and R2 can only add refusals and information.
 */
import { createHash } from 'node:crypto';
import { admitKnowledge, type AdmitReport, type Refusal as AdmitRefusal } from '../project-reasoner/admit.js';
import { defaultProcEngine, deriveProcedure, procFacts, type ProcDerivation, type ProcEngine, type ProcFacts } from '../project-reasoner/derive.js';
import { allRows, factKeysOf, posOfPhase } from '../project-reasoner/knowledge.js';
import { renderProcCard } from '../project-reasoner/proc-card.js';
import type { Engine } from '../project-reasoner/reason.js';
import type { KnowledgeSet } from '../project-reasoner/schema.js';
import { classCoversOf } from '../project-reasoner/steps.js';
import { FROZEN_PREFIXES, resolveUse, toolOffered, type Catalogue } from './catalogue.js';
import { candidateInfo, compile, parseF, parseR1, parseR2, personSourceEntry, type Compiled, type FRecord, type Parsed, type Span } from './candidate.js';
import { checkFaults, goalBody, lintClosure, type LintClosure } from './checks.js';
import { auditEpf, type EpfLinksPort, type EpfProvenance } from './epf-audit.js';
import { differentFamilies } from './family.js';
import { sweep } from './scenarios.js';
import { numberSpans, splitSpans } from './spans.js';

export type StageId = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8' | 'S9';
export const STAGE_IDS: readonly StageId[] = Object.freeze(['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9'] as StageId[]);
export interface Refusal { rule: string; stage: StageId; detail: string }
export interface ReviewerPort {
  provider: string;
  r1(numberedSource: string): Promise<unknown>;
  r2(numberedSource: string, shuffledSays: string[]): Promise<unknown>;
}
/** `covers`: each class word's sentence(s), as the production typer is shown them (`classCoversOf`); replies still name class WORDS. */
export interface TaskTyper { (request: string, vocab: { classWords: string[]; factKeys: string[]; covers?: Record<string, string> }): Promise<ProcFacts> }
/** What a stage finds: rule ids and plain details. The ladder gives each its stage through `STAGE_OF_RULE`. */
export interface StageFinding { rule: string; detail: string }
export type StageFn = (st: Ladder) => Promise<StageFinding[]>;
export interface VerifyContext {
  catalogue: Catalogue;
  shipped: KnowledgeSet;
  formalizerProvider: string;
  reviewer: ReviewerPort | null;
  singleFamily?: { r1(numberedSource: string): Promise<unknown> };
  typer: TaskTyper;
  engine?: Engine;
  stages?: Partial<Record<StageId, StageFn>>;
  stageOfRule?: Record<string, StageId>;
  only?: StageId;
  now?: never;
  /** The EPF library, one task at a time (an `epf` input only; without it an `epf` input is refused `epf.input_missing`). */
  epfLinks?: EpfLinksPort;
}
/**
 * `epf`: a skeleton made by code from the EPF library. Its `spans` are the listing's lines (one per library task;
 * they replace `splitSpans`) and `provenance` says where in the library each row comes from. Both are required for
 * `epf`.
 */
export interface VerifyInput { id: string; sourceKind: 'person_words' | 'runbook' | 'epf'; source: string; f: unknown; spans?: string[]; provenance?: EpfProvenance }
/** `skeleton`: an `epf` run with no refusal (S0 to S7 only, never admitted, never a default); `stage_only`: `ctx.only` ran and found nothing. */
export type VerifyStatus = 'refused' | 'skeleton' | 'admitted' | 'stage_only';
export interface VerifyResult {
  admitted: boolean;
  first: Refusal | null;
  refusals: Refusal[];
  stagesRun: StageId[];
  modelTurns: { r1: number; r2: number; task: number };
  notes: string[];
  card: string | null;
  defaultEligible: boolean;
  weak: boolean;
  status: VerifyStatus;
  /** Stages that did not run and are not counted as passed: `['S8', 'S9']` for `epf`, `['S8']` after the single-family fallback. */
  stagesSkipped: StageId[];
}

// ---- the tables (hashed into FORMALIZER-PINS.json `runtimeTables`) ------------------------------------------------------

/** Each rule id belongs to exactly ONE stage. A refusal of `admitKnowledge` whose rule is not here is reported by S9 (never dropped). */
export const STAGE_OF_RULE: Record<string, StageId> = {
  'src.skill_text': 'S0', 'src.too_big': 'S0',
  'epf.input_missing': 'S0',
  'env.keys': 'S1', 'env.bounds': 'S1', 'env.invalid_json': 'S1', 'env.condition_not_external': 'S1',
  'compile.dangling_label': 'S2', 'compile.no_unconditional_check': 'S2', 'compile.check_behaviour': 'S2',
  'shape.keys': 'S3', 'shape.id': 'S3', 'shape.relation': 'S3', 'shape.arity': 'S3', 'shape.pos': 'S3', 'shape.retry_cap': 'S3', 'shape.arg': 'S3',
  'shape.file': 'S3', 'shape.kind': 'S3', 'shape.scale': 'S3', 'shape.kind_rank': 'S3', 'shape.covers': 'S3', 'shape.check_id': 'S3',
  'shape.check_behaviour': 'S3', 'shape.check_evidence_kind': 'S3', 'shape.check_goal': 'S3', 'shape.check_predicate': 'S3',
  'shape.check_shape': 'S3', 'shape.check_evidence': 'S3', 'shape.dup_id': 'S3', 'shape.phase_kind': 'S3', 'shape.phase_prefix': 'S3',
  'shape.fact_key': 'S3', 'shape.prefix_clash': 'S3', 'shape.dup_pos': 'S3', 'bridge.relation': 'S3', 'bridge.same_kind': 'S3',
  'ref.fact_key': 'S3',
  'ref.phase': 'S3', 'ref.check': 'S3',
  'proc.subject': 'S3', 'proc.goal_made': 'S3', 'proc.refines': 'S3', 'proc.blames': 'S3', 'proc.doubts': 'S3', 'proc.doubts_external': 'S3',
  'proc.retry_cap': 'S3', 'proc.uses': 'S3', 'proc.keeps': 'S3', 'proc.fact_prefix': 'S3', 'proc.retry_cap_missing': 'S3',
  'kind.foreign_phase': 'S3', 'kind.cross_dep': 'S3', 'kind.cross_need': 'S3', 'kind.makes_home': 'S3', 'kind.not_ready': 'S3', 'kind.no_sourced_check': 'S3',
  'text.says_missing': 'S3', 'text.ask_missing': 'S3', 'text.too_long': 'S3', 'text.reference': 'S3',
  'vocab.tool_unknown': 'S3', 'vocab.tool_frozen': 'S3', 'vocab.weak_confirmed': 'S3',
  'source.missing': 'S4', 'source.keys': 'S4', 'source.unknown': 'S4', 'source.locator': 'S4', 'source.basis': 'S4', 'source.no_quote': 'S4',
  'source.quote': 'S4', 'source.quote_long': 'S4', 'source.inferred': 'S4', 'source.stated_parent': 'S4', 'source.epf_name': 'S4',
  'source.quote_not_found': 'S4', 'copy.shingle': 'S4', 'copy.span_unknown': 'S4',
  'epf.task_unknown': 'S4', 'epf.link_not_in_source': 'S4', 'epf.provenance_missing': 'S4',
  'lint.cycle': 'S5', 'lint.order_conflict': 'S5', 'lint.dup_pos': 'S5', 'lint.multi_producer': 'S5', 'lint.orphan_need': 'S5',
  'lint.ext_made': 'S5', 'lint.no_exit_check': 'S5', 'lint.limit': 'S5',
  'lint.self_need': 'S5',
  'check.wildcard': 'S6', 'check.unsatisfiable': 'S6', 'check.empty_proven': 'S6', 'check.foreign_tool': 'S6',
  'derive.never_runs': 'S7', 'derive.dead_step': 'S7', 'derive.uncovered_span': 'S7', 'derive.ungrounded_step': 'S7',
  'bt.same_family': 'S8', 'bt.no_reader': 'S8', 'bt.r2_invalid': 'S8', 'bt.ungrounded_step': 'S8', 'bt.from_diff': 'S8', 'bt.span_diff': 'S8', 'bt.dep_missing': 'S8',
  'example.r1_invalid': 'S9', 'example.too_few': 'S9', 'example.order': 'S9', 'example.positive_not_chosen': 'S9', 'example.negative_chosen': 'S9',
  'example.clash_default': 'S9', 'example.facts_unknown': 'S9',
};

/** The lint fault names of `admitKnowledge` (`lint.fault`, the fault is the first word of its detail) to the ladder's rule ids. */
export const LINT_FAULT_RULE: Readonly<Record<string, string>> = Object.freeze({
  cycle: 'lint.cycle', order_conflict: 'lint.order_conflict',
  dup_pos: 'lint.dup_pos', multi_producer: 'lint.multi_producer', orphan_need: 'lint.orphan_need', ext_made: 'lint.ext_made', no_exit_check: 'lint.no_exit_check',
});
/** Rules of the cross-kind call kept by the ladder (the rest repeat the solo call). */
export const CROSS_RULES: readonly string[] = Object.freeze(['shape.prefix_clash', 'shape.dup_id', 'kind.cross_need']);
/** S0's size bound per source kind (bytes). */
export const SOURCE_LIMITS: Readonly<Record<VerifyInput['sourceKind'], number>> = Object.freeze({ person_words: 4 * 1024, runbook: 12 * 1024, epf: 12 * 1024 });
/** A run of this many consecutive words of the source inside any row string is copied text. */
export const SHINGLE_WORDS = 6;
/** S8 precedence (design 3.5): the first is reported first. */
export const BT_PRECEDENCE: readonly string[] = Object.freeze(['bt.ungrounded_step', 'bt.from_diff', 'bt.span_diff', 'bt.dep_missing']);
/** S9 bounds: at most 3 positive and 1 negative example are typed (so at most 4 Task v1 turns); at least 2 and 1 are needed. */
export const EXAMPLE_BOUNDS = Object.freeze({ maxPositive: 3, maxNegative: 1, minPositive: 2, minNegative: 1 });
export const SINGLE_FAMILY_NOTE = 'second reader unavailable; tests written by the same author';
export const WEAK_NOTE = 'weak: it cannot see its own write (a write tool with no read-back), so it is never proposed as a default';

// ---- helpers --------------------------------------------------------------------------------------------------------

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const sortUniq = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

/** R2 sees F's step sentences in a deterministic order that does not follow F's declaration (sorted by sha256 of the text, ties by position). */
export function shuffleSays(says: string[]): string[] {
  return says.map((s, i) => ({ s, i, h: sha(s) })).sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : a.i - b.i)).map((x) => x.s);
}

/** Lower-case words of a text (letters and digits), for the copy guard. */
export const wordsOf = (t: string): string[] => t.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const runsOf = (ws: readonly string[], n: number): string[] => { const out: string[] = []; for (let i = 0; i + n <= ws.length; i++) out.push(ws.slice(i, i + n).join(' ')); return out; };

/** The admit refusal under the ladder's rule id (`lint.fault` becomes `lint.<fault>`; an unknown fault stays `lint.fault`). */
function ladderRule(r: AdmitRefusal): string {
  if (r.rule !== 'lint.fault') return r.rule;
  const fault = r.detail.split(' ')[0] ?? '';
  return Object.prototype.hasOwnProperty.call(LINT_FAULT_RULE, fault) ? LINT_FAULT_RULE[fault]! : 'lint.fault';
}
interface AdmitFinding { rule: string; detail: string; key: string }

// ---- the state of one run ---------------------------------------------------------------------------------------------

/** Everything a stage reads, computed once and on demand (so a stage run alone, `ctx.only`, still finds its inputs). */
export class Ladder {
  readonly spans: Span[];
  readonly numbered: string;
  readonly turns = { r1: 0, r2: 0, task: 0 };
  readonly notes: string[] = [];
  card: string | null = null;
  /** The single-family fallback ran (`reviewer: null`). */
  fallback = false;
  r1Raw: unknown = undefined;
  r2Raw: unknown = undefined;
  shuffled: string[] | null = null;
  /** S8's comparison: dependency links compared and matched, and F's edges R2 did not report. */
  s8: { compared: number; agreed: number; unsupported: Array<[string, string]> } | null = null;
  untested: Array<[string, string]> = [];
  private parsedMemo: Parsed<FRecord> | undefined;
  private compiledMemo: Compiled | null | undefined;
  private soloMemo: Promise<AdmitReport> | undefined;
  private crossMemo: Promise<AdmitReport> | undefined;
  private closureMemo: Promise<LintClosure> | undefined;

  constructor(readonly input: VerifyInput, readonly ctx: VerifyContext) {
    // an `epf` input's spans are its listing lines; it never falls back to splitting the text (no lines: no spans)
    this.spans = input.sourceKind === 'epf' ? (input.spans ?? []).map((text, i) => ({ n: i + 1, text })) : splitSpans(input.source);
    this.numbered = numberSpans(this.spans);
  }
  get epf(): boolean { return this.input.sourceKind === 'epf'; }
  stageOf(rule: string): StageId | undefined {
    const t = this.ctx.stageOfRule ?? STAGE_OF_RULE;
    return Object.prototype.hasOwnProperty.call(t, rule) ? t[rule] : undefined;
  }
  get info() { return candidateInfo(this.input.id); }
  get procEngine(): ProcEngine | undefined { return this.ctx.engine ? { ...defaultProcEngine, p1: this.ctx.engine } : undefined; }
  parsed(): Parsed<FRecord> { return (this.parsedMemo ??= parseF(this.input.f)); }
  f(): FRecord | null { const p = this.parsed(); return p.ok ? p.value : null; }
  compileResult(): Compiled | null {
    if (this.compiledMemo === undefined && this.epf) {
      // an `epf` skeleton compiles only with its provenance, and with no registered key (no EPF key is left unprefixed or aliased)
      const f = this.f(); const prov = this.input.provenance;
      if (f && !prov) this.compiledMemo = { refused: { rule: 'epf.input_missing', detail: 'a library skeleton came without the record of where its rows come from, so it is not compiled' } };
      else this.compiledMemo = f && prov ? compile(f, this.spans, this.input.source, this.ctx.catalogue, { id: this.input.id, registered: new Set<string>(), provenance: prov }) : null;
    }
    if (this.compiledMemo === undefined) { const f = this.f(); this.compiledMemo = f ? compile(f, this.spans, this.input.source, this.ctx.catalogue, { id: this.input.id }) : null; }
    return this.compiledMemo;
  }
  compiled(): { ks: KnowledgeSet; kind: string } | null { const c = this.compileResult(); return c && !('refused' in c) ? c : null; }
  /** The full loaded set: every shipped procedure plus the candidate (its `SourceEntry` merged into the sources). */
  full(): KnowledgeSet {
    const c = this.compiled()!;
    const sh = this.ctx.shipped;
    const prov = this.input.provenance;
    if (this.epf && prov) return { kinds: [...sh.kinds, ...c.ks.kinds], bridge: sh.bridge, sources: { sources: [...sh.sources.sources.filter((s) => s.id !== prov.entry.id), prov.entry], pending: sh.sources.pending ?? [] } };
    return { kinds: [...sh.kinds, ...c.ks.kinds], bridge: sh.bridge, sources: { sources: [...sh.sources.sources, personSourceEntry(this.input.source)], pending: sh.sources.pending ?? [] } };
  }
  /** admitKnowledge over the candidate ALONE (S3, S4, S5 solo): its keys, asks and external facts must be its own. */
  admitSolo(): Promise<AdmitReport> {
    const c = this.compiled()!;
    return (this.soloMemo ??= admitKnowledge(c.ks, { candidates: [this.info], lintSubsets: [[c.kind]], ...(this.ctx.engine ? { engine: this.ctx.engine } : {}) }));
  }
  /** ONE admitKnowledge over [...shipped, candidate], lint only on the pairs [candidate, shipped_j]: 1 + N lint evaluations in all. */
  admitCross(): Promise<AdmitReport> {
    const c = this.compiled()!;
    const pairs = this.ctx.shipped.kinds.map((j) => [c.kind, j.kind]);
    return (this.crossMemo ??= admitKnowledge(this.full(), { candidates: [this.info], lintSubsets: pairs, ...(this.ctx.engine ? { engine: this.ctx.engine } : {}) }));
  }
  /** Every admission finding: the solo call's, then the cross-kind call's own (prefix clash, duplicate id, cross need, pairwise lint). */
  async admitFindings(): Promise<AdmitFinding[]> {
    const out: AdmitFinding[] = [];
    const seen = new Set<string>();
    const add = (r: AdmitRefusal): void => { const rule = ladderRule(r); const key = `${rule}|${r.detail}`; if (seen.has(key)) return; seen.add(key); out.push({ rule, detail: `${r.detail} (${r.where})`, key }); };
    for (const r of (await this.admitSolo()).refusals) add(r);
    for (const r of (await this.admitCross()).refusals) if (CROSS_RULES.includes(r.rule) || r.rule.startsWith('lint.')) add(r);
    return out;
  }
  /** The candidate's lint-mode `before` closure and `edge` pairs (`lintSubset(ks, [candidate.kind])`). */
  closure(): Promise<LintClosure> { const c = this.compiled()!; return (this.closureMemo ??= lintClosure(c.ks, c.kind, this.ctx.engine)); }
  /** A write tool with no read-back in `uses` makes the procedure `weak` (design 3.4, the weak-write rule). */
  weak(): boolean {
    const c = this.compiled();
    if (!c) return false;
    return allRows(c.ks).some((r) => { if (r.rel !== 'uses') return false; const u = resolveUse(this.ctx.catalogue, String(r.args[1])); return u?.kind === 'tool' && u.tool.cls === 'write' && !u.tool.readBack; });
  }
  /** The phase ids of the steps that cite span n. */
  stepsOfSpan(n: number): string[] {
    const f = this.f(); const c = this.compiled();
    if (!f || !c) return [];
    return f.steps.filter((s) => s.span.includes(n)).map((s) => `${this.info.prefix}${s.label}`);
  }
  saysOf(phase: string): string { const f = this.f(); return f?.steps.find((s) => `${this.info.prefix}${s.label}` === phase)?.says ?? phase; }
}

const missing = (what: string): StageFinding[] => [{ rule: 'ladder.input_missing', detail: `this stage needs ${what}, which an earlier stage could not make` }];
const admitOf = async (st: Ladder, stage: StageId): Promise<StageFinding[]> => (await st.admitFindings()).filter((r) => st.stageOf(r.rule) === stage).map(({ rule, detail }) => ({ rule, detail }));

// ---- the stages -------------------------------------------------------------------------------------------------------

/** The source, before any model: no front-matter fence followed by name:/description:, no file name SKILL.md (any case), size bound. */
async function stageS0(st: Ladder): Promise<StageFinding[]> {
  const out: StageFinding[] = [];
  const src = st.input.source;
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== '---') continue;
    const next = lines.slice(i + 1).find((l) => l.trim() !== '');
    if (next !== undefined && /^\s*(name|description)\s*:/i.test(next)) { out.push({ rule: 'src.skill_text', detail: `line ${i + 1} opens a front-matter block (--- then ${next.trim().split(':')[0]}:): skill files are not read; say the know-how in your own words` }); break; }
  }
  if (/skill\.md/i.test(src)) out.push({ rule: 'src.skill_text', detail: 'the text names a SKILL.md file: skill files are not read or converted; say the know-how in your own words' });
  const limit = SOURCE_LIMITS[st.input.sourceKind];
  const bytes = Buffer.byteLength(src, 'utf8');
  if (limit === undefined) out.push({ rule: 'src.too_big', detail: `unknown source kind "${String(st.input.sourceKind)}"` });
  else if (bytes > limit) out.push({ rule: 'src.too_big', detail: `the text is ${bytes} bytes; a ${st.input.sourceKind} source is at most ${limit}` });
  const lacking = st.epf ? epfLacking(st) : [];
  if (lacking.length) out.push({ rule: 'epf.input_missing', detail: `a library skeleton came without ${lacking.join(', ')}: it is not checked (never read as a person's words)` });
  return out;
}

/** What an `epf` input lacks: its listing lines, its provenance, the library port. */
function epfLacking(st: Ladder): string[] {
  const out: string[] = [];
  if (!st.input.spans?.length) out.push('its listing lines');
  if (!st.input.provenance) out.push('the record of where its rows come from');
  if (!st.ctx.epfLinks) out.push('the library');
  return out;
}

/** The strict envelope parse. */
async function stageS1(st: Ladder): Promise<StageFinding[]> {
  const p = st.parsed();
  return p.ok ? [] : [{ rule: p.rule, detail: p.detail }];
}

/** Compile by code. */
async function stageS2(st: Ladder): Promise<StageFinding[]> {
  const c = st.compileResult();
  if (!c) return missing('the parsed record');
  return 'refused' in c ? [c.refused] : [];
}

/** admission's shape and reference side, plus the tool vocabulary and the weak-write rule. */
async function stageS3(st: Ladder): Promise<StageFinding[]> {
  const c = st.compiled();
  if (!c) return missing('the compiled rows');
  const out = await admitOf(st, 'S3');
  const rows = allRows(c.ks);
  for (const r of rows.filter((x) => x.rel === 'uses')) {
    const name = String(r.args[1]);
    if (FROZEN_PREFIXES.some((p) => name.startsWith(p))) { out.push({ rule: 'vocab.tool_frozen', detail: `step ${String(r.args[0])} uses "${name}": names starting ${FROZEN_PREFIXES.join(', ')} belong to the safety layer and are never offered` }); continue; }
    const found = resolveUse(st.ctx.catalogue, name);
    if (!found) out.push({ rule: 'vocab.tool_unknown', detail: `step ${String(r.args[0])} uses "${name}", which is neither a capability word of the runner nor a tool of the catalogue offered here` });
  }
  const weak = st.weak();
  const file = c.ks.kinds.find((k) => k.kind === c.kind)!;
  for (const [cid, def] of Object.entries(file.check_def).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const body = def.evidence_kind === 'datalog' && typeof def.goal === 'string' ? goalBody(def.goal) : null;
    const claims = (body ?? []).some((l) => l.kind === 'atom' && !l.negated && l.atom.pred === 'confirmed');
    if (weak && claims) out.push({ rule: 'vocab.weak_confirmed', detail: `${cid} claims confirmed(...), but a write tool of this procedure has no read-back, so nothing can confirm it` });
  }
  return out;
}

/** The copy guard, the cited spans, and admission's source rules. */
async function stageS4(st: Ladder): Promise<StageFinding[]> {
  const lacking = st.epf ? epfAuditLacking(st) : [];
  if (lacking.length) return [{ rule: 'epf.input_missing', detail: `the link audit needs ${lacking.join(' and ')}; nothing is passed without it` }];
  const c = st.compiled(); const f = st.f();
  if (!c || !f) return missing('the compiled rows');
  const out = await admitOf(st, 'S4');
  const max = st.spans.length;
  const cites = [...f.steps.flatMap((s) => s.span.map((n) => ({ n, who: `step ${s.label}` }))), ...f.ignored.map((x) => ({ n: x.span, who: 'ignored' })), ...f.unsure.map((x) => ({ n: x.span, who: 'unsure' }))];
  for (const { n, who } of cites) if (n < 1 || n > max) out.push({ rule: 'copy.span_unknown', detail: `${who} cites span ${n}; the source has spans 1 to ${max}` });
  // `epf`: the link audit runs in place of the copy guard (the listing holds library names only, never prose)
  if (st.epf) out.push(...epfAuditOf(st, f, c));
  if (st.epf) return out;
  const source = new Set(runsOf(wordsOf(st.input.source), SHINGLE_WORDS));
  const file = c.ks.kinds.find((k) => k.kind === c.kind)!;
  const strings: Array<[string, string]> = [
    ['covers', file.covers],
    ...Object.entries(file.texts?.says ?? {}).map(([k, v]): [string, string] => [`says of ${k}`, v]),
    ...Object.entries(file.texts?.ask_text ?? {}).map(([k, v]): [string, string] => [`question for ${k}`, v]),
    ...Object.entries(file.check_def).flatMap(([k, d]): Array<[string, string]> => [[`behaviour of ${k}`, d.behaviour], ...(d.goal ? [[`goal of ${k}`, d.goal] as [string, string]] : [])]),
    ...file.facts.flatMap((r) => r.args.filter((a): a is string => typeof a === 'string').map((a): [string, string] => [`row ${r.id}`, a])),
  ];
  for (const [where, text] of strings) {
    const hit = runsOf(wordsOf(text), SHINGLE_WORDS).find((g) => source.has(g));
    if (hit) out.push({ rule: 'copy.shingle', detail: `${where} repeats ${SHINGLE_WORDS} words of the source in a row ("${hit}"): say it in other words` });
  }
  return out;
}

/** What the `epf` link audit lacks (S4 fails closed on either; never a fall back to no audit). */
function epfAuditLacking(st: Ladder): string[] {
  return [...(st.input.provenance ? [] : ['the record of where the rows come from']), ...(st.ctx.epfLinks ? [] : ['the library'])];
}

/** S4 for `epf`: the link audit over the compiled rows, the library port and the provenance (both checked at the top of S4). */
function epfAuditOf(st: Ladder, f: FRecord, c: { ks: KnowledgeSet; kind: string }): StageFinding[] {
  return auditEpf({ id: st.input.id, f, ks: c.ks, kind: c.kind, provenance: st.input.provenance!, links: st.ctx.epfLinks! });
}

/** The stages an admission refusal is reported by before S5 (or by S5 itself). */
const ADMIT_STAGES: readonly StageId[] = Object.freeze(['S3', 'S4', 'S5'] as StageId[]);

/** The lint, solo first, then the cross-kind pairs. */
async function stageS5(st: Ladder): Promise<StageFinding[]> {
  if (!st.compiled()) return missing('the compiled rows');
  const out = await admitOf(st, 'S5');
  // `epf` runs no S9, which reports the admission refusals no stage claims in a person's run: S5 reports them here, never dropped
  const unclaimed = st.epf ? (await st.admitFindings()).filter((r) => { const s = st.stageOf(r.rule); return s === undefined || !ADMIT_STAGES.includes(s); }) : [];
  for (const { rule, detail } of unclaimed) out.push({ rule, detail });
  // V8, every source kind: a step that needs a key the SAME step makes can never start (nothing else supplies the key)
  const c = st.compiled()!;
  const rows = c.ks.kinds.find((k) => k.kind === c.kind)?.facts ?? [];
  const made = new Set(rows.filter((r) => r.rel === 'makes').map((r) => `${String(r.args[0])}|${String(r.args[1])}`));
  const selfNeeds = sortUniq(rows.filter((r) => r.rel === 'needs').map((r) => `${String(r.args[0])}|${String(r.args[1])}`));
  for (const pk of selfNeeds) {
    const [phase, key] = pk.split('|') as [string, string];
    if (made.has(pk)) out.push({ rule: 'lint.self_need', detail: `step ${phase} needs "${key}", which the same step makes, so nothing can start it` });
  }
  return out;
}

/** Checks can fail. */
async function stageS6(st: Ladder): Promise<StageFinding[]> {
  const c = st.compiled();
  if (!c) return missing('the compiled rows');
  return (await checkFaults(c.ks, c.kind, st.ctx.engine, await st.closure())).map(({ rule, detail }) => ({ rule, detail }));
}

/** The derived plan sweep on the candidate alone. */
async function stageS7(st: Ladder): Promise<StageFinding[]> {
  const c = st.compiled(); const f = st.f();
  if (!c || !f) return missing('the compiled rows');
  const pe = st.procEngine;
  // `epf`: the steps' cited spans come from the record (its locators are library locators, not `span n`)
  const cited = st.epf ? Object.fromEntries(f.steps.map((s) => [`${st.info.prefix}${s.label}`, s.span])) : undefined;
  const r = await sweep({ ks: c.ks, kind: c.kind, cls: f.class, catalogue: st.ctx.catalogue, spans: st.spans, ignored: f.ignored.map((x) => x.span), ...(pe ? { engine: pe } : {}), ...(cited ? { cited } : {}) });
  return r.findings;
}

/** The model calls, only after S7: the family check FIRST (refused before any call), then R1 and R2 (or the single-family fallback). */
async function stageCalls(st: Ladder): Promise<StageFinding[]> {
  const f = st.f();
  if (!f) return missing('the parsed record');
  const { reviewer, singleFamily, formalizerProvider } = st.ctx;
  if (reviewer === null) {
    if (!singleFamily) return [{ rule: 'bt.no_reader', detail: 'no reviewer of another family and no second blind session were given, so no tests can be written' }];
    st.fallback = true;
    st.turns.r1 += 1;
    st.r1Raw = await singleFamily.r1(st.numbered);
    return [];
  }
  if (!differentFamilies(formalizerProvider, reviewer.provider)) return [{ rule: 'bt.same_family', detail: `the writer (${formalizerProvider}) and the reviewer (${reviewer.provider}) are not two known, different model families: same-family agreement shares errors` }];
  st.turns.r1 += 1;
  st.r1Raw = await reviewer.r1(st.numbered);
  st.shuffled = shuffleSays(f.steps.map((s) => s.says));
  st.turns.r2 += 1;
  st.r2Raw = await reviewer.r2(st.numbered, st.shuffled);
  return [];
}

/** grounding. R2's spans and dependencies against F's spans and the lint-mode `before` closure, by code over integers. */
async function stageS8(st: Ladder): Promise<StageFinding[]> {
  const f = st.f(); const c = st.compiled();
  if (!f || !c) return missing('the compiled rows');
  if (st.r2Raw === undefined) return missing("the grounding reader's answer");
  const p = parseR2(st.r2Raw);
  if (!p.ok) return [{ rule: p.rule, detail: p.detail }];
  const shuffled = st.shuffled ?? shuffleSays(f.steps.map((s) => s.says));
  const cl = await st.closure();
  const before = (x: string, y: string): boolean => cl.before.has(`${x}|${y}`);
  const phase = (label: string): string => `${st.info.prefix}${label}`;
  const used = new Set<number>();
  const found: StageFinding[] = [];
  const reported = new Set<string>();
  let compared = 0;
  let agreed = 0;
  for (const r of p.value.steps) {
    const text = shuffled[r.item - 1];
    const i = text === undefined ? -1 : f.steps.findIndex((s, k) => s.says === text && !used.has(k));
    if (i < 0) { found.push({ rule: 'bt.r2_invalid', detail: `item ${r.item} is not one of the ${shuffled.length} step sentences given` }); continue; }
    used.add(i);
    const s = f.steps[i]!;
    const A = phase(s.label);
    const from = r.from.filter((n) => n > 0);
    if (from.length === 0) { found.push({ rule: 'bt.ungrounded_step', detail: `the second reader finds no span that says "${s.says}"` }); continue; }
    if (s.span.length > 0 && !from.some((n) => s.span.includes(n))) found.push({ rule: 'bt.from_diff', detail: `"${s.says}": the second reader finds it in span ${from.join(', ')}, the draft cites span ${s.span.join(', ')}` });
    for (const dsp of r.depends_on) {
      if (dsp === 0) continue;
      const bs = st.stepsOfSpan(dsp).filter((b) => b !== A);
      if (bs.length === 0) continue;
      compared += 1;
      for (const b of bs) reported.add(`${A}|${b}`);
      if (bs.some((b) => before(b, A))) { agreed += 1; continue; }
      const reversed = bs.some((b) => before(A, b));
      if (reversed) found.push({ rule: 'bt.span_diff', detail: `the second reader says "${s.says}" depends on span ${dsp}, but the draft puts it BEFORE that step (the direction is reversed)` });
      if (!reversed) found.push({ rule: 'bt.dep_missing', detail: `the second reader says "${s.says}" depends on span ${dsp}; the draft has no such dependency (a missing need)` });
    }
  }
  const unsupported = cl.edges.filter(([pp, q]) => !reported.has(`${pp}|${q}`));
  st.s8 = { compared, agreed, unsupported };
  return found.sort((a, b) => rank(a.rule) - rank(b.rule));
}
const rank = (rule: string): number => { const i = BT_PRECEDENCE.indexOf(rule); return i < 0 ? -1 : i; };

/** example-as-test in the full loaded set. Tests come from R1 (or the same author's blind session in the fallback). */
async function stageS9(st: Ladder): Promise<StageFinding[]> {
  const f = st.f(); const c = st.compiled();
  if (!f || !c) return missing('the compiled rows');
  // a refusal of admission that no stage claims is reported here, never dropped
  const unclaimed = (await st.admitFindings()).filter((r) => st.stageOf(r.rule) === undefined).map(({ rule, detail }) => ({ rule, detail }));
  if (unclaimed.length) return unclaimed;
  const independent = true;
  if (!independent) return [];
  if (st.r1Raw === undefined) return missing("the test writer's answer");
  const p = parseR1(st.r1Raw);
  if (!p.ok) return [{ rule: p.rule, detail: p.detail }];
  const r1 = p.value;
  const out: StageFinding[] = [];
  const positives = r1.examples.filter((e) => e.kind === 'positive');
  const negatives = r1.examples.filter((e) => e.kind === 'negative');
  if (positives.length < EXAMPLE_BOUNDS.minPositive || negatives.length < EXAMPLE_BOUNDS.minNegative) out.push({ rule: 'example.too_few', detail: `${positives.length} positive and ${negatives.length} negative example(s): at least ${EXAMPLE_BOUNDS.minPositive} and ${EXAMPLE_BOUNDS.minNegative} are needed` });
  const cl = await st.closure();
  const before = (x: string, y: string): boolean => cl.before.has(`${x}|${y}`);
  const reach = (x: string, y: string): boolean => x === y || before(x, y);
  const touched = ([pp, q]: [string, string]): boolean => r1.order_pairs.some(([a, b]) => st.stepsOfSpan(a).some((x) => reach(x, q)) && st.stepsOfSpan(b).some((y) => reach(pp, y)));
  st.untested = cl.edges.filter((e) => !touched(e));
  if (cl.edges.length > 0 && st.untested.length * 2 > cl.edges.length) out.push({ rule: 'example.too_few', detail: `${st.untested.length} of ${cl.edges.length} dependencies are touched by no order test (more than half)` });
  for (const [pp, q] of st.untested) st.notes.push(`not tested: "${st.saysOf(pp)}" after "${st.saysOf(q)}"`);
  const posOf = posOfPhase(c.ks);
  const holdsOrder = (x: string, y: string): boolean => before(x, y);
  for (const [a, b] of r1.order_pairs) {
    const xs = st.stepsOfSpan(a); const ys = st.stepsOfSpan(b);
    if (!xs.some((x) => ys.some((y) => x !== y && holdsOrder(x, y)))) {
      out.push({ rule: 'example.order', detail: `the test says the step of span ${a} comes before the step of span ${b}; the rules do not force that order (${xs.map((x) => `${x} at ${posOf.get(x) ?? '?'}`).join(', ') || 'no step'} / ${ys.map((y) => `${y} at ${posOf.get(y) ?? '?'}`).join(', ') || 'no step'})` });
    }
  }
  if (out.length) return out;
  // the examples, typed by Task v1 with the [shipped..., candidate] vocabulary; the HOST adds tool_offered.
  // Each class word comes with the covers sentence(s) of the kinds that serve it, exactly as the production typer is shown them.
  const full = st.full();
  const classWords = sortUniq(allRows(full).filter((r) => r.rel === 'serves').map((r) => String(r.args[1])));
  const coversOf = classCoversOf(full);
  const vocab = {
    classWords,
    factKeys: [...factKeysOf(full)].sort(),
    covers: Object.fromEntries(classWords.filter((w) => coversOf[w]).map((w) => [w, coversOf[w]!])),
  };
  const offered = toolOffered(st.ctx.catalogue);
  const pe = st.procEngine;
  const tests = [...positives.slice(0, EXAMPLE_BOUNDS.maxPositive), ...negatives.slice(0, EXAMPLE_BOUNDS.maxNegative)];
  for (const ex of tests) {
    st.turns.task += 1;
    const typed = await st.ctx.typer(ex.request, vocab);
    const facts = procFacts({ task_class: typed.task_class, has: [...(typed.has ?? [])], lacks: [...(typed.lacks ?? [])], want_stated: [...(typed.want_stated ?? [])], tool_offered: offered });
    let d: ProcDerivation;
    try { d = await deriveProcedure(full, facts, pe ? { engine: pe } : {}); } catch (e) { out.push({ rule: 'example.facts_unknown', detail: `"${ex.request}": the typed facts are outside the vocabulary (${(e as Error).message})` }); continue; }
    const chosen = d.chosen.includes(c.kind);
    if (ex.kind === 'positive') {
      if (!chosen) {
        const clashWith = d.p0('clash').filter((t) => String(t[0]) === c.kind).map((t) => String(t[1]));
        if (clashWith.length) out.push({ rule: 'example.clash_default', detail: `"${ex.request}": the shipped procedure ${sortUniq(clashWith).join(', ')} already serves this class, so this one cannot be chosen (a person's procedure cannot share a class with a shipped one yet)` });
        else out.push({ rule: 'example.positive_not_chosen', detail: `"${ex.request}": the reasoner does not choose this procedure (pass 0: ${d.rule0})` });
      } else if (st.card === null) st.card = cardOf(st, d, full, ex.request);
    } else if (chosen) out.push({ rule: 'example.negative_chosen', detail: `"${ex.request}": a request the test says is NOT this job, and the reasoner chooses this procedure for it` });
  }
  return out;
}

/** The card the person reads at S10: the derived card of the first positive example, then what the readers checked and what is untested. */
function cardOf(st: Ladder, d: ProcDerivation, full: KnowledgeSet, title: string): string {
  const lines = [renderProcCard(d, full, { title }).replace(/\n$/, '')];
  if (st.fallback || st.s8 === null) lines.push(SINGLE_FAMILY_NOTE);
  else {
    lines.push(`checked by two readers: ${st.s8.agreed} of ${st.s8.compared} links match`);
    if (st.s8.unsupported.length) lines.push(`not independently supported: ${st.s8.unsupported.map(([p, q]) => `"${st.saysOf(p)}" after "${st.saysOf(q)}"`).join('; ')}`);
  }
  lines.push(`what is not tested: ${st.untested.length ? st.untested.map(([p, q]) => `"${st.saysOf(p)}" after "${st.saysOf(q)}"`).join('; ') : 'nothing; every dependency is touched by a test'}`);
  return `${lines.join('\n')}\n`;
}

// ---- the ladder -------------------------------------------------------------------------------------------------------

export type LadderStep = StageId | 'calls';
/** The order the ladder runs in. The model calls sit after S7, so a draft refused by a cheap check costs no model turn. */
export const LADDER_ORDER: readonly LadderStep[] = Object.freeze(['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'calls', 'S8', 'S9'] as LadderStep[]);
export const STAGES: Readonly<Partial<Record<LadderStep, StageFn>>> = Object.freeze({
  S0: stageS0,
  S1: stageS1, S2: stageS2, S3: stageS3, S4: stageS4, S5: stageS5, S6: stageS6, S7: stageS7,
  calls: stageCalls,
  S8: stageS8, S9: stageS9,
});
/** The stage the model-call step reports under (its only refusals are the family check's). */
const CALLS_STAGE: StageId = 'S8';

export async function verifyCandidate(input: VerifyInput, ctx: VerifyContext): Promise<VerifyResult> {
  const st = new Ladder(input, ctx);
  const refusals: Refusal[] = [];
  const stagesRun: StageId[] = [];
  const only = ctx.only;
  const epf = st.epf;
  for (const id of LADDER_ORDER) {
    // batch no-model mode (`epf`): the model calls, S8 and S9 never run, whatever `ctx.only` or `ctx.stages` say
    if (epf && id === 'calls') continue;
    if (epf && (id === 'S8' || id === 'S9')) continue;
    if (only !== undefined) {
      if (id === 'calls' ? only !== 'S8' && only !== 'S9' : id !== only) continue;
    }
    if (id === 'S8' && st.fallback) continue; // the fallback has no second reader: S8 is skipped, and the card says so
    const fn = id === 'calls' ? STAGES.calls : ctx.stages?.[id] ?? STAGES[id];
    if (!fn) continue;
    const here: StageId = id === 'calls' ? CALLS_STAGE : id;
    const found = await fn(st);
    if (id !== 'calls') stagesRun.push(id);
    if (found.length) {
      for (const r of found) refusals.push({ rule: r.rule, stage: st.stageOf(r.rule) ?? here, detail: r.detail });
      break;
    }
  }
  const order = (s: StageId): number => STAGE_IDS.indexOf(s);
  refusals.sort((a, b) => order(a.stage) - order(b.stage));
  const admitted = refusals.length === 0 && only === undefined;
  const weak = st.weak();
  if (weak) st.notes.push(WEAK_NOTE);
  let defaultEligible = admitted && !weak;
  if (st.fallback) { st.notes.unshift(SINGLE_FAMILY_NOTE); defaultEligible = false; }
  const status: VerifyStatus = admitted ? 'admitted' : refusals.length === 0 && only !== undefined ? 'stage_only' : 'refused';
  const result: VerifyResult = {
    admitted, first: refusals[0] ?? null, refusals, stagesRun, modelTurns: { ...st.turns }, notes: [...st.notes],
    card: admitted ? st.card : null, defaultEligible, weak, status, stagesSkipped: st.fallback ? ['S8'] : [],
  };
  if (!epf) return result;
  // `epf`: a skeleton is never admitted and never a default; S8 and S9 did not run and are not counted as passed
  result.admitted = false;
  result.defaultEligible = false;
  result.card = null;
  result.stagesSkipped = ['S8', 'S9'];
  result.status = refusals.length > 0 ? 'refused' : only !== undefined ? 'stage_only' : 'skeleton';
  return result;
}
