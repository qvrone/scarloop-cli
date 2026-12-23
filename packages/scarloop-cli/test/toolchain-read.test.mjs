// 2026-11-12, found in a driven run: the sandbox could not read node's own npm (node installed in ~/.hermes/node) or
// a project's linked node_modules. runtimeReadRoots adds both READ-ONLY, and never the home folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeReadRoots } from '../dist/runtime.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-tr-')));

test('TR-1: node installed in its own folder: that folder becomes readable', () => {
  const prefix = tmp();
  mkdirSync(join(prefix, 'bin'));
  mkdirSync(join(prefix, 'lib', 'node_modules'), { recursive: true });
  writeFileSync(join(prefix, 'bin', 'node'), '');
  assert.deepEqual(runtimeReadRoots(tmp(), join(prefix, 'bin', 'node')), [prefix]);
});

test('TR-2: a linked node_modules: its real folder becomes readable', () => {
  const shared = join(tmp(), 'node_modules');
  mkdirSync(shared);
  const project = tmp();
  symlinkSync(shared, join(project, 'node_modules'));
  assert.deepEqual(runtimeReadRoots(project, null), [shared]);
});

test('TR-4: linked node_modules inside workspace packages (libs/x) are found too, up to 3 folders deep', () => {
  const shared = join(tmp(), 'node_modules');
  mkdirSync(shared);
  const project = tmp();
  mkdirSync(join(project, 'libs', 'agent-runtime'), { recursive: true });
  symlinkSync(shared, join(project, 'libs', 'agent-runtime', 'node_modules'));
  assert.deepEqual(runtimeReadRoots(project, null), [shared]);
  const deep = tmp();
  mkdirSync(join(deep, 'a', 'b', 'c', 'd'), { recursive: true });
  symlinkSync(shared, join(deep, 'a', 'b', 'c', 'd', 'node_modules'));
  assert.deepEqual(runtimeReadRoots(deep, null), [], 'four folders deep is not scanned');
});

test('TR-3: never the home folder, never a link to a folder not named node_modules, never a prefix without lib/node_modules', () => {
  const project = tmp();
  symlinkSync(homedir(), join(project, 'node_modules'));
  assert.deepEqual(runtimeReadRoots(project, null), []);
  const other = tmp();
  const notModules = join(tmp(), 'secrets');
  mkdirSync(notModules);
  symlinkSync(notModules, join(other, 'node_modules'));
  assert.deepEqual(runtimeReadRoots(other, null), []);
  const bare = tmp();
  mkdirSync(join(bare, 'bin'));
  writeFileSync(join(bare, 'bin', 'node'), '');
  assert.deepEqual(runtimeReadRoots(tmp(), join(bare, 'bin', 'node')), []);
});
