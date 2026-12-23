// /login (Sarvam, Anthropic, any OpenAI-compatible endpoint), /settings and models.json. The key is typed at a hidden
// prompt into the keychain, read back there, never shown, never in a file; the provider is only the model, so every
// step it proposes still meets the gate, is read back and is signed into the audit. The last test drives the real
// `scarloop` session on a terminal against the real harness and a real HTTP endpoint on this computer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { settingsStore } from '../src/compact.mjs';
import { applySetting, loginProvider, makeModelProvider, modelChoices, modelsStore } from '../src/providers.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { anyFileContains, fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PLANTED = 'sk-PLANTED-7f3a9c';
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const keystoreOf = (kc) => makeDeps({ home: tempHome(), keychain: kc }).makeKeystore({ allowEphemeral: false });

test('P7-1: an OpenAI-compatible endpoint: the key only in the Authorization header, dotted tool names safe on the wire and mapped back, no redirect followed', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ model: 'm1', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'file_read', arguments: '{"path":"a.txt"}' } }] } }], usage }), { status: 200 });
  };
  const p = new runtime.OpenAICompatibleProvider({ apiKey: PLANTED, baseUrl: 'https://llm.example.test/v1/', model: 'm1', fetch });
  const r = await p.chat({ messages: [{ role: 'user', content: 'read a.txt' }], tools: [{ name: 'file.read', description: 'read', parameters: { type: 'object', properties: {} } }] });
  assert.equal(seen[0].url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer ' + PLANTED);
  assert.equal(seen[0].init.redirect, 'error', 'a redirect would carry the key to another host');
  assert.equal(JSON.stringify(seen[0].body).includes(PLANTED), false, 'the key is never in the body');
  assert.equal(seen[0].body.tools[0].function.name, 'file_read');
  assert.deepEqual(r.toolCalls, [{ id: 'c1', name: 'file.read', args: { path: 'a.txt' } }]);
  assert.deepEqual(r.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  // A response without token counts is refused: a call's cost is never guessed.
  const noUsage = new runtime.OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'https://llm.example.test/v1', model: 'm1', fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }), { status: 200 }) });
  await assert.rejects(noUsage.chat({ messages: [{ role: 'user', content: 'x' }] }), /no token usage/);
  // An error never echoes the key.
  const denied = new runtime.OpenAICompatibleProvider({ apiKey: PLANTED, baseUrl: 'https://llm.example.test/v1', model: 'm1', fetch: async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }) });
  await assert.rejects(denied.chat({ messages: [{ role: 'user', content: 'x' }] }), (e) => e.kind === 'auth' && !e.message.includes(PLANTED));
  // http is only for this computer; credentials in the URL are refused.
  assert.throws(() => new runtime.OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'http://llm.example.test/v1', model: 'm1' }), /https/);
  assert.throws(() => new runtime.OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'https://u:p@llm.example.test/v1', model: 'm1' }), /user name/);
  assert.doesNotThrow(() => new runtime.OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm1' }));
});

test('P7-2: a context window from models.json refuses a request that does not fit, before it is sent', async () => {
  let calls = 0;
  const inner = { name: 'x', chat: async () => { calls += 1; return { content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'm' }; } };
  const guarded = runtime.withContextWindow(inner, 'm', 1_000);
  assert.equal((await guarded.chat({ messages: [{ role: 'user', content: 'short' }] })).content, 'ok');
  await assert.rejects(guarded.chat({ messages: [{ role: 'user', content: 'x'.repeat(8_000) }] }), (e) => e.kind === 'bad_request' && /about 2,0\d\d tokens.*context window set for m in models\.json \(1,000 tokens\)/.test(e.message));
  assert.equal(calls, 1, 'the oversize request never reached the provider');
  // makeModelProvider applies the saved window; Anthropic gets it as its own ceiling.
  const kc = fakeKeychain();
  const ks = keystoreOf(kc);
  await ks.set('OPENAI_COMPAT_API_KEY', 'k');
  await ks.set('ANTHROPIC_API_KEY', 'k');
  const openai = await makeModelProvider({ runtime, keys: ks, settings: { provider: 'openai', endpoint: { baseUrl: 'https://e.example.test/v1', models: ['m'] } }, windows: { m: { contextWindow: 1_000 } }, model: 'm' });
  await assert.rejects(openai.chat({ messages: [{ role: 'user', content: 'x'.repeat(8_000) }] }), /does not fit the context window/);
  const anth = await makeModelProvider({ runtime, keys: ks, settings: { provider: 'anthropic' }, windows: { 'claude-opus-4-8': { contextWindow: 50_000 } }, model: 'claude-opus-4-8' });
  assert.equal(anth.name, 'anthropic');
  assert.equal(anth.contextWindowTokens, 50_000);
});

test('P7-3: /login stores the key in the keychain, reads it back, and only then switches the provider; a keychain that does not give it back changes nothing', async () => {
  const home = tempHome();
  const settings = settingsStore(home);
  const kc = fakeKeychain();
  const r = await loginProvider({ provider: 'anthropic', key: PLANTED, keystore: keystoreOf(kc), settings, runtime });
  assert.deepEqual({ ...r }, { provider: 'anthropic', label: 'Anthropic', keyStored: true, keyConfirmed: true, settingsConfirmed: true, droppedDefault: null, model: 'claude-opus-4-8' });
  assert.equal(kc.items.get('ANTHROPIC_API_KEY'), PLANTED);
  assert.equal(settings.load().provider, 'anthropic');
  assert.equal(statSync(settings.file).mode & 0o777, 0o600);
  assert.equal(anyFileContains(home, PLANTED), false, 'the key is in no file');
  // A keychain that stores something else: refused, the provider stays.
  const liar = fakeKeychain();
  const exec = async (f, args, o) => (args[0] === 'store' ? liar.exec(f, args, { ...o, input: 'something-else' }) : liar.exec(f, args, o));
  await assert.rejects(loginProvider({ provider: 'sarvam', key: PLANTED, keystore: keystoreOf({ exec }), settings, runtime }), /did not give the key back/);
  assert.equal(settings.load().provider, 'anthropic');
  // An OpenAI-compatible endpoint must be https (or this computer), with model ids.
  await assert.rejects(loginProvider({ provider: 'openai', key: 'k', baseUrl: 'http://e.example.test/v1', models: 'm', keystore: keystoreOf(kc), settings, runtime }), /https/);
  await assert.rejects(loginProvider({ provider: 'openai', key: 'k', baseUrl: 'https://e.example.test/v1', models: '', keystore: keystoreOf(kc), settings, runtime }), /at least one model/);
  // Enter (no key typed) keeps a stored key, and is refused when none is stored.
  const kept = await loginProvider({ provider: 'anthropic', key: '', keystore: keystoreOf(kc), settings, runtime });
  assert.equal(kept.keyStored, false);
  assert.equal(kept.keyConfirmed, true);
  await assert.rejects(loginProvider({ provider: 'sarvam', key: '', keystore: keystoreOf(fakeKeychain()), settings, runtime }), /no key typed/);
});

test('P7-4: /settings: default model (one the provider serves), compaction and a per-model context window, each read back', () => {
  const home = tempHome();
  const settings = settingsStore(home);
  const windows = modelsStore(home);
  const deps = { settings, windows, runtime };
  assert.deepEqual(applySetting(['model', 'glm5.3'], deps), { ok: true, line: 'default model glm5.3 (Sarvam, for tasks with no /model choice) · saved, read back confirmed' });
  assert.equal(modelChoices(runtime, settings.load()).coding, 'glm5.3');
  assert.equal(modelChoices(runtime, settings.load()).chat, 'glm5.3');
  assert.equal(applySetting(['model', 'gpt-9'], deps).ok, false, 'a model the provider does not serve is refused');
  assert.equal(applySetting(['compact', '80'], deps).ok, true);
  assert.equal(settings.load().compactAt, 80);
  assert.equal(applySetting(['compact', '5'], deps).ok, false);
  assert.equal(applySetting(['context', 'glm5.3', '64,000'], deps).line, 'context window for glm5.3: 64,000 tokens (models.json) · saved, read back confirmed');
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'models.json'), 'utf8')), { models: { 'glm5.3': { contextWindow: 64000 } } });
  assert.equal(statSync(join(home, 'models.json')).mode & 0o777, 0o600);
  assert.equal(applySetting(['context', 'claude-haiku-5-5', '150000'], deps).ok, false, 'over the Anthropic ceiling');
  assert.equal(applySetting(['context', 'glm5.3', 'off'], deps).ok, true);
  assert.deepEqual(windows.load().models, {});
  assert.equal(applySetting(['model', 'default'], deps).ok, true);
  assert.equal(modelChoices(runtime, settings.load()).coding, 'deepseekv4.1-flash-1017');
  assert.equal(modelChoices(runtime, settings.load()).chat, null, 'Sarvam\'s own default for a notes run, as before P7');
});

test('P7-5: `scarloop login anthropic` with the key on stdin, `scarloop settings`: the key is never printed and never in a file', async () => {
  const home = tempHome();
  const kc = fakeKeychain();
  const deps = { ...makeDeps({ home, keychain: kc, stdin: PLANTED }), version: 'v' };
  const r = await main(['login', 'anthropic'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^provider Anthropic · model claude-opus-4-8 \(from the next task\)\nkey stored in the keychain, read back confirmed · provider saved, read back confirmed\n$/);
  const shown = await main(['settings'], deps);
  assert.match(shown.stdout, /provider +Anthropic · key stored in the keychain/);
  for (const out of [r, shown]) assert.equal((out.stdout + out.stderr).includes(PLANTED), false);
  assert.equal(anyFileContains(home, PLANTED), false);
  assert.equal((await main(['login', 'openai', '--url', 'http://e.example.test/v1', '--models', 'm'], { ...deps, readStdin: async () => 'k' })).code, 2);
  assert.equal((await main(['login', 'sarvam', '--url', 'https://x.test'], deps)).code, 2, 'only an OpenAI-compatible endpoint takes a URL');
  assert.equal((await main(['settings', 'model', 'claude-sonnet-5-5'], deps)).code, 0);
  assert.equal((await main(['settings', 'model', 'glm5.3'], deps)).code, 2, 'not served by Anthropic');
});

test('P7-6 (live path): `scarloop` on a terminal: /login an endpoint with a hidden key, /settings, then a task runs on it through the gate, read back and signed', async (t) => {
  // The endpoint: a real HTTP server on this computer that speaks the OpenAI chat API.
  const seen = [];
  let turn = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body);
      seen.push({ path: req.url, auth: req.headers.authorization, model: b.model, tools: (b.tools ?? []).map((x) => x.function.name) });
      turn += 1;
      const message = turn === 1
        ? { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'file_write', arguments: JSON.stringify({ path: 'hello.txt', content: 'hi from the endpoint\n' }) } }] }
        : { content: 'Wrote hello.txt.' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: b.model, choices: [{ finish_reason: turn === 1 ? 'tool_calls' : 'stop', message }], usage }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';

  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const kc = fakeKeychain();
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  // No makeProvider: the harness builds the provider from the settings, the way it does for a person.
  const h = await startHarness(makeDeps(opts));
  t.after(() => h.stop());

  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 140;
  let text = '';
  output.on('data', (c) => { text += c; });
  const done = main([], { ...makeDeps(opts), pretty: { color: false }, terminal: { input, output }, version: 'v' });
  await wait(300);
  input.write('/login openai\r'); await wait(150);
  input.write(base + '\r'); await wait(100);
  input.write('m-one m-two\r'); await wait(100);
  const beforeKey = text.length;
  input.write('\u001b[200~' + PLANTED + '\u001b[201~'); await wait(50);
  const whileTyping = text.slice(beforeKey);
  input.write('\r'); await wait(300);
  input.write('/settings model m-two\r'); await wait(300);
  input.write('/settings\r'); await wait(300);
  input.write('write hello.txt saying hi\r'); await wait(2500);
  input.end();
  await done;

  assert.equal(whileTyping.includes(PLANTED), false, 'nothing typed at the key prompt is drawn');
  assert.equal(text.includes(PLANTED), false, 'the key never reaches the screen');
  assert.equal(anyFileContains(home, PLANTED), false, 'the key is in no file under the scarloop home');
  assert.equal(kc.items.get('OPENAI_COMPAT_API_KEY'), PLANTED, 'it is in the keychain');
  assert.match(text, /✓ provider OpenAI-compatible endpoint · model m-one {2}\(from the next task\)\n {6}key stored in the keychain, read back confirmed · provider saved, read back confirmed/);
  assert.match(text, /✓ default model m-two \(OpenAI-compatible endpoint, for tasks with no \/model choice\) · saved, read back confirmed/);
  assert.match(text, /provider +OpenAI-compatible endpoint · 127\.0\.0\.1:\d+ · key stored in the keychain/);
  // The task ran on the endpoint, with the chosen model, the key in the header, and wire-safe tool names.
  assert.ok(seen.length >= 2, 'the endpoint answered the run');
  assert.equal(seen[0].path, '/v1/chat/completions');
  assert.equal(seen[0].auth, 'Bearer ' + PLANTED);
  assert.equal(seen[0].model, 'm-two');
  assert.ok(seen[0].tools.includes('file_write') && seen[0].tools.every((n) => /^[A-Za-z0-9_-]+$/.test(n)));
  // The endpoint is only the model: the write met the gate, was read back and was signed.
  assert.equal(readFileSync(join(project, 'hello.txt'), 'utf8'), 'hi from the endpoint\n');
  const lines = readFileSync(h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const write = lines.find((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
  assert.ok(write, 'a VERIFIED file.write line in the signed audit');
  assert.ok(write.ruleId, 'it names the rule that allowed it');
  assert.equal(verifyAudit(readFileSync(h.paths.audit, 'utf8'), h.publicKey).ok, true);
  assert.equal(existsSync(join(home, 'models.json')), false);
});
