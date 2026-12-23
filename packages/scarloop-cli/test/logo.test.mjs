// The start screen's logo (src/logo.mjs): what each kind of terminal gets, and that a pipe gets none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ONE_LINE, PIXELS, PLAIN, drawsBlocks, logoRows } from '../src/logo.mjs';
import { banner } from '../src/repl.mjs';

const UTF8 = { TERM: 'xterm-256color', LANG: 'en_US.UTF-8' };
const info = { version: '1.2.3', model: 'my-model', local: true };

test('a terminal gets the block drawing; one that cannot show it gets # signs; a narrow one gets one line', () => {
  assert.deepEqual(logoRows({ isTTY: true, columns: 80, env: UTF8 }), PIXELS);
  assert.deepEqual(logoRows({ isTTY: true, columns: 100, env: { TERM: 'dumb', LANG: 'en_US.UTF-8' } }), PLAIN);
  assert.deepEqual(logoRows({ isTTY: true, columns: 100, env: { TERM: 'xterm', LANG: 'C' } }), PLAIN);
  assert.deepEqual(logoRows({ isTTY: true, columns: 40, env: UTF8 }), [ONE_LINE]);
  assert.equal(drawsBlocks({ TERM: 'xterm', LC_ALL: 'POSIX', LANG: 'en_US.UTF-8' }), false, 'LC_ALL wins');
  assert.ok(PLAIN.every((r) => /^[ #]*$/.test(r)), 'the plain one holds nothing but # and spaces');
});

test('the start screen shows it above the name, the model and the folder; not a terminal: those lines and no logo', () => {
  const shown = banner(info, { color: false }, { isTTY: true, columns: 80, env: UTF8 });
  assert.ok(shown.indexOf(PIXELS[1]) > 0 && shown.indexOf(PIXELS[1]) < shown.indexOf('1.2.3'));
  const piped = banner(info, { color: false }, { isTTY: false, env: UTF8 });
  assert.doesNotMatch(piped, /[█▀▄#]|scar\/oop/);
  assert.match(piped, /1\.2\.3\n.*my-model\n.*on this computer, no server/);
});
