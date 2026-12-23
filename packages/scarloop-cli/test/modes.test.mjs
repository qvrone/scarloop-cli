// Shift+Tab modes through the real harness, gateway, ZEN tables and signed audit chain:
// read only offers no write tool; ask puts each change to the person (yes runs it, no records a signed refusal).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

async function harness(script) {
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
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000 }));
  return { h, proj, offered };
}

test('MO-1: read only offers no tool that can change anything', async (t) => {
  const c = await harness([{ text: 'looked' }]);
  t.after(() => c.h.stop());
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'look', cwd: c.proj, mode: 'read' }, () => {});
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'read');
  const tools = c.offered[0];
  for (const w of ['file.write', 'file.edit', 'shell.run']) assert.ok(!tools.includes(w), w + ' offered in read only');
  assert.ok(tools.includes('file.read'));
  const bad = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'x', cwd: c.proj, mode: 'yolo' });
  assert.equal(bad.status, 400);
});

test('MO-2: ask mode: the person sees the step with its diff; yes runs it through the gate, no records a signed refusal and nothing lands', async (t) => {
  const c = await harness([
    { calls: [['file.write', { path: 'yes.txt', content: 'allowed\n' }]] },
    { calls: [['file.write', { path: 'no.txt', content: 'refused\n' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const asks = [];
  let token = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write two files', cwd: c.proj, mode: 'ask' }, (e) => {
    if (e.type === 'run') token = e.cancelToken;
    if (e.type === 'ask') {
      asks.push(e);
      harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow: asks.length === 1 });
    }
  });
  assert.equal(r.status, 200);
  assert.deepEqual(asks.map((a) => `${a.tool}:${a.label}`), ['file.write:yes.txt', 'file.write:no.txt']);
  assert.deepEqual(asks[0].diff.rows, [{ kind: '+', n: 1, text: 'allowed' }], 'the question shows what the write would do');
  assert.equal(readFileSync(join(c.proj, 'yes.txt'), 'utf8'), 'allowed\n', 'yes: it ran');
  assert.equal(existsSync(join(c.proj, 'no.txt')), false, 'no: nothing landed');
  const states = r.body.toolCalls.map((x) => `${x.tool}:${x.state}:${x.ruleId}`);
  assert.deepEqual(states, ['file.write:VERIFIED:local_files.allow_file_write', 'file.write:DENIED:gateway.PERSON_DECLINED']);
  const audit = readFileSync(c.h.paths.audit, 'utf8');
  assert.equal(verifyAudit(audit, c.h.publicKey).ok, true, 'the refusal is in the signed chain');
});

test('MO-3: ask mode with no answer counts as no; an answer needs the run\'s own token', async (t) => {
  const c = await harness([{ calls: [['file.write', { path: 'late.txt', content: 'x\n' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  let forged = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write', cwd: c.proj, mode: 'ask' }, async (e) => {
    if (e.type === 'ask') forged = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: 'not-the-token', id: e.id, allow: true });
  });
  assert.equal(forged.status, 404, 'an answer without the run token is refused');
  assert.equal(existsSync(join(c.proj, 'late.txt')), false);
  assert.equal(r.body.toolCalls[0].state, 'DENIED');
  const plain = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'x', cwd: c.proj, mode: 'ask' });
  assert.equal(plain.status, 400, 'ask needs a live run, someone to answer');
});

test('MO-4: in ask mode a command that only looks runs by the written rule without a question; a change is still asked', async (t) => {
  const c = await harness([
    { calls: [['shell.run', { command: 'ls -la && git --version' }]] },
    { calls: [['shell.run', { command: 'touch made.txt' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const asks = [];
  let token = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'look then change', cwd: c.proj, mode: 'ask' }, (e) => {
    if (e.type === 'run') token = e.cancelToken;
    if (e.type === 'ask') { asks.push(e); harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow: true }); }
  });
  assert.equal(r.status, 200);
  assert.deepEqual(asks.map((a) => a.label), ['touch made.txt'], 'only the change was asked; the looking command acted by rule');
  assert.deepEqual(r.body.toolCalls.map((x) => x.state), ['VERIFIED', 'VERIFIED']);
  assert.equal(existsSync(join(c.proj, 'made.txt')), true);
});
