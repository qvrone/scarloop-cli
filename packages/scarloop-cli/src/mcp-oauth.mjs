// `scarloop mcp login <name>` (and `/mcp login <name>` in a session): sign in to a remote MCP server that uses OAuth,
// the way the MCP authorization spec (2025-06-18) describes it, with a callback on this computer.
//
//   1. discovery: the server's 401 names its protected-resource metadata (RFC 9728), or the well-known path is tried;
//      that names the authorization server, whose metadata (RFC 8414) is fetched and its `issuer` checked to match;
//   2. registration: a public client is registered for this login (RFC 7591), with the callback as its redirect URI;
//   3. the person signs in in their browser: PKCE S256 (RFC 7636), a random `state`, and `resource` set to the server
//      (RFC 8707, so the token is for that server only); the callback listens on 127.0.0.1 only, on a random port,
//      accepts one answer with the right state, and stops (5 minutes at most);
//   4. the code is exchanged for tokens at the token endpoint.
//
// Where things live: the tokens (and a client secret, if the server issued one) in the OS keychain only, under
// MCP_OAUTH_<name>, read back after they are stored; mcp.json keeps only what is not secret (issuer, token endpoint,
// client id, resource). The harness reads the token for each call and refreshes it when it is about to expire (the
// new tokens stored and read back the same way). Every endpoint must be https (http only on this computer), and no
// request here follows a redirect, so a token never travels to a host it was not meant for.
// The AI has no tool for any of this: signing in is the person's step. Each MCP tool call still meets the gate (an
// unreviewed tool is refused), and lands in the signed audit, exactly as for a local server.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { loadMcpConfig, McpConfigError, saveMcpConfig } from './mcp-client.mjs';
import { checkEndpointUrl } from './providers.mjs';

export const OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60_000;
export const OAUTH_FETCH_TIMEOUT_MS = 20_000;
/** A token is refreshed when it has less than this left. */
export const REFRESH_MARGIN_MS = 60_000;
export const oauthKeyName = (server) => 'MCP_OAUTH_' + server;

export class McpOAuthError extends Error {}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function pkcePair() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

function checkedUrl(raw, what) {
  const u = checkEndpointUrl(typeof raw === 'string' ? raw : '');
  if (u.error) throw new McpOAuthError(what + ' ' + u.error.replace(/^the endpoint /, ''));
  return u.url;
}

async function getJson(fetch, url, init = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS) });
  } catch (error) {
    return { status: 0, body: null, error: String(error?.message ?? error) };
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body, headers: res.headers };
}

/** `resource_metadata="..."` from a WWW-Authenticate header, or null. */
export function resourceMetadataOf(header) {
  const m = /resource_metadata="([^"]+)"/i.exec(String(header ?? ''));
  return m ? m[1] : null;
}

/** RFC 8414 §3.1: the metadata URLs to try for an issuer (path inserted after the well-known segment). */
function metadataUrls(issuer) {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, '');
  const urls = [u.origin + '/.well-known/oauth-authorization-server' + path, u.origin + '/.well-known/openid-configuration' + path];
  if (path) urls.push(u.origin + path + '/.well-known/openid-configuration');
  return urls;
}

/**
 * What the server needs for sign-in: {resource, issuer, authorizationEndpoint, tokenEndpoint, registrationEndpoint,
 * scope}. Throws McpOAuthError with a plain reason when the server does not publish OAuth metadata.
 */
export async function discover({ url, fetch = globalThis.fetch }) {
  const resource = checkedUrl(url, 'the MCP server');
  const origin = new URL(resource).origin;
  // The server's own 401 names its metadata; otherwise the well-known path for this resource, then for its origin.
  const probe = await getJson(fetch, resource, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scarloop', version: '1' } } }),
  });
  const named = probe.status === 401 ? resourceMetadataOf(probe.headers?.get('www-authenticate')) : null;
  const path = new URL(resource).pathname.replace(/\/+$/, '');
  const candidates = [...(named ? [checkedUrl(named, 'the resource metadata')] : []), origin + '/.well-known/oauth-protected-resource' + path, origin + '/.well-known/oauth-protected-resource'];
  let prm = null;
  for (const c of [...new Set(candidates)]) {
    const r = await getJson(fetch, c);
    if (r.status === 200 && r.body && Array.isArray(r.body.authorization_servers) && r.body.authorization_servers.length) { prm = r.body; break; }
  }
  if (!prm) throw new McpOAuthError('the MCP server publishes no OAuth metadata (it may not need a sign-in, or it is not an OAuth MCP server)');
  const issuer = checkedUrl(prm.authorization_servers[0], 'the authorization server');
  let meta = null;
  for (const c of metadataUrls(issuer)) {
    const r = await getJson(fetch, c);
    if (r.status === 200 && r.body && typeof r.body === 'object') { meta = r.body; break; }
  }
  if (!meta) throw new McpOAuthError('the authorization server publishes no metadata');
  // RFC 8414 §3.3: the metadata must name the issuer it was fetched for (a mix-up defence).
  if (typeof meta.issuer !== 'string' || meta.issuer.replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) throw new McpOAuthError('the authorization server\'s metadata names another issuer; refused');
  const methods = meta.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes('S256')) throw new McpOAuthError('the authorization server does not support PKCE S256; refused');
  const scopes = Array.isArray(prm.scopes_supported) ? prm.scopes_supported.filter((s) => typeof s === 'string' && /^[\x21-\x7e]{1,100}$/.test(s)).slice(0, 20) : [];
  return {
    resource, issuer,
    authorizationEndpoint: checkedUrl(meta.authorization_endpoint, 'the authorization endpoint'),
    tokenEndpoint: checkedUrl(meta.token_endpoint, 'the token endpoint'),
    registrationEndpoint: meta.registration_endpoint === undefined ? null : checkedUrl(meta.registration_endpoint, 'the registration endpoint'),
    scope: scopes.join(' ') || null,
  };
}

/**
 * The callback: a server on 127.0.0.1 only, random port, path /callback. It answers a request with the wrong state
 * with 400 and keeps waiting; the right state ends it with the code (or the server's error). Returns
 * {redirectUri, result: Promise<code>, close}.
 */
export async function listenCallback({ state, timeoutMs = OAUTH_CALLBACK_TIMEOUT_MS, serverName }) {
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const page = (title) => '<!doctype html><meta charset="utf-8"><title>Scarloop</title><body style="background:#fff;color:#000;font:16px system-ui;margin:4em">'
    + '<p>' + title + '</p></body>';
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || u.pathname !== '/callback') { res.writeHead(404).end(); return; }
    if (u.searchParams.get('state') !== state) { res.writeHead(400, { 'content-type': 'text/html' }).end(page('This sign-in link is not the one Scarloop is waiting for.')); return; }
    const error = u.searchParams.get('error');
    const code = u.searchParams.get('code');
    if (error || !code) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(page('The sign-in was not completed. You can close this tab.'));
      settle.reject(new McpOAuthError('the authorization server answered: ' + String(error ?? 'no code').replace(/[^\x20-\x7e]/g, '').slice(0, 80)));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(page('Scarloop is signed in to ' + String(serverName).replace(/[^a-z0-9-]/g, '') + '. You can close this tab.'));
    settle.resolve(code);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const timer = setTimeout(() => settle.reject(new McpOAuthError('no sign-in within ' + Math.round(timeoutMs / 60_000) + ' minutes')), timeoutMs);
  timer.unref?.();
  const close = () => { clearTimeout(timer); server.close(); server.closeAllConnections?.(); };
  result.then(close, close);
  return { redirectUri: 'http://127.0.0.1:' + server.address().port + '/callback', result, close };
}

async function tokenRequest(fetch, tokenEndpoint, form) {
  const r = await getJson(fetch, tokenEndpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() });
  if (r.status !== 200 || !r.body || typeof r.body.access_token !== 'string' || !r.body.access_token) {
    const why = r.body && typeof r.body.error === 'string' ? r.body.error.replace(/[^\x20-\x7e]/g, '').slice(0, 60) : 'status ' + r.status;
    throw new McpOAuthError('the token endpoint refused (' + why + ')');
  }
  if (r.body.token_type !== undefined && String(r.body.token_type).toLowerCase() !== 'bearer') throw new McpOAuthError('the token endpoint issued a ' + String(r.body.token_type).slice(0, 20) + ' token, not a bearer token');
  return r.body;
}

/** The keychain item: the tokens and (only if the server issued one) the client secret. */
function tokenBlob(body, now, previous = null) {
  const expiresIn = Number.isFinite(Number(body.expires_in)) && Number(body.expires_in) > 0 ? Number(body.expires_in) : null;
  return JSON.stringify({
    a: body.access_token,
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { r: body.refresh_token } : previous?.r ? { r: previous.r } : {}),
    ...(expiresIn ? { e: now + expiresIn * 1000 } : {}),
    ...(previous?.s ? { s: previous.s } : {}),
  });
}

async function storeBlob(keystore, name, blob) {
  await keystore.set(oauthKeyName(name), blob);
  if ((await keystore.read(oauthKeyName(name))) !== blob) throw new McpOAuthError('the keychain did not give the tokens back as stored');
}

/**
 * The whole sign-in for one server added with `scarloop mcp add <name> --url <url>`. `openUrl(url)` shows the sign-in
 * page to the person (their browser); `say(line)` prints a line for them. Returns {tokensConfirmed, configConfirmed,
 * expiresAt, refresh} (never a token).
 */
export async function mcpLogin({ home, name, keystore, fetch = globalThis.fetch, openUrl, say = () => {}, now = () => Date.now(), clientId = null, timeoutMs }) {
  const entry = loadMcpConfig(home).servers[name];
  if (!entry) throw new McpConfigError('no MCP server named ' + name);
  if (typeof entry.url !== 'string') throw new McpConfigError(name + ' is a local (stdio) server; only a server added with --url signs in');
  const d = await discover({ url: entry.url, fetch });
  const state = b64url(randomBytes(24));
  const { verifier, challenge } = pkcePair();
  const cb = await listenCallback({ state, timeoutMs, serverName: name });
  try {
    let client = { id: clientId, secret: null };
    if (!client.id) {
      if (!d.registrationEndpoint) throw new McpOAuthError('the authorization server does not register clients; give one with --client-id <id>');
      const reg = await getJson(fetch, d.registrationEndpoint, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ client_name: 'Scarloop', redirect_uris: [cb.redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(d.scope ? { scope: d.scope } : {}) }),
      });
      if ((reg.status !== 201 && reg.status !== 200) || typeof reg.body?.client_id !== 'string' || !reg.body.client_id) throw new McpOAuthError('the authorization server did not register Scarloop (status ' + reg.status + ')');
      client = { id: reg.body.client_id, secret: typeof reg.body.client_secret === 'string' && reg.body.client_secret ? reg.body.client_secret : null };
    }
    const auth = new URL(d.authorizationEndpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.id, redirect_uri: cb.redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', resource: d.resource, ...(d.scope ? { scope: d.scope } : {}) })) auth.searchParams.set(k, v);
    say('open this page to sign in to ' + name + ' (waiting up to ' + Math.round((timeoutMs ?? OAUTH_CALLBACK_TIMEOUT_MS) / 60_000) + ' minutes):\n' + auth.toString());
    try { await openUrl?.(auth.toString()); } catch { /* the line above is enough */ }
    const code = await cb.result;
    const body = await tokenRequest(fetch, d.tokenEndpoint, {
      grant_type: 'authorization_code', code, redirect_uri: cb.redirectUri, client_id: client.id, code_verifier: verifier, resource: d.resource,
      ...(client.secret ? { client_secret: client.secret } : {}),
    });
    const blob = tokenBlob(body, now(), client.secret ? { s: client.secret } : null);
    await storeBlob(keystore, name, blob);
    // mcp.json keeps only what is not secret; written whole and read back.
    const oauth = { issuer: d.issuer, tokenEndpoint: d.tokenEndpoint, clientId: client.id, resource: d.resource, ...(d.scope ? { scope: d.scope } : {}) };
    const cfg = loadMcpConfig(home);
    cfg.servers[name] = { ...cfg.servers[name], oauth };
    saveMcpConfig(home, cfg);
    const back = loadMcpConfig(home).servers[name]?.oauth;
    const parsed = JSON.parse(blob);
    return { tokensConfirmed: true, configConfirmed: JSON.stringify(back) === JSON.stringify(oauth), expiresAt: parsed.e ?? null, refresh: Boolean(parsed.r) };
  } finally {
    cb.close();
  }
}

/** Forget a server's sign-in: the keychain item and the OAuth fields of mcp.json. */
export async function mcpLogout({ home, name, keystore }) {
  const cfg = loadMcpConfig(home);
  if (!cfg.servers[name]) throw new McpConfigError('no MCP server named ' + name);
  await keystore.remove(oauthKeyName(name));
  const { oauth: _o, ...rest } = cfg.servers[name];
  cfg.servers[name] = rest;
  saveMcpConfig(home, cfg);
  return (await keystore.read(oauthKeyName(name))) === null && loadMcpConfig(home).servers[name]?.oauth === undefined;
}

/**
 * The harness's token source for one server: the stored access token, refreshed first when it has under a minute
 * left (one refresh at a time per server). Throws a plain reason when there is no sign-in or it cannot be renewed.
 */
export function tokenSource({ name, entry, keystore, fetch = globalThis.fetch, now = () => Date.now() }) {
  let refreshing = null;
  const signIn = 'scarloop mcp login ' + name;
  return async function token() {
    if (!entry?.oauth) return null;
    const raw = await keystore.read(oauthKeyName(name)).catch(() => null);
    let blob = null;
    try { blob = raw ? JSON.parse(raw) : null; } catch { blob = null; }
    if (!blob || typeof blob.a !== 'string') throw new McpOAuthError('not signed in to ' + name + ': ' + signIn);
    if (!blob.e || blob.e - now() > REFRESH_MARGIN_MS) return blob.a;
    if (!blob.r) throw new McpOAuthError('the sign-in to ' + name + ' expired: ' + signIn);
    refreshing ??= (async () => {
      try {
        const body = await tokenRequest(fetch, checkedUrl(entry.oauth.tokenEndpoint, 'the token endpoint'), {
          grant_type: 'refresh_token', refresh_token: blob.r, client_id: entry.oauth.clientId, resource: entry.oauth.resource, ...(blob.s ? { client_secret: blob.s } : {}),
        });
        const next = tokenBlob(body, now(), blob);
        await storeBlob(keystore, name, next);
        return JSON.parse(next).a;
      } catch (error) {
        throw new McpOAuthError('the sign-in to ' + name + ' could not be renewed (' + String(error?.message ?? error).slice(0, 120) + '): ' + signIn);
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  };
}
