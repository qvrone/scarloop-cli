// Big files. file.read reads a LINE RANGE of a file up to MAX_EDIT_BYTES and counts as a read; file.edit changes it.
// Unit test on the tool handlers, in a folder inside this package (so it also runs inside Scarloop's own sandbox).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime = await import('../dist/runtime.mjs');
const root = join(fileURLToPath(new URL('.', import.meta.url)), `.big-files-${process.pid}`);
mkdirSync(root, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true }));
const tools = runtime.codingTools(() => root);
const tool = (name) => tools.find((t) => t.name === name);
const ctx = (run) => ({ idempotencyKey: `${run}:0123456789abcdef` });
const big = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1} ${'x'.repeat(60)}`).join('\n') + '\n';

test('BF-1: a file over 512 KB: a whole read is refused with the way out; a line range is read; then an edit works and is read back', async () => {
  writeFileSync(join(root, 'big.md'), big(12_000));
  await assert.rejects(tool('file.read').handler({ args: { path: 'big.md' }, context: ctx('r1') }), /TOO_LARGE: big.md is over 524288 bytes: read a line range/);
  const r = await tool('file.read').handler({ args: { path: 'big.md', fromLine: 9000, toLine: 9001 }, context: ctx('r1') });
  assert.equal(r.text, `line 9000 ${'x'.repeat(60)}\nline 9001 ${'x'.repeat(60)}`);
  const w = await tool('file.edit').handler({ args: { path: 'big.md', oldText: `line 9000 ${'x'.repeat(60)}\n`, newText: `line 9000 ${'x'.repeat(60)}\nNEW LINE AFTER 9000\n` }, context: ctx('r1') });
  assert.equal(w.match, true);
  assert.match(readFileSync(join(root, 'big.md'), 'utf8'), /line 9000 x+\nNEW LINE AFTER 9000\nline 9001/);
});

test('BF-2: look before you change still holds for big files; over 8 MB only questions remain', async () => {
  writeFileSync(join(root, 'big2.md'), big(12_000));
  await assert.rejects(tool('file.edit').handler({ args: { path: 'big2.md', oldText: 'line 5 ', newText: 'LINE 5 ' }, context: ctx('r2') }), /NOT_READ/);
  writeFileSync(join(root, 'huge.md'), big(130_000));
  await assert.rejects(tool('file.read').handler({ args: { path: 'huge.md', fromLine: 1, toLine: 2 }, context: ctx('r3') }), /over 8388608 bytes: questions only/);
});
