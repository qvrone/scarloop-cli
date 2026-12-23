// group 9 (with-model). A real AcpProvider talks to a fake claude-agent-acp on PATH; the spawn log is the evidence. No
// Scarloop model, no real Claude: spies() counts every model endpoint and must stay 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACP, MODEL_KEYS, doorGoal, makeAdapter, spies } from './acp-model-helpers.mjs';
import { M1_GOAL } from './front-helpers.mjs';
import { dec, need, sym } from './symbolic-helpers.mjs';

const GOAL = doorGoal(M1_GOAL); const LM = JSON.stringify({ verdict: 'cannot', reason: 'no tool covers mail' }); const EMPTY = [{ do: 'pause', ms: 10 }];
const WORLD = 'base empty; need mail_read: outside read account; need mail_send: outside write account';
const wm = (a, o = {}, args = []) => sym(['with-model', 'connect my mail and reply', '--world', WORLD, ...args, '--yes'], { ...o, deps: { env: { ...process.env, PATH: a.dir + ':' + process.env.PATH }, ...(o.deps ?? {}) } });
const total = (a) => a.prompts().length;

test('guard-violation-shows-refused', async () => {
  const a = makeAdapter(); const fake = { name: 'sarvam', chat: async () => ({ content: GOAL }) }; const r = await wm(a, { deps: { makeProvider: () => fake } });
  assert.match(r.out, /REFUSED/); assert.doesNotMatch(r.out, /INVALID writer/); assert.equal(r.code, 7); assert.equal(total(a), 0, 'no further prompt after the guard latched');
});
test('cap-shows-refused-not-invalid', async () => {
  const a = makeAdapter({ replies: [EMPTY] }); const r = await wm(a, { seams: { acpLimits: { prompts: 1, sessions: 6 } } }); assert.match(r.out, /REFUSED/); assert.doesNotMatch(r.out, /INVALID/); assert.equal(r.code, 7);
});
test('arm-prompt-caps', async () => {
  const a = makeAdapter({ replies: [EMPTY] }); const r = await wm(a); assert.equal(total(a), 12, 'each arm counted at 6; Arm S cannot starve Arm L: ' + r.out.slice(0, 400)); assert.match(r.out, /at most 12/);
});
test('empty-reply-repair-counts', async () => {
  const a = makeAdapter({ replies: [EMPTY, GOAL, LM] }); const r = await wm(a); assert.equal(total(a), 3, 'one empty reply costs one more prompt'); assert.doesNotMatch(r.out, /Arm S[^\n]*INVALID/);
  const b = makeAdapter({ replies: [EMPTY] }); const s = await wm(b); assert.equal(total(b), 12); assert.match(s.out, /INVALID/); assert.match(s.out, /writer/);
});
test('sessions-cap-never-first', async () => { const a = makeAdapter({ replies: [EMPTY] }); const r = await wm(a); assert.doesNotMatch(r.out, /REFUSED/, 'the 6-prompt arm cap is the limit, never the session cap'); assert.equal(total(a), 12); });
test('secret-scan-before-call', async () => {
  const a = makeAdapter(); const r = await sym(['with-model', 'my key is sk-live-abcdefghijklmnopqrstuvwxyz123456', '--world', WORLD, '--yes'], { deps: { env: { ...process.env, PATH: a.dir + ':' + process.env.PATH } } });
  assert.match(r.all, /secret|rule/i); assert.match(r.all, /refus/i); assert.equal(total(a), 0);
  const b = makeAdapter(); const w = await sym(['with-model', 'hello', '--world', 'mcp sk-live-abcdefghijklmnopqrstuvwxyz123456 read; need aaa: outside read account', '--yes'], { deps: { env: { ...process.env, PATH: b.dir + ':' + process.env.PATH } } }); assert.equal(total(b), 0, 'the typed world body is scanned too'); assert.match(w.all, /refus/i);
});
test('timeout-is-invalid', async () => { const a = makeAdapter({ replies: [[{ do: 'pause', ms: 3000 }]] }); const r = await wm(a, { seams: { doorMs: 300 } }); assert.match(r.out, /INVALID/); assert.match(r.out, /timeout/); assert.doesNotMatch(r.out, /REFUSED/); });
test('timeout-before-cap-is-invalid', async () => {
  const a = makeAdapter({ replies: [[{ do: 'pause', ms: 120 }]] }); const r = await wm(a, { seams: { doorMs: 400 } }); assert.ok(total(a) < 6 + 6 && total(a) >= 1, 'the one timer fired before the 6-prompt cap: ' + total(a)); assert.match(r.out, /INVALID/); assert.match(r.out, /timeout/); assert.doesNotMatch(r.out, /REFUSED/);
});
test('no-keychain-read', async () => {
  const a = makeAdapter({ replies: [GOAL, LM] }); const r = await wm(a, { deps: { makeKeystore: () => { throw new Error('keystore touched'); } } }); assert.doesNotMatch(r.all, /keystore touched/); assert.ok(total(a) >= 1);
});
test('no-env-model-key-used', async () => {
  const s = await spies(); try { const a = makeAdapter({ replies: [GOAL, LM] }); const r = await wm(a, { deps: { env: { ...process.env, ...MODEL_KEYS, PATH: a.dir + ':' + process.env.PATH } } }); assert.ok(total(a) >= 1, r.all.slice(0, 300)); assert.equal(s.count(), 0, 'Scarloop\'s own model was reached: ' + s.urls); } finally { s.stop(); }
});
test('refuses-without-yes', async () => {
  const a = makeAdapter(); const r = await sym(['with-model', 'connect my mail', '--world', WORLD], { deps: { env: { ...process.env, PATH: a.dir + ':' + process.env.PATH } } });
  assert.match(r.all, /This sends your request and your tools to YOUR Claude \(acp:claude\)/); assert.equal(total(a), 0); assert.notEqual(r.code, 0);
});
test('invalid-excluded-from-agree', async () => {
  const a = makeAdapter({ replies: [EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, EMPTY, LM] }); const r = await wm(a); assert.match(r.out, /INVALID/); assert.doesNotMatch(r.out, /\b(agree|differ)\b/i, 'an invalid arm is excluded from agree and differ');
});
test('banner-says-your-claude', async () => {
  const a = makeAdapter({ replies: [GOAL, LM] }); const r = await wm(a); assert.match(r.out, /typically 2 prompts to your Claude, at most 12/); assert.match(r.out, /ONE request, not a score/); assert.ok(r.out.includes(ACP));
  assert.ok(r.out.indexOf('at most 12') < r.out.indexOf('verdict'), 'the banner comes before any answer');
});
test('with-model-too-long-skipped-before-call', async () => {
  need(); const a = makeAdapter(); const r = await sym(['with-model', 'x'.repeat(2100), '--world', WORLD, '--yes'], { deps: { env: { ...process.env, PATH: a.dir + ':' + process.env.PATH } } });
  assert.match(r.all, /SKIPPED too_long: the real door skips this request \(\d+ estimated tokens, limit 500\); 0 prompts sent/); assert.equal(r.code, 2); assert.equal(total(a), 0); assert.doesNotMatch(r.out, /at most 12/, 'the banner is never printed'); void dec;
});
