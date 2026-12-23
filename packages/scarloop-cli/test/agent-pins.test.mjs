// t.router.pins: every knowledge JSON file under knowledge/router/ is pinned by the sha256 of its bytes in
// knowledge/router/pins.json, and every *.json in that folder except pins.json is listed. A change to a router table
// without a matching pin change turns this red. No product code is loaded here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('../knowledge/router/', import.meta.url));
const R1A_FILES = Object.freeze([
  'size-table.v1.json',
  'risk-cues.v1.json',
  'small-words.v1.json',
  'scope-words.v1.json',
  'risky-paths.v1.json',
]);

function readPins() {
  return JSON.parse(readFileSync(join(DIR, 'pins.json'), 'utf8'));
}

test('t.router.pins: every listed knowledge file matches its pinned sha256', () => {
  const pins = readPins();
  const names = Object.keys(pins);
  assert.ok(names.length > 0, 'pins.json lists files');
  for (const name of names) {
    assert.match(pins[name], /^[0-9a-f]{64}$/, `${name}: pin is a sha256 hex`);
    const file = join(DIR, name);
    assert.ok(existsSync(file), `${name}: pinned file exists`);
    const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
    assert.equal(actual, pins[name], `${name}: bytes changed without a pin change`);
  }
});

test('t.router.pins: every knowledge JSON file in the folder is pinned', () => {
  const pins = readPins();
  const onDisk = readdirSync(DIR).filter((n) => n.endsWith('.json') && n !== 'pins.json').sort();
  assert.deepEqual(Object.keys(pins).filter((n) => n !== 'pins.json').sort(), onDisk);
  assert.equal(Object.hasOwn(pins, 'pins.json'), false, 'pins.json does not pin itself');
});

test('t.router.pins: the five R1a files are pinned', () => {
  const pins = readPins();
  for (const name of R1A_FILES) assert.ok(Object.hasOwn(pins, name), `${name} is pinned`);
});
