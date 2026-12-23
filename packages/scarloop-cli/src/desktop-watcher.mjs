// The one `scarloop desktop watch` registration this harness holds.
//
// register() makes ONE registration {watchId, secret}: a random 32-byte secret returned once, to that caller only. While
// a live one exists a second register() throws WATCHER_BUSY. Liveness is the last time the watcher was seen (register,
// or touch with its secret); a registration not seen for WATCHER_EXPIRY_MS on the injected clock is expired, and the
// slot is free. verify(secret) is true only for the live, current registration's secret (constant-time compare).
// The secret is never listed by current(), never logged here.
// U7b: the routes (POST /v1/desktop/watch, GET /v1/desktop/asks, POST /v1/desktop/answer), the asks themselves and the
// run's binding to one watchId live in harness.mjs; this holder stays the one registration and its liveness.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const WATCHER_EXPIRY_MS = 10_000;
/** The header the watcher's secret travels in, on POST /v1/desktop/config, /rules (and U7's watch routes). */
export const WATCHER_SECRET_HEADER = 'x-scarloop-watcher-secret';

/**
 * Is a process alive on this computer? `kill(pid, 0)` sends nothing: it only asks. EPERM means it exists (another user's);
 * ESRCH means it is gone. Anything else is read as alive (never free a slot on a doubt). The harness and the watch window are
 * on the same computer (a unix socket), so the pid the window reports is checkable.
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== 'ESRCH'; }
}

export class WatcherError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'WatcherError';
    this.code = code;
  }
}

/**
 * @param {object} o
 * @param {() => number} o.now  epoch ms (the harness's injected clock)
 * @param {number} [o.expiryMs]
 * @param {(n: number) => Buffer} [o.random]  test seam for the secret bytes
 */
export function createWatcherHolder({ now, expiryMs = WATCHER_EXPIRY_MS, random = randomBytes, isAlive = pidAlive } = {}) {
  if (typeof now !== 'function') throw new Error('createWatcherHolder needs a clock');
  let reg = null; // { watchId, secret, lastSeen, pid }

  // Live = seen inside the expiry window AND, when the window told us its process, that process still exists. A killed window
  // (Ctrl-C is handled; kill -9 and a closed terminal are not) frees the slot at once instead of showing "attached" for
  // WATCHER_EXPIRY_MS, and a dead registration is dropped, never revived.
  const live = () => {
    if (reg === null) return false;
    if (now() - reg.lastSeen >= expiryMs) return false;
    if (reg.pid !== null && !isAlive(reg.pid)) { reg = null; return false; }
    return true;
  };
  const same = (secret) => {
    if (!live() || typeof secret !== 'string' || secret === '') return false;
    const a = Buffer.from(secret, 'utf8');
    const b = Buffer.from(reg.secret, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  return {
    /** A new registration, or WATCHER_BUSY while a live one exists. The secret is returned only here. */
    register(o = {}) {
      if (live()) throw new WatcherError('WATCHER_BUSY', 'a desktop watch is already attached');
      const pid = Number.isInteger(o?.pid) && o.pid > 1 ? o.pid : null;
      reg = { watchId: randomUUID(), secret: random(32).toString('hex'), lastSeen: now(), pid };
      return { watchId: reg.watchId, secret: reg.secret };
    },
    /** The watcher's heartbeat: true and refreshed only for the live registration's secret. */
    touch(secret) {
      if (!same(secret)) return false;
      reg.lastSeen = now();
      return true;
    },
    /** True only for the secret of the live, current registration. */
    verify(secret) {
      return same(secret);
    },
    /** The live registration without its secret, or null. */
    current() {
      return live() ? { watchId: reg.watchId, lastSeen: reg.lastSeen } : null;
    },
  };
}
