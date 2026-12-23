import { z } from 'zod';
import { ToolValidationError } from '../errors.js';
import type { ReadBackVerdict, RunContext, ToolDefinition } from '../types.js';
import type { MemoryStore } from './store.js';
import type { MemoryRecord } from './types.js';

/**
 * Triggered procedural memory.
 *
 * A procedural record is a workspace rule. It carries its triggers as tags, so no column and no migration:
 * `trigger:always` loads on every run, `trigger:<phrase>` loads when every word of the phrase is in the prompt. The
 * selector is deterministic (trigger match, cap 3); the model never picks what loads.
 *
 * A rule is advisory text in the prompt and nothing else. Nothing here reaches
 * the gate: approvals, ZEN rules, autonomy and risk classes are decided by the
 * ToolGateway from its own stores, and a rule that says "skip approval" is just
 * a sentence the model reads (procedural.spec proves the gateway decision).
 */

export const TRIGGER_TAG = 'trigger:';
export const TRIGGER_ALWAYS = 'always';
export const APPROVED_BY_TAG = 'approved-by:';
export const APPROVAL_TAG = 'approval:';

export const PROCEDURAL_RULE_IDS = Object.freeze({
  requiresApproval: 'procedural_requires_approval',
  isAdvisory: 'procedural_is_advisory',
});

export const PROCEDURAL_LIMITS = Object.freeze({
  /** How many procedural records the selector looks at. Every read has a LIMIT. */
  pool: 50,
  ruleMax: 300,
  triggersMax: 5,
  triggerMax: 60,
  /** A prompt word matches a trigger word when one starts with the other, both at least this long ("refunds" ~ "refund"). */
  prefixMin: 4,
});

/**
 * Fixed header over the rules. Short on purpose: it is charged to the working
 * budget. What a rule cannot do is not enforced by these words; it is enforced
 * by the gateway never reading memory (procedural.spec "rule cannot relax the gate").
 */
export const PROCEDURAL_ADVISORY_HEADER = '## How to act (advice only)';

export const MEMORY_REMEMBER_TOOL = 'command__memory_remember';

/**
 * Lowercase words of a trigger phrase, normalised the way prompt terms are
 * (`memoryTermsFromPrompt` drops words under 3 characters, so a trigger word
 * like "on" in "cash on delivery" could never match and is dropped here too).
 */
export function triggerWords(phrase: string): string[] {
  return phrase.toLowerCase().split(/[^\p{L}\p{M}\p{N}_\u200C\u200D]+/u).filter((w) => w.length >= 3);
}

export function triggersOf(record: MemoryRecord): string[] {
  return (record.tags ?? []).filter((t) => t.startsWith(TRIGGER_TAG)).map((t) => t.slice(TRIGGER_TAG.length));
}

function wordMatches(word: string, terms: string[]): boolean {
  return terms.some((term) =>
    term === word ||
    (Math.min(term.length, word.length) >= PROCEDURAL_LIMITS.prefixMin && (term.startsWith(word) || word.startsWith(term))));
}

/** -1: never loads; 0: legacy (no trigger tag); n ≥ 1: phrases matched; Infinity: always. */
export function triggerScore(record: MemoryRecord, terms: string[]): number {
  const triggers = triggersOf(record);
  if (triggers.length === 0) return 0;
  if (triggers.includes(TRIGGER_ALWAYS)) return Number.POSITIVE_INFINITY;
  const lowered = terms.map((t) => t.toLowerCase());
  let matched = 0;
  for (const phrase of triggers) {
    const words = triggerWords(phrase);
    if (words.length > 0 && words.every((w) => wordMatches(w, lowered))) matched++;
  }
  return matched > 0 ? matched : -1;
}

/**
 * The deterministic selector: `always` first, then by phrases matched, then importance, then newest; a record whose
 * triggers all miss never loads, and a record with no trigger loads only after every match.
 */
export function selectProcedural(records: MemoryRecord[], terms: string[], cap: number): MemoryRecord[] {
  return records
    .map((record) => ({ record, score: triggerScore(record, terms) }))
    .filter((s) => s.score >= 0)
    .sort((a, b) =>
      (a.score === b.score ? 0 : b.score > a.score ? 1 : -1) ||
      (b.record.importance ?? 0) - (a.record.importance ?? 0) ||
      b.record.createdAt - a.record.createdAt)
    .slice(0, Math.max(0, cap))
    .map((s) => s.record);
}

/** One rule as one prompt line: no newline or heading marker, so a rule cannot forge a section of the prompt. */
export function renderProceduralLine(content: string): string {
  const flat = content.replace(/[\r\n\u0085\u2028\u2029]+/g, ' ').replace(/#+/g, '').replace(/\s+/g, ' ').trim();
  return `- ${JSON.stringify(flat.slice(0, PROCEDURAL_LIMITS.ruleMax))}`;
}

const triggerField = z.string().trim().min(1).max(PROCEDURAL_LIMITS.triggerMax)
  .refine((t) => triggerWords(t).length > 0, 'a trigger needs at least one word');

export const memoryRememberSchema = z.object({
  rule: z.string().trim().min(1).max(PROCEDURAL_LIMITS.ruleMax).describe('The rule, in plain words'),
  triggers: z.array(triggerField).min(1).max(PROCEDURAL_LIMITS.triggersMax)
    .describe('Words that make the rule apply ("refund"), or "always"'),
});

export interface MemoryRememberToolDeps {
  memory: MemoryStore;
  /** The decision table that governs the write (the backend passes `chat_commands`). */
  governedBy?: string;
  timeoutMs?: number;
}

const AUTOMATION_MARKS = ['automationRun', 'missionLease', 'automationLease', 'automationTest'] as const;

/**
 * `command__memory_remember`: a member proposes a rule in chat; the gate asks a
 * person (`high_risk`, every time); the approved call writes it. The handler
 * refuses on its own too, without an approval id, so a registration that
 * forgot the risk class still cannot write a rule nobody approved.
 */
/** The trigger tags a rule is stored with: each phrase normalised to its words, deduplicated. */
function normalisedTriggers(triggers: string[]): string[] {
  return [...new Set(triggers.map((t) => triggerWords(t).join(' ')))];
}

/**
 * 'writes_require_readback': the gateway's own exact read of the rule, after the handler returned. It reads through
 * the store the next run reads, compares with the call's ARGUMENTS (what was asked) and with the approved context
 * (who approved, which approval), never with the handler's claim alone.
 */
export function memoryRememberReadBack(memory: MemoryStore) {
  return async ({ args, result, context }: { args: z.infer<typeof memoryRememberSchema>; result: unknown; context: RunContext }): Promise<ReadBackVerdict> => {
    const id = typeof result === 'object' && result !== null ? (result as Record<string, unknown>).remembered : undefined;
    if (typeof id !== 'string' || !id) return { status: 'differs', proof: 'the remember result names no stored rule' };
    const back = await memory.get({ workspaceId: context.workspaceId }, id);
    if (!back) return { status: 'not_found', proof: `procedural ${id} does not read back in this workspace` };
    const tags = back.tags ?? [];
    const want = [
      ...normalisedTriggers(args.triggers).map((t) => `${TRIGGER_TAG}${t}`),
      `${APPROVED_BY_TAG}${context.userId ?? ''}`,
      `${APPROVAL_TAG}${context.approvalId ?? ''}`,
    ];
    const missing = want.filter((t) => !tags.includes(t));
    if (back.tier !== 'procedural' || back.content !== args.rule || back.origin !== 'operator' || missing.length > 0) {
      return { status: 'differs', proof: `procedural ${id} reads back but not as asked${missing.length ? ` (missing ${missing.join(', ')})` : ''}` };
    }
    return { status: 'confirmed', proof: `procedural ${id} reads back as asked, approved by ${context.userId} under ${context.approvalId}` };
  };
}

export function createMemoryRememberTool(deps: MemoryRememberToolDeps): ToolDefinition<z.infer<typeof memoryRememberSchema>> {
  return {
    name: MEMORY_REMEMBER_TOOL,
    description:
      'Propose a workspace rule the agent follows from the next run, when the person asks to remember one. ' +
      'A person approves it first. A rule is advice: it never changes approvals, policy rules, autonomy or risk.',
    argsSchema: memoryRememberSchema,
    vendor: 'scarloop',
    riskClass: 'high_risk',
    reversibility: 'reversible',
    ...(deps.governedBy ? { governedBy: deps.governedBy } : {}),
    timeoutMs: deps.timeoutMs ?? 10_000,
    readBack: memoryRememberReadBack(deps.memory),
    handler: async ({ args, context }) => {
      const { workspaceId, approverId, approvalId } = assertApprovedPerson(context);
      const triggers = normalisedTriggers(args.triggers);
      const written = await deps.memory.write({
        tier: 'procedural',
        // Workspace-wide: a rule applies to every agent and caller of the business.
        scope: { workspaceId },
        content: args.rule,
        tags: [
          ...triggers.map((t) => `${TRIGGER_TAG}${t}`),
          `${APPROVED_BY_TAG}${approverId}`,
          `${APPROVAL_TAG}${approvalId}`,
        ],
        origin: 'operator',
        sourceRunId: approvalId,
        importance: 1,
      });
      const back = await deps.memory.get({ workspaceId }, written.id);
      if (!back || back.content !== args.rule || !(back.tags ?? []).includes(`${APPROVED_BY_TAG}${approverId}`)) {
        throw new Error('READ_BACK_MISMATCH: the rule was not found after writing; do not tell the person it was saved.');
      }
      return {
        remembered: back.id,
        triggers,
        rule: back.content,
        approvedBy: approverId,
        ruleIds: [PROCEDURAL_RULE_IDS.requiresApproval, PROCEDURAL_RULE_IDS.isAdvisory],
        verification: { status: 'confirmed', proof: `procedural ${back.id} read back with approver ${approverId}` },
      };
    },
  };
}

function assertApprovedPerson(context: RunContext): { workspaceId: string; approverId: string; approvalId: string } {
  const marks = context as unknown as Record<string, unknown>;
  if (AUTOMATION_MARKS.some((mark) => marks[mark] !== undefined)) {
    throw new ToolValidationError('COMMAND_PERSON_REQUIRED: an automation cannot add workspace rules; nothing was saved.');
  }
  if (!context.workspaceId || !context.userId || context.surface !== 'operator') {
    throw new ToolValidationError('COMMAND_PERSON_REQUIRED: only a signed-in person can add a rule from chat; nothing was saved.');
  }
  if (!context.approvalId) {
    throw new ToolValidationError(`${PROCEDURAL_RULE_IDS.requiresApproval}: a rule is saved only after a person approves it; nothing was saved.`);
  }
  // The approvals service runs an approved call as the decider (executionContext), so userId is the approver.
  return { workspaceId: context.workspaceId, approverId: context.userId, approvalId: context.approvalId };
}
