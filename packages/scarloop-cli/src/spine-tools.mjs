// The tool window. With SCARLOOP_SPINE_TOOLS on, a CLI run starts with a small pinned core of tools (CORE@1) and every
// other granted tool stays reachable through tool_search (agent.ts: `pinnedTools`). The window only narrows what is
// shown; the granted set, the rules and the read-back are untouched. Off (the default): nothing here is called and the
// window is today's. Pure module: no imports.

export const SPINE_TOOLS_FLAG = 'SCARLOOP_SPINE_TOOLS';

/**
 * CORE@1, fixed by design before any recording was read (the reasons: a coding run looks, changes, runs and states its goal):
 *   coding  look (file.read, file.list, file.search, code.search), change (file.write, file.edit, file.patch), run (shell.run), and the two
 *           tools that keep the run's own state (goal.set, plan.update);
 *   web     added when a checked door facet reaches outside;  desktop  added when it reaches the device.
 * file.list is named by the design but the CLI does not offer it (harness CODING list), so coreFor keeps only OFFERED tools.
 */
export const CORE_1 = Object.freeze({
  coding: Object.freeze(['file.read', 'file.list', 'file.search', 'code.search', 'file.write', 'file.edit', 'file.patch', 'shell.run', 'goal.set', 'plan.update']),
  web: Object.freeze(['web.search', 'web.read']),
  desktop: Object.freeze(['computer_use.snapshot', 'computer_use.act']),
});

/** On when the seam (deps.spineTools) says so, else when the environment variable is 1, on or true. */
export function spineToolsOn(env = {}, deps = {}) {
  if (typeof deps?.spineTools === 'boolean') return deps.spineTools;
  return /^(1|on|true|yes)$/i.test(String(env?.[SPINE_TOOLS_FLAG] ?? '').trim());
}

const NEVER_PINNED = /^(mcp__|learned__|skill__)/;

/**
 * The tools to pin for one run, sorted, or null for "no pin: today's window".
 * kind: the checked door kind ('work' | 'talk') or null when the door was skipped (then a project folder decides: it is a coding run).
 * offered: the tool names this run is allowed (the granted set); the core never holds a tool outside it.
 * needs: the checked goal's needs ({reach, by}); a named tool that is offered is pinned too. Connector and MCP tools never are.
 */
export function coreFor({ kind = null, hasProject = false, offered = [], needs = [] } = {}) {
  if (!hasProject) return null;
  if (kind === 'talk') return [];
  const have = new Set(offered);
  const pick = new Set(CORE_1.coding.filter((n) => have.has(n)));
  for (const need of needs ?? []) {
    if (need?.reach === 'outside') for (const n of CORE_1.web) if (have.has(n)) pick.add(n);
    if (need?.reach === 'device') for (const n of CORE_1.desktop) if (have.has(n)) pick.add(n);
    for (const n of need?.by ?? []) if (typeof n === 'string' && have.has(n) && !NEVER_PINNED.test(n)) pick.add(n);
  }
  return [...pick].sort();
}
