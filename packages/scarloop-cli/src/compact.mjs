// Automatic context compaction for an interactive session.
//
// What a task carries from its session: your last CONTEXT_TURNS messages as you wrote them (repl.mjs, unchanged),
// and, for every older task, its entry from the session's RECORD: what you asked, how it ended, its run id (which
// names its signed audit lines) and every step with the rule that decided it. The AI's answers are never carried
// (the read check stays honest), and nothing here is written by a model: code builds every line from the record.
//
// Older tasks start DETAILED (each step on its own). When the carried context reaches the threshold (a setting,
// default 95% of SESSION_CONTEXT_CHARS) the detailed entries are COMPACTED before the task is sent, and `/compact`
// does it by hand. A compacted entry is shorter, but it never drops a proof: the run id stays, and every rule that
// allowed or refused a step stays with its counts. The session file itself is never rewritten (compaction only
// changes how the context is built), and the signed audit chain is not touched at all.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanProviderSettings } from './providers.mjs';
import { ACP_AGENTS } from './acp-client.mjs';

/** The room a session's carried context has (characters, about 3,000 tokens). */
export const SESSION_CONTEXT_CHARS = 12_000;
/** Compact when the carried context reaches this share of its room (a setting: /compact at N). */
export const DEFAULT_COMPACT_AT = 95;
export const COMPACT_AT_RANGE = [10, 100];
const DETAIL_TASK_CHARS = 300;
const COMPACT_TASK_CHARS = 60;
const DETAIL_STEPS = 12;

const clean = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
const cut = (t, n) => { const c = [...clean(t)]; return c.length > n ? c.slice(0, n - 1).join('') + '…' : c.join(''); };
/** The proof of one step: the rule (and its version) that decided it; older saved steps did not keep it. */
export const ruleOf = (st) => (st?.ruleId ? clean(st.ruleId) + '@' + clean(st.ruleVersion ?? '?') : 'rule not recorded');

/** Steps grouped by rule and state, with counts: every rule kept, however many steps. */
function grouped(steps, withTool) {
  const g = new Map();
  for (const st of steps) {
    const k = (withTool ? clean(st.tool) + ' ' : '') + clean(st.state) + ' (' + ruleOf(st) + ')';
    g.set(k, (g.get(k) ?? 0) + 1);
  }
  return [...g].map(([k, n]) => (n > 1 ? k + ' ×' + n : k));
}

/** One older task as a detailed entry: each step with its state and rule (a refusal with its reason). */
export function detailedEntry(t, n) {
  const steps = Array.isArray(t?.steps) ? t.steps : [];
  const shown = steps.slice(0, DETAIL_STEPS).map((st) => clean(st.tool) + ' ' + clean(st.state) + ' (' + ruleOf(st) + (st.state === 'DENIED' && st.reason ? ': ' + cut(st.reason, 100) : '') + ')');
  const rest = steps.length > DETAIL_STEPS ? ['and ' + grouped(steps.slice(DETAIL_STEPS), true).join(', ')] : [];
  return '- task ' + n + ': ' + cut(t?.task, DETAIL_TASK_CHARS) + ' → ' + clean(t?.state ?? 'no result') + ' · run ' + clean(t?.runId ?? 'none')
    + ' · steps: ' + ([...shown, ...rest].join(', ') || 'none');
}

/** One older task as a compacted entry: a shorter task, the run id, and every rule with its state and count. */
export function compactedEntry(t, n) {
  const steps = Array.isArray(t?.steps) ? t.steps : [];
  return '- task ' + n + ': ' + cut(t?.task, COMPACT_TASK_CHARS) + ' → ' + clean(t?.state ?? 'no result') + ' · run ' + clean(t?.runId ?? 'none')
    + ' · rules: ' + (grouped(steps, false).join(', ') || 'none');
}

/**
 * The record block for the tasks older than the last `window` (empty when there are none): tasks 1..through
 * compacted, the rest detailed.
 */
export function recordBlock(turns, through, window) {
  const older = turns.slice(0, Math.max(0, turns.length - window));
  if (!older.length) return '';
  const k = Math.min(Math.max(0, through), older.length);
  return 'Earlier tasks in this session, from the session\'s record (states, run ids and rules are the harness\'s, not the AI\'s words'
    + (k ? '; tasks 1-' + k + ' compacted' : '') + '):\n'
    + older.map((t, i) => (i < k ? compactedEntry(t, i + 1) : detailedEntry(t, i + 1))).join('\n') + '\n\n';
}

/** Characters the session context takes: the record block plus your last messages as they travel. */
export function contextChars(turns, through, window) {
  const recent = turns.slice(-window).map((t) => '- ' + String(t?.task ?? '')).join('\n');
  return recordBlock(turns, through, window).length + (recent ? 'Earlier in this session I asked:\n'.length + recent.length : 0);
}

export const shareOf = (chars) => Math.round((100 * chars) / SESSION_CONTEXT_CHARS);

/**
 * Whether to compact now, and to where. `auto`: only when the context reached `at`% of its room. By hand: whenever a
 * detailed older task is left. Returns null (nothing to do) or {through, before, after, auto}.
 */
export function planCompaction({ turns, through = 0, window, at = DEFAULT_COMPACT_AT, auto }) {
  const older = Math.max(0, turns.length - window);
  if (older <= through) return null;
  const before = contextChars(turns, through, window);
  if (auto && before < (at / 100) * SESSION_CONTEXT_CHARS) return null;
  return { through: older, before, after: contextChars(turns, older, window), auto: Boolean(auto) };
}

/** The proof line of a compaction: what changed, that every proof stayed, and whether its save read back. */
export function compactionLine(c, saved) {
  return (c.auto ? 'context reached ' + shareOf(c.before) + '% of its room: ' : '') + 'tasks 1-' + c.through + ' compacted ('
    + c.before.toLocaleString('en-US') + ' → ' + c.after.toLocaleString('en-US') + ' characters, ' + shareOf(c.after) + '%); every run id and rule kept · '
    + (saved ? 'saved, read back confirmed' : 'not saved to the session (it holds until you leave)');
}

/** <scarloop home>/settings.json (0600): {compactAt, provider?, endpoint?, defaultModel?, frontDoor?} (P7). Written whole through a rename and read back. */
export function settingsStore(scarloopHome) {
  const file = join(scarloopHome, 'settings.json');
  const load = () => {
    let v = {};
    try { v = JSON.parse(readFileSync(file, 'utf8')); } catch { v = {}; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) v = {};
    const at = Number.isInteger(v.compactAt) && v.compactAt >= COMPACT_AT_RANGE[0] && v.compactAt <= COMPACT_AT_RANGE[1] ? v.compactAt : DEFAULT_COMPACT_AT;
    // The provider fields (provider, endpoint, defaultModel, acpModel) are kept only when valid (providers.mjs).
    const { provider: _p, endpoint: _e, defaultModel: _d, acpModel: _am, frontDoor: _f, bell: _b, steps: _st, stepsRun: _sr, stepsHarness: _sh, stepsMemory: _sm, rulesLine: _rl, memoryPick: _mp, instructionsWalk: _iw, commands: _cm, defaultAgent: _da, agentOffersSeen: _ao, agentsConnected: _ac, ...rest } = v;
    // defaultAgent only 'scarloop' or a known agent (Object.hasOwn, never `in`; 'auto' dropped); agentOffersSeen only
    // known agents, deduplicated, at most 10. Every use re-checks Object.hasOwn too: settings are never the only gate.
    const defaultAgent = _da === 'scarloop' || (typeof _da === 'string' && Object.hasOwn(ACP_AGENTS, _da)) ? _da : undefined;
    const seen = Array.isArray(_ao) ? [...new Set(_ao.filter((n) => typeof n === 'string' && Object.hasOwn(ACP_AGENTS, n)))].slice(0, 10) : null;
    // agentsConnected: the agents the person said yes to (the same check). None is used before that yes (repl.mjs isConnected).
    const said = Array.isArray(_ac) ? [...new Set(_ac.filter((n) => typeof n === 'string' && Object.hasOwn(ACP_AGENTS, n)))].slice(0, 10) : null;
    const agentKeys = { ...(defaultAgent ? { defaultAgent } : {}), ...(seen ? { agentOffersSeen: seen } : {}), ...(said ? { agentsConnected: said } : {}) };
    // The front door's switch is kept only as 'on' or 'off'; anything else is ignored (the default is on). `steps`
    // (the symbolic plan command) and `rulesLine` (the "rules:" line under each reply) are the same kind of switch,
    // also on by default.
    return { ...rest, ...cleanProviderSettings(v), ...agentKeys,...(v.frontDoor === 'on' || v.frontDoor === 'off' ? { frontDoor: v.frontDoor } : {}), ...(v.steps === 'on' || v.steps === 'off' ? { steps: v.steps } : {}),...(v.stepsRun === 'on' || v.stepsRun === 'off' ? { stepsRun: v.stepsRun } : {}),...(v.rulesLine === 'on' || v.rulesLine === 'off' ? { rulesLine: v.rulesLine } : {}),
      // memory-pick, the same kind of switch, on by default.
      ...(v.memoryPick === 'on' || v.memoryPick === 'off' ? { memoryPick: v.memoryPick } : {}),
      // instructions-walk, the same kind of switch, on by default.
      ...(v.instructionsWalk === 'on' || v.instructionsWalk === 'off' ? { instructionsWalk: v.instructionsWalk } : {}),
      // Commands (custom /commands from Markdown files), the same kind of switch, on by default.
      ...(v.commands === 'on' || v.commands === 'off' ? { commands: v.commands } : {}),
      // The steps harness, kept only as 'scarloop' or 'claude' (the default is scarloop).
      ...(v.stepsHarness === 'scarloop' || v.stepsHarness === 'claude' ? { stepsHarness: v.stepsHarness } : {}),
      // Steps memory on|off (the host's episodes and facts after each step), on by default.
      ...(v.stepsMemory === 'on' || v.stepsMemory === 'off' ? { stepsMemory: v.stepsMemory } : {}),...(['off', 'asks', 'asks-and-done'].includes(v.bell) ? { bell: v.bell } : {}), compactAt: at };
  };
  return {
    file, load,
    /** Writes `patch` (and removes the keys in `remove`). Returns whether the read-back shows exactly that. */
    save(patch, remove = []) {
      const want = { ...load(), ...patch };
      for (const k of remove) delete want[k];
      mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
      const tmp = file + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify(want, null, 2) + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      const back = load();
      return Object.keys(patch).every((k) => JSON.stringify(back[k]) === JSON.stringify(patch[k])) && remove.every((k) => back[k] === undefined);
    },
  };
}
