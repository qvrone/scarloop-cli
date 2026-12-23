// diff-view.mjs: the +/- lines of a file write or edit, kept for the person's screen only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiffTracker, lineDiff } from '../src/diff-view.mjs';
import { diffRows, diffSummary } from '../src/repl.mjs';

const plainStyle = { bold: (t) => t, dim: (t) => t };

test('DV-1: lineDiff keeps the common lines out and numbers the changed ones', () => {
  const d = lineDiff('a\nb\nc\nd\n', 'a\nB\nB2\nd\n');
  assert.deepEqual(d, { created: false, added: 2, removed: 2, more: 0, rows: [
    { kind: '-', n: 2, text: 'b' }, { kind: '-', n: 3, text: 'c' }, { kind: '+', n: 2, text: 'B' }, { kind: '+', n: 3, text: 'B2' }] });
  assert.deepEqual(lineDiff(null, 'x\ny\n'), { created: true, added: 2, removed: 0, more: 0, rows: [{ kind: '+', n: 1, text: 'x' }, { kind: '+', n: 2, text: 'y' }] });
  const big = lineDiff('', Array.from({ length: 30 }, (_, i) => 'l' + i).join('\n'));
  assert.equal(big.rows.length, 14);
  assert.equal(big.more, 16);
});

test('DV-2: the tracker compares the file as it was at PENDING with the file at VERIFIED; secrets and outside paths are never read', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dv-')));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.rs'), 'fn a() {}\nfn b() {}\n');
  writeFileSync(join(root, '.env'), 'SECRET=1\n');
  const t = createDiffTracker();
  const step = (state, path, id) => t.observe({ tool: 'file.edit', state, runId: id }, { args: { path } }, root);
  assert.equal(step('PENDING', 'src/a.rs', 'c1'), null);
  writeFileSync(join(root, 'src', 'a.rs'), 'fn a() {}\nfn b2() {}\n');
  assert.deepEqual(step('VERIFIED', 'src/a.rs', 'c1').rows, [{ kind: '-', n: 2, text: 'fn b() {}' }, { kind: '+', n: 2, text: 'fn b2() {}' }]);
  step('PENDING', '.env', 'c2');
  writeFileSync(join(root, '.env'), 'SECRET=2\n');
  assert.equal(step('VERIFIED', '.env', 'c2'), null, 'a secret file is never read for a diff');
  step('PENDING', '../outside.txt', 'c3');
  assert.equal(step('VERIFIED', '../outside.txt', 'c3'), null);
  step('PENDING', 'src/a.rs', 'c4');
  assert.equal(t.observe({ tool: 'file.edit', state: 'UNCERTAIN', runId: 'c4' }, { args: { path: 'src/a.rs' } }, root), null, 'only a confirmed step shows a diff');
  assert.equal(t.observe({ tool: 'shell.run', state: 'VERIFIED', runId: 'c5' }, { args: { command: 'ls' } }, root), null);
});

test('DV-3: the step line says +N -M (or new file) and the rows show number, mark and text', () => {
  const d = lineDiff('a\nb\n', 'a\nc\n');
  assert.equal(diffSummary(d), '+1 −1');
  assert.equal(diffSummary(lineDiff(null, 'x\n')), 'new file, 1 line');
  assert.equal(diffRows(d, plainStyle), '\n      2 - b\n      2 + c');
});

test('DV-4: a long changed line wraps under its own text instead of being cut', () => {
  const long = 'x'.repeat(50) + ' END';
  const out = diffRows(lineDiff('a\n', long + '\n'), plainStyle, 40);
  const rows = out.split('\n').filter(Boolean);
  assert.ok(rows.length >= 2, 'more than one row');
  assert.match(rows.at(-1), /END$/, 'the end of the line (where the change often is) is on screen');
  assert.ok(rows.every((r) => [...r].length <= 40), 'no row is wider than the window');
});

test('DV-P4: startHost answers from the project as it was before the run: before-images, "unknown" files as absent, the rest as now', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dv-start-')));
  writeFileSync(join(root, 'old.txt'), 'v1 text\n');
  writeFileSync(join(root, 'same.txt'), 'untouched text\n');
  writeFileSync(join(root, 'shell.txt'), 'changed by a shell\n');
  const t = createDiffTracker();
  t.beginRun();
  t.observe({ tool: 'file.write', state: 'PENDING', runId: 'c1' }, { args: { path: 'old.txt' } }, root);
  writeFileSync(join(root, 'old.txt'), 'v2 text\n'); // the agent rewrote it
  t.observe({ tool: 'file.write', state: 'PENDING', runId: 'c2' }, { args: { path: 'new.txt' } }, root); // did not exist
  writeFileSync(join(root, 'new.txt'), 'created\n');
  const host = t.startHost(root, new Set([join(root, 'shell.txt')]));
  assert.equal(host.fileContains('old.txt', 'v1 text'), true, 'the text it had before the run');
  assert.equal(host.fileContains('old.txt', 'v2 text'), false, 'not the text the run wrote');
  assert.equal(host.exists('new.txt'), false, 'a file the run created was not there');
  assert.equal(host.fileContains('same.txt', 'untouched'), true, 'an untouched file is as it is now');
  assert.equal(host.exists('shell.txt'), false, 'a file changed some other way is never called true-before');
  t.beginRun();
  assert.equal(t.startHost(root).fileContains('old.txt', 'v2 text'), true, 'a new run forgets the last run');
});
