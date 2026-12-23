/**
 * 3 — the coding loop: edit → run the pinned checks → read the failures → repair → until green or out of budget.
 *
 * Doc: 50-work-breakdown/07-software-factory.md E1; 21-master-build-program.md
 * P6. The 2026 caution (SCAFFOLD-CEGIS, 2603.08520) is the reason for the
 * guards: iterative repair degrades safety unless the parts that define
 * "correct" are pinned out of the model's reach.
 *
 * What is pinned, and why the loop can trust its own green:
 *
 *   - The checks are a `PinnedValidationManifest` (sha-sealed by trusted server
 *     config). The model never chooses what "green" means.
 *   - `protectedPaths` name the files that define green — the test files and
 *     any check-defining files. The loop refuses any edit that touches them, so
 *     a "fix" that deletes or weakens a test cannot happen: it stops and says
 *     so (E1.2.2). This is the monotonic-safety guard, enforced on paths.
 *   - The FIRST validation is the attested fresh base (P6.1,
 *     `runPinnedValidation`): it proves the checkout is exactly the pinned
 *     revision before the model has touched anything, and records the honest
 *     red. Repairs re-run the SAME pinned checks post-edit
 *     (`runValidationChecks`); because the test files were never editable, that
 *     green measures the model's implementation against an untouched test.
 *
 * The loop stops on: all checks green; the same failure signature twice (no
 * progress); the iteration budget, wall clock or token budget spent; the model giving up; the
 * model repeating one tool call with the same arguments (CS-6, with the editor's loop stop on); a
 * protected-path edit; or an edit that will not apply. Every stop is honest —
 * it never launders a non-green outcome into a pass. Every attempt (baseline
 * and each repair) is handed to the recorder as one step (E1.2.3), the ledger +
 * artifact record P6.5 reads back.
 */
import { createHash } from 'node:crypto';
import { IsolatedExecutionError, type WorkspaceEditingSandbox } from '../isolated-execution/types.js';
import { applyExactEdit, decodeText, RepositoryToolError } from '../tools/repository.tool.js';
import {
  runCanaryCheck,
  runPinnedValidation,
  runValidationChecks,
  type CheckCanary,
  type PinnedValidationManifest,
  type ValidationCheckOutput,
  type ValidationReport,
  type ValidationSandbox,
  uncoveredTestPaths,
} from './validation.js';
import { stripAnsi, typeErrorDigest } from './type-diagnostics.js';
import { buildTraceDigest } from '../code-rank/exec-trace.js';
import { stampKey, TaskStateLedger, type FileStamp } from '../decision/task-state-ledger.js';
import type { StepContextRecord } from '../context/coding-step.js';

/** A sandbox the loop can both edit (P6.2) and attest/validate (P6.1). */
export type CodingLoopSandbox = WorkspaceEditingSandbox & ValidationSandbox;

/** Bytes fed back to the model per repair, and stored per attempt. Bounds the prompt and the artifact. */
export const MAX_FAILURE_TEXT_BYTES = 8 * 1024;
export const MAX_EDIT_TEXT_BYTES = 1024 * 1024;
/** Largest file read to show the source line at a failing test's frame. */
const MAX_TRACE_READ_BYTES = 512 * 1024;
const MAX_ITERATIONS_CEILING = 20;
/** X9: bounds on the impact set a run is handed. */
export const MAX_IMPACTED_FILES = 512;
export const MAX_IMPACTED_TESTS = 128;
/** The most files under protected paths the loop will fingerprint, and the largest it reads. */
export const MAX_PROTECTED_DIGEST_FILES = 500;
const PROTECTED_DIGEST_FILE_BYTES = 8 * 1024 * 1024;
/** The largest token cap a run may be given. */
export const MAX_TOKENS_CEILING = 50_000_000;

/** One file change the model proposes. Deletes, renames and mode changes are deliberately not offered. */
export type RepositoryEdit =
  | { op: 'create'; path: string; content: string }
  | { op: 'edit'; path: string; oldText: string; newText: string; expectedSha256?: string };

/** What the loop actually wrote, for the evidence record. Never carries file bytes. */
export interface AppliedEdit {
  op: 'create' | 'edit';
  path: string;
  sha256: string;
  byteLength: number;
}

export interface EditorInput {
  /** The task, e.g. "add a GET /health endpoint that returns 200". */
  goal: string;
  /** 1-based repair attempt number. */
  attempt: number;
  /** The most recent validation report (the attested baseline on attempt 1). */
  lastReport: ValidationReport;
  /** Sandbox-redacted, trimmed output of the last failing check — the repair prompt. */
  lastFailureText: string;
  /**
   * The same output uncut (still sandbox-redacted), for an editor that hands long logs to the RLM instead of the
   * prompt. The prompt itself still carries only `lastFailureText`.
   */
  lastFailureFullText?: string;
  /** X9: the authorised context packet and the impact set of the planned change, when the run has them. */
  context?: { packetDigest: string; impactedFiles: readonly string[] };
  /** What the task-state ledger knows that the model should not redo. Absent without a ledger. */
  taskState?: string;
  /**
   * The most tokens this proposal may spend (the step cap, or what is left of the run cap, whichever is smaller).
   * Absent when no cap is set.
   */
  tokenBudget?: number;
}

/**
 * Tokens one step spent, summed from each model call's usage. Input is the uncached part; cached input is counted
 * apart because it is priced apart.
 */
export interface StepTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface EditorProposal {
  edits: readonly RepositoryEdit[];
  /** The model chooses to stop rather than propose more edits. */
  done?: boolean;
  /** The tokens this proposal spent. Required when the run has a token cap. */
  usage?: StepTokenUsage;
  /** The editor stopped because the next model call would not fit in `tokenBudget`. */
  outOfTokens?: boolean;
  /** The compiled context this step's prompt was built from (budget, what was left out). */
  context?: StepContextRecord;
  /**
   * The editor stopped its conversation because the model made the same tool call (same name, same arguments)
   * `repeats` times with nothing changed in between. The loop ends the run as `repeated_tool_call` and says so.
   */
  loopStop?: { tool: string; repeats: number };
}

/**
 * What a build shows live, in order. Each event is a fact the loop or the editor already had in hand; nothing here
 * changes what the loop decides. `command` is the check's or the model's command line as run (cut to
 * `MAX_EVENT_COMMAND_CHARS`); a caller that stores it redacts it first.
 */
export type CodingLoopEvent =
  | { type: 'step_started'; attempt: number; phase: 'baseline' | 'repair' }
  | {
    type: 'check_finished'; attempt: number; phase: 'baseline' | 'repair'; checkId: string; kind: string; command: string;
    status: string; exitCode: number | null; durationMs: number | null;
  }
  | {
    type: 'step_finished'; attempt: number; phase: 'baseline' | 'repair'; outcome: CodingLoopStep['outcome'];
    stoppedReason?: CodingLoopStopReason; checksRun: number; checksPassed: number; edits: number;
  }
  | { type: 'command_finished'; attempt: number; command: string; status: string; exitCode: number | null; durationMs: number | null; timedOut: boolean }
  | { type: 'loop_stopped'; attempt: number; tool: string; repeats: number }
  | { type: 'loop_finished'; status: CodingLoopStatus; attempts: number };
export type CodingLoopEventSink = (event: CodingLoopEvent) => void;
/** The longest command line an event carries. */
export const MAX_EVENT_COMMAND_CHARS = 300;

/** A command line for an event: the words joined by spaces, cut to the bound. */
export function eventCommandLine(command: string, args: readonly string[] = []): string {
  const line = [command, ...args].join(' ');
  return line.length <= MAX_EVENT_COMMAND_CHARS ? line : `${line.slice(0, MAX_EVENT_COMMAND_CHARS - 1)}…`;
}

/** An observer never changes the run it watches; a throw from it is dropped here. */
export function safeEmit(sink: CodingLoopEventSink | undefined, event: CodingLoopEvent): void {
  if (!sink) return;
  try {
    sink(event);
  } catch {
    // The live view is a view: the build's evidence is the record, so a broken observer must not stop the build.
  }
}

/**
 * The model. In production this is the LLM behind the repository tools; in
 * tests it is scripted. It only ever PROPOSES; the loop decides what is applied
 * and what "green" is.
 */
export interface CodeEditor {
  propose(input: EditorInput): Promise<EditorProposal>;
  /**
   * True when `propose` may run commands in the sandbox (governed bash). A command can write any file, protected or
   * not, so the loop then fingerprints the protected paths and checks them after every proposal.
   */
  readonly runsCommands?: boolean;
}

export type CodingLoopStopReason =
  | 'refused_protected_path'
  | 'invalid_edit'
  | 'no_progress'
  | 'exhausted_budget'
  | 'gave_up'
  /** A check's canary did not make it fail, so its green would prove nothing. */
  | 'check_unproven'
  /** The model repeated one tool call with the same arguments (identical-tool-call loop stop). */
  | 'repeated_tool_call';

/** Whether a canaried check was shown, on this run, to be able to fail. */
export interface CheckCanaryResult {
  checkId: string;
  proven: boolean;
  /** Why it is or is not proven, in plain words (shown to the owner). */
  reason: string;
}

export type CodingLoopStatus = 'passed' | CodingLoopStopReason;

export interface CodingLoopStep {
  /** 0 = the attested baseline; 1..N = repair attempts. */
  attempt: number;
  phase: 'baseline' | 'repair';
  editsApplied: readonly AppliedEdit[];
  /** The validation report for this attempt; null only when the loop stopped before validating (a refused edit). */
  report: ValidationReport | null;
  outcome: 'passed' | 'failed' | 'stopped';
  stoppedReason?: CodingLoopStopReason;
  /** Trimmed failing output, present when this attempt failed and there is output. */
  failureText?: string;
  /** The report is an earlier run's, reused because every file the loop wrote has the same bytes. */
  reusedCheck?: { fromAttempt: number };
  /** These edits brought the files back to a state an earlier attempt already had. */
  repeatedWork?: { firstAttempt: number };
  /** Tokens the model spent on this attempt, when the editor reported them. */
  tokens?: StepTokenUsage;
  /** The repair step's compiled context record, for the evidence. */
  context?: StepContextRecord;
}

/** Receives every attempt as it completes, for the run ledger and artifacts (P6.5/P6.6). */
export interface CodingLoopRecorder {
  record(step: CodingLoopStep): Promise<void> | void;
}

export interface CodingLoopBudget {
  /** Hard cap on repair attempts after the baseline. 1..20. */
  maxIterations: number;
  /** Wall-clock ceiling for the whole loop, measured with `now()`. */
  wallClockMs: number;
  /** Token cap for the whole run (input + cached input + output). Absent = no token cap. */
  maxTokens?: number;
  /** Token cap for one repair step. At most `maxTokens` when both are set. */
  maxStepTokens?: number;
}

/** What the run spent against its caps. */
export interface CodingLoopTokens {
  used: StepTokenUsage;
  maxTokens?: number;
  maxStepTokens?: number;
  /**
   * True when a step or the run spent more than its cap. The over-cap step's
   * edits are never applied; this is the red that says the editor broke its budget.
   */
  overCap: boolean;
}

export interface CodingLoopInput {
  goal: string;
  manifest: PinnedValidationManifest;
  sandbox: CodingLoopSandbox;
  editor: CodeEditor;
  /**
   * Workspace-relative files/dirs the model may not edit — the test files and check-defining files.
   */
  protectedPaths: readonly string[];
  budget: CodingLoopBudget;
  recorder?: CodingLoopRecorder;
  /** Injectable clock, for deterministic budget tests. Defaults to Date.now. */
  now?: () => number;
  /**
   * X9: the authorised context packet and the impact set of the change. The editor is shown both. Every impacted test
   * must be run by a pinned test check, or the run is refused before any exec.
   */
  context?: CodingLoopContext;
  /**
   * opt-in task-state ledger. With it, a repair that leaves every file the loop wrote byte-identical to an earlier
   * failed attempt reuses that attempt's report instead of re-running the checks, and the repeat is flagged to the
   * step and to the next prompt. Only failed reports are ever reused; a green is always freshly run. No extra model
   * calls.
   */
  ledger?: CodingLoopLedger;
  /**
   * Every path, beyond those the loop wrote, whose bytes now differ from the attested base (files a check created or
   * changed, deletions). With a ledger they join a check's stamped inputs, so a tree a check changed is never served
   * an earlier result. Null or a throw means "unknown": that attempt's checks run and nothing is recorded.
   */
  treeInputs?: () => Promise<readonly string[] | null>;
  /**
   * Every repair step's prompt must come from the context compiler. When true, a proposal without its
   * compiled-context record, or one whose context is over its budget, stops the run before any edit is applied.
   */
  requireStepContext?: boolean;
  /**
   * The shadow history. Called BEFORE every file write the loop makes (a model edit, and WR-3's put-back), with the
   * file's bytes as they are right now (null: absent) and the bytes about to be written (null: a removal). The write
   * happens only after it resolves; a throw is a harness fault that ends the run, never an edit without its
   * checkpoint. The returned `applied` is called once the write is read back.
   */
  checkpoint?: CodingLoopCheckpoint;
  /**
   * The live step view. Called in order, synchronously, for each step started, each pinned check finished, each step
   * recorded, and once when the loop ends. A throw from it is dropped: it never changes the run.
   */
  onEvent?: CodingLoopEventSink;
}

/** One file write the loop is about to make, for the shadow history. */
export interface CheckpointEntry {
  attempt: number;
  reason: 'edit' | 'best_state_restore';
  path: string;
  before: Buffer | null;
  after: Buffer | null;
}
export type CodingLoopCheckpoint = (entry: CheckpointEntry) => Promise<{ applied(): Promise<void> }>;

/** The ledger the loop keys its check reports in. */
export type CodingLoopLedger = TaskStateLedger<{ report: ValidationReport; failureText: string }>;

/** A fresh ledger for one run, so callers need not reach into `decision/`. */
export function createCodingLoopLedger(): CodingLoopLedger {
  return new TaskStateLedger<{ report: ValidationReport; failureText: string }>();
}

/** X9: what a run knows about the change it is making. */
export interface CodingLoopContext {
  /** The ContextPacket digest: 64 lowercase hex. */
  packetDigest: string;
  /** Files the planned change reaches: the target and every consumer, tests included. */
  impactedFiles: readonly string[];
  /** The test subset of impactedFiles. Each must be named by a pinned `test` check. */
  impactedTests: readonly string[];
}

export interface CodingLoopResult {
  status: CodingLoopStatus;
  /** The attested fresh-base report (P6.1). */
  baseline: ValidationReport;
  /** Baseline plus every repair attempt, in order. */
  steps: CodingLoopStep[];
  /** The last validation report, or null if the loop stopped before validating a repair. */
  finalReport: ValidationReport | null;
  /** Number of repair attempts actually made (0 when the baseline was already green). */
  attempts: number;
  /** One entry per check that has a canary, in manifest order. Checks without one are not listed. */
  canaries: CheckCanaryResult[];
  /**
   * The validated state with the most passing pinned checks (the earliest on a tie). The tree the loop returns is
   * never below it: see `restoredToAttempt`.
   */
  best: { attempt: number; passedChecks: number };
  /** The attempt whose state the tree was put back to on exit, or null when no restore was needed. */
  restoredToAttempt: number | null;
  /** Tokens spent across every step, and the caps they were held to. */
  tokens: CodingLoopTokens;
}

export class CodingLoopConfigError extends Error {}

/**
 * Normalized, safe, workspace-relative segments; null for anything that must not
 * be applied. Exported so a project's protected paths are held to the same rule
 * the loop applies to every edit.
 */
export function normalizeRelPath(path: string): string[] | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512 || path.startsWith('/')) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return null;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return segments;
}

/**
 * True when `target` is, or is under, any protected entry. Compared on
 * normalized segments so `test/x.js` matched against `test` is caught and a
 * near-miss like `tests` against `test` is not.
 */
function isProtectedPath(target: string[], protectedPaths: readonly string[]): boolean {
  for (const entry of protectedPaths) {
    const protectedSegments = normalizeRelPath(entry);
    if (!protectedSegments) continue;
    if (protectedSegments.length <= target.length &&
        protectedSegments.every((segment, index) => segment === target[index])) {
      return true;
    }
  }
  return false;
}

/** A signature that is equal iff two reports failed the same checks the same way. Excludes timing. */
function failureSignature(report: ValidationReport): string {
  return JSON.stringify(report.checks.map((check) =>
    [check.id, check.status, check.exitCode, check.stdoutSha256 ?? '', check.stderrSha256 ?? '']));
}

/** How many pinned checks a report shows passed. */
export function passedChecks(report: ValidationReport): number {
  return report.checks.filter((check) => check.status === 'passed').length;
}

const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/**
 * Removes one workspace file the loop created, for a restore. A fixed script, never a shell; the path is a normalized
 * workspace-relative path.
 */
const REMOVE_FILE_SCRIPT = "require('node:fs').unlinkSync(process.argv[1])";

/**
 * Every file the loop has written, as it was before the loop touched it (null: the loop created it) and as it is now,
 * plus the best validated state's contents. Enough to put the tree back to the best state without a snapshot of the
 * whole workspace.
 */
class BestStateTracker {
  private readonly original = new Map<string, Buffer | null>();
  private readonly current = new Map<string, Buffer | null>();
  private bestFiles = new Map<string, Buffer | null>();
  /** True while the tree holds edits no check has run on. */
  unvalidated = false;
  best: { attempt: number; passedChecks: number; report: ValidationReport };

  constructor(baseline: ValidationReport) {
    this.best = { attempt: 0, passedChecks: passedChecks(baseline), report: baseline };
  }

  wrote(path: string, before: Buffer | null, after: Buffer): void {
    if (!this.original.has(path)) this.original.set(path, before);
    this.current.set(path, after);
    this.unvalidated = true;
  }

  /** A validated state. Snapshotted only when it RAISES the pass count; a tie keeps the earlier state. */
  validated(attempt: number, report: ValidationReport): void {
    this.unvalidated = false;
    const count = passedChecks(report);
    if (count > this.best.passedChecks) {
      this.best = { attempt, passedChecks: count, report };
      this.bestFiles = new Map(this.current);
    }
  }

  /** True when the tree is not provably at least as good as the best state. */
  needsRestore(lastReport: ValidationReport): boolean {
    return this.unvalidated || passedChecks(lastReport) < this.best.passedChecks;
  }

  /**
   * Puts every touched path back to its best-state content and reads each one
   * back. Throws when that cannot be shown: the tree would then hold a state no
   * check has seen, and nothing measured on it could be trusted.
   */
  async restore(sandbox: CodingLoopSandbox, checkpoint?: CodingLoopCheckpoint): Promise<void> {
    for (const [path, now] of this.current) {
      const target: Buffer | null = (this.bestFiles.has(path) ? this.bestFiles.get(path) : this.original.get(path)) ?? null;
      if (target === null && now === null) continue;
      if (target !== null && now !== null && target.equals(now)) continue;
      // Outside the try below, so a checkpoint that cannot be written ends the run as itself, not as a failed restore.
      const point = checkpoint ? await checkpoint({ attempt: this.best.attempt, reason: 'best_state_restore', path, before: now, after: target }) : null;
      try {
        if (target === null) {
          const result = await sandbox.exec({ command: 'node', args: ['-e', REMOVE_FILE_SCRIPT, path], timeoutMs: 30_000, maxOutputBytes: 4096 });
          if (result.exitCode !== 0) throw new Error('remove failed');
          let stillThere = true;
          try { await sandbox.collectWorkspaceFile(path, { maxBytes: MAX_EDIT_TEXT_BYTES }); } catch { stillThere = false; }
          if (stillThere) throw new Error('still present');
        } else {
          await sandbox.writeWorkspaceFile(path, target, now === null ? { kind: 'create' } : { kind: 'replace', expectedSha256: sha256Hex(now) });
          const back = await sandbox.collectWorkspaceFile(path, { maxBytes: MAX_EDIT_TEXT_BYTES });
          if (back.sha256 !== sha256Hex(target)) throw new Error('read-back differs');
        }
      } catch {
        throw new Error(`The best state (attempt ${this.best.attempt}) could not be restored at ${path}; the tree cannot be trusted.`);
      }
      if (point) await point.applied();
      this.current.set(path, target);
    }
  }
}

const cutFailureText = (full: string) => (full.length > MAX_FAILURE_TEXT_BYTES ? full.slice(0, MAX_FAILURE_TEXT_BYTES) : full);

/** Collects the last failing check's output, trimmed, redacted already by the sandbox. */
function failureCapture() {
  let last: { kind: ValidationCheckOutput['kind']; combined: string } | null = null;
  const sink = (output: ValidationCheckOutput) => {
    if (output.status === 'passed') return;
    last = { kind: output.kind, combined: [output.stdout, output.stderr].filter((part) => part.length > 0).join('\n') };
  };
  /**
   * The repair prompt for the last failing check. A failing typecheck leads with its parsed errors. A failing test
   * leads with its parsed execution trace — workspace frames and the source lines that ran — because runners print
   * the failure after every passing test, past the cut below.
   */
  const text = async (sandbox: CodingLoopSandbox, protectedPaths: readonly string[]): Promise<string> => {
    const captured = last as { kind: ValidationCheckOutput['kind']; combined: string } | null;
    if (!captured) return '';
    const { kind, combined } = captured;
    let digest: string | null = null;
    if (kind === 'typecheck') {
      digest = typeErrorDigest(combined, MAX_FAILURE_TEXT_BYTES);
    } else if (kind === 'test') {
      try {
        digest = await buildTraceDigest(combined, async (path) => {
          const file = await sandbox.collectWorkspaceFile(path, { maxBytes: MAX_TRACE_READ_BYTES });
          return decodeText(file.bytes);
        }, protectedPaths);
      } catch {
        digest = null; // the raw output still reaches the model
      }
    }
    return cutFailureText(digest ? `${digest}\n\n--- check output ---\n${combined}` : combined);
  };
  /** The last failing check's whole output, never put in a prompt by the loop. */
  const full = (): string => (last as { combined: string } | null)?.combined ?? '';
  return { sink, text, full };
}

/**
 * Every check with a canary must show, on this run, that it can fail. A green from a check that cannot fail — a
 * typecheck pointed at the wrong config, a script ending `|| true` — would otherwise count as proof.
 */
async function proveChecks(manifest: PinnedValidationManifest, sandbox: CodingLoopSandbox): Promise<CheckCanaryResult[]> {
  const results: CheckCanaryResult[] = [];
  for (const check of manifest.checks) {
    if (check.canary) results.push(await proveCheck(manifest, check.id, check.canary, sandbox));
  }
  return results;
}

async function proveCheck(
  manifest: PinnedValidationManifest,
  checkId: string,
  canary: CheckCanary,
  sandbox: CodingLoopSandbox,
): Promise<CheckCanaryResult> {
  const unproven = (reason: string): CheckCanaryResult => ({ checkId, proven: false, reason });
  let original: Awaited<ReturnType<CodingLoopSandbox['collectWorkspaceFile']>>;
  try {
    original = await sandbox.collectWorkspaceFile(canary.path, { maxBytes: MAX_EDIT_TEXT_BYTES });
  } catch {
    return unproven(`its canary file ${canary.path} could not be read`);
  }
  const text = decodeText(original.bytes);
  if (text === null) return unproven(`its canary file ${canary.path} is not text`);
  const planted = Buffer.from(`${text}${canary.append}`, 'utf8');
  if (planted.byteLength > MAX_EDIT_TEXT_BYTES) return unproven(`its canary file ${canary.path} is too large to plant into`);

  let written: Awaited<ReturnType<CodingLoopSandbox['writeWorkspaceFile']>>;
  try {
    written = await sandbox.writeWorkspaceFile(canary.path, planted, { kind: 'replace', expectedSha256: original.sha256 });
  } catch {
    return unproven(`its canary could not be planted in ${canary.path}`);
  }

  let output = '';
  let status: string;
  try {
    const result = await runCanaryCheck(manifest, checkId, sandbox, (out) => {
      output = stripAnsi([out.stdout, out.stderr].filter((part) => part.length > 0).join('\n'));
    });
    status = result.status;
  } finally {
    // Put the file back exactly, and read it back. If that cannot be shown,
    // every later green would be measured on a tree that still holds the
    // planted fault, so the run stops here with an error rather than go on.
    let restored = false;
    try {
      await sandbox.writeWorkspaceFile(canary.path, original.bytes, { kind: 'replace', expectedSha256: written.sha256 });
      const back = await sandbox.collectWorkspaceFile(canary.path, { maxBytes: MAX_EDIT_TEXT_BYTES });
      restored = back.sha256 === original.sha256;
    } catch {
      restored = false;
    }
    if (!restored) throw new Error(`The canary for check ${checkId} could not be removed from ${canary.path}; nothing after it can be trusted.`);
  }

  if (status === 'failed' && output.includes(canary.expect)) {
    return { checkId, proven: true, reason: `it failed on the planted fault ("${canary.expect}")` };
  }
  if (status === 'passed') return unproven('it passed with a planted fault in place, so its green proves nothing');
  if (status === 'failed') return unproven(`it failed, but its output never mentioned "${canary.expect}", so the failure was not the planted fault`);
  return unproven(`the check ended ${status} with the canary in place, so it proved nothing`);
}

/**
 * A fingerprint of every file under the protected paths, by its BYTES. Listed by a server-chosen git (literal
 * pathspecs, no hooks, no fsmonitor), read through the sandbox's own path- and symlink-checked reader, so git index
 * tricks (assume-unchanged, a commit, a staged copy) cannot hide an edit.
 */
async function protectedPathsDigest(sandbox: CodingLoopSandbox, protectedPaths: readonly string[]): Promise<string> {
  const paths = protectedPaths.filter((path) => normalizeRelPath(path) !== null);
  if (paths.length === 0) return 'none';
  const listed = await sandbox.exec({
    command: 'git',
    args: ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths],
    timeoutMs: 30_000,
    maxOutputBytes: 512 * 1024,
  });
  if (listed.exitCode !== 0 || listed.truncated) throw new Error('the protected files could not be listed');
  const files = [...new Set(listed.stdout.split('\0').filter((path) => path.length > 0))].sort();
  if (files.length > MAX_PROTECTED_DIGEST_FILES) {
    throw new CodingLoopConfigError(`protected paths hold more than ${MAX_PROTECTED_DIGEST_FILES} files; commands cannot be guarded`);
  }
  const hash = createHash('sha256');
  for (const file of files) {
    const read = await sandbox.collectWorkspaceFile(file, { maxBytes: PROTECTED_DIGEST_FILE_BYTES });
    hash.update(`${file}\0${read.sha256}\0`);
  }
  return `${files.length}:${hash.digest('hex')}`;
}

/** True when the protected files are exactly as fingerprinted; unreadable counts as changed. */
async function protectedPathsUnchanged(sandbox: CodingLoopSandbox, protectedPaths: readonly string[], expected: string): Promise<boolean> {
  try {
    return (await protectedPathsDigest(sandbox, protectedPaths)) === expected;
  } catch {
    return false;
  }
}

/** The applied edit, plus the file's bytes before (null: created) and after, for WR-3's tracker. Never stored as evidence. */
export async function applyEdit(
  sandbox: CodingLoopSandbox,
  edit: RepositoryEdit,
  /** Called with the exact before/after bytes just before the write; its `applied` after the write succeeded. */
  beforeWrite?: (before: Buffer | null, after: Buffer) => Promise<{ applied(): Promise<void> } | null>,
): Promise<{ applied: AppliedEdit; before: Buffer | null; after: Buffer }> {
  if (edit.op === 'create') {
    const content = Buffer.from(edit.content, 'utf8');
    if (content.byteLength > MAX_EDIT_TEXT_BYTES) {
      throw new RepositoryToolError('CONTENT_TOO_LARGE', 'created file exceeds the edit size limit');
    }
    // A checkpoint states what the file was. "Absent" is only recorded once the sandbox has shown it absent: a create
    // over an existing file is refused by the sandbox anyway, and must not leave a checkpoint saying it was not there.
    if (beforeWrite) {
      let exists = true;
      try { await sandbox.collectWorkspaceFile(edit.path, { maxBytes: MAX_EDIT_TEXT_BYTES }); } catch { exists = false; }
      if (exists) throw new RepositoryToolError('STALE_REVISION', 'the file to create already exists');
    }
    const point = beforeWrite ? await beforeWrite(null, content) : null;
    const written = await sandbox.writeWorkspaceFile(edit.path, content, { kind: 'create' });
    if (point) await point.applied();
    return { applied: { op: 'create', path: written.relativePath, sha256: written.sha256, byteLength: written.byteLength }, before: null, after: content };
  }
  const file = await sandbox.collectWorkspaceFile(edit.path, { maxBytes: MAX_EDIT_TEXT_BYTES });
  if (edit.expectedSha256 !== undefined && edit.expectedSha256 !== file.sha256) {
    throw new RepositoryToolError('STALE_REVISION', 'the file changed since the model read it');
  }
  const current = decodeText(file.bytes);
  if (current === null) throw new RepositoryToolError('BINARY_FILE', 'binary files cannot be text-edited');
  const next = Buffer.from(applyExactEdit(current, edit.oldText, edit.newText), 'utf8');
  if (next.byteLength > MAX_EDIT_TEXT_BYTES) {
    throw new RepositoryToolError('CONTENT_TOO_LARGE', 'edited file exceeds the edit size limit');
  }
  // The sandbox re-checks the same hash atomically with the write, so a change
  // between this read and that write is refused, not overwritten.
  const point = beforeWrite ? await beforeWrite(Buffer.from(file.bytes), next) : null;
  const written = await sandbox.writeWorkspaceFile(edit.path, next, { kind: 'replace', expectedSha256: file.sha256 });
  if (point) await point.applied();
  return { applied: { op: 'edit', path: written.relativePath, sha256: written.sha256, byteLength: written.byteLength }, before: Buffer.from(file.bytes), after: next };
}

/** A usage count the loop cannot trust is a harness fault, not a number to add. */
function assertStepUsage(usage: StepTokenUsage): void {
  const parts = [usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.totalTokens];
  if (!parts.every((part) => Number.isSafeInteger(part) && part >= 0) ||
      usage.totalTokens !== usage.inputTokens + usage.cachedInputTokens + usage.outputTokens) {
    throw new CodingLoopConfigError('the editor reported a token usage that is not whole, non-negative counts summing to its total');
  }
}

function validateConfig(input: CodingLoopInput): void {
  const { maxIterations, wallClockMs } = input.budget;
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > MAX_ITERATIONS_CEILING) {
    throw new CodingLoopConfigError(`budget.maxIterations must be an integer between 1 and ${MAX_ITERATIONS_CEILING}`);
  }
  if (!Number.isInteger(wallClockMs) || wallClockMs < 1) {
    throw new CodingLoopConfigError('budget.wallClockMs must be a positive integer');
  }
  const { maxTokens, maxStepTokens } = input.budget;
  for (const [name, value] of [['maxTokens', maxTokens], ['maxStepTokens', maxStepTokens]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_TOKENS_CEILING)) {
      throw new CodingLoopConfigError(`budget.${name} must be an integer between 1 and ${MAX_TOKENS_CEILING}`);
    }
  }
  if (maxTokens !== undefined && maxStepTokens !== undefined && maxStepTokens > maxTokens) {
    throw new CodingLoopConfigError('budget.maxStepTokens must not exceed budget.maxTokens');
  }
  if (typeof input.goal !== 'string' || input.goal.trim().length === 0) {
    throw new CodingLoopConfigError('goal must be a non-empty string');
  }
  if (!Array.isArray(input.protectedPaths)) {
    throw new CodingLoopConfigError('protectedPaths must be an array');
  }
  if (input.context !== undefined) validateContext(input.context, input.manifest);
}

/**
 * X9: the packet and impact set must be well-formed, and every impacted test
 * must be run by a pinned test check. A test the manifest does not run cannot
 * back a green, so the run is refused here rather than passed.
 */
function validateContext(context: CodingLoopContext, manifest: PinnedValidationManifest): void {
  if (typeof context.packetDigest !== 'string' || !/^[0-9a-f]{64}$/.test(context.packetDigest)) {
    throw new CodingLoopConfigError('context.packetDigest must be a sha256 hex digest');
  }
  if (!Array.isArray(context.impactedFiles) || context.impactedFiles.length > MAX_IMPACTED_FILES ||
    context.impactedFiles.some((path) => normalizeRelPath(path) === null)) {
    throw new CodingLoopConfigError(`context.impactedFiles must be at most ${MAX_IMPACTED_FILES} safe relative paths`);
  }
  if (!Array.isArray(context.impactedTests) || context.impactedTests.length > MAX_IMPACTED_TESTS ||
    context.impactedTests.some((path) => normalizeRelPath(path) === null)) {
    throw new CodingLoopConfigError(`context.impactedTests must be at most ${MAX_IMPACTED_TESTS} safe relative paths`);
  }
  const uncovered = uncoveredTestPaths(manifest, context.impactedTests);
  if (uncovered.length > 0) {
    throw new CodingLoopConfigError(`impact-set test ${uncovered[0]} is not run by any pinned test check`);
  }
}

/** The current bytes of every file the loop has written, read from the sandbox, not from the loop's memory. */
async function writtenStamps(sandbox: CodingLoopSandbox, paths: ReadonlySet<string>): Promise<FileStamp[] | null> {
  const stamps: FileStamp[] = [];
  for (const path of paths) {
    try {
      const file = await sandbox.collectWorkspaceFile(path, { maxBytes: MAX_EDIT_TEXT_BYTES });
      stamps.push({ path, sha256: file.sha256 });
    } catch {
      return null;
    }
  }
  return stamps;
}

/**
 * Runs the loop to a terminal status. Baseline is attested (P6.1); if it is
 * already green the loop makes no edits and returns `passed` with zero attempts.
 * Otherwise it repairs within budget, refusing any edit to a protected path and
 * stopping — never passing — when it cannot make honest progress.
 */
/** A step's prompt that was not compiled, or that is over its budget, is a fault, never a step. */
function checkStepContext(attempt: number, context: StepContextRecord | undefined): void {
  if (!context || typeof context !== 'object' || !Array.isArray(context.leftOut) || !Array.isArray(context.included)) {
    throw new CodingLoopConfigError(`attempt ${attempt}: the editor's prompt was not built by the context compiler (no compiled-context record)`);
  }
  if (!Number.isInteger(context.usedTokens) || !Number.isInteger(context.budgetTokens) || context.budgetTokens <= 0 || context.usedTokens > context.budgetTokens) {
    throw new CodingLoopConfigError(`attempt ${attempt}: step context is ${context.usedTokens} tokens, over its budget of ${context.budgetTokens}`);
  }
}

export async function runCodingLoop(input: CodingLoopInput): Promise<CodingLoopResult> {
  const result = await runCodingLoopSteps(input);
  // One end event per run, after every exit path (a stop may relabel the last recorded step).
  safeEmit(input.onEvent, { type: 'loop_finished', status: result.status, attempts: result.attempts });
  return result;
}

async function runCodingLoopSteps(input: CodingLoopInput): Promise<CodingLoopResult> {
  validateConfig(input);
  const { sandbox, editor, protectedPaths, budget, goal, context } = input;
  const now = input.now ?? Date.now;
  const startedAt = now();
  const steps: CodingLoopStep[] = [];
  // Each pinned check as it finishes, with the command it ran (from the pinned manifest, never the model).
  const commandOf = new Map(input.manifest.checks.map((check) => [check.id, eventCommandLine(check.command, check.args)]));
  const watchChecks = (attempt: number, phase: 'baseline' | 'repair', inner: (output: ValidationCheckOutput) => void) => (output: ValidationCheckOutput) => {
    inner(output);
    safeEmit(input.onEvent, {
      type: 'check_finished', attempt, phase, checkId: output.id, kind: output.kind, command: commandOf.get(output.id) ?? output.id,
      status: output.status, exitCode: output.exitCode ?? null, durationMs: output.durationMs ?? null,
    });
  };

  // The run's token spend, summed from what each proposal reported.
  const used: StepTokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const capped = budget.maxTokens !== undefined || budget.maxStepTokens !== undefined;
  let overCap = false;
  const tokens = (): CodingLoopTokens => ({
    used: { ...used },
    ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
    ...(budget.maxStepTokens !== undefined ? { maxStepTokens: budget.maxStepTokens } : {}),
    overCap,
  });

  const record = async (step: CodingLoopStep): Promise<void> => {
    steps.push(step);
    safeEmit(input.onEvent, {
      type: 'step_finished', attempt: step.attempt, phase: step.phase, outcome: step.outcome,
      ...(step.stoppedReason ? { stoppedReason: step.stoppedReason } : {}),
      checksRun: step.report?.checks.length ?? 0, checksPassed: step.report ? passedChecks(step.report) : 0, edits: step.editsApplied.length,
    });
    if (input.recorder) await input.recorder.record(step);
  };

  // Baseline: the attested fresh base. This proves the checkout is exactly the
  // pinned revision and records the honest starting red (or green).
  safeEmit(input.onEvent, { type: 'step_started', attempt: 0, phase: 'baseline' });
  const baselineCapture = failureCapture();
  const baseline = await runPinnedValidation(input.manifest, sandbox, watchChecks(0, 'baseline', baselineCapture.sink));
  const baselineFailureText = await baselineCapture.text(sandbox, protectedPaths);
  await record({
    attempt: 0,
    phase: 'baseline',
    editsApplied: [],
    report: baseline,
    outcome: baseline.status === 'passed' ? 'passed' : 'failed',
    ...(baseline.status === 'passed' || baselineFailureText.length === 0 ? {} : { failureText: baselineFailureText }),
  });

  // Before any green from a canaried check can count — the baseline's included — show that the check can fail. One
  // unproven check ends the run.
  const canaries = await proveChecks(input.manifest, sandbox);
  if (canaries.some((canary) => !canary.proven)) {
    return { status: 'check_unproven', baseline, steps, canaries, tokens: tokens(), finalReport: baseline, attempts: 0, best: { attempt: 0, passedChecks: passedChecks(baseline) }, restoredToAttempt: null };
  }
  if (baseline.status === 'passed') {
    return { status: 'passed', baseline, steps, canaries, tokens: tokens(), finalReport: baseline, attempts: 0, best: { attempt: 0, passedChecks: passedChecks(baseline) }, restoredToAttempt: null };
  }

  // An editor that runs commands could change a test without proposing an edit. Fingerprint the protected files now
  // (after the canaries put theirs back).
  const guardCommands = editor.runsCommands === true;
  const protectedDigest = guardCommands ? await protectedPathsDigest(sandbox, protectedPaths) : null;

  let lastReport = baseline;
  let lastFailureText = baselineFailureText;
  let lastFailureFullText = baselineCapture.full();
  let lastSignature = failureSignature(baseline);
  const { ledger } = input;
  /** Every path the loop has written this run: the inputs a reused check result is keyed to. */
  const written = new Set<string>();
  let taskState: string | undefined;

  // Every non-passing exit returns a tree at least as good as the best validated state. When the last state is worse
  // (or holds edits no check ran on), the tree is put back to the best state and the SAME pinned checks are re-run on
  // it, so the returned report is a measurement, not a memory. The status is never upgraded by that re-run: a flaky
  // green is not a pass.
  const tracker = new BestStateTracker(baseline);
  const end = async (status: CodingLoopStopReason, finalReport: ValidationReport, attempts: number): Promise<CodingLoopResult> => {
    let restoredToAttempt: number | null = null;
    if (tracker.needsRestore(finalReport)) {
      await tracker.restore(sandbox, input.checkpoint);
      finalReport = await runValidationChecks(input.manifest, sandbox);
      restoredToAttempt = tracker.best.attempt;
    }
    return { status, baseline, steps, canaries, tokens: tokens(), finalReport, attempts, best: bestSoFar(), restoredToAttempt };
  };
  const bestSoFar = () => ({ attempt: tracker.best.attempt, passedChecks: tracker.best.passedChecks });

  for (let attempt = 1; attempt <= budget.maxIterations; attempt += 1) {
    safeEmit(input.onEvent, { type: 'step_started', attempt, phase: 'repair' });
    if (now() - startedAt >= budget.wallClockMs) {
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'exhausted_budget' });
      return end('exhausted_budget', lastReport, attempt - 1);
    }

    // A run with nothing left of its token cap stops before the model is called again.
    const runLeft = budget.maxTokens === undefined ? undefined : budget.maxTokens - used.totalTokens;
    if (runLeft !== undefined && runLeft <= 0) {
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'exhausted_budget' });
      return end('exhausted_budget', lastReport, attempt - 1);
    }
    const tokenBudget = capped ? Math.min(runLeft ?? Infinity, budget.maxStepTokens ?? Infinity) : undefined;

    const proposal = await editor.propose({
      goal, attempt, lastReport, lastFailureText, lastFailureFullText,
      ...(context ? { context: { packetDigest: context.packetDigest, impactedFiles: context.impactedFiles } } : {}),
      ...(taskState ? { taskState } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    });

    // The loop, not the editor, decides whether the step stayed in budget. It counts what the editor reports, and
    // refuses to run capped on a missing count: an unmeasured step would make the cap a silent no-op.
    const stepTokens = proposal.usage;
    if (stepTokens !== undefined) {
      assertStepUsage(stepTokens);
      used.inputTokens += stepTokens.inputTokens;
      used.cachedInputTokens += stepTokens.cachedInputTokens;
      used.outputTokens += stepTokens.outputTokens;
      used.totalTokens += stepTokens.totalTokens;
    } else if (capped) {
      throw new CodingLoopConfigError('the run has a token cap but the editor reported no token usage for its proposal');
    }
    // A step whose prompt the compiler did not build (or over budget) is a fault, before any edit.
    if (input.requireStepContext) checkStepContext(attempt, proposal.context);
    const spent = { ...(stepTokens ? { tokens: stepTokens } : {}), ...(proposal.context ? { context: proposal.context } : {}) };

    if (protectedDigest !== null && !(await protectedPathsUnchanged(sandbox, protectedPaths, protectedDigest))) {
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'refused_protected_path', ...spent });
      // TB-1 + WR-3: a tampered tree is refused as it stands; no restore, and no check re-run on it.
      return { status: 'refused_protected_path', baseline, steps, canaries, tokens: tokens(), finalReport: lastReport, attempts: attempt, best: bestSoFar(), restoredToAttempt: null };
    }
    const overStep = budget.maxStepTokens !== undefined && stepTokens !== undefined && stepTokens.totalTokens > budget.maxStepTokens;
    const overRun = budget.maxTokens !== undefined && used.totalTokens > budget.maxTokens;
    if (overStep || overRun) {
      // Over the cap: the proposal is not applied, and the run says it overspent.
      overCap = true;
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'exhausted_budget', ...spent });
      return end('exhausted_budget', lastReport, attempt - 1);
    }
    if (proposal.outOfTokens) {
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'exhausted_budget', ...spent });
      return end('exhausted_budget', lastReport, attempt - 1);
    }
    // The identical-tool-call stop. The editor ended its conversation on a repeated call: the run stops and says which
    // tool, rather than spending another attempt (or being reported as the model giving up).
    if (proposal.loopStop) {
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'repeated_tool_call', ...spent });
      return end('repeated_tool_call', lastReport, attempt - 1);
    }
    if (proposal.done || !Array.isArray(proposal.edits) || proposal.edits.length === 0) {
      await record({ attempt, phase: 'repair', editsApplied: [], report: null, outcome: 'stopped', stoppedReason: 'gave_up', ...spent });
      return end('gave_up', lastReport, attempt - 1);
    }

    // Apply the proposed edits. A protected-path edit or an edit that will not
    // apply stops the loop honestly; neither is ever turned into a pass.
    const applied: AppliedEdit[] = [];
    let stop: CodingLoopStopReason | null = null;
    for (const edit of proposal.edits) {
      const normalized = normalizeRelPath(edit.path);
      if (!normalized) { stop = 'invalid_edit'; break; }
      if (isProtectedPath(normalized, protectedPaths)) { stop = 'refused_protected_path'; break; }
      try {
        const done = await applyEdit(sandbox, edit, input.checkpoint
          ? (before, after) => input.checkpoint!({ attempt, reason: 'edit', path: normalized.join('/'), before, after })
          : undefined);
        applied.push(done.applied);
        tracker.wrote(done.applied.path, done.before, done.after);
      } catch (error) {
        if (error instanceof RepositoryToolError || error instanceof IsolatedExecutionError) { stop = 'invalid_edit'; break; }
        throw error;
      }
    }
    if (stop) {
      await record({ attempt, phase: 'repair', editsApplied: applied, report: null, outcome: 'stopped', stoppedReason: stop, ...spent });
      return end(stop, lastReport, attempt);
    }

    // With a ledger, key this tree state to the current bytes of every file the loop has written. The same state as an
    // earlier failed attempt is repeated work, and its report is reused — but only after the ledger has re-read every
    // one of those hashes from the sandbox.
    let reused: { report: ValidationReport; failureText: string; fromAttempt: number } | null = null;
    let repeat: { firstAttempt: number } | null = null;
    let stamps: FileStamp[] | null = null;
    if (ledger) {
      for (const edit of applied) {
        written.add(edit.path);
        ledger.noteFile(edit.path, edit.sha256);
      }
      // The key covers the whole tree as it differs from the base, not only what the loop wrote; an unknown tree is
      // never served from the ledger.
      let extra: readonly string[] | null = [];
      if (input.treeInputs) {
        try { extra = await input.treeInputs(); } catch { extra = null; }
      }
      stamps = extra === null ? null : await writtenStamps(sandbox, new Set([...written, ...extra]));
      if (stamps && stamps.length === 0) stamps = null;
      if (stamps) {
        const tree = `${input.manifest.sha256}:${stampKey(stamps)}`;
        const work = ledger.noteWork(`tree:${tree}`, attempt);
        if (work.repeated) repeat = { firstAttempt: work.firstAttempt };
        const hit = await ledger.reuseCheck(`checks:${tree}`, async (path) =>
          (await sandbox.collectWorkspaceFile(path, { maxBytes: MAX_EDIT_TEXT_BYTES })).sha256);
        // A green is never reused: only failed reports are recorded, and this re-asserts it.
        if (hit && hit.result.report.status !== 'passed') reused = { ...hit.result, fromAttempt: hit.attempt };
      }
    }

    // Re-run the SAME pinned checks. Unattested on purpose: the loop just edited
    // the tree, so it is not a fresh base — but the checks (and the untouched
    // test files) are exactly the ones the baseline attested.
    const capture = failureCapture();
    const report = reused ? reused.report : await runValidationChecks(input.manifest, sandbox, watchChecks(attempt, 'repair', capture.sink));
    const failureText = reused ? reused.failureText : await capture.text(sandbox, protectedPaths);
    const passed = report.status === 'passed';
    // A process or check that changed a protected file DURING validation must not turn into a pass, nor count as
    // WR-3's best state.
    const tampered = passed && protectedDigest !== null && !(await protectedPathsUnchanged(sandbox, protectedPaths, protectedDigest));
    if (!tampered) tracker.validated(attempt, report);
    if (ledger && stamps && !passed && !reused) {
      ledger.recordCheck(`checks:${input.manifest.sha256}:${stampKey(stamps)}`, stamps, { report, failureText }, attempt);
    }
    await record({
      attempt,
      phase: 'repair',
      editsApplied: applied,
      report,
      outcome: passed ? 'passed' : 'failed',
      ...(passed || failureText.length === 0 ? {} : { failureText }),
      ...(reused ? { reusedCheck: { fromAttempt: reused.fromAttempt } } : {}),
      ...(repeat ? { repeatedWork: repeat } : {}),
      ...spent,
    });
    taskState = repeat
      ? `Your edits in attempt ${attempt} put the files back exactly as they were after attempt ${repeat.firstAttempt}, which already failed the same way. Do not repeat that change; try a different fix.`
      : undefined;
    if (passed) {
      if (tampered) {
        const stopStep = steps[steps.length - 1];
        stopStep.outcome = 'stopped';
        stopStep.stoppedReason = 'refused_protected_path';
        return { status: 'refused_protected_path', baseline, steps, canaries, tokens: tokens(), finalReport: report, attempts: attempt, best: bestSoFar(), restoredToAttempt: null };
      }
      return { status: 'passed', baseline, steps, canaries, tokens: tokens(), finalReport: report, attempts: attempt, best: bestSoFar(), restoredToAttempt: null };
    }

    const signature = failureSignature(report);
    if (signature === lastSignature) {
      // The edits changed nothing the checks can see: the same failure twice.
      const stopStep = steps[steps.length - 1];
      stopStep.outcome = 'stopped';
      stopStep.stoppedReason = 'no_progress';
      return end('no_progress', report, attempt);
    }
    lastReport = report;
    lastFailureText = failureText;
    // TS-4 x WR-2: a reused report ran no check, so its uncut output is the trimmed text the ledger kept.
    lastFailureFullText = reused ? failureText : capture.full();
    lastSignature = signature;
  }

  return end('exhausted_budget', lastReport, budget.maxIterations);
}
