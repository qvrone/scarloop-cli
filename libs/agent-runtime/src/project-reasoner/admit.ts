/**
 * Admission of knowledge: a knowledge fact, whether written by a model, by a person or by Gemini, is admitted by CODE
 * only if all of these hold. Steps 1 to 3 here; step 4 (release pin) is `knowledge.ts`.
 *   Shape: closed keys, known relation, right arity, unique ids, phase ids prefixed by kind, every fact key in the
 *      `fact_key` list, `Pos` unique inside a kind.
 *   Source: `src.id` in `sources.json`; a locator; a quote of at most 15 words that is a substring of the pinned
 *      fetched text after BOTH go through `normaliseQuote`; `inferred` only with stated parents; `S.epf` by element name.
 *   Consistency: the program in LINT MODE on every subset of the shipped kinds (cycle, order_conflict, dup_pos,
 *      multi_producer, orphan_need, ext_made, no exit check), kind readiness (4 to 8 phases), bridge rows join two
 * kinds.
 */
import { ALL_RELATION_ARITY, ANSWER_PREDICATES, BASES, BRIDGE_RELATIONS, CHECK_EVIDENCE, CHECK_SHAPES, EVIDENCE_KINDS, HISTORY_PREDICATES, KNOWN_KINDS, PRE_KINDS, PROBES, SCHEME_EVIDENCE_KINDS, SLOT_FINDERS, STEP_PROBES, STEP_PROBE_ARITY, STEP_PROC_RELATION_ARITY, STEP_TOOLS, type KnowledgeRow, type KnowledgeSet, type Relation } from './schema.js';
import { SCALE_LIMITS, STATIC_KINDS, STEP_PROCEDURE_CHECKS, kindInfo, prefixClashes, type KindInfo, type KindScale } from './registry.js';
import { checkProgram, parseProgram } from '../logic/datalog.js';
import { normaliseQuote, quoteInSource, quoteTooLong, sourceVariants } from './normalise.js';
import { allRows } from './knowledge.js';
import { kbFaults, lintSubset, subsetsOf, type Engine } from './reason.js';

export interface Refusal { rule: string; where: string; detail: string }

export interface AdmitRules {
  /** Is the quote a substring of the pinned text after normalising both? */
  quoteFound(quote: string, variants: readonly string[]): boolean;
  /** May an `inferred` row stand? Needs a non-empty `inferred_from` naming existing rows whose basis is `stated`. */
  inferredOk(row: KnowledgeRow, byId: ReadonlyMap<string, KnowledgeRow>): string | null;
  /** Does a kind of this scale with this many admitted phases ship? */
  kindReady(phases: number, scale: KindScale): boolean;
  /** Does a bridge row join two different kinds? */
  crossesKinds(kindA: string | undefined, kindB: string | undefined): boolean;
  /** Does every phase need a sourced exit check? (A phase with none is refused.) */
  phaseNeedsCheck: boolean;
}

export const ADMIT_RULES: AdmitRules = Object.freeze<AdmitRules>({
  quoteFound: (quote, variants) => quoteInSource(quote, variants),
  inferredOk(row, byId) {
    const from = row.src.inferred_from;
    if (!Array.isArray(from) || from.length === 0) return 'an inferred fact needs inferred_from naming the stated facts it follows from';
    for (const id of from) {
      const parent = byId.get(id);
      if (!parent) return `inferred_from names "${id}", which is not a row`;
      if (parent.src.basis !== 'stated') return `inferred_from names "${id}", which is itself not stated`;
    }
    return null;
  },
  kindReady: (n, scale) => n >= SCALE_LIMITS[scale].min && n <= SCALE_LIMITS[scale].max,
  crossesKinds: (a, b) => a !== undefined && b !== undefined && a !== b,
  phaseNeedsCheck: true,
});

export interface AdmitContext {
  /** The pinned fetched text of a source, by id; null when it is not on this machine (the quote is then counted `unverified`). */
  sourceText?: (sourceId: string) => string | null;
  /** For `S.epf` facts: the name of the library's element at a locator. */
  epfName?: (locator: string) => string | null;
  rules?: Partial<AdmitRules>;
  engine?: Engine;
  /**
   * E1: registry entries held for THIS call only (a person's candidate procedure, `personKindInfo`). A kind named
   * here is a registered kind for every rule below (file shape, rank, phase prefix, fact prefix, scale checks).
   * Absent: unchanged.
   */
  candidates?: readonly KindInfo[];
  /**
   * E1: the kind subsets the lint runs on (the formalizer passes `[[candidate]]` in its solo call and the pairs
   * `[candidate, shipped_j]` in its cross-kind call), instead of every subset of the loaded kinds. Absent: every
   * subset.
   */
  lintSubsets?: ReadonlyArray<readonly string[]>;
  /** §10: the phase ids of the shipped project kinds; a proc_for step must be one */
  shippedSteps?: ReadonlySet<string>;
}

export interface AdmitReport { refusals: Refusal[]; quotesChecked: number; quotesUnverified: number; rows: number }

/** The relations a datalog check's goal may read. */
export const WORLD_OBSERVED = Object.freeze({ ran: 2, changed: 1, read: 1, called: 2, confirmed: 1, wrote: 3, repo_test_cmd: 1 });
const PROC_REL_SET: Readonly<Record<string, true>> = Object.freeze({ serves: true, refines: true, app_when: true, excl_when: true, goal_of: true, need_cap: true, blames: true, doubts: true, retry_cap: true, uses: true, keeps: true });
/** The behaviour cap of an answer-checked project kind (a whole handbook unit; the longest measured list unit is 314). */
export const ANSWER_BEHAVIOUR_MAX = 600;
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const SNAKE = /^[a-z][a-z0-9_]*$/;
// E1 (3): a first segment may hold digits and `_` (a person's check ids are `u_<id>.<step>.c<n>`); `bf.c.red` still
// matches
const DOTTED = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
/** §9.3: an action's slots are '' or comma-separated snake_case names. */
const SLOT_LIST = /^(|[a-z][a-z0-9_]*(,[a-z][a-z0-9_]*)*)$/;
/**
 * §10 P10: a step procedure is selected only by proc_for, so these rows never stand in its file.
 */
const SSP_SELECTION_RELS: readonly string[] = Object.freeze(['refines', 'app_when', 'excl_when', 'keeps', 'open_end']);
/** The task class a step procedure serves (never a word the model's job selection offers). */
const SSP_CLASS = /^ssp_[a-z0-9_]+$/;
const ownKey = (o: unknown, key: string): boolean => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, key);

/** Step 1 and 2 on the rows of one file (everything that does not need the other files). */
function rowShape(row: KnowledgeRow, where: string, out: Refusal[]): boolean {
  const bad = (rule: string, detail: string) => { out.push({ rule, where, detail }); return false; };
  const keys = Object.keys(row as object).sort().join(',');
  if (keys !== 'args,id,rel,src') return bad('shape.keys', `a row has exactly id, rel, args, src (got ${keys})`);
  if (!isStr(row.id)) return bad('shape.id', 'id must be a non-empty string');
  if (!(row.rel in ALL_RELATION_ARITY)) return bad('shape.relation', `unknown relation "${String(row.rel)}"`);
  const arity = ALL_RELATION_ARITY[row.rel]!;
  if (!Array.isArray(row.args) || row.args.length !== arity) return bad('shape.arity', `${row.rel} takes ${arity} argument(s)`);
  row.args.forEach((a, i) => {
    const isPos = row.rel === 'phase_of' && i === 2;
    const isCap = row.rel === 'retry_cap' && i === 1;
    if (isPos) { if (!Number.isInteger(a) || (a as number) < 1) bad('shape.pos', 'Pos must be a positive integer'); }
    else if (isCap) { if (!Number.isInteger(a) || (a as number) < 1 || (a as number) > 3) bad('shape.retry_cap', 'a retry cap is an integer from 1 to 3 (A7 V6)'); }
    // §9.3: an action's number is checked by the step rules (ssp.action); its Slots and a person slot's Finder may be
    // ''
    else if (row.rel === 'action' && i === 1) { /* ssp.action */ }
    else if ((row.rel === 'action' && i === 4) || (row.rel === 'slot' && i === 2)) { if (typeof a !== 'string') bad('shape.arg', `argument ${i + 1} must be a string`); }
    else if (!isStr(a)) bad('shape.arg', `argument ${i + 1} must be a non-empty string`);
  });
  return true;
}

export async function admitKnowledge(ks: KnowledgeSet, ctx: AdmitContext = {}): Promise<AdmitReport> {
  const R: AdmitRules = { ...ADMIT_RULES, ...(ctx.rules ?? {}) };
  const out: Refusal[] = [];
  const refuse = (rule: string, where: string, detail: string) => out.push({ rule, where, detail });
  const rows = allRows(ks);
  const byId = new Map<string, KnowledgeRow>();
  let quotesChecked = 0;
  let quotesUnverified = 0;

  // --- step 1: shape, per file
  const fileOf = new Map<string, string>(); // row id -> file kind or 'bridge'
  const seenKinds = new Set<string>();
  const phasesOfKind = new Map<string, string[]>();
  const kindOfPhase = new Map<string, string>();
  const posOfPhase = new Map<string, number>(); // A phase's Pos, for pre(_, phase_done, _)
  const keysDeclared = new Set<string>();
  // E1 (1): a REGISTERED kind is a shipped one or a candidate entry of this call (an unregistered test kind stays
  // unknown, as before)
  const registered = (kind: string): KindInfo | undefined => kindInfo(null, kind, ctx.candidates);
  for (const k of ks.kinds) {
    const where = `${k.kind}.json`;
    const info = registered(k.kind);
    // E1 (2): the file shape and the check evidence kinds follow the entry's scale; `procedure` and `person` files are
    // step files E2: a `scheme` file (critical-questions pack) has the same step-file shape §10 P17: a
    // `step-procedure` file is a step file too, with its closed patterns and sabotages
    const isStep = info?.scale === 'step-procedure';
    const isProc = info?.scale === 'procedure' || info?.scale === 'person' || info?.scale === 'scheme' || isStep;
    const top = Object.keys(k as object).sort().join(',');
    const topWant = isStep ? 'check_def,covers,facts,kind,kindRank,patterns,sabotages,scale,texts' : isProc ? 'check_def,covers,facts,kind,kindRank,scale,texts' : 'check_def,covers,facts,kind,kindRank';
    if (top !== topWant) refuse('shape.file', where, `a ${isProc ? info!.scale : 'kind'} file has exactly ${topWant.split(',').join(', ')} (got ${top})`);
    if (!info && !(KNOWN_KINDS as readonly string[]).includes(k.kind)) refuse('shape.kind', where, `unknown kind "${k.kind}"`);
    if (isProc && k.scale !== info!.scale) refuse('shape.scale', where, `a ${info!.scale} file declares scale "${info!.scale}"`);
    if (seenKinds.has(k.kind)) refuse('shape.kind', where, 'two files for one kind');
    seenKinds.add(k.kind);
    if (info && k.kindRank !== info.rank) refuse('shape.kind_rank', where, `kindRank must be ${info.rank}`);
    if (!isStr(k.covers)) refuse('shape.covers', where, 'covers must be a fixed sentence');
    // A step procedure is offered to the model by its covers sentence, so it must say what it changes
    if (isStep && (typeof k.covers !== 'string' || !k.covers.trim())) refuse('ssp.covers', where, 'a step procedure is offered to the model by its covers sentence, so covers must say what it changes');
    // A PROJECT kind whose registry entry says `checks: 'answer'` (govuk-service): each check is the person's
    // confirmation of a quoted handbook unit, so the behaviour may be up to 600 characters and the check names no
    // shape or evidence. Every other project kind is unchanged (an answer check there is still refused
    // shape.check_shape).
    const answerKind = info !== undefined && info.scale === 'project' && info.checks === 'answer';
    for (const [cid, def] of Object.entries(k.check_def ?? {})) {
      if (!DOTTED.test(cid)) refuse('shape.check_id', where, `check id "${cid}"`);
      if (!isStr(def.behaviour) || def.behaviour.length > (answerKind ? ANSWER_BEHAVIOUR_MAX : 200)) refuse('shape.check_behaviour', where, `check ${cid}: behaviour must be a short fixed sentence`);
      // §10: a step probe stands only in a step-procedure file
      if (!isStep && (STEP_PROBES as readonly string[]).includes(String(def.predicate))) refuse('ssp.probe_scale', where, `check ${cid}: the step probe "${String(def.predicate)}" stands only in a step-procedure file`);
      if (isStep && def.evidence_kind === 'probe' && (STEP_PROBES as readonly string[]).includes(String(def.predicate))) {
        const p = String(def.predicate);
        const args = def.args as unknown;
        const want = STEP_PROBE_ARITY[p]!;
        if (!Array.isArray(args) || args.length !== want || !args.every(isStr)) refuse('ssp.probe_args', where, `check ${cid}: ${p} takes exactly ${want} non-empty string argument(s)`);
        else if (p === 'file_matches' && !ownKey(k.patterns, String(args[1]))) refuse('ssp.probe_ref', where, `check ${cid}: pattern "${String(args[1])}" is not in this file's patterns`);
        else if (p === 'guard_sabotage' && !ownKey(k.sabotages, String(args[1]))) refuse('ssp.probe_ref', where, `check ${cid}: sabotage "${String(args[1])}" is not in this file's sabotages`);
      }
      if (answerKind) {
        const got = Object.keys(def as object).sort().join(',');
        if (got !== 'behaviour,evidence_kind,predicate') refuse('shape.check_keys', where, `check ${cid}: an answer check has exactly behaviour, evidence_kind, predicate (got ${got})`);
        if (def.evidence_kind !== 'answer') refuse('shape.check_evidence_kind', where, `check ${cid}: evidence_kind "${String(def.evidence_kind)}" is not answer (a ${k.kind} check is confirmed by the person)`);
        if (def.predicate !== 'answered') refuse('shape.check_predicate', where, `check ${cid}: "${String(def.predicate)}" is not answered`);
        continue;
      }
      // E2: a scheme's check is evidenced by the person's answer only, with a closed answer predicate
      if (isProc && info!.scale === 'scheme') {
        if (!(SCHEME_EVIDENCE_KINDS as readonly string[]).includes(String(def.evidence_kind))) { refuse('shape.check_evidence_kind', where, `check ${cid}: evidence_kind "${String(def.evidence_kind)}" is not answer (a scheme check is the person's answer)`); continue; }
        if (!(ANSWER_PREDICATES as readonly string[]).includes(String(def.predicate))) refuse('shape.check_predicate', where, `check ${cid}: "${String(def.predicate)}" is not answered or all_closed`);
      } else if (isProc) {
        // A procedure's check says how it is evidenced: a goal over the observed world, a closed history predicate, or
        // a closed probe
        if (!(EVIDENCE_KINDS as readonly string[]).includes(String(def.evidence_kind))) { refuse('shape.check_evidence_kind', where, `check ${cid}: evidence_kind "${String(def.evidence_kind)}" is not datalog, history or probe`); continue; }
        if (def.evidence_kind === 'datalog') {
          if (!isStr(def.goal)) refuse('shape.check_goal', where, `check ${cid}: a datalog check names its goal`);
          else { try { checkProgram(parseProgram(`ok :- ${def.goal}.`), WORLD_OBSERVED, {}); } catch (e) { refuse('shape.check_goal', where, `check ${cid}: the goal does not parse over the world's relations (${(e as Error).message})`); } }
        } else if (def.evidence_kind === 'history') {
          if (!(HISTORY_PREDICATES as readonly string[]).includes(String(def.predicate))) refuse('shape.check_predicate', where, `check ${cid}: "${String(def.predicate)}" is not a closed history predicate`);
        } else if (!(PROBES as readonly string[]).includes(String(def.predicate)) && !(isStep && (STEP_PROBES as readonly string[]).includes(String(def.predicate)))) refuse('shape.check_predicate', where, `check ${cid}: "${String(def.predicate)}" is not a closed probe`);
      } else {
        if (!(CHECK_SHAPES as readonly string[]).includes(String(def.shape))) refuse('shape.check_shape', where, `check ${cid}: shape "${String(def.shape)}" is not in the closed list`);
        if (!(CHECK_EVIDENCE as readonly string[]).includes(String(def.evidence))) refuse('shape.check_evidence', where, `check ${cid}: evidence "${String(def.evidence)}"`);
      }
    }
    if (isStep) {
      // §10: an `ss.`-prefixed (or any non-`ssp.`) step procedure is refused
      if (isStep && !info!.prefix.startsWith('ssp.')) refuse('ssp.prefix', where, `a step procedure's phase ids start with "ssp." (got "${info!.prefix}")`);
      // §3: every pattern compiles with flags 'im'
      for (const [pid, v] of Object.entries(k.patterns ?? {})) {
        let ok = typeof v === 'string' && v.length > 0;
        if (ok) { try { new RegExp(v, 'im'); } catch { ok = false; } }
        if (!ok) refuse('ssp.pattern', where, `pattern ${pid} is not a regular expression (flags 'im')`);
      }
      for (const [sid, s] of Object.entries(k.sabotages ?? {})) {
        const o = s as { file_glob?: unknown; remove_pattern?: unknown } | null;
        if (!o || !isStr(o.file_glob) || !isStr(o.remove_pattern) || !ownKey(k.patterns, o.remove_pattern)) refuse('ssp.sabotage', where, `sabotage ${sid} names a non-empty file_glob and a remove_pattern that is a key of patterns`);
      }
      // §10 P17: the check count
      const nChecks = Object.keys(k.check_def ?? {}).length;
      if (nChecks < STEP_PROCEDURE_CHECKS.min || nChecks > STEP_PROCEDURE_CHECKS.max) refuse('ssp.check_cap', where, `a step procedure has ${STEP_PROCEDURE_CHECKS.min} to ${STEP_PROCEDURE_CHECKS.max} checks (has ${nChecks})`);
    }
    const phases: string[] = [];
    for (const r of k.facts) {
      if (!rowShape(r, `${where}:${String((r as { id?: unknown }).id)}`, out)) continue;
      if (byId.has(r.id)) refuse('shape.dup_id', `${where}:${r.id}`, 'ids must be unique across all files'); else byId.set(r.id, r);
      fileOf.set(r.id, k.kind);
      if (r.rel === 'phase_of') {
        const [p, kind] = [String(r.args[0]), String(r.args[1])];
        if (kind !== k.kind) refuse('shape.phase_kind', `${where}:${r.id}`, `a phase in the ${k.kind} file must belong to ${k.kind}`);
        if (!p.startsWith(info?.prefix ?? '\u0000')) refuse('shape.phase_prefix', `${where}:${r.id}`, `phase ids of ${k.kind} start with "${info?.prefix}"`);
        phases.push(p);
        kindOfPhase.set(p, k.kind);
        posOfPhase.set(p, Number(r.args[2]));
      }
      if (r.rel === 'fact_key') { keysDeclared.add(String(r.args[0])); if (!SNAKE.test(String(r.args[0]))) refuse('shape.fact_key', `${where}:${r.id}`, 'a fact key is snake_case'); }
    }
    phasesOfKind.set(k.kind, phases);
  }
  const bridgeWhere = 'bridge.json';
  if (ks.bridge.kind !== 'bridge') refuse('shape.file', bridgeWhere, 'the bridge file declares kind "bridge"');
  for (const r of ks.bridge.facts) {
    if (!rowShape(r, `${bridgeWhere}:${String((r as { id?: unknown }).id)}`, out)) continue;
    if (byId.has(r.id)) refuse('shape.dup_id', `${bridgeWhere}:${r.id}`, 'ids must be unique across all files'); else byId.set(r.id, r);
    fileOf.set(r.id, 'bridge');
    if (!BRIDGE_RELATIONS.includes(r.rel as Relation)) refuse('bridge.relation', `${bridgeWhere}:${r.id}`, `a bridge row may only be needs, needs_when or dep (got ${r.rel}); a fact has one home, in a kind file`);
  }

  // makes index: the unique producer of each fact key
  const producers = new Map<string, string[]>();
  for (const r of rows) if (r.rel === 'makes' && Array.isArray(r.args)) producers.set(String(r.args[1]), [...(producers.get(String(r.args[1])) ?? []), String(r.args[0])]);
  const producerKind = (f: string): string | undefined => { const ps = producers.get(f); return ps && ps.length === 1 ? kindOfPhase.get(ps[0]!) : undefined; };

  // --- step 1 continued: references and per-kind rules
  for (const r of rows) {
    if (!byId.has(r.id) || byId.get(r.id) !== r) continue;
    const where = `${fileOf.get(r.id)}.json:${r.id}`;
    const home = fileOf.get(r.id)!;
    const a = r.args.map(String);
    const phase = (p: string, what: string) => { if (!kindOfPhase.has(p)) refuse('ref.phase', where, `${what} "${p}" is not a phase of any file`); };
    const fkey = (f: string, what: string) => { if (!keysDeclared.has(f)) refuse('ref.fact_key', where, `${what} "${f}" is not in fact_key`); };
    if (r.rel === 'needs' || r.rel === 'makes' || r.rel === 'needs_when') { phase(a[0]!, 'the phase'); fkey(a[1]!, 'the fact'); }
    if (r.rel === 'needs_when') fkey(a[2]!, 'the condition');
    if (r.rel === 'phase_when') { phase(a[0]!, 'the phase'); fkey(a[1]!, 'the condition'); }
    if (r.rel === 'dep') { phase(a[0]!, 'the phase'); phase(a[1]!, 'the phase it depends on'); }
    if (r.rel === 'external') fkey(a[0]!, 'the fact');
    // §12.1 E1 (f): the phase of an open_end row is a phase of some file
    if (r.rel === 'open_end') phase(a[0]!, 'the phase');
    if (r.rel === 'check') {
      phase(a[0]!, 'the phase');
      const def = ks.kinds.find((k) => k.kind === home)?.check_def ?? {};
      if (!(a[1]! in def)) refuse('ref.check', where, `check "${a[1]}" has no check_def`);
    }
    if (r.rel === 'check_when') {
      const def = ks.kinds.find((k) => k.kind === home)?.check_def ?? {};
      if (!(a[0]! in def)) refuse('ref.check', where, `check "${a[0]}" has no check_def`);
      fkey(a[1]!, 'the condition');
    }
    // --- relations (pass 0): every argument is the kind's own step, check or fact, or a registered word
    if (home !== 'bridge' && (r.rel in PROC_REL_SET)) {
      const mineP = (p: string) => kindOfPhase.get(p) === home;
      const ownChecks = new Set(ks.kinds.find((k) => k.kind === home)?.check_def ? Object.keys(ks.kinds.find((k) => k.kind === home)!.check_def) : []);
      if (['serves', 'goal_of', 'need_cap', 'refines', 'app_when', 'excl_when'].includes(r.rel) && a[0] !== home) refuse('proc.subject', where, `${r.rel} is about the kind itself ("${home}"), not "${a[0]}"`);
      if (r.rel === 'goal_of') { fkey(a[1]!, 'the goal fact'); if (!(producers.get(a[1]!) ?? []).some(mineP)) refuse('proc.goal_made', where, `goal ${a[1]} is not made by a step of ${home}`); }
      if (r.rel === 'app_when' || r.rel === 'excl_when') fkey(a[1]!, 'the condition');
      if (r.rel === 'refines' && (a[1] === home || !registered(a[1]!))) refuse('proc.refines', where, `${home} refines "${a[1]}", which is itself or not a registered kind`);
      if (r.rel === 'blames') { if (!ownChecks.has(a[0]!)) refuse('proc.blames', where, `check "${a[0]}" is not a check of ${home}`); if (!mineP(a[1]!)) refuse('proc.blames', where, `step "${a[1]}" is not a step of ${home}`); }
      if (r.rel === 'doubts') {
        if (!mineP(a[0]!)) refuse('proc.doubts', where, `step "${a[0]}" is not a step of ${home}`);
        fkey(a[1]!, 'the doubted fact');
        const needed = rows.some((x) => (x.rel === 'needs' || x.rel === 'needs_when') && String(x.args[0]) === a[0] && String(x.args[1]) === a[1]);
        if (!needed) refuse('proc.doubts', where, `${a[0]} does not need ${a[1]}, so it cannot doubt it`);
        if (rows.some((x) => x.rel === 'external' && String(x.args[0]) === a[1])) refuse('proc.doubts_external', where, `${a[1]} is external: nothing in the procedure makes it, so a repair cannot doubt it`);
      }
      if (r.rel === 'retry_cap' && !mineP(a[0]!)) refuse('proc.retry_cap', where, `step "${a[0]}" is not a step of ${home}`);
      if (r.rel === 'uses' && !mineP(a[0]!)) refuse('proc.uses', where, `step "${a[0]}" is not a step of ${home}`);
      if (r.rel === 'keeps') {
        if (!ownChecks.has(a[0]!)) refuse('proc.keeps', where, `check "${a[0]}" is not a check of ${home}`);
        if (!ks.kinds.some((k) => k.kind !== home && a[1]! in k.check_def)) refuse('proc.keeps', where, `check "${a[1]}" is not a check of another kind`);
      }
    }
    // --- §8.4 / §9.3 / §10 (P10): the step-procedure relations stand only in a step-procedure file, and that file is
    // selected only by proc_for (never by a selection row)
    const homeStep = home !== 'bridge' && registered(home)?.scale === 'step-procedure';
    if (r.rel in STEP_PROC_RELATION_ARITY && !homeStep) refuse('ssp.relation_scale', where, `${r.rel} stands only in a step-procedure file (this row is in ${home === 'bridge' ? 'the bridge' : `a ${kindInfo(ks, home, ctx.candidates)?.scale ?? 'project'} file`})`);
    if (homeStep && SSP_SELECTION_RELS.includes(r.rel)) refuse('ssp.selection_row', where, `a step procedure is selected only by proc_for, never by ${r.rel}`);
    // A step procedure serves an `ssp_` class only, and no other file may serve an `ssp_` class
    if (r.rel === 'serves' && (homeStep ? !SSP_CLASS.test(a[1] ?? '') : (a[1] ?? '').startsWith('ssp_'))) refuse('ssp.serves_class', where, homeStep ? `a step procedure serves a class matching ssp_<name> (got "${a[1]}")` : `the class "${a[1]}" is a step procedure's (ssp_); only a step-procedure file serves it`);
    if (homeStep && (r.rel in STEP_PROC_RELATION_ARITY)) {
      const file = ks.kinds.find((k) => k.kind === home)!;
      const mineP = (p: string) => kindOfPhase.get(p) === home;
      const slotNames = new Set(file.facts.filter((x) => x.rel === 'slot').map((x) => String(x.args[0])));
      const text100 = (t: unknown) => typeof t === 'string' && t.length >= 1 && t.length <= 100;
      if (r.rel === 'proc_for') {
        if (a[1] !== home) refuse('ssp.proc_for', where, `proc_for names this file's own kind ("${home}"), not "${a[1]}"`);
        if (ctx.shippedSteps === undefined) refuse('ssp.proc_for_step', where, 'no shipped steps given, so the step cannot be checked');
        else if (!ctx.shippedSteps.has(a[0]!)) refuse('ssp.proc_for_step', where, `"${a[0]}" is not a phase of a shipped project kind`);
      }
      if (r.rel === 'action') {
        const [n, target, slotList] = [r.args[1], r.args[3], r.args[4]];
        if (!mineP(a[0]!)) refuse('ssp.action', where, `step "${a[0]}" is not a step of ${home}`);
        if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 4) refuse('ssp.action', where, 'an action number is an integer from 1 to 4');
        if (!(STEP_TOOLS as readonly string[]).includes(a[2]!)) refuse('ssp.action_tool', where, `tool "${a[2]}" is not one of ${STEP_TOOLS.join(', ')}`);
        if (!isStr(target) || target.length > 200) refuse('ssp.action', where, 'an action target is a non-empty string of at most 200 characters');
        if (typeof slotList !== 'string' || !SLOT_LIST.test(slotList)) refuse('ssp.action', where, "an action's slots are '' or comma-separated snake_case names");
        else {
          const names = new Set(slotList === '' ? [] : slotList.split(','));
          const holes = new Set([...String(target ?? '').matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!));
          if (holes.size !== names.size || [...holes].some((h) => !names.has(h))) refuse('ssp.action_slots', where, `the {slot} names in the target (${[...holes].join(', ') || 'none'}) are exactly the action's slots (${[...names].join(', ') || 'none'})`);
          for (const nm of names) if (!slotNames.has(nm)) refuse('ssp.slot_missing', where, `slot "${nm}" has no slot row in ${home}`);
        }
        // §10 P2: an action is quoted from its source (the quote is verified in step 2)
        if (r.src?.basis !== 'stated') refuse('ssp.action_unquoted', where, `an action row is stated (a quote of its source), not ${String(r.src?.basis)}`);
      }
      if (r.rel === 'action_why' && (!mineP(a[0]!) || !text100(r.args[1]))) refuse('ssp.action_why', where, `action_why is about a step of ${home} and is 1 to 100 characters`);
      if (r.rel === 'stop_when' && (!mineP(a[0]!) || !text100(r.args[1]))) refuse('ssp.stop_when', where, `stop_when is about a step of ${home} and is 1 to 100 characters`);
      if (r.rel === 'pre') {
        const [p, kind, arg] = [a[0]!, a[1]!, a[2]!];
        const ok = mineP(p) && (PRE_KINDS as readonly string[]).includes(kind) && (
          kind === 'slot_filled' ? slotNames.has(arg)
            : kind === 'tool_available' ? (STEP_TOOLS as readonly string[]).includes(arg)
              // The sentence shown to the person, 1 to 100 characters, no `{`
              : kind === 'person_yes' ? text100(r.args[2]) && !String(r.args[2]).includes('{')
              : mineP(arg) && (posOfPhase.get(arg) ?? Infinity) < (posOfPhase.get(p) ?? -Infinity));
        if (!ok) refuse('ssp.pre', where, `pre(${p}, ${kind}, ${arg}): a step of ${home}, a kind in ${PRE_KINDS.join(', ')}, and an argument of that kind (phase_done names an earlier step; person_yes is a sentence of 1 to 100 characters with no {)`);
      }
      if (r.rel === 'slot') {
        const ok = SNAKE.test(a[0]!) && ((a[1] === 'code' && (SLOT_FINDERS as readonly string[]).includes(a[2]!)) || (a[1] === 'person' && a[2] === ''));
        if (!ok) refuse('ssp.slot', where, `slot ${a[0]}: a snake_case name, from code with a finder in ${SLOT_FINDERS.join(', ')}, or from the person with finder ''`);
      }
    }
    if (r.rel === 'makes' && home !== 'bridge') {
      const fp = registered(home)?.factPrefix;
      if (fp && !a[1]!.startsWith(fp)) refuse('proc.fact_prefix', where, `a fact ${home} makes starts with "${fp}" (procedures own their keys; only external facts are shared)`);
    }
    if (home !== 'bridge') {
      const mine = (p: string) => kindOfPhase.get(p) === home;
      // §12.1 E1 (f): open_end joins the list (its phase is one of the file's own kind)
      if (['needs', 'makes', 'needs_when', 'phase_when', 'check', 'open_end'].includes(r.rel) && kindOfPhase.has(a[0]!) && !mine(a[0]!)) refuse('kind.foreign_phase', where, `a ${home} row about a phase of another kind (cross-kind rows live in the bridge)`);
      if (r.rel === 'dep' && kindOfPhase.has(a[0]!) && kindOfPhase.has(a[1]!) && !(mine(a[0]!) && mine(a[1]!))) refuse('kind.cross_dep', where, 'a dep between phases of different kinds belongs in the bridge');
      if ((r.rel === 'needs' || r.rel === 'needs_when') && kindOfPhase.has(a[0]!)) {
        const pk = producerKind(a[1]!);
        if (pk !== undefined && pk !== home) refuse('kind.cross_need', where, `${a[1]} is made by a ${pk} phase: a need that crosses kinds belongs in the bridge`);
      }
      if (r.rel === 'makes' && !mine(a[0]!)) refuse('kind.makes_home', where, 'a fact is made in its own kind file');
    } else if (r.rel === 'dep') {
      if (!R.crossesKinds(kindOfPhase.get(a[0]!), kindOfPhase.get(a[1]!))) refuse('bridge.same_kind', where, 'a bridge dep must join phases of two different kinds');
    } else if (r.rel === 'needs' || r.rel === 'needs_when') {
      if (!R.crossesKinds(kindOfPhase.get(a[0]!), producerKind(a[1]!))) refuse('bridge.same_kind', where, 'a bridge need must join a phase and the one producer of its fact in a different kind');
    }
  }
  // Pos unique inside a kind, readiness, every phase has a sourced check (or one clean open_end row, decided after step 2)
  const openEndSkips: Array<{ kind: string; phase: string; ids: string[] }> = [];
  for (const [x, y] of prefixClashes(ks.kinds.map((k) => kindInfo(ks, k.kind, ctx.candidates)).filter((i): i is NonNullable<typeof i> => i !== undefined))) refuse('shape.prefix_clash', 'kinds', `${x} and ${y} share a phase-id prefix`);
  for (const k of ks.kinds) {
    const phases = phasesOfKind.get(k.kind) ?? [];
    const pos = new Map<number, string>();
    for (const r of k.facts) if (r.rel === 'phase_of') {
      const n = Number(r.args[2]);
      if (pos.has(n)) refuse('shape.dup_pos', `${k.kind}.json:${r.id}`, `Pos ${n} is used by ${pos.get(n)} and ${String(r.args[0])}`); else pos.set(n, String(r.args[0]));
    }
    const scale = kindInfo(ks, k.kind, ctx.candidates)?.scale ?? 'project';
    if (!R.kindReady(phases.length, scale)) refuse('kind.not_ready', `${k.kind}.json`, `a ${scale} kind ships with ${SCALE_LIMITS[scale].min} to ${SCALE_LIMITS[scale].max} admitted phases (has ${phases.length}); it is not shipped`);
    // E1 (2): every step scale (`procedure`, `person`) gets the retry-cap, fixed-sentence and ask-text checks. A kind
    // no registry entry names (a test kind read from its own file) keeps its old reading: only a declared `procedure`
    // scale is checked.
    if (scale !== 'project' && (registered(k.kind) !== undefined || scale === 'procedure')) {
      // EVERY step has a retry cap, so every failure can reach `escalate`; every step has a fixed sentence; every
      // askable key has its question
      const capped = new Map<string, number>();
      for (const r of k.facts) if (r.rel === 'retry_cap') capped.set(String(r.args[0]), (capped.get(String(r.args[0])) ?? 0) + 1);
      // E2: a scheme's question is never retried, so a scheme file carries no retry caps
      if (scale !== 'scheme') for (const p of phases) if (capped.get(p) !== 1) refuse('proc.retry_cap_missing', `${k.kind}.json`, `step ${p} needs exactly one retry_cap (1 to 3); every failure must be able to reach escalate`);
      const rowsOfK = k.facts;
      const askable = new Set<string>();
      for (const r of rowsOfK) {
        if (r.rel === 'external') askable.add(String(r.args[0]));
        if (r.rel === 'phase_when' || r.rel === 'check_when' || r.rel === 'app_when' || r.rel === 'excl_when') askable.add(String(r.args[1]));
        if (r.rel === 'needs_when') askable.add(String(r.args[2]));
      }
      for (const p of phases) if (!isStr(k.texts?.says?.[p])) refuse('text.says_missing', `${k.kind}.json`, `step ${p} has no fixed sentence (texts.says)`);
      for (const f of askable) if (!isStr(k.texts?.ask_text?.[f])) refuse('text.ask_missing', `${k.kind}.json`, `fact ${f} can be asked about and has no question (texts.ask_text)`);
      for (const [id, t] of [...Object.entries(k.texts?.says ?? {}), ...Object.entries(k.texts?.ask_text ?? {})]) {
        if (typeof t !== 'string' || t.length > 100) refuse('text.too_long', `${k.kind}.json`, `${id}: a fixed sentence is at most 100 characters`);
        else if (/https?:|www\.|\\|\b[\w-]+\/[\w.-]+\.[a-z]{1,5}\b|\.(ts|js|json|md|py|mjs)\b|\b[a-z]+_[a-z_]+\b/i.test(t)) refuse('text.reference', `${k.kind}.json`, `${id}: a fixed sentence names no URL, path or tool`);
      }
    }
    // §10 P17: a step procedure's own readiness: one proc_for row, an action for every step, one blames row per check,
    // plain sentences
    if (scale === 'step-procedure') {
      const kw = `${k.kind}.json`;
      const procFor = k.facts.filter((r) => r.rel === 'proc_for').length;
      if (procFor !== 1) refuse('ssp.proc_for_count', kw, `a step-procedure file has exactly one proc_for row (has ${procFor})`);
      const acted = new Set(k.facts.filter((r) => r.rel === 'action').map((r) => String(r.args[0])));
      for (const p of phases) if (!acted.has(p)) refuse('ssp.action_missing', kw, `step ${p} has no action row`);
      const blamed = new Map<string, number>();
      for (const r of k.facts) if (r.rel === 'blames') blamed.set(String(r.args[0]), (blamed.get(String(r.args[0])) ?? 0) + 1);
      for (const c of Object.keys(k.check_def ?? {})) if (blamed.get(c) !== 1) refuse('ssp.blames_missing', kw, `check ${c} needs exactly one blames row (the step a failure is blamed on)`);
      for (const [id, t] of Object.entries(k.texts?.says ?? {})) {
        const notPlain = typeof t === 'string' && (/[/\\]/.test(t) || /\b[a-z0-9]+_[a-z0-9_]+\b/.test(t));
        if (notPlain) refuse('text.says_plain', kw, `${id}: a step's sentence is plain words (no slash, backslash or snake_case name)`);
      }
    }
    // §12.1 E1 (a) to (e): an `open_end` row ("the source says work in P continues") of this file
    const openEnds = k.facts.filter((r) => r.rel === 'open_end' && byId.get(r.id) === r);
    const phaseRows = new Map(k.facts.filter((r) => r.rel === 'phase_of' && byId.get(r.id) === r).map((r) => [String(r.args[0]), r] as const));
    const lastPos = Math.max(0, ...[...phaseRows.values()].map((r) => Number(r.args[2])));
    for (const r of openEnds) {
      const where = `${k.kind}.json:${r.id}`;
      const p = String(r.args[0]);
      // (a) only a kind whose registry entry says so (a candidate kind or a kind only a file declares has no flag)
      if (registered(k.kind)?.openFinalPhase !== true) refuse('kind.open_end_not_allowed', where, `${k.kind} has no open final phase in the registry: every phase needs a sourced check`);
      // (d) at most one open_end row per kind file, counted by row
      if (openEnds.length > 1) refuse('kind.open_end_twice', where, `${k.kind}.json has ${openEnds.length} open_end rows; at most one`);
      // (e) the row is stated
      if (r.src?.basis !== 'stated') refuse('kind.open_end_basis', where, `an open_end row is stated (a quote of the source), not ${String(r.src?.basis)}`);
      const own = phaseRows.get(p);
      if (own === undefined) continue; // (f) not a phase of this kind: ref.phase or kind.foreign_phase says so
      // (b) P is the LAST phase: the highest Pos of its own kind ...
      if (Number(own.args[2]) < lastPos) refuse('kind.open_end_not_last', where, `${p} is at Pos ${String(own.args[2])}; the last phase of ${k.kind} is at Pos ${lastPos}`);
      // ... no dep row in ANY file (kind files and the bridge) has P as the phase depended on ...
      if (rows.some((x) => x.rel === 'dep' && Array.isArray(x.args) && String(x.args[1]) === p)) refuse('kind.open_end_not_last', where, `a dep row depends on ${p}, so it is not the last phase`);
      // ... and no bridge need names a fact P makes
      const madeByP = new Set(rows.filter((x) => x.rel === 'makes' && Array.isArray(x.args) && String(x.args[0]) === p).map((x) => String(x.args[1])));
      if (ks.bridge.facts.some((x) => (x.rel === 'needs' || x.rel === 'needs_when') && Array.isArray(x.args) && madeByP.has(String(x.args[1])))) refuse('kind.open_end_not_last', where, `a bridge row needs a fact ${p} makes, so it is not the last phase`);
      // (c) a phase with checks does not need the exception
      if (rows.some((x) => x.rel === 'check' && Array.isArray(x.args) && String(x.args[0]) === p)) refuse('kind.open_end_with_checks', where, `${p} has check rows; open_end is only for a phase the source gives no done-check`);
      // (e) the quote is from P's own page: the source of P's phase_of row (the quote check below proves it is on that
      // page)
      if (r.src?.id !== own.src?.id) refuse('kind.open_end_source', where, `the source of an open_end row is ${String(own.src?.id)}, the source of ${p}'s phase_of row (got ${String(r.src?.id)})`);
    }
    if (R.phaseNeedsCheck) {
      const withCheck = new Set(k.facts.filter((r) => r.rel === 'check').map((r) => String(r.args[0])));
      for (const p of phases) if (!withCheck.has(p)) {
        // §12.1 E2 and m5: a phase with an open_end row is decided after step 2, when every refusal of the row is
        // known
        const oe = openEnds.filter((r) => String(r.args[0]) === p).map((r) => r.id);
        if (oe.length > 0) { openEndSkips.push({ kind: k.kind, phase: p, ids: oe }); continue; }
        refuse('kind.no_sourced_check', `${k.kind}.json`, `phase ${p} has no sourced exit check, so it is not admitted`);
      }
    }
  }

  // --- step 2: sources
  const sourceIds = new Set(ks.sources.sources.map((x) => x.id));
  const variantsCache = new Map<string, readonly string[] | null>();
  const variantsFor = (id: string): readonly string[] | null => {
    if (!variantsCache.has(id)) { const t = ctx.sourceText?.(id) ?? null; variantsCache.set(id, t === null ? null : sourceVariants(t)); }
    return variantsCache.get(id)!;
  };
  for (const r of rows) {
    if (byId.get(r.id) !== r) continue;
    const where = `${fileOf.get(r.id)}.json:${r.id}`;
    const src = r.src as unknown as Record<string, unknown> | undefined;
    if (!src || typeof src !== 'object') { refuse('source.missing', where, 'every fact has a source'); continue; }
    const skeys = Object.keys(src).sort().join(',');
    if (!['basis,id,locator,quote', 'basis,id,inferred_from,locator,quote'].includes(skeys)) refuse('source.keys', where, `src has id, locator, quote, basis (and inferred_from when inferred); got ${skeys}`);
    if (!sourceIds.has(String(src.id))) { refuse('source.unknown', where, `source "${String(src.id)}" is not in sources.json`); continue; }
    if (!isStr(src.locator)) refuse('source.locator', where, 'a locator names a section or number in the source');
    if (!(BASES as readonly unknown[]).includes(src.basis)) { refuse('source.basis', where, `basis is one of ${BASES.join(', ')}`); continue; }
    // The quote rule binds `stated` only; a practitioner, catalogue or person row carries no text (it must pass the
    // A/B instead)
    if (src.basis !== 'stated' && src.basis !== 'inferred') { if (typeof src.quote !== 'string' || src.quote !== '') refuse('source.no_quote', where, `a ${String(src.basis)} row carries no quoted text (quote is "")`); continue; }
    if (!isStr(src.quote)) { refuse('source.quote', where, 'a quote is required'); continue; }
    if (quoteTooLong(src.quote)) refuse('source.quote_long', where, 'a quote is at most 15 words after normalising');
    if (src.basis === 'inferred') { const why = R.inferredOk(r, byId); if (why) refuse('source.inferred', where, why); }
    if (src.basis === 'stated' && src.inferred_from !== undefined) refuse('source.stated_parent', where, 'a stated fact has no inferred_from');
    if (src.id === 'S.epf') {
      const name = ctx.epfName?.(String(src.locator));
      quotesChecked += 1;
      if (name === undefined) { quotesUnverified += 1; }
      else if (name === null || normaliseQuote(name) !== normaliseQuote(String(src.quote))) refuse('source.epf_name', where, 'an EPF fact quotes the library element\'s NAME at the locator, not prose');
      continue;
    }
    const variants = variantsFor(String(src.id));
    // §10 P2: a step procedure's action quote must be VERIFIED; with no pinned text on this machine it is refused, not
    // counted unverified
    const home2 = fileOf.get(r.id)!;
    if (variants === null && r.rel === 'action' && home2 !== 'bridge' && registered(home2)?.scale === 'step-procedure') { refuse('ssp.action_quote_unverified', where, `the quote of an action row is checked against the pinned text of ${String(src.id)}, which is not on this machine`); continue; }
    if (variants === null) { quotesUnverified += 1; continue; }
    quotesChecked += 1;
    if (!R.quoteFound(String(src.quote), variants)) refuse('source.quote_not_found', where, `the quote is not in the pinned text of ${String(src.id)}`);
  }

  // §12.1 E1 last sentence and m5: an open_end row switches off kind.no_sourced_check for its phase only when the row
  // raised no refusal at all (shape, reference, E1 (a) to (f), source, quote). Otherwise both refusals are reported.
  for (const s of openEndSkips) {
    const clean = s.ids.some((id) => !out.some((x) => x.where === `${s.kind}.json:${id}`));
    if (!clean) refuse('kind.no_sourced_check', `${s.kind}.json`, `phase ${s.phase} has no sourced exit check, and its open_end row was refused, so it is not admitted`);
  }

  // --- step 3: consistency, the program in lint mode on every subset of the shipped kinds ( E1 (4): or on the subsets
  // the caller names)
  for (const sub of ctx.lintSubsets ?? subsetsOf(ks.kinds.map((k) => k.kind))) {
    const d = await lintSubset(ks, sub, ctx.engine);
    if (!d.complete) { refuse('lint.limit', `lint ${JSON.stringify(sub)}`, `the engine hit a limit (${d.limit ?? 'unknown'})`); continue; }
    for (const f of kbFaults(d)) refuse('lint.fault', `lint ${JSON.stringify(sub)}`, f);
  }
  return { refusals: dedupe(out), quotesChecked, quotesUnverified, rows: byId.size };
}

function dedupe(rs: Refusal[]): Refusal[] {
  const seen = new Set<string>();
  return rs.filter((r) => { const k = `${r.rule}|${r.where}|${r.detail}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
