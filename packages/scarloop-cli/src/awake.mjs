// What a computer allows: while it sleeps, every program is frozen; nothing on it runs. So:
//   keepAwake: a run holds the computer awake (macOS `caffeinate -i`, Linux `systemd-inhibit --what=idle`) until it
//        ends, capped; released in a finally, so a run that crashes cannot keep it awake past the cap. Idle sleep is
//        prevented. A closed lid on battery, or Sleep from the menu, still sleeps the computer.
//   sleepClock: when the computer does sleep, this process is frozen and its timer comes back late; the gap is
//        slept time. A run counts slept time as not its own (like the time a person was waited for), so it does not
//        end on its time limit for having slept, and its model-call retries get the time back. True work while the
// computer is off needs a server.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/** A timer tick later than this (beyond its interval) means the process was frozen: the computer slept. */
export const SLEEP_GAP_MS = 10_000;
export const SLEEP_TICK_MS = 2_000;

export function sleepClock({ now = Date.now, tickMs = SLEEP_TICK_MS, gapMs = SLEEP_GAP_MS, every = setInterval, stopEvery = clearInterval } = {}) {
  let last = now();
  let slept = 0;
  let sleeps = 0;
  const tick = () => {
    const at = now();
    const late = at - last - tickMs;
    if (late > gapMs) { slept += late; sleeps += 1; }
    last = at;
  };
  const timer = every(tick, tickMs);
  timer?.unref?.();
  return {
    /** Total time slept so far, in ms (only grows). */
    sleptMs: () => slept,
    sleeps: () => sleeps,
    tick,
    stop: () => stopEvery(timer),
  };
}

/** How this computer is kept awake, or null where Scarloop cannot (then a run simply proceeds). */
export function awakeCommand(platform = process.platform, exists = existsSync) {
  if (platform === 'darwin' && exists('/usr/bin/caffeinate')) return (seconds) => ['/usr/bin/caffeinate', ['-i', '-t', String(seconds)]];
  for (const bin of ['/usr/bin/systemd-inhibit', '/bin/systemd-inhibit']) {
    if (platform === 'linux' && exists(bin)) return (seconds) => [bin, ['--what=idle', '--who=scarloop', '--why=a Scarloop run is working', '/bin/sleep', String(seconds)]];
  }
  return null;
}

export function keepAwake({ command = awakeCommand(), spawn = nodeSpawn } = {}) {
  return {
    supported: command !== null,
    /** Keep the computer awake for at most capMs; returns release() (safe to call twice). */
    hold(capMs) {
      if (!command) return () => {};
      const seconds = Math.max(1, Math.ceil(capMs / 1000));
      const [bin, args] = command(seconds);
      let child = null;
      try {
        child = spawn(bin, args, { stdio: 'ignore', detached: false });
        child.on?.('error', () => { child = null; });
        child.unref?.();
      } catch { child = null; }
      return () => { if (child) { try { child.kill(); } catch { /* already gone */ } child = null; } };
    },
  };
}
