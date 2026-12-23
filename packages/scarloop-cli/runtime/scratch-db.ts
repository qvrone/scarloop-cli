// A throwaway Postgres cluster to PROVE a project's migrations and one test command against, then gone. No tool
// registration yet.
//
//   - macOS only (Linux's sandbox denies every socket family), native Postgres 14, 500 MB free, a socket path that fits.
//   - The cluster listens on a unix socket ONLY (listen_addresses=''), in its own folder beside PGDATA, both under
//     <real tmpRoot>/qv-scratch-pg-<pid>-<rand>. A start first sweeps folders whose pid is dead (stopping their
//     postgres only after ps shows it is a postgres on THAT data folder), so a kill mid-run leaves nothing behind.
//   - Roles: initdb's superuser qv_setup is used by this code only. scratch_owner (no superuser, no createrole,
//     createdb or replication) applies the migrations; scratch_app (the same, plus NOBYPASSRLS) is what the test logs in
//     as. Migrations go through the driver as plain SQL (never psql: no \! and no \copy … program).
//   - Before the test: pg_hba.conf admits ONLY `local app scratch_app`, reloaded, every setup and owner session closed.
//   - The test runs ONLY through the Rust sandbox: network false, one socket grant, the scratch folder denied, and its
//     output classified by classifyTestRun (a harness error is never red or green).
//   - finally: pg_ctl stop -m immediate, then the folder is removed, always.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runSandboxed, SANDBOX_FLAG } from '../../../libs/agent-runtime/src/guard/sandbox-runner.js';
import { classifyTestRun } from '../../../libs/agent-runtime/src/project-reasoner/test-outcome.js';
import { runnerRequest } from './coding-tools.js';

export const SCRATCH_PREFIX = 'qv-scratch-pg-';
export const SCRATCH_PG_BIN = '/opt/homebrew/opt/postgresql@14/bin';
export const SCRATCH_MIN_FREE_BYTES = 500 * 1024 * 1024;
/** macOS sun_path is 104 bytes with its NUL. */
export const SCRATCH_SOCKET_MAX_BYTES = 103;
const SOCKET_NAME = '.s.PGSQL.5432';
const PORT = 5432;
const RAND_HEX = 6;
const TAIL_LINES = 40;
/** How much of the output the verdict reads (the tail above is only what people are shown). */
const FULL_OUTPUT_CHARS = 65536;
const FOLDER_RE = /^qv-scratch-pg-(\d+)-([0-9a-f]{1,6})$/;
/** The sandbox's own writable build cache (coding-tools.ts BUILD_CACHE): the runner refuses an allow_write that does not exist. */
const BUILD_CACHE = join(homedir(), '.cache', 'scarloop-build');

export interface ScratchDbOptions {
  root: string;
  testCmd: string[];
  migrationsDir: string;
  /** The sandbox runner binary. */
  binary: string;
  pgBin?: string;
  tmpRoot?: string;
}

export type ScratchDbResult =
  | { status: 'unavailable'; why: string }
  | { status: 'passed' | 'failed' | 'could_not_run'; exitCode: number | null; tail: string; why: string };

interface PgClient {
  connect(): Promise<void>;
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
  on(ev: 'error', f: (e: Error) => void): void;
}
type PgClientCtor = new (cfg: Record<string, unknown>) => PgClient;

const unavailable = (why: string): ScratchDbResult => ({ status: 'unavailable', why });
const couldNot = (why: string, exitCode: number | null = null, tail = ''): ScratchDbResult => ({ status: 'could_not_run', exitCode, tail, why });
const errText = (e: unknown): string => String((e as { stderr?: Buffer | string })?.stderr ?? '').trim().split('\n').slice(-6).join('\n') || ((e as Error)?.message ?? String(e));

/** The host environment for initdb and pg_ctl without any PG* variable (a PGPORT or PGHOST of the person's must not steer the scratch cluster). */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('PG') && v !== undefined) env[k] = v;
  return env;
}

/** The pg driver (an optional, external package): from the bundle's own resolution, else from the repo checkout's installs. */
async function loadPgClient(): Promise<PgClientCtor | null> {
  const pick = (m: unknown): PgClientCtor | null => {
    const mod = m as { Client?: PgClientCtor; default?: { Client?: PgClientCtor } };
    return mod?.Client ?? mod?.default?.Client ?? null;
  };
  const spec: string = 'pg';
  try { const c = pick(await import(spec)); if (c) return c; } catch { /* try the checkout */ }
  const here = dirname(fileURLToPath(import.meta.url));
  for (const pkg of ['libs/agent-runtime/package.json', 'apps/backend-api/package.json', 'package.json']) {
    try { const c = pick(createRequire(join(here, '../../..', pkg))(spec)); if (c) return c; } catch { /* next */ }
  }
  return null;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** The command line of a live process, or null. */
function commandOf(pid: number): string | null {
  try { return execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

function stopCluster(pgCtl: string, data: string): void {
  try { execFileSync(pgCtl, ['stop', '-m', 'immediate', '-D', data], { stdio: 'ignore', timeout: 30_000, env: cleanEnv() }); } catch { /* not running */ }
}

/**
 * §9.4: every scratch folder whose owning pid is dead. Its postgres is stopped only when the pid in postmaster.pid is
 * a live process whose command line is a postgres on THAT data folder (a reused pid is never killed); then the folder goes.
 */
export function sweepScratch(realTmp: string, pgBin = SCRATCH_PG_BIN): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(realTmp); } catch { return removed; }
  for (const name of names) {
    const m = FOLDER_RE.exec(name);
    if (!m || pidAlive(Number(m[1]))) continue;
    const folder = join(realTmp, name);
    try { if (!lstatSync(folder).isDirectory()) continue; } catch { continue; }
    const data = join(folder, 'data');
    try {
      const pmPid = Number(readFileSync(join(data, 'postmaster.pid'), 'utf8').split('\n')[0]?.trim());
      if (pidAlive(pmPid)) {
        const cmd = commandOf(pmPid);
        if (cmd && cmd.includes('postgres') && cmd.includes(`-D ${data}`)) stopCluster(join(pgBin, 'pg_ctl'), data);
      }
    } catch { /* no postmaster.pid: nothing running there */ }
    try { rmSync(folder, { recursive: true, force: true }); removed.push(folder); } catch { /* next start tries again */ }
  }
  return removed;
}

function tailOf(stdout: string, stderr: string): string {
  const text = [stdout, stderr].filter((s) => s && s.length).join('\n');
  return text.split('\n').slice(-TAIL_LINES).join('\n');
}

export async function runScratchDbTest(opts: ScratchDbOptions): Promise<ScratchDbResult> {
  const pgBin = opts.pgBin ?? SCRATCH_PG_BIN;
  const initdb = join(pgBin, 'initdb');
  const pgCtl = join(pgBin, 'pg_ctl');
  // ---- preflight
  if (process.platform !== 'darwin') return unavailable('the scratch database runs on macOS only (the Linux sandbox denies every socket)');
  for (const b of [initdb, pgCtl, join(pgBin, 'postgres')]) if (!existsSync(b)) return unavailable(`${b} is not on this computer (native Postgres 14 is needed)`);
  if (!opts.binary || !existsSync(opts.binary)) return unavailable('the sandbox runner is not on this computer, so no test can run');
  if (process.env[SANDBOX_FLAG] === 'false') return unavailable(`the sandbox runner is switched off (${SANDBOX_FLAG}=false)`);
  if (!Array.isArray(opts.testCmd) || !opts.testCmd.length || opts.testCmd.some((w) => typeof w !== 'string')) return unavailable('no test command');
  let realTmp: string;
  try { realTmp = realpathSync(opts.tmpRoot ?? tmpdir()); } catch { return unavailable('the temp folder does not exist'); }
  try {
    const s = statfsSync(realTmp);
    const free = Number(s.bavail) * Number(s.bsize);
    if (free < SCRATCH_MIN_FREE_BYTES) return unavailable(`only ${Math.floor(free / 1048576)} MB free at ${realTmp}; the scratch database needs 500 MB`);
  } catch (e) { return unavailable(`free space at ${realTmp} could not be read: ${(e as Error).message}`); }
  const base = join(realTmp, `${SCRATCH_PREFIX}${process.pid}-`);
  const room = SCRATCH_SOCKET_MAX_BYTES - Buffer.byteLength(base) - Buffer.byteLength(`/sock/${SOCKET_NAME}`);
  const randLen = Math.min(RAND_HEX, room);
  if (randLen < 1) return unavailable(`the socket path under ${realTmp} would pass ${SCRATCH_SOCKET_MAX_BYTES} bytes`);
  const Client = await loadPgClient();
  if (!Client) return unavailable('the pg driver is not installed');

  // ---- sweep first
  sweepScratch(realTmp, pgBin);

  // ---- layout
  let folder = '';
  for (let i = 0; i < 8 && !folder; i++) {
    const f = base + randomBytes(3).toString('hex').slice(0, randLen);
    try { mkdirSync(f, { mode: 0o700 }); folder = f; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return unavailable(`the scratch folder could not be made: ${(e as Error).message}`); }
  }
  if (!folder) return unavailable('no free scratch folder name');
  const data = join(folder, 'data');
  const sock = join(folder, 'sock');
  const socket = join(sock, SOCKET_NAME);
  const clients: PgClient[] = [];
  const connect = async (user: string, database: string): Promise<PgClient> => {
    const c = new Client({ host: sock, port: PORT, user, database, connectionTimeoutMillis: 10_000 });
    c.on('error', () => { /* a session the server ended */ });
    await c.connect();
    clients.push(c);
    return c;
  };
  const closeAll = async () => { await Promise.allSettled(clients.splice(0).map((c) => c.end())); };
  try {
    mkdirSync(sock, { mode: 0o700 });
    // ---- cluster
    try {
      execFileSync(initdb, ['-D', data, '-A', 'trust', '-U', 'qv_setup', '--no-locale', '-E', 'UTF8'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env: cleanEnv() });
    } catch (e) { return couldNot(`initdb failed: ${errText(e)}`); }
    try {
      execFileSync(pgCtl, ['-D', data, '-l', join(folder, 'server.log'),
        '-o', `-c listen_addresses='' -c unix_socket_directories='${sock}' -k ${sock}`, '-w', 'start'],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, env: cleanEnv() });
    } catch (e) { return couldNot(`the scratch cluster did not start: ${errText(e)}`); }

    // ---- roles and the database, as qv_setup
    let setup!: PgClient;
    try {
      setup = await connect('qv_setup', 'postgres');
      await setup.query('CREATE ROLE scratch_owner LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION');
      await setup.query('CREATE ROLE scratch_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS');
      await setup.query('CREATE DATABASE app OWNER scratch_owner');
      const setupApp = await connect('qv_setup', 'app');
      await setupApp.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT CREATE, USAGE ON SCHEMA public TO scratch_owner;');
    } catch (e) { return couldNot(`the scratch roles could not be made: ${(e as Error).message}`); }

    // ---- migrations (P18): plain SQL through the driver, one file = one simple query, in name order
    let files!: string[];
    try { files = readdirSync(opts.migrationsDir).filter((f) => f.endsWith('.sql')).sort(); } catch (e) { return couldNot(`the migrations folder could not be read: ${(e as Error).message}`); }
    let owner!: PgClient;
    try { owner = await connect('scratch_owner', 'app'); } catch (e) { return couldNot(`scratch_owner could not log in: ${(e as Error).message}`); }
    for (const f of files) {
      let text: string;
      try { text = readFileSync(join(opts.migrationsDir, f), 'utf8'); } catch (e) { return couldNot(`migration ${f} could not be read: ${(e as Error).message}`); }
      try { await owner.query(text); } catch (e) { return couldNot(`migration ${f} failed: ${(e as Error).message}`); }
    }
    // ---- grants (P19), as scratch_owner
    try {
      await owner.query('GRANT USAGE ON SCHEMA public TO scratch_app;');
      await owner.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO scratch_app;');
      await owner.query('GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO scratch_app;');
    } catch (e) { return couldNot(`the grants to scratch_app failed: ${(e as Error).message}`); }

    // ---- lock down (P15a): only scratch_app, only over the socket, only to app
    try {
      writeFileSync(join(data, 'pg_hba.conf'), 'local app scratch_app trust\n');
      await setup.query('SELECT pg_reload_conf()');
    } catch (e) { return couldNot(`pg_hba could not be locked down: ${(e as Error).message}`); }
    await closeAll();
    // The reload is a signal the postmaster handles on its own time: the test starts only once an owner login is refused.
    let locked = false;
    for (let i = 0; i < 50 && !locked; i++) {
      const probe = new Client({ host: sock, port: PORT, user: 'scratch_owner', database: 'app', connectionTimeoutMillis: 5_000 });
      probe.on('error', () => { /* refused */ });
      try { await probe.connect(); await probe.end().catch(() => {}); await new Promise((r) => setTimeout(r, 100)); } catch { locked = true; }
    }
    if (!locked) return couldNot('pg_hba reload did not take effect: scratch_owner could still log in');

    // ---- the test, through the sandbox only
    mkdirSync(join(BUILD_CACHE, 'cargo'), { recursive: true });
    mkdirSync(join(BUILD_CACHE, 'tmp'), { recursive: true });
    const req = runnerRequest(opts.root, opts.testCmd, false);
    const request = {
      ...req,
      network: false,
      unix_sockets: [socket],
      deny_paths: [...req.deny_paths, folder],
      env: { ...req.env, PGHOST: sock, PGPORT: String(PORT), PGUSER: 'scratch_app', PGDATABASE: 'app' },
    };
    let r!: Awaited<ReturnType<typeof runSandboxed>>;
    try {
      r = await runSandboxed(request, { binary: opts.binary, env: { [SANDBOX_FLAG]: 'true' } });
    } catch (e) { return couldNot(`the sandbox runner failed: ${(e as Error).message}`); }
    const tail = tailOf(r.stdout, r.stderr);
    if (r.error) return couldNot(`the sandbox refused the run (${r.error.code}): ${r.error.message}`, r.exit_code, tail);
    if (r.timed_out) return couldNot('the test command ran out of time', r.exit_code, tail);
    // The verdict reads the WHOLE output (bounded), not the 40-line tail shown to people. Node 22's spec reporter prints its summary
    // ("ℹ tests / ℹ fail") and THEN a "failing tests" section with stack traces, so a red run with long stacks pushed the summary out
    // of the tail and was misread as could_not_run (found 2026-11-26 by the D5 scorer: a real red guard read as "could not run").
    const full = [r.stdout, r.stderr].filter((s) => s && s.length).join('\n').slice(-FULL_OUTPUT_CHARS);
    const v = classifyTestRun(r.exit_code ?? -1, full);
    return { status: v.outcome, exitCode: r.exit_code, tail, why: v.reason };
  } finally {
    await closeAll();
    stopCluster(pgCtl, data);
    try { rmSync(folder, { recursive: true, force: true }); } catch { /* the next start's sweep removes it */ }
  }
}
