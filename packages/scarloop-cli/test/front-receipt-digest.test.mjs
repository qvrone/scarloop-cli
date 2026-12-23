// front door, doc 5.5 ("one line kind, one digest rule"): the signed front.door line must BIND the verdict, facets,
// blocked ids, unavailable ids and nearest ids, so a forged line that changes one of them (re-signed with the device
// key, the old actionDigest kept) is refused by `audit verify` (the receipt re-derivation), and a line that carries
// none of them is refused. Review finding: the digest was a bare hash of fields that no signed line held, so nothing
// could re-derive it.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { canonical, sealRecord, verifyAudit } from '../src/audit.mjs';
import { loadSignIn } from '../src/device-login.mjs';
import { main } from '../src/cli.mjs';
import { doorSetup, M1, M1_GOAL } from './front-helpers.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const FIELDS = ['verdict', 'facets', 'blocked', 'unavailable', 'nearestIds'];

async function receipt(t) {
  const c = await doorSetup({ door: [M1_GOAL] });
  t.after(() => c.stop().catch(() => {}));
  const r = await c.stream(M1, { task: M1 });
  assert.equal(r.body.front?.verdict, 'cannot');
  const [line] = c.doorLines();
  const { privateKey } = await loadSignIn(c.mk());
  const { sig, ...fields } = line;
  const reseal = (records) => {
    let prev = null;
    return records.map((x) => { const { line: l } = sealRecord(x, prev, privateKey); prev = l; return l; }).join('\n');
  };
  return { c, line, fields, reseal, publicKey: c.h.publicKey };
}

test('I13 5.5 RF-16: the signed front.door line carries the five digest fields and its actionDigest is the sha256 of exactly them (one digest rule)', async (t) => {
  const { line, fields, reseal, publicKey, c } = await receipt(t);
  assert.ok(line.front && typeof line.front === 'object', 'the signed line holds no front facts: the digest binds nothing a verifier can see');
  assert.deepEqual(Object.keys(line.front).sort(), [...FIELDS].sort());
  assert.equal(line.actionDigest, sha(canonical(line.front)));
  assert.deepEqual(line.front.facets, ['mail_read', 'mail_send']);
  assert.deepEqual(line.front.blocked, ['mail_read', 'mail_send']);
  assert.ok(line.front.nearestIds.length > 0, 'M1 has a nearest connector: its id is bound');
  assert.ok(line.front.nearestIds.every((id) => /^[a-z0-9_:.-]+$/i.test(id)), JSON.stringify(line.front.nearestIds));
  assert.equal(verifyAudit(reseal([fields]), publicKey).ok, true, 'the genuine line, re-sealed, verifies (the control: the tamper cases below are not refused by accident)');
  assert.equal(c.verify().ok, true);
});

for (const [name, tamper] of [
  ['verdict', (f) => ({ ...f, verdict: 'unavailable' })],
  ['facets', (f) => ({ ...f, facets: [...f.facets, 'calendar_read'] })],
  ['blocked ids', (f) => ({ ...f, blocked: f.blocked.slice(0, 1) })],
  ['unavailable ids', (f) => ({ ...f, unavailable: ['some_trusted_tool'] })],
  ['nearest ids', (f) => ({ ...f, nearestIds: ['forged-connector'] })],
]) {
  test(`I13 5.5 RF-16: tampering with the ${name} of a signed front.door line (re-signed, digest kept) is detected by audit verify`, async (t) => {
    const { fields, reseal, publicKey } = await receipt(t);
    // The baseline front: what the line holds, or (before the line held anything) what the run reported, so this case is red today for the right reason.
    const front = fields.front ?? { verdict: 'cannot', facets: ['mail_read', 'mail_send'], blocked: ['mail_read', 'mail_send'], unavailable: [], nearestIds: ['gmail'] };
    const forged = verifyAudit(reseal([{ ...fields, front: tamper(front) }]), publicKey);
    assert.equal(forged.ok, false, 'a front.door line with a changed ' + name + ' was ACCEPTED by audit verify');
    assert.match(forged.error, /front\.door/);
  });
}

test('I13 5.5 RF-16: a front.door line with no front facts, a changed reason, or a digest that is not the digest of its facts is refused', async (t) => {
  const { fields, reseal, publicKey } = await receipt(t);
  const { front, ...bare } = fields;
  assert.equal(verifyAudit(reseal([bare]), publicKey).ok, false, 'a front.door line that binds nothing was accepted');
  assert.equal(verifyAudit(reseal([{ ...fields, reason: 'cannot mail_read' }]), publicKey).ok, false, 'a reason that disagrees with the blocked ids was accepted');
  assert.equal(verifyAudit(reseal([{ ...fields, actionDigest: '0'.repeat(64) }]), publicKey).ok, false, 'a digest that is not the digest of the facts was accepted');
});

test('I13 5.5 RF-16: `scarloop audit verify` on the real file refuses a front.door line whose facts were edited by hand (the signature) and accepts the untouched one', async (t) => {
  const { c } = await receipt(t);
  const ok = await main(['audit', 'verify'], c.mk());
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  const text = readFileSync(c.paths.audit, 'utf8');
  const edited = text.replace('"mail_send"', '"mail_sent"');
  assert.notEqual(edited, text, 'the signed line holds no quoted facet to edit: the facts are not on the line');
  writeFileSync(c.paths.audit, edited);
  const bad = await main(['audit', 'verify'], c.mk());
  assert.notEqual(bad.code, 0);
});
