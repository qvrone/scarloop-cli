// Shared by every `scarloop acp serve` test file. A fake harness that replays the runs recorded from the real harness
// (test/fixtures/acp-serve-results.json) and a server on in-memory streams. No live model, no socket.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveAcp } from '../src/acp-server.mjs';

// Every harness value here is RECORDED (test/tools/record-acp-serve-fixtures.mjs). A value the harness cannot be made to
// produce is built from a recorded one by a named transform below, whose name says what it changes; a transformed run
// carries `transform`: why it is not recorded. Nothing here is hand-typed as if the harness had said it.
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/acp-serve-results.json', import.meta.url), 'utf8'));
const CASES = FIXTURE.cases;
const HEALTH = FIXTURE.health;

// A deep copy of one recorded GET /v1/health answer: { status, body }. States: READY, STALE, AUDIT_FAILED, SIGNED_OUT.
export function recordedHealth(state) {
  if (!Object.hasOwn(HEALTH, state)) throw new Error('no recorded health ' + state);
  return structuredClone(HEALTH[state]);
}

export const READY = recordedHealth('READY');
export const STALE = recordedHealth('STALE');
// The server's clock in tests: the recorded READY heartbeat, so recorded READY is fresh (0 ms old).
export const NOW = READY.body.lastHeartbeatOkAt;

// Transform: a copy of a health answer whose heartbeat time is `at` (deleted when at is null).
export function heartbeatAt(h, at) {
  const copy = structuredClone(h);
  if (at === null) delete copy.body.lastHeartbeatOkAt;
  else copy.body.lastHeartbeatOkAt = at;
  return copy;
}

// Transform: a copy of a health answer whose heartbeat is `ms` old at NOW (no heartbeat time at all when ms is null).
export function heartbeatAged(h, ms) {
  return heartbeatAt(h, ms === null ? null : NOW - ms);
}

// Transform: a copy of a health answer with another state (a state the harness does not have today).
export function healthWithState(h, state) {
  const copy = structuredClone(h);
  copy.body.state = state;
  return copy;
}

// Transform: a copy of a health answer with another HTTP status (a harness that answers health with an error).
export function healthWithStatus(h, status) {
  const copy = structuredClone(h);
  copy.status = status;
  return copy;
}

// Not a harness value: what harness-client.mjs harnessRequest resolves when no harness answers on the socket.
export function noHarnessAnswer() {
  return { status: 0, body: {} };
}

// A fresh home folder (real path) with one project in it.
export function homeAndProject() {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-acp-serve-')));
  const proj = join(homeDir, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'README.md'), 'hello\n');
  writeFileSync(join(proj, 'src', 'a.js'), 'export const a = 1;\n');
  return { homeDir, proj };
}

// A deep copy of one recorded case: { status, body, events }.
export function fixture(name) {
  if (!Object.hasOwn(CASES, name)) throw new Error('no recorded case ' + name);
  return structuredClone(CASES[name]);
}

// One scripted run for the fake harness: the recorded events, the recorded result (body fields can be overridden), and
// hold = true keeps the run open after its events until a cancel for its token arrives. stuck = true keeps it open
// after its events until the stream's signal aborts, whatever cancel arrives (a run that never ends). raw = true hands
// each event to the server as it is (no structuredClone): for an event the clone cannot copy, such as one with a
// getter that throws. waitAsks = true plays the harness's own wait on a question: after it emits an `ask` event the
// run waits until an answer POST whose body.id equals that event's id has arrived (at any time before, too), or a
// cancel for the run's token arrives, or the stream's signal aborts (then it resolves { status: 0 } and counts
// stats.aborts, as everywhere). Then it goes on with the next events. Without it the events after an ask follow at
// once (the run never waits for one).
export function runOf(name, { body: overrides = {}, status, hold = false, stuck = false, raw = false, waitAsks = false } = {}) {
  const f = fixture(name);
  return { events: f.events, result: { status: status ?? f.status, body: { ...f.body, ...overrides } }, hold, stuck, raw, waitAsks };
}

// Transform: the recorded case `name` with result body fields patched (a patch key set to undefined is deleted from the
// body). `why` says why the row is not recorded; it is kept on the run as `transform`.
export function withBody(name, patch, why, opts = {}) {
  if (typeof why !== 'string' || why === '') throw new Error('withBody needs a why');
  const run = runOf(name, { ...opts, body: patch });
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete run.result.body[k];
  run.transform = why;
  return run;
}

// Transform: the recorded case `name` (its events) with its whole result replaced by { status, body }. `why` as withBody.
export function withResult(name, { status, body }, why, opts = {}) {
  if (typeof why !== 'string' || why === '') throw new Error('withResult needs a why');
  const run = runOf(name, opts);
  run.result = { status, body: structuredClone(body) };
  run.transform = why;
  return run;
}

// cancelStatus / answerStatus: the HTTP status the cancel / answer POST is answered with (200 unless given; a cancel
// is still taken, and an answer still kept in `answers`, whatever the status). cancelDelayMs / answerDelayMs: a wait
// before the POST is handled; with an answer delay the answer is kept in `answers` only after the wait (0: no wait at
// all). stream(path, body, onEvent, ms, opts): `streamOpts` keeps every opts it was given (in call order).
// opts.signal: while the run waits in before(), between events, while held (hold) or stuck, an abort of the signal
// wins: the stream resolves { status: 0, body: {} } (what harness-client.mjs harnessStream resolves for a closed
// stream) and `stats.aborts` counts it. A signal already aborted wins at the first wait; with no signal nothing aborts
// (a stuck run then never ends). `stats` is one object kept by reference, so a spread copy of the return value still
// sees its updates. answerStatus may also be a function (body, n) → status, n the 1-based count of answers so far
// (this one included). answerHold: an optional function (body, n) returning a promise, awaited after the answer is
// kept in `answers` and a run waiting on it (waitAsks) is released, and BEFORE the status is returned: the harness has
// taken the answer and the run goes on, but the server has not yet heard back.
export function fakeHarness({ health = READY, runs = [], cancelStatus = 200, answerStatus = 200, cancelDelayMs = 0, answerDelayMs = 0, answerHold } = {}) {
  const requests = [];
  const bodies = [];
  const cancels = [];
  const answers = [];
  const streamOpts = [];
  const stats = { aborts: 0 };
  const cancelled = new Set();
  const waiting = new Map();
  // waitAsks: the ask ids already answered, and the runs waiting on an answer (by ask id) or on a cancel (by token).
  const answeredIds = new Set();
  const answerWaiters = new Map();
  const cancelWaiters = new Map();
  const waitOn = (map, key) => new Promise((resolve) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(resolve);
  });
  const wake = (map, key) => {
    const list = map.get(key);
    if (!list) return;
    map.delete(key);
    for (const resolve of list) resolve();
  };

  // A health function (or list entry) may give a promise: it is awaited before the answer is copied.
  async function healthNow() {
    let h;
    if (typeof health === 'function') h = health();
    else if (Array.isArray(health)) h = health.length > 1 ? health.shift() : health[0];
    else h = health;
    return structuredClone(await h);
  }

  async function request(method, path, body, ms) {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/v1/health') return healthNow();
    if (method === 'POST' && path === '/v1/agent-runs/cancel') {
      if (cancelDelayMs > 0) await new Promise((r) => setTimeout(r, cancelDelayMs));
      const token = body?.cancelToken;
      cancels.push(token);
      cancelled.add(token);
      const release = waiting.get(token);
      if (release) { waiting.delete(token); release(); }
      wake(cancelWaiters, token);
      return { status: cancelStatus, body: {} };
    }
    if (method === 'POST' && path === '/v1/agent-runs/answer') {
      if (answerDelayMs > 0) await new Promise((r) => setTimeout(r, answerDelayMs));
      answers.push(body);
      const n = answers.length;
      answeredIds.add(body?.id);
      wake(answerWaiters, body?.id);
      if (typeof answerHold === 'function') await answerHold(body, n);
      return { status: typeof answerStatus === 'function' ? answerStatus(body, n) : answerStatus, body: {} };
    }
    return { status: 404, body: {} };
  }

  async function stream(path, body, onEvent, ms, opts = {}) {
    bodies.push(body);
    streamOpts.push(opts);
    const signal = opts?.signal;
    const ABORTED = Symbol('aborted');
    const aborted = new Promise((resolve) => {
      if (!signal) return; // never
      if (signal.aborted) return resolve(ABORTED);
      signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
    });
    const closed = () => {
      stats.aborts += 1;
      return { status: 0, body: {} };
    };
    const run = runs.length ? runs.shift() : runOf('no_effects');
    const token = run.events.find((e) => e.type === 'run')?.cancelToken;
    if (typeof run.before === 'function') {
      if (await Promise.race([run.before(), aborted]) === ABORTED) return closed();
    }
    for (const e of run.events) {
      if (await Promise.race([new Promise(setImmediate), aborted]) === ABORTED) return closed();
      await onEvent(run.raw ? e : structuredClone(e));
      // waitAsks: the harness waits on its question until an answer for this ask id, a cancel, or the stream closing.
      if (run.waitAsks && e.type === 'ask' && !answeredIds.has(e.id) && !cancelled.has(token)) {
        const got = await Promise.race([waitOn(answerWaiters, e.id), waitOn(cancelWaiters, token), aborted]);
        if (got === ABORTED) return closed();
      }
    }
    if (run.stuck) {
      await aborted; // a cancel does not end it
      return closed();
    }
    if (run.hold) {
      if (!cancelled.has(token)) {
        const held = new Promise((resolve) => waiting.set(token, resolve));
        if (await Promise.race([held, aborted]) === ABORTED) return closed();
      }
    }
    return structuredClone(run.result);
  }

  return { harness: { request, stream }, requests, bodies, cancels, answers, stats, streamOpts };
}

// log: an extra log function called after each line is kept in `logs` (it may throw). `sent` holds every string the
// server wrote, taken in the write call itself (before any stream tick); `input` is the server's input stream.
// shutdownMs: passed to serveAcp only when given.
export function startServer({ harness, auto = false, homeDir, now = () => NOW, scarloopHome, sessions, log, shutdownMs }) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  const out = [];
  const raw = [];
  const logs = [];
  const sent = [];
  const write = output.write.bind(output);
  output.write = (chunk, ...rest) => {
    sent.push(String(chunk));
    return write(chunk, ...rest);
  };
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      raw.push(line);
      try { out.push(JSON.parse(line)); } catch { out.push({ notJson: line }); }
    }
  });
  const keep = (t) => {
    logs.push(t);
    if (log) log(t);
  };
  const opts = { input, output, log: keep, harness, version: '9.9.9', auto, homeDir, now };
  if (scarloopHome !== undefined) opts.scarloopHome = scarloopHome;
  if (sessions !== undefined) opts.sessions = sessions;
  if (shutdownMs !== undefined) opts.shutdownMs = shutdownMs;
  const done = serveAcp(opts);

  function waitFor(pred, ms = 3000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        const hit = out.find(pred);
        if (hit) return resolve(hit);
        if (Date.now() - started > ms) return reject(new Error('timed out; stdout so far:\n' + JSON.stringify(out, null, 1)));
        setTimeout(tick, 5);
      };
      tick();
    });
  }

  return {
    send: (obj) => input.write(JSON.stringify(obj) + '\n'),
    sendRaw: (text) => input.write(text),
    input,
    out,
    raw,
    sent,
    logs,
    waitFor,
    reply: (id) => waitFor((m) => m.id === id && !m.method),
    updates: (sessionId) => out.filter((m) => m.method === 'session/update' && m.params.sessionId === sessionId).map((m) => m.params.update),
    end: () => input.end(),
    done,
  };
}

export async function init(c) {
  c.send({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'test-editor' } } });
  return c.reply('i');
}

let openId = 1_000_000;
export async function open(c, params) {
  const id = ++openId;
  c.send({ jsonrpc: '2.0', id, method: 'session/new', params });
  return c.reply(id);
}

// A run like runOf (every runOf option, waitAsks too), with its events replaced (events) and/or a function awaited before
// the first event is emitted (before).
export function runWith(name, { events, before, ...opts } = {}) {
  const run = runOf(name, opts);
  if (events) run.events = events;
  if (before) run.before = before;
  return run;
}

// A copy of the i-th 'step' event of a recorded case with patch applied (a patch key set to undefined hides that field).
export function stepOf(name, i, patch = {}) {
  const steps = fixture(name).events.filter((e) => e.type === 'step');
  if (!steps[i]) throw new Error('no step ' + i + ' in recorded case ' + name);
  return { ...steps[i], ...patch };
}

// Send one session/prompt with a single text block; returns the request id.
let promptId = 2_000_000;
export function prompt(c, sessionId, text, id = ++promptId) {
  c.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
  return id;
}

// The agent_message_chunk updates of one session: { messageId, text }.
export function messages(c, sessionId) {
  return c.updates(sessionId)
    .filter((u) => u.sessionUpdate === 'agent_message_chunk')
    .map((u) => ({ messageId: u.messageId, text: u.content?.text }));
}

// ---- the editor side of session/request_permission ------------------------------------------------------ The result
// shapes an ACP client answers with (src/acp-client.mjs pickOption and its request_permission handler): a selected
// option by its optionId, or cancelled. Frozen: a test never changes the shared copy.
const frozen = (o) => Object.freeze({ outcome: Object.freeze({ ...o }) });
export const ALLOW = frozen({ outcome: 'selected', optionId: 'allow' });
export const REJECT = frozen({ outcome: 'selected', optionId: 'reject' });
export const CANCELLED = frozen({ outcome: 'cancelled' });

// The session/request_permission requests the server sent (a method and an id), in order.
export function permissionRequests(c) {
  return c.out.filter((m) => m.method === 'session/request_permission' && Object.hasOwn(m, 'id'));
}

// Answer one server request as the editor: a JSON-RPC response with the request's id and `result` (any value; null too).
export function replyTo(c, request, result) {
  c.send({ jsonrpc: '2.0', id: request.id, result });
}

// Answer one server request as the editor with a JSON-RPC error.
export function replyError(c, request, code, message) {
  c.send({ jsonrpc: '2.0', id: request.id, error: { code, message } });
}

// A barrier instead of a timed wait: sends the request { id: 'flush-' + n, method: '_scarloop/flush' } and resolves with
// its reply (the server answers it -32601: no such method). Why that proves every earlier line was handled: the server
// reads its input in order and handles each line before the next one; a client reply (an answer to request_permission)
// is handled synchronously when its line is read, and the answer POST it makes is started in that same call (the fake
// harness keeps it in `answers` at once when there is no answerDelayMs); a notification (session/cancel,
// $/cancel_request) is handled, and its cancel POST started, the same way. So once the flush reply is back, every line
// sent before it was handled and what it posted is recorded. A flush reply is the only frame it adds to c.out (its id
// starts with 'flush-'; no log line). It does NOT wait for work the server does after an await (a harness reply, the
// end of a run): wait for that by its own sign.
let flushId = 0;
export function flush(c) {
  const id = 'flush-' + (++flushId);
  c.send({ jsonrpc: '2.0', id, method: '_scarloop/flush', params: {} });
  return c.reply(id);
}

// The requestIds of the $/cancel_request notifications the server sent (a withdrawn question), in order.
export function withdrawals(c) {
  return c.out
    .filter((m) => m.method === '$/cancel_request' && !Object.hasOwn(m, 'id'))
    .map((m) => m.params?.requestId);
}
