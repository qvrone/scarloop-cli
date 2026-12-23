// -addendum-1 A1b step 0: the signed audit line's `act` field. Written BEFORE the schema change.
//   finding   before A1b, sealRecord copied only its fixed field list: an `act` on a line was DROPPED without a word (a silent no-op).
//   S0-keep   a line carrying `act` keeps it, signs it, and verifies; a one-character change breaks the signature.
//   S0-cap    a line whose `act` holds more than 16 facts is refused by the verifier ('bad act field'); 16 is accepted.
//   S0-shape  any other shape of `act` is refused (wrong rule id, version, sha, a fact that is not [name] or [name, arg], extra keys).
//   S0-ver a newer rule version (act_rule@4, B0) is accepted: the verifier names the rule, it does not freeze version
//   3.
//   S0-old    a line without `act` seals to the same bytes as before (older lines still verify).
//   S0-sink   the audit sink carries an entry's `act` onto the line it writes.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { GENESIS, sealRecord, verifyAudit, actError, PINNED_ACT_RULES } from '../src/audit.mjs';
import { createAuditSink } from '../src/audit-sink.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const SHA = '43861f9ad7f2b310819a64a5ad35e7f108d702fbd1bac3620a6d55bb2d52d609';
const base = { runId: 'r-1', deviceId: 'd', workspaceId: 'w', tool: 'desktop.derive', ruleId: 'act_rule.desktop_undoable', ruleVersion: 3, decision: 'allow', reason: null, state: 'READ', actionDigest: 'a'.repeat(64), readbackDigest: null, at: 1 };
const act = (n = 3) => ({ ruleId: 'act_rule', ruleVersion: 3, ruleSha256: SHA, facts: Array.from({ length: n }, (_, i) => (i === 0 ? ['kind', 'desktop_undoable'] : ['person_clear'])), proof: { clause: 10 } });
const lineOf = (fields) => sealRecord(fields, null, privateKey).line;

test('S0-keep: a line carrying `act` keeps it, signs it and verifies; a changed fact breaks the signature', () => {
  const line = lineOf({ ...base, act: act() });
  const r = JSON.parse(line);
  assert.deepEqual(r.act, act(), 'the act field is on the sealed line');
  assert.equal(r.prev, GENESIS);
  assert.equal(verifyAudit(line, publicKey).ok, true, JSON.stringify(verifyAudit(line, publicKey)));
  const forged = line.replace('"desktop_undoable"]', '"desktop_view"]');
  assert.notEqual(forged, line);
  assert.match(verifyAudit(forged, publicKey).error ?? '', /bad signature/);
});

test('S0-cap: 16 facts verify; 17 facts are refused by the verifier', () => {
  assert.equal(verifyAudit(lineOf({ ...base, act: act(16) }), publicKey).ok, true);
  const v = verifyAudit(lineOf({ ...base, act: act(17) }), publicKey);
  assert.equal(v.ok, false);
  assert.match(v.error, /bad act field/);
});

test('S0-shape: every other shape of act is refused', () => {
  const bad = [
    { ...act(), ruleId: 'other_rule' },
    { ...act(), ruleVersion: 0 },
    { ...act(), ruleVersion: 2.5 },
    { ...act(), ruleVersion: '3' },
    { ...act(), ruleSha256: 'x' },
    { ...act(), facts: [['kind', 'desktop_undoable', 'extra']] },
    { ...act(), facts: [[]] },
    { ...act(), facts: [['Kind!']] },
    { ...act(), facts: [['kind', 'x'.repeat(129)]] },
    { ...act(), facts: 'kind' },
    { ...act(), extra: 1 },
    'act',
  ];
  for (const a of bad) {
    assert.notEqual(actError(a), null, JSON.stringify(a).slice(0, 80));
    const v = verifyAudit(lineOf({ ...base, act: a }), publicKey);
    assert.equal(v.ok, false, JSON.stringify(a).slice(0, 80));
    assert.match(v.error, /bad act field/);
  }
  assert.equal(actError(act()), null);
});

test('S0-ver: only a pinned (version, sha) pair verifies; a never-pinned version or a wrong sha is refused', () => {
  assert.equal(actError(act()), null, 'act_rule@3 with its approved sha verifies');
  for (const a of [
    { ...act(), ruleVersion: 4 }, // a version that was never pinned (B0 adds @4 with its own sha)
    { ...act(), ruleVersion: 999, ruleSha256: 'a'.repeat(64) }, // the delta check's forged line
    { ...act(), ruleSha256: 'e'.repeat(64) }, // a pinned version with another sha
  ]) {
    assert.match(actError(a), /not a pinned pair/);
    assert.equal(verifyAudit(lineOf({ ...base, ruleVersion: a.ruleVersion, act: a }), publicKey).ok, false);
  }
});

test('S0-pin: the pinned map agrees with the built act rule (its version maps to its own sha)', async () => {
  const { actRule } = await import('../dist/act-rule.mjs');
  assert.equal(PINNED_ACT_RULES[actRule.ruleVersion], actRule.ruleSha256);
});

test('S0-old: a line without act seals to the same bytes as before and verifies', () => {
  const line = lineOf(base);
  assert.equal(Object.hasOwn(JSON.parse(line), 'act'), false);
  assert.equal(verifyAudit(line, publicKey).ok, true);
  assert.equal(line, lineOf({ ...base, act: null }), 'a null act is absent');
});

test('S0-sink: the audit sink carries the entry\'s act onto its line', async () => {
  const sink = createAuditSink({ write: async (fields) => fields, governance: () => 'act_rule' });
  await sink.record({
    callId: 'c-1', toolName: 'desktop.derive', args: { n: 1 }, outcome: 'success', riskClass: 'read', workspaceId: 'w', latencyMs: 0,
    policy: { decision: 'allowed', rules: [{ table: 'act_rule', rule: 'desktop_undoable', version: 3 }] }, act: act(),
  });
  const [l] = sink.lines;
  assert.equal(l.state, 'READ');
  assert.equal(l.ruleId, 'act_rule.desktop_undoable');
  assert.equal(l.ruleVersion, 3);
  assert.deepEqual(l.act, act());
});
