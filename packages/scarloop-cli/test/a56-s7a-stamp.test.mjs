import './temp-root.mjs';
// The runner's change stamp now holds the ctime, and `CHANGE_STAMP` says so. A chain written before this slice carries
// the old stamp and must still verify (its record says what its count rested on); any other stamp is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as audit from '../src/audit.mjs';

const outcome = (stamp) => ({
  v: 1, rk: randomUUID(), kind: 'outcome', builder: true, rule: audit.BUILDER_CMD_RULE, cmdDigest: 'a'.repeat(64), cwd: '.', row: 'B12',
  exit: 0, signal: null, timedOut: false, outTruncated: false, memEnforced: false, filesTruncated: false, stamp, ms: 1, outBytes: 0, filesChanged: 0, shownDigest: null,
});

test('S7a-STAMP-1 CHANGE_STAMP names the ctime; the old stamp is the one legacy value', () => {
  assert.equal(audit.CHANGE_STAMP, 'len+mtime+ctime+ino');
  assert.deepEqual([...audit.LEGACY_CHANGE_STAMPS], ['len+mtime+ino']);
});

test('S7a-STAMP-2 the verifier takes the new stamp and the legacy one, and refuses any other', () => {
  assert.equal(audit.cmdError(outcome(audit.CHANGE_STAMP)), null);
  assert.equal(audit.cmdError(outcome('len+mtime+ino')), null, 'a chain written before S7a still verifies');
  for (const bad of ['len+mtime', 'len+mtime+ctime', '', null, 7, 'len+mtime+ino+hash']) {
    assert.match(String(audit.cmdError(outcome(bad))), /cmd stamp is not len\+mtime\+ctime\+ino/, String(bad));
  }
});
