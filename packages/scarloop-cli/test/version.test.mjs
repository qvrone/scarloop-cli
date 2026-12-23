import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
const bin = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));

test('scarloop --version prints the package.json version', () => {
  const expected = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
  const r = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, expected + '\n');
});
