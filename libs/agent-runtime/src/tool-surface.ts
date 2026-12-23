/**
 * V0a: what a person is shown for a call of each of the agent's own tools.
 *
 * `meta`: the call only finds this run's tools (`tool_search`) or reads this run's own transcript (`read_spill`). It
 * changes nothing and answers nothing, so the live view folds every such call into one line ("Looked for the right
 * tools"). A tool not listed here is shown as its own step.
 *
 * These are the agent's own tools, offered by the agent itself (agent.ts) rather than registered in the gateway, so
 * they have no ToolDefinition to carry the field: this object is where they declare it. One list: the web keeps a
 * mirror (apps/web/src/components/chat/tool-words.ts, META_TOOLS) and its spec reads this file and checks the two are
 * equal. The keys are literal on purpose, so that spec can read them as text; tool-surface.spec.ts checks they are
 * the names the agent offers the tools under.
 */
export type ToolSurface = 'meta';

export const AGENT_TOOL_SURFACE = {
  tool_search: 'meta',
  read_spill: 'meta',
} as const satisfies Readonly<Record<string, ToolSurface>>;

/**
 * core-2: the `producer` input of `surface_admit`, from the tool's declared surface. `draft` and `connect_needed` are
 * declared by a gateway tool (`ToolDefinition.surface`; none declares one yet, V1c's automation tools will); `meta`
 * by the agent's own tools above; a tool that declares nothing is `none`.
 *
 * addendum 3 G0: the need producers `options` (a page's or a read tool's options, AE4) and `missing` (a missing fact
 * or file found by the find step, AE3). No tool declares either yet: their producers land in later slices (G4a, FS),
 * and with no person in the run the table admits only Stopped for them (N1).
 */
export const SURFACE_PRODUCERS = ['draft', 'connect_needed', 'options', 'missing', 'meta', 'none'] as const;
export type SurfaceProducer = (typeof SURFACE_PRODUCERS)[number];
/** The producers whose rows are addendum 3's N rows (N1, N20). */
export const NEED_PRODUCERS = ['options', 'missing'] as const;
/** What a gateway tool may declare. */
export type DeclaredToolSurface = 'draft' | 'connect_needed' | (typeof NEED_PRODUCERS)[number];
const DECLARABLE: ReadonlySet<unknown> = new Set<DeclaredToolSurface>(['draft', 'connect_needed', ...NEED_PRODUCERS]);

/** The producer of one call: the agent's own tool list first, then the gateway tool's declaration, else `none`. */
export function surfaceProducerOf(toolName: string, declared?: unknown): SurfaceProducer {
  if (Object.prototype.hasOwnProperty.call(AGENT_TOOL_SURFACE, toolName)) return AGENT_TOOL_SURFACE[toolName as keyof typeof AGENT_TOOL_SURFACE];
  return DECLARABLE.has(declared) ? (declared as DeclaredToolSurface) : 'none';
}
