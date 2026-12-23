// The Scarloop logo on the start screen: drawn in block characters, in # signs on a terminal that cannot show those, or in
// one line on a narrow one. Nothing at all when the output is not a terminal (a pipe, a file).
export const PIXELS = Object.freeze([
  '                       █',
  '▄▀▀▀ ▄▀▀▀  ▀▀▄ █▄▀▀   █  ▄▀▀▄ ▄▀▀▄ █▀▀▄',
  ' ▀▀▄ █    ▄▀▀█ █     █   █  █ █  █ █  █',
  '▀▀▀   ▀▀▀  ▀▀▀ ▀    ▀     ▀▀   ▀▀  █▀▀',
  '                                   ▀',
]);
export const PLAIN = Object.freeze([
  '                                              ##',
  '                                              ##',
  '  ######    ######    ####    ##  ####      ##      ####      ####    ######',
  '##        ##              ##  ####          ##    ##    ##  ##    ##  ##    ##',
  '  ####    ##          ######  ##          ##      ##    ##  ##    ##  ##    ##',
  '      ##  ##        ##    ##  ##          ##      ##    ##  ##    ##  ##    ##',
  '######      ######    ######  ##        ##          ####      ####    ######',
  '                                                                      ##',
  '                                                                      ##',
]);
export const ONE_LINE = 'scar/oop';

const width = (rows) => Math.max(...rows.map((r) => [...r].length));

/** Can this terminal show block characters? A "dumb" one cannot, and neither can a language setting that names no UTF-8. */
export function drawsBlocks(env = {}) {
  const set = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  return env.TERM !== 'dumb' && (set === '' || /utf-?8/i.test(set));
}

/** The logo's rows for this terminal: {isTTY, columns, env}. [] when it is not one. */
export function logoRows({ isTTY = false, columns = 0, env = {} } = {}) {
  if (!isTTY) return [];
  const rows = drawsBlocks(env) ? PIXELS : PLAIN;
  return columns > 0 && columns < width(rows) + 4 ? [ONE_LINE] : rows;
}
