// The RLM for the scarloop CLI. A large text (a big file, a whole folder) is never put into the agent's prompt: it is a
// variable in a sandboxed Node.js session, the model writes small cells to search and slice it, and asks helper
// questions about slices. Every helper question is an audited call through its own gateway (rlm.subcall, decided by
// the CLI's own tables, written to the CLI's signed chain), and the whole tree has one token allowance (the engine's
// ledger).
//
// The session runs in the Rust sandbox runner, never on the host: one fresh folder per tree, `node` only, no
// network, writes only in that folder, a wall-clock limit per cell; the folder is deleted when the tree ends.
import { createHash, randomUUID } from 'node:crypto';
import { promises as fsp, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { runSandboxed, SANDBOX_FLAG } from '../../../libs/agent-runtime/src/guard/sandbox-runner.js';
import { createRlmSubcallRuntime, createRlmTool, InMemoryTreeLedger, type RlmContextSource, type RlmSandbox } from '../../../libs/agent-runtime/src/rlm/index.js';
import type { LLMProvider } from '../../../libs/agent-runtime/src/providers/types.js';
import type { ModelPrice } from '../../../libs/agent-runtime/src/model-routing/prices.js';
import type { AuditSink } from '../../../libs/agent-runtime/src/stores.js';
import type { RunContext } from '../../../libs/agent-runtime/src/types.js';

/** The whole tree's time, children included; inside file.read's 180 s timeout. */
export const RLM_WALL_CLOCK_MS = 150_000;

/**
 * Where the trees' folders live by default: outside every project, writable by the runner. Its own folder, NOT under
 * the build cache that shell.run may write: no command can drop a file into a live tree. The harness passes its own
 * (`cacheDir`, from the person's home it was started with), so a test never writes into the real home.
 */
export const defaultRlmCacheDir = () => join(homedir(), '.cache', 'scarloop-rlm');

/**
 * F2: a tree's folder name: `${taskId}-${8 hex}`, taskId `rlm-<uuid>` or a child `<parent>-c<depth>-<8 hex>`. Only a
 * folder of exactly this shape is ever swept.
 */
export const RLM_TREE_DIR = /^rlm-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-c\d+-[0-9a-f]{8})*-[0-9a-f]{8}$/;
/** A tree lives at most ~170 s (its lifetime), so a folder a day old has no live owner. */
export const RLM_SWEEP_AGE_MS = 86_400_000;

/** The cache folder's own name (defaultRlmCacheDir): the only folder sweepRlmCache may sweep. */
const RLM_CACHE_NAME = 'scarloop-rlm';

/** Why `dir` may not be swept, or null when it may. */
function refuseSweepRoot(dir: string): string | null {
  if (typeof dir !== 'string' || dir === '') return 'the cache folder is not named (an empty path)';
  if (!isAbsolute(dir)) return `the cache folder ${JSON.stringify(dir)} is not an absolute path`;
  const r = resolve(dir);
  if (dirname(r) === r) return 'the cache folder is the filesystem root';
  if (r === resolve(homedir())) return 'the cache folder is the home folder';
  if (basename(r) !== RLM_CACHE_NAME) return `the cache folder ${JSON.stringify(r)} is not named ${RLM_CACHE_NAME}`;
  return null;
}

/**
 * F2: remove tree folders left by earlier processes (a crash, a kill, the runner failing before the fix): only direct
 * children of `dir` named like a tree (RLM_TREE_DIR), only real folders (never a symlink), only older than `maxAgeMs`.
 * `dir` itself missing, not a folder, or a symlink: nothing is touched. Never throws; an entry that fails is kept.
 * Review round 2 (a DELETE path: `sweepRlmCache('')` swept the CURRENT folder): before anything else the root is refused
 * (nothing deleted, `refused` says why) unless it is an absolute path, not the filesystem root, not the home folder,
 * and named `scarloop-rlm`, the cache folder's own name: the only folder this function may sweep.
 */
export async function sweepRlmCache(dir: string, opts: { now?: () => number; maxAgeMs?: number } = {}): Promise<{ removed: string[]; kept: number; refused?: string }> {
  const refused = refuseSweepRoot(dir);
  if (refused !== null) return { removed: [], kept: 0, refused };
  // Minor 7: `dir/` would make lstat follow a link (a path ending in `/` names what the link points to); resolve drops it.
  // A symlinked PARENT (`~/.cache` -> another disk) is swept by design: the cache folder itself is never a link.
  dir = resolve(dir);
  const now = opts.now ?? Date.now;
  const maxAge = opts.maxAgeMs ?? RLM_SWEEP_AGE_MS;
  const removed: string[] = [];
  let kept = 0;
  try {
    const top = await fsp.lstat(dir);
    if (!top.isDirectory() || top.isSymbolicLink()) return { removed, kept };
  } catch { return { removed, kept }; }
  let names: string[];
  try { names = await fsp.readdir(dir); } catch { return { removed, kept }; }
  for (const name of names) {
    try {
      if (!RLM_TREE_DIR.test(name)) { kept++; continue; }
      const full = join(dir, name);
      const st = await fsp.lstat(full);
      if (!st.isDirectory() || st.isSymbolicLink() || !(now() - st.mtimeMs > maxAge)) { kept++; continue; }
      // fs.rm removes a link inside the folder as a link; it never follows one.
      await fsp.rm(full, { recursive: true, force: true });
      removed.push(name);
    } catch { kept++; }
  }
  return { removed, kept };
}
/** A price for a model the CLI has no entry for: the tree's money allowance then still bounds it, never 0. */
export const FALLBACK_PRICE: ModelPrice = Object.freeze({ inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 2_000_000 });

/**
 * The REPL kernel: host-written, it runs inside the sandbox for the whole tree. It keeps ONE JavaScript context, so
 * what a cell defines (variables, functions) is still there in the next cell: the "persistent symbolic programming" of
 * an RLM. Cells arrive as files in rlm/queue (N.cell names the cell's code file); each result is written as N.out
 * ({exitCode, stdout}). Top-level `const` / `let` become `var`, so a later cell may define a name again, as in a
 * notebook. A cell that never finishes is cut by vm's timeout; async output is collected until it goes quiet.
 */
export const KERNEL_SOURCE = String.raw`'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const dir = process.argv[2];
const cellMs = Number(process.argv[3]) || 30000;
const queue = path.join(dir, 'rlm', 'queue');
fs.mkdirSync(queue, { recursive: true });
let out = '';
const text = (v) => (typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
const sink = { write: (s) => { out += String(s); return true; } };
const say = (...a) => { out += a.map(text).join(' ') + '\n'; };
const fakeProcess = { stdout: sink, stderr: sink, env: {}, argv: [], cwd: () => dir, exit: (c) => { throw Object.assign(new Error('exit'), { kernelExit: c ?? 0 }); } };
const ctx = vm.createContext({
  require, Buffer, URL, TextEncoder, TextDecoder, structuredClone, queueMicrotask,
  setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
  console: { log: say, info: say, warn: say, error: say, debug: say }, process: fakeProcess,
});
process.on('uncaughtException', (e) => { out += String((e && e.stack) || e) + '\n'; });
process.on('unhandledRejection', (e) => { out += String((e && e.stack) || e) + '\n'; });
const toVar = (code) => code.replace(/^(const|let)(\s)/gm, 'var$2');
const quiet = async () => { let last = -1; for (let i = 0; i < 20 && out.length !== last; i++) { last = out.length; await new Promise((r) => setTimeout(r, 100)); } };
let next = 1;
async function loop() {
  for (;;) {
    if (fs.existsSync(path.join(dir, 'rlm', 'stop'))) process.exit(0);
    const req = path.join(queue, next + '.cell');
    if (!fs.existsSync(req)) { await new Promise((r) => setTimeout(r, 15)); continue; }
    const file = fs.readFileSync(req, 'utf8').trim();
    out = '';
    let exitCode = 0;
    try {
      const code = fs.readFileSync(file, 'utf8');
      const r = vm.runInContext(toVar(code), ctx, { timeout: cellMs, filename: path.basename(file) });
      if (r && typeof r.then === 'function') await Promise.race([r, new Promise((res) => setTimeout(res, cellMs))]);
      await quiet();
    } catch (e) {
      if (e && e.kernelExit !== undefined) exitCode = e.kernelExit;
      else { out += String((e && e.stack) || e) + '\n'; exitCode = 1; }
    }
    const tmp = path.join(queue, next + '.out.tmp');
    fs.writeFileSync(tmp, JSON.stringify({ exitCode, stdout: out }));
    fs.renameSync(tmp, path.join(queue, next + '.out'));
    next += 1;
  }
}
loop();
`;

/**
 * One tree's sandbox: a fresh folder and ONE kernel process for the whole tree, started through the Rust runner (no
 * network, writes only in the folder, a wall limit for the tree). Each cell goes to the live kernel, so its variables
 * persist. If the kernel dies, the cell reports the sandbox as terminated (the engine stops the tree).
 */
export class RunnerRlmSandbox implements RlmSandbox {
  readonly isolation = 'os-sandbox';
  readonly workspaceRoot: string;
  /** The kernel's run; it never rejects (a runner failure is kept in kernelError), so nothing is left unhandled. */
  private kernel: Promise<unknown> | null = null;
  private kernelDone = false;
  /** Why the runner failed (non-JSON output, a missing binary), or null. */
  kernelError: unknown = null;
  private count = 0;
  /** `onKernelError`: told the runner's error when it fails (createLocalRlm keeps it per tree folder, Minor 8). */
  constructor(private readonly dir: string, private readonly binary: string, private readonly lifetimeMs = 170_000,
    private readonly onKernelError?: (error: unknown) => void) {
    this.workspaceRoot = dir;
  }
  private inside(rel: string): string {
    const p = normalize(rel.startsWith(this.dir + sep) ? rel : join(this.dir, rel));
    if (!p.startsWith(this.dir + sep)) throw new Error('RLM path outside the sandbox folder');
    return p;
  }
  async writeWorkspaceFile(rel: string, content: Buffer, _pre: { kind: 'create' }, options?: { maxBytes?: number }) {
    if (options?.maxBytes !== undefined && content.length > options.maxBytes) throw new Error('RLM file over its size limit');
    const p = this.inside(rel);
    await fsp.mkdir(dirname(p), { recursive: true });
    // create-only: a file the cell (or an earlier step) made is never overwritten
    await fsp.writeFile(p, content, { flag: 'wx' });
    return { path: rel, bytes: content.length };
  }
  async collectWorkspaceFile(rel: string, options?: { maxBytes?: number }) {
    const body = await fsp.readFile(this.inside(rel));
    if (options?.maxBytes !== undefined && body.length > options.maxBytes) throw new Error('RLM file over its size limit');
    return { sha256: createHash('sha256').update(body).digest('hex') };
  }
  private async startKernel(cellMs: number) {
    const kernelFile = join(this.dir, '.kernel.js');
    await fsp.writeFile(kernelFile, KERNEL_SOURCE, { flag: 'wx' });
    const node = realpathSync(process.execPath);
    // node reads its own install (and the system libraries the runner always allows); nothing of the person's.
    const nodeHome = dirname(dirname(node));
    this.kernel = runSandboxed({
      command: [node, kernelFile, this.dir, String(cellMs)], cwd: this.dir,
      allow_read: [this.dir, nodeHome], allow_write: [this.dir], network: false,
      env: { LANG: 'en_US.UTF-8', NODE_OPTIONS: '' }, protect_secrets: true,
      limits: { wall_ms: this.lifetimeMs, stdout_bytes: 64 * 1024, stderr_bytes: 64 * 1024 },
    }, { binary: this.binary, env: { [SANDBOX_FLAG]: 'true' } })
      // F2: the rejection is handled HERE, at creation. Before, a failed runner rejected this promise: unhandled until
      // release, and release's await then threw before the folder was removed (899 of 901 folders left in the cache).
      .then((r) => r, (e) => { this.kernelError = e; try { this.onKernelError?.(e); } catch { /* never rejects */ } return null; })
      .finally(() => { this.kernelDone = true; });
  }
  async exec(request: { command: string; args?: readonly string[]; timeoutMs?: number; maxOutputBytes?: number }, signal?: AbortSignal) {
    if (request.command !== 'node') throw new Error('RLM runs node only');
    const cellFile = this.inside(String(request.args?.[0] ?? ''));
    const cellMs = request.timeoutMs ?? 30_000;
    if (!this.kernel) await this.startKernel(cellMs);
    const n = ++this.count;
    const queue = join(this.dir, 'rlm', 'queue');
    await fsp.mkdir(queue, { recursive: true });
    await fsp.writeFile(join(queue, `${n}.cell`), cellFile, { flag: 'wx' });
    const outFile = join(queue, `${n}.out`);
    const deadline = Date.now() + cellMs + 5_000;
    while (Date.now() < deadline && !this.kernelDone && !signal?.aborted) {
      try {
        const r = JSON.parse(await fsp.readFile(outFile, 'utf8')) as { exitCode: number; stdout: string };
        const max = request.maxOutputBytes ?? 64 * 1024;
        return { exitCode: r.exitCode, stdout: String(r.stdout).slice(0, max), timedOut: false, sandboxTerminated: false };
      } catch { await new Promise((res) => setTimeout(res, 20)); }
    }
    // No answer: the kernel died (sandbox terminated) or the cell ran past its time.
    return { exitCode: null, stdout: '', timedOut: !this.kernelDone, sandboxTerminated: this.kernelDone };
  }
  /** Stops the kernel and ALWAYS removes the folder; never throws (a folder that cannot be removed is left to sweepRlmCache). */
  async release() {
    try {
      try {
        await fsp.writeFile(join(this.dir, 'rlm', 'stop'), '');
      } catch { /* the folder may be gone, or the kernel never started */ }
      if (this.kernel) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // No catch: this race cannot reject. this.kernel never rejects (startKernel turns a runner failure into
        // kernelError at creation) and the timer only resolves. The outer finally removes the folder whatever happens.
        try {
          await Promise.race([this.kernel, new Promise((res) => { timer = setTimeout(res, 3_000); })]);
        } finally { if (timer) clearTimeout(timer); }
      }
    } finally {
      try {
        await fsp.rm(this.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch { /* left to the sweep at the next start */ }
    }
  }
}

/** What a run gives the RLM: its model (the run's own), the runner, the audit sink, the decision tables. */
export interface LocalRlmDeps {
  model: () => { llm: LLMProvider; modelId: string; price: ModelPrice } | null;
  runner: () => string | null;
  auditSink: AuditSink;
  policyEngine: any;
  /**
   * F2: the project text for a path (a file, a line range, or a folder's files joined) and the line saying what of it
   * was read, with the coding tools' rules (coding-tools projectSource). Its ProjectBoundaryError reaches file.read
   * unchanged, so the model reads why and what to ask instead.
   */
  projectSource: (path: string) => Promise<{ text: string; coverage: string }>;
  /** The text only (before F2); kept for compatibility, used only if a caller gives no projectSource. */
  projectText?: (path: string) => Promise<string>;
  /** Where the trees' folders go (default defaultRlmCacheDir()). */
  cacheDir?: string;
}

export interface RlmAnswer { treeId: string; answer: string; coverage: string; spend: { tokens: number; micros: number }; allowance: { tokens: number; micros: number } }

/**
 * `ask(path, question, context, signal)`: one RLM tree over the project text at `path`. Throws a coded error
 * (RlmToolError) when it cannot answer; the caller reports it as a failed read, never as an answer.
 */
export function createLocalRlm(deps: LocalRlmDeps) {
  const ledgers = new Map<string, InMemoryTreeLedger>();
  const ledgerFor = (ws: string) => { let l = ledgers.get(ws); if (!l) { l = new InMemoryTreeLedger(ws); ledgers.set(ws, l); } return l; };
  // The model calls are bounded by the tree ledger (tokens and money); the CLI keeps no second, daily meter.
  const usageStore = { reserve: async () => {}, settle: async () => {}, uncertain: async () => {} };
  const readSource = async (path: string): Promise<{ text: string; coverage: string }> => {
    if (deps.projectSource) return deps.projectSource(path);
    if (deps.projectText) { const text = await deps.projectText(path); return { text, coverage: `read ${path} (${Buffer.byteLength(text)} bytes)` }; }
    throw new Error('no project source');
  };
  // F2: the text each ask already read (before the tree starts), by ref, with how many asks hold it; the tool's
  // `project` source hands it over instead of reading again.
  const ready = new Map<string, { text: string; holders: number }>();
  const project: RlmContextSource = {
    kind: 'project',
    describe: 'a project file or folder path (a folder: its text files joined, secrets and build folders left out)',
    resolve: async (ref) => ready.get(ref)?.text ?? (await readSource(ref)).text,
  };
  const cacheDir = deps.cacheDir ?? defaultRlmCacheDir();
  // Minor 8: the last runner error per tree folder, and (per ask, through the async context) the folders its tree used,
  // so a tree that failed because the runner failed is reported with the runner's reason, not a bare library code.
  const kernelErrors = new Map<string, unknown>();
  const askDirs = new AsyncLocalStorage<string[]>();
  const tool = createRlmTool({
    allocate: async (taskId) => {
      const binary = deps.runner();
      if (!binary) throw new Error('no sandbox runner');
      const dir = join(cacheDir, `${taskId}-${randomUUID().slice(0, 8)}`);
      await fsp.mkdir(dir, { recursive: true });
      const real = realpathSync(dir);
      askDirs.getStore()?.push(real);
      return new RunnerRlmSandbox(real, binary, undefined, (e) => { kernelErrors.set(real, e); });
    },
    ledgerFor,
    runtime: (ws) => {
      const m = deps.model();
      if (!m) throw new Error('no model for this run');
      return createRlmSubcallRuntime({
        llm: m.llm, modelId: m.modelId, price: m.price, usageStore, ledgerFor,
        auditSink: deps.auditSink, assertWorkspaceContext: () => {}, policyEngine: deps.policyEngine,
      })(ws);
    },
    sources: [project],
    // The three parts of an RLM: the text as a variable (sources), variables that persist across cells (the
    // kernel above), and recursion: a cell may start a child RLM with RLM.rlm (its own REPL and budget share).
    recursion: true,
    wallClockMs: RLM_WALL_CLOCK_MS,
  });
  return async (path: string, question: string, context: RunContext, signal: AbortSignal): Promise<RlmAnswer> => {
    // The run's tool cap lists the agent's tools; this tree's helper questions use rlm.subcall, the ONLY tool its own
    // gateway has, so the cap grows by exactly that name for this call and nothing else.
    const cap = (context as { toolCap?: readonly string[] }).toolCap;
    const treeContext = cap === undefined ? context : { ...context, toolCap: [...cap, 'rlm.subcall'] };
    // F2: the source is read FIRST, outside the tool. The library turns any resolver failure into the bare code
    // RLM_SOURCE_FAILED (on the server the message may name rows); here the reason (over the 2 MiB limit, and what to
    // ask instead) is the model's to read, so a refusal is thrown to file.read as it is.
    const src = await readSource(path);
    const held = ready.get(path);
    if (held) { held.text = src.text; held.holders++; } else ready.set(path, { text: src.text, holders: 1 });
    const dirs: string[] = [];
    try {
      const r = (await askDirs.run(dirs, () => tool.handler({ args: { question, source: { kind: 'project', ref: path } }, context: treeContext, signal } as any))) as Omit<RlmAnswer, 'coverage'>;
      return { ...r, coverage: src.coverage };
    } catch (error) {
      // The newest folder with a runner error (a child tree's runs after its parent's).
      const failed = [...dirs].reverse().find((d) => kernelErrors.has(d));
      if (failed !== undefined) {
        const e = kernelErrors.get(failed);
        const first = String((e as { message?: unknown } | null)?.message ?? e).split('\n')[0].slice(0, 200);
        throw Object.assign(new Error(`RLM_SANDBOX_FAILED: the sandbox runner failed: ${first}`), { name: 'RlmSandboxError', code: 'RLM_SANDBOX_FAILED' });
      }
      throw error;
    } finally {
      for (const d of dirs) kernelErrors.delete(d);
      const h = ready.get(path);
      if (h && --h.holders <= 0) ready.delete(path);
    }
  };
}
