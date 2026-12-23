import { createHash } from 'node:crypto';
import { intentKeyFor, type ToolInvocationResult, type ToolSuccessResult } from '../gateway.js';
import type { AuditRecord, RunSurface, ToolDefinition } from '../types.js';
import { DRY_RUN_ARG, DRY_RUN_PLAN } from './dry-run.js';

/**
 * Recipes.
 *
 * A flow that ran **verified** twice for the same structured trigger and the
 * same revision of its approved automation becomes a recipe: an ordered list
 * of tool calls whose arguments are constants, values from the trigger's
 * payload, or values from an earlier step's result. A recipe replays without a
 * model, and every step goes through the run's own tool path, so the gate
 * re-checks the rules and caps on each one. Two failed replays in a row demote it.
 *
 * Where an argument comes from is **declared, never inferred**:
 * - The approved automation (`RecipeDefinition`) declares every argument of
 *   every step: `const`, `slot` (an event path), `step` (an earlier result's
 *   path) or `model`.
 * - When a run resolves a call, the harness fills each declared argument
 *   (`bindDeclaredArgs`). Its value wins over the model's proposal. The
 *   harness returns the call's origin record, which the ledger keeps.
 * - Promotion (`learnRecipe`, `recipeStepsFor`) copies declarations, given
 *   origin records from two verified runs on one revision. Its parameters
 *   hold no argument value, so a constant has exactly one constructor: the
 *   declaration.
 * - A step with a `model` binding, or an argument nobody declared, never
 *   replays.
 * - The revision is part of the key, so an edited automation finds nothing
 *   and goes to the model.
 * - Before the first call, a replay checks every stored argument against the
 *   run's declaration (`binding_mismatch`).
 *
 * Values are compared in three places, each only to report or to refuse,
 * never to decide an origin:
 * - an override (`bindingOverride`);
 * - the ledger check (judge rule 12);
 * - the binding check.
 *
 * Not wired yet:
 * - the run-path hook (decision row 4, `agent.ts`), which calls
 *   `bindDeclaredArgs` before the gate and `find` → `replay`, or the model
 *   path and then `consider` after the ledger terminal;
 * - the ledger's origin fields (`ledger/events.ts`);
 * - lane S's declarations;
 * - the first structured entry point (row 6).
 *
 * Until they exist, `RECIPE_ENGINE_BUILT` is false (`recipes.guard.spec.ts`).
 */

export const MAX_RECIPE_STEPS = 20;
export const MAX_STEP_ARGS = 32;
export const MAX_PATH_DEPTH = 8;
export const MAX_PATH_SEGMENT_CHARS = 100;
export const MAX_TRIGGER_PAYLOAD_BYTES = 65_536;
export const MAX_RECIPE_JSON_BYTES = 32_768;
/** Canonical JSON bytes of an automation definition. */
export const MAX_DEFINITION_BYTES = 65_536;
export const MAX_ORIGIN_REF_CHARS = 512;
export const PROMOTE_AFTER_VERIFIED_RUNS = 2;
export const DEMOTE_AFTER_FAILURES = 2;

const MAX_EVENT_ID_CHARS = 200;
const MAX_TOOL_NAME_CHARS = 200;
/** `canonical`'s own depth limit. */
const MAX_CANONICAL_DEPTH = 64;
const DIGEST = /^[0-9a-f]{64}$/;
const DETAIL_MAX = 500;
const CONNECTOR = /^[a-z][a-z0-9_]{0,39}$/;
const EVENT_TYPE = /^[a-z][a-z0-9_.]{0,79}$/;
const TRIGGER_KEY = /^[a-z][a-z0-9_]{0,39}:[a-z][a-z0-9_.]{0,79}$/;
const DEFINITION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const DEFINITION_REVISION = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INDEX = /^(0|[1-9][0-9]{0,5})$/;
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
/** The gate scopes these again on every call; a recipe never carries them and a definition never declares them. */
const SCOPED_KEYS: ReadonlySet<string> = new Set(['workspaceId', 'workspace_id']);
/**
 * The kernel-only dry-run argument. A plan is single-use, so a plan id is never kept in a recipe, never declared, and
 * carries no origin; a replay plans again before each gated write.
 */
const KERNEL_KEYS: ReadonlySet<string> = new Set([DRY_RUN_ARG]);
/** An argument no recipe keeps and no definition declares: scoped by the gate, or the kernel's own. */
const unrecorded = (key: string): boolean => SCOPED_KEYS.has(key) || KERNEL_KEYS.has(key);
const REDACTED = '[REDACTED';
const BINDING_KINDS: ReadonlySet<string> = new Set(['const', 'slot', 'step', 'model']);
/** The origin ref of an argument no binding filled: an undeclared one, or any argument of an off-plan call. */
const MODEL_REF = 'model';

export class RecipeTriggerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecipeTriggerError';
  }
}

/** A caller passed a key, run id or definition the engine cannot use. A programming error, never a recipe outcome. */
export class RecipeKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecipeKeyError';
  }
}

/** Stored steps or origins that are not valid. Nothing replays or learns from them. */
export class RecipeCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecipeCorruptError';
  }
}

/** A store refused a value for its size (Postgres measures `jsonb::text`, which is longer than canonical JSON). */
export class RecipeTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecipeTooLargeError';
  }
}

export class RecipeNotFoundError extends Error {
  constructor(recipeId: string) {
    super(`recipe ${recipeId} was not found in this workspace`);
    this.name = 'RecipeNotFoundError';
  }
}

// ── Shapes ──────────────────────────────────────────────────────────────────

export interface RecipeTrigger {
  connector: string;
  eventType: string;
  eventId: string;
  payload: Record<string, unknown>;
}

/** Own-property segments; an array index is a decimal string. 1 to 8 segments. */
export type RecipePath = string[];

/** One argument's declared origin. */
export type RecipeBinding =
  /** One whole JSON value, composites included, for every event. */
  | { kind: 'const'; value: unknown }
  /** The event payload at `path`. */
  | { kind: 'slot'; path: RecipePath }
  /** Earlier step `step`'s result value at `path`. */
  | { kind: 'step'; step: number; path: RecipePath }
  /** The model fills it: the step never replays. */
  | { kind: 'model' };
export type RecipeBindingKind = RecipeBinding['kind'];

export interface RecipeDeclaredStep {
  tool: string;
  /** Every argument the harness fills; an argument not here is the model's. */
  bindings: Record<string, RecipeBinding>;
}

/**
 * The approved automation a run was started with, as declarations: its id, its
 * revision (lane S's `planHash`), and per step every argument's binding. A text
 * instruction is not one: it declares nothing, so nothing it runs replays.
 */
export interface RecipeDefinition {
  id: string;
  revision: string;
  steps: RecipeDeclaredStep[];
}

/** Where one argument of one call came from: the binding that filled it (`ref`), or the model. */
export interface RecipeArgOrigin {
  kind: RecipeBindingKind;
  ref: string;
}

/**
 * What the harness records for one call when it resolves its arguments: the
 * extension of `run.tool_call.recorded`. Never an argument value.
 */
export interface RecipeCallOrigins {
  /** Null when the run had no definition. */
  definitionId: string | null;
  definitionRevision: string | null;
  /** The call's index in the run. */
  step: number;
  tool: string;
  /** Every argument the call was made with, except the scoped ones. */
  args: Record<string, RecipeArgOrigin>;
  /** Bound arguments the model proposed another value for; the declared value was written. Sorted. */
  bindingOverride: string[];
}

export type RecipeBindResult =
  | { ok: true; args: Record<string, unknown>; origins: RecipeCallOrigins }
  | { ok: false; reason: 'unresolved'; detail: string };

export interface RecipeKey {
  workspaceId: string;
  surface: RunSurface;
  /** `<connector>:<event type>`. */
  trigger: string;
  definitionId: string;
  definitionRevision: string;
}

/** At replay: a constant, the event's value at a path, or an earlier step's result value at a path. */
export type RecipeArg = { const: unknown } | { slot: RecipePath } | { fromStep: number; path: RecipePath };

export interface RecipeStep {
  tool: string;
  args: Record<string, RecipeArg>;
}

export type RecipeStatus = 'candidate' | 'promoted' | 'demoted';

export interface Recipe {
  id: string;
  workspaceId: string;
  surface: RunSurface;
  trigger: string;
  definitionId: string;
  definitionRevision: string;
  status: 'promoted' | 'demoted';
  steps: RecipeStep[];
  version: number;
  consecutiveFailures: number;
  learnedFromRunIds: string[];
  lastReplayRunId: string | null;
}

/** What a finished run did, as the run-path hook hands it over. */
export interface RunEvidence {
  /** A uuid. */
  runId: string;
  workspaceId: string;
  surface: RunSurface;
  trigger: RecipeTrigger;
  /** `succeeded` = ledger `run.succeeded` = `AgentRunResult.endReason === 'completed'`. */
  terminal: 'succeeded' | 'failed' | 'cancelled';
  /** `AgentRunResult.toolResults`, in call order. */
  calls: ToolInvocationResult[];
  /** The audit records of this run's calls; each call is matched by its intent key. */
  audit: AuditRecord[];
  /** Set when this run was itself a replay: never learned from. */
  recipeId?: string;
  /** The approved definition the run was started with; null when it had none. */
  definition: RecipeDefinition | null;
  /** Per call, in call order: the origin record the harness wrote to the ledger when it resolved the call. */
  origins: RecipeCallOrigins[];
}

export type UnverifiedReason =
  | 'replay_run'
  | 'bad_trigger'
  | 'no_definition'
  | 'bad_definition'
  | 'not_succeeded'
  | 'too_many_steps'
  | 'no_effect'
  | 'call_not_success'
  | 'workspace_mismatch'
  | 'uncorrelated'
  | 'missing_audit'
  | 'approved_call'
  | 'effect_unconfirmed'
  | 'origin_mismatch';

export type RunVerdict = { verified: true } | { verified: false; reason: UnverifiedReason; detail: string };

/** A candidate's memory of its first run: the definition's identity and every call's origins. Never a value. */
export interface RecipeRunOrigins {
  v: 2;
  definitionId: string;
  definitionRevision: string;
  /** `declarationsDigest` of the run's definition: one revision label with other declarations is another definition. */
  declarationsDigest: string;
  calls: { step: number; tool: string; args: Record<string, RecipeArgOrigin> }[];
}

export type LearnRefusal = 'different_definition' | 'off_plan' | 'model_origin' | 'different_origins' | 'redacted' | 'too_large';
export type LearnResult = { ok: true; steps: RecipeStep[] } | { ok: false; reason: LearnRefusal; detail: string };

export interface RecipeReplayEnv {
  /** The run's workspace and surface: a recipe replays only in its own (`replayRecipe` checks both before anything else). */
  workspaceId: string;
  surface: RunSurface;
  /**
   * The run's own tool path. Inside `Agent.run` this is `invokeTool`, which
   * keeps the allowlist, the gate and the ledger events. It must return a
   * failure as a result; a throw propagates and nothing is counted.
   */
  runner: (toolName: string, args: Record<string, unknown>) => Promise<ToolInvocationResult>;
  /** Tool names this run may call. Required: a recipe never runs against an unknown set. */
  allowedTools: ReadonlySet<string>;
  /** The run's tool definitions (`RunTools.list()`). */
  tools: readonly ToolDefinition<any>[];
  /** The run's approved definition: the recipe's revision, and every stored argument must still be what it declares. */
  definition: RecipeDefinition;
}

export type ReplayReason =
  | 'all_confirmed'
  | 'preflight'
  | 'binding_mismatch'
  | 'step_failed'
  | 'step_blocked'
  | 'step_escalated'
  | 'effect_unconfirmed'
  | 'cap'
  | 'approval'
  | 'replayed';

export interface ReplayReport {
  outcome: 'success' | 'failure' | 'invalid';
  reason: ReplayReason;
  detail: string;
  steps: { tool: string; outcome: ToolInvocationResult['outcome'] }[];
  /** Effect steps that returned success with a confirmed proof. */
  effects: number;
  /** True only when no step with an effect was invoked: the run may continue on the model path. */
  fallThrough: boolean;
  results: ToolInvocationResult[];
}

export type CounterEffect = 'reset' | 'increment' | 'none';

export interface RecordReplayResult {
  counted: boolean;
  status: RecipeStatus;
  consecutiveFailures: number;
}

export interface RecipeCandidate {
  id: string;
  origins: RecipeRunOrigins;
  learnedFromRunIds: string[];
}

export interface RecipeStore {
  /** The promoted recipe for the key, or null. */
  find(key: RecipeKey): Promise<Recipe | null>;
  /** The open candidate for the key, or null. */
  candidate(key: RecipeKey): Promise<RecipeCandidate | null>;
  /** A new candidate; null when the key already has one, or a promoted recipe. */
  insertCandidate(key: RecipeKey, origins: RecipeRunOrigins, runId: string): Promise<string | null>;
  /** Replace the candidate's origins, only while it is still the one learned from `expectedRunId`. */
  replaceCandidate(key: RecipeKey, id: string, expectedRunId: string, origins: RecipeRunOrigins, runId: string): Promise<boolean>;
  /** Promote the candidate, only while it is still the one learned from `expectedRunId` and no recipe is promoted for the key. */
  promote(key: RecipeKey, id: string, expectedRunId: string, steps: RecipeStep[], runId: string): Promise<Recipe | null>;
  /** Count one replay run, atomically: a run is counted once; two failures in a row demote. */
  recordReplay(workspaceId: string, recipeId: string, runId: string, effect: 'reset' | 'increment'): Promise<RecordReplayResult>;
}

export type ConsiderResult =
  | { action: 'rejected'; reason: UnverifiedReason | 'too_large'; detail: string }
  /** Verified, but this run cannot become a recipe; nothing was stored. `detail` names the step and argument. */
  | { action: 'refused'; reason: LearnRefusal; detail: string }
  /** `detail`, with `replaced`: the step and argument that keep the flow from becoming a recipe. */
  | { action: 'candidate'; recipeId: string; replaced?: LearnRefusal; detail?: string }
  | { action: 'promoted'; recipe: Recipe }
  | { action: 'unchanged'; reason: 'already_promoted' | 'already_considered' | 'lost_race' };

// ── Helpers ─────────────────────────────────────────────────────────────────

const clip = (text: string) => (text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  isObject(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const hasOwn = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** An own, enumerable property, whatever the key (a `__proto__` key from a model's JSON never reaches a prototype). */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Canonical JSON: sorted keys, `undefined` dropped. Equality of two values is equality of these strings. */
function canonical(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new RangeError('value nested deeper than 64 levels');
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v, depth + 1)).join(',')}]`;
  if (typeof value === 'bigint') return JSON.stringify(`${value}n`);
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k], depth + 1)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function canonicalOrNull(value: unknown): string | null {
  try {
    return canonical(value);
  } catch {
    return null;
  }
}

const NOT_JSON: unique symbol = Symbol('not JSON');
/**
 * A private copy of a JSON value, or `NOT_JSON` (deeper than 64 levels). No getter and no reference the caller holds
 * survives it: replay checks and uses only such copies.
 */
function jsonCopy(value: unknown): unknown {
  const text = canonicalOrNull(value);
  return text === null ? NOT_JSON : JSON.parse(text);
}

function validSegment(s: unknown): s is string {
  return typeof s === 'string' && s.length >= 1 && s.length <= MAX_PATH_SEGMENT_CHARS && !FORBIDDEN_SEGMENTS.has(s);
}

function validPath(path: unknown): path is RecipePath {
  return Array.isArray(path) && path.length >= 1 && path.length <= MAX_PATH_DEPTH && path.every(validSegment);
}

/**
 * Whether `path` is a well-formed recipe path (1 to 8 own-property segments, no `__proto__`, `constructor` or
 * `prototype`). Plans and flow predicates use the same rule a `slot` or `step` binding is held to.
 */
export function isValidRecipePath(path: unknown): path is RecipePath {
  return validPath(path);
}

/** The value at `path` by the same walk a `slot` or `step` binding makes; undefined when any segment is missing. */
export function recipeValueAt(root: unknown, path: RecipePath): unknown {
  return valueAt(root, path);
}

/** The value at `path`, own properties only; undefined when any segment is missing. */
function valueAt(root: unknown, path: RecipePath): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      if (!INDEX.test(segment)) return undefined;
      current = current[Number(segment)];
      continue;
    }
    if (!isObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

/**
 * Whether `canonical(value)` can be at most `max` characters: adds a lower bound of
 * its length (a string's characters + 2 quotes, 1 for any other node, a key's
 * characters + 3) and stops past `max`, without sorting or building anything.
 */
function fitsIn(value: unknown, max: number): boolean {
  let used = 0;
  const walk = (node: unknown, depth: number): boolean => {
    used += typeof node === 'string' ? node.length + 2 : 1;
    if (used > max || depth > MAX_CANONICAL_DEPTH) return false;
    if (typeof node !== 'object' || node === null) return true;
    if (Array.isArray(node)) {
      for (const item of node) if (!walk(item, depth + 1)) return false;
      return true;
    }
    for (const key of Object.keys(node)) {
      const child = (node as Record<string, unknown>)[key];
      if (child === undefined) continue;
      used += key.length + 3;
      if (!walk(child, depth + 1)) return false;
    }
    return true;
  };
  return walk(value, 0);
}

/** `canonical(value) === target`, never building or sorting a value longer than the target. */
function sameValue(value: unknown, target: string): boolean {
  if (value === undefined || !fitsIn(value, target.length)) return false;
  return canonicalOrNull(value) === target;
}

const valueOf = (call: ToolInvocationResult | undefined): unknown => (call && call.outcome === 'success' ? (call as ToolSuccessResult).value : undefined);

/** A tool's own read-back proof in its result, when confirmed. */
function confirmedProof(value: unknown): string | undefined {
  const v = isObject(value) ? value.verification : undefined;
  return isObject(v) && v.status === 'confirmed' && typeof v.proof === 'string' && v.proof.trim() !== '' ? v.proof : undefined;
}

function triggerProblem(t: unknown): string | null {
  if (!isPlainObject(t)) return 'a trigger is an object';
  if (typeof t.connector !== 'string' || !CONNECTOR.test(t.connector)) return 'the trigger connector must match /^[a-z][a-z0-9_]{0,39}$/';
  if (typeof t.eventType !== 'string' || !EVENT_TYPE.test(t.eventType)) return 'the trigger event type must match /^[a-z][a-z0-9_.]{0,79}$/';
  if (typeof t.eventId !== 'string' || t.eventId.length < 1 || t.eventId.length > MAX_EVENT_ID_CHARS || CONTROL.test(t.eventId)) {
    return `the trigger event id must be 1 to ${MAX_EVENT_ID_CHARS} characters with no control characters`;
  }
  if (!isPlainObject(t.payload)) return 'the trigger payload must be a plain object';
  let size: number;
  try {
    size = bytes(canonical(t.payload));
  } catch {
    return 'the trigger payload is not JSON';
  }
  if (size > MAX_TRIGGER_PAYLOAD_BYTES) return `the trigger payload is ${size} bytes; at most ${MAX_TRIGGER_PAYLOAD_BYTES}`;
  return null;
}

function assertKey(workspaceId: unknown, surface: unknown): void {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') throw new RecipeKeyError('a recipe needs a workspace');
  if (surface !== 'operator' && surface !== 'public') throw new RecipeKeyError('a recipe surface is operator or public');
}

function assertRunId(runId: unknown): asserts runId is string {
  if (typeof runId !== 'string' || !UUID.test(runId)) throw new RecipeKeyError('a run id is a uuid');
}

// ── Declarations ────────────────────────────────────────────────────────────

/** null, or why `b` is not a binding of step `step`. */
function bindingProblem(b: unknown, step: number): string | null {
  if (!isPlainObject(b)) return 'a binding is an object';
  const shape = Object.keys(b).sort().join(',');
  switch (b.kind) {
    case 'const':
      return shape === 'kind,value' && b.value !== undefined ? null : 'a const binding is {kind, value} with a value';
    case 'slot':
      return shape === 'kind,path' && validPath(b.path) ? null : 'a slot binding is {kind, path}, with a path of 1 to 8 valid segments';
    case 'step':
      return shape === 'kind,path,step' && typeof b.step === 'number' && Number.isInteger(b.step) && b.step >= 0 && b.step < step && validPath(b.path)
        ? null
        : 'a step binding is {kind, step, path}, naming an earlier step and a path of 1 to 8 valid segments';
    case 'model':
      return shape === 'kind' ? null : 'a model binding is {kind}';
    default:
      return 'a binding kind is const, slot, step or model';
  }
}

/** null, or why `value` is not an automation definition. */
export function recipeDefinitionProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return 'an automation definition is a declaration {id, revision, steps}; a text declares nothing';
  if (!sameList(Object.keys(value).sort(), ['id', 'revision', 'steps'])) return 'an automation definition has exactly id, revision and steps';
  if (typeof value.id !== 'string' || !DEFINITION_ID.test(value.id)) return 'the definition id must match /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/';
  if (typeof value.revision !== 'string' || !DEFINITION_REVISION.test(value.revision)) {
    return 'the definition revision must match /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/';
  }
  const steps = value.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_RECIPE_STEPS) return `a definition declares 1 to ${MAX_RECIPE_STEPS} steps`;
  for (let i = 0; i < steps.length; i += 1) {
    const step: unknown = steps[i];
    const at = `step ${i + 1}`;
    if (!isPlainObject(step) || !sameList(Object.keys(step).sort(), ['bindings', 'tool'])) return `${at} is not {tool, bindings}`;
    if (typeof step.tool !== 'string' || step.tool.length < 1 || step.tool.length > MAX_TOOL_NAME_CHARS) return `${at} has no tool`;
    if (!isPlainObject(step.bindings)) return `${at}: its bindings are not an object`;
    const keys = Object.keys(step.bindings);
    if (keys.length > MAX_STEP_ARGS) return `${at} declares more than ${MAX_STEP_ARGS} arguments`;
    for (const key of keys) {
      if (!validSegment(key) || unrecorded(key)) return `${at}: the argument name ${clip(key).slice(0, 100)} cannot be declared`;
      const problem = bindingProblem(step.bindings[key], i);
      if (problem) return `${at} argument ${key}: ${problem}`;
    }
  }
  let size: number;
  try {
    size = bytes(canonical(value));
  } catch {
    return 'the automation definition is nested deeper than 64 levels';
  }
  if (size > MAX_DEFINITION_BYTES) return `the automation definition is ${size} bytes; at most ${MAX_DEFINITION_BYTES}`;
  return null;
}

/** The definition, validated; a `RecipeKeyError` when it is not one (a caller's error). */
export function parseRecipeDefinition(value: unknown): RecipeDefinition {
  const problem = recipeDefinitionProblem(value);
  if (problem !== null) throw new RecipeKeyError(`not an automation definition: ${problem}`);
  return value as RecipeDefinition;
}

/** sha256 of the canonical declarations: one revision label with other declarations is another definition. */
export function declarationsDigest(definition: RecipeDefinition): string {
  return sha256(canonical(definition.steps));
}

/** The binding a filled argument came from: `<id>@<revision>#<step>.<argument>`. */
export function recipeBindingRef(definition: Pick<RecipeDefinition, 'id' | 'revision'>, step: number, key: string): string {
  return `${definition.id}@${definition.revision}#${step}.${key}`;
}

/** The declared bindings of call `step`, or null when the call is not that step (off-plan) or there is no definition. */
function declaredFor(definition: RecipeDefinition | null, step: number, tool: string): Record<string, RecipeBinding> | null {
  if (definition === null || !Number.isInteger(step) || step < 0 || step >= definition.steps.length) return null;
  return definition.steps[step].tool === tool ? definition.steps[step].bindings : null;
}

/**
 * The harness's fill: call `step`'s arguments, every declared one from its binding, and the call's origin record. The
 * run-path hook calls it in `invokeTool` before the gate, with `step` = the run's count of step calls so far and
 * `earlier` = those calls, sends `args` (never the model's), and writes `origins` to the ledger. An `unresolved`
 * result is a failed call: the gate is not called. The dry-run argument passes through with no origin.
 */
export function bindDeclaredArgs(
  definition: RecipeDefinition | null,
  step: number,
  tool: string,
  proposed: Record<string, unknown>,
  trigger: RecipeTrigger | null,
  earlier: readonly ToolInvocationResult[],
): RecipeBindResult {
  if (definition !== null) parseRecipeDefinition(definition);
  const offeredArgs = isObject(proposed) ? proposed : {};
  const args: Record<string, unknown> = {};
  const origins: Record<string, RecipeArgOrigin> = {};
  const overrides: string[] = [];
  const declared = declaredFor(definition, step, tool);
  const unresolved = (detail: string): RecipeBindResult => ({ ok: false, reason: 'unresolved', detail: clip(detail) });
  if (declared !== null && definition !== null) {
    const name = `step ${step + 1} (${tool})`;
    for (const key of Object.keys(declared).sort()) {
      const b = declared[key];
      const ref = recipeBindingRef(definition, step, key);
      const offered = hasOwn(offeredArgs, key) ? offeredArgs[key] : undefined;
      if (b.kind === 'model') {
        if (offered !== undefined) {
          define(args, key, offered);
          define(origins, key, { kind: 'model', ref });
        }
        continue;
      }
      let value: unknown;
      if (b.kind === 'const') {
        value = JSON.parse(canonical(b.value)) as unknown;
      } else if (b.kind === 'slot') {
        value = trigger === null ? undefined : valueAt(trigger.payload, b.path);
        if (value === undefined) return unresolved(`${name} argument ${key}: the event has no value at ${b.path.join('.')}`);
      } else {
        value = valueAt(valueOf(earlier[b.step]), b.path);
        if (value === undefined) return unresolved(`${name} argument ${key}: step ${b.step + 1}'s result has no value at ${b.path.join('.')}`);
      }
      const text = canonicalOrNull(value);
      if (text === null) return unresolved(`${name} argument ${key}: its value is nested deeper than 64 levels`);
      // The harness value wins; a different proposal is only reported.
      define(args, key, value);
      define(origins, key, { kind: b.kind, ref });
      if (offered !== undefined && canonicalOrNull(offered) !== text) overrides.push(key);
    }
  }
  for (const key of Object.keys(offeredArgs)) {
    const value = offeredArgs[key];
    if (value === undefined || (declared !== null && hasOwn(declared, key))) continue;
    define(args, key, value);
    // The gate scopes these again, and the dry-run argument is the kernel's; they carry no origin.
    if (!unrecorded(key)) define(origins, key, { kind: 'model', ref: MODEL_REF });
  }
  return {
    ok: true,
    args,
    origins: {
      definitionId: definition?.id ?? null,
      definitionRevision: definition?.revision ?? null,
      step,
      tool,
      args: origins,
      bindingOverride: overrides.sort(),
    },
  };
}

// ── Triggers ────────────────────────────────────────────────────────────────

/** `<connector>:<event type>`. */
export function recipeTriggerKey(trigger: RecipeTrigger): string {
  return `${trigger.connector}:${trigger.eventType}`;
}

/**
 * The one way an entry point builds a trigger from a structured event (a door
 * event, a schedule): validated, bounded. The guard spec looks for calls to it.
 */
export function recipeTrigger(connector: string, eventType: string, eventId: string, payload: unknown): RecipeTrigger {
  const trigger = { connector, eventType, eventId, payload };
  const problem = triggerProblem(trigger);
  if (problem) throw new RecipeTriggerError(problem);
  return trigger as RecipeTrigger;
}

/** The replay run's idempotency key: from the event id, so a redelivered event replays its writes once. */
export function recipeRunKey(trigger: RecipeTrigger): string {
  const problem = triggerProblem(trigger);
  if (problem) throw new RecipeTriggerError(problem);
  return `recipe:${trigger.connector}:${trigger.eventType}:${createHash('sha256').update(trigger.eventId).digest('hex').slice(0, 32)}`;
}

// ── Plan calls ───────────────────────────────────────────────

/**
 * A plan call: a write called with `dry_run: 'plan'`. It sends nothing (the connector source only reads, predicts and
 * stores a single-use plan), so it is never a step of a recipe: learning drops it, and a replay makes its own.
 */
export function isRecipePlanCall(call: Pick<ToolInvocationResult, 'args' | 'riskClass'> | undefined): boolean {
  return call !== undefined && call !== null && call.riskClass !== 'read' && isObject(call.args) && call.args[DRY_RUN_ARG] === DRY_RUN_PLAN;
}

/** A run's calls without its plan calls, in order: the calls that are its steps. */
export function recipeStepCalls<T extends Pick<ToolInvocationResult, 'args' | 'riskClass'>>(calls: readonly T[]): T[] {
  return calls.filter((c) => !isRecipePlanCall(c));
}

/** The origin records of the step calls: a record is dropped with its plan call; records that do not line up are kept as they are, for the judge to refuse. */
function stepOrigins(e: Pick<RunEvidence, 'calls' | 'origins'>): unknown {
  const calls: unknown = e.calls;
  const records: unknown = e.origins;
  if (!Array.isArray(calls) || !Array.isArray(records) || records.length !== calls.length) return records;
  return records.filter((_, i) => !isRecipePlanCall(calls[i] as ToolInvocationResult));
}

/** The plan id a plan call returned (`dryRun.id` of its value), or null. */
export function recipePlanIdOf(value: unknown): string | null {
  const id = isObject(value) && isObject(value.dryRun) ? value.dryRun.id : undefined;
  return typeof id === 'string' && id.trim() !== '' ? id : null;
}

// ── Verified runs ───────────────────────────────────────────────────────────

function argEntries(call: ToolInvocationResult): [string, unknown][] {
  return Object.entries(call.args ?? {}).filter(([k, v]) => !unrecorded(k) && v !== undefined);
}

function originShapeOk(o: unknown): o is RecipeArgOrigin {
  return (
    isPlainObject(o) &&
    sameList(Object.keys(o).sort(), ['kind', 'ref']) &&
    typeof o.kind === 'string' &&
    BINDING_KINDS.has(o.kind) &&
    typeof o.ref === 'string' &&
    o.ref.length >= 1 &&
    o.ref.length <= MAX_ORIGIN_REF_CHARS
  );
}

/** null, or why `r` is not an origin record. */
function callOriginsProblem(r: unknown): string | null {
  if (!isPlainObject(r) || !sameList(Object.keys(r).sort(), ['args', 'bindingOverride', 'definitionId', 'definitionRevision', 'step', 'tool'])) {
    return 'its origin record is not {definitionId, definitionRevision, step, tool, args, bindingOverride}';
  }
  if ((r.definitionId !== null && typeof r.definitionId !== 'string') || (r.definitionRevision !== null && typeof r.definitionRevision !== 'string')) {
    return 'its origin record names no definition';
  }
  if (typeof r.step !== 'number' || !Number.isInteger(r.step) || typeof r.tool !== 'string') return 'its origin record has no step or tool';
  if (!isPlainObject(r.args) || !Object.values(r.args).every(originShapeOk)) return 'an argument origin is not {kind, ref}';
  const args = r.args;
  const over = r.bindingOverride;
  if (!Array.isArray(over) || !over.every((k: unknown, j) => typeof k === 'string' && hasOwn(args, k) && (j === 0 || (over[j - 1] as string) < k))) {
    return 'its binding overrides are not a sorted list of its arguments';
  }
  return null;
}

/**
 * Judge rule 12: the ledger's origin records say what the calls did. Values are compared only to refuse; nothing here
 * makes a binding.
 */
function originProblem(e: RunEvidence, definition: RecipeDefinition, calls: readonly ToolInvocationResult[], records: unknown): string | null {
  if (!Array.isArray(records) || records.length !== calls.length) {
    return `the ledger has ${Array.isArray(records) ? records.length : 'no'} origin records for ${calls.length} calls`;
  }
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i];
    const name = `step ${i + 1} (${call.toolName})`;
    const bad = callOriginsProblem(records[i]);
    if (bad !== null) return `${name}: ${bad}`;
    const r = records[i] as RecipeCallOrigins;
    if (r.step !== i || r.tool !== call.toolName) return `${name}: its origin record is for step ${r.step + 1} (${r.tool})`;
    if (r.definitionId !== definition.id || r.definitionRevision !== definition.revision) return `${name}: its origin record names another definition`;
    const keys = argEntries(call)
      .map(([k]) => k)
      .sort();
    if (!sameList(keys, Object.keys(r.args).sort())) return `${name}: its origin record does not list the arguments it was called with`;
    const declared = declaredFor(definition, i, call.toolName);
    for (const key of keys) {
      const o = r.args[key];
      const b = declared !== null && hasOwn(declared, key) ? declared[key] : undefined;
      if (o.kind === 'model') {
        if (b !== undefined && b.kind !== 'model') return `${name} argument ${key}: the definition binds it, so the harness fills it, but the ledger says the model did`;
        continue;
      }
      if (b === undefined || b.kind !== o.kind || o.ref !== recipeBindingRef(definition, i, key)) {
        return `${name} argument ${key}: the ledger names a ${o.kind} binding the definition does not declare`;
      }
      const held = canonicalOrNull(call.args?.[key]);
      // A sensitive value cannot be compared; learning refuses it.
      if (held !== null && held.includes(REDACTED)) continue;
      const expected = b.kind === 'const' ? b.value : b.kind === 'slot' ? valueAt(e.trigger.payload, b.path) : valueAt(valueOf(calls[b.step]), b.path);
      if (held === null || !sameValue(expected, held)) return `${name} argument ${key}: the call did not hold the value its ${b.kind} binding gives`;
    }
  }
  return null;
}

/** Whether a finished run may teach a recipe. The first rule it breaks is the reason. */
export function judgeVerifiedRun(e: RunEvidence): RunVerdict {
  const no = (reason: UnverifiedReason, detail: string): RunVerdict => ({ verified: false, reason, detail: clip(detail) });
  if (e.recipeId !== undefined) return no('replay_run', `this run replayed recipe ${e.recipeId}; a replay is never learned from`);
  const problem = triggerProblem(e.trigger);
  if (problem) return no('bad_trigger', problem);
  if (e.definition === null || e.definition === undefined) {
    return no('no_definition', 'the run declared no bindings (a text instruction declares none): nothing it ran replays');
  }
  const badDefinition = recipeDefinitionProblem(e.definition);
  if (badDefinition) return no('bad_definition', badDefinition);
  if (e.terminal !== 'succeeded') return no('not_succeeded', `the run ended ${String(e.terminal)}`);
  const all = Array.isArray(e.calls) ? e.calls : [];
  // Plan calls sent nothing and a plan is single-use, so they are dropped; every call must still have succeeded.
  const calls = recipeStepCalls(all);
  if (calls.length > MAX_RECIPE_STEPS) return no('too_many_steps', `${calls.length} calls; a recipe has at most ${MAX_RECIPE_STEPS} steps`);
  const notDone = all.find((c) => c?.outcome !== 'success');
  if (notDone) return no('call_not_success', `${String(notDone?.toolName)} was ${String(notDone?.outcome)}`);
  const foreign = all.find((c) => c.workspaceId !== e.workspaceId);
  if (foreign) return no('workspace_mismatch', `${foreign.toolName} ran for another workspace`);
  if (!calls.some((c) => c.riskClass !== 'read')) return no('no_effect', 'the run changed nothing, so there is nothing to replay');
  const runKey = calls[0].idempotencyKey;
  if (typeof runKey !== 'string' || runKey === '' || all.some((c) => c.idempotencyKey !== runKey)) {
    return no('uncorrelated', "every call needs the run's one idempotency key, so its audit record can be found");
  }
  const unused = Array.isArray(e.audit) ? [...e.audit] : [];
  for (const call of calls) {
    const intent = intentKeyFor(runKey, call.toolName, call.args ?? {});
    const at = unused.findIndex(
      (a) => a?.intentKey === intent && a.toolName === call.toolName && a.workspaceId === e.workspaceId && a.outcome === 'success',
    );
    if (at < 0) return no('missing_audit', `${call.toolName} has no audit record for this run`);
    const [record] = unused.splice(at, 1);
    if (record.authority?.approvalId !== undefined) {
      return no('approved_call', `${call.toolName} ran under approval ${record.authority.approvalId}; a recipe never replays an approved step`);
    }
    if (call.riskClass !== 'read') {
      const audited = record.policy?.verification;
      const auditConfirmed =
        record.policy?.decision === 'allowed' && audited?.status === 'confirmed' && typeof audited.proof === 'string' && audited.proof.trim() !== '';
      if (!auditConfirmed || confirmedProof(valueOf(call)) === undefined) {
        return no('effect_unconfirmed', `${call.toolName} has no confirmed read-back with a proof in its audit record and its result`);
      }
    }
  }
  const mismatch = originProblem(e, e.definition, calls, stepOrigins(e));
  if (mismatch !== null) return no('origin_mismatch', mismatch);
  return { verified: true };
}

// ── Learning: origins and declarations only ─────────────────────────────────

/** The first argument whose exposed value is sensitive, as `step i (tool) argument k`, or null. */
function sensitiveArgument(calls: readonly ToolInvocationResult[]): string | null {
  for (let i = 0; i < calls.length; i += 1) {
    const entries = argEntries(calls[i]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, value] of entries) {
      if (canonicalOrNull(value)?.includes(REDACTED)) return `step ${i + 1} (${calls[i].toolName}) argument ${key}`;
    }
  }
  return null;
}

/** A verified run's origins, for learning: the definition's identity and each call's origins. No value is copied. */
export function recipeRunOrigins(e: RunEvidence): RecipeRunOrigins {
  const definition = parseRecipeDefinition(e.definition);
  return {
    v: 2,
    definitionId: definition.id,
    definitionRevision: definition.revision,
    declarationsDigest: declarationsDigest(definition),
    calls: (stepOrigins(e) as RecipeCallOrigins[]).map((r) => {
      const args: Record<string, RecipeArgOrigin> = {};
      for (const key of Object.keys(r.args)) define(args, key, { kind: r.args[key].kind, ref: r.args[key].ref });
      return { step: r.step, tool: r.tool, args };
    }),
  };
}

const learnRefused = (reason: LearnRefusal, detail: string): LearnResult => ({ ok: false, reason, detail: clip(detail) });

/**
 * The recipe one run's origins give under `definition`, or why the run cannot be a recipe. Every argument is copied
 * from its declaration. Nothing here can see an argument value.
 */
export function recipeStepsFor(origins: RecipeRunOrigins, definition: RecipeDefinition): LearnResult {
  if (origins.definitionId !== definition.id || origins.definitionRevision !== definition.revision) {
    return learnRefused('different_definition', `the run ran ${origins.definitionId}@${origins.definitionRevision}; the definition is ${definition.id}@${definition.revision}`);
  }
  if (origins.declarationsDigest !== declarationsDigest(definition)) {
    return learnRefused('different_definition', `the run ran other declarations under the same revision ${definition.id}@${definition.revision}`);
  }
  const calls = origins.calls;
  if (calls.length !== definition.steps.length) {
    return learnRefused('off_plan', `the run made ${calls.length} calls; the definition declares ${definition.steps.length} steps`);
  }
  const steps: RecipeStep[] = [];
  for (let i = 0; i < calls.length; i += 1) {
    const declared = definition.steps[i];
    const call = calls[i];
    if (call.step !== i || call.tool !== declared.tool) {
      return learnRefused('off_plan', `call ${i + 1} is ${call.tool}; step ${i + 1} of the definition declares ${declared.tool}`);
    }
    const name = `step ${i + 1} (${declared.tool})`;
    const args: Record<string, RecipeArg> = {};
    for (const key of Object.keys(declared.bindings).sort()) {
      const b = declared.bindings[key];
      if (b.kind === 'model') return learnRefused('model_origin', `${name} argument ${key} is filled by the model: the step cannot replay`);
      const o = hasOwn(call.args, key) ? call.args[key] : undefined;
      if (o === undefined || o.kind !== b.kind || o.ref !== recipeBindingRef(definition, i, key)) {
        return learnRefused('different_origins', `${name} argument ${key}: the run's ledger does not record its ${b.kind} binding`);
      }
      if (b.kind === 'const') {
        const text = canonical(b.value);
        if (text.includes(REDACTED)) return learnRefused('redacted', `${name} argument ${key} declares a sensitive value, which a recipe never keeps`);
        args[key] = { const: JSON.parse(text) as unknown };
      } else if (b.kind === 'slot') {
        args[key] = { slot: [...b.path] };
      } else {
        args[key] = { fromStep: b.step, path: [...b.path] };
      }
    }
    for (const key of Object.keys(call.args).sort()) {
      if (hasOwn(declared.bindings, key)) continue;
      if (call.args[key].kind === 'model') return learnRefused('model_origin', `${name} argument ${key} is not declared: the model filled it, so the step cannot replay`);
      return learnRefused('different_origins', `${name} argument ${key} is not declared, but the run's ledger names a ${call.args[key].kind} binding`);
    }
    steps.push({ tool: declared.tool, args });
  }
  if (bytes(canonical(steps)) > MAX_RECIPE_JSON_BYTES) return learnRefused('too_large', `the recipe is larger than ${MAX_RECIPE_JSON_BYTES} bytes`);
  return { ok: true, steps };
}

/** The first step and argument whose origins differ between two runs, or null. */
function originsDiffer(first: RecipeRunOrigins['calls'], second: RecipeRunOrigins['calls']): string | null {
  if (first.length !== second.length) return `the first run made ${first.length} calls; this one ${second.length}`;
  for (let i = 0; i < first.length; i += 1) {
    const [a, b] = [first[i], second[i]];
    if (a.step !== b.step || a.tool !== b.tool) return `call ${i + 1} was ${a.tool} in the first run and ${b.tool} in this one`;
    const keys = [...new Set([...Object.keys(a.args), ...Object.keys(b.args)])].sort();
    for (const key of keys) {
      const [x, y] = [hasOwn(a.args, key) ? a.args[key] : undefined, hasOwn(b.args, key) ? b.args[key] : undefined];
      if (x?.kind !== y?.kind || x?.ref !== y?.ref) {
        return `step ${i + 1} (${b.tool}) argument ${key}: the first run recorded ${x ? x.kind : 'nothing'}, this one ${y ? y.kind : 'nothing'}`;
      }
    }
  }
  return null;
}

/**
 * The recipe two verified runs give: both on the definition's id, revision and declarations, with the same origins;
 * then the declarations copied. Its parameters hold no argument value (T-1).
 */
export function learnRecipe(first: RecipeRunOrigins, second: RecipeRunOrigins, definition: RecipeDefinition): LearnResult {
  if (first.definitionId !== definition.id || first.definitionRevision !== definition.revision || first.declarationsDigest !== declarationsDigest(definition)) {
    return learnRefused(
      'different_definition',
      `the first run ran ${first.definitionId}@${first.definitionRevision}${first.definitionRevision === definition.revision ? ' with other declarations' : ''}; this one ${definition.id}@${definition.revision}`,
    );
  }
  const differs = originsDiffer(first.calls, second.calls);
  if (differs !== null) return learnRefused('different_origins', differs);
  return recipeStepsFor(second, definition);
}

/** A slot, or a reference to step `fromStep` < `step`. */
function isSource(value: unknown, step: number): value is { slot: RecipePath } | { fromStep: number; path: RecipePath } {
  if (!isPlainObject(value)) return false;
  const shape = Object.keys(value).sort().join(',');
  if (shape === 'slot') return validPath(value.slot);
  const from = value.fromStep;
  return shape === 'fromStep,path' && typeof from === 'number' && Number.isInteger(from) && from >= 0 && from < step && validPath(value.path);
}

/** Stored steps, validated before anything replays from them. */
export function parseRecipeSteps(value: unknown): RecipeStep[] {
  const corrupt = (detail: string) => new RecipeCorruptError(`stored recipe steps are invalid: ${detail}`);
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_RECIPE_STEPS) throw corrupt(`1 to ${MAX_RECIPE_STEPS} steps`);
  value.forEach((step: unknown, i) => {
    if (!isPlainObject(step) || !sameList(Object.keys(step).sort(), ['args', 'tool'])) throw corrupt(`step ${i + 1} is not {tool, args}`);
    if (typeof step.tool !== 'string' || step.tool.length < 1 || step.tool.length > MAX_TOOL_NAME_CHARS) throw corrupt(`step ${i + 1} has no tool`);
    if (!isPlainObject(step.args) || Object.keys(step.args).length > MAX_STEP_ARGS) throw corrupt(`step ${i + 1} arguments`);
    for (const [key, arg] of Object.entries(step.args)) {
      if (!validSegment(key) || unrecorded(key)) throw corrupt(`step ${i + 1} argument name ${key}`);
      const shape = isPlainObject(arg) ? Object.keys(arg).sort().join(',') : '';
      if (shape === 'const') continue;
      if (isSource(arg, i)) continue;
      throw corrupt(`step ${i + 1} argument ${key} is not a constant, a payload slot or an earlier step's value`);
    }
  });
  if (bytes(canonical(value)) > MAX_RECIPE_JSON_BYTES) throw corrupt(`larger than ${MAX_RECIPE_JSON_BYTES} bytes`);
  return value as RecipeStep[];
}

/** A stored candidate's origins, validated before anything learns from them. */
export function parseRecipeRunOrigins(value: unknown): RecipeRunOrigins {
  const corrupt = (detail: string) => new RecipeCorruptError(`stored recipe origins are invalid: ${detail}`);
  if (!isPlainObject(value) || !sameList(Object.keys(value).sort(), ['calls', 'declarationsDigest', 'definitionId', 'definitionRevision', 'v']) || value.v !== 2) {
    throw corrupt('not {v: 2, definitionId, definitionRevision, declarationsDigest, calls}');
  }
  if (typeof value.definitionId !== 'string' || !DEFINITION_ID.test(value.definitionId)) throw corrupt('definition id');
  if (typeof value.definitionRevision !== 'string' || !DEFINITION_REVISION.test(value.definitionRevision)) throw corrupt('definition revision');
  if (typeof value.declarationsDigest !== 'string' || !DIGEST.test(value.declarationsDigest)) throw corrupt('declarations digest');
  const calls = value.calls;
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > MAX_RECIPE_STEPS) throw corrupt(`1 to ${MAX_RECIPE_STEPS} calls`);
  calls.forEach((call: unknown, i) => {
    if (!isPlainObject(call) || !sameList(Object.keys(call).sort(), ['args', 'step', 'tool'])) throw corrupt(`call ${i + 1} is not {step, tool, args}`);
    if (call.step !== i) throw corrupt(`call ${i + 1} step`);
    if (typeof call.tool !== 'string' || call.tool.length < 1 || call.tool.length > MAX_TOOL_NAME_CHARS) throw corrupt(`call ${i + 1} tool`);
    if (!isPlainObject(call.args) || Object.keys(call.args).length > MAX_STEP_ARGS) throw corrupt(`call ${i + 1} arguments`);
    for (const [key, origin] of Object.entries(call.args)) {
      if (!validSegment(key) || unrecorded(key)) throw corrupt(`call ${i + 1} argument name`);
      if (!originShapeOk(origin)) throw corrupt(`call ${i + 1} argument ${key} is not {kind, ref}`);
    }
  });
  return value as unknown as RecipeRunOrigins;
}

// ── Pre-flight and replay ───────────────────────────────────────────────────

type Resolved = { args: Record<string, unknown> } | { missing: string };

/**
 * A step's arguments. `results` are the earlier steps' results; `null` in
 * pre-flight, where only the event is known: an argument only an earlier
 * result can give is left out.
 */
function resolveArgs(step: RecipeStep, trigger: RecipeTrigger, results: readonly ToolInvocationResult[] | null): Resolved {
  const args: Record<string, unknown> = {};
  for (const [key, arg] of Object.entries(step.args)) {
    if ('const' in arg) {
      if (arg.const === undefined) return { missing: `${key} (constant)` };
      args[key] = arg.const;
      continue;
    }
    if ('slot' in arg) {
      const value = valueAt(trigger.payload, arg.slot);
      if (value === undefined) return { missing: `${key} (event ${arg.slot.join('.')})` };
      args[key] = value;
      continue;
    }
    if (results === null) continue;
    const value = valueAt(valueOf(results[arg.fromStep]), arg.path);
    if (value === undefined) return { missing: `${key} (step ${arg.fromStep + 1} ${arg.path.join('.')})` };
    args[key] = value;
  }
  return { args };
}

const argKind = (arg: RecipeArg): string => ('const' in arg ? 'constant' : 'slot' in arg ? 'slot' : 'step reference');

/**
 * The binding check: every stored argument of every step is what the run's definition declares, a constant by the
 * digest of its canonical value. null, or the first mismatch.
 */
function bindingMismatch(steps: readonly RecipeStep[], definition: RecipeDefinition): string | null {
  if (steps.length !== definition.steps.length) return `the recipe has ${steps.length} steps; the definition declares ${definition.steps.length}`;
  for (const [i, step] of steps.entries()) {
    const declared = definition.steps[i];
    const name = `step ${i + 1} (${step.tool})`;
    if (declared.tool !== step.tool) return `${name}: the definition declares ${declared.tool}`;
    const keys = Object.keys(step.args).sort();
    if (!sameList(keys, Object.keys(declared.bindings).sort())) return `${name}: its arguments are not the declared ones`;
    for (const key of keys) {
      const arg = step.args[key];
      const b = declared.bindings[key];
      const stored = canonicalOrNull('const' in arg ? arg.const : undefined);
      const same =
        b.kind === 'const'
          ? 'const' in arg && stored !== null && sha256(stored) === sha256(canonical(b.value))
          : b.kind === 'slot'
            ? 'slot' in arg && sameList(arg.slot, b.path)
            : b.kind === 'step'
              ? 'fromStep' in arg && arg.fromStep === b.step && sameList(arg.path, b.path)
              : false;
      if (!same) return `${name} argument ${key}: the recipe's ${argKind(arg)} is not the definition's ${b.kind} binding`;
    }
  }
  return null;
}

/**
 * The check before each call: the arguments about to be sent for `step` are exactly what the declaration gives for
 * this event and these earlier results, a value by the digest of its canonical text. null, or the first mismatch,
 * naming the step and argument. It only refuses.
 */
export function replayCallMismatch(
  definition: RecipeDefinition,
  step: number,
  tool: string,
  args: Record<string, unknown>,
  trigger: RecipeTrigger,
  results: readonly ToolInvocationResult[],
): string | null {
  const declared = definition.steps[step];
  const name = `step ${step + 1} (${tool})`;
  if (declared === undefined || declared.tool !== tool) return `${name}: the definition declares ${declared?.tool ?? 'no such step'}`;
  const keys = Object.keys(args).sort();
  if (!sameList(keys, Object.keys(declared.bindings).sort())) return `${name}: the arguments about to be sent are not the declared ones`;
  for (const key of keys) {
    const b = declared.bindings[key];
    const want = b.kind === 'const' ? b.value : b.kind === 'slot' ? valueAt(trigger.payload, b.path) : b.kind === 'step' ? valueAt(valueOf(results[b.step]), b.path) : undefined;
    const sent = canonicalOrNull(args[key]);
    const expected = want === undefined ? null : canonicalOrNull(want);
    if (sent === null || expected === null || sha256(sent) !== sha256(expected)) {
      return `${name} argument ${key}: the value about to be sent is not what its ${b.kind} binding gives`;
    }
  }
  return null;
}

/** Everything that can be checked before the first call. */
export function preflightRecipe(
  recipe: Recipe,
  trigger: RecipeTrigger,
  env: Pick<RecipeReplayEnv, 'allowedTools' | 'tools' | 'definition'>,
): { ok: true } | { ok: false; reason: 'preflight' | 'binding_mismatch'; detail: string } {
  const fail = (detail: string, reason: 'preflight' | 'binding_mismatch' = 'preflight') => ({ ok: false as const, reason, detail: clip(detail) });
  if (recipe.status !== 'promoted') return fail(`recipe ${recipe.id} is ${recipe.status}`);
  const problem = triggerProblem(trigger);
  if (problem) return fail(problem);
  if (recipeTriggerKey(trigger) !== recipe.trigger) return fail(`the recipe is for ${recipe.trigger}; the event is ${recipeTriggerKey(trigger)}`);
  let steps: RecipeStep[];
  try {
    steps = parseRecipeSteps(recipe.steps);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (typeof env.allowedTools?.has !== 'function') return fail('no allowed tool set: a recipe never runs against an unknown set');
  const badDefinition = recipeDefinitionProblem(env.definition);
  if (badDefinition !== null) return fail(`the run's automation definition: ${badDefinition}`);
  if (env.definition.id !== recipe.definitionId || env.definition.revision !== recipe.definitionRevision) {
    return fail(`the recipe is for ${recipe.definitionId}@${recipe.definitionRevision}; the run's definition is ${env.definition.id}@${env.definition.revision}`);
  }
  const mismatch = bindingMismatch(steps, env.definition);
  if (mismatch !== null) return fail(mismatch, 'binding_mismatch');
  const definitions = new Map((env.tools ?? []).map((t) => [t.name, t]));
  for (const [i, step] of steps.entries()) {
    if (!env.allowedTools.has(step.tool)) return fail(`step ${i + 1}: ${step.tool} is not allowed in this run`);
    const definition = definitions.get(step.tool);
    if (!definition) return fail(`step ${i + 1}: ${step.tool} is not available in this run`);
    // Every step's event values, before any call.
    const known = resolveArgs(step, trigger, null);
    if ('missing' in known) return fail(`step ${i + 1}: the event has no value for ${known.missing}`);
    // An argument only an earlier result can give exists after the earlier steps ran; the gate validates the step then.
    if (Object.keys(known.args).length < Object.keys(step.args).length) continue;
    const args = definition.argsScoping === 'external' ? known.args : { ...known.args, workspaceId: recipe.workspaceId, workspace_id: recipe.workspaceId };
    if (!definition.argsSchema.safeParse(args).success) return fail(`step ${i + 1}: the arguments no longer fit ${step.tool}'s schema`);
  }
  return { ok: true };
}

/**
 * Run a promoted recipe for one event through `env.runner`, step by step, without a model. Stops at the first step
 * that does not succeed. It copies the recipe's steps, the definition and the event before checking them, and reads
 * only the copies after.
 */
export async function replayRecipe(recipe: Recipe, trigger: RecipeTrigger, env: RecipeReplayEnv): Promise<ReplayReport> {
  // The run says whose it is and where it runs; a recipe of another workspace or surface never replays in it.
  assertKey(env.workspaceId, env.surface);
  if (recipe.workspaceId !== env.workspaceId) {
    throw new RecipeKeyError(`recipe ${recipe.id} does not belong to this run's workspace`);
  }
  if (recipe.surface !== env.surface) {
    throw new RecipeKeyError(`recipe ${recipe.id} is for the ${recipe.surface} surface; this run's is ${env.surface}`);
  }
  // Copied first, then checked: a caller that changes its recipe, definition or event while a step awaits changes nothing sent (VERDICT-6 finding 1).
  const copiedDefinition = jsonCopy(env.definition);
  if (copiedDefinition === NOT_JSON) throw new RecipeKeyError(`the run's automation definition is not JSON within ${MAX_CANONICAL_DEPTH} levels`);
  const definition = parseRecipeDefinition(copiedDefinition);
  const copiedSteps = jsonCopy(recipe.steps);
  const copiedPayload = isPlainObject(trigger) ? jsonCopy(trigger.payload) : undefined;
  const pinned: Recipe = { ...recipe, steps: copiedSteps as RecipeStep[] };
  // A trigger that is not an object is left as it is: pre-flight refuses it.
  const event = (isPlainObject(trigger) ? { ...trigger, payload: copiedPayload } : trigger) as RecipeTrigger;
  // The run says which automation it runs, at which revision: a recipe of another revision never replays.
  if (definition.id !== pinned.definitionId || definition.revision !== pinned.definitionRevision) {
    throw new RecipeKeyError(
      `recipe ${pinned.id} is for ${pinned.definitionId}@${pinned.definitionRevision}; this run's definition is ${definition.id}@${definition.revision}`,
    );
  }
  const steps: ReplayReport['steps'] = [];
  const results: ToolInvocationResult[] = [];
  let effects = 0;
  let effectInvoked = false;
  const report = (outcome: ReplayReport['outcome'], reason: ReplayReason, detail: string): ReplayReport => ({
    outcome,
    reason,
    detail: clip(detail),
    steps,
    effects,
    fallThrough: !effectInvoked,
    results,
  });
  /** The report for a call that did not succeed (a write, or the plan before it). */
  const stepStopped = (result: ToolInvocationResult, name: string): ReplayReport => {
    if (result.outcome === 'replayed') return report('invalid', 'replayed', `${name} was already done for this event; nothing new happened`);
    if (result.outcome === 'blocked') return report('failure', 'step_blocked', `${name} was refused: ${String((result as { reason?: unknown }).reason)}`);
    if (result.outcome === 'escalated') {
      return (result as { escalation?: unknown }).escalation === 'cap'
        ? report('invalid', 'cap', `${name} reached a cap; a person was asked`)
        : report('failure', 'step_escalated', `${name} escalated: ${String((result as { error?: unknown }).error)}`);
    }
    const failed = result as { approval?: unknown; approvalReason?: unknown; error?: unknown };
    if (failed.approval !== undefined || failed.approvalReason !== undefined) return report('invalid', 'approval', `${name} needs a person's approval`);
    return report('failure', 'step_failed', `${name} failed: ${String(failed.error)}`);
  };
  if (copiedSteps === NOT_JSON) return report('failure', 'preflight', `the recipe's steps are not JSON within ${MAX_CANONICAL_DEPTH} levels`);
  if (copiedPayload === NOT_JSON) return report('failure', 'preflight', 'the trigger payload is not JSON');
  const pre = preflightRecipe(pinned, event, { allowedTools: env.allowedTools, tools: env.tools, definition });
  // `=== false`, not `!pre.ok`: apps/backend-api compiles this file under strict:false, where truthiness does not narrow.
  if (pre.ok === false) return report('failure', pre.reason, pre.detail);
  const definitions = new Map(env.tools.map((t) => [t.name, t]));
  for (const [i, step] of pinned.steps.entries()) {
    const tool = definitions.get(step.tool);
    if (!env.allowedTools.has(step.tool) || !tool) return report('failure', 'preflight', `step ${i + 1}: ${step.tool} is not allowed in this run`);
    const resolved = resolveArgs(step, event, results);
    if ('missing' in resolved) return report('failure', 'step_failed', `step ${i + 1}: no value for ${resolved.missing}`);
    // The runner gets its own copy, checked against the pinned declaration just before the call.
    const args = jsonCopy(resolved.args) as Record<string, unknown>;
    const mismatch = replayCallMismatch(definition, i, step.tool, args, event, results);
    if (mismatch !== null) return report('failure', 'binding_mismatch', mismatch);
    const effect = tool.riskClass !== 'read';
    const name = `step ${i + 1} (${step.tool})`;
    let sendArgs = args;
    // The write step is invoked from here on (its plan goes through the gate too): no fall-through to the model after it.
    if (effect) effectInvoked = true;
    if (effect && tool.dryRunGated === true) {
      // A gated write is planned first, through the same runner, with the same arguments; the plan sends nothing and
      // is single-use, so a recipe never keeps a plan id and each replay makes its own.
      const planned = await env.runner(step.tool, { ...jsonCopy(args) as Record<string, unknown>, [DRY_RUN_ARG]: DRY_RUN_PLAN });
      if (planned.outcome !== 'success' && planned.outcome !== 'replayed') {
        results.push(planned);
        steps.push({ tool: step.tool, outcome: planned.outcome });
        return stepStopped(planned, `${name} (its plan)`);
      }
      const planId = recipePlanIdOf((planned as ToolSuccessResult).value);
      if (planId === null) {
        results.push(planned);
        steps.push({ tool: step.tool, outcome: planned.outcome });
        return report('failure', 'step_failed', `${name}: its plan returned no plan id; the write was not sent`);
      }
      sendArgs = { ...jsonCopy(args) as Record<string, unknown>, [DRY_RUN_ARG]: planId };
    }
    const result = await env.runner(step.tool, sendArgs);
    results.push(result);
    steps.push({ tool: step.tool, outcome: result.outcome });
    if (result.outcome === 'success') {
      if (!effect) continue;
      if (confirmedProof((result as ToolSuccessResult).value) === undefined) {
        return report('failure', 'effect_unconfirmed', `${name} returned no confirmed read-back`);
      }
      effects += 1;
      continue;
    }
    return stepStopped(result, name);
  }
  return report('success', 'all_confirmed', `${pinned.steps.length} steps, ${effects} confirmed effects`);
}

/** Success resets the count, a failure adds one, anything that is not the recipe's doing changes nothing. */
export function replayCounterEffect(report: ReplayReport): CounterEffect {
  if (report.outcome === 'success') return 'reset';
  if (report.outcome === 'failure') return 'increment';
  return 'none';
}

// ── The book ────────────────────────────────────────────────────────────────

const TOO_LARGE = Symbol('too large');

/** A store call, with a size refusal as `TOO_LARGE` instead of an exception. */
async function sized<T>(work: () => Promise<T>): Promise<T | typeof TOO_LARGE> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RecipeTooLargeError) return TOO_LARGE;
    throw error;
  }
}

export class RecipeBook {
  constructor(private readonly store: RecipeStore) {}

  /** Learn from a finished run: a first learnable verified run opens a candidate, a second one with the same origins promotes it. */
  async consider(e: RunEvidence): Promise<ConsiderResult> {
    assertKey(e.workspaceId, e.surface);
    assertRunId(e.runId);
    const verdict = judgeVerifiedRun(e);
    if (verdict.verified === false) return { action: 'rejected', reason: verdict.reason, detail: verdict.detail };
    const sensitive = sensitiveArgument(recipeStepCalls(e.calls));
    if (sensitive !== null) return { action: 'refused', reason: 'redacted', detail: clip(`${sensitive} holds a sensitive value, which a recipe never keeps`) };
    const definition = e.definition as RecipeDefinition;
    const origins = recipeRunOrigins(e);
    const alone = recipeStepsFor(origins, definition);
    if (alone.ok === false) return { action: 'refused', reason: alone.reason, detail: alone.detail };
    if (bytes(canonical(origins)) > MAX_RECIPE_JSON_BYTES) {
      return { action: 'rejected', reason: 'too_large', detail: `the run's origins are larger than ${MAX_RECIPE_JSON_BYTES} bytes` };
    }
    const key: RecipeKey = {
      workspaceId: e.workspaceId,
      surface: e.surface,
      trigger: recipeTriggerKey(e.trigger),
      definitionId: definition.id,
      definitionRevision: definition.revision,
    };
    const tooLarge: ConsiderResult = { action: 'rejected', reason: 'too_large', detail: `the store refused the run's origins for their size (at most ${MAX_RECIPE_JSON_BYTES} bytes)` };
    // A lost race re-reads once: another writer opened or promoted the key meanwhile.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (await this.store.find(key)) return { action: 'unchanged', reason: 'already_promoted' };
      const open = await this.store.candidate(key);
      if (!open) {
        const id = await sized(() => this.store.insertCandidate(key, origins, e.runId));
        if (id === TOO_LARGE) return tooLarge;
        if (id) return { action: 'candidate', recipeId: id };
        continue;
      }
      if (open.learnedFromRunIds.includes(e.runId)) return { action: 'unchanged', reason: 'already_considered' };
      // A candidate holds one run; this is the second (PROMOTE_AFTER_VERIFIED_RUNS).
      const expected = open.learnedFromRunIds[0];
      const learned = learnRecipe(open.origins, origins, definition);
      let refusal: LearnRefusal | null = null;
      let detail = '';
      if (learned.ok === true) {
        const recipe = await sized(() => this.store.promote(key, open.id, expected, learned.steps, e.runId));
        // The store measures size its own way; a refusal there is the same as the library's.
        if (recipe === TOO_LARGE) {
          refusal = 'too_large';
          detail = `the store refused the recipe for its size (at most ${MAX_RECIPE_JSON_BYTES} bytes)`;
        } else if (recipe) return { action: 'promoted', recipe };
      } else {
        refusal = learned.reason;
        detail = learned.detail;
      }
      if (refusal !== null) {
        const replaced = await sized(() => this.store.replaceCandidate(key, open.id, expected, origins, e.runId));
        if (replaced === TOO_LARGE) return tooLarge;
        // The refusal names the step and argument that keep the two runs from becoming a recipe.
        if (replaced) return { action: 'candidate', recipeId: open.id, replaced: refusal, detail };
      }
    }
    return { action: 'unchanged', reason: 'lost_race' };
  }

  /**
   * The promoted recipe for this event and this revision of the automation, in
   * this workspace and surface, or null. A run without a definition never replays.
   */
  async find(workspaceId: string, surface: RunSurface, trigger: RecipeTrigger, definition: RecipeDefinition | null): Promise<Recipe | null> {
    assertKey(workspaceId, surface);
    const problem = triggerProblem(trigger);
    if (problem) throw new RecipeTriggerError(problem);
    if (definition === null) return null;
    const d = parseRecipeDefinition(definition);
    return this.store.find({ workspaceId, surface, trigger: recipeTriggerKey(trigger), definitionId: d.id, definitionRevision: d.revision });
  }

  /** Replay a recipe for one event and count the outcome. */
  async replay(
    input: { recipe: Recipe; trigger: RecipeTrigger; runId: string } & RecipeReplayEnv,
  ): Promise<ReplayReport & { record: RecordReplayResult | null }> {
    assertRunId(input.runId);
    // What is counted is fixed before the await: the recipe and run this replay was asked for.
    const { workspaceId, id } = input.recipe;
    const runId = input.runId;
    // replayRecipe refuses a recipe of another workspace, surface or revision than the run's, before any call.
    const report = await replayRecipe(input.recipe, input.trigger, input);
    const effect = replayCounterEffect(report);
    const record = effect === 'none' ? null : await this.store.recordReplay(workspaceId, id, runId, effect);
    return { ...report, record };
  }
}

// ── In-memory store ─────────────────────────────────────────────────────────

interface MemoryRow {
  id: string;
  workspaceId: string;
  surface: RunSurface;
  trigger: string;
  definitionId: string;
  definitionRevision: string;
  status: RecipeStatus;
  steps: RecipeStep[] | null;
  origins: RecipeRunOrigins | null;
  consecutiveFailures: number;
  lastReplayRunId: string | null;
  learnedFromRunIds: string[];
  version: number;
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** For tests and the kit's library probes: the same rules as the Postgres store, keyed by workspace like its RLS policy. */
export class InMemoryRecipeStore implements RecipeStore {
  readonly rows: MemoryRow[] = [];

  private matches(row: MemoryRow, key: RecipeKey): boolean {
    return (
      row.workspaceId === key.workspaceId &&
      row.surface === key.surface &&
      row.trigger === key.trigger &&
      row.definitionId === key.definitionId &&
      row.definitionRevision === key.definitionRevision
    );
  }

  private recipeOf(row: MemoryRow): Recipe {
    return copy({
      id: row.id,
      workspaceId: row.workspaceId,
      surface: row.surface,
      trigger: row.trigger,
      definitionId: row.definitionId,
      definitionRevision: row.definitionRevision,
      status: row.status as Recipe['status'],
      steps: parseRecipeSteps(row.steps),
      version: row.version,
      consecutiveFailures: row.consecutiveFailures,
      learnedFromRunIds: row.learnedFromRunIds,
      lastReplayRunId: row.lastReplayRunId,
    });
  }

  private check(key: RecipeKey): void {
    assertKey(key.workspaceId, key.surface);
    if (!TRIGGER_KEY.test(key.trigger)) throw new RecipeKeyError('a recipe trigger is <connector>:<event type>');
    if (typeof key.definitionId !== 'string' || !DEFINITION_ID.test(key.definitionId)) throw new RecipeKeyError('a recipe needs its definition id');
    if (typeof key.definitionRevision !== 'string' || !DEFINITION_REVISION.test(key.definitionRevision)) throw new RecipeKeyError('a recipe needs its definition revision');
  }

  async find(key: RecipeKey): Promise<Recipe | null> {
    this.check(key);
    const row = this.rows.find((r) => this.matches(r, key) && r.status === 'promoted');
    return row ? this.recipeOf(row) : null;
  }

  async candidate(key: RecipeKey): Promise<RecipeCandidate | null> {
    this.check(key);
    const row = this.rows.find((r) => this.matches(r, key) && r.status === 'candidate');
    if (!row) return null;
    const open = copy({ id: row.id, origins: row.origins, learnedFromRunIds: row.learnedFromRunIds });
    return { ...open, origins: parseRecipeRunOrigins(open.origins) };
  }

  async insertCandidate(key: RecipeKey, origins: RecipeRunOrigins, runId: string): Promise<string | null> {
    this.check(key);
    assertRunId(runId);
    // One open candidate per key, and none beside a promoted recipe.
    if (this.rows.some((r) => this.matches(r, key) && (r.status === 'candidate' || r.status === 'promoted'))) return null;
    const id = `00000000-0000-4000-8000-${(this.rows.length + 1).toString().padStart(12, '0')}`;
    this.rows.push({
      id,
      ...key,
      status: 'candidate',
      steps: null,
      origins: copy(origins),
      consecutiveFailures: 0,
      lastReplayRunId: null,
      learnedFromRunIds: [runId],
      version: 1,
    });
    return id;
  }

  async replaceCandidate(key: RecipeKey, id: string, expectedRunId: string, origins: RecipeRunOrigins, runId: string): Promise<boolean> {
    this.check(key);
    assertRunId(runId);
    const row = this.rows.find((r) => r.id === id && this.matches(r, key) && r.status === 'candidate' && sameList(r.learnedFromRunIds, [expectedRunId]));
    if (!row) return false;
    Object.assign(row, { origins: copy(origins), learnedFromRunIds: [runId] });
    return true;
  }

  async promote(key: RecipeKey, id: string, expectedRunId: string, steps: RecipeStep[], runId: string): Promise<Recipe | null> {
    this.check(key);
    assertRunId(runId);
    parseRecipeSteps(steps);
    const row = this.rows.find((r) => r.id === id && this.matches(r, key) && r.status === 'candidate' && sameList(r.learnedFromRunIds, [expectedRunId]));
    if (!row || this.rows.some((r) => this.matches(r, key) && r.status === 'promoted')) return null;
    const demoted = this.rows.filter((r) => this.matches(r, key) && r.status === 'demoted').map((r) => r.version);
    Object.assign(row, {
      status: 'promoted',
      steps: copy(steps),
      origins: null,
      learnedFromRunIds: [...row.learnedFromRunIds, runId],
      version: 1 + Math.max(0, ...demoted),
    });
    return this.recipeOf(row);
  }

  async recordReplay(workspaceId: string, recipeId: string, runId: string, effect: 'reset' | 'increment'): Promise<RecordReplayResult> {
    assertRunId(runId);
    const row = this.rows.find((r) => r.id === recipeId && r.workspaceId === workspaceId);
    if (!row) throw new RecipeNotFoundError(recipeId);
    if (row.status !== 'promoted' || row.lastReplayRunId === runId) {
      return { counted: false, status: row.status, consecutiveFailures: row.consecutiveFailures };
    }
    row.lastReplayRunId = runId;
    if (effect === 'reset') {
      row.consecutiveFailures = 0;
    } else {
      row.consecutiveFailures += 1;
      if (row.consecutiveFailures >= DEMOTE_AFTER_FAILURES) row.status = 'demoted';
    }
    return { counted: true, status: row.status, consecutiveFailures: row.consecutiveFailures };
  }
}
