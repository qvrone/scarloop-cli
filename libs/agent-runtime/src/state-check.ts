import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

/**
 * Amendment 1, slice SC0: the class `state_check` for native updates whose repeat changes nothing.
 *
 * A tool declares what its target row looks like once its write landed (`stateCheck`, E2), or one such declaration per
 * value or presence of one discriminant argument (`stateCheckClassBy`, E7). DECLARING ALONE CHANGES NOTHING: the
 * gateway reads a call's state only when the declaration equals the tool's entry for that action in the pinned
 * `STATE_CHECK_ALLOW_LIST` below, which only a passing `proveStateCheck` run may add to (section 12.4; the live
 * `*.state-check.postgres.spec.ts`, its proof in `evals/a71-settle/state-check-proofs.json`, the gate in
 * `apps/backend-api/src/modules/agent/state-check-gate.ts`). Anything else is native `manual`, as before.
 *
 * Every identifier (table, column, scope) comes from the pinned declaration and matches STATE_CHECK_IDENTIFIER; an
 * argument only ever supplies a VALUE (a bind parameter), never a name (J14). A connector tool may not declare one (E1).
 */

/** Where a compared value comes from (E2): an argument path (`patch.title`), the verified actor, or a constant. */
export type StateCheckFrom =
  | Readonly<{ arg: string }>
  | Readonly<{ actor: 'userId' }>
  | Readonly<{ const: string | number | boolean | null | ReadonlyArray<string | number> }>;

export type StateCheckOp = 'eq' | 'in' | 'is_null' | 'not_null' | 'json_key_eq' | 'absent';

/**
 * One expectation (E2). `when: 'present'` skips the entry when its argument is absent or null (a COALESCE handler);
 * `'defined'` skips it only when absent and compares null as null (a flag handler such as `$9/$12/$14`). `json_key_eq`
 * compares ONE top-level key, `col->'key' = $v::jsonb` with `$v = JSON.stringify(value)` (C3): never containment.
 */
export type StateCheckExpect = Readonly<{
  column: string;
  op: StateCheckOp;
  from?: StateCheckFrom;
  /** `json_key_eq` only: the top-level key compared. */
  key?: string;
  when: 'present' | 'defined';
}>;

export type StateCheckDecl = Readonly<{
  table: string;
  /** Identifies the one target row (with `workspace_id`), compared with IS NOT DISTINCT FROM. */
  target: ReadonlyArray<Readonly<{ column: string; from: StateCheckFrom }>>;
  expect: ReadonlyArray<StateCheckExpect>;
  /** The registered read-only scope adapter the reader runs through (the handler's own connection scope, E3/C1). */
  scope: string;
  /** E6: the revision guard. Its `arg` must be REQUIRED in the action's input schema (checked at registration). */
  guard?: Readonly<{ column: string; arg: string }>;
}>;

/** E7: one discriminant argument keys the declaration. `presence` keys are `present` / `absent`. Unmapped = `manual`. */
export type StateCheckClassBy = Readonly<{
  arg: string;
  by: 'value' | 'presence';
  map: Readonly<Record<string, StateCheckDecl>>;
}>;

/** An allow-list entry: one declaration per action key, plus the repo-relative handler files a proof pins. */
export type StateCheckEntry = Readonly<{
  actions: Readonly<Record<string, StateCheckDecl>>;
  handlerFiles: readonly string[];
}>;

/** The action key of a tool with one plain `stateCheck` declaration. */
export const SINGLE_ACTION = '*';

/**
 * Tool name -> its proven actions. EMPTY in SC0: `work_item_update`, the slice's first candidate, does not pass
 * section 12.4 as written (see `apps/backend-api/src/modules/work-items/work-item-update.state-check.postgres.spec.ts`:
 * columns its database triggers derive, and an argument stored in no column), so it stays `manual`.
 */
export const STATE_CHECK_ALLOW_LIST: Readonly<Record<string, StateCheckEntry>> = Object.freeze({});

/** A plain lower-case SQL identifier (the same shape as the key-floor reader's). */
export const STATE_CHECK_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** A `json_key_eq` key: bound as a parameter, but still kept to a plain name. */
export const STATE_CHECK_JSON_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** An argument path: dot-separated plain names. */
export const STATE_CHECK_ARG_PATH = /^[A-Za-z_][A-Za-z0-9_]{0,62}(\.[A-Za-z_][A-Za-z0-9_]{0,62}){0,7}$/;

/** The value at a dot path of an object, or undefined. */
export function valueAtPath(args: unknown, path: string): unknown {
  let cur: unknown = args;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** The action key of a call and its declaration as the TOOL declares it (not yet checked against the allow-list). */
export function declaredStateCheck(
  definition: { stateCheck?: StateCheckDecl; stateCheckClassBy?: StateCheckClassBy },
  args: Record<string, unknown>,
): { actionKey: string; decl: StateCheckDecl } | undefined {
  const classBy = definition.stateCheckClassBy;
  if (classBy) {
    const v = valueAtPath(args, classBy.arg);
    let key: string | undefined;
    if (classBy.by === 'presence') key = v === undefined || v === null ? 'absent' : 'present';
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') key = String(v);
    if (key === undefined || !Object.prototype.hasOwnProperty.call(classBy.map, key)) return undefined;
    return { actionKey: `${classBy.arg}=${key}`, decl: classBy.map[key]! };
  }
  if (definition.stateCheck) return { actionKey: SINGLE_ACTION, decl: definition.stateCheck };
  return undefined;
}

/**
 * The declaration the gateway may use for this call: the tool's declared one for the call's action, only when it equals
 * that action's entry in the allow-list and every identifier is plain; else undefined (the call is `manual`, J12).
 * `allowList` is replaceable only by unit tests (the gateway's `stateCheckAllowListForTests`).
 */
export function effectiveStateCheck(
  definition: { name: string; stateCheck?: StateCheckDecl; stateCheckClassBy?: StateCheckClassBy },
  args: Record<string, unknown>,
  allowList: Readonly<Record<string, StateCheckEntry>> = STATE_CHECK_ALLOW_LIST,
): { actionKey: string; decl: StateCheckDecl } | undefined {
  const declared = declaredStateCheck(definition, args);
  if (!declared) return undefined;
  const entry = Object.prototype.hasOwnProperty.call(allowList, definition.name) ? allowList[definition.name] : undefined;
  if (!entry || !Object.prototype.hasOwnProperty.call(entry.actions, declared.actionKey)) return undefined;
  const allowed = entry.actions[declared.actionKey]!;
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(allowed)), JSON.parse(JSON.stringify(declared.decl)))) return undefined;
  if (stateCheckDeclProblems(allowed).length > 0) return undefined;
  return { actionKey: declared.actionKey, decl: allowed };
}

/** Every structural problem of one declaration (identifiers, vocabulary, C3). Empty = well formed. */
export function stateCheckDeclProblems(decl: StateCheckDecl): string[] {
  const problems: string[] = [];
  const ident = (what: string, name: unknown) => {
    if (typeof name !== 'string' || !STATE_CHECK_IDENTIFIER.test(name)) problems.push(`${what} ${JSON.stringify(name)} is not a plain identifier`);
  };
  const from = (what: string, f: StateCheckFrom | undefined) => {
    if (!f) return;
    if ('arg' in f) { if (typeof f.arg !== 'string' || !STATE_CHECK_ARG_PATH.test(f.arg)) problems.push(`${what}: argument path ${JSON.stringify(f.arg)} is malformed`); }
    else if ('actor' in f) { if (f.actor !== 'userId') problems.push(`${what}: only actor.userId is supported`); }
    else if (!('const' in f)) problems.push(`${what}: from must be an argument path, actor.userId or a constant`);
  };
  ident('table', decl.table);
  ident('scope', decl.scope);
  if (decl.table === 'workspace_id') problems.push('table may not be workspace_id');
  if (!Array.isArray(decl.target) || decl.target.length === 0) problems.push('target names no column');
  for (const t of decl.target ?? []) { ident('target column', t.column); from(`target ${t.column}`, t.from); if (!t.from) problems.push(`target ${t.column} has no from`); }
  if (!Array.isArray(decl.expect) || decl.expect.length === 0) problems.push('expect is empty');
  const absent = (decl.expect ?? []).filter((e) => e.op === 'absent');
  if (absent.length > 0 && decl.expect.length !== 1) problems.push('absent must be the only expectation');
  for (const e of decl.expect ?? []) {
    const label = `expect ${e.column}:${e.op}`;
    if (e.op !== 'absent') ident('expect column', e.column);
    if (!['eq', 'in', 'is_null', 'not_null', 'json_key_eq', 'absent'].includes(e.op)) problems.push(`${label}: unknown op`);
    if (e.when !== 'present' && e.when !== 'defined') problems.push(`${label}: when must be present or defined`);
    if ((e.op === 'eq' || e.op === 'in' || e.op === 'json_key_eq') && !e.from) problems.push(`${label}: needs from`);
    if (e.op === 'in' && e.from && 'const' in e.from && !Array.isArray(e.from.const)) problems.push(`${label}: in needs a list`);
    if (e.op === 'json_key_eq') {
      if (typeof e.key !== 'string' || !STATE_CHECK_JSON_KEY.test(e.key)) problems.push(`${label}: needs a plain top-level key`);
      // `present` would skip an explicit null, which the handler's `||` merge stores as JSON null.
      if (e.when === 'present') problems.push(`${label}: when 'present' is refused on json_key_eq (C3)`);
    } else if (e.key !== undefined) problems.push(`${label}: key is for json_key_eq only`);
    from(label, e.from);
  }
  if (decl.guard) {
    ident('guard column', decl.guard.column);
    if (typeof decl.guard.arg !== 'string' || !STATE_CHECK_ARG_PATH.test(decl.guard.arg)) problems.push('guard argument path is malformed');
  }
  return problems;
}

type ZodLike = { _def?: { type?: string; typeName?: string; schema?: unknown; in?: unknown; innerType?: unknown }; shape?: Record<string, unknown>; isOptional?: () => boolean; isNullable?: () => boolean };

/** The kind of a zod schema (zod 4 `_def.type`; zod 3 `_def.typeName`). */
const kindOf = (s: ZodLike | undefined): string | undefined => {
  const d = s?._def;
  if (!d) return undefined;
  if (typeof d.type === 'string') return d.type;
  return typeof d.typeName === 'string' ? d.typeName.replace(/^Zod/, '').toLowerCase() : undefined;
};

/** Looks through refinements/transforms (zod 3 ZodEffects, zod 4 pipes) to the schema underneath. */
function unwrapEffects(schema: unknown): ZodLike {
  let s = schema as ZodLike;
  for (let i = 0; i < 10; i += 1) {
    const k = kindOf(s);
    if (k === 'effects') s = s._def!.schema as ZodLike;
    else if (k === 'pipe') s = s._def!.in as ZodLike;
    else break;
  }
  return s;
}

const shapeOf = (s: ZodLike): Record<string, unknown> | undefined =>
  kindOf(s) === 'object' && s.shape && typeof s.shape === 'object' ? s.shape : undefined;

/**
 * E6: whether the input schema REQUIRES a value at `path` (no optional or nullable step on the way). Refinements are
 * looked through; anything that is not a plain object step reads as not required.
 */
export function schemaRequires(schema: unknown, path: string): boolean {
  let cur = unwrapEffects(schema);
  for (const seg of path.split('.')) {
    const shape = shapeOf(cur);
    if (!shape || !Object.prototype.hasOwnProperty.call(shape, seg)) return false;
    const field = shape[seg] as ZodLike;
    if (typeof field?.isOptional !== 'function' || field.isOptional() || (typeof field.isNullable === 'function' && field.isNullable())) return false;
    cur = unwrapEffects(field);
  }
  return true;
}

/** Every optional argument path of an object schema, nested objects included (proof step 0's coverage list). */
export function optionalArgPaths(schema: unknown, prefix = ''): string[] {
  const shape = shapeOf(unwrapEffects(schema));
  if (!shape) return [];
  const out: string[] = [];
  for (const [name, field] of Object.entries(shape)) {
    const path = prefix ? `${prefix}.${name}` : name;
    const f = field as ZodLike;
    if (typeof f.isOptional === 'function' && f.isOptional()) out.push(path);
    let inner: ZodLike = f;
    for (let i = 0; i < 10; i += 1) {
      const k = kindOf(inner);
      if (k === 'optional' || k === 'nullable' || k === 'default') inner = inner._def!.innerType as ZodLike;
      else if (k === 'effects' || k === 'pipe') inner = unwrapEffects(inner);
      else break;
    }
    out.push(...optionalArgPaths(inner, path));
  }
  return out;
}

/** Whether the schema accepts null at `path` (proof step 0: such an argument needs an explicit-null fixture). */
export function schemaAcceptsNullAt(schema: unknown, path: string): boolean {
  let cur = unwrapEffects(schema);
  const segs = path.split('.');
  for (const [i, seg] of segs.entries()) {
    const shape = shapeOf(cur);
    if (!shape || !Object.prototype.hasOwnProperty.call(shape, seg)) return false;
    const field = shape[seg] as ZodLike;
    if (i === segs.length - 1) return typeof field.isNullable === 'function' && field.isNullable();
    let inner: ZodLike = field;
    for (let j = 0; j < 10; j += 1) {
      const k = kindOf(inner);
      if (k === 'optional' || k === 'nullable' || k === 'default') inner = inner._def!.innerType as ZodLike;
      else if (k === 'effects' || k === 'pipe') inner = unwrapEffects(inner);
      else break;
    }
    cur = inner;
  }
  return false;
}

/**
 * Registration-time refusals (E1, E6, J14): a connector may not declare a state check; a declaration must be well
 * formed; a declared guard's argument must be required by the action's input schema.
 */
export function stateCheckRegistrationProblems(definition: {
  name: string; vendor?: string; argsSchema?: unknown; stateCheck?: StateCheckDecl; stateCheckClassBy?: StateCheckClassBy;
}, isConnector: boolean): string[] {
  const decls: Array<[string, StateCheckDecl]> = [];
  if (definition.stateCheck) decls.push([SINGLE_ACTION, definition.stateCheck]);
  if (definition.stateCheckClassBy) {
    if (definition.stateCheck) return [`${definition.name}: declare stateCheck or stateCheckClassBy, not both`];
    const cb = definition.stateCheckClassBy;
    if (typeof cb.arg !== 'string' || !STATE_CHECK_ARG_PATH.test(cb.arg)) return [`${definition.name}: classBy argument path is malformed`];
    if (cb.by !== 'value' && cb.by !== 'presence') return [`${definition.name}: classBy.by must be value or presence`];
    for (const [k, d] of Object.entries(cb.map)) decls.push([`${cb.arg}=${k}`, d]);
  }
  if (decls.length === 0) return [];
  if (isConnector) return [`${definition.name}: a connector tool may not declare a state check`];
  const problems: string[] = [];
  for (const [action, d] of decls) {
    for (const p of stateCheckDeclProblems(d)) problems.push(`${definition.name} [${action}]: ${p}`);
    if (d.guard && !schemaRequires(definition.argsSchema, d.guard.arg)) {
      problems.push(`${definition.name} [${action}]: the guard argument ${d.guard.arg} is not required by the input schema (E6)`);
    }
  }
  return problems;
}

/** C7 / N4: the 2b reply's marker. Declared columns only; it never says the earlier call made the change (E5). */
export const ALREADY_IN_STATE_SCHEMA = z.object({
  alreadyInState: z.literal(true),
  id: z.unknown(),
  revision: z.number().int().optional(),
  fields: z.record(z.string(), z.unknown()),
}).strict();
export type AlreadyInState = z.infer<typeof ALREADY_IN_STATE_SCHEMA>;

/** What the reader answers (section 12.3). The gateway maps a throw or a timeout to `unreadable`. */
export interface StateCheckReading {
  verdict: 'holds' | 'differs';
  /** The target row, declared columns only (id, guard, expect columns); null when there is none. */
  row: Record<string, unknown> | null;
}

/** The reader the gateway calls in Phase 1 (outside any lock) and once after a guarded 409 (row 3b). */
export type StateCheckReader = (input: {
  workspaceId: string;
  userId: string;
  toolName: string;
  actionKey: string;
  decl: StateCheckDecl;
  args: Record<string, unknown>;
}) => Promise<StateCheckReading>;
