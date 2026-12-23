// `scarloop acp serve`: cancel, shutdown and races, against the real bin where the race is in the process.
//   T12-spawned  session/cancel mid-turn posts one cancel with that run's token; every update comes before the reply; the reply is cancelled even when the run ends 500.
//   T20          stdin closed mid-run: the harness sees the body without sessionId, then the cancel, then the socket close; the process exits within 15 s.
//   T20-stuck    a run that ignores the cancel has its stream closed after the 10 s bound; the process still exits within 15 s.
//   T16          two prompts in one stdin write: one reaches the harness, the other is -32602; the cancel hits the first run's token; session B holds none of A's history.
import { makeDeps } from './helpers.mjs'; // first: sets a short TMPDIR (unix socket paths)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fakeHarness, homeAndProject, init, open, runOf, fixture, prompt, startServer, recordedHealth, heartbeatAt,
} from './acp-serve-helpers.mjs';
import { harnessPaths } from '../src/harness.mjs';

void makeDeps; // imported for its side effect (the short TMPDIR)

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'scarloop.mjs');

const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

async function until(cond, ms = 5000, what = () => '') {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms: ' + what());
    await settle(10);
  }
}

const RECORDED_RUN = () => fixture('verified').events.find((e) => e.type === 'run');
const RECORDED_STEP = () => fixture('verified').events.find((e) => e.type === 'step');
const RECORDED_TOKEN = () => RECORDED_RUN().cancelToken;

// A socket-level fake harness on harnessPaths(scarloopHome).socket. `log` is what it saw, in order, each with Date.now().
// onCancel: 'end' (the recorded 'cancelled' result, then the response ends), 'end500' (transform: a run that fails after
// the cancel, answered as harness.mjs answers a thrown run), 'stuck' (the held response stays open).
async function sockHarness(scarloopHome, t, { onCancel }) {
  const socket = harnessPaths(scarloopHome).socket;
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const log = [];
  const held = [];
  const readBody = (req) => new Promise((resolveBody) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
      resolveBody(parsed);
    });
  });
  const json = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/health') {
      req.resume();
      // Recorded READY with a heartbeat at the real clock: the spawned bin uses Date.now.
      return json(res, 200, heartbeatAt(recordedHealth('READY'), Date.now()).body);
    }
    if (req.method === 'POST' && req.url === '/v1/agent-runs') {
      const body = await readBody(req);
      log.push({ what: 'body', body, at: Date.now() });
      res.on('close', () => log.push({ what: 'close', at: Date.now() }));
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify(RECORDED_RUN()) + '\n');
      res.write(JSON.stringify(RECORDED_STEP()) + '\n');
      held.push(res);
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/agent-runs/cancel') {
      const body = await readBody(req);
      log.push({ what: 'cancel', body, at: Date.now() });
      json(res, 200, { cancelled: true });
      const run = held.shift();
      if (!run) return;
      if (onCancel === 'end') {
        const c = fixture('cancelled');
        run.end(JSON.stringify({ type: 'result', status: c.status, body: c.body }) + '\n');
      } else if (onCancel === 'end500') {
        run.end(JSON.stringify({ type: 'result', status: 500, body: { error: 'the run failed inside the harness' } }) + '\n');
      } // 'stuck': left open
      return;
    }
    req.resume();
    return json(res, 404, {});
  });
  await new Promise((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(socket, resolveListen); });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { log };
}

// The real bin as an editor starts it. out: stdout lines (parsed; a non-JSON line kept as { notJson }), in order.
function spawnServe(t, homeDir, scarloopHome) {
  const child = spawn(process.execPath, [BIN, 'acp', 'serve'], {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir, SCARLOOP_HOME: scarloopHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = [];
  let stdoutRaw = '';
  let stderr = '';
  let buf = '';
  let exit = null;
  const exitWaiters = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    stdoutRaw += d;
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line === '') continue;
      try { out.push(JSON.parse(line)); } catch { out.push({ notJson: line }); }
    }
  });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code, signal) => {
    exit = { code, signal, at: Date.now() };
    for (const w of exitWaiters.splice(0)) w();
  });
  t.after(() => { if (exit === null) child.kill('SIGKILL'); });

  const show = () => '\nstdout:\n' + stdoutRaw.slice(-6000) + '\nstderr:\n' + stderr.slice(-4000);

  function waitFor(pred, ms = 10000) {
    return new Promise((resolveWait, rejectWait) => {
      const started = Date.now();
      const tick = () => {
        const hit = out.find(pred);
        if (hit) return resolveWait(hit);
        if (Date.now() - started > ms) return rejectWait(new Error('timed out after ' + ms + ' ms' + show()));
        setTimeout(tick, 5);
      };
      tick();
    });
  }

  // Resolves { code, signal, at } when the process has exited; rejects after ms with the output (and kills it then).
  function exited(ms = 15000) {
    if (exit) return Promise.resolve(exit);
    return new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectExit(new Error('acp serve did not exit in ' + ms + ' ms' + show()));
      }, ms);
      exitWaiters.push(() => { clearTimeout(timer); resolveExit(exit); });
      child.once('error', (e) => { clearTimeout(timer); rejectExit(e); });
    });
  }

  return {
    child,
    out,
    show,
    send: (obj) => child.stdin.write(JSON.stringify(obj) + '\n'),
    waitFor,
    reply: (id, ms) => waitFor((m) => m && m.id === id && !m.method, ms),
    exited,
  };
}

// initialize, session/new { cwd: proj }, session/prompt (id 3); returns the sessionId once the step card is on stdout.
async function openAndPrompt(s, proj) {
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'spawn-editor' } } });
  const i = await s.reply(1);
  assert.equal(i.result?.protocolVersion, 1, JSON.stringify(i) + s.show());
  s.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: proj, mcpServers: [] } });
  const n = await s.reply(2);
  const sessionId = n.result?.sessionId;
  assert.equal(typeof sessionId, 'string', JSON.stringify(n) + s.show());
  s.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'read the readme' }] } });
  await s.waitFor((m) => m?.method === 'session/update' && m.params?.sessionId === sessionId
    && typeof m.params.update?.sessionUpdate === 'string' && m.params.update.sessionUpdate.startsWith('tool_call'));
  return sessionId;
}

const isReply = (id) => (m) => m && m.id === id && !m.method;

test('T12-spawned: session/cancel mid-turn posts one cancel with that run\'s token; every update comes before the reply; the reply is cancelled even when the run ends 500', async (t) => {
  const { homeDir, proj } = homeAndProject();
  const scarloopHome = join(homeDir, 'qh');
  const h = await sockHarness(scarloopHome, t, { onCancel: 'end500' });
  const s = spawnServe(t, homeDir, scarloopHome);
  const sessionId = await openAndPrompt(s, proj);

  s.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  const r = await s.reply(3);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r) + s.show());

  s.child.stdin.end();
  const { code } = await s.exited(15000);
  assert.equal(code, 0, s.show());

  const cancels = h.log.filter((e) => e.what === 'cancel');
  assert.equal(cancels.length, 1, JSON.stringify(h.log));
  assert.equal(cancels[0].body?.cancelToken, RECORDED_TOKEN(), JSON.stringify(h.log));

  const replyAt = s.out.findIndex(isReply(3));
  s.out.forEach((m, i) => {
    if (m?.method === 'session/update' && m.params?.sessionId === sessionId) {
      assert.ok(i < replyAt, 'a session/update came after the prompt reply: ' + JSON.stringify(m) + s.show());
    }
  });
});

test('T20: stdin closed mid-run: the harness sees the body without sessionId, then the cancel, then the socket close; the process exits within 15 s', async (t) => {
  const { homeDir, proj } = homeAndProject();
  const scarloopHome = join(homeDir, 'qh');
  const h = await sockHarness(scarloopHome, t, { onCancel: 'end' });
  const s = spawnServe(t, homeDir, scarloopHome);
  await openAndPrompt(s, proj);
  await until(() => h.log.some((e) => e.what === 'body'), 5000, () => JSON.stringify(h.log));

  const t0 = Date.now();
  s.child.stdin.end();
  const { code, at } = await s.exited(15000);
  await until(() => h.log.some((e) => e.what === 'close'), 2000, () => JSON.stringify(h.log));
  const show = JSON.stringify(h.log) + s.show();

  const body = h.log.find((e) => e.what === 'body').body;
  assert.ok(!Object.hasOwn(body, 'sessionId'), 'the run body carries a sessionId: ' + show);
  assert.equal(body.entry, 'acp-server', show);
  assert.equal(body.mode, 'ask', show);

  const order = h.log.map((e) => e.what);
  assert.deepEqual(order, ['body', 'cancel', 'close'], show);
  assert.equal(h.log[1].body?.cancelToken, RECORDED_TOKEN(), show);

  assert.equal(code, 0, show);
  assert.ok(at - t0 < 15000, 'exited ' + (at - t0) + ' ms after stdin end');
  const r = s.out.find(isReply(3));
  if (r) assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r) + show);
  for (const m of s.out) assert.equal(m?.jsonrpc, '2.0', 'not JSON-RPC 2.0 on stdout: ' + JSON.stringify(m));
});

test('T20-stuck: a run that ignores the cancel has its stream closed after the 10 s bound; the process still exits within 15 s', { timeout: 40000 }, async (t) => {
  const { homeDir, proj } = homeAndProject();
  const scarloopHome = join(homeDir, 'qh');
  const h = await sockHarness(scarloopHome, t, { onCancel: 'stuck' });
  const s = spawnServe(t, homeDir, scarloopHome);
  await openAndPrompt(s, proj);
  await until(() => h.log.some((e) => e.what === 'body'), 5000, () => JSON.stringify(h.log));

  const t0 = Date.now();
  s.child.stdin.end();
  const { code, at } = await s.exited(15000);
  await until(() => h.log.some((e) => e.what === 'close'), 2000, () => JSON.stringify(h.log));
  const show = JSON.stringify(h.log) + s.show();

  const cancelAt = h.log.findIndex((e) => e.what === 'cancel');
  const closeAt = h.log.findIndex((e) => e.what === 'close');
  assert.ok(cancelAt !== -1 && closeAt > cancelAt, 'cancel before close: ' + show);
  assert.equal(h.log[cancelAt].body?.cancelToken, RECORDED_TOKEN(), show);
  const waited = h.log[closeAt].at - h.log[cancelAt].at;
  assert.ok(waited >= 9000, 'the stream closed ' + waited + ' ms after the cancel (the server must wait with it open): ' + show);
  assert.ok(at - t0 < 15000, 'exited ' + (at - t0) + ' ms after stdin end');
  assert.equal(code, 0, show);
});

test('T16: two prompts in ONE stdin write: one reaches the harness, the other is -32602; a cancel hits the first run\'s token; session B holds none of A\'s history', async () => {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ runs: [runOf('verified', { hold: true }), runOf('verified')] });
  const c = startServer({ harness: f.harness, homeDir });
  await init(c);
  const a = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;
  const b = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;
  assert.equal(typeof a, 'string');
  assert.equal(typeof b, 'string');

  const line = (id, text) => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: a, prompt: [{ type: 'text', text }] } }) + '\n';
  c.sendRaw(line(11, 'alpha one') + line(12, 'alpha two'));

  const second = await c.reply(12);
  assert.equal(second.error?.code, -32602, JSON.stringify(second));
  await c.waitFor((m) => m.method === 'session/update' && m.params.sessionId === a && String(m.params.update?.sessionUpdate).startsWith('tool_call'));
  await settle();
  assert.equal(f.bodies.length, 1, JSON.stringify(f.bodies));
  assert.ok(!c.out.some((m) => m.id === 11 && !m.method), 'prompt 11 answered before its run ended: ' + JSON.stringify(c.out));

  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a } });
  const first = await c.reply(11);
  assert.equal(first.result?.stopReason, 'cancelled', JSON.stringify(first));
  assert.deepEqual(f.cancels, [RECORDED_TOKEN()]);

  const pb = prompt(c, b, 'beta');
  const rb = await c.reply(pb);
  assert.ok(rb.result, JSON.stringify(rb));
  assert.equal(f.bodies.length, 2, JSON.stringify(f.bodies));
  assert.ok(!String(f.bodies[1].prompt).includes('alpha'), 'session B carries A\'s text: ' + JSON.stringify(f.bodies[1]));
  assert.deepEqual(f.bodies[1].priorRunIds, []);

  c.end();
  await c.done;
});
