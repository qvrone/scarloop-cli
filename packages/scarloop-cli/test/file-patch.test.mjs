// file.patch changes several files in one step, all or nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codingTools, setPatchWriterForTest } from '../dist/runtime.mjs';

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-fp-')));
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'b.js'), 'export const b = 1;\n');
  return dir;
}
const patchOf = (dir) => codingTools(() => dir).find((t) => t.name === 'file.patch');
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
const call = (dir, changes) => patchOf(dir).handler({ args: { changes } });

test('FP-1: three files in one step (edit, replace, create); each is read back', async () => {
  const dir = project();
  const r = await call(dir, [
    { path: 'a.js', oldText: 'a = 1', newText: 'a = 2' },
    { path: 'b.js', content: 'export const b = 2;\n' },
    { path: 'lib/c.js', content: 'export const c = 3;\n' },
  ]);
  assert.equal(read(dir, 'a.js'), 'export const a = 2;\n');
  assert.equal(read(dir, 'b.js'), 'export const b = 2;\n');
  assert.equal(read(dir, 'lib/c.js'), 'export const c = 3;\n');
  assert.deepEqual(r.files.map((f) => [f.path, f.created, f.expectedDigest === f.readbackDigest]), [['a.js', false, true], ['b.js', false, true], ['lib/c.js', true, true]]);
  assert.equal(r.verification.status, 'confirmed');
});

test('FP-2: an edit whose old text is missing changes nothing at all', async () => {
  const dir = project();
  await assert.rejects(call(dir, [
    { path: 'b.js', content: 'export const b = 2;\n' },
    { path: 'a.js', oldText: 'not there', newText: 'x' },
    { path: 'new.js', content: 'x\n' },
  ]), /NOT_FOUND/);
  assert.equal(read(dir, 'b.js'), 'export const b = 1;\n');
  assert.equal(existsSync(join(dir, 'new.js')), false);
});

test('FP-3: a write that fails mid-patch puts every file back and removes new files', async (t) => {
  const dir = project();
  let n = 0;
  setPatchWriterForTest(async (abs, content) => {
    n += 1;
    if (n === 3) throw new Error('disk full (test)');
    writeFileSync(abs, content);
    return { match: true, expectedDigest: 'x', readbackDigest: 'x' };
  });
  t.after(() => setPatchWriterForTest(null));
  await assert.rejects(call(dir, [
    { path: 'a.js', oldText: 'a = 1', newText: 'a = 2' },
    { path: 'new.js', content: 'new\n' },
    { path: 'b.js', content: 'export const b = 2;\n' },
  ]), /every file was put back/);
  assert.equal(read(dir, 'a.js'), 'export const a = 1;\n');
  assert.equal(read(dir, 'b.js'), 'export const b = 1;\n');
  assert.equal(existsSync(join(dir, 'new.js')), false);
});

test('FP-4: a file that does not read back as written undoes the whole patch', async (t) => {
  const dir = project();
  setPatchWriterForTest(async (abs) => { writeFileSync(abs, 'corrupted\n'); return { match: false, expectedDigest: 'a', readbackDigest: 'b' }; });
  t.after(() => setPatchWriterForTest(null));
  await assert.rejects(call(dir, [{ path: 'a.js', content: 'export const a = 9;\n' }]), /did not read back as written/);
  assert.equal(read(dir, 'a.js'), 'export const a = 1;\n');
});

test('FP-5: refused before anything runs: the same file twice, both content and an edit, a protected path', () => {
  const dir = project();
  const schema = patchOf(dir).argsSchema;
  assert.equal(schema.safeParse({ changes: [{ path: 'a.js', content: 'x' }, { path: './a.js', content: 'y' }] }).success, false);
  assert.equal(schema.safeParse({ changes: [{ path: 'a.js', content: 'x', oldText: 'a', newText: 'b' }] }).success, false);
  assert.equal(schema.safeParse({ changes: [{ path: '.env', content: 'x' }] }).success, false);
  assert.equal(schema.safeParse({ changes: [{ path: 'a.js', content: 'x' }] }).success, true);
});
