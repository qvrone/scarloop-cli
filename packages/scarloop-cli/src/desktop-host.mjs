// The app the CLI was started from, found by the CLI process itself (the harness may be a background daemon whose
// parent is launchd). Walks this process's ancestors with `ps -o ppid=,command= -p <pid>` until a command path holds
// `.app/Contents/`, and takes the OUTERMOST bundle in that path: a VS Code terminal's first such ancestor is
// `/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/...`, and the app
// that holds the Accessibility grant is `Visual Studio Code`, not the nested helper (R5-m4). Capped at MAX_HOST_WALK
// steps; a repeated pid, a failing or unreadable `ps`, or the top of the tree ends it with null. The value is a name
// only, fed to the deny-list (the recorded host is never controlled). No ancestor found: null, and only the listed
// names apply.
import { execFileSync } from 'node:child_process';

export const MAX_HOST_WALK = 32;
const BUNDLE_MARK = '.app/Contents/';
const MAX_NAME = 100;

/** The real `ps` for one pid: its raw `ppid command` line. Throws when ps fails. */
export function systemPs(pid) {
  return execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** The outermost `.app` bundle name in a command line, or null. */
export function outermostBundle(command) {
  if (typeof command !== 'string') return null;
  const at = command.indexOf(BUNDLE_MARK);
  if (at === -1) return null;
  const before = command.slice(0, at);
  const name = before.slice(before.lastIndexOf('/') + 1).trim();
  if (name === '' || name.length > MAX_NAME || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

/**
 * @param {object} [o]
 * @param {number} [o.pid]  where the walk starts (default: this process)
 * @param {(pid: number) => string} [o.ps]  returns the `ps -o ppid=,command= -p <pid>` output; throws on failure
 * @returns {string | null}
 */
export function findHostApp({ pid = process.pid, ps = systemPs } = {}) {
  const seen = new Set();
  let current = pid;
  for (let step = 0; step < MAX_HOST_WALK; step += 1) {
    if (!Number.isInteger(current) || current <= 0 || seen.has(current)) return null;
    seen.add(current);
    let out;
    try { out = ps(current); } catch { return null; }
    const m = /^\s*(\d+)\s+(.+?)\s*$/s.exec(String(out ?? '').split('\n').find((l) => l.trim() !== '') ?? '');
    if (!m) return null;
    const host = outermostBundle(m[2]);
    if (host !== null) return host;
    const parent = Number(m[1]);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}
