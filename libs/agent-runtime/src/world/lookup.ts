import { z } from 'zod';
import type { SqlPool } from '../memory/sql.js';
import type { ToolDefinition } from '../types.js';
import { readFact } from './read.js';
import type { PredicateRegistry } from './registry.js';
import type { FactRead } from './types.js';

/**
 * GAP 4 WS-9a: how the model sees world facts.
 *
 *   - the `[world]` block: the facts a run's caller names, read at the start
 *     of the run under the run's own workspace, each with its value, how sure
 *     it is and how old; capped at WORLD_BLOCK_MAX_CHARS;
 *   - `world_lookup`: one read tool to look a fact up mid-run.
 *
 * Both read under the run's workspace (RLS), never a workspace from the model
 * or the caller. A predicate flagged `pii` is never read here, shown in the
 * block, or offered by the tool. Neither path refreshes (a refresh writes a
 * row; looking is not deciding), and neither decides anything: the gate
 * re-reads at decision time (WS-3a).
 */

export const WORLD_BLOCK_MAX_CHARS = 1_500;

const WORLD_FRAMING = [
  'Facts as Scarloop last recorded them, from the systems that own them, with how sure each is and how old.',
  'verified = read back from the source; reported = a notification said so, not yet confirmed;',
  'disputed = the source disagreed; unknown = no usable record. Say which when you answer,',
  'and never present a reported, disputed or unknown fact as confirmed.',
].join('\n');

const MEANING: Readonly<Record<string, string>> = {
  verified: 'read back from the system that owns it',
  reported: 'a notification said so; not yet confirmed by the source',
  inferred: 'derived, not observed; it cannot be relied on',
  disputed: 'the source disagreed with what was reported',
  unknown: 'no usable record',
};

/** Whole seconds, minutes or hours: what a person would say. */
export function describeAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'age unknown';
  const s = Math.round(ageMs / 1000);
  if (s < 90) return `${s} s ago`;
  const min = Math.round(s / 60);
  if (min < 90) return `${min} min ago`;
  return `${Math.round(min / 60)} h ago`;
}

/**
 * The predicates a run's tools decide on (`decidesOn`, WS-3a). These are the run's deciding facts: the only facts the
 * `[world]` block carries. `tools` is what the run may call, so an allowed-tools list bounds it.
 */
export function decidingPredicates(tools: readonly { decidesOn?: readonly { predicate: string }[] }[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const tool of tools) for (const decl of tool.decidesOn ?? []) out.add(decl.predicate);
  return out;
}

/** One line of the block. */
export function describeFact(read: FactRead): string {
  const subject = `${read.predicate} of ${read.entity.kind} ${read.entity.id}`;
  if (read.verification === 'unknown') return `- ${subject}: unknown (${read.reason === 'absent' ? 'no record' : read.reason.replace('_', ' ')})`;
  return `- ${subject}: ${String(read.value)} (${read.verification}, ${describeAge(read.ageMs)})`;
}

/**
 * The `[world]` system message, or null with nothing to show. Never longer
 * than `maxChars`: lines that do not fit are left out and counted.
 */
export function worldMessage(reads: readonly FactRead[], maxChars = WORLD_BLOCK_MAX_CHARS): string | null {
  if (reads.length === 0) return null;
  const head = `[world]\n${WORLD_FRAMING}\n---\n`;
  const tail = '\n[/world]';
  const lines: string[] = [];
  let omitted = 0;
  for (const read of reads) {
    const line = describeFact(read);
    const note = `\n(${reads.length - lines.length} more not shown)`;
    const next = [...lines, line].join('\n');
    // Room is kept for the "not shown" note, so the cap holds whatever follows.
    if (head.length + next.length + note.length + tail.length > maxChars) {
      omitted = reads.length - lines.length;
      break;
    }
    lines.push(line);
  }
  // Facts were read but none fits: say so, rather than send no block at all.
  if (lines.length === 0) return `${head}(${reads.length} more not shown)${tail}`;
  const body = omitted > 0 ? `${lines.join('\n')}\n(${omitted} more not shown)` : lines.join('\n');
  return `${head}${body}${tail}`;
}

/** What a run's caller asks to have in front of the model. */
export interface AgentWorldContext {
  db: SqlPool;
  registry: PredicateRegistry;
  facts: readonly { predicate: string; entityId: string }[];
}

/** Longest entity id the block or `world_lookup` will read (WS-9). */
export const WORLD_ENTITY_ID_MAX = 200;

/**
 * The structured ids a run's trigger already carries (WS-9): keyed by the
 * `entityArg` a tool declares in `decidesOn`, e.g. `{ paymentId: 'pay_1' }`.
 * Structured on purpose: ids are never parsed out of free text.
 */
export interface WorldTrigger {
  entities: Readonly<Record<string, string>>;
}

/**
 * The facts a trigger names, mapped to predicates by the tools' `decidesOn`
 * declarations. A value is used only when it is a non-empty string of at most
 * WORLD_ENTITY_ID_MAX characters; anything else is ignored. Duplicates (same
 * predicate and id) appear once. Pure: no read happens here.
 */
export function triggerFacts(
  tools: readonly { decidesOn?: readonly { predicate: string; entityArg: string }[] }[],
  trigger: WorldTrigger,
): { predicate: string; entityId: string }[] {
  const out: { predicate: string; entityId: string }[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    for (const decl of tool.decidesOn ?? []) {
      const value = trigger.entities[decl.entityArg];
      if (typeof value !== 'string') continue;
      const entityId = value.trim();
      if (entityId.length === 0 || entityId.length > WORLD_ENTITY_ID_MAX) continue;
      const key = `${decl.predicate}\u0000${entityId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ predicate: decl.predicate, entityId });
    }
  }
  return out;
}

/**
 * Read the named facts under `workspaceId` (the run's) and build the block. Only the run's deciding facts
 * (`deciding`, see `decidingPredicates`) are read: a fact no tool the run may call decides on is not in the block.
 * PII predicates are skipped before any read; a fact that fails to read shows as unknown rather than failing the run.
 */
export async function worldBlockFor(world: AgentWorldContext, workspaceId: string, deciding: ReadonlySet<string>): Promise<string | null> {
  const reads: FactRead[] = [];
  for (const want of world.facts) {
    if (!deciding.has(want.predicate)) continue;
    if (!world.registry.has(want.predicate)) continue;
    const def = world.registry.get(want.predicate);
    if (def.pii) continue;
    const entity = { kind: def.entityKind, id: want.entityId };
    try {
      reads.push(await readFact(world.db, world.registry, { workspaceId, predicate: want.predicate, entity }));
    } catch {
      reads.push({ entity, predicate: want.predicate, verification: 'unknown', reason: 'read_failed' });
    }
  }
  return worldMessage(reads);
}

export const WORLD_LOOKUP_TOOL = 'world_lookup';

/**
 * `world_lookup`: one read tool for every registered, non-PII predicate. The
 * workspace is the call's run context, never an argument.
 */
export function createWorldLookupTool(deps: { db: SqlPool; registry: PredicateRegistry }): ToolDefinition<{ predicate: string; entityId: string }> {
  const offered = deps.registry.list().filter((def) => !def.pii);
  const names = offered.map((def) => def.predicate);
  if (names.length === 0) throw new Error('world_lookup needs at least one non-PII predicate');
  const kinds = offered.map((def) => `${def.predicate} (${def.entityKind} id)`).join(', ');
  return {
    name: WORLD_LOOKUP_TOOL,
    description:
      `Look up a live business fact and how sure it is. Facts: ${kinds}. ` +
      'The answer says whether the fact was verified from its source, only reported, disputed or unknown, and how old it is. ' +
      'Tell the person which; never call a reported fact confirmed.',
    argsSchema: z.object({
      predicate: z.enum(names as [string, ...string[]]),
      entityId: z.string().min(1).max(200),
    }),
    vendor: 'internal',
    riskClass: 'read',
    // A fact's value is what its source system recorded (a payment, a booking, a ticket state), not reviewed as free
    // of outside text; declared so the census sees it chosen, with the same class `toolTrustOf` gives by default.
    trust: 'third_party',
    reversibility: 'reversible',
    timeoutMs: 5_000,
    async handler({ args, context }) {
      const def = deps.registry.get(args.predicate);
      if (def.pii) throw new Error(`${args.predicate} is not available to look up`);
      const entity = { kind: def.entityKind, id: args.entityId };
      const read = await readFact(deps.db, deps.registry, { workspaceId: context.workspaceId, predicate: args.predicate, entity });
      if (read.verification === 'unknown') {
        return { predicate: read.predicate, entity, verification: 'unknown', reason: read.reason, meaning: MEANING.unknown };
      }
      return {
        predicate: read.predicate,
        entity,
        value: read.value,
        verification: read.verification,
        meaning: MEANING[read.verification],
        ageSeconds: Math.round(read.ageMs / 1000),
        age: describeAge(read.ageMs),
        observedAt: read.observedAt,
      };
    },
  };
}
