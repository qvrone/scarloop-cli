// `scarloop mcp add <name> --url`, `scarloop mcp login <name>` and `/mcp login <name>`: a remote MCP server over
// Streamable HTTP that needs OAuth. One fake server on 127.0.0.1 plays all the parts the MCP authorization spec names
// (protected-resource metadata, authorization-server metadata, registration, authorize, token, the MCP endpoint) and
// CHECKS what the client sends: PKCE S256, the redirect URI, the resource, the bearer token. The "browser" is a fetch
// that follows the authorize redirect to the callback. Then the harness calls the server's tool through the gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { login, loadSignIn, publicKeyOf } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { loadMcpConfig } from '../src/mcp-client.mjs';
import { discover, listenCallback, oauthKeyName, tokenSource } from '../src/mcp-oauth.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { anyFileContains, fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The fake: every OAuth part and the MCP endpoint, with the checks a real authorization server makes. */
async function fakeOAuthMcp({ expiresIn = 3600, s256 = true } = {}) {
  const st = { codes: new Map(), tokens: new Set(), refresh: new Set(), clients: new Map(), log: [], mcpAuth: [], issued: [], refreshed: 0 };
  let base = '';
  const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const issue = () => {
    const access = 'AT-' + b64url(randomBytes(12));
    const refresh = 'RT-' + b64url(randomBytes(12));
    st.tokens.add(access); st.refresh.add(refresh); st.issued.push(access, refresh);
    return { access_token: access, token_type: 'Bearer', expires_in: expiresIn, refresh_token: refresh };
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, base);
      st.log.push(req.method + ' ' + u.pathname);
      if (u.pathname === '/.well-known/oauth-protected-resource/mcp') return json(res, 200, { resource: base + '/mcp', authorization_servers: [base + '/auth'], scopes_supported: ['docs.read'] });
      if (u.pathname === '/.well-known/oauth-authorization-server/auth') {
        return json(res, 200, { issuer: base + '/auth', authorization_endpoint: base + '/auth/authorize', token_endpoint: base + '/auth/token', registration_endpoint: base + '/auth/register', code_challenge_methods_supported: s256 ? ['S256'] : ['plain'] });
      }
      if (u.pathname === '/auth/register' && req.method === 'POST') {
        const b = JSON.parse(raw);
        const id = 'client-' + (st.clients.size + 1);
        st.clients.set(id, b.redirect_uris);
        return json(res, 201, { client_id: id, redirect_uris: b.redirect_uris });
      }
      if (u.pathname === '/auth/authorize') {
        // The person signs in; the server sends the browser back to the registered redirect URI with a code.
        const p = u.searchParams;
        if (!st.clients.get(p.get('client_id'))?.includes(p.get('redirect_uri'))) return json(res, 400, { error: 'invalid_redirect_uri' });
        if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) return json(res, 400, { error: 'pkce_required' });
        if (p.get('resource') !== base + '/mcp') return json(res, 400, { error: 'invalid_target' });
        const code = 'CODE-' + b64url(randomBytes(9));
        st.codes.set(code, { challenge: p.get('code_challenge'), client: p.get('client_id'), redirect: p.get('redirect_uri') });
        res.writeHead(302, { location: p.get('redirect_uri') + '?code=' + code + '&state=' + encodeURIComponent(p.get('state')) });
        return res.end();
      }
      if (u.pathname === '/auth/token' && req.method === 'POST') {
        const f = new URLSearchParams(raw);
        if (f.get('resource') !== base + '/mcp') return json(res, 400, { error: 'invalid_target' });
        if (f.get('grant_type') === 'authorization_code') {
          const c = st.codes.get(f.get('code'));
          st.codes.delete(f.get('code'));
          const verifierOk = c && b64url(createHash('sha256').update(f.get('code_verifier') ?? '').digest()) === c.challenge;
          if (!c || !verifierOk || c.client !== f.get('client_id') || c.redirect !== f.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' });
          return json(res, 200, issue());
        }
        if (f.get('grant_type') === 'refresh_token' && st.refresh.delete(f.get('refresh_token'))) { st.refreshed += 1; return json(res, 200, issue()); }
        return json(res, 400, { error: 'invalid_grant' });
      }
      if (u.pathname === '/mcp' && req.method === 'POST') {
        const auth = req.headers.authorization ?? '';
        st.mcpAuth.push(auth);
        if (!st.tokens.has(auth.replace(/^Bearer /, ''))) return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"' });
        const m = JSON.parse(raw);
        if (m.id === undefined) { res.writeHead(202); return res.end(); }
        const reply = (result) => {
          // Answered as an event stream, the way Streamable HTTP servers may.
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
          res.end('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n\n');
        };
        if (m.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' } });
        if (m.method === 'tools/list') return reply({ tools: [{ name: 'search', description: 'search the docs', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] });
        if (m.method === 'tools/call') return reply({ content: [{ type: 'text', text: 'found: ' + m.params.arguments.q }] });
        return json(res, 200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such method' } });
      }
      return json(res, 404, {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  return { st, base, close: () => { server.close(); server.closeAllConnections?.(); } };
}

/** The person's browser: open the sign-in page and follow its redirect to the callback. */
const browser = async (url) => {
  const r = await fetch(url, { redirect: 'manual' });
  const to = r.headers.get('location');
  if (to) await fetch(to);
};

async function setup() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const kc = fakeKeychain();
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const cli = (argv, extra = {}) => main(argv, { ...makeDeps(opts), openUrl: browser, ...extra });
  return { home, userHome, project, kc, opts, cli };
}

test('P7-M1: discovery follows the 401 to the resource metadata and the issuer\'s metadata; a server without PKCE S256 or with a mixed-up issuer is refused', async (t) => {
  const f = await fakeOAuthMcp();
  t.after(f.close);
  const d = await discover({ url: f.base + '/mcp' });
  assert.deepEqual(d, { resource: f.base + '/mcp', issuer: f.base + '/auth', authorizationEndpoint: f.base + '/auth/authorize', tokenEndpoint: f.base + '/auth/token', registrationEndpoint: f.base + '/auth/register', scope: 'docs.read' });
  const plain = await fakeOAuthMcp({ s256: false });
  t.after(plain.close);
  await assert.rejects(discover({ url: plain.base + '/mcp' }), /PKCE S256/);
  const mixed = async (url, init) => {
    const r = await fetch(url, init);
    if (String(url).includes('oauth-authorization-server')) { const b = await r.json(); return new Response(JSON.stringify({ ...b, issuer: 'https://evil.example.test' }), { status: 200 }); }
    return r;
  };
  await assert.rejects(discover({ url: f.base + '/mcp', fetch: mixed }), /another issuer/);
  await assert.rejects(discover({ url: 'http://mcp.example.test/mcp' }), /https/);
});

test('P7-M2: the callback listens on 127.0.0.1 only, answers a wrong state with 400 and keeps waiting, and takes the right one', async () => {
  const cb = await listenCallback({ state: 'right-state', serverName: 'docs', timeoutMs: 5_000 });
  assert.match(cb.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const forged = await fetch(cb.redirectUri + '?code=EVIL&state=wrong');
  assert.equal(forged.status, 400);
  const ok = await fetch(cb.redirectUri + '?code=GOOD&state=right-state');
  assert.equal(ok.status, 200);
  assert.equal(await cb.result, 'GOOD');
});

test('P7-M3 (live path): mcp add --url, mcp login (PKCE checked by the server), trust, then the harness calls the tool with the token through the gate; an expiring token is renewed; nothing secret is printed or written to a file', async (t) => {
  const f = await fakeOAuthMcp({ expiresIn: 30 });
  t.after(f.close);
  const c = await setup();
  assert.equal((await c.cli(['mcp', 'add', 'docs', '--url', 'http://mcp.example.test/mcp'])).code, 2, 'http only on this computer');
  const add = await c.cli(['mcp', 'add', 'docs', '--url', f.base + '/mcp']);
  assert.equal(add.code, 0, add.stderr);
  const said = [];
  const r = await c.cli(['mcp', 'login', 'docs'], { print: (t2) => said.push(t2) });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^signed in to docs · tokens stored in the keychain \(MCP_OAUTH_docs\), read back confirmed · its OAuth details saved in mcp\.json, read back confirmed · renewed automatically/);
  assert.match(said.join(''), /open this page to sign in to docs/);
  const blob = JSON.parse(c.kc.items.get(oauthKeyName('docs')));
  assert.ok(f.st.tokens.has(blob.a) && f.st.refresh.has(blob.r), 'the keychain holds the tokens the server issued');
  const entry = loadMcpConfig(c.home).servers.docs;
  assert.deepEqual(entry.oauth, { issuer: f.base + '/auth', tokenEndpoint: f.base + '/auth/token', clientId: 'client-1', resource: f.base + '/mcp', scope: 'docs.read' });
  // Review the tool (listed with the token), then run the agent: the call is gated, signed, and carries the token.
  const trust = await c.cli(['mcp', 'trust', 'docs', 'search', 'read']);
  assert.equal(trust.code, 0, trust.stderr);
  let turn = 0;
  const provider = { name: 'scripted', async chat() {
    turn += 1;
    const calls = turn === 1 ? [{ id: 'c1', name: 'mcp__docs__search', args: { q: 'gate' } }] : [];
    return { content: turn === 1 ? null : 'Found it.', toolCalls: calls, wantsTools: calls.length > 0, finishReason: calls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const deps = makeDeps({ ...c.opts, makeProvider: () => provider });
  const h = await startHarness(deps);
  t.after(() => h.stop());
  assert.equal(deps.printed.some((p) => /mcp docs/.test(p)), false, deps.printed.join(''));
  const run = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'search the docs for gate' });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const step = run.body.toolCalls.find((x) => x.tool === 'mcp__docs__search');
  assert.equal(step?.state, 'READ', JSON.stringify(run.body.toolCalls));
  // The token was 30 s from expiry: the harness renewed it before calling, and the renewed one was used.
  assert.ok(f.st.refreshed >= 1, 'renewed');
  const now = JSON.parse(c.kc.items.get(oauthKeyName('docs')));
  assert.notEqual(now.a, blob.a);
  assert.equal(f.st.mcpAuth.at(-1), 'Bearer ' + now.a, 'the call carried the renewed token');
  const { privateKey } = await loadSignIn(makeDeps(c.opts));
  const auditText = readFileSync(h.paths.audit, 'utf8');
  assert.equal(verifyAudit(auditText, publicKeyOf(privateKey).publicKeyPem).ok, true);
  assert.ok(auditText.split('\n').filter(Boolean).map((l) => JSON.parse(l)).some((l) => l.tool === 'mcp__docs__search' && l.state === 'READ' && l.ruleId), 'a signed READ line naming its rule');
  // No token is printed, and none is in any file (mcp.json, the audit, settings).
  const printed = [add, r, trust].map((x) => x.stdout + x.stderr).join('') + said.join('') + deps.printed.join('') + JSON.stringify(run.body);
  for (const secret of f.st.issued) {
    assert.equal(printed.includes(secret), false);
    assert.equal(anyFileContains(c.home, secret), false, 'a token in a file under the scarloop home');
  }
  // Logout removes both halves.
  const out = await c.cli(['mcp', 'logout', 'docs']);
  assert.match(out.stdout, /signed out of docs · read back confirmed/);
  assert.equal(c.kc.items.has(oauthKeyName('docs')), false);
  assert.equal(loadMcpConfig(c.home).servers.docs.oauth, undefined);
});

test('P7-M4: without a sign-in the server\'s tools are left out with the reason; a refresh the server refuses asks for a new sign-in', async (t) => {
  const f = await fakeOAuthMcp();
  t.after(f.close);
  const c = await setup();
  await c.cli(['mcp', 'add', 'docs', '--url', f.base + '/mcp']);
  const deps = makeDeps({ ...c.opts, makeProvider: () => ({ name: 'x', chat: async () => ({ content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'x' }) }) });
  const h = await startHarness(deps);
  await h.stop();
  assert.match(deps.printed.join(''), /mcp docs: the MCP server refused the sign-in \(401\): scarloop mcp login docs/);
  // A stored sign-in that has expired and whose refresh the server refuses.
  const keystore = makeDeps(c.opts).makeKeystore({ allowEphemeral: false });
  await keystore.set(oauthKeyName('docs'), JSON.stringify({ a: 'old', r: 'RT-unknown', e: Date.now() - 1 }));
  const token = tokenSource({ name: 'docs', entry: { oauth: { tokenEndpoint: f.base + '/auth/token', clientId: 'client-1', resource: f.base + '/mcp' } }, keystore });
  await assert.rejects(token(), /could not be renewed \(the token endpoint refused \(invalid_grant\)\): scarloop mcp login docs/);
});

test('P7-M5 (live path): /mcp login <name> in the session signs in from the terminal', async (t) => {
  const f = await fakeOAuthMcp();
  t.after(f.close);
  const c = await setup();
  await c.cli(['mcp', 'add', 'docs', '--url', f.base + '/mcp']);
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 200;
  let text = '';
  output.on('data', (x) => { text += x; });
  const done = main([], { ...makeDeps(c.opts), openUrl: browser, pretty: { color: false }, terminal: { input, output }, version: 'v' });
  await wait(300);
  input.write('/mcp login docs\r'); await wait(1500);
  input.end();
  await done;
  assert.match(text, /open this page to sign in to docs/);
  assert.match(text, /✓ signed in to docs · tokens stored in the keychain \(MCP_OAUTH_docs\), read back confirmed/);
  assert.ok(c.kc.items.has(oauthKeyName('docs')));
  for (const secret of f.st.issued) assert.equal(text.includes(secret), false);
});
