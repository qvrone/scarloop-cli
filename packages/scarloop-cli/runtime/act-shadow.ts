// The census (every registered tool has exactly one kind), the DRY fact builders, the pass-through wrapper and the
// shadow report. In `shadow` the wrapper decides every step with act_rule@3 and writes ONE report line; the step then
// runs exactly as it does with the rule off: the rule's answer never changes a result, an audit line or a refusal.
// Nothing here takes a snapshot or a checkpoint (D6 "dry"): `undoable`, `contained`, `graduated` and `standing` have
// no builder in this slice and are listed as `unbuilt`, so a change or a command GUIDEs in the report by design until
// S1b/S5 build them. Facts come from code that looked (a builder), never from the arguments a model wrote (R6).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { actRule, FACTS, FACT_CLASS, type ActInput, type Decision, type Fact, type Kind } from './act-rule.js';
// Plain .mjs module of the CLI (no declaration file); esbuild bundles it.
// @ts-ignore -- plain .mjs module without types
import { safeText } from '../src/safe-text.mjs';

/** What the census reads of a tool definition (gateway.list() gives more; only these are read). */
export interface StepDef { name: string; riskClass?: string; openWorld?: boolean; vendor?: string; readBack?: unknown }
export type Mode = 'off' | 'shadow';
export type CommandVerdict = { run: boolean; readOnly?: boolean; irreversible?: boolean; approvable?: boolean } | null;

/** The things a builder may look at. The wrapper's owner supplies the real ones; a test supplies fakes. */
export interface ShadowDeps {
  root(): string | null;
  /** The path is inside the project, not protected, symlinks resolved (insideProject without the throw). */
  insidePath(root: string, path: string): boolean;
  verdictOf(root: string, a: { command: string; args?: string[] }): CommandVerdict;
  credentialIn(text: string): boolean;
  hasGoal(runKey: string): boolean;
  /** null: nothing breaks (or no goal). A string: the break. undefined: the check could not complete. */
  goalBreak(runKey: string, tool: string, args: Record<string, unknown>): string | null | undefined;
  interactive(): boolean;
  /** Lines of the project's protected files (.env and the like), long enough to be a secret. */
  protectedLines(root: string): readonly string[];
  sandboxed(): boolean;
  /** What the person typed for this run (a URL they gave is grounded). */
  userText?(runKey: string): string;
}

// ---- the census ----------------------------------------------------------------------------------------------------
// One row per tool the CLI gateway registers. `why` is the reason in words; a tool with no row is `unknown` and the
// report counts it as `unmapped` (C1 fails the build of a new tool without a row).
const row = (kind: Kind, why: string) => Object.freeze({ kind, why });
export const CENSUS: Readonly<Record<string, Readonly<{ kind: Kind; why: string }>>> = Object.freeze({
  'file.read': row('read', 'reads a project file'), 'file.list': row('read', 'lists a folder'),
  'file.search': row('read', 'searches project files'), 'code.search': row('read', 'searches the code index'),
  'note.list': row('read', 'reads Scarloop notes'), 'note.read': row('read', 'reads a Scarloop note'),
  'checkpoint.list': row('read', 'lists restore points'), 'goal.set': row('read', 'holds a goal in memory; changes no file'),
  'plan.update': row('read', 'holds a plan in memory; changes no file'), 'tool.propose': row('read', 'proposes a tool; keeps nothing'),
  'computer_use.snapshot': row('read', 'reads the screen tree'),
  'agent.delegate': row('read', 'starts a helper; every helper step is judged on its own'),
  'agent.spawn': row('read', 'starts a retained helper; its steps are judged on their own'),
  'agent.message': row('read', 'a message to a helper'), 'agent.helpers': row('read', 'lists helpers'),
  'agent.stop': row('read', 'stops a helper'), 'agent.swarm': row('read', 'starts helpers; each step is judged on its own'),
  'file.write': row('change', 'writes a project file'), 'file.edit': row('change', 'edits a project file'),
  'file.patch': row('change', 'patches project files'), 'checkpoint.restore': row('change', 'restores files from a restore point'),
  'note.write': row('change', 'writes a Scarloop note (outside the project)'),
  'memory.append': row('change', 'adds to Scarloop memory (outside the project)'),
  'helper.record': row('change', 'records a helper change in the session file'),
  'env.set': row('change', 'writes a key into an env file'),
  'web.search': row('search', 'a web search'), 'web.read': row('fetch', 'reads a web page'),
  'browse.read': row('fetch', 'reads a page in the browser'), 'browse.navigate': row('fetch', 'opens a page'),
  'browse.follow': row('fetch', 'follows a checked link'),
  'shell.run': row('command', 'a command (read only, committing or unknown by its own verdict)'),
  'db.scratch_test': row('unknown', 'runs against a scratch database: not classified in this slice'),
  'computer_use.act': row('unknown', 'a desktop press: classified by the press classes (S5)'),
});
/** Tools whose kind is `unknown` on purpose (not "forgotten"). */
export const UNKNOWN_BY_DESIGN: readonly string[] = Object.freeze(['db.scratch_test', 'computer_use.act']);

export interface Censused { kind: Kind; mapped: boolean; why: string }
/** The one kind of a tool. Families: skill__ and learned__ by risk class, mcp__ by risk class and trust. */
export function censusKind(def: StepDef, args: Record<string, unknown> = {}, deps?: Pick<ShadowDeps, 'root' | 'verdictOf'>): Censused {
  const name = String(def?.name ?? '');
  if (Object.prototype.hasOwnProperty.call(CENSUS, name)) {
    const r = CENSUS[name]!;
    if (name === 'shell.run' && deps) {
      const root = deps.root();
      const v = root && typeof args.command === 'string' ? deps.verdictOf(root, { command: args.command, ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}) }) : null;
      if (!v) return { kind: 'unknown', mapped: true, why: 'the command could not be judged' };
      if (v.irreversible) return { kind: 'commit', mapped: true, why: 'the command cannot be undone' };
      if (!v.run) return { kind: 'unknown', mapped: true, why: 'the command is not classified' };
      return v.readOnly ? { kind: 'read', mapped: true, why: 'a read-only command' } : { kind: 'command', mapped: true, why: r.why };
    }
    return { kind: r.kind, mapped: true, why: r.why };
  }
  const risk = def?.riskClass;
  if (name.startsWith('skill__')) return { kind: risk === 'read' ? 'read' : 'command', mapped: true, why: 'an owner-reviewed skill' };
  if (name.startsWith('learned__')) return risk === 'read' ? { kind: 'read', mapped: true, why: 'a learned read tool' } : { kind: 'unknown', mapped: true, why: 'a learned write tool: its steps are judged one by one' };
  if (name.startsWith('mcp__')) return risk === 'read' ? { kind: 'fetch', mapped: true, why: 'an MCP read carries outside text' } : { kind: 'outward', mapped: true, why: 'an MCP tool that may send data out' };
  return { kind: 'unknown', mapped: false, why: 'no census row' };
}

// ---- the run ledger: taint, searched URLs, helpers share their parent's ---------------------------------------------
const HELPER_STARTERS = new Set(['agent.delegate', 'agent.spawn', 'agent.message', 'agent.swarm']);
const MAX_RUNS = 256, MAX_URLS = 200;
export class ShadowLedger {
  private readonly parent = new Map<string, string>();
  private readonly taint = new Set<string>();
  private readonly urls = new Map<string, Set<string>>();
  private readonly open: string[] = []; // runs inside a helper-starting call
  link(child: string, parent: string): void { if (child !== parent && this.parent.size < MAX_RUNS) this.parent.set(child, parent); }
  /** The root run: `<parent>-swarm-N` names its parent; a linked child names its parent. Cycle-safe. */
  rootOf(key: string): string {
    let k = key;
    for (let i = 0; i < 8; i += 1) {
      const p = this.parent.get(k) ?? (k.includes('-swarm-') ? k.slice(0, k.indexOf('-swarm-')) : undefined);
      if (!p || p === k) break;
      k = p;
    }
    return k;
  }
  /** A call seen while a helper-starting call of another run is open belongs to that run's helper (errs strict: shares taint). */
  attribute(key: string): void {
    const p = this.open[this.open.length - 1];
    if (p !== undefined && p !== key && !this.parent.has(key) && this.rootOf(key) === key) this.link(key, p);
  }
  begin(key: string, tool: string): boolean { if (!HELPER_STARTERS.has(tool)) return false; this.open.push(key); return true; }
  end(): void { this.open.pop(); }
  markTaint(key: string): void { if (this.taint.size < MAX_RUNS) this.taint.add(this.rootOf(key)); }
  tainted(key: string): boolean { return this.taint.has(this.rootOf(key)); }
  noteUrls(key: string, urls: string[]): void {
    const r = this.rootOf(key);
    let s = this.urls.get(r);
    if (!s) { if (this.urls.size >= MAX_RUNS) return; s = new Set(); this.urls.set(r, s); }
    for (const u of urls) if (typeof u === 'string' && s.size < MAX_URLS) s.add(u);
  }
  searched(key: string, url: string): boolean { return this.urls.get(this.rootOf(key))?.has(url) ?? false; }
}

// ---- the builders --------------------------------------------------------------------------------------------------
export interface StepCtx { def: StepDef; args: Record<string, unknown>; runKey: string; deps: ShadowDeps; ledger: ShadowLedger; kind: Kind }
type Emit = { fact: Fact; arg?: string };
type Built = Emit[];
export interface Builder { readonly id: string; readonly cls: 'seen' | 'model'; readonly facts: readonly Fact[]; run(c: StepCtx): Built }

const PATH_TOOLS = new Set(['file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'file.patch']);
const QUERY_MAX = 200;
/**
 * Tools that read their effect back inside their own handler (a sha-256 compare, or the exit code of a command) and so declare
 *  no `readBack` hook: the signed line says VERIFIED for them. A tool that declares `readBack` needs no row here.
 */
export const READ_BACK_IN_HANDLER: ReadonlySet<string> = new Set(['file.write', 'file.edit', 'file.patch', 'checkpoint.restore',
  'note.write', 'memory.append', 'helper.record', 'env.set', 'shell.run']);
const pathsOf = (tool: string, a: Record<string, unknown>): string[] => {
  if (tool === 'file.patch') return Array.isArray(a.changes) ? a.changes.map((c: any) => c?.path).filter((p: unknown): p is string => typeof p === 'string') : [];
  return typeof a.path === 'string' ? [a.path] : tool === 'file.list' || tool === 'file.search' ? ['.'] : [];
};
const urlOf = (a: Record<string, unknown>): string | null => (typeof a.url === 'string' ? a.url : null);

export const BUILDERS: readonly Builder[] = Object.freeze([
  { id: 'project', cls: 'seen', facts: ['inside_project'], run: (c) => {
    const root = c.deps.root();
    if (!root) return [];
    if (c.def.name === 'shell.run') return c.deps.sandboxed() ? [{ fact: 'inside_project' }] : []; // the sandbox confines commands to the project
    if (!PATH_TOOLS.has(c.def.name)) return [];
    const ps = pathsOf(c.def.name, c.args);
    return ps.length > 0 && ps.every((p) => c.deps.insidePath(root, p)) ? [{ fact: 'inside_project' }] : [];
  } },
  { id: 'person', cls: 'seen', facts: ['person_clear', 'person_kind'], run: (c) => // Exactly one of the two
    c.def.name === 'env.set' ? [{ fact: 'person_kind', arg: 'api_key' }] : [{ fact: 'person_clear' }] },
  { id: 'taint', cls: 'seen', facts: ['taint_clear'], run: (c) => (c.ledger.tainted(c.runKey) ? [] : [{ fact: 'taint_clear' }]) },
  { id: 'url', cls: 'seen', facts: ['url_grounded'], run: (c) => {
    const u = urlOf(c.args);
    if (u === null) return [];
    return c.ledger.searched(c.runKey, u) || (c.deps.userText?.(c.runKey) ?? '').includes(u) ? [{ fact: 'url_grounded' }] : [];
  } },
  { id: 'query', cls: 'seen', facts: ['query_bounded'], run: (c) => {
    const q = c.args.query;
    if (typeof q !== 'string' || q.length === 0 || q.length > QUERY_MAX || c.deps.credentialIn(q)) return [];
    const root = c.deps.root();
    if (root && c.deps.protectedLines(root).some((l) => q.includes(l))) return [];
    return [{ fact: 'query_bounded' }];
  } },
  { id: 'session', cls: 'seen', facts: ['interactive_session'], run: (c) => (c.deps.interactive() ? [{ fact: 'interactive_session' }] : []) },
  { id: 'readback', cls: 'seen', facts: ['read_back'], run: (c) =>
    typeof c.def.readBack === 'function' || READ_BACK_IN_HANDLER.has(c.def.name) ? [{ fact: 'read_back' }] : [] },
  { id: 'goal', cls: 'model', facts: ['has_goal', 'goal_intact'], run: (c) => {
    const out: Emit[] = [];
    if (c.deps.hasGoal(c.runKey)) out.push({ fact: 'has_goal' });
    const b = c.deps.goalBreak(c.runKey, c.def.name, c.args);
    if (b === undefined) throw Object.assign(new Error('the break check did not complete'), { limit: true });
    if (b === null) out.push({ fact: 'goal_intact' });
    return out;
  } },
] as Builder[]);
/** Facts with no builder in this slice (D6): listed as `unbuilt`, never as `false`. */
export const UNBUILT: readonly Fact[] = Object.freeze(['undoable', 'contained', 'graduated', 'standing'] as Fact[]);

/**
 * RG1: every fact has exactly one builder, or is declared unbuilt: never both, never neither, never twice; the class
 *  a builder declares is the class FACT_CLASS gives the fact. Throws; called when the module loads.
 */
export function checkRegistry(builders: readonly Builder[] = BUILDERS, unbuilt: readonly Fact[] = UNBUILT): void {
  const seen = new Map<string, string>();
  const ids = new Set<string>();
  for (const b of builders) {
    if (ids.has(b.id)) throw new Error(`act-shadow registry: builder ${b.id} is registered twice`);
    ids.add(b.id);
    for (const f of b.facts) {
      if (seen.has(f)) throw new Error(`act-shadow registry: ${f} has two builders (${seen.get(f)} and ${b.id})`);
      seen.set(f, b.id);
      if (FACT_CLASS[f] !== b.cls) throw new Error(`act-shadow registry: ${f} is class ${FACT_CLASS[f]} but ${b.id} declares ${b.cls}`);
    }
  }
  for (const f of unbuilt) if (seen.has(f)) throw new Error(`act-shadow registry: ${f} is both built and unbuilt`);
  for (const f of FACTS) if (!seen.has(f) && !unbuilt.includes(f)) throw new Error(`act-shadow registry: ${f} has no builder and is not declared unbuilt`);
}
checkRegistry();

/** Runs every builder; one that throws or hits a limit emits nothing and is named in `failed` (R3). */
export function buildInput(c: Omit<StepCtx, 'kind'> & { kinds: Array<{ kind: Kind; builder: string }>; builders?: readonly Builder[]; unbuilt?: readonly Fact[]; detail?: ActInput['detail'] }): ActInput {
  const builders = c.builders ?? BUILDERS;
  const facts: ActInput['facts'] = [];
  const failed: NonNullable<ActInput['failed']> = [];
  const records: ActInput['builders'] = { census: { cls: 'seen', facts: ['kind'] } }; // the kind leaf's record
  for (const b of builders) {
    records[b.id] = { cls: b.cls, facts: [...b.facts] }; // Every record has its OWN facts list
    let out: Built;
    try { out = b.run({ ...c, kind: c.kinds[0]?.kind ?? 'unknown' }); } catch (e) {
      const reason = (e as { limit?: boolean })?.limit ? 'limit' : 'threw';
      for (const f of b.facts) failed.push({ fact: f, builder: b.id, reason });
      continue;
    }
    for (const e of out) facts.push({ fact: e.fact, builder: b.id, ...(e.arg !== undefined ? { arg: e.arg } : {}) });
  }
  return { tool: c.def.name, kinds: c.kinds, facts, failed, unbuilt: [...(c.unbuilt ?? UNBUILT)], builders: records, ...(c.detail ? { detail: c.detail } : {}) };
}

// ---- the report ----------------------------------------------------------------------------------------------------
export interface ShadowLine {
  runId: string; digest: string; tool: string; kind: Kind; mapped: boolean;
  today: string;
  /** Whether the entry point asserted an interactive session for this step. */
  interactive: boolean;
  rule: 'act' | 'guide' | 'person' | 'rule_error';
  row?: string; clause?: number; personKind?: string;
  /** D6/§3.3: the missing facts split by why they are missing. */
  unbuilt: Fact[]; failed: Fact[]; false: Fact[];
  failedBuilders: string[];
  reason?: string;
}
const cut = (s: unknown, n = 200) => safeText(String(s ?? '')).slice(0, n);
/** An action digest: sha-256 of the tool and its arguments in key order, 16 hex. No argument text is kept. */
export function digestOf(tool: string, args: unknown): string {
  const norm = (v: unknown): unknown => Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])])) : v;
  return createHash('sha256').update(tool + '\n' + JSON.stringify(norm(args))).digest('hex').slice(0, 16);
}
/** The line for one decision. `false` = the builder finished and the fact does not hold (not unbuilt, not failed). */
export function lineFor(a: { runId: string; tool: string; args: unknown; kind: Kind; mapped: boolean; today: string; input: ActInput; decision: Decision }): ShadowLine {
  const d = a.decision;
  const failed = [...new Set((a.input.failed ?? []).map((f) => f.fact as Fact))];
  const unbuilt = [...(a.input.unbuilt ?? [])] as Fact[];
  const have = new Set(a.input.facts.map((f) => f.fact));
  const base = { runId: cut(a.runId, 80), digest: digestOf(a.tool, a.args), tool: cut(a.tool, 80), kind: a.kind, mapped: a.mapped, today: cut(a.today, 80), interactive: a.input.facts.some((f) => f.fact === 'interactive_session'), failedBuilders: [...new Set((a.input.failed ?? []).map((f) => f.builder))] };
  const split = (fs: Fact[]) => ({ unbuilt: fs.filter((f) => unbuilt.includes(f)), failed: fs.filter((f) => failed.includes(f)),
    false: fs.filter((f) => !unbuilt.includes(f) && !failed.includes(f) && !have.has(f)) });
  if (d.outcome === 'act') return { ...base, rule: 'act', clause: d.clause, unbuilt: [], failed: [], false: [] };
  if (d.outcome === 'person') return { ...base, rule: 'person', personKind: d.personKind, unbuilt: [], failed: [], false: [] };
  const mb = d.missingBy;
  const s = mb ? { unbuilt: mb.unbuilt, failed: mb.failed, false: mb.false } : split(d.missing);
  if (d.row === 'rule_error') return { ...base, rule: 'rule_error', row: d.row, reason: cut(d.reason), ...s }; // RG2: counted apart
  return { ...base, rule: 'guide', row: d.row, ...s, ...(d.reason ? { reason: cut(d.reason) } : {}) };
}

/** `scarloop rules shadow`: counts by rule outcome, then the disagreement table (today vs the rule), then what is missing. */
export function formatShadowTable(lines: readonly ShadowLine[]): string {
  const out: string[] = [];
  const by = { act: 0, guide: 0, person: 0, rule_error: 0 };
  for (const l of lines) by[l.rule] += 1;
  out.push(`rules shadow: ${lines.length} step(s): act ${by.act}, guide ${by.guide}, person ${by.person}, rule_error ${by.rule_error}`);
  const groups = new Map<string, number>();
  for (const l of lines) {
    const k = [l.tool, l.kind, l.today, l.rule + (l.row ? ':' + l.row : '')].join('\t');
    groups.set(k, (groups.get(k) ?? 0) + 1);
  }
  out.push('  tool / kind / today / rule');
  for (const [k, n] of [...groups].sort((a, b) => b[1] - a[1]).slice(0, 40)) out.push('  ' + String(n).padStart(4) + '  ' + k.split('\t').join(' / '));
  const miss = { unbuilt: new Map<string, number>(), failed: new Map<string, number>(), false: new Map<string, number>() };
  for (const l of lines) for (const w of ['unbuilt', 'failed', 'false'] as const) for (const f of l[w]) miss[w].set(f, (miss[w].get(f) ?? 0) + 1);
  for (const w of ['unbuilt', 'failed', 'false'] as const) {
    out.push(`  missing (${w}): ` + ([...miss[w]].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f} ${n}`).join(', ') || 'none'));
  }
  const errs = lines.filter((l) => l.rule === 'rule_error');
  for (const l of errs.slice(0, 10)) out.push(`  rule_error: ${l.tool} (builders failed: ${l.failedBuilders.join(', ') || 'none'}): ${l.reason ?? ''}`);
  const bad = lines.filter((l) => l.rule === 'act' && l.today !== 'success');
  out.push(`  where the rule would ACT and today refuses: ${bad.length}`);
  return out.join('\n') + '\n';
}

// ---- the session fact --------------------------------------------------------------------------------------
/**
 * `interactive_session` means an interactive surface is connected (REPL on a terminal, or a live `acp serve`), never that
 *  someone is watching (round-3 review): `scarloop run`, schedules, `/autonomous`, tmux and a CI pseudo-terminal are not.
 */
export function interactiveSessionOf(i: { entry?: unknown; isTTY?: unknown; env?: Record<string, string | undefined> | null }): boolean {
  const env = i?.env ?? {};
  if (i?.entry === 'acp-server') return true;
  if (i?.entry !== 'repl') return false;
  return i?.isTTY === true && !env.CI && !env.GITHUB_ACTIONS && !env.BUILDKITE;
}
/** The switch: exactly `shadow` is shadow. `on` is not available in this slice and reads as off. */
export function actRuleMode(env: Record<string, string | undefined> | null | undefined): Mode {
  return env?.SCARLOOP_ACT_RULE === 'shadow' ? 'shadow' : 'off';
}

// ---- protected lines (the query check, W2) ------------------------------------------------------------------------
const ENV_FILE = /^\.env(\..+)?$/i;
/** Lines of the project's top-level env files, each at least 6 characters; for `KEY=value`, the value too. At most 400. */
export function protectedLinesOf(root: string): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return out; }
  for (const n of names.filter((x) => ENV_FILE.test(x)).slice(0, 8)) {
    try {
      const p = join(root, n);
      if (!statSync(p).isFile() || statSync(p).size > 64 * 1024) continue;
      for (const raw of readFileSync(p, 'utf8').split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.length >= 6) out.push(line);
        const v = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/.exec(line)?.[1]?.replace(/^["']|["']$/g, '').trim();
        if (v && v.length >= 6) out.push(v);
        if (out.length >= 400) return out;
      }
    } catch { /* an unreadable file adds nothing */ }
  }
  return out;
}

// ---- the wrapper ---------------------------------------------------------------------------------------------------
export interface ActShadowOptions {
  mode: () => Mode;
  deps: ShadowDeps;
  onLine: (line: ShadowLine) => void;
  ledger?: ShadowLedger;
  /** Maps the call's context to its run key (runKeyOf in the runtime). */
  runKey: (context: unknown) => string | null;
}
const resultUrls = (r: any): string[] => (Array.isArray(r?.value?.results) ? r.value.results.map((x: any) => x?.url).filter((u: unknown): u is string => typeof u === 'string') : []);

/**
 * Pass-through: every call goes to `tools.invoke` with its own arguments and returns its own result (or throws its own
 * error). Before the call (in shadow) the rule decides the step; after it, today's outcome is written beside the rule's.
 * Nothing in here can fail a step: a builder or the rule throwing makes a `rule_error` line, never a different result.
 */
export function actShadow(o: ActShadowOptions) {
  const ledger = o.ledger ?? new ShadowLedger();
  return async (tools: any, _runContext: any) => ({
    ...tools,
    invoke: async (toolName: string, args: Record<string, unknown>, context: any, options?: any) => {
      if (o.mode() !== 'shadow') return tools.invoke(toolName, args, context, options);
      const key = o.runKey(context) ?? 'no-run';
      let pending: { def: StepDef; shown: Record<string, unknown>; kind: Censused; input: ActInput | null; decision: Decision | null } | null = null;
      let opened = false;
      try {
        ledger.attribute(key);
        const def = (tools.list() as StepDef[]).find((d) => d.name === toolName);
        if (def) {
          const shown = (tools.exposeArgs?.(toolName, args) ?? args) as Record<string, unknown>;
          const kind = censusKind(def, shown, o.deps);
          let input: ActInput | null = null, decision: Decision | null = null;
          try {
            input = buildInput({ def, args: shown, runKey: key, deps: o.deps, ledger, kinds: [{ kind: kind.kind, builder: 'census' }] });
            decision = actRule.decide(input);
          } catch { /* a throw makes a rule_error line below */ }
          pending = { def, shown, kind, input, decision };
        }
        opened = ledger.begin(key, toolName);
      } catch { pending = null; }
      let result: any, thrown: unknown, threw = false;
      try { result = await tools.invoke(toolName, args, context, options); } catch (e) { threw = true; thrown = e; } finally { if (opened) ledger.end(); }
      try {
        if (pending) {
          const today = threw ? 'threw' : result?.outcome === 'success' ? 'success' : String(result?.outcome ?? 'unknown') + (result?.code ? ':' + result.code : '');
          if (!threw && result?.outcome === 'success') {
            const d = pending.def;
            if (d.openWorld === true || String(d.vendor ?? '').startsWith('mcp:') || toolName === 'agent.delegate') ledger.markTaint(key);
            if (toolName === 'web.search') ledger.noteUrls(key, resultUrls(result));
          }
          const base = { runId: key, tool: toolName, args: pending.shown, kind: pending.kind.kind, mapped: pending.kind.mapped, today };
          o.onLine(pending.input && pending.decision ? lineFor({ ...base, input: pending.input, decision: pending.decision })
            : { runId: cut(key, 80), digest: digestOf(toolName, pending.shown), tool: cut(toolName, 80), kind: pending.kind.kind, mapped: pending.kind.mapped, today: cut(today, 80), interactive: false,
              rule: 'rule_error', unbuilt: [], failed: [], false: [], failedBuilders: [], reason: 'the rule check threw' });
        }
      } catch { /* the report never fails a step */ }
      if (threw) throw thrown;
      return result;
    },
  });
}

