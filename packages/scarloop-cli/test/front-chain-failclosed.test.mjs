// Proof-fix P2: the front door used to fail OPEN when its own chain faulted. A request whose goal was written but whose
// check then faulted (or hit its limit) ran as usual, with the line "no goal written (fault)", which was not true.
// Now that request is refused with a signed receipt, and the same message sent again within 10 minutes runs (as with CANNOT).
// Also: the harness pins the table and program shas it was proven against and refuses to start on a mismatch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { M1, M1_GOAL, doorSetup } from './front-helpers.mjs';
import { SAY_TEMPLATES } from '../src/front-door.mjs';
import { loadKey } from '../src/symbolic-key.mjs';

const faulty = { evaluate: () => { throw new Error('the chain faulted'); } };
const limited = { evaluate: () => ({ complete: false, limit: 'steps' }) };

for (const [label, chain, word] of [['a fault', faulty, 'fault'], ['a limit', limited, 'limit']]) {
  test(`P2: ${label} of the chain after a goal was written refuses the run with a signed receipt, and a re-send runs it`, async (t) => {
    const c = await doorSetup({ door: [M1_GOAL, M1_GOAL], run: [{ text: 'Ran it.' }], deps: { frontChain: chain } });
    t.after(() => c.stop());
    const r = await c.post(M1, { task: M1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'REFUSED', 'the run was refused, not run as usual: ' + JSON.stringify(r.body.front));
    assert.equal(r.body.front.verdict, 'unavailable');
    assert.match(r.body.answer, new RegExp(word));
    assert.match(r.body.answer, /did not decide|not a verdict/i, 'it says the check failed, not that the request cannot be done');
    assert.doesNotMatch(r.body.answer, /no goal written/);
    assert.equal(c.model.runs().length, 0, 'no run call was made');
    const receipts = c.doorLines();
    assert.equal(receipts.length, 1, 'one signed receipt');
    assert.equal(receipts[0].state, 'DENIED');
    assert.match(receipts[0].reason, new RegExp('^unavailable:chain_' + word));
    assert.equal(c.verify().ok, true, 'the receipt verifies: ' + c.verify().error);
    // The person may override, as with CANNOT: the same message again runs.
    const again = await c.post(M1, { task: M1 });
    assert.notEqual(again.body.state, 'REFUSED', 'the re-send overrides: ' + JSON.stringify(again.body.front));
    assert.ok(c.model.runs().length > 0, 'the run reached the model on the re-send');
    assert.equal(c.model.doors().length, 1, 'the override skipped the door: it was not asked a second time');
  });
}

test('P2: when the check did not run at all (no goal written) the door still falls open, and its line no longer claims a goal was missing', async (t) => {
  assert.doesNotMatch(String(SAY_TEMPLATES.unknown_fault), /no goal written/);
  assert.match(String(SAY_TEMPLATES.unknown_fault), /fault/);
  const c = await doorSetup({ door: [M1_GOAL], deps: { frontDoorFacts: (f) => ({ ...f, mcp: [{ name: 'mcp__a__b', trusted: 'read' }, { name: 'mcp__a__b', trusted: 'write' }] }) } });
  t.after(() => c.stop());
  const r = await c.post(M1, { task: M1 });
  assert.equal(r.body.front.verdict, 'unknown');
  assert.notEqual(r.body.state, 'REFUSED');
});

test('P2: the harness refuses to start when the table or program sha is not the pinned one', async () => {
  const pins = loadKey().pins;
  for (const bad of [{ ...pins, jdm: '0'.repeat(64) }, { ...pins, program: '1'.repeat(64) }, { ...pins, zen: '0.0.0' }]) {
    let started = null;
    let err = null;
    try { started = await doorSetup({ deps: { frontPins: bad } }); } catch (e) { err = e; } finally { await started?.stop(); }
    assert.ok(err, 'a harness started with a pin that is not the engine\'s: ' + JSON.stringify(Object.keys(bad)));
    assert.equal(err.code, 'FRONT_PIN');
    assert.match(err.message, /pinned/);
  }
  const ok = await doorSetup({ deps: { frontPins: pins } });
  await ok.stop();
});
