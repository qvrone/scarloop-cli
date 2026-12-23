// A tiny terminal for tests: replays what a program wrote (text, \r, \n, cursor moves, erase) into a grid and returns
// the lines a person would see, scrollback included. Only the codes the session uses: CSI n A/B/C/D, H / r;cH, 0J/J,
// 2J, 2K/K, m (styles, ignored), ?…h/l (modes, ignored).
export function screen(raw, { cols = 80, rows = 24 } = {}) {
  const lines = [[]];
  let top = 0; // index of the first visible line in `lines`
  let row = 0; // cursor row, relative to top
  let col = 0;
  const at = (r) => { while (lines.length <= top + r) lines.push([]); return lines[top + r]; };
  const newline = () => { row += 1; if (row >= rows) { top += row - rows + 1; row = rows - 1; } at(row); };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\u001b' && raw[i + 1] === '[') {
      const m = /^\u001b\[([?0-9;]*)([A-Za-z])/.exec(raw.slice(i));
      if (!m) continue;
      i += m[0].length - 1;
      const [p, cmd] = [m[1], m[2]];
      const n = p === '' || p.startsWith('?') ? 1 : Number(p.split(';')[0]) || 1;
      if (cmd === 'A') row = Math.max(0, row - n);
      else if (cmd === 'B') { row = Math.min(rows - 1, row + n); at(row); }
      else if (cmd === 'C') col = Math.min(cols - 1, col + n);
      else if (cmd === 'D') col = Math.max(0, col - n);
      else if (cmd === 'H') { const [r = 1, c = 1] = p.split(';').map(Number); row = (r || 1) - 1; col = (c || 1) - 1; at(row); }
      else if (cmd === 'J') {
        if (p === '2') { for (let r = 0; r < rows; r++) at(r).length = 0; }
        else { at(row).length = col; lines.length = Math.min(lines.length, top + row + 1); }
      } else if (cmd === 'K') { if (p === '2') at(row).length = 0; else at(row).length = col; }
      continue;
    }
    if (ch === '\r') { col = 0; continue; }
    if (ch === '\n') { newline(); col = 0; continue; }
    if (col >= cols) { newline(); col = 0; }
    const line = at(row);
    while (line.length < col) line.push(' ');
    line[col] = ch;
    col += 1;
  }
  return lines.map((l) => l.join('').replace(/\s+$/, ''));
}
