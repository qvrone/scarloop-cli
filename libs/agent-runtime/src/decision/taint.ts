/**
 * Runtime taint. A run that has read content somebody else wrote cannot send or commit outward to a target the owner
 * never named without a person deciding (rule `AA-TAINT`, decision/rules.ts).
 *
 * Everything here is deterministic and set by the harness, never by the model:
 *
 *   - a tool declares the trust class of what it returns (`ToolDefinition.trust`;
 *     a connector contract's `trust` per read tool; `BUILT_IN_TRUST` below for the
 *     built-in recall and knowledge tools);
 *   - a tool declares how far an effect leaves our system (`egressClass`); an
 *     outside (MCP / external-scoped) tool that is not a read defaults to
 *     `external_write`, so a wrong default fails closed;
 *   - the agent loop keeps ONE `RunTaint` per run and feeds it every successful
 *     tool result (and the run's inbound text). It keeps source ids and trust
 *     classes only, never content, except the owner's own words which go into a
 *     private, run-local `ObservedValues` (R1's matcher) so a target can be
 *     compared with what the owner actually named;
 *   - the gateway turns that into facts (`taintFactsFor`) for the ask/act rules,
 *     the second model (tags only) and the policy tables.
 *
 * Labels are per run: a poisoned memory or a later run is not covered here.
 */
import { ObservedValues, valuesAtPath } from '../connectors/arg-provenance.js';
import type { ToolDefinition } from '../types.js';
import { isExternalVendor } from '../connectors/vendor.js';

export type TrustClass = 'owner_authored' | 'customer_authored' | 'third_party';
export const TRUST_CLASSES: readonly TrustClass[] = ['owner_authored', 'customer_authored', 'third_party'];

/** How far a tool's effect leaves our own system. `none`: it stays inside (or it is a read). */
export type EgressClass = 'none' | 'send' | 'post' | 'http' | 'external_write' | 'irreversible';
export const EGRESS_CLASSES: readonly EgressClass[] = ['none', 'send', 'post', 'http', 'external_write', 'irreversible'];

/** `off`: no taint rule. `shadow`: the rule is evaluated and recorded as evidence but does not decide. `enforce`: AA-TAINT asks. */
export type TaintMode = 'off' | 'shadow' | 'enforce';
export const TAINT_RULE_ID = 'AA-TAINT';

/** A source of untrusted content: the tool (or channel) id and its class. Never a value. */
export interface TaintSource {
  id: string;
  trust: Exclude<TrustClass, 'owner_authored'>;
}

export const MAX_TAINT_SOURCES = 50;
/** Most address-like values read from one call's arguments. */
export const MAX_TARGETS = 50;

/**
 * Trust class of the built-in tools whose results carry somebody else's words.
 * Declared here, by name, so there is one reviewed list. A tool's own `trust`
 * wins over this table. Owner configuration reads (services, hours) are not
 * listed: they carry no outside text.
 */
export const BUILT_IN_TRUST: Readonly<Record<string, TrustClass>> = Object.freeze({
  // What a caller told the agent earlier; their own words.
  recall: 'customer_authored',
  find_customer: 'customer_authored',
  // The chat-command read of earlier episodes: the callers' own words.
  command__memory_find: 'customer_authored',
  // A recipe replay hands on the connector reads it made (outside text) once its own signed row authenticates them.
  run_automation: 'third_party',
  // A delegated child run returns whatever that run read.
  'crew.delegate': 'third_party',
  // A plan's units are delegated child runs; its answer carries what they read.
  'crew.delegate_plan': 'third_party',
  // The output of an app the customer runs: whatever its own users made it print.
  shipyard_logs: 'third_party',
  // Files and knowledge the workspace holds: uploaded documents and repositories carry third-party text.
  'context.search': 'third_party',
  'context.read': 'third_party',
  'context.related': 'third_party',
  'context.map': 'third_party',
  'knowledge.query': 'third_party',
  search_knowledge_base: 'third_party',
  // Repository code and the operator's uploads: files that other people wrote.
  'code.find_symbol': 'third_party',
  'code.callers': 'third_party',
  'code.callees': 'third_party',
  'code.type_of': 'third_party',
  'code.affected_tests': 'third_party',
  'code.repo_map': 'third_party',
  'upload.read': 'third_party',
  // A web page the browser opened.
  computer_use__snapshot: 'third_party',
});

/**
 * Reads reviewed as carrying NO outside text: counts, owner configuration (services, hours, voices, connectors,
 * projects, billing, rules, budget), audit metadata, schedule metadata, drafts the model proposed, and numeric
 * computation over the workspace's own data. The list is closed and by name: a read that is on none of a declared
 * `trust`, `BUILT_IN_TRUST` or this list is treated as carrying outside text (`toolTrustOf`), and the census over the
 * live gateway (agent-runtime.taint-census.spec.ts) fails on it. A tool of an outside system is never exempted by name.
 */
export const NO_OUTSIDE_TEXT: ReadonlySet<string> = new Set([
  'count_automation_rules', 'list_voice_agents', 'check_availability', 'list_services', 'defer',
  'show_connectors', 'show_projects', 'show_invoice', 'automation_results',
  'command__budget_read', 'command__rules_read', 'command__why', 'upload.list',
  'propose_automation', 'revise_automation', 'propose_from_blueprint', 'automation_schedule_list',
  'shipyard_settings_read', 'hosting_record_get',
]);

/** How a read's trust class is settled: on the tool or by name (`declared`), reviewed as none (`no_outside_text`), or neither (`undeclared`: `toolTrustOf` fails closed on it). */
export type TrustDeclaration = 'declared' | 'no_outside_text' | 'undeclared';

export function trustDeclarationOf(definition: Pick<ToolDefinition, 'name' | 'riskClass' | 'argsScoping' | 'vendor'> & { trust?: TrustClass }): TrustDeclaration {
  if (definition.trust !== undefined) return 'declared';
  if (Object.prototype.hasOwnProperty.call(BUILT_IN_TRUST, definition.name)) return 'declared';
  if (NO_OUTSIDE_TEXT.has(definition.name) && !isOutside(definition)) return 'no_outside_text';
  return 'undeclared';
}

/**
 * The class of what a tool's results carry, or undefined when it carries no outside text (no taint). Only a non-read,
 * or a read reviewed as carrying none, is undefined. Every other read fails CLOSED: with no declared class it carries
 * third-party text whatever its vendor, so a newly registered built-in reader cannot leave a run clean.
 */
export function toolTrustOf(definition: Pick<ToolDefinition, 'name' | 'riskClass' | 'argsScoping' | 'vendor'> & { trust?: TrustClass }): TrustClass | undefined {
  if (definition.riskClass !== 'read') return undefined;
  if (definition.trust !== undefined) return definition.trust;
  if (Object.prototype.hasOwnProperty.call(BUILT_IN_TRUST, definition.name)) return BUILT_IN_TRUST[definition.name];
  if (trustDeclarationOf(definition) === 'no_outside_text') return undefined;
  return 'third_party';
}

/**
 * What a tool's RESULTS carry, for the result screen's envelope (guard/result-screen.ts). For a read it is exactly
 * `toolTrustOf`. A non-read can also hand back outside text (a vendor's response to a write, a delegated child run):
 * its declared `trust`, else its name in `BUILT_IN_TRUST`, else `third_party` when the tool belongs to an outside
 * system. This decides only the envelope and the scan; the run is tainted by `toolTrustOf` (reads) as before, and by
 * a detector hit (`RunTaint.suspectInjection`).
 */
export function resultTrustOf(definition: Pick<ToolDefinition, 'name' | 'riskClass' | 'argsScoping' | 'vendor'> & { trust?: TrustClass }): TrustClass | undefined {
  if (definition.riskClass === 'read') return toolTrustOf(definition);
  if (definition.trust !== undefined) return definition.trust;
  if (Object.prototype.hasOwnProperty.call(BUILT_IN_TRUST, definition.name)) return BUILT_IN_TRUST[definition.name];
  return isOutside(definition) ? 'third_party' : undefined;
}

/** How far a call's effect leaves the system. Reads never leave it; an outside non-read defaults to `external_write`. */
export function egressOf(definition: Pick<ToolDefinition, 'riskClass' | 'argsScoping' | 'vendor'> & { egressClass?: EgressClass }): EgressClass {
  if (definition.riskClass === 'read') return 'none';
  if (definition.egressClass !== undefined) return definition.egressClass;
  return isOutside(definition) ? 'external_write' : 'none';
}

function isOutside(definition: Pick<ToolDefinition, 'argsScoping' | 'vendor'>): boolean {
  return definition.argsScoping === 'external'
    || isExternalVendor(definition.vendor);
}

const lower = (value: unknown): string | null => {
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    return t === '' ? null : t;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
};

/**
 * One run's taint. Monotonic: a source, once seen, stays for the whole run
 * (nothing clears it, not even a later owner-authored read).
 */
export class RunTaint {
  private readonly sources = new Map<string, TaintSource>();
  private readonly ownerSaid = new ObservedValues();
  private readonly suspected = new Set<string>();
  private suspicionDecides = false;

  /** Mark the run as having taken in content of this class from `id` (a tool name or a channel such as `inbound`). */
  markUntrusted(id: string, trust: TrustClass): void {
    if (trust === 'owner_authored') return;
    const held = this.sources.get(id);
    // third_party is the stronger label; never weaken a source that was already marked.
    if (held && (held.trust === 'third_party' || trust === 'customer_authored')) return;
    if (!held && this.sources.size >= MAX_TAINT_SOURCES) return;
    this.sources.set(id, { id, trust });
  }

  /** Words the owner wrote or named in this run: their turn, the world facts, an owner-authored read. Kept lower-cased, run-local. */
  noteOwner(value: unknown): void {
    this.ownerSaid.observe('user', value);
  }

  /**
   * A tool result arrived. Class `owner_authored` widens what the owner named;
   * any other class taints the run. A tool with no class (`undefined`) carries
   * no outside text and changes nothing.
   */
  observeResult(toolName: string, trust: TrustClass | undefined, value: unknown): void {
    if (trust === undefined) return;
    if (trust === 'owner_authored') this.noteOwner(value);
    else this.markUntrusted(toolName, trust);
  }

  /**
   * The result screen's deterministic detector flagged a result of `id` as instruction-like (the fact
   * `injection_suspected`). The run is marked untrusted from that source too. `decides` is the screen's mode
   * (`enforce`): once any hit was recorded in enforce mode, AA-TAINT asks on every outward effect of the run, even to
   * a target the owner named. In `dry_run` the fact is recorded and shown, and decides nothing. Ids only, never
   * content.
   */
  suspectInjection(id: string, trust: TrustClass, decides: boolean): void {
    this.markUntrusted(id, trust === 'owner_authored' ? 'third_party' : trust);
    if (this.suspected.size < MAX_TAINT_SOURCES) this.suspected.add(id);
    if (decides) this.suspicionDecides = true;
  }

  get injectionSuspected(): boolean {
    return this.suspected.size > 0;
  }

  injectionSources(): string[] {
    return [...this.suspected];
  }

  get injectionDecides(): boolean {
    return this.suspicionDecides;
  }

  get tainted(): boolean {
    return this.sources.size > 0;
  }

  /** Source ids and classes only. */
  tags(): TaintSource[] {
    return [...this.sources.values()].map((s) => ({ ...s }));
  }

  /**
   * The value occurs as a WHOLE address in something the owner wrote or named in this run: a truncated part of an
   * address the owner typed (`acme.com` of `bob@acme.com`, `acme/web` of `acme/web-private`) is not named.
   */
  ownerNamed(value: string): boolean {
    return this.ownerSaid.hasWholeAddress(value);
  }
}

/** What the gateway hands the rules, the second model's tags and the policy tables. */
export interface TaintFacts {
  mode: TaintMode;
  runTainted: boolean;
  egress: EgressClass;
  /** Every target of the call appears in what the owner wrote or named, and the call names at least one. */
  targetOwnerNamed: boolean;
  sources: TaintSource[];
  /** The result screen flagged instruction-like content from these sources in this run (ids only). */
  injectionSuspected?: boolean;
  injectionSources?: string[];
  /** The screen ran in `enforce`, so the suspicion makes AA-TAINT ask on any outward effect. */
  injectionDecides?: boolean;
}

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>)]+/gi;
/** A number with a leading plus, or ten or more digits in a row: not a date, not an amount. */
const PHONE = /\+\d[\d\s-]{7,}\d|\b\d{10,}\b/g;

function leaves(value: unknown, out: string[], depth = 0): void {
  if (out.length >= MAX_TARGETS * 4 || depth > 6) return;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value.slice(0, 200)) leaves(v, out, depth + 1);
  else if (value && typeof value === 'object') for (const v of Object.values(value as Record<string, unknown>).slice(0, 200)) leaves(v, out, depth + 1);
}

/**
 * The places a call reaches, from its arguments: values at the paths the tool
 * declares as recipients (`argRoles`) or egress targets (`egressTargets`; several paths join as `a/b`), and
 * every address-shaped string anywhere in the arguments (an email, a URL, a
 * phone number). Lower-cased, deduplicated, bounded.
 */
export function targetsOf(
  definition: { argRoles?: Readonly<Record<string, string>>; egressTargets?: readonly string[] },
  args: Record<string, unknown>,
): string[] {
  const found = new Set<string>();
  const add = (raw: unknown) => {
    const t = lower(raw);
    if (t !== null && found.size < MAX_TARGETS) found.add(t);
  };
  const recipientPaths = Object.entries(definition.argRoles ?? {}).filter(([, role]) => role === 'recipient').map(([path]) => path);
  for (const path of recipientPaths) {
    for (const v of valuesAtPath(args, path).slice(0, MAX_TARGETS)) add(v);
  }
  const egressPaths = definition.egressTargets ?? [];
  if (egressPaths.length > 1) {
    // Several declared paths name ONE place together (a repository is `owner` + `repo`). Compared apart, a short common
    // word the owner typed ("docs", "web", "github") would make an attacker's `github/docs` look named, so the target
    // is the joined `a/b` form and the owner must have written that. A path with no value cannot be joined: its
    // siblings are compared on their own, which can only ask more.
    const lists = egressPaths.map((path) => valuesAtPath(args, path).slice(0, MAX_TARGETS));
    const rows = Math.max(...lists.map((l) => l.length));
    for (let i = 0; i < rows; i++) {
      const parts = lists.map((l) => lower(l[i]));
      if (parts.every((p) => p !== null)) add(parts.join('/'));
      else for (const p of parts) if (p !== null) add(p);
    }
  } else {
    for (const path of egressPaths) {
      for (const v of valuesAtPath(args, path).slice(0, MAX_TARGETS)) add(v);
    }
  }
  const strings: string[] = [];
  leaves(args, strings);
  for (const s of strings) {
    for (const re of [EMAIL, URL_RE, PHONE]) {
      re.lastIndex = 0;
      for (const m of s.match(re) ?? []) add(m);
    }
  }
  return [...found];
}

/**
 * The taint facts for one call. `taint` absent means the entry point keeps no
 * run state (an approved call replayed by a person, a direct tool run): nothing
 * was read, so the run is untainted. A `taint` that is not a `RunTaint` is a
 * fault and reads as tainted with no named target (fail closed).
 */
export function taintFactsFor(
  mode: TaintMode,
  definition: Pick<ToolDefinition, 'riskClass' | 'argsScoping' | 'vendor'> & { egressClass?: EgressClass; argRoles?: Readonly<Record<string, string>>; egressTargets?: readonly string[] },
  args: Record<string, unknown>,
  taint: unknown,
): TaintFacts {
  const egress = egressOf(definition);
  if (taint === undefined || taint === null) {
    return { mode, runTainted: false, egress, targetOwnerNamed: true, sources: [] };
  }
  if (!(taint instanceof RunTaint)) {
    return { mode, runTainted: true, egress, targetOwnerNamed: false, sources: [{ id: 'unreadable_taint_state', trust: 'third_party' }] };
  }
  const injection = taint.injectionSuspected
    ? { injectionSuspected: true, injectionSources: taint.injectionSources(), injectionDecides: taint.injectionDecides }
    : {};
  if (!taint.tainted || egress === 'none') {
    return { mode, runTainted: taint.tainted, egress, targetOwnerNamed: true, sources: taint.tags(), ...injection };
  }
  const targets = targetsOf(definition, args);
  // A call that names no place we can compare cannot be shown to stay with the owner's own: not named.
  const named = targets.length > 0 && targets.every((t) => taint.ownerNamed(t));
  return { mode, runTainted: true, egress, targetOwnerNamed: named, sources: taint.tags(), ...injection };
}

/**
 * `AA-TAINT` fires: tainted run, an outward effect, and a target the owner did not name, or instruction-like content
 * was flagged in this run.
 */
export function taintAsks(facts: TaintFacts | undefined): boolean {
  if (facts === undefined || !facts.runTainted || facts.egress === 'none') return false;
  return !facts.targetOwnerNamed || (facts.injectionSuspected === true && facts.injectionDecides === true);
}

/** The mode from an environment value. Anything unknown is `enforce` (fail closed); unset is `fallback`. */
export function taintModeOf(raw: string | undefined, fallback: TaintMode): TaintMode {
  if (raw === undefined || raw === '') return fallback;
  return raw === 'off' || raw === 'shadow' ? raw : 'enforce';
}

/** Evidence lines for the decision record: tags and classes, never content. */
export function provenanceEvidence(facts: TaintFacts): string[] {
  const lines = facts.sources.slice(0, 10).map((s) => `${s.id}: ${s.trust}`);
  if (facts.injectionSuspected) {
    lines.push(`injection suspected in: ${(facts.injectionSources ?? []).slice(0, 10).join(', ')} (${facts.injectionDecides ? 'enforce' : 'dry run: does not decide'})`);
  }
  lines.push(`egress: ${facts.egress}`);
  lines.push(`target named by the owner: ${facts.targetOwnerNamed ? 'yes' : 'no'}`);
  return lines;
}
