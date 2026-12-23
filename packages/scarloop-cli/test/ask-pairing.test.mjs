// An ask is paired with the signed lines of the step it asked about (askId, asked {id, via}), each step has its own
// callId, the ask shows the whole args (long strings cut, path/command never), a no says why (person, no_answer,
// cancelled, client_error), the agent route takes 64 KiB bodies, and the front door runs for entry 'acp-server'.
// Written before the code: most of these fail on today's harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { answerWhy, startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { rawPost } from './acp-codes-helpers.mjs';
import { doorSetup, M1, M1_GOAL } from './front-helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERSON_NO = 'the person said no (ask before changes)';

async function harness(script, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const offered = [];
  let i = 0;
  const provider = { name: 's', async chat(req) {
    offered.push((req.tools ?? []).map((t) => t.name ?? t.function?.name));
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000, ...extra }));
  return { h, proj, offered };
}

const audit = (c) => (existsSync(c.h.paths.audit) ? readFileSync(c.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const answer = (c, token, id, allow, extra = {}) => harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id, allow, ...extra });
const write = (path, content = 'x\n') => ({ calls: [['file.write', { path, content }]] });

/** One streamed run; onAsk(e, token) is called for each ask. Returns the result, its events, and the audit lines it added. */
async function run(c, body, onAsk) {
  const before = audit(c).length;
  const events = [];
  let token = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write', cwd: c.proj, ...body }, (e) => {
    events.push(e);
    if (e.type === 'run') token = e.cancelToken;
    if (e.type === 'ask' && onAsk) onAsk(e, token);
  }, 30_000);
  const lines = audit(c).slice(before);
  return { r, events, lines, writes: lines.filter((l) => l.tool === 'file.write'), asks: events.filter((e) => e.type === 'ask'), steps: events.filter((e) => e.type === 'step') };
}

test('H1: each step has its own callId; two refused writes sign two distinct runIds', async (t) => {
  const c = await harness([{ calls: [['file.write', { path: 'a.txt', content: 'a\n' }], ['file.write', { path: 'b.txt', content: 'b\n' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  const x = await run(c, { mode: 'ask' }, (e, token) => answer(c, token, e.id, false));
  assert.equal(x.r.status, 200);
  const steps = x.steps.filter((s) => s.tool === 'file.write');
  assert.equal(steps.length, 2, JSON.stringify(steps));
  for (const s of steps) assert.ok(typeof s.callId === 'string' && s.callId.length > 0, 'a step without a callId: ' + JSON.stringify(s));
  assert.notEqual(steps[0].callId, steps[1].callId);
  const denied = x.writes.filter((l) => l.state === 'DENIED' && l.ruleId === 'gateway.PERSON_DECLINED');
  assert.equal(denied.length, 2);
  for (const l of denied) assert.ok(typeof l.runId === 'string' && l.runId.length > 0);
  assert.notEqual(denied[0].runId, denied[1].runId);
});

test('H2: the asked step\'s signed lines carry asked {id, via}; tampering breaks the chain; an unasked step carries none', async (t) => {
  const c = await harness([write('yes.txt', 'allowed\n'), { text: 'done' }, write('auto.txt', 'auto\n'), { text: 'done' }]);
  t.after(() => c.h.stop());
  const x = await run(c, { mode: 'ask', entry: 'acp-server' }, (e, token) => answer(c, token, e.id, true));
  assert.equal(x.r.status, 200);
  assert.equal(x.asks.length, 1);
  const ask = x.asks[0];
  assert.equal(ask.askId, ask.id);
  assert.match(String(ask.askId), UUID);
  const pending = x.writes.find((l) => l.state === 'PENDING');
  const verified = x.writes.find((l) => l.state === 'VERIFIED');
  assert.ok(pending && verified, JSON.stringify(x.writes));
  assert.deepEqual(pending.asked, { id: ask.askId, via: 'acp-server' });
  assert.deepEqual(verified.asked, { id: ask.askId, via: 'acp-server' });
  const text = readFileSync(c.h.paths.audit, 'utf8');
  assert.equal(verifyAudit(text, c.h.publicKey).ok, true);
  const vstep = x.steps.find((s) => s.tool === 'file.write' && s.state === 'VERIFIED');
  assert.equal(vstep?.askId, ask.askId);
  // Tamper: one hex character of asked.id on the PENDING line.
  const raw = text.split('\n');
  const at = raw.findIndex((l) => { if (!l) return false; const o = JSON.parse(l); return o.tool === 'file.write' && o.state === 'PENDING' && o.asked?.id === ask.askId; });
  assert.ok(at >= 0);
  const id = ask.askId;
  const forged = id.slice(0, -1) + (id.at(-1) === '0' ? '1' : '0');
  raw[at] = raw[at].replace(id, forged);
  assert.match(String(verifyAudit(raw.join('\n'), c.h.publicKey).error), /bad signature/);
  // A step that was not asked carries no `asked`.
  const y = await run(c, { mode: 'auto' });
  assert.equal(y.r.status, 200);
  assert.ok(y.writes.length > 0);
  for (const l of y.writes) assert.equal(l.asked, undefined, JSON.stringify(l));
  assert.equal(existsSync(join(c.proj, 'auto.txt')), true);
});

test('H2-via: no entry, or an entry the body may not pick, asks as interactive', async (t) => {
  const c = await harness([write('v1.txt'), { text: 'done' }, write('v2.txt'), { text: 'done' }]);
  t.after(() => c.h.stop());
  for (const body of [{ mode: 'ask' }, { mode: 'ask', entry: 'sdk' }]) {
    const x = await run(c, body, (e, token) => answer(c, token, e.id, true));
    assert.equal(x.r.status, 200);
    assert.equal(x.asks.length, 1);
    const pending = x.writes.find((l) => l.state === 'PENDING');
    assert.deepEqual(pending?.asked, { id: x.asks[0].askId, via: 'interactive' }, JSON.stringify(body));
  }
});

test('H3: the ask shows the rule and the whole args; long content is cut, the path never', async (t) => {
  const path = 'd'.repeat(99) + '/' + 'e'.repeat(99) + '/' + 'f'.repeat(96) + '.txt';
  assert.equal(path.length, 300);
  const c = await harness([write(path, 'x'.repeat(20000)), { text: 'done' }]);
  t.after(() => c.h.stop());
  const x = await run(c, { mode: 'ask' }, (e, token) => answer(c, token, e.id, false));
  assert.equal(x.r.status, 200);
  assert.equal(x.asks.length, 1);
  const ask = x.asks[0];
  assert.equal(ask.rule, 'ask_or_act.ask_rest@1');
  assert.equal(ask.args?.path, path, 'the path is never cut');
  assert.ok(typeof ask.label === 'string' && ask.label.length <= 120);
  assert.equal(typeof ask.args.content, 'string');
  assert.ok(ask.args.content.length < 20000, 'long content is cut');
  assert.ok(ask.args.content.includes('cut'), 'the cut is marked');
  // The step event carries the whole path too (its label stays cut).
  assert.equal(x.steps.find((s) => s.tool === 'file.write')?.path, path, 'the step shows the whole path');
});

test('H3: a shell line that only looks is not asked; its step is still shown', async (t) => {
  const c = await harness([{ calls: [['shell.run', { command: 'ls' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  const x = await run(c, { mode: 'ask' }, (e, token) => answer(c, token, e.id, true));
  assert.equal(x.r.status, 200);
  assert.equal(x.asks.length, 0);
  assert.ok(x.steps.some((s) => s.tool === 'shell.run'), JSON.stringify(x.steps));
});

test('H4: the agent route takes a 13 KB body; over 64 KiB is 413 BODY_TOO_LARGE', async (t) => {
  const c = await harness([{ text: 'done' }]);
  t.after(() => c.h.stop());
  const prompt = 'a'.repeat(6500);
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt, task: prompt, cwd: c.proj, mode: 'auto', stream: true }, () => {}, 30_000);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.answer, 'done');
  const big = await rawPost(c.h.socketPath, '/v1/agent-runs', JSON.stringify({ prompt: 'x'.repeat(70 * 1024), cwd: c.proj }));
  assert.equal(big.status, 413);
  assert.equal(big.body.code, 'BODY_TOO_LARGE');
});

test('H5-timeout: no answer before the ask timeout signs no_answer and nothing lands', async (t) => {
  const c = await harness([write('late.txt'), { text: 'done' }], { askTimeoutMs: 400 });
  t.after(() => c.h.stop());
  const x = await run(c, { mode: 'ask' });
  assert.equal(x.asks.length, 1);
  const denied = x.writes.find((l) => l.state === 'DENIED');
  assert.match(String(denied?.reason), /no_answer/);
  assert.equal(existsSync(join(c.proj, 'late.txt')), false);
});

test('H5-cancel: a run cancelled while the ask is open signs cancelled and nothing lands', async (t) => {
  const c = await harness([write('gone.txt'), { text: 'done' }]);
  t.after(() => c.h.stop());
  const x = await run(c, { mode: 'ask' }, (e, token) => harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token }));
  assert.equal(x.asks.length, 1);
  const denied = x.writes.find((l) => l.state === 'DENIED');
  assert.match(String(denied?.reason), /cancelled/);
  assert.equal(existsSync(join(c.proj, 'gone.txt')), false);
});

test('H5-why: client_error is kept; any other why, or none, is the person\'s no', async (t) => {
  const c = await harness([write('w1.txt'), { text: 'done' }, write('w2.txt'), { text: 'done' }, write('w3.txt'), { text: 'done' }]);
  t.after(() => c.h.stop());
  const reasons = [];
  for (const extra of [{ why: 'client_error' }, { why: 'not_delivered' }, {}]) {
    const x = await run(c, { mode: 'ask' }, (e, token) => answer(c, token, e.id, false, extra));
    assert.equal(x.asks.length, 1);
    reasons.push(String(x.writes.find((l) => l.state === 'DENIED')?.reason));
  }
  assert.match(reasons[0], /client_error/);
  assert.equal(reasons[1], PERSON_NO);
  assert.equal(reasons[2], PERSON_NO);
  for (const f of ['w1.txt', 'w2.txt', 'w3.txt']) assert.equal(existsSync(join(c.proj, f)), false);
});

test('H5-why-whitelist: the answer route keeps only client_error from the body; everything else is the person\'s no', () => {
  for (const why of ['not_delivered', 'cancelled', 'no_answer', 'CLIENT_ERROR', '', 1, null, undefined, { why: 'client_error' }]) {
    assert.equal(answerWhy({ allow: false, why }), 'person', JSON.stringify(why) ?? 'undefined');
  }
  assert.equal(answerWhy({ allow: false }), 'person');
  assert.equal(answerWhy({ allow: false, why: 'client_error' }), 'client_error');
  assert.equal(answerWhy({ allow: true, why: 'client_error' }), null, 'a yes has no why');
  assert.equal(answerWhy(null), 'person');
  // The route itself uses it (a census, so the whitelist cannot be bypassed by an inline copy).
  const src = readFileSync(new URL('../src/harness.mjs', import.meta.url), 'utf8');
  assert.match(src, /q\.answer\([^;]*answerWhy\(body\)\)/);
});

test('H5-door: the front door runs for entry acp-server', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL] });
  t.after(() => c.stop());
  const r = await c.stream(M1, { task: M1, entry: 'acp-server' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.ok(r.body.front, 'the door did not run for acp-server');
  assert.equal(r.body.front.verdict, 'cannot', JSON.stringify(r.body.front));
});
