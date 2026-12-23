import { createHash } from 'node:crypto';
import type { RunContext } from '../types.js';
import { freezeContent, serverArgsOf, type ConnectorToolContract } from './contract.js';
import { DRY_RUN_ARG, DRY_RUN_PLAN, argsHash, canonicalJson, isGatedTool, isNoTargetRead, type DryRunRecord, type DryRunStore, type TargetReadDryRunSpec } from './dry-run.js';
import { normalised, valuesAtPath } from './arg-provenance.js';
import { OVERWRITE_TOOLS, type WriteEffect } from './commit-effects.js';
import { isUnattended, onceKeyOf, type OnceKeyFact } from './once.js';

/**
 * What one contracted write looks like at the decision point.
 *
 * - `freezeDigest`: the digest D of the call's canonical content (one function for decision, landing and read-back).
 * - `commitView`: the view of one call from its VALIDATED, UNREDACTED arguments: server arguments, their hash, the
 *   plan id, the effect, the target ids, and whether `frozen` holds (with D) or why not.
 * - `targetReadFrom` / `peekTargetRead`: `target_read` from a plan PEEK (never a consume), and never from a plan that
 *   read nothing (`noTargetRead`).
 *
 * Builders and readers only: nothing here decides an action. The gateway calls the hook only when a commit-view sink is
 * wired, which nothing does before S3 (the insertion of the rule and its shadow lines).
 */

/** The version tag inside every digest: a change of the canonical form is a new tag, never a silent change of D. */
export const FREEZE_DIGEST_VERSION = 'scarloop-freeze@1';

const HEX64 = /^[0-9a-f]{64}$/;

export type FreezeDigest = { ok: true; digest: string } | { ok: false; reason: string };

/** True when the tool's dry run declares that its read returns the content the write lands. */
export function referencesContent(tool: ConnectorToolContract): boolean {
  const spec = tool.dryRun;
  return spec !== undefined && !isNoTargetRead(spec) && typeof (spec as TargetReadDryRunSpec).referencesContent === 'string';
}

/**
 * §3.6 item 2: D = sha-256 of the canonical content (`freezeContent`), plus, when the dry run references content, the
 * plan's stored state hash (the referenced content and its revision; never a new read). No digest without a `freeze`,
 * for a value the kernel could not compare, or for referenced content with no plan state.
 */
export function freezeDigest(input: { tool: ConnectorToolContract; serverArgs: Record<string, unknown>; referencedStateHash?: string | null }): FreezeDigest {
  const made = freezeContent(input.tool, input.serverArgs);
  // `in`, not `.ok`: apps/backend-api compiles this file under strict:false, where `!made.ok` does not narrow.
  if ('reason' in made) return { ok: false, reason: made.reason };
  let referenced: string | undefined;
  if (referencesContent(input.tool)) {
    const hash = input.referencedStateHash;
    if (typeof hash !== 'string' || !HEX64.test(hash)) return { ok: false, reason: 'the referenced content was not read by a plan that holds' };
    referenced = hash;
  }
  const canonical = canonicalJson({ v: FREEZE_DIGEST_VERSION, content: made.content, ...(referenced !== undefined ? { referenced } : {}) });
  return { ok: true, digest: createHash('sha256').update(canonical, 'utf8').digest('hex') };
}

export type FrozenFact = { holds: true; digest: string } | { holds: false; reason: string };
export type TargetReadFact = { holds: true; planId: string } | { holds: false; reason: string };

export interface CommitView {
  connectorId: string;
  toolName: string;
  /** The contract's effect; null for a tool does not decide (no effect, money). */
  effect: WriteEffect | null;
  /** What the app will be sent (kernel-only arguments removed). Holds values: never written to a log by this module. */
  serverArgs: Record<string, unknown>;
  argsHash: string;
  /** `plan` for a plan call, `execute` for a call carrying a plan id, `none` without `dry_run`. */
  phase: 'plan' | 'execute' | 'none';
  planId: string | null;
  /** The ids the call names (`ref` argument roles), as `path=value`, sorted. */
  targets: string[];
  frozen: FrozenFact;
}

/** A sensitive path covers a frozen field when they are the same path or one lies inside the other. */
function overlaps(a: string, b: string): boolean {
  const strip = (p: string) => p.replace(/\[\]/g, '').replace(/\.\*$/, '');
  const x = strip(a);
  const y = strip(b);
  return x === y || x.startsWith(`${y}.`) || y.startsWith(`${x}.`);
}

/**
 * §3.3 item 1: the view of one call, from the validated, unredacted arguments the handler will get (R2-m4). Pure: no
 * read; for referenced content it uses only the given plan's stored state hash, and only when that plan matches this
 * call's arguments.
 */
export function commitView(input: {
  connectorId: string;
  toolName: string;
  tool: ConnectorToolContract;
  args: Record<string, unknown>;
  /** The tool's declared sensitive argument paths: a frozen field among them gives no digest (a digest of a secret is not stored). */
  sensitivePaths?: readonly string[];
  /** A plan that peeked as holding for this call (`peekTargetRead`), or null. */
  plan?: DryRunRecord | null;
}): CommitView {
  const { connectorId, toolName, tool, args } = input;
  const serverArgs = serverArgsOf(tool, args);
  const hash = argsHash(serverArgs);
  const dry = args[DRY_RUN_ARG];
  const phase: CommitView['phase'] = dry === undefined ? 'none' : dry === DRY_RUN_PLAN ? 'plan' : 'execute';
  const planId = phase === 'execute' && typeof dry === 'string' && dry.trim() !== '' ? dry : null;
  const targets = Object.entries(tool.argRoles ?? {})
    .filter(([, role]) => role === 'ref')
    .flatMap(([path]) => valuesAtPath(serverArgs, path).map((v) => `${path}=${normalised(v) ?? '?'}`))
    .sort();
  const base = { connectorId, toolName, effect: tool.effect ?? null, serverArgs, argsHash: hash, phase, planId, targets };
  const frozen = ((): FrozenFact => {
    if (tool.freeze === undefined) return { holds: false, reason: 'the contract declares no freeze' };
    const fields = [...tool.freeze.fields];
    const secret = (input.sensitivePaths ?? []).find((p) => fields.some((f) => overlaps(f, p)));
    if (secret !== undefined) return { holds: false, reason: `a frozen field is a declared sensitive argument (${secret}); no digest of a secret is made` };
    // The stricter answer: an overwrite loses the old values, and no copy of them is read today.
    if (OVERWRITE_TOOLS.includes(`${connectorId}.${toolName}`)) {
      return { holds: false, reason: 'an overwrite loses the old values, and no copy of them is read (S1b-OW)' };
    }
    const plan = input.plan ?? null;
    const usable = plan !== null && plan.connectorId === connectorId && plan.toolName === toolName && plan.argsHash === hash ? plan : null;
    const made = freezeDigest({ tool, serverArgs, referencedStateHash: usable?.stateHash ?? null });
    return 'reason' in made ? { holds: false, reason: made.reason } : { holds: true, digest: made.digest };
  })();
  return { ...base, frozen };
}

/**
 * §3.1 `target_read`, from a plan found by a peek: the tool plans by reading its target (never `noTargetRead`,
 * S2a-NR), the call carries a plan id, and the plan is that id, for this connector, tool and argument hash, unused
 * and unexpired. The state comparison itself stays at landing (`executeDryRun`).
 */
export function targetReadFrom(input: {
  tool: ConnectorToolContract;
  view: Pick<CommitView, 'connectorId' | 'toolName' | 'argsHash' | 'planId'>;
  plan: (DryRunRecord & { consumed?: boolean }) | null;
  nowMs: number;
}): TargetReadFact {
  const { tool, view, plan } = input;
  const spec = tool.dryRun;
  if (spec === undefined || !isGatedTool({ riskClass: tool.riskClass, reversibility: tool.reversibility, effect: tool.effect })) {
    return { holds: false, reason: 'the change cannot be planned' };
  }
  if (isNoTargetRead(spec)) return { holds: false, reason: 'its plan reads nothing, so the target was never read (S2a-NR)' };
  if (view.planId === null) return { holds: false, reason: 'the call carries no plan id' };
  if (plan === null) return { holds: false, reason: 'no unused, unexpired plan matches this call' };
  if (plan.id !== view.planId || plan.connectorId !== view.connectorId || plan.toolName !== view.toolName) {
    return { holds: false, reason: 'the plan is for another call' };
  }
  if (plan.argsHash !== view.argsHash) return { holds: false, reason: 'the plan was made for other arguments' };
  if (plan.consumed === true) return { holds: false, reason: 'the plan is already used' };
  if (plan.expiresAt <= input.nowMs) return { holds: false, reason: 'the plan has expired' };
  return { holds: true, planId: plan.id };
}

/** Peeks the plan this call names (never consumes it) and makes `target_read`. A store with no peek gives none. */
export async function peekTargetRead(input: {
  ctx: RunContext;
  store: DryRunStore | undefined;
  tool: ConnectorToolContract;
  view: Pick<CommitView, 'connectorId' | 'toolName' | 'argsHash' | 'planId'>;
  nowMs: number;
}): Promise<{ fact: TargetReadFact; plan: DryRunRecord | null }> {
  const { store, view } = input;
  let plan: DryRunRecord | null = null;
  if (view.planId !== null && store?.peek !== undefined) {
    plan = await store.peek(input.ctx, view.planId, { connectorId: view.connectorId, toolName: view.toolName, argsHash: view.argsHash }, input.nowMs);
  }
  if (store?.peek === undefined && view.planId !== null) return { fact: { holds: false, reason: 'the plan store cannot peek' }, plan: null };
  const fact = targetReadFrom({ tool: input.tool, view, plan, nowMs: input.nowMs });
  return { fact, plan: fact.holds ? plan : null };
}

/**
 * The view a connector source hands the gateway: the pure view, with `target_read` from a peek and D over that plan,
 * and the call's `once` key K, or why it has none. The gateway writes K on the call's audit lines.
 */
export type CommitViewWithPlan = CommitView & { targetRead: TargetReadFact; once?: OnceKeyFact };

/** For the connector source's hook: peek first (the referenced content needs the plan), then the pure view. */
export async function buildCommitView(input: {
  ctx: RunContext;
  connectorId: string;
  toolName: string;
  tool: ConnectorToolContract;
  args: Record<string, unknown>;
  sensitivePaths?: readonly string[];
  store: DryRunStore | undefined;
  nowMs: number;
  /** The connection the call goes through, part of K. Absent: no K. */
  connectionId?: string;
}): Promise<CommitViewWithPlan> {
  const first = commitView({ connectorId: input.connectorId, toolName: input.toolName, tool: input.tool, args: input.args, sensitivePaths: input.sensitivePaths });
  const peeked = await peekTargetRead({ ctx: input.ctx, store: input.store, tool: input.tool, view: first, nowMs: input.nowMs });
  const view = peeked.plan === null ? first : commitView({ ...input, plan: peeked.plan });
  // No standing occurrence is carried by a run context today (R2-m10 lands with S5), so an unattended call has no K.
  // A declared dry run of an automation test (ANY-1) validates without performing: like a plan call it sends nothing, so
  // it carries no K, or its success line would make the real write of the same content "already landed" (review #269 N-m2).
  const once: OnceKeyFact = input.connectionId === undefined
    ? { ok: false, reason: 'no connection' }
    : input.ctx.automationTest?.dryRun === true
      ? { ok: false, reason: 'a declared dry run carries no K (it sends nothing)' }
      : onceKeyOf(view, { workspaceId: input.ctx.workspaceId, connectionId: input.connectionId, unattended: isUnattended(input.ctx) });
  return { ...view, targetRead: peeked.fact, once };
}
