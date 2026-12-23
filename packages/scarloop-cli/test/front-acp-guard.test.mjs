// front door, part 5 (T11, I22, RF-13, RF-20): the guard that stops the one real proof run from ever spending Scarloop's
// own model, shown to go RED in each of its five ways (and green in its green twin). Spec: doc 6 I22, 8.2, 9.
//
// This file DEFINES the API of test/acp-guard.mjs (written with the build; the proof script imports it):
//   isAcpModelId(id) -> boolean                      'acp:claude' style ids only
//   class GuardViolation extends Error               every refusal below throws this
//   createGuard({ sessionCap = 80 }) -> guard with
//     guard.makeProvider({ model }, factory)         throws GuardViolation for a non-acp model id; else returns guard.guarded(factory())
//     guard.guarded(provider)                        returns a provider whose chat() RECORDS {name, at} first and throws GuardViolation
//                                                    (and latches guard.stopped) when provider.name !== 'acp'; a stopped guard refuses every later chat
//     guard.wrapOpenSession(open)                    returns open() counting SESSIONS (not chat calls); past sessionCap it throws GuardViolation
//     guard.assertBalanced(providerChatCalls)        throws GuardViolation unless guard.recorded.length === providerChatCalls
//     guard.recorded, guard.sessions, guard.stopped
//   assertArmOptions(arm, options)                   options = { mode, budget: { maxIterations, maxSpend } }: mode 'read', 4 iterations, 60,000 tokens, for the
//                                                    arms 'door', 'off' and 'rewording'; throws GuardViolation otherwise (the proof refuses to start)
//   assertKeystoreEmpty(keychain)                    keychain = fakeKeychain(); throws GuardViolation when it holds any item
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeKeychain, needModule } from './front-helpers.mjs';

const guardModule = () => needModule('./acp-guard.mjs');
const reply = () => ({ content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'm' });
const provider = (name, counter = { n: 0 }) => ({ name, counter, async chat() { counter.n += 1; return reply(); } });

test('T11 I22 RF-13 RF-20 S49: (a) a non-acp provider is refused and the proof STOPS at the first such call; the green twin: an acp provider works and is recorded', async () => {
  const { createGuard, GuardViolation, isAcpModelId } = await guardModule();
  assert.equal(isAcpModelId('acp:claude'), true);
  assert.equal(isAcpModelId('deepseekv4.1-flash-1017'), false, 'a Scarloop model id is not an acp id');
  const g = createGuard({});
  assert.throws(() => g.makeProvider({ model: 'deepseekv4.1-flash-1017' }, () => provider('sarvam')), GuardViolation, 'makeProvider accepts only acp ids (S49 breaks exactly this)');
  const wrongName = g.guarded(provider('sarvam'));
  await assert.rejects(wrongName.chat({}), GuardViolation);
  assert.equal(g.stopped, true, 'the guard latches: the proof stops at the first non-acp call');
  await assert.rejects(g.guarded(provider('acp')).chat({}), GuardViolation, 'and refuses every later call');
  const green = createGuard({});
  const p = green.makeProvider({ model: 'acp:claude' }, () => provider('acp'));
  assert.equal((await p.chat({})).content, 'ok');
  assert.deepEqual(green.recorded.map((r) => r.name), ['acp']);
  assert.equal(green.stopped, false);
});

test('T11 I22 RF-13 RF-20 S50: (b) a chat that bypasses the wrapper is caught by the end-of-run balance; the green twin balances', async () => {
  const { createGuard, GuardViolation } = await guardModule();
  const raw = provider('acp');
  const g = createGuard({});
  const wrapped = g.guarded(raw);
  await wrapped.chat({});
  await raw.chat({}); // the door's call, NOT wrapped: one more chat than the wrapper recorded
  assert.throws(() => g.assertBalanced(raw.counter.n), GuardViolation);
  const ok = createGuard({});
  const w2 = ok.guarded(provider('acp'));
  await w2.chat({});
  assert.doesNotThrow(() => ok.assertBalanced(1));
});

test('T11 I22 RF-13 RF-20 S51: (c) an arm without mode "read", or with other than 4 iterations or 60,000 tokens, refuses to start, for the DOOR arm, the OFF arm and a rewording; the green twin passes', async () => {
  const { assertArmOptions, GuardViolation } = await guardModule();
  const good = { mode: 'read', budget: { maxIterations: 4, maxSpend: 60_000 } };
  for (const arm of ['door', 'off', 'rewording']) {
    assert.doesNotThrow(() => assertArmOptions(arm, good), arm + ' green twin');
    assert.throws(() => assertArmOptions(arm, { ...good, mode: 'auto' }), GuardViolation, arm + ': mode');
    assert.throws(() => assertArmOptions(arm, { budget: good.budget }), GuardViolation, arm + ': no mode at all');
    assert.throws(() => assertArmOptions(arm, { ...good, budget: { ...good.budget, maxIterations: 5 } }), GuardViolation, arm + ': iterations');
    assert.throws(() => assertArmOptions(arm, { ...good, budget: { ...good.budget, maxSpend: 70_000 } }), GuardViolation, arm + ': tokens');
    assert.throws(() => assertArmOptions(arm, { mode: 'read' }), GuardViolation, arm + ': no budget');
  }
});

test('T11 I22 RF-8 RF-13 RF-20 S52: (d) SESSIONS are counted, not chat calls: one chat that opens 3 sessions with a cap of 5 stops the guard during the 2nd chat; the green twin stays under the cap', async () => {
  const { createGuard, GuardViolation } = await guardModule();
  const g = createGuard({ sessionCap: 5 });
  const open = g.wrapOpenSession(async () => ({ id: 's' }));
  const chat = async () => { for (let i = 0; i < 3; i++) await open(); return reply(); };
  await chat();
  assert.equal(g.sessions, 3);
  await assert.rejects(chat(), GuardViolation, 'the 2nd chat crosses 5 sessions (a guard counting chat calls would allow 5 chats)');
  assert.ok(g.sessions >= 5, 'sessions were counted: ' + g.sessions);
  const ok = createGuard({ sessionCap: 5 });
  const open2 = ok.wrapOpenSession(async () => ({ id: 's' }));
  await open2();
  await open2();
  assert.equal(ok.sessions, 2);
});

test('T11 I22 RF-13 RF-20 S53: (e) a keystore holding a key fails the fixture assertion; the green twin (an empty keystore) passes', async () => {
  const { assertKeystoreEmpty, GuardViolation } = await guardModule();
  const empty = fakeKeychain();
  assert.doesNotThrow(() => assertKeystoreEmpty(empty));
  const keyed = fakeKeychain();
  keyed.items.set('SARVAM_API_KEY', 'sk-test');
  assert.throws(() => assertKeystoreEmpty(keyed), GuardViolation);
});
