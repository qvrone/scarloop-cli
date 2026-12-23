// The world model as a decider (runtime/rehearsal.ts): learned command effects, rehearsal in an instant clone before
// a not-yet-learned command that may change files, refusal on a harmful rehearsal, surprises after learning.
// Real harness, gateway, ZEN tables, Rust runner, APFS clone and signed chain; the model is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

async function project() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let script = [];
  let i = 0;
  const handed = [];
  const provider = { name: 's', async chat(req) {
    handed.push(JSON.stringify(req.messages ?? []));
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  const run = async (steps) => { script = [...steps, { text: 'done' }]; i = 0; handed.length = 0; return JSON.parse((await main(['run', 'go', '--json'], makeDeps(opts))).stdout); };
  /** The `world` block the model was handed for the n-th tool result of the last run. */
  const worldOf = (n) => {
    const msgs = JSON.parse(handed.at(-1));
    const tool = msgs.filter((m) => m.role === 'tool')[n];
    const body = String(tool.content);
    const json = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
    return json.value?.world ?? null;
  };
  const git = (...a) => execFileSync('/usr/bin/git', ['-C', proj, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  return { h, proj, run, worldOf, git };
}

test('WM-1: a not-yet-learned command that changes files is rehearsed on a copy first, then runs for real', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'gen.js'), "require('fs').writeFileSync('out.txt', 'made\\n');\n");
  const out = await c.run([{ calls: [['shell.run', { command: 'node gen.js' }]] }]);
  assert.equal(out.toolCalls[0].state, 'VERIFIED');
  const w = c.worldOf(0);
  assert.equal(w.shape, 'node gen.js');
  assert.equal(w.rehearsal.verdict, 'clean');
  assert.deepEqual(w.rehearsal.changed, ['out.txt'], 'the rehearsal saw what the command would change');
  assert.equal(readFileSync(join(c.proj, 'out.txt'), 'utf8'), 'made\n', 'then it ran for real');
  // Its own clone is gone (checked by path: other runs may be rehearsing at the same moment).
  const runtime = await import('../dist/runtime.mjs');
  const direct = await runtime.rehearse(c.proj, RUNNER, { command: 'node gen.js' });
  assert.equal(direct.verdict, 'clean');
  assert.ok(direct.folder && !existsSync(direct.folder), 'the clone folder was deleted');
});

test('WM-2: a command whose rehearsal deletes files git tracks is refused; the real project is untouched', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'src', 'a.js'), 'module.exports = 1;\n');
  writeFileSync(join(c.proj, 'wipe.js'), "require('fs').rmSync('src', { recursive: true, force: true });\n");
  c.git('init', '-q', '-b', 'main');
  c.git('add', '-A');
  c.git('commit', '-q', '-m', 'start');
  const out = await c.run([{ calls: [['shell.run', { command: 'node wipe.js' }]] }]);
  assert.equal(out.toolCalls[0].state, 'DENIED');
  assert.equal(out.toolCalls[0].ruleId, 'gateway.WORLD_REHEARSAL_REFUSED');
  assert.match(out.toolCalls[0].reason, /deleted 1 file\(s\) git tracks: src\/a\.js.*the real project was not touched/);
  assert.equal(existsSync(join(c.proj, 'src', 'a.js')), true, 'the real file is still there');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('WM-3: after three real runs a command is learned (no more rehearsal); a change outside its learned places is a surprise', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'gen.js'), "require('fs').writeFileSync('out.txt', String(Date.now()));\n");
  for (let k = 0; k < 3; k++) await c.run([{ calls: [['shell.run', { command: 'node gen.js' }]] }]);
  await c.run([{ calls: [['shell.run', { command: 'node gen.js' }]] }]);
  const learned = c.worldOf(0);
  assert.equal(learned.learned, true);
  assert.equal(learned.rehearsal, undefined, 'a learned command is not rehearsed');
  // The same command now also writes somewhere it never did.
  writeFileSync(join(c.proj, 'gen.js'), "const fs = require('fs'); fs.writeFileSync('out.txt', '1'); fs.mkdirSync('other', { recursive: true }); fs.writeFileSync('other/x.txt', '2');\n");
  await c.run([{ calls: [['shell.run', { command: 'node gen.js' }]] }]);
  assert.deepEqual(c.worldOf(0).surprise, ['other/x.txt'], 'the world model noticed the new effect');
});

test('WM-4: a command that only looks is never rehearsed', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([{ calls: [['shell.run', { command: 'ls -la' }]] }]);
  assert.equal(out.toolCalls[0].state, 'VERIFIED');
  assert.equal(c.worldOf(0).rehearsal, undefined);
});
