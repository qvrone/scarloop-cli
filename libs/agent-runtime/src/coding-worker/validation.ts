import { createHash } from 'node:crypto';
import type { IsolatedExecRequest, IsolatedSandbox, IsolationKind, SandboxState } from '../isolated-execution/types.js';

/**
 * Every kind a check may name is run by a command runner. `browser-qa` was removed: no runner existed for it, so a
 * check of that kind claimed coverage it never had. Click-through QA runs per milestone through the QA door
 * (`mission/milestone-validation.ts`), not as a manifest check.
 */
export type ValidationKind = 'setup' | 'test' | 'lint' | 'typecheck';
/**
 * A planted fault that proves this check can fail. After the attested baseline, `append` is added to the end of the
 * existing file at `path`, the check runs alone and must fail with output containing `expect`, and the file is
 * restored to its original hash. Server-set and pinned with the check, never chosen by the model.
 */
export interface CheckCanary {
  path: string;
  append: string;
  expect: string;
}
export interface ValidationCheck {
  id: string;
  kind: ValidationKind;
  command: string;
  args: readonly string[];
  cwd?: string;
  timeoutMs?: number;
  canary?: CheckCanary;
}
export interface ValidationManifestInput {
  sourceRevision: string;
  environmentDigest: string;
  checks: readonly ValidationCheck[];
}
export interface PinnedValidationManifest extends ValidationManifestInput {
  readonly version: 1;
  readonly sha256: string;
}
export interface ValidationCheckResult {
  id: string;
  kind: ValidationKind;
  status: 'passed' | 'failed' | 'timed_out' | 'cancelled' | 'incomplete' | 'execution_error';
  exitCode: number | null;
  durationMs: number;
  stdoutSha256?: string;
  stderrSha256?: string;
}
export interface ValidationReport {
  manifestSha256: string;
  sourceRevision: string;
  environmentDigest: string;
  status: 'passed' | 'failed';
  checks: ValidationCheckResult[];
}

/** Provider-owned proof of a fresh checkout and environment, before any check executes. */
export interface ValidationSandbox extends IsolatedSandbox {
  attestValidationBase(manifest: PinnedValidationManifest): Promise<boolean>;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const SAFE_COMMANDS = new Set(['node', 'npm', 'npx', 'git']);
const SAFE_KINDS = new Set<string>(['setup', 'test', 'lint', 'typecheck']);
/** The runner that executes each kind. A kind allowed in `SAFE_KINDS` without an entry here is a check that never runs. */
export const VALIDATION_KIND_RUNNERS: Readonly<Record<ValidationKind, 'command'>> = Object.freeze({
  setup: 'command', test: 'command', lint: 'command', typecheck: 'command',
});
/** The kinds a pinned check may name. */
export const SAFE_VALIDATION_KINDS: readonly string[] = Object.freeze([...SAFE_KINDS]);

/**
 * The rules every validation check must meet, on their own: what a project's
 * server-set checks are held to when they are saved, and what
 * `pinValidationManifest` re-applies when a run pins them. One rule set, so a
 * check that can be saved is exactly a check that can be pinned.
 */
export function pinValidationChecks(input: readonly ValidationCheck[]): readonly ValidationCheck[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 20 ||
    !input.some((check) => check?.kind === 'test')) {
    throw new Error('Validation needs at least one test and no more than 20 checks');
  }
  const seen = new Set<string>();
  return Object.freeze(input.map((check) => {
    if (!check || typeof check.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(check.id) || seen.has(check.id) || !SAFE_KINDS.has(check.kind) ||
      !SAFE_COMMANDS.has(check.command) || !Array.isArray(check.args) || check.args.length > 64 ||
      check.args.some((arg: unknown) => typeof arg !== 'string' || arg.includes('\0') || arg.length > 4096) ||
      (check.cwd !== undefined && (typeof check.cwd !== 'string' || check.cwd.startsWith('/') || check.cwd.split('/').some((part: string) => part === '..' || part === '' || part === '.'))) ||
      (check.timeoutMs !== undefined && (!Number.isInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 120_000)) ||
      (check.canary !== undefined && (check.kind === 'setup' || !isSafeCanary(check.canary)))) {
      throw new Error('Invalid validation check');
    }
    seen.add(check.id);
    return Object.freeze({ id: check.id, kind: check.kind, command: check.command,
      args: Object.freeze([...check.args]), ...(check.cwd === undefined ? {} : { cwd: check.cwd }),
      ...(check.timeoutMs === undefined ? {} : { timeoutMs: check.timeoutMs }),
      // Only when present, so a manifest without canaries keeps its exact hash.
      ...(check.canary === undefined ? {} : { canary: Object.freeze({ path: check.canary.path, append: check.canary.append, expect: check.canary.expect }) }) });
  }));
}

/** A canary names an existing repository file by a plain relative path and plants bounded text. */
function isSafeCanary(canary: unknown): canary is CheckCanary {
  if (!canary || typeof canary !== 'object') return false;
  const { path, append, expect } = canary as Record<string, unknown>;
  return typeof path === 'string' && path.length > 0 && path.length <= 512 && !path.includes('\0') &&
    !path.startsWith('/') && !path.includes('\\') && path.split('/').every((part) => part !== '..' && part !== '' && part !== '.') &&
    typeof append === 'string' && append.length > 0 && append.length <= 4096 && !append.includes('\0') &&
    typeof expect === 'string' && expect.length > 0 && expect.length <= 256 && !expect.includes('\0');
}

const TS_CANARY_MARKER = 'scarloop-canary-fails-typecheck';

/**
 * A canary for a TypeScript typecheck that a REAL `tsc` proves. tsc's diagnostic names the types, never the variable,
 * so a canary that expects the variable's name is never proven (the fake tsc in the unit specs echoed it; the real
 * one does not). The marker therefore sits in the declared literal TYPE, which tsc prints in the message with or
 * without `--pretty`. Declaration files are refused: an initializer there is TS1039, whose message has no marker.
 */
export function typeScriptCanary(path: string): CheckCanary {
  const canary: CheckCanary = { path,
    append: `\n// Scarloop PC-2 canary: a planted type error. Removed after the check runs.\nconst __scarloopCanary: "${TS_CANARY_MARKER}" = "planted";\n`,
    expect: TS_CANARY_MARKER };
  if (typeof path !== 'string' || !/\.(ts|tsx|mts|cts)$/.test(path) || /\.d\.(ts|mts|cts)$/.test(path) || !isSafeCanary(canary)) {
    throw new Error('A TypeScript canary needs a .ts, .tsx, .mts or .cts source file');
  }
  return canary;
}

/** Called by trusted server configuration, never from a repository script or model response. */
export function pinValidationManifest(input: ValidationManifestInput): PinnedValidationManifest {
  if (!/^[a-f0-9]{40}$/.test(input.sourceRevision) || !/^sha256:[a-f0-9]{64}$/.test(input.environmentDigest)) {
    throw new Error('Validation source and environment must be pinned');
  }
  const checks = pinValidationChecks(input.checks);
  const canonical = { version: 1 as const, sourceRevision: input.sourceRevision,
    environmentDigest: input.environmentDigest, checks: Object.freeze(checks) };
  return Object.freeze({ ...canonical, sha256: sha256(JSON.stringify(canonical)) });
}

/**
 * X9: the impact-set tests a manifest does not run. A test path is covered when it is named as an argument of a
 * `test` check. Returns the uncovered paths in input order, de-duplicated; empty when all are covered.
 */
export function uncoveredTestPaths(manifest: PinnedValidationManifest, paths: readonly string[]): string[] {
  const named = new Set(manifest.checks.filter((check) => check.kind === 'test').flatMap((check) => check.args));
  return [...new Set(paths)].filter((path) => !named.has(path));
}

/**
 * The sandbox-redacted output of one check, delivered as it runs. The coding
 * loop (P6.3) uses the last failing check's text as the repair prompt; the
 * report itself keeps only the hashes, never the text.
 */
export interface ValidationCheckOutput {
  id: string;
  kind: ValidationKind;
  status: ValidationCheckResult['status'];
  stdout: string;
  stderr: string;
  /** The check's exit code and run time, for the live step view (null / 0 when the sandbox threw). */
  exitCode?: number | null;
  durationMs?: number;
}
export type ValidationOutputSink = (output: ValidationCheckOutput) => void;

/** The subset of a sandbox both validators need to run a check. */
type ValidationExecutor = { exec: IsolatedSandbox['exec']; readonly isolation: IsolationKind; readonly state: SandboxState };

/**
 * Runs the pinned checks in order and stops at the first that is not `passed`:
 * a failed or incomplete check ends this attempt, and a later check cannot hide
 * it. Shared by the attested one-shot (`runPinnedValidation`) and the loop's
 * post-edit re-run (`runValidationChecks`); the only difference between them is
 * whether a fresh-base attestation guards this call.
 */
async function executeValidationChecks(
  pinned: PinnedValidationManifest,
  sandbox: Pick<IsolatedSandbox, 'exec'>,
  onOutput?: ValidationOutputSink,
): Promise<ValidationCheckResult[]> {
  const checks: ValidationCheckResult[] = [];
  for (const check of pinned.checks) {
    const result = await executeCheck(check, sandbox, onOutput);
    checks.push(result);
    if (result.status !== 'passed') break;
  }
  return checks;
}

/** Runs one pinned check. A thrown sandbox error is an `execution_error`, never a pass. */
async function executeCheck(
  check: ValidationCheck,
  sandbox: Pick<IsolatedSandbox, 'exec'>,
  onOutput?: ValidationOutputSink,
): Promise<ValidationCheckResult> {
  const request: IsolatedExecRequest = { command: check.command, args: check.args,
    timeoutMs: check.timeoutMs ?? 120_000, maxOutputBytes: 65_536,
    ...(check.cwd === undefined ? {} : { cwd: check.cwd }) };
  try {
    const outcome = await sandbox.exec(request);
    const status = outcome.cancelled ? 'cancelled' : outcome.timedOut ? 'timed_out' :
      outcome.sandboxTerminated || outcome.truncated || outcome.exitCode === null ? 'incomplete' :
        outcome.exitCode === 0 ? 'passed' : 'failed';
    onOutput?.({ id: check.id, kind: check.kind, status, stdout: outcome.stdout, stderr: outcome.stderr, exitCode: outcome.exitCode, durationMs: outcome.durationMs });
    return { id: check.id, kind: check.kind, status, exitCode: outcome.exitCode,
      durationMs: outcome.durationMs, stdoutSha256: sha256(outcome.stdout), stderrSha256: sha256(outcome.stderr) };
  } catch {
    onOutput?.({ id: check.id, kind: check.kind, status: 'execution_error', stdout: '', stderr: '', exitCode: null, durationMs: 0 });
    return { id: check.id, kind: check.kind, status: 'execution_error', exitCode: null, durationMs: 0 };
  }
}

function reportFrom(pinned: PinnedValidationManifest, checks: ValidationCheckResult[]): ValidationReport {
  return { manifestSha256: pinned.sha256, sourceRevision: pinned.sourceRevision,
    environmentDigest: pinned.environmentDigest,
    status: checks.length === pinned.checks.length && checks.every((check) => check.status === 'passed') ? 'passed' : 'failed', checks };
}

/** A failed or incomplete check ends this attempt; a later check cannot hide it. */
export async function runPinnedValidation(manifest: PinnedValidationManifest, sandbox: ValidationSandbox, onOutput?: ValidationOutputSink): Promise<ValidationReport> {
  const pinned = pinValidationManifest(manifest);
  if (pinned.sha256 !== manifest.sha256 ||
    (sandbox.isolation !== 'container' && sandbox.isolation !== 'microvm') || sandbox.state !== 'ready') {
    throw new Error('Validation authority or isolated sandbox unavailable');
  }
  if (typeof sandbox.attestValidationBase !== 'function' || !await sandbox.attestValidationBase(pinned)) {
    throw new Error('Fresh validation base attestation unavailable');
  }
  return reportFrom(pinned, await executeValidationChecks(pinned, sandbox, onOutput));
}

/**
 * Runs the same pinned checks WITHOUT the fresh-base attestation. This exists
 * for exactly one caller: the coding loop (P6.3), which has itself edited the
 * checkout and so knows it is no longer pristine (`attestValidationBase` would
 * — correctly — refuse a modified tree or a sandbox that has already executed).
 *
 * It is NOT a fresh-base proof and must never be read as one: the sha, image
 * and HEAD are not re-verified here. Trust in its report rests entirely on the
 * caller owning every edit made since the base was attested. Any path that
 * needs to claim a clean base must use `runPinnedValidation`.
 */
export async function runValidationChecks(manifest: PinnedValidationManifest, sandbox: ValidationExecutor, onOutput?: ValidationOutputSink): Promise<ValidationReport> {
  const pinned = pinValidationManifest(manifest);
  if (pinned.sha256 !== manifest.sha256 ||
    (sandbox.isolation !== 'container' && sandbox.isolation !== 'microvm') || sandbox.state !== 'ready') {
    throw new Error('Validation authority or isolated sandbox unavailable');
  }
  return reportFrom(pinned, await executeValidationChecks(pinned, sandbox, onOutput));
}

/**
 * Runs ONE pinned check, alone, for its canary. Same authority checks as `runValidationChecks` (the manifest must
 * still hash to itself, the sandbox must be isolated and ready) and, like it, no fresh-base attestation: the caller
 * has planted the canary, so the tree is knowingly not pristine.
 */
export async function runCanaryCheck(
  manifest: PinnedValidationManifest,
  checkId: string,
  sandbox: ValidationExecutor,
  onOutput?: ValidationOutputSink,
): Promise<ValidationCheckResult> {
  const pinned = pinValidationManifest(manifest);
  if (pinned.sha256 !== manifest.sha256 ||
    (sandbox.isolation !== 'container' && sandbox.isolation !== 'microvm') || sandbox.state !== 'ready') {
    throw new Error('Validation authority or isolated sandbox unavailable');
  }
  const check = pinned.checks.find((candidate) => candidate.id === checkId);
  if (!check?.canary) throw new Error('No pinned canary for this check');
  return executeCheck(check, sandbox, onOutput);
}
