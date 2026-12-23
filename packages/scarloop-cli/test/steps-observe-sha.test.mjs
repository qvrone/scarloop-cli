// Change events carry sha256 before and after. Headless, no harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observedEvents, shaOfSig, snapshotFolder } from '../src/steps-observe.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const fakeSteps = { classifyPath: () => 'source', isRepoTestRun: () => false, looksLikeTestRun: () => false, commandTail: (t) => t };
const noFacts = () => ({ ignored: new Set(), tracked: new Set() });

test('OBS1: snapshotFolder signs small files and .sql files with sha256, big other files by size:mtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qv-obs-sha-'));
  try {
    const small = Buffer.from('hello\n');
    const bigSql = Buffer.alloc(300 * 1024, 'a');
    const bigTxt = Buffer.alloc(300 * 1024, 'b');
    writeFileSync(join(dir, 'small.txt'), small);
    writeFileSync(join(dir, 'big.sql'), bigSql);
    writeFileSync(join(dir, 'big.txt'), bigTxt);
    const snap = snapshotFolder(dir);
    assert.equal(snap.get('small.txt'), 'sha256:' + sha256(small));
    assert.equal(snap.get('big.sql'), 'sha256:' + sha256(bigSql));
    assert.match(snap.get('big.txt'), /^\d+:\d+$/);
    assert.ok(snap.get('big.txt').startsWith(String(300 * 1024) + ':'));
    assert.equal(shaOfSig(snap.get('small.txt')), sha256(small));
    assert.equal(shaOfSig(snap.get('big.txt')), null);
    assert.equal(shaOfSig(undefined), null);
    assert.equal(shaOfSig('sha256:xyz'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OBS2: a step line change event carries sha256Before and sha256After', () => {
  const p = 'db/migrations/002_x.sql';
  const seen = [{ tool: 'file.edit', state: 'VERIFIED', label: p, changed: [p], shas: { [p]: ['a'.repeat(64), 'b'.repeat(64)] } }];
  const calls = [{ tool: 'file.edit', state: 'VERIFIED' }];
  const { events, aligned } = observedEvents({ seen, calls, folder: '/tmp/none', steps: fakeSteps, cfg: {}, facts: noFacts });
  assert.equal(aligned, true);
  const changes = events.filter((e) => e.kind === 'change');
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { kind: 'change', path: p, role: 'source', sha256Before: 'a'.repeat(64), sha256After: 'b'.repeat(64) });
});

test('OBS3: a tail change gets its hashes from tailShas, and nulls without it', () => {
  const p = 'db/migrations/003_y.sql';
  const base = { seen: [], calls: [], tail: [p], folder: '/tmp/none', steps: fakeSteps, cfg: {}, facts: noFacts };
  const withShas = observedEvents({ ...base, tailShas: { [p]: [null, 'c'.repeat(64)] } }).events;
  assert.equal(withShas.length, 1);
  assert.equal(withShas[0].sha256Before, null);
  assert.equal(withShas[0].sha256After, 'c'.repeat(64));
  const without = observedEvents(base).events;
  assert.equal(without.length, 1);
  assert.equal(without[0].sha256Before, null);
  assert.equal(without[0].sha256After, null);
});
