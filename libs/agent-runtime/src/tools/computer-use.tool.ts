import { z } from 'zod';
import type { ToolDefinition } from '../types.js';
import type { ToolGateway } from '../gateway.js';
import { resolveAutonomy, type AutonomyStore } from '../autonomy.js';
import { performGovernedAction, type PerformGovernedActionResult } from '../computer-use/act.js';
import type { ActionVerb, AutonomyContext, GateRefusal, ProposedAction, RoleContainerAddress } from '../computer-use/gate.js';
import type { SnapshotElement, TreeAdapter } from '../computer-use/types.js';
import type { ReversibilityClass } from '../types.js';
import type { SensitiveArgsContract } from '../sensitive-args.js';
import type { PerformAction, SettleOptions } from '../computer-use/verify-act.js';
import type { ExpectedEffect } from '../computer-use/verify.js';

/**
 * The Stage 2 `ToolDefinition` (BAR-2026-09-22-computer-use-stage-2-act.md
 * item b) --- "no real perform wiring until it passes through the
 * ToolGateway" (ledger ruling 7).
 *
 * CONSTRUCTIBLE AND TESTED ONLY. Per the session's own hard rule, this is
 * NOT registered in `apps/backend-api`'s production
 * `agent-runtime.factory.ts` --- routing this to the live agent is a
 * separate, later decision (P4).
 *
 * Two governance layers apply, deliberately overlapping rather than one
 * replacing the other:
 *
 *   `ToolGateway.invoke()`'s OWN, generic ladder --- driven by THIS
 *      definition's fixed `riskClass: 'high_risk'` / `reversibility:
 *      'terminal'`, the most conservative values either type allows. Every
 *      call to this tool requires an approval already validated against
 *      `approvalStore` (`status === 'approved'`) BEFORE the handler below
 *      ever runs, regardless of the specific action's own reversibility.
 *   Inside the handler, `performGovernedAction` runs the Stage 4 gate
 *      (`evaluateGate`) using the ACTION's OWN `reversibility` --- classified
 *      server-side per element (below), and possibly less conservative than
 *      the tool's fixed one --- on the *existing* autonomy ladder
 *      (`resolveAutonomy` / `clampAutonomy`), no second ladder. A human approving
 *      "the agent may attempt computer-use for this task" (layer 1) does
 *      not bypass "and THIS specific click, on THIS specific element, right
 *      now, is safe" (layer 2).
 *
 * `autonomy.approvalToken` is set to `context.approvalId` ONLY --- never a
 * caller-supplied argument. This is deliberately the fix for audit-17
 * finding 4 ("the pure gate accepts a truthy approvalToken; it does not
 * itself authenticate or bind that token"): by the time this handler is
 * reached, `context.approvalId` has ALREADY been validated by
 * `ToolGateway`'s own `high_risk` branch (fetched from `approvalStore` and
 * required to be `status === 'approved'`) --- so its mere presence here is
 * the SAME field the gateway itself checked, not an unvalidated argument the
 * caller (or a model) could set to any truthy string.
 *
 * `policy` AND `reversibility` ARE NOT ARGUMENTS EITHER (P4 phase-gate
 * review). Both used to be caller-supplied: a model could omit `policy` (or
 * send `{}`) to shed every allow-list, deny-list, field binding and
 * constraint, and could label a terminal click `reversible` to make it
 * retry-eligible --- a second perform of a committing action. Both now come
 * from `deps.governance`, a server-side source keyed on the TRUSTED
 * `context.workspaceId` and the target app:
 *
 *   - `policy` is passed to the gate as loaded, still validated fail-closed
 *     by `evaluateGate`'s own `validatePolicy`;
 *   - `reversibility` is derived per action from `actionClasses`, matched
 *     against the element the gate actually resolves, and defaults to
 *     `'terminal'`; a server-side row is the only thing that can make a
 *     specific (verb, role, name[, container]) less than terminal.
 *
 * A caller that still sends either field is rejected at argument validation,
 * not silently ignored, so an attempt is visible.
 *
 * WHAT IS TYPED STAYS WITH THE PERFORM. `value` (and `expectedEffect.value`,
 * which for a `type` action is the same text) is declared a sensitive
 * argument (`COMPUTER_USE_SENSITIVE_ARGS`, enforced by ToolGateway): only the
 * handler --- and from it the gated, receipt-checked perform --- receives it.
 * The result, audit record, idempotency record, approval request, policy and
 * cap checks, and every error carry a placeholder instead, whatever the value
 * looks like and whatever field it was typed into. `select` is the one verb
 * exempt: its `value` names the menu option to pick, not text entered.
 */
export const COMPUTER_USE_ACT_TOOL_NAME = 'computer_use.act';

export const ElementSelectorArgSchema = z.object({
  role: z.string().min(1),
  /** `null` is a real value here --- tier 2 addresses elements with no accessible name at all. */
  name: z.string().nullable(),
  path: z.array(z.string()).optional(),
});

export const ExpectedEffectArgSchema = z.union([
  z.object({ kind: z.literal('present'), selector: ElementSelectorArgSchema }),
  z.object({ kind: z.literal('absent'), selector: ElementSelectorArgSchema }),
  z.object({ kind: z.literal('value'), selector: ElementSelectorArgSchema, value: z.string() }),
  z.object({
    kind: z.literal('state'),
    selector: ElementSelectorArgSchema,
    has: z.array(z.string()).optional(),
    lacks: z.array(z.string()).optional(),
  }),
]);

export const AddressArgSchema = z.object({ role: z.string().min(1), container: z.string().min(1) });

export const ComputerUseActArgsSchema = z.object({
  workspaceId: z.string().min(1),
  /** The frontmost application to act against (`NativeMacOSTreeAdapter`'s `capture(app)`/`perform(app, ...)` argument). */
  app: z.string().min(1),
  verb: z.enum(['click', 'type', 'select', 'check', 'uncheck']),
  // Tier 1 (all three together) or tier 2 (`address` alone) --- validated
  // more precisely by `evaluateGate`'s own `ADDRESS_INVALID`/`ADDRESS_AMBIGUOUS`,
  // not re-validated here; this schema only checks TYPES.
  ref: z.string().optional(),
  perceivedRole: z.string().optional(),
  perceivedName: z.string().nullable().optional(),
  address: AddressArgSchema.optional(),
  value: z.string().optional(),
  expectedEffect: ExpectedEffectArgSchema,
  /**
   * walk 6: which plan step of the run this press carries out. The gateway keys a replay on the call's content, so
   * two presses of the same key (the two 1s of "11 + 22") would be one call; the step id makes each plan step its own
   * act. A retry of the SAME step carries the same id and is still replayed. Never read by the press itself. Absent:
   * today's exact behaviour.
   */
  stepId: z.number().int().nonnegative().optional(),
  // SERVER-SIDE ONLY (see the module docstring). Declared as `never` rather
  // than left out, because an unknown key is silently STRIPPED by zod: a
  // caller trying to supply its own policy or reversibility is refused with a
  // validation error instead of getting a quiet no-op it might mistake for
  // success.
  policy: z.never({ error: 'policy is resolved server-side and cannot be supplied by the caller' }).optional(),
  reversibility: z
    .never({ error: 'reversibility is classified server-side and cannot be supplied by the caller' })
    .optional(),
});

/**
 * ToolGateway's sensitive-argument contract for this tool (see the module
 * docstring). Fail-closed: anything other than a well-formed `select` --- a
 * malformed or unknown verb included --- keeps `value` hidden.
 */
export const COMPUTER_USE_SENSITIVE_ARGS: SensitiveArgsContract = {
  paths: ['value', 'expectedEffect.value'],
  appliesTo: (args) => args.verb !== 'select',
};

export interface ComputerUseActArgs extends Record<string, unknown> {
  workspaceId: string;
  app: string;
  verb: 'click' | 'type' | 'select' | 'check' | 'uncheck';
  ref?: string;
  perceivedRole?: string;
  perceivedName?: string | null;
  address?: RoleContainerAddress;
  value?: string;
  expectedEffect: ExpectedEffect;
  stepId?: number;
}

/**
 * One server-side classification row: "`verb` on the element with exactly this
 * `role` and `name` (and, when given, inside the ancestor path segment
 * `container`) is `reversibility`." Matched exactly --- no substring, no
 * case-folding --- against the element the gate resolved, never against what
 * the model says it is. Unmatched actions are `terminal`; when several rows
 * match, the most conservative wins, so a narrow `terminal` row (e.g. "OK
 * inside the Delete sheet") overrides a broad `reversible` one.
 */
export interface ComputerUseActionClass {
  verb: ActionVerb;
  role: string;
  /** `null` matches only an unnamed element. */
  name: string | null;
  /** An ancestor path segment exactly as `snapshot.ts` renders one, e.g. `window "Calculator"`. */
  container?: string;
  reversibility: ReversibilityClass;
}

/** Everything the tool needs to govern one call, as the SERVER holds it. */
export interface ComputerUseGovernance {
  /**
   * `FlowPolicy`-shaped; validated fail-closed by `evaluateGate`. Absent means
   * the server has no named-element rules for this app --- a server decision,
   * which a caller can no longer make on its behalf.
   */
  policy?: unknown;
  /** Anything not matched here is `terminal`. A malformed list (or row) refuses the call (`POLICY_UNREADABLE`). */
  actionClasses?: readonly ComputerUseActionClass[];
}

/**
 * The construction seam for trusted governance. Keyed on the gateway-validated
 * `context.workspaceId`, never on `args.workspaceId`. A throw, or a result
 * that is not a readable object, refuses the call `POLICY_UNREADABLE` ---
 * "could not read the rules" is never treated as "there are no rules".
 */
export interface ComputerUseGovernanceSource {
  load(input: { workspaceId: string; app: string }): Promise<ComputerUseGovernance>;
}

const REVERSIBILITY_CLASSES = new Set(['reversible', 'compensatable', 'terminal']);
const ACTION_VERBS = new Set<string>(['click', 'type', 'select', 'check', 'uncheck']);

function isValidActionClass(x: unknown): x is ComputerUseActionClass {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const c = x as Record<string, unknown>;
  return (
    typeof c.verb === 'string' && ACTION_VERBS.has(c.verb)
    && typeof c.role === 'string' && c.role.length > 0
    && (c.name === null || typeof c.name === 'string')
    && (c.container === undefined || (typeof c.container === 'string' && c.container.length > 0))
    && typeof c.reversibility === 'string' && REVERSIBILITY_CLASSES.has(c.reversibility)
  );
}

function refusal(reason: string): GateRefusal {
  return { allowed: false, code: 'POLICY_UNREADABLE', reason };
}

export async function loadGovernance(
  source: ComputerUseGovernanceSource,
  workspaceId: string,
  app: string,
): Promise<{ ok: true; governance: ComputerUseGovernance } | { ok: false; refusal: GateRefusal }> {
  let loaded: unknown;
  try {
    loaded = await source.load({ workspaceId, app });
  } catch (error) {
    return { ok: false, refusal: refusal(`computer-use governance unreadable: ${error instanceof Error ? error.message : String(error)}`) };
  }
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
    return { ok: false, refusal: refusal('computer-use governance is not a readable object') };
  }
  const { policy, actionClasses } = loaded as Record<string, unknown>;
  if (actionClasses !== undefined && (!Array.isArray(actionClasses) || !actionClasses.every(isValidActionClass))) {
    return { ok: false, refusal: refusal('computer-use governance actionClasses is malformed') };
  }
  return { ok: true, governance: { policy, actionClasses: actionClasses as ComputerUseActionClass[] | undefined } };
}

const CONSERVATISM: Record<ReversibilityClass, number> = { reversible: 0, compensatable: 1, terminal: 2 };

/**
 * `'terminal'` unless a server-side row matches this verb on this exact
 * element. When several match, the most conservative wins --- two server rows
 * disagreeing is never a reason to pick the more permissive one.
 */
export function classifyComputerUseAction(
  actionClasses: readonly ComputerUseActionClass[] | undefined,
  verb: ActionVerb,
  element: Pick<SnapshotElement, 'role' | 'name' | 'path'>,
): ReversibilityClass {
  let result: ReversibilityClass | null = null;
  for (const c of actionClasses ?? []) {
    if (c.verb !== verb || c.role !== element.role || c.name !== element.name) continue;
    if (c.container !== undefined && !element.path.includes(c.container)) continue;
    if (result === null || CONSERVATISM[c.reversibility] > CONSERVATISM[result]) result = c.reversibility;
  }
  return result ?? 'terminal';
}

export interface ComputerUseToolDependencies {
  adapter: TreeAdapter;
  /** The REAL native perform, or a test double. Never called when the gate refuses. */
  perform: PerformAction;
  /**
   * Same store `ToolGateway` was constructed with, so the per-action
   * autonomy clamp reads the SAME (workspace, tool) configuration row the
   * outer gateway ladder already consulted --- not a second, independent
   * source of truth.
   */
  autonomyStore?: AutonomyStore;
  /** Required. The ONLY source of `policy` and `reversibility` --- see the module docstring. */
  governance: ComputerUseGovernanceSource;
  /**
   * The (workspace, tool) row the per-action autonomy clamp reads; default `computer_use.act`. A tool built from
   * this one under another name (`computer_use.act_reversible`) reads ITS row, the one the gateway consulted.
   */
  autonomyToolName?: string;
  /**
   * Refuse, before any perform, every action whose server-side class (on the element the gate resolved, at the
   * upfront gate and at every re-gate) is not exactly `reversible` (`computer_use.act_reversible`). The refusal is
   * the classifier's fail-closed path: `POLICY_UNREADABLE`, reason starting DESKTOP_NOT_REVERSIBLE.
   */
  requireReversible?: boolean;
  /** Bounded read-only wait for a slow screen (verify-act.ts `settle`). Absent: one read after the act. */
  settle?: SettleOptions;
}

export const DESKTOP_NOT_REVERSIBLE = 'DESKTOP_NOT_REVERSIBLE';

export function createComputerUseActTool(deps: ComputerUseToolDependencies): ToolDefinition<ComputerUseActArgs> {
  // Refused at construction, not at call time: a tool built without a trusted
  // governance source has nowhere to get policy or reversibility from, and
  // the only fallback would be the caller --- the hole this closes.
  if (!deps?.governance || typeof deps.governance.load !== 'function') {
    throw new Error(`${COMPUTER_USE_ACT_TOOL_NAME} requires a server-side governance source (deps.governance.load)`);
  }
  return {
    name: COMPUTER_USE_ACT_TOOL_NAME,
    description:
      'Performs ONE governed GUI action (click/type/select/check/uncheck) against a live desktop application '
      + 'via native macOS Accessibility, gated by evaluateGate before perform and verified by actAndVerify after. '
      + 'Constructible and tested; not registered in the production agent (routing is a separate, later decision).',
    argsSchema: ComputerUseActArgsSchema,
    vendor: 'native-accessibility',
    // Deliberately the most conservative values either type allows --- see
    // this file's module docstring for why the FINER, per-action ladder
    // lives inside the handler instead.
    riskClass: 'high_risk',
    reversibility: 'terminal',
    timeoutMs: 15_000,
    sensitiveArgs: COMPUTER_USE_SENSITIVE_ARGS,
    handler: async ({ args, context }): Promise<PerformGovernedActionResult> => {
      const loaded = await loadGovernance(deps.governance, context.workspaceId, args.app);
      if (loaded.ok === false) return { performed: false, refusal: loaded.refusal };
      const { governance } = loaded;

      const action: ProposedAction = {
        verb: args.verb,
        ref: args.ref,
        perceivedRole: args.perceivedRole,
        perceivedName: args.perceivedName ?? null,
        address: args.address,
        payload: args.value !== undefined ? { value: args.value } : undefined,
        // Placeholder, and the most conservative one: `classifyReversibility`
        // below replaces it from server-side metadata about the element the
        // gate resolves. Nothing on `args` is ever read for this.
        reversibility: 'terminal',
      };

      // The CONFIGURED level, unclamped (`'reversible'` makes `clampAutonomy`
      // a no-op): `AutonomyContext.level` is documented as "BEFORE any
      // reversibility clamp", and `evaluateGate` applies the clamp itself
      // using the server-classified reversibility, which is only known once
      // the target element has been resolved.
      const autonomyResolution = await resolveAutonomy(
        deps.autonomyStore,
        context.workspaceId,
        deps.autonomyToolName ?? COMPUTER_USE_ACT_TOOL_NAME,
        'reversible',
      );

      const autonomy: AutonomyContext = {
        level: autonomyResolution.level,
        caps: autonomyResolution.caps,
        approvalToken: context.approvalId,
      };

      // A refusal is DATA, never an exception (`gate.ts`'s own header: "a
      // refusal is data a caller branches on, never a string meant to be
      // re-fed to the model"). Returned as the tool's success VALUE, not
      // thrown --- a `ToolBlockedResult` is reserved for the gateway's OWN
      // policy engine decision, a different layer from this one.
      return performGovernedAction({
        app: args.app,
        adapter: deps.adapter,
        perform: deps.perform,
        action,
        expectedEffect: args.expectedEffect,
        policy: governance.policy,
        autonomy,
        ...(deps.settle ? { settle: deps.settle } : {}),
        classifyReversibility: (verb, element) => {
          const reversibility = classifyComputerUseAction(governance.actionClasses, verb, element);
          if (deps.requireReversible === true && reversibility !== 'reversible') {
            throw new Error(`${DESKTOP_NOT_REVERSIBLE}: the server-side class of "${verb}" on ${element.role} `
              + `${JSON.stringify(element.name)} is ${reversibility}, not reversible; nothing was sent`);
          }
          return reversibility;
        },
      });
    },
  };
}

export function registerComputerUseTools(gateway: ToolGateway, deps: ComputerUseToolDependencies): void {
  gateway.register(createComputerUseActTool(deps));
}
