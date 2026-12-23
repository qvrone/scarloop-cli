// The AI creates and edits tools when it needs them. The learned-tools code in
// libs/agent-runtime/src/continual/learned-tools/ is FROZEN and is only imported here, never changed:
//   miner.ts      finds the same multi-step pattern (same tools, same data flow) in different runs;
//   admission.ts  the only way a tool is kept: strict spec parse, frozen list, symbolic contract check, held-out tests;
//   heldout.ts    the tests the learner never sees: replay of recorded calls the candidate must reproduce exactly;
//   program.ts    the interpreter: a learned tool can only call tools, step by step, through the invoker it is given;
//   registry.ts   versioned rows (a new version of a name retires the old one), registering ONLY a real Admission.
//
// What this file adds for the CLI:
//   - tool.propose: the model writes a learned-tool spec (steps over existing tools) mid-run. Code parses it strictly
//     and checks its contract against the real tool catalog; it may be tried at once (each step through the gateway),
//     and it is stored as a PROPOSAL. A proposal is never kept by being proposed.
//   - after a run whose goal the engine PROVED, the run's direct calls are recorded; the miner looks for a pattern in
//     at least three proven runs; each candidate (a matching proposal of the model, then the frozen learner, which runs
//     in the Rust sandbox with no network) goes through admitLearnedTool. Only an Admission is registered.
//   - a kept tool is offered in later runs of that project as learned__<name>. Calling it runs its steps through the
//     same gateway path as a direct call (run monitor, rehearsal, ask mode, rules, read-back, signed audit), limited to
//     the tools the run itself may use. The call itself changes nothing (like agent.delegate): every step is its own
//     governed, audited call, so the gate decides each one at its own risk class.
// Evidence comes only from calls the model made itself: a learned tool's or a trial's own steps never count toward
// admitting a tool (a candidate that reproduces its own recording would pass by construction).
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { RunContext, ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import type { ToolGateway } from '../../../libs/agent-runtime/src/gateway.js';
import { admitImprovement, type HeldOutCase, type ImprovementVerdict } from './improve.js';
import { MINER_DEFAULTS, minePatterns, OTHER_CALL, type Pattern, type RunCall, type RunLog } from '../../../libs/agent-runtime/src/continual/learned-tools/miner.js';
import { admitLearnedTool, type Learner } from '../../../libs/agent-runtime/src/continual/learned-tools/admission.js';
import { checkContract, type ToolCatalog } from '../../../libs/agent-runtime/src/continual/learned-tools/contract.js';
import { LearnedToolSpecError, parseLearnedToolSpec, specDigest, REVERSIBILITY_ORDER, RISK_ORDER, type LearnedToolSpec } from '../../../libs/agent-runtime/src/continual/learned-tools/spec.js';
import { runProgram } from '../../../libs/agent-runtime/src/continual/learned-tools/program.js';
import { gatewayName, LEARNED_TOOL_PREFIX, LearnedToolRegistry, type LearnedToolRow, type LearnedToolStore, type NewLearnedTool } from '../../../libs/agent-runtime/src/continual/learned-tools/registry.js';
import { LEARNER_SOURCE } from '../../../libs/agent-runtime/src/continual/learned-tools/learner-source.js';
import { runSandboxed, SANDBOX_FLAG } from '../../../libs/agent-runtime/src/guard/sandbox-runner.js';
import { runKeyOf } from './coding-tools.js';

/** The CLI tools a learned tool's steps may call. No web text, no helpers, no goal or plan, no MCP, no learned tool. */
export const LEARNABLE_TOOLS = Object.freeze(['file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'shell.run']);
export const TOOL_PROPOSE = 'tool.propose';
export const MAX_RECORDED_RUNS = 30;
export const MAX_PROPOSALS = 20;
export const MAX_OFFERED_TOOLS = 6;
/** Patterns tried per proven run (each candidate is one sandboxed learner run plus the held-out replay). */
export const MAX_PATTERNS_PER_RUN = 3;
/** A recorded result keeps only short primitive fields: file text and command output are never stored. */
export const MAX_RECORDED_STRING = 300;

/** Spec names cannot hold dots: `file.read` is `file_read` in a spec. The mapping is fixed and one-to-one. */
export const specToolName = (cli: string) => cli.replace('.', '_');
const CLI_OF: ReadonlyMap<string, string> = new Map(LEARNABLE_TOOLS.map((t) => [specToolName(t), t]));
export const cliToolName = (spec: string): string | null => CLI_OF.get(spec) ?? null;
/** Spec argument names are lower_snake: `oldText` is `old_text` in a spec (the CLI's own names are camelCase). */
export const specArgName = (cli: string) => cli.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
export const cliArgName = (spec: string) => spec.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
// A reference's step field is renamed the same way (`steps.1.result.readbackDigest` is `steps.1.result.readback_digest`).
const refToSpec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as any).$ref === 'string' && Object.keys(v).length === 1
  ? { $ref: String((v as any).$ref).replace(/^(steps\.\d\.(?:args|result)\.)(.+)$/, (_m, a: string, b: string) => a + specArgName(b)) } : v);
const argsToSpec = (a: Record<string, unknown>) => Object.fromEntries(Object.entries(a).map(([k, v]) => [specArgName(k), refToSpec(v)]));
const argsToCli = (a: Record<string, unknown>) => Object.fromEntries(Object.entries(a).map(([k, v]) => [cliArgName(k), v]));

/** The catalog the contract check reads: each learnable tool's own class, from its registered definition. */
export function toolCatalog(defs: readonly ToolDefinition<any>[]): ToolCatalog {
  const out: Record<string, ToolCatalog[string]> = {};
  for (const d of defs) {
    if (!LEARNABLE_TOOLS.includes(d.name)) continue;
    out[specToolName(d.name)] = {
      riskClass: d.riskClass, reversibility: d.reversibility, tables: [], connectors: [],
      ...(d.undo?.toolName && LEARNABLE_TOOLS.includes(d.undo.toolName) ? { undo: specToolName(d.undo.toolName) } : {}),
    };
  }
  return Object.freeze(out);
}

/** A step result as the program sees it at run time: primitive fields only, long text kept (bounded by the tool's own result budget). */
export const MAX_RUNTIME_STRING = 200_000;

/** The primitive fields of a step's result: a recording keeps only short ones; a running learned tool gets them whole. */
export function primitiveFields(value: unknown, maxString = MAX_RECORDED_STRING): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const name = specArgName(k);
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= maxString)) out[name] = v;
  }
  return out;
}

const DROPPED_ARGS = new Set(['expect', 'workspaceId', 'workspace_id']);

/**
 * One run's direct calls as a miner log. A call the model did not make itself as a learnable step (a learned tool, a
 * proposal's trial, goal.set, a refused or failed call, a call with an argument a spec cannot carry) is OTHER, so no
 * pattern spans it.
 */
export function callLog(runId: string, toolResults: readonly { toolName: string; outcome: string; args?: Record<string, unknown>; value?: unknown }[]): RunLog {
  const calls: RunCall[] = [];
  for (const r of toolResults) {
    const other = { tool: OTHER_CALL, args: {}, result: {} };
    if (!LEARNABLE_TOOLS.includes(r.toolName) || r.outcome !== 'success') { calls.push(other); continue; }
    const args: Record<string, unknown> = {};
    let ok = true;
    for (const [k, v] of Object.entries(r.args ?? {})) {
      if (DROPPED_ARGS.has(k) || v === undefined) continue;
      if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) args[specArgName(k)] = v;
      else ok = false;
    }
    calls.push(ok ? { tool: specToolName(r.toolName), args, result: primitiveFields(r.value) } : other);
  }
  return { runId: runId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80), calls };
}

// ─── the book: <scarloop home>/tools.json, per project folder (src/tools.mjs reads and writes the file) ─────────

export interface ToolProposal { spec: LearnedToolSpec; digest: string; at: number }
export interface ToolProof { name: string; version: number; patternKey: string; learner: 'model' | 'built-in'; heldOut: { cases: number; passed: number }; trainingRunIds: string[]; heldOutRunIds: string[]; keptAt: number }
export interface ProjectTools {
  runs: RunLog[];
  proposals: ToolProposal[];
  rows: LearnedToolRow[];
  proofs: ToolProof[];
  /** Per pattern: the evidence it was last judged on, so the same evidence is never judged twice. */
  tried: Record<string, { sig: string; result: string }>;
}
export type ToolBook = Record<string, ProjectTools>;
const emptyProject = (): ProjectTools => ({ runs: [], proposals: [], rows: [], proofs: [], tried: {} });

/** The registry's store over one project's rows (the frozen registry decides versions; this only holds them). */
export class BookToolStore implements LearnedToolStore {
  constructor(private readonly rows: LearnedToolRow[]) {}
  async insertVersion(row: NewLearnedTool): Promise<LearnedToolRow> {
    const mine = this.rows.filter((r) => r.workspaceId === row.workspaceId && r.name === row.name);
    for (const r of mine) if (r.status === 'active') r.status = 'retired';
    const created: LearnedToolRow = { ...structuredClone(row), version: mine.length + 1, status: 'active', firstWriteApprovalId: null };
    this.rows.push(created);
    return structuredClone(created);
  }
  async active(workspaceId: string): Promise<LearnedToolRow[]> {
    return this.rows.filter((r) => r.workspaceId === workspaceId && r.status === 'active').slice(0, 50).map((r) => structuredClone(r));
  }
  async rollback(workspaceId: string, name: string): Promise<LearnedToolRow | undefined> {
    const mine = this.rows.filter((r) => r.workspaceId === workspaceId && r.name === name);
    const current = mine.find((r) => r.status === 'active');
    const previous = current && mine.filter((r) => r.version < current.version && r.status === 'retired').sort((a, b) => b.version - a.version)[0];
    if (!current || !previous) return undefined;
    current.status = 'rolled_back';
    previous.status = 'active';
    return structuredClone(previous);
  }
  async setFirstWrite(workspaceId: string, name: string, version: number, approvalId: string): Promise<boolean> {
    const row = this.rows.find((r) => r.workspaceId === workspaceId && r.name === name && r.version === version);
    if (!row || row.firstWriteApprovalId !== null) return false;
    row.firstWriteApprovalId = approvalId;
    return true;
  }
}

/** The kept (active) tools of a project, with how each was proven. */
export function keptToolsFor(book: ToolBook | null | undefined, root: string): Array<{ row: LearnedToolRow; proof: ToolProof | null }> {
  const pt = book?.[root];
  if (!pt) return [];
  return pt.rows.filter((r) => r.status === 'active').map((row) => ({ row, proof: pt.proofs.find((p) => p.name === row.name && p.version === row.version) ?? null }));
}

// ─── the model's proposal ────────────────────────────────────────────────────────────────────────────────

/**
 * The model's spec, made complete by code where code knows better: CLI tool names become spec names, a missing
 * contract, class or undo is computed from the catalog (never weaker than the steps), and the run that proposed it is
 * its source run. Everything else is the model's and is then parsed strictly and contract-checked.
 */
export function completeProposal(raw: Record<string, unknown>, catalog: ToolCatalog, runId: string): unknown {
  const spec: Record<string, any> = structuredClone(raw);
  const map = (t: unknown) => (typeof t === 'string' && LEARNABLE_TOOLS.includes(t) ? specToolName(t) : t);
  if (Array.isArray(spec.steps)) {
    spec.steps = spec.steps.map((s: any) => (s && typeof s === 'object' ? { ...s, tool: map(s.tool), ...(s.args && typeof s.args === 'object' && !Array.isArray(s.args) ? { args: argsToSpec(s.args) } : {}) } : s));
  }
  if (spec.output && typeof spec.output === 'object' && !Array.isArray(spec.output)) spec.output = Object.fromEntries(Object.entries(spec.output).map(([k, v]) => [k, refToSpec(v)]));
  if (spec.contract && typeof spec.contract === 'object' && Array.isArray(spec.contract.tools)) spec.contract = { ...spec.contract, tools: spec.contract.tools.map(map) };
  if (spec.undo && typeof spec.undo === 'object') spec.undo = { ...spec.undo, toolName: map(spec.undo.toolName) };
  const tools: string[] = Array.isArray(spec.steps) ? spec.steps.map((s: any) => s?.tool).filter((t: unknown): t is string => typeof t === 'string') : [];
  const own = (t: string) => (Object.prototype.hasOwnProperty.call(catalog, t) ? catalog[t] : undefined);
  let risk = 0;
  let rev = 0;
  for (const t of tools) {
    const e = own(t);
    if (!e) continue;
    risk = Math.max(risk, RISK_ORDER.indexOf(e.riskClass));
    rev = Math.max(rev, REVERSIBILITY_ORDER.indexOf(e.reversibility));
  }
  const writes = tools.filter((t) => own(t) && own(t)!.riskClass !== 'read');
  // A reversible write is taken back by one undo; with two or more writes there is none, so it is committing.
  if (RISK_ORDER[risk] === 'reversible_write' && !(writes.length === 1 && own(writes[0]!)?.undo)) risk = RISK_ORDER.indexOf('committing_write');
  spec.riskClass ??= RISK_ORDER[risk];
  spec.reversibility ??= REVERSIBILITY_ORDER[rev];
  if (spec.riskClass === 'reversible_write' && spec.undo === undefined && writes.length === 1 && own(writes[0]!)?.undo) spec.undo = { toolName: own(writes[0]!)!.undo };
  spec.contract ??= { tools: [...new Set([...tools, ...(spec.undo?.toolName ? [spec.undo.toolName] : [])])], tables: [], connectors: [] };
  spec.sourceRunIds ??= [runId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)];
  spec.motivation ??= 'missing_capability';
  return spec;
}

/** Parse and contract-check a proposal. The spec, or every reason it is refused (for the model to fix). */
export function checkProposal(raw: Record<string, unknown>, catalog: ToolCatalog, runId: string): { ok: true; spec: LearnedToolSpec } | { ok: false; reasons: string[] } {
  let spec: LearnedToolSpec;
  try {
    spec = parseLearnedToolSpec(completeProposal(raw, catalog, runId));
  } catch (e) {
    return { ok: false, reasons: e instanceof LearnedToolSpecError ? e.reasons : [String((e as Error)?.message ?? e)] };
  }
  const contract = checkContract(spec, catalog);
  if (!contract.ok) return { ok: false, reasons: contract.violations };
  return { ok: true, spec };
}

// ─── running a learned tool: every step through the gateway, like a direct call ──────────────────────────

export class LearnedStepError extends Error {
  constructor(message: string, readonly step: { tool: string; outcome: string; code?: string }) {
    super(message);
    this.name = 'LearnedStepError';
  }
}

export interface StepRunner {
  gateway: () => ToolGateway | null;
  /** The tools the run in progress may use (its allowedTools), or null outside a run: a step outside them is refused. */
  allowedSteps: () => ReadonlySet<string> | null;
  /** Writes a DENIED line for a step refused here (it never reached the gateway). */
  refuse: (step: { tool: string; args: Record<string, unknown>; reason: string; code: string; runContext: RunContext }) => Promise<void>;
}

/** Run `spec` on `input`: each step goes through `gateway.forRun(...)`, so every wrapper and rule applies. */
export async function runLearnedTool(spec: LearnedToolSpec, input: Record<string, unknown>, context: unknown, steps: StepRunner) {
  const runKey = runKeyOf(context);
  const gateway = steps.gateway();
  if (!runKey || !gateway) throw new Error('a learned tool runs inside an agent run only');
  // The run's own context (the handler got its per-call intent key): each step gets its own intent from the gateway.
  const rc = { ...(context as RunContext), idempotencyKey: runKey };
  const tools = await gateway.forRun(rc);
  const done: Array<{ tool: string; outcome: string }> = [];
  const output = await runProgram(spec, input, async (tool, args) => {
    const cli = cliToolName(tool);
    if (!cli) throw new LearnedStepError(`${tool} is not a tool a learned tool may call`, { tool, outcome: 'blocked' });
    const allowed = steps.allowedSteps();
    if (!allowed || !allowed.has(cli)) {
      const reason = `${cli} is not a tool this run may use, so a learned tool may not use it either`;
      await steps.refuse({ tool: cli, args, reason, code: 'LEARNED_STEP_NOT_ALLOWED', runContext: rc });
      done.push({ tool: cli, outcome: 'blocked' });
      throw new LearnedStepError(reason, { tool: cli, outcome: 'blocked', code: 'LEARNED_STEP_NOT_ALLOWED' });
    }
    const r: any = await tools.invoke(cli, argsToCli(args), rc);
    done.push({ tool: cli, outcome: r.outcome });
    // A refused or failed step stops the tool: no later step runs on a result that never came.
    if (r.outcome !== 'success') throw new LearnedStepError(`step ${done.length} (${cli}) ${r.outcome}: ${String(r.reason ?? r.error ?? r.code ?? '').slice(0, 300)}`, { tool: cli, outcome: r.outcome, code: r.code });
    return primitiveFields(r.value, MAX_RUNTIME_STRING);
  });
  return { tool: spec.name, output, steps: done };
}

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };
const zodOf = (t: string) => (t === 'string' ? z.string() : t === 'boolean' ? z.boolean() : t === 'integer' ? z.number().int() : z.number());

/** A kept tool as the gateway offers it: learned__<name>, its input typed from its spec. */
export function learnedToolDefinition(row: LearnedToolRow, steps: StepRunner): ToolDefinition<any> {
  const spec = row.spec;
  const shape: Record<string, z.ZodType> = {};
  for (const [k, p] of Object.entries(spec.inputSchema.properties)) shape[k] = spec.inputSchema.required.includes(k) ? zodOf(p.type) : zodOf(p.type).optional();
  return {
    name: gatewayName(spec.name),
    description: `A tool learned in this project (kept after its held-out check passed ${row.heldoutPassed}/${row.heldoutCases}): ${spec.description} `
      + `Steps: ${spec.steps.map((s) => cliToolName(s.tool) ?? s.tool).join(' then ')}. Each step is checked by the rules and recorded like a direct call.`,
    argsSchema: z.object({ ...shape, ...SCOPED }).strict() as unknown as ToolDefinition['argsSchema'],
    // The call itself changes nothing (like agent.delegate): each step is its own governed, audited, read-back call.
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 280_000,
    handler: async ({ args, context }: { args: Record<string, unknown>; context?: unknown }) => {
      const input = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'workspaceId' && k !== 'workspace_id'));
      return runLearnedTool(spec, input, context, steps);
    },
  };
}

/** The per-run source of kept tools (the gateway asks it at the start of every run). */
export function learnedToolSource(rows: () => readonly LearnedToolRow[], steps: StepRunner) {
  return {
    name: 'learned-tools',
    prefix: LEARNED_TOOL_PREFIX,
    list: async () => rows().slice(0, MAX_OFFERED_TOOLS).map((r) => learnedToolDefinition(r, steps)),
  };
}

export const PROPOSE_DESCRIPTION = 'Write a new tool when the same few steps keep coming up, or a step you need is several calls: a small program '
  + 'whose steps each call one existing tool (file.read, file.list, file.search, file.write, file.edit, shell.run), with arguments '
  + 'that are literals or references: {"$ref":"input.<field>"} or {"$ref":"steps.<i>.args.<k>"} or {"$ref":"steps.<i>.result.<field>"}. '
  + 'Names in a spec are lower_snake: an argument or result field oldText is old_text. '
  + 'spec: {name (lower_snake, 3-40), description, inputSchema:{type:"object",properties:{f:{type:"string"}},required:["f"]}, '
  + 'outputSchema (same shape), steps:[{tool, args}] (1-6), output:{field:{"$ref":...}}}. Code checks it strictly and computes what '
  + 'it may reach. Give input to run it now (each step is checked and recorded like a direct call). Proposing never keeps it: '
  + 'a tool is kept for this project only when its pattern shows up in 3 runs whose goal was proven and it passes a held-out '
  + 'replay of runs it never saw; then it is offered as learned__<name>. Proposing a kept name proposes a new version of it.';

export interface ProposeHooks extends StepRunner {
  catalog: () => ToolCatalog;
  /** Stores a checked proposal for the run's project. */
  proposed: (spec: LearnedToolSpec) => void;
  /** Names of the project's kept tools (to say when a proposal is a new version). */
  keptNames: () => readonly string[];
}

export function proposeTool(hooks: ProposeHooks): ToolDefinition<any> {
  return {
    name: TOOL_PROPOSE,
    description: PROPOSE_DESCRIPTION,
    argsSchema: z.object({
      spec: z.record(z.string(), z.unknown()),
      input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      ...SCOPED,
    }).strict() as unknown as ToolDefinition['argsSchema'],
    // Proposing changes nothing; a trial's steps are each governed, audited calls (like agent.delegate).
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 280_000,
    handler: async ({ args: a, context }: { args: { spec: Record<string, unknown>; input?: Record<string, unknown> }; context?: unknown }) => {
      const runKey = runKeyOf(context);
      if (!runKey) throw new Error('tool.propose works inside an agent run only');
      const c = checkProposal(a.spec, hooks.catalog(), runKey);
      if (!c.ok) throw new Error(`tool spec refused: ${c.reasons.slice(0, 12).join('; ')}. Fix it and call tool.propose again.`);
      hooks.proposed(c.spec);
      const newVersion = hooks.keptNames().includes(c.spec.name);
      const base = {
        accepted: true, name: c.spec.name, kept: false, riskClass: c.spec.riskClass,
        note: (newVersion ? `a new version of the kept tool ${c.spec.name}: it replaces it only if it passes the same held-out check. ` : '')
          + 'Stored as a proposal: it is kept only when its steps show up in 3 runs whose goal was proven and it reproduces runs it never saw.',
      };
      if (!a.input) return base;
      try {
        return { ...base, trial: await runLearnedTool(c.spec, a.input, context, hooks) };
      } catch (e) {
        throw new Error(`the trial stopped: ${String((e as Error)?.message ?? e).slice(0, 400)}`);
      }
    },
  };
}

// ─── after a proven run: record, mine, admit ─────────────────────────────────────────────────────────────

/** The frozen learner (learner-source.ts), run in the Rust sandbox: no network, writes only in an empty folder. */
export function sandboxedLearner(runner: string | null, run: typeof runSandboxed = runSandboxed): Learner | null {
  if (!runner) return null;
  return async (job) => {
    const base = join(homedir(), '.cache');
    const dir = mkdtempSync(join(existsSync(base) ? base : homedir(), 'scarloop-tool-learn-'));
    try {
      writeFileSync(join(dir, 'job.json'), JSON.stringify(job), { mode: 0o600 });
      const node = realpathSync(process.execPath);
      const r = await run({
        command: ['/bin/sh', '-c', 'exec "$0" -e "$1" < job.json', node, LEARNER_SOURCE], cwd: dir,
        allow_read: [dir, dirname(dirname(node)), ...['/usr', '/bin', '/opt/homebrew'].filter((d) => existsSync(d))],
        allow_write: [dir], network: false, env: { LANG: 'en_US.UTF-8' }, protect_secrets: true,
        limits: { wall_ms: 20_000, stdout_bytes: 64 * 1024, stderr_bytes: 4096 },
      } as any, { binary: runner, env: { [SANDBOX_FLAG]: 'true' } });
      if (r.error || r.exit_code !== 0 || r.stdout_truncated) throw new Error(`learner sandbox: ${r.error?.code ?? 'exit ' + r.exit_code}${r.stdout_truncated ? ', output truncated' : ''}`);
      return r.stdout;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** A model proposal as a learner: its spec, bound to the evaluator's training runs (it never sees the held-out ones). */
export function proposalLearner(spec: LearnedToolSpec): Learner {
  return async (job) => JSON.stringify({ ...spec, sourceRunIds: job.training.map((o) => o.runId).slice(0, 50) });
}

export interface ToolLearnResult {
  book: ToolBook;
  recorded: boolean;
  kept: Array<{ name: string; version: number; learner: 'model' | 'built-in'; heldOut: string }>;
  refused: Array<{ name: string; code: string; why: string }>;
  /** Every decision of the one admission pipeline (runtime/improve.ts) in this run. */
  verdicts: ImprovementVerdict[];
}

const STAGE_OF: Record<string, 'shape' | 'safety' | 'evidence' | 'held_out'> = {
  learner_failed: 'shape', spec_invalid: 'shape', contract_violation: 'safety', too_few_runs: 'evidence', source_runs_leak: 'evidence', heldout_failed: 'held_out',
};

export async function learnToolsFromProvenRun(input: {
  book: ToolBook; root: string; runId: string;
  toolResults: readonly { toolName: string; outcome: string; args?: Record<string, unknown>; value?: unknown }[];
  catalog: ToolCatalog; learner: Learner | null; now: number;
}): Promise<ToolLearnResult> {
  const book: ToolBook = JSON.parse(JSON.stringify(input.book ?? {}));
  const pt: ProjectTools = { ...emptyProject(), ...(book[input.root] ?? {}) };
  book[input.root] = pt;
  const out: ToolLearnResult = { book, recorded: false, kept: [], refused: [], verdicts: [] };
  const log = callLog(input.runId, input.toolResults);
  if (log.calls.filter((c) => c.tool !== OTHER_CALL).length >= 2 && !pt.runs.some((r) => r.runId === log.runId)) {
    pt.runs = [...pt.runs, log].slice(-MAX_RECORDED_RUNS);
    out.recorded = true;
  }
  const registry = new LearnedToolRegistry(new BookToolStore(pt.rows));
  for (const pattern of minePatterns(pt.runs).slice(0, MAX_PATTERNS_PER_RUN)) {
    const proposals = pt.proposals.filter((p) => p.spec.steps.length === pattern.tools.length && p.spec.steps.every((s, i) => s.tool === pattern.tools[i]));
    const sig = `${pattern.occurrences.map((o) => o.runId).sort().join(',')}|${proposals.map((p) => p.digest).join(',')}`;
    if (pt.tried[pattern.key]?.sig === sig) continue;
    const candidates: Array<{ learner: Learner; kind: 'model' | 'built-in'; label: string }> = [
      ...proposals.map((p) => ({ learner: proposalLearner(p.spec), kind: 'model' as const, label: p.spec.name })),
      ...(input.learner ? [{ learner: input.learner, kind: 'built-in' as const, label: pattern.tools.join('_then_') }] : []),
    ];
    let result = 'refused';
    for (const c of candidates) {
      // The frozen admission does the tool's own checks (strict spec, frozen list, contract, held-out replay); the one
      // improve pipeline then puts its outcome through the same stages and the same held-out scorer as rules and
      // lessons. A tool is registered only when BOTH keep it.
      const r = await admitLearnedTool({ pattern, catalog: input.catalog, learner: c.learner });
      const name = (r.admitted ? r.admission.spec.name : r.rejection.spec?.name) ?? c.label;
      const refusedAt = (stage: string) => (!r.admitted && STAGE_OF[r.rejection.code] === stage ? r.rejection.reasons.slice(0, 3).join('; ') || r.rejection.code : null);
      const report = r.admitted ? r.admission.heldOut : r.rejection.heldOut;
      const verdict = await admitImprovement({
        kind: 'tool', name,
        shape: () => refusedAt('shape'),
        safety: () => refusedAt('safety'),
        evidence: () => refusedAt('evidence') ?? (pattern.occurrences.length >= MINER_DEFAULTS.minRuns ? null : `seen in ${pattern.occurrences.length} proven run(s); ${MINER_DEFAULTS.minRuns} needed`),
        heldOut: (): HeldOutCase[] => {
          if (!report) return [];
          const failed: HeldOutCase[] = report.failures.map((f) => ({ id: f.runId, passed: false, why: f.reason }));
          const ids = r.admitted ? r.admission.heldOutRunIds.filter((id) => !report.failures.some((f) => f.runId === id)) : [];
          const passed: HeldOutCase[] = Array.from({ length: Math.max(0, report.cases - failed.length) }, (_, k) => ({ id: ids[k] ?? `case ${k + 1}`, passed: true }));
          return [...failed, ...passed];
        },
      });
      out.verdicts.push(verdict);
      if (!r.admitted || !verdict.kept) {
        out.refused.push({ name, code: r.admitted ? 'improve_' + verdict.stage : r.rejection.code, why: (verdict.why ?? (r.admitted ? '' : r.rejection.reasons.slice(0, 3).join('; '))).slice(0, 400) });
        continue;
      }
      const row = await registry.register(input.root, r.admission);
      pt.proofs.push({
        name: row.name, version: row.version, patternKey: pattern.key, learner: c.kind,
        heldOut: { cases: r.admission.heldOut.cases, passed: r.admission.heldOut.passed },
        trainingRunIds: [...r.admission.trainingRunIds], heldOutRunIds: [...r.admission.heldOutRunIds], keptAt: input.now,
      });
      out.kept.push({ name: row.name, version: row.version, learner: c.kind, heldOut: `${r.admission.heldOut.passed}/${r.admission.heldOut.cases}` });
      result = `kept ${row.name} v${row.version}`;
      break;
    }
    if (!candidates.length) result = 'no learner';
    pt.tried[pattern.key] = { sig, result };
  }
  return out;
}

/** Store a checked proposal for a project (newest wins for a name). */
export function addProposal(book: ToolBook, root: string, spec: LearnedToolSpec, now: number): ToolBook {
  const next: ToolBook = JSON.parse(JSON.stringify(book ?? {}));
  const pt: ProjectTools = { ...emptyProject(), ...(next[root] ?? {}) };
  next[root] = pt;
  const digest = specDigest(spec);
  pt.proposals = [...pt.proposals.filter((p) => p.spec.name !== spec.name), { spec, digest, at: now }].slice(-MAX_PROPOSALS);
  return next;
}

export type { Pattern };
