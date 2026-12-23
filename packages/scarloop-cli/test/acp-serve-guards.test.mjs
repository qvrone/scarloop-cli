// Each test names the guard it holds in place.
import { makeDeps, tempHome } from './helpers.mjs'; // first: sets a short TMPDIR (unix socket paths)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  fakeHarness, homeAndProject, init, open, runOf, runWith, fixture, stepOf, prompt, messages, startServer, READY,
  recordedHealth, heartbeatAged, heartbeatAt, withResult,
} from './acp-serve-helpers.mjs';
import { main } from '../src/cli.mjs';
import { harnessPaths } from '../src/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'scarloop.mjs');
const OPEN_HANDLE = join(HERE, 'fixtures', 'acp-serve-open-handle.mjs');

const RLO = String.fromCharCode(0x202e); // a bidi override, written by code point so this file holds none

const settle = () => new Promise((r) => setTimeout(r, 30));

async function until(cond, ms = 3000, what = '') {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms' + (what ? ': ' + what() : ''));
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Own fake harness, own server, own home and project; initialized; no session yet.
async function bare({ health = READY, runs = [] } = {}, t) {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ health, runs });
  const c = startServer({ harness: f.harness, homeDir });
  t.after(() => c.end());
  await init(c);
  return { ...f, c, homeDir, proj };
}

// As bare, with one session open with cwd proj.
async function setup(opts, t) {
  const b = await bare(opts, t);
  const opened = await open(b.c, { cwd: b.proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  return { ...b, sessionId: opened.result.sessionId };
}

async function ask(c, sessionId, text) {
  return c.reply(prompt(c, sessionId, text));
}

let blocksId = 3_000_000;
async function askBlocks(c, sessionId, blocks) {
  const id = ++blocksId;
  c.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: blocks } });
  return c.reply(id);
}

let reqId = 4_000_000;
async function call(c, method, params) {
  const id = ++reqId;
  c.send({ jsonrpc: '2.0', id, method, params });
  return c.reply(id);
}

const healthCalls = (f) => f.requests.filter((r) => r.method === 'GET' && r.path === '/v1/health').length;


test('G-cwd-relative: a relative cwd is refused even when it resolves inside home', async (t) => {
  const { c, homeDir, proj } = await bare({}, t);
  mkdirSync(join(proj, 'proj')); // 'proj' resolved against cwd 'proj' from homeDir is homeDir/proj/proj: it exists
  const before = process.cwd();
  process.chdir(homeDir);
  t.after(() => process.chdir(before));
  const rel = await open(c, { cwd: 'proj', mcpServers: [] });
  assert.equal(rel.error?.code, -32602, JSON.stringify(rel));
  const abs = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(abs.error, undefined, JSON.stringify(abs));
  assert.equal(typeof abs.result.sessionId, 'string');
});

test('G-mcp-shape: mcpServers that is an object or a number is -32602', async (t) => {
  const { c, proj } = await bare({}, t);
  for (const mcpServers of [{}, 5]) {
    const r = await open(c, { cwd: proj, mcpServers });
    assert.equal(r.error?.code, -32602, JSON.stringify({ mcpServers, r }));
  }
});

test('G-cuts: long editor text is cut where it is shown', async (t) => {
  const Z = 'z'.repeat(300);
  const { c, proj } = await bare({ runs: [runWith('no_effects', { events: [...fixture('no_effects').events, { type: Z }] })] }, t);

  const named = await open(c, { cwd: proj, mcpServers: [{ name: 'n'.repeat(200), command: 'x', args: [], env: [] }] });
  assert.equal(named.error, undefined, JSON.stringify(named));
  assert.equal(named.result._meta.scarloop.mcpServersIgnored[0].length, 80);
  const sessionId = named.result.sessionId;

  const mode = await call(c, 'session/set_mode', { sessionId: 'S'.repeat(300), modeId: 'ask' });
  assert.equal(mode.error?.code, -32002, JSON.stringify(mode));
  assert.equal(mode.error.data.sessionId.length, 100);

  const unknown = await call(c, 'm'.repeat(300), {});
  assert.equal(unknown.error?.code, -32601, JSON.stringify(unknown));
  assert.ok(unknown.error.message.length <= 'method not found: '.length + 80, unknown.error.message);

  const done = await ask(c, sessionId, 'hello');
  assert.equal(done.error, undefined, JSON.stringify(done));
  const shown = messages(c, sessionId).find((m) => m.text.includes('did not show these Scarloop events'));
  assert.ok(shown, JSON.stringify(messages(c, sessionId)));
  assert.ok(shown.text.includes('z'.repeat(80)), shown.text);
  assert.ok(!shown.text.includes('z'.repeat(81)), shown.text);
});

test('G-clean-errors: error messages and error data never carry control or bidi characters', async (t) => {
  const dirty = withResult('no_effects', { status: 500, body: { error: 'bad\u001b[2J' + RLO + 'thing' } },
    'an error text with control and bidi characters: the harness never writes one, the guard must hold anyway');
  const { c, sessionId } = await setup({ runs: [dirty] }, t);

  const unknown = await call(c, 'x\u001b[31my' + RLO + 'z', {});
  assert.equal(unknown.error?.code, -32601, JSON.stringify(unknown));
  assert.ok(!unknown.error.message.includes('\u001b'), JSON.stringify(unknown.error.message));
  assert.ok(!unknown.error.message.includes(RLO), JSON.stringify(unknown.error.message));

  const r = await ask(c, sessionId, 'hello');
  assert.equal(r.error?.code, -32603, JSON.stringify(r));
  const shown = [r.error.message, r.error.data?.scarloop?.error, JSON.stringify(r.error.data)];
  assert.equal(typeof shown[1], 'string', JSON.stringify(r.error));
  for (const s of shown) {
    assert.ok(!s.includes('\u001b'), JSON.stringify(s));
    assert.ok(!s.includes(RLO), JSON.stringify(s));
  }
});

test('G-blocks: every malformed block is refused', async (t) => {
  const { c, sessionId, bodies } = await setup({}, t);
  const cases = [
    [null],
    [{ type: 'text' }, { type: 'text', text: 'x' }],
    [{ type: 'text', text: 'x' }, { type: 'resource_link', name: 'n' }],
    [{ type: 'text', text: '   \n ' }],
  ];
  for (const blocks of cases) {
    const r = await askBlocks(c, sessionId, blocks);
    assert.equal(r.error?.code, -32602, JSON.stringify({ blocks, r }));
    assert.equal(bodies.length, 0, 'the harness was asked to run: ' + JSON.stringify(blocks));
  }
});

test('G-blocks-64: 64 blocks are taken; 65 are refused', async (t) => {
  const { c, sessionId } = await setup({}, t);
  const blocks = (n) => Array.from({ length: n }, (_, i) => ({ type: 'text', text: 'b' + i }));
  const ok = await askBlocks(c, sessionId, blocks(64));
  assert.equal(ok.result?.stopReason, 'end_turn', JSON.stringify(ok));
  const over = await askBlocks(c, sessionId, blocks(65));
  assert.equal(over.error?.code, -32602, JSON.stringify(over));
});

test('G-link-clean: a link that is not opened is named on one clean line', async (t) => {
  const { c, sessionId } = await setup({}, t);
  const r = await askBlocks(c, sessionId, [{ type: 'resource_link', name: 'n', uri: 'file:///etc/x\nfake\u001b[2J' }, { type: 'text', text: 'hi' }]);
  assert.equal(r.error, undefined, JSON.stringify(r));
  const m = messages(c, sessionId).find((x) => x.text.includes('did not open'));
  assert.ok(m, JSON.stringify(messages(c, sessionId)));
  assert.ok(!m.text.includes('\n'), JSON.stringify(m.text));
  assert.ok(!m.text.includes('\u001b'), JSON.stringify(m.text));
});

test('G-messages-clean: the answer keeps its lines but loses control and bidi characters', async (t) => {
  const events = [
    ...fixture('verified').events.filter((e) => e.type !== 'text'),
    { type: 'text', delta: 'line one\u001b[2J\n' },
    { type: 'text', delta: 'line' + RLO + 'two\n' },
  ];
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events })] }, t);
  const r = await ask(c, sessionId, 'hello');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const answer = messages(c, sessionId).find((m) => m.messageId === 'answer-' + fixture('verified').body.runId);
  assert.ok(answer, JSON.stringify(messages(c, sessionId)));
  assert.match(answer.text, /line one[^\n]*\nline[^\n]*two/);
  assert.ok(!answer.text.includes('\u001b'), JSON.stringify(answer.text));
  assert.ok(!answer.text.includes(RLO), JSON.stringify(answer.text));
});

test('G-plan-cap: a plan of 25 steps shows 20', async (t) => {
  const plan = Array.from({ length: 25 }, (_, i) => ({ content: 'p' + i, status: 'pending' }));
  const step = stepOf('verified', 0, { tool: 'plan.update', callId: 'plan-cap-1', askId: undefined, path: undefined, plan });
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events: [...fixture('verified').events, step] })] }, t);
  const r = await ask(c, sessionId, 'hello');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const shown = c.updates(sessionId).find((u) => u.sessionUpdate === 'plan' && u.entries?.[0]?.content === 'p0');
  assert.ok(shown, JSON.stringify(c.updates(sessionId)));
  assert.equal(shown.entries.length, 20);
});

test('G-heartbeat: READY with no heartbeat time, or one exactly at the limit plus one, is stale; exactly at the limit is fresh', async (t) => {
  const staleNote = (c, sessionId) => messages(c, sessionId).some((m) => m.text.includes("Scarloop's sign-in is not fresh"));
  // Recorded READY with its heartbeat moved (the server's clock is NOW, the recorded heartbeat time).
  const ready = recordedHealth('READY');
  const cases = [
    [heartbeatAged(ready, null), true],
    [heartbeatAged(ready, 90_001), true],
    [heartbeatAged(ready, 90_000), false],
  ];
  for (const [health, stale] of cases) {
    const { c, sessionId } = await setup({ health }, t);
    const r = await ask(c, sessionId, 'hello');
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(staleNote(c, sessionId), stale, JSON.stringify({ health, messages: messages(c, sessionId) }));
  }
});

test('G-jsonrpc: a request with jsonrpc 1.0 is refused even for a method that would work', async (t) => {
  const f = await bare({}, t);
  const { c, proj } = f;
  c.send({ jsonrpc: '1.0', id: 5, method: 'session/new', params: { cwd: proj } });
  const r = await c.reply(5);
  assert.equal(r.error?.code, -32600, JSON.stringify(r));
  assert.equal(r.id, 5);
  await settle();
  assert.equal(c.out.filter((m) => m.id === 5).length, 1, JSON.stringify(c.out));
  assert.equal(healthCalls(f), 0, JSON.stringify(f.requests));
});

test('G-second-prompt: a second prompt while one runs is -32602 and never reaches the harness', async (t) => {
  const { c, sessionId, bodies } = await setup({ runs: [runOf('verified', { hold: true })] }, t);
  const first = prompt(c, sessionId, 'one');
  await until(() => bodies.length === 1);
  const second = await ask(c, sessionId, 'two');
  assert.equal(second.error?.code, -32602, JSON.stringify(second));
  await settle();
  assert.equal(bodies.length, 1);
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  const r = await c.reply(first);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
});

// cli.mjs in-process against a node:http server on the harness socket that only answers health.
async function healthServer(scarloopHome, t) {
  const socket = harnessPaths(scarloopHome).socket;
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === 'GET' && req.url === '/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      // Recorded READY with a heartbeat at the real clock: cli.mjs gives serveAcp Date.now.
      res.end(JSON.stringify(heartbeatAt(recordedHealth('READY'), Date.now()).body));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(socket, resolveListen); });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
}

async function serveInProcess(argv, base) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let text = '';
  output.on('data', (d) => { text += d; });
  const logs = [];
  const frames = () => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const done = main(argv, { ...base, mcpStreams: () => ({ input, output }), acpLog: (t) => logs.push(t) });
  try {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'cli-test' } } }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: base.proj } }) + '\n');
    await until(() => frames().some((m) => m.id === 2), 5000, () => JSON.stringify({ text, logs }));
  } finally {
    input.end();
  }
  const result = await done;
  return { reply: frames().find((m) => m.id === 2), result, logs };
}

test('G-cli-auto: `acp serve` offers ask by default; only `acp serve --auto` starts sessions in auto', async (t) => {
  const scarloopHome = tempHome();
  const { homeDir, proj } = homeAndProject();
  await healthServer(scarloopHome, t);
  const base = { ...makeDeps({ home: scarloopHome, homeDir }), scarloopHome, homeDir, proj };

  const plain = await serveInProcess(['acp', 'serve'], base);
  assert.equal(plain.result.code, 0, JSON.stringify(plain));
  assert.equal(plain.reply.result?.modes?.currentModeId, 'ask', JSON.stringify(plain));
  assert.deepEqual(plain.reply.result.modes.availableModes.map((m) => m.id), ['ask', 'read']);

  const auto = await serveInProcess(['acp', 'serve', '--auto'], base);
  assert.equal(auto.result.code, 0, JSON.stringify(auto));
  assert.equal(auto.reply.result?.modes?.currentModeId, 'auto', JSON.stringify(auto));
  assert.deepEqual(auto.reply.result.modes.availableModes.map((m) => m.id), ['ask', 'read', 'auto']);
});

test('G-exit: with an open handle preloaded, the bin still exits once stdin ends', async () => {
  const { homeDir } = homeAndProject();
  const child = spawn(process.execPath, ['--import', OPEN_HANDLE, BIN, 'acp', 'serve'], {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir, SCARLOOP_HOME: join(homeDir, 'no-harness') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectExit(new Error('acp serve did not exit in 10 s; stdout:\n' + stdout + '\nstderr:\n' + stderr));
    }, 10_000);
    child.on('error', (e) => { clearTimeout(timer); rejectExit(e); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolveExit({ code, signal }); });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'exit-editor' } } }) + '\n');
  child.stdin.end();
  const { code, signal } = await exited;
  assert.equal(code, 0, JSON.stringify({ code, signal, stdout, stderr: stderr.slice(-4000) }));
  assert.equal(JSON.parse(stdout.split('\n')[0]).id, 1, stdout);
});

test('G-null: a JSON null, a number and a string line are -32600, and the server keeps serving', async (t) => {
  const { c, proj } = await bare({}, t);
  c.sendRaw('null\n');
  c.sendRaw('7\n');
  c.sendRaw('"x"\n');
  const refused = () => c.out.filter((m) => m.id === null && m.error?.code === -32600);
  await until(() => refused().length === 3, 3000, () => JSON.stringify(c.out));
  await settle();
  assert.equal(refused().length, 3, JSON.stringify(c.out));
  const opened = await open(c, { cwd: proj });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  assert.equal(typeof opened.result.sessionId, 'string');
});
