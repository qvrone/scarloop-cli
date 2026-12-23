// `scarloop run "<prompt>"` and `scarloop mcp` on the real ToolGateway. The model is scripted; the gate, the ZEN tables,
// the read-back and the signed audit are the real ones in the running harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness, MCP_SCOPES } from '../src/harness.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { handleMessage } from '../src/mcp-stdio.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BIN = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));
const runtime = await import('../dist/runtime.mjs');
const WITHOUT_LOCAL_FILES = runtime.LOCAL_TABLES.filter((t) => t.name !== runtime.LOCAL_FILES_TABLE);

async function signedIn() {
  const home = tempHome();
  const kc = fakeKeychain();
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }],
    [/\/heartbeat$/, () => ({ status: cloud.beat })],
  ]);
  let clock = 1_000_000;
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => clock };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  return { home, cloud, deps: (extra = {}) => makeDeps({ ...opts, ...extra }), tick: (ms) => { clock += ms; } };
}

// A provider that answers from a script, one entry per model call: {calls:[[tool, args]...]}, {text}, or {throw}.
function scripted(script) {
  const seen = [];
  let i = 0;
  return {
    seen,
    provider: {
      name: 'scripted',
      async chat(request) {
        seen.push(request.tools?.map((t) => t.name ?? t.function?.name) ?? []);
        const step = script[Math.min(i++, script.length - 1)];
        if (step.throw) throw new Error(step.throw);
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return {
          content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted',
        };
      },
    },
  };
}

const agentRun = (h, prompt) => harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt }, 60_000);
const auditText = (h) => (existsSync(h.paths.audit) ? readFileSync(h.paths.audit, 'utf8') : '');
const auditLines = (h) => auditText(h).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const notes = (h) => (existsSync(h.paths.notesDir) ? readdirSync(h.paths.notesDir).filter((f) => f.endsWith('.txt')).sort() : []);

const THREE_TOOLS = [
  { calls: [['note.write', { name: 'plan', text: 'ship IX-2' }]] },
  { calls: [['note.list', {}]] },
  { calls: [['note.read', { name: 'plan' }]] },
  { text: 'Wrote, listed and read back the plan note.' },
];

test('A1: scarloop run completes a 3-tool task; the write is VERIFIED with its read-back and the chain verifies', async (t) => {
  const s = await signedIn();
  // A fresh script for each run.
  const h = await startHarness(s.deps({ makeProvider: () => scripted(THREE_TOOLS).provider }));
  t.after(() => h.stop());
  const r = await main(['run', 'write a plan note, list the notes, read it back', '--json'], s.deps());
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, 'VERIFIED');
  assert.equal(out.writable, true);
  // The agent's run outcome reads the write back from its signed row in the local chain.
  assert.equal(out.answer, 'Wrote, listed and read back the plan note.\n\nRun record: 1 change confirmed.');
  assert.deepEqual(out.runOutcome, { state: 'verified', effects: 1, verified: 1, unverified: 0, notDone: 0 });
  // A read that no table names is allowed by the rest rule; its "version" is the count of rules the gate checked
  // (audit-sink.mjs ruleFor), which grows whenever a rule is added, so it is read from the run, not pinned.
  const rest = out.toolCalls[1].ruleVersion;
  assert.ok(Number.isInteger(rest) && rest > 0, `allow_rest checked ${rest} rules`);
  assert.deepEqual(out.toolCalls.map((c) => `${c.tool}:${c.state}:${c.ruleId}@${c.ruleVersion}`), [
    'note.write:VERIFIED:local_files.allow_note_write@1', `note.list:READ:tables.allow_rest@${rest}`, `note.read:READ:tables.allow_rest@${rest}`,
  ]);
  assert.match(out.toolCalls[0].readbackDigest, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(h.paths.notesDir, 'plan.txt'), 'utf8'), 'ship IX-2');
  const v = verifyAudit(auditText(h), h.publicKey);
  assert.deepEqual(v, { ok: true, count: 4, error: null, open: null, writes: 1, verified: 1 });
  // The human form names each call's rule and read-back.
  const human = await main(['run', 'again'], s.deps());
  assert.match(human.stdout, /: VERIFIED\n {2}note\.write VERIFIED by local_files\.allow_note_write@1 read-back [0-9a-f]{64}\n/);
});

test('G1 (sabotage target): a write with no allowing rule is refused through scarloop run, with a DENIED audit row', async (t) => {
  const s = await signedIn();
  const m = scripted([{ calls: [['note.write', { name: 'unruled', text: 'x' }]] }, { text: 'done' }]);
  const h = await startHarness(s.deps({ makeProvider: () => m.provider, policyTables: WITHOUT_LOCAL_FILES }));
  t.after(() => h.stop());
  const r = await main(['run', 'write a note', '--json'], s.deps());
  assert.equal(r.code, 7);
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, 'REFUSED');
  assert.deepEqual(out.toolCalls.map((c) => `${c.tool}:${c.state}:${c.ruleId}`), ['note.write:DENIED:gateway.POLICY_TABLE_MISSING']);
  assert.deepEqual(notes(h), []);
  assert.deepEqual(auditLines(h).map((l) => `${l.state}:${l.decision}:${l.ruleId}`), ['DENIED:deny:gateway.POLICY_TABLE_MISSING']);
});

test('A2: the model connection dies mid-run: the run is INCOMPLETE and no write is reported done without its read-back', async (t) => {
  const s = await signedIn();
  // The read-back sees other bytes than were written for the second write.
  const lying = { ...fsp, writeFile: (p, data, o) => fsp.writeFile(p, String(data).endsWith('!') ? 'tampered' : data, o) };
  const m = scripted([
    { calls: [['note.write', { name: 'one', text: 'first' }]] },
    { calls: [['note.write', { name: 'two', text: 'second!' }]] },
    { throw: 'fetch failed: ECONNRESET' },
  ]);
  const h = await startHarness(s.deps({ makeProvider: () => m.provider, fsp: lying }));
  t.after(() => h.stop());
  const r = await main(['run', 'write two notes', '--json'], s.deps());
  assert.equal(r.code, 7);
  const out = JSON.parse(r.stdout);
  assert.notEqual(out.state, 'VERIFIED');
  assert.deepEqual(out.toolCalls.map((c) => `${c.tool}:${c.state}`), ['note.write:VERIFIED', 'note.write:UNCERTAIN']);
  for (const c of out.toolCalls) assert.equal(c.state === 'VERIFIED', /^[0-9a-f]{64}$/.test(String(c.readbackDigest)), JSON.stringify(c));
  const v = verifyAudit(auditText(h), h.publicKey);
  assert.equal(v.ok, true, v.error);
  assert.deepEqual([v.writes, v.verified], [2, 1]);
});

test('A2b: the connection dies right after a clean write: the run is INCOMPLETE, not VERIFIED, and exits 7', async (t) => {
  const s = await signedIn();
  const m = scripted([{ calls: [['note.write', { name: 'one', text: 'first' }]] }, { throw: 'fetch failed: ECONNRESET' }]);
  const h = await startHarness(s.deps({ makeProvider: () => m.provider }));
  t.after(() => h.stop());
  const r = await main(['run', 'write a note', '--json'], s.deps());
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, 'INCOMPLETE');
  assert.equal(r.code, 7);
  assert.deepEqual(out.toolCalls.map((c) => c.state), ['VERIFIED']);
});

test('A3: with a stale sign-in (offline) the run is read-only: no write tool is offered to the model (S2c r2: no run-start latch; the write IS offered and is refused at landing with one signed DENIED gateway.SESSION_NOT_FRESH line, and nothing changes)', async (t) => {
  const s = await signedIn();
  const m = scripted([{ calls: [['note.list', {}]] }, { calls: [['note.write', { name: 'stale', text: 'x' }]] }, { text: 'listed' }]);
  const h = await startHarness(s.deps({ makeProvider: () => m.provider }));
  t.after(() => h.stop());
  // The cloud keeps failing, so the one on-demand heartbeat at landing (freshNow) cannot make the sign-in fresh.
  s.cloud.beat = 503;
  s.tick(91_000);
  await h.beatNow();
  const r = await main(['run', 'list notes', '--json'], s.deps());
  const out = JSON.parse(r.stdout);
  // `writable` is only reported (the sign-in at the start); it no longer narrows what the model is offered.
  assert.equal(out.writable, false);
  assert.ok(m.seen.length > 0);
  for (const offered of m.seen) assert.equal(offered.includes('note.write'), true, JSON.stringify(offered));
  assert.deepEqual(out.toolCalls.map((c) => `${c.tool}:${c.state}`), ['note.list:READ', 'note.write:DENIED']);
  const refused = out.toolCalls[1];
  assert.equal(refused.ruleId, 'gateway.SESSION_NOT_FRESH');
  assert.equal(refused.reason, STALE_WORDS);
  // Nothing was written: no note, and the chain holds the one DENIED line for the write.
  assert.deepEqual(notes(h), []);
  assert.deepEqual(auditLines(h).filter((l) => l.tool === 'note.write').map((l) => `${l.state}:${l.decision}:${l.ruleId}`), ['DENIED:deny:gateway.SESSION_NOT_FRESH']);
  assert.equal(verifyAudit(auditText(h), h.publicKey).ok, true);
  // Only a refusal happened as an effect: the run is REFUSED (exit 7), never VERIFIED.
  assert.equal(out.state, 'REFUSED');
  assert.equal(r.code, 7);
});

test('A4: no Sarvam key in the keychain → the run is refused before any model call (412, exit 7)', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const r = await agentRun(h, 'hello');
  assert.equal(r.status, 412);
  assert.match(r.body.error, /SARVAM_API_KEY/);
  assert.equal((await main(['run', 'hello'], s.deps())).code, 7);
  assert.equal(existsSync(h.paths.audit), false);
});

test('M1: scarloop mcp lists exactly the allowlist ∩ the gateway tools, without the gateway-owned workspace field', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const harness = (method, path, body) => harnessRequest(h.socketPath, method, path, body);
  const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { harness, version: 't' });
  const names = r.result.tools.map((x) => x.name);
  assert.deepEqual(names, runtime.toolNamesForScopes(MCP_SCOPES));
  assert.deepEqual(names, ['note.list', 'note.read', 'note.write']);
  for (const tool of r.result.tools) {
    assert.equal('workspaceId' in tool.inputSchema.properties, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.deepEqual(r.result.tools.find((x) => x.name === 'note.write').inputSchema.required, ['name', 'text']);
  // A read-only scope set lists no write tool, and a tool registered later is not listed until it is allowlisted.
  assert.deepEqual(runtime.toolNamesForScopes(['scarloop.read']), ['note.list', 'note.read']);
  const sink = { recordStarted: async () => {}, record: async () => {} };
  const { gateway } = await runtime.createLocalGateway({ workspaceId: WS, notesDir: join(s.home, 'x'), fs: fsp, auditSink: sink });
  const { z } = await import('../../../node_modules/zod/index.js');
  gateway.register({ name: 'shell.exec', description: 'x', argsSchema: z.object({}), vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 10, handler: async () => ({}) });
  assert.deepEqual(runtime.mcpToolList(gateway, MCP_SCOPES).map((x) => x.name), ['note.list', 'note.read', 'note.write']);
  assert.deepEqual(runtime.mcpToolList(gateway, ['scarloop.read']).map((x) => x.name), ['note.list', 'note.read']);
});

test('M2 (sabotage target): a write with no allowing rule is refused through scarloop mcp, with a DENIED audit row', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps({ policyTables: WITHOUT_LOCAL_FILES }));
  t.after(() => h.stop());
  const harness = (method, path, body) => harnessRequest(h.socketPath, method, path, body);
  const r = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'note.write', arguments: { name: 'via-mcp', text: 'x' } } }, { harness, version: 't' });
  assert.equal(r.result.isError, true);
  assert.equal(r.result.structuredContent.state, 'DENIED');
  assert.equal(r.result.structuredContent.rule, 'gateway.POLICY_TABLE_MISSING@0');
  assert.deepEqual(notes(h), []);
  assert.deepEqual(auditLines(h).map((l) => `${l.state}:${l.ruleId}`), ['DENIED:gateway.POLICY_TABLE_MISSING']);
});

test('M3: the real binary speaks MCP on stdio: initialize, list, a governed write read back, a read', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  const child = spawn(process.execPath, [BIN, 'mcp'], { env: { ...process.env, SCARLOOP_HOME: s.home }, stdio: ['pipe', 'pipe', 'pipe'] });
  // A red assertion must stay a red, not a hang on the child's open pipes (VERDICT-1 deferred 5).
  t.after(() => child.kill());
  let buf = '';
  const waiting = new Map();
  child.stdout.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const call = (method, params) => new Promise((resolve) => {
    id += 1;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
  });
  const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'scarloop');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  assert.deepEqual((await call('tools/list')).result.tools.map((x) => x.name), ['note.list', 'note.read', 'note.write']);
  const wrote = await call('tools/call', { name: 'note.write', arguments: { name: 'from-mcp', text: 'hello mcp' } });
  assert.equal(wrote.result.isError, false, JSON.stringify(wrote));
  assert.equal(wrote.result.structuredContent.state, 'VERIFIED');
  assert.match(wrote.result.structuredContent.readback, /^[0-9a-f]{64}$/);
  const read = await call('tools/call', { name: 'note.read', arguments: { name: 'from-mcp' } });
  assert.equal(read.result.structuredContent.value.text, 'hello mcp');
  assert.equal((await call('nope/nope')).error.code, -32601);
  child.stdin.end();
  assert.equal(await new Promise((r) => child.once('close', r)), 0);
  assert.equal(verifyAudit(auditText(h), h.publicKey).ok, true);
});

test('G6: the one-rule JS gate is gone: no gate.mjs, no tools.mjs, no local.note.write rule in the CLI source', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  assert.equal(existsSync(join(src, 'gate.mjs')), false);
  assert.equal(existsSync(join(src, 'tools.mjs')), false);
  for (const f of readdirSync(src)) assert.equal(readFileSync(join(src, f), 'utf8').includes('local.note.write'), false, f);
});
