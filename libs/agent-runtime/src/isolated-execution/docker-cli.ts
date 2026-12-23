/**
 * The one place the host starts the `docker` CLI.
 *
 * - argv only, `shell: false`: no model-supplied byte is ever interpreted by a
 *   host shell.
 * - A minimal environment: only what the CLI needs to find its daemon. The
 *   application's own secrets (DATABASE_URL, API keys, ...) are never in the
 *   CLI's environment, so no future flag mistake can forward them.
 * - Every call is bounded in time and in captured output.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { BoundedBuffer } from './validation.js';

const DOCKER_ENV_KEYS = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY'] as const;

export function dockerCliEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of DOCKER_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  return env;
}

export interface DockerCallResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The CLI could not be started at all (missing binary, EACCES). */
  spawnFailed: boolean;
}

export interface DockerCallOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Kills the client when aborted; the result then reads as a failed call (the caller decides what that means). */
  signal?: AbortSignal;
}

export function spawnDocker(binary: string, args: readonly string[]): ChildProcessWithoutNullStreams {
  const env = dockerCliEnv();
  // An explicit, server-pinned daemon must not be redirected by a later
  // ambient context change. Ordinary batch invocations retain their context.
  if (args[0] === '--host') { delete env.DOCKER_CONTEXT; delete env.DOCKER_HOST; }
  return spawn(binary, [...args], { shell: false, env, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Runs one bounded docker CLI call to completion. Never throws for a non-zero exit; callers branch on the result. */
export function runDocker(binary: string, args: readonly string[], options: DockerCallOptions = {}): Promise<DockerCallResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const stdout = new BoundedBuffer(options.maxOutputBytes ?? 1024 * 1024);
  const stderr = new BoundedBuffer(64 * 1024);
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnDocker(binary, args);
    } catch {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnFailed: true });
      return;
    }
    child.stdin.end();
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const onAbort = () => child.kill('SIGKILL');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: null, stdout: stdout.text(), stderr: stderr.text(), timedOut, spawnFailed: true });
    });
    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut, spawnFailed: false });
    });
  });
}

/** `docker inspect` / `docker rm` report a missing object with this text; matched on stderr only. */
export function isNoSuchObject(stderr: string): boolean {
  return /no such (object|container|network|volume)/i.test(stderr);
}

export interface DockerBinaryCaptureOptions {
  timeoutMs?: number;
  maxStdoutBytes: number;
  maxStderrBytes?: number;
}

export interface DockerBinaryCaptureResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnFailed: boolean;
}

/** Bounded binary capture from docker stdout (e.g. tar streams). Never logs stdout. */
export function runDockerCaptureStdout(
  binary: string,
  args: readonly string[],
  options: DockerBinaryCaptureOptions,
): Promise<DockerBinaryCaptureResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxStderrBytes = options.maxStderrBytes ?? 64 * 1024;
  const stderr = new BoundedBuffer(maxStderrBytes);
  const chunks: Buffer[] = [];
  let stdoutBytes = 0;
  let truncated = false;
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnDocker(binary, args);
    } catch {
      resolve({ exitCode: null, stdout: Buffer.alloc(0), stderr: '', timedOut: false, truncated: false, spawnFailed: true });
      return;
    }
    child.stdin.end();
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      const remaining = options.maxStdoutBytes - stdoutBytes;
      if (remaining <= 0) {
        if (chunk.length > 0) truncated = true;
        return;
      }
      const part = chunk.subarray(0, remaining);
      chunks.push(part);
      stdoutBytes += part.length;
      if (part.length < chunk.length) truncated = true;
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(chunks),
        stderr: stderr.text(),
        timedOut,
        truncated,
        spawnFailed: false,
      });
    };
    child.on('error', () => finish(null));
    child.on('close', (exitCode) => finish(exitCode));
  });
}

export interface DockerStdinFeedOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxStderrBytes?: number;
}

/** Feeds stdin to docker (e.g. tar restore). Stdin bytes are never logged. */
export function runDockerWithStdin(
  binary: string,
  args: readonly string[],
  stdin: Buffer,
  options: DockerStdinFeedOptions = {},
): Promise<DockerCallResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const stdout = new BoundedBuffer(options.maxOutputBytes ?? 16 * 1024);
  const stderr = new BoundedBuffer(options.maxStderrBytes ?? 64 * 1024);
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnDocker(binary, args);
    } catch {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnFailed: true });
      return;
    }
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    // A failed tar or vanished container may close stdin before consuming the
    // archive. EPIPE must not escape as an uncaught process-level error.
    child.stdin.on('error', () => {});
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut, spawnFailed: false });
    };
    child.on('error', () => finish(null));
    child.on('close', (exitCode) => finish(exitCode));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}
