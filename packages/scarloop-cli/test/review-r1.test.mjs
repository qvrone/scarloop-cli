// r1 security review, minor findings 1-4 (harness routes). Real harness, real gateway, real sandbox runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness, SESSION_FRESH_MS } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const auditLines = (h) => readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function setup({ makeProvider = () => { throw new Error('a driven run called the model'); }, extra = {} } = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'stats.js'), 'export const sum = 1;\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const clock = { t: 1_000_000 };
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock.t, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness({ ...makeDeps({ ...opts, makeProvider }), ...extra });
  const drive = async (...args) => { const r = await main(['drive', ...args], makeDeps(opts)); return { code: r.code, body: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr }; };
  return { h, proj, drive, clock };
}

test('Minor 1: /v1/runs (what scarloop mcp calls) runs only the tools /v1/tools lists; a registered tool outside it is refused, recorded, and never runs', async (t) => {
  const fetched = [];
  const web = { fetch: async (url) => { fetched.push(String(url)); throw new Error('no network in this test'); }, resolve: async () => ['93.184.216.34'] };
  const c = await setup({ extra: { web } });
  t.after(() => c.h.stop());
  const listed = (await harnessRequest(c.h.paths.socket, 'GET', '/v1/tools')).body.tools.map((x) => x.name);
  assert.deepEqual(listed.sort(), ['note.list', 'note.read', 'note.write']);
  for (const [tool, args] of [['web.read', { url: 'https://example.com/' }], ['web.search', { query: 'x' }], ['file.write', { path: 'stats.js', content: 'owned\n' }]]) {
    const r = await harnessRequest(c.h.paths.socket, 'POST', '/v1/runs', { tool, args });
    assert.equal(r.body.state, 'DENIED', tool + ': ' + JSON.stringify(r.body));
    assert.equal(r.body.ruleId, 'local.mcp-allowlist', tool);
  }
  assert.deepEqual(fetched, [], 'a web tool ran through /v1/runs');
  assert.equal(readFileSync(join(c.proj, 'stats.js'), 'utf8'), 'export const sum = 1;\n');
  // A listed tool still runs; an unknown name keeps the gateway's own refusal code.
  assert.equal((await harnessRequest(c.h.paths.socket, 'POST', '/v1/runs', { tool: 'note.write', args: { name: 'ok', text: 'ok' } })).body.state, 'VERIFIED');
  assert.equal((await harnessRequest(c.h.paths.socket, 'POST', '/v1/runs', { tool: 'nope', args: {} })).body.ruleId, 'gateway.UNKNOWN_TOOL');
});

test('Minor 2: drive open --rlm model sends RLM turns to a real model, not to the driver', async (t) => {
  const seen = [];
  const script = ["```js\nconst t = RLM.context();\nconst i = t.indexOf('secret code is');\nconsole.log(t.slice(i, i + 25));\n```", 'FINAL: 4417'];
  let i = 0;
  const model = { name: 'scripted-rlm', async chat(req) {
    seen.push(req);
    return { content: script[Math.min(i++, script.length - 1)], toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }, model: 'scripted' };
  } };
  const c = await setup({ makeProvider: () => model });
  t.after(() => c.h.stop());
  const noise = Array.from({ length: 4000 }, (_, k) => `NOISE-${k} lorem ipsum`).join('\n');
  writeFileSync(join(c.proj, 'big.txt'), noise + '\nthe secret code is 4417\n' + noise);
  const open = await c.drive('open', 'find the secret code in big.txt', '--rlm', 'model');
  assert.equal(open.code, 0, open.stderr);
  assert.equal(open.body.rlm, 'model');
  const b = (await c.drive('step', open.body.driveId, String(open.body.turn), JSON.stringify({ name: 'file.read', args: { path: 'big.txt', question: 'What is the secret code?' } }))).body;
  assert.equal(b.from, 'run', 'an RLM turn came to the driver, marked: ' + JSON.stringify(b).slice(0, 300));
  assert.doesNotMatch(b.view, /RLM\.context|NOISE-/, 'an RLM turn came to the driver unmarked (as a run turn)');
  assert.match(b.view, /4417/);
  assert.ok(seen.length >= 2, 'the model answered RLM');
  await c.drive('say', open.body.driveId, String(b.turn), 'The code is 4417.');
});

test('Minor 3: a driven run checks the sign-in before every write step: once stale, a write is refused (DENIED, named) and nothing lands', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const open = await c.drive('open', 'edit stats.js');
  const id = open.body.driveId;
  let b = (await c.drive('step', id, String(open.body.turn), JSON.stringify({ name: 'file.read', args: { path: 'stats.js' } }))).body;
  c.clock.t += SESSION_FRESH_MS + 1; // no heartbeat answered since: the sign-in is stale
  b = (await c.drive('step', id, String(b.turn), JSON.stringify({ name: 'file.write', args: { path: 'stats.js', content: 'changed while stale\n' } }))).body;
  assert.equal(readFileSync(join(c.proj, 'stats.js'), 'utf8'), 'export const sum = 1;\n', 'a write landed with a stale sign-in');
  // A driven run keeps its own words EXACTLY, with the state the harness is in (only the clock moved here, no
  // heartbeat failed, so the state is read from the harness rather than assumed).
  const driven = 'the sign-in is not fresh (state ' + c.h.status().name + '): a driven run changes nothing until it is';
  assert.ok(b.view.includes(driven), 'the driver does not read the driven sentence: ' + String(b.view).slice(0, 600));
  b = (await c.drive('step', id, String(b.turn), JSON.stringify({ name: 'file.read', args: { path: 'stats.js' } }))).body;
  const end = await c.drive('say', id, String(b.turn), 'done');
  const calls = end.body.result.body.toolCalls;
  assert.deepEqual(calls.map((x) => `${x.tool}:${x.state}`), ['file.read:READ', 'file.write:DENIED', 'file.read:READ'], JSON.stringify(calls));
  assert.equal(calls[1].ruleId, 'gateway.SESSION_NOT_FRESH');
  assert.equal(calls[1].reason, driven, 'the driven refusal reason is not exactly the driven sentence');
  assert.equal(readFileSync(join(c.proj, 'stats.js'), 'utf8'), 'export const sum = 1;\n');
  assert.ok(!auditLines(c.h).some((l) => l.tool === 'file.write' && l.state === 'PENDING'), 'the write reached the gate');
});

test('Minor 4: drive open clamps waitMs like step and next (an open behind a busy harness answers "waiting" at the cap, never holds forever)', async (t) => {
  let release;
  const blocked = new Promise((r) => { release = r; });
  const busy = { name: 'busy', async chat() { await blocked; return { content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'busy' }; } };
  const c = await setup({ makeProvider: () => busy, extra: { driveMaxWaitMs: 300 } });
  t.after(async () => { release(); await c.h.stop(); });
  // A run that holds the harness (runs are serialized), so the driven run cannot reach its first turn yet.
  const holding = harnessRequest(c.h.paths.socket, 'POST', '/v1/agent-runs', { prompt: 'wait' }, 60_000).catch(() => null);
  await new Promise((r) => setTimeout(r, 200));
  const started = Date.now();
  const timeout = new Promise((r) => setTimeout(() => r('held'), 5_000));
  const open = await Promise.race([harnessRequest(c.h.paths.socket, 'POST', '/v1/drive/open', { prompt: 'x', cwd: c.proj, waitMs: 1e12 }, 10_000), timeout]);
  assert.notEqual(open, 'held', 'drive open held the request past the cap');
  assert.equal(open.body.kind, 'waiting');
  assert.ok(Date.now() - started < 4_000);
  release();
  await holding;
  await harnessRequest(c.h.paths.socket, 'POST', '/v1/drive/cancel', { driveId: open.body.driveId });
});
