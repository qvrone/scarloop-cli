// Remembered command grants for the CLI's ask mode ("ask the first time, then remember").
//
// In ask mode every command line that changes something is put to the person. Answering `a` (always) instead of `y`
// remembers THAT EXACT command line for THIS project: the next time the agent runs the very same line, the question is
// skipped. Nothing else changes: the gate still judges the line every time (a grant never lets a refused line run),
// it still runs only in the sandbox runner, and its outcome is still read back and signed.
//
// Bounded on purpose (the failure mode "a remembered grant widens over time"):
//   - exact shape: the command line (or program + args) character for character; never a prefix or a pattern;
//   - every grant expires (24 h by default, 30 days at most) and `/revoke-grant N` ends one at once;
//   - only a line the gate would run and that changes something can be remembered; an irreversible line (DROP,
//     TRUNCATE, DELETE/UPDATE without WHERE, GRANT/REVOKE, a SQL file, a migration) is never run by the gate on its own
//     (a person approves each call in ask mode), and `remember` refuses any verdict the gate marks `irreversible`;
//   - at most MAX_GRANTS active grants per project;
//   - making and revoking a grant each leave a signed line pair in the device's audit chain (the harness writes them).
//
// Storage: <scarloop home>/grants/<sha256 of the project's real path>.json, 0600, outside every project, so the agent's
// file tools can never reach it. Replaced atomically (temp file, fsync, rename); the harness is its only writer.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from './audit.mjs';

export const GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_GRANTS = 100;
export const GRANT_REMEMBER_TOOL = 'command_grant.remember';
export const GRANT_REVOKE_TOOL = 'command_grant.revoke';

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

/** The exact shape a grant names: the command line, or the program and its args. Nothing per-call (expect) counts. */
export function grantShape(args) {
  const a = args && typeof args === 'object' ? args : {};
  return canonical({ command: typeof a.command === 'string' ? a.command : null, args: Array.isArray(a.args) ? a.args.map(String) : null });
}

export function grantFile(scarloopHome, projectRoot) {
  return join(scarloopHome, 'grants', sha256Hex(projectRoot).slice(0, 32) + '.json');
}

export class GrantRefused extends Error {}

/**
 * The grants of ONE project. `judge(args)` is the gate's own verdict on the line (runtime judgeShell): only a line it
 * would run, and that is not read-only, can be remembered.
 */
export function grantStore(scarloopHome, projectRoot, { judge, now = () => Date.now() } = {}) {
  const file = grantFile(scarloopHome, projectRoot);
  const load = () => {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      // A file for another project (a hash collision or a copied file) or a damaged one holds no grants: fail closed.
      if (!v || v.v !== 1 || v.project !== projectRoot || !Array.isArray(v.grants)) return [];
      return v.grants.filter((g) => g && typeof g.id === 'string' && typeof g.shape === 'string' && Number.isFinite(g.expiresAt));
    } catch { return []; }
  };
  const isActive = (g, at) => g.revokedAt == null && g.expiresAt > at;
  /** Writes the list atomically and returns the sha256 of the bytes read back from disk. */
  const save = (grants) => {
    mkdirSync(join(scarloopHome, 'grants'), { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(JSON.stringify({ v: 1, project: projectRoot, grants }, null, 2));
    const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
    const fd = openSync(tmp, 'w', 0o600);
    try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    try { renameSync(tmp, file); } catch (e) { rmSync(tmp, { force: true }); throw e; }
    chmodSync(file, 0o600);
    const back = readFileSync(file);
    if (!back.equals(bytes)) throw new Error('the grant file did not read back as written');
    return sha256Hex(back);
  };
  const active = () => { const at = now(); return load().filter((g) => isActive(g, at)); };
  return {
    file,
    /** Every grant, newest first, with whether it still holds. */
    list() {
      const at = now();
      return load().slice().reverse().map((g) => ({ ...g, active: isActive(g, at) }));
    },
    /** The active grant naming exactly this command, or null. */
    match(args) {
      const shape = grantShape(args);
      return active().find((g) => g.shape === shape) ?? null;
    },
    /** Throws GrantRefused when this command may not be remembered; writes nothing. */
    check(args, ttlMs = GRANT_TTL_MS) {
      if (!Number.isInteger(ttlMs) || ttlMs < 60_000 || ttlMs > MAX_GRANT_TTL_MS) throw new GrantRefused('a grant lasts from one minute to 30 days');
      const verdict = typeof judge === 'function' ? judge(args) : null;
      // CS-3 review finding 2: the gate's explicit field, read first and whatever `run` says (never a regex on `why`).
      if (verdict?.irreversible === true) throw new GrantRefused('an irreversible command is never remembered' + (verdict.why ? ': ' + verdict.why : ''));
      if (!verdict || verdict.run !== true) throw new GrantRefused('only a command the gate would run can be remembered' + (verdict?.why ? ': ' + verdict.why : ''));
      if (verdict.readOnly === true) throw new GrantRefused('a command that only looks is never asked; it needs no grant');
      const at = now();
      const shape = grantShape(args);
      const live = load().filter((g) => isActive(g, at));
      if (!live.some((g) => g.shape === shape) && live.length >= MAX_GRANTS) throw new GrantRefused(`this project already has ${MAX_GRANTS} active grants; revoke one first`);
    },
    /** Remember this exact command. Returns { grant, digest, existing }. Throws GrantRefused when it may not be. */
    remember(args, ttlMs = GRANT_TTL_MS) {
      this.check(args, ttlMs);
      const shape = grantShape(args);
      const all = load();
      const at = now();
      const same = all.find((g) => g.shape === shape && isActive(g, at));
      if (same) return { grant: same, digest: null, existing: true };
      const grant = { id: randomBytes(8).toString('hex'), shape, command: String(args.command).slice(0, 4000), ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}),
        createdAt: at, expiresAt: at + ttlMs, revokedAt: null };
      // Expired and revoked grants older than the window are dropped, so the file stays bounded.
      const kept = all.filter((g) => isActive(g, at) || at - (g.revokedAt ?? g.expiresAt) < MAX_GRANT_TTL_MS).slice(-(MAX_GRANTS * 2));
      const digest = save([...kept, grant]);
      return { grant, digest, existing: false };
    },
    /** Revoke grant N of list() (1 = newest). Returns { grant, digest } or null when there is no such active grant. */
    revoke(n) {
      const shown = this.list();
      const pick = shown[n - 1];
      if (!pick || !pick.active) return null;
      const all = load();
      const at = now();
      const next = all.map((g) => (g.id === pick.id ? { ...g, revokedAt: at } : g));
      const digest = save(next);
      return { grant: next.find((g) => g.id === pick.id), digest };
    },
  };
}

/** Lines for /grants. */
export function grantLines(list, at = Date.now()) {
  if (!list.length) return ['no remembered commands in this project (in ask mode, answer a to remember one)'];
  return list.map((g, i) => {
    const when = g.revokedAt != null ? 'revoked' : g.expiresAt <= at ? 'expired' : 'until ' + new Date(g.expiresAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const what = Array.isArray(g.args) ? [g.command, ...g.args].join(' ') : g.command;
    return `${i + 1}. ${what.slice(0, 120)}  (${when})`;
  });
}
