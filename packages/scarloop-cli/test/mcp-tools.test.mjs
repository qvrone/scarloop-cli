// Scarloop's tools for Claude over MCP (`scarloop_run`, `scarloop_scratch_test`), with a snapshot tick before and after each
// call. Headless: no window, no real Claude, no network (the fake ACP adapter of acp-model-helpers.mjs; a fake harness
// socket for MCP1).
//
// Sabotage (each must turn the named case red; revert after):
//   skip the secret check in harness.mjs op 'tool' (sameSecret) -> MCP3 fails (the wrong secret and the
//                          second job's secret are answered 200, and a tick/step reaches the first job's stream)
//   drop the `before` tick in harness.mjs op 'tool' -> MCP2 fails ("a tick comes before the step")
//   make recallFor (memory-store.mjs) read every project's facts under data/memory, not only the job's
//                          own projectKey                                                -> MCP5 fails ("a second project's facts never appear")
//   skip the token check in harness.mjs op 'reply' (sameSecret on job.cancelToken)
//                                                                                        -> MCP6 fails (the wrong-token reply is answered,
//                                                                                           not 403, and the MCP answer carries its lines)
import './temp-root.mjs';
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harnessPaths, harnessRequest, harnessStream } from './front-helpers.mjs';
import { acpSetup, makeAdapter } from './acp-model-helpers.mjs';
import { toolAnswer } from '../src/mcp-tools-server.mjs';
import { createHash } from 'node:crypto';
import { memoryDir, projectKey } from '../src/memory-store.mjs';

const BIN = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));
const JOBS = '/v1/acp-jobs';

/** A JSON-RPC client on a child's stdin/stdout; every stdout line is kept (each must be JSON-RPC). */
function mcpClient(child) {
  let buf = '';
  const lines = [];
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      lines.push(line);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  let next = 1;
  return {
    lines,
    call: (method, params) => new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    }),
    notify: (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n'),
  };
}

test('MCP1 `scarloop mcp-tools`: initialize, tools/list (four tools), tools/call scarloop_run posts ONE op:tool with the env job id and secret; the answer starts with "exit 0"', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mcpt-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 });
  const sock = harnessPaths(home).socket;
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ exitCode: 0, scratch: null, tail: 'hello from the fake harness' }));
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => new Promise((r) => server.close(r)));

  const child = spawn(process.execPath, [BIN, 'mcp-tools'], { env: { ...process.env, SCARLOOP_HOME: home, SCARLOOP_JOB: 'job-mcp1', SCARLOOP_JOB_SECRET: 'secret-mcp1', SCARLOOP_NO_SOLVER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const rpc = mcpClient(child);

  const init = await rpc.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.deepEqual(init.result, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'scarloop', version: '1' } });
  rpc.notify('notifications/initialized');

  const list = await rpc.call('tools/list');
  const tools = list.result.tools;
  assert.deepEqual(tools.map((x) => x.name), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_recall', 'scarloop_reason']);
  const [run, scratch, recall, reason] = tools;
  assert.deepEqual(reason.inputSchema.required, ['ask']);
  assert.deepEqual(reason.inputSchema.properties.ask.enum, ['next', 'missing', 'why', 'what_if', 'repair']);
  assert.match(reason.description, /derived by rules, not guessed/);
  assert.deepEqual(recall.inputSchema.required, ['about']);
  assert.match(recall.description, /code-observed facts only/);
  assert.match(run.description, /only runs made with this tool \(or scarloop_scratch_test\) count as proof/);
  assert.deepEqual(run.inputSchema.required, ['command']);
  assert.deepEqual(Object.keys(run.inputSchema.properties), ['command', 'args']);
  assert.equal(run.inputSchema.properties.args.type, 'array');
  assert.match(scratch.description, /throwaway Postgres/);
  assert.deepEqual(Object.keys(scratch.inputSchema.properties), ['command', 'args', 'migrations']);

  const unknown = await rpc.call('no/such/method');
  assert.equal(unknown.error?.code, -32601, 'an unknown method with an id is -32601');

  const called = await rpc.call('tools/call', { name: 'scarloop_run', arguments: { command: 'echo' } });
  assert.equal(called.result.isError, undefined, JSON.stringify(called.result));
  assert.ok(called.result.content[0].text.startsWith('exit 0'), called.result.content[0].text);
  assert.match(called.result.content[0].text, /hello from the fake harness/);

  assert.equal(requests.length, 1, 'exactly one request reached the harness');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, JOBS);
  assert.deepEqual(requests[0].body, { op: 'tool', jobId: 'job-mcp1', secret: 'secret-mcp1', tool: 'scarloop_run', args: { command: 'echo' } });

  child.stdin.end();
  assert.equal(await exited, 0);
  for (const line of rpc.lines) {
    const m = JSON.parse(line); // stdout carries JSON-RPC lines only
    assert.equal(m.jsonrpc, '2.0');
  }
  // initialize, tools/list, the unknown method and tools/call: the notification got no answer.
  assert.equal(rpc.lines.length, 4);
});

test('MCP7 (U12a) with SCARLOOP_NO_REASON=1 tools/list has no scarloop_reason, and a call to it is refused as unknown (nothing reaches the harness)', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mcpt7-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, 'mcp-tools'], { env: { ...process.env, SCARLOOP_HOME: home, SCARLOOP_JOB: 'job-mcp7', SCARLOOP_JOB_SECRET: 'secret-mcp7', SCARLOOP_NO_REASON: '1', SCARLOOP_NO_SOLVER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const rpc = mcpClient(child);
  await rpc.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const list = await rpc.call('tools/list');
  assert.deepEqual(list.result.tools.map((x) => x.name), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_recall']);
  const called = await rpc.call('tools/call', { name: 'scarloop_reason', arguments: { ask: 'next' } });
  assert.equal(called.result.isError, true);
  assert.equal(called.result.content[0].text, 'refused: no Scarloop tool named scarloop_reason');
  child.stdin.end();
  assert.equal(await exited, 0);
});

test('MCP8 every tool in tools/list is always-load (no ToolSearch turn) and scarloop_run says a server test cannot listen here', { timeout: 60_000 }, async (t) => {
  // Sabotage: dropping ALWAYS_LOAD or the no-network sentence turns this red.
  const home = mkdtempSync(join(tmpdir(), 'mcpt8-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, 'mcp-tools'], { env: { ...process.env, SCARLOOP_HOME: home, SCARLOOP_JOB: 'job-mcp8', SCARLOOP_JOB_SECRET: 'secret-mcp8', SCARLOOP_NO_SOLVER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const rpc = mcpClient(child);
  await rpc.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const { tools } = (await rpc.call('tools/list')).result;
  assert.equal(tools.length, 4);
  for (const x of tools) assert.equal(x._meta?.['anthropic/alwaysLoad'], true, x.name + ' is loaded in the first prompt, not behind ToolSearch');
  const run = tools.find((x) => x.name === 'scarloop_run');
  assert.match(run.description, /not even localhost/);
  assert.match(run.description, /listen\) fails here with EPERM/);
  child.stdin.end();
  assert.equal(await exited, 0);
});

// ---- MCP2-MCP4: a real harness with the fake ACP adapter (as acp-jobs.test.mjs) ----

/** The sandbox runner for the real scarloop_run in MCP2 (the shared helper pins none, so most harness tests run no command). */
const RUNNER = [process.env.SCARLOOP_SANDBOX_BIN, join(dirname(fileURLToPath(import.meta.url)), '../../../target/release/scarloop-sandbox')].find((p) => p && existsSync(p)) ?? null;
/** A harness whose job MCP list is a spy that keeps each job's secret; node is on the harness PATH for scarloop_run. */
async function jobSetup(t, ms = 6000, extraDeps = {}) {
  const adapter = makeAdapter({ replies: [[{ do: 'wait', ms }]] });
  const secrets = new Map();
  const c = await acpSetup({
    // The sandbox runner travels with the env: with no runner the gate rightly refuses every command.
    adapter, env: { PATH: adapter.dir + delimiter + dirname(process.execPath), ...(process.env.SCARLOOP_SANDBOX_BIN ? { SCARLOOP_SANDBOX_BIN: process.env.SCARLOOP_SANDBOX_BIN } : {}) },
    deps: { acpJobMcp: ({ jobId, secret }) => { secrets.set(jobId, secret); return []; }, ...(RUNNER ? { sandboxBinary: RUNNER } : {}), ...extraDeps },
  });
  t.after(() => c.stop());
  const open = async () => {
    const r = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project }, 30_000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.jobId;
  };
  /** Starts a prompt; `ready` resolves once its run line arrived (the job's writer is set). */
  const prompt = (jobId) => {
    const events = [];
    let ready;
    const isReady = new Promise((r) => { ready = r; });
    const done = harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text: 'work' }, (e) => { events.push(e); if (e.type === 'run') ready(); }, 60_000);
    return { events, done, ready: Promise.race([isReady, done]) };
  };
  const tool = (jobId, secret, toolName, args) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret, tool: toolName, args }, 60_000);
  return { c, secrets, open, prompt, tool };
}

test('MCP2 scarloop_run during a prompt: tick, then ONE step with exitCode 3 and a signed rule, then tick; result.toolCalls holds it', { timeout: 120_000, skip: RUNNER ? false : 'the scarloop-sandbox runner is not built (set SCARLOOP_SANDBOX_BIN or build crates/scarloop-sandbox)' }, async (t) => {
  const s = await jobSetup(t);
  const jobId = await s.open();
  const secret = s.secrets.get(jobId);
  assert.match(secret, /^[0-9a-f]{64}$/, 'the spy saw the job secret');
  const p = s.prompt(jobId);
  await p.ready;
  // A script file, not `node -e`: the gate's shell rules rightly refuse inline code.
  writeFileSync(join(s.c.project, 'exit3.mjs'), 'process.exit(3);\n');
  const r = await s.tool(jobId, secret, 'scarloop_run', { command: 'node', args: ['exit3.mjs'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.exitCode, 3, JSON.stringify(r.body));
  assert.equal(typeof r.body.tail, 'string');
  assert.equal(toolAnswer(r.status, r.body).content[0].text.split('\n')[0], 'exit 3');

  const done = await p.done;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const seq = p.events.filter((e) => e.type === 'tick' || e.type === 'step');
  assert.equal(seq.length, 3, JSON.stringify(seq));
  assert.deepEqual(seq[0], { type: 'tick', reason: 'before scarloop_run' }, 'a tick comes before the step');
  const step = seq[1];
  assert.equal(step.type, 'step');
  assert.equal(step.tool, 'shell.run');
  assert.equal(step.state, 'VERIFIED', JSON.stringify(step));
  assert.equal(step.exitCode, 3);
  assert.equal(typeof step.ruleId, 'string');
  assert.ok(step.ruleId.length > 0, 'a signed rule names the decision');
  assert.match(step.auditDigest, /^[0-9a-f]{64}$/, 'the signed line\'s digest');
  assert.match(step.readbackDigest, /^[0-9a-f]{64}$/, 'the read-back proof of the exit code and output');
  assert.equal(step.label, 'node exit3.mjs');
  assert.deepEqual(seq[2], { type: 'tick', reason: 'after scarloop_run' });

  assert.equal(done.body.toolCalls.length, 1, JSON.stringify(done.body.toolCalls));
  const call = done.body.toolCalls[0];
  assert.equal(call.tool, 'shell.run');
  assert.equal(call.state, 'VERIFIED');
  assert.equal(call.exitCode, 3);
  assert.equal(call.scratch, null);
  assert.equal(typeof call.tail, 'string');
  assert.ok(Object.hasOwn(call, 'summary'));
});

test('MCP3 a wrong secret is 403 and nothing runs; a second job\'s secret cannot post into the first job', { timeout: 120_000 }, async (t) => {
  const s = await jobSetup(t);
  const first = await s.open();
  const second = await s.open();
  const secretOfSecond = s.secrets.get(second);
  assert.notEqual(s.secrets.get(first), secretOfSecond, 'each job has its own secret');
  const p = s.prompt(first);
  await p.ready;
  const args = { command: 'node', args: ['-e', 'process.exit(0)'] };

  const wrong = await s.tool(first, 'f'.repeat(64), 'scarloop_run', args);
  assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
  assert.equal(wrong.body.code, 'BAD_SECRET');
  const short = await s.tool(first, 'x', 'scarloop_run', args);
  assert.equal(short.status, 403, 'a secret of another length is refused too');
  const none = await s.tool(first, undefined, 'scarloop_run', args);
  assert.equal(none.status, 403, 'no secret is refused');
  const crossed = await s.tool(first, secretOfSecond, 'scarloop_run', args);
  assert.equal(crossed.status, 403, JSON.stringify(crossed.body));
  assert.equal(crossed.body.code, 'BAD_SECRET');

  const done = await p.done;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(p.events.filter((e) => e.type === 'tick' || e.type === 'step'), [], 'nothing ran: no tick and no step on the stream');
  assert.deepEqual(done.body.toolCalls, []);

  // With no prompt in progress, even the right secret runs nothing (409 NO_PROMPT).
  const idle = await s.tool(first, s.secrets.get(first), 'scarloop_run', args);
  assert.equal(idle.status, 409, JSON.stringify(idle.body));
  assert.equal(idle.body.code, 'NO_PROMPT');
  // An unknown job is 404.
  assert.equal((await s.tool('no-such-job', secretOfSecond, 'scarloop_run', args)).status, 404);
});

test('MCP4 scarloop_run rm -rf / is refused by the gate\'s shell rules: a DENIED step on the stream, and the MCP answer is isError', { timeout: 120_000 }, async (t) => {
  const s = await jobSetup(t);
  const jobId = await s.open();
  const p = s.prompt(jobId);
  await p.ready;
  const r = await s.tool(jobId, s.secrets.get(jobId), 'scarloop_run', { command: 'rm', args: ['-rf', '/'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(typeof r.body.refused, 'string', JSON.stringify(r.body));
  assert.equal(r.body.exitCode, undefined);
  const answer = toolAnswer(r.status, r.body);
  assert.equal(answer.isError, true);
  assert.ok(answer.content[0].text.startsWith('refused: '), answer.content[0].text);

  const done = await p.done;
  const steps = p.events.filter((e) => e.type === 'step');
  assert.equal(steps.length, 1, JSON.stringify(steps));
  assert.equal(steps[0].tool, 'shell.run');
  assert.equal(steps[0].state, 'DENIED');
  assert.equal(steps[0].exitCode, undefined, 'a refused command has no exit code');
  assert.deepEqual(done.body.toolCalls.map((x) => [x.tool, x.state, x.exitCode]), [['shell.run', 'DENIED', null]]);
});

test('MCP5 (U8b) scarloop_recall {about:"appointments"} returns the job project\'s matching fresh fact, never a second project\'s; no gate call, no tick', { timeout: 120_000 }, async (t) => {
  const s = await jobSetup(t);
  const project = s.c.project;
  mkdirSync(join(project, 'migrations'), { recursive: true });
  const sql = 'CREATE TABLE appointments (id int);\n';
  writeFileSync(join(project, 'migrations', '001_appointments.sql'), sql);
  const at = '2026-11-25T00:00:00.000Z';
  const fact = (o) => ({ id: createHash('sha256').update(JSON.stringify(o)).digest('hex'), job: 'old', at, ...o });
  const write = (key, facts, episodes = []) => {
    const d = memoryDir(s.c.home, key);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'facts.jsonl'), facts.map((f) => JSON.stringify(f)).join('\n') + '\n');
    if (episodes.length) writeFileSync(join(d, 'episodes.jsonl'), episodes.map((e) => JSON.stringify(e)).join('\n') + '\n');
  };
  const mine = projectKey(project);
  const other = 'f'.repeat(40);
  assert.notEqual(mine, other);
  write(mine, [
    fact({ kind: 'slot', subject: 'table', value: 'appointments', source: { path: 'migrations/001_appointments.sql', sha256: createHash('sha256').update(sql).digest('hex') } }),
    fact({ kind: 'slot', subject: 'table', value: 'users', source: null }),
  ], [{ v: 1, job: 'old', step: 's0', at, changed: [{ path: 'migrations/001_appointments.sql', sha256Before: null, sha256After: null, role: 'source' }], commands: [], checks: [], slots: {} }]);
  // Sabotage: a recall that opens every project's file (not only the job's own key) lets this line through and turns MCP5 red.
  write(other, [fact({ kind: 'slot', subject: 'table', value: 'appointments_of_another_project', source: null })]);

  const jobId = await s.open();
  const p = s.prompt(jobId);
  await p.ready;
  const r = await s.tool(jobId, s.secrets.get(jobId), 'scarloop_recall', { about: 'APPOINTMENTS' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(typeof r.body.recall, 'string', JSON.stringify(r.body));
  assert.match(r.body.recall, /^- table = appointments \(from migrations\/001_appointments\.sql\)$/m);
  assert.doesNotMatch(r.body.recall, /another_project/, 'a second project\'s facts never appear');
  assert.doesNotMatch(r.body.recall, /users/, 'only matching facts');
  assert.ok(r.body.recall.length <= 1024);
  assert.equal(r.body.episodes, 1);
  const answer = toolAnswer(r.status, r.body);
  assert.equal(answer.isError, undefined);
  assert.match(answer.content[0].text, /table = appointments/);
  assert.match(answer.content[0].text, /1 earlier step touched a matching path/);
  // a stale fact is dropped: the migration changed
  writeFileSync(join(project, 'migrations', '001_appointments.sql'), 'CREATE TABLE bookings (id int);\n');
  const stale = await s.tool(jobId, s.secrets.get(jobId), 'scarloop_recall', { about: 'appointments' });
  assert.equal(stale.body.recall, '', JSON.stringify(stale.body));
  const bad = await s.tool(jobId, s.secrets.get(jobId), 'scarloop_recall', { about: '' });
  assert.equal(bad.status, 400);
  const wrong = await s.tool(jobId, 'f'.repeat(64), 'scarloop_recall', { about: 'appointments' });
  assert.equal(wrong.status, 403, 'the job secret is still checked');

  const done = await p.done;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(p.events.filter((e) => e.type === 'tick' || e.type === 'step'), [], 'recall emits no tick and calls no gated tool');
  assert.deepEqual(done.body.toolCalls, []);
});

/** Resolves with the first event `pick` accepts, polling `events` (rejects after `ms`). */
async function eventOf(events, pick, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const e = events.find(pick);
    if (e) return e;
    if (Date.now() > end) throw new Error('no such event on the stream: ' + JSON.stringify(events));
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('MCP6 (U11a) scarloop_reason is relayed: a `reason` event on the prompt\'s stream; only a reply with THIS prompt\'s token answers it; no reply is the timeout answer', { timeout: 120_000 }, async (t) => {
  const s = await jobSetup(t, 6000, { reasonTimeoutMs: 400 });
  const jobId = await s.open();
  const secret = s.secrets.get(jobId);
  const p = s.prompt(jobId);
  await p.ready;
  const token = p.events.find((e) => e.type === 'run')?.cancelToken;
  assert.equal(typeof token, 'string', 'the run event carries the prompt\'s token');
  const reply = (body) => harnessRequest(s.c.h.socketPath, 'POST', JOBS, { op: 'reply', jobId, ...body }, 30_000);

  // Asked; the harness relays it and waits.
  const asked = s.tool(jobId, secret, 'scarloop_reason', { ask: 'next' });
  const ev = await eventOf(p.events, (e) => e.type === 'reason');
  assert.equal(typeof ev.id, 'string');
  assert.deepEqual(ev.args, { ask: 'next' });

  const wrong = await reply({ id: ev.id, token: 'f'.repeat(token.length), lines: ['forged line'] });
  assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
  assert.equal(wrong.body.code, 'BAD_TOKEN');
  assert.equal((await reply({ id: ev.id, lines: ['no token'] })).status, 403, 'no token is refused too');

  // The right token answers the waiting call with those lines.
  const ok = await reply({ id: ev.id, token, lines: ['startable now: s1', 'done means: c1 proven'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const r = await asked;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reason, 'startable now: s1\ndone means: c1 proven');
  assert.doesNotMatch(r.body.reason, /forged/);
  const answer = toolAnswer(r.status, r.body);
  assert.equal(answer.isError, undefined);
  assert.equal(answer.content[0].text, 'startable now: s1\ndone means: c1 proven');

  // The id is spent: a second reply is 404. An unknown id is 404.
  assert.equal((await reply({ id: ev.id, token, lines: ['again'] })).status, 404);
  assert.equal((await reply({ id: 'no-such-question', token, lines: [] })).status, 404);

  // No reply: the timeout answer, as an error.
  const late = await s.tool(jobId, secret, 'scarloop_reason', { ask: 'why', about: 's1' });
  assert.equal(late.status, 200, JSON.stringify(late.body));
  assert.equal(late.body.reason, 'the reasoner did not answer in time');
  const lateAnswer = toolAnswer(late.status, late.body);
  assert.equal(lateAnswer.isError, true);
  assert.equal(lateAnswer.content[0].text, 'the reasoner did not answer in time');

  // A bad ask is 400 and relays nothing.
  const before = p.events.filter((e) => e.type === 'reason').length;
  assert.equal((await s.tool(jobId, secret, 'scarloop_reason', { ask: 'guess' })).status, 400);
  assert.equal(p.events.filter((e) => e.type === 'reason').length, before);

  const done = await p.done;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(p.events.filter((e) => e.type === 'tick' || e.type === 'step'), [], 'reason emits no tick and calls no gated tool');
  assert.deepEqual(done.body.toolCalls, []);
  // After the prompt its token is spent: no reply is accepted.
  assert.equal((await reply({ id: ev.id, token, lines: [] })).status, 403);
});
