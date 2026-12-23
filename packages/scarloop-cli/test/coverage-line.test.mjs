// The person's coverage line puts where the tool STOPPED and how to continue FIRST, and marks a cut. A real
// 40,344-file search's line was 653 characters with five too-large paths before the stop; the old plain cut at 600
// ended inside the continue call (with long names, even the word STOPPED was gone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageSeen, COVERAGE_LINE_CHARS } from '../src/harness.mjs';
import { renderRun } from '../src/ui.mjs';

const seen = (coverage) => coverageSeen({ tool: 'file.search' }, { outcome: 'success', value: { coverage } });
const STOP_HEAD = 'STOPPED at the read limit (268435456 bytes) after "';
// A lone first half of a surrogate pair.
const LONE_HIGH = /[\ud800-\udbff](?![\udc00-\udfff])/;

// Five 80-character too-large names, then the stop, in the tool's own format (runtime/coding-tools.ts), `length`
// characters in all (the continue call's `after` path is padded to reach it).
function searchLine(length) {
  const names = Array.from({ length: 5 }, (_, i) => (`data/fixtures/huge-${i + 1}/` + 'z'.repeat(80)).slice(0, 75) + '.json');
  for (const n of names) assert.equal(n.length, 80);
  const make = (after, text) => 'no hits in the part searched: searched 12000 of 40344 files in .'
    + `; skipped 5 over 512 KiB (${names.join(', ')})`
    + `; STOPPED at the read limit (268435456 bytes) after "${after}": 28344 files not searched; continue with file.search ${JSON.stringify({ text, after })}`;
  const room = length - make('evals/lanes/', 'MemoryConsolidator').length;
  assert.ok(room >= 0, `room ${room}`);
  const after = 'evals/lanes/' + 'a'.repeat(Math.floor(room / 2));
  const text = 'MemoryConsolidator' + (room % 2 ? 'X' : '');
  const line = make(after, text);
  assert.equal(line.length, length);
  return { line, call: `continue with file.search ${JSON.stringify({ text, after })}` };
}

test('CL-0: the limit is exported', () => {
  assert.equal(COVERAGE_LINE_CHARS, 600);
});

test('CL-1: an 806-character search line: the stop and the whole continue call come first; the tail is cut and marked', () => {
  const { line, call } = searchLine(806);
  const out = seen(line).coverage;
  assert.ok(out.startsWith(STOP_HEAD), out.slice(0, 80));
  assert.ok(out.includes(call), out);
  assert.ok(out.length <= 600, `${out.length}`);
  assert.equal(out.length, 600);
  assert.ok(out.endsWith(' (cut)'));
  // The stop part is whole, then " | ", then what was searched and skipped.
  const stopPart = 'STOPPED at ' + line.slice(line.indexOf('; STOPPED at ') + '; STOPPED at '.length);
  assert.ok(out.startsWith(stopPart + ' | no hits in the part searched: '), out);
});

test('CL-2: a line with no stop under 600 is unchanged, with no mark', () => {
  const line = 'no hits in the part searched: searched all 3 files in .; skipped 1 over 512 KiB (big.txt); skipped 1 binary';
  assert.deepEqual(seen(line), { coverage: line });
  assert.ok(!seen(line).coverage.includes('(cut)'));
  // A short line with a stop: the stop first, nothing cut.
  const stopped = 'listed 300 of 301 entries in .; STOPPED at the 300-entry limit after "f299.txt"; continue with file.list {"after":"f299.txt"}';
  assert.equal(seen(stopped).coverage, 'STOPPED at the 300-entry limit after "f299.txt"; continue with file.list {"after":"f299.txt"} | listed 300 of 301 entries in .');
});

test('CL-3: exactly 600 characters with no stop is unchanged; 601 is cut to 594 + " (cut)"', () => {
  const at = 'a'.repeat(600);
  assert.equal(seen(at).coverage, at);
  const over = seen('b'.repeat(601)).coverage;
  assert.equal(over, 'b'.repeat(594) + ' (cut)');
  assert.equal(over.length, 600);
});

test('CL-4: through renderRun, every word of the STOPPED part reaches the person', () => {
  const { line } = searchLine(806);
  const coverage = seen(line).coverage;
  const stopPart = coverage.slice(0, coverage.indexOf(' | '));
  assert.ok(stopPart.startsWith('STOPPED at '));
  const out = renderRun({ state: 'NO_EFFECTS', answer: 'done', runId: 'r1',
    toolCalls: [{ tool: 'file.search', state: 'READ', ruleId: 'r', ruleVersion: 1, coverage }] }, 'find it', { color: false });
  for (const w of stopPart.split(' ')) assert.ok(out.includes(w), w);
});

test('CL-5: a 700-character line keeps its STOPPED part whole (the cut is at 600, not earlier)', () => {
  const { line, call } = searchLine(700);
  const out = seen(line).coverage;
  const stopPart = 'STOPPED at ' + line.slice(line.indexOf('; STOPPED at ') + '; STOPPED at '.length);
  assert.ok(out.startsWith(stopPart + ' | '), out);
  assert.ok(out.includes(call));
  assert.equal(out.length, 600);
  assert.ok(out.endsWith(' (cut)'));
});

test('CL-6: a cut never leaves half of a surrogate pair', () => {
  const out = seen('c'.repeat(593) + '\u{1F600}' + 'd'.repeat(20)).coverage;
  assert.ok(!LONE_HIGH.test(out), JSON.stringify(out.slice(-10)));
  assert.equal(out, 'c'.repeat(593) + ' (cut)');
});

test('CL-7: code.search\'s coverage line reaches the person unchanged', () => {
  const line = 'no definition found in what the index holds: searched the symbols of 1 code files; 1 files list only their first 200 symbols (a.ts)';
  assert.deepEqual(coverageSeen({ tool: 'code.search' }, { outcome: 'success', value: { coverage: line } }), { coverage: line });
});
