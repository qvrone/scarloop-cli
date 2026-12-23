// ONE harness per home. `run/harness.lock` holds {pid, lstart, nonce}, made by L3 (a temp file with the whole content,
// then `link`, so the content is whole when the name appears). The socket alone cannot say "alive": a harness blocked
// in a synchronous write does not answer, and a socket file can be unlinked under a live harness.
//   - a socket that ACCEPTS a connection means ALREADY_RUNNING, answering or not;
//   - a lock whose pid is alive with the same `ps -o lstart=` start time means ALREADY_RUNNING;
//   - an unparsable lock, or any `ps` error, means ALREADY_RUNNING (fail closed);
//   - a lock with a dead pid or another start time is stale and is taken over by `rename(lock, lock.taken.<nonce>)` (atomic: of two
//     booters one gets ENOENT and answers ALREADY_RUNNING), and the renamed file is RE-READ: if it is not the lock just judged stale it was a
//     live lock made in between, so it is linked back and the answer is ALREADY_RUNNING; else ours is created by L3 and re-read.
// Safety over liveness: two booters may both refuse and the person starts again. Removed on a clean stop (only when it is ours).
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fsyncPath } from './job-files.mjs';

export class AlreadyRunning extends Error {
  constructor(message) { super(message); this.code = 'ALREADY_RUNNING'; }
}

export const lstartOf = (pid) => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();

/** True when something accepts a connection on the unix socket (it need not answer). */
export function socketAccepts(path, ms = 1500) {
  return new Promise((resolve) => {
    const s = connect({ path });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(ms, () => done(false));
  });
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function writeWhole(file, text) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
}

export async function acquireLock(lockFile, { hooks = null } = {}) {
  const dir = dirname(lockFile);
  const mine = { pid: process.pid, lstart: lstartOf(process.pid), nonce: randomUUID() };
  const mineText = JSON.stringify(mine);
  const create = () => {
    const tmp = join(dir, '.lock-' + mine.nonce);
    writeWhole(tmp, mineText);
    try { linkSync(tmp, lockFile); } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
    fsyncPath(dir);
  };
  const refuse = (lock) => new AlreadyRunning('a harness is already running for this SCARLOOP_HOME' + (lock && Number.isInteger(lock.pid) ? ' (pid ' + lock.pid + ')' : ' (its lock cannot be read: refusing, to be safe)'));
  const parse = (text) => { try { const o = JSON.parse(text); return o && Number.isInteger(o.pid) && typeof o.lstart === 'string' ? o : null; } catch { return null; } };
  try { create(); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let judgedText;
    try { judgedText = readFileSync(lockFile, 'utf8'); } catch { throw refuse(null); }
    const lock = parse(judgedText);
    if (!lock) throw refuse(null); // unreadable or torn: fail closed
    let started;
    try { started = pidAlive(lock.pid) ? lstartOf(lock.pid) : null; } catch { throw refuse(lock); } // any ps error: fail closed
    if (started !== null && started === lock.lstart) throw refuse(lock);
    // stale: judged. A hook here lets a test make a live lock appear between the judgement and the rename.
    if (hooks?.at) await hooks.at('lock:judged:after', { lockFile });
    const taken = lockFile + '.taken.' + mine.nonce;
    try { renameSync(lockFile, taken); } catch (e) { if (e.code === 'ENOENT') throw refuse(null); throw e; }
    if (hooks?.at) await hooks.at('lock:taken:after', { lockFile, taken });
    let takenText = null;
    try { takenText = readFileSync(taken, 'utf8'); } catch { takenText = null; }
    if (takenText !== judgedText) {
      // A live lock was made in between: put it back (EEXIST is fine) and refuse.
      try { linkSync(taken, lockFile); } catch { /* someone made another: also a live harness */ }
      try { unlinkSync(taken); } catch { /* gone */ }
      throw refuse(parse(takenText ?? ''));
    }
    try { unlinkSync(taken); } catch { /* gone */ }
    try { create(); } catch (e) { if (e.code === 'EEXIST') throw refuse(null); throw e; }
  }
  let back = null;
  try { back = JSON.parse(readFileSync(lockFile, 'utf8')); } catch { back = null; }
  if (!back || back.nonce !== mine.nonce) throw refuse(back);
  return {
    mine,
    release() {
      try { const cur = JSON.parse(readFileSync(lockFile, 'utf8')); if (cur.nonce === mine.nonce) unlinkSync(lockFile); } catch { /* not ours or gone */ }
    },
  };
}
