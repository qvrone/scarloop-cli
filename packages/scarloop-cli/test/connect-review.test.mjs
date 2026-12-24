import './temp-root.mjs';
// Tests first: B1, M1 and M2 fail by assertion on the reviewed head 8360e056; the m6 tests pin behaviour that is
// already right by reading (connect.mjs checkAgent) and must stay green (their sabotages are named on each test).
// Nothing real is reached: the session is driven on a fake terminal (or a pipe) with fake connect/login/acpRun
// objects, the CLI form uses the scripted ACP adapter (acp-model-helpers.mjs makeAdapter) with PATH = its folder only,
// and the m6 probe talks to a small scripted ACP agent written into a temp folder by this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import * as commandsModule from '../src/commands.mjs';
import * as connectModule from '../src/connect.mjs';
import * as replModule from '../src/repl.mjs';
import * as providersModule from '../src/providers.mjs';
import { main } from '../src/cli.mjs';
import { settingsStore } from '../src/compact.mjs';
import { fakeKeychain, makeDeps, tempHome } from './helpers.mjs';
import { answer, makeAdapter } from './acp-model-helpers.mjs';

const KEY_CANARY = 'sk-CANARY-1';
const FILE_CANARY = 'SCARLOOP-CANARY-2';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PROJECT = '/tmp/scarloop-connect-review-project';

// ---------------------------------------------------------------- a session on a fake terminal (or a pipe)

/** A session file stand-in: every turn the REPL saves is kept in `saved`. */
function fakeSession() {
  const saved = [];
  let meta = { compactedThrough: 0, compactions: [] };
  return {
    id: 'sess-connect-review', turns: [], saved,
    meta: () => meta, setMeta: (m) => { meta = m; return true; },
    goal: () => null, setGoal: () => true,
    save: (t) => { saved.push(t); },
  };
}

/** A connect object for the REPL whose every call is recorded. The agent lines are the module's own (so a 4th argument reaches it). */
function fakeConnect({ models = ['m0', 'm1'] } = {}) {
  const calls = [];
  return {
    calls,
    agents: () => { calls.push(['agents']); return [{ name: 'claude', label: 'Claude Code', installed: true }]; },
    isAgent: (t) => t === 'claude' || t === 'codex',
    checkUrl: (url) => { calls.push(['checkUrl', url]); return { url }; },
    discover: async (url, key) => { calls.push(['discover', url, key]); return { baseUrl: 'https://h.example.test/v1', models }; },
    save: async (o) => {
      calls.push(['save', o]);
      return { keyConfirmed: true, settingsConfirmed: true, host: 'h.example.test', model: o.chosen, others: o.models.filter((m) => m !== o.chosen) };
    },
    checkAgent: async (name) => { calls.push(['checkAgent', name]); return { name, label: 'Claude Code', command: 'claude-agent-acp', installed: true, started: true, models: [], current: 'opus' }; },
    agentProblem: () => null,
    agentConnectedLines: (...args) => connectModule.agentConnectedLines(...args),
    saveAgent: (name, m) => { calls.push(['saveAgent', name, m]); return { ok: true, runModel: 'acp:claude' }; },
  };
}

/** A /login object: status() is the only thing an unchanged `/login openai` reaches before its first question. */
function fakeLogin() {
  const calls = [];
  return {
    calls,
    status: async () => {
      calls.push(['status']);
      return {
        provider: 'sarvam', label: 'Sarvam', endpoint: null,
        providers: [
          { id: 'sarvam', label: 'Sarvam', keyName: 'SARVAM_API_KEY', keyStored: false },
          { id: 'openai', label: 'OpenAI-compatible endpoint', keyName: 'OPENAI_COMPAT_API_KEY', keyStored: false },
        ],
      };
    },
    save: async (o) => { calls.push(['save', o]); throw new Error('the test never saves a login'); },
  };
}

async function repl({ tty = true, connect = fakeConnect(), login = null, settings = null, session = null, findCommand } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = tty;
  output.columns = 160;
  let text = '';
  output.on('data', (c) => { text += c; });
  const prompts = [];
  const plans = [];
  const done = replModule.startRepl({
    input, output, mode: { color: false }, info: { version: 'v', workspace: 'ws', model: 'Sarvam', project: PROJECT },
    runTask: async (p) => { prompts.push(String(p)); return { status: 200, body: { runId: 'r-' + prompts.length, state: 'VERIFIED', answer: 'ok', toolCalls: [] } }; },
    audit: async () => ({ stdout: '', stderr: '' }),
    acpRun: async (plan) => {
      plans.push(plan.agent);
      return { status: 200, body: { agent: plan.agent, stopReason: 'end_turn', permissions: { allowed: 0, refused: 0 }, writes: [], unasked: [] }, code: null, started: [], text: '', interrupted: false };
    },
    acpAgents: async () => ({ status: 200, body: { agents: [{ name: 'codex', label: 'Codex', installed: true }, { name: 'claude', label: 'Claude Code', installed: true }] } }),
    connect, login, settings, session, env: {},
    ...(findCommand ? { findCommand } : {}),
  });
  await wait(250);
  return {
    prompts, plans, connect, login, session,
    text: () => text,
    /** Types one line and returns what was written while it was handled. */
    async type(line, ms = 350) { const at = text.length; input.write(line + (tty ? '\r' : '\n')); await wait(ms); return text.slice(at); },
    async key(k, ms = 350) { const at = text.length; input.write(k); await wait(ms); return text.slice(at); },
    async end() { input.end(); await done; },
  };
}
const linesOf = (chunk) => chunk.split(/\r?\n/);


test('REVIEW-B1: connect is a built-in name; a custom connect.md is refused like login.md', () => {
  const B = commandsModule.BUILTIN_COMMANDS;
  assert.ok(Array.isArray(B) && Object.isFrozen(B));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cmd-')));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cmd-')));
  for (const dir of [join(home, 'commands'), join(root, '.scarloop', 'commands')]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'login.md'), 'Log in to $ARGUMENTS\n');
    writeFileSync(join(dir, 'connect.md'), 'Connect to $ARGUMENTS\n');
  }
  const listed = commandsModule.listCommands({ root, home });
  // Control: the mechanism refuses another built-in (login) from both folders.
  assert.equal(listed.problems.filter((p) => p.includes('/login is a built-in command')).length, 2, JSON.stringify(listed.problems));
  assert.equal(listed.commands.some((c) => c.name === 'login'), false);
  assert.ok(B.includes('connect'), 'connect is in BUILTIN_COMMANDS');
  assert.equal(listed.commands.some((c) => c.name === 'connect'), false, 'no connect.md becomes /connect');
  assert.equal(listed.problems.filter((p) => p.includes('/connect is a built-in command')).length, 2, JSON.stringify(listed.problems));
});


const CLAUDE = { name: 'claude', label: 'Claude Code', command: 'claude-agent-acp', installed: true, started: true, models: ['opus', 'sonnet'], current: 'opus' };

test('REVIEW-M1 (lines): agentConnectedLines(a, model, ok, active): null keeps today\'s words; an outside agent active says who still does the plain tasks', () => {
  const { agentConnectedLines } = connectModule;
  const BILL = providersModule.ACP_BILLING_WORDS;
  assert.equal(typeof agentConnectedLines, 'function');
  const own = agentConnectedLines(CLAUDE, 'sonnet', true, null);
  assert.deepEqual(own, ['connected to Claude Code · model sonnet · checked OK', 'your next tasks run on it (setting read back confirmed)', BILL]);
  const other = agentConnectedLines(CLAUDE, 'sonnet', true, 'Codex');
  assert.equal(other[0], own[0], 'the head line is unchanged');
  assert.ok(other.includes(BILL), 'the billing words are still said');
  const words = other.filter((l) => l !== BILL).join('\n');
  assert.doesNotMatch(words, /your next tasks run on it/);
  assert.match(words, /Codex still does the plain tasks/);
  assert.match(words, /\/agent scarloop/);
  assert.match(words, /Scarloop/, 'it says Claude Code is saved as Scarloop\'s model');
  assert.match(words, /read back confirmed/);
  // Not confirmed: still said, and still not "your next tasks run on it".
  const notOk = agentConnectedLines(CLAUDE, null, false, 'Codex').filter((l) => l !== BILL).join('\n');
  assert.match(notOk, /NOT confirmed/);
  assert.doesNotMatch(notOk, /your next tasks run on it/);
});

test('REVIEW-M1 (session, /agent codex): /connect claude does not say "your next tasks run on it"; it names Codex and /agent scarloop; the next task goes to Codex. With Scarloop\'s own agent the words and the task are as today', async () => {
  const r = await repl();
  await r.type('/agent codex');
  const out = await r.type('/connect claude');
  await r.type('hello', 700);
  await r.end();
  const section = r.text().slice(r.text().lastIndexOf('which models your sign-in has'));
  assert.deepEqual(r.connect.calls.filter((c) => c[0] === 'saveAgent'), [['saveAgent', 'claude', null]], 'the connect itself happened');
  assert.match(out, /connected to Claude Code/);
  assert.doesNotMatch(section, /your next tasks run on it/);
  assert.match(section, /Codex still does the plain tasks/);
  assert.match(section, /\/agent scarloop/);
  // What the words say is where the task went: Codex, not the run model.
  assert.deepEqual(r.plans, ['codex']);
  assert.equal(r.prompts.length, 0);

  // (a) Scarloop's own agent: today's sentence, and the task goes to the run model.
  const q = await repl();
  const qout = await q.type('/connect claude');
  await q.type('hello', 700);
  await q.end();
  assert.match(qout, /your next tasks run on it/);
  assert.doesNotMatch(qout, /still does the plain tasks/);
  assert.equal(q.prompts.length, 1);
  assert.deepEqual(q.plans, []);
});

test('REVIEW-M1 (session, saved defaultAgent ready): /connect claude names Codex and /agent scarloop, never "your next tasks run on it"; the next task goes to Codex', async () => {
  const settings = { load: () => ({ defaultAgent: 'codex' }), save: () => true };
  const r = await repl({ settings, findCommand: (c) => '/usr/local/bin/' + c });
  // Guard: the saved default is active (the status line names it).
  assert.match(r.text(), /agent: Codex/, 'the ready defaultAgent is the session\'s agent');
  await r.type('/connect claude');
  await r.type('hello', 700);
  await r.end();
  const section = r.text().slice(r.text().lastIndexOf('which models your sign-in has'));
  assert.match(section, /connected to Claude Code/);
  assert.doesNotMatch(section, /your next tasks run on it/);
  assert.match(section, /Codex still does the plain tasks/);
  assert.match(section, /\/agent scarloop/);
  assert.deepEqual(r.plans, ['codex']);
  assert.equal(r.prompts.length, 0);
});

test('REVIEW-M1 (CLI): `scarloop connect claude` with an outside defaultAgent says who still does the plain tasks and "in a session: /agent scarloop"; absent or scarloop keeps today\'s sentence; defaultAgent is never changed', async () => {
  const adapter = makeAdapter({ replies: [answer('never asked')], models: ['opus', 'sonnet', 'haiku'] });
  const home = tempHome();
  const env = { ...process.env, PATH: adapter.dir };
  const deps = { ...makeDeps({ home, keychain: fakeKeychain() }), env, version: 'v' };
  settingsStore(home).save({ defaultAgent: 'codex' });
  assert.equal(settingsStore(home).load().defaultAgent, 'codex', 'the setup saved defaultAgent');
  const r = await main(['connect', 'claude', '--model', 'sonnet'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^connected to Claude Code · model sonnet · checked OK\n/);
  assert.doesNotMatch(r.stdout, /your next tasks run on it/);
  assert.match(r.stdout, /Codex still does the plain tasks/);
  assert.match(r.stdout, /in a session: \/agent scarloop/);
  assert.equal(settingsStore(home).load().defaultModel, 'acp:claude', 'it is saved as Scarloop\'s model');
  assert.equal(settingsStore(home).load().defaultAgent, 'codex', 'connect never changes the person\'s agent choice');
  assert.equal(adapter.prompts().length, 0);
  // defaultAgent 'scarloop': today's sentence.
  settingsStore(home).save({ defaultAgent: 'scarloop' });
  const own = await main(['connect', 'claude'], deps);
  assert.equal(own.code, 0, own.stderr);
  assert.match(own.stdout, /\nyour next tasks run on it \(setting read back confirmed\)\n/);
  assert.doesNotMatch(own.stdout, /still does the plain tasks/);
});


const REFUSED_CONNECT = [
  '/connect https://h.example.test ' + KEY_CANARY,
  '/connect a b',
  '/connect claude extra',
  '/connect --model x',
  '/connect https://h.example.test --model m1 --model m2',
];

test('REVIEW-M2 (terminal): every /connect line with extra words is refused with the usage line: never a task, never in the history or the session turns', async () => {
  const session = fakeSession();
  const r = await repl({ session });
  const chunks = [];
  for (const line of REFUSED_CONNECT) chunks.push([line, await r.type(line)]);
  // `/connectx` is not a connect line (it is an unknown command, as before).
  const x = await r.type('/connectx');
  const beforeHello = r.prompts.length;
  await r.type('hello', 700);
  await r.end();
  assert.equal(beforeHello, 0, 'runTask was called for a /connect line: ' + JSON.stringify(r.prompts.map((p) => p.slice(0, 120))));
  for (const [line, chunk] of chunks) {
    const usage = linesOf(chunk).filter((l) => l.includes('usage') && l.includes('/connect'));
    assert.ok(usage.length >= 1, 'a usage line after: ' + line);
    for (const l of usage) assert.equal(l.includes(KEY_CANARY), false, 'the usage line never repeats the key');
  }
  assert.deepEqual(r.connect.calls, [], 'nothing was checked, asked or saved');
  assert.match(x, /unknown command/);
  // The history: the next task's prompt carries the earlier messages; no /connect line and no key is among them.
  assert.equal(r.prompts.length, 1);
  assert.equal(r.prompts[0].includes(KEY_CANARY), false);
  assert.equal(r.prompts[0].includes('/connect'), false);
  // The session turns: only hello.
  assert.deepEqual(session.saved.map((t) => t.task), ['hello']);
  assert.equal(JSON.stringify(session.saved).includes(KEY_CANARY), false);
});

test('REVIEW-M2 (terminal): /connect <url> --model m1 reaches the URL path with m1 (no picker); /connect alone opens the picker; /connect claude checks the agent', async () => {
  const r = await repl();
  await r.type('/connect https://h.example.test --model m1');
  await r.key('\r', 500); // the hidden key prompt: enter = the server has no key
  const picker = await r.type('/connect', 400);
  await r.key('\r', 500); // the first entry: Claude Code
  await r.type('/connect claude');
  await r.end();
  const calls = r.connect.calls;
  assert.deepEqual(calls.filter((c) => c[0] === 'checkUrl'), [['checkUrl', 'https://h.example.test']]);
  assert.deepEqual(calls.filter((c) => c[0] === 'discover'), [['discover', 'https://h.example.test', 'none']]);
  const saves = calls.filter((c) => c[0] === 'save');
  assert.equal(saves.length, 1, 'saved once');
  assert.equal(saves[0][1].chosen, 'm1', 'the --model arrives as m1');
  assert.match(r.text(), /connected to h\.example\.test · default model m1/);
  assert.equal(r.prompts.length, 0, 'never a task');
  // (c) unchanged.
  assert.match(picker, /connect to/);
  assert.match(picker, /an OpenAI-compatible server \(URL\)/);
  assert.deepEqual(calls.filter((c) => c[0] === 'checkAgent'), [['checkAgent', 'claude'], ['checkAgent', 'claude']]);
});

test('REVIEW-M2 (/login, terminal): a /login line with two or more words is refused with a usage line naming /login [provider]; never a task or a turn; /login openai is unchanged', async () => {
  const session = fakeSession();
  const login = fakeLogin();
  const r = await repl({ login, session });
  const a = await r.type('/login openai ' + KEY_CANARY);
  const b = await r.type('/login a b c');
  const beforeHello = r.prompts.length;
  await r.type('hello', 700);
  const open = await r.type('/login openai', 400);
  await r.end();
  assert.equal(beforeHello, 0, 'runTask was called for a /login line');
  for (const chunk of [a, b]) {
    const usage = linesOf(chunk).filter((l) => l.includes('/login [provider]'));
    assert.ok(usage.length >= 1, 'a usage line naming /login [provider]: ' + JSON.stringify(chunk.slice(-300)));
    for (const l of usage) assert.equal(l.includes(KEY_CANARY), false);
  }
  assert.equal(r.prompts.length, 1);
  assert.equal(r.prompts[0].includes(KEY_CANARY), false);
  assert.equal(r.prompts[0].includes('/login'), false);
  assert.deepEqual(session.saved.map((t) => t.task), ['hello']);
  // Unchanged: /login openai reads the status and asks its first question.
  assert.deepEqual(login.calls, [['status']]);
  assert.match(open, /base URL/);
});

test('REVIEW-M2 (pipe, no terminal): /connect and /login lines with extra words are refused, never a task; the key is in no output; /connect and /login alone still say they need a terminal', async () => {
  const session = fakeSession();
  const r = await repl({ tty: false, login: fakeLogin(), session });
  const chunks = [];
  for (const line of ['/connect https://h.example.test ' + KEY_CANARY, '/connect a b', '/login openai ' + KEY_CANARY, '/login a b c', '/connect', '/login']) {
    chunks.push([line, await r.type(line)]);
  }
  const beforeHello = r.prompts.length;
  await r.type('hello', 700);
  await r.end();
  assert.equal(beforeHello, 0, 'runTask was called for a /connect or /login line');
  for (const [line, chunk] of chunks) {
    const word = line.startsWith('/connect') ? '/connect' : '/login';
    assert.ok(linesOf(chunk).some((l) => l.includes(word) && /usage|needs a terminal|\[provider\]/.test(l)), 'a refusal line after: ' + line);
  }
  assert.equal(r.text().includes(KEY_CANARY), false, 'the key is in no output');
  assert.deepEqual(r.connect.calls, []);
  assert.equal(r.prompts.length, 1);
  assert.equal(r.prompts[0].includes(KEY_CANARY), false);
  assert.deepEqual(session.saved.map((t) => t.task), ['hello']);
});

// ---------------------------------------------------------------- m6: the probe's gate and its temp folder
// A scripted agent that, inside session/new (the probe never sends a prompt), asks to READ a file, WRITE a file and for a
// PERMISSION, records how each was answered and what its folder holds, then answers session/new (or fails it).
// Sabotages that turn these red: the gate's read returns a file ('ok' result), the gate's write writes, permission
// answers true (allowed), the finally's rmSync is removed.
const PROBE_AGENT = `import { createInterface } from 'node:readline';
import { appendFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const events = process.argv[2];
const how = process.argv[3];
const rec = (o) => appendFileSync(events, JSON.stringify(o) + '\\n');
rec({ ev: 'spawn', pid: process.pid });
let next = 1;
const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const call = (method, params) => new Promise((res) => {
  const id = 'probe-' + (next++);
  const t = setTimeout(() => { waiting.delete(id); res({ noAnswer: true }); }, 5000);
  waiting.set(id, (m) => { clearTimeout(t); res(m); });
  send({ jsonrpc: '2.0', id, method, params });
});
const outcome = (r) => ({ error: r.error?.message ?? null, result: r.result ?? null, noAnswer: Boolean(r.noAnswer) });
createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } return; }
  rec({ ev: 'method', method: m.method });
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: 'fake-probe', version: '1' } } });
  } else if (m.method === 'session/new') {
    const cwd = m.params.cwd;
    const sessionId = 'probe-session-1';
    rec({ ev: 'cwd', cwd });
    rec({ ev: 'read', ...outcome(await call('fs/read_text_file', { sessionId, path: join(cwd, 'notes.txt') })) });
    rec({ ev: 'write', ...outcome(await call('fs/write_text_file', { sessionId, path: join(cwd, 'planted.txt'), content: '${FILE_CANARY}' })) });
    const p = await call('session/request_permission', { sessionId,
      toolCall: { toolCallId: 'probe-perm', title: 'Write planted.txt', kind: 'edit', status: 'pending', rawInput: {} },
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] });
    rec({ ev: 'permission', ...outcome(p), allowed: p.result?.outcome?.outcome === 'selected' && p.result.outcome.optionId === 'once' });
    let entries = null;
    try { entries = readdirSync(cwd); } catch { entries = null; }
    rec({ ev: 'entries', entries });
    if (how === 'fail') { send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'the scripted probe fails here' } }); return; }
    // The modes Claude Code's adapter offers (as fake-acp-agent.mjs --modes default,auto): the claude entry asks for askMode
    // "default", and the session starts in "auto" as the real adapter does, so the client switches it with session/set_mode.
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId, modes: { currentModeId: 'auto', availableModes: [{ id: 'default', name: 'default' }, { id: 'auto', name: 'auto' }] },
      models: { currentModelId: 'opus', availableModels: [{ modelId: 'opus', name: 'opus' }, { modelId: 'sonnet', name: 'sonnet' }] } } });
  } else if (m.method === 'session/set_mode') {
    rec({ ev: 'set_mode', modeId: m.params?.modeId ?? null });
    send({ jsonrpc: '2.0', id: m.id, result: {} });
  } else if (m.id !== undefined) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method ' + m.method } });
  }
});
`;

function probeAgent(how) {
  const root = mkdtempSync(join(tmpdir(), 'connect-probe-agent-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const script = join(root, 'agent.mjs');
  const events = join(root, 'events.jsonl');
  writeFileSync(script, PROBE_AGENT);
  writeFileSync(join(bin, 'claude-agent-acp'), `#!/bin/sh\nexec '${process.execPath}' '${script}' '${events}' '${how}'\n`);
  chmodSync(join(bin, 'claude-agent-acp'), 0o755);
  const all = () => (existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { bin, all, one: (ev) => all().find((e) => e.ev === ev) ?? null };
}

function assertGateRefusedAll(agent) {
  const read = agent.one('read');
  const write = agent.one('write');
  const perm = agent.one('permission');
  assert.ok(read && write && perm, 'the agent asked all three: ' + JSON.stringify(agent.all()));
  assert.equal(read.noAnswer, false, 'the read was answered');
  assert.ok(read.error, 'the read was refused');
  assert.equal(read.result, null, 'no file content came back');
  assert.equal(write.noAnswer, false, 'the write was answered');
  assert.ok(write.error, 'the write was refused');
  assert.equal(perm.noAnswer, false, 'the permission was answered');
  assert.equal(perm.allowed, false, 'the permission was not allowed: ' + JSON.stringify(perm));
  assert.deepEqual(agent.one('entries').entries, [], 'no file was created in the probe folder');
  const methods = agent.all().filter((e) => e.ev === 'method').map((e) => e.method);
  assert.equal(methods.includes('session/prompt'), false, 'no prompt was sent: ' + methods.join(','));
}

test('REVIEW-m6: the probe refuses the agent\'s read, write and permission, sends no prompt, and removes its temp folder', async () => {
  const agent = probeAgent('ok');
  const a = await connectModule.checkAgent('claude', { env: { ...process.env, PATH: agent.bin }, acpProbeTimeoutMs: 25_000 });
  assert.equal(a.installed, true);
  assert.equal(a.started, true, a.error ?? '');
  assert.ok(a.models.includes('opus'));
  assertGateRefusedAll(agent);
  const cwd = agent.one('cwd')?.cwd;
  assert.ok(typeof cwd === 'string' && cwd.length > 0, 'the agent saw a folder');
  assert.equal(existsSync(cwd), false, 'the probe folder is removed: ' + cwd);
});

test('REVIEW-m6: after a failing probe the gate still refused everything and the temp folder is removed', async () => {
  const agent = probeAgent('fail');
  const a = await connectModule.checkAgent('claude', { env: { ...process.env, PATH: agent.bin }, acpProbeTimeoutMs: 25_000 });
  assert.equal(a.installed, true);
  assert.equal(a.started, false);
  assert.ok(a.error, 'the failure is said');
  assertGateRefusedAll(agent);
  const cwd = agent.one('cwd')?.cwd;
  assert.ok(typeof cwd === 'string' && cwd.length > 0);
  assert.equal(existsSync(cwd), false, 'the probe folder is removed after a failure: ' + cwd);
});
