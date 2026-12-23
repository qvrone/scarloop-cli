import { AutomationRunContextError } from '../errors.js';
import { connectorAppOf, isCustomConnectorVendor } from '../connectors/vendor.js';
import type { ConnectionPin, RunContext, ToolBinding, ToolDefinition } from '../types.js';
import type { StoredStep } from './contract.js';
import { ALWAYS_EXCLUDED_STEP_TOOLS, canonicalConnectorTool, toolFingerprint, type PlanCatalog } from './plan.js';
import type { RecipeRecord } from './store.js';

/**
 * An automation can do no more than the person who made it.
 *
 * A plan is resolved only against the tools its creator's run may call
 * (`RunContext.toolCap`, which the agent fills from the run's permitted set),
 * the recipe stores exactly its steps' tools, and a run of the recipe is
 * capped to them by the gateway and marked as started by an automation, so it
 * can never create or change an automation itself.
 */

/** Whether a cap admits a tool: by its exact name in the run the cap belongs to. */
export function capAdmits(cap: readonly string[] | undefined, definition: Pick<ToolDefinition<any>, 'name'>): boolean {
  return cap === undefined || cap.includes(definition.name);
}

/**
 * What each capped connector tool of a run is, as that run resolved its tools: the sign-in its listing saw, its
 * account-free operation and its definition. The agent takes these once, from the listing the run calls, so a later
 * listing (where the same name may be another account) never decides what the run may plan. A tool without a known
 * sign-in has none, and so can be no step of a plan made in that run. Frozen.
 */
export function toolBindingsOf(tools: readonly ToolDefinition<any>[], cap: Iterable<string>): readonly ToolBinding[] {
  const capped = new Set(cap);
  const bindings: ToolBinding[] = [];
  for (const tool of tools) {
    const app = connectorAppOf(tool.vendor);
    const at = tool.connection;
    if (!capped.has(tool.name) || app === null || !at || !Number.isInteger(at.generation)) continue;
    // A custom connection's tool is its own operation (one account, no per-account name).
    const operation = isCustomConnectorVendor(tool.vendor) ? tool.name : canonicalConnectorTool(app, tool.name);
    if (operation === null) continue;
    bindings.push(Object.freeze({
      name: tool.name,
      app,
      operation,
      connection: Object.freeze({ id: at.id, generation: at.generation! }),
      fingerprint: toolFingerprint({ ...tool, name: operation }),
    }));
  }
  return Object.freeze(bindings);
}

const bindingKey = (app: string, operation: string, pin: ConnectionPin, fingerprint: string) =>
  JSON.stringify([app, operation, pin.id, pin.generation, fingerprint]);

/**
 * The catalog a plan is resolved against, limited to what the cap admits; the
 * same catalog when there is no cap. A built-in tool by its exact name. A
 * connector tool only as one of the creating run's own bindings: a step is
 * resolved in a run pinned to its account, and a pinned tool is admitted only
 * when it is on exactly the pinned sign-in and that sign-in, operation and
 * definition are a binding of a capped name. Nothing is read from the names a
 * later listing gives; with no bindings no connector tool is admitted.
 */
export function cappedCatalog(catalog: PlanCatalog, cap: readonly string[] | undefined, bindings: readonly ToolBinding[] = []): PlanCatalog {
  if (cap === undefined) return catalog;
  const held = new Set(bindings.filter((b) => cap.includes(b.name)).map((b) => bindingKey(b.app, b.operation, b.connection, b.fingerprint)));
  const admitsPinned = (tool: ToolDefinition<any>, pins: Readonly<Record<string, ConnectionPin>>) => {
    const app = connectorAppOf(tool.vendor);
    if (app === null) return capAdmits(cap, tool);
    const pin = pins[app];
    const at = tool.connection;
    return pin !== undefined && at !== undefined && at.id === pin.id && at.generation === pin.generation
      && held.has(bindingKey(app, tool.name, pin, toolFingerprint(tool)));
  };
  return {
    ...catalog,
    tools: catalog.tools.filter((tool) => capAdmits(cap, tool)),
    toolsFor: async (pins) => (await catalog.toolsFor(pins)).filter((tool) => admitsPinned(tool, pins)),
  };
}

/** The sign-ins steps are bound to, one per app: a run's `connectionPins`. Two for one app is an error, not a guess. */
export function connectionPinsOf(steps: readonly Pick<StoredStep, 'app' | 'connection'>[]): Record<string, ConnectionPin> {
  const pins: Record<string, ConnectionPin> = {};
  for (const step of steps) {
    if (!step.app || !step.connection) continue;
    if (!Number.isInteger(step.connection.generation)) throw new Error(`automation step on ${step.app} has no sign-in generation`);
    const pin = pins[step.app];
    if (pin !== undefined && (pin.id !== step.connection.id || pin.generation !== step.connection.generation)) {
      throw new Error(`automation binds ${step.app} to two sign-ins`);
    }
    pins[step.app] = { id: step.connection.id, generation: step.connection.generation };
  }
  return pins;
}

/**
 * The context of one run of a recipe, and the only way to build one: as the
 * person who approved it, capped to exactly its steps' tools, on exactly the
 * accounts it was tested on, and marked as started by an automation. A recipe
 * whose allowlist is not exactly its steps' tools, or names a tool that
 * creates automations, is refused rather than run narrower or wider.
 *
 * It takes no trigger payload: a recipe replays literal arguments. A run that
 * gives trigger text to a model passes it as `AgentRunOptions.trigger`.
 */
export function recipeRunContext(
  recipe: Pick<RecipeRecord, 'id' | 'workspaceId' | 'trigger' | 'steps' | 'toolAllowlist' | 'approvedBy'>,
  run: { idempotencyKey?: string; today?: string; timezone?: string } = {},
): RunContext {
  const allowlist = [...new Set(recipe.toolAllowlist)];
  const stepTools = new Set(recipe.steps.map((step) => step.tool));
  if (allowlist.length === 0) throw new AutomationRunContextError('the recipe allows no tools.');
  if (allowlist.length !== stepTools.size || !allowlist.every((tool) => stepTools.has(tool))) {
    throw new AutomationRunContextError("the recipe's tool allowlist is not exactly its steps' tools.");
  }
  const forbidden = allowlist.filter((tool) => ALWAYS_EXCLUDED_STEP_TOOLS.includes(tool));
  if (forbidden.length > 0) throw new AutomationRunContextError(`the recipe names ${forbidden.join(', ')}, which an automation may not use.`);
  const { idempotencyKey, today, timezone } = run;
  return {
    workspaceId: recipe.workspaceId,
    userId: recipe.approvedBy,
    surface: 'operator',
    toolCap: allowlist,
    automationRun: { recipeId: recipe.id, trigger: recipe.trigger.kind },
    connectionPins: connectionPinsOf(recipe.steps),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(today !== undefined ? { today } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
  };
}
