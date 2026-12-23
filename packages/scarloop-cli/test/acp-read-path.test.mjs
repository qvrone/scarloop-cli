// The read evidence path is the one the assigned gate DECIDED on (rawInput), never a `locations` entry the gate did
// not check. Sabotage: (use requestPaths(root, toolCall)[0]) -> RP1 red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decidedReadPath } from '../src/acp-client.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'rp-')));
writeFileSync(join(root, 'README.md'), 'x');
writeFileSync(join(root, 'sum.mjs'), 'x');

test('RP1 the path is the decided input, not a locations entry', () => {
  assert.equal(decidedReadPath(root, { file_path: join(root, 'README.md') }), 'README.md');
  // the harness passes only rawInput: a locations entry naming another file can never become the evidence
  assert.equal(decidedReadPath(root, { file_path: join(root, 'README.md'), locations: [{ path: join(root, 'sum.mjs') }] }), 'README.md');
});

test('RP2 a path outside the job folder, or no path, gives no evidence', () => {
  assert.equal(decidedReadPath(root, { file_path: '/etc/hosts' }), null);
  assert.equal(decidedReadPath(root, { file_path: join(root, '..', 'x.txt') }), null);
  assert.equal(decidedReadPath(root, {}), null);
  assert.equal(decidedReadPath(root, null), null);
});
