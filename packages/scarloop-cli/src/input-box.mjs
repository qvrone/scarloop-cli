// The input of the interactive session on a real terminal: an empty dot, the text you type, and one dim row under it,
// redrawn in place as you type (its lists hang on the line of look.mjs). Node's readline cannot keep anything below its
// prompt (it clears the screen below on every key), so this is a small line editor of its own. Pipes and scripts keep
// readline (repl.mjs).
//
// Drawing: the box is always the LAST thing on screen. Output above it is written only while the box is hidden
// (hide() erases it from its top row down), so every redraw is "go up to the box's first row, clear down, draw".
// All cursor moves are relative, so a terminal that scrolled while drawing still lines up.
//
// Keys: printable text and paste (bracketed paste: newlines inside a paste stay in the text), Enter sends,
// Shift+Enter / Option+Enter / Ctrl-J add a line, ←/→/Home/End/Ctrl-A/Ctrl-E move, Backspace/Delete/Ctrl-U/Ctrl-K/
// Ctrl-W delete, ↑/↓ move between lines or walk the history, Tab completes a /command, Esc clears the text,
// Ctrl-C clears the text (twice on an empty box leaves), Ctrl-D on an empty box leaves.
import { emitKeypressEvents } from 'node:readline';
import { ASK, FOOT, FREE, listRows, RAIL } from './look.mjs';

const ESC = '\u001b';
/** The empty dot the input starts with: it fills when the message is sent (look.mjs youRows). */
export const PROMPT = FREE + ' ';
/** How many rows the / menu shows at once. */
export const MENU_ROWS = 8;
/** An Enter this soon after an unasked question opened was meant for something else. */
const PICK_ARM_MS = 150;
/** How many choices a picker (/model, /resume) shows at once. */
export const PICK_ROWS = 12;
/**
 * The part of a long list that is on screen: `size` rows that always hold the chosen one, moving only when it leaves.
 * A list taller than the window would push its own marked row off the top, and the arrows would seem to do nothing.
 */
export function windowOf(length, at, top, size) {
  const n = Math.max(1, size);
  const first = at < top ? at : at >= top + n ? at - n + 1 : top;
  return Math.max(0, Math.min(first, Math.max(0, length - n)));
}
/** Where a key moves in a list of `length`: ↑ ↓ (or Ctrl-P, Ctrl-N) one row, round the ends; Page Up / Page Down a screen. Null: not such a key. */
export function moveIn(key, at, length, page) {
  const by = key.name === 'up' || (key.ctrl && key.name === 'p') ? -1 : key.name === 'down' || (key.ctrl && key.name === 'n') ? 1 : 0;
  if (by) return (at + by + length) % length;
  if (key.name === 'pageup') return Math.max(0, at - page);
  if (key.name === 'pagedown') return Math.min(length - 1, at + page);
  return null;
}
/** Visible width of a string with no escape codes, one column per code point (wide characters count as one). */
const widthOf = (t) => [...t].length;
const stripAnsi = (t) => t.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

/** A status line that fits `width`: whole " · " parts are dropped from the end (never a word cut), then a hard cut. */
export function fitStatus(line, width) {
  const parts = line.split(' · ');
  while (parts.length > 1 && widthOf(parts.join(' · ')) > width) parts.pop();
  const fitted = parts.join(' · ');
  return widthOf(fitted) <= width ? fitted : [...fitted].slice(0, Math.max(0, width - 1)).join('') + '…';
}

/**
 * The rows of the box for `text` with the cursor at `cursor` (a code-point index into `text`), `cols` wide. Pure, so a
 * test can check the layout without a terminal. Returns { rows, cursorRow, cursorCol }; the empty row above is not in it.
 */
export function layout(text, cursor, cols, { prompt = PROMPT, indent = '  ' } = {}) {
  const width = Math.max(10, cols - widthOf(prompt));
  const rows = [];
  let cursorRow = 0;
  let cursorCol = widthOf(prompt);
  let index = 0;
  for (const [li, line] of text.split('\n').entries()) {
    const chars = [...line];
    const n = Math.max(1, Math.ceil(chars.length / width));
    for (let ci = 0; ci < n; ci++) rows.push((li === 0 && ci === 0 ? prompt : indent) + chars.slice(ci * width, (ci + 1) * width).join(''));
    if (cursor >= index && cursor <= index + chars.length) {
      const at = cursor - index;
      const ci = Math.min(n - 1, Math.floor(at / width));
      cursorRow = rows.length - n + ci;
      cursorCol = Math.min(cols - 1, widthOf(prompt) + at - ci * width);
    }
    index += chars.length + 1;
  }
  return { rows, cursorRow, cursorCol };
}

/**
 * The box. `status()` gives the status line, or an array of status rows (plain text; dimmed here). `commands` are the /command names for Tab.
 * `onSubmit(text)` gets a message; `onKey(key)` sees every key first and returns true to swallow it (Esc and Ctrl-C
 * while a task runs). `onClose()` runs once when the person leaves or the input ends.
 */
export function createInputBox({ input, output, styler: s, status = () => '', held = () => false, commands = [], files = null, onSubmit, onKey = () => false, onClose }) {
  // The / menu: each command as { name, about, arg: 'none' | 'optional' | 'required' } (a bare string is a name).
  // `commands` may be a function: it is read again whenever the list is drawn (a project's own commands come and go).
  const asItem = (c) => (typeof c === 'string' ? { name: c, about: '', arg: 'none' } : { arg: 'none', about: '', ...c });
  const menuOf = () => (typeof commands === 'function' ? commands() : commands).map(asItem);
  let menuAt = 0;
  let menuTop = 0; // the first row of the window the / menu shows (it holds MENU_ROWS rows; the list behind it can be longer)
  let menuRows = MENU_ROWS; // how many of them fit in the window, as last drawn
  let menuText = null; // the text the menu was last drawn for: a changed text starts the list again from its top
  let menuClosed = null; // the text Esc closed the menu for: typing anything else opens it again, the text is kept
  /** Every command matching what is typed, while the text is a single word starting with / (all of them; the window scrolls). */
  const commandItems = () => (text.startsWith('/') && !/\s/.test(text) && text !== menuClosed ? menuOf().filter((c) => c.name.startsWith(text)) : []);
  /** The @word the cursor is in (from its @ to the cursor), or null. */
  const atWord = () => {
    const c = chars();
    let i = cursor;
    while (i > 0 && !/\s/.test(c[i - 1])) i--;
    return c[i] === '@' ? { start: i, query: c.slice(i + 1, cursor).join('') } : null;
  };
  /** The @ menu: project files matching the @word at the cursor (files() is the session's own list), at most 8. */
  const fileItems = () => {
    if (!files) return [];
    const w = atWord();
    if (!w) return [];
    return files(w.query).slice(0, 8).map((p) => ({ name: '@' + p, path: p, about: '', arg: 'file' }));
  };
  const menuItems = () => { const cmd = commandItems(); return cmd.length ? cmd : fileItems(); };
  let text = '';
  let cursor = 0; // code-point index into text
  let shown = false;
  let drawnCursorRow = 0; // rows from the box's first row down to the cursor, as last drawn
  let history = [];
  let historyAt = null; // index into history while walking it
  let draft = '';
  let pasting = false;
  let armedExit = false;
  let closed = false;
  let hint = null;
  let drawnBody = null; // the box as it was last written (rows and cursor moves), or null when it is not on screen
  let live = null; // the "working…" row drawn just above the box while a task runs
  let picker = null; // { title, items: [{ label, detail?, current? }], at, resolve } while a choice is open
  // { title, hidden, value, resolve } while one answer is asked for (/login). A hidden answer (a key) is never drawn,
  // never put in the box's text or its history, and is dropped from here the moment it is handed over.
  let asker = null;
  const write = (t) => output.write(t);
  const cols = () => Math.max(20, Number(output.columns) || 80);
  const chars = () => [...text];

  function draw() {
    const width = cols();
    // While a question waits for an answer (`held`) the draft and its lists are not drawn, so they never push the question
    // off the screen; the draft is kept and comes back.
    const waits = held() && !asker && !picker;
    const { rows, cursorRow, cursorCol } = layout(waits ? '' : text, waits ? 0 : cursor, width);
    // The status: one row, or a few. The last row is the main one: a hint takes its place, and it is always drawn; an empty extra row is not.
    const said = status();
    const statusLines = (Array.isArray(said) ? said : [said]).map((l) => String(l ?? ''));
    if (hint !== null) statusLines[statusLines.length - 1] = String(hint);
    const statusRows = statusLines.filter((l, i) => i === statusLines.length - 1 || l !== '').map((l) => s.dim('  ' + fitStatus(stripAnsi(l), width - 3)));
    // The live rows (2026-12-19: one row, or several: the pinned plan, the running calls, a waiting question). Each
    // fits the width by what is visible; a styled row that is too wide is shown plain (never cut inside an escape
    // code, which would garble the terminal).
    const fitLive = (t) => (widthOf(stripAnsi(t)) <= width - 1 ? t : [...stripAnsi(t)].slice(0, width - 2).join('') + '…');
    let top = live === null ? [] : (Array.isArray(live) ? live : [live]).map((t) => fitLive(String(t)));
    // Under the box: the / menu while a command is being typed (like Claude Code), else the status line.
    const menu = waits ? [] : menuItems();
    if (menuText !== text) { menuText = text; menuAt = 0; menuTop = 0; }
    if (!waits && menuAt >= menu.length) menuAt = 0; // while a question waits, the place in the list is kept
    // How many choices fit: the window's rows less the input, the empty row above it, the list's own first and last row,
    // and one row kept free. At least one, in any window.
    const height = Number(output.rows) || 0;
    const fits = (most, extra = 0) => (height > 0 ? Math.max(1, Math.min(most, height - 4 - extra - rows.length)) : most);
    const bare = height > 0 && height - 4 - rows.length < 1; // no room for the empty line above the list
    menuRows = fits(MENU_ROWS);
    menuTop = windowOf(menu.length, menuAt, menuTop, menuRows);
    const list = (all) => (bare ? all.slice(1) : all);
    const picked = () => {
      picker.rows = fits(PICK_ROWS, 1);
      picker.top = windowOf(picker.items.length, picker.at, picker.top, picker.rows);
      return picker.items.slice(picker.top, picker.top + picker.rows);
    };
    // A picker (e.g. /model) takes the place under the box: its title, then the choices, the chosen one marked.
    const below = asker
      ? [s.dim(RAIL), s.bold(ASK + ' ' + asker.title), s.dim(RAIL) + ' ' + (asker.hidden ? s.dim('(hidden: nothing you type is shown)') : [...asker.value].slice(-(width - 6)).join('')),
        s.dim(FOOT + ' enter ' + (asker.hidden ? 'save' : 'next') + ' · esc cancel')]
      : picker
      // The full dot is the row Enter takes; the one in use now says so in words.
      ? list(listRows(picked().map((it) => ({ name: it.label + (it.current ? '  (now)' : ''), about: it.detail ?? '' })), picker.at - picker.top,
        fitStatus((picker.items.length > picker.rows ? (picker.at + 1) + ' of ' + picker.items.length + ' · ' : '') + '↑ ↓ choose · enter select · esc cancel', width - 3), { s, width, title: picker.title }))
      : menu.length
      ? list(listRows(menu.slice(menuTop, menuTop + menuRows), menuAt - menuTop, fitStatus((menu[0].arg === 'file' ? '' : (menuAt + 1) + ' of ' + menu.length + ' · ') + '↑ ↓ choose · tab or enter pick · esc close', width - 3), { s, width }))
      : statusRows;
    // The box redraws by moving UP to its first row, so it must never be taller than the window: rows that scrolled
    // off the top cannot be reached and would be left behind as a stale copy. The live rows give way, from the top.
    // With no room at all, no live row is drawn (keeping one would make the box taller than the window).
    const room = height - 1 - (rows.length + 1 + below.length);
    if (height > 0 && top.length) top = room > 0 ? top.slice(-room) : [];
    let body = [...top, '', ...rows.map((r, i) => (i === 0 ? s.bold(r.slice(0, 2)) + r.slice(2) : r)), ...below].join('\r\n');
    // From the last row up to the cursor's row, then to its column.
    const fromBottom = rows.length + below.length - (1 + cursorRow);
    body += `${ESC}[${fromBottom}A\r` + (cursorCol ? `${ESC}[${cursorCol}C` : '');
    // 2026-12-19: what is on screen already is not written again (the live rows are set ten times a second while a task
    // runs; a waiting question or a plan that has not changed is the same text every time).
    if (shown && body === drawnBody) return;
    write((shown ? (drawnCursorRow ? `${ESC}[${drawnCursorRow}A` : '') + `\r${ESC}[0J` : '') + body);
    drawnBody = body;
    shown = true;
    drawnCursorRow = top.length + 1 + cursorRow;
  }
  function hide() {
    if (!shown) return;
    write((drawnCursorRow ? `${ESC}[${drawnCursorRow}A` : '') + `\r${ESC}[0J`);
    shown = false;
    drawnCursorRow = 0;
    drawnBody = null;
  }
  const set = (t, c = [...t].length) => { text = t; cursor = c; };
  const insert = (t) => { const c = chars(); set([...c.slice(0, cursor), ...t].concat(c.slice(cursor)).join(''), cursor + [...t].length); };
  /** The start (code points) of the logical line holding the cursor, and of each line. */
  const lineStarts = () => { const starts = [0]; chars().forEach((ch, i) => { if (ch === '\n') starts.push(i + 1); }); return starts; };
  const currentLine = () => { const st = lineStarts(); let li = 0; for (let i = 0; i < st.length; i++) if (cursor >= st[i]) li = i; return { st, li }; };
  function moveVertical(dir) {
    const { st, li } = currentLine();
    const target = li + dir;
    if (target < 0 || target >= st.length) return false;
    const col = cursor - st[li];
    const end = target + 1 < st.length ? st[target + 1] - 1 : chars().length;
    cursor = Math.min(st[target] + col, end);
    return true;
  }
  function walkHistory(dir) {
    if (history.length === 0) return;
    if (historyAt === null) { if (dir > 0) return; draft = text; historyAt = history.length; }
    const next = historyAt + dir;
    if (next < 0) return;
    if (next >= history.length) { historyAt = null; set(draft); return; }
    historyAt = next;
    set(history[historyAt]);
  }
  function submit() {
    const message = text;
    if (message.trim() && history.at(-1) !== message) history.push(message);
    if (history.length > 200) history = history.slice(-200);
    historyAt = null;
    set('');
    hide();
    onSubmit(message);
  }
  function close() {
    if (closed) return;
    closed = true;
    if (picker) { const p = picker; picker = null; p.resolve(null); }
    if (asker) { const a = asker; asker = null; a.resolve(null); }
    hide();
    input.removeListener('keypress', onKeypress);
    input.removeListener('end', close);
    output.removeListener?.('resize', onResize);
    if (pasteOn) write(`${ESC}[?2004l`);
    try { input.setRawMode?.(false); } catch { /* not a tty */ }
    input.pause?.();
    onClose?.();
  }
  const onResize = () => { if (shown) { drawnBody = null; draw(); } }; // a resized window is always drawn again

  function onKeypress(str, key = {}) {
    if (closed) return;
    // An open question takes every key first. Pasted text is added as it is (a pasted newline ends nothing); Enter
    // hands the answer over, Esc or Ctrl-C cancels.
    if (asker) {
      const a = asker;
      if (key.name === 'paste-start') { a.pasting = true; return; }
      if (key.name === 'paste-end') { a.pasting = false; return; }
      if ((key.name === 'return' || key.name === 'enter') && !a.pasting) { asker = null; const v = a.value; a.value = ''; draw(); a.resolve(v); return; }
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) { asker = null; a.value = ''; draw(); a.resolve(null); return; }
      if (key.name === 'backspace') a.value = [...a.value].slice(0, -1).join('');
      else if (typeof str === 'string' && str.length && !key.ctrl && !key.meta && str >= ' ' && str !== '\u007f' && a.value.length < 4096) a.value += str;
      if (!a.hidden) draw();
      return;
    }
    // An open picker takes every key first: ↑ ↓ move, Enter selects, Esc or Ctrl-C cancels.
    if (picker) {
      const p = picker;
      const to = moveIn(key, p.at, p.items.length, p.rows);
      if (to !== null) { p.at = to; draw(); return; }
      if (key.name === 'return' || key.name === 'enter') {
        if (p.yields && Date.now() - p.openedAt < PICK_ARM_MS) return; // an Enter pressed before the question could be read answers nothing
        picker = null; draw(); p.resolve(p.items[p.at]); return;
      }
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) { picker = null; draw(); p.resolve(null); return; }
      // A question the person did not ask for (`yields`) gives way to typing: it closes, and what was typed goes in the box.
      if (!p.yields || !(key.name === 'paste-start' || (typeof str === 'string' && str >= ' ' && str !== '\u007f' && !key.ctrl && !key.meta))) return;
      picker = null; draw(); p.resolve(null);
    }
    if (onKey(key, str)) return;
    if (key.name === 'paste-start') { pasting = true; return; }
    if (key.name === 'paste-end') { pasting = false; if (shown) draw(); return; }
    if (!shown && !pasting) return; // a task is running: keys other than onKey's are not typed into the box
    const wasArmed = armedExit;
    armedExit = false;
    hint = null;
    const name = key.name;
    if (pasting) {
      if (name === 'return' || name === 'enter') insert('\n');
      else if (typeof str === 'string' && str >= ' ') insert(str);
      return;
    }
    // The / menu takes ↑ ↓ Tab Enter while it is open.
    const menu = menuItems();
    const pick = (m) => {
      if (m.arg === 'file') {
        // Replace the @word with the chosen file, then a space; the rest of the message stays.
        const w = atWord();
        const c = chars();
        const head = c.slice(0, w.start).join('') + '@' + m.path + ' ';
        set(head + c.slice(cursor).join(''), [...head].length);
        return;
      }
      set(m.name + (m.arg === 'none' ? '' : ' '));
    };
    const to = menu.length ? moveIn(key, menuAt, menu.length, menuRows) : null;
    if (to !== null) { menuAt = to; draw(); return; }
    if (menu.length && name === 'tab') { pick(menu[menuAt]); menuAt = 0; draw(); return; }
    if (menu.length && (name === 'return' || name === 'enter') && !key.meta && !key.shift) {
      const m = menu[menuAt];
      menuAt = 0;
      // An @word that already names the chosen file exactly: Enter sends the message as it is.
      const typedExactly = m.arg === 'file' && atWord()?.query === m.path;
      if (!typedExactly && (m.arg === 'required' || m.arg === 'file')) { pick(m); draw(); return; } // a value or the message still to come
      if (typedExactly) { submit(); return; }
      set(m.name);
      submit();
      return;
    }
    const newline = (name === 'return' && (key.meta || key.shift)) || key.code === '[13;2u' || key.code === '[27;2;13~' || (key.ctrl && name === 'j');
    if (newline) insert('\n');
    else if (name === 'return' || name === 'enter') { submit(); return; }
    else if (key.ctrl && name === 'c') {
      if (text) set('');
      else if (wasArmed) { close(); return; }
      else { armedExit = true; hint = 'press Ctrl-C again to leave'; }
    } else if (key.ctrl && name === 'd') { if (!text) { close(); return; } const c = chars(); if (cursor < c.length) set([...c.slice(0, cursor), ...c.slice(cursor + 1)].join(''), cursor); }
    else if (name === 'escape') { if (menu.length && menu[0].arg !== 'file') menuClosed = text; else set(''); }
    else if (name === 'backspace') { if (cursor > 0) { const c = chars(); set([...c.slice(0, cursor - 1), ...c.slice(cursor)].join(''), cursor - 1); } }
    else if (name === 'delete') { const c = chars(); if (cursor < c.length) set([...c.slice(0, cursor), ...c.slice(cursor + 1)].join(''), cursor); }
    else if (name === 'left' || (key.ctrl && name === 'b')) cursor = Math.max(0, cursor - 1);
    else if (name === 'right' || (key.ctrl && name === 'f')) cursor = Math.min(chars().length, cursor + 1);
    else if (name === 'home' || (key.ctrl && name === 'a')) cursor = lineStarts()[currentLine().li];
    else if (name === 'end' || (key.ctrl && name === 'e')) { const { st, li } = currentLine(); cursor = li + 1 < st.length ? st[li + 1] - 1 : chars().length; }
    else if (key.ctrl && name === 'u') { const start = lineStarts()[currentLine().li]; const c = chars(); set([...c.slice(0, start), ...c.slice(cursor)].join(''), start); }
    else if (key.ctrl && name === 'k') { const { st, li } = currentLine(); const end = li + 1 < st.length ? st[li + 1] - 1 : chars().length; const c = chars(); set([...c.slice(0, cursor), ...c.slice(end)].join(''), cursor); }
    else if (key.ctrl && name === 'w') { const c = chars(); let i = cursor; while (i > 0 && c[i - 1] === ' ') i--; while (i > 0 && c[i - 1] !== ' ' && c[i - 1] !== '\n') i--; set([...c.slice(0, i), ...c.slice(cursor)].join(''), i); }
    else if (name === 'up') { if (!moveVertical(-1)) walkHistory(-1); }
    else if (name === 'down') { if (!moveVertical(1)) walkHistory(1); }
    else if (name === 'tab') {
      if (text.startsWith('/') && !text.includes(' ')) {
        const hits = menuOf().map((c) => c.name).filter((c) => c.startsWith(text));
        if (hits.length === 1) set(hits[0] + ' ');
        else if (hits.length > 1) hint = hits.join('  ');
      }
    } else if (typeof str === 'string' && str.length && !key.ctrl && !key.meta && str >= ' ' && str !== '\u007f') { insert(str); menuAt = 0; }
    else return;
    draw();
  }

  let pasteOn = false;
  return {
    start() {
      emitKeypressEvents(input);
      try { input.setRawMode?.(true); } catch { /* not a tty */ }
      if (output.isTTY && typeof input.setRawMode === 'function') { write(`${ESC}[?2004h`); pasteOn = true; }
      input.on('keypress', onKeypress);
      input.on('end', close);
      output.on?.('resize', onResize);
      input.resume?.();
      draw();
    },
    show: () => { if (!closed) draw(); },
    hide,
    close,
    /** Replace the text (for a multi-line message continued with a trailing backslash). */
    setText: (t) => set(t),
    /** Write output ABOVE the box (and its live row): erase, write, draw again. A text without a final newline gets one. */
    print(t) {
      if (!shown || closed) { write(t); return; }
      hide();
      write(t.endsWith('\n') ? t : t + '\n');
      draw();
    },
    /** The live rows above the box (the plan, what is running, a spinner): one string, an array of rows, or null for none. */
    setLive(t) { live = Array.isArray(t) && t.length === 0 ? null : t; if (shown && !closed) draw(); },
    get shown() { return shown; },
    get text() { return text; },
    get closed() { return closed; },
    /** Sends `t` as if it had been typed and entered. */
    submit(t) { if (closed) return; set(t); submit(); },
    say(t) { hint = t; if (shown) draw(); },
    /**
     * Ask the person to pick one of `items` ({ label, detail?, current? }) with the arrow keys under the box. Resolves
     * with the item chosen, or null when cancelled (Esc) or when the box closes.
     */
    /**
     * Ask for one answer under the box (`hidden`: a key, never drawn). Resolves with the text, or null when cancelled
     * (Esc, Ctrl-C) or when the box closes.
     */
    ask(title, { hidden = false } = {}) {
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        asker = { title, hidden, value: '', pasting: false, resolve };
        draw();
      });
    },
    pick(title, items, at = 0, { yields = false } = {}) {
      if (closed || !items.length) return Promise.resolve(null);
      return new Promise((resolve) => {
        picker = { title, items, at: Math.max(0, Math.min(items.length - 1, at)), top: 0, rows: PICK_ROWS, resolve, yields, openedAt: Date.now() };
        draw();
      });
    },
  };
}
