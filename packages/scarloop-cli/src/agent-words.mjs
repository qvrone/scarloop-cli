// The words an outside agent writes (they are markdown) as rows for the terminal: a list looks like a list, bold is bold,
// a heading is a bold row, code keeps its own spaces. Every row wraps at words and at the window, never at the pieces the
// text arrived in. createWords() keeps the one thing that spans lines: whether we are inside a code block.
import { displayWidth, safe, wrapDisplay } from './ui.mjs';

// Bold goes on each word alone, so a row that ends inside a bold run never leaves its style open (or loses it).
const wear = (text, on) => text.split(' ').map((w) => (w ? on(w) : w)).join(' ');
const PUNCT = '\\s.,;:!?)\\]"\'';
/** One line's bold, code, italics and links. Marks that do not pair stay as they were written. */
export function inline(text, s) {
  // Code is taken out first, so nothing inside it is read as a mark; it comes back plain inside bold (already bold there).
  const code = [];
  const held = text.replace(/`([^`]+)`/g, (_, c) => '\u0000' + (code.push(c) - 1) + '\u0000');
  const back = (t, on) => t.replace(/\u0000(\d+)\u0000/g, (_, n) => on(code[n]));
  return back(held
    .replace(/\[([^\]\[]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, a, url) => (a === url ? url : a + ' (' + url + ')'))
    .replace(new RegExp('(^|[\\s("\'])\\*(?![\\s*])([^*]*[^\\s*])\\*(?=$|[' + PUNCT + '])', 'g'), '$1$2')
    .replace(/\*\*(?!\s)([^*]+?)\*\*/g, (_, a) => wear(back(a, (c) => c), s.bold)), (c) => wear(c, s.bold));
}

export function createWords({ s, wrap }) {
  let fence = null;
  const hangOn = (lead, body, width) => {
    const room = Math.max(8, width - displayWidth(lead));
    return wrap(body, room).map((r, i) => (i === 0 ? lead : ' '.repeat(displayWidth(lead))) + r);
  };
  /** The rows of one whole line, each no wider than `width`. */
  return function rows(raw, width) {
    const line = safe(raw).replace(/\t/g, '    ').replace(/\s+$/, '');
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) { fence = null; return []; }
      return line ? wrapDisplay(line, Math.max(8, width - 2)).map((r) => '  ' + r) : [''];
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) { fence = mark[1]; return []; }
    if (!line) return [''];
    if (/^ {0,3}([-*_])( *\1){2,}$/.test(line)) return [s.dim('─'.repeat(Math.min(20, width)))];
    const head = /^ {0,3}#{1,6} +(.+?)(?: +#+)?$/.exec(line);
    if (head) return wrap(wear(inline(head[1], { bold: (x) => x }), s.bold), width);
    const quote = /^ {0,3}> ?(.*)$/.exec(line);
    if (quote) return hangOn('> ', inline(quote[1], s), width);
    const item = /^( *)(?:([-*+])|(\d{1,4}[.)])) +(.*)$/.exec(line);
    if (item) {
      const box = /^\[([ xX])\] +(.*)$/.exec(item[4]);
      const lead = ' '.repeat(Math.min(item[1].length, 12, Math.floor(width / 3))) + (item[3] ?? (box ? (box[1] === ' ' ? '☐' : '☑') : '•')) + ' ';
      return hangOn(lead, inline(box ? box[2] : item[4], s), width);
    }
    const indent = Math.min(/^ */.exec(line)[0].length, 12);
    return hangOn(' '.repeat(indent), inline(line.trim(), s), width);
  };
}
