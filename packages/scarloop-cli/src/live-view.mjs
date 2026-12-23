// The view of one run while it works. Run events go in, lines come out. This file draws nothing, holds no timer and
// writes to no stream: the interactive session (repl.mjs), `scarloop run` on a terminal and `scarloop run` in a pipe
// (run-printer.mjs) all show the same lines from it.
//
// The rule every function here keeps: only what the harness reported is shown.
//   - a tool line gets ✓ only for a state in DONE_STATES; any other state, known or not, is never "done";
//   - a call that started and never reported a result is printed as "no result", never dropped and never ✓;
//   - the pinned plan changes only when the harness accepted the plan.update call; it is the AI's own list (the
//     harness does not check it), and it says so;
//   - the end line names a file as changed only when its own step was VERIFIED (written, then read back).
import { checksOf, displayWidth, fmtSecs, safe, stepSecs } from './ui.mjs';

export const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const STEP_MARK = Object.freeze({ VERIFIED: '✓', READ: '·', DENIED: '✗', UNCERTAIN: '?', FAILED: '✗' });
export const PLAN_MARK = Object.freeze({ completed: '✓', in_progress: '▸', pending: '○' });
/** The states in which the harness says a call went through. Every other state is not done. */
export const DONE_STATES = Object.freeze(['VERIFIED', 'READ']);
/** Tools that are the AI's own notes: their line has a label and no result words. */
const NOTE_TOOLS = new Set(['plan.update', 'goal.set']);
/** How many rows of detail a step shows on a terminal before it is cut (ctrl+o shows all). */
export const COLLAPSE_ROWS = 6;
/** How many rows the pinned plan may take, its header included. */
export const PLAN_PIN_ROWS = 8;
const RUNNING_ROWS = 4;

const stripAnsi = (t) => String(t).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
/** Plain text cut to `room` columns (wide characters count as two), with … when cut. */
export function cutDisplay(text, room) {
  const chars = [...String(text)];
  if (displayWidth(chars.join('')) <= room) return chars.join('');
  let used = 0;
  let n = 0;
  while (n < chars.length && used + displayWidth(chars[n]) <= Math.max(0, room - 1)) { used += displayWidth(chars[n]); n++; }
  return chars.slice(0, n).join('') + '…';
}
/** A styled row that fits one terminal row: a row too wide is shown plain and cut (never cut inside an escape code). */
export function fitRow(row, width) {
  const plain = stripAnsi(row);
  return displayWidth(plain) <= width - 1 ? row : cutDisplay(plain, width - 1);
}

/** The mark of a finished call, coloured by its state. A state the view does not know gets a neutral dot, never ✓. */
export function markOf(state, s) {
  if (state === 'VERIFIED') return s.ok(STEP_MARK.VERIFIED);
  if (state === 'READ') return STEP_MARK.READ;
  if (state === 'DENIED' || state === 'FAILED') return s.bad(STEP_MARK[state]);
  if (state === 'UNCERTAIN') return s.warn(STEP_MARK.UNCERTAIN);
  return '•';
}

/** A finished call's result in a few words: what the harness observed, never more. */
export function resultWord(e) {
  // What went wrong is said for every tool, the AI's own notes (plan.update, goal.set) included.
  if (e.state === 'FAILED') return 'failed';
  if (e.state === 'DENIED') return 'refused' + (e.reason ? ': ' + safe(e.reason).slice(0, 80) : '');
  // A note that went through has no result words: nothing was written to the project.
  if (NOTE_TOOLS.has(e.tool)) return e.state === 'UNCERTAIN' ? 'not confirmed' : '';
  const command = e.tool === 'shell.run';
  if (e.state === 'VERIFIED') return command ? 'ran' : 'read back, matches';
  if (e.state === 'UNCERTAIN') return command ? 'ran, exit not observed' : 'read-back did not match';
  return '';
}

/** "+12 −3" (or "new file, 40 lines") for a step line. */
export const diffSummary = (d) => (d.created ? 'new file, ' + d.added + (d.added === 1 ? ' line' : ' lines') : '+' + d.added + ' −' + d.removed);

/** The +/- rows under a file step: line number, mark, text; removed lines dim, added lines plain. */
export function diffRows(d, s, width = 80) {
  if (!d.rows?.length) return '';
  const nw = String(Math.max(...d.rows.map((r) => r.n))).length;
  // A long line wraps under its own text (the change is often at the end of a line, so it is never cut off).
  const lead = '      ' + ' '.repeat(nw) + '   ';
  const room = Math.max(20, width - [...lead].length);
  const rows = d.rows.map((r) => {
    const text = [...safe(r.text)];
    const parts = [];
    for (let i = 0; i < Math.max(1, text.length); i += room) parts.push(text.slice(i, i + room).join(''));
    const lines = parts.slice(0, 6).map((p, i) => (i === 0 ? '      ' + String(r.n).padStart(nw) + ' ' + r.kind + ' ' : lead) + p);
    if (parts.length > 6) lines.push(lead + '…');
    return lines.map((l) => (r.kind === '-' ? s.dim(l) : l)).join('\n');
  });
  return '\n' + rows.join('\n') + (d.more ? '\n' + s.dim('      … ' + d.more + ' more changed ' + (d.more === 1 ? 'line' : 'lines')) : '');
}

/** The model's plan under its step line, one row per step: ✓ done (dim), ▸ in progress (bold), ○ pending. */
export function planRows(plan, s, width = 80) {
  if (!plan?.length) return '';
  const room = Math.max(20, width - 8);
  return '\n' + plan.map((p) => {
    const text = [...safe(p.content)];
    const shown = text.length > room ? text.slice(0, room - 1).join('') + '…' : text.join('');
    if (p.status === 'completed') return s.dim('      ✓ ' + shown);
    if (p.status === 'in_progress') return '      ' + s.bold('▸ ' + shown);
    return '      ○ ' + shown;
  }).join('\n');
}

/** The first row of a finished call: mark, tool, label, its own time, the size of its change, its result in words. */
export function stepHead(e, ms, s) {
  const word = resultWord(e);
  return '  ' + markOf(e.state, s) + ' ' + s.bold(safe(e.tool).padEnd(11)) + ' ' + safe(e.label ?? '')
    + (Number.isFinite(ms) ? s.dim('  (' + stepSecs(ms) + ')') : '')
    + (e.diff ? '  ' + s.dim(diffSummary(e.diff)) : '')
    + (word ? s.dim('  ' + word) : '');
}

/** The rows under a finished call (its +/- lines, the plan, the goal read back by the engine), one string per row. */
export function stepDetail(e, s, width = 80, { plan = true } = {}) {
  const rows = [];
  if (e.diff) rows.push(...diffRows(e.diff, s, width).split('\n').slice(1));
  if (plan && e.plan) rows.push(...planRows(e.plan, s, width).split('\n').slice(1));
  if (e.goalReadBack) rows.push(...String(e.goalReadBack).split('\n').slice(0, 20).map((l) => s.dim('      ' + safe(l))));
  if (Array.isArray(e.goalSteps) && e.goalSteps.length) {
    rows.push(s.dim('      Steps the rules engine derived:'));
    rows.push(...e.goalSteps.slice(0, 10).map((t, i) => s.dim('        ' + (i + 1) + '. ' + safe(t))));
  }
  return rows;
}

/** Detail cut to `max` rows with one row saying how many more there are and how to see them; short detail is whole. */
export function collapse(rows, s, max = COLLAPSE_ROWS) {
  if (rows.length <= max + 1) return { rows, cut: 0 };
  const cut = rows.length - max;
  return { rows: [...rows.slice(0, max), s.dim('      … ' + cut + ' more ' + (cut === 1 ? 'line' : 'lines') + ' (ctrl+o shows all)')], cut };
}

const planCount = (plan) => plan.filter((p) => p.status === 'completed').length + '/' + plan.length + ' done';
function planRow(p, s, width, final) {
  const text = cutDisplay(safe(p.content), Math.max(10, width - 8 - (final && p.status === 'in_progress' ? 14 : 0)));
  if (p.status === 'completed') return '    ' + s.ok(PLAN_MARK.completed) + ' ' + s.dim(text);
  if (p.status === 'in_progress') return '    ' + s.run(PLAN_MARK.in_progress) + ' ' + s.bold(text) + (final ? s.dim('  not finished') : '');
  return '    ' + PLAN_MARK.pending + ' ' + text;
}

/**
 * The pinned plan: a header and the steps, in order, exactly as the AI last wrote them. A long plan shows the steps
 * around the one in progress and says how many are above and below, so it never takes more than `maxRows` rows.
 */
export function planPanel(plan, { s, width = 80, maxRows = PLAN_PIN_ROWS } = {}) {
  if (!plan?.length || maxRows < 2) return [];
  const head = '  ' + s.bold('plan') + s.dim('  ' + planCount(plan) + ' · the AI\'s own list');
  const room = maxRows - 1;
  if (plan.length <= room) return [head, ...plan.map((p) => planRow(p, s, width, false))];
  let at = plan.findIndex((p) => p.status === 'in_progress');
  if (at < 0) at = plan.findIndex((p) => p.status === 'pending');
  if (at < 0) at = plan.length - 1;
  // A very small window: the header and the step in focus only.
  if (room < 3) return [head, planRow(plan[at], s, width, false)];
  // One row goes to each "… N above / below" note that is needed; the rest are steps, starting one before the focus.
  let from = Math.max(0, at - 1);
  let count = room - (from > 0 ? 1 : 0) - 1;
  // With room for one step only, that step is the one in focus, not the one before it.
  if (from + count <= at) from = at;
  // The window reaches the end: no note below, so one more step fits, and the window ends at the last step.
  if (from + count >= plan.length) { count = room - 1; from = plan.length - count; }
  const done = (xs) => xs.filter((p) => p.status === 'completed').length;
  const above = plan.slice(0, from);
  const below = plan.slice(from + count);
  return [head,
    ...(above.length ? [s.dim('    … ' + above.length + ' above (' + done(above) + ' done)')] : []),
    ...plan.slice(from, from + count).map((p) => planRow(p, s, width, false)),
    ...(below.length ? [s.dim('    … ' + below.length + ' below (' + done(below) + ' done)')] : [])];
}

/** The plan as it stood when the run ended, every step, for the scrollback. A step still in progress says so. */
export function finalPlan(plan, { s, width = 80 } = {}) {
  if (!plan?.length) return [];
  return ['  ' + s.bold('plan') + s.dim('  ' + planCount(plan) + ' when the run ended · the AI\'s own list'), ...plan.map((p) => planRow(p, s, width, true))];
}

/** One row per call that is running now: a spinner, the tool, its label, its own seconds. */
export function runningRows(calls, { s, tick = 0, now = 0 } = {}) {
  const row = (c) => '  ' + s.run(SPIN[tick % SPIN.length]) + ' ' + s.bold(safe(c.tool).padEnd(11)) + ' ' + safe(c.label ?? '') + s.dim('  ' + fmtSecs(now - c.at));
  const shown = calls.slice(0, RUNNING_ROWS).map(row);
  return calls.length > RUNNING_ROWS ? [...shown, s.dim('    … ' + (calls.length - RUNNING_ROWS) + ' more running')] : shown;
}

/** A call that started and never reported a result: said plainly, never shown as done. */
export const lostLine = (c, s) => '  ' + s.bad('■') + ' ' + s.bold(safe(c.tool).padEnd(11)) + ' ' + safe(c.label ?? '')
  + s.dim('  no result: the run ended before this call reported');

/** The keys a waiting step takes, by kind. The session answers exactly these (repl.mjs onKey). */
export const ASK_OPTIONS = Object.freeze({
  step: [['y', 'allow'], ['n', 'refuse'], ['a', 'always allow it here']],
  once: [['y', 'allow this once'], ['n', 'refuse']],
  acp: [['y', 'allow'], ['n', 'refuse']],
});
/** The pinned prompt of a step that waits for the person: what it is, then the keys written out. */
export function askRows(ask, { s } = {}) {
  if (!ask) return [];
  const options = ASK_OPTIONS[ask.kind] ?? ASK_OPTIONS.acp;
  return ['  ' + s.warn('?') + ' ' + s.bold('needs you') + '  ' + safe(ask.title ?? ''),
    '    ' + options.map(([k, w]) => s.bold(k) + ' ' + w).join(s.dim(' · ')) + s.dim('   (enter = y, esc = n)')];
}

/**
 * The words for a stage the harness names (door, open, model round N); null for a name this client does not know, so
 * an older label stays. The agent's name is the harness's own field, cut to 24 characters.
 */
export function stageLabel(e) {
  const agent = typeof e?.agent === 'string' && e.agent ? safe(e.agent).slice(0, 24) : null;
  const round = Number.isInteger(e?.round) && e.round >= 2 ? ' (round ' + e.round + ')' : '';
  return e?.name === 'door' ? 'checking the request' : e?.name === 'open' ? 'starting ' + (agent ?? 'the AI') : e?.name === 'model' ? (agent ?? 'the AI') + ' is working' + round : null;
}

/** A call that has started, as one plain line: used where nothing can be pinned (a pipe, a log). */
export const startLine = (e, s) => '  ' + s.dim('…') + ' ' + s.bold(safe(e.tool).padEnd(11)) + ' ' + safe(e.label ?? '') + s.dim('  started');

/** The message typed while a task runs: shown until it goes. */
export function queuedRows(text, { s, width = 80 } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const first = safe(text).split('\n')[0];
  return ['  ' + s.dim('next ▸ ') + cutDisplay(first, Math.max(10, width - 44)) + s.dim('  goes when this task ends (esc stops it now)')];
}

/** The second status row: model, folder, tokens, time. Parts are dropped from the end when the window is narrow. */
export function sessionLine({ model = null, folder = null, tokens = 0, elapsedMs = null, busy = false } = {}) {
  return [
    ...(model ? [safe(model)] : []),
    ...(folder ? [shortFolder(safe(folder))] : []),
    ...(Number.isFinite(elapsedMs) ? [(busy ? 'running ' : 'last task ') + fmtSecs(elapsedMs)] : []),
    ...(tokens > 0 ? [Number(tokens).toLocaleString('en-US') + ' tokens'] : []),
  ].join(' · ');
}

/** A long folder path keeps its last parts ("…/parent/project"), so the time and tokens after it still fit the row. */
export function shortFolder(path, room = 32) {
  if ([...path].length <= room) return path;
  const parts = path.split('/').filter(Boolean);
  let kept = parts.pop() ?? path;
  while (parts.length && [...('…/' + parts.at(-1) + '/' + kept)].length <= room) kept = parts.pop() + '/' + kept;
  return '…/' + kept;
}

/**
 * The end line of a run: what changed and what the harness confirmed by reading it back. Plain text, or null when
 * there is nothing to say (a plain answer with no tools). `changed` comes from createRunView (VERIFIED steps only);
 * the counts come from the run's own structured fields (ui.mjs checksOf). What went wrong is not here: that is the
 * attention line.
 */
export function runSummary(b, changed = []) {
  const parts = [];
  if (changed.length) {
    parts.push('changed ' + changed.slice(0, 3).map((c) => safe(c.path) + ' (' + diffSummary(c.diff) + ')').join(', ')
      + (changed.length > 3 ? ' +' + (changed.length - 3) + ' more' : ''));
  }
  if (b?.state === 'NO_EFFECTS' && (b.toolCalls?.length ?? 0) > 0) parts.push('nothing changed');
  for (const [good, text] of checksOf(b ?? {})) if (good) parts.push(text);
  return parts.length ? parts.join(' · ') : null;
}

/**
 * The state of one run's view. `clock()` is a monotonic clock in milliseconds.
 *   step(e)  a `step` event: null when the call only started, else { e, ms } to print (ms: its own time, or null);
 *   end()    the run ended: the calls that started and never reported a result.
 */
export function createRunView({ clock = () => performance.now() } = {}) {
  let plan = null;
  let planShownFinal = false;
  const running = []; // { key, tool, label, at }
  const changed = []; // { path, diff }: VERIFIED steps that carried a diff
  // The running call a finished step belongs to. A step that names its call takes that call, or (a start that came
  // without an id) the oldest unnamed call of its tool: never another NAMED call, which is still running and must be
  // said at the end if it never reports. A step with no id (an older harness) takes the oldest call of its tool.
  const take = (e) => {
    let i;
    if (typeof e.callId === 'string') {
      i = running.findIndex((c) => c.key === e.callId);
      if (i < 0) i = running.findIndex((c) => c.key === null && c.tool === e.tool);
    } else {
      i = running.findIndex((c) => c.tool === e.tool);
    }
    return i < 0 ? null : running.splice(i, 1)[0];
  };
  return {
    step(e) {
      if (e.state === 'PENDING') {
        running.push({ key: typeof e.callId === 'string' ? e.callId : null, tool: e.tool, label: e.label ?? '', at: clock() });
        return null;
      }
      const began = take(e);
      const went = DONE_STATES.includes(e.state);
      // The plan is replaced only by a plan.update the harness let through.
      if (went && e.tool === 'plan.update' && Array.isArray(e.plan) && e.plan.length) {
        plan = e.plan.map((p) => ({ content: String(p?.content ?? ''), status: Object.hasOwn(PLAN_MARK, p?.status) ? p.status : 'pending' }));
        planShownFinal = false;
      }
      // A changed file is one whose own step was written and read back.
      const path = (typeof e.path === 'string' && e.path) || (typeof e.label === 'string' && e.label) || null; // never an empty name
      if (e.state === 'VERIFIED' && e.diff && path) {
        const at = changed.findIndex((c) => c.path === path);
        if (at >= 0) changed.splice(at, 1);
        changed.push({ path, diff: e.diff });
      }
      return { e, ms: began ? clock() - began.at : null };
    },
    end() { return running.splice(0, running.length); },
    get plan() { return plan; },
    get running() { return running; },
    get changed() { return changed; },
    /** The plan for the scrollback, once: null when there is none or it was already printed and has not changed since. */
    takeFinalPlan() { if (!plan || planShownFinal) return null; planShownFinal = true; return plan; },
    /**
     * The pinned rows above the input: the plan, then the running calls (or `frame`, the working row, when none runs),
     * then a waiting question and a queued message. Never more than `maxRows`: the plan gives way first.
     */
    rows({ s, width = 80, maxRows = 16, tick = 0, frame = null, ask = null, queued = null } = {}) {
      // While a question waits for the person the run is not working: the working row is not drawn (a running call still is).
      const tail = [...(running.length ? runningRows(running, { s, tick, now: clock() }) : frame === null || ask ? [] : [frame]),
        ...askRows(ask, { s }), ...queuedRows(queued, { s, width })];
      const panel = planPanel(plan, { s, width, maxRows: Math.min(PLAN_PIN_ROWS, maxRows - tail.length) });
      return [...panel, ...tail].map((r) => fitRow(r, width)).slice(-Math.max(1, maxRows));
    },
  };
}
