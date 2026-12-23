// `scarloop acp serve`: code review round 1, written before the fixes. Each test names the finding it holds (M = major,
// m = minor) and the contract line:
//   C1 M1  recorded STALE health opens the session; every turn runs with the stale note first.
//   C2 M2  a 200 result whose runId is not a non-empty string is -32603 with no verdict.
//   C3 m1  a cancel or close during the turn's health check replies cancelled and starts no run.
//   C4 m3  harnessStream(..., { allEvents: true }) passes every event but `result`; cli passes it for acp serve.
//   C5 m4  a location is omitted when its path is not already safe text.
//   C6 m6  session/new refuses what projectDirOf refuses (moved into acp-shared.mjs), before any health request.
//   C7 m7  history and run ids are bounded; a non-finite id is -32600; serveAcp says why it stopped; the bin exits 2
//          on an oversize line.
// Review rows of S2b (written before the fixes):
//   S2a-1          a result that could change files after a stale check says the sign-in became fresh.
//   S2a-1-truthy   a writable that is truthy but not true (1) after a stale check does not say the sign-in became fresh.
//   S2a-2          a throw inside the turn is answered -32603 before a waiting session/close is answered.
//   S2a-4a         a notification other than session/cancel that names a live session does not cancel its turn.
//   S2a-4b         only writable === false says the turn could not change files.
//   S2a-4c         a turn whose run failed keeps the person's text in the history (and m6 refuses ~/.config/gcloud).
//   S2a-5          a JSON null, a number or a string line in the stream is skipped and the events around it arrive.
//   S2a-m2         at input end a turn whose cancel fails and whose run never ends gets its stream closed after the bound.
//   S2a-m2-client  harnessStream closes its request when its signal aborts.
//   S2a-m2-cli     acp serve passes the turn signal to harnessStream.
// Code review round 1 of S2b (written before the fixes):
//   m5             a non-200 health answer is -32603 'not ready', whatever state its body names (STALE, SIGNED_OUT, AUDIT_FAILED).
//   m6             a cancel the harness does not take (non-200, or the POST throws) closes the turn's stream: the prompt replies cancelled.
// Harness values come from the recording (test/fixtures/acp-serve-results.json) or a named transform of it.
import { makeDeps } from './helpers.mjs'; // first: sets a short TMPDIR (unix socket paths)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fakeHarness, homeAndProject, init, open, runOf, runWith, fixture, stepOf, prompt, messages, startServer,
  recordedHealth, withBody, withResult, heartbeatAt, healthWithStatus, permissionRequests, replyTo, REJECT,
} from './acp-serve-helpers.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { ACP_SERVER_ENTRY, MAX_BODY_BYTES, MAX_LINE_BYTES } from '../src/acp-server.mjs';
import { main } from '../src/cli.mjs';
import { harnessPaths } from '../src/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');
const BIN = join(HERE, '..', 'bin', 'scarloop.mjs');
const RLO = String.fromCharCode(0x202e); // a bidi override, written by code point so this file holds none

const settle = () => new Promise((r) => setTimeout(r, 30));

async function until(cond, ms = 3000, what = '') {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms' + (what ? ': ' + what() : ''));
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function within(p, ms, what = 'not done') {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' (bound ' + ms + ' ms)')), ms); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}

// Own fake harness, own server, own home and project; initialized; one session open with cwd proj unless session false.
// wrap(harness) may give the server a harness that changes some calls of the fake (one that throws, say). fake: more
// fakeHarness options (cancelStatus, answerDelayMs...). shutdownMs: passed to serveAcp only when given.
async function setup({ health = () => recordedHealth('READY'), runs = [], scarloopHome, sessions, session = true, wrap, fake = {}, shutdownMs } = {}, t) {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ health, runs, ...fake });
  const c = startServer({ harness: wrap ? wrap(f.harness) : f.harness, homeDir, scarloopHome, sessions, shutdownMs });
  t.after(() => c.end());
  await init(c);
  if (!session) return { ...f, c, homeDir, proj };
  const opened = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  return { ...f, c, homeDir, proj, sessionId: opened.result.sessionId };
}

const ask = (c, sessionId, text) => c.reply(prompt(c, sessionId, text));
const healthCalls = (f) => f.requests.filter((r) => r.method === 'GET' && r.path === '/v1/health').length;
const updatesSince = (c, sessionId, start = 0) =>
  c.out.slice(start).filter((m) => m.method === 'session/update' && m.params.sessionId === sessionId).map((m) => m.params.update);
const verdictCards = (us) => us.filter((u) => u.sessionUpdate === 'tool_call' && String(u.toolCallId).startsWith('verdict-'));
const verdictMessages = (us) => us.filter((u) => u.sessionUpdate === 'agent_message_chunk' && String(u.messageId).startsWith('verdict-'));

// r3: the editor's words (literal here, not the code's constants).
const STALE_NOTE_R3 = "Scarloop's sign-in is not fresh right now: changes wait until it is. If this computer is offline that happens by itself when it is back; if it stays like this, run `scarloop login`.";
const REFUSED_NOT_FRESH_R3 = 'some changes were refused: the sign-in was not fresh (see the steps)';

let reqId = 5_000_000;
const req = (method, params, rid = ++reqId) => ({ jsonrpc: '2.0', id: rid, method, params });


test('M1: a STALE harness (recorded) opens the session and runs the turn read-only, the note first', async (t) => {
  const { c, sessionId } = await setup({ health: () => recordedHealth('STALE'), runs: [runOf('stale_write')] }, t);
  const start = c.out.length;
  const reply = await ask(c, sessionId, 'write a');
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  assert.equal(reply.result?.stopReason, 'end_turn', JSON.stringify(reply));
  const us = updatesSince(c, sessionId, start);
  assert.equal(us[0]?.sessionUpdate, 'agent_message_chunk', JSON.stringify(us[0]));
  assert.equal(us[0].content.text, STALE_NOTE_R3); // r3: the note's exact words
  const runId = fixture('stale_write').body.runId;
  const verdict = us.find((u) => u.sessionUpdate === 'agent_message_chunk' && u.messageId === 'verdict-' + runId);
  assert.ok(verdict, JSON.stringify(us));
  // r3: the recorded step DENIED gateway.SESSION_NOT_FRESH is what the verdict follows (not writable).
  assert.ok(verdict.content.text.split('\n').includes(REFUSED_NOT_FRESH_R3), verdict.content.text);
  assert.doesNotMatch(verdict.content.text, /could not change files|read-only|sign in again/, verdict.content.text);
});

test('M2: a 200 result without a usable runId fails loud', async (t) => {
  const cases = [
    [withBody('verified', { runId: undefined }, 'a 200 with no runId: the harness always sends one'), null],
    [withBody('verified', { runId: 42 }, 'a 200 with a number runId: the harness always sends a string'), 42],
    [withBody('verified', { runId: '' }, 'a 200 with an empty runId: the harness always sends a uuid'), ''],
  ];
  const { c, sessionId } = await setup({ runs: cases.map((x) => x[0]) }, t);
  for (const [, sent] of cases) {
    const start = c.out.length;
    const r = await ask(c, sessionId, 'write a');
    const label = JSON.stringify(sent);
    assert.equal(r.error?.code, -32603, label + ': ' + JSON.stringify(r));
    assert.ok(Object.hasOwn(r.error.data?.scarloop ?? {}, 'runId'), label + ': ' + JSON.stringify(r.error));
    assert.equal(r.error.data.scarloop.runId, sent, label + ': ' + JSON.stringify(r.error));
    await settle();
    const us = updatesSince(c, sessionId, start);
    assert.deepEqual(verdictCards(us), [], label);
    assert.deepEqual(verdictMessages(us), [], label);
  }
});

test('m1: a cancel during the health check replies cancelled and starts no run', async (t) => {
  // The session/new health answers at once; the prompt's health waits for the gate, opened only after the cancel.
  function gated() {
    let release;
    const gate = new Promise((r) => { release = r; });
    let n = 0;
    const health = () => (++n === 1 ? recordedHealth('READY') : gate.then(() => recordedHealth('READY')));
    return { health, release: () => release() };
  }

  // session/cancel
  const a = gated();
  const s1 = await setup({ health: a.health, runs: [runOf('verified')] }, t);
  const p1 = prompt(s1.c, s1.sessionId, 'write a');
  await until(() => healthCalls(s1) === 2);
  s1.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: s1.sessionId } });
  await settle();
  a.release();
  const r1 = await s1.c.reply(p1);
  assert.equal(r1.result?.stopReason, 'cancelled', JSON.stringify(r1));
  await settle();
  assert.equal(s1.bodies.length, 0, 'a run was started: ' + JSON.stringify(s1.bodies));

  // session/close
  const b = gated();
  const s2 = await setup({ health: b.health, runs: [runOf('verified')] }, t);
  const p2 = prompt(s2.c, s2.sessionId, 'write a');
  await until(() => healthCalls(s2) === 2);
  const close = req('session/close', { sessionId: s2.sessionId });
  s2.c.send(close);
  await settle();
  b.release();
  const r2 = await s2.c.reply(p2);
  assert.equal(r2.result?.stopReason, 'cancelled', JSON.stringify(r2));
  const closed = await s2.c.reply(close.id);
  assert.deepEqual(closed.result, {});
  assert.ok(s2.c.out.indexOf(r2) < s2.c.out.indexOf(closed), 'close replied before the prompt');
  await settle();
  assert.equal(s2.bodies.length, 0, 'a run was started: ' + JSON.stringify(s2.bodies));
});

// Transform: the recorded events with one event of a type no view knows put before the first text line (a harness
// newer than this view; the recorder's harness has no such event).
function withNewEventBeforeText(events) {
  const i = events.findIndex((e) => e.type === 'text');
  const at = i === -1 ? events.length : i;
  return [...events.slice(0, at), { type: 'brand_new_event', x: 1 }, ...events.slice(at)];
}

// A node:http server on a unix socket: GET /v1/health is recorded READY; POST /v1/agent-runs streams the recorded
// verified events (with the new event) and then the recorded verified result.
async function streamServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'q3-'));
  const sock = join(dir, 'h.sock');
  const verified = fixture('verified');
  const server = createServer((rq, res) => {
    rq.resume();
    rq.on('end', () => {
      if (rq.method === 'GET' && rq.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(recordedHealth('READY').body));
        return;
      }
      if (rq.method === 'POST' && rq.url === '/v1/agent-runs') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        for (const e of withNewEventBeforeText(verified.events)) res.write(JSON.stringify(e) + '\n');
        res.end(JSON.stringify({ type: 'result', status: verified.status, body: verified.body }) + '\n');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(sock, ok); });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return sock;
}

test('m3: a new event type reaches the server through the real harnessStream', async (t) => {
  const sock = await streamServer(t);
  const { homeDir, proj } = homeAndProject();
  const harness = {
    request: (m, p, b, ms) => harnessRequest(sock, m, p, b, ms),
    stream: (p, b, on, ms) => harnessStream(sock, p, b, on, ms, { allEvents: true }),
  };
  const c = startServer({ harness, homeDir });
  t.after(() => c.end());
  await init(c);
  const opened = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  const sessionId = opened.result.sessionId;
  const r = await ask(c, sessionId, 'write a');
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  assert.ok(c.logs.some((l) => String(l).includes('brand_new_event')), JSON.stringify(c.logs));
  const said = messages(c, sessionId).filter((m) => /did not show these Scarloop events: brand_new_event/.test(m.text));
  assert.equal(said.length, 1, JSON.stringify(messages(c, sessionId)));

  // Without the option the old allowlist holds: existing callers never see the new type.
  const seen = [];
  const plain = await harnessStream(sock, '/v1/agent-runs', { task: 'x' }, (e) => seen.push(e.type), 5000);
  assert.equal(plain.status, 200, JSON.stringify(plain).slice(0, 300));
  assert.ok(seen.includes('step'), JSON.stringify(seen)); // the same stream did arrive
  assert.ok(!seen.includes('brand_new_event'), JSON.stringify(seen));
});

test('m3-cli: acp serve passes allEvents', () => {
  const cli = readFileSync(join(SRC, 'cli.mjs'), 'utf8');
  const at = cli.indexOf('serveAcp(');
  assert.ok(at !== -1, 'cli.mjs never calls serveAcp(');
  // The `acp serve` branch: the code around its serveAcp( call.
  const branch = cli.slice(Math.max(0, at - 2000), at + 2000);
  // The options may go on after allEvents (the turn signal, S2a-m2)
  assert.match(branch, /harnessStream\([^;]*\{\s*allEvents:\s*true\s*[,}]/, 'the acp serve branch does not call harnessStream with { allEvents: true }');
  // And only there: every other harnessStream caller keeps the old allowlist.
  const all = [...cli.matchAll(/allEvents/g)].map((m) => m.index);
  for (const i of all) assert.ok(i >= Math.max(0, at - 2000) && i < at + 2000, 'allEvents used outside the acp serve branch at ' + i);
});

test('m4: a file name with a bidi override gets no location', async (t) => {
  const step = stepOf('verified', 0, { path: 'a' + RLO + 'b.txt' });
  const run = runWith('verified', { events: [fixture('verified').events.find((e) => e.type === 'run'), step] });
  const { c, sessionId } = await setup({ runs: [run] }, t);
  const r = await ask(c, sessionId, 'write it');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const cards = c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'q-' + step.callId);
  assert.equal(cards.length, 1, JSON.stringify(cards));
  assert.deepEqual(cards[0].locations, []);
});

test('m6: session/new refuses at once the folders the harness refuses', async (t) => {
  const { homeDir, proj } = homeAndProject();
  const scarloopHome = join(homeDir, 'qh-parent', 'qvhome');
  mkdirSync(scarloopHome, { recursive: true });
  const refused = ['.scarloop', '.ssh', '.gnupg', '.aws', 'Library', join('.config', 'gcloud')].map((d) => join(homeDir, d, 'x'));
  for (const d of refused) mkdirSync(d, { recursive: true });
  refused.push(join(homeDir, 'qh-parent')); // holds the harness home

  const f = fakeHarness({ health: () => recordedHealth('READY') });
  const c = startServer({ harness: f.harness, homeDir, scarloopHome });
  t.after(() => c.end());
  await init(c);
  for (const cwd of refused) {
    const r = await open(c, { cwd, mcpServers: [] });
    assert.equal(r.error?.code, -32602, cwd + ': ' + JSON.stringify(r));
  }
  assert.equal(healthCalls(f), 0, JSON.stringify(f.requests));
  const ok = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(ok.error, undefined, JSON.stringify(ok));
  assert.equal(typeof ok.result.sessionId, 'string');
});

test('m6-move: projectDirOf lives once, in acp-shared.mjs', async () => {
  const read = (name) => readFileSync(join(SRC, name), 'utf8');
  assert.ok(read('acp-shared.mjs').includes('export function projectDirOf('), 'acp-shared.mjs lacks projectDirOf');
  assert.ok(!read('harness.mjs').includes('export function projectDirOf('), 'harness.mjs still defines projectDirOf');
  const url = (name) => pathToFileURL(join(SRC, name)).href;
  const shared = await import(url('acp-shared.mjs'));
  const harness = await import(url('harness.mjs'));
  assert.equal(typeof shared.projectDirOf, 'function');
  assert.ok(harness.projectDirOf === shared.projectDirOf, 'harness.mjs projectDirOf is not the shared one');
});

test('m7-bounds: a session keeps only the last 3 texts and 10 run ids', async (t) => {
  const sessions = new Map();
  const runs = Array.from({ length: 14 }, () => runOf('verified'));
  const { c, sessionId } = await setup({ runs, sessions }, t);
  for (let i = 0; i < 14; i++) {
    const r = await ask(c, sessionId, 't' + i);
    assert.equal(r.error, undefined, JSON.stringify(r));
  }
  const s = sessions.get(sessionId);
  assert.ok(s, 'the sessions Map passed to serveAcp does not hold the session');
  assert.deepEqual(s.history, ['t11', 't12', 't13']);
  assert.equal(s.runIds.length, 10, JSON.stringify(s.runIds));
});

test('m7-id: a non-finite numeric id is -32600 with id null', async (t) => {
  // A fresh server, not yet initialized: the bad id comes on an initialize.
  const { homeDir } = homeAndProject();
  const f = fakeHarness({});
  const d = startServer({ harness: f.harness, homeDir });
  t.after(() => d.end());
  d.sendRaw('{"jsonrpc":"2.0","id":1e999,"method":"initialize","params":{}}\n');
  const r = await d.waitFor((m) => m.id === null && !m.method);
  assert.equal(r.error?.code, -32600, JSON.stringify(r));
  await settle();
  assert.ok(!d.out.some((m) => Object.hasOwn(m, 'result')), JSON.stringify(d.out));
  const first = await init(d); // it did not count as the initialize
  assert.equal(first.result?.protocolVersion, 1, JSON.stringify(first));
});

test('m7-exit: an oversize line ends serveAcp with line_too_long and the bin exits 2', async (t) => {
  const big = 'x'.repeat(5 * 1024 * 1024) + '\n';

  const { homeDir } = homeAndProject();
  const a = startServer({ harness: fakeHarness({}).harness, homeDir });
  t.after(() => a.end());
  a.sendRaw(big);
  assert.deepEqual(await within(a.done, 3000), { stoppedBy: 'line_too_long' });

  const b = startServer({ harness: fakeHarness({}).harness, homeDir });
  b.end();
  assert.deepEqual(await within(b.done, 3000), { stoppedBy: 'input_end' });

  // The real bin, T1's env; stdin is left open: the oversize line alone must end it.
  const child = spawn(process.execPath, [BIN, 'acp', 'serve'], {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir, SCARLOOP_HOME: join(homeDir, 'no-harness') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (x) => { stdout += x; });
  child.stderr.on('data', (x) => { stderr += x; });
  child.stdin.on('error', () => {}); // the bin may stop reading before the whole line is taken
  const exited = new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectExit(new Error('acp serve did not exit in 10 s; stdout:\n' + stdout.slice(0, 2000) + '\nstderr:\n' + stderr.slice(-2000)));
    }, 10_000);
    child.on('error', (e) => { clearTimeout(timer); rejectExit(e); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolveExit({ code, signal }); });
  });
  child.stdin.write(big);
  const { code, signal } = await exited;
  assert.equal(code, 2, JSON.stringify({ code, signal, stdout: stdout.slice(0, 2000), stderr: stderr.slice(-2000) }));
  assert.equal(stdout, '');
});

// ---------------------------------------------------------------------------------------------------------------------
// M3: one boundary test per guard in src/acp-server.mjs (the review deleted each and no test went red).

// The reply to request `id`; when none comes within ms the failure names the request and what was waited for.
async function answered(c, id, what, ms = 3000) {
  try {
    return await c.waitFor((m) => m.id === id && !m.method, ms);
  } catch (err) {
    throw new Error(what + ': no reply to request ' + JSON.stringify(id) + ' within ' + ms + ' ms; ' + String(err.message).slice(0, 2000));
  }
}
const sendReq = (c, method, params) => {
  const r = req(method, params);
  c.send(r);
  return r.id;
};
const askM3 = (c, sessionId, text, what) => answered(c, prompt(c, sessionId, text), what);
const hasLog = (c, text) => c.logs.some((l) => String(l).includes(text));
const logsSaid = (c) => () => 'logs: ' + JSON.stringify(c.logs);
// 'open' when done has not resolved after a short settle, else 'closed'.
const openOrClosed = (c) => Promise.race([c.done.then(() => 'closed'), settle().then(() => 'open')]);
const INIT_PARAMS = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'test-editor' } };

function bareServer(t, opts = {}) {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ health: () => recordedHealth('READY'), ...opts.fake });
  const c = startServer({ harness: f.harness, homeDir, log: opts.log });
  t.after(() => c.end());
  return { ...f, c, homeDir, proj };
}

test('M3-health-at-prompt: the health check runs at every prompt', async (t) => {
  const a = await setup({ health: [recordedHealth('READY'), recordedHealth('SIGNED_OUT')], runs: [runOf('verified')] }, t);
  const ra = await askM3(a.c, a.sessionId, 'write a', 'the prompt with SIGNED_OUT health');
  assert.equal(ra.error?.code, -32000, JSON.stringify(ra));
  assert.equal(healthCalls(a), 2, 'the prompt did not ask for health: ' + JSON.stringify(a.requests));
  await settle();
  assert.equal(a.bodies.length, 0, 'a run was started: ' + JSON.stringify(a.bodies));

  const b = await setup({ health: [recordedHealth('READY'), recordedHealth('AUDIT_FAILED')], runs: [runOf('verified')] }, t);
  const rb = await askM3(b.c, b.sessionId, 'write a', 'the prompt with AUDIT_FAILED health');
  assert.equal(rb.error?.code, -32603, JSON.stringify(rb));
  await settle();
  assert.equal(b.bodies.length, 0, 'a run was started: ' + JSON.stringify(b.bodies));
});

test('M3-verdict-needs-200: a non-200 result never gets a verdict, even when its body has a runId', async (t) => {
  const run = withBody('verified', {}, 'a 500 whose body still holds the recorded runId: the harness sends no runId on an error', { status: 500 });
  assert.equal(typeof run.result.body.runId, 'string'); // the precondition: the body has a runId
  const { c, sessionId } = await setup({ runs: [run] }, t);
  const start = c.out.length;
  const r = await askM3(c, sessionId, 'write a', 'the prompt whose run ends 500');
  assert.equal(r.error?.code, -32603, JSON.stringify(r));
  await settle();
  const us = updatesSince(c, sessionId, start);
  assert.deepEqual(verdictCards(us), [], JSON.stringify(us));
  assert.deepEqual(verdictMessages(us), [], JSON.stringify(us));
});

test('M3-refusal-needs-REFUSED: a door verdict without state REFUSED is not a refusal', async (t) => {
  const run = withBody('front_cannot', { state: 'NO_EFFECTS' }, 'the recorded door refusal with another state: the harness sends REFUSED with every door no');
  assert.equal(run.result.body.front.verdict, 'cannot'); // the recorded door verdict stays
  const { c, sessionId } = await setup({ runs: [run] }, t);
  const r = await askM3(c, sessionId, 'connect the mail and reply', 'the prompt with a door verdict and NO_EFFECTS');
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.result.stopReason, 'end_turn', JSON.stringify(r));
});

test('M3-line-limit: a line of exactly MAX_LINE_BYTES is read; one byte more closes', async (t) => {
  const parseErrors = (c) => c.out.filter((m) => m.error?.code === -32700);

  // Exactly MAX_LINE_BYTES then a newline: read (not JSON, so -32700), and the server goes on.
  const a = bareServer(t);
  a.c.sendRaw('x'.repeat(MAX_LINE_BYTES) + '\n');
  await within(a.c.waitFor((m) => m.error?.code === -32700, 4000), 3000, 'no -32700 for a line of exactly MAX_LINE_BYTES');
  const ia = await answered(a.c, sendReq(a.c, 'initialize', INIT_PARAMS), 'initialize after the MAX_LINE_BYTES line');
  assert.equal(ia.result?.protocolVersion, 1, JSON.stringify(ia));
  assert.equal(parseErrors(a.c).length, 1, JSON.stringify(a.c.out));

  // One byte more, with its newline: serveAcp stops and nothing is sent.
  const b = bareServer(t);
  b.c.sendRaw('x'.repeat(MAX_LINE_BYTES + 1) + '\n');
  assert.deepEqual(await within(b.c.done, 3000, 'serveAcp did not stop on a line of MAX_LINE_BYTES + 1'), { stoppedBy: 'line_too_long' });
  await settle();
  assert.equal(b.c.sent.length, 0, JSON.stringify(b.c.sent.map((s) => s.slice(0, 200))));
  assert.equal(b.c.out.length, 0, JSON.stringify(b.c.out));

  // Exactly MAX_LINE_BYTES with no newline yet: still open; the newline then gives -32700.
  const d = bareServer(t);
  d.c.sendRaw('x'.repeat(MAX_LINE_BYTES));
  assert.equal(await openOrClosed(d.c), 'open', 'an unfinished buffer of exactly MAX_LINE_BYTES closed the server');
  d.c.sendRaw('\n');
  await within(d.c.waitFor((m) => m.error?.code === -32700, 4000), 3000, 'no -32700 once the buffered MAX_LINE_BYTES got its newline');
  assert.equal(parseErrors(d.c).length, 1, JSON.stringify(d.c.out));

  // MAX_LINE_BYTES + 1 buffered with no newline: closed.
  const e = bareServer(t);
  e.c.sendRaw('x'.repeat(MAX_LINE_BYTES + 1));
  assert.deepEqual(await within(e.c.done, 3000, 'serveAcp did not stop on an unfinished buffer of MAX_LINE_BYTES + 1'), { stoppedBy: 'line_too_long' });
  await settle();
  assert.equal(e.c.sent.length, 0, JSON.stringify(e.c.sent.map((s) => s.slice(0, 200))));
});

test('M3-body-limit: a body of exactly MAX_BODY_BYTES is sent; one more byte is refused', async (t) => {
  const { c, proj, bodies } = await setup({ session: false }, t);
  // A fresh session's body (empty history, no prior run ids): the task is written twice (task and prompt).
  const overhead = (mode) => Buffer.byteLength(JSON.stringify({
    stream: true, entry: ACP_SERVER_ENTRY, cwd: proj, mode, task: '', prompt: '', priorRunIds: [],
  }));
  // Every character of the task counts twice, so a task alone never changes the body's parity ('é' is 2 bytes, written
  // twice: +2 over a letter). The mode word does: 'read' is one byte longer than 'ask'. So each target picks the mode
  // whose overhead has the target's parity, and a task of letters fills the rest.
  const modeFor = (target) => ['ask', 'read'].find((m) => (target - overhead(m)) % 2 === 0);
  const taskFor = (target, mode) => 'a'.repeat((target - overhead(mode)) / 2);
  async function fresh(mode) {
    const opened = await open(c, { cwd: proj, mcpServers: [] });
    assert.equal(opened.error, undefined, JSON.stringify(opened));
    const sid = opened.result.sessionId;
    if (opened.result.modes.currentModeId !== mode) {
      const set = await answered(c, sendReq(c, 'session/set_mode', { sessionId: sid, modeId: mode }), 'session/set_mode ' + mode);
      assert.deepEqual(set.result, {}, JSON.stringify(set));
    }
    return sid;
  }

  const mode = modeFor(MAX_BODY_BYTES);
  const task = taskFor(MAX_BODY_BYTES, mode);
  const r = await askM3(c, await fresh(mode), task, 'the prompt whose body is exactly MAX_BODY_BYTES');
  assert.equal(r.error, undefined, JSON.stringify(r).slice(0, 500));
  assert.equal(bodies.length, 1, 'the harness did not receive the body of exactly MAX_BODY_BYTES');
  assert.equal(bodies[0].cwd, proj);
  assert.equal(bodies[0].mode, mode);
  assert.equal(bodies[0].task, task);
  assert.equal(bodies[0].prompt, task);
  assert.equal(Buffer.byteLength(JSON.stringify(bodies[0])), MAX_BODY_BYTES);

  for (const over of [1, 2]) {
    const target = MAX_BODY_BYTES + over;
    const m = modeFor(target);
    const big = taskFor(target, m);
    const rr = await askM3(c, await fresh(m), big, 'the prompt whose body is MAX_BODY_BYTES + ' + over);
    assert.equal(rr.error?.code, -32602, 'MAX_BODY_BYTES + ' + over + ': ' + JSON.stringify(rr).slice(0, 500));
    assert.match(rr.error.message, /too long/);
    await settle();
    assert.equal(bodies.length, 1, 'a body of MAX_BODY_BYTES + ' + over + ' reached the harness');
  }
});

test('M3-input-end-waits: at input end every request in flight replies before serveAcp resolves', async (t) => {
  const { c, sessionId, bodies } = await setup({ runs: [runOf('verified', { hold: true })] }, t);
  const id = prompt(c, sessionId, 'write a');
  await until(() => bodies.length === 1, 3000, () => 'the run body was not recorded; stdout ' + JSON.stringify(c.out));
  c.end();
  // `sent` is taken in output.write itself: what it holds when done resolves was written before.
  const sentAtDone = await within(c.done.then(() => c.sent.slice()), 3000, 'serveAcp did not resolve after its input ended');
  const reply = sentAtDone.map((s) => JSON.parse(s)).find((m) => m.id === id && !m.method);
  assert.ok(reply, 'serveAcp resolved before the prompt in flight replied: ' + JSON.stringify(sentAtDone));
  assert.equal(reply.result?.stopReason, 'cancelled', JSON.stringify(reply));
});

test('M3-locations-file-only: a non-file tool with a path inside cwd gets no location', async (t) => {
  const step = stepOf('verified', 0, { tool: 'shell.run' });
  assert.equal(step.path, 'a.txt'); // the recorded path, inside cwd
  const run = runWith('verified', { events: [fixture('verified').events.find((e) => e.type === 'run'), step] });
  const { c, sessionId } = await setup({ runs: [run] }, t);
  const r = await askM3(c, sessionId, 'run it', 'the prompt with a shell.run step');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const cards = c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'q-' + step.callId);
  assert.equal(cards.length, 1, JSON.stringify(cards));
  assert.equal(cards[0].kind, 'execute', JSON.stringify(cards[0]));
  assert.deepEqual(cards[0].locations, []);
});

test('M3-clientinfo-clean: the client name reaches stderr cleaned', async (t) => {
  const { c } = bareServer(t);
  const name = 'ed\u001b[31mx' + RLO + 'y';
  const r = await answered(c, sendReq(c, 'initialize', { ...INIT_PARAMS, clientInfo: { name } }), 'initialize with an unsafe client name');
  assert.equal(r.result?.protocolVersion, 1, JSON.stringify(r));
  const line = c.logs.find((l) => String(l).includes('editor: ed'));
  assert.ok(line !== undefined, 'no log names the editor: ' + JSON.stringify(c.logs));
  assert.ok(!line.includes('\u001b'), 'the editor log holds an escape: ' + JSON.stringify(line));
  assert.ok(!line.includes(RLO), 'the editor log holds a bidi override: ' + JSON.stringify(line));
});

test('M3-last-line: a last line without a newline is still answered', async (t) => {
  const { c } = bareServer(t);
  const r = req('initialize', INIT_PARAMS);
  c.sendRaw(JSON.stringify(r)); // no newline
  c.end();
  await within(c.done, 3000, 'serveAcp did not resolve after its input ended');
  const reply = await answered(c, r.id, 'the last line without a newline');
  assert.equal(reply.result?.protocolVersion, 1, JSON.stringify(reply));
});

test('M3-close-error: an input that closes or fails without end still ends the server', async (t) => {
  const a = bareServer(t);
  a.c.input.destroy();
  await within(a.c.done, 2000, 'serveAcp did not resolve within 2 s after its input closed without end');

  const b = bareServer(t);
  b.c.input.destroy(new Error('broken pipe'));
  await within(b.c.done, 2000, 'serveAcp did not resolve within 2 s after its input failed (broken pipe)');
  assert.ok(hasLog(b.c, 'broken pipe'), 'no log names broken pipe: ' + JSON.stringify(b.c.logs));
});

// Transform: the recorded refused_person events with the ask's id and askId removed, and the step's askId that points at
// that ask removed too (else the step itself opens an 'ask-' card). The harness always sends an ask with its id.
function withoutAskIds(events) {
  const ask = events.find((e) => e.type === 'ask');
  return events.map((e) => {
    const copy = { ...e };
    if (e === ask) { delete copy.id; delete copy.askId; }
    else if (copy.askId === ask.askId) delete copy.askId;
    return copy;
  });
}

test('M3-ask-no-id: an ask without an id is said in words and nothing is posted', async (t) => {
  const events = withoutAskIds(fixture('refused_person').events);
  const { c, sessionId, answers } = await setup({ runs: [runWith('refused_person', { events })] }, t);
  const r = await askM3(c, sessionId, 'write b', 'the prompt with an ask without an id');
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.ok(messages(c, sessionId).some((m) => /could not answer an ask/.test(m.text)), JSON.stringify(messages(c, sessionId)));
  await settle();
  assert.equal(answers.length, 0, JSON.stringify(answers));
  const askCards = c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call' && String(u.toolCallId).startsWith('ask-'));
  assert.deepEqual(askCards, []);
});

test('M3-catch-health: a health request that throws is "not running" (-32603)', async (t) => {
  const wrap = (h) => ({
    ...h,
    request: async (m, p, b, ms) => {
      if (p === '/v1/health') throw new Error('health socket fault');
      return h.request(m, p, b, ms);
    },
  });
  const { c, proj } = await setup({ session: false, wrap }, t);
  const r = await answered(c, sendReq(c, 'session/new', { cwd: proj, mcpServers: [] }), 'session/new with a throwing health request');
  assert.equal(r.error?.code, -32603, JSON.stringify(r));
  assert.match(r.error.message, /scarloop start/);
  assert.ok(hasLog(c, 'health socket fault'), 'no log line for the health fault: ' + JSON.stringify(c.logs));
});

test('M3-catch-stream: a stream that throws ends the turn -32603 "stopped answering"', async (t) => {
  let n = 0;
  const wrap = (h) => ({
    ...h,
    stream: async (...args) => {
      if (++n === 1) throw new Error('stream socket fault');
      return h.stream(...args);
    },
  });
  const { c, sessionId } = await setup({ runs: [runOf('verified')], wrap }, t);
  const r1 = await askM3(c, sessionId, 'write a', 'the prompt whose stream throws');
  assert.equal(r1.error?.code, -32603, JSON.stringify(r1));
  assert.match(r1.error.message, /stopped answering/);
  assert.ok(hasLog(c, 'stream socket fault'), 'no log line for the stream fault: ' + JSON.stringify(c.logs));
  const r2 = await askM3(c, sessionId, 'write a', 'the next prompt after the stream fault');
  assert.equal(r2.result?.stopReason, 'end_turn', JSON.stringify(r2));
});

test('M3-catch-cancel: a cancel POST that throws is logged, the turn still ends cancelled', async (t) => {
  // The fake takes the cancel (releasing the held run), then the call throws.
  const wrap = (h) => ({
    ...h,
    request: async (m, p, b, ms) => {
      const got = await h.request(m, p, b, ms);
      if (p === '/v1/agent-runs/cancel') throw new Error('cancel socket fault');
      return got;
    },
  });
  const { c, sessionId, bodies, cancels } = await setup({ runs: [runOf('verified', { hold: true })], wrap }, t);
  const id = prompt(c, sessionId, 'write a');
  await until(() => bodies.length === 1, 3000, () => 'the run body was not recorded');
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  const r = await answered(c, id, 'the cancelled prompt whose cancel POST throws');
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  assert.equal(cancels.length, 1, JSON.stringify(cancels));
  // The line holds the fault and names the cancel in its own words too.
  const namesCancel = (l) => String(l).includes('cancel socket fault') && String(l).replace('cancel socket fault', '').includes('cancel');
  await until(() => c.logs.some(namesCancel), 2000, logsSaid(c));
});

// Wait for the n-th session/request_permission and answer it no (REJECT), so the answer POST happens.
async function refuseRequest(c, n = 1) {
  await until(() => permissionRequests(c).length >= n, 3000, () => 'no request_permission; stdout ' + JSON.stringify(c.out).slice(0, 3000));
  replyTo(c, permissionRequests(c)[n - 1], REJECT);
}

test('M3-catch-answer: an answer POST that throws is logged; the ask card is still failed (S2b: the run waits on its question; the editor answers no, so the POST happens)', async (t) => {
  // The fake takes the answer (releasing the run that waits on it), then the call throws.
  const wrap = (h) => ({
    ...h,
    request: async (m, p, b, ms) => {
      const got = await h.request(m, p, b, ms);
      if (p === '/v1/agent-runs/answer') throw new Error('answer socket fault');
      return got;
    },
  });
  const askId = fixture('refused_person').events.find((e) => e.type === 'ask').askId;
  const { c, sessionId } = await setup({ runs: [runOf('refused_person', { waitAsks: true })], wrap }, t);
  const pid = prompt(c, sessionId, 'write b');
  await refuseRequest(c);
  const r = await answered(c, pid, 'the prompt whose answer POST throws');
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.result.stopReason, 'end_turn', JSON.stringify(r));
  const card = c.updates(sessionId).filter((u) => String(u.toolCallId) === 'ask-' + askId);
  assert.ok(card.length > 0, 'no ask card: ' + JSON.stringify(c.updates(sessionId)));
  assert.equal(card.at(-1).status, 'failed', JSON.stringify(card));
  await until(() => hasLog(c, 'answer socket fault'), 2000, logsSaid(c));
});

test('M3-catch-event: a fault while showing one event is logged and the turn goes on', async (t) => {
  const faulty = stepOf('verified', 0);
  Object.defineProperty(faulty, 'tool', { enumerable: true, configurable: true, get() { throw new Error('tool getter fault'); } });
  const events = fixture('verified').events.map((e) => (e.type === 'step' && e.state === 'PENDING' ? faulty : e));
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events, raw: true })] }, t);
  const start = c.out.length;
  const r = await askM3(c, sessionId, 'write a', 'the prompt with an event that throws');
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.result.stopReason, 'end_turn', JSON.stringify(r));
  assert.ok(hasLog(c, 'tool getter fault'), 'no log line for the event fault: ' + JSON.stringify(c.logs));
  assert.equal(verdictCards(updatesSince(c, sessionId, start)).length, 1, JSON.stringify(updatesSince(c, sessionId, start)));
});

test('M3-catch-handler: a fault inside a handler answers -32603 instead of leaving the request unanswered', async (t) => {
  let breakEditor = true;
  const log = (text) => {
    if (breakEditor && String(text).startsWith('editor:')) throw new Error('log fault');
  };
  const { c, proj } = bareServer(t, { log, fake: { runs: [runOf('verified')] } });
  const r = await answered(c, sendReq(c, 'initialize', INIT_PARAMS), 'initialize whose log throws');
  assert.equal(r.error?.code, -32603, JSON.stringify(r));
  assert.ok(hasLog(c, 'log fault'), 'no log line for the handler fault: ' + JSON.stringify(c.logs));
  breakEditor = false;
  const opened = await answered(c, sendReq(c, 'session/new', { cwd: proj, mcpServers: [] }), 'session/new after the handler fault');
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  const p = await askM3(c, opened.result.sessionId, 'write a', 'a prompt after the handler fault');
  assert.equal(p.result?.stopReason, 'end_turn', JSON.stringify(p));
});


const askBlocksS = (c, sessionId, blocks, what) => answered(c, sendReq(c, 'session/prompt', { sessionId, prompt: blocks }), what);
const textsSince = (c, sessionId, start = 0) =>
  updatesSince(c, sessionId, start).filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => String(u.content?.text));
const runEvent = (name) => fixture(name).events.find((e) => e.type === 'run');
const toolCards = (c, sessionId) => c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call');

// Transform: the recorded events with the ask's args.path and label set to `target` (a harness ask on a file whose
// name holds control or bidi characters; the recorder wrote plain names only).
function withAskTarget(events, target) {
  return events.map((e) => (e.type === 'ask' ? { ...e, label: target, args: { ...e.args, path: target } } : e));
}

// Transform: the recorded events with `extra` put before the first text event (a harness that sends an event this
// recording has no example of).
function withEventsBeforeText(events, extra) {
  const i = events.findIndex((e) => e.type === 'text');
  const at = i === -1 ? events.length : i;
  return [...events.slice(0, at), ...extra, ...events.slice(at)];
}

test('S-mcp-array-entry: an mcpServers entry that is an array is -32602', async (t) => {
  const f = await setup({ session: false }, t);
  const r = await open(f.c, { cwd: f.proj, mcpServers: [[]] });
  assert.equal(r.error?.code, -32602, JSON.stringify(r));
  assert.equal(healthCalls(f), 0, JSON.stringify(f.requests));
});

test('S-mcp-stdio-type: an entry with type stdio is taken and named', async (t) => {
  const { c, proj } = await setup({ session: false }, t);
  const r = await open(c, { cwd: proj, mcpServers: [{ type: 'stdio', name: 's', command: 'c', args: [], env: [] }] });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.deepEqual(r.result._meta.scarloop.mcpServersIgnored, ['s']);
  const sessionId = r.result.sessionId;
  await until(() => textsSince(c, sessionId).some((x) => x.includes('did not connect these MCP servers: s')), 2000,
    () => JSON.stringify(textsSince(c, sessionId)));
});

test('S-new-no-params: session/new without params is -32602', async (t) => {
  const f = await setup({ session: false }, t);
  const r = await answered(f.c, sendReq(f.c, 'session/new'), 'session/new without params');
  assert.equal(r.error?.code, -32602, JSON.stringify(r));
  assert.equal(healthCalls(f), 0, JSON.stringify(f.requests));
});

test('S-links: a link to cwd itself, a bad URI, an http URL and a file URL on another host are never attached, each named', async (t) => {
  const { c, sessionId, proj, bodies } = await setup({}, t);
  const uris = ['file://' + proj, 'not a uri', 'https://example.com' + proj + '/src/a.js', 'file://otherhost' + proj + '/src/a.js', 'notfile://' + proj + '/src/a.js'];
  for (const [i, uri] of uris.entries()) {
    const start = c.out.length;
    const r = await askBlocksS(c, sessionId, [{ type: 'resource_link', name: 'n', uri }, { type: 'text', text: 'hi' }], 'a prompt with link ' + uri);
    assert.equal(r.error, undefined, uri + ': ' + JSON.stringify(r));
    assert.equal(bodies.length, i + 1, uri);
    assert.ok(!Object.hasOwn(bodies[i], 'attach'), uri + ': ' + JSON.stringify(bodies[i].attach));
    const said = textsSince(c, sessionId, start).find((x) => x.includes('did not open'));
    assert.ok(said !== undefined, uri + ': ' + JSON.stringify(textsSince(c, sessionId, start)));
    assert.ok(said.includes(uri), uri + ': ' + said);
  }
  // Only a link inside cwd, no text block: taken and attached.
  const r = await askBlocksS(c, sessionId, [{ type: 'resource_link', name: 'a', uri: 'file://' + proj + '/src/a.js' }], 'a prompt that is only a link');
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(bodies.length, uris.length + 1);
  assert.deepEqual(bodies.at(-1).attach, ['src/a.js']);
});

test('S-prompt-object: a prompt that is an object is -32602 and starts no run', async (t) => {
  const { c, sessionId, bodies } = await setup({}, t);
  const r = await askBlocksS(c, sessionId, { type: 'text', text: 'x' }, 'a prompt that is an object');
  assert.equal(r.error?.code, -32602, JSON.stringify(r));
  await settle();
  assert.equal(bodies.length, 0, JSON.stringify(bodies));
});

test('S-kind-other: an unknown tool is kind other; a step with no tool is titled (unnamed tool)', async (t) => {
  const unknown = stepOf('verified', 0, { tool: 'brand.new' });
  const noTool = stepOf('verified', 1, { tool: undefined, callId: 'no-tool' });
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events: [runEvent('verified'), unknown, noTool] })] }, t);
  const r = await askM3(c, sessionId, 'write a', 'the prompt with an unknown tool and no tool');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const cards = toolCards(c, sessionId);
  const a = cards.find((u) => u.toolCallId === 'q-' + unknown.callId);
  assert.ok(a, JSON.stringify(cards));
  assert.equal(a.kind, 'other', JSON.stringify(a));
  const b = cards.find((u) => u.toolCallId === 'q-no-tool');
  assert.ok(b, JSON.stringify(cards));
  assert.ok(String(b.title).startsWith('(unnamed tool)'), JSON.stringify(b));
});

test('S-location-cwd: a step whose path is the folder itself gets no location', async (t) => {
  const step = stepOf('verified', 0, { path: '.' });
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events: [runEvent('verified'), step] })] }, t);
  const r = await askM3(c, sessionId, 'write a', 'the prompt with a step on the folder itself');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const cards = toolCards(c, sessionId).filter((u) => u.toolCallId === 'q-' + step.callId);
  assert.equal(cards.length, 1, JSON.stringify(cards));
  assert.deepEqual(cards[0].locations, []);
});

test('S-verdict-words: the verdict counts what was signed and names the refusing rule; the undo line only after a verified change', async (t) => {
  const { c, sessionId } = await setup({ runs: [runOf('verified'), runOf('denied_rule')] }, t);
  const verdictText = (name) => messages(c, sessionId).find((m) => m.messageId === 'verdict-' + fixture(name).body.runId)?.text;

  const r1 = await askM3(c, sessionId, 'write a', 'the verified prompt');
  assert.equal(r1.error, undefined, JSON.stringify(r1));
  const v1 = verdictText('verified');
  assert.ok(v1 !== undefined, JSON.stringify(messages(c, sessionId)));
  assert.ok(v1.includes('1 verified'), v1);
  assert.ok(v1.includes('scarloop undo --list'), v1);

  const r2 = await askM3(c, sessionId, 'write outside', 'the denied_rule prompt');
  assert.equal(r2.error, undefined, JSON.stringify(r2));
  const v2 = verdictText('denied_rule');
  assert.ok(v2 !== undefined, JSON.stringify(messages(c, sessionId)));
  const call = fixture('denied_rule').body.toolCalls[0];
  assert.ok(v2.includes(call.ruleId + '@' + call.ruleVersion), v2);
  assert.ok(v2.includes('1 refused'), v2);
  assert.ok(!v2.includes('scarloop undo'), v2);
});

test('S-data-array: error data arrays are cleaned too', async (t) => {
  const run = withBody('verified', { runId: ['x\u001b[2Jy'] }, 'a runId that is an array holding an escape: the harness always sends a uuid string');
  const { c, sessionId } = await setup({ runs: [run] }, t);
  const r = await askM3(c, sessionId, 'write a', 'the prompt whose runId is an array');
  assert.equal(r.error?.code, -32603, JSON.stringify(r));
  const got = r.error.data?.scarloop?.runId;
  assert.ok(Array.isArray(got), JSON.stringify(r.error));
  assert.equal(typeof got[0], 'string', JSON.stringify(got));
  assert.ok(!got[0].includes('\u001b'), JSON.stringify(got));
});

test('S-cancel-logs: a cancel or an answer the harness does not take (status 500) is logged (S2b: the second half waits for the question and answers it no)', async (t) => {
  const a = await setup({ runs: [runOf('verified', { hold: true })], fake: { cancelStatus: 500 } }, t);
  const id = prompt(a.c, a.sessionId, 'write a');
  await until(() => a.bodies.length === 1, 3000, () => 'the run body was not recorded');
  a.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sessionId } });
  const r = await answered(a.c, id, 'the cancelled prompt whose cancel is answered 500');
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  assert.equal(a.cancels.length, 1, JSON.stringify(a.cancels));
  await until(() => a.c.logs.some((l) => String(l).includes('cancel') && String(l).includes('500')), 2000, logsSaid(a.c));

  const askId = fixture('refused_person').events.find((e) => e.type === 'ask').id;
  const b = await setup({ runs: [runOf('refused_person', { waitAsks: true })], fake: { answerStatus: 500 } }, t);
  const pb = prompt(b.c, b.sessionId, 'write b');
  await refuseRequest(b.c);
  const rb = await answered(b.c, pb, 'the prompt whose answer is answered 500');
  assert.equal(rb.error, undefined, JSON.stringify(rb));
  assert.equal(b.answers.length, 1, JSON.stringify(b.answers));
  await until(() => b.c.logs.some((l) => String(l).includes('ask') && String(l).includes(askId) && String(l).includes('500')), 2000, logsSaid(b.c));
});

test('S-cancel-once: two session/cancel for one turn post one cancel', async (t) => {
  const { c, sessionId, cancels } = await setup({ runs: [runOf('verified', { hold: true })] }, t);
  const id = prompt(c, sessionId, 'write a');
  // The step card comes after the run event: the cancel token is known when the cancels arrive.
  await until(() => toolCards(c, sessionId).length > 0, 3000, () => JSON.stringify(c.out));
  const cancel = JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n';
  c.sendRaw(cancel + cancel); // one write: both lines are read while the turn is live
  const r = await answered(c, id, 'the twice-cancelled prompt');
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await settle();
  assert.equal(cancels.length, 1, JSON.stringify(cancels));
});

test('S-ask-pairing: the signed line of an asked step updates the ask card and opens no other card', async (t) => {
  const { c, sessionId } = await setup({ runs: [runOf('refused_person')] }, t);
  const r = await askM3(c, sessionId, 'write b', 'the refused_person prompt');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const askId = fixture('refused_person').events.find((e) => e.type === 'ask').askId;
  const us = c.updates(sessionId);
  assert.ok(us.some((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'ask-' + askId), JSON.stringify(us));
  const q = us.filter((u) => (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && String(u.toolCallId).startsWith('q-'));
  assert.deepEqual(q, []);
});

test('S-ask-title-clean: an ask title shows a control or bidi path escaped', async (t) => {
  const events = withAskTarget(fixture('refused_person').events, 'b\u001b[2J' + RLO + '.txt');
  const { c, sessionId } = await setup({ runs: [runWith('refused_person', { events })] }, t);
  const r = await askM3(c, sessionId, 'write b', 'the prompt whose ask path is unsafe');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const askId = fixture('refused_person').events.find((e) => e.type === 'ask').askId;
  const card = toolCards(c, sessionId).find((u) => u.toolCallId === 'ask-' + askId);
  assert.ok(card, JSON.stringify(c.updates(sessionId)));
  assert.equal(typeof card.title, 'string', JSON.stringify(card));
  assert.ok(!card.title.includes('\u001b'), JSON.stringify(card.title));
  assert.ok(!card.title.includes(RLO), JSON.stringify(card.title));
});

test('S-event-no-type: an event whose type is not a string is named (no type)', async (t) => {
  const events = withEventsBeforeText(fixture('verified').events, [{ type: 5 }]);
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events })] }, t);
  const r = await askM3(c, sessionId, 'write a', 'the prompt with a number event type');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const said = textsSince(c, sessionId).find((x) => x.includes('did not show'));
  assert.ok(said !== undefined, JSON.stringify(textsSince(c, sessionId)));
  assert.ok(said.includes('(no type)'), said);
});

test('S-text-type: a text event whose delta is not a string adds nothing', async (t) => {
  const events = withEventsBeforeText(fixture('verified').events, [{ type: 'text', delta: 42 }]);
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events })] }, t);
  const r = await askM3(c, sessionId, 'write a', 'the prompt with a number text delta');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const answer = messages(c, sessionId).find((m) => m.messageId === 'answer-' + fixture('verified').body.runId);
  assert.ok(answer, JSON.stringify(messages(c, sessionId)));
  assert.ok(answer.text.includes('Wrote a.txt'), answer.text); // the recorded text is there
  assert.ok(!answer.text.includes('42'), answer.text);
});

test('S-unknown-once: an unknown event type is logged once per turn', async (t) => {
  const events = withEventsBeforeText(fixture('verified').events, [{ type: 'reason' }, { type: 'reason' }, { type: 'reason' }]);
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events })] }, t);
  const r = await askM3(c, sessionId, 'write a', 'the prompt with three reason events');
  assert.equal(r.error, undefined, JSON.stringify(r));
  const lines = c.logs.filter((l) => String(l).includes('reason'));
  assert.equal(lines.length, 1, JSON.stringify(c.logs));
});

test('S-asks-awaited: the turn replies only after the no for every ask was posted (S2b: the editor answers no, so the slow POST happens)', async (t) => {
  const { c, sessionId, answers } = await setup({ runs: [runOf('refused_person', { waitAsks: true })], fake: { answerDelayMs: 200 } }, t);
  const id = prompt(c, sessionId, 'write b');
  await refuseRequest(c);
  const r = await answered(c, id, 'the prompt whose answer POST is slow');
  assert.equal(answers.length, 1, 'the turn replied before the no was posted: ' + JSON.stringify(r));
  assert.equal(r.error, undefined, JSON.stringify(r));
});

test('S-clientinfo-cut: the client name in the log is cut to 80 characters', async (t) => {
  const { c } = bareServer(t);
  const r = await answered(c, sendReq(c, 'initialize', { ...INIT_PARAMS, clientInfo: { name: 'n'.repeat(300) } }), 'initialize with a long client name');
  assert.equal(r.result?.protocolVersion, 1, JSON.stringify(r));
  const line = c.logs.find((l) => String(l).includes('editor:'));
  assert.ok(line !== undefined, JSON.stringify(c.logs));
  assert.ok(line.includes('n'.repeat(80)), line);
  assert.ok(!line.includes('n'.repeat(81)), line);
});

test('S-no-mcp-message: no MCP servers, no MCP message', async (t) => {
  const { c, proj } = await setup({ session: false }, t);
  for (const params of [{ cwd: proj, mcpServers: [] }, { cwd: proj }]) {
    const r = await open(c, params);
    assert.equal(r.error, undefined, JSON.stringify(r));
    await settle();
    const said = textsSince(c, r.result.sessionId);
    assert.deepEqual(said.filter((x) => x.includes('MCP')), [], JSON.stringify(params));
  }
});

test('S-blank-lines: blank lines get no answer', async (t) => {
  const { c } = bareServer(t);
  c.sendRaw('\n\n  \n');
  await settle();
  assert.deepEqual(c.sent, []);
  assert.deepEqual(c.out, []);
  const r = await answered(c, sendReq(c, 'initialize', INIT_PARAMS), 'initialize after blank lines');
  assert.equal(r.result?.protocolVersion, 1, JSON.stringify(r));
});

test('S-echo-id: an invalid request echoes its id only when the id is valid', async (t) => {
  const { c } = bareServer(t);
  c.sendRaw(JSON.stringify({ jsonrpc: '1.0', id: { a: 1 } }) + '\n');
  const r = await c.waitFor((m) => m.error?.code === -32600);
  assert.ok(Object.hasOwn(r, 'id'), JSON.stringify(r));
  assert.equal(r.id, null, JSON.stringify(r));
});

test('S-no-method-no-id: a message with neither method nor id is -32600', async (t) => {
  const { c } = bareServer(t);
  c.sendRaw(JSON.stringify({ jsonrpc: '2.0' }) + '\n');
  const r = await c.waitFor((m) => !m.method && Object.hasOwn(m, 'error'));
  assert.equal(r.error.code, -32600, JSON.stringify(r));
  assert.equal(r.id, null, JSON.stringify(r));
});

test("S-cli-scarloop-home: acp serve refuses a project that holds Scarloop's own home", async (t) => {
  const { homeDir, proj } = homeAndProject();
  const scarloopHome = join(proj, 'q'); // Scarloop's own home INSIDE the project
  mkdirSync(scarloopHome, { recursive: true });
  // A node:http server on the harness socket that answers health (recorded READY, fresh) and counts every request.
  const seen = [];
  const socket = harnessPaths(scarloopHome).socket;
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const server = createServer((rq, res) => {
    seen.push(rq.method + ' ' + rq.url);
    rq.resume();
    if (rq.method === 'GET' && rq.url === '/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(heartbeatAt(recordedHealth('READY'), Date.now()).body));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(socket, ok); });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

  const base = { ...makeDeps({ home: scarloopHome, homeDir }), scarloopHome, homeDir };
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let text = '';
  output.on('data', (d) => { text += d; });
  const logs = [];
  const frames = () => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const done = main(['acp', 'serve'], { ...base, mcpStreams: () => ({ input, output }), acpLog: (x) => logs.push(x) });
  try {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: proj, mcpServers: [] } }) + '\n');
    await until(() => frames().some((m) => m.id === 2), 5000, () => JSON.stringify({ text, logs }));
  } finally {
    input.end();
  }
  await done;
  const reply = frames().find((m) => m.id === 2);
  assert.equal(reply.error?.code, -32602, JSON.stringify({ reply, logs }));
  assert.deepEqual(seen, [], 'the harness was asked: ' + JSON.stringify(seen));
});

// ---------------------------------------------------------------------------------------------------------------------
// S2b: review rows S2a-1, S2a-2, S2a-4, S2a-5, S2a-m2 (written before the fixes).

// The verdict message text of the run `runId` in this session (undefined when there is none).
const verdictTextOf = (c, sessionId, runId) => messages(c, sessionId).find((m) => m.messageId === 'verdict-' + runId)?.text;

// One setup, one prompt, its verdict text (asserted present).
async function verdictAfter(t, health, run, label) {
  const { c, sessionId } = await setup({ health, runs: [run] }, t);
  const r = await askM3(c, sessionId, 'write a', label);
  assert.equal(r.error, undefined, label + ': ' + JSON.stringify(r));
  const runId = run.result.body.runId;
  const text = verdictTextOf(c, sessionId, runId);
  assert.ok(text !== undefined, label + ': no verdict message; ' + JSON.stringify(messages(c, sessionId)));
  return text;
}

// r3: the verdict follows what happened (a step refused gateway.SESSION_NOT_FRESH), never the health check before the
// run nor the start-of-run writable flag. The stale note at the prompt now says changes WAIT, so there is nothing to
// take back: no "became fresh" line, nothing about the sign-in unless a step was refused for it.
const SIGNIN_WORDS = /sign-in|signed in|sign in|became fresh|could not change files|read-only/;
test('S2a-1 (r3): after a stale check the verdict says nothing about the sign-in unless a step was refused SESSION_NOT_FRESH', async (t) => {
  const stale = () => recordedHealth('STALE');
  const ready = () => recordedHealth('READY');
  const v = await verdictAfter(t, stale, runOf('verified'), 'STALE health, recorded verified result');
  assert.doesNotMatch(v, SIGNIN_WORDS, v);

  const ctlReady = await verdictAfter(t, ready, runOf('verified'), 'READY health, recorded verified result');
  assert.doesNotMatch(ctlReady, SIGNIN_WORDS, ctlReady);

  const ctlStaleWrite = await verdictAfter(t, stale, runOf('stale_write'), 'STALE health, recorded stale_write result');
  assert.ok(ctlStaleWrite.split('\n').includes(REFUSED_NOT_FRESH_R3), ctlStaleWrite);
  assert.doesNotMatch(ctlStaleWrite, /became fresh|could not change files|read-only/, ctlStaleWrite);

  // The same refused step after a READY check: the verdict still follows the step.
  const readyStaleWrite = await verdictAfter(t, ready, runOf('stale_write'), 'READY health, recorded stale_write result');
  assert.ok(readyStaleWrite.split('\n').includes(REFUSED_NOT_FRESH_R3), readyStaleWrite);

  const noWritable = withBody('verified', { writable: undefined }, 'a body without writable');
  const ctlNoWritable = await verdictAfter(t, stale, noWritable, 'STALE health, a result without writable');
  assert.doesNotMatch(ctlNoWritable, SIGNIN_WORDS, ctlNoWritable);
});

test('S2a-1-truthy (r3): writable 1 after a stale check says nothing about the sign-in', async (t) => {
  const run = withBody('verified', { writable: 1 }, 'a writable that is truthy but not true');
  const v = await verdictAfter(t, () => recordedHealth('STALE'), run, 'STALE health, writable 1');
  assert.doesNotMatch(v, SIGNIN_WORDS, v);
});

test('S2a-2: a throw inside the turn is answered -32603 before a waiting session/close is answered', async (t) => {
  const sessions = new Map();
  const { c, sessionId, bodies } = await setup({ sessions, runs: [runOf('verified', { hold: true })] }, t);
  const s = sessions.get(sessionId);
  assert.ok(s, 'the sessions Map passed to serveAcp does not hold the session');
  const h = [];
  h.push = () => { throw new Error('history push fails'); };
  s.history = h;
  const p = prompt(c, sessionId, 'write a');
  await until(() => bodies.length === 1, 3000, () => 'the run body was not recorded; stdout ' + JSON.stringify(c.out));
  const close = req('session/close', { sessionId });
  c.send(close);
  const pr = await answered(c, p, 'the prompt whose history push throws');
  const cr = await answered(c, close.id, 'the close sent while the turn was live');
  assert.equal(pr.error?.code, -32603, JSON.stringify(pr));
  assert.deepEqual(cr.result, {}, JSON.stringify(cr));
  assert.ok(c.out.indexOf(pr) < c.out.indexOf(cr), 'the close was answered before the prompt: ' + JSON.stringify(c.out.filter((m) => !m.method)));
});

test('S2a-4a: a notification other than session/cancel that names a live session does not cancel its turn', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { c, sessionId, bodies, cancels } = await setup({ runs: [runWith('verified', { before: () => gate })] }, t);
  const id = prompt(c, sessionId, 'write a');
  await until(() => bodies.length === 1, 3000, () => 'the run body was not recorded');
  c.send({ jsonrpc: '2.0', method: 'session/other', params: { sessionId } });
  c.send({ jsonrpc: '2.0', method: '_scarloop/x', params: { sessionId } });
  await settle();
  assert.deepEqual(cancels, []);
  release();
  const r = await answered(c, id, 'the prompt after two other notifications');
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
});

test('S2a-4b (r3): the writable flag alone (false, undefined, 0) never makes the verdict speak of the sign-in; only a SESSION_NOT_FRESH step does', async (t) => {
  for (const v of [false, undefined, 0]) {
    const run = withBody('verified', { writable: v }, 'writable ' + String(v) + ' over a run that wrote: the views follow the steps');
    const text = await verdictAfter(t, () => recordedHealth('READY'), run, 'writable ' + String(v));
    assert.doesNotMatch(text, SIGNIN_WORDS, 'writable ' + String(v) + ': ' + text);
  }
  // A DENIED step under another rule is not the sign-in.
  const other = await verdictAfter(t, () => recordedHealth('READY'), runOf('denied_rule'), 'recorded denied_rule');
  assert.doesNotMatch(other, SIGNIN_WORDS, other);
});

test("S2a-4c: a turn whose run failed keeps the person's text in the history", async (t) => {
  const failed = withResult('verified', { status: 500, body: { error: 'the run failed inside the harness' } }, 'a 500 as the harness writes it when a run throws');
  const { c, sessionId, bodies } = await setup({ runs: [failed, runOf('verified')] }, t);
  const r1 = await askM3(c, sessionId, 'first words', 'the prompt whose run fails');
  assert.equal(r1.error?.code, -32603, JSON.stringify(r1));
  const r2 = await askM3(c, sessionId, 'second', 'the prompt after the failed run');
  assert.equal(r2.error, undefined, JSON.stringify(r2));
  assert.equal(bodies.length, 2, JSON.stringify(bodies));
  assert.ok(String(bodies[1].prompt).includes('first words'), JSON.stringify(bodies[1].prompt));
  assert.deepEqual(bodies[1].priorRunIds, []);
});

// A node:http server on a unix socket whose POST /v1/agent-runs streams `lines` (each already a JSON text) and then
// ends, or (end false) never ends. `seen.closed` is set when the connection of an /v1/agent-runs request closes.
async function linesServer(t, lines, { end = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'q5-'));
  const sock = join(dir, 'h.sock');
  const seen = { closed: false };
  const server = createServer((rq, res) => {
    rq.resume();
    rq.on('end', () => {
      if (rq.method === 'POST' && rq.url === '/v1/agent-runs') {
        // The response never ends on its own here, so its 'close' is the connection closing (a request's own 'close'
        // can come once its body is read).
        res.on('close', () => { seen.closed = true; });
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        for (const l of lines) res.write(l + '\n');
        if (end) res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(sock, ok); });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { sock, seen };
}

test('S2a-5: a JSON null, a number or a string line in the stream is skipped and the events around it arrive', async (t) => {
  const verified = fixture('verified');
  const run = verified.events.find((e) => e.type === 'run');
  const steps = verified.events.filter((e) => e.type === 'step');
  const lines = [
    JSON.stringify(run), 'null', '42', '"x"',
    ...steps.map((e) => JSON.stringify(e)),
    JSON.stringify({ type: 'result', status: verified.status, body: verified.body }),
  ];
  const { sock } = await linesServer(t, lines);
  for (const opts of [{ allEvents: true }, undefined]) {
    const label = opts ? 'allEvents' : 'no option';
    const seen = [];
    const on = (e) => { seen.push(e); };
    const p = opts ? harnessStream(sock, '/v1/agent-runs', {}, on, 5000, opts) : harnessStream(sock, '/v1/agent-runs', {}, on, 5000);
    const r = await within(p, 5000, label + ': the stream did not resolve');
    assert.equal(r.status, 200, label + ': ' + JSON.stringify(r).slice(0, 300));
    assert.equal(r.body?.runId, verified.body.runId, label);
    assert.deepEqual(seen, [run, ...steps], label + ': ' + JSON.stringify(seen).slice(0, 500));
  }
});

test('S2a-m2: at input end a turn whose cancel fails and whose run never ends gets its stream closed after the bound', async (t) => {
  const token = runEvent('verified').cancelToken;
  const f = await setup({ runs: [runOf('verified', { stuck: true })], fake: { cancelStatus: 500 }, shutdownMs: 200 }, t);
  const id = prompt(f.c, f.sessionId, 'write a');
  await until(() => toolCards(f.c, f.sessionId).length > 0, 3000, () => JSON.stringify(f.c.out));
  f.c.end();
  await within(f.c.done, 5000, 'serveAcp did not resolve: the stuck run was never closed');
  assert.equal(f.stats.aborts, 1, 'the stream was not closed by its signal');
  const r = await answered(f.c, id, 'the stuck prompt at input end');
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  assert.ok(f.cancels.includes(token), JSON.stringify(f.cancels));

  // Control: a run that ends on the cancel is never aborted.
  const g = await setup({ runs: [runOf('verified', { hold: true })], shutdownMs: 200 }, t);
  const gid = prompt(g.c, g.sessionId, 'write a');
  await until(() => toolCards(g.c, g.sessionId).length > 0, 3000, () => JSON.stringify(g.c.out));
  g.c.end();
  await within(g.c.done, 5000, 'serveAcp did not resolve after a held run was cancelled');
  const gr = await answered(g.c, gid, 'the held prompt at input end');
  assert.equal(gr.result?.stopReason, 'cancelled', JSON.stringify(gr));
  await new Promise((r2) => setTimeout(r2, 300)); // past the bound
  assert.equal(g.stats.aborts, 0, 'a run that ended on its cancel was aborted');
});

test('S2a-m2-client: harnessStream closes its request when its signal aborts', async (t) => {
  const run = fixture('verified').events.find((e) => e.type === 'run');
  const a = await linesServer(t, [JSON.stringify(run)], { end: false });
  const ac = new AbortController();
  const seen = [];
  const p = harnessStream(a.sock, '/v1/agent-runs', {}, (e) => seen.push(e), 30000, { allEvents: true, signal: ac.signal });
  await until(() => seen.some((e) => e?.type === 'run'), 3000, () => 'no run event: ' + JSON.stringify(seen));
  ac.abort();
  const r = await within(p, 3000, 'harnessStream did not resolve after its signal aborted');
  assert.equal(r.status, 0, JSON.stringify(r));
  await until(() => a.seen.closed, 3000, () => 'the server never saw the request close');

  // A signal already aborted.
  const b = await linesServer(t, [JSON.stringify(run)], { end: false });
  const done = new AbortController();
  done.abort();
  const rb = await within(harnessStream(b.sock, '/v1/agent-runs', {}, () => {}, 30000, { allEvents: true, signal: done.signal }), 3000,
    'harnessStream did not resolve with a signal already aborted');
  assert.equal(rb.status, 0, JSON.stringify(rb));
});

test('S2a-m2-cli: acp serve passes the turn signal to harnessStream', () => {
  const cli = readFileSync(join(SRC, 'cli.mjs'), 'utf8');
  const at = cli.indexOf('serveAcp(');
  assert.ok(at !== -1, 'cli.mjs never calls serveAcp(');
  const branch = cli.slice(Math.max(0, at - 2000), at + 2000);
  assert.match(branch, /stream:\s*\(p, b, on, t, o\)\s*=>\s*harnessStream\([^;]*signal:\s*o\?\.signal/,
    'the acp serve branch does not pass the fifth argument\'s signal to harnessStream');
});

// ---------------------------------------------------------------------------------------------------------------------
// S2b code review round 1: m5, m6 (written before the fixes).

test('m5: a non-200 health answer is -32603 not ready, whatever its state', async (t) => {
  for (const state of ['STALE', 'SIGNED_OUT', 'AUDIT_FAILED']) {
    // Transform (healthWithStatus): the recorded answer of this state with status 500 (a harness that answers health
    // with an error; the harness sends these states only with a 200).
    const { c, proj, bodies } = await setup({ session: false, health: () => healthWithStatus(recordedHealth(state), 500) }, t);
    const r = await open(c, { cwd: proj, mcpServers: [] });
    assert.equal(r.error?.code, -32603, state + ': ' + JSON.stringify(r));
    assert.match(r.error.message, /not ready/, state + ': ' + JSON.stringify(r));
    assert.equal(bodies.length, 0, state);
  }
});

test('m6: a cancel the harness does not take closes the stream; the prompt replies cancelled', async (t) => {
  // (a) the cancel POST is answered 500 and the run never ends on its own (stuck): only closing the stream ends it.
  const a = await setup({ runs: [runOf('verified', { stuck: true })], fake: { cancelStatus: 500 } }, t);
  const ia = prompt(a.c, a.sessionId, 'write a');
  await until(() => toolCards(a.c, a.sessionId).length > 0, 3000, () => JSON.stringify(a.c.out));
  a.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sessionId } });
  const ra = await answered(a.c, ia, 'the stuck prompt whose cancel is answered 500');
  assert.equal(ra.result?.stopReason, 'cancelled', JSON.stringify(ra));
  assert.equal(a.stats.aborts, 1, 'the stream was not closed');
  assert.equal(a.cancels.length, 1, JSON.stringify(a.cancels));

  // (b) the cancel POST throws (the fake took it, then the call fails).
  const wrap = (h) => ({
    ...h,
    request: async (m, p, b, ms) => {
      const got = await h.request(m, p, b, ms);
      if (p === '/v1/agent-runs/cancel') throw new Error('cancel socket fault');
      return got;
    },
  });
  const b = await setup({ runs: [runOf('verified', { stuck: true })], wrap }, t);
  const ib = prompt(b.c, b.sessionId, 'write a');
  await until(() => toolCards(b.c, b.sessionId).length > 0, 3000, () => JSON.stringify(b.c.out));
  b.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: b.sessionId } });
  const rb = await answered(b.c, ib, 'the stuck prompt whose cancel POST throws');
  assert.equal(rb.result?.stopReason, 'cancelled', JSON.stringify(rb));
  assert.equal(b.stats.aborts, 1, 'the stream was not closed');

  // Control: a cancel answered 200 ends a held run on its own; its stream is never closed.
  const g = await setup({ runs: [runOf('verified', { hold: true })], fake: { cancelStatus: 200 } }, t);
  const ig = prompt(g.c, g.sessionId, 'write a');
  await until(() => toolCards(g.c, g.sessionId).length > 0, 3000, () => JSON.stringify(g.c.out));
  g.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: g.sessionId } });
  const rg = await answered(g.c, ig, 'the held prompt whose cancel is answered 200');
  assert.equal(rg.result?.stopReason, 'cancelled', JSON.stringify(rg));
  assert.equal(g.stats.aborts, 0, 'a run that ended on its cancel was aborted');
});

// ---------------------------------------------------------------------------------------------------------------------
// code review round 1 (written before the code).

test('M1-verdict: a CANCELLED result stopped by the sign-out says why in its verdict', async (t) => {
  // Read through the namespace: until the code round exports SIGNED_OUT_WORDS only this test is red, not the whole file.
  const harnessMod = await import('../src/harness.mjs');
  const SIGNED_OUT_WORDS = harnessMod.SIGNED_OUT_WORDS;
  assert.equal(SIGNED_OUT_WORDS, 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.',
    'src/harness.mjs exports no SIGNED_OUT_WORDS (or other words)');
  const run = withBody('signed_out_run', { stoppedBy: SIGNED_OUT_WORDS },
    'the recorded signed-out run with the S2c words as stoppedBy (the recording predates the words)');
  assert.equal(run.result.body.state, 'CANCELLED', 'the recorded signed_out_run is not CANCELLED');
  const { c, sessionId } = await setup({ runs: [run] }, t);
  const start = c.out.length;
  await askM3(c, sessionId, 'write a', 'the prompt whose run was stopped by the sign-out');
  await settle();
  const runId = run.result.body.runId;
  const verdict = verdictMessages(updatesSince(c, sessionId, start)).find((u) => u.messageId === 'verdict-' + runId);
  assert.ok(verdict, 'no verdict message: ' + JSON.stringify(updatesSince(c, sessionId, start)).slice(0, 2000));
  assert.ok(String(verdict.content?.text).includes(SIGNED_OUT_WORDS), 'the verdict does not say why the run stopped: ' + verdict.content?.text);
});
