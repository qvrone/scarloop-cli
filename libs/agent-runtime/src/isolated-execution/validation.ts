/**
 * Pure input validation for the isolated-execution provider. No io.
 *
 * The container is the security boundary; these checks are what keep the
 * HOST side honest: the command a model proposes must be an exact allowlist
 * member (so it can never be read as an option by the `docker` CLI), every
 * argument travels as one argv element (never through a shell), and the
 * working directory cannot leave the workspace.
 */
import { IsolatedExecutionError, type IsolatedExecRequest } from './types.js';

export const MAX_ARG_COUNT = 256;
export const MAX_ARG_BYTES = 16 * 1024;
export const MAX_TOTAL_ARG_BYTES = 128 * 1024;
export const MIN_TIMEOUT_MS = 100;
export const MIN_OUTPUT_BYTES = 1024;
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** `name@sha256:<64 hex>` or a local content-addressed image id `sha256:<64 hex>`. A tag alone is mutable and refused. */
const PINNED_IMAGE = /^(?:sha256:[0-9a-f]{64}|[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64})$/;
const BARE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const ABSOLUTE_COMMAND = /^\/[A-Za-z0-9._+/-]+$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CWD = /^[A-Za-z0-9._/-]+$/;

export function isPinnedImage(image: unknown): image is string {
  return typeof image === 'string' && PINNED_IMAGE.test(image);
}

/** A command name the allowlist may contain: a bare name, or an absolute path with no `..` segment. */
export function isValidCommandName(command: unknown): command is string {
  if (typeof command !== 'string') return false;
  if (BARE_COMMAND.test(command)) return true;
  return ABSOLUTE_COMMAND.test(command) && !command.split('/').some((segment) => segment === '..' || segment === '.');
}

export function validateTaskId(taskId: unknown): string {
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) {
    throw new IsolatedExecutionError('TASK_ID_INVALID', 'taskId must be 1-128 characters of [A-Za-z0-9._-], starting alphanumeric');
  }
  return taskId;
}

export function validateCommand(command: unknown, allowed: ReadonlySet<string>): string {
  // Exact membership only. `isValidCommandName` is re-checked so that even a
  // misconfigured allowlist entry can never put a leading `-` in front of the
  // docker CLI's argument parser.
  if (!isValidCommandName(command) || !allowed.has(command)) {
    throw new IsolatedExecutionError('COMMAND_NOT_ALLOWED', 'command is not in the sandbox allowlist');
  }
  return command;
}

export function validateArgs(args: unknown): string[] {
  if (args === undefined) return [];
  if (!Array.isArray(args)) throw new IsolatedExecutionError('ARGUMENT_INVALID', 'args must be an array of strings');
  if (args.length > MAX_ARG_COUNT) throw new IsolatedExecutionError('ARGUMENT_INVALID', `at most ${MAX_ARG_COUNT} arguments are allowed`);
  let total = 0;
  const out: string[] = [];
  for (const arg of args) {
    if (typeof arg !== 'string') throw new IsolatedExecutionError('ARGUMENT_INVALID', 'every argument must be a string');
    if (arg.includes('\0')) throw new IsolatedExecutionError('ARGUMENT_INVALID', 'arguments cannot contain NUL bytes');
    const bytes = Buffer.byteLength(arg);
    if (bytes > MAX_ARG_BYTES) throw new IsolatedExecutionError('ARGUMENT_INVALID', `an argument exceeds ${MAX_ARG_BYTES} bytes`);
    total += bytes;
    if (total > MAX_TOTAL_ARG_BYTES) throw new IsolatedExecutionError('ARGUMENT_INVALID', `arguments exceed ${MAX_TOTAL_ARG_BYTES} bytes in total`);
    out.push(arg);
  }
  return out;
}

/** Resolves `cwd` to an absolute path inside `root`. */
export function resolveCwd(cwd: unknown, root: string): string {
  if (cwd === undefined || cwd === '' || cwd === '.') return root;
  if (typeof cwd !== 'string' || cwd.length > 512 || !CWD.test(cwd) || cwd.startsWith('/')) {
    throw new IsolatedExecutionError('CWD_INVALID', 'cwd must be a relative path inside the workspace');
  }
  const segments = cwd.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new IsolatedExecutionError('CWD_INVALID', 'cwd cannot contain ".."');
  }
  return segments.length === 0 ? root : `${root}/${segments.join('/')}`;
}

export interface ResolvedLimits {
  timeoutMs: number;
  maxOutputBytes: number;
}

export function resolveLimits(
  request: Pick<IsolatedExecRequest, 'timeoutMs' | 'maxOutputBytes'>,
  defaults: ResolvedLimits,
  maxTimeoutMs: number,
): ResolvedLimits {
  for (const value of [request.timeoutMs, request.maxOutputBytes]) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      throw new IsolatedExecutionError('LIMITS_INVALID', 'execution limits must be finite positive numbers');
    }
  }
  return {
    timeoutMs: Math.min(maxTimeoutMs, Math.max(MIN_TIMEOUT_MS, Math.trunc(request.timeoutMs ?? defaults.timeoutMs))),
    maxOutputBytes: Math.min(MAX_OUTPUT_BYTES, Math.max(MIN_OUTPUT_BYTES, Math.trunc(request.maxOutputBytes ?? defaults.maxOutputBytes))),
  };
}

/** Byte-bounded capture. Keeps draining after the cap so the producer never blocks on a full pipe. */
export class BoundedBuffer {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    const remaining = this.max - this.bytes;
    if (remaining <= 0) {
      if (chunk.length > 0) this.truncated = true;
      return;
    }
    const part = chunk.subarray(0, remaining);
    this.chunks.push(part);
    this.bytes += part.length;
    if (part.length < chunk.length) this.truncated = true;
  }

  /** Streaming decode drops an incomplete trailing UTF-8 sequence instead of expanding it past the byte budget. */
  text(): string {
    return new TextDecoder().decode(Buffer.concat(this.chunks), { stream: true });
  }

  byteLength(): number {
    return this.bytes;
  }
}

/** One byte budget shared across stdout and stderr; each stream keeps its own text and truncation flag. */
export class PairedOutputCapture {
  private readonly stdoutBuffer = new BoundedBuffer(Number.MAX_SAFE_INTEGER);
  private readonly stderrBuffer = new BoundedBuffer(Number.MAX_SAFE_INTEGER);
  private remaining: number;
  stdoutTruncated = false;
  stderrTruncated = false;

  constructor(private readonly maxTotalBytes: number) {
    this.remaining = maxTotalBytes;
  }

  pushStdout(chunk: Buffer): void {
    this.push(chunk, 'stdout');
  }

  pushStderr(chunk: Buffer): void {
    this.push(chunk, 'stderr');
  }

  get truncated(): boolean {
    return this.stdoutTruncated || this.stderrTruncated;
  }

  totalBytes(): number {
    return this.stdoutBuffer.byteLength() + this.stderrBuffer.byteLength();
  }

  stdoutText(): string {
    return this.stdoutBuffer.text();
  }

  stderrText(): string {
    return this.stderrBuffer.text();
  }

  private push(chunk: Buffer, stream: 'stdout' | 'stderr'): void {
    if (this.remaining <= 0) {
      if (chunk.length > 0) this.markTruncated(stream);
      return;
    }
    const part = chunk.subarray(0, this.remaining);
    this.remaining -= part.length;
    if (stream === 'stdout') this.stdoutBuffer.push(part);
    else this.stderrBuffer.push(part);
    if (part.length < chunk.length) this.markTruncated(stream);
  }

  private markTruncated(stream: 'stdout' | 'stderr'): void {
    if (stream === 'stdout') this.stdoutTruncated = true;
    else this.stderrTruncated = true;
  }
}
