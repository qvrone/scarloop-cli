/**
 * The three helpers that configure the agent-desktop adapter, shared by the SDK side (apps/backend-api's
 * agent-desktop.registration.ts, which re-exports them unchanged) and the CLI, so both build the adapter with the
 * same snapshot depth, the same settle wait and the same version check. Moved here unchanged; one new export,
 * `probeAgentDesktopVersionAsync`, the same check without blocking the event loop (the CLI harness serves every other
 * route while it probes; R4-m4).
 */
import { execFile, execFileSync } from 'node:child_process';
import type { SettleOptions } from '../verify-act.js';

/**
 * How deep each desktop snapshot reads the accessibility tree. 12 is enough for native apps, but a web app inside a
 * browser nests its controls deeper (Linear's sidebar links sit past level 12), and a control below the cut is not in
 * the governed view at all, so no rule or act can name it. The default is 40: measured on Chrome, one read costs
 * 0.28 s at 40 against 0.26 s at 12.
 */
export const AGENT_DESKTOP_SNAPSHOT_DEPTH_ENV = 'AGENT_DESKTOP_SNAPSHOT_DEPTH';
export const AGENT_DESKTOP_DEFAULT_SNAPSHOT_DEPTH = 40;
const MAX_SNAPSHOT_DEPTH = 64;

/** The configured depth, or the default when unset. A value that is not a whole number in 1..64 is logged and ignored. */
export function agentDesktopSnapshotDepth(env: Record<string, string | undefined>, log: (message: string) => void): number {
  const raw = env[AGENT_DESKTOP_SNAPSHOT_DEPTH_ENV];
  if (raw === undefined || raw === '') return AGENT_DESKTOP_DEFAULT_SNAPSHOT_DEPTH;
  const depth = /^[0-9]{1,2}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_SNAPSHOT_DEPTH) {
    log(`[agent-desktop] ${AGENT_DESKTOP_SNAPSHOT_DEPTH_ENV} is not a whole number from 1 to ${MAX_SNAPSHOT_DEPTH}: using ${AGENT_DESKTOP_DEFAULT_SNAPSHOT_DEPTH}.`);
    return AGENT_DESKTOP_DEFAULT_SNAPSHOT_DEPTH;
  }
  return depth;
}

/**
 * How long an act waits for a slow screen to show its effect, in milliseconds. The read-back looks again every
 * 500 ms until the effect shows or the time is used up. It only reads; it never presses twice. Unset: 3 seconds
 * (a web app repaints after the press, so one immediate read reports a real change as "not verified").
 * 0, or anything under 500: off, one read right after the press.
 */
export const AGENT_DESKTOP_SETTLE_MS_ENV = 'AGENT_DESKTOP_SETTLE_MS';
export const AGENT_DESKTOP_SETTLE_INTERVAL_MS = 500;
export const AGENT_DESKTOP_DEFAULT_SETTLE_MS = 3000;
const MAX_SETTLE_MS = 10_000;

/** The configured settle wait (default 3 s), or undefined when set off. A value that is not a whole number in 0..10000 is logged and the default is used. */
export function agentDesktopSettle(env: Record<string, string | undefined>, log: (message: string) => void): SettleOptions | undefined {
  const raw = env[AGENT_DESKTOP_SETTLE_MS_ENV];
  const byDefault: SettleOptions = { timeoutMs: AGENT_DESKTOP_DEFAULT_SETTLE_MS, intervalMs: AGENT_DESKTOP_SETTLE_INTERVAL_MS };
  if (raw === undefined || raw === '') return byDefault;
  const ms = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(ms) || ms > MAX_SETTLE_MS) {
    log(`[agent-desktop] ${AGENT_DESKTOP_SETTLE_MS_ENV} is not a whole number from 0 to ${MAX_SETTLE_MS}: using ${AGENT_DESKTOP_DEFAULT_SETTLE_MS}.`);
    return byDefault;
  }
  return ms < AGENT_DESKTOP_SETTLE_INTERVAL_MS ? undefined : { timeoutMs: ms, intervalMs: AGENT_DESKTOP_SETTLE_INTERVAL_MS };
}

/** How long `--version` may take before the binary counts as not answering. */
export const AGENT_DESKTOP_PROBE_TIMEOUT_MS = 5_000;
/** The whole of `agent-desktop --version`'s output: `agent-desktop 1.2.0`, nothing before it, nothing after but whitespace. */
const VERSION_LINE = /^agent-desktop (\S+)\s*$/;

/** `agent-desktop --version` prints `agent-desktop 1.2.0`. Throws when the binary is missing or does not answer. */
export function probeAgentDesktopVersion(bin: string): string | null {
  const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: AGENT_DESKTOP_PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  return VERSION_LINE.exec(out)?.[1] ?? null;
}

/**
 * The same check as `probeAgentDesktopVersion`, without blocking: the version, or null when the output is not the
 * version line; rejects when the binary is missing, exits non-zero, or does not answer within
 * AGENT_DESKTOP_PROBE_TIMEOUT_MS (the child is killed). `timeoutMs` exists for tests only.
 */
export function probeAgentDesktopVersionAsync(bin: string, timeoutMs: number = AGENT_DESKTOP_PROBE_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['--version'], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(VERSION_LINE.exec(String(stdout))?.[1] ?? null);
    });
  });
}
