/**
 * The sensitive-argument contract (`ToolDefinition.sensitiveArgs`).
 *
 * Some arguments must reach the handler and NOTHING ELSE: the text a
 * computer-use `type` action enters, a one-time code, a password. ToolGateway
 * copies args into many places --- the result the agent loop (and so the model)
 * reads, the audit record, the idempotency record replayed later, the policy
 * check, cap checks, approval requests, error messages. Each copy is a leak.
 *
 * A tool DECLARES which argument paths are sensitive; the gateway enforces it
 * everywhere, uniformly, rather than each tool hiding its own values in its
 * own way:
 *
 *   - every args copy that leaves the handler call carries a placeholder at
 *     those paths (`exposeArgs`);
 *   - every string the gateway returns, records or throws has the declared
 *     values scrubbed out of it (`scrubSensitiveValue` / `scrubSensitiveText`),
 *     because a handler, a policy or an error message can echo a value the
 *     args copies no longer carry.
 *
 * FAIL CLOSED. `appliesTo` narrows the contract per call (e.g. a `select`
 * action's option name is not typed input); only a literal `false` exposes the
 * paths. A throw, `undefined`, or anything else keeps them sensitive.
 *
 * SHAPE-BLIND. The value is hidden whatever it looks like --- this is not
 * credential detection (that is `computer-use/redact.ts`, for what is read OFF
 * a screen); it is a rule about what the caller typed.
 */

export const SENSITIVE_ARG_PLACEHOLDER = '[REDACTED:sensitive_arg]';

export interface SensitiveArgsContract {
  /** Dot-separated paths into the args object, e.g. `'value'`, `'expectedEffect.value'`. */
  readonly paths: readonly string[];
  /**
   * Whether the paths are sensitive for THIS call, given the raw args. Only a
   * literal `false` exposes them; a throw or any other result keeps them hidden.
   */
  readonly appliesTo?: (args: Readonly<Record<string, unknown>>) => boolean;
  /**
   * AT-0b Q2: the paths hold a secret BY DESIGN (a vault write, an audited secret), so GD-4's outbound gate allows a
   * value there, for this tool and exact path only, and audits it by kind and position. Absent: the paths are only
   * redacted, and the gate still scans them (G's P3).
   */
  readonly byDesign?: true;
}

/** Throws on a malformed contract, so a tool cannot register with a guard that silently guards nothing. */
export function validateSensitiveArgsContract(toolName: string, contract: unknown): void {
  if (contract === undefined) return;
  const c = contract as Partial<SensitiveArgsContract> | null;
  const pathsOk = Array.isArray(c?.paths) && c!.paths!.length > 0
    && c!.paths!.every((p) => typeof p === 'string' && p.length > 0 && p.split('.').every((seg) => seg.length > 0));
  if (!c || typeof c !== 'object' || !pathsOk) {
    throw new Error(`${toolName}: sensitiveArgs.paths must be a non-empty array of dot paths`);
  }
  if (c.appliesTo !== undefined && typeof c.appliesTo !== 'function') {
    throw new Error(`${toolName}: sensitiveArgs.appliesTo must be a function when present`);
  }
  if (c.byDesign !== undefined && c.byDesign !== true) {
    throw new Error(`${toolName}: sensitiveArgs.byDesign must be true when present`);
  }
}

export interface SensitiveExposure {
  /** Whether the contract applies to this call (always true when the tool declares one and `appliesTo` did not return `false`). */
  readonly applied: boolean;
  /** Every string form of every value found at a declared path. Scrubbed from everything the gateway exposes. */
  readonly secrets: readonly string[];
  /** A copy of `args` with each declared path replaced by the placeholder. Identity when not applied. */
  expose<T extends Record<string, unknown>>(args: T): T;
}

const NO_EXPOSURE: SensitiveExposure = { applied: false, secrets: [], expose: (args) => args };

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function collectLeaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    out.push(String(value));
  } else if (Array.isArray(value)) {
    for (const v of value) collectLeaves(v, out);
  } else if (isPlainObject(value)) {
    for (const v of Object.values(value)) collectLeaves(v, out);
  }
}

function getPath(args: Record<string, unknown>, path: string): { found: boolean; value: unknown } {
  let cursor: unknown = args;
  for (const seg of path.split('.')) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) return { found: false, value: undefined };
    cursor = cursor[seg];
  }
  return { found: true, value: cursor };
}

/** Copy-on-write replacement of one path; objects along the path are cloned, the input is never mutated. */
function withPlaceholder(args: Record<string, unknown>, segments: string[]): Record<string, unknown> {
  const [head, ...rest] = segments;
  if (!Object.prototype.hasOwnProperty.call(args, head)) return args;
  const copy = { ...args };
  if (rest.length === 0) {
    copy[head] = SENSITIVE_ARG_PLACEHOLDER;
  } else if (isPlainObject(args[head])) {
    copy[head] = withPlaceholder(args[head] as Record<string, unknown>, rest);
  }
  return copy;
}

/**
 * The paths a tool declares sensitive BY DESIGN for this call, for GD-4's audited allow contract. The opposite
 * failure direction from exposure: here a path is a PERMISSION, so `appliesTo` must return a literal `true`; `false`,
 * a throw or anything else grants nothing.
 */
export function declaredSensitivePaths(contract: SensitiveArgsContract | undefined, args: Record<string, unknown>): readonly string[] {
  // A redaction-only declaration grants nothing: the gate still scans those paths (GD-4 P3, outbound-wiring G19).
  if (!contract || contract.byDesign !== true) return [];
  if (contract.appliesTo) {
    try {
      if (contract.appliesTo(args) !== true) return [];
    } catch {
      return [];
    }
  }
  return contract.paths;
}

export function resolveSensitiveExposure(contract: SensitiveArgsContract | undefined, args: Record<string, unknown>): SensitiveExposure {
  if (!contract) return NO_EXPOSURE;
  let applies = true;
  if (contract.appliesTo) {
    try {
      applies = contract.appliesTo(args) !== false;
    } catch {
      applies = true; // an unreadable narrowing is not permission to expose
    }
  }
  if (!applies) return NO_EXPOSURE;

  const secrets: string[] = [];
  for (const path of contract.paths) {
    const { found, value } = getPath(args, path);
    if (found) collectLeaves(value, secrets);
  }
  // Longest first, so a secret that contains another is replaced whole.
  const unique = [...new Set(secrets)].sort((a, b) => b.length - a.length);
  const paths = contract.paths.map((p) => p.split('.'));
  return {
    applied: true,
    secrets: unique,
    expose: <T extends Record<string, unknown>>(input: T): T =>
      paths.reduce<Record<string, unknown>>((acc, segs) => withPlaceholder(acc, segs), input) as T,
  };
}

/**
 * Replaces EVERY exact occurrence of each secret in `text`, whatever its length
 * and whatever surrounds it. Fail closed, deliberately: a short secret (`123`)
 * glued inside other text (`abc123def`) is still an echo of it. The cost is
 * collateral --- a one- or two-character secret also blanks every place those
 * characters occur (refs, numbers, words) --- and a mangled result is the
 * safe way to be wrong. (An earlier version spared 1-3 character secrets
 * embedded in alphanumerics; review rejected it as a leak.)
 */
export function scrubSensitiveText(text: string, secrets: readonly string[]): string {
  const active = secrets.filter((s) => s.length > 0);
  if (active.length === 0) return text;
  // ONE pass over an alternation, longest first: text already replaced is never
  // re-scanned, so a short secret cannot match inside the placeholder itself.
  const pattern = new RegExp(active.map(escapeRegExp).join('|'), 'g');
  return text.replace(pattern, SENSITIVE_ARG_PLACEHOLDER);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deep copy of `value` with every string leaf (and object key) scrubbed, and
 * any number leaf whose digits contain a secret replaced by the placeholder.
 * Non-JSON leaves (functions, class instances) pass through.
 */
export function scrubSensitiveValue<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  // Original -> its SCRUBBED clone. A second reference to the same object (a
  // result that holds one `expectedEffect` object in two places does exactly
  // this) and a cycle both resolve to the clone --- never back to the
  // original, which would hand the unscrubbed object out at its second
  // occurrence. The clone is registered BEFORE its children are walked, so a
  // cycle closes on the clone.
  const clones = new WeakMap<object, unknown>();
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubSensitiveText(v, secrets);
    // Numbers can spell a typed value (`123` typed, `91234` echoed); fail
    // closed on any containment. Booleans cannot, and are left alone ---
    // blanking `performed: true` because the typed text contained an "e"
    // would destroy the result without hiding anything.
    if (typeof v === 'number' || typeof v === 'bigint') {
      return secrets.some((s) => String(v).includes(s)) ? SENSITIVE_ARG_PLACEHOLDER : v;
    }
    if (Array.isArray(v)) {
      if (clones.has(v)) return clones.get(v);
      const out: unknown[] = [];
      clones.set(v, out);
      for (const child of v) out.push(walk(child));
      return out;
    }
    if (isPlainObject(v)) {
      if (clones.has(v)) return clones.get(v);
      const out: Record<string, unknown> = {};
      clones.set(v, out);
      for (const [k, child] of Object.entries(v)) out[scrubSensitiveText(k, secrets)] = walk(child);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** A NEW error whose message, stack and cause text have the secrets scrubbed; name and prototype preserved. */
export function scrubSensitiveError(error: Error, secrets: readonly string[]): Error {
  if (secrets.length === 0) return error;
  const scrubbed = Object.create(Object.getPrototypeOf(error)) as Error & { cause?: unknown };
  Object.defineProperty(scrubbed, 'message', {
    value: scrubSensitiveText(error.message, secrets), enumerable: false, configurable: true, writable: true,
  });
  scrubbed.name = error.name;
  scrubbed.stack = error.stack === undefined ? undefined : scrubSensitiveText(error.stack, secrets);
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) scrubbed.cause = scrubSensitiveText(String(cause), secrets);
  return scrubbed;
}
