// `scarloop connect` and `/connect` (src/connect.mjs, providers.mjs discoverEndpoint). No real server, model or agent is
// reached: the model server is a scripted fetch (deps.fetch), and the session is driven on a fake terminal.
// Sabotages (each turns the named tests red, then is reverted; evidence in the commit message):
//   S- discoverEndpoint never tries <url>/v1/models -> CONNECT-1, CONNECT-4, CONNECT-6
//   S- the Ollama-style {models:[...]} shape is not read -> CONNECT-2, CONNECT-4, CONNECT-6
//   S- a 401 is treated like any other failure (no refused-key words) -> CONNECT-3
//   S- connect saves before it asks the server -> CONNECT-3, CONNECT-5
//   S- --model is not checked against the served list -> CONNECT-5
//   S- the chosen model is not put first in the saved list -> CONNECT-4, CONNECT-6
//   S- the session's key prompt is not hidden -> CONNECT-6
//   S- the refused-key message names the key -> CONNECT-3
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../src/cli.mjs';
import { settingsStore } from '../src/compact.mjs';
import { discoverEndpoint, MAX_ENDPOINT_MODELS } from '../src/providers.mjs';
import { anyFileContains, fakeKeychain, makeDeps, tempHome } from './helpers.mjs';

const PLANTED = 'sk-CONNECT-PLANTED-51c2';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A model server as a fetch: `table` maps a URL to {status, body}; every call is recorded (url, method, headers, redirect). */
function server(table) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, auth: init.headers?.Authorization, redirect: init.redirect, hasSignal: Boolean(init.signal) });
    const a = table[String(url)];
    if (!a) return new Response('not found', { status: 404 });
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status ?? 200 });
  };
  return { fetch, calls };
}
const openai = (...ids) => ({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) });
// What the owner's llama-server (Bonsai on Colab) answers at /v1/models: the Ollama shape.
const ollama = (...names) => ({ models: names.map((n) => ({ name: n, model: n, modified_at: '', size: '', digest: '', type: 'model' })) });

function cli({ stdin = PLANTED, fetch } = {}) {
  const home = tempHome();
  const kc = fakeKeychain();
  const deps = { ...makeDeps({ home, keychain: kc, stdin, fetch }), version: 'v' };
  return { home, kc, deps, settings: () => settingsStore(home).load() };
}
const noLeak = (r, home) => {
  assert.equal((r.stdout + r.stderr).includes(PLANTED), false, 'the key is never printed');
  assert.equal(anyFileContains(home, PLANTED), false, 'the key is in no file');
};

test('CONNECT-1: a URL without /v1 is tried as given, then with /v1; the key only as a Bearer header, no redirect followed, a timeout set', async () => {
  const s = server({ 'https://abc.trycloudflare.com/v1/models': { body: openai('bonsai-27b') } });
  const d = await discoverEndpoint('https://abc.trycloudflare.com/', PLANTED, { fetch: s.fetch });
  assert.deepEqual(d, { baseUrl: 'https://abc.trycloudflare.com/v1', models: ['bonsai-27b'] });
  assert.deepEqual(s.calls.map((c) => c.url), ['https://abc.trycloudflare.com/models', 'https://abc.trycloudflare.com/v1/models']);
  for (const c of s.calls) {
    assert.equal(c.method, 'GET');
    assert.equal(c.auth, 'Bearer ' + PLANTED);
    assert.equal(c.redirect, 'error', 'a redirect would carry the key to another host');
    assert.equal(c.hasSignal, true, 'each request has a timeout');
    assert.equal(c.url.includes(PLANTED), false);
  }
  // A URL that already ends in /v1 is asked once, as given.
  const once = server({ 'https://llm.example.test/v1/models': { body: openai('m1') } });
  assert.deepEqual(await discoverEndpoint('https://llm.example.test/v1', 'k', { fetch: once.fetch }), { baseUrl: 'https://llm.example.test/v1', models: ['m1'] });
  assert.equal(once.calls.length, 1);
  // A server that answers at <url>/models keeps <url> as the base (that is where /chat/completions is).
  const root = server({ 'https://llm.example.test/openai/models': { body: openai('m2') } });
  assert.deepEqual(await discoverEndpoint('https://llm.example.test/openai', 'k', { fetch: root.fetch }), { baseUrl: 'https://llm.example.test/openai', models: ['m2'] });
  // Nothing anywhere: one plain error naming each place tried, never the key.
  const none = await discoverEndpoint('https://llm.example.test', PLANTED, { fetch: server({}).fetch });
  assert.match(none.error, /no models list found at llm\.example\.test .*\/models: answered 404.*\/v1\/models: answered 404/);
  assert.equal(none.error.includes(PLANTED), false);
});

test('CONNECT-2: both list shapes (OpenAI {data:[{id}]} and Ollama {models:[{name|model}]}); ids that are not model ids are dropped; at most MAX_ENDPOINT_MODELS', async () => {
  const o = await discoverEndpoint('https://h.example.test/v1', 'k', { fetch: server({ 'https://h.example.test/v1/models': { body: ollama('Bonsai-2.5-27B-Q4_K_M.gguf', 'qwen3:4b') } }).fetch });
  assert.deepEqual(o.models, ['Bonsai-2.5-27B-Q4_K_M.gguf', 'qwen3:4b']);
  const odd = await discoverEndpoint('https://h.example.test/v1', 'k', { fetch: server({ 'https://h.example.test/v1/models': { body: { data: [{ id: 'good-1' }, { id: 'bad id with spaces' }, { id: 'x'.repeat(200) }, { id: 'good-1' }, 'good-2'] } } }).fetch });
  assert.deepEqual(odd.models, ['good-1', 'good-2']);
  const many = await discoverEndpoint('https://h.example.test/v1', 'k', { fetch: server({ 'https://h.example.test/v1/models': { body: openai(...Array.from({ length: 30 }, (_, i) => 'm' + i)) } }).fetch });
  assert.equal(many.models.length, MAX_ENDPOINT_MODELS);
  assert.match((await discoverEndpoint('https://h.example.test/v1', 'k', { fetch: server({ 'https://h.example.test/v1/models': { body: { data: [] } } }).fetch })).error, /lists no models/);
  assert.match((await discoverEndpoint('https://h.example.test/v1', 'k', { fetch: server({ 'https://h.example.test/v1/models': { body: '<html>' } }).fetch })).error, /not JSON/);
});

test('CONNECT-3: a server that refuses the key (401/403): the refused-key message, and NOTHING is saved', async () => {
  for (const status of [401, 403]) {
    const s = server({ 'https://h.example.test/v1/models': { status, body: { error: 'bad key' } } });
    const c = cli({ fetch: s.fetch });
    const r = await main(['connect', 'https://h.example.test/v1'], c.deps);
    assert.equal(r.code, 2);
    assert.match(r.stderr, new RegExp('the server at h\\.example\\.test refused the key \\(' + status + '\\).*nothing was saved'));
    assert.equal(c.kc.items.size, 0, 'no key in the keychain');
    assert.equal(existsSync(join(c.home, 'settings.json')), false, 'no settings written');
    noLeak(r, c.home);
  }
});

test('CONNECT-4: success: provider openai with the endpoint that answered, the chosen model first, the key in the keychain; key and settings read back confirmed; the key never shown', async () => {
  const s = server({ 'https://abc.trycloudflare.com/v1/models': { body: ollama('bonsai-27b', 'bonsai-9b') } });
  const c = cli({ fetch: s.fetch, stdin: PLANTED + '\n' });
  const r = await main(['connect', 'https://abc.trycloudflare.com', '--model', 'bonsai-9b'], c.deps);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'connected to abc.trycloudflare.com · default model bonsai-9b\nkey and settings read back confirmed\n'
    + 'it also serves: bonsai-27b (switch with /model, or keep one with settings model <id>)\n');
  assert.deepEqual(c.settings().endpoint, { baseUrl: 'https://abc.trycloudflare.com/v1', models: ['bonsai-9b', 'bonsai-27b'] });
  assert.equal(c.settings().provider, 'openai');
  assert.equal(c.kc.items.get('OPENAI_COMPAT_API_KEY'), PLANTED, 'the trailing newline from stdin is not part of the key');
  noLeak(r, c.home);
  // /settings now names the server, and the model in use is the one chosen.
  const shown = await main(['settings'], c.deps);
  assert.match(shown.stdout, /provider +OpenAI-compatible endpoint · abc\.trycloudflare\.com · key stored in the keychain/);
  assert.match(shown.stdout, /default model +bonsai-9b/);
  // A default model saved earlier (here your own Claude) would win over the one just chosen: it is cleared, and said nowhere else.
  settingsStore(c.home).save({ defaultModel: 'acp:claude' });
  const again = await main(['connect', 'https://abc.trycloudflare.com'], { ...c.deps, readStdin: async () => PLANTED });
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /default model bonsai-27b/);
  assert.equal(c.settings().defaultModel, undefined);
});

test('CONNECT-5: refused before anything is saved: http on a non-local host (never fetched), a --model the server does not serve, a bad option', async () => {
  const s = server({ 'http://llm.example.test/v1/models': { body: openai('m') } });
  const c = cli({ fetch: s.fetch });
  const http = await main(['connect', 'http://llm.example.test/v1'], c.deps);
  assert.equal(http.code, 2);
  assert.match(http.stderr, /must use https.*nothing changed/);
  assert.equal(s.calls.length, 0, 'the key is never sent over plain http to another computer');
  // http on this computer is allowed (llama-server or Ollama on the Mac itself).
  const local = server({ 'http://127.0.0.1:8080/v1/models': { body: openai('local-m') } });
  const lc = cli({ fetch: local.fetch, stdin: '' });
  assert.equal((await main(['connect', 'http://127.0.0.1:8080/v1'], lc.deps)).code, 0);
  assert.equal(lc.kc.items.get('OPENAI_COMPAT_API_KEY'), 'none', 'enter = the server has no key: the placeholder is stored');
  assert.equal(local.calls[0].auth, 'Bearer none');

  const served = server({ 'https://h.example.test/v1/models': { body: openai('a', 'b') } });
  const c2 = cli({ fetch: served.fetch });
  const wrong = await main(['connect', 'https://h.example.test/v1', '--model', 'gpt-9'], c2.deps);
  assert.equal(wrong.code, 2);
  assert.match(wrong.stderr, /h\.example\.test does not serve gpt-9 \(it serves: a, b\); nothing was saved/);
  assert.equal(c2.kc.items.size, 0);
  assert.equal(existsSync(join(c2.home, 'settings.json')), false);
  noLeak(wrong, c2.home);
  for (const argv of [['connect'], ['connect', 'https://h.example.test', '--model'], ['connect', 'https://h.example.test', '--fast'], ['connect', 'https://a.test', 'https://b.test']]) {
    assert.equal((await main(argv, c2.deps)).code, 2, argv.join(' '));
  }
});

test('CONNECT-6 (session): /connect <url> on a terminal: the key typed hidden, the model picked with the arrow keys, saved and read back', async () => {
  const s = server({ 'https://abc.trycloudflare.com/v1/models': { body: ollama('bonsai-27b', 'bonsai-9b') } });
  const home = tempHome();
  const kc = fakeKeychain();
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 140;
  let text = '';
  output.on('data', (ch) => { text += ch; });
  const done = main([], { ...makeDeps({ home, keychain: kc, fetch: s.fetch }), pretty: { color: false }, terminal: { input, output }, version: 'v' });
  await wait(300);
  input.write('/connect https://abc.trycloudflare.com\r'); await wait(150);
  const beforeKey = text.length;
  input.write('\u001b[200~' + PLANTED + '\u001b[201~'); await wait(50);
  const whileTyping = text.slice(beforeKey);
  input.write('\r'); await wait(300);
  input.write('\u001b[B'); await wait(50); // arrow down: the second model
  input.write('\r'); await wait(300);
  input.end();
  await done;
  assert.equal(whileTyping.includes(PLANTED), false, 'nothing typed at the key prompt is drawn');
  assert.equal(text.includes(PLANTED), false, 'the key never reaches the screen');
  assert.match(text, /✓ connected to abc\.trycloudflare\.com · default model bonsai-9b\n {6}key and settings read back confirmed/);
  assert.deepEqual(settingsStore(home).load().endpoint, { baseUrl: 'https://abc.trycloudflare.com/v1', models: ['bonsai-9b', 'bonsai-27b'] });
  assert.equal(kc.items.get('OPENAI_COMPAT_API_KEY'), PLANTED);
  assert.equal(anyFileContains(home, PLANTED), false);
});

test('CONNECT-7: /connect is in the session help next to /login, and connect is in the command help', async () => {
  const { REPL_COMMANDS } = await import('../src/repl.mjs');
  const names = REPL_COMMANDS.map(([c]) => c.split(' ')[0]);
  assert.equal(names.indexOf('/connect'), names.indexOf('/login') + 1);
  const help = await main(['help'], { ...makeDeps({ home: tempHome(), keychain: fakeKeychain() }), pretty: { color: false }, version: 'v' });
  assert.match(help.stdout, /connect <url/);
  assert.match((await main(['nope'], makeDeps({ home: tempHome(), keychain: fakeKeychain() }))).stderr, /connect <url/);
});

// ---------------------------------------------------------------- Part B: agents on this computer
// The agent is the scripted ACP agent (test/fixtures/fake-acp-agent.mjs) behind a one-line `claude-agent-acp` (makeAdapter);
// PATH is that folder alone, so the real Claude Code or Codex on this Mac is never found. Every process it starts and every
// prompt it receives is in its log: a connect check must start it and send NO prompt.
// Sabotages (each reverted after):
//   S-B1 the installed check is skipped                          -> CONNECT-B1
//   S-B2 codex (any agent) is treated as a run-model row         -> CONNECT-B4
//   S-B3 --model is not checked against what the agent offers    -> CONNECT-B3
//   S-B4 the agent is not saved as the run model                 -> CONNECT-B2, CONNECT-B6
//   S-B5 the run's sessions do not ask for the chosen model      -> CONNECT-B5
//   S-B6 settings keep an acpModel that is not a model id        -> CONNECT-B5
//   S-B7 the check sends a prompt (a paid model turn)             -> CONNECT-B2, CONNECT-B4, CONNECT-B6
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as acpClientModule from '../src/acp-client.mjs';
import { makeModelProvider, ACP_BILLING_WORDS } from '../src/providers.mjs';
import { answer, makeAdapter } from './acp-model-helpers.mjs';

const CLAUDE_MODELS = ['opus', 'sonnet', 'haiku'];
function agentCli({ adapter = makeAdapter({ replies: [answer('never asked')], models: CLAUDE_MODELS }), path } = {}) {
  const home = tempHome();
  const env = { ...process.env, PATH: path ?? adapter.dir };
  const deps = { ...makeDeps({ home, keychain: fakeKeychain() }), env, version: 'v' };
  return { home, env, deps, adapter, settings: () => settingsStore(home).load() };
}

test('CONNECT-B1: an agent that is not installed: a plain message, nothing started, nothing changed; an unknown word is neither a URL nor an agent', async () => {
  const c = agentCli({ adapter: null, path: mkdtempSync(join(tmpdir(), 'connect-nobin-')) });
  const r = await main(['connect', 'claude'], c.deps);
  assert.equal(r.code, 2);
  assert.equal(r.stderr, 'scarloop: Claude Code is not installed on this computer (its ACP adapter "claude-agent-acp" is not found on your PATH). Install it, then connect again. Nothing changed.\n');
  assert.equal(existsSync(join(c.home, 'settings.json')), false);
  const odd = await main(['connect', 'chatgpt'], c.deps);
  assert.equal(odd.code, 2);
  assert.match(odd.stderr, /not a server URL \(https:\/\/\.\.\.\) or an agent this computer knows \(opencode, claude, codex, gemini, antigravity\): chatgpt/);
});

test('CONNECT-B2: `scarloop connect claude --model sonnet`: started once with no prompt, then acp:claude is the run model with sonnet, read back; the billing words are said', async () => {
  const c = agentCli();
  const r = await main(['connect', 'claude', '--model', 'sonnet'], c.deps);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'connected to Claude Code · model sonnet · checked OK\nyour next tasks run on it (setting read back confirmed)\n' + ACP_BILLING_WORDS + '\n');
  assert.equal(c.settings().defaultModel, 'acp:claude');
  assert.equal(c.settings().acpModel, 'sonnet');
  assert.equal(c.adapter.spawns().length, 1, 'the agent was started once (it can start)');
  assert.equal(c.adapter.sessionNews().length, 1);
  assert.equal(c.adapter.prompts().length, 0, 'no prompt was sent: no model turn, nothing billed');
  const shown = await main(['settings'], c.deps);
  assert.match(shown.stdout, /default model +acp:claude/);
  assert.match(shown.stdout, /acp:claude +adapter found on PATH; model sonnet; billing is whatever your Claude sign-in uses/);
  // Without --model: the agent's own default, and an earlier model choice is cleared (read back).
  const own = await main(['connect', 'claude'], c.deps);
  assert.equal(own.code, 0, own.stderr);
  assert.match(own.stdout, /^connected to Claude Code · model opus \(its own default\) · checked OK\n/);
  assert.equal(c.settings().acpModel, undefined);
  assert.equal(c.settings().defaultModel, 'acp:claude');
});

test('CONNECT-B3: a --model the agent does not offer is refused, nothing changed; an agent that does not start is said plainly', async () => {
  const c = agentCli();
  const r = await main(['connect', 'claude', '--model', 'gpt-9'], c.deps);
  assert.equal(r.code, 2);
  assert.equal(r.stderr, 'scarloop: Claude Code does not offer gpt-9 (it offers: opus, sonnet, haiku); nothing changed\n');
  assert.equal(existsSync(join(c.home, 'settings.json')), false);
  // Installed, but it exits at once (for example: not signed in).
  const bin = mkdtempSync(join(tmpdir(), 'connect-broken-'));
  writeFileSync(join(bin, 'claude-agent-acp'), '#!/bin/sh\necho "Authentication required: please sign in" >&2\nexit 1\n');
  chmodSync(join(bin, 'claude-agent-acp'), 0o755);
  const b = agentCli({ adapter: null, path: bin });
  const broken = await main(['connect', 'claude'], b.deps);
  assert.equal(broken.code, 7);
  assert.match(broken.stderr, /^scarloop: Claude Code is installed but did not start: .+ If it asks you to sign in, open Claude Code once and sign in, then connect again\. Nothing changed\.\n$/);
  assert.equal(existsSync(join(b.home, 'settings.json')), false);
});

test('CONNECT-B4: codex installed: checked (started, no prompt), its models named, and said plainly that it cannot be the run model yet; nothing changed', async () => {
  // Codex's adapter opens in "agent" and is switched to "read-only" (ACP_AGENTS.codex.askMode), so the fake offers that mode.
  const c = agentCli({ adapter: makeAdapter({ replies: [answer('never asked')], models: CLAUDE_MODELS, modes: ['agent', 'read-only'] }) });
  symlinkSync(c.adapter.script, join(c.adapter.dir, 'codex-acp'));
  const r = await main(['connect', 'codex'], c.deps);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.stderr, 'scarloop: Codex is installed and starts (models: opus, sonnet, haiku), but it cannot be the model for Scarloop\'s own tasks yet: only Claude Code has passed that check.'
    + ' Give it a whole task instead: scarloop acp run codex --model <id> "<task>". Nothing changed.\n');
  assert.equal(c.adapter.spawns().length, 1);
  assert.equal(c.adapter.prompts().length, 0);
  assert.equal(existsSync(join(c.home, 'settings.json')), false);
});

test('CONNECT-B5: the run model asks the agent for the connected model: acpModel reaches every run session; none when unset; a bad id is not kept', async () => {
  const runtime = await import('../dist/runtime.mjs');
  const opened = [];
  const acpClient = { ...acpClientModule, onPath: () => '/fake/claude-agent-acp',
    openAcpSession: async (o) => { opened.push(o); throw Object.assign(new Error('the test stops the session here'), { acpCode: 'TEST_STOP' }); } };
  const chat = async (settings) => {
    opened.length = 0;
    const p = await makeModelProvider({ runtime, keys: null, settings, model: 'acp:claude', env: process.env, acpClient });
    await p.chat({ messages: [{ role: 'user', content: 'hi' }] }).catch(() => {});
    assert.ok(opened.length >= 1, 'a session was opened');
    return opened.map((o) => o.model ?? null);
  };
  assert.deepEqual([...new Set(await chat({ defaultModel: 'acp:claude', acpModel: 'sonnet' }))], ['sonnet']);
  assert.deepEqual([...new Set(await chat({ defaultModel: 'acp:claude' }))], [null]);
  const home = tempHome();
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ defaultModel: 'acp:claude', acpModel: 'sonnet; rm -rf ~' }));
  assert.equal(settingsStore(home).load().acpModel, undefined, 'only a model id is kept');
});

test('CONNECT-B6 (session): /connect with no word lists the agents found here and a server URL; claude, then its model with the arrow keys; saved and read back', async () => {
  const adapter = makeAdapter({ replies: [answer('never asked')], models: CLAUDE_MODELS });
  const home = tempHome();
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 160;
  let text = '';
  output.on('data', (ch) => { text += ch; });
  const env = { ...process.env, PATH: adapter.dir };
  const done = main([], { ...makeDeps({ home, keychain: fakeKeychain() }), env, pretty: { color: false }, terminal: { input, output }, version: 'v' });
  await wait(300);
  input.write('/connect\r'); await wait(200);
  const list = text;
  input.write('\r'); await wait(2500); // Claude Code (the first entry); the check starts the agent once
  input.write('\u001b[B\u001b[B'); await wait(50); // its own default -> opus -> sonnet
  input.write('\r'); await wait(300);
  input.end();
  await done;
  assert.match(list, /Claude Code/);
  assert.match(list, /an OpenAI-compatible server \(URL\)/);
  assert.equal(/Codex|opencode|Antigravity/.test(list), false, 'only agents found on this computer are listed');
  assert.match(text, /✓ connected to Claude Code · model sonnet · checked OK\n {6}your next tasks run on it \(setting read back confirmed\)\n {6}billing is whatever your Claude sign-in uses/);
  assert.equal(settingsStore(home).load().defaultModel, 'acp:claude');
  assert.equal(settingsStore(home).load().acpModel, 'sonnet');
  assert.equal(adapter.prompts().length, 0);
});
