// The look of the CLI in a terminal (2026-11-11). Black and white only (the brand): weight, dimness and
// one inverse badge carry the structure, never a colour. Used only when stdout is a terminal; a pipe, a
// script or a test keeps the plain line format (cli.mjs), so nothing that parses the output changes.
// NO_COLOR (https://no-color.org) keeps the layout and drops every escape code.

import { safeText } from './safe-text.mjs';
import { INSTRUCTION_RULES } from './project-instructions.mjs';
import { cutAt } from './quote-block.mjs';

const ESC = '\u001b[';
export function styler(enabled) {
  const wrap = (open, close) => (s) => (enabled ? ESC + open + 'm' + s + ESC + close + 'm' : String(s));
  return { bold: wrap('1', '22'), dim: wrap('2', '22'), inverse: wrap('7', '27'), underline: wrap('4', '24'),
    // 2026-12-19: colour for STATE only (done, failed, needs you, running), on a mark, never on chrome or body text.
    // The live run view (live-view.mjs) is the only user; NO_COLOR drops them like every other code.
    ok: wrap('32', '39'), bad: wrap('31', '39'), warn: wrap('33', '39'), run: wrap('36', '39') };
}

/** Pretty output: a terminal on stdout and not turned off with SCARLOOP_PLAIN=1. */
export function prettyMode(env, isTTY) {
  if (!isTTY || env.SCARLOOP_PLAIN === '1') return null;
  return { color: !('NO_COLOR' in env) || env.NO_COLOR === '' ? true : false };
}

const WIDTH = 76;
/**
 * Text from the model, a tool or the harness, made safe for a terminal: no escape or other control characters
 *  (C0 apart from newline and tab, DEL, C1), so an answer cannot move the cursor, recolour or retitle the window.
 */
export const safe = (v) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const visible = (s) => String(s).replace(/\u001b\[[0-9;]*m/g, '');
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - visible(s).length));

function wrapText(text, width) {
  const out = [];
  for (const para of String(text).split('\n')) {
    if (para.trim() === '') { out.push(''); continue; }
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (line && (line + ' ' + word).length > width) { out.push(line); line = word; } else line = line ? line + ' ' + word : word;
    }
    if (line) out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

const STATE_WORDS = {
  VERIFIED: 'done, every change confirmed',
  NO_EFFECTS: 'done, nothing changed',
  REFUSED: 'refused',
  UNCERTAIN: 'not confirmed',
  STOPPED: 'stopped at a limit',
};
const STEP = {
  VERIFIED: { mark: '✓', word: 'written, read back, matches' },
  READ: { mark: '·', word: 'read' },
  DENIED: { mark: '✗', word: 'refused' },
  UNCERTAIN: { mark: '?', word: 'written, read-back did not match' },
};

/** A command step's words: it ran and its exit was observed, never "written, read back". */
const COMMAND_STEP = {
  VERIFIED: { mark: '✓', word: 'ran' },
  UNCERTAIN: { mark: '?', word: 'ran, exit not observed' },
};

/**
 * The answer without the harness's own trailing lines ("Run record: …", "Read check: …"), which the checks block
 *  shows from structured fields instead. Only trailing lines go: one the model wrote mid-answer stays as text.
 */
export function splitAnswer(answer) {
  const lines = safe(answer).split('\n');
  while (lines.length && (/^(Run record|Read check):/.test(lines[lines.length - 1]) || lines[lines.length - 1].trim() === '')) lines.pop();
  return { body: lines.join('\n').trim() };
}

const n = (k, one, many) => k + ' ' + (k === 1 ? one : many);
/** The checks, from the run's structured fields only. Each is [ok, text]. */
export function checksOf(b) {
  const out = [];
  const o = b.runOutcome;
  if (o && o.effects > 0) {
    // A command that changed no file is not a change: shown apart (harness quietCommands).
    const quiet = Number.isInteger(b.quietCommands) ? b.quietCommands : 0;
    const changes = Math.max(0, o.verified - quiet);
    if (changes > 0) out.push([true, n(changes, 'change', 'changes') + ' confirmed by reading it back']);
    if (quiet > 0) out.push([true, n(quiet, 'command', 'commands') + ' ran and changed no files']);
    if (o.unverified > 0) out.push([false, n(o.unverified, 'change', 'changes') + ' not confirmed by read-back']);
    // A refused attempt never ran, so it is not a change that was not done (it shows as refused in the steps).
    const notDone = Math.max(0, o.notDone - (Number.isInteger(b.refusedIntents) ? b.refusedIntents : 0));
    if (notDone > 0) out.push([false, n(notDone, 'change was', 'changes were') + ' not done']);
  }
  // NeSy: the engine's verdict on the model's own goal program (proven only from what the harness observed).
  const g = b.goal;
  if (g) {
    if (g.status === 'proven') out.push([true, 'goal proven by the rules engine' + (g.revisions ? ' (goal revised ' + n(g.revisions, 'time', 'times') + ')' : '')]);
    else out.push([false, (g.status === 'unknown' ? 'goal could not be checked: ' : 'goal not proven: ') + safe((g.because ?? [])[0] ?? '')]);
  }
  const r = b.readCheck;
  if (r && r.checked) {
    if (r.unfounded > 0) out.push([false, n(r.unfounded, 'name', 'names') + ' in the answer ' + (r.unfounded === 1 ? 'was' : 'were') + ' not in what the tools returned']);
    if (r.missing > 0) out.push([false, n(r.missing, 'item', 'items') + ' the tools returned ' + (r.missing === 1 ? 'was' : 'were') + ' left out of the answer']);
    if (r.unfounded === 0 && r.missing === 0) out.push([true, 'the answer matches what the tools returned']);
  }
  return out;
}

// r3: views follow what happened: a step refused as not fresh, never the start-of-run `writable` flag.
export const NOT_FRESH_LINE = 'some changes were refused: the sign-in was not fresh (see the steps)';
export const notFreshStep = (b) => (Array.isArray(b?.toolCalls) ? b.toolCalls : []).some((c) => c?.ruleId === 'gateway.SESSION_NOT_FRESH');

export function renderRun(b, prompt, mode) {
  const s = styler(mode.color);
  const ok = b.state === 'VERIFIED' || b.state === 'NO_EFFECTS';
  const rule = s.dim('─'.repeat(WIDTH));
  const { body } = splitAnswer(b.answer);
  const checks = checksOf(b);
  const doubt = ok && checks.some(([good]) => !good);
  const head = s.inverse(s.bold(' SCARLOOP ')) + '  ' + s.bold((doubt ? '! ' : ok ? '✓ ' : '✗ ') + (STATE_WORDS[b.state] ?? b.state) + (doubt ? ', but check the answer' : ''))
    + (notFreshStep(b) ? s.dim('  (' + NOT_FRESH_LINE + ')') : ''); // r3: what happened, not the start-of-run flag
  const lines = ['', head, rule];
  lines.push(s.dim('task   ') + wrapText(safe(prompt), WIDTH - 7).join('\n       '));
  if (b.front?.line) lines.push(s.dim(safe(b.front.line)));
  // M3: the instruction files read, and every one not read, left out or cut, so a loss is visible, through safeText,
  // so a control becomes a space and a bidi or zero-width character shows as a visible escape. Paths and reasons go
  // through an allow list (letters, marks, digits of any script and /. _ - + @ ~ space; reasons also ':'), so no
  // look-alike dot, bracket or full-width comma reaches the line and a folder name cannot forge a segment.
  const BS = String.fromCodePoint(92);
  const PATH_OK = new RegExp('^[' + BS + 'p{L}' + BS + 'p{M}' + BS + 'p{N}/._+@~ -]$', 'u');
  // Letters and digits that look like a dot, comma or colon are replaced too: Arabic and extended Arabic-Indic zero,
  // Mongolian, modifier letters, Devanagari high dot, Lisu tone letters.
  const LOOK_ALIKES = new Set([0x1427, 0x318d, 0xa78f, 0x0660, 0x06f0, 0x18df, 0x02d1, 0x0971, 0xa4f8, 0xa4f9, 0xa4fd, 0x02d0]);
  const keepChars = (x, extra) => Array.from(String(x ?? '')).map((c) => ((PATH_OK.test(c) || extra.includes(c)) && !LOOK_ALIKES.has(c.codePointAt(0)) ? c : '?')).join('');
  // CleanPath's own cut mark (U+2026 '(+' 1 to 7 digits ')' U+2026) is passed through unchanged, so the count shows as
  // a number; every other character still goes through keepChars. split() with one capture group puts each mark at an
  // odd index.
  const ELL = String.fromCodePoint(0x2026);
  const CUT_MARK = new RegExp('(' + ELL + BS + '(' + BS + '+[0-9]{1,7}' + BS + ')' + ELL + ')', 'u');
  const p = (x) => String(x ?? '').split(CUT_MARK).map((part, i) => (i % 2 === 1 ? part : keepChars(part, ''))).join('');
  const r = (x) => keepChars(x, ':');
  const readFiles = Array.isArray(b.instructions) ? b.instructions : [];
  const lostFiles = Array.isArray(b.instructionNotes) ? b.instructionNotes : [];
  if (readFiles.length > 0 || lostFiles.length > 0) {
    const parts = [];
    if (readFiles.length > 0) parts.push('read ' + readFiles.map(p).join(', '));
    for (const note of lostFiles) {
      if (note?.why === 'not read') parts.push('not read: ' + p(note.path) + ' (' + r(note.reason) + ')');
      else if (note?.why === 'left out') parts.push('left out: ' + p(note.path));
      else if (note?.why === 'cut short') parts.push('cut short: ' + p(note.path));
      else if (note?.why === 'folders above not read') parts.push('folders above ' + p(note.path) + ' not read');
      else parts.push(note?.why + ': ' + p(note?.path));
    }
    const text = parts.join(' ' + String.fromCodePoint(0xb7) + ' ');
    lines.push(s.dim('instructions ') + wrapText(safeText(text), WIDTH - 13).join(String.fromCodePoint(10) + ' '.repeat(13)));
  }
  // m6: a replay names its instructions rule; a run that started helpers names the helper rule.
  if (b.instructionsRule === INSTRUCTION_RULES.replay) {
    lines.push(s.dim('instructions ') + safeText(INSTRUCTION_RULES.replay));
  }
  const HELPER_STARTERS = ['agent.delegate', 'agent.swarm', 'agent.spawn', 'agent.message'];
  const runCalls = Array.isArray(b.toolCalls) ? b.toolCalls : [];
  const startedHelpers = runCalls.some((c) => HELPER_STARTERS.includes(c?.tool));
  if (startedHelpers) {
    lines.push(s.dim('helpers ') + safeText(INSTRUCTION_RULES.helper));
  }
  // The custom command this run carried, on one line through safeText (what was ignored, the model, shell blocks, a
  // cut).
  const cmd = b.command;
  if (cmd && typeof cmd === 'object' && !Array.isArray(cmd)) {
    const dot = ' ' + String.fromCodePoint(0xb7) + ' ';
    const ignored = Array.isArray(cmd.ignored) ? cmd.ignored : [];
    const sentence = 'command /' + cmd.name + ' from ' + cmd.path + ' (' + (cmd.scope === 'home' ? 'yours' : 'project') + ')'
      + (ignored.length ? dot + 'ignored: ' + ignored.join(', ') : '')
      + (cmd.model?.asked && !cmd.model.used ? dot + 'model ' + cmd.model.asked + ' not used' : '')
      + (cmd.shellBlocks ? dot + 'its shell blocks were not run' : '')
      + (cmd.cut ? dot + 'cut short' : '');
    lines.push(s.dim(safeText(sentence)));
  }
  // The helper agent files of this run (only when the switch was on): the names offered, at most 5 problems, and each
  // helper used. The harness always sends agentFiles with arrays (its run body), and agent and tool names match
  // /^[a-z0-9][a-z0-9-]*$/ or are Scarloop tool names; every line still goes through safeText. A run with no agent files
  // to speak of shows nothing (only offered, problems, or used make the lines). m7: a body from another build never
  // throws: nothing is shown unless every list is an array.
  const af = b.agentFiles;
  let afShown = af !== null && typeof af === 'object' && af.switch === 'on';
  if (afShown && !Array.isArray(af.offered)) afShown = false;
  if (afShown && !Array.isArray(af.notOffered)) afShown = false;
  if (afShown && !Array.isArray(af.problems)) afShown = false;
  if (afShown && !Array.isArray(af.used)) afShown = false;
  // fix round 3: notices (body lines that read like limits) are shown only when they are an array; any other value is
  // ignored and hides nothing else.
  let afNotices = [];
  if (afShown && Array.isArray(af.notices)) afNotices = af.notices;
  if (afShown && (af.offered.length > 0 || af.problems.length > 0 || af.used.length > 0 || afNotices.length > 0)) {
    const dot = ' ' + String.fromCodePoint(0xb7) + ' ';
    lines.push(s.dim('helpers  ') + safeText('offered: ' + (af.offered.join(', ') || 'none')
      + (af.notOffered.length ? dot + 'not offered: ' + af.notOffered.join(', ') : '')));
    // m2: a problem's lead (the part before its first ': ', a path from disk) goes through the allow list p(), so no
    // ': ', ',', middle dot or bracket from a file name can forge a segment; the rest through safeText. m5': a lead in
    // your own agents folder ('<scarloop home>/agents...') shows that prefix as 'your agents folder'.
    const OWN_AGENTS = '<scarloop home>/agents';
    const lead = (x) => (x.startsWith(OWN_AGENTS) ? 'your agents folder' + p(x.slice(OWN_AGENTS.length)) : p(x));
    for (const problem of af.problems.slice(0, 5)) {
      const text = String(problem ?? '');
      const at = text.indexOf(': ');
      const shown = at < 0 ? lead(text) : lead(text.slice(0, at)) + ': ' + safeText(text.slice(at + 2));
      lines.push('  ' + s.dim(shown));
    }
    if (af.problems.length > 5) lines.push('  ' + s.dim('and ' + (af.problems.length - 5) + ' more: /subagents'));
    // At most 5 notices, the same lead treatment as problems, then how many more.
    for (const notice of afNotices.slice(0, 5)) {
      const text = String(notice ?? '');
      const at = text.indexOf(': ');
      const shown = at < 0 ? lead(text) : lead(text.slice(0, at)) + ': ' + safeText(text.slice(at + 2));
      lines.push('  ' + s.dim(shown));
    }
    if (afNotices.length > 5) lines.push('  ' + s.dim('and ' + (afNotices.length - 5) + ' more notes: /subagents'));
    for (const u of af.used) {
      // m7: a used entry is shown only when it is an object with arrays tools, ignored and unknown.
      if (u === null || typeof u !== 'object') continue;
      if (!Array.isArray(u.tools)) continue;
      if (!Array.isArray(u.ignored)) continue;
      if (!Array.isArray(u.unknown)) continue;
      // m5/m7: a helper model that was asked and not served is said, cut to 60 characters.
      const m = u.model;
      const notServed = m !== null && typeof m === 'object' && typeof m.asked === 'string' && m.asked !== '' && m.used !== true;
      const sentence = 'helper ' + u.name + ': tools ' + (u.tools.join(', ') || 'none')
        + (u.ignored.length ? dot + 'ignored: ' + u.ignored.join(', ') : '')
        + (u.unknown.length ? dot + 'unknown tool names: ' + u.unknown.join(', ') : '')
        + (notServed ? dot + 'model ' + p(cutAt(m.asked, 60)) + ' not served: the run\'s model was used' : '');
      lines.push('  ' + s.dim(safeText(sentence)));
    }
  }
  lines.push('');
  lines.push(s.bold('steps') + s.dim('  each one decided by a rule; every change read back'));
  const calls = b.toolCalls ?? [];
  if (calls.length === 0) lines.push(s.dim('  (no tools used)'));
  calls.forEach((c, i) => {
    const st = (c.tool === 'shell.run' ? COMMAND_STEP[c.state] : null) ?? STEP[c.state] ?? { mark: '•', word: c.state };
    // A command ran (it was not "written"): its exit code, and its first output line under it.
    const ran = c.tool === 'shell.run' && c.state === 'VERIFIED' && Number.isInteger(c.exitCode);
    const word = c.state === 'DENIED' && c.reason ? 'refused: ' + safe(c.reason).slice(0, 60) : ran ? 'ran, exit ' + c.exitCode : st.word;
    lines.push('  ' + s.dim(String(i + 1).padStart(2)) + '  ' + (c.state === 'DENIED' || c.state === 'UNCERTAIN' ? s.bold(st.mark) : st.mark) + ' '
      + pad(s.bold(safe(c.tool)), 13) + ' ' + pad(word, 30) + ' ' + s.dim('rule ' + safe(c.ruleId) + '@' + safe(c.ruleVersion)));
    if (ran && c.firstLine) lines.push('       ' + s.dim('│ ' + safe(c.firstLine).slice(0, WIDTH - 9)));
    // F1: what a search or listing covered, and where it stopped: wrapped, never cut.
    if (typeof c.coverage === 'string' && c.coverage) for (const line of wrapText(safe(c.coverage), WIDTH - 9)) lines.push('       ' + s.dim('│ ' + line));
  });
  if (body) {
    lines.push('');
    lines.push(s.bold('answer'));
    // Markdown **bold** and `code` become terminal bold; the markers are dropped.
    for (const l of wrapText(body, WIDTH - 4)) lines.push(s.dim('  │ ') + l.replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, (_, a, c) => s.bold(a ?? c)));
  }
  if (b.error) { lines.push(''); lines.push(s.bold('error  ') + safe(b.error)); }
  if (b.goal && b.goal.readBack) {
    lines.push('');
    lines.push(s.bold('goal') + s.dim('  (written by the AI as rules; read back by the engine, not the AI)'));
    for (const l of String(b.goal.readBack).split('\n').slice(0, 40)) lines.push('  ' + safe(l));
    for (const why of (b.goal.because ?? []).slice(0, 6)) lines.push('  ' + s.dim((b.goal.status === 'proven' ? '✓ ' : '✗ ') + safe(why)));
  }
  if (b.rules && (b.rules.kept?.length || b.rules.refused?.length)) {
    lines.push('');
    lines.push(s.bold('rules') + s.dim('  (kept only when proven in several runs and checked by code)'));
    for (const k of b.rules.kept ?? []) lines.push('  ✓ kept: ' + safe(k.name) + s.dim(' — ' + safe(String(k.readBack).split('\n')[0])));
    for (const r of b.rules.refused ?? []) lines.push('  ' + s.dim('✗ not kept: ' + safe(r.name) + ' — ' + safe(r.why)));
  }
  if (b.tools && (b.tools.kept?.length || b.tools.refused?.length)) {
    lines.push('');
    lines.push(s.bold('tools') + s.dim('  (kept only after a contract check and a held-out replay of runs the learner never saw)'));
    for (const k of b.tools.kept ?? []) lines.push('  ✓ kept: learned__' + safe(k.name) + s.dim(' v' + k.version + ' — held-out ' + safe(k.heldOut) + ', written by ' + (k.learner === 'model' ? 'the AI' : 'the built-in learner')));
    for (const r of b.tools.refused ?? []) lines.push('  ' + s.dim('✗ not kept: ' + safe(r.name) + ' — ' + safe(r.code) + ': ' + safe(r.why)));
  }
  lines.push('');
  lines.push(s.bold('checks'));
  if (checks.length === 0) lines.push('  ' + s.dim('(nothing to check: no change was made and nothing was read)'));
  for (const [good, text] of checks) lines.push('  ' + (good ? '✓ ' + text : s.bold('✗ ' + text)));
  lines.push(rule);
  lines.push(s.dim('run ' + safe(b.runId) + '  ·  signed record: scarloop audit verify'));
  lines.push('');
  return lines.join('\n');
}

// The compact view, like Claude Code. Steps print one line each as they happen (repl.mjs), the answer streams in, and
// then at most ONE short line, only when something needs attention; the full view above is behind /details.
const END_WORDS = { REFUSED: 'refused', UNCERTAIN: 'not confirmed', INCOMPLETE: 'did not finish', CANCELLED: 'cancelled',
  NOT_SAVED: 'not saved to memory' };

/** The one attention line for a run, or null when every check passed and the run ended well. From structured fields only. */
export function attentionOf(b) {
  const parts = [];
  // A remember-only message ends SAVED (it went well) or NOT_SAVED (its answer says why).
  const ok = b.state === 'VERIFIED' || b.state === 'NO_EFFECTS' || b.state === 'SAVED';
  if (b.state === 'STOPPED') {
    parts.push('stopped: ' + safe(b.stoppedBy ?? 'a limit') + ' was reached' + (b.answer ? '' : ' before the AI wrote its answer; the ✓ steps above are done'));
  } else if (b.state === 'CANCELLED' && typeof b.stoppedBy === 'string' && b.stoppedBy) {
    parts.push('stopped: ' + safe(b.stoppedBy)); // O8: a run cancelled for a named reason (the sign-out) says why
  } else if (!ok) parts.push(END_WORDS[b.state] ?? safe(b.state));
  const refused = (b.toolCalls ?? []).filter((c) => c.state === 'DENIED').length;
  if (refused && b.state !== 'REFUSED') parts.push(refused + (refused === 1 ? ' step' : ' steps') + ' refused');
  for (const [good, text] of checksOf(b)) if (!good) parts.push(text);
  if (b.error && b.state !== 'CANCELLED') parts.push('error: ' + safe(b.error).slice(0, 100));
  if (notFreshStep(b)) parts.push(NOT_FRESH_LINE);
  // NeSy 2: an obligation still open at the end of the run (from the step monitor's rules).
  for (const o of b.obligations ?? []) parts.push('open: ' + safe(o.why));
  return parts.length ? parts.join(' · ') : null;
}

/** Markdown **bold** and `code` become terminal bold; the markers are dropped. One answer line, made safe. */
export const answerLine = (line, s) => safe(line).replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, (_, a, c) => s.bold(a ?? c));

/** The step lines of a finished run, for a run whose steps did not arrive live. Same words as the full view. */
export function compactSteps(b, mode) {
  const s = styler(mode.color);
  return (b.toolCalls ?? []).map((c) => {
    const st = (c.tool === 'shell.run' ? COMMAND_STEP[c.state] : null) ?? STEP[c.state] ?? { mark: '•', word: c.state };
    const ran = c.tool === 'shell.run' && c.state === 'VERIFIED' && Number.isInteger(c.exitCode);
    const word = c.state === 'DENIED' && c.reason ? 'refused: ' + safe(c.reason).slice(0, 60) : ran ? 'ran, exit ' + c.exitCode : st.word;
    return '  ' + st.mark + ' ' + s.bold(safe(c.tool)) + ' ' + s.dim(word);
  });
}

// The "rules:" line: what the front-door rules derived for this message, in plain words, so the symbolic part is seen.
const SKIP_WORDS = { switch_off: 'the front door is off', body_off: 'turned off for this run', short_followup: 'short follow-up',
  too_long: 'message too long to check', overruled: 'you sent it again to run it anyway', breaker: 'paused after failed checks',
  secret: 'the message looks like it holds a secret', aborted: 'cancelled' };
const UNKNOWN_WORDS = { invalid: 'no valid goal written', timeout: 'writer timeout', writer: 'the goal writer failed',
  fault: 'the check failed', not_run: 'the check could not run', limit: 'the check ran out of time' };
const RULES_MAX = 110;

/** The plain "rules: …" line for a run's front-door view, or null when there is no front at all. No colour. */
export function rulesLine(front) {
  if (!front || typeof front !== 'object') return null;
  const word = (map, w) => map[w] ?? (w ? safe(w).replace(/_/g, ' ').slice(0, 40) : 'no reason given');
  const list = (xs) => { const a = (Array.isArray(xs) ? xs : []).map((x) => safe(typeof x === 'string' ? x : x?.id ?? x?.facet ?? '')).filter(Boolean);
    return a.slice(0, 3).join(', ') + (a.length > 3 ? ' +' + (a.length - 3) + ' more' : ''); };
  const needs = list((front.goal?.needs ?? []).map((n) => n?.facet));
  const v = front.verdict;
  let head;
  if (v === 'skip') head = 'not run (' + word(SKIP_WORDS, front.why) + ')';
  else if (v === 'unknown') head = 'could not decide (' + word(UNKNOWN_WORDS, front.why) + ')';
  else if (v === 'plan' && front.kind === 'talk') head = 'just talk → answer only, no tools';
  else if (v === 'plan' && !needs) head = 'work, no tools named → go ahead';
  else if (v === 'plan') {
    // A plan needs only ONE need satisfied (P-some-sat), so name what is not ready; never claim "all".
    const notReady = list([...new Set([...(Array.isArray(front.blocked) ? front.blocked : []),
      ...(Array.isArray(front.unavailable) ? front.unavailable : []).map((u) => (typeof u === 'string' ? u : u?.id))]
      .map((x) => safe(x ?? '')).filter(Boolean))]);
    head = 'needs ' + needs + (notReady ? ' → not ready: ' + notReady + ' → the rest go ahead' : ' → ready → go ahead');
  }
  else if (v === 'cannot') head = 'needs ' + (needs || 'nothing named') + ' → not found: ' + (list(front.blocked) || 'a need') + ' → refused';
  else if (v === 'unavailable' && String(front.why ?? '').startsWith('chain_')) head = 'could not decide (' + word(UNKNOWN_WORDS, String(front.why).slice(6)) + ') → refused';
  else if (v === 'unavailable') head = 'needs ' + (needs || 'nothing named') + ' → off for this run: ' + (list(front.unavailable) || 'a tool') + ' → refused';
  else head = 'verdict ' + (safe(v) || 'none');
  const c = front.chainInfo ?? {};
  const tail = [c.rule ? safe(c.rule).slice(0, 30) : null,
    Number.isInteger(c.clauses) ? c.clauses + (c.clauses === 1 ? ' rule' : ' rules') : null,
    typeof c.us === 'number' && Number.isFinite(c.us) ? (c.us < 5 ? '<0.01' : (c.us / 1000).toFixed(2)) + ' ms' : null].filter(Boolean);
  const end = tail.length ? ' (' + tail.join(' · ') + ')' : '';
  const room = RULES_MAX - 'rules: '.length - end.length;
  return 'rules: ' + (head.length > room ? head.slice(0, Math.max(10, room - 1)) + '…' : head) + end;
}

// The "memory:" line: what the memory rules picked for this message, from the run's memory view only
// (body.front.memory, or body.memory when there was no door). No colour; every name and topic through safe().
const MEMORY_MAX = 110;
const MEMORY_REASONS = { short_followup: 'short follow-up', 'no door': 'no door' };
const SHORT_NOT_SAVED = 'short follow-up: use /remember';
const HOW_SHORT = { link2: 'two links away', always: 'preference' };

/** Up to 3 names made safe, then "+N more". */
const names3 = (xs) => {
  const a = (Array.isArray(xs) ? xs : []).map((x) => safe(x).replace(/\s+/g, ' ').slice(0, 64)).filter(Boolean);
  return a.slice(0, 3).join(', ') + (a.length > 3 ? ' +' + (a.length - 3) + ' more' : '');
};

/** The plain "memory: …" line for a run's memory view, or null when memory was not on for the run. */
export function memoryLine(m) {
  if (!m || typeof m !== 'object' || m.on !== true) return null;
  // A remember-only message (SAVED / NOT_SAVED): the save outcome is the whole line; its pick ran before the note was.
  if (m.saveOnly === true) {
    if (m.saved?.verdict === 'save') return 'memory: saved as note ' + safe(m.saved.name).slice(0, 64) + ' (read back confirmed)';
    if (typeof m.notSaved === 'string') return 'memory: not saved (' + safe(m.notSaved).slice(0, 60) + ')';
  }
  const word = (w) => MEMORY_REASONS[w] ?? (safe(w).replace(/_/g, ' ').slice(0, 40) || 'no reason given');
  const used = Array.isArray(m.used) ? m.used : [];
  const total = Number.isInteger(m.notes?.total) ? m.notes.total : 0;
  const usedNames = new Set(used.map((u) => u?.name));
  const why = (u) => {
    if (u?.how === 'link') {
      const f = names3(u.for);
      return f ? ' (link: needed for ' + f + ')' : ' (link)';
    }
    return HOW_SHORT[u?.how] ? ' (' + HOW_SHORT[u.how] + ')' : '';
  };
  const named = used.slice(0, 3).map((u) => safe(u?.name).slice(0, 64) + why(u)).join(', ')
    + (used.length > 3 ? ' +' + (used.length - 3) + ' more' : '');
  const count = 'used ' + used.length + ' of ' + total;
  // Each segment is [full, short?]; when the line is too long the short forms are used one at a time (the note
  // list first), then the line is cut.
  const segs = [];
  // A short "remember" that was not saved: that is the whole story, unless notes were still used (reused topics).
  const quiet = m.notSaved === SHORT_NOT_SAVED && !used.length;
  if (m.saved?.verdict === 'save') segs.push(['saved as note ' + safe(m.saved.name).slice(0, 64)]);
  else if (typeof m.notSaved === 'string') segs.push(['not saved (' + safe(m.notSaved).slice(0, 60) + ')']);
  // The pick ran before the save: a topic the note was just saved under is not a gap any more.
  const savedAbout = m.saved?.verdict === 'save' && Array.isArray(m.saved.about) ? m.saved.about : [];
  const gaps = names3((Array.isArray(m.gaps) ? m.gaps : []).filter((g) => !savedAbout.includes(g)));
  let usedSeg = null;
  if (m.picked) {
    if (m.reused && !quiet) segs.push(['not picked (short follow-up) · reused topics: ' + (names3(m.topics) || 'none')]);
    if (gaps && !used.length) segs.push(['nothing saved about ' + gaps]);
    if (used.length) { usedSeg = [count + ' notes: ' + named, count]; segs.push(usedSeg); }
    else if (!m.reused) segs.push([count + ' notes']);
    if (gaps && used.length) segs.push(['nothing saved about ' + gaps]);
    // Only lessons that exist and were left out are worth a word; "(just talk)" only when the message was talk.
    const lessonsLeft = m.lessons === 'none' && Number.isInteger(m.lessonCount) && m.lessonCount > 0;
    if (lessonsLeft && m.kind === 'talk') segs.push(['lessons: none (just talk)', 'lessons: none']);
    else if (lessonsLeft) segs.push(['lessons: none']);
  } else if (!quiet) segs.push(['not picked (' + word(m.reason) + ')']);
  const aiRead = (Array.isArray(m.aiRead) ? m.aiRead : []).filter((n) => !usedNames.has(n));
  if (aiRead.length) segs.push(['the AI also read: ' + names3(aiRead)]);
  if (Array.isArray(m.cut) && m.cut.length) segs.push(['cut: ' + names3(m.cut) + ' (over 6,000 chars)', 'cut: ' + names3(m.cut)]);
  if (!segs.length) return null;
  const order = [usedSeg, ...segs.filter((s) => s !== usedSeg)].filter((s) => s && s[1]);
  const short = new Set();
  const join = () => 'memory: ' + segs.map((s) => (short.has(s) ? s[1] : s[0])).join(' · ');
  let line = join();
  for (const s of order) {
    if (line.length <= MEMORY_MAX) break;
    short.add(s);
    line = join();
  }
  return line.length > MEMORY_MAX ? line.slice(0, MEMORY_MAX - 1) + '…' : line;
}

/**
 * The compact end of a run: the step lines (only when none arrived live), the answer (only when it did not stream in),
 * then the one attention line pointing at /details. Never the task, never the box.
 */
export function renderCompact(b, mode, { stepsShown = false, answerShown = false, rulesLine: showRules = true, summary = null, width = Infinity } = {}) {
  const s = styler(mode.color);
  const lines = [];
  if (!stepsShown) lines.push(...compactSteps(b, mode));
  if (!answerShown) {
    const { body } = splitAnswer(b.answer);
    if (body) { lines.push(''); for (const l of body.split('\n')) lines.push('  ' + answerLine(l, s)); }
  }
  const attention = attentionOf(b);
  // 2026-12-19: the end line: what changed and what the harness confirmed by reading it back (live-view.mjs runSummary:
  // good facts only, from the run's own fields). It gets the green ✓ only when the run ended well and nothing needs
  // attention; otherwise a neutral dot, and the attention line below says what is wrong.
  const endedWell = (b.state === 'VERIFIED' || b.state === 'NO_EFFECTS' || b.state === 'SAVED') && attention === null;
  if (summary) {
    // Cut into rows that fit the window, at a space (wrapDisplay), so the terminal never breaks a word at its edge.
    const rows = Number.isFinite(width) ? wrapDisplay(safe(summary), Math.max(20, width - 5)) : [safe(summary)];
    lines.push('');
    rows.forEach((row, i) => lines.push('  ' + (i === 0 ? (endedWell ? s.ok('✓') : '·') : ' ') + ' ' + s.dim(row)));
  }
  // NeSy: a proven goal is worth one quiet line; a goal that is not proven is in the attention line.
  if (b.goal?.status === 'proven') { if (!summary) lines.push(''); lines.push('  ' + s.dim('✓ goal proven by the rules engine from what the harness observed' + (b.goal.usedKept?.length ? ', using kept rules: ' + b.goal.usedKept.map(safe).join(', ') : '') + '  (/details)')); }
  for (const k of b.rules?.kept ?? []) lines.push('  ' + s.dim('✓ rule kept for this project: ' + safe(k.name) + ' (proven in ' + k.provenRuns + ' runs)  (/rules)'));
  for (const k of b.tools?.kept ?? []) lines.push('  ' + s.dim('✓ tool kept for this project: learned__' + safe(k.name) + ' (held-out ' + safe(k.heldOut) + ')  (/tools)'));
  // What the front-door rules derived, one quiet line (off with /settings rules-line off).
  const rl = showRules !== false && b.front ? rulesLine(b.front) : null;
  // 2.6: the memory line right under it, under the same switch (body.memory when there was no door).
  const ml = showRules !== false ? memoryLine(b.front ? b.front.memory : b.memory) : null;
  if (rl || ml) {
    if (!(summary || b.goal?.status === 'proven' || b.rules?.kept?.length || b.tools?.kept?.length)) lines.push('');
    if (rl) lines.push('  ' + s.dim(rl));
    if (ml) lines.push('  ' + s.dim(ml));
  }
  if (attention) { lines.push(''); lines.push('  ' + s.bold('! ' + attention) + s.dim('  (/details)')); }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

/** Tokens used against a budget, for the context indicator: "1,234 / 400,000 tokens (0%)". */
export function contextLine(used, budget) {
  const u = Math.max(0, Number(used) || 0);
  const b = Number(budget) || 0;
  if (b <= 0) return u.toLocaleString('en-US') + ' tokens';
  return u.toLocaleString('en-US') + ' / ' + b.toLocaleString('en-US') + ' tokens (' + Math.min(100, Math.round((u / b) * 100)) + '%)';
}

export function renderHelp(groups, mode) {
  const s = styler(mode.color);
  const lines = ['', s.inverse(s.bold(' SCARLOOP ')) + '  ' + s.bold('the governed agent harness on this computer'), ''];
  for (const [title, rows] of groups) {
    lines.push(s.bold(title));
    for (const [cmd, what] of rows) lines.push('  ' + pad(cmd, 36) + ' ' + s.dim(what));
    lines.push('');
  }
  return lines.join('\n');
}

// ---- (2026-11-19): your own message as a block, so it is the easiest thing to find when you scroll back ----

/** Signs outside those ranges that every terminal draws as a picture, two columns wide (✅ ❌ ⭐ ⚡ …). */
const WIDE_SIGNS = /^(?!\p{Regional_Indicator})\p{Emoji_Presentation}/u;
/** Columns a character takes on a terminal: 0 for combining marks and joiners, 2 for wide (CJK, emoji), else 1. */
export function charWidth(ch) {
  const c = ch.codePointAt(0);
  if (c === 0x200d || (c >= 0x0300 && c <= 0x036f) || (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0x20d0 && c <= 0x20ff) || (c >= 0xe0100 && c <= 0xe01ef)) return 0;
  if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xa960 && c <= 0xa97c) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff)
    || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd)
    || (c >= 0x16fe0 && c <= 0x18cff) || (c >= 0x1aff0 && c <= 0x1b2ff) || (c >= 0x1f18e && c <= 0x1f19a) || (c >= 0x1f200 && c <= 0x1f265) || WIDE_SIGNS.test(ch)) return 2;
  return 1;
}
/** Columns a plain string takes (no escape codes). */
export const displayWidth = (t) => [...String(t)].reduce((n, ch) => n + charWidth(ch), 0);

/** One line cut into rows of at most `width` columns: at a space when there is one in reach, else inside the word. */
export function wrapDisplay(line, width) {
  const w = Math.max(4, width);
  if (displayWidth(line) <= w) return [line];
  const rows = [];
  let rest = [...line];
  while (rest.length) {
    let used = 0;
    let n = 0;
    while (n < rest.length && used + charWidth(rest[n]) <= w) { used += charWidth(rest[n]); n++; }
    if (n >= rest.length) { rows.push(rest.join('')); break; }
    let at = n;
    while (at > 0 && rest[at - 1] !== ' ' && n - at < Math.floor(w / 2)) at--;
    if (at > 0 && rest[at - 1] === ' ') n = at; // a space is in reach: the row ends there
    rows.push(rest.slice(0, n).join('').replace(/ +$/, ''));
    rest = rest.slice(n);
    while (rest[0] === ' ' && rows.length) rest.shift();
  }
  return rows;
}

export const YOU_MAX_ROWS = 12;
/**
 * Your message as a block: a dim rule, a dim "you  HH:MM" label, then the words in bold, each row with a bar in the
 * left margin. A long message keeps the bar on every row up to YOU_MAX_ROWS, then says how many more rows there are
 * (the full text stays in the history). `width` is the terminal's columns, read at every call, never cached.
 */
export function youBlock(message, { s, width = 80, time = '' } = {}) {
  const cols = Math.max(20, Math.floor(width));
  const text = safe(message).replace(/\t/g, '  ');
  const rows = text.split('\n').flatMap((l) => wrapDisplay(l, cols - 3));
  const shown = rows.slice(0, YOU_MAX_ROWS);
  const gap = time ? ' '.repeat(Math.max(2, cols - 7 - displayWidth(time))) + time : '';
  return [s.dim('─'.repeat(cols - 1)), ' ' + s.bold('▌') + s.dim(' you' + gap),
    ...shown.map((r) => ' ' + s.bold('▌ ' + r)),
    ...(rows.length > shown.length ? [' ' + s.dim('▌ … ' + (rows.length - shown.length) + ' more ' + (rows.length - shown.length === 1 ? 'line' : 'lines') + ' (all of it is in the history)')] : [])].join('\n');
}

/** A duration as people read it on a timer: 0s, 59s, 1m 05s, 1h 00m 00s. `ms` is milliseconds; a negative value reads 0s. */
export function fmtSecs(ms) {
  const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (t < 60) return t + 's';
  const m = Math.floor(t / 60);
  if (m < 60) return m + 'm ' + String(t % 60).padStart(2, '0') + 's';
  return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm ' + String(t % 60).padStart(2, '0') + 's';
}
/** A finished step's own time, one decimal: 2.1s (a minute or more reads as fmtSecs). */
export const stepSecs = (ms) => (ms < 60_000 ? (Math.max(0, ms) / 1000).toFixed(1) + 's' : fmtSecs(ms));

/** What the terminal title says: the state of the session, text only. */
export const TITLE = { idle: 'Scarloop', working: 'Scarloop · working', asks: 'Scarloop · needs you', done: 'Scarloop · done' };
