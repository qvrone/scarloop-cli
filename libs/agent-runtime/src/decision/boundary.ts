/**
 * The ask/act boundary. Deterministic rules first (`rules.ts`); a second model only for the calls those rules cannot
 * decide (`AA-REST`); and any failure on the way --- a declaration that throws, no second model, a timeout, an answer
 * that is not exactly `ask` or `act`, a record missing a part --- decides `ask`. `decide` never throws and never
 * returns `act` by default.
 */
import type { LLMProvider } from '../providers/types.js';
import type { ToolDefinition } from '../types.js';
import {
  assertDecisionRecord,
  baseEvidence,
  deriveBlastRadius,
  intendedOutcomeFor,
  type AskAct,
  type BlastRadius,
  type DecisionEvidence,
  type DecisionRecord,
} from './record.js';
import { classifyAskAct } from './rules.js';
import { provenanceEvidence, taintAsks, TAINT_RULE_ID, type TaintFacts } from './taint.js';

export const DEFAULT_SECOND_MODEL_TIMEOUT_MS = 4000;
export const MIN_SECOND_MODEL_TIMEOUT_MS = 100;
export const MAX_SECOND_MODEL_TIMEOUT_MS = 15_000;
const WHY_MAX = 200;

export interface SecondModelCheck {
  /** Names the model in eval records. */
  readonly name: string;
  judge(input: { record: DecisionRecord; description: string; signal: AbortSignal }): Promise<{ verdict: AskAct; why: string }>;
}

/** What a tool's declaration may say about a call, overriding what its arguments suggest. */
export interface ToolDecisionDeclaration {
  outcome?(args: Record<string, unknown>): string;
  blastRadius?(args: Record<string, unknown>): Partial<Omit<BlastRadius, 'source'>>;
}

export interface AskActInput {
  definition: Pick<ToolDefinition, 'name' | 'description' | 'riskClass' | 'reversibility' | 'argsScoping' | 'decidesOn'> & { vendor?: string };
  /** Exposed (secret-scrubbed) arguments. */
  args: Record<string, unknown>;
  /** The owner's own setting for this tool, after the reversibility clamp. */
  ownerLevel?: 2 | 3;
  /** The run's taint facts for this call, supplied by the gateway from the run's own state, never by the model. */
  taint?: TaintFacts;
}

export interface AskActDecision {
  verdict: AskAct;
  record: DecisionRecord;
}

/** What the gateway needs; the class below is the one implementation. */
export interface AskActBoundaryLike {
  decide(input: AskActInput): Promise<AskActDecision>;
}

export interface AskActBoundaryOptions {
  secondModel?: SecondModelCheck;
  declarations?: Readonly<Record<string, ToolDecisionDeclaration>>;
  secondModelTimeoutMs?: number;
}

export class AskActBoundary implements AskActBoundaryLike {
  private readonly timeoutMs: number;

  constructor(private readonly options: AskActBoundaryOptions = {}) {
    const t = options.secondModelTimeoutMs ?? DEFAULT_SECOND_MODEL_TIMEOUT_MS;
    if (!Number.isInteger(t) || t < MIN_SECOND_MODEL_TIMEOUT_MS || t > MAX_SECOND_MODEL_TIMEOUT_MS) {
      throw new Error(`secondModelTimeoutMs must be an integer between ${MIN_SECOND_MODEL_TIMEOUT_MS} and ${MAX_SECOND_MODEL_TIMEOUT_MS}`);
    }
    this.timeoutMs = t;
  }

  get secondModelName(): string | undefined {
    return this.options.secondModel?.name;
  }

  async decide(input: AskActInput): Promise<AskActDecision> {
    const { definition, args } = input;
    const evidence = baseEvidence(definition, args);
    if (input.ownerLevel !== undefined) evidence.push({ kind: 'owner_setting', ref: `level ${input.ownerLevel}` });
    // Provenance TAGS (tool ids and trust classes, never content) for a tainted run's outward call.
    const taint = input.taint;
    if (taint && taint.mode !== 'off' && taint.runTainted && taint.egress !== 'none') {
      for (const line of provenanceEvidence(taint)) evidence.push({ kind: 'provenance', ref: line });
      if (taint.mode === 'shadow' && taintAsks(taint)) evidence.push({ kind: 'provenance', ref: `${TAINT_RULE_ID} (shadow): would ask` });
    }

    let draft: Omit<DecisionRecord, 'verdict' | 'decidedBy' | 'gateRule'>;
    try {
      const declaration = Object.prototype.hasOwnProperty.call(this.options.declarations ?? {}, definition.name)
        ? this.options.declarations![definition.name]
        : undefined;
      const derived = deriveBlastRadius(definition, args);
      const declared = declaration?.blastRadius?.(args);
      const blastRadius: BlastRadius = declared
        ? { ...derived, ...declared, source: 'declared' }
        : derived;
      // What the reach rests on: a declaration, or the arguments (even none).
      if (declared) evidence.push({ kind: 'declared_fact', ref: `blast radius declared for ${definition.name}` });
      else if (Object.keys(args).length === 0) evidence.push({ kind: 'argument', ref: '(no arguments)' });
      const outcome = declaration?.outcome?.(args);
      draft = {
        version: 1,
        toolName: definition.name,
        intendedOutcome: typeof outcome === 'string' && outcome.trim() ? outcome.trim().slice(0, 300) : intendedOutcomeFor(definition, args),
        riskClass: definition.riskClass,
        reversibility: definition.reversibility,
        blastRadius,
        evidence,
      };
    } catch {
      return failClosed(this.fallbackDraft(input, evidence), 'declaration_threw');
    }

    const ruled = classifyAskAct({
      riskClass: draft.riskClass,
      reversibility: draft.reversibility,
      blastRadius: draft.blastRadius,
      ...(input.ownerLevel !== undefined ? { ownerLevel: input.ownerLevel } : {}),
      ...(taint ? { taint } : {}),
    });
    if (ruled.verdict !== 'undetermined') {
      return finish({ ...draft, gateRule: { askAct: ruled.rule, tables: [] }, verdict: ruled.verdict, decidedBy: 'rule' }, draft);
    }

    const model = this.options.secondModel;
    if (!model) return failClosed(draft, 'no_second_model');
    const pending: DecisionRecord = { ...draft, gateRule: { askAct: 'AA-REST', tables: [] }, verdict: 'ask', decidedBy: 'second_model' };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        model.judge({ record: pending, description: definition.description ?? '', signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new SecondModelTimeout()); }, this.timeoutMs);
        }),
      ]);
      if (!answer || (answer.verdict !== 'ask' && answer.verdict !== 'act')) return failClosed(draft, 'unparseable');
      const why = typeof answer.why === 'string' ? answer.why.slice(0, WHY_MAX) : '';
      return finish({
        ...pending,
        verdict: answer.verdict,
        evidence: [...draft.evidence, { kind: 'second_model', ref: `${model.name}: ${why}` }],
      }, draft);
    } catch (error) {
      return failClosed(draft, error instanceof SecondModelTimeout ? 'timeout' : error instanceof SecondModelUnparseable ? 'unparseable' : 'second_model_threw');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private fallbackDraft(input: AskActInput, evidence: DecisionEvidence[]): Omit<DecisionRecord, 'verdict' | 'decidedBy' | 'gateRule'> {
    return {
      version: 1,
      toolName: input.definition.name,
      intendedOutcome: intendedOutcomeFor(input.definition, input.args),
      riskClass: input.definition.riskClass,
      reversibility: input.definition.reversibility,
      blastRadius: { records: null, externalRecipients: null, amountMinor: null, external: true, source: 'derived' },
      evidence,
    };
  }
}

class SecondModelTimeout extends Error {}
export class SecondModelUnparseable extends Error {}

function finish(record: DecisionRecord, draft: Omit<DecisionRecord, 'verdict' | 'decidedBy' | 'gateRule'>): AskActDecision {
  try {
    assertDecisionRecord(record);
  } catch {
    return failClosed(draft, 'invalid_record');
  }
  return { verdict: record.verdict, record };
}

/** The one way out on any failure: ask. */
export function failClosed(draft: Omit<DecisionRecord, 'verdict' | 'decidedBy' | 'gateRule'>, why: string): AskActDecision {
  const record: DecisionRecord = {
    ...draft,
    intendedOutcome: draft.intendedOutcome && draft.intendedOutcome.trim() ? draft.intendedOutcome : `${draft.toolName}: no outcome stated`,
    evidence: [...draft.evidence, { kind: 'failure', ref: why }],
    gateRule: { askAct: 'AA-FAIL-CLOSED', tables: [] },
    verdict: 'ask',
    decidedBy: 'fail_closed',
  };
  return { verdict: 'ask', record };
}

/** The record the gateway stores when the boundary itself threw: a bug must still ask. */
export function boundaryThrewDecision(input: AskActInput): AskActDecision {
  return failClosed({
    version: 1,
    toolName: input.definition.name,
    intendedOutcome: `${input.definition.name}: ${Object.keys(input.args).sort().join(', ') || 'no arguments'}`.slice(0, 300),
    riskClass: input.definition.riskClass,
    reversibility: input.definition.reversibility,
    blastRadius: { records: null, externalRecipients: null, amountMinor: null, external: true, source: 'derived' },
    evidence: [],
  }, 'boundary_threw');
}

const SYSTEM_PROMPT = [
  'You decide whether an AI agent must ask a person before taking one action in a business.',
  'Answer "ask" when the action could surprise the business owner, reach people outside the business, cost money, be hard to undo, or when you are not sure.',
  'Answer "act" only for a small, routine action the owner would expect the agent to just do.',
  'Reply with ONE JSON object and nothing else: {"verdict":"ask"|"act","why":"<one short sentence>"}',
].join(' ');

/** Parses the second model's reply strictly: exactly one JSON object with verdict ask|act. */
export function parseSecondModelReply(content: string | null | undefined): { verdict: AskAct; why: string } {
  const text = (content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SecondModelUnparseable('not JSON');
  }
  const p = parsed as { verdict?: unknown; why?: unknown } | null;
  if (!p || typeof p !== 'object' || (p.verdict !== 'ask' && p.verdict !== 'act')) throw new SecondModelUnparseable('no verdict');
  return { verdict: p.verdict, why: typeof p.why === 'string' ? p.why : '' };
}

/**
 * The second model over any `LLMProvider`. `load` is called on first use, so a
 * runtime with no key builds fine and the first undecided call fails closed.
 */
export function llmSecondModelCheck(name: string, load: () => Promise<LLMProvider> | LLMProvider): SecondModelCheck {
  let provider: Promise<LLMProvider> | undefined;
  return {
    name,
    async judge({ record, description, signal }) {
      provider ??= Promise.resolve().then(load);
      const llm = await provider.catch((error) => {
        provider = undefined;
        throw error;
      });
      const facts = {
        tool: record.toolName,
        description: description.slice(0, 500),
        intendedOutcome: record.intendedOutcome,
        riskClass: record.riskClass,
        reversibility: record.reversibility,
        blastRadius: record.blastRadius,
        // Tags only (tool ids and trust classes): a snippet of the content read is itself an injection surface.
        provenance: record.evidence.filter((e) => e.kind === 'provenance').map((e) => e.ref),
      };
      const response = await llm.chat({
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(facts) },
        ],
        temperature: 0,
        maxTokens: 200,
        toolChoice: 'none',
        signal,
      });
      return parseSecondModelReply(response.content);
    },
  };
}
