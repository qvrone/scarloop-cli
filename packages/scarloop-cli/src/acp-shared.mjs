// The leaf code `scarloop acp serve` (acp-server.mjs) shares with the ACP client, `scarloop acp` and the REPL. Moved
// unchanged from acp-client.mjs, acp-command.mjs and repl.mjs, which re-export it; this file imports only node:fs read
// functions, node:path and node:os.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const ACP_PROTOCOL_VERSION = 1;

/** The folder a run works in: must exist and be inside the home folder (not the home folder itself). Null when it is not. */
export function acpFolder(input, { cwd, homeDir }) {
  let dir; let home;
  try {
    dir = realpathSync(resolve(cwd ?? process.cwd(), input ?? '.'));
    home = realpathSync(homeDir ?? homedir());
    if (!statSync(dir).isDirectory()) return null;
  } catch { return null; }
  const rel = relative(home, dir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return dir;
}

export function projectDirOf(cwd, home, scarloopHome) {
  home = home ?? homedir();
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd)) return null;
  let real;
  try { real = realpathSync(cwd); if (!statSync(real).isDirectory()) return null; } catch { return null; }
  const h = realpathSync(home);
  const rel = relative(h, real);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  // ~/.scarloop is never a project, except one fresh review folder under ~/.scarloop/reviews/<uuid> (review-diff.mjs).
  if (/^(\.scarloop|\.ssh|\.gnupg|\.aws|\.config\/gcloud|Library)(\/|$)/.test(rel.split(sep).join('/')) && !/^\.scarloop\/reviews\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/|$)/.test(rel.split(sep).join('/'))) return null;
  // The harness's own home (its audit chain, keys, sessions) must never sit inside the project the agent can write.
  if (scarloopHome) {
    let q;
    try { q = realpathSync(scarloopHome); } catch { q = scarloopHome; }
    const inside = relative(real, q);
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) return null;
  }
  return real;
}

/** How many of your earlier messages travel with the next task, so "that note" and "now make it shorter" work. */
export const CONTEXT_TURNS = 3;

/**
 * The prompt sent for one task: your earlier messages (yours only — never the AI's earlier answers, so the read check
 * cannot be satisfied by something the AI itself said before), then the task.
 */
export function promptWithContext(history, task, objective = null, record = '') {
  const earlier = history.slice(-CONTEXT_TURNS);
  // P2 /goal: the open objective, in the person's own words, goes with every task until it is done, paused or cleared.
  const goal = typeof objective === 'string' && objective.trim() ? 'The objective of this session (I set it with /goal; it stays open until it is done):\n' + objective.trim() + '\n\n' : '';
  // Older tasks travel as their record (compact.mjs recordBlock), detailed or compacted; never the AI's answers.
  const head = goal + (record || '');
  if (earlier.length === 0) return head ? head + 'Now: ' + task : task;
  return head + 'Earlier in this session I asked:\n' + earlier.map((h) => '- ' + h).join('\n') + '\n\nNow: ' + task;
}
