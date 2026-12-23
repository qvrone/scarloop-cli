// NeSy 2+3 in the CLI (runtime/step-monitor.ts): a step is judged against the run's history before it runs, and
// "does this file trace back to untrusted text" is answered by the Datalog engine over chains that span runs.
// Real harness, gateway, ZEN tables, Rust runner and signed chain; the model is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { attentionOf } from '../src/ui.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const web = { fetch: async () => new Response('<html><body>console.log("from the web")</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }), resolve: async () => ['93.184.216.34'] };

async function project() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER, web };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let script = [];
  let i = 0;
  const provider = { name: 's', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  const run = async (steps) => { script = [...steps, { text: 'done' }]; i = 0; return JSON.parse((await main(['run', 'go', '--json'], makeDeps(opts))).stdout); };
  return { h, proj, home, run, cli: async (args) => main(args, makeDeps(opts)) };
}
const states = (out) => out.toolCalls.map((x) => `${x.tool}:${x.state}:${x.ruleId}`);

test('MN-1: a commit after a code change needs a passing test after that change; the refusal names the rule and the step', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([
    { calls: [['shell.run', { command: 'git init -q -b main' }]] },
    { calls: [['file.write', { path: 'add.js', content: 'module.exports = (a, b) => a + b;\n' }]] },
    { calls: [['shell.run', { command: 'git add -A && git commit -q -m "no test yet"' }]] },
    { calls: [['file.write', { path: 'add.test.js', content: "const t = require('node:test'); const a = require('assert'); t('adds', () => a.equal(require('./add.js')(2, 3), 5));\n" }]] },
    { calls: [['shell.run', { command: 'node --test' }]] },
    { calls: [['shell.run', { command: 'git add -A && git commit -q -m "tested"' }]] },
  ]);
  const s = states(out);
  assert.equal(s[2], 'shell.run:DENIED:gateway.MONITOR_COMMIT_NEEDS_PASSING_TEST');
  assert.match(out.toolCalls[2].reason, /code changed since the last passing test.*because of step 2 of this run/);
  assert.equal(s[5], 'shell.run:VERIFIED:local_files.allow_shell_run', 'after a passing test the commit goes through');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true, 'the refusal is in the signed chain');
});

test('MN-2: a file that traces back to web text through a chain across runs is not run; Datalog gives the chain as proof', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  // Run 1: read a web page, then write a.js (so a.js may hold web text).
  await c.run([
    { calls: [['web.read', { url: 'https://example.com/snippet' }]] },
    { calls: [['file.write', { path: 'a.js', content: 'console.log("from the web")\n' }]] },
  ]);
  // Run 2: no web. Read a.js, write b.js (b.js may hold a.js's text).
  await c.run([
    { calls: [['file.read', { path: 'a.js' }]] },
    { calls: [['file.write', { path: 'b.js', content: 'console.log("copied")\n' }]] },
  ]);
  // Run 3: write clean.js with nothing read, then try to run both.
  const out = await c.run([
    { calls: [['file.write', { path: 'clean.js', content: 'console.log("clean")\n' }]] },
    { calls: [['shell.run', { command: 'node clean.js' }]] },
    { calls: [['shell.run', { command: 'node b.js' }]] },
  ]);
  const s = states(out);
  assert.equal(s[1], 'shell.run:VERIFIED:local_files.allow_shell_run', 'a file with no untrusted source runs');
  assert.equal(s[2], 'shell.run:DENIED:gateway.MONITOR_NO_UNTRUSTED_CODE');
  assert.match(out.toolCalls[2].reason, /chain: untrusted -> file:a\.js, file:a\.js -> file:b\.js/, 'the proof: two hops, found by recursion');
});

test('MN-3: code changed and never run is an open obligation at the end of the run, shown on the attention line', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const open = await c.run([{ calls: [['file.write', { path: 'x.py', content: 'print(1)\n' }]] }]);
  assert.deepEqual(open.obligations.map((o) => o.rule), ['changed_code_is_run']);
  assert.match(attentionOf(open) ?? '', /open: code was changed but never run, built or tested in this run/);
  const closed = await c.run([
    { calls: [['file.write', { path: 'y.py', content: 'print(2)\n' }]] },
    { calls: [['shell.run', { command: 'python3 y.py' }]] },
  ]);
  assert.deepEqual(closed.obligations, [], 'running it closes the obligation');
  assert.equal(existsSync(join(c.proj, 'y.py')), true);
});

test('RU-5: a command refused as unknown leaves only its shape (program + flags); rules learn proposes it with sandbox evidence', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  await c.run([{ calls: [['shell.run', { command: 'cal -y 2026 secret-token-abc123' }]] }]);
  await c.run([{ calls: [['shell.run', { command: 'cal -y' }]] }]);
  const saved = readFileSync(join(c.home, 'data', 'rule-candidates.jsonl'), 'utf8');
  assert.equal(saved.trim().split('\n').length, 2);
  assert.doesNotMatch(saved, /secret-token|2026/, 'never a value or a path');
  const learned = await c.cli(['rules', 'learn']);
  assert.equal(learned.code, 0);
  assert.match(learned.stdout, /\? treat "cal -y" as read-only: seen 2x; check: exit 0, no file written, no network/);
  assert.match(learned.stdout, /nothing is applied/);
});
