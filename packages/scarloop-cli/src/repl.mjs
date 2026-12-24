// `scarloop` with no command, on a terminal: an interactive session, like Claude Code or Codex. You type a task at
// the prompt, Scarloop runs it (the AI plans, a rule decides every step, every change is read back) and shows the
// steps, the answer and the checks; then it waits for the next task. Slash commands do the rest.
// Same black-and-white look as ui.mjs. Everything the session shows from the model or a tool goes through safe().
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { indexStore, state as memoryState } from './memory-index.mjs';
import { WORD, secret as secretOf } from './memory-save.mjs';
import { createInputBox } from './input-box.mjs';
import { accountsStore, listingLines } from './signup-accounts.mjs';
import { eventLine, handoffNotice, runSignup, tilesLinkLine } from './signup-command.mjs';
import { screenPoolOf } from './screen-slots.mjs';
import { scopeWords } from './lesson-scope.mjs'; // swarm decision 17
import { createScreenManager } from './signup-screens.mjs';
import { createLiveTiles, imageProtocol } from './signup-viewer.mjs';
import { ACP_AGENTS, ADAPTER_PACKAGE, EFFORT_WORDS, OFFER_ORDER, agentReadiness, agentTag, onPath } from './acp-client.mjs';
import { agentBadge } from './agent-logos.mjs';
import { logoRows } from './logo.mjs';
import { answersFor, deedOf, detailRows, drawable, endRows, finishRows, foldRows, footLine, hang, keyRows, lastWords, LOST, lostRows, NODE, noteRows, pinRows, planEnd, questionOf, questionRows, RAIL, sizeOf, stepRows, workingRow, YOU, youRows, spelled } from './look.mjs';
/** Said when the words of a question reached the length where the harness cuts them. */
const LONG_ASK = 'this is long and may be cut: its end may not be shown here';
import { TITLE, answerLine, charWidth, contextLine, fmtSecs, renderCompact, renderRun, safe, splitAnswer, stepSecs, styler, wrapDisplay } from './ui.mjs';
import { DONE_STATES, createRunView, cutDisplay, diffRows, diffSummary, lostLine, planRows, runSummary, stageLabel, stepDetail, stepHead } from './live-view.mjs';
import { mismatchText, worldReport } from './world.mjs';
import { MAX_PRACTICE, practiceLines } from './practice.mjs';
import { turnOf } from './sessions.mjs';
import { COMPACT_AT_RANGE, DEFAULT_COMPACT_AT, SESSION_CONTEXT_CHARS, compactionLine, contextChars, planCompaction, recordBlock, shareOf } from './compact.mjs';
import { AUTONOMOUS_DEFAULTS, AUTONOMOUS_LIMITS, MAX_GATE_CHARS, MAX_GATES, MAX_OBJECTIVE_CHARS, summaryLine } from './autonomous.mjs';
import { parseInterval, proofLine } from './schedules.mjs';
import { helperLines } from './helpers.mjs';
import { checkpointLines } from './checkpoints.mjs';
import { grantLines } from './grants.mjs';
import { BUILTIN_COMMANDS, COMMAND_LINE, MAX_COMMAND_ARGS, commandLines, seenKey } from './commands.mjs';
import { agentLines } from './agent-files.mjs';
import { safeText } from './safe-text.mjs';
import { connectedLines, keyOf, parseConnect } from './connect.mjs';
import { DEFAULT_AGENT_LIST } from './agent-route.mjs';
import { createWords } from './agent-words.mjs';
import { createOutsideView, outsideQuestion } from './outside-view.mjs';
import { hostOf as hostOfUrl } from './providers.mjs';
import { CONTEXT_TURNS, promptWithContext } from './acp-shared.mjs';

/** m1: on a terminal the y/N question takes an answer only this many ms (by the injected clock) after it was armed. */
export const COMMAND_ARM_MS = 150;

export const REPL_COMMANDS = [
  ['/help', 'show this list'],
  ['/notes', 'list your notes'],
  ['/remember <words>', 'save your own words as a note the memory rules can pick later (read back before it counts)'],
  ['/memory [why|why-not|tag|forget]', 'your saved notes and their topics; why <name> / why-not <name>: why the rules used a note for your last message or not; tag <name> about <words> needed-for <words>; forget <name>'],
  ['/accounts', 'the emails Scarloop may sign up with, their kinds and known accounts (change them with scarloop accounts add|kind|remove|has)'],
  ['/signup <service>', 'sign up in a mini screen shown as a live tile in your own browser: you pick the email with Enter; your password, codes and CAPTCHAs you type on the tile (--email <e>, --company or --personal, --name <your name>, --company <company name>)'],
  ['/screens', 'the mini screens: number, service, email, state and since when, and a fresh link to their live tiles (/screens stop N closes one)'],
  ['/history', 'what you asked in this session, and how each ended'],
  ['/cost', 'tokens used in this session'],
  ['/effort [level]', 'how hard the model thinks: low, medium, high, xhigh or max (only the levels the model offers); auto is its own; /effort status'],
  ['/status', 'this session at a glance: model, mode, front door, goal, tokens'],
  ['/copy', 'copy the last answer to the clipboard'],
  ['/plan', 'read only: the AI looks and answers, and changes nothing (same as shift+tab; /plan off goes back)'],
  ['/steps <task>', 'plan a task with rules, not a guess: which steps, in what order and why, what is asked and what done must mean; it runs nothing (yes/no answers the questions; why <line>, what if <fact>; done leaves)'],
  ['/procedure [draft|confirm|list|remove|qwen]', 'draft, confirm, list or remove your trial procedures (verified by rules; never a default)'],
  ['/details', 'the full view of the last task: every step with its rule, and every check'],
  ['/model [id]', 'choose the model with the arrow keys (or /model <id>)'],
  ['/acp [agent] [model]', 'use an agent on this computer, like Claude Code, and switch between its own models: the list is what your sign-in has right now'],
  ['/agent [name]', 'who does your tasks: Scarloop, an agent like the full Claude Code (/agent claude [model]), or auto: the router picks one for each task'],
  ['/team <goal>', 'split a goal between your agents: you see who gets each piece and why, then say yes (/team --dry <goal> only plans)'],
  ['/login [provider]', 'choose the model provider: Sarvam, Anthropic or any OpenAI-compatible endpoint; the key is typed hidden, into the keychain'],
  ['/connect [url|agent]', 'connect to any model server (e.g. a free open model) or an agent on this computer (claude, codex, ...): checked first, you pick the model, then it is saved and read back; with no word, a list to choose from'],
  ['/mcp login <name>', 'sign in to a remote MCP server (added with scarloop mcp add <name> --url <url>) in your browser; the tokens go to the keychain'],
  ['/settings [what]', 'provider, default model, compaction and context windows; /settings model <id>|default, compact <N>, context <model> <tokens>|off, front-door on|off, rules-line on|off, memory-pick on|off, instructions-walk on|off'],
  ['/refine', 'learn lessons from what went wrong (each kept only if a replay proves it helps)'],
  ['/practice [n]', 'practise n small coding tasks in throw-away folders (code scores each by its test)'],
  ['/lessons [history|rollback N|global N|local N]', 'the lessons kept (each project reads its own and the global ones); history: the snapshots kept before each change; rollback N: go back to snapshot N; lessons are kept per project: global N puts lesson N on the small global list every project reads, local N takes it back'],
  ['/world', 'how often the AI predicted its steps right (checked by code after each step)'],
  ['/forget N', 'remove lesson N'],
  ['/rules', 'rules kept from proven goals in this project'],
  ['/forget-rule N', 'remove kept rule N'],
  ['/tools', 'tools the AI learned in this project (kept only after a held-out check)'],
  ['/forget-tool N', 'remove learned tool N'],
  ['/skills', 'skills of this project (.scarloop/skills) and your own: instructions, and programs that run only after your review'],
  ['/commands', 'custom commands from Markdown files (.claude/commands, .opencode/commands, .scarloop/commands, your own commands folder); /<name> [arguments] runs one'],
  ['/subagents', 'helper agents from Markdown files (.claude/agents, .opencode/agents, .scarloop/agents, your own agents folder): what each may use; the agent hands work to one with agent.delegate'],
  ['/improve', 'the latest keep-or-refuse decisions about rules, lessons and tools (one pipeline, one held-out scorer)'],
  ['/agents', 'sessions running in Scarloop, idle or saved (a task keeps running when you leave; scarloop attach <id> rejoins it)'],
  ['/goal [objective]', 'keep an objective across tasks until it is done (/goal shows it; /goal pause, resume, done, clear)'],
  ['/gate [command]', 'add a quality gate: a command that must pass for the goal to be done (runs through the gate and the sandbox); /gate lists them'],
  ['/forget-gate N', 'remove gate N'],
  ['/autonomous [turns N] [tokens N] [minutes N]', 'work on the goal alone until every gate passes or a limit is reached (a limit is never success)'],
  ['/compact [at N]', 'compact the session\'s context now (every run id and rule is kept); at N: compact by itself at N% (default 95)'],
  ['/tree', 'every saved session and its branches'],
  ['/fork [n]', 'branch this session after task n (all tasks without n) and continue on the branch'],
  ['/resume <id>', 'continue any saved session or branch (/tree lists them)'],
  ['/helpers [stop <name>]', 'the helper agents this session keeps across tasks (named, with their turns and last answer); stop one'],
  ['/heartbeat [interval] [task]', 'Scarloop comes back to this session every interval (5m to 7d) for the task or the goal, gated and audited; /heartbeat off stops it'],
  ['/checkpoints', 'the checkpoints kept before every file the AI wrote or edited in this project'],
  ['/restore N', 'put the project\'s files back as they were before checkpoint N (itself a checkpoint: /restore undoes it)'],
  ['/grants', 'commands you said "always" to in ask mode, for this project (each expires; a rule still decides every time)'],
  ['/revoke-grant N', 'stop remembering grant N: that command is asked again'],
  ['/audit', 'check the signed record of every run'],
  ['/clear', 'clear the screen'],
  ['/exit', 'leave (Ctrl-D works too)'],
];
/**
 * The order the / menu opens in: what people reach for first, then the rest in the order they are written (the list in
 * /help keeps the written order). A name here that is not a command is ignored.
 */
export const MENU_FIRST = ['/model', '/acp', '/effort', '/status', '/steps', '/details', '/resume', '/help', '/compact'];
/** The first clause of a description: what the / menu shows (the full text stays in /help). */
export const oneLine = (about) => { const cut = about.split(/;| \(|: /)[0]; return cut.length >= 12 ? cut : about; };
/** Commands whose value is one of a known list: with no value typed, the session shows the list to choose from. */
export const CHOOSE_FROM_LIST = Object.freeze(['/resume', '/restore', '/agent', '/forget', '/forget-rule', '/forget-tool', '/forget-gate', '/revoke-grant']);
/** `yours`: the custom commands of this project and your own folder; they come after the first ones, a built-in name always wins. */
export const menuCommands = (yours = []) => {
  const builtin = REPL_COMMANDS.map(([c, about]) => ({ name: c.split(' ')[0], about: oneLine(about), arg: / \[/.test(c) || CHOOSE_FROM_LIST.includes(c.split(' ')[0]) ? 'optional' : / \S/.test(c) ? 'required' : 'none' }));
  const all = [...yours.filter((c) => !builtin.some((b) => b.name === '/' + c.name)).map((c) => ({ name: '/' + safe(c.name), about: safe(c.description ?? '').replace(/\s+/g, ' ') || 'your own command', arg: c.hint ? 'required' : 'none' })), ...builtin];
  const first = MENU_FIRST.map((n) => all.find((c) => c.name === n)).filter(Boolean);
  return [...first, ...all.filter((c) => !first.includes(c))];
};
/** The list printed for a bare "/" where there is no menu (a pipe or script): every command and what it does. */
export const commandListLines = () => REPL_COMMANDS.map(([c, about]) => '  ' + c.padEnd(22) + about);
// Moved to acp-shared.mjs; re-exported here unchanged.
export { CONTEXT_TURNS, promptWithContext };
/** @path mentions in a task (project-relative; the harness reads each through the gated file.read). */
export function mentionsOf(task) {
  const out = [];
  for (const m of String(task).matchAll(/(?:^|\s)@([A-Za-z0-9._\/~-][^\s]*)/g)) {
    const p = m[1].replace(/[.,;:!?)\]]+$/, '');
    if (p && !out.includes(p)) out.push(p);
  }
  return out.slice(0, 5);
}
/** A line ending in a backslash continues on the next line (the backslash is dropped). */
export const continues = (line) => /\\$/.test(line);
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
/** The working glyph: a star that grows and shrinks (black and white; the motion carries it, not colour). */
export const PULSE = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

/**
 * One frame of the working line: the pulsing glyph, then the text with a bright band (bold) moving left to right over
 * dimmed letters, then the seconds. `tick` counts frames (one every 100 ms). Without colour the words are plain.
 */
export function liveFrame(tick, doing, secs, s) {
  const glyph = PULSE[Math.floor(tick / 2) % PULSE.length];
  const chars = [...(doing + '…')];
  const band = 4;
  const at = (tick % (chars.length + band * 2)) - band;
  const text = chars.map((ch, i) => (i >= at && i < at + band ? s.bold(ch) : s.dim(ch))).join('');
  return '  ' + s.bold(glyph) + ' ' + text + s.dim('  ' + (typeof secs === 'number' ? fmtSecs(secs * 1000) : secs));
}

/** P4 /tree: one row per session, branches under their parent; the open one is marked with a dot. */
export function treeRows(nodes, current, s, depth = 0) {
  const rows = [];
  for (const x of nodes) {
    const mark = x.id === current ? '● ' : '  ';
    const what = depth ? 'branched at task ' + x.forkAt + ' · ' + x.own + ' own ' + (x.own === 1 ? 'task' : 'tasks') : x.turns + ' ' + (x.turns === 1 ? 'task' : 'tasks') + (x.orphan ? ' · its parent session is gone' : '');
    rows.push('  ' + '   '.repeat(depth) + (depth ? '└ ' : '') + mark + s.bold(x.id.slice(0, 8)) + '  ' + s.dim(what) + (x.first ? '  ' + safe(x.first).slice(0, 50) : ''));
    rows.push(...treeRows(x.children ?? [], current, s, depth + 1));
  }
  return rows;
}

/** `/autonomous [turns N] [tokens N] [minutes N]` (any order, each at most once) -> limits, or {error}. */
export function parseAutonomous(text, saved = {}) {
  const words = String(text).trim().split(/\s+/).slice(1);
  const out = { ...AUTONOMOUS_DEFAULTS, ...saved };
  const seen = new Set();
  const key = { turns: 'maxTurns', tokens: 'maxTokens', minutes: 'maxWallClockMs' };
  if (words.length % 2) return { error: '/autonomous takes pairs: turns N, tokens N, minutes N' };
  for (let i = 0; i < words.length; i += 2) {
    const k = key[words[i]];
    const n = /^\d[\d_,]*$/.test(words[i + 1]) ? Number(words[i + 1].replace(/[_,]/g, '')) : NaN;
    if (!k || seen.has(k)) return { error: '/autonomous takes turns N, tokens N, minutes N (each once)' };
    seen.add(k);
    const v = k === 'maxWallClockMs' ? n * 60_000 : n;
    const [lo, hi] = AUTONOMOUS_LIMITS[k];
    if (!Number.isInteger(v) || v < lo || v > hi) {
      return { error: words[i] + ' must be from ' + (k === 'maxWallClockMs' ? lo / 60_000 + ' to ' + hi / 60_000 : lo.toLocaleString('en-US') + ' to ' + hi.toLocaleString('en-US')) };
    }
    out[k] = v;
  }
  return { maxTurns: out.maxTurns, maxTokens: out.maxTokens, maxWallClockMs: out.maxWallClockMs };
}

/** "5 turns, 1,000,000 tokens, 30 min". */
export const limitsText = (l) => `${l.maxTurns} ${l.maxTurns === 1 ? 'turn' : 'turns'}, ${l.maxTokens.toLocaleString('en-US')} tokens, ${Math.round(l.maxWallClockMs / 60_000)} min`;

/** The proof line of one gate: what ran, the rule that allowed it, and whether its read-back confirmed the exit code. */
export function checkLine(c, s) {
  const mark = c.pass ? '✓' : s.bold('✗');
  const what = c.state === 'DENIED' ? 'refused' + (c.reason ? ': ' + safe(c.reason).slice(0, 80) : '')
    : c.exitCode === null ? 'exit not confirmed' : 'exit ' + c.exitCode;
  const proof = c.state === 'DENIED' ? (c.ruleId ? 'refused by ' + safe(c.ruleId) + '@' + safe(c.ruleVersion) : 'refused')
    : 'allowed by ' + safe(c.ruleId ?? '?') + '@' + safe(c.ruleVersion ?? '?') + ' · read back ' + (c.exitCode === null ? 'not confirmed' : 'confirmed');
  return '  ' + mark + ' ' + s.bold('gate'.padEnd(11)) + ' ' + safe(c.command).slice(0, 80) + '  ' + what + (c.firstLine && !c.pass ? s.dim('  ' + safe(c.firstLine).slice(0, 80)) : '') + '\n' + s.dim('      ' + proof);
}

/** A path under the home folder, written with ~ (shorter, and the user name is not on screen). */
export const tildePath = (p, home = homedir()) => (p && home && (p === home || p.startsWith(home + '/')) ? '~' + p.slice(home.length) : p);

/** The footer of a finished turn: the whole time, then where it went (the stages the harness named, each stage once). */
export function timingLine(timing) {
  const by = new Map();
  for (const st of timing.stages) if (['door', 'open', 'model'].includes(st.name)) by.set(st.name, (by.get(st.name) ?? 0) + st.ms);
  return ['done ' + fmtSecs(timing.totalMs), ...['door', 'open', 'model'].filter((n) => by.has(n)).map((n) => n + ' ' + stepSecs(by.get(n)))].join(' · ');
}

/** What a session opens with. `out`: {isTTY, columns, env} of where it is shown (logo.mjs). */
export function banner(info, mode, out = {}) {
  const s = styler(mode.color);
  const session = info.session ? safe(info.session).slice(0, 8) : null;
  // On a terminal three short rows (look.mjs); elsewhere the four rows a script may read.
  const side = out.isTTY ? [
    s.bold('Scarloop') + ' ' + s.dim(safe(info.version ?? '')),
    s.dim(safe(info.model ?? 'Sarvam') + (info.local ? ', on this computer' : ', workspace ' + safe(info.workspace ?? 'unknown').slice(0, 8)) + (session ? ' · session ' + session : '')),
    s.dim(info.project ? safe(tildePath(info.project)) : 'no project folder: notes and the web only'),
  ] : [
    s.bold('Scarloop') + ' ' + s.dim(safe(info.version ?? '')),
    s.dim(safe(info.model ?? 'Sarvam')),
    s.dim((info.local ? 'on this computer, no server' : 'workspace ' + safe(info.workspace ?? 'unknown').slice(0, 8)) + (session ? '  ·  session ' + session : '')),
    s.dim(info.project ? safe(tildePath(info.project)) : 'no project folder: notes and the web only'),
  ];
  const logo = logoRows(out).map((r) => '  ' + s.bold(r));
  return ['', ...logo, ...(logo.length ? [''] : []), ...side.map((l) => '  ' + l), ''].join('\n');
}

/** Folders the @ menu never walks into, and files it never lists (the coding tools' protected list). */
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '.next', '.venv', '__pycache__', '.scarloop']);
const SECRET_NAME = /(^|\/)(\.env[^/]*$|[^/]*\.(pem|key|p12|pfx)$|id_(rsa|ed25519|ecdsa)[^/]*$)/i;

/** The project's files as relative paths (at most `max`), walked fresh; folders above are skipped, secrets left out. */
export function projectFiles(root, max = 3000) {
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= max) return;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), r); }
      else if (e.isFile() && !SECRET_NAME.test(r)) out.push(r);
    }
  };
  if (root) walk(root, '');
  return out;
}

/** The files matching what follows @: a name that starts with it first, then any path that contains it; shorter first. */
export function matchFiles(all, query) {
  const q = query.toLowerCase();
  const base = (p) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  return all.filter((p) => p.toLowerCase().includes(q))
    .sort((a, b) => (Number(!base(a).startsWith(q)) - Number(!base(b).startsWith(q))) || a.length - b.length || a.localeCompare(b));
}

// 2026-12-19: diffSummary, diffRows and planRows moved to live-view.mjs (the run's view); re-exported here unchanged.
export { diffRows, diffSummary, planRows };

/** A styled line as parts: an escape code (no columns), or one character with its columns. A picture sign's variant mark is
 * counted as a column, since many terminals draw the sign wide with it: a row may end early, but never runs over. */
const partsOf = (t) => [...t.matchAll(/\u001b\[[0-9;]*m|[^]/gu)].map(([p]) => ({ p, w: p.length > 1 && p[0] === '\u001b' ? 0 : p === '\ufe0f' ? 1 : charWidth(p) }));
/** Visible width of a styled string, in columns (escape codes take none, a wide letter two). */
const visible = (t) => partsOf(t).reduce((n, x) => n + x.w, 0);
/**
 * A styled line split on spaces into rows no wider than `width` columns; a word longer than a row is cut. Leading spaces
 * stay, up to half a row (a deeper indent would leave the words no room), and a tab counts as the spaces it takes.
 */
export function wrapWords(line, width) {
  if (!Number.isFinite(width)) return [line];
  if (line.includes('\t')) line = line.replace(/\t/g, '    ');
  if (visible(line) <= width) return [line];
  const spaces = /^ */.exec(line)[0].length;
  const lead = ' '.repeat(Math.min(spaces, Math.floor(width / 2)));
  const room = Math.max(2, width - lead.length);
  const rows = [];
  let row = lead;
  for (const word of line.slice(spaces).split(' ')) {
    const w = visible(word);
    const sep = row.trim() ? ' ' : '';
    if (visible(row) + sep.length + w <= width) { row += sep + word; continue; }
    if (row.trim()) rows.push(row);
    if (w <= room) { row = lead + word; continue; }
    // A word wider than the row: cut it between characters, never inside an escape code.
    row = lead;
    let used = 0;
    for (const x of partsOf(word)) {
      if (used > 0 && used + x.w > room) { rows.push(row); row = lead; used = 0; }
      row += x.p;
      used += x.w;
    }
  }
  if (row.trim()) rows.push(row);
  return rows.length ? rows : [''];
}

/** The status line under the input box. */
/** The run modes Shift+Tab cycles through, with the words the status line shows. */
export const RUN_MODE_ORDER = ['auto', 'ask', 'read'];
export const RUN_MODE_LABEL = { auto: '⏵⏵ full auto', ask: '? ask before changes', read: '⏸ read only' };

export function statusLine({ busy = false, context = null, queued = false, runMode = 'auto', asking = false, goal = null, agent = null } = {}) {
  // A step that cannot be undone is allowed once at most; nothing remembers it.
  if (asking === 'once') return ['y or enter to allow it this once', 'n or esc to refuse', 'it cannot be undone, so it is asked every time'].join(' · ');
  if (asking === 'acp') return ['y or enter to allow', 'n or esc to refuse', 'the outside agent\'s questions are never remembered'].join(' · ');
  if (asking) return ['y or enter to allow', 'n or esc to refuse', 'a to always allow it here', 'a rule still decides after you'].join(' · ');
  // An open goal is named on the status line (its first words), so it is never silently in every prompt.
  const g = goal ? ['goal: ' + [...safe(goal)].slice(0, 24).join('') + ([...goal].length > 24 ? '…' : '')] : [];
  // An outside agent doing the tasks is named beside the run mode (absent: Scarloop's own agent).
  const a = typeof agent === 'string' && agent ? ['agent: ' + safe(agent)] : [];
  if (busy) return ['esc to stop', queued ? 'your next message is queued' : 'type your next message', RUN_MODE_LABEL[runMode], ...a, ...g].join(' · ');
  // Narrow windows drop parts from the end, so the context share comes before the shortcuts hint.
  return [RUN_MODE_LABEL[runMode] + ' (shift+tab)', ...a, 'a rule decides every step', ...g, ...(context ? [context] : []), '? for shortcuts'].join(' · ');
}

/**
 * /agent: the outside agent's mode for a Scarloop run mode. Plan mode (read) is Scarloop's own, so it has none (null):
 * such a task is not sent to the outside agent at all.
 */
export const agentModeOf = (runMode) => (runMode === 'ask' ? 'ask' : runMode === 'auto' ? 'auto' : null);
/** Why the router took a small or a strong model for a task (agent-size.mjs row), or for the next try after one that did not work, in plain words. */
export function pickWhy({ size, row = null, facts = null, last = null }) {
  if (last) {
    const before = agentLabelOf(last.agent) + ' · ' + last.asked;
    return last.outcome === 'limited' || last.outcome === 'limited_task' ? before + ' is at its limit' : last.outcome === 'not_finished' || last.outcome === 'check_failed' ? before + ' did not finish it, so a stronger model tries' : before + ' could not take it';
  }
  const words = { 's.r1': 'a risky task' + (facts?.risk_cues?.length ? ' (' + facts.risk_cues.map((c) => c.word).join(', ') + ')' : ''), 's.r2': 'it touches a sensitive file', 's.r3': 'a big task', 's.r4': 'a few files to change',
    's.r5': 'many unsaved changes in this folder', 's.r6': 'a small change in one file', 's.r8': 'an ordinary task' }[row] ?? 'a ' + size + ' task';
  return words + ', so ' + { small: 'the quick model', medium: 'the everyday model', large: 'the strongest model' }[size];
}
/** The name a person reads for who does the tasks: "Scarloop", an outside agent's label, else the name itself. */
export const agentLabelOf = (name) => (name === 'scarloop' ? 'Scarloop' : name === 'auto' ? 'the router' : Object.hasOwn(ACP_AGENTS, name) ? ACP_AGENTS[name].label : String(name));

export function shortcutsText(mode, width = null) {
  const s = styler(mode.color);
  const rows = [['enter', 'send'], ['shift+enter / option+enter', 'new line'], ['shift+tab', 'mode: full auto → ask before changes → read only'], ['↑ ↓', 'move between lines, or earlier messages'],
    ['tab', 'finish a /command'], ['@path', 'attach a project file'], ['esc', 'clear the text, or stop a running task'], ['ctrl+o', 'show all of the last detail that was cut short'],
    ['ctrl+c twice', 'leave (ctrl+d on an empty line too)'], ['/help', 'every command']];
  if (width) return ['', ...keyRows(rows, { s, width })].join('\n'); // on a terminal: wrapped to its width
  return ['', ...rows.map(([k, w]) => '  ' + s.bold(k.padEnd(28)) + s.dim(w)), ''].join('\n');
}

export function helpText(mode, yours = [], project = [], width = null) {
  const s = styler(mode.color);
  return ['', s.bold('commands'), ...(width ? keyRows(REPL_COMMANDS, { s, width, bold: false }) : REPL_COMMANDS.map(([c, w]) => '  ' + c.padEnd(12) + s.dim(w))),
    ...(yours.length ? ['', s.bold('your commands'), ...yours] : []), ...(project.length ? ['', s.bold('project commands'), ...project] : []), '', ...['anything else is a task, e.g.  write a note named todo with 3 things to buy',
      '@path attaches a project file  ·  end a line with \\ (or Shift/Option+Enter) for more lines  ·  Esc or Ctrl-C stops a running task']
      .flatMap((l) => (width ? wrapDisplay(l, width - 3) : [l])).map((l) => s.dim('  ' + l)), ''].join('\n');
}

/**
 * Run the session. `runTask(prompt)` returns the harness response ({status, body}); `audit()` returns {stdout, stderr}.
 * Resolves when the person leaves.
 */
export async function startRepl({ input, output: terminal, mode, info, runTask, audit, session = null, settings = null, refine = null, practice = null, lessons = null, rules = null, tools = null, skills = null, improve = null, cancel = null, models = null, effortLevels = null, login = null, connect = null, modelSettings = null, mcp = null, answer = null, agents = null, router = null, team = null, subagents = null, schedules = null, helpers = null, reattach = null, checkpoints = null, grants = null, steps = null, procedure = null, notesDir = null, memoryRuntime = null, accountsHome = null, scarloopHome = null, signup = null, acpRun = null, acpAgents = null, commands = null, findCommand = onPath, sandboxNotice = null, setInterval: si = setInterval, clearInterval: ci = clearInterval, now = () => new Date(), clock = () => performance.now(), env = process.env }) {
  const s = styler(mode.color);
  // A terminal that cannot show the line's characters gets plain ones of the same width (look.mjs).
  const output = terminal.isTTY ? drawable(terminal, env) : terminal;
  const cols = () => Math.max(20, Number(output.columns) || 80);
  // What a yes covers is never swapped for a look-alike there: such a character is spelled out (look.mjs spelled).
  const exact = output === terminal ? (t) => t : spelled;
  // While a task runs on a terminal, everything it prints hangs on the line (look.mjs hang); put() is for rows look.mjs
  // made itself, which carry their own marks. Nothing the model, a tool or an outside agent wrote goes through put() raw.
  let hung = false;
  // While the box is on screen (a task is running), output goes above it; otherwise straight to the terminal.
  const show = (t) => {
    if (asking?.printed) asking.moved = true; // the question is no longer right above its answers
    if (box?.shown) box.print(t); else output.write(t);
  };
  const look = () => ({ s, width: cols(), wrap: wrapWords });
  const write = (t) => show(hung ? hang(t.endsWith('\n') ? t.slice(0, -1) : t, look()) + (t.endsWith('\n') ? '\n' : '') : t);
  // A row of Scarloop's own words that is wider than the window ends at a word and keeps its indent; the terminal alone
  // would break it in the middle of a word. A row that fits, or that holds more than colours, is left as it is.
  const fitted = (t) => t.split('\n').map((l) => {
    const m = /^((?:\u001b\[[0-9;]*m)*)( *)([\s\S]*)$/.exec(l);
    return visible(l) < cols() || /\u001b(?!\[[0-9;]*m)|[\r\t]/.test(l) ? l : m[1] + wrapWords(m[2] + m[3], cols() - 1).join('\n');
  }).join('\n');
  const tell = (t) => write(box ? fitted(t) : t);
  const put = (rows) => { if (rows.length) show(rows.join('\n') + '\n'); };
  // The terminal's title says the state of the session: working, needs you, done. Set when the state CHANGES (never
  // every tick), only on a terminal and not under SCARLOOP_PLAIN; the text is fixed words, no colour.
  let titleNow = null;
  const setTitle = (state) => {
    if (!output.isTTY || env.SCARLOOP_PLAIN === '1' || titleNow === state || !TITLE[state]) return;
    titleNow = state;
    output.write('\u001b]0;' + TITLE[state] + '\u0007');
  };
  // The bell (setting `bell`: off | asks | asks-and-done), a terminal only.
  const bellSetting = () => { try { return settings?.load?.().bell ?? 'off'; } catch { return 'off'; } };
  // The "rules:" line under each reply (setting `rulesLine`: on | off), read on every reply; on unless turned off.
  const rulesLineSetting = () => { try { return settings?.load?.().rulesLine ?? 'on'; } catch { return 'on'; } };
  const ring = (why) => {
    if (!output.isTTY || env.SCARLOOP_PLAIN === '1') return;
    const b = bellSetting();
    if ((why === 'ask' && (b === 'asks' || b === 'asks-and-done')) || (why === 'done' && b === 'asks-and-done')) output.write('\u0007');
  };
  let queued = null; // a message sent while a task ran: it goes when the task ends
  let runMode = 'auto'; // Shift+Tab: 'auto' | 'ask' | 'read'
  let asking = null; // { id, token } while a step waits for the person's yes or no
  // `always` allows the step AND remembers this exact command line for this project (it is not asked again). A step
  // that cannot be undone is never remembered: `a` is a yes to this one call.
  // What you said, kept on the line under the question; with the question again when something was printed between them.
  const ruling = (q, said, note = null) => {
    const words = note ?? (said === 'no' ? null : q.remembered ? 'and always in this project (/grants lists it)' : q.irreversible ? 'this once: it cannot be undone, so it is never remembered' : null);
    put(noteRows(YOU, 'you said ' + said + (words ? ', ' + words : '') + (q.moved ? '  to: ' + (q.title ?? '') : ''), look()));
  };
  const reply = (choice) => {
    const q = asking;
    asking = null;
    if (!q) return;
    // An outside agent's question (askYesNo below). Its answer goes back through acpRunOnce, which posts it to the
    // harness itself, so `answer` is not called here; "always" is a yes to this one question, nothing is remembered.
    if (typeof q.resolve === 'function') {
      const yes = choice === true || choice === 'always';
      setTitle('working');
      if (box) ruling(q, yes ? 'yes' : 'no', choice === 'always' ? 'this once: an outside agent\'s questions are never remembered' : null);
      else write('    ' + (yes ? '✓ allowed' + (choice === 'always' ? ' (this once: an outside agent\'s questions are never remembered)' : '') : s.bold('✗') + ' refused by you') + '\n');
      q.resolve(yes);
      refreshLive();
      box?.show();
      return;
    }
    const allow = q.irreversible && choice === 'always' ? true : choice;
    q.remembered = allow === 'always';
    setTitle('working');
    if (box) ruling(q, allow === false ? 'no' : 'yes');
    else write('    ' + (allow === 'always' ? '✓ allowed, and remembered for this project (/grants lists it)'
      : allow ? (q.irreversible ? '✓ allowed once (it cannot be undone, so it is never remembered)' : '✓ allowed') : s.bold('✗') + ' refused by you') + '\n');
    Promise.resolve(answer?.({ cancelToken: q.token, id: q.id, allow: Boolean(allow), ...(allow === 'always' ? { remember: true } : {}) })).catch(() => {});
    refreshLive();
    box?.show();
  };
  /** A second question takes the place of one still waiting: that one can no longer be answered here, and that is said. */
  const unanswered = () => {
    const q = asking;
    if (!q?.printed) return;
    asking = null;
    put(noteRows(LOST, 'not answered: another question came first  (' + (q.title ?? '') + ')', look()));
    q.resolve?.(false);
  };
  let fileCache = null;
  // P2 /goal: the session's objective, gates and autonomous limits (saved beside the session, so resume keeps them).
  let goal = null;
  try { goal = session?.goal?.() ?? null; } catch { goal = null; }
  const openObjective = () => (goal?.state === 'active' && typeof goal.objective === 'string' && goal.objective ? goal.objective : null);
  const keepGoal = (g) => {
    goal = g;
    try { session?.setGoal?.(g); return true; } catch { write(s.dim('  (the goal could not be saved to the session; it holds until you leave)') + '\n'); return false; }
  };
  // Tasks 1..compactedThrough travel compacted (saved in the session's meta, so resume and branches keep it).
  let compactedThrough = 0;
  try { compactedThrough = session?.meta?.()?.compactedThrough ?? 0; } catch { compactedThrough = 0; }
  const compactAt = () => { try { return settings?.load?.().compactAt ?? DEFAULT_COMPACT_AT; } catch { return DEFAULT_COMPACT_AT; } };
  /** Compacts when due (auto) or now (by hand); saves it in the session's meta and shows its proof line. */
  const compact = (auto) => {
    const c = planCompaction({ turns, through: compactedThrough, window: CONTEXT_TURNS, at: compactAt(), auto });
    if (!c) return null;
    compactedThrough = c.through;
    let saved = false;
    try {
      const m = session?.meta?.();
      saved = Boolean(m && session.setMeta({ ...m, compactedThrough: c.through, compactions: [...m.compactions, { at: new Date().toISOString(), through: c.through, auto: c.auto, before: c.before, after: c.after }] }));
    } catch { saved = false; }
    write((auto ? s.dim('  ' + compactionLine(c, saved)) : '  ' + compactionLine(c, saved)) + '\n');
    return c;
  };
  /** The record block that goes with the next task, after compacting it if it reached the threshold. */
  const recordNow = () => { compact(true); return recordBlock(turns, compactedThrough, CONTEXT_TURNS); };
  // ---- /agent: who does the plain tasks of this session. 'scarloop' (the default: Scarloop's own agent) or an outside
  // agent's name (ACP_AGENTS), or 'auto': the router picks one, and its model, per task (without a router it reads as
  // 'scarloop'). Kept in the session's meta, so resume keeps it.
  const agentFrom = (sess) => {
    let a = null;
    try { a = sess?.meta?.()?.agent ?? null; } catch { a = null; }
    return typeof a === 'string' && (a === 'scarloop' || (a === 'auto' && router) || Object.hasOwn(ACP_AGENTS, a)) ? a : 'scarloop';
  };
  let agentChoice = agentFrom(session);
  // A session with no turns and no saved choice starts with settings.defaultAgent when that agent is 'ready' on this
  // terminal's PATH. It is held in memory only and written to the meta at the first task (agentPending), so a session
  // opened and left unused writes nothing; else 'scarloop', not saved. A resumed session with turns keeps 'scarloop'.
  let agentPending = false;
  const metaAgentOf = (sess) => { try { return sess?.meta?.()?.agent ?? null; } catch { return null; } };
  const applyDefaultAgent = (sess) => {
    agentPending = false;
    if ((Array.isArray(sess?.turns) ? sess.turns.length : 0) !== 0 || metaAgentOf(sess) !== null) return;
    let d = null;
    try { d = settings?.load?.().defaultAgent ?? null; } catch { d = null; }
    // Object.hasOwn again here: the settings file is never the only gate (D5.8).
    let ready = false;
    try { ready = typeof d === 'string' && Object.hasOwn(ACP_AGENTS, d) && agentReadiness(d, env, findCommand) === 'ready'; } catch { ready = false; }
    if (!ready) return;
    agentChoice = d;
    agentPending = true;
  };
  applyDefaultAgent(session);
  const badgeOf = (name) => agentBadge(name, { env, isTTY: Boolean(output.isTTY) });
  /** Switches and saves; a choice that could not be saved still holds until the person leaves. */
  const chooseAgent = (a) => {
    agentChoice = a;
    agentPending = false;
    if (!session) return;
    let saved = false;
    try { const m = session.meta?.(); saved = Boolean(m && session.setMeta?.({ ...m, agent: a })); } catch { saved = false; }
    if (!saved) write(s.dim('  (the choice could not be saved to the session; it holds until you leave)') + '\n');
  };
  // ----: custom slash commands (src/commands.mjs). The switch: SCARLOOP_COMMANDS on|off, else settings.commands. ----
  const commandsOn = () => {
    const e = env?.SCARLOOP_COMMANDS;
    if (e === 'on' || e === 'off') return e === 'on';
    try { return settings?.load?.().commands !== 'off'; } catch { return true; }
  };
  // Helper agent files. The switch: SCARLOOP_AGENT_FILES on|off, else settings.agentFiles.
  const agentFilesOn = () => {
    const e = env?.SCARLOOP_AGENT_FILES;
    if (e === 'on' || e === 'off') return e === 'on';
    try { return settings?.load?.().agentFiles !== 'off'; } catch { return true; }
  };
  const listed = () => {
    try { return commands.list(); } catch (error) {
      return { commands: [], problems: ['the commands could not be listed: ' + String(error?.message ?? error).slice(0, 160)] };
    }
  };
  let commandPending = null; // { c, args, task, mode, answerable } while 'run this project command? (y/N)' waits for the next line
  let pasteOpen = false; // a bracketed paste is in progress (onKey)
  let pipeNoteShown = false; // m6: the pipe rule line is printed once per session
  let dropPaste = false; // Esc or Ctrl-C closed the question inside a paste: its rest is dropped until the paste ends
  /**
   * One send on Scarloop's own agent, shared by a plain task and a custom command (same mode, model, effort and record).
   * Only called from handle, so everything it reads is defined by then.
   */
  const sendTask = async (task, prompt, extra = {}) => {
    const attach = info.project ? mentionsOf(prompt) : [];
    // The session's earlier run ids; the harness shows the AI only what its OWN record of them says.
    const priorRunIds = turns.map((t) => t.runId).filter((id) => typeof id === 'string').slice(-10);
    // `task` is what you typed (the session's saved line); the prompt carries your earlier messages too.
    const record = recordNow();
    await runLive(task, (onEvent) => runTask(promptWithContext(history, prompt, openObjective(), record), onEvent, { task, personTask: task, ...extra, ...(output.isTTY ? { session: 'repl' } : {}), ...(attach.length ? { attach } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(priorRunIds.length ? { priorRunIds } : {}), ...(runMode !== 'auto' ? { mode: runMode } : {}) }));
  };
  /** Runs a confirmed command: only its name, arguments and sha-256 travel; the harness reads the file again itself. */
  const sendCommand = async (c, args, task) => {
    const dot = ' ' + String.fromCharCode(0xb7) + ' ';
    write(s.dim('  command /' + safe(c.name) + ' from ' + safe(c.path)
      + (c.ignored.length ? dot + 'ignored: ' + safe(c.ignored.join(', ')) : '')
      + (c.shellBlocks ? dot + 'its shell blocks are not run' : '')) + '\n');
    await sendTask(task, task, { command: { name: c.name, args, sha256: c.sha256 } });
  };
  const runCommand = async (c, args, task) => {
    if (agentChoice !== 'scarloop') { write(s.dim("  custom commands run on Scarloop's own agent in this slice: /agent scarloop") + '\n'); return; }
    if (!info.project) { write(s.dim('  custom commands run in a project folder: start scarloop in one') + '\n'); return; }
    if (args.length > MAX_COMMAND_ARGS) { write('  ' + s.bold('✗') + ' refused: the arguments are over 2,000 characters (' + args.length.toLocaleString('en-US') + ')' + '\n'); return; }
    if (c.scope !== 'home' && commands.seen.get(seenKey(commands.root, c.name)) !== c.sha256) {
      write('  ' + s.bold('?') + ' /' + safe(c.name) + ' is a project command: ' + safe(c.path)
        + (c.ignored.length ? s.dim('  (ignored: ' + safe(c.ignored.join(', ')) + ')') : '') + '\n'
        + '    run this project command? (y/N)' + '\n'
        // The saved yes is to the file's bytes, not to a mode; the mode is only for this run.
        + s.dim('    it runs in ' + RUN_MODE_LABEL[runMode] + ' now; your yes is kept for this file until it changes') + '\n');
      // m6: on a pipe (no box) the pipe rule is said once per session, at the first question.
      if (!box && !pipeNoteShown) {
        pipeNoteShown = true;
        write(s.dim('  on a pipe, a y in a later chunk answers; a y in the same chunk as the command is dropped') + '\n');
      }
      // Answerable turns true only on a later turn of the event loop (the line runner's .finally).
      commandPending = { c, args, task, mode: runMode, answerable: false };
      return;
    }
    await sendCommand(c, args, task);
  };
  // While an outside agent runs, Esc / Ctrl-C go to acpRunOnce's own cancel (it posts the cancel with its token), never
  // to process SIGINT: acpRunOnce registers its handler here through onInterrupt.
  let interruptHook = null;
  const onInterrupt = (fn) => { interruptHook = fn; return () => { if (interruptHook === fn) interruptHook = null; }; };
  // An outside agent's "may I?": one question on screen at a time (acpRunOnce may ask again before the first is answered).
  let askChain = Promise.resolve();
  const askOnce = (question, plainly = null) => new Promise((resolve) => {
    setTitle('asks');
    ring('ask');
    // The question is built by acpRunOnce from the agent's mark (or picture) and plain() text, so it is written as is.
    if (!box) { write('  ' + s.bold('?') + ' ' + question + '\n    ' + s.bold('✗') + ' refused: nobody can answer here (not a terminal)\n'); resolve(false); return; }
    const words = exact(String(plainly?.words ?? question).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ''));
    unanswered();
    asking = { id: 'acp', token: null, irreversible: false, resolve, title: plainly ? exact(plainly.title) + '?' : words.split('\n')[0] };
    // The harness cuts an outside agent's words at 300 characters (harness.mjs); a question that long says so.
    if (plainly ? plainly.cut : [...words].length >= 300) put(noteRows('!', LONG_ASK, look()));
    put(questionRows(words, look()));
    asking.printed = true;
    refreshLive();
    box.show();
  });
  const askYesNo = (question, plainly = null) => { const p = askChain.then(() => askOnce(question, plainly?.words ? plainly : null)); askChain = p.catch(() => {}); return p; };
  // ----: which agents are on this computer, and which of them the person said yes to ----
  const offersSeen = () => {
    let v = null;
    try { v = settings?.load?.().agentOffersSeen ?? null; } catch { v = null; }
    return Array.isArray(v) ? v.filter((n) => typeof n === 'string' && Object.hasOwn(ACP_AGENTS, n)) : [];
  };
  /** settings.save with its read-back said when it fails (D5-8); null settings save nothing and say nothing. */
  const saveAgentSettings = (patch) => {
    if (!settings) return false;
    let ok = false;
    try { ok = settings.save(patch) === true; } catch { ok = false; }
    if (!ok) write(s.dim('  (could not be saved; it holds until you leave)') + '\n');
    return ok;
  };
  /**
   * Connected: the person said yes to this agent, here or earlier. Said once and kept (settings.agentsConnected); an agent
   * they had already chosen before that list existed (as the model, or for whole tasks) counts too. Nothing is asked of an
   * agent, and nothing is sent to it, before this is true.
   */
  const connectedHere = new Set();
  const isConnected = (name) => {
    if (connectedHere.has(name) || agentChoice === name) return true;
    let st;
    try { st = settings?.load?.() ?? {}; } catch { return false; }
    if ((Array.isArray(st.agentsConnected) && st.agentsConnected.includes(name)) || st.defaultAgent === name || st.defaultModel === 'acp:' + name) return true;
    // Opened with it by name (scarloop --model acp:claude), or a model of its own was chosen before.
    return name === 'claude' && (Boolean(st.acpModel) || /\bacp:claude\b/.test(info.model ?? ''));
  };
  /** The agents that may be used now: here, and the person said yes. */
  const usable = () => OFFER_ORDER.filter((n) => isConnected(n) && agentReadiness(n, env, findCommand) === 'ready');
  const markConnected = (name) => {
    connectedHere.add(name);
    let said = null;
    try { said = settings?.load?.().agentsConnected ?? []; } catch { said = null; }
    if (said && settings && !said.includes(name)) saveAgentSettings({ agentsConnected: [...said, name] });
  };
  /** What connecting it means, in a few words: only Claude can be the model of Scarloop's own tasks today. */
  const agentUse = (name) => (name === 'claude' ? 'does Scarloop\'s own tasks, with your own Claude sign-in' : 'takes whole tasks only; it cannot be Scarloop\'s model yet');
  /** The yes before the first use. True when connected, or when the person chose to connect now. */
  const mayUse = async (name, { mark = true } = {}) => {
    if (isConnected(name)) return true;
    const label = agentLabelOf(name);
    const chosen = await box.pick('connect ' + safe(label) + ' to Scarloop? It is not connected yet.', [
      { label: 'yes, connect it', id: true, detail: safe(agentUse(name)) },
      { label: 'not now', id: false, detail: 'nothing changes' },
    ]);
    if (chosen?.id !== true) { write(s.dim('  ' + safe(label) + ' is not connected: nothing was sent to it') + '\n'); return false; }
    if (mark) markConnected(name);
    return true;
  };
  /**
   * Once, right after box.start(): every guard first (so a pipe never runs detection), then the agents found here that were
   * not asked about before, in one list. Choosing one is the yes; "not now" is kept; Esc or typing a task closes it unsaved.
   */
  const maybeOffer = async () => {
    if (!box || !settings || reattach || busy || asking || box.text !== '' || metaAgentOf(session) !== null) return;
    let st;
    try { st = settings.load() ?? {}; } catch { return; }
    // D5.5: offered only while the default is Scarloop's own; an outside default is not second-guessed.
    if (typeof st.defaultAgent === 'string' && st.defaultAgent !== 'scarloop') return;
    const seen = offersSeen();
    const found = OFFER_ORDER.filter((n) => !seen.includes(n) && !isConnected(n)).map((name) => ({ name, state: agentReadiness(name, env, findCommand) })).filter((x) => x.state !== 'absent');
    if (!found.length) return;
    const ready = found.filter((x) => x.state === 'ready');
    if (!ready.length) {
      // An information line only: no question, nothing saved; shown again on a later start until the adapter is there.
      for (const { name } of found) {
        const pkg = Object.hasOwn(ADAPTER_PACKAGE, name) ? ADAPTER_PACKAGE[name] : null;
        if (pkg) write('  ' + badgeOf(name) + ' ' + safe(agentLabelOf(name)) + ' is installed. To run it in Scarloop, install its ACP adapter once:\n    npm install -g ' + pkg + '\n');
      }
      return;
    }
    const names = found.map((x) => safe(agentLabelOf(x.name))).join(', ');
    const chosen = await box.pick('found on this computer: ' + names + '. Connect one to Scarloop?', [
      ...found.map((x) => ({ id: x.name, label: agentLabelOf(x.name), detail: x.state === 'ready' ? safe(agentUse(x.name)) : 'its connector is missing: choose it to see how to add it' })),
      { id: null, label: 'not now', detail: 'nothing is connected; /acp any time' },
    ], 0, { yields: true });
    if (!chosen) return;
    if (found.some((x) => x.name === chosen.id && x.state !== 'ready')) { box.submit('/acp ' + chosen.id); return; }
    saveAgentSettings({ agentOffersSeen: [...new Set([...seen, ...ready.map((x) => x.name)])] });
    if (chosen.id === null) { write(s.dim('  nothing was connected: /acp shows them any time') + '\n'); return; }
    // The choice runs as the command it is, so the person sees which one it was.
    box.submit(chosen.id === 'claude' ? '/acp claude' : '/agent ' + chosen.id);
  };
  // A terminal gets the input box (input-box.mjs); a pipe or script gets readline, one line at a time.
  const useBox = Boolean(output.isTTY);
  let contextNote = null;
  let onLine = () => {};
  let leave = () => {};
  let menuCache = null;
  const box = useBox ? createInputBox({
    input, output, styler: s, held: () => asking !== null, status: () => [
      // One row (look.mjs). The model and the folder are on the start screen and in /status; a task's time and tokens in its last row.
      footLine({ busy, context: contextNote, queued: queued !== null, runMode, asking: asking === null ? false : asking.resolve ? 'acp' : asking.irreversible ? 'once' : true, goal: openObjective(), agent: agentChoice === 'scarloop' ? null : agentLabelOf(agentChoice) + (agentChoice === 'claude' ? ' · ' + (agentModelNow() ?? 'its own model') + ', /acp changes it' : '') }),
    ],
    // The / menu: every command with what it does; [x] is an optional value, N a required one.
    // The custom commands are in it too, read again at most every 5 s.
    commands: () => {
      if (!menuCache || Date.now() - menuCache.at > 5000) menuCache = { at: Date.now(), list: menuCommands(commands && commandsOn() ? listed().commands : []) };
      return menuCache.list;
    },
    // The @ menu: the project's files, read again at most every 5 s.
    files: info.project ? (query) => {
      if (!fileCache || Date.now() - fileCache.at > 5000) fileCache = { at: Date.now(), list: projectFiles(info.project) };
      return matchFiles(fileCache.list, query);
    } : null,
    onSubmit: (message) => {
      // Typed while a task runs: kept, and sent when the task ends (like Claude Code). One at a time.
      if (busy) { if (message.trim()) queued = message; refreshLive(); box.show(); return; }
      if (message.trim()) echo(message);
      onLine(message);
    },
    onKey: (key, str) => {
      // A paste is tracked here so Esc or Ctrl-C on the project-command question can drop its rest. paste-end is
      // always passed on, so the box leaves its paste state.
      if (key.name === 'paste-start') pasteOpen = true;
      if (key.name === 'paste-end') { pasteOpen = false; if (dropPaste) { dropPaste = false; return false; } }
      if (dropPaste) return true;
      // While a task runs the box takes text (the next message); Esc and Ctrl-C stop the task. Ask mode: a step waits
      // for the person. y / Enter allow it, n / Esc refuse it; nothing else is typed meanwhile.
      if (asking) {
        const yes = str === 'y' || str === 'Y' || key.name === 'return' || key.name === 'enter';
        const no = str === 'n' || str === 'N' || key.name === 'escape';
        const always = str === 'a' || str === 'A';
        const answers = answersFor(askKind());
        const enter = key.name === 'return' || key.name === 'enter';
        if (key.name === 'up' || key.name === 'down') { asking.at = ((asking.at ?? 0) + (key.name === 'up' ? -1 : 1) + answers.length) % answers.length; refreshLive(); box.show(); }
        else if (always) reply('always');
        else if (enter) reply(answers[asking.at ?? 0][2]); // the answer with the full dot: yes, until the arrows move it
        else if (yes || no) reply(yes);
        else if (key.ctrl && key.name === 'c') { reply(false); stop(); }
        return true;
      }
      // Esc or Ctrl-C while 'run this project command? (y/N)' is open closes it: not run. The box is cleared and the
      // rest of a paste in progress is dropped. No busy check: the question is armed only at the end of handling.
      if (commandPending && (key.name === 'escape' || (key.ctrl && key.name === 'c'))) {
        commandPending = null;
        box.setText('');
        dropPaste = pasteOpen;
        write(s.dim('  not run') + '\n');
        box.show();
        return true;
      }
      // 2026-12-19: ctrl+o prints all of the last step detail that was cut to a few rows (while a task runs or after).
      if (key.ctrl && key.name === 'o') { expandLast(); return true; }
      if (busy) { if (key.name === 'escape' || (key.ctrl && key.name === 'c')) { stop(); return true; } return false; }
      // Shift+Tab: the next run mode (full auto → ask before changes → read only).
      if (key.name === 'tab' && key.shift) { runMode = RUN_MODE_ORDER[(RUN_MODE_ORDER.indexOf(runMode) + 1) % RUN_MODE_ORDER.length]; box.show(); return true; }
      if (str === '?' && box.text === '') { box.hide(); write(shortcutsText(mode, cols()) + '\n'); box.show(); return true; }
      return false;
    },
    onClose: () => leave(),
  }) : null;
  const rl = useBox ? null : createInterface({ input, output, prompt: s.bold('› '), terminal: false, historySize: 200 });
  const prompt = () => (box ? box.show() : rl.prompt());
  /** What you sent stays on screen above the answer, like a chat. */
  // On a terminal it is a block so it is easy to find when scrolling back; elsewhere it is the plain "› " line.
  const wallTime = () => { const d = now(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  const echo = (message) => write(box
    ? '\n' + youRows(message, { s, width: cols(), time: wallTime() }).join('\n') + '\n'
    : message.split('\n').map((l, i) => (i === 0 ? s.bold('› ') : '  ') + safe(l)).join('\n') + '\n');
  // A resumed session brings its earlier turns: your messages become context again, its tokens count toward /cost.
  const turns = session ? [...session.turns] : [];
  const history = turns.map((t) => t.task);
  let busy = false;
  // The last finished run (for /details), the chosen model (null = the harness default), the live run's cancel.
  let last = null;
  let lastOutside = null; // the facts of the last outside agent's run, for /details (null once a Scarloop task ran after it)
  let stepsRun = null; // /steps: the open plan; your next lines are its answers (yes/no, why, what if) until `done`
  let procedurePending = null; // /procedure draft: the next line typed confirms (or declines) with the code
  let model = null;
  let effort = null; // /effort: a pinned level for the next tasks (null: the model's own)
  let live = null; // { token, cancelled } while a task runs
  // 2026-12-19 (live-view.mjs): when the running task began (for the status row) and how long the last one took;
  // the last step detail that was cut to a few rows (ctrl+o prints it whole); and the redraw of the pinned rows,
  // set while a task is on screen, so a question or a queued message shows at once and not at the next tick.
  const runClock = { at: null, last: null };
  let lastCut = null; // { head, rows }
  let refreshLive = () => {};
  const expandLast = () => {
    if (!lastCut) { write(s.dim('  nothing was cut: every step is shown whole') + '\n'); return; }
    write(s.dim('  ── all of ──') + '\n' + lastCut.head + '\n' + lastCut.rows.join('\n') + '\n' + s.dim('  ── end ──') + '\n');
  };
  const askKind = () => (asking.resolve ? 'acp' : asking.irreversible ? 'once' : 'step');
  /** The waiting question as the pinned rows show it (look.mjs askPin), or null. */
  const askCard = () => (asking ? { kind: askKind(), title: asking.title ?? '', moved: asking.moved === true, at: asking.at ?? 0 } : null);
  let pending = []; // the earlier lines of a multi-line message
  /** Continue on another session (a new branch, or one opened by /resume): its turns, goal and compaction. */
  const switchTo = (next) => {
    session = next;
    turns.length = 0;
    turns.push(...(next.turns ?? []));
    history.length = 0;
    history.push(...turns.map((t) => t.task));
    try { goal = next.goal?.() ?? null; } catch { goal = null; }
    try { compactedThrough = next.meta?.()?.compactedThrough ?? 0; } catch { compactedThrough = 0; }
    agentChoice = agentFrom(next);
    applyDefaultAgent(next); // Only an empty session with no saved choice; resets a pending write of the old one
    last = null;
    lastOutside = null;
    lastMemory = null;
    contextNote = null;
  };
  // On a terminal with a known height, like Claude Code: the header at the top of a fresh screen and the input box on
  // the last rows. What was on screen goes up into the scrollback (newlines), nothing is erased.
  const fresh = () => {
    const head = banner({ ...info, session: session?.id }, mode, { isTTY: Boolean(output.isTTY), columns: Number(output.columns) || 0, env }) + '\n';
    const rows = Number(output.rows) || 0;
    const used = head.split('\n').length - 1;
    if (!box || rows < used + 5) { write(head); return; }
    write('\n'.repeat(rows - 1) + '\u001b[H' + head + `\u001b[${rows - 2};1H`);
  };
  fresh();
  if (session && turns.length) write(s.dim(`  resumed: ${turns.length} earlier ${turns.length === 1 ? 'task' : 'tasks'}, last: ${safe(turns.at(-1).task).slice(0, 60)}`) + '\n\n');

  // The live line: what is happening now, with the seconds of THIS stage (the timer starts again when the stage changes,
  // from a monotonic clock); finished steps are printed above it as they land. Each stage is also kept, so the footer can
  // say where the time went.
  // `run` is the view of the run it is drawn for. /refine and /practice have no run of their own: they get an empty view,
  // which shows the working row (2026-12-23: without it the first drawn row threw and the whole CLI closed).
  const spinner = (run = createRunView({ clock })) => {
    let doing = 'the AI is planning';
    const began = clock();
    let stageName = 'start';
    let stageAt = began;
    const stages = [];
    const closeStage = () => { const t = clock(); if (stageName !== 'start' || t - stageAt > 0) stages.push({ name: stageName, ms: Math.max(0, t - stageAt) }); stageAt = t; };
    const change = (name, text) => { closeStage(); stageName = name; doing = text; };
    const finish = () => { closeStage(); return { totalMs: Math.max(0, clock() - began), stages }; };
    const secs = () => fmtSecs(clock() - stageAt);
    if (!output.isTTY) {
      write(s.dim('  working…') + '\n');
      return { stop: () => {}, resume: () => {}, step: (e) => write(stepLine(e) + '\n'), set: () => {}, stage: () => {}, finish };
    }
    let i = 0;
    if (box) {
      // The live rows sit just above the input box; finished steps print above them. 2026-12-19: the rows are the
      // pinned plan, one row per running call (the working row when none runs), a waiting question and a queued
      // message (live-view.mjs), never more than the window has room for.
      let on = true;
      let outside = null; // an outside agent's run: what it is doing, for how long, and how to stop it (outside-view.mjs)
      const outsideRows = () => { const [doingNow, forNow, under] = outside(); return [workingRow(i, doingNow, forNow, { s, width: cols() }), s.dim('│   ' + cutDisplay(under, Math.max(8, cols() - 5)))]; };
      const frame = () => pinRows(run, { s, width: cols(), maxRows: Math.max(3, (Number(output.rows) || 24) - 6), tick: i, now: clock(),
        frame: outside ? outsideRows() : workingRow(i, doing, secs(), { s, width: cols() }), ask: askCard(), queued });
      const tickEvery = () => si(() => { i += 1; box.setLive(frame()); }, 100);
      let t = tickEvery();
      box.setLive(frame());
      refreshLive = () => { if (on) box.setLive(frame()); };
      return {
        // 2026-12-20: stop() takes the pinned rows off (the answer is streaming, or the run ended) and nothing draws
        // them again until resume(), which the run calls when a call or a question comes after answer text.
        stop: () => { if (!on) return; on = false; ci(t); box.setLive(null); },
        resume: () => { if (on) return; on = true; t = tickEvery(); box.setLive(frame()); },
        step: (e, ms) => put(stepLine(e, ms)),
        outside: (words) => { outside = words; if (on) box.setLive(frame()); },
        set: (text) => { change('tool', text); if (on) box.setLive(frame()); },
        stage: (name, text) => { change(name, text); if (on) box.setLive(frame()); },
        finish,
      };
    }
    // A terminal with no input box. Not reachable today (the box is used on every terminal: useBox = isTTY); kept
    // correct for the day the box can be turned off. 2026-12-20: stop() runs on every chunk of answer text, so it
    // erases the spinner's line once only, and nothing erases or draws on that line after it (the answer is there).
    let on = true;
    const draw = () => write('\r\u001b[2K  ' + SPIN[i % SPIN.length] + ' ' + s.dim(doing + '…  ' + secs()));
    const t = si(() => { i += 1; draw(); }, 100);
    return {
      stop: () => { if (!on) return; on = false; ci(t); write('\r\u001b[2K'); },
      resume: () => {},
      step: (e, ms) => { write((on ? '\r\u001b[2K' : '') + stepLine(e, ms) + '\n'); if (on) draw(); },
      set: (text) => { change('tool', text); if (on) draw(); },
      stage: (name, text) => { change(name, text); if (on) draw(); },
      finish,
    };
  };
  // 2026-12-19: a finished call's line comes from live-view.mjs (mark and words from the harness's own state). On a
  // terminal the plan is pinned above the input, so it is not printed again under every plan.update, and detail longer
  // than a few rows is cut (ctrl+o prints it whole). Elsewhere (a pipe, a script) everything is printed, as before.
  const stepLine = (e, ms = null) => {
    if (box) {
      // A plan the harness took is on screen already (pinned): no row of its own. One it refused is said like any other step.
      if (e.tool === 'plan.update' && DONE_STATES.includes(e.state)) return [];
      const o = { s, width: cols() };
      const rows = stepRows(e, ms, o);
      const detail = detailRows(e, o);
      const cut = foldRows(detail, o);
      if (cut.cut) lastCut = { head: rows.join('\n'), rows: detail };
      return [...rows, ...cut.rows];
    }
    const head = stepHead(e, ms, s);
    return [head, ...stepDetail(e, s, Math.max(30, (Number(output.columns) || 80) - 2), { plan: true })].join('\n');
  };
  // `tools` says whether the harness names its stages (then the next stage event, not a guess, says what comes after a step).
  // `run` (live-view.mjs) pairs each finished call with its own start, so several calls at once keep their own times.
  const onStep = (live, tools = { named: false }, run = createRunView({ clock })) => (e) => {
    const done = run.step(e);
    if (done === null) { live.set('running ' + safe(e.tool) + (e.label ? ' ' + safe(e.label).slice(0, 50) : '')); return; }
    live.step(e, done.ms);
    if (!tools.named) live.set('the AI is planning the next step');
  };

  // /memory. The notes folder is the harness's own: harnessPaths(home).notesDir = <home>/data/notes, and settings.json
  // sits in <home>, so the folder is found from the settings file (or given, in a test). ----
  let lastMemory = null; // { topics, kind } of the last message in this session that had a memory view
  const notesFolder = () => notesDir ?? (typeof settings?.file === 'string' ? join(dirname(settings.file), 'data', 'notes') : null);
  let memoryRules = null;
  const memoryRulesOf = async () => {
    if (!memoryRules) {
      const rt = memoryRuntime ?? await import(new URL('../dist/runtime.mjs', import.meta.url).href);
      memoryRules = { chain: rt.createMemoryChain(), scan: (t) => rt.scanOutboundBody(t) };
    }
    return memoryRules;
  };
  const mWords = (a) => (a?.length ? a.map((w) => safe(w)).join(', ') : 'none');
  const memoryCommand = async (args) => {
    const dir = notesFolder();
    if (!dir) { write(s.dim('  /memory is not available here') + '\n'); return; }
    const parts = args ? args.split(/\s+/) : [];
    const name = parts[1];
    const badName = (n) => {
      if (typeof n === 'string' && WORD.test(n)) return false;
      write('  ' + s.bold('✗') + ' a note name is lowercase letters, digits and hyphens' + s.dim('  (/memory lists them)') + '\n');
      return true;
    };
    if (!args) {
      const st = memoryState(dir);
      const known = new Set([...st.entries.map((e) => e.name), ...st.dropped]);
      let loose = [];
      try { loose = readdirSync(dir).filter((f) => f.endsWith('.txt') && WORD.test(f.slice(0, -4)) && !known.has(f.slice(0, -4))).map((f) => f.slice(0, -4)).sort(); } catch { loose = []; }
      if (!st.entries.length && !loose.length && !st.dropped.length) {
        write(s.dim('  no notes in memory yet: /remember <words> saves your own words') + '\n');
        return;
      }
      const row = (n, e, how) => '  ' + s.dim(String(n).padStart(2)) + '  ' + s.bold(safe(e.name)) + '  ' + safe(e.kind ?? 'fact')
        + s.dim(' · about ' + mWords(e.about) + ' · needed for ' + mWords(e.needed_for) + ' · saved ' + safe(e.saved ?? 'unknown') + ' · ') + how;
      const lines = [...st.indexed.map((e) => [e, 'indexed']), ...st.edited.map((e) => [e, s.bold('edited') + s.dim(' (changed since saved: not used)')])]
        .map(([e, how], i) => row(i + 1, e, how));
      for (const n of loose) lines.push('  ' + s.dim('  ') + '  ' + s.bold(safe(n)) + s.dim('  untagged (not used: /memory tag ' + safe(n) + ' about <words>)'));
      for (const n of st.dropped) lines.push('  ' + s.dim('  ') + '  ' + s.bold(safe(n)) + s.dim('  its file is gone (/memory forget ' + safe(n) + ')'));
      write('\n' + lines.join('\n') + '\n' + s.dim('  ' + st.indexed.length + ' indexed · ' + st.edited.length + ' edited · ' + loose.length + ' untagged · /memory why <name>') + '\n\n');
      return;
    }
    if ((parts[0] === 'why' || parts[0] === 'why-not') && parts.length === 2) {
      if (badName(name)) return;
      if (!lastMemory) { write(s.dim('  no message yet in this session') + '\n'); return; }
      let text;
      try {
        const { chain } = await memoryRulesOf();
        const notes = memoryState(dir).indexed.map((e) => ({ name: e.name, kind: e.kind, about: e.about, needed_for: e.needed_for }));
        const src = { ...(lastMemory.kind ? { kind: lastMemory.kind } : {}), about: lastMemory.topics, notes };
        text = parts[0] === 'why' ? chain.why(name, src) : chain.whyNot(name, src);
      } catch (error) {
        write('  ' + s.bold('✗') + ' the memory rules could not run: ' + safe(String(error?.message ?? error)).slice(0, 160) + '\n');
        return;
      }
      write('\n' + s.dim('  your last message was about: ' + mWords(lastMemory.topics)) + '\n'
        + String(text).split('\n').map((l) => '  ' + safe(l)).join('\n') + '\n\n');
      return;
    }
    const tag = /^tag\s+(\S+)\s+about\s+(.+?)(?:\s+needed-for\s+(.+))?$/.exec(args);
    if (tag) {
      const [, n, aboutText, forText] = tag;
      if (badName(n)) return;
      const about = aboutText.split(/[\s,]+/).filter(Boolean);
      const neededFor = (forText ?? '').split(/[\s,]+/).filter(Boolean);
      const refuse = (why) => write('  ' + s.bold('✗') + ' not tagged: ' + why + s.dim('  (nothing changed)') + '\n');
      if (about.length < 1 || about.length > 3 || !about.every((w) => WORD.test(w))) { refuse('about is 1 to 3 topic words (lowercase letters, digits, hyphens)'); return; }
      if (neededFor.length > 3 || !neededFor.every((w) => WORD.test(w))) { refuse('needed-for is up to 3 topic words (lowercase letters, digits, hyphens)'); return; }
      const file = join(dir, n + '.txt');
      let bytes;
      try { if (!statSync(file).isFile()) throw new Error('not a file'); bytes = readFileSync(file); } catch { refuse('there is no note ' + safe(n) + ' (/memory lists them)'); return; }
      const store = indexStore(dir);
      const before = store.load();
      const kind = before.find((e) => e.name === n)?.kind === 'preference' ? 'preference' : 'fact';
      let scan;
      try { ({ scan } = await memoryRulesOf()); } catch (error) { refuse('the outbound scan could not load (' + safe(String(error?.message ?? error)).slice(0, 80) + ')'); return; }
      // As in a save: the words and the text through the outbound scan; a card number or a weakening preference is
      // refused too. A scan that throws refuses.
      if (secretOf({ quote: bytes.toString('utf8'), words: [...about, ...neededFor], kind }, scan) === 'yes') {
        refuse('it looks like a password, key or card number');
        return;
      }
      const old = before.find((e) => e.name === n);
      const entry = { name: n, about, needed_for: neededFor, kind, saved: old?.saved ?? new Date(now()).toLocaleDateString('en-CA'),
        digest: createHash('sha256').update(bytes).digest('hex'), lastUsed: old?.lastUsed ?? null, usedCount: old?.usedCount ?? 0 };
      try { store.save([...before.filter((e) => e.name !== n), entry]); } catch (error) { refuse(safe(String(error?.message ?? error)).slice(0, 120)); return; }
      const back = indexStore(dir).load().find((e) => e.name === n);
      if (back?.digest !== entry.digest) { refuse('the memory index did not read back as written'); return; }
      write('  ✓ ' + s.bold(safe(n)) + ' is in memory: about ' + mWords(about) + (neededFor.length ? ' · needed for ' + mWords(neededFor) : '')
        + s.dim('  (its text as it is now; a later edit makes it unused until you tag it again)') + '\n');
      return;
    }
    if (parts[0] === 'forget' && parts.length === 2) {
      if (badName(name)) return;
      // A gated note.write undo is not reachable from here: the index entry goes, the note file is never deleted.
      const store = indexStore(dir);
      const before = store.load();
      if (!before.some((e) => e.name === name)) { write(s.dim('  no note named ' + safe(name) + ' in memory (/memory lists them)') + '\n'); return; }
      try { store.save(before.filter((e) => e.name !== name)); } catch (error) {
        write('  ' + s.bold('✗') + ' not removed: ' + safe(String(error?.message ?? error)).slice(0, 120) + '\n');
        return;
      }
      write('  ✓ removed from memory (the note file is kept: ' + safe(join(dir, name + '.txt')) + ')\n');
      return;
    }
    write(s.dim('  /memory · /memory why <name> · /memory why-not <name> · /memory tag <name> about <words> [needed-for <words>] · /memory forget <name>') + '\n');
  };

  // ---- r3: the mini screens of this session (made on the first /signup). Every state change is one line in the chat;
  // a hand-off adds a one-line notice and one bell; the live row shows all screens while no task runs (a running
  // task's own live row wins, and the screens' row comes back with their next change).
  let screens = null;
  // §11: the live tiles (only on a terminal). The link is printed once per server start, to the TTY only (never into a
  // session file); /screens prints a fresh one. Scarloop never opens it.
  let tiles = null;
  const screensLive = () => {
    if (!box || busy) return;
    box.setLive(screens?.summary() ? s.dim('  ' + safe(screens.summary())) : null);
  };
  const screensOf = () => {
    if (!tiles && box && output.isTTY) tiles = (signup?.createLiveTiles ?? createLiveTiles)({ onLink: (link) => write('  ' + tilesLinkLine(link) + '\n') });
    screens ??= (signup?.manager ?? createScreenManager)({
      ...(tiles ? { liveView: tiles } : {}),
      // The places come from the pool every process of this Scarloop home shares.
      ...(scarloopHome ? { slots: screenPoolOf(scarloopHome) } : {}),
      onEvent: (e) => {
        const l = eventLine(e);
        if (l) write('  ' + safe(l) + '\n');
        if (e.type === 'handoff') {
          write('  ' + s.bold(safe(handoffNotice(e))) + '\n');
          if (output.isTTY && env.SCARLOOP_PLAIN !== '1') output.write('\u0007');
        }
        if (e.type === 'state') screensLive();
      },
    });
    return screens;
  };

  /** The saved choice of the agent's own model (settings.acpModel: "opus", ...), or null for its own default. */
  const agentModelNow = () => { try { return settings?.load?.().acpModel ?? null; } catch { return null; } };
  /** The model your next tasks run on when /model chose none: what was just connected here, else the one the session opened with. */
  let modelOpened = info.model ?? null;
  /** The model a finished task ran on (the harness names it) and why that one, in plain words. */
  const byModel = (b) => {
    if (typeof b?.model !== 'string' || !b.model) return null;
    const own = agentModelNow();
    let saved = null;
    try { saved = settings?.load?.().defaultModel ?? null; } catch { saved = null; }
    return 'by ' + (/^acp:claude\b/.test(b.model) ? 'Claude Code · ' + (own ?? 'its own default') : b.model) + ', ' + (model !== null ? 'the model you chose with /model' : saved === b.model ? 'your saved model' : 'the default model');
  };
  const runsOnClaude = () => {
    let saved = null;
    try { saved = settings?.load?.().defaultModel ?? null; } catch { saved = null; }
    return /acp:/.test(model ?? saved ?? modelOpened ?? '');
  };
  /** Which of the agent's own models: the one `wanted`, or chosen from its live list. Null: its own default. Undefined: cancelled. */
  const chooseAgentModel = async (a, name, wanted) => {
    if (wanted !== null) {
      // As the CLI: a --model the agent does not offer changes nothing.
      if (!a.models.includes(wanted)) { write('  ' + s.bold('✗') + ' ' + safe(a.label) + ' does not offer ' + safe(wanted) + ' (it offers: ' + safe(a.models.join(', ') || 'none') + ')' + s.dim('  (nothing changed)') + '\n'); return undefined; }
      return wanted;
    }
    if (a.models.length) {
      const saved = agentModelNow();
      const using = runsOnClaude() || agentChoice === name;
      const said = (id) => { const r = (a.rows ?? []).find((x) => x.id === id); return r ? [r.name && r.name.toLowerCase() !== id.toLowerCase() ? r.name : '', r.about].filter(Boolean).join(' · ') : ''; };
      const items = [{ label: 'its own default' + (a.current ? ' (' + safe(a.current) + ')' : ''), id: null, detail: safe(said('default')), current: using && saved === null },
        ...a.models.map((m) => ({ label: safe(m), id: m, detail: safe(said(m)), current: using && saved === m }))];
      const pickd = await box.pick('choose ' + safe(a.label) + '\'s model (for your next tasks)', items, Math.max(0, items.findIndex((x) => x.current)));
      if (!pickd) { write(s.dim('  cancelled: nothing changed') + '\n'); return undefined; }
      return pickd.id;
    }
    return null;
  };
  /**
   * /acp, /connect <agent> and /model (`from`: 'model'): check the agent, show the models its own sign-in offers right now
   * (its live list, its own names), and keep the one chosen. No prompt is sent, so nothing is billed.
   */
  const connectAgent = async (name, wanted = null, from = 'connect') => {
    tell(s.dim('  asking ' + safe(agentLabelOf(name)) + ' which models your sign-in has (no prompt is sent)…') + '\n');
    const a = await connect.checkAgent(name);
    const problem = connect.agentProblem(a);
    if (problem) { write('  ' + s.bold('✗') + ' ' + safe(problem) + '\n'); return; }
    const agentModel = await chooseAgentModel(a, name, wanted);
    if (agentModel === undefined) return;
    const before = agentModelNow();
    const r = connect.saveAgent(name, agentModel, { asDefault: from !== 'model' });
    markConnected(name);
    if (r.ok) {
      // The saved default is the run model now; a /model choice of this session would override it.
      if (from === 'model') model = r.runModel; else { model = null; modelOpened = a.label + ' · ' + r.runModel; }
      // A pinned effort level belongs to the model it was chosen for: the new one may not have it.
      if (effort !== null && before !== agentModel) { effort = null; write(s.dim('  effort is back to auto: the levels belong to each model (/effort shows them)') + '\n'); }
    }
    // Review M1: connect never changes the person's own /agent choice; with an outside agent active the lines say so. The same
    // agent doing the plain tasks runs on the model just chosen too.
    const active = agentChoice !== 'scarloop' && agentChoice !== name ? agentLabelOf(agentChoice) : null;
    const [head, ...rest] = connect.agentConnectedLines(a, agentModel, r.ok, active);
    write('  ' + (r.ok ? '✓ ' : s.bold('✗') + ' ') + safe(head) + '\n' + rest.map((l) => s.dim('      ' + safe(l)) + '\n').join(''));
  };

  /**
   * The choices for a command of CHOOSE_FROM_LIST typed with no value: { title, items: [{ label, detail, value }] }, or
   * null when the session has nothing to list (the command then says so itself, as before).
   */
  const choicesFor = async (name) => {
    const numbered = (rows, title, label) => ({ title, items: rows.map((x, n) => ({ label: safe(label(x, n)).replace(/\s+/g, ' ').slice(0, 60), value: String(n + 1) })) });
    if (name === '/resume') {
      const flat = (nodes) => nodes.flatMap((x) => [x, ...flat(x.children ?? [])]);
      const saved = flat(session?.tree?.() ?? []).filter((x) => x.id !== session?.id && x.turns > 0).sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
      return { title: 'continue which session?', none: 'no other saved session yet', items: saved.map((x) => ({ label: x.id.slice(0, 8), value: x.id,
        detail: (x.at ? String(x.at).slice(0, 10) + '  ' : '') + x.turns + (x.turns === 1 ? ' task  ' : ' tasks  ') + safe(x.first).replace(/\s+/g, ' ').slice(0, 80) })) };
    }
    if (name === '/restore' && checkpoints) {
      return { title: 'put the files back as they were before which change?', none: 'no checkpoints yet: one is kept before every file the AI writes or edits', items: [...checkpoints.list()].reverse().map((c) => ({ label: String(c.seq), value: String(c.seq),
        detail: String(c.at ?? '').slice(0, 16).replace('T', ' ') + ' UTC  ' + safe(c.files.map((f) => f.path).join(', ')) })) };
    }
    if (name === '/agent') {
      let r;
      try { r = acpAgents ? await acpAgents() : null; } catch { r = null; }
      const ready = (r?.status === 200 && Array.isArray(r.body?.agents) ? r.body.agents : []).filter((a) => a?.installed === true && typeof a.name === 'string' && Object.hasOwn(ACP_AGENTS, a.name));
      if (!ready.length) return null; // nothing to choose between: the list says what is not installed
      const auto = router ? [{ label: 'auto', value: 'auto', detail: 'the router picks the agent and its model for each task, and says why', current: agentChoice === 'auto' }] : [];
      return { title: 'who does your tasks?', items: [{ label: 'scarloop', value: 'scarloop', detail: 'Scarloop\'s own agent', current: agentChoice === 'scarloop' }, ...auto,
        ...ready.map((a) => ({ label: a.name, value: a.name, detail: safe(typeof a.label === 'string' && a.label ? a.label : agentLabelOf(a.name)) + (isConnected(a.name) ? '' : ' · not connected: choosing it connects it'), current: agentChoice === a.name }))] };
    }
    if (name === '/forget') return { ...numbered(lessons?.load() ?? [], 'remove which lesson?', (l) => l.text), none: 'no lessons yet' };
    if (name === '/forget-rule' && rules) return { ...numbered(rules.kept(), 'remove which rule?', (k) => k.name), none: 'no kept rules yet' };
    if (name === '/forget-tool' && tools) return { ...numbered(tools.kept(), 'remove which tool?', (t) => t.row.name), none: 'no learned tools yet' };
    if (name === '/forget-gate') return { ...numbered(goal?.gates ?? [], 'remove which gate?', (g) => g), none: 'no gates yet' };
    if (name === '/revoke-grant' && grants) {
      const all = await grants.list();
      const open = all.map((g, n) => ({ g, n })).filter(({ g }) => g.active !== false && g.revokedAt == null);
      return { title: 'stop remembering which command?', none: 'no remembered commands', items: open.map(({ g, n }) => ({ label: safe(Array.isArray(g.args) ? [g.command, ...g.args].join(' ') : g.command).replace(/\s+/g, ' ').slice(0, 60), value: String(n + 1) })) };
    }
    return null;
  };

  /**
   * One outside agent's run in this session: how it shows itself (outside-view.mjs) and how it asks. On a terminal only: a
   * pipe keeps acpRunOnce's own lines, and nobody can answer there, so the run is not `attended`.
   */
  const outsideRun = (agent, onEvent, { headed = false } = {}) => {
    if (!box) return { plan: { print: write, askYesNo, badge: badgeOf }, end: () => null };
    const label = agentLabelOf(agent);
    const words = createWords({ s, wrap: wrapWords });
    const v = createOutsideView({ label, folder: info.project, look, put, clock, headed, runMode: () => runMode, say: (l) => write(words(l, Math.max(16, cols() - 4)).map((r) => '  ' + r + '\n').join('')), live: (fn) => onEvent({ type: 'outside', words: fn }) });
    return {
      plan: { print: write, show: v.show, attended: true, badge: badgeOf, askYesNo: (question, e) => v.waiting(() => askYesNo(question, e?.kind ? outsideQuestion(label, e, info.project) : null)) },
      end: () => v.end(),
    };
  };

  const handle = async (line) => {
    let task = line.trim();
    // The answer to 'run this project command? The question is closed whatever the answer. A yes is exactly one line
    // whose trimmed, lower-cased text is 'y' or 'yes' (a paste of several lines never is); it runs only when the yes
    // is saved, else the reason is said and nothing is sent. Every other answer is 'not run' and sends nothing; then
    // only a one-line '/word' whose word names a built-in or a listed custom command goes on to the usual handling
    // ('yes.', '/yes.', '/ yes' or '/nosuch' end there). Input typed or queued before the question was shown is
    // dropped when it is armed (the .finally of onLine); Esc or Ctrl-C close it, clear the box and drop the rest of a
    // paste in progress (onKey); the question records the run mode it was asked in and shows it, and a yes after a
    // mode change is not run. The answer is taken only from a later turn of the event loop than the one that showed
    // the question: the .finally of onLine sets answerable on a setImmediate, so a line read before then (even as a
    // separate read, a process.nextTick or setImmediate later) is dropped with the same dim line, and the question
    // stays open. m1: on a terminal (a box) the answer counts only COMMAND_ARM_MS (150 ms) after the question was
    // armed, measured with the injected clock: clock() - armedAt >= 150, armedAt = clock() taken in the line runner's
    // .finally where it is armed. An earlier answer is dropped with the same dim line and the question stays open. On
    // a pipe the setImmediate arming above is the whole rule. armedAt is always set first: a line is never handled
    // before the line runner's .finally armed it.
    if (commandPending) {
      if (!commandPending.answerable) { write(s.dim('  what you typed before the question was shown was dropped') + '\n'); return; }
      const tooEarly = box && clock() - commandPending.armedAt < COMMAND_ARM_MS;
      if (tooEarly) { write(s.dim('  what you typed before the question was shown was dropped') + '\n'); return; }
      const p = commandPending;
      commandPending = null;
      const yes = !line.includes('\n') && (task.toLowerCase() === 'y' || task.toLowerCase() === 'yes');
      if (yes) {
        if (runMode !== p.mode) { write('  ' + s.bold('✗') + ' not run: the mode changed, type the command again' + '\n'); return; }
        let kept = false;
        try { kept = commands.seen.set(seenKey(commands.root, p.c.name), p.c.sha256); } catch { kept = false; }
        if (!kept) {
          const why = (() => { try { return commands.seen.whyNot?.() ?? null; } catch { return null; } })() ?? 'it could not be saved';
          write('  ' + s.bold('✗') + ' not run: your yes could not be saved (' + safe(why) + '); Scarloop asks again next time' + '\n');
          return;
        }
        await sendCommand(p.c, p.args, p.task);
        return;
      }
      write(s.dim('  not run') + '\n');
      const w = /^\/([a-z0-9-]+)(?=\s|$)/.exec(task);
      const named = w !== null && (BUILTIN_COMMANDS.includes(w[1]) || (commands && commandsOn() && listed().commands.some((x) => x.name === w[1])));
      if (!named || line.includes('\n')) return;
    }
    // On a terminal, a command whose value is one of a known list never makes you type it: you choose it, then it runs
    // exactly as if it had been typed.
    if (box && CHOOSE_FROM_LIST.includes(task)) {
      let c = null;
      try { c = await choicesFor(task); } catch (error) { write('  ' + s.bold('✗') + ' ' + safe(error?.message ?? String(error)) + '\n'); return; }
      if (c && !c.items.length) { write(s.dim('  ' + c.none) + '\n'); return; }
      if (c) {
        const chosen = await box.pick(c.title, c.items, Math.max(0, c.items.findIndex((x) => x.current)));
        if (!chosen) { write(s.dim('  nothing chosen, nothing changed') + '\n'); return; }
        task += ' ' + chosen.value;
      }
    }
    if (procedurePending && !task.startsWith('/')) {
      const p = procedurePending;
      procedurePending = null;
      const r = await p.confirm(task);
      if (r.lines?.length) write(r.lines.join('\n') + '\n');
      return;
    }
    if (stepsRun && stepsRun.awaitingCode && !task.startsWith('/')) {
      const h = await stepsRun.handle(line, null, { emit: (t) => write(t) });
      if (h.lines.length) write(h.lines.join('\n') + '\n');
      if (h.done) stepsRun = null;
      return;
    }
    if (task === '') return;
    // /steps: while a plan is open, a line that is not a /command is its follow-up (yes, no, why ..., what if ..., done).
    // Anything else you type is a new task: it closes the plan and runs as usual.
    if (stepsRun && !task.startsWith('/')) {
      if (stepsRun.recognises(task)) {
        const h = await stepsRun.handle(task, null, { emit: (t) => write(t) });
        if (h.lines.length) write(h.lines.join('\n') + '\n');
        if (h.done) stepsRun = null;
        return;
      }
      stepsRun = null;
    }
    const stepsCmd = /^\/steps(?:\s+([\s\S]*))?$/.exec(task);
    if (stepsCmd) {
      procedurePending = null;
      const words = (stepsCmd[1] ?? '').trim();
      if (!steps) { write(s.dim('  /steps is not available here') + '\n'); return; }
      if (!steps.on()) { write(s.dim('  steps is off: /settings steps on') + '\n'); return; }
      if (!words) { write(s.dim(stepsRun ? '  a plan is open: yes or no, why <line>, what if <fact>, card, done' : '  /steps <task> plans it with rules: for example /steps fix the failing test in this folder') + '\n'); return; }
      if (/^done$/i.test(words)) { stepsRun = null; write(s.dim('  plan closed') + '\n'); return; }
      if (box && agentReadiness('claude', env, findCommand) === 'ready' && !await mayUse('claude')) return;
      write(s.dim('  asking your Claude to turn your words into facts (once); everything after that is the rules…') + '\n');
      let r;
      try { r = await steps.open(words, s); } catch (error) { write('  ' + s.bold('✗') + ' ' + safe(String(error?.message ?? error)).slice(0, 300) + '\n'); return; }
      write('\n' + r.lines.join('\n') + '\n');
      stepsRun = r.ok ? r.run : null;
      return;
    }
    const procCmd = /^\/procedure(?:\s+([\s\S]*))?$/.exec(task);
    if (procCmd) {
      stepsRun = null;
      procedurePending = null;
      if (!procedure) { write(s.dim('  /procedure is not available here') + '\n'); return; }
      const argText = (procCmd[1] ?? '').trim();
      if (box && /^draft\s+\S/.test(argText) && !/--formalizer\s+antigravity/.test(argText) && agentReadiness('claude', env, findCommand) === 'ready' && !await mayUse('claude')) return;
      let r;
      try { r = await procedure.run(argText, s, (t) => write(t)); } catch (error) { write('  ' + s.bold('✗') + ' ' + safe(String(error?.message ?? error)).slice(0, 300) + '\n'); return; }
      if (r.lines?.length) write('\n' + r.lines.join('\n') + '\n');
      procedurePending = r.pending ?? null;
      return;
    }
    if (stepsRun) stepsRun = null; // any other /command leaves the plan
    if (procedurePending) procedurePending = null;
    if (task === '/details') {
      if (lastOutside) { put(['', ...keyRows(lastOutside, look()), '']); return; }
      if (!last) { write(s.dim('  nothing yet: /details shows the full view of the last task') + '\n'); return; }
      write(renderRun(last.body, last.task, mode) + (box && last.timing ? s.dim('  ' + timingLine(last.timing)) + '\n' : '') + '\n');
      return;
    }
    const pick = /^\/model(?: (\S+))?$/.exec(task);
    if (pick) {
      const r = models ? await models() : { status: 0, body: {} };
      if (r.status !== 200) { write(s.dim('  the models are listed by the running harness (scarloop start)') + '\n'); return; }
      const list = Array.isArray(r.body.models) ? r.body.models.map(String) : [];
      if (pick[1] === undefined) {
        const now = model ?? r.body.default ?? 'the default';
        // On a terminal: choose with the arrow keys. Elsewhere: the list.
        if (box) {
          const chosen = await box.pick('choose a model (for the next tasks in this session)',
            list.map((m) => (connect && r.body.acp?.[m] ? { id: m, label: 'Claude Code', current: m === now, detail: r.body.acp[m].installed && !isConnected('claude') ? 'not connected: choosing it asks you first' : r.body.acp[m].installed ? 'your own sign-in: ' + (agentModelNow() ? 'model ' + safe(agentModelNow()) + ', ' : '') + 'choose it to pick its model' : 'its connector is not installed: /acp shows how to add it' }
              : { id: m, label: safe(m), current: m === now, ...(m === r.body.default ? { detail: '(default for coding)' } : {}) })),
            Math.max(0, list.indexOf(now)));
          if (!chosen) { write(s.dim('  model unchanged: ' + safe(now)) + '\n'); return; }
          // Claude is not one model: its own list opens next, read from your sign-in.
          if (connect && r.body.acp?.[chosen.id]) { if (await mayUse('claude', { mark: false })) await connectAgent('claude', null, 'model'); return; }
          model = chosen.id ?? model;
          write('  model ' + s.bold(safe(model ?? now)) + s.dim('  (for the next tasks in this session)') + '\n');
          return;
        }
        write('\n  model ' + s.bold(safe(now)) + '\n' + list.map((m) => '  ' + (m === now ? '● ' : '  ') + safe(m)).join('\n') + '\n' + s.dim('  /model <id> switches') + '\n\n');
        return;
      }
      if (!list.includes(pick[1])) { write('  ' + s.bold('✗') + ' not a model the harness supports: ' + safe(pick[1]) + s.dim('  (/model lists them)') + '\n'); return; }
      if (r.body.acp?.[pick[1]] && !isConnected('claude')) {
        if (!box) { write('  ' + s.bold('✗') + ' Claude Code is not connected yet: scarloop connect claude' + s.dim('  (nothing changed)') + '\n'); return; }
        if (!await mayUse('claude')) return;
      }
      model = pick[1];
      write('  model ' + s.bold(safe(model)) + s.dim('  (for the next tasks in this session)') + '\n');
      return;
    }
    // /login and /settings (the person's own choices; the AI has no tool for either) ---- Review M2: the whole rest of
    // the line is read; more than one word is refused with the usage line, never sent as a task (a key typed after the
    // provider must never reach the model, the history or the session's turns).
    const loginCmd = /^\/login(?:\s+(.*))?$/s.exec(task);
    if (loginCmd) {
      const loginWords = (loginCmd[1] ?? '').trim().split(/\s+/).filter(Boolean);
      if (loginWords.length > 1) { write('  ' + s.bold('✗') + ' usage: /login [provider]  (one word: sarvam, anthropic or openai; the key is typed hidden after)' + '\n'); return; }
      loginCmd[1] = loginWords[0];
      if (!login) { write(s.dim('  /login is not available here') + '\n'); return; }
      // The key is typed at a hidden prompt: a pipe or script has none (and must never echo it), so it is refused there.
      if (!box) { write('  ' + s.bold('✗') + ' /login needs a terminal (the key is typed hidden); in a script: scarloop login <provider> with the key on stdin' + '\n'); return; }
      const now = await login.status();
      let provider = loginCmd[1];
      if (provider === undefined) {
        const items = now.providers.map((p) => ({ label: p.label, id: p.id, current: p.id === now.provider, detail: p.keyStored ? '(key stored)' : '' }));
        const chosen = await box.pick('choose the model provider', items, Math.max(0, items.findIndex((x) => x.current)));
        if (!chosen) { write(s.dim('  provider unchanged: ' + safe(now.label)) + '\n'); return; }
        provider = chosen.id;
      }
      const info0 = now.providers.find((p) => p.id === provider);
      if (!info0) { write('  ' + s.bold('✗') + ' choose sarvam, anthropic or openai' + '\n'); return; }
      let baseUrl;
      let ids;
      if (provider === 'openai') {
        baseUrl = await box.ask('the endpoint\'s base URL (it serves /chat/completions), e.g. https://host/v1' + (now.endpoint ? ' · enter keeps ' + safe(now.endpoint.host) : ''));
        if (baseUrl === null) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
        if (baseUrl === '' && now.endpoint) baseUrl = now.endpoint.baseUrl;
        ids = await box.ask('its model ids, separated by spaces (the first is the default)' + (now.endpoint ? ' · enter keeps ' + safe(now.endpoint.models.join(' ')).slice(0, 60) : ''));
        if (ids === null) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
        if (ids === '' && now.endpoint) ids = now.endpoint.models.join(' ');
      }
      const key = await box.ask('the ' + info0.label + ' API key (' + info0.keyName + ')' + (info0.keyStored ? ' · enter keeps the stored one' : ''), { hidden: true });
      if (key === null) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
      let r;
      try { r = await login.save({ provider, key, baseUrl, models: ids }); } catch (error) { write('  ' + s.bold('✗') + ' ' + safe(String(error?.message ?? error)).slice(0, 200) + s.dim('  (nothing changed)') + '\n'); return; }
      // A model chosen with /model belongs to the provider it came from.
      model = null;
      write('  ' + (r.keyConfirmed && r.settingsConfirmed ? '✓' : s.bold('✗')) + ' provider ' + s.bold(safe(r.label)) + (r.model ? ' · model ' + safe(r.model) : '') + s.dim('  (from the next task)') + '\n'
        + s.dim('      key ' + (r.keyStored ? 'stored in the keychain, read back ' + (r.keyConfirmed ? 'confirmed' : 'NOT confirmed') : 'kept (already in the ' + (r.keyInEnv ? 'environment' : 'keychain') + ')') + ' · provider saved, read back ' + (r.settingsConfirmed ? 'confirmed' : 'NOT confirmed')
          + (r.droppedDefault ? ' · default model ' + safe(r.droppedDefault) + ' cleared (not served here)' : '')) + '\n');
      return;
    }
    // /connect <url>: any OpenAI-compatible server. Its models are asked for BEFORE anything is saved (connect.mjs).
    // Review M2: the rest of the line is parsed as the CLI's arguments ([url|agent] [--model <id>], parseConnect); anything
    // else is refused with the usage line and never becomes a task (the words are not repeated: they may hold a key).
    // /acp [agent] [model]: the agents of the Agent Client Protocol on this computer, and the models of the one you choose.
    const acpCmd = /^\/acp(?:\s+(.*))?$/s.exec(task);
    if (acpCmd) {
      const words = (acpCmd[1] ?? '').trim().split(/\s+/).filter(Boolean);
      if (!connect) { write(s.dim('  /acp is not available here') + '\n'); return; }
      if (!box) { write('  ' + s.bold('✗') + ' /acp needs a terminal (you choose there); in a script: scarloop connect <agent> --model <id>' + '\n'); return; }
      if (words.length > 2 || (words.length && !connect.isAgent(words[0].toLowerCase()))) { write('  ' + s.bold('✗') + ' usage: /acp [agent] [model]' + s.dim('  (agents: ' + OFFER_ORDER.join(', ') + ')') + '\n'); return; }
      let name = words[0]?.toLowerCase();
      const ready = (n) => agentReadiness(n, env, findCommand);
      if (name === undefined) {
        const about = (n) => {
          const r = ready(n);
          if (r === 'absent') return 'not on this computer';
          if (r === 'needs_adapter') return 'here, but its connector is missing: choose it to see how to add it';
          return (isConnected(n) ? 'connected' : 'not connected') + ' · ' + (connect.canBeModel(n) ? (isConnected(n) && agentModelNow() ? 'model: ' + safe(agentModelNow()) + ', choose it to switch' : 'choose it to pick its model') : 'whole tasks only; it cannot be Scarloop\'s model yet');
        };
        const items = OFFER_ORDER.map((n) => ({ label: agentLabelOf(n), id: n, detail: about(n), current: connect.canBeModel(n) && ready(n) === 'ready' && runsOnClaude() }));
        const chosen = await box.pick('connect which agent to Scarloop?', items, Math.max(0, items.findIndex((x) => x.current)));
        if (!chosen) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
        name = chosen.id;
      }
      const label = agentLabelOf(name);
      const state = ready(name);
      if (state !== 'ready') {
        const pkg = Object.hasOwn(ADAPTER_PACKAGE, name) ? ADAPTER_PACKAGE[name] : null;
        write('  ' + s.bold('✗') + ' ' + (state === 'needs_adapter' && pkg ? label + ' is here, but its connector is not. Add it once, then /acp ' + name + ':\n      npm install -g ' + pkg : label + ' is not on this computer. Install it and sign in to it, then /acp ' + name) + '\n' + s.dim('      nothing changed') + '\n');
        return;
      }
      if (!connect.canBeModel(name)) {
        write('  ' + label + ' cannot be the model for Scarloop\'s own tasks yet: only Claude Code has passed that check.\n');
        const whole = await box.pick('let ' + safe(label) + ' take your whole tasks instead?', [
          { label: 'yes', id: true, detail: 'every task you type goes to ' + safe(label) + ', until /agent scarloop' },
          { label: 'not now', id: false, detail: 'nothing changes' },
        ]);
        if (whole?.id !== true) { write(s.dim('  nothing changed') + '\n'); return; }
        await handle('/agent ' + name);
        return;
      }
      // Two ways to use Claude, said plainly. A model on the line, as before, is Scarloop's own model.
      if (words[1] === undefined) {
        const how = [
          { id: 'model', label: 'as Scarloop\'s model', detail: 'Scarloop does the work with its own tools; Claude\'s own tools are off', current: agentChoice === 'scarloop' && runsOnClaude() },
          { id: 'whole', label: 'the full ' + safe(label), detail: 'it does your whole tasks itself, with its own tools', current: agentChoice === name },
        ];
        const way = await box.pick('how should ' + safe(label) + ' work here?', how, Math.max(0, how.findIndex((x) => x.current)));
        if (!way) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
        if (way.id === 'whole') { await handle('/agent ' + name); return; }
        if (agentChoice !== 'scarloop') await handle('/agent scarloop');
      }
      await connectAgent(name, words[1] ?? null);
      return;
    }
    const connectCmd = /^\/connect(?:\s+(.*))?$/s.exec(task);
    if (connectCmd) {
      const connectWords = (connectCmd[1] ?? '').trim().split(/\s+/).filter(Boolean);
      const parsed = connectWords.length ? parseConnect(connectWords) : { target: undefined, model: null, envKey: false };
      if (parsed.error) { write('  ' + s.bold('✗') + ' usage: /connect [url|agent] [--model <id>] [--env-key]  (the key is typed hidden after, never on the line)' + '\n'); return; }
      if (!connect) { write(s.dim('  /connect is not available here') + '\n'); return; }
      // The key is typed at a hidden prompt: a pipe or script has none, so it is refused there (as /login is).
      if (!box) { write('  ' + s.bold('✗') + ' /connect needs a terminal (you pick and type there); in a script: scarloop connect <url|agent>' + '\n'); return; }
      let url = parsed.target;
      const wanted = parsed.model;
      if (url === undefined) {
        // One list: the agents found on this computer, then a model server by its address.
        const found = connect.agents().filter((a) => a.installed);
        const items = [...found.map((a) => ({ label: safe(a.label), id: a.name, detail: '(on this computer)' })), { label: 'an OpenAI-compatible server (URL)', id: null, detail: '(e.g. a free open model)' }];
        const chosen = await box.pick('connect to', items, 0);
        if (!chosen) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
        if (chosen.id) url = chosen.id;
        else {
          url = await box.ask('the server\'s address (https://…; it serves /v1/models and /v1/chat/completions)');
          if (url === null || url === '') { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
        }
      }
      if (connect.isAgent(url)) { await connectAgent(url, wanted); return; }
      const u = connect.checkUrl(url);
      if (u.error) { write('  ' + s.bold('✗') + ' ' + safe(u.error) + s.dim('  (nothing changed)') + '\n'); return; }
      const typed = await box.ask('the server\'s API key (hidden; press enter if it has none)', { hidden: true });
      if (typed === null) { write(s.dim('  cancelled: nothing changed') + '\n'); return; }
      const { key, note, error: keyError } = connect.keyHere ? await connect.keyHere(keyOf(typed), u.url, parsed.envKey) : { key: keyOf(typed) };
      if (keyError) { write('  ' + s.bold('✗') + ' ' + safe(keyError) + s.dim('  (nothing changed)') + '\n'); return; }
      write(s.dim('  asking ' + safe(hostOfUrl(u.url)) + ' which models it serves…') + '\n');
      const d = await connect.discover(u.url, key);
      if (d.error) { write('  ' + s.bold('✗') + ' ' + safe(d.error).slice(0, 400) + (note ? '. ' + safe(note) : '') + s.dim('  (nothing was saved)') + '\n'); return; }
      let chosen = d.models[0];
      if (wanted !== null) {
        // As the CLI: --model must be one the server serves; then there is no picker.
        if (!d.models.includes(wanted)) { write('  ' + s.bold('✗') + ' ' + safe(hostOfUrl(d.baseUrl)) + ' does not serve ' + safe(wanted) + ' (it serves: ' + safe(d.models.join(', ')) + ')' + s.dim('  (nothing was saved)') + '\n'); return; }
        chosen = wanted;
      } else if (d.models.length > 1) {
        const pickd = await box.pick('choose the default model (the server serves ' + d.models.length + ')', d.models.map((m) => ({ label: safe(m) })), 0);
        if (!pickd) { write(s.dim('  cancelled: nothing was saved') + '\n'); return; }
        chosen = d.models.find((m) => safe(m) === pickd.label) ?? chosen;
      }
      let r;
      try { r = await connect.save({ key, baseUrl: d.baseUrl, models: d.models, chosen }); } catch (error) { write('  ' + s.bold('✗') + ' ' + safe(String(error?.message ?? error)).slice(0, 200) + s.dim('  (nothing changed)') + '\n'); return; }
      // A model chosen with /model belongs to the provider it came from (as after /login).
      model = null;
      modelOpened = r.model ?? null;
      const [head, ...rest] = connectedLines(r);
      write('  ' + (r.keyConfirmed && r.settingsConfirmed ? '✓ ' : s.bold('✗') + ' ') + safe(head) + '\n' + [...rest, ...(note ? [note] : [])].map((l) => s.dim('      ' + safe(l)) + '\n').join(''));
      return;
    }
    const mcpCmd = /^\/mcp(?:\s+(.*))?$/.exec(task);
    if (mcpCmd) {
      const m = /^login\s+([a-z0-9][a-z0-9-]{0,23})$/.exec((mcpCmd[1] ?? '').trim());
      if (!m || !mcp) { write(s.dim('  /mcp login <name> signs in to a remote MCP server (scarloop mcp list shows them)') + '\n'); return; }
      write(s.dim('  signing in to ' + m[1] + '…') + '\n');
      try {
        const r = await mcp.login(m[1], (line) => write(String(line).split('\n').map((l) => '  ' + safe(l)).join('\n') + '\n'));
        write('  ' + (r.code === 0 ? '✓ ' : s.bold('✗') + ' ') + safe(r.stdout.trim() || r.stderr.trim()) + '\n');
      } catch (error) {
        write('  ' + s.bold('✗') + ' ' + safe(String(error?.message ?? error)).slice(0, 200) + s.dim('  (nothing changed)') + '\n');
      }
      return;
    }
    const settingsCmd = /^\/settings(?:\s+(.+))?$/.exec(task);
    if (settingsCmd) {
      if (!modelSettings) { write(s.dim('  /settings is not available here') + '\n'); return; }
      if (settingsCmd[1] === undefined) {
        const rows = await modelSettings.lines();
        write('\n' + rows.map(([k, v]) => '  ' + s.bold(k.padEnd(16)) + safe(v)).join('\n') + '\n' + s.dim('  /settings model <id>|default · compact <N> · context <model> <tokens>|off · /login changes the provider') + '\n\n');
        return;
      }
      const r = await modelSettings.apply(settingsCmd[1].trim().split(/\s+/));
      write('  ' + (r.ok ? '✓ ' : s.bold('✗') + ' ') + safe(r.line) + '\n');
      return;
    }
    if (task === '/exit' || task === '/quit') { if (box) box.close(); else rl.close(); return; }
    if (task === '/help') {
      // m10: your own commands and the project's under their own headings.
      const all = commands && commandsOn() ? listed().commands : [];
      const lineOf = (c) => '  /' + safe(c.name) + '  ' + safe(c.description || c.path);
      write(helpText(mode, all.filter((c) => c.scope === 'home').map(lineOf), all.filter((c) => c.scope !== 'home').map(lineOf), box ? cols() : null) + '\n');
      return;
    }
    if (task === '/clear') { if (box) fresh(); else write('\u001b[2J\u001b[H'); return; }
    if (task === '/accounts') {
      // 3.7: the emails, their kinds and known accounts (read only; <scarloop home> is where settings.json is).
      const home = accountsHome ?? (typeof settings?.file === 'string' ? dirname(settings.file) : null);
      if (!home) { write(s.dim('  /accounts is not available here') + '\n'); return; }
      let lines;
      try { lines = listingLines(accountsStore(home).listing()); } catch (e) { lines = ['accounts.json is refused: ' + String(e?.message ?? e).slice(0, 160)]; }
      write('\n' + lines.map((l) => (l.startsWith('  ') ? '  ' + safe(l.trim()) : '  ' + s.dim(safe(l)))).join('\n') + '\n\n');
      return;
    }
    // /signup <service> and /screens (the mini screens run beside the chat) ----
    const signupCmd = /^\/signup(?:\s+(.*))?$/.exec(task);
    if (signupCmd) {
      const home = accountsHome ?? (typeof settings?.file === 'string' ? dirname(settings.file) : null);
      if (!home) { write(s.dim('  /signup is not available here') + '\n'); return; }
      // The picker and every irreversible press need the person's Enter: a pipe or script has no one to ask.
      if (!box) { write('  ' + s.bold('✗') + ' /signup needs a terminal (you confirm with Enter); in a script nothing is signed up' + '\n'); return; }
      const args = (signupCmd[1] ?? '').trim().split(/\s+/).filter(Boolean);
      const say = (line) => write('  ' + safe(line) + '\n');
      const io = {
        ask: (q) => box.ask(q),
        say,
        confirm: async (text) => (await box.ask(text + ' · Enter submits, Esc refuses')) === '',
      };
      let r;
      try {
        r = await runSignup({ args, home, manager: screensOf(), io, loadRuntime: signup?.loadRuntime ?? (() => import(new URL('../dist/runtime.mjs', import.meta.url).href)) });
      } catch (error) {
        write('  ' + s.bold('✗') + ' ' + safe(String(error?.message ?? error)).slice(0, 200) + s.dim('  (nothing was started)') + '\n');
        return;
      }
      if (!r.started) { write(r.lines.map((l) => '  ' + s.dim(safe(l))).join('\n') + '\n'); return; }
      write(s.dim('  screen ' + r.started.n + ' runs beside the chat; /screens lists the screens') + '\n');
      screensLive();
      return;
    }
    const screensCmd = /^\/screens(?:\s+stop\s+(\d+))?$/.exec(task);
    if (screensCmd) {
      if (screensCmd[1] !== undefined) {
        const ok = screens?.stop(Number(screensCmd[1])) ?? false;
        write((ok ? '  stopping screen ' + screensCmd[1] : s.dim('  no running screen ' + screensCmd[1])) + '\n');
        return;
      }
      const lines = screens ? screens.lines() : ['no screens yet: /signup <service> opens one'];
      write('\n' + lines.map((l) => (l.startsWith('  ') ? '  ' + safe(l.trim()) : '  ' + s.dim(safe(l)))).join('\n') + '\n');
      // §11: a fresh link (the old one works once) and, where the terminal shows images, a thumbnail each.
      const link = output.isTTY ? tiles?.link() ?? null : null;
      if (link) write('  ' + tilesLinkLine(link) + '\n');
      const proto = output.isTTY && env.SCARLOOP_PLAIN !== '1' ? imageProtocol(env) : null;
      if (proto && tiles) {
        for (const t of await tiles.thumbnails(proto)) write('  screen ' + t.n + '\n  ' + t.escape + '\n');
      }
      write('\n');
      return;
    }
    if (task === '/history') {
      if (turns.length === 0) { write(s.dim('  nothing yet in this session') + '\n'); return; }
      write('\n' + turns.map((t, n) => '  ' + s.dim(String(n + 1).padStart(2)) + '  ' + (t.state === 'VERIFIED' || t.state === 'NO_EFFECTS' ? '✓' : '✗') + ' ' + safe(t.task).slice(0, 70)).join('\n') + '\n\n');
      return;
    }
    const eff = /^\/effort(?: (\S+))?$/.exec(task);
    if (eff) {
      const onAcp = runsOnClaude();
      if (eff[1] === 'status') {
        const seen = last?.body?.acp?.effort;
        write('  effort ' + s.bold(effort ?? 'auto') + s.dim(effort ? '  (pinned for the next tasks)' : '  (the model\'s own)') + (seen?.current ? s.dim('  · the last run reported ' + safe(seen.current) + ' in force') : '') + '\n');
        return;
      }
      if (!onAcp) { write(s.dim('  /effort sets how hard acp:claude thinks; this model has no effort setting here (/model acp:claude)') + '\n'); return; }
      let chosen = eff[1];
      if (chosen === undefined) {
        if (!box || !effortLevels) { write(s.dim('  /effort <level>: ' + EFFORT_WORDS.join(', ')) + '\n'); return; }
        write(s.dim('  reading the levels the model offers…') + '\n');
        const r = await effortLevels();
        const levels = r.status === 200 && Array.isArray(r.body?.levels) ? r.body.levels.map(String).filter((l) => EFFORT_WORDS.includes(l) && l !== 'default') : [];
        if (!levels.length) write(s.dim('  levels unavailable: ' + safe(r.body?.unavailable ?? 'the harness did not answer') + ' (only "auto" can be chosen from a list)') + '\n');
        const items = [{ label: 'auto', detail: 'the model\'s own', current: effort === null }, ...levels.map((l) => ({ label: l, current: effort === l }))];
        const pickd = await box.pick('choose how hard the model thinks (from the next task)', items, Math.max(0, items.findIndex((x) => x.current)));
        if (!pickd) { write(s.dim('  effort unchanged: ' + (effort ?? 'auto')) + '\n'); return; }
        chosen = pickd.label;
      }
      if (!EFFORT_WORDS.includes(chosen)) { write('  ' + s.bold('✗') + ' not an effort level: ' + safe(chosen).slice(0, 20) + s.dim('  (' + EFFORT_WORDS.join(', ') + ')') + '\n'); return; }
      if (chosen === 'auto' || chosen === 'default') { effort = null; write('  effort ' + s.bold('auto') + s.dim('  (the model\'s own, from the next task)') + '\n'); return; }
      // The model's own list decides, when it is known: a level it does not offer is refused here with that list.
      if (effortLevels) {
        const r = await effortLevels();
        const levels = r.status === 200 && Array.isArray(r.body?.levels) ? r.body.levels.map(String) : [];
        if (levels.length && !levels.includes(chosen)) { write('  ' + s.bold('✗') + ' this model offers no effort "' + safe(chosen) + '"' + s.dim('  (it offers: ' + levels.map(safe).join(', ') + ')') + '\n'); return; }
      }
      effort = chosen;
      write('  effort ' + s.bold(chosen) + s.dim('  (from the next task; the run is refused if the model does not report it in force)') + '\n');
      return;
    }
    // A bare "/" where there is no menu to open (a pipe, a script): the whole list, as /help would, one line each.
    if (task === '/') { write('\n' + commandListLines().join('\n') + '\n\n'); return; }
    if (task === '/status') {
      const total = turns.reduce((n, t) => n + (t.tokens ?? 0), 0);
      let saved = {};
      try { saved = settings?.load?.() ?? {}; } catch { saved = {}; }
      const iw = env?.SCARLOOP_INSTRUCTIONS_WALK;
      const rows = [['agent', agentChoice === 'scarloop' ? 'scarloop (Scarloop\'s own)' : agentChoice === 'auto' ? 'auto (the router picks one for each task)' : agentTag(agentChoice) + ' (outside agent)'], ['model', (runsOnClaude() ? 'Claude Code · ' + (saved.acpModel ?? 'its own default') + ' · ' : '') + (model ?? saved.defaultModel ?? info.model ?? 'the default')], ['effort', effort ?? (last?.body?.acp?.effort?.current ? last.body.acp.effort.current + ' (the model\'s own)' : 'auto (the model\'s own)')], ['mode', RUN_MODE_LABEL[runMode]], ['front door', saved.frontDoor === 'off' ? 'off' : 'on'],
        ['rules line', saved.rulesLine === 'off' ? 'off' : 'on'], ['memory pick', saved.memoryPick === 'off' ? 'off' : 'on'],
        // m9: the instructions walk in force (SCARLOOP_INSTRUCTIONS_WALK outranks the saved value) and what the last
        // task used.
        ['instr. walk', (iw === 'on' || iw === 'off' ? iw + ' (SCARLOOP_INSTRUCTIONS_WALK)' : saved.instructionsWalk === 'off' ? 'off' : 'on') + (last?.body?.instructionsWalk ? ', last task ' + last.body.instructionsWalk : '')],
        // The custom commands switch in force (SCARLOOP_COMMANDS outranks the saved value).
        ['commands', env?.SCARLOOP_COMMANDS === 'on' || env?.SCARLOOP_COMMANDS === 'off' ? env.SCARLOOP_COMMANDS + ' (SCARLOOP_COMMANDS)' : saved.commands === 'off' ? 'off' : 'on'],
        // The agent files switch in force (SCARLOOP_AGENT_FILES outranks the saved value).
        ['agent files', env?.SCARLOOP_AGENT_FILES === 'on' || env?.SCARLOOP_AGENT_FILES === 'off' ? env.SCARLOOP_AGENT_FILES + ' (SCARLOOP_AGENT_FILES)' : saved.agentFiles === 'off' ? 'off' : 'on'],
        // The act rule's switch in force (SCARLOOP_ACT_RULE=shadow watches only; `on` is not available yet and reads as
        // off).
        ['act rule', env?.SCARLOOP_ACT_RULE === 'shadow' ? 'shadow (SCARLOOP_ACT_RULE): watches, changes nothing' : 'off'],
        ['goal', openObjective() ?? 'none'], ['session', (session?.id ? String(session.id).slice(0, 8) + ', ' : '') + turns.length + (turns.length === 1 ? ' task' : ' tasks') + ', ' + total.toLocaleString('en-US') + ' tokens'],
        ...(contextNote ? [['context', contextNote.replace(/^context /, '')]] : [])];
      write('\n' + rows.map(([k, v]) => '  ' + s.bold(k.padEnd(12)) + safe(v)).join('\n') + '\n\n');
      return;
    }
    if (task === '/copy') {
      const text = typeof last?.body?.answer === 'string' ? splitAnswer(last.body.answer).body : '';
      if (!text) { write(s.dim('  nothing to copy yet: /copy copies the last answer') + '\n'); return; }
      // OSC 52: the terminal puts the text on the clipboard. A pipe has no terminal to ask, so it just says so.
      if (output.isTTY) { output.write('\u001b]52;c;' + Buffer.from(text).toString('base64') + '\u0007'); write('  ✓ copied the last answer (' + text.length.toLocaleString('en-US') + ' characters)' + s.dim('  (if nothing was copied your terminal does not allow it)') + '\n'); }
      else write(s.dim('  no clipboard here: the last answer is above') + '\n');
      return;
    }
    if (task === '/plan' || task === '/plan off') {
      runMode = task === '/plan' ? 'read' : 'auto';
      write('  ' + RUN_MODE_LABEL[runMode] + s.dim(runMode === 'read' ? '  (shift+tab or /plan off changes it)' : '') + '\n');
      box?.show();
      return;
    }
    if (task === '/cost') {
      const total = turns.reduce((n, t) => n + (t.tokens ?? 0), 0);
      write('\n  ' + total.toLocaleString('en-US') + ' tokens in ' + turns.length + (turns.length === 1 ? ' task' : ' tasks') + s.dim('  (the model\'s own count)') + '\n\n');
      return;
    }
    if (task === '/lessons') {
      const all = lessons?.load() ?? [];
      if (all.length === 0) { write(s.dim('  no lessons yet: /refine after a task that went wrong') + '\n'); return; }
      write('\n' + all.map((l, n) => '  ' + s.dim(String(n + 1).padStart(2)) + '  ' + safe(l.text) + s.dim(`  (problems ${l.proof?.before} → ${l.proof?.after}, proven by ${l.proof?.replayRunIds?.length ?? 1} replays${l.origin === 'practice' ? '; from practice: used in practice only, never in your own runs' : '; ' + safe(scopeWords(l))})`)).join('\n') + '\n\n');
      return;
    }
    if (task === '/rules') {
      if (!rules) { write(s.dim('  /rules needs a project folder') + '\n'); return; }
      const kept = rules.kept();
      const waiting = rules.candidates();
      if (!kept.length) write(s.dim('  no kept rules yet: a rule is kept after it is part of proven goals in ' + 2 + ' runs') + '\n');
      else write('\n' + kept.map((k, n) => '  ' + s.dim(String(n + 1).padStart(2)) + '  ' + s.bold(safe(k.name)) + s.dim('  (proven in ' + k.provenRuns.length + ' runs)') + '\n'
        + String(k.readBack).split('\n').map((l) => '      ' + s.dim(safe(l))).join('\n')).join('\n') + '\n');
      if (waiting.length) write(s.dim('  ' + waiting.length + (waiting.length === 1 ? ' rule is' : ' rules are') + ' waiting for another proven run: ' + waiting.slice(0, 8).map((c) => safe(c.name)).join(', ')) + '\n');
      write('\n');
      return;
    }
    // /remember and /memory (the person's own memory; the AI has no tool for any of these) ----
    const rememberCmd = /^\/remember(?:\s+([\s\S]*))?$/.exec(task);
    if (rememberCmd) {
      const words = (rememberCmd[1] ?? '').trim();
      if (!words) { write(s.dim('  /remember <words> saves your own words, e.g. /remember on Sundays the shop closes at 7 pm') + '\n'); return; }
      // The prompt IS the task (no earlier messages around it), so the door's short-follow-up skip cannot fire and the
      // door reads it as a request to remember; the quote is checked word for word against exactly this text.
      const said = 'remember: ' + words;
      await runLive(said, (onEvent) => runTask(said, onEvent, { task: said, ...(output.isTTY ? { session: 'repl' } : {}), ...(model ? { model } : {}), ...(runMode !== 'auto' ? { mode: runMode } : {}) }));
      return;
    }
    const memoryCmd = /^\/memory(?:\s+([\s\S]*))?$/.exec(task);
    if (memoryCmd) { await memoryCommand((memoryCmd[1] ?? '').trim()); return; }
    if (task === '/tools') {
      if (!tools) { write(s.dim('  /tools needs a project folder') + '\n'); return; }
      const kept = tools.kept();
      const proposed = tools.proposals();
      if (!kept.length) write(s.dim('  no learned tools yet: a tool is kept when its steps show up in 3 runs whose goal was proven and it passes a held-out replay') + '\n');
      else write('\n' + kept.map(({ row, proof }, n) => '  ' + s.dim(String(n + 1).padStart(2)) + '  ' + s.bold('learned__' + safe(row.name)) + s.dim('  (v' + row.version + ', held-out ' + row.heldoutPassed + '/' + row.heldoutCases
        + (proof ? ', learned from ' + proof.trainingRunIds.length + ' runs by ' + (proof.learner === 'model' ? 'the AI\'s own proposal' : 'the built-in learner') : '') + ', ' + safe(row.spec.riskClass) + ')') + '\n'
        + '      ' + s.dim(safe(row.spec.description)) + '\n      ' + s.dim('steps: ' + row.spec.steps.map((x) => safe(x.tool.replace('_', '.'))).join(' → '))).join('\n') + '\n');
      if (proposed.length) write(s.dim('  ' + proposed.length + (proposed.length === 1 ? ' tool the AI proposed is' : ' tools the AI proposed are') + ' waiting for proof: ' + proposed.slice(0, 8).map((p) => safe(p.spec.name)).join(', ')) + '\n');
      write('\n');
      return;
    }
    if (task === '/skills') {
      if (!skills) { write(s.dim('  /skills is not available here') + '\n'); return; }
      write('\n' + skills().map((l) => '  ' + safe(l)).join('\n') + '\n' + s.dim('  review one with: scarloop skills trust <name> read|write') + '\n\n');
      return;
    }
    if (task === '/commands') {
      if (!commands) write(s.dim('  /commands is not available here') + '\n');
      else if (!commandsOn()) write(s.dim('  custom commands are off: /settings commands on') + '\n');
      else write('\n' + commandLines(listed()).map((l) => '  ' + safe(l)).join('\n') + '\n\n');
      return;
    }
    if (task === '/subagents') {
      const lister = typeof subagents?.list === 'function' ? subagents.list : null;
      if (!lister) write(s.dim('  /subagents is not available here') + '\n');
      else if (!agentFilesOn()) write(s.dim('  agent files are off: /settings agent-files on') + '\n');
      // listAgents never throws: every problem is a line.
      else write('\n' + agentLines(lister(), {}).map((l) => '  ' + safeText(l)).join('\n') + '\n\n');
      return;
    }
    if (task === '/improve') {
      const all = improve?.recent(15) ?? [];
      if (!all.length) { write(s.dim('  no decisions yet: rules, lessons and tools are judged after proven runs and /refine') + '\n'); return; }
      write('\n' + all.map((v) => '  ' + (v.kept ? '✓ kept ' : s.dim('✗ not kept ')) + safe(v.kind) + ' ' + s.bold(safe(String(v.name).slice(0, 60)))
        + s.dim(v.kept ? `  (held-out ${v.heldOut?.passed}/${v.heldOut?.cases})` : `  — at ${safe(v.stage)}: ${safe(String(v.why ?? '').slice(0, 140))}`)).join('\n') + '\n\n');
      return;
    }
    const forgetTool = /^\/forget-tool (\d+)$/.exec(task);
    if (forgetTool) { write((tools?.remove(Number(forgetTool[1])) ? '  removed tool ' + forgetTool[1] : s.dim('  no tool ' + forgetTool[1])) + '\n'); return; }
    const forgetRule = /^\/forget-rule (\d+)$/.exec(task);
    if (forgetRule) { write((rules?.remove(Number(forgetRule[1])) ? '  removed rule ' + forgetRule[1] : s.dim('  no rule ' + forgetRule[1])) + '\n'); return; }
    const forget = /^\/forget (\d+)$/.exec(task);
    if (forget) { write((lessons?.remove(Number(forget[1])) ? '  removed lesson ' + forget[1] : s.dim('  no lesson ' + forget[1])) + '\n'); return; }
    if (task === '/refine') {
      if (!refine) { write(s.dim('  /refine is not available here') + '\n'); return; }
      const live = spinner();
      live.set('reading what went wrong, proposing lessons, replaying each one');
      let r;
      try { r = await refine(turns.map((t) => ({ task: t.task, runId: t.runId }))); } finally { live.stop(); }
      if (r.status !== 200) { write('  ' + s.bold('✗') + ' refine refused (' + r.status + '): ' + safe(r.body?.error ?? '') + '\n'); return; }
      const b = r.body;
      write('\n' + s.bold('refine') + '\n');
      if (b.note) write('  ' + s.dim(safe(b.note)) + '\n');
      for (const k of b.kept ?? []) write('  ✓ kept: ' + safe(k.text) + s.dim(`  (${k.proof.replayRunIds?.length ?? 1} replays: problems ${k.proof.before} → ${k.proof.after})`) + '\n');
      for (const x of b.refused ?? []) write('  ' + s.bold('✗') + ' not kept: ' + safe(x.lesson) + s.dim('  — ' + safe(x.why)) + '\n');
      write('\n');
      return;
    }
    const drill = /^\/practice(?: (\d+))?$/.exec(task);
    if (drill) {
      // Tasks the AI proposes and solves in throw-away folders; only code's score and /refine's checks count.
      if (!practice) { write(s.dim('  /practice is not available here') + '\n'); return; }
      const n = drill[1] === undefined ? undefined : Number(drill[1]);
      if (n !== undefined && (n < 1 || n > MAX_PRACTICE)) { write(s.dim('  /practice takes 1 to ' + MAX_PRACTICE) + '\n'); return; }
      const live = spinner();
      live.set('proposing practice tasks, solving each in a throw-away folder, running its test');
      let r;
      try { r = await practice(n); } finally { live.stop(); }
      if (r.status !== 200) { write('  ' + s.bold('✗') + ' practice refused (' + r.status + '): ' + safe(r.body?.error ?? '') + '\n'); return; }
      write('\n' + s.bold('practice') + '\n' + practiceLines(r.body).map((l) => safe(l)).join('\n') + '\n\n');
      return;
    }
    if (task === '/world') {
      // Prediction accuracy over this session. Confident predictions only count toward accuracy; a low-confidence one
      // is counted but was never shown to the AI.
      const w = worldReport(turns);
      if (w.predicted + w.unpredicted === 0) { write(s.dim('  no predicted steps yet: the AI predicts each write, edit and command before it runs') + '\n'); return; }
      const pct = w.accuracy === null ? 'no confident predictions yet' : Math.round(w.accuracy * 100) + '% right (' + w.matched + ' of ' + w.confident + ' confident predictions)';
      write('\n' + s.bold('world') + '\n  ' + pct + '\n'
        + s.dim(`  ${w.lowConfidence} low-confidence (recorded, not shown to the AI) · ${w.unpredicted} steps without a prediction`) + '\n'
        + w.wrong.slice(-8).map(({ task: n, s: st }) => '  ' + s.bold('✗') + ' ' + s.dim('task ' + n) + ' ' + safe(st.tool) + ' ' + safe(st.label).slice(0, 50) + s.dim('  ' + safe(st.mismatches.map(mismatchText).join('; ')).slice(0, 140))).join('\n')
        + (w.wrong.length ? '\n' : '') + '\n');
      return;
    }
    if (task === '/checkpoints') {
      // The shadow history of this project, kept outside it (never in the project's own git).
      if (!checkpoints) { write(s.dim('  /checkpoints needs a project folder') + '\n'); return; }
      write('\n' + checkpointLines(checkpoints.list()).map((l) => '  ' + safe(l)).join('\n') + '\n' + s.dim('  /restore N puts the files back as they were before checkpoint N') + '\n\n');
      return;
    }
    const back = /^\/restore (\d+)$/.exec(task);
    if (back) {
      if (!checkpoints) { write(s.dim('  /restore needs a project folder') + '\n'); return; }
      let r;
      try { r = checkpoints.restore(Number(back[1])); } catch (error) { write('  ' + s.bold('✗') + ' not restored: ' + safe(error?.message ?? String(error)) + '\n'); return; }
      if (r.seq === null) { write(s.dim('  the files are already as they were before checkpoint ' + back[1]) + '\n'); return; }
      write('  ✓ restored to before checkpoint ' + back[1] + ': ' + r.files.map((f) => safe(f.path) + (f.to === null ? ' (removed)' : '')).join(', ')
        + s.dim('  (this is checkpoint ' + r.seq + '; /restore ' + r.seq + ' undoes it)') + '\n');
      return;
    }
    if (task === '/grants') {
      if (!grants) { write(s.dim('  /grants needs a project folder') + '\n'); return; }
      let r;
      try { r = await grants.list(); } catch (error) { write('  ' + s.bold('✗') + ' ' + safe(error?.message ?? String(error)) + '\n'); return; }
      write('\n' + grantLines(r).map((l) => '  ' + safe(l)).join('\n') + '\n' + s.dim('  /revoke-grant N stops remembering one; a rule still decides every command') + '\n\n');
      return;
    }
    const unGrant = /^\/revoke-grant (\d+)$/.exec(task);
    if (unGrant) {
      if (!grants) { write(s.dim('  /revoke-grant needs a project folder') + '\n'); return; }
      let g;
      try { g = await grants.revoke(Number(unGrant[1])); } catch (error) { write('  ' + s.bold('✗') + ' not revoked: ' + safe(error?.message ?? String(error)) + '\n'); return; }
      write('  ✓ revoked: ' + safe(Array.isArray(g.args) ? [g.command, ...g.args].join(' ') : g.command) + s.dim('  (asked again from now on)') + '\n');
      return;
    }
    if (task === '/audit') {
      const r = await audit();
      write('\n  ' + safe(r.stdout || r.stderr).trim() + '\n\n');
      return;
    }
    // /agent [name] ----
    const agentCmd = /^\/agent(?:\s+(\S+))?(?:\s+(\S+))?\s*$/.exec(task);
    if (agentCmd) {
      const want = agentCmd[1]?.toLowerCase();
      // A switch also becomes the default for new sessions (scarloop included) and marks the agent as offered.
      const keepDefault = (name) => {
        if (!settings) return;
        const seen = offersSeen();
        saveAgentSettings({ defaultAgent: name, agentOffersSeen: name === 'scarloop' || seen.includes(name) ? seen : [...seen, name] });
      };
      if (want === 'scarloop') { chooseAgent('scarloop'); write('  tasks now go to ' + s.bold('Scarloop') + s.dim('  (its own agent: a rule decides every step)') + '\n'); keepDefault('scarloop'); return; }
      if (agentCmd[2] !== undefined && want !== 'claude') { write('  ' + s.bold('✗') + ' usage: /agent [name], or /agent claude [model]' + s.dim('  (nothing changed)') + '\n'); return; }
      // auto: the router picks the agent and its model for each task (`scarloop agents run`), only among connected ones.
      if (want === 'auto' && router) {
        const can = () => usable().filter((n) => DEFAULT_AGENT_LIST.families.includes(n));
        if (!can().length && box && agentReadiness('claude', env, findCommand) === 'ready') await mayUse('claude');
        if (!can().length) { write('  ' + s.bold('✗') + ' the router can pick Claude Code or Antigravity, and neither is connected: /acp connects one' + s.dim('  (nothing changed)') + '\n'); return; }
        chooseAgent('auto');
        tell('  for each task the router now picks the agent and its model, and says why. It can pick: ' + s.bold(can().map((n) => safe(agentLabelOf(n))).join(', ')) + '\n'
          + s.dim('      a small change goes to a quick model, a big or risky one to the strongest · for this session · /agent scarloop switches back') + '\n');
        return;
      }
      if (want === 'auto') { write(s.dim('  auto (the router picks an agent for each task) is not available yet: nothing changed') + '\n'); return; }
      let r;
      try { r = acpAgents ? await acpAgents() : { status: 0 }; } catch { r = { status: 0 }; }
      if (r?.status !== 200 || !Array.isArray(r.body?.agents)) { write(s.dim('  the harness is not running (scarloop start): it lists the outside agents; nothing changed') + '\n'); return; }
      // Only the agents this CLI knows by name (ACP_AGENTS): a name picks one of those, never a command.
      const known = r.body.agents.filter((a) => typeof a?.name === 'string' && Object.hasOwn(ACP_AGENTS, a.name));
      const labelOf = (a) => (typeof a.label === 'string' && a.label ? a.label : agentLabelOf(a.name));
      const listing = () => {
        const cur = (n) => (agentChoice === n ? '● ' : '  ');
        const rows = ['  ' + cur('scarloop') + s.bold('scarloop') + '  ' + s.dim('Scarloop\'s own agent: a rule decides every step')];
        for (const a of known) {
          rows.push(a.installed === true ? '  ' + cur(a.name) + badgeOf(a.name) + ' ' + s.bold(safe(a.name)) + '  ' + safe(labelOf(a))
            : s.dim('    ' + safe(a.name) + '  ' + safe(labelOf(a)) + '  not installed'));
        }
        rows.push(router ? '  ' + cur('auto') + s.bold('auto') + '  ' + s.dim('the router picks the agent and its model for each task, and says why') : s.dim('    auto  the router picks one for each task  soon'));
        write('\n' + rows.join('\n') + '\n' + s.dim('  /agent <name> switches') + '\n\n');
      };
      if (want === undefined) { listing(); return; }
      const hit = known.find((a) => a.name.toLowerCase() === want && a.installed === true);
      if (!hit) {
        write('  ' + s.bold('✗') + ' ' + (known.some((a) => a.name.toLowerCase() === want) ? safe(want) + ' is not installed' : 'not an outside agent: ' + safe(want).slice(0, 32)) + s.dim('  (nothing changed)') + '\n');
        listing();
        return;
      }
      chooseAgent(hit.name);
      markConnected(hit.name);
      if (hit.name === 'claude') tell(s.dim('      this is the full Claude Code, with its own tools; to use Claude as Scarloop\'s model instead: /acp') + '\n');
      tell('  tasks now go to ' + s.bold(safe(labelOf(hit))) + '; each task starts a fresh session with it: earlier messages of this terminal session are not sent' + '\n');
      keepDefault(hit.name);
      // Its own model, from the live list of the person's sign-in (kept as the one choice both ways of using Claude read).
      if (hit.name === 'claude' && connect && (box || agentCmd[2] !== undefined)) {
        tell(s.dim('  asking Claude Code which models your sign-in has (no prompt is sent)…') + '\n');
        const a = await connect.checkAgent('claude');
        const problem = connect.agentProblem(a);
        if (problem) { write('  ' + s.bold('!') + ' its models could not be read: ' + safe(a.error ?? problem).slice(0, 200) + '\n'); return; }
        const chosen = await chooseAgentModel(a, 'claude', agentCmd[2] ?? null);
        if (chosen === undefined) return;
        const r2 = connect.saveAgent('claude', chosen, { asDefault: false });
        tell('  ' + (r2.ok ? '✓ ' : s.bold('✗') + ' ') + 'your tasks run on Claude Code · ' + s.bold(safe(chosen ?? 'its own default' + (a.current ? ' (' + a.current + ')' : ''))) + (r2.ok ? '' : s.dim('  (could not be saved)')) + '\n');
      }
      return;
    }
    // /team <goal>: `scarloop team` here. Claude splits the goal into pieces; you see who gets each and why, give the
    // checks and say yes; then the pieces run on the agents you connected.
    const teamCmd = /^\/team(?:\s+([\s\S]*))?$/.exec(task);
    if (teamCmd) {
      const words = (teamCmd[1] ?? '').trim();
      if (!team) { write(s.dim('  /team is not available here') + '\n'); return; }
      if (!box) { write('  ' + s.bold('✗') + ' /team needs a terminal (it asks before it runs); in a script: scarloop team --dry "<goal>"' + '\n'); return; }
      const flags = /^((?:--(?:dry|serial)\s+)*)([\s\S]*)$/.exec(words + ' ');
      const goalWords = flags[2].trim();
      if (!goalWords || goalWords.startsWith('--')) { write(s.dim('  /team <goal>: Claude splits it into pieces, you see who gets each one and why, then say yes  ·  /team --dry <goal> only plans') + '\n'); return; }
      if (!info.project) { write(s.dim('  a team works in a project folder: start scarloop in one') + '\n'); return; }
      if (agentReadiness('claude', env, findCommand) !== 'ready') { write('  ' + s.bold('✗') + ' a team is planned by your own Claude, and Claude Code is not ready on this computer: /acp claude shows what is missing' + '\n'); return; }
      if (!await mayUse('claude')) return;
      const stops = new Set();
      write(s.dim('  asking your Claude to split it into pieces…') + '\n');
      let r;
      try {
        r = await team({
          args: [...flags[1].trim().split(/\s+/).filter(Boolean), '--folder', info.project, goalWords], families: usable(), print: write, askYesNo,
          askTyped: async (question) => {
            if (!/^type yes/.test(question)) return (await box.ask(safe(question).replace(/:\s*$/, ''))) ?? '';
            const go = await box.pick('run the pieces now?', [{ label: 'not now', id: '', detail: 'nothing runs' }, { label: 'yes, run them', id: 'yes', detail: 'on the agents named above; esc stops them' }]);
            return go?.id ?? '';
          },
          onInterrupt: (fn) => { stops.add(fn); interruptHook = () => { for (const f of [...stops]) f(); }; return () => { stops.delete(fn); if (!stops.size) interruptHook = null; }; },
        });
      } catch (error) { r = { code: 1, stdout: '', stderr: String(error?.message ?? error).slice(0, 300) + '\n' }; } finally { interruptHook = null; }
      if (r.stdout) write(r.stdout.split('\n').map((l) => (l ? '  ' + safe(l) : l)).join('\n'));
      if (r.stderr) write('  ' + s.bold('✗') + ' ' + safe(r.stderr.replace(/^scarloop: /, '').trim()) + '\n');
      return;
    }
    if (task === '/agents') {
      // What the harness is running for you (in any terminal), idle sessions and saved ones.
      const r = agents ? await agents() : { stdout: '', stderr: '' };
      write('\n' + (safe(r.stdout || r.stderr).trim() || s.dim('  /agents is not available here')).split('\n').map((l) => '  ' + l).join('\n') + '\n\n');
      return;
    }
    // /goal, /gate, /forget-gate, /autonomous ----
    const goalCmd = /^\/goal(?:\s+([\s\S]+))?$/.exec(task);
    if (goalCmd) {
      const arg = goalCmd[1]?.trim() ?? '';
      const gates = goal?.gates ?? [];
      if (arg === '') {
        if (!goal?.objective && !gates.length) { write(s.dim('  no goal yet: /goal <objective> keeps one open across tasks; /gate <command> adds a check it must pass') + '\n'); return; }
        const st = goal?.objective ? (goal.state === 'done' ? 'done' + (goal.doneBy === 'gates' ? ' (every gate passed)' : ' (you marked it)') : goal.state === 'paused' ? 'paused' : 'open') : 'no objective';
        write('\n  ' + s.bold('goal') + '  ' + s.dim(st) + '\n' + (goal?.objective ? '  ' + safe(goal.objective).split('\n').join('\n  ') + '\n' : '')
          + (gates.length ? gates.map((g, n) => '  ' + s.dim(String(n + 1).padStart(2)) + '  gate  ' + safe(g)).join('\n') + '\n' : s.dim('  no gates: /gate <command> adds one (needed for /autonomous)') + '\n')
          + s.dim('  /autonomous limits: ' + limitsText({ ...AUTONOMOUS_DEFAULTS, ...(goal?.limits ?? {}) })) + '\n\n');
        return;
      }
      const at = new Date().toISOString();
      if (arg === 'pause' || arg === 'resume' || arg === 'done') {
        if (!goal?.objective) { write(s.dim('  no goal to ' + arg + ': /goal <objective> sets one') + '\n'); return; }
        const state = arg === 'pause' ? 'paused' : arg === 'resume' ? 'active' : 'done';
        keepGoal({ ...goal, state, ...(arg === 'done' ? { doneBy: 'you', doneAt: at } : {}) });
        write('  goal ' + (arg === 'pause' ? 'paused: tasks no longer carry it' : arg === 'resume' ? 'open again: every task carries it' : 'marked done by you') + '\n');
        return;
      }
      if (arg === 'clear') {
        keepGoal(null);
        write('  goal cleared (its gates too)\n');
        return;
      }
      if (arg.length > MAX_OBJECTIVE_CHARS) { write(s.dim('  a goal is at most ' + MAX_OBJECTIVE_CHARS + ' characters') + '\n'); return; }
      keepGoal({ objective: arg, state: 'active', gates, ...(goal?.limits ? { limits: goal.limits } : {}), setAt: at });
      write('  goal set: every task in this session carries it until it is done' + (gates.length ? s.dim('  (' + gates.length + (gates.length === 1 ? ' gate' : ' gates') + ' kept)') : s.dim('  · /gate <command> adds a check it must pass')) + '\n');
      return;
    }
    const gateCmd = /^\/gate(?:\s+([\s\S]+))?$/.exec(task);
    if (gateCmd) {
      const gates = goal?.gates ?? [];
      const command = gateCmd[1]?.trim() ?? '';
      if (command === '') {
        write(gates.length ? '\n' + gates.map((g, n) => '  ' + s.dim(String(n + 1).padStart(2)) + '  ' + safe(g)).join('\n') + '\n\n' : s.dim('  no gates: /gate <command> adds one, e.g. /gate npm test') + '\n');
        return;
      }
      if (command.includes('\n') || command.length > MAX_GATE_CHARS) { write(s.dim('  a gate is one command line of at most ' + MAX_GATE_CHARS + ' characters') + '\n'); return; }
      if (gates.length >= MAX_GATES) { write(s.dim('  at most ' + MAX_GATES + ' gates: /forget-gate N removes one') + '\n'); return; }
      keepGoal({ objective: goal?.objective ?? null, state: goal?.state ?? 'active', ...(goal ?? {}), gates: [...gates, command] });
      write('  gate ' + (gates.length + 1) + ' added: ' + safe(command) + s.dim('  (it runs through the gate and the sandbox like any command; a rule may refuse it)') + '\n');
      return;
    }
    const forgetGate = /^\/forget-gate (\d+)$/.exec(task);
    if (forgetGate) {
      const n = Number(forgetGate[1]);
      const gates = goal?.gates ?? [];
      if (n < 1 || n > gates.length) { write(s.dim('  no gate ' + n) + '\n'); return; }
      keepGoal({ ...goal, gates: gates.filter((_, i) => i !== n - 1) });
      write('  removed gate ' + n + '\n');
      return;
    }
    if (/^\/autonomous(\s|$)/.test(task)) {
      const limits = parseAutonomous(task, goal?.limits ?? {});
      if (limits.error) { write(s.dim('  ' + limits.error) + '\n'); return; }
      if (!openObjective()) { write(s.dim(goal?.state === 'paused' ? '  the goal is paused: /goal resume first' : goal?.state === 'done' ? '  the goal is done: /goal <objective> sets a new one' : '  /autonomous works on the goal: set one with /goal <objective>') + '\n'); return; }
      if (!(goal.gates ?? []).length) { write(s.dim('  /autonomous needs at least one gate (how it knows the goal is done): /gate <command>, e.g. /gate npm test') + '\n'); return; }
      if (!info.project) { write(s.dim('  /autonomous needs a project folder: its gates run there') + '\n'); return; }
      if (!session?.id) { write(s.dim('  /autonomous needs a saved session (start scarloop on a terminal)') + '\n'); return; }
      if (runMode !== 'auto') { write(s.dim('  /autonomous runs in full auto: shift+tab back to it first (a rule still decides every step)') + '\n'); return; }
      keepGoal({ ...goal, limits });
      write(s.dim('  autonomous: up to ' + limitsText(limits) + '; it ends when every gate passes or a limit is reached · esc stops it') + '\n');
      const objective = goal.objective;
      const record = recordNow();
      await runLive(task, (onEvent) => runTask(promptWithContext(history, 'work on the objective above.', objective, record), onEvent, {
        task, autonomous: { objective, gates: [...goal.gates], ...limits }, ...(model ? { model } : {}),
        timeoutMs: limits.maxWallClockMs + 120_000,
      }));
      return;
    }
    // /compact, /tree, /fork, /resume, /lessons history|rollback ----
    const compactCmd = /^\/compact(?:\s+at(?:\s+(\S+))?)?$/.exec(task);
    if (compactCmd) {
      if (/\sat\b/.test(task)) {
        const now = contextChars(turns, compactedThrough, CONTEXT_TURNS);
        if (compactCmd[1] === undefined) { write('  compacts by itself at ' + s.bold(compactAt() + '%') + s.dim('  · the session\'s context is now ' + shareOf(now) + '% (' + now.toLocaleString('en-US') + ' of ' + SESSION_CONTEXT_CHARS.toLocaleString('en-US') + ' characters)') + '\n'); return; }
        const n = /^\d{1,3}%?$/.test(compactCmd[1]) ? Number(compactCmd[1].replace('%', '')) : NaN;
        if (!(n >= COMPACT_AT_RANGE[0] && n <= COMPACT_AT_RANGE[1])) { write(s.dim('  /compact at takes ' + COMPACT_AT_RANGE[0] + ' to ' + COMPACT_AT_RANGE[1] + ' (a share of the context\'s room)') + '\n'); return; }
        let ok = false;
        try { ok = Boolean(settings?.save?.({ compactAt: n })); } catch { ok = false; }
        write(ok ? '  compacts by itself at ' + s.bold(n + '%') + s.dim('  · saved, read back confirmed') + '\n' : '  ' + s.bold('✗') + ' the setting was not saved' + s.dim('  (it stays ' + compactAt() + '%)') + '\n');
        return;
      }
      if (!compact(false)) write(s.dim(turns.length <= CONTEXT_TURNS ? '  nothing to compact yet: your last ' + CONTEXT_TURNS + ' messages always travel as you wrote them' : '  already compact: tasks 1-' + compactedThrough + ' are compacted') + '\n');
      return;
    }
    if (task === '/tree') {
      const nodes = session?.tree ? session.tree() : [];
      if (!nodes.length) { write(s.dim('  no saved sessions yet') + '\n'); return; }
      write('\n' + treeRows(nodes, session?.id, s).join('\n') + '\n' + s.dim('  /resume <id> continues any of them  ·  /fork [n] branches this one') + '\n\n');
      return;
    }
    const forkCmd = /^\/fork(?:\s+(\d+))?$/.exec(task);
    if (forkCmd) {
      if (!session?.fork) { write(s.dim('  /fork needs a saved session (start scarloop on a terminal)') + '\n'); return; }
      const n = forkCmd[1] === undefined ? turns.length : Number(forkCmd[1]);
      const from = session.id;
      let next;
      try { next = session.fork(n); } catch (e) { write('  ' + s.bold('✗') + ' ' + safe(e?.message ?? e) + '\n'); return; }
      switchTo(next);
      write('  branched: session ' + s.bold(safe(next.id).slice(0, 8)) + ' starts with tasks 1-' + n + ' of ' + safe(from).slice(0, 8) + s.dim('  · read back confirmed · /resume ' + safe(from).slice(0, 8) + ' goes back') + '\n');
      return;
    }
    const resumeCmd = /^\/resume\s+(\S+)$/.exec(task);
    if (resumeCmd) {
      if (!session?.open) { write(s.dim('  /resume needs a saved session (start scarloop on a terminal)') + '\n'); return; }
      const next = session.open(resumeCmd[1]);
      if (next?.error) { write(s.dim('  ' + safe(next.error)) + '\n'); return; }
      switchTo(next);
      write('  now in session ' + s.bold(safe(next.id).slice(0, 8)) + s.dim('  · ' + turns.length + ' earlier ' + (turns.length === 1 ? 'task' : 'tasks') + (turns.length ? ', last: ' + safe(turns.at(-1).task).slice(0, 60) : '')) + '\n');
      return;
    }
    if (task === '/lessons history') {
      const all = lessons?.snapshots?.() ?? [];
      if (!all.length) { write(s.dim('  no snapshots yet: one is kept before each /refine, /forget or rollback changes the lessons') + '\n'); return; }
      write('\n' + all.map((x) => '  ' + s.dim(String(x.n).padStart(3)) + '  ' + safe(x.at ?? '').slice(0, 16).replace('T', ' ') + ' UTC  ' + x.count + (x.count === 1 ? ' lesson ' : ' lessons') + '  ' + s.dim(safe(x.why))).join('\n') + '\n' + s.dim('  /lessons rollback N puts the lessons back as snapshot N had them') + '\n\n');
      return;
    }
    const rollback = /^\/lessons rollback (\d+)$/.exec(task);
    if (rollback) {
      if (!lessons?.rollback) { write(s.dim('  /lessons rollback is not available here') + '\n'); return; }
      const r = lessons.rollback(Number(rollback[1]));
      if (!r.ok) { write('  ' + s.bold('✗') + ' ' + safe(r.why) + '\n'); return; }
      write('  lessons rolled back to snapshot ' + r.n + ': ' + r.count + (r.count === 1 ? ' lesson' : ' lessons') + s.dim('  · ' + (r.readBack ? 'read back confirmed' : 'read back did not match') + ' · the list before is snapshot ' + r.undo) + '\n');
      return;
    }
    // Swarm decision 17: the small global lesson list is kept by hand.
    const lessonScope = /^\/lessons (global|local) (\d+)$/.exec(task);
    if (lessonScope) {
      if (!lessons?.setGlobal) { write(s.dim('  /lessons global and local are not available here') + '\n'); return; }
      const r = lessons.setGlobal(Number(lessonScope[2]), lessonScope[1] === 'global');
      write((r.ok ? '  lesson ' + lessonScope[2] + (lessonScope[1] === 'global' ? ' is now global: every project reads it' : ' is back in its own project') : '  ' + s.bold('✗') + ' ' + safe(r.why)) + '\n');
      return;
    }
    // /helpers ----
    const helpersCmd = /^\/helpers(?:\s+(stop)\s+(\S+))?\s*$/.exec(task) ?? (/^\/helpers(?=\s|$)/.test(task) ? [] : null);
    if (helpersCmd) {
      if (!helpers || !session?.id) { write(s.dim('  /helpers needs a saved session and Scarloop running (scarloop start --background)') + '\n'); return; }
      if (helpersCmd.length === 0) { write(s.dim('  /helpers lists them; /helpers stop <name> stops one') + '\n'); return; }
      const down = (r) => { if (r.status === 0) { write('  ' + s.bold('✗') + ' Scarloop is not running on this computer. Start it with: scarloop start --background\n'); return true; } return false; };
      if (helpersCmd[1] === 'stop') {
        const r = await helpers.stop(helpersCmd[2]);
        if (down(r)) return;
        if (r.status !== 200 || !r.body?.proof) { write('  ' + s.bold('✗') + ' not stopped: ' + safe(r.body?.error ?? String(r.status)) + '\n' + (r.body?.proof ? s.dim('  ' + safe(proofLine(r.body.proof))) + '\n' : '')); return; }
        write('  helper ' + safe(helpersCmd[2]) + ' stopped' + (r.body.cancelledTurn ? ' (the turn it was doing is cancelled)' : '') + ': it keeps its record and takes no more messages\n'
          + s.dim('  ' + safe(proofLine(r.body.proof))) + '\n');
        return;
      }
      const r = await helpers.list();
      if (down(r)) return;
      if (r.status !== 200) { write('  ' + s.bold('✗') + ' ' + safe(r.body?.error ?? String(r.status)) + '\n'); return; }
      const lines = helperLines(r.body);
      write(lines.length ? '\n' + lines.map((l) => '  ' + safe(l)).join('\n') + '\n'
        + s.dim('  ask the agent to use one ("ask scout to check the tests"); /helpers stop <name> ends one') + '\n\n'
        : s.dim('  no helpers in this session: ask the agent to keep one ("start a helper named scout that watches the tests")') + '\n');
      return;
    }
    // /heartbeat ----
    const beat = /^\/heartbeat(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/.exec(task);
    if (beat) {
      if (!schedules || !session?.id) { write(s.dim('  /heartbeat needs a saved session and Scarloop running (scarloop start --background)') + '\n'); return; }
      const mine = (list) => (Array.isArray(list) ? list : []).find((x) => x.kind === 'every' && x.state === 'active' && x.sessionId === session.id) ?? null;
      const down = (r) => { if (r.status === 0) { write('  ' + s.bold('✗') + ' Scarloop is not running on this computer. Start it with: scarloop start --background\n'); return true; } return false; };
      if (!beat[1]) {
        const r = await schedules.list();
        if (down(r)) return;
        const h = mine(r.body?.schedules);
        write(h ? '\n  ' + s.bold('heartbeat') + '  ' + safe(h.every) + ', next ' + safe(h.nextLocal) + s.dim(' (' + safe(h.nextUtc) + ')') + '\n  ' + (h.followsGoal ? 'works on the goal' : safe(h.task)) + '\n'
          + ((h.runs ?? []).length ? s.dim('  last: ' + safe(h.runs.at(-1).slotLocal) + ' ' + safe(h.runs.at(-1).state) + (h.runs.at(-1).reason ? ' (' + safe(h.runs.at(-1).reason) + ')' : '')) + '\n' : '') + '\n'
          : s.dim('  no heartbeat: /heartbeat 30m [task] brings Scarloop back to this session every 30 min (for the goal when no task is given)') + '\n');
        return;
      }
      if (beat[1] === 'off') {
        const r = await schedules.cancel({ sessionId: session.id, kind: 'every' });
        if (down(r)) return;
        if (r.status !== 200) { write(s.dim('  ' + (r.status === 404 ? 'no heartbeat in this session' : safe(r.body?.error ?? 'not stopped (' + r.status + ')'))) + '\n'); return; }
        write('  heartbeat off: it will not come back' + (r.body.running ? ' (the run going now keeps going; esc in an attached terminal stops it)' : '') + '\n' + s.dim('  ' + safe(proofLine(r.body.proof))) + '\n');
        return;
      }
      const every = parseInterval(beat[1]);
      if (every === null) { write(s.dim('  /heartbeat takes an interval: 30m, 2h, 1d (then, optionally, the task)') + '\n'); return; }
      const body = { kind: 'every', every: beat[1], ...(beat[2]?.trim() ? { task: beat[2].trim() } : {}) };
      if (!body.task && !openObjective()) { write(s.dim('  a heartbeat without a task works on the goal: /goal <objective> first, or /heartbeat ' + safe(beat[1]) + ' <task>') + '\n'); return; }
      const r = await schedules.create(body);
      if (down(r)) return;
      if (!r.body?.schedule) { write('  ' + s.bold('✗') + ' refused (' + r.status + '): ' + safe(r.body?.error ?? '') + '\n'); return; }
      const h = r.body.schedule;
      write('  heartbeat ' + safe(h.every) + ', next ' + safe(h.nextLocal) + s.dim(' (' + safe(h.nextUtc) + ')') + ': ' + (h.followsGoal ? 'works on the goal' : safe(h.task)) + '\n'
        + s.dim('  ' + safe(proofLine(r.body.proof)) + ' · each run is full auto with nobody watching: a rule decides every step') + '\n'
        + (Array.isArray(r.body.warnings) ? r.body.warnings.filter((w) => typeof w === 'string').slice(0, 3).map((w) => '  ' + s.bold('!') + ' ' + safe(w).slice(0, 300) + '\n').join('') : ''));
      return;
    }
    const prompt = task === '/notes' ? 'List my notes, one per line, with what each is about in a few words.' : task;
    // A custom command (built-ins were matched above, so they always win). With the switch off nothing is looked up.
    if (commands && commandsOn()) {
      const m = COMMAND_LINE.exec(task);
      const c = m ? listed().commands.find((x) => x.name === m[1]) : null;
      if (c) { await runCommand(c, (m[2] ?? '').trim(), task); return; }
    }
    // A word after a slash is a command; anything else that starts with '/' (a path) is a task.
    if ((/^\/[a-z-]+( \d+)?$/.test(task) || /^\/(lessons|compact|fork|resume|tree)\b/.test(task)) && task !== '/notes') { write(s.dim('  unknown command; /help lists them') + '\n'); return; }
    // The default agent held in memory is written to the session's meta at its first task (never before).
    if (agentPending) chooseAgent(agentChoice);
    // An outside agent chosen with /agent does the plain tasks (/remember and /autonomous stay Scarloop's own). Each
    // task is ONE fresh acpRunOnce session: no earlier messages, no goal, no record, and never Scarloop's /model choice
    // (that is a Scarloop model id; the outside agent uses its own: Claude the one of its models chosen with /acp).
    if (agentChoice !== 'scarloop' && acpRun && task !== '/notes') {
      const auto = agentChoice === 'auto';
      const agent = agentChoice;
      const mode = agentModeOf(runMode);
      if (auto && !info.project) { write(s.dim('  an outside agent works in a project folder: start scarloop in one (or /agent scarloop)') + '\n'); return; }
      if (mode === null) { write(s.dim('  plan mode is Scarloop\'s own; switch with shift+tab (or /agent scarloop)') + '\n'); return; }
      if (auto) {
        const families = usable();
        await runLive(task, async (onEvent) => {
          let ran = null;
          let out;
          try {
            out = await router({
              task, mode, folder: info.project, families, askYesNo, onInterrupt,
              // Who got it and why, before it starts (and again when another one takes over).
              onPick: (x) => write('  ' + s.bold(safe(agentLabelOf(x.family)) + ' · ' + safe(x.model)) + s.dim('  ' + safe(pickWhy(x))) + '\n'),
              acpRun: async (plan) => {
                const o = outsideRun(plan.agent, onEvent, { headed: true });
                ran = { agent: plan.agent, r: await acpRun({ ...plan, ...o.plan, onInterrupt, onEvent: (e) => {
                  plan.onEvent?.(e);
                  if (e?.type === 'run') onEvent(e);
                } }) };
                ran.said = o.end();
                return ran.r;
              },
            });
          } catch (error) { out = { stderr: String(error?.message ?? error) }; } finally { interruptHook = null; }
          if (ran) return { ...ran.r, acp: true, acpAgent: ran.agent, acpMode: mode, acpSaid: ran.said };
          const why = (out?.stderr || out?.result?.lines?.filter((l) => /^stopped/.test(l)).at(-1) || 'the router picked no agent').replace(/^scarloop: /, '').trim();
          return { status: -1, body: { error: why }, code: null, acp: true, acpAgent: 'auto', acpMode: mode };
        });
        return;
      }
      if (!info.project) { write(s.dim('  an outside agent works in a project folder: start scarloop in one (or /agent scarloop)') + '\n'); return; }
      await runLive(task, async (onEvent) => {
        let r;
        const o = outsideRun(agent, onEvent);
        try {
          r = await acpRun({
            agent, folder: info.project, mode, prompt: task, ...(agent === 'claude' && agentModelNow() ? { model: agentModelNow() } : {}), ...o.plan, onInterrupt,
            // Only the cancel token goes to runLive (so stop() works); the run shows itself through o.plan.show, else acpRunOnce prints the
            // agent's text and steps itself and answers its asks through askYesNo, so runLive must not see those events.
            onEvent: (e) => {
              if (e?.type === 'run') onEvent(e);
            },
          });
        } catch (error) {
          r = { status: -1, body: { error: String(error?.message ?? error) }, code: typeof error?.acpCode === 'string' ? error.acpCode : null };
        } finally {
          interruptHook = null; // acpRunOnce removes it itself; this keeps a later Esc from reaching a finished run
        }
        return { ...r, acp: true, acpAgent: agent, acpMode: mode, acpWhy: 'the agent you chose with /agent', acpSaid: o.end() };
      });
      return;
    }
    await sendTask(task, prompt);
  };

  /** One task on screen: its steps as they land, the answer, the checks. `start(onEvent)` runs it (or, P1, rejoins it). */
  const runLive = async (task, start) => { try { return await runLine(task, start); } finally { hung = false; } };
  const runLine = async (task, start) => {
    const run = createRunView({ clock }); // 2026-12-19: what this run reported: its plan, its running calls, the files it changed
    hung = Boolean(box);
    if (box) put([s.dim(RAIL)]);
    runClock.at = clock();
    const view = spinner(run);
    const named = { named: false }; // the harness names its stages (an older one does not: the label stays the constant one)
    setTitle('working');
    // Steps one line each as they land, the answer as it streams in, then one attention line at most.
    let stepsShown = 0;
    let answerShown = false;
    const steps = onStep(view, named, run);
    // The plan as it stood, once, into the scrollback (on a terminal it was pinned, so it was never printed whole).
    // 2026-12-20: only when the run has ended (its header says "when the run ended"): the answer can start before the
    // last tool call, so the first answer text is not the end of the run.
    const flushPlan = () => { const p = box ? run.takeFinalPlan() : null; if (p) put(planEnd(p, look())); };
    // The last rows of the task: they hang on the line too, and the line ends there.
    const finish = (t) => { if (box) put(lastWords(t, look())); else write(t); hung = false; };
    // 2026-12-20: the answer text takes the pinned rows off. A call or a question that comes after it puts them back
    // (the plan, the running calls, the pinned question), on a new line when the text stopped in the middle of one.
    // endTextLine() runs BEFORE the call's line or the question is printed, in a pipe too (or that line would be glued to
    // the end of the text). pinAgain() runs AFTER the new call or question is known, so the first frame drawn already
    // shows it (no frame of the old state in between).
    let midLine = false;
    const endTextLine = () => { if (answerShown && midLine) { write('\n'); midLine = false; } };
    const pinAgain = () => { if (box && answerShown) view.resume(); };
    const onEvent = (e) => {
      // Rejoining a long run whose earliest lines were not kept. Every line printed for these starts on its own row
      // too (a warning after text that did not end its line).
      if (e?.type === 'gap' || e?.type === 'front' || e?.type === 'warning' || e?.type === 'autonomous') endTextLine();
      if (e?.type === 'gap') { write(s.dim('  … ' + (Number(e.dropped) || 0) + ' earlier lines not kept') + '\n'); return; }
      if (e?.type === 'run') { if (live) live.token = typeof e.cancelToken === 'string' ? e.cancelToken : null; if (live?.cancelled && live.token) cancel?.(live.token); return; }
      // The front door's UNKNOWN, secret and pause lines, dim, in order with the steps.
      if (e?.type === 'front') { if (typeof e.line === 'string' && e.line) write(s.dim('  ' + safe(e.line)) + '\n'); return; }
      // The harness says which stage the run is in. Unknown stage names are ignored (an older client keeps its label).
      if (e?.type === 'outside') { view.outside?.(e.words); return; }
      if (e?.type === 'stage') {
        const label = stageLabel(e);
        if (label) { named.named = true; view.stage(e.name, label); }
        return;
      }
      if (e?.type === 'ask') {
        setTitle('asks');
        ring('ask');
        // Ask mode: show the step (and its +/- lines) and wait for y or n.
        if (!box || typeof e.id !== 'string' || !live?.token) { Promise.resolve(answer?.({ cancelToken: live?.token, id: e.id, allow: false })).catch(() => {}); return; }
        endTextLine();
        const irreversible = typeof e.irreversible === 'string' && e.irreversible ? e.irreversible : null;
        const tool = String(e.tool ?? '');
        const cut = [...safe(e.label ?? '')].length >= (tool === 'shell.run' ? 200 : 120);
        const whole = exact(safe(e.label ?? ''));
        unanswered();
        asking = { id: e.id, token: live.token, irreversible: Boolean(irreversible), title: questionOf(tool, whole) };
        // Everything a yes covers is printed, whole, before the answers are pinned: the changed lines, that it cannot be
        // undone, then the question. The harness cuts a long command or path (harness.mjs askView); that is said.
        if (e.diff) put([...noteRows(NODE, 'wants to ' + deedOf(tool, '') + ' ' + whole + '  ' + sizeOf(e.diff), look()), ...detailRows({ diff: e.diff }, look())]);
        if (irreversible) put(noteRows('!', 'this cannot be undone (' + irreversible.replace(/^irreversible: /, '').slice(0, 200) + '): asked every time, never remembered', look()));
        if (cut) put(noteRows('!', LONG_ASK, look()));
        put(questionRows(whole.includes('\n') ? questionOf(tool, '').replace(/\?$/, '') + ' ' + whole + '?' : asking.title, look()));
        asking.printed = true;
        pinAgain();
        refreshLive();
        box.show();
        return;
      }
      if (e?.type === 'text') {
        const text = String(e.delta ?? '');
        if (!text) return; // an empty chunk is not answer text: the pinned rows stay
        if (!asking) view.stop(); // a waiting question keeps its answers on screen
        if (!answerShown) { write('\n'); answerShown = true; }
        midLine = !text.endsWith('\n');
        // On a terminal, long lines wrap on words and keep the indent (the terminal's own wrap breaks words at the edge).
        const width = output.isTTY ? Math.max(16, cols() - 4) : Infinity;
        write(text.split('\n').map((l, i, all) => (i === all.length - 1 && l === '' ? '' : wrapWords(answerLine(l, s), width).map((w) => '  ' + w).join('\n'))).join('\n'));
        return;
      }
      if (e?.type === 'warning') { if (box) put(noteRows('!', String(e.text ?? '').slice(0, 300), look())); else write('  ' + s.bold('!') + ' ' + safe(e.text ?? '').slice(0, 300) + '\n'); return; }
      if (e?.type === 'autonomous') {
        // The loop's own lines: a turn starts, a turn ends (its state, tokens, the start of its answer), the gates.
        if (e.phase === 'turn') { write(s.dim('  ── turn ' + (Number(e.turn) || 0) + ' of at most ' + (Number(e.maxTurns) || 0) + ' ──') + '\n'); view.set('autonomous turn ' + (Number(e.turn) || 0) + ': the AI is planning'); return; }
        if (e.phase === 'turn-end') {
          if (typeof e.answer === 'string' && e.answer.trim()) write(e.answer.trim().split('\n').slice(0, 6).map((l) => s.dim('    ' + safe(l).slice(0, 160))).join('\n') + '\n');
          write(s.dim('    turn ' + (Number(e.turn) || 0) + ': ' + safe(e.state ?? 'no result') + (e.stoppedBy ? ' (' + safe(e.stoppedBy) + ')' : '') + ' · ' + (Number(e.tokens) || 0).toLocaleString('en-US') + ' tokens') + '\n');
          view.set('running the gates');
          return;
        }
        if (e.phase === 'checks' && Array.isArray(e.checks)) { for (const c of e.checks) write(checkLine(c, s) + '\n'); view.set('the AI is planning the next turn'); return; }
        return;
      }
      if (e?.state && e.state !== 'PENDING') stepsShown += 1;
      if (e?.state) endTextLine();
      steps(e);
      if (e?.state) pinAgain();
    };
    live = { token: null, cancelled: false };
    let r;
    let timing = null;
    try {
      r = await start(onEvent);
    } finally {
      timing = view.finish();
      view.stop();
      refreshLive = () => {};
      live = null;
      runClock.last = Math.max(0, clock() - runClock.at);
      runClock.at = null;
      // A call that started and never reported a result is said, never dropped (and never shown as done).
      // A question nobody answered before the task ended can no longer be answered.
      if (asking) { const q = asking; asking = null; put(noteRows(LOST, 'not answered: the task ended first' + (q.moved ? '  (' + (q.title ?? '') + ')' : ''), look())); q.resolve?.(false); }
      for (const c of run.end()) { if (box) put(lostRows(c, look())); else write(lostLine(c, s) + '\n'); }
      flushPlan();
    }
    setTitle('done');
    if (timing.totalMs >= 20_000) ring('done');
    // A rejoined task that ended before the reconnect: its result is already in the session (the harness saved it).
    if (r === null) { finish(s.dim('  it ended before you rejoined; the harness saved its result in this session') + '\n\n'); return; }
    // An outside agent's run. Its body is the harness's acp result (agent, model, stopReason, permissions, writes,
    // unasked, restorePoint), not a Scarloop run, so renderCompact is not used. The turn is NOT saved to the session: a
    // turn names a Scarloop run id and state (turnOf), which this run has neither of, and /history and compaction would
    // read it as a Scarloop task with no state. Your message still travels as context with later Scarloop tasks (history).
    if (r?.acp === true) {
      const b = r.body && typeof r.body === 'object' ? r.body : {};
      if (r.status === 0) finish('\n  ' + s.bold('✗') + ' Scarloop is not running on this computer. Start it with: scarloop start\n\n');
      else if (r.status !== 200 && r.interrupted && box) { put([s.dim(RAIL), ...endRows('✗', 'stopped', 'files it changed can be put back: scarloop undo --list', look())]); hung = false; }
      else if (r.status !== 200 && r.interrupted) finish('\n  ' + s.bold('✗') + ' cancelled (' + safe(r.acpAgent) + '): the run was stopped' + s.dim('  · files it already changed can be put back with scarloop undo --list') + '\n\n');
      else if (r.status !== 200) {
        // The terminal found the agent, the harness (its own PATH) did not: name the adapter and the way back.
        const pkg = r.code === 'NOT_INSTALLED' && Object.hasOwn(ADAPTER_PACKAGE, r.acpAgent) ? ADAPTER_PACKAGE[r.acpAgent] : null;
        const hint = r.code === 'NOT_INSTALLED' ? s.dim('  the harness could not find ' + safe(agentLabelOf(r.acpAgent)) + ' on its PATH'
          + (pkg ? ': install its ACP adapter (npm install -g ' + pkg + ') and restart scarloop' : '') + ', or /agent scarloop') + '\n' : '';
        // It had started: this is how the run ended, not a refusal to start it.
        const ended = ['ACP_SILENT', 'TIMEOUT', 'AGENT_EXITED', 'LINE_TOO_LONG'].includes(r.code);
        finish('\n  ' + s.bold('✗') + (ended ? ' ' + safe(agentLabelOf(r.acpAgent)) + ' ended before it was done: ' : ' refused (' + r.status + '): ') + safe(b.error ?? '').slice(0, 300) + (r.code ? s.dim('  (' + safe(r.code).slice(0, 40) + ')') : '') + '\n' + hint + '\n');
      }
      else {
        const p = b.permissions;
        const ok = !r.interrupted && b.stopReason === 'end_turn';
        const head = r.interrupted ? 'cancelled' : b.stopReason === 'end_turn' ? 'finished' : 'ended: ' + safe(b.stopReason ?? 'unknown').slice(0, 40);
        const run = typeof b.restorePoint?.run === 'string' && b.restorePoint.run ? b.restorePoint.run : null;
        const files = Array.isArray(b.restorePoint?.files) ? b.restorePoint.files.length : 0;
        // On a terminal: what came of it, how long, and nothing technical. Every other fact is behind /details.
        if (box) {
          const said = r.acpSaid ?? { said: true, refused: null, refusals: [] };
          const count = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');
          put([s.dim(RAIL),
            ...(said.refused && !said.said ? noteRows(RAIL, 'it was refused a step: ' + said.refused.because + (said.refused.press ? '; ' + said.refused.press : ''), look()) : []),
            ...endRows(ok ? '✓' : '✗', ok ? (said.said ? 'done' : 'finished, without saying anything') : head, [files ? count(files, 'file') + ' changed' : null, fmtSecs(timing.totalMs), '/details'].filter(Boolean).join(' · '), look()),
            ...(run && files ? wrapWords('to put ' + (files === 1 ? 'it' : 'them') + ' back: scarloop undo ' + safe(run), Math.max(16, cols() - 3)).map((x) => '  ' + s.dim(x)) : [])]);
          hung = false;
          lastOutside = [
            ['agent', agentLabelOf(b.agent ?? r.acpAgent) + (b.model ? ' · ' + b.model : '') + (r.acpWhy ? ', ' + r.acpWhy : '')],
            ['task', task.replace(/\s+/g, ' ').slice(0, 300)],
            ['ended', head + ', ' + timingLine(timing)],
            ['mode', (RUN_MODE_LABEL[runMode] ?? r.acpMode).replace(/^\S+ /, '')],
            ['asked', p ? (Number(p.allowed) || 0) + ' allowed, ' + (Number(p.refused) || 0) + ' refused' : 'no questions'],
            ...(said.refusals ?? []).slice(0, 20).map((x) => ['refused', x.what + ' (' + x.because + ')']),
            ...(files ? b.restorePoint.files.slice(0, 40).map((f) => ['changed', String(f)]) : [['changed', 'no file that Scarloop saw']]),
            ...(run ? [['undo', 'scarloop undo ' + run]] : []),
            ...(Array.isArray(b.unasked) && b.unasked.length ? [['not asked', count(b.unasked.length, 'step') + ' it did without asking Scarloop']] : []),
            ...(typeof b.instructions === 'string' ? [['notes', b.instructions]] : []),
          ].map(([k, v]) => [k, safe(v)]);
          history.push(task);
          return;
        }
        finish('\n  ' + (ok ? '✓ ' : s.bold('✗') + ' ') + head + ' (' + safe(b.agent ?? r.acpAgent) + ', mode ' + safe(r.acpMode)
          + (typeof b.model === 'string' && b.model ? ', model ' + safe(b.model) : '') + '; '
          + (p ? (Number(p.allowed) || 0) + ' allowed, ' + (Number(p.refused) || 0) + ' refused' : 'no questions') + ')'
          + (run ? ' · restore point ' + safe(run) : '') + '\n'
          + (run ? s.dim('  undo: scarloop undo ' + safe(run) + (files ? '  (' + files + (files === 1 ? ' file' : ' files') + ' changed)' : '')) + '\n' : '')
          + (Array.isArray(b.unasked) && b.unasked.length ? s.dim('  done without asking (no rule decided these): ' + b.unasked.length) + '\n' : '')
          // m8: how instructions reached the outside agent's run (INSTRUCTION_RULES.outside).
          + (typeof b.instructions === 'string' ? s.dim('  ' + safe(b.instructions)) + '\n' : '')
          + s.dim('  ' + timingLine(timing)) + '\n\n');
      }
      history.push(task);
      return;
    }
    if (r.status === 0) finish('\n  ' + s.bold('✗') + ' Scarloop is not running on this computer. Start it with: scarloop start\n\n');
    else if (r.status !== 200) finish('\n  ' + s.bold('✗') + ' refused (' + r.status + '): ' + safe(r.body?.error ?? '') + '\n\n');
    else if (r.body?.autonomous) {
      // The loop's outcome. Only PASSED (every gate VERIFIED, exit 0 confirmed by its read-back) says done.
      const a = r.body.autonomous;
      last = { body: r.body, task, timing };
      lastOutside = null;
      finish('\n  ' + (a.state === 'PASSED' ? '✓ ' : s.bold('✗') + ' ') + safe(summaryLine(a)) + '\n'
        + ((a.checks ?? []).filter((c) => !c.pass).length ? s.dim('  still failing: ' + a.checks.filter((c) => !c.pass).map((c) => safe(c.command)).join(', ')) + '\n' : '') + '\n');
      // The harness saved each turn and, on PASSED, marked the goal done; the session's view is read again.
      for (const t of Array.isArray(a.saved) ? a.saved : []) turns.push(t);
      try { const g = session?.goal?.(); if (g !== undefined) goal = g; } catch { /* keep the local view */ }
      if (a.state === 'PASSED' && goal?.state === 'active') keepGoal({ ...goal, state: 'done', doneBy: 'gates', doneAt: new Date().toISOString() });
      return;
    }
    else {
      last = { body: r.body, task, timing };
      lastOutside = null;
      // The topics of this message, for /memory why and why-not (front.memory, or body.memory with no door).
      const mv = r.body?.front ? r.body.front.memory : r.body?.memory;
      if (mv && typeof mv === 'object') lastMemory = { topics: Array.isArray(mv.topics) ? mv.topics.filter((w) => typeof w === 'string') : [], kind: typeof mv.kind === 'string' ? mv.kind : null };
      const used = Number(r.body?.usage?.totalTokens ?? 0) || 0;
      if (box) {
        const acpEffort = r.body?.acp?.effort;
        if (!answerShown && stepsShown === 0) for (const c of r.body?.toolCalls ?? []) put(stepRows(c, null, look()));
        if (acpEffort?.current) write(s.dim('  effort ' + safe(acpEffort.current) + (acpEffort.asked ? '' : ' (the model\'s own)')) + '\n');
        put(finishRows(r.body, { s, width: cols(), answerShown, answerRows: (t) => t.split('\n').flatMap((l) => wrapWords(answerLine(l, s), Math.max(16, cols() - 4))), changed: run.changed,
          quiet: rulesLineSetting() !== 'off', by: byModel(r.body), totalMs: timing.totalMs, tokens: used, estimated: Boolean(r.body?.usage?.estimated) }));
        hung = false;
      }
      else write(renderCompact(r.body, mode, { stepsShown: stepsShown > 0, answerShown, rulesLine: rulesLineSetting() !== 'off', summary: runSummary(r.body, run.changed), width: output.isTTY ? Number(output.columns) || 80 : Infinity })
        + s.dim('  ' + timingLine(timing) + (r.body?.acp?.effort?.current ? ' · effort ' + safe(r.body.acp.effort.current) + (r.body.acp.effort.asked ? '' : ' (the model\'s own)') : '')) + '\n'
        + (used || r.body?.budget?.maxTokens ? s.dim('  ' + contextLine(used, r.body?.budget?.maxTokens) + (r.body?.usage?.estimated ? ' (estimate)' : '')) + '\n' : '') + '\n');
      if (used && r.body?.budget?.maxTokens) contextNote = 'context ' + Math.round((100 * used) / r.body.budget.maxTokens) + '%';
    }
    history.push(task);
    const turn = turnOf({ at: new Date().toISOString(), project: info.project ?? null, task, status: r.status, body: r.body });
    turns.push(turn);
    // A session's run is saved by the harness itself (so it is saved even when this terminal closed first).
    if (!r.body?.sessionSaved) { try { session?.save(turn); } catch { write(s.dim('  (this task could not be saved to the session file)') + '\n'); } }
  };

  const more = () => { rl.setPrompt(s.dim('… ')); rl.prompt(); };
  onLine = (line) => {
    if (busy) return; // one task at a time; lines typed meanwhile are dropped, not queued
    // multi-line: a trailing backslash (or Shift/Option+Enter) keeps the message open.
    if (continues(line)) {
      if (box) { box.setText(line.slice(0, -1) + '\n'); box.show(); return; }
      pending.push(line.slice(0, -1)); more(); return;
    }
    const message = [...pending, line].join('\n');
    pending = [];
    rl?.setPrompt(s.bold('› '));
    busy = true;
    rl?.pause();
    box?.show(); // the box stays on screen while the task runs
    handle(message).catch((e) => write('\n  ' + s.bold('✗') + ' ' + safe(e?.message ?? e) + '\n\n')).finally(() => {
      busy = false;
      if (closed) return;
      screensLive();
      if (rl) rl.resume();
      prompt();
      // Text typed or queued while the line that armed the question was handled never answers it.
      if (commandPending && (queued !== null || (box && box.text !== ''))) { queued = null; box?.setText(''); write(s.dim('  what you typed before the question was shown was dropped') + '\n'); }
      // The question takes an answer only from a later turn of the event loop than the one that showed it (an open
      // question here was just armed; marking a question that has since closed is harmless).
      if (commandPending) { const armed = commandPending; setImmediate(() => { armed.answerable = true; }); }
      // m1: on a terminal the question also counts its age from here, by the injected clock (never a timer).
      if (commandPending) commandPending.armedAt = clock();
      if (box && queued !== null) { const next = queued; queued = null; box.hide(); echo(next); onLine(next); }
    });
  };
  rl?.on('line', onLine);
  let closed = false;
  // Esc or Ctrl-C during a task asks the harness to cancel it (the run ends CANCELLED; steps already at the gate
  // finish and are recorded). The token arrives on the run's own stream; a stop pressed before it is sent once it
  // does.
  const stop = () => {
    // An outside agent's run is cancelled by acpRunOnce itself (it prints "cancelling…" and sends the cancel once).
    if (interruptHook) { interruptHook(); return; }
    if (!live) return;
    if (live.cancelled) { write(s.dim('\n  (stopping…)') + '\n'); return; }
    live.cancelled = true;
    write(s.dim('\n  stopping the task…') + '\n');
    if (live.token) cancel?.(live.token);
  };
  rl?.on('SIGINT', () => { if (busy) stop(); else if (pending.length) { pending = []; rl.setPrompt(s.bold('› ')); write('\n'); rl.prompt(); } else rl.close(); });
  const ended = new Promise((resolve) => {
    const bye = () => {
      if (closed) return;
      closed = true;
      // End of input closes an open 'run this project command? (y/N)': not run.
      if (commandPending) { commandPending = null; write(s.dim('  not run') + '\n'); }
      // A session's task belongs to the harness: leaving does not stop it (Esc or Ctrl-C does).
      const still = live && !live.cancelled && !interruptHook && session?.id ? s.dim('  the task keeps running in Scarloop: scarloop attach ' + safe(session.id).slice(0, 8)) + '\n' : '';
      setTitle('idle');
      // r3: the mini screens end with the session; their browsers close and their folders go before we leave.
      const open = screens && (screens.running() > 0 || screens.queued() > 0);
      if (open) { write(s.dim('\n  closing the mini screens…') + '\n'); screens.stopAll('session_closed'); }
      write('\n' + still + s.dim('  bye') + '\n');
      if (!open) { resolve(); return; }
      let timer;
      Promise.race([screens.idle(), new Promise((r) => { timer = setTimeout(r, 10_000); })]).finally(() => { clearTimeout(timer); resolve(); });
    };
    if (box) leave = bye; else rl.once('close', bye);
  });
  setTitle('idle');
  if (box) box.start(); else rl.prompt();
  // A terminal only, like the offer below: a pipe must not use up the one time.
  try { const notice = box && sandboxNotice?.(); if (notice) write('  ' + s.bold('!') + ' ' + notice + '\n'); } catch { /* a notice never breaks the session */ }
  // The first-run offer, once, right after the box is up (its guards run before any detection).
  maybeOffer().catch(() => { /* the offer never breaks the session */ });
  // P1 `scarloop attach`: the session's task that is still running is shown first, live, as if it had been typed here.
  if (reattach) {
    busy = true;
    rl?.pause();
    echo(reattach.task);
    write(s.dim('  rejoined: this task kept running in Scarloop while you were away') + '\n');
    await runLive(reattach.task, reattach.start).catch((e) => write('\n  ' + s.bold('✗') + ' ' + safe(e?.message ?? e) + '\n\n'));
    busy = false;
    if (!closed) { rl?.resume(); prompt(); }
  }
  await ended;
}
