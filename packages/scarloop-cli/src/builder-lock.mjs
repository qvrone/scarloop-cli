// The two locks of a builder command, as plain data structures with no harness in them.
//   builderLock  one builder command at a time per harness (first in, first out; a wait has a bound and can be abandoned)
//   runGate      one per builder run: "a command of this run is in flight"; the run's edit and read permissions wait on it
// The order is always builderLock first, then the run's gate, never the reverse (T33e), and neither is ever held inside a
// queued harness step (T19, T33d).

/** The harness-wide lock. acquire(timeoutMs, {signal}) -> {waitedMs, release} or null when the bound passed or `signal` aborted first. */
export function createBuilderLock(now = Date.now) {
  let held = false;
  const line = []; // waiters, first in first out
  const handOn = () => {
    held = false;
    while (line.length) {
      const w = line.shift();
      if (w.dead) continue;
      held = true;
      w.grant();
      return;
    }
  };
  return {
    acquire(timeoutMs, { signal = null } = {}) {
      const start = now();
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const grant = () => {
          cleanup();
          let released = false;
          resolve({ waitedMs: now() - start, release: () => { if (!released) { released = true; handOn(); } } });
        };
        const w = { dead: false, grant };
        const timer = setTimeout(() => { w.dead = true; cleanup(); resolve(null); }, timeoutMs);
        const onAbort = () => { w.dead = true; cleanup(); resolve(null); };
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (!held) { held = true; grant(); } else line.push(w);
      });
    },
    get held() { return held; },
    get waiting() { return line.filter((w) => !w.dead).length; },
  };
}

/** One run's gate: hold() while a command of the run is in flight, release() after; waitIdle(ms) resolves true when it is not held (false after ms). */
export function createRunGate() {
  let busy = false;
  const waiters = new Set();
  return {
    hold() { busy = true; },
    release() {
      busy = false;
      for (const w of [...waiters]) w();
    },
    get busy() { return busy; },
    waitIdle(timeoutMs) {
      if (!busy) return Promise.resolve(true);
      return new Promise((resolve) => {
        const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve(true); };
        const timer = setTimeout(() => { waiters.delete(wake); resolve(false); }, timeoutMs);
        waiters.add(wake);
      });
    },
  };
}
