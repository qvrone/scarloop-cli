/**
 * Argument provenance (R1, gaps 2 and 5; bar evals/lanes/K/bd085490a2/BAR.md).
 *
 * A write tool's contract marks which arguments name an existing object
 * (`ref`), a person a message or payment goes to (`recipient`), or money
 * (`amount`). Types cannot tell a real id from an invented or injected one, so
 * before a write is dispatched the agent asks: did every `ref` value appear in
 * something the run actually saw — the user's turn, an earlier tool result, a
 * world fact, a recipe binding or the run's own ids? If not, the call is
 * `UNGROUNDED_ARG`: in shadow mode it is recorded and still runs, in enforce
 * mode it is refused with a hint to look the id up with a read tool first.
 *
 * What does NOT ground a value: the system prompt, the `[memory]` block, the
 * model's own turns, tool schemas, and a sibling call's result in the same
 * step (all calls of one step were written before any result existed). An id
 * held only in memory is refused until looked up; that is the item's accepted
 * trade-off.
 *
 * `recipient` and `amount` are marked and validated here but never refused in this phase.
 */

export type ArgRole = 'ref' | 'recipient' | 'url' | 'channel' | 'amount' | 'free';
/** Argument path → role. Paths: */
export type ArgRoles = Readonly<Record<string, ArgRole>>;
export type ArgProvenanceMode = 'off' | 'shadow' | 'enforce';
export type ProvenanceSource = 'user' | 'tool_result' | 'world' | 'recipe' | 'run_context';

export const ARG_ROLES: readonly ArgRole[] = ['ref', 'recipient', 'url', 'channel', 'amount', 'free'];
export const UNGROUNDED_ARG = 'UNGROUNDED_ARG';
/** The blocked result's code (enforce) and the ledger code on a call that ran anyway (shadow). */
export const UNGROUNDED_ARG_CODE = 'ungrounded_arg';
export const UNGROUNDED_ARG_SHADOW_CODE = 'ungrounded_arg_shadow';

export const MAX_ARG_ROLES = 32;
export const MAX_ROLE_PATH_CHARS = 200;
export const MAX_ROLE_PATH_DEPTH = 8;
/** Observed text kept per run; text past this is dropped (and refs only it would ground are refused). */
export const MAX_OBSERVED_CHARS = 4_000_000;
/** Values read from one path (array elements); the extras count as ungrounded. */
export const MAX_VALUES_PER_PATH = 100;

/** What `onUngroundedArg` receives: argument PATHS, never their values. */
export interface UngroundedArgFinding {
  workspaceId: string;
  runId: string | null;
  toolName: string;
  mode: 'shadow' | 'enforce';
  paths: string[];
}

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*(\[\])?$/;

export class ArgRolesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgRolesError';
  }
}

/** Throws when `roles` is not a well-formed role map. `where` names the tool in the message. */
export function validateArgRoles(where: string, roles: unknown): asserts roles is ArgRoles {
  if (roles === null || typeof roles !== 'object' || Array.isArray(roles)) {
    throw new ArgRolesError(`${where}: argRoles must be an object of argument path to role`);
  }
  const entries = Object.entries(roles as Record<string, unknown>);
  if (entries.length > MAX_ARG_ROLES) throw new ArgRolesError(`${where}: ${entries.length} argRoles; at most ${MAX_ARG_ROLES}`);
  for (const [path, role] of entries) {
    if (!ARG_ROLES.includes(role as ArgRole)) throw new ArgRolesError(`${where}: argRoles.${path} has unknown role ${String(role)}`);
    const segments = path.split('.');
    if (path.length === 0 || path.length > MAX_ROLE_PATH_CHARS || segments.length > MAX_ROLE_PATH_DEPTH
      || !segments.every((s) => SEGMENT.test(s))) {
      throw new ArgRolesError(`${where}: argRoles path ${JSON.stringify(path)} is not a path (a, a.b, a[], a[].b)`);
    }
  }
}

/** Only exact 'enforce' or 'off' change the mode; anything else, including unset, is 'shadow'. */
export function argProvenanceModeOf(raw: string | undefined): ArgProvenanceMode {
  return raw === 'enforce' || raw === 'off' ? raw : 'shadow';
}

/** Every value at `path` in `args` (arrays fanned out by `[]`). Missing → none. */
export function valuesAtPath(args: Record<string, unknown>, path: string): unknown[] {
  let current: unknown[] = [args];
  for (const segment of path.split('.')) {
    const many = segment.endsWith('[]');
    const key = many ? segment.slice(0, -2) : segment;
    const next: unknown[] = [];
    for (const node of current) {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      const value = (node as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (many) {
        if (Array.isArray(value)) next.push(...value);
        else next.push(value);
      } else next.push(value);
    }
    current = next;
  }
  return current;
}

/** The comparable form of a ref value, or null when it cannot be grounded at all (fails closed). */
export function normalised(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

const isAlnum = (ch: string | undefined): boolean => ch !== undefined && /[a-z0-9]/.test(ch);

/** `needle` occurs in `haystack` with no letter or digit directly either side (the U1 rule). */
function containsToken(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    if (!isAlnum(haystack[at - 1]) && !isAlnum(haystack[at + needle.length])) return true;
    from = at + 1;
  }
}

/** Characters that always continue an address (email local part, host, path, query): never a boundary. */
// Unicode-aware: any letter, mark or digit in any script, and either half of a surrogate pair (astral characters),
// continues an address, so a cut next to `é` or `४` is not a boundary. Fails closed.
const ADDRESS_JOINER = /[\p{L}\p{M}\p{N}\uD800-\uDFFF_%+\-@/~=&]/u;
const isAddressWord = (ch: string | undefined): boolean => ch !== undefined && /[\p{L}\p{M}\p{N}\uD800-\uDFFF]/u.test(ch);
/** Characters that continue an address only when an address character follows them (`a.b`, `host:8080`, `?q`, `#x`); otherwise sentence punctuation. */
const ADDRESS_SOFT = /[.:?#]/;
const isJoiner = (ch: string | undefined): boolean => ch !== undefined && ADDRESS_JOINER.test(ch);
const continuesAfter = (text: string, i: number): boolean =>
  isJoiner(text[i]) || (text[i] !== undefined && ADDRESS_SOFT.test(text[i]) && isAddressWord(text[i + 1]));
// A leading ':' is a scheme label (`mailto:`, `tel:`), not part of the address it introduces.
const continuesBefore = (text: string, i: number): boolean =>
  isJoiner(text[i]) || (text[i] !== undefined && text[i] !== ':' && ADDRESS_SOFT.test(text[i]) && isAddressWord(text[i - 1]));

/** `scheme://host/` or `host/`: a URL's host and the one '/' that starts its path. */
const HOST_PREFIX = /^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/$/;
/** The part of the address (up to the previous whitespace, quote or bracket) that comes before index `at`. */
function addressPrefix(text: string, at: number): string {
  let start = at;
  while (start > 0 && !/[\s"'<>()[\]{},;]/.test(text[start - 1]!)) {
    start -= 1;
    // Longer than any host prefix: no match (fail closed), and the walk stays bounded.
    if (at - start > 300) return '';
  }
  return text.slice(start, at);
}

/**
 * `needle` occurs in `haystack` as a WHOLE address: what sits either side cannot continue it. Unlike `containsToken`,
 * '.', '-', '/', '@' and the like join, so a truncated part of what was written (`acme.com` of `bob@acme.com`,
 * `bob@x.com` of `alice.bob@x.com`, `acme/web` of `acme/web-private`) does not match. A trailing sentence '.', ':' or
 * '?' (followed by a space or the end) is not part of the address.
 *
 * One exception: a joined path target (`owner/repo`, not a URL) may sit as whole path segments inside a URL the owner
 * typed, so `acme/web` is named by `https://github.com/acme/web/issues`: it must be the FIRST path segments right
 * after the host, followed by a '/' or an end. `acme/web-old`, `com/acme` (cut mid-segment) and `web/issues` (a later
 * slice of the path, a different repository) still do not match.
 */
export function containsWholeAddress(haystack: string, needle: string): boolean {
  if (needle === '') return false;
  const pathTarget = needle.includes('/') && !needle.includes('://') && !needle.startsWith('/') && !needle.endsWith('/');
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const end = at + needle.length;
    if (!continuesBefore(haystack, at - 1) && !continuesAfter(haystack, end)) return true;
    if (pathTarget && (haystack[end] === '/' || !continuesAfter(haystack, end)) && HOST_PREFIX.test(addressPrefix(haystack, at))) return true;
    from = at + 1;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** Which call of which tool returned third-party content (tool names and call ids, never values). */
export interface TaintSource {
  toolName: string;
  callId: string;
}

/**
 * Where a value came from. The first clean source that holds it wins; `tainted` means it appeared ONLY in results of
 * untrusted tools; `none` that the run never saw it (the model produced it).
 */
export type ArgOrigin = 'user' | 'world' | 'recipe' | 'run_context' | 'tool_result' | 'tainted' | 'none';

const CLEAN_ORDER: readonly ProvenanceSource[] = ['user', 'world', 'recipe', 'run_context', 'tool_result'];

interface ObservedEntry {
  source: ProvenanceSource;
  text: string;
  taint?: TaintSource;
}

/**
 * What one run has seen from a grounding source, lower-cased. In memory only,
 * for the life of the run; nothing here is persisted or reported.
 *
 * Each text keeps its source, and a tool result from an untrusted tool keeps the tool and call that returned it, so
 * an outbound target can be told apart as user-given, looked up cleanly, or present only in third-party text.
 */
export class ObservedValues {
  private readonly entries: ObservedEntry[] = [];
  private chars = 0;
  /** Characters dropped past `MAX_OBSERVED_CHARS`. */
  dropped = 0;

  /** A string is kept as is; anything else is kept as its JSON. `taint`: the untrusted call it came from. */
  observe(source: ProvenanceSource, value: unknown, taint?: TaintSource): void {
    if (value === null || value === undefined) return;
    const text = (typeof value === 'string' ? value : safeJson(value)).toLowerCase();
    if (!text) return;
    if (this.chars + text.length > MAX_OBSERVED_CHARS) {
      this.dropped += text.length;
      return;
    }
    this.chars += text.length;
    this.entries.push(taint ? { source, text, taint: { toolName: taint.toolName, callId: taint.callId } } : { source, text });
  }

  /** Seen anywhere the run may ground on (a tainted result still grounds a `ref`). */
  has(value: string): boolean {
    return this.entries.some((entry) => containsToken(entry.text, value));
  }

  /**
   * The origin of one normalised value, and the untrusted calls that held it when it is `tainted`. A value the user
   * or a clean read repeats is clean however many third-party texts also hold it (span-level un-taint).
   */
  originOf(value: string): { origin: ArgOrigin; sources: TaintSource[] } {
    const holding = this.entries.filter((entry) => containsToken(entry.text, value));
    for (const source of CLEAN_ORDER) {
      if (holding.some((entry) => entry.source === source && !entry.taint)) return { origin: source, sources: [] };
    }
    const sources = holding.filter((entry) => entry.taint).map((entry) => entry.taint!);
    return sources.length > 0 ? { origin: 'tainted', sources } : { origin: 'none', sources: [] };
  }

  /** `untrustedSeen`: the untrusted calls whose results this run has read. */
  untrustedSources(): TaintSource[] {
    return this.entries.filter((entry) => entry.taint).map((entry) => entry.taint!);
  }

  /** The value occurs as a whole address (`containsWholeAddress`), not as a truncated part of a longer one. */
  hasWholeAddress(value: string): boolean {
    return this.entries.some((entry) => containsWholeAddress(entry.text, value));
  }

  get size(): number {
    return this.chars;
  }
}

/**
 * The `ref` paths of a call whose value the run never observed. Empty: the
 * call is grounded (or has no refs). `recipient`, `amount` and `free` are not
 * checked in this phase.
 */
export function ungroundedRefPaths(roles: ArgRoles | undefined, args: Record<string, unknown>, observed: ObservedValues): string[] {
  if (!roles) return [];
  const out: string[] = [];
  for (const [path, role] of Object.entries(roles)) {
    if (role !== 'ref') continue;
    const values = valuesAtPath(args, path);
    if (values.length > MAX_VALUES_PER_PATH) {
      out.push(path);
      continue;
    }
    for (const value of values) {
      const key = normalised(value);
      if (key === null || !observed.has(key)) {
        out.push(path);
        break;
      }
    }
  }
  return out;
}

/** What the model is told when enforce refuses the call. Paths only, never values. */
export function ungroundedArgReason(paths: readonly string[]): string {
  return `${UNGROUNDED_ARG}: ${paths.join(', ')} never appeared in this conversation or an earlier tool result. `
    + 'Look it up with a read tool first, then retry.';
}
