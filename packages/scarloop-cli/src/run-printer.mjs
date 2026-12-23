// `scarloop run "<task>"` watched live (2026-12-19). The run's events arrive one by one (harness-client harnessStream);
// this prints them to the error stream, so the standard output of the command stays exactly what it was (the record of
// the run, printed once at the end).
//
// Two ways to print, chosen once by liveKind:
//   plain   every fact is one line of text and a newline: a call that started, a call that ended with what the
//           harness found, the plan under each update, a call that never reported. No cursor control code, no colour.
//           This is what a pipe, a log file, CI, NO_COLOR and SCARLOOP_PLAIN=1 get.
//   pinned  on a terminal: the plan, the last few finished calls and the running calls are drawn in place and redrawn
//           as the run moves; all of it is wiped when the run ends (the record that follows lists every call).
//
// Both draw from the same view (live-view.mjs), so a call is shown as done only when the harness said so.
import { fmtSecs, safe, styler } from './ui.mjs';
import { createRunView, finalPlan, fitRow, lostLine, planPanel, runningRows, SPIN, stageLabel, startLine, stepDetail, stepHead } from './live-view.mjs';

/** Calls whose start is not worth a line of its own in a log (they end at once). */
const QUIET_START = new Set(['plan.update', 'goal.set']);
/** How many finished calls stay in the pinned area. */
export const RECENT_ROWS = 5;

/**
 * 'pinned' only when a person is watching both streams on a real terminal and has not asked for plain output:
 * standard output is a terminal and SCARLOOP_PLAIN is not 1 (`pretty`), the error stream is a terminal (`stderrTTY`),
 * colour is not turned off (NO_COLOR), this is not CI, and the terminal is not a dumb one. Anything else is 'plain'.
 */
export function liveKind({ pretty = null, stderrTTY = null, env = {} } = {}) {
  if (!pretty || pretty.color !== true || !stderrTTY) return 'plain';
  // Read here too, whatever the caller folded into `pretty`: NO_COLOR (any value that is not empty) and SCARLOOP_PLAIN=1.
  if (env.NO_COLOR || env.SCARLOOP_PLAIN === '1' || env.CI || env.TERM === 'dumb') return 'plain';
  return 'pinned';
}

/**
 * @param {object} o
 * @param {(text: string) => void} o.write   writes to the error stream
 * @param {'plain' | 'pinned'} o.kind
 * @param {() => number} [o.columns]  the terminal's width (pinned only)
 * @param {() => number} [o.rows]     the terminal's height (pinned only)
 */
export function createRunPrinter({ write, kind, columns = () => 80, rows = () => 24, clock = () => performance.now(), setInterval: si = setInterval, clearInterval: ci = clearInterval }) {
  const pinned = kind === 'pinned';
  const s = styler(pinned);
  const view = createRunView({ clock });
  let stage = 'the AI is planning';
  let stageAt = clock();
  let stepsShown = 0;

  // ---- plain: one line per fact ----
  if (!pinned) {
    const line = (t) => write(t + '\n');
    let said = null;
    return {
      get stepsShown() { return stepsShown; },
      get changed() { return view.changed; },
      onEvent(e) {
        if (e?.type === 'stage') { const label = stageLabel(e); if (label && label !== said) { said = label; line('  ' + label + '…'); } return; }
        if (e?.type === 'front') { if (typeof e.line === 'string' && e.line) line('  ' + safe(e.line)); return; }
        if (e?.type === 'warning') { line('  ! ' + safe(e.text ?? '').slice(0, 300)); return; }
        if (e?.type !== 'step') return; // the answer is in the record on standard output; nothing is asked on this entry
        const done = view.step(e);
        if (done === null) { if (!QUIET_START.has(e.tool)) line(startLine(e, s)); return; }
        stepsShown += 1;
        line([stepHead(e, done.ms, s), ...stepDetail(e, s, 100, { plan: true })].join('\n'));
      },
      end() { for (const c of view.end()) line(lostLine(c, s)); },
    };
  }

  // ---- pinned: drawn in place, wiped at the end ----
  const recent = [];
  let drawn = 0;
  let tick = 0;
  const erase = () => (drawn > 0 ? '\u001b[' + drawn + 'A\r\u001b[0J' : '');
  const liveRows = () => {
    const width = Math.max(20, (Number(columns()) || 80) - 1);
    const max = Math.max(3, (Number(rows()) || 24) - 2);
    const running = view.running.length
      ? runningRows(view.running, { s, tick, now: clock() })
      : ['  ' + s.run(SPIN[tick % SPIN.length]) + ' ' + stage + '…' + s.dim('  ' + fmtSecs(Math.max(0, clock() - stageAt)))];
    const keep = Math.max(0, Math.min(RECENT_ROWS, max - running.length));
    const done = keep > 0 ? recent.slice(-keep) : []; // slice(-0) would be the whole list
    const plan = planPanel(view.plan, { s, width, maxRows: Math.max(0, max - running.length - done.length) });
    return [...plan, ...done, ...running].slice(-max).map((r) => fitRow(r, width));
  };
  const paint = () => {
    const now = liveRows();
    write(erase() + now.map((r) => r + '\n').join(''));
    drawn = now.length;
  };
  const timer = si(() => { tick += 1; paint(); }, 100);
  timer?.unref?.();
  paint();
  return {
    get stepsShown() { return stepsShown; },
    get changed() { return view.changed; },
    onEvent(e) {
      if (e?.type === 'stage') { const label = stageLabel(e); if (label) { stage = label; stageAt = clock(); paint(); } return; }
      if (e?.type === 'front') { if (typeof e.line === 'string' && e.line) { write(erase() + s.dim('  ' + safe(e.line)) + '\n'); drawn = 0; paint(); } return; }
      if (e?.type === 'warning') { write(erase() + '  ' + s.bold('!') + ' ' + safe(e.text ?? '').slice(0, 300) + '\n'); drawn = 0; paint(); return; }
      if (e?.type !== 'step') return;
      const done = view.step(e);
      if (done !== null) { stepsShown += 1; recent.push(stepHead(e, done.ms, s)); if (recent.length > 50) recent.shift(); stage = 'the AI is planning the next step'; stageAt = clock(); }
      paint();
    },
    /** Wipes the pinned rows; what the record below does not carry (a call with no result, the plan as it stood) stays. */
    end() {
      ci(timer);
      const lost = view.end().map((c) => lostLine(c, s) + '\n').join('');
      const plan = view.takeFinalPlan();
      write(erase() + lost + (plan ? finalPlan(plan, { s, width: Math.max(20, (Number(columns()) || 80) - 1) }).join('\n') + '\n' : ''));
      drawn = 0;
    },
  };
}
