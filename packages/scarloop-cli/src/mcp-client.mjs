// Scarloop as an MCP CLIENT of local stdio servers.
//   `scarloop mcp add <name> <command...>`        registers a server in <scarloop home>/mcp.json (0600)
//   `scarloop mcp add <name> --url <url>`         P7: a remote server over Streamable HTTP (https, or http on this computer);
//                                               `scarloop mcp login <name>` signs in to it with OAuth (mcp-oauth.mjs)
//   `scarloop mcp trust <name> <tool> read|write`  the owner's reviewed class for one tool, bound to its exact schema
//   `scarloop mcp list` / `scarloop mcp remove <name>`
// The harness starts every registered server at boot and registers its tools on the same gateway as the built-in
// tools (runtime/mcp-tools.ts). A tool with no reviewed class, or whose name, description, schema or annotations
// changed since it was reviewed, is high_risk and refused in full auto. A server is the owner's own program and runs
// with the owner's permissions (as in any MCP client); what the gate decides is which of its calls are made.
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from './audit.mjs';
import { checkEndpointUrl } from './providers.mjs';

export const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_SERVERS = 10;
export const MAX_TOOLS_PER_SERVER = 40;
export const MAX_MCP_LINE_BYTES = 1024 * 1024;
export const MCP_BOOT_TIMEOUT_MS = 10_000;
export const MCP_CALL_TIMEOUT_MS = 30_000;
export const CLASSES = Object.freeze(['read', 'write']);
const PROTOCOL_VERSION = '2025-06-18';

export class McpConfigError extends Error {}

export const mcpConfigPath = (home) => join(home, 'mcp.json');

export function loadMcpConfig(home) {
  const file = mcpConfigPath(home);
  if (!existsSync(file)) return { servers: {} };
  let cfg;
  try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new McpConfigError('mcp.json is not valid JSON: ' + file); }
  if (!cfg || typeof cfg !== 'object' || typeof cfg.servers !== 'object' || cfg.servers === null || Array.isArray(cfg.servers)) {
    throw new McpConfigError('mcp.json has no servers object: ' + file);
  }
  return cfg;
}

export function saveMcpConfig(home, cfg) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = mcpConfigPath(home);
  writeFileSync(file + '.tmp', JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  renameSync(file + '.tmp', file);
  chmodSync(file, 0o600);
}

export function addServer(home, name, command, args = []) {
  if (!SERVER_NAME.test(name ?? '')) throw new McpConfigError('server name must be lower-case letters, digits and hyphens (at most 24): ' + name);
  if (typeof command !== 'string' || command.trim() === '') throw new McpConfigError('a command is required: scarloop mcp add <name> <command...>');
  const cfg = loadMcpConfig(home);
  if (cfg.servers[name]) throw new McpConfigError('a server named ' + name + ' is already added (scarloop mcp remove ' + name + ' first)');
  if (Object.keys(cfg.servers).length >= MAX_SERVERS) throw new McpConfigError('at most ' + MAX_SERVERS + ' MCP servers');
  cfg.servers[name] = { command, args: args.map(String), trust: {} };
  saveMcpConfig(home, cfg);
  return cfg.servers[name];
}

/** A remote MCP server over Streamable HTTP. Its tools are refused until reviewed, exactly like a local server's. */
export function addHttpServer(home, name, url) {
  if (!SERVER_NAME.test(name ?? '')) throw new McpConfigError('server name must be lower-case letters, digits and hyphens (at most 24): ' + name);
  const u = checkEndpointUrl(url);
  if (u.error) throw new McpConfigError('the MCP server URL ' + u.error.replace(/^the endpoint /, ''));
  const cfg = loadMcpConfig(home);
  if (cfg.servers[name]) throw new McpConfigError('a server named ' + name + ' is already added (scarloop mcp remove ' + name + ' first)');
  if (Object.keys(cfg.servers).length >= MAX_SERVERS) throw new McpConfigError('at most ' + MAX_SERVERS + ' MCP servers');
  cfg.servers[name] = { url: u.url, trust: {} };
  saveMcpConfig(home, cfg);
  return cfg.servers[name];
}

export function removeServer(home, name) {
  const cfg = loadMcpConfig(home);
  if (!cfg.servers[name]) throw new McpConfigError('no MCP server named ' + name);
  delete cfg.servers[name];
  saveMcpConfig(home, cfg);
}

/** What the owner reviewed: the tool's name, description, input schema and annotations, exactly. */
export function toolFingerprint(tool) {
  return createHash('sha256').update(canonical({
    name: tool?.name ?? null, description: tool?.description ?? null, inputSchema: tool?.inputSchema ?? null, annotations: tool?.annotations ?? null,
  })).digest('hex');
}

/** The reviewed class of one tool as listed now: only when the owner trusted this exact schema. Otherwise null (high_risk). */
export function classOf(server, tool) {
  const t = server?.trust?.[tool?.name];
  if (!t || !CLASSES.includes(t.class)) return null;
  return t.fingerprint === toolFingerprint(tool) ? t.class : null;
}

export function trustTool(home, name, toolName, cls, tool) {
  if (!CLASSES.includes(cls)) throw new McpConfigError('the class must be read or write');
  const cfg = loadMcpConfig(home);
  const server = cfg.servers[name];
  if (!server) throw new McpConfigError('no MCP server named ' + name);
  if (!tool || tool.name !== toolName) throw new McpConfigError(name + ' does not offer a tool named ' + toolName);
  server.trust = { ...(server.trust ?? {}), [toolName]: { class: cls, fingerprint: toolFingerprint(tool) } };
  saveMcpConfig(home, cfg);
  return server.trust[toolName];
}

/** The local gateway name of a server's tool, or null when it cannot be named safely (the provider's name rule). */
export function localToolName(server, tool) {
  if (!MCP_TOOL_NAME.test(tool ?? '')) return null;
  const name = 'mcp__' + server + '__' + tool;
  return MCP_TOOL_NAME.test(name) ? name : null;
}

/**
 * One stdio MCP server: JSON-RPC 2.0, one message per line. Returns {initialize, listTools, callTool, close}.
 * A server that exits, writes a line over MAX_MCP_LINE_BYTES or does not answer in time fails its pending calls.
 */
export function connectStdio({ command, args = [], cwd, env, spawn = nodeSpawn }) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  let nextId = 1;
  let buffer = '';
  let dead = null;
  const pending = new Map();
  const failAll = (why) => {
    dead = dead ?? why;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(dead)); }
    pending.clear();
  };
  child.on('error', (e) => failAll('the MCP server could not start (' + (e.code ?? e.message) + ')'));
  child.on('exit', (code) => failAll('the MCP server exited (' + code + ')'));
  child.stdin.on('error', () => undefined);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_MCP_LINE_BYTES && !buffer.includes('\n')) { failAll('the MCP server wrote a line over ' + MAX_MCP_LINE_BYTES + ' bytes'); child.kill(); return; }
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const p = msg && pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error('MCP error ' + msg.error.code + ': ' + String(msg.error.message ?? '').slice(0, 300)));
      else p.resolve(msg.result);
    }
  });
  const rpc = (method, params, timeoutMs, signal) => new Promise((resolve, reject) => {
    if (dead) return reject(new Error(dead));
    if (signal?.aborted) return reject(new Error('the call was cancelled'));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('the MCP server did not answer ' + method + ' within ' + timeoutMs + ' ms')); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    signal?.addEventListener?.('abort', () => { if (pending.delete(id)) { clearTimeout(timer); reject(new Error('the call was cancelled')); } }, { once: true });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
  return {
    async initialize(timeoutMs = MCP_BOOT_TIMEOUT_MS) {
      const r = await rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'scarloop', version: '1' } }, timeoutMs);
      if (!dead) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return r;
    },
    async listTools(timeoutMs = MCP_BOOT_TIMEOUT_MS) {
      const r = await rpc('tools/list', {}, timeoutMs);
      return Array.isArray(r?.tools) ? r.tools.filter((t) => t && typeof t.name === 'string') : [];
    },
    async callTool(name, args, signal, timeoutMs = MCP_CALL_TIMEOUT_MS) {
      const r = await rpc('tools/call', { name, arguments: args }, timeoutMs, signal);
      const text = (Array.isArray(r?.content) ? r.content : []).map((c) => (c?.type === 'text' ? String(c.text ?? '') : '[' + String(c?.type ?? 'content') + ']')).join('\n');
      return { text: text || (r?.structuredContent !== undefined ? JSON.stringify(r.structuredContent) : ''), isError: r?.isError === true };
    },
    close() { failAll('closed'); try { child.stdin.end(); } catch { /* gone */ } child.kill(); },
  };
}

/** A response body, at most `max` bytes (the rest is never read). */
async function readCapped(res, max = MAX_MCP_LINE_BYTES) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel().catch(() => {}); throw new Error('the MCP server sent a message over ' + max + ' bytes'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** The JSON-RPC answer to `id` in a body: plain JSON (one message or a batch), or an event stream of them. */
function answerIn(text, id, stream) {
  const messages = [];
  if (stream) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { messages.push(JSON.parse(data)); } catch { /* not a message */ }
    }
  } else {
    let body;
    try { body = JSON.parse(text); } catch { throw new Error('the MCP server answered with something that is not JSON'); }
    messages.push(...(Array.isArray(body) ? body : [body]));
  }
  const m = messages.find((x) => x && x.id === id && (x.result !== undefined || x.error !== undefined));
  if (!m) throw new Error('the MCP server did not answer the request');
  if (m.error) throw new Error('MCP error ' + m.error.code + ': ' + String(m.error.message ?? '').slice(0, 300));
  return m.result;
}

/**
 * One remote MCP server over Streamable HTTP (MCP 2025-06-18): each JSON-RPC message is a POST; the answer is JSON or
 * an event stream. `token()` gives the bearer token for each request (null: none); it is sent only to this server's
 * URL, and no redirect is followed. Same shape as connectStdio.
 */
export function connectHttp({ name, url, token = async () => null, fetch = globalThis.fetch }) {
  let nextId = 1;
  let sessionId = null;
  let protocol = null;
  let dead = null;
  const send = async (message, timeoutMs, signal) => {
    if (dead) throw new Error(dead);
    const bearer = await token();
    const limit = AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), ...(sessionId ? { 'mcp-session-id': sessionId } : {}), ...(protocol ? { 'mcp-protocol-version': protocol } : {}) },
      body: JSON.stringify(message),
    }).catch((error) => { throw new Error(signal?.aborted ? 'the call was cancelled' : 'the MCP server could not be reached (' + String(error?.cause?.code ?? error?.name ?? 'error') + ')'); });
    if (res.status === 401 || res.status === 403) { await res.body?.cancel().catch(() => {}); throw new Error('the MCP server refused the sign-in (' + res.status + '): scarloop mcp login ' + name); }
    const sid = res.headers.get('mcp-session-id');
    if (sid && !sessionId && /^[\x21-\x7e]{1,200}$/.test(sid)) sessionId = sid;
    if (message.id === undefined) { await res.body?.cancel().catch(() => {}); return null; }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error('the MCP server answered ' + res.status); }
    return answerIn(await readCapped(res), message.id, (res.headers.get('content-type') ?? '').includes('text/event-stream'));
  };
  const rpc = (method, params, timeoutMs, signal) => send({ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) }, timeoutMs, signal);
  return {
    async initialize(timeoutMs = MCP_BOOT_TIMEOUT_MS) {
      const r = await rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'scarloop', version: '1' } }, timeoutMs);
      protocol = typeof r?.protocolVersion === 'string' && /^[\d-]{1,20}$/.test(r.protocolVersion) ? r.protocolVersion : PROTOCOL_VERSION;
      await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, timeoutMs).catch(() => null);
      return r;
    },
    async listTools(timeoutMs = MCP_BOOT_TIMEOUT_MS) {
      const r = await rpc('tools/list', {}, timeoutMs);
      return Array.isArray(r?.tools) ? r.tools.filter((t) => t && typeof t.name === 'string') : [];
    },
    async callTool(tool, args, signal, timeoutMs = MCP_CALL_TIMEOUT_MS) {
      const r = await rpc('tools/call', { name: tool, arguments: args }, timeoutMs, signal);
      const text = (Array.isArray(r?.content) ? r.content : []).map((c) => (c?.type === 'text' ? String(c.text ?? '') : '[' + String(c?.type ?? 'content') + ']')).join('\n');
      return { text: text || (r?.structuredContent !== undefined ? JSON.stringify(r.structuredContent) : ''), isError: r?.isError === true };
    },
    close() { dead = 'closed'; },
  };
}

/** The client for one mcp.json entry: a local program (stdio) or a remote server (url). */
function clientFor(server, entry, { connect, connectRemote, tokens, cwd, env }) {
  if (typeof entry?.url === 'string') return connectRemote({ name: server, url: entry.url, token: tokens ? () => tokens(server, entry) : async () => null });
  return connect({ command: entry.command, args: Array.isArray(entry.args) ? entry.args.map(String) : [], cwd, env });
}

/**
 * Starts every server in mcp.json and lists its tools. Returns {specs, clients, problems}: specs for
 * runtime createLocalGateway({mcp}), one problem line per server or tool left out (never fatal to the harness).
 */
export async function startMcpServers(home, { connect = connectStdio, connectRemote = connectHttp, tokens = null, cwd, env } = {}) {
  const problems = [];
  let cfg;
  try { cfg = loadMcpConfig(home); } catch (error) { return { specs: [], clients: [], problems: [error.message] }; }
  const specs = [];
  const clients = [];
  const seen = new Set();
  for (const [server, entry] of Object.entries(cfg.servers)) {
    if (!SERVER_NAME.test(server) || (typeof entry?.command !== 'string' && typeof entry?.url !== 'string')) { problems.push('mcp ' + server + ': not a valid entry'); continue; }
    let client;
    try {
      client = clientFor(server, entry, { connect, connectRemote, tokens, cwd, env });
      clients.push(client);
      await client.initialize();
      const tools = await client.listTools();
      for (const tool of tools.slice(0, MAX_TOOLS_PER_SERVER)) {
        const name = localToolName(server, tool.name);
        if (!name || seen.has(name)) { problems.push('mcp ' + server + ': tool ' + String(tool.name).slice(0, 80) + ' left out (its name cannot be used)'); continue; }
        seen.add(name);
        specs.push({
          name, server, tool: tool.name, description: typeof tool.description === 'string' ? tool.description : '',
          inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
          trusted: classOf(entry, tool),
          call: (t, a, signal) => client.callTool(t, a, signal),
        });
      }
      if (tools.length > MAX_TOOLS_PER_SERVER) problems.push('mcp ' + server + ': only the first ' + MAX_TOOLS_PER_SERVER + ' tools are offered');
    } catch (error) {
      problems.push('mcp ' + server + ': ' + String(error?.message ?? error).slice(0, 200));
      client?.close();
    }
  }
  return { specs, clients, problems };
}

/** `scarloop mcp trust`: the tool as the server lists it now (to bind the class to its exact schema). */
export async function currentTool(home, name, toolName, { connect = connectStdio, connectRemote = connectHttp, tokens = null, cwd, env } = {}) {
  const entry = loadMcpConfig(home).servers[name];
  if (!entry) throw new McpConfigError('no MCP server named ' + name);
  const client = clientFor(name, entry, { connect, connectRemote, tokens, cwd, env });
  try {
    await client.initialize();
    return (await client.listTools()).find((t) => t.name === toolName) ?? null;
  } finally {
    client.close();
  }
}
