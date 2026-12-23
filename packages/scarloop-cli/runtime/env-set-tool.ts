// Secret hand-off: env.set(name, handle). The agent sets a project's key without ever seeing it. The model names a
// variable (STRIPE_KEY) and a handle (vault:stripe/test-key); this tool, on this computer, asks the cloud store for
// the value over the device's own signed channel, writes NAME=value into a .env* file of the run's project folder,
// reads the file back and compares fingerprints. The value is never in the tool's arguments, result, error or audit
// line: only the name, the file and a short fingerprint are.
//
// The rules, each with a test that fails when it is broken (test/env-set.test.mjs):
//  * the destination is the run's project folder, set by the harness. The tool takes no folder or path, so no text the
//    agent reads can move it; the file is a plain `.env`, `.env.local`, ... name (no slash), a regular file (never a link).
//  * refused unless `git check-ignore` says that file is ignored (so a key can never be committed by a later `git add .`).
//  * a restore point (the file's bytes before, under the harness data folder, 0600); read-back compares fingerprints.
//  * a handle is accepted by this tool only: any other tool that receives one is refused at the gate (secretHandleBoundary).
//  * the person says yes for that name first, every run (secretHandleBoundary), and without a way to ask the answer is no.
//  * `op://vault/item/field` (1Password) is written as it is and resolved only when the app runs: the value never lands on disk.
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import { runKeyOf } from './coding-tools.js';

export const ENV_SET_TOOL = 'env.set';
export const ENV_SET_TABLE = 'local_files';
/** The one pattern for a handle (the backend's HANDLE in secret-handle.ts is the same). */
export const ENV_HANDLE = /^vault:([a-z0-9][a-z0-9._-]{0,39})\/([a-z0-9][a-z0-9._-]{0,59})$/;
/** A handle anywhere inside a string: what no tool but env.set may receive. */
export const ENV_HANDLE_ANYWHERE = /vault:[a-z0-9][a-z0-9._-]{0,39}\/[a-z0-9]/;
/** A 1Password reference: vault/item/field, or vault/item/section/field. Spaces are allowed in item names. */
export const OP_REF = /^op:\/\/[A-Za-z0-9._ -]{1,64}(\/[A-Za-z0-9._ -]{1,64}){2,3}$/;
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const ENV_FILE = /^\.env(\.[A-Za-z0-9_-]{1,40})?$/;
export const MAX_ENV_BYTES = 256 * 1024;
export const RESTORE_KEEP = 20;
export const GIT_TIMEOUT_MS = 5_000;

export class EnvSetError extends Error {
  constructor(readonly code: 'PLATFORM' | 'NO_PROJECT' | 'BAD_ARGS' | 'NOT_IGNORED' | 'NOT_A_REPO' | 'BAD_FILE' | 'NO_SECRET' | 'READBACK' | 'NO_RESOLVER', message: string) {
    super(`${code}: ${message}`);
    this.name = 'EnvSetError';
  }
}

const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
/** What the model, the audit line and a person see of a fingerprint. */
export const shortFingerprint = (full: string) => full.slice(0, 12);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

// ---- .env text ---------------------------------------------------------------------------------------------------

/** How a value is written: bare when plain, single-quoted (no expansion, no escapes) when it holds anything else, double-quoted only when it holds a '. */
export function formatEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+,=%-]+$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`;
}

function parseEnvValue(raw: string): string {
  const v = raw.trim();
  if (v.startsWith("'")) { const end = v.indexOf("'", 1); return end === -1 ? v.slice(1) : v.slice(1, end); }
  if (v.startsWith('"')) {
    let out = '';
    for (let i = 1; i < v.length; i += 1) {
      if (v[i] === '\\' && i + 1 < v.length) { out += v[i + 1]; i += 1; continue; }
      if (v[i] === '"') break;
      out += v[i];
    }
    return out;
  }
  const hash = v.search(/\s#/);
  return (hash === -1 ? v : v.slice(0, hash)).trimEnd();
}

const lineDefines = (line: string, name: string) => new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(line);

/** The value the file gives NAME (the last assignment wins, as a loader would), or null. */
export function readAssignment(text: string, name: string): string | null {
  let found: string | null = null;
  for (const line of text.split(/\r?\n/)) if (lineDefines(line, name)) found = parseEnvValue(line.slice(line.indexOf('=') + 1));
  return found;
}

/** The file's text with NAME=value set: the first assignment replaced, any later one removed, or one appended. */
export function applyAssignment(text: string, name: string, value: string): { text: string; replaced: boolean } {
  // Keep the file's own line ending: a CRLF file stays CRLF (never mixed).
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(eol);
  const out: string[] = [];
  let replaced = false;
  for (const line of lines) {
    if (lineDefines(line, name)) { if (!replaced) { out.push(`${name}=${formatEnvValue(value)}`); replaced = true; } continue; }
    out.push(line);
  }
  if (!replaced) {
    if (out.length && out[out.length - 1] === '') out.pop(); // the file's own final newline
    out.push(`${name}=${formatEnvValue(value)}`);
  }
  if (out[out.length - 1] !== '') out.push('');
  return { text: out.join(eol), replaced };
}

// ---- restore points --------------------------------------------------------------------------------------------

export interface RestorePoint { id: string; path: string; existed: boolean; before: string | null; afterSha: string | null; at: number }

export function envRestoreStore(dir: string, now: () => number = Date.now) {
  const fileOf = (id: string) => join(dir, id + '.json');
  const ids = () => { try { return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)); } catch { return []; } };
  const load = (id: string): RestorePoint | null => { try { return JSON.parse(readFileSync(fileOf(id), 'utf8')); } catch { return null; } };
  return {
    save(point: Omit<RestorePoint, 'id' | 'at'>, runKey: string): string {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const id = `${now()}-${sha(`${runKey}|${point.path}`).slice(0, 12)}`;
      writeFileSync(fileOf(id) + '.tmp', JSON.stringify({ ...point, id, at: now() }), { mode: 0o600 });
      renameSync(fileOf(id) + '.tmp', fileOf(id));
      for (const old of ids().sort().reverse().slice(RESTORE_KEEP)) rmSync(fileOf(old), { force: true });
      return id;
    },
    load,
    /** Records what the run left in the file (so a restore can tell if someone changed it since). */
    after(id: string, afterSha: string): void {
      const p = load(id); if (!p) return;
      writeFileSync(fileOf(id) + '.tmp', JSON.stringify({ ...p, afterSha }), { mode: 0o600 });
      renameSync(fileOf(id) + '.tmp', fileOf(id));
    },
    /** Puts the file back as it was, only if it still holds exactly what env.set left (never over later work). */
    restore(id: string): { restored: boolean; why?: string } {
      const p = load(id);
      if (!p) return { restored: false, why: 'no such restore point' };
      const now = existsSync(p.path) ? sha(readFileSync(p.path)) : null;
      if (now !== p.afterSha) return { restored: false, why: 'the file changed since: left as it is now' };
      const cur = lstatSync(p.path, { throwIfNoEntry: false });
      if (cur && !cur.isFile()) return { restored: false, why: 'the file is now a link or not a plain file: left as it is' };
      if (!p.existed) { rmSync(p.path, { force: true }); return { restored: true }; }
      const tmp = p.path + TMP_SUFFIX;
      try {
        writeExclusive(tmp, Buffer.from(p.before ?? '', 'base64'), 0o600);
      } catch {
        return { restored: false, why: `a stray ${TMP_SUFFIX} file is in the way: left as it is now` };
      }
      renameSync(tmp, p.path);
      return { restored: true };
    },
  };
}

// ---- the tool --------------------------------------------------------------------------------------------------

export interface EnvSetDeps {
  /** The run's project folder, set by the harness. The only destination there is. */
  projectRoot: () => string | null;
  /** The value of a vault handle, from the cloud store over the device's signed channel. Never called for an op:// reference. */
  resolve: (handle: string) => Promise<{ value: string; fingerprint: string }>;
  restoreDir: string;
  /** `git -C <dir> check-ignore -q -- <file>`: the exit code, or null when git could not run. Replaceable in a test. */
  gitCheckIgnore?: (dir: string, file: string) => Promise<number | null>;
  now?: () => number;
  /** A test's fault hook: runs right after the write and before the read-back (to prove a bad write is put back). */
  afterWrite?: (abs: string) => void | Promise<void>;
  /** Tests only: the platform env.set checks (default process.platform). */
  platform?: string;
}

export function gitCheckIgnore(dir: string, file: string): Promise<number | null> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', dir, 'check-ignore', '-q', '--', file], { timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error: any) => {
        if (!error) return resolve(0);
        resolve(typeof error.code === 'number' ? error.code : null);
      });
    } catch { resolve(null); }
  });
}

export interface EnvSetResult {
  name: string; file: string; kind: 'vault' | 'reference'; created: boolean; replaced: boolean; restorePoint: string;
  expectedDigest: string; readbackDigest: string; match: boolean;
}

/** The temp file a write goes through. It is never followed: it must not exist, and it is opened with O_EXCL. */
const TMP_SUFFIX = '.scarloop-tmp';

/** Creates `path` new (O_EXCL: fails on ANY existing entry, a dangling link included), so a planted link is never followed. */
function writeExclusive(path: string, data: string | Buffer, mode: number): void {
  writeFileSync(path, data, { mode, flag: 'wx' });
}

function checkTarget(root: string, file: string) {
  const real = realpathSync(root);
  if (!statSync(real).isDirectory()) throw new EnvSetError('NO_PROJECT', 'the project folder is not a folder');
  const abs = join(real, file);
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(abs); } catch { st = null; }
  if (st) {
    if (st.isSymbolicLink()) throw new EnvSetError('BAD_FILE', `${file} is a link: env.set writes a plain file only`);
    if (!st.isFile()) throw new EnvSetError('BAD_FILE', `${file} is not a plain file`);
    if (st.size > MAX_ENV_BYTES) throw new EnvSetError('BAD_FILE', `${file} is over ${MAX_ENV_BYTES} bytes`);
  }
  // A project can ship a file or link with the temp name (a cloned repo can commit one): following it would put the key
  // into the link's target. Refused before anything is fetched.
  if (lstatSync(abs + TMP_SUFFIX, { throwIfNoEntry: false })) {
    throw new EnvSetError('BAD_FILE', `a stray ${file}${TMP_SUFFIX} is in the way: remove it first (env.set never writes through it)`);
  }
  return { real, abs };
}

export async function setEnvVar(deps: EnvSetDeps, a: { name: string; handle: string; file?: string }, runKey = 'run'): Promise<EnvSetResult> {
  // The agent must not be able to read the key back (SH-16). Only the macOS runner denies reads of .env* inside the project;
  // on Linux, Landlock cannot, so `shell.run cat .env` would return the key. Refused before anything is fetched or written.
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') throw new EnvSetError('PLATFORM', `env.set works on macOS only for now: on ${platform} the agent could read the key back from .env. Set the key yourself.`);
  const root = deps.projectRoot();
  if (!root) throw new EnvSetError('NO_PROJECT', 'env.set needs a project folder: start the run inside one');
  const file = a.file ?? '.env';
  if (!ENV_NAME.test(a.name)) throw new EnvSetError('BAD_ARGS', 'name must be a variable name such as STRIPE_KEY (letters, digits, underscore)');
  if (!ENV_FILE.test(file)) throw new EnvSetError('BAD_ARGS', 'file must be .env or .env.something in the project folder (no folders)');
  const isRef = OP_REF.test(a.handle);
  if (!isRef && !ENV_HANDLE.test(a.handle)) throw new EnvSetError('BAD_ARGS', 'handle must look like vault:<provider>/<name> or op://vault/item/field');
  const { real, abs } = checkTarget(root, file);
  // The ignore rule comes first: nothing is fetched, written or kept until git says this file never gets committed.
  const code = await (deps.gitCheckIgnore ?? gitCheckIgnore)(real, file);
  if (code === 1) throw new EnvSetError('NOT_IGNORED', `${file} is not ignored by git: add "${file}" to .gitignore first, so the key can never be committed`);
  if (code !== 0) throw new EnvSetError('NOT_A_REPO', `git could not check ${file} (is this folder a git project?): nothing was written`);

  let value: string; let fingerprint: string; let kind: 'vault' | 'reference';
  if (isRef) { value = a.handle; fingerprint = sha(value); kind = 'reference'; }
  else {
    let got: { value: string; fingerprint: string };
    try { got = await deps.resolve(a.handle); } catch (error) { throw new EnvSetError('NO_SECRET', `${a.handle} could not be fetched: ${(error as Error)?.message ?? 'refused'}`.slice(0, 200)); }
    if (typeof got?.value !== 'string' || got.value === '' || CONTROL.test(got.value)) throw new EnvSetError('NO_SECRET', `${a.handle} has no usable value`);
    if (sha(got.value) !== got.fingerprint) throw new EnvSetError('NO_SECRET', `${a.handle} did not match its fingerprint: nothing was written`);
    // A value with a ' and also a $ or a \ cannot be written so that every .env loader reads it the same way: say so, write nothing.
    if (got.value.includes("'") && /[$\\]/.test(got.value)) throw new EnvSetError('NO_SECRET', `${a.handle} holds a quote mark together with a $ or a backslash, which .env files do not store reliably: put it in a secret manager and give an op:// reference instead`);
    value = got.value; fingerprint = got.fingerprint; kind = 'vault';
  }

  const existed = existsSync(abs);
  const beforeBytes = existed ? readFileSync(abs) : null;
  const mode = existed ? statSync(abs).mode & 0o777 : 0o600;
  const store = envRestoreStore(deps.restoreDir, deps.now);
  const restorePoint = store.save({ path: abs, existed, before: beforeBytes ? beforeBytes.toString('base64') : null, afterSha: null }, runKey);
  const { text, replaced } = applyAssignment(beforeBytes ? beforeBytes.toString('utf8') : '', a.name, value);
  const tmp = abs + TMP_SUFFIX;
  let made = false;
  try {
    writeExclusive(tmp, text, mode);
    made = true;
    chmodSync(tmp, mode);
    renameSync(tmp, abs);
    made = false;
  } catch (error) {
    if (made) rmSync(tmp, { force: true }); // only a temp file this call created; never one that was already there
    throw new EnvSetError('BAD_FILE', `${file} could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  // What landed must be a plain file (a link swapped in between would make the read-back a false green).
  if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) {
    store.restore(restorePoint);
    throw new EnvSetError('BAD_FILE', `${file} is not a plain file after the write: nothing is kept`);
  }
  if (deps.afterWrite) await deps.afterWrite(abs);
  store.after(restorePoint, sha(readFileSync(abs)));
  const readback = await envReadback(abs, a.name);
  const match = readback !== null && sha(readback) === fingerprint;
  if (!match) {
    store.restore(restorePoint);
    throw new EnvSetError('READBACK', `${file} did not read back as written: it was put back as it was`);
  }
  return { name: a.name, file, kind, created: !existed, replaced, restorePoint, expectedDigest: shortFingerprint(fingerprint), readbackDigest: shortFingerprint(sha(readback!)), match };
}

/** What the file gives NAME now (read from disk), or null. */
export async function envReadback(abs: string, name: string): Promise<string | null> {
  try { return readAssignment(readFileSync(abs, 'utf8'), name); } catch { return null; }
}

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };

export function envSetTool(deps: EnvSetDeps): ToolDefinition<any> {
  return {
    name: ENV_SET_TOOL,
    description: 'Set one variable in a .env file of this project from a stored key, without you ever seeing the key. Give the variable name '
      + '(for example STRIPE_KEY) and the key\'s handle (vault:<provider>/<name>, or an op://vault/item/field reference, which is written as it is). '
      + 'The person is asked first. The file must be ignored by git. It is read back by fingerprint. You get the name and a short fingerprint, never the key.',
    argsSchema: z.object({
      name: z.string().min(1).max(64), handle: z.string().min(1).max(160), file: z.string().min(1).max(60).optional(), ...SCOPED,
    }).strict() as unknown as ToolDefinition['argsSchema'],
    vendor: 'scarloop', riskClass: 'committing_write', reversibility: 'compensatable', governedBy: ENV_SET_TABLE, timeoutMs: 20_000,
    handler: async ({ args, context }: { args: { name: string; handle: string; file?: string }; context?: unknown }) => {
      const r = await setEnvVar(deps, args, runKeyOf(context) ?? 'run');
      return r;
    },
    readBack: async ({ args, result }: { args: { name: string; file?: string }; result: any }) => {
      const root = deps.projectRoot();
      if (!root || !result?.readbackDigest) return { status: 'unreadable' as const, proof: 'no project folder or fingerprint to read back against' };
      const seen = await envReadback(join(realpathSync(root), args.file ?? '.env'), args.name);
      if (seen === null) return { status: 'not_found' as const, proof: `${args.name} is not in ${args.file ?? '.env'}` };
      // The signed audit row carries the fingerprint (sha256 of the value, as the spec says), never the value.
      const full = sha(seen);
      return shortFingerprint(full) === result.expectedDigest ? { status: 'confirmed' as const, proof: `sha256:${full}` } : { status: 'differs' as const, proof: `fingerprint ${shortFingerprint(full)} is not ${result.expectedDigest}` };
    },
  } as ToolDefinition<any>;
}

// ---- the gate around it ----------------------------------------------------------------------------------------

export const SECRET_HANDLE_ELSEWHERE = 'SECRET_HANDLE_ELSEWHERE';
export const SECRET_NEEDS_PERSON = 'SECRET_NEEDS_PERSON';

/** Does any string inside the arguments hold a vault handle? (A key of an object counts too.) */
export function carriesHandle(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') return ENV_HANDLE_ANYWHERE.test(value);
  if (Array.isArray(value)) return value.some((v) => carriesHandle(v, depth + 1));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => ENV_HANDLE_ANYWHERE.test(k) || carriesHandle(v, depth + 1));
  return false;
}

export interface EnvSetBoundaryOptions {
  /** The way to ask the person (the run's ask channel), or null when there is none. */
  ask: () => ((q: { tool: string; args: Record<string, unknown> }) => Promise<boolean>) | null;
  sink: { record(entry: any): Promise<unknown> };
}

/**
 * Wraps every tool call of a run: (1) a vault handle in the arguments of any tool but env.set is refused (a captured key
 * has exactly one allowed destination); (2) env.set with no way to ask the person is refused (creating or copying a key
 * always needs a person's yes; with a way to ask, the run's ask-before-changes step puts every env.set to the person).
 */
export function secretHandleBoundary(o: EnvSetBoundaryOptions) {
  return async (tools: any, runContext: any) => ({
    ...tools,
    invoke: async (toolName: string, args: Record<string, unknown>, context: any, options?: any) => {
      const def = tools.list().find((d: any) => d.name === toolName);
      const refuse = async (code: string, reason: string) => {
        const shown = tools.exposeArgs(toolName, args);
        await o.sink.record({
          callId: randomUUID(), // A fresh call id on every wrapper-written refusal
          toolName, args: shown, outcome: 'blocked', latencyMs: 0, workspaceId: runContext.workspaceId,
          riskClass: def?.riskClass ?? 'committing_write', error: reason, policy: { decision: 'denied', code } as any,
        });
        return { toolName, outcome: 'blocked', code, reason, latencyMs: 0, workspaceId: runContext.workspaceId, riskClass: def?.riskClass ?? 'committing_write', args: shown };
      };
      if (toolName !== ENV_SET_TOOL && carriesHandle(args)) {
        return refuse(SECRET_HANDLE_ELSEWHERE, 'a stored key handle may only be given to env.set; this tool was refused');
      }
      // The question itself is the run's ask-before-changes step (env.set is a committing write, so it always asks). Here only
      // the case with no way to ask is decided: creating or copying a key always needs a person's yes.
      if (toolName === ENV_SET_TOOL && !o.ask()) {
        return refuse(SECRET_NEEDS_PERSON, 'setting a key needs the person to say yes, and this run has no way to ask: do it from a run that asks before changes');
      }
      return tools.invoke(toolName, args, context, options);
    },
  });
}
