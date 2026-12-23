// Checkpoints and undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointStore, checkpointSteps, CHECKPOINT_KEEP } from '../dist/runtime.mjs';

const tmp = (p) => realpathSync(mkdtempSync(join(tmpdir(), p)));
function setup() {
  const root = tmp('scarloop-cp-');
  writeFileSync(join(root, 'a.js'), 'A1\n');
  let t = 1_000;
  return { root, store: checkpointStore(join(tmp('scarloop-cpd-'), 'checkpoints'), () => (t += 1)) };
}
const read = (root, f) => readFileSync(join(root, f), 'utf8');
/** A run's change, as the wrapper records it: before, change, after. */
function change(store, root, key, files) {
  store.before(key, root, Object.keys(files));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
  store.after(key, root, Object.keys(files));
}

test('CP-1: undo puts edited files back byte for byte and removes files the run created', () => {
  const { root, store } = setup();
  change(store, root, 'run-1', { 'a.js': 'A2\n', 'new.js': 'N\n' });
  change(store, root, 'run-1', { 'a.js': 'A3\n' });
  const r = store.restore();
  assert.equal(r.run, 'run-1');
  assert.deepEqual([r.restored, r.removed, r.skipped], [['a.js'], ['new.js'], []]);
  assert.equal(read(root, 'a.js'), 'A1\n', 'the bytes from BEFORE the run, not from the middle of it');
  assert.equal(existsSync(join(root, 'new.js')), false);
});

test('CP-2: a file changed since the run is left alone and named', () => {
  const { root, store } = setup();
  change(store, root, 'run-1', { 'a.js': 'A2\n' });
  writeFileSync(join(root, 'a.js'), 'the person edited this later\n');
  const r = store.restore('run-1');
  assert.deepEqual(r.restored, []);
  assert.equal(r.skipped[0].path, 'a.js');
  assert.match(r.skipped[0].why, /changed since the run/);
  assert.equal(read(root, 'a.js'), 'the person edited this later\n');
});

test('CP-3: an undo can be undone', () => {
  const { root, store } = setup();
  change(store, root, 'run-1', { 'a.js': 'A2\n', 'new.js': 'N\n' });
  const undo = store.restore('run-1');
  assert.equal(read(root, 'a.js'), 'A1\n');
  const redo = store.restore(undo.undoOf);
  assert.deepEqual(redo.restored, ['a.js', 'new.js'], 'the file the undo removed comes back too');
  assert.equal(read(root, 'a.js'), 'A2\n');
  assert.equal(read(root, 'new.js'), 'N\n');
});

test('CP-4: the wrapper saves before each change, records only changes that succeeded, ignores protected paths and reads', async () => {
  const { root, store } = setup();
  let fail = false;
  const tools = { list: () => [], exposeArgs: (_n, a) => a,
    invoke: async (name, args) => {
      if (fail) return { outcome: 'failure' };
      if (name === 'file.write' && !args.path.startsWith('.')) writeFileSync(join(root, args.path), args.content);
      return { outcome: 'success' };
    } };
  const w = await checkpointSteps(store, () => root)(tools);
  const ctx = { idempotencyKey: 'run-w:0000000000000000' };
  await w.invoke('file.read', { path: 'a.js' }, ctx);
  await w.invoke('file.write', { path: '.env', content: 'x' }, ctx);
  assert.equal(store.list().length, 0, 'a read and a protected path save nothing');
  await w.invoke('file.write', { path: 'a.js', content: 'A2\n' }, ctx);
  fail = true;
  writeFileSync(join(root, 'b.js'), 'B1\n');
  await w.invoke('file.write', { path: 'b.js', content: 'never written\n' }, ctx);
  const r = store.restore();
  assert.deepEqual(r.restored, ['a.js']);
  assert.equal(read(root, 'a.js'), 'A1\n');
  assert.equal(read(root, 'b.js'), 'B1\n', 'a failed change is not undone over the file');
});

test('CP-7: reject one file: only that file is put back; the rest of the run is undone later', () => {
  const { root, store } = setup();
  change(store, root, 'run-1', { 'a.js': 'A2\n', 'b.js': 'B2\n' });
  const one = store.restore('run-1', ['b.js']);
  assert.deepEqual([one.restored, one.removed], [[], ['b.js']], 'b.js was created by the run: rejecting it removes it');
  assert.equal(read(root, 'a.js'), 'A2\n', 'a.js is kept');
  assert.equal(existsSync(join(root, 'b.js')), false);
  const rest = store.restore('run-1');
  assert.deepEqual(rest.restored, ['a.js']);
  assert.equal(read(root, 'a.js'), 'A1\n');
});

test('CP-5: only the newest runs are kept', () => {
  const { root, store } = setup();
  for (let i = 0; i < CHECKPOINT_KEEP + 3; i++) change(store, root, 'run-' + i, { 'a.js': 'A' + i + '\n' });
  assert.equal(store.list().length, CHECKPOINT_KEEP);
  assert.equal(store.list()[0].runKey, 'run-' + (CHECKPOINT_KEEP + 2));
});
