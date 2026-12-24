// How the interactive session looks on a terminal: one thin line joins every step of a task, from your message to its
// end. Black and white only. A state is always a mark AND a word, so nothing depends on colour, weight or dimness.
//
//   ● your message                                09:41
//   │
//   ├ wrote    src/greet.js          4 new lines · 0.9s
//   ◆ Run npm test?
//   ✓ done  1 file changed, each one checked · 7s
//
// Only the session on a terminal uses this file. A pipe, a script and `scarloop run` keep their own plain lines
// (live-view.mjs, ui.mjs). This file draws nothing itself: facts go in, rows come out, and the rules of live-view.mjs
// hold here too: a call reads as done only in a state the harness calls done, and a call that never reported is said.
import { attentionOf, displayWidth, fmtSecs, memoryLine, rulesLine, safe as safeText, splitAnswer, stepSecs, wrapDisplay } from './ui.mjs';
import { COLLAPSE_ROWS, cutDisplay, DONE_STATES, PLAN_PIN_ROWS } from './live-view.mjs';
import { drawsBlocks } from './logo.mjs';

export const RAIL = '│';
export const NODE = '├';
export const YOU = '●';
export const FREE = '○';
export const ASK = '◆';
export const FOOT = '└';
export const LOST = '■';
/** The half-filled circle turning: a call at work. */
export const TURN = Object.freeze(['◐', '◓', '◑', '◒']);
/** The marks that end a task's line. */
const ON_RAIL = new Set(['✓', '✗']);

/** Text with no control codes, and no variant mark after a picture sign (terminals disagree on how wide it makes it). */
const safe = (t) => safeText(t).replace(/\ufe0f/g, '');
const ESC_CODE = /\u001b\[[0-9;]*m/g;
const plainOf = (t) => String(t).replace(ESC_CODE, '');
const widthOf = (t) => displayWidth(plainOf(t));
/** Words from the model or a tool as one row: no control codes, and a line break in them never starts a row of its own. */
const flat = (t) => safe(t).replace(/\s*[\n\t\u2028\u2029]+\s*/g, ' ').trim();

// ---- a terminal that cannot show these characters ----

/** One plain character for each drawn one, so every row keeps its width. */
const PLAIN = Object.freeze({ '│': '|', '├': '+', '└': '\\', '─': '-', '●': '*', '○': 'o', '◆': '>', '■': '#', '◐': '/', '◓': '-', '◑': '\\', '◒': '|',
  '✓': '=', '✗': 'x', '▸': '>', '›': '>', '·': '-', '…': '~', '−': '-', '—': '-', '→': '>', '↑': '^', '↓': 'v', '←': '<', '▌': '|', '⏵': '>', '⏸': '=' });
const DRAWN = new RegExp('[' + Object.keys(PLAIN).join('') + ']', 'g');
export const plainMarks = (t) => String(t).replace(DRAWN, (c) => PLAIN[c]);
/** A drawn character in words you are asked about, spelled out ("\\u{2192}"): swapped for a plain one it would read as another command. */
export const spelled = (t) => String(t).replace(DRAWN, (c) => '\\u{' + c.codePointAt(0).toString(16) + '}');
/** The terminal to write to: itself, or (when it cannot show the drawn characters, logo.mjs) one that swaps them for plain ones. */
export function drawable(output, env = {}) {
  if (drawsBlocks(env)) return output;
  return new Proxy(output, { get(target, key) {
    if (key === 'write') return (t, ...rest) => target.write(typeof t === 'string' ? plainMarks(t) : t, ...rest);
    const v = Reflect.get(target, key, target);
    return typeof v === 'function' ? v.bind(target) : v;
  } });
}

// ---- rows ----

/**
 * Text printed while a task runs, hung on the line: EVERY row gets the line in front of it, whatever it holds, so words
 * from the model, a tool or an outside agent can never stand where only this file's own marks stand. The two spaces a
 * printed line usually starts with give way to it. `wrap(line, width)` cuts a styled line (repl.mjs wrapWords).
 */
export function hang(text, { s, width = 80, wrap = (l) => [l] }) {
  return String(text).split('\n').flatMap((l) => {
    if (plainOf(l).trim() === '') return [s.dim(RAIL)];
    // The two spaces may sit inside a style ("ESC[2m  text"): the first two spaces of the row go, wherever they are.
    return wrap(l.replace(/^((?:\u001b\[[0-9;]*m)*) {2}/, '$1'), Math.max(8, width - 3)).map((r) => s.dim(RAIL) + ' ' + r);
  }).join('\n');
}

/** A mark and its words on the line; the words wrap beside the line. For the session's own notes, never for quoted text. */
export const noteRows = (mark, text, { s, width = 80 }) => wrapDisplay(flat(text), Math.max(8, width - 3)).map((r, i) => (i === 0 ? s.bold(mark) : s.dim(RAIL)) + ' ' + r);

/**
 * The last words of a task that are not a run's own result (refused, not running, an outside agent's end): what comes
 * before the mark hangs on the line, the mark ends it, and what follows is indented under it.
 */
export function lastWords(text, { s, width = 80, wrap = (l) => [l] }) {
  let ended = false;
  return String(text).replace(/\n+$/, '').split('\n').flatMap((l) => {
    const p = plainOf(l);
    if (!ended && p.trim() === '') return [s.dim(RAIL)];
    const body = l.replace(/^((?:\u001b\[[0-9;]*m)*) {2}/, '$1');
    const rows = wrap(body, Math.max(8, width - 3));
    if (!ended && ON_RAIL.has([...plainOf(body)][0])) { ended = true; return rows.map((r, i) => (i === 0 ? r : '  ' + r)); }
    return rows.map((r) => (ended ? '  ' : s.dim(RAIL) + ' ') + r);
  });
}

/** A dim row of its own under a step: at column `under`, or further left when it would not fit there. */
function underRow(text, under, { s, width }) {
  const room = Math.max(20, width) - 1;
  return s.dim(RAIL + ' '.repeat(Math.max(1, Math.min(under - 1, room - 1 - displayWidth(text)))) + cutDisplay(text, room - 2));
}
/** `left`, then `right` at the window's edge; when both do not fit, `right` goes under it on a row of its own. */
export function twoSides(left, right, { s, width = 80, under = 11 }) {
  const room = Math.max(20, width) - 1;
  if (!right) return [left];
  const gap = room - widthOf(left) - displayWidth(right);
  if (gap >= 2) return [left + ' '.repeat(gap) + s.dim(right)];
  return [left, underRow(right, under, { s, width })];
}

/** Your message: a full dot, the words in bold, the time at the edge. Every row of a long one keeps the line. */
export const YOU_ROWS = 12;
export function youRows(message, { s, width = 80, time = '' } = {}) {
  const cols = Math.max(20, Math.floor(width));
  const rows = safe(message).replace(/\t/g, '  ').split('\n').flatMap((l) => wrapDisplay(l, cols - 3 - (time ? time.length + 2 : 0)));
  const shown = rows.slice(0, YOU_ROWS);
  const out = shown.flatMap((r, i) => (i === 0 ? twoSides(s.bold(YOU + ' ' + r), time, { s, width: cols }) : [s.dim(RAIL) + ' ' + s.bold(r)]));
  if (rows.length > shown.length) out.push(s.dim(cutDisplay(RAIL + ' … ' + (rows.length - shown.length) + ' more ' + (rows.length - shown.length === 1 ? 'line' : 'lines') + (cols >= 50 ? ' (all of it is in the history)' : ''), cols - 1)));
  return out;
}

/** What a tool does, in plain words: to do it, doing it, did it. A tool with no words here keeps its own name. */
const WORDS = Object.freeze({
  'file.write': ['write', 'writing', 'wrote'], 'file.edit': ['edit', 'editing', 'edited'], 'file.patch': ['edit', 'editing', 'edited'],
  'file.read': ['read', 'reading', 'read'], 'file.list': ['list', 'listing', 'listed'], 'file.search': ['search', 'searching', 'searched'],
  'code.search': ['search', 'searching', 'searched'], 'shell.run': ['run', 'running', 'ran'],
  'note.write': ['note', 'noting', 'noted'], 'note.read': ['read', 'reading', 'read'], 'note.list': ['list', 'listing', 'listed'],
  'web.search': ['search', 'searching', 'searched'], 'web.read': ['read', 'reading', 'read'],
  'goal.set': ['set goal', 'setting', 'goal'], 'plan.update': ['plan', 'planning', 'plan'],
});
/** The AI's own notes: nothing in the project is read back for them. */
const NOTES = new Set(['plan.update', 'goal.set']);
const wordsOf = (tool) => (Object.hasOwn(WORDS, tool) ? WORDS[tool] : null);
/** "write src/a.js": what a call is, for a call that did not go through. */
export function deedOf(tool, label) {
  const w = wordsOf(tool);
  const l = flat(label);
  return tool === 'shell.run' && l ? l : ((w ? w[0] : safe(tool)) + ' ' + l).trim();
}
/** "Run npm test?": the same as a question. */
export function questionOf(tool, label) {
  const w = wordsOf(tool);
  const l = flat(label);
  const verb = w ? w[0][0].toUpperCase() + w[0].slice(1) : 'Use ' + safe(tool);
  return (verb + ' ' + l).trim() + '?';
}

/** "4 new lines", "+2 −1". */
export const sizeOf = (d) => (d.created ? d.added + ' new ' + (d.added === 1 ? 'line' : 'lines') : '+' + d.added + ' −' + d.removed);

const VERB = 8;
/** mark, word, what it was about (bold, wrapped under itself), and a few dim facts at the edge. */
export function nodeRows(mark, word, what, facts, { s, width }) {
  const lead = word.length <= VERB ? word.padEnd(VERB) : word;
  const at = 2 + lead.length + 1;
  const room = Math.max(8, width - at - 1);
  const rows = wrapDisplay(what, room); // whole: the harness already cuts a label (askView, stepView)
  const side = facts.filter(Boolean).join(' · ');
  const head = (mark === NODE ? s.dim(mark) : s.bold(mark)) + ' ' + lead + ' ';
  if (rows.length === 1) return twoSides(head + s.bold(rows[0]), side, { s, width, under: at });
  return [head + s.bold(rows[0]), ...rows.slice(1).map((r) => s.dim(RAIL) + ' '.repeat(at - 1) + s.bold(r)), ...(side ? [underRow(side, at, { s, width })] : [])];
}
export const whyRows = (text, { s, width }) => wrapDisplay(text, Math.max(8, width - 12)).map((r) => s.dim(RAIL + ' '.repeat(10) + r));

/**
 * A finished call. Only the states the harness calls done (DONE_STATES) are told in the past tense on a plain branch of
 * the line; a refused, failed, unconfirmed or unknown one has its own mark and says so in words.
 */
export function stepRows(e, ms, { s, width = 80 } = {}) {
  const time = Number.isFinite(ms) ? stepSecs(ms) : null;
  const size = e.diff ? sizeOf(e.diff) : null;
  const o = { s, width };
  const w = wordsOf(e.tool);
  const label = flat(e.label);
  if (DONE_STATES.includes(e.state)) return w ? nodeRows(NODE, w[2], label, [size, time], o) : nodeRows(NODE, 'used', (safe(e.tool) + ' ' + label).trim(), [size, time], o);
  const deed = deedOf(e.tool, e.label);
  if (e.state === 'DENIED') return [...nodeRows('✗', 'refused', deed, [time], o), ...(e.reason ? whyRows(flat(e.reason).slice(0, 400), o) : [])];
  if (e.state === 'FAILED') return [...nodeRows('✗', 'failed', deed, [time], o), ...(e.reason ? whyRows(flat(e.reason).slice(0, 400), o) : [])];
  if (e.state === 'UNCERTAIN') return [...nodeRows('?', 'not sure', deed, [size, time], o), ...whyRows(e.tool === 'shell.run' ? 'it ran, but how it ended was not seen' : NOTES.has(e.tool) ? 'it was not confirmed' : 'reading it back did not match', o)];
  return nodeRows('?', safe(e.state ?? 'unknown').toLowerCase().slice(0, 16), deed, [time], o);
}

/** A line cut every `room` columns, spaces kept (code is not words); a wide letter counts as two. */
function byColumns(text, room) {
  const parts = [''];
  let used = 0;
  for (const c of text) {
    const w = displayWidth(c);
    if (used + w > room) { parts.push(''); used = 0; }
    parts[parts.length - 1] += c;
    used += w;
  }
  return parts;
}
/** The changed lines under a step: number, + or −, text. A removed line is dim AND has its −. */
export function changeRows(d, { s, width = 80 } = {}) {
  if (!d?.rows?.length) return [];
  const nw = String(Math.max(...d.rows.map((r) => r.n))).length;
  const lead = 4 + nw + 3;
  const room = Math.max(8, width - lead - 1);
  const rows = d.rows.flatMap((r) => {
    const gone = r.kind === '-';
    const parts = byColumns(safe(r.text).replace(/\t/g, '  ').replace(/[\n\u2028\u2029]/g, ' '), room);
    const shown = parts.slice(0, 6);
    if (parts.length > 6) shown.push('…');
    return shown.map((p, i) => s.dim(RAIL + '   ' + (i === 0 ? String(r.n).padStart(nw) : ' '.repeat(nw))) + ' ' + (gone ? s.dim((i === 0 ? '−' : ' ') + ' ' + p) : (i === 0 ? '+' : ' ') + ' ' + p));
  });
  return d.more ? [...rows, s.dim(cutDisplay(RAIL + '   … ' + d.more + ' more changed ' + (d.more === 1 ? 'line' : 'lines'), width - 1))] : rows;
}

/** Everything under a finished call: its changed lines, the goal the rules engine read back. */
export function detailRows(e, o = {}) {
  const { s } = o;
  const under = (t) => wrapDisplay(safe(t).replace(/\t/g, '  '), Math.max(8, (o.width ?? 80) - 5)).map((r) => s.dim(RAIL + '   ' + r));
  return [...changeRows(e.diff, o),
    ...(e.goalReadBack ? String(e.goalReadBack).split('\n').slice(0, 20).flatMap(under) : []),
    ...(Array.isArray(e.goalSteps) && e.goalSteps.length ? [...under('Steps the rules engine derived:'), ...e.goalSteps.slice(0, 10).flatMap((t, i) => under('  ' + (i + 1) + '. ' + t))] : [])];
}
export function foldRows(rows, { s, width = 80 }, max = COLLAPSE_ROWS) {
  if (rows.length <= max + 1) return { rows, cut: 0 };
  const cut = rows.length - max;
  return { rows: [...rows.slice(0, max), s.dim(cutDisplay(RAIL + '   … ' + cut + ' more ' + (cut === 1 ? 'line' : 'lines') + ' (ctrl+o shows all)', width - 1))], cut };
}

// ---- the plan (the AI's own list; the harness does not check it, and the row says whose it is) ----

const PLAN_NODE = Object.freeze({ completed: YOU, in_progress: TURN[0], pending: FREE });
function planHead(plan, { s, width = 80 }, end = '') {
  const n = plan.filter((p) => p.status === 'completed').length + '/' + plan.length;
  return s.dim(RAIL + ' plan ') + n + s.dim(cutDisplay(end + "  the AI's own list", Math.max(4, width - 8 - n.length)));
}
function planRow(p, { s, width, final = false }) {
  const said = p.status !== 'in_progress' ? '' : final ? '  not finished' : '  now';
  const tail = said.length + 17 > width ? '' : said;
  const text = cutDisplay(flat(p.content), Math.max(10, width - 6 - tail.length));
  const row = (PLAN_NODE[p.status] ?? FREE) + ' ' + text;
  return s.dim(RAIL) + ' ' + (p.status === 'completed' ? s.dim(row) : p.status === 'in_progress' ? s.bold(row) + s.dim(tail) : row);
}
/** The pinned plan, never more than `maxRows` rows: a long one shows the steps around the one in progress. */
export function planPin(plan, { s, width = 80, maxRows = PLAN_PIN_ROWS } = {}) {
  if (!plan?.length || maxRows < 2) return [];
  const o = { s, width };
  const room = maxRows - 1;
  if (plan.length <= room) return [planHead(plan, o), ...plan.map((p) => planRow(p, o))];
  let at = plan.findIndex((p) => p.status === 'in_progress');
  if (at < 0) at = plan.findIndex((p) => p.status === 'pending');
  if (at < 0) at = plan.length - 1;
  if (room < 3) return [planHead(plan, o), planRow(plan[at], o)];
  let from = Math.max(0, at - 1);
  let count = room - (from > 0 ? 1 : 0) - 1;
  if (from + count <= at) from = at;
  if (from + count >= plan.length) { count = room - 1; from = plan.length - count; }
  const note = (steps, where) => (steps.length ? [s.dim(RAIL + ' … ' + steps.length + ' ' + where + ' (' + steps.filter((p) => p.status === 'completed').length + ' done)')] : []);
  return [planHead(plan, o), ...note(plan.slice(0, from), 'above'), ...plan.slice(from, from + count).map((p) => planRow(p, o)), ...note(plan.slice(from + count), 'below')];
}
/** The plan when the run ended: one row when every step is done, else every step, the unfinished one named. */
export function planEnd(plan, { s, width = 80 } = {}) {
  if (!plan?.length) return [];
  const head = planHead(plan, { s, width }, plan.every((p) => p.status === 'completed') ? ' done' : ' when the run ended');
  return plan.every((p) => p.status === 'completed') ? [head] : [head, ...plan.map((p) => planRow(p, { s, width, final: true }))];
}

// ---- what is happening now ----

const RUNNING_ROWS = 4;
export function runningNow(calls, { s, width = 80, tick = 0, now = 0 } = {}) {
  const glyph = TURN[Math.floor(tick / 2) % TURN.length];
  const rows = calls.slice(0, RUNNING_ROWS).map((c) => {
    const w = wordsOf(c.tool);
    const time = fmtSecs(now - c.at);
    const word = w ? w[1] : 'using';
    const lead = word.length <= VERB ? word.padEnd(VERB) : word;
    const what = ((w ? '' : safe(c.tool) + ' ') + flat(c.label)).trim();
    const text = cutDisplay(what, Math.max(8, width - lead.length - time.length - 7));
    return twoSides(s.bold(glyph) + ' ' + lead + ' ' + s.bold(text), time, { s, width })[0];
  });
  return calls.length > RUNNING_ROWS ? [...rows, s.dim(RAIL + ' … ' + (calls.length - RUNNING_ROWS) + ' more running')] : rows;
}
/** The row for work that is not a call: the AI is thinking, a check runs. */
export const workingRow = (tick, doing, secs, { s, width = 80 }) => twoSides(s.bold(TURN[Math.floor(tick / 2) % TURN.length]) + ' '
  + cutDisplay(flat(doing), Math.max(8, width - 6 - String(secs).length)).replace(/…$/, '') + '…', String(secs), { s, width })[0];

export const lostRows = (c, o) => [...nodeRows(LOST, 'lost', deedOf(c.tool, c.label), [], o), ...whyRows('no result: the run ended before this step reported', o)];

// ---- a question ----

// A command under a question keeps its indent on every row it wraps to.
const indented = (l, width) => { const pad = ' '.repeat(Math.min(/^ */.exec(l)[0].length, 8)); return wrapDisplay(l.slice(pad.length), Math.max(8, width - pad.length)).map((r) => pad + r); };

/** The answers a waiting question takes, by kind, in order; the first one is chosen when the question opens. */
export const ANSWERS = Object.freeze({
  step: [['y', 'yes', true], ['n', 'no', false], ['a', 'always in this project', 'always']],
  once: [['y', 'yes, this once', true], ['n', 'no', false]],
  acp: [['y', 'yes', true], ['n', 'no', false]],
});
export const answersFor = (kind) => ANSWERS[kind] ?? ANSWERS.acp;
/** The question itself, whole, every line of it: printed once, above, so it can always be read (and scrolled back to). */
export const questionRows = (text, { s, width = 80 }) => safe(text).split('\n').flatMap((l) => indented(l.replace(/\t/g, '  '), Math.max(8, width - 3)))
  .map((r, i) => (i === 0 ? s.bold(ASK + ' ' + r) : s.dim(RAIL) + ' ' + s.bold(r)));
/**
 * The pinned answers, right under the printed question. `moved`: something was printed after it, so its words come again
 * on a row of their own. In a low window it is one or two rows, and nothing else is pinned beside it.
 */
export function askPin(ask, { s, width = 80, small = false } = {}) {
  if (!ask) return [];
  const answers = answersFor(ask.kind);
  const at = Math.max(0, Math.min(answers.length - 1, ask.at ?? 0));
  const title = ask.moved ? [s.bold(ASK + ' ' + cutDisplay(flat(ask.title), Math.max(10, width - 4)))] : [];
  if (small) return [...title, s.dim(FOOT) + ' ' + answers.map(([k, w], i) => { const word = w.split(/[ ,]/)[0]; return i === at ? s.bold('[' + k + '] ' + word) : k + ' ' + word; }).join(width < 30 ? ' ' : '  ')];
  return [...(title.length ? [s.dim(RAIL), ...title] : []), s.dim(RAIL),
    ...answers.map(([k, full], i) => { const w = cutDisplay(full, width - 8); return s.dim(RAIL) + ' ' + (i === at ? s.bold(YOU + ' ' + w) : FREE + ' ' + w) + '  ' + s.dim(k); }),
    s.dim(FOOT + ' ' + cutDisplay('↑ ↓ choose · enter pick · esc no', width - 3))];
}

export function nextRow(text, { s, width = 80 } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return [s.dim(RAIL + ' next  ') + cutDisplay(safe(text).split('\n')[0], Math.max(10, width - 9)), ...(width >= 54 ? [s.dim(RAIL + '       goes when this task ends · esc stops it now')] : [])];
}

/**
 * The rows pinned above the input while a task runs, never more than `maxRows`: the plan gives way first. While a question
 * waits, its answers are the only thing pinned: nothing stands between them and the question, and nothing pushes them off.
 */
export function pinRows(view, { s, width = 80, maxRows = 16, tick = 0, now = 0, frame = null, ask = null, queued = null } = {}) {
  if (ask) {
    const full = askPin(ask, { s, width });
    return (full.length <= maxRows ? full : askPin(ask, { s, width, small: true })).slice(-Math.max(1, maxRows));
  }
  const busy = view.running.length ? runningNow(view.running, { s, width, tick, now }) : frame === null ? [] : [frame].flat();
  const tail = [...busy, ...nextRow(queued, { s, width })];
  const panel = planPin(view.plan, { s, width, maxRows: Math.min(PLAN_PIN_ROWS, maxRows - tail.length - 2) });
  const air = s.dim(RAIL);
  return (panel.length ? [air, ...panel, air, ...tail] : tail).slice(-Math.max(1, maxRows));
}

// ---- the end of a task ----

const END_HEAD = Object.freeze({ REFUSED: 'refused', FAILED: 'failed', UNCERTAIN: 'not confirmed', INCOMPLETE: 'did not finish', CANCELLED: 'cancelled', NOT_SAVED: 'not saved', STOPPED: 'stopped' });
const count = (n, one, many) => n + ' ' + (n === 1 ? one : many);
/** A mark, a head in bold, then its words, wrapped under themselves. */
export function endRows(mark, head, text, { s, width = 80 } = {}) {
  const at = 2 + displayWidth(head) + 2;
  const first = Math.max(8, width - at - 1);
  if (!text) return [s.bold(mark + ' ' + head)];
  const rows = wrapDisplay(text, at > 24 || width < 50 ? Math.max(8, width - 3) : first);
  return at > 24 || width < 50 ? [s.bold(mark + ' ' + head), ...rows.map((r) => '  ' + s.dim(r))]
    : [s.bold(mark + ' ' + head) + '  ' + s.dim(rows[0]), ...rows.slice(1).map((r) => ' '.repeat(at) + s.dim(r))];
}
/**
 * The end of a run on Scarloop's own agent: the answer (only when it did not stream in), the quiet lines, then the last
 * mark. ✓ only when the run ended well and nothing needs a look (ui.mjs attentionOf); files are counted from the view's
 * own list (each was written, then read back).
 */
export function finishRows(b, { s, width = 80, answerShown = false, answerRows, changed = [], quiet = true, by = null, totalMs = 0, tokens = 0, estimated = false } = {}) {
  const rows = [];
  const dim = (t) => wrapDisplay(safe(t), Math.max(8, width - 3)).forEach((r) => rows.push(s.dim(RAIL + ' ' + r)));
  if (!answerShown) {
    const { body } = splitAnswer(b.answer);
    if (body) { rows.push(s.dim(RAIL)); for (const r of answerRows(body)) rows.push(r === '' ? s.dim(RAIL) : s.dim(RAIL) + ' ' + r); }
  }
  rows.push(s.dim(RAIL));
  const before = rows.length;
  if (b.goal?.status === 'proven') dim('goal proven by the rules engine from what the harness observed' + (b.goal.usedKept?.length ? ', using kept rules: ' + b.goal.usedKept.map(safe).join(', ') : ''));
  for (const k of b.rules?.kept ?? []) dim('rule kept for this project: ' + safe(k.name) + ' (proven in ' + k.provenRuns + ' runs)  /rules');
  for (const k of b.tools?.kept ?? []) dim('tool kept for this project: learned__' + safe(k.name) + ' (held-out ' + safe(k.heldOut) + ')  /tools');
  const rl = quiet && b.front ? rulesLine(b.front) : null;
  const ml = quiet ? memoryLine(b.front ? b.front.memory : b.memory) : null;
  if (rl) dim(rl);
  if (ml) dim(ml);
  if (by) dim(by); // which model did it, and why that one
  if (rows.length > before) rows.push(s.dim(RAIL));
  const attention = attentionOf(b);
  const well = (b.state === 'VERIFIED' || b.state === 'NO_EFFECTS' || b.state === 'SAVED');
  // Changes the harness confirmed that came with no file of their own (a command made them, a note was written).
  const o = b.runOutcome;
  const confirmed = Math.max(0, (Number(o?.verified) || 0) - (Number.isInteger(b.quietCommands) ? b.quietCommands : 0));
  const files = changed.length ? count(changed.length, 'file changed, checked', 'files changed, each one checked') : confirmed ? count(confirmed, 'change, checked', 'changes, each one checked') : null;
  const cost = [fmtSecs(totalMs), ...(tokens > 0 ? [(estimated ? 'about ' : '') + tokens.toLocaleString('en-US') + ' tokens'] : [])];
  if (well && attention === null) {
    const failed = (b.toolCalls ?? []).filter((c) => c?.state === 'FAILED').length;
    const none = b.state === 'NO_EFFECTS' && (b.toolCalls?.length ?? 0) > 0 && !files ? 'nothing changed' + (failed ? ' · ' + count(failed, 'step failed', 'steps failed') : '') : null;
    rows.push(...endRows('✓', 'done', [files ?? none, ...cost].filter(Boolean).join(' · '), { s, width }));
  } else {
    const stopped = (b.toolCalls ?? []).some((c) => c?.state === 'DENIED' || c?.state === 'FAILED');
    const head = !well ? END_HEAD[b.state] ?? flat(b.state ?? 'no result').toLowerCase() : b.state === 'NO_EFFECTS' && !files && stopped ? 'nothing changed' : 'done, but look at this';
    // The head already says the state: the attention line does not say it again.
    // (Here a done step is a branch, not a tick, so the words do not speak of one.)
    const parts = String(attention ?? '').replace('the ✓ steps above', 'the steps above').split(' · ').map((p) => (p.startsWith(head + ': ') ? p.slice(head.length + 2) : p)).filter((p) => p && p !== head && p !== b.state);
    rows.push(...endRows(well && head !== 'nothing changed' ? '!' : '✗', head, [...parts, files, '/details', ...cost].filter(Boolean).join(' · '), { s, width }));
  }
  return rows;
}

// ---- the input and its lists ----

/** A key or a command and what it does, one per row; long words wrap under themselves, or under the key in a narrow window. */
export function keyRows(rows, { s, width = 80, key = 16, bold = true } = {}) {
  const name = (k) => (bold ? s.bold(k) : k);
  const stacked = width < key + 28;
  return rows.flatMap(([k, what]) => {
    const long = stacked || displayWidth(k) > key - 2;
    const lead = stacked ? 4 : key + 2;
    const text = wrapDisplay(what, Math.max(8, width - lead - 1)).map((r) => ' '.repeat(lead) + s.dim(r));
    return long ? [...wrapDisplay(k, Math.max(8, width - 3)).map((r) => '  ' + name(r)), ...text] : ['  ' + name(k) + ' '.repeat(key - displayWidth(k)) + text[0].slice(lead), ...text.slice(1)];
  });
}

const LINE_MODE = Object.freeze({ auto: 'full auto', ask: 'ask before changes', read: 'read only' });
/** The one dim row under the input. Parts are dropped from its end when the window is narrow (input-box.mjs fitStatus). */
export function footLine({ busy = false, context = null, queued = false, runMode = 'auto', asking = false, goal = null, agent = null } = {}) {
  if (asking === 'once') return 'waiting for you: y or n · it cannot be undone, so it is asked every time';
  if (asking === 'acp') return 'waiting for you: y or n · the outside agent\'s questions are never remembered';
  if (asking) return 'waiting for you: y, n or a · a rule still decides after you';
  const g = goal ? ['goal: ' + cutDisplay(safe(goal), 25)] : [];
  const a = typeof agent === 'string' && agent ? ['agent: ' + safe(agent)] : [];
  const mode = LINE_MODE[runMode] ?? safe(runMode);
  if (busy) return ['esc stops it', queued ? 'your next message is queued' : 'you can type the next message', mode, ...a, ...g].join(' · ');
  return [mode, ...a, ...g, ...(context ? [context] : []), 'shift+tab changes it', '? for keys'].join(' · ');
}

/** A list under the input, hung on the line: a full dot on the chosen row, empty dots on the others. */
export function listRows(items, at, foot, { s, width = 80, title = null } = {}) {
  const nameWidth = Math.min(18, Math.max(0, ...items.map((m) => displayWidth(m.name))) + 2);
  return [s.dim(RAIL), ...(title ? [s.dim(RAIL) + ' ' + s.bold(cutDisplay(title, width - 4))] : []),
    ...items.map((m, i) => {
      const name = m.name + ' '.repeat(Math.max(m.about ? 2 : 0, nameWidth - displayWidth(m.name)));
      const row = cutDisplay(name, width - 6);
      const about = cutDisplay(m.about ?? '', Math.max(0, width - 6 - displayWidth(row)));
      return s.dim(RAIL) + ' ' + (i === at ? s.bold(YOU + ' ' + row + about) : FREE + ' ' + row + s.dim(about));
    }), s.dim(FOOT + ' ' + foot)];
}
