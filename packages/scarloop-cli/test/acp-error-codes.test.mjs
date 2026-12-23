// t.harness.error_codes (design 3.10.1 (j) change 1; review minor N6): every refusal of an ACP run carries a typed
// code. On the thrown error of acp-client.mjs it is the field `acpCode` (plus `offered` for MODEL_NOT_OFFERED); the
// numeric JSON-RPC `code` an agent's error answer carries stays as it is. In the harness's answer body the field is
// `code`, beside the English `error` text, which stays. Nine agent-side codes come from the scripted fake agent, seven
// harness-side codes from harness fixtures. No real agent, no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAcpSession, runAcpSession } from '../src/acp-client.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { FAKE, NO_GATE, cleanEnv, fakeAgent, rawPost, setupHarness } from './acp-codes-helpers.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const script = (steps) => JSON.stringify(steps);
const MODELS = ['gem-a-low', 'gem-a-high', 'gem-b-medium'];

/**
 * The agent-side fixtures. flags: the fake agent's argv; open: more openAcpSession options; model: the asked id;
 * harness: false when the fixture cannot be reached through POST /v1/acp-runs (it is shown on the client only).
 * startedExpected: the number of `started` events the harness run sends (default 0). Only a code raised by session/prompt
 * itself comes after `started` (design 3.10.1 (j) change 3); exited here exits on session/new, line_too_long on initialize.
 */
const AGENT_FIXTURES = Object.freeze([
  { id: 'not_offered', code: 'MODEL_NOT_OFFERED', flags: ['--models', MODELS.join(',')], model: 'gem-z-high', text: /offers no "gem-z-high" model/ },
  { id: 'set_model_error', code: 'MODEL_NOT_CONFIRMED', flags: ['--models', MODELS.join(','), '--error-on', 'session/set_model', '--error-message', 'that model is not on your plan'], model: 'gem-a-high', text: /^session\/set_model: that model is not on your plan/ },
  { id: 'confirm_wait', code: 'MODEL_NOT_CONFIRMED', flags: ['--models', MODELS.join(','), '--model-confirm', 'never'], model: 'gem-a-high', open: { modelConfirmMs: 200 }, text: /did not confirm it switched to gem-a-high/ },
  { id: 'initialize_error', code: 'SESSION_REFUSED', flags: ['--error-on', 'initialize', '--error-message', 'please sign in first'], text: /^initialize: please sign in first/ },
  { id: 'session_new_error', code: 'SESSION_REFUSED', flags: ['--error-on', 'session/new', '--error-message', 'no session today'], text: /^session\/new: no session today/ },
  { id: 'set_mode_error', code: 'SESSION_REFUSED', flags: ['--modes', 'auto,default', '--error-on', 'session/set_mode'], askMode: 'default', text: /^session\/set_mode: refused by the fake agent/ },
  { id: 'no_session', code: 'SESSION_REFUSED', flags: ['--no-session-id'], text: /opened no session/ },
  { id: 'version', code: 'SESSION_REFUSED', flags: ['--protocol-version', '2'], text: /speaks ACP version 2/ },
  { id: 'no_ask_mode', code: 'SESSION_REFUSED', flags: ['--modes', 'auto,bypassPermissions'], askMode: 'default', text: /offers no "default" mode/ },
  { id: 'prompt_error', code: 'PROMPT_ERROR', flags: ['--error-on', 'session/prompt', '--error-code', '-32042', '--error-message', 'usage limit reached'], rpcCode: -32042, startedExpected: 1, text: /^session\/prompt: usage limit reached/ },
  { id: 'exited', code: 'AGENT_EXITED', flags: ['--exit-on', 'session/new', '--exit-code', '3', '--exit-stderr', 'fake: you are signed out'], text: /exited \(3\).*signed out/ },
  { id: 'line_too_long', code: 'LINE_TOO_LONG', flags: ['--long-line'], text: /over 4 MB/ },
  { id: 'timeout', code: 'TIMEOUT', flags: ['--silent'], open: { timeoutMs: 400 }, harness: false, text: /did not finish within/ },
]);

const direct = (fx, more = {}) => runAcpSession({ command: process.execPath, args: [FAKE, ...fx.flags], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE,
  prompt: script([{ do: 'say', text: 'the README typo is fixed' }]), model: fx.model ?? null, askMode: fx.askMode ?? null, ...(fx.open ?? {}), ...more });

for (const fx of AGENT_FIXTURES) {
  test(`t.harness.error_codes: client ${fx.id} throws acpCode ${fx.code}`, async () => {
    const err = await direct(fx).then(() => null, (e) => e);
    assert.ok(err instanceof Error, 'the session was refused');
    assert.equal(err.acpCode, fx.code, `${fx.id}: ${err.message}`);
    assert.match(err.message, fx.text, 'the English text is still there');
    if (fx.code === 'MODEL_NOT_OFFERED') assert.deepEqual(err.offered, MODELS, 'offered = the agent\'s own ids, in order');
    else assert.equal(err.offered, undefined, 'offered is only on MODEL_NOT_OFFERED');
  });
}

test('t.harness.error_codes: N6, the numeric JSON-RPC code of an agent\'s error answer stays in `code`; the typed code is `acpCode`', async () => {
  const fx = AGENT_FIXTURES.find((f) => f.id === 'prompt_error');
  const err = await direct(fx).then(() => null, (e) => e);
  assert.equal(err.code, -32042, 'the agent\'s own JSON-RPC code is left exactly as it was');
  assert.equal(err.acpCode, 'PROMPT_ERROR');
  const setModel = await direct(AGENT_FIXTURES.find((f) => f.id === 'set_model_error')).then(() => null, (e) => e);
  assert.equal(setModel.code, -32000, 'the default error code of the fake agent');
  assert.equal(setModel.acpCode, 'MODEL_NOT_CONFIRMED');
});

test('t.harness.error_codes: client AGENT_EXITED when the agent could not start, with exitCode null', async () => {
  const err = await openAcpSession({ command: join(tmpdir(), 'scarloop-no-such-agent-r1bh'), args: [], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE, timeoutMs: 5_000 }).then(() => null, (e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.acpCode, 'AGENT_EXITED', err.message);
  assert.match(err.message, /could not start/);
  assert.ok('exitCode' in err, 'exitCode is carried');
  assert.equal(err.exitCode, null);
});

test('t.harness.error_codes: client CANCELLED when the run is cancelled and the agent does not stop by itself', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const err = await runAcpSession({ command: process.execPath, args: [FAKE, '--ignore-cancel'], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE,
    prompt: script([{ do: 'pause', ms: 10_000 }]), signal: controller.signal, timeoutMs: 20_000 }).then(() => null, (e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.acpCode, 'CANCELLED', err.message);
  assert.match(err.message, /cancelled/);
});

test('t.harness.error_codes: client a thrown error with no code has no acpCode (the harness names it UNKNOWN)', async () => {
  const err = await openAcpSession({ command: 'x', args: [], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE, timeoutMs: 5_000,
    spawn: () => { throw new Error('a plain fault with no code'); } }).then(() => null, (e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.acpCode, undefined);
});

test('t.harness.error_codes: the harness puts each agent-side code in the 502 body {agent, model, error, code, offered?}', async (t) => {
  const reachable = AGENT_FIXTURES.filter((f) => f.harness !== false);
  const agents = Object.fromEntries(reachable.map((f) => ['fx_' + f.id, fakeAgent(f.flags, f.askMode ? { askMode: f.askMode } : {})]));
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  for (const fx of reachable) {
    const r = await c.run({ agent: 'fx_' + fx.id, mode: 'auto', ...(fx.model ? { model: fx.model } : {}), prompt: script([{ do: 'say', text: 'renamed the helper' }]) });
    assert.equal(r.status, 502, `${fx.id}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, fx.code, `${fx.id}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.agent, 'fx_' + fx.id);
    assert.equal(r.body.model, fx.model ?? null);
    assert.equal(typeof r.body.error, 'string');
    assert.match(r.body.error, fx.text, fx.id + ': the English text stays');
    if (fx.code === 'MODEL_NOT_OFFERED') assert.deepEqual(r.body.offered, MODELS);
    else assert.equal(r.body.offered, undefined, fx.id + ': offered only on MODEL_NOT_OFFERED');
    // Design 3.10.1 (j) change 3: `started` is sent as session/prompt is sent, never on a refusal before it. A code raised
    // by the prompt call itself (PROMPT_ERROR) comes after exactly one started event: the plan was used.
    assert.equal(r.events.filter((e) => e.type === 'started').length, fx.startedExpected ?? 0, `${fx.id}: started events`);
  }
});

test('t.harness.error_codes: a thrown error with no code reaches the 502 body as code UNKNOWN', async (t) => {
  const c = await setupHarness({ deps: { acpSpawn: () => { throw new Error('a plain fault with no code'); } } });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([]) });
  assert.equal(r.status, 502, JSON.stringify(r.body));
  assert.equal(r.body.code, 'UNKNOWN');
  assert.match(r.body.error, /a plain fault with no code/);
});

test('t.harness.error_codes: harness BAD_REQUEST (400) and NOT_INSTALLED (412)', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  for (const body of [{ agent: 'sh', prompt: 'x' }, { agent: 'fake', prompt: 'x', mode: 'yolo' }, { agent: 'fake', prompt: '' }, { agent: 'fake', prompt: 'x', model: 'has space' }]) {
    const r = await c.run(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.code, 'BAD_REQUEST', JSON.stringify(r.body));
    assert.equal(typeof r.body.error, 'string');
  }
  const missing = await c.run({ agent: 'missing', prompt: 'x' });
  assert.equal(missing.status, 412);
  assert.equal(missing.body.code, 'NOT_INSTALLED');
  assert.match(missing.body.error, /not installed/);
});

test('t.harness.error_codes: harness AGENTS_BUSY (409) with three live runs', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  const held = [1, 2, 3].map(() => c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'pause', ms: 2500 }]) }));
  await new Promise((r) => setTimeout(r, 600));
  const fourth = await c.run({ agent: 'fake', mode: 'auto', prompt: script([]) });
  assert.equal(fourth.status, 409, JSON.stringify(fourth.body));
  assert.equal(fourth.body.code, 'AGENTS_BUSY');
  assert.match(fourth.body.error, /already working/);
  for (const r of await Promise.all(held)) assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('t.harness.error_codes: harness SIGNIN_STALE (409) once the last good heartbeat is over 90 s old (S2c r2: the route sends one on-demand heartbeat first, so the cloud keeps failing (503) here; the error is the not-fresh words)', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  c.cloud.beat = 503; // the route's one on-demand heartbeat cannot make the sign-in fresh
  c.tick(91_000);
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([]) });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'SIGNIN_STALE');
  assert.match(r.body.error, /not fresh/);
  assert.equal(r.body.error, STALE_WORDS);
});

test('t.harness.error_codes: harness PLANNER_OPEN (409) while a planner session is open', async (t) => {
  let planners = 0;
  const c = await setupHarness({ deps: { plannerLive: () => planners } });
  t.after(() => c.h.stop());
  planners = 1;
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([]) });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'PLANNER_OPEN');
  assert.equal(r.body.planner, true, 'the old field stays');
  planners = 0;
  assert.equal((await c.run({ agent: 'fake', mode: 'auto', prompt: script([]) })).status, 200, 'allowed again once the planner closed');
});

test('t.harness.error_codes: harness BODY_TOO_LARGE (413) for a run body over the limit', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  const r = await rawPost(c.h.socketPath, '/v1/acp-runs', JSON.stringify({ agent: 'fake', cwd: c.proj, prompt: 'x'.repeat(70 * 1024), stream: true }));
  assert.equal(r.status, 413, JSON.stringify(r.body));
  assert.equal(r.body.code, 'BODY_TOO_LARGE');
  assert.match(r.body.error, /body over/);
});

test('t.harness.error_codes: harness AUDIT_UNAVAILABLE (503) when the audit writer fails', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  c.breakAudit();
  // A failed audit write during a run is answered to the agent as a JSON-RPC error and that run still ends (status not
  // asserted); it latches auditFailed, so the NEXT run is refused at its first line with 503.
  await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'execute', title: 'npm test' }, { do: 'write', path: 'README.md', content: '# demo\nThe first line.\n' }]) });
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'say', text: 'the meeting note is written' }]) });
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.equal(r.body.code, 'AUDIT_UNAVAILABLE');
  assert.equal(typeof r.body.error, 'string');
  assert.match(r.body.error, /audit/, 'the English text stays');
});

test('t.harness.error_codes: an answer with an unknown status and code is read by the harness client untouched', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'q418-'));
  const sock = join(dir, 's.sock');
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/v1/stream-teapot') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(JSON.stringify({ type: 'result', status: 418, body: { error: 'I am a teapot', code: 'BREWING_TEA' } }) + '\n');
        return;
      }
      res.writeHead(418, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'I am a teapot', code: 'BREWING_TEA' }));
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => new Promise((r) => server.close(r)));
  assert.deepEqual(await harnessStream(sock, '/v1/acp-runs', { agent: 'fake' }, () => {}, 5_000), { status: 418, body: { error: 'I am a teapot', code: 'BREWING_TEA' } });
  assert.deepEqual(await harnessStream(sock, '/v1/stream-teapot', { agent: 'fake' }, () => {}, 5_000), { status: 418, body: { error: 'I am a teapot', code: 'BREWING_TEA' } });
  assert.deepEqual(await harnessRequest(sock, 'POST', '/v1/acp-models', { agent: 'fake' }), { status: 418, body: { error: 'I am a teapot', code: 'BREWING_TEA' } });
});
