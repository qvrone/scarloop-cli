/**
 * M2 — cache-friendly tool order and smaller tool results.
 *
 * Deterministic code, no model call: voice cannot pay for an extra call, and a
 * summary can hide a failing loop. Two parts:
 *
 * - Tool order. Providers render the tool array ahead of the messages, so any
 *   change in it breaks the cached prefix for everything after. The base tools
 *   are sorted by name (registration order follows each MCP server's
 *   `tools/list`, which no server promises to keep), and tools loaded by search
 *   are appended in the order they were first shown.
 * - Result projection. A tool may declare `modelFields`: the model is shown
 *   only those fields of its result. Projection is the model's view only; the
 *   ledger, audit, read-back and UI event keep the full value, and the agent
 *   keeps the full payload readable for the run (`read_spill`).
 */

/** At most this many paths per tool. */
export const MAX_MODEL_FIELDS = 32;
/** At most this many segments per path (`a.b.c.d`). */
export const MAX_MODEL_FIELD_DEPTH = 4;
const FIELD_SEGMENT = /^[A-Za-z0-9_$-]{1,64}$/;

/** What the model is told about a projected result. */
export const PROJECTED_NOTE = 'only the listed fields are shown';

/** Code-unit order, never locale: the order must not depend on the machine. */
export function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Base tools sorted by name, then `loaded` exactly in the order given. */
export function stableToolOrder<T extends { name: string }>(base: readonly T[], loaded: readonly T[] = []): T[] {
  return [...base].sort(byName).concat(loaded);
}

/**
 * The order loaded tools are shown in: those already shown keep their place,
 * new ones are appended, dropped ones leave. So loading a tool only extends the
 * array, and re-finding one does not move it.
 */
export function keepShownOrder(previous: readonly string[], current: readonly string[]): string[] {
  const now = new Set(current);
  const kept = previous.filter((name) => now.has(name));
  const had = new Set(kept);
  return kept.concat(current.filter((name) => !had.has(name)));
}

/** Null when `fields` is a valid `modelFields` list, else why not. */
export function validateModelFields(fields: unknown): string | null {
  if (!Array.isArray(fields)) return 'modelFields must be a list of field paths';
  if (fields.length === 0) return 'modelFields must name at least one field';
  if (fields.length > MAX_MODEL_FIELDS) return `modelFields names ${fields.length} fields; at most ${MAX_MODEL_FIELDS}`;
  const seen = new Set<string>();
  for (const field of fields) {
    if (typeof field !== 'string') return 'modelFields entries must be strings';
    const segments = field.split('.');
    if (segments.length > MAX_MODEL_FIELD_DEPTH) return `modelFields path ${field} is deeper than ${MAX_MODEL_FIELD_DEPTH}`;
    if (!segments.every((segment) => FIELD_SEGMENT.test(segment))) return `modelFields path ${JSON.stringify(field)} is not a dotted field path`;
    if (seen.has(field)) return `modelFields names ${field} twice`;
    seen.add(field);
  }
  return null;
}

type Tree = Map<string, Tree>;

function pathTree(fields: readonly string[]): Tree {
  const root: Tree = new Map();
  for (const field of fields) {
    let node = root;
    for (const segment of field.split('.')) {
      let next = node.get(segment);
      if (!next) node.set(segment, (next = new Map()));
      node = next;
    }
  }
  return root;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function project(value: unknown, tree: Tree): unknown {
  // A leaf keeps the whole value; an array applies the paths to each element.
  if (tree.size === 0) return value;
  if (Array.isArray(value)) return value.map((item) => project(item, tree));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, sub] of tree) {
    if (!Object.hasOwn(value, key)) continue;
    out[key] = project(value[key], sub);
  }
  return out;
}

/**
 * Keep only the listed dotted paths. A path through an array applies to each
 * element; a missing path is absent; a primitive comes back unchanged.
 */
export function projectFields(value: unknown, fields: readonly string[]): unknown {
  return project(value, pathTree(fields));
}

function objectOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? value : undefined;
}

/**
 * Project a tool's result value for the model. The MCP connector envelope
 * (`{ source, text, structured?, verification? }`) is projected on its object,
 * `structured` or else the JSON in `text`, and `text` is dropped because it
 * carries the same object. Anything that cannot be read as an object comes back
 * unchanged with `projected: false`: the model sees more, never less.
 */
export function projectToolValue(
  value: unknown,
  fields: readonly string[] | undefined,
): { value: unknown; projected: boolean } {
  if (!fields || fields.length === 0) return { value, projected: false };
  try {
    if (isPlainObject(value) && typeof value.source === 'string' && typeof value.text === 'string') {
      let inner = objectOf(value.structured);
      if (inner === undefined) {
        try {
          inner = objectOf(JSON.parse(value.text));
        } catch {
          inner = undefined;
        }
      }
      if (inner === undefined) return { value, projected: false };
      return {
        value: {
          source: value.source,
          structured: projectFields(inner, fields),
          ...(value.verification !== undefined ? { verification: value.verification } : {}),
        },
        projected: true,
      };
    }
    if (objectOf(value) === undefined) return { value, projected: false };
    return { value: projectFields(value, fields), projected: true };
  } catch {
    return { value, projected: false };
  }
}

/**
 * The model-facing payload of one tool call, after projection. Only a payload
 * that succeeded and carries a `value` is projected; anything else (blocked,
 * failed, escalated) comes back unchanged with no `full`. When projected,
 * `full` is the whole payload as JSON for the caller to keep readable under
 * `fullId`, and the payload tells the model where it is.
 */
export function projectForModel(
  payload: Record<string, unknown>,
  fields: readonly string[] | undefined,
  fullId: string,
): { payload: Record<string, unknown>; full?: string } {
  if (payload.ok !== true || !Object.hasOwn(payload, 'value')) return { payload };
  const projected = projectToolValue(payload.value, fields);
  if (!projected.projected) return { payload };
  return {
    payload: { ...payload, value: projected.value, fields: PROJECTED_NOTE, fullId },
    full: JSON.stringify(payload),
  };
}
