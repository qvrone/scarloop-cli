// `scarloop code [folder]` opens the real VS Code (Code-OSS in the browser, served by code-server) on a project folder,
// on THIS computer only.
//
// Who can reach it:
//   - code-server listens on a socket FILE (mode 0600) with its own login off, never on a network port;
//   - in front of it, a small gate listens on 127.0.0.1 only. A browser gets in once with a one-time secret token
//     (?scarloop_key=; not VS Code's own `tkn`, which it appends empty to every resource request), which the gate swaps for an HttpOnly, SameSite=Strict cookie; every other request needs that cookie;
//   - the gate answers only requests addressed to localhost or 127.0.0.1 on its own port (a page on another site
//     cannot point its own name at this computer and get in: DNS rebinding);
//   - the token is printed once to the person who ran the command and kept in a 0600 file; it is never logged.
// What you type and run in the editor is yours, as in any editor. The agent never gets this terminal: its work still
// goes only through the harness (gate, sandbox, read-back, signed audit, restore points).
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { join, resolve } from 'node:path';

export const CODE_COOKIE = 'scarloop_code';
// The one-time login parameter. Never `tkn`: VS Code sends `tkn=` (empty) on its own resource requests.
export const LOGIN_PARAM = 'scarloop_key';
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The code-server binary: SCARLOOP_CODE_SERVER_BIN, else the newest one unpacked under <home>/code/server. */
export function findCodeServer(scarloopHome, env = process.env) {
  if (env.SCARLOOP_CODE_SERVER_BIN) return existsSync(env.SCARLOOP_CODE_SERVER_BIN) ? env.SCARLOOP_CODE_SERVER_BIN : null;
  const root = join(scarloopHome, 'code', 'server');
  let dirs = [];
  try { dirs = readdirSync(root).filter((d) => existsSync(join(root, d, 'bin', 'code-server'))).sort(); } catch { return null; }
  return dirs.length ? join(root, dirs[dirs.length - 1], 'bin', 'code-server') : null;
}

const same = (a, b) => {
  const x = Buffer.from(String(a ?? '')); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
function cookieOf(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
/** A request addressed to this computer, on the gate's own port. */
function localHost(hostHeader, port) {
  const h = String(hostHeader ?? '');
  const i = h.lastIndexOf(':');
  if (i < 0) return false;
  return LOCAL_NAMES.has(h.slice(0, i)) && h.slice(i + 1) === String(port);
}

/**
 * The gate: 127.0.0.1 only, token then cookie, Host checked, then a plain pass-through (HTTP and websockets) to the
 * code-server socket. Resolves { port, close }.
 */
export function codeTokenGate({ socketPath, token, host = '127.0.0.1', port = 0 }) {
  if (host !== '127.0.0.1' && host !== '::1') return Promise.reject(new Error(`Code listens only on this computer (127.0.0.1 or ::1), not ${host}`));
  if (typeof token !== 'string' || token.length < 32) return Promise.reject(new Error('Code needs a long random token'));
  let bound = 0;
  const allowed = (req) => same(cookieOf(req.headers.cookie, CODE_COOKIE), token);
  const server = http.createServer((req, res) => {
    if (!localHost(req.headers.host, bound)) { res.writeHead(421, { 'content-type': 'text/plain' }); res.end('Code answers only on this computer.\n'); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const offered = url.searchParams.get(LOGIN_PARAM);
    if (offered !== null) {
      if (!same(offered, token)) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('That Code link is not valid. Open Code again from Scarloop.\n'); return; }
      url.searchParams.delete(LOGIN_PARAM);
      res.writeHead(302, { location: url.pathname + (url.search || ''), 'set-cookie': `${CODE_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` });
      res.end();
      return;
    }
    if (!allowed(req)) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('Open Code from Scarloop (scarloop code).\n'); return; }
    const upstream = http.request({ socketPath, path: req.url, method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  const tunnels = new Set();
  server.on('upgrade', (req, socket, head) => {
    if (!localHost(req.headers.host, bound) || !allowed(req)) { socket.destroy(); return; }
    const up = net.connect(socketPath, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    // Either side ending ends both, and close() cuts every open tunnel, so stopping Code never waits on a live editor tab.
    up.on('close', () => { socket.destroy(); tunnels.delete(pair); });
    socket.on('close', () => { up.destroy(); tunnels.delete(pair); });
    const pair = { up, socket };
    tunnels.add(pair);
  });
  return new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      bound = server.address().port;
      resolveP({ port: bound, close: () => new Promise((r) => {
        for (const t of tunnels) { t.up.destroy(); t.socket.destroy(); }
        server.close(() => r());
        server.closeAllConnections();
      }) });
    });
  });
}

/**
 * Pack an unpacked extension folder as a .vsix (a zip: [Content_Types].xml, extension.vsixmanifest, extension/...),
 * without its tests or node_modules. Uses the system `zip`.
 */
export function packVsix(extensionDir, outFile, { exec = execFileSync } = {}) {
  const pkg = JSON.parse(readFileSync(join(extensionDir, 'package.json'), 'utf8'));
  const stage = mkdtempSync(join(tmpdir(), 'qv-vsix-'));
  try {
    cpSync(extensionDir, join(stage, 'extension'), { recursive: true, filter: (src) => !/\/(test|node_modules)(\/|$)/.test(src.slice(extensionDir.length)) });
    writeFileSync(join(stage, '[Content_Types].xml'), '<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".svg" ContentType="image/svg+xml"/><Default Extension=".mjs" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>');
    const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    writeFileSync(join(stage, 'extension.vsixmanifest'), `<?xml version="1.0" encoding="utf-8"?><PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011"><Metadata><Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(pkg.version)}" Publisher="${esc(pkg.publisher)}"/><DisplayName>${esc(pkg.displayName ?? pkg.name)}</DisplayName><Description xml:space="preserve">${esc(pkg.description ?? '')}</Description></Metadata><Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets></PackageManifest>`);
    rmSync(outFile, { force: true });
    exec('zip', ['-q', '-r', '-X', outFile, '[Content_Types].xml', 'extension.vsixmanifest', 'extension'], { cwd: stage });
  } finally { rmSync(stage, { recursive: true, force: true }); }
  return { id: `${pkg.publisher}.${pkg.name}`, version: pkg.version };
}

/** The Scarloop extension (packages/scarloop-vscode) and theme (editor/extensions/scarloop-theme), installed once per version. */
export function installScarloopExtensions({ bin, scarloopHome, repoRoot, exec = execFileSync }) {
  const extensions = join(scarloopHome, 'code', 'extensions');
  const data = join(scarloopHome, 'code', 'data');
  mkdirSync(extensions, { recursive: true, mode: 0o700 });
  const installed = [];
  for (const dir of [join(repoRoot, 'packages', 'scarloop-vscode'), join(repoRoot, 'editor', 'extensions', 'scarloop-theme')]) {
    if (!existsSync(join(dir, 'package.json'))) continue;
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const marker = join(extensions, `.scarloop-${pkg.name}-${pkg.version}`);
    if (existsSync(marker)) { installed.push(`${pkg.publisher}.${pkg.name}@${pkg.version}`); continue; }
    const vsix = join(scarloopHome, 'code', `${pkg.name}-${pkg.version}.vsix`);
    packVsix(dir, vsix, { exec });
    exec(bin, ['--install-extension', vsix, '--force', '--extensions-dir', extensions, '--user-data-dir', data], { stdio: 'ignore' });
    writeFileSync(marker, new Date().toISOString() + '\n', { mode: 0o600 });
    installed.push(`${pkg.publisher}.${pkg.name}@${pkg.version}`);
  }
  return installed;
}

const waitFor = async (check, ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (check()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return check();
};

/**
 * Start code-server on `folder` behind the gate. Returns { url, port, folder, done, stop }; done resolves with code-server's exit code. The url carries the one-time token: it is
 * for the person who ran the command, never written to a log.
 */
export async function startCodeWorkspace({ folder, scarloopHome, bin, repoRoot = null, spawn = nodeSpawn, timeoutMs = 30_000, runDir = null }) {
  const project = resolve(folder);
  if (!existsSync(project) || !statSync(project).isDirectory()) throw new Error(`not a folder: ${project}`);
  // `runDir`: where this editor's socket, token and config live. The harness gives each folder its own (code-editors.mjs).
  const run = runDir ?? join(scarloopHome, 'code', 'run');
  const data = join(scarloopHome, 'code', 'data');
  const extensions = join(scarloopHome, 'code', 'extensions');
  for (const d of [run, data, join(data, 'User'), extensions]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const socketPath = join(run, 'code.sock');
  rmSync(socketPath, { force: true });
  // Its own settings file, so code-server never reads or writes ~/.config/code-server.
  const config = join(run, 'config.yaml');
  writeFileSync(config, 'auth: none\n', { mode: 0o600 });
  const settings = join(data, 'User', 'settings.json');
  // Scarloop's defaults, merged under what the person has set (their own choices win): the black theme, telemetry off,
  // and VS Code's own AI chat off, so the Scarloop Agent panel is the only agent in the editor.
  let mine = {};
  try { mine = JSON.parse(readFileSync(settings, 'utf8')); } catch { mine = {}; }
  const defaults = { 'workbench.colorTheme': 'Scarloop Black', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.startupEditor': 'none',
    'chat.disableAIFeatures': true, 'chat.commandCenter.enabled': false, 'workbench.secondarySideBar.defaultVisibility': 'hidden' };
  writeFileSync(settings, JSON.stringify({ ...defaults, ...mine }, null, 2) + '\n', { mode: 0o600 });
  if (repoRoot) installScarloopExtensions({ bin, scarloopHome, repoRoot });
  const token = randomBytes(32).toString('hex');
  writeFileSync(join(run, 'code-token'), token + '\n', { mode: 0o600 });
  // The person chose this folder with `scarloop code`, so VS Code's "Restricted Mode" trust prompt is not shown.
  const child = spawn(bin, ['--socket', socketPath, '--socket-mode', '600', '--auth', 'none', '--config', config,
    '--disable-telemetry', '--disable-update-check', '--disable-getting-started-override', '--disable-proxy', '--disable-workspace-trust',
    '--user-data-dir', data, '--extensions-dir', extensions, project], { stdio: ['ignore', 'ignore', 'pipe'] });
  let exited = null;
  let onExit = () => {};
  const done = new Promise((r) => { onExit = r; });
  child.on('exit', (code) => { exited = code ?? 1; onExit(exited); });
  const ready = await waitFor(() => exited !== null || existsSync(socketPath), timeoutMs);
  if (!ready || exited !== null) { child.kill(); throw new Error(exited !== null ? `code-server stopped at start (exit ${exited})` : 'code-server did not start in time'); }
  try { chmodSync(socketPath, 0o600); } catch { /* code-server already set it */ }
  const gate = await codeTokenGate({ socketPath, token });
  writeFileSync(join(run, 'code.json'), JSON.stringify({ pid: child.pid, port: gate.port, folder: project }) + '\n', { mode: 0o600 });
  const url = `http://localhost:${gate.port}/?folder=${encodeURIComponent(project)}&${LOGIN_PARAM}=${token}`;
  return {
    url, port: gate.port, folder: project, done,
    stop: async () => { await gate.close(); child.kill(); rmSync(socketPath, { force: true }); rmSync(join(run, 'code.json'), { force: true }); rmSync(join(run, 'code-token'), { force: true }); },
  };
}
