/**
 * Drafting a procedure from a person's own words. The library side only: every model is an INJECTED `ModelPort` (the
 * CLI builds them: F on the person's own Claude through ACP, the reviewer on the local model or another family
 * through ACP). No network, no provider, no clock but the elapsed-time measure in the stats.
 *
 *   S0 (words only, before any model)  ->  attempts cap (3 per source per day)  ->  record the attempt
 *   -> F (one JSON record)  ->  slice 1's ladder S1-S9 (`verifyCandidate`, never a model, decides)
 *   -> a refusal at S1-S6 (structure) gets up to 2 repair rounds that quote the refusal EXACTLY (F turns <= 3 in all);
 *      a refusal at S7-S9 (meaning) ends the attempt: the person may reword and try again
 *   -> R1, R2 (another family; the family check refuses a same-family reviewer BEFORE any reviewer call) and S8, S9
 *   -> `ready`: a PendingDraft and the S10 screen (the code is shown only after the card).
 * A port that throws is `unavailable` (a harness fault), never `refused` (a model failure).
 */
import { CAPABILITY_TOOLS } from '../project-reasoner/step-runner.js';
import type { KnowledgeSet } from '../project-reasoner/schema.js';
import { parseF, parseR1 } from './candidate.js';
import type { Catalogue, CatalogueTool } from './catalogue.js';
import { procedureHashOf, renderConfirmScreen, sha256hex, type ConfirmScreen, type PendingDraft } from './confirm.js';
import { runtimeTablesHash } from './pins.js';
import { buildFPrompt, buildR1Prompt, buildR2Prompt, buildSingleFamilyR1Prompt, buildTyperPrompt, jsonFromText, parseTyperReply } from './prompts.js';
import { splitSpans } from './spans.js';
import { STAGE_OF_RULE, verifyCandidate, type ReviewerPort, type StageId, type TaskTyper, type VerifyContext, type VerifyResult } from './verify.js';

export type { ConfirmScreen, PendingDraft };

export interface ModelRequest { system: string; user: string; maxTokens: number }
/** A model, as the library sees it: a name and ONE call that returns the raw reply text. Throws on failure. The CLI builds these. */
export interface ModelPort { provider: string; call(req: ModelRequest): Promise<string> }
export interface DraftPorts { f: ModelPort; reviewer: ModelPort | null; typer: ModelPort }
export interface DraftHint { taskClass: string | null; taskFacts: string[]; nearestKinds: string[] }
export interface DraftArgs { id?: string; words: string; sourceKind?: 'person_words' | 'runbook'; hint?: DraftHint | null }
export interface AttemptLedger { count(sourceSha: string): number; record(sourceSha: string): void }
export interface DraftEnv { catalogue: Catalogue; shipped: KnowledgeSet; trial?: KnowledgeSet['kinds']; attempts?: AttemptLedger; maxRepairs?: number }
export interface PlainReason { rule: string; stage: string; text: string }
export interface DraftStats { fTurns: number; r1Turns: number; r2Turns: number; typerTurns: number; repairs: number; stagesRun: string[]; ms: number }
export type DraftResult =
  | { status: 'ready'; pending: PendingDraft; screen: ConfirmScreen; stats: DraftStats }
  | { status: 'refused'; reasons: PlainReason[]; stats: DraftStats }
  | { status: 'unavailable'; why: string; stats: DraftStats };

// ---- the caps (design 3.3, 4 stop rule 4, 3.5) --------------------------------------------------------------------------

/** Attempts per source text per day (the CLI's ledger knows the day). */
export const ATTEMPTS_CAP = 3;
/** Repair rounds per attempt: a hard cap, `env.maxRepairs` can only lower it. */
export const REPAIR_CAP = 2;
/** F turns per attempt: the first answer plus the repairs. */
export const F_TURNS_CAP = 1 + REPAIR_CAP;
/** Task v1 turns per draft (S9: at most 3 positive and 1 negative example). */
export const TYPER_CAP = 4;
/** Only a refusal at these stages (structure, named by code) is sent back to F; meaning refusals (S7-S9) end the attempt. */
export const REPAIRABLE_STAGES: readonly StageId[] = Object.freeze(['S1', 'S2', 'S3', 'S4', 'S5', 'S6'] as StageId[]);
export const F_MAX_TOKENS = 4000;
export const READER_MAX_TOKENS = 1500;
export const TYPER_MAX_TOKENS = 400;

/** What a folder run offers: the step runner's capability words (`shell_run`, `code.search`) and no tracker tools. */
export const FOLDER_CATALOGUE: Catalogue = Object.freeze({
  capabilityWords: Object.freeze([...Object.keys(CAPABILITY_TOOLS)]),
  tools: Object.freeze([] as CatalogueTool[]),
});

// ---- plain words for every refusal ------------------------------------------------------------------------------------

/** One plain sentence per rule: what is wrong and what to do. The rule id stays in the `rule` field, never in the sentence. */
export const RULE_TEXT: Readonly<Record<string, string>> = Object.freeze({
  // the source (S0)
  'src.skill_text': 'The text looks like a skill file; skill files are not read, so say the know-how in your own words.',
  'src.too_big': 'The text is too long to draft from; shorten it to the steps of one job.',
  // the record (S1, S2)
  'env.keys': 'The draft was not written in the agreed shape (a field was missing or unknown); try again, or reword your steps.',
  'env.bounds': 'The draft was too large or a sentence in it was too long; describe fewer steps, in shorter words.',
  'env.invalid_json': 'The draft did not come back as one readable record; try again, and if it keeps failing reword your steps.',
  'env.condition_not_external': 'A step depends on a condition the draft never lists as something to ask about; say plainly when that step applies.',
  'compile.dangling_label': 'A step says it comes after a step that does not exist; check that every step you mention is one of the steps.',
  'compile.no_unconditional_check': 'A step has no way to show it is finished in every case; say how you can tell each step worked.',
  'compile.check_behaviour': 'A step has a check with no words saying what it looks for; say how you can tell the step worked.',
  // shape, references, fixed texts, tools (S3)
  'shape.keys': 'A row of the draft had the wrong fields; try again.',
  'shape.id': 'A row of the draft had no name; try again.',
  'shape.relation': 'The draft used a kind of row the reasoner does not know; try again.',
  'shape.arity': 'A row of the draft had the wrong number of parts; try again.',
  'shape.pos': 'The order of the steps could not be read; try again.',
  'shape.retry_cap': 'A step allows too many retries (at most three); try again.',
  'shape.arg': 'A row of the draft has an empty part; try again.',
  'shape.file': 'The draft could not be turned into a procedure file; try again.',
  'shape.kind': 'The draft names a kind of procedure the reasoner does not know; try again.',
  'shape.scale': 'The draft has the wrong size for a personal procedure (1 to 10 steps); describe between one and ten steps.',
  'shape.kind_rank': 'The draft has no valid place in the order of procedures; try again.',
  'shape.covers': 'The draft does not say what job it is for; say in one line what the procedure is for.',
  'shape.check_id': 'A check of the draft has an unusable name; try again.',
  'shape.check_behaviour': 'A check of the draft does not say what it looks for; say how you can tell each step worked.',
  'shape.check_evidence_kind': 'A check of the draft is not one of the kinds that can be checked by code; say how you can tell the step worked.',
  'shape.check_goal': 'A check of the draft cannot be read as something code can look for; say how you can tell the step worked.',
  'shape.check_predicate': 'A check of the draft names a test code does not have; say how you can tell the step worked.',
  'shape.check_shape': 'A check of the draft has the wrong form; try again.',
  'shape.check_evidence': 'A check of the draft names evidence code does not collect; say how you can tell the step worked.',
  'shape.dup_id': 'A name in the draft is already used by another procedure; try again under another id.',
  'shape.phase_kind': 'A step of the draft is filed under the wrong procedure; try again.',
  'shape.phase_prefix': 'A step of the draft has a name that belongs to another procedure; try again.',
  'shape.fact_key': 'The draft uses an unusable fact name; try again.',
  'shape.prefix_clash': 'The draft would share names with another procedure; try again under another id.',
  'shape.dup_pos': 'Two steps of the draft claim the same place in the order; try again.',
  'bridge.relation': 'The draft tries to link procedures in a way that is not allowed; try again.',
  'bridge.same_kind': 'The draft tries to link a procedure to itself; try again.',
  'ref.fact_key': 'A step needs something that no step makes and that is never asked for; say where it comes from, or drop it.',
  'ref.phase': 'The draft refers to a step that does not exist; check the names of your steps.',
  'ref.check': 'The draft refers to a check that does not exist; try again.',
  'proc.subject': 'The draft refers to a procedure that does not exist; try again.',
  'proc.goal_made': 'What the job is meant to produce is not made by any step; say which step finishes the job.',
  'proc.refines': 'A personal procedure cannot replace a shipped one yet; describe a job of its own.',
  'proc.blames': 'A check of the draft blames a step that does not exist; try again.',
  'proc.doubts': 'The draft has a repair rule that does not fit its steps; try again.',
  'proc.doubts_external': 'The draft has a repair rule about something outside the procedure; try again.',
  'proc.retry_cap': 'A step of the draft has an unusable retry limit; try again.',
  'proc.uses': 'A step of the draft names a tool in a way that is not allowed; try again.',
  'proc.keeps': 'A personal procedure cannot keep checks of a shipped one yet; describe a job of its own.',
  'proc.fact_prefix': 'The draft makes a fact with a name that belongs to another procedure; try again.',
  'proc.retry_cap_missing': 'A step of the draft has no retry limit; try again.',
  'kind.foreign_phase': 'The draft uses a step that belongs to another procedure; describe the step yourself.',
  'kind.cross_dep': 'The draft makes a step wait for a step of another procedure; describe the job on its own.',
  'kind.cross_need': 'A step needs something only another procedure makes; say how this job gets it on its own.',
  'kind.makes_home': 'The draft makes a fact that belongs to another procedure; try again.',
  'kind.not_ready': 'The draft has too few or too many steps; describe between one and ten steps.',
  'kind.no_sourced_check': 'No step of the draft has a check tied to your words; say how you can tell each step worked.',
  'text.says_missing': 'A step has no plain sentence saying what it does; try again.',
  'text.ask_missing': 'The draft would need to ask you something but has no question for it; say what you would be asked.',
  'text.too_long': 'A sentence of the draft is too long; use shorter words.',
  'text.reference': 'A step sentence names a web address, a tool or a file path; describe the step in plain words.',
  'vocab.tool_unknown': 'A step uses a tool that is not offered here; describe the step with what this run can do (the shell or a code search).',
  'vocab.tool_frozen': 'A step names a tool of the safety layer, which a procedure may never use; describe the step another way.',
  'vocab.weak_confirmed': 'A step claims a write is confirmed, but that tool cannot read its own write back; check the result another way.',
  // the copy guard and sources (S4)
  'source.missing': 'A row of the draft has no source; try again.',
  'source.keys': 'A row of the draft has a source in the wrong form; try again.',
  'source.unknown': 'A row of the draft points to a source that is not your text; try again.',
  'source.locator': 'A row of the draft does not say which part of your text it comes from; try again.',
  'source.basis': 'A row of the draft gives an unusable reason for being there; try again.',
  'source.no_quote': 'A row of the draft is missing the words it rests on; try again.',
  'source.quote': 'A row of the draft quotes words in the wrong form; try again.',
  'source.quote_long': 'A row of the draft quotes too many words; try again.',
  'source.inferred': 'A row of the draft is a guess without the words it follows from; try again.',
  'source.stated_parent': 'A row of the draft is a guess that rests on another guess; try again.',
  'source.epf_name': 'A row of the draft names a library element that does not exist; try again.',
  'source.quote_not_found': 'A row of the draft quotes words that are not in your text; try again.',
  // the library skeletons (EPF)
  'epf.input_missing': 'A library skeleton came without its numbered listing, its record of where each row comes from, or the library itself; nothing was checked.',
  'epf.task_unknown': 'A step of the skeleton names a task the library does not have.',
  'epf.link_not_in_source': 'A step of the skeleton needs or makes something the library does not link to its task.',
  'epf.provenance_missing': 'A row of the skeleton does not point to the place in the library it comes from.',
  'copy.shingle': 'The draft copies a long run of your words instead of saying the step in its own words; try again.',
  'copy.span_unknown': 'The draft points to a part of your text that does not exist; try again.',
  // consistency (S5)
  'lint.cycle': 'Some steps wait for each other in a circle, so none could start; say which one really comes first.',
  'lint.order_conflict': 'The order the steps are written in contradicts what they need from each other; put them in the order they must happen.',
  'lint.dup_pos': 'Two steps claim the same place in the order; try again.',
  'lint.multi_producer': 'Two steps make the same thing, so it is unclear which one to rely on; let one step make it.',
  'lint.orphan_need': 'A step needs something nothing makes and nobody is asked for; say where it comes from.',
  'lint.ext_made': 'Something the draft says comes from outside is also made by a step; say which one it is.',
  'lint.no_exit_check': 'A step has no check that shows it is finished; say how you can tell it worked.',
  'lint.limit': 'The draft was too large to check in time; describe fewer steps.',
  'lint.self_need': 'A step needs something that only the same step makes, so it could never start; say where that thing comes from first.',
  'lint.fault': 'The steps do not fit together; check what each step needs and makes.',
  // checks that can fail (S6)
  'check.wildcard': 'A check would pass for any result at all; say what exactly shows the step worked.',
  'check.unsatisfiable': 'A check can never pass, whatever happens; say what shows the step worked.',
  'check.empty_proven': 'A check already passes before anything is done, so it cannot show the step worked; say what changes when it works.',
  'check.foreign_tool': 'A check looks at a tool the step and the steps before it never use; check the step by what it really does.',
  // the derived plan (S7)
  'derive.never_runs': 'The reasoner can never start this procedure in any case; check that the first steps can begin from what you have.',
  'derive.dead_step': 'A step is never needed in any case, because nothing relies on what it makes; drop it or say what needs it.',
  'derive.uncovered_span': 'Part of your text is not covered by any step and not set aside; say whether it is a step or background.',
  'derive.ungrounded_step': 'A step does not come from any part of your text; describe only steps you wrote.',
  // the second reader (S8)
  'bt.same_family': 'The second reader comes from the same model family as the writer, so it cannot check the draft independently; use another reader.',
  'bt.no_reader': 'No second reader was available to write the tests; start the local model, or ask for a single-family draft explicitly.',
  'bt.r2_invalid': 'The second reader did not answer in the agreed shape; try again.',
  'bt.ungrounded_step': 'The second reader finds no part of your text that says one of the steps; describe only steps you wrote.',
  'bt.from_diff': 'The second reader finds a step in a different part of your text than the draft does; make that step clearer in your words.',
  'bt.span_diff': 'The second reader sees two steps in the opposite order to the draft; say plainly which comes first.',
  'bt.dep_missing': 'The second reader sees a step that relies on another, and the draft misses that link; say what each step needs first.',
  // the examples (S9)
  'example.r1_invalid': 'The test writer did not answer in the agreed shape; try again.',
  'example.too_few': 'There were too few tests to trust the draft; add a sentence on what each step needs first, and try again.',
  'example.order': 'A test says one step must come before another, and the draft does not force that order; say what each step needs first.',
  'example.positive_not_chosen': 'For a request this procedure is meant for, the reasoner would not choose it; say more clearly what job it is for.',
  'example.negative_chosen': 'For a request this procedure is not meant for, the reasoner would choose it; say more clearly what job it is for.',
  'example.clash_default': 'A procedure that ships with Scarloop already serves this kind of job, and a personal one cannot share it yet; describe a different job.',
  'example.facts_unknown': 'A test request could not be read into known facts; try again.',
  // the draft itself
  'ladder.input_missing': 'A check could not run because an earlier step of the checking failed; try again.',
  'draft.attempts_cap': 'This text was already drafted three times today; reword it, or try again tomorrow.',
  'draft.typer_cap': 'The draft needed more test turns than allowed; try again with fewer, clearer steps.',
  'draft.typer_invalid': 'A test request could not be read into known facts by the model; try again.',
});

export function plainReason(rule: string, stage: string): PlainReason {
  const text = Object.prototype.hasOwnProperty.call(RULE_TEXT, rule)
    ? RULE_TEXT[rule]!
    : `The draft was refused by the check named ${rule}; reword your steps and try again.`;
  return { rule, stage, text };
}

function reasonsOf(res: VerifyResult): PlainReason[] {
  const seen = new Set<string>();
  const out: PlainReason[] = [];
  for (const r of res.refusals) {
    if (seen.has(r.rule)) continue;
    seen.add(r.rule);
    out.push(plainReason(r.rule, r.stage));
  }
  return out;
}

// ---- ports --------------------------------------------------------------------------------------------------------------

/** A model port threw: the model was not reachable. A harness fault, never scored as the model's failure. */
export class PortFailure extends Error {
  constructor(readonly provider: string, readonly reason: string) {
    super(`the model ${provider} could not be reached (${reason}); nothing was admitted`);
    this.name = 'PortFailure';
  }
}
/** The draft stops with a plain reason from inside a model turn (the typer cap, a typer reply that is not facts). */
export class DraftStop extends Error {
  constructor(readonly reason: PlainReason) { super(reason.text); this.name = 'DraftStop'; }
}

async function callPort(port: ModelPort, req: ModelRequest): Promise<string> {
  let out: unknown;
  try { out = await port.call(req); } catch (e) { throw new PortFailure(port.provider, e instanceof Error ? e.message : String(e)); }
  return typeof out === 'string' ? out : String(out ?? '');
}

/** Task v1 over a port: task-lm.ts's strict parse (through prompts.ts) reads the reply against the ladder's vocabulary. */
export function typerFromPort(port: ModelPort): TaskTyper {
  return async (request, vocab) => {
    const p = buildTyperPrompt(request, vocab);
    const text = await callPort(port, { ...p, maxTokens: TYPER_MAX_TOKENS });
    const r = parseTyperReply(text, vocab);
    if (!r.ok) throw new DraftStop(plainReason('draft.typer_invalid', 'S9'));
    return r.facts;
  };
}

/** A typer that counts its turns and stops the draft past the cap. */
export function cappedTyper(typer: TaskTyper, counter: { n: number }, cap: number = TYPER_CAP): TaskTyper {
  return async (request, vocab) => {
    if (counter.n >= cap) throw new DraftStop(plainReason('draft.typer_cap', 'S9'));
    counter.n += 1;
    return typer(request, vocab);
  };
}

// ---- the draft ----------------------------------------------------------------------------------------------------------

export async function draftProcedure(args: DraftArgs, ports: DraftPorts, env: DraftEnv): Promise<DraftResult> {
  const t0 = performance.now();
  const typerCount = { n: 0 };
  const stats: DraftStats = { fTurns: 0, r1Turns: 0, r2Turns: 0, typerTurns: 0, repairs: 0, stagesRun: [], ms: 0 };
  const end = (): DraftStats => ({ ...stats, stagesRun: [...stats.stagesRun], typerTurns: typerCount.n, ms: Math.round(performance.now() - t0) });
  const refused = (reasons: PlainReason[]): DraftResult => ({ status: 'refused', reasons, stats: end() });

  const sourceKind = args.sourceKind ?? 'person_words';
  const source = args.words;
  const sourceSha = sha256hex(source);
  const id = args.id ?? `d${sourceSha.slice(0, 10)}`;
  const maxRepairs = Math.max(0, Math.min(env.maxRepairs ?? REPAIR_CAP, REPAIR_CAP));
  const trial = env.trial ?? [];
  // the clash and cross-kind checks see the already-confirmed trial kinds next to the shipped ones
  const known: KnowledgeSet = trial.length ? { ...env.shipped, kinds: [...env.shipped.kinds, ...trial] } : env.shipped;

  // the tests R1 (or the same author's blind session) wrote, captured as they come back: the verifier does not return them
  const captured: { r1: unknown } = { r1: undefined };
  const rp = ports.reviewer;
  const reviewer: ReviewerPort | null = rp === null ? null : {
    provider: rp.provider,
    async r1(numbered: string): Promise<unknown> {
      stats.r1Turns += 1;
      const raw = jsonFromText(await callPort(rp, { ...buildR1Prompt(numbered), maxTokens: READER_MAX_TOKENS }));
      captured.r1 = raw;
      return raw;
    },
    async r2(numbered: string, shuffledSays: string[]): Promise<unknown> {
      stats.r2Turns += 1;
      return jsonFromText(await callPort(rp, { ...buildR2Prompt(numbered, shuffledSays), maxTokens: READER_MAX_TOKENS }));
    },
  };
  // the explicit single-family fallback: F's own model again, in a FRESH call that sees only the numbered source
  const singleFamily = rp === null ? {
    async r1(numbered: string): Promise<unknown> {
      stats.r1Turns += 1;
      const raw = jsonFromText(await callPort(ports.f, { ...buildSingleFamilyR1Prompt(numbered), maxTokens: READER_MAX_TOKENS }));
      captured.r1 = raw;
      return raw;
    },
  } : undefined;
  const ctx: VerifyContext = {
    catalogue: env.catalogue,
    shipped: known,
    formalizerProvider: ports.f.provider,
    reviewer,
    ...(singleFamily ? { singleFamily } : {}),
    typer: cappedTyper(typerFromPort(ports.typer), typerCount),
  };

  /** The ready result: built from what the verifier returned (card, notes) and the tests it used (captured above), plus the code. */
  const ready = (raw: unknown, res: VerifyResult): DraftResult => {
    const p = parseF(raw);
    if (!p.ok) return refused([plainReason(p.rule, 'S1')]);
    const r1 = parseR1(captured.r1);
    const base: Omit<PendingDraft, 'code'> = {
      v: 1, id, class: p.value.class, sourceKind, source, sourceSha, f: p.value,
      examples: r1.ok ? r1.value.examples : [],
      procedureHash: procedureHashOf(p.value, source, id, env.catalogue) ?? '',
      verifierHash: runtimeTablesHash(),
      formalizer: ports.f.provider,
      reviewer: rp === null ? null : rp.provider,
      singleFamily: rp === null,
      notes: [...res.notes],
      card: res.card ?? '',
    };
    const screen = renderConfirmScreen(base);
    return { status: 'ready', pending: { ...base, code: screen.code }, screen, stats: end() };
  };

  try {
    // S0 first, on the words alone, before any model and before an attempt is counted
    const s0 = await verifyCandidate({ id, sourceKind, source, f: null }, { ...ctx, only: 'S0' });
    stats.stagesRun = [...s0.stagesRun];
    if (s0.refusals.length) return refused(reasonsOf(s0));

    if (env.attempts && env.attempts.count(sourceSha) >= ATTEMPTS_CAP) return refused([plainReason('draft.attempts_cap', 'draft')]);
    env.attempts?.record(sourceSha);

    const spans = splitSpans(source);
    let repair: { previous: string; refusal: string } | null = null;
    for (;;) {
      const prompt = buildFPrompt({ spans, catalogue: env.catalogue, shipped: env.shipped, trial, hint: args.hint ?? null, repair });
      stats.fTurns += 1;
      const text = await callPort(ports.f, { ...prompt, maxTokens: F_MAX_TOKENS });
      const raw = jsonFromText(text);
      captured.r1 = undefined;
      const res = await verifyCandidate({ id, sourceKind, source, f: raw }, ctx);
      stats.stagesRun = [...res.stagesRun];
      if (res.admitted) return ready(raw, res);
      const first = res.first;
      if (!first) return refused([plainReason('ladder.input_missing', 'draft')]);
      const structural = REPAIRABLE_STAGES.includes(first.stage);
      if (!structural || stats.repairs >= maxRepairs || stats.fTurns >= F_TURNS_CAP) return refused(reasonsOf(res));
      stats.repairs += 1;
      const atStage = res.refusals.filter((r) => r.stage === first.stage);
      const refusal = atStage.map((r) => `${r.rule}: ${r.detail}`).join('\n');
      repair = { previous: text, refusal };
    }
  } catch (e) {
    if (e instanceof PortFailure) return { status: 'unavailable', why: e.message, stats: end() };
    if (e instanceof DraftStop) return refused([e.reason]);
    throw e;
  }
}

/** Every rule id the ladder can refuse with has a plain sentence (the spec lists them; a new rule cannot ship without words). */
export const LADDER_RULE_IDS: readonly string[] = Object.freeze(Object.keys(STAGE_OF_RULE));
