// Section 6 test 3: no file written under the real ~/.scarloop or the project root by a replay. The replay runs in a
// CHILD process whose HOME is a decoy (so load-time constants and homedir() both see it), and the decoy HOME (its
// .scarloop and the project under it) is snapshotted before and after.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('H1 a replay in a child process whose HOME is a decoy writes nothing under the decoy ~/.scarloop or the project root', () => {
  const decoy = realpathSync(mkdtempSync(join(tmpdir(), 'spine-decoy-')));
  mkdirSync(join(decoy, '.scarloop'), { recursive: true });
  writeFileSync(join(decoy, '.scarloop', 'decoy.txt'), 'the real Scarloop home must not change\n');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./spine-home-child.mjs', import.meta.url))], { env: { ...process.env, HOME: decoy }, encoding: 'utf8', timeout: 120_000 });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, 'the child reported: ' + (r.stderr ?? '').slice(-400));
  const res = JSON.parse(line.slice(7));
  assert.equal(res.home, decoy, 'the child really ran with the decoy HOME');
  assert.equal(res.completed, true);
  assert.equal(res.realGateway, 0);
  assert.ok(res.before.some((l) => l.startsWith('.scarloop/decoy.txt')) && res.before.some((l) => l.startsWith('proj/notes.txt')), 'the snapshot holds the decoy and the project');
  assert.deepEqual(res.after, res.before);
});
