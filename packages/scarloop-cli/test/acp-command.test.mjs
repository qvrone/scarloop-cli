// `scarloop acp list|run` (src/acp-command.mjs) against the real harness and the scripted fake ACP agent. No live model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const script = (steps) => JSON.stringify(steps);

async function setup(extraDeps = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'a.txt'), 'old\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER, askTimeoutMs: 5_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const hdeps = { ...makeDeps({ ...opts, makeProvider: () => { throw new Error('an ACP run called a Scarloop model'); } }),
    acpAgents: { fake: { command: process.execPath, args: [FAKE], label: 'fake agent' }, missing: { command: 'no-such-acp-agent-xyz', args: [], label: 'Missing agent' }, gemini: { command: 'no-such-gemini-xyz', args: [], label: 'Gemini CLI' } },
    env: { ...process.env } };
  const h = await startHarness(hdeps);
  // The CLI side: same home (so the same socket), its own deps.
  const cli = { ...makeDeps({ ...opts }), ...extraDeps };
  return { h, proj, userHome, cli, main: (args) => main(args, cli) };
}

test('acp list: each agent installed or not, a hint for a missing one, and the Gemini note', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.main(['acp', 'list']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^  fake\s+installed\s+fake agent$/m); // no agent has a symbol: spaces; the rest comes from this CLI's list
  assert.match(r.stdout, /^  missing\s+not installed\s+Missing agent/m);
  assert.match(r.stdout, /  gemini\s+not installed\s+Gemini CLI.*\n\s+note: personal Google accounts are refused by Google since 2026-11/);
  assert.doesNotMatch(r.stdout.split('\n').find((l) => l.startsWith('  fake')), /note:/);
});

// Owner 2026-11-26 (real logos in the terminal): on a terminal that draws pictures, a known agent's line starts with its logo.
test('acp run: streams the text and one line per step, and ends with the files changed, the restore point and the undo line', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const r = await c.main(['acp', 'run', 'fake', '--auto', script([{ do: 'ask', kind: 'edit', title: 'Edit a.txt' }, { do: 'write', path: 'a.txt', content: 'new\n' }, { do: 'say', text: 'finished' }])]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const streamed = c.cli.printed.join('');
  assert.match(streamed, /write: ok/);
  assert.match(streamed, /finished/);
  assert.match(streamed, /file\.write VERIFIED by /);
  assert.match(r.stdout, /files changed:\n {2}a\.txt/);
  const run = /restore point: (local-acp-[0-9a-f-]+)/.exec(r.stdout)?.[1];
  assert.ok(run, r.stdout);
  assert.match(r.stdout, new RegExp('to put them back: scarloop undo ' + run));
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'new\n');
  // The named restore point really puts the file back.
  const undo = await main(['undo', run], c.cli);
  assert.equal(undo.code, 0, undo.stderr + undo.stdout);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n');
});

test('acp run: ask is the default mode and answers go to the right run token; a no refuses, a yes allows', async (t) => {
  const asked = [];
  const c = await setup({ askYesNo: async (q) => { asked.push(q); return asked.length === 1; } });
  t.after(() => c.h.stop());
  const r = await c.main(['acp', 'run', 'fake', script([{ do: 'ask', kind: 'execute', title: 'npm test' }, { do: 'ask', kind: 'execute', title: 'rm -rf /' }])]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /fake wants to execute: npm test\. Allow\?/);
  const streamed = c.cli.printed.join('');
  assert.match(streamed, /ask: once/);
  assert.match(streamed, /ask: reject/);
  assert.match(r.stdout, /mode ask; 1 allowed, 1 refused/);
});

test('acp run: with no terminal and no askYesNo, every question is answered no (an unanswered question never allows anything)', async (t) => {
  const c = await setup({ terminal: null });
  t.after(() => c.h.stop());
  assert.equal(c.cli.askYesNo, undefined, 'the default prompt path must run');
  const r = await c.main(['acp', 'run', 'fake', script([{ do: 'ask', kind: 'execute', title: 'npm test' }])]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(c.cli.printed.join(''), /ask: reject/);
  assert.doesNotMatch(c.cli.printed.join(''), /ask: once/);
  assert.match(r.stdout, /mode ask; 0 allowed, 1 refused/);
});

test('acp run: an answer sent with the wrong run token does not answer the question (the CLI sends the run\'s own token)', async (t) => {
  let tokenSeen = null;
  const c = await setup();
  t.after(() => c.h.stop());
  const sent = [];
  const realRequest = harnessRequest;
  // Spy by wrapping the answer: the CLI must post {id, cancelToken, allow} where cancelToken is the run line's token.
  const ctxCli = { ...c.cli, askYesNo: async () => true };
  const { acpCommand } = await import('../src/acp-command.mjs');
  const { harnessStream } = await import('../src/harness-client.mjs');
  const spyStream = (sock, path, body, onEvent, ms) => harnessStream(sock, path, body, (e) => { if (e.type === 'run') tokenSeen = e.cancelToken; onEvent(e); }, ms);
  const spyRequest = (sock, method, path, body, ms) => { if (path === '/v1/agent-runs/answer') sent.push(body); return realRequest(sock, method, path, body, ms); };
  const r = await acpCommand(['run', 'fake', script([{ do: 'ask', kind: 'execute', title: 'npm test' }])], ctxCli, { socket: c.h.socketPath, harnessRequest: spyRequest, harnessStream: spyStream, exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 } });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cancelToken, tokenSeen);
  assert.ok(tokenSeen);
  assert.equal(sent[0].allow, true);
});

test('acp run: Ctrl-C sends cancel for the run, and the run ends as cancelled (not finished)', async (t) => {
  let fire = null;
  const c = await setup({ onInterrupt: (fn) => { fire = fn; return () => {}; } });
  t.after(() => c.h.stop());
  const cancels = [];
  const { acpCommand } = await import('../src/acp-command.mjs');
  const { harnessStream } = await import('../src/harness-client.mjs');
  let token = null;
  const spyStream = (sock, path, body, onEvent, ms) => harnessStream(sock, path, body, (e) => { if (e.type === 'run') { token = e.cancelToken; setTimeout(() => fire(), 300); } onEvent(e); }, ms);
  const spyRequest = (sock, method, path, body, ms) => { if (path === '/v1/agent-runs/cancel') cancels.push(body); return harnessRequest(sock, method, path, body, ms); };
  const r = await acpCommand(['run', 'fake', script([{ do: 'wait', ms: 20_000 }, { do: 'say', text: 'too late' }])], c.cli, { socket: c.h.socketPath, harnessRequest: spyRequest, harnessStream: spyStream, exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 } });
  assert.deepEqual(cancels, [{ cancelToken: token }]);
  assert.match(c.cli.printed.join(''), /cancelling/);
  assert.match(r.stdout, /^cancelled /);
  assert.equal(r.code, 7);
  assert.doesNotMatch(c.cli.printed.join(''), /too late/);
});

test('acp run: Ctrl-C pressed before the run line arrives still sends exactly one cancel once the token is known', async (t) => {
  let fire = null;
  const c = await setup({ onInterrupt: (fn) => { fire = fn; return () => {}; } });
  t.after(() => c.h.stop());
  const cancels = [];
  const { acpCommand } = await import('../src/acp-command.mjs');
  const { harnessStream } = await import('../src/harness-client.mjs');
  let token = null;
  // The interrupt fires while the token is still unknown: just before the run line reaches the command.
  const spyStream = (sock, path, body, onEvent, ms) => harnessStream(sock, path, body, (e) => { if (e.type === 'run') { token = e.cancelToken; fire(); } onEvent(e); }, ms);
  const spyRequest = (sock, method, path, body, ms) => { if (path === '/v1/agent-runs/cancel') cancels.push(body); return harnessRequest(sock, method, path, body, ms); };
  const r = await acpCommand(['run', 'fake', script([{ do: 'wait', ms: 20_000 }, { do: 'say', text: 'too late' }])], c.cli, { socket: c.h.socketPath, harnessRequest: spyRequest, harnessStream: spyStream, exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 } });
  assert.ok(token);
  assert.deepEqual(cancels, [{ cancelToken: token }]);
  assert.match(r.stdout, /^cancelled /);
  assert.equal(r.code, 7);
});

test('acp run: a folder outside home (or home itself) is refused before anything starts; so are bad options', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-outside-')));
  for (const folder of [outside, c.userHome, join(c.userHome, 'nope')]) {
    const r = await c.main(['acp', 'run', 'fake', '--folder', folder, 'hello']);
    assert.equal(r.code, 2, folder);
    assert.match(r.stderr, /inside your home folder/);
  }
  assert.equal(c.cli.printed.length, 0, 'nothing was started');
  assert.equal((await c.main(['acp', 'run', 'fake', '--ask', '--auto', 'x'])).code, 2);
  assert.equal((await c.main(['acp', 'run', 'fake'])).code, 2);
  assert.equal((await c.main(['acp', 'nonsense'])).code, 2);
  // The current folder is the default and inside home: it runs.
  const ok = await c.main(['acp', 'run', 'fake', '--auto', script([{ do: 'say', text: 'hi' }])]);
  assert.equal(ok.code, 0, ok.stderr);
});

test('acp run: an unknown or not-installed agent is the harness\'s refusal, shown plainly', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  const a = await c.main(['acp', 'run', 'nobody', 'hi']);
  assert.equal(a.code, 7);
  assert.match(a.stderr, /agent must be one of/);
  const b = await c.main(['acp', 'run', 'missing', 'hi']);
  assert.equal(b.code, 7);
  assert.match(b.stderr, /Missing agent is not installed/);
});

test('scarloop --help lists the acp commands', async () => {
  const r = await main(['--help'], { ...makeDeps({ home: tempHome(), keychain: fakeKeychain() }), pretty: { color: false }, terminal: null, version: 'v' });
  assert.match(r.stdout, /acp list/);
  assert.match(r.stdout, /acp run <agent>/);
});
