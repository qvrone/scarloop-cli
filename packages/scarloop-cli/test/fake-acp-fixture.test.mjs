// The fixtures the job tests stand on (doc 8.1 "Fixture work (unit U6)" and 8.2). THESE TESTS PASS ON PURPOSE: they
// test the test code, which is written in this unit. Every behaviour has a test that fails when it is switched off, so
// a job test cannot go green because the fixture silently did nothing. Nothing here touches the job feature; if one of
// these fails, the job tests that depend on it prove nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { FAKE, childWorld, planText, pollWrites, world, T0 } from './job-helpers.mjs';

// A raw ACP client: initialize, session/new, one prompt. Agent requests are answered with errors/cancelled, and recorded.
async function drive(args, { env = {}, prompt = 'plan please' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-fx-'));
  const child = spawn(process.execPath, [FAKE, ...args], { cwd: dir, env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const seen = { updates: [], requests: [], text: '' };
  let nextId = 1;
  const waiting = new Map();
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const call = (method, params) => new Promise((r) => { const id = nextId++; waiting.set(id, r); write({ jsonrpc: '2.0', id, method, params }); });
  createInterface({ input: child.stdout }).on('line', (l) => {
    let m; try { m = JSON.parse(l); } catch { return; }
    if (m.method === 'session/update') { seen.updates.push(m.params.update); if (m.params.update.sessionUpdate === 'agent_message_chunk') seen.text += m.params.update.content.text; }
    else if (m.method) { seen.requests.push(m.method); write({ jsonrpc: '2.0', id: m.id, ...(m.method === 'session/request_permission' ? { result: { outcome: { outcome: 'cancelled' } } } : { error: { code: -32602, message: 'refused' } }) }); }
    else if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  });
  await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const s = await call('session/new', { cwd: dir, mcpServers: [], _meta: { claudeCode: { options: { tools: [] } } } });
  seen.modes = s.result.modes?.availableModes?.map((x) => x.id) ?? null;
  await call('session/prompt', { sessionId: s.result.sessionId, prompt: [{ type: 'text', text: prompt }] });
  child.kill('SIGKILL');
  return { ...seen, dir };
}
const tmp = (name) => join(mkdtempSync(join(tmpdir(), 'scarloop-fxf-')), name);
const linesOf = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('fixture: --reply-seq answers the n-th prompt with the n-th text and repeats the last; the count file carries the count across a restart', async () => {
  const count = tmp('count');
  const a = await drive(['--reply-seq', 'one|two', '--count-file', count]);
  assert.equal(a.text, 'one');
  const b = await drive(['--reply-seq', 'one|two', '--count-file', count]); // a second PROCESS: the file continues the count
  assert.equal(b.text, 'two');
  const c = await drive(['--reply-seq', 'one|two', '--count-file', count]);
  assert.equal(c.text, 'two', 'the last text repeats');
  assert.equal(readFileSync(count, 'utf8').split('\n').filter(Boolean).length, 3);
  const without = await drive(['--reply-seq', 'one|two']);
  assert.equal(without.text, 'one', 'with no count file a fresh process starts again at the first text (the switch is real)');
});

test('fixture: --toolcall, --tool-update-only, --permission and --fsread each send exactly that request and nothing when switched off', async () => {
  const ev = tmp('events');
  const off = await drive(['--reply', 'x', '--events-file', ev]);
  assert.deepEqual(off.updates.filter((u) => u.sessionUpdate !== 'agent_message_chunk'), []);
  assert.deepEqual(off.requests, []);
  const tc = await drive(['--reply', 'x', '--toolcall']);
  assert.equal(tc.updates.filter((u) => u.sessionUpdate === 'tool_call').length, 1);
  const lone = await drive(['--reply', 'x', '--tool-update-only']);
  assert.deepEqual(lone.updates.map((u) => u.sessionUpdate).filter((k) => k.startsWith('tool_call')), ['tool_call_update']);
  const perm = await drive(['--reply', 'x', '--permission', '--events-file', ev]);
  assert.deepEqual(perm.requests, ['session/request_permission']);
  const fsr = await drive(['--reply', 'x', '--fsread', '--events-file', ev]);
  assert.deepEqual(fsr.requests, ['fs/read_text_file']);
  const events = linesOf(ev);
  assert.equal(events.find((e) => e.ev === 'permission').outcome.outcome, 'cancelled');
  assert.equal(events.find((e) => e.ev === 'fsread').ok, false);
});

test('fixture: --modes offers exactly those modes (none when absent), --meta-file --dump-env --prompt-file record what the agent got, --pid-file its pid', async () => {
  assert.equal((await drive(['--reply', 'x'])).modes, null);
  const meta = tmp('meta'); const envf = tmp('env'); const pr = tmp('prompts'); const pid = tmp('pid');
  const d = await drive(['--reply', 'x', '--modes', 'default,plan', '--meta-file', meta, '--dump-env', envf, '--prompt-file', pr, '--pid-file', pid], { env: { SOME_KEY: 'v' }, prompt: 'the planner prompt' });
  assert.deepEqual(d.modes, ['default', 'plan']);
  assert.deepEqual(JSON.parse(readFileSync(meta, 'utf8')), { claudeCode: { options: { tools: [] } } });
  assert.equal(JSON.parse(readFileSync(envf, 'utf8')).SOME_KEY, 'v');
  assert.equal(linesOf(pr)[0].text, 'the planner prompt');
  assert.ok(Number(readFileSync(pid, 'utf8')) > 0);
});

test('fixture: --delay-ms holds the answer back; --post-file makes real HTTP requests over a unix socket and records the status', async () => {
  const t0 = Date.now();
  await drive(['--reply', 'x', '--delay-ms', '300']);
  assert.ok(Date.now() - t0 >= 300, 'the delay is real');
  const w = await world();
  try {
    const post = tmp('post.json');
    writeFileSync(post, JSON.stringify({ sock: w.h.socketPath, requests: [{ method: 'GET', path: '/v1/health' }, { method: 'GET', path: '/v1/no-such-route' }] }));
    await drive(['--reply', 'x', '--post-file', post]);
    assert.deepEqual(linesOf(post + '.out').map((o) => o.status), [200, 404]);
  } finally { await w.stop(); }
});

test('plumbing: a signed-in harness on a fake clock with the fake planner as `claude`, no Scarloop model, the sleep seam moves the clock', async () => {
  const w = await world();
  try {
    const health = await w.req('GET', '/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.state, 'READY');
    assert.equal(w.deps.acpAgents.claude.command, process.execPath);
    await w.deps.sleep(2000);
    assert.equal(w.now(), T0 + 2000);
    assert.equal(w.deps.env.SARVAM_API_KEY, undefined, 'the harness under test holds no Sarvam key');
    assert.throws(() => w.deps.makeProvider(), /Scarloop model/);
  } finally { await w.stop(); }
});

test('plumbing: the child-process harness boots on real files, answers over stdin, follows the clock file, dies on SIGKILL; a second child on the same home boots', async () => {
  const c = await childWorld();
  try {
    const p = await c.start();
    assert.equal(p.boot.boot, 'ok', JSON.stringify(p.boot) + p.stderr());
    assert.equal((await p.req('GET', '/v1/health')).status, 200);
    c.setClock(T0 + 5 * 60_000);
    assert.equal((await p.send({ cmd: 'tick' })).ok, true);
    const gone = await p.kill9();
    assert.equal(gone.signal, 'SIGKILL');
    const q = await c.start();
    assert.equal(q.boot.boot, 'ok', JSON.stringify(q.boot) + q.stderr());
    await q.stopClean();
  } finally { await c.cleanup(); }
});

test('plumbing: pollWrites sees each rewrite of a file (a new inode or a new mtime) and counts one state for a file never touched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-pw-'));
  const f = join(dir, 'x.md');
  const p = pollWrites(f);
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(f, 'one');
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(f + '.tmp', 'two');
  renameSync(f + '.tmp', f);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p.stop().length, 2, 'the create and the replace');
  assert.equal(existsSync(f), true);
  const q = pollWrites(f);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(q.stop().length, 1, 'untouched: one state');
  assert.equal(planText([['a', 'b']]).includes('file.write'), true);
});

test('fixture: session/new is recorded with its cwd, the cwd entries and mcpServers; --ignore-cancel survives a cancel and the default exits; --crash-on-prompt exits at the prompt', async () => {
  const ev = tmp('events');
  const d = await drive(['--reply', 'x', '--events-file', ev]);
  const s = linesOf(ev).find((e) => e.ev === 'session/new');
  assert.equal(s.cwd, d.dir);
  assert.deepEqual(s.entries, []);
  assert.deepEqual(s.mcpServers, []);
  const start = (args) => { const child = spawn(process.execPath, [FAKE, ...args], { stdio: ['pipe', 'pipe', 'ignore'] }); const exited = new Promise((r) => child.once('exit', (c) => r(c))); return { child, exited }; };
  const send = (p, m) => p.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const polite = start(['--reply', 'x']);
  send(polite, { id: 1, method: 'initialize', params: {} });
  send(polite, { id: 2, method: 'session/new', params: { cwd: process.cwd() } });
  send(polite, { method: 'session/cancel', params: { sessionId: 'fake-session-1' } });
  assert.equal(await polite.exited, 0, 'by default a cancel ends the process');
  const stubborn = start(['--reply', 'x', '--ignore-cancel']);
  send(stubborn, { id: 1, method: 'initialize', params: {} });
  send(stubborn, { id: 2, method: 'session/new', params: { cwd: process.cwd() } });
  send(stubborn, { method: 'session/cancel', params: { sessionId: 'fake-session-1' } });
  const alive = await Promise.race([stubborn.exited.then(() => false), new Promise((r) => setTimeout(() => r(true), 400))]);
  assert.equal(alive, true, '--ignore-cancel keeps running');
  stubborn.child.kill('SIGKILL');
  const crash = start(['--reply', 'x', '--crash-on-prompt']);
  send(crash, { id: 1, method: 'initialize', params: {} });
  send(crash, { id: 2, method: 'session/new', params: { cwd: process.cwd() } });
  send(crash, { id: 3, method: 'session/prompt', params: { sessionId: 'fake-session-1', prompt: [{ type: 'text', text: 'plan' }] } });
  assert.equal(await crash.exited, 7);
});
