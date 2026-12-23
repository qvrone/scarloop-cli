// What a builder is shown of a command's output. The runner keeps the first bytes of a long stream, so a failure
// summary can sit at the end of what was kept: the shown text is the head and the TAIL (the old handler's plain head
// cut dropped it), with the middle named as not shown, plus the test runner's own summary lines when the cut dropped
// them.
export const SHOWN_HEAD = 4_000;
export const SHOWN_TAIL = 16_000;
/** A look (search or listing) shows its FIRST lines: they are the matches. */
export const LOOK_LINES = 200;

const noSplitStart = (s) => (/^[\udc00-\udfff]/.test(s) ? s.slice(1) : s);
const noSplitEnd = (s) => (/[\ud800-\udbff]$/.test(s) ? s.slice(0, -1) : s);

/** The first SHOWN_HEAD and the last SHOWN_TAIL characters of `output`; `summary` (testSummaryLines of the whole output) is added once when the cut dropped any of it. */
export function shownText(output, summary = '') {
  const o = String(output ?? '');
  if (o.length <= SHOWN_HEAD + SHOWN_TAIL) return o;
  const head = noSplitEnd(o.slice(0, SHOWN_HEAD));
  const tail = noSplitStart(o.slice(o.length - SHOWN_TAIL));
  let text = `${head}\n[... ${o.length - head.length - tail.length} characters not shown ...]\n${tail}`;
  const missing = String(summary ?? '').split('\n').filter((l) => l !== '' && !text.includes(l));
  if (missing.length) text += '\n[summary lines of the whole output]\n' + missing.join('\n');
  return text;
}

/** The first `n` lines of `output`, with the rest named. */
export function firstLines(output, n = LOOK_LINES) {
  const o = String(output ?? '');
  const lines = o.split('\n');
  const trailing = lines.at(-1) === '' ? 1 : 0;
  const count = lines.length - trailing;
  if (count <= n) return o;
  return lines.slice(0, n).join('\n') + `\n[... ${count - n} more lines not shown ...]`;
}
