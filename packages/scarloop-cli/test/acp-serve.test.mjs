// `scarloop acp serve`: framing, initialize, sessions, modes, close, prompt blocks. The harness is the fake in
// acp-serve-helpers.mjs replaying runs recorded from the real harness. No live model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  fakeHarness, homeAndProject, init, open, runOf, fixture, startServer, READY, recordedHealth, healthWithState, healthWithStatus,
  noHarnessAnswer,
} from './acp-serve-helpers.mjs';

let nextId = 1;
const id = () => ++nextId;
const settle = () => new Promise((r) => setTimeout(r, 30));
const req = (method, params, rid = id()) => ({ jsonrpc: '2.0', id: rid, method, params });
const promptMsg = (sessionId, prompt, rid = id()) => req('session/prompt', { sessionId, prompt }, rid);
const text = (t) => ({ type: 'text', text: t });

async function until(cond, ms = 3000) {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function within(p, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('not done in ' + ms + ' ms')), ms); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}

// Send one request, expect one error reply with this code, and no second reply for the same id.
async function errorOf(c, msg, code) {
  c.send(msg);
  const r = await c.reply(msg.id);
  assert.equal(r.error?.code, code, JSON.stringify(r));
  await settle();
  assert.equal(c.out.filter((m) => m.id === msg.id && !m.method).length, 1, 'one reply for id ' + msg.id);
  return r;
}

// Send one request, expect a result, and no second reply for the same id.
async function okOf(c, msg) {
  c.send(msg);
  const r = await c.reply(msg.id);
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.ok(Object.hasOwn(r, 'result'), JSON.stringify(r));
  return r;
}

function setup({ health = READY, runs = [], auto = false } = {}, t) {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ health, runs });
  const c = startServer({ harness: f.harness, auto, homeDir });
  t.after(() => c.end());
  return { ...f, c, homeDir, proj };
}

function initResult(version) {
  return {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { close: {} },
    },
    agentInfo: { name: 'scarloop', title: 'Scarloop', version },
    authMethods: [],
  };
}

test('T2: before initialize every request is -32600; a second initialize is -32600', async (t) => {
  const { c, proj } = setup({}, t);
  await errorOf(c, req('session/new', { cwd: proj, mcpServers: [] }), -32600);
  await errorOf(c, req('foo/bar', {}), -32600);
  const first = await init(c);
  assert.equal(first.result.protocolVersion, 1);
  await errorOf(c, req('initialize', { protocolVersion: 1, clientCapabilities: {} }), -32600);
});

test('T3: initialize answers protocol 1 whatever the client sends and advertises only what Scarloop does', async (t) => {
  for (const pv of [2, 0, undefined]) {
    const { c } = setup({}, t);
    const params = { clientCapabilities: {}, clientInfo: { name: 'test-editor' } };
    if (pv !== undefined) params.protocolVersion = pv;
    const r = await okOf(c, req('initialize', params));
    assert.deepEqual(r.result, initResult('9.9.9'));
    await settle();
    assert.equal(c.out.filter((m) => m.id === r.id && !m.method).length, 1);
    assert.ok(c.logs.some((l) => String(l).includes('test-editor')), JSON.stringify(c.logs));
    assert.ok(!c.raw.some((l) => l.includes('test-editor')));
  }
});

test('T4-cwd: session/new refuses a cwd that is relative, missing, a file, the home folder or outside home; a non-string', async (t) => {
  const { c, homeDir, proj, requests } = setup({}, t);
  await init(c);
  const bad = ['.', 'proj', homeDir + '/nope', homeDir + '/proj/README.md', homeDir, dirname(homeDir), 42, undefined];
  for (const cwd of bad) {
    const params = { mcpServers: [] };
    if (cwd !== undefined) params.cwd = cwd;
    await errorOf(c, req('session/new', params), -32602);
  }
  assert.equal(requests.filter((r) => r.path === '/v1/health').length, 0);
  const good = await okOf(c, req('session/new', { cwd: proj, mcpServers: [] }));
  assert.equal(typeof good.result.sessionId, 'string');
  assert.equal(requests.filter((r) => r.path === '/v1/health').length, 1);
});

test('T4-health: SIGNED_OUT is -32000; no harness and AUDIT_FAILED are -32603 naming the fix; an unknown state or status is -32603', async (t) => {
  const health = [
    recordedHealth('SIGNED_OUT'),
    noHarnessAnswer(),
    recordedHealth('AUDIT_FAILED'),
    healthWithState(READY, 'WEIRD'), // not recordable: the harness has no such state today
    healthWithStatus(READY, 500), // not recordable: the harness answers health 200 whenever it answers
    READY,
  ];
  const { c, proj } = setup({ health }, t);
  await init(c);
  const params = { cwd: proj, mcpServers: [] };
  const signedOut = await errorOf(c, req('session/new', params), -32000);
  assert.match(signedOut.error.message, /scarloop login/);
  const none = await errorOf(c, req('session/new', params), -32603);
  assert.match(none.error.message, /scarloop start/);
  const audit = await errorOf(c, req('session/new', params), -32603);
  assert.match(audit.error.message, /restart/);
  await errorOf(c, req('session/new', params), -32603);
  await errorOf(c, req('session/new', params), -32603);
  const ok = await okOf(c, req('session/new', params));
  assert.equal(typeof ok.result.sessionId, 'string');
});

test('T4-new-fields: additionalDirectories and systemPrompt are refused; an empty additionalDirectories is accepted', async (t) => {
  const { c, proj } = setup({}, t);
  await init(c);
  await errorOf(c, req('session/new', { cwd: proj, mcpServers: [], additionalDirectories: ['/x'] }), -32602);
  await errorOf(c, req('session/new', { cwd: proj, mcpServers: [], systemPrompt: 'be nice' }), -32602);
  await okOf(c, req('session/new', { cwd: proj, mcpServers: [], additionalDirectories: [] }));
  await okOf(c, req('session/new', { cwd: proj, mcpServers: [], systemPrompt: null }));
});

test('T5: stdio MCP servers are named, never their command, args or env; http and sse are refused', async (t) => {
  const { c, proj } = setup({}, t);
  await init(c);
  const r = await okOf(c, req('session/new', { cwd: proj, mcpServers: [{ name: 'files', command: '/bin/secret-cmd', args: ['--x'], env: [{ name: 'K', value: 's3cret' }] }] }));
  assert.deepEqual(r.result._meta.scarloop.mcpServersIgnored, ['files']);
  const idx = c.out.indexOf(r);
  await until(() => c.out.length > idx + 1);
  const next = c.out[idx + 1];
  assert.equal(next.method, 'session/update');
  assert.equal(next.params.sessionId, r.result.sessionId);
  assert.equal(next.params.update.sessionUpdate, 'agent_message_chunk');
  assert.match(next.params.update.content.text, /files/);
  assert.match(next.params.update.content.text, /scarloop mcp add/);
  for (const secret of ['s3cret', '--x', 'secret-cmd']) assert.ok(!c.raw.some((l) => l.includes(secret)), secret);

  await errorOf(c, req('session/new', { cwd: proj, mcpServers: [{ type: 'http', name: 'h', url: 'http://x', headers: [] }] }), -32602);
  await errorOf(c, req('session/new', { cwd: proj, mcpServers: [{ type: 'sse', name: 's', url: 'http://x', headers: [] }] }), -32602);
  await errorOf(c, req('session/new', { cwd: proj, mcpServers: 'x' }), -32602);
  await errorOf(c, req('session/new', { cwd: proj, mcpServers: [7] }), -32602);

  const odd = await okOf(c, req('session/new', { cwd: proj, mcpServers: [{ name: 'a\u001b[31mb‮c', command: 'x', args: [], env: [] }] }));
  const shown = JSON.stringify(odd.result);
  const name = odd.result._meta.scarloop.mcpServersIgnored[0];
  assert.ok(!name.includes('\u001b') && !name.includes('‮'), name);
  assert.ok(!shown.includes('‮'));
  const oddIdx = c.out.indexOf(odd);
  await until(() => c.out.length > oddIdx + 1);
  const said = c.out[oddIdx + 1].params.update.content.text;
  assert.ok(!said.includes('\u001b') && !said.includes('‮'), said);
});

test('T5-cap: at most 32 MCP names are listed, then one "and N more"', async (t) => {
  const { c, proj } = setup({}, t);
  await init(c);
  const mcpServers = Array.from({ length: 40 }, (_, i) => ({ name: 's' + i, command: 'x', args: [], env: [] }));
  const r = await okOf(c, req('session/new', { cwd: proj, mcpServers }));
  const names = r.result._meta.scarloop.mcpServersIgnored;
  assert.equal(names.length, 33);
  assert.deepEqual(names.slice(0, 32), Array.from({ length: 32 }, (_, i) => 's' + i));
  assert.equal(names[32], 'and 8 more');
});

test('T23: 50 open sessions, none idle and empty: the 51st is -32603 and none is closed', async (t) => {
  const { c, proj } = setup({}, t);
  await init(c);
  const ids = [];
  for (let i = 0; i < 50; i++) ids.push((await open(c, { cwd: proj, mcpServers: [] })).result.sessionId);
  for (let i = 0; i < 50; i++) {
    const m = promptMsg(ids[i], [text('t' + i)]);
    c.send(m);
    const r = await c.reply(m.id);
    assert.equal(r.error, undefined, JSON.stringify(r));
  }
  const full = await errorOf(c, req('session/new', { cwd: proj, mcpServers: [] }), -32603);
  assert.match(full.error.message, /close one/);
  for (const sessionId of ids) {
    const r = await okOf(c, req('session/set_mode', { sessionId, modeId: 'read' }));
    assert.deepEqual(r.result, {});
  }
});

test('T23-evict: with one empty idle session, it is the one evicted, never a live one or one with history', async (t) => {
  const { c, proj, bodies } = setup({ runs: [runOf('verified', { hold: true })] }, t);
  await init(c);
  const ids = [];
  for (let i = 0; i < 50; i++) ids.push((await open(c, { cwd: proj, mcpServers: [] })).result.sessionId);
  const live = promptMsg(ids[0], [text('t0')]);
  c.send(live);
  await until(() => bodies.length === 1);
  for (let i = 1; i < 50; i++) {
    if (i === 3) continue;
    const m = promptMsg(ids[i], [text('t' + i)]);
    c.send(m);
    const r = await c.reply(m.id);
    assert.equal(r.error, undefined, JSON.stringify(r));
  }
  const fresh = await okOf(c, req('session/new', { cwd: proj, mcpServers: [] }));
  assert.equal(typeof fresh.result.sessionId, 'string');
  await errorOf(c, req('session/set_mode', { sessionId: ids[3], modeId: 'read' }), -32002);
  await errorOf(c, req('session/set_mode', { sessionId: ids[0], modeId: 'read' }), -32602);
  const one = await okOf(c, req('session/set_mode', { sessionId: ids[1], modeId: 'read' }));
  assert.deepEqual(one.result, {});
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: ids[0] } });
  const ended = await c.reply(live.id);
  assert.equal(ended.result?.stopReason, 'cancelled', JSON.stringify(ended));
});

test('T14-modes: ask by default, read after set_mode, auto only with --auto', async (t) => {
  const { c, proj } = setup({}, t);
  await init(c);
  const r = await open(c, { cwd: proj, mcpServers: [] });
  assert.deepEqual(r.result.modes.availableModes.map((m) => m.id), ['ask', 'read']);
  assert.equal(r.result.modes.currentModeId, 'ask');
  const sessionId = r.result.sessionId;
  await errorOf(c, req('session/set_mode', { sessionId, modeId: 'auto' }), -32602);
  const set = await okOf(c, req('session/set_mode', { sessionId, modeId: 'read' }));
  assert.deepEqual(set.result, {});
  const upd = await c.waitFor((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'current_mode_update');
  assert.ok(c.out.indexOf(upd) > c.out.indexOf(set));
  assert.equal(upd.params.sessionId, sessionId);
  assert.equal(upd.params.update.currentModeId, 'read');
  await errorOf(c, req('session/set_mode', { sessionId, modeId: 'nope' }), -32602);

  const a = setup({ auto: true }, t);
  await init(a.c);
  const ra = await open(a.c, { cwd: a.proj, mcpServers: [] });
  assert.deepEqual(ra.result.modes.availableModes.map((m) => m.id), ['ask', 'read', 'auto']);
  assert.equal(ra.result.modes.currentModeId, 'auto');
});

test('T14-live: set_mode during a turn is -32602; an unknown session is -32002 with data.sessionId', async (t) => {
  const { c, proj, bodies } = setup({ runs: [runOf('read', { hold: true })] }, t);
  await init(c);
  const sessionId = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;
  const live = promptMsg(sessionId, [text('read it')]);
  c.send(live);
  await until(() => bodies.length === 1);
  await errorOf(c, req('session/set_mode', { sessionId, modeId: 'read' }), -32602);
  const unknown = await errorOf(c, req('session/set_mode', { sessionId: 'nope', modeId: 'read' }), -32002);
  assert.equal(unknown.error.data?.sessionId, 'nope');
  await errorOf(c, promptMsg('nope', [text('x')]), -32002);
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  await c.reply(live.id);
});

test('T22: session/close mid-turn cancels THAT turn, the prompt replies cancelled, then close replies {}', async (t) => {
  const { c, proj, bodies, cancels } = setup({ runs: [runOf('cancelled', { hold: true })] }, t);
  await init(c);
  const sessionId = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;
  const token = fixture('cancelled').events.find((e) => e.type === 'run').cancelToken;
  const p = promptMsg(sessionId, [text('write c')]);
  c.send(p);
  await until(() => bodies.length === 1);
  const close = req('session/close', { sessionId });
  c.send(close);
  const closed = await c.reply(close.id);
  assert.deepEqual(closed.result, {});
  const pr = await c.reply(p.id);
  assert.equal(pr.result?.stopReason, 'cancelled', JSON.stringify(pr));
  assert.ok(c.out.indexOf(pr) < c.out.indexOf(closed));
  assert.deepEqual(cancels, [token]);
  await settle();
  assert.equal(c.out.filter((m) => m.id === p.id && !m.method).length, 1);
  assert.equal(c.out.filter((m) => m.id === close.id && !m.method).length, 1);
  await errorOf(c, req('session/set_mode', { sessionId, modeId: 'read' }), -32002);
  await errorOf(c, promptMsg(sessionId, [text('again')]), -32002);
  const unknown = await okOf(c, req('session/close', { sessionId: 'unknown' }));
  assert.deepEqual(unknown.result, {});
});

test('T19: bad JSON is -32700 with id null; a line over 4 MB closes the server and sends nothing for it', async (t) => {
  const a = setup({}, t);
  a.c.sendRaw('{bad\n');
  const r = await a.c.waitFor((m) => m.error && m.id === null);
  assert.equal(r.jsonrpc, '2.0');
  assert.equal(r.error.code, -32700);
  await settle();
  assert.equal(a.c.out.length, 1);

  for (const line of ['x'.repeat(5 * 1024 * 1024), 'x'.repeat(5 * 1024 * 1024) + '\n']) {
    const b = setup({}, t);
    b.c.sendRaw(line);
    await within(b.c.done, 3000);
    assert.equal(b.c.logs.length, 1, JSON.stringify(b.c.logs).slice(0, 500));
    assert.equal(b.c.out.length, 0);
    assert.equal(b.c.raw.length, 0);
  }
});

test('T19-shapes: non-object, wrong jsonrpc, bad id type, bad method type are -32600; unknown methods -32601; notifications get no answer', async (t) => {
  const { c } = setup({}, t);
  await init(c);
  const nulls = () => c.out.filter((m) => m.id === null && !m.method);
  async function nullError(rawLine) {
    const before = nulls().length;
    c.sendRaw(rawLine + '\n');
    await until(() => nulls().length > before);
    await settle();
    assert.equal(nulls().length, before + 1);
    const r = nulls().at(-1);
    assert.equal(r.error.code, -32600, JSON.stringify(r));
  }
  await nullError('[1]');
  await nullError(JSON.stringify('x'));
  await errorOf(c, { jsonrpc: '1.0', id: 5, method: 'initialize' }, -32600);
  await nullError(JSON.stringify({ jsonrpc: '2.0', id: { a: 1 }, method: 'session/new' }));
  await errorOf(c, { jsonrpc: '2.0', id: 6, method: 7 }, -32600);
  for (const method of ['session/load', 'session/resume', 'session/list', 'session/set_config_option', 'authenticate', 'logout', '_x/y']) {
    await errorOf(c, req(method, {}), -32601);
  }

  let outBefore = c.out.length;
  let logsBefore = c.logs.length;
  c.send({ jsonrpc: '2.0', method: 'foo/bar', params: {} });
  await until(() => c.logs.length > logsBefore);
  await settle();
  assert.equal(c.logs.length, logsBefore + 1);
  assert.equal(c.out.length, outBefore);

  outBefore = c.out.length;
  logsBefore = c.logs.length;
  c.send({ jsonrpc: '2.0', id: 99, result: {} });
  await until(() => c.logs.length > logsBefore);
  await settle();
  assert.equal(c.out.length, outBefore);
});

test('T6: image, audio and resource blocks are -32602; a file link inside cwd is attached as a relative path; one outside is named, not attached', async (t) => {
  const { c, proj, bodies } = setup({}, t);
  await init(c);
  const sessionId = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;

  const inside = await okOf(c, promptMsg(sessionId, [text('look'), { type: 'resource_link', uri: 'file://' + proj + '/src/a.js', name: 'a.js' }]));
  assert.equal(inside.result.stopReason, 'end_turn');
  assert.deepEqual(bodies[0].attach, ['src/a.js']);

  await okOf(c, promptMsg(sessionId, [text('look'), { type: 'resource_link', uri: 'file:///etc/hosts', name: 'h' }]));
  assert.equal(bodies.length, 2);
  assert.ok(!Object.hasOwn(bodies[1], 'attach'), JSON.stringify(bodies[1]));
  assert.ok(c.updates(sessionId).some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes('file:///etc/hosts')));

  const refused = [
    [text('look'), { type: 'image', mimeType: 'image/png', data: 'AAAA' }],
    [text('look'), { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }],
    [text('look'), { type: 'resource', resource: { uri: 'file:///x', text: 'x' } }],
    'look',
    [],
    Array.from({ length: 65 }, (_, i) => text('b' + i)),
    [{ type: 'text' }],
    [7],
  ];
  for (const prompt of refused) {
    await errorOf(c, promptMsg(sessionId, prompt), -32602);
    assert.equal(bodies.length, 2, 'no harness stream for ' + JSON.stringify(prompt).slice(0, 80));
  }
});

test('T6-cap: at most 5 links are attached; the rest are named', async (t) => {
  const { c, proj, bodies } = setup({}, t);
  await init(c);
  for (let i = 0; i < 7; i++) writeFileSync(join(proj, 'f' + i + '.txt'), 'f\n');
  const sessionId = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;
  const links = Array.from({ length: 7 }, (_, i) => ({ type: 'resource_link', uri: 'file://' + proj + '/f' + i + '.txt', name: 'f' + i }));
  await okOf(c, promptMsg(sessionId, [text('look'), ...links]));
  assert.deepEqual(bodies[0].attach, ['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']);
  const said = c.updates(sessionId).filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('\n');
  assert.match(said, /f5\.txt/);
  assert.match(said, /f6\.txt/);
});
