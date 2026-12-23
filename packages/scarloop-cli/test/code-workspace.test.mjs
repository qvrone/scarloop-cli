// A fake code-server on a unix socket stands in for the real one, so these run without the 200 MB download.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODE_COOKIE, LOGIN_PARAM, codeTokenGate } from '../src/code-workspace.mjs';

const TOKEN = 'a'.repeat(64);

async function fakeCodeServer() {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'cs-')), 's.sock');
  const seen = [];
  const open = new Set();
  const server = http.createServer((req, res) => { seen.push(req.url); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('workbench ' + req.url); });
  server.on('upgrade', (req, socket) => {
    seen.push('ws ' + req.url);
    open.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d)); // echo
  });
  await new Promise((r) => server.listen(socketPath, r));
  return { socketPath, seen, close: () => new Promise((r) => { for (const s of open) s.destroy(); server.close(() => r()); server.closeAllConnections(); }) };
}

function get(port, path, { cookie, host } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: host ?? `localhost:${port}` };
    if (cookie) headers.cookie = cookie;
    http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject).end();
  });
}

function upgrade(port, { cookie } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`GET /socket HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}\r\n`);
    });
    let got = '';
    s.on('data', (d) => {
      got += d;
      if (got.includes('101') && !got.includes('ping')) s.write('ping');
      if (got.includes('ping')) { s.end(); resolve({ upgraded: true, echoed: true }); }
    });
    s.on('close', () => resolve({ upgraded: got.includes('101'), echoed: got.includes('ping') }));
    s.on('error', () => resolve({ upgraded: false, echoed: false }));
  });
}

test('C2-1: the gate refuses a request with no link and a wrong link, and never reaches code-server', async () => {
  const cs = await fakeCodeServer();
  const gate = await codeTokenGate({ socketPath: cs.socketPath, token: TOKEN });
  try {
    assert.equal((await get(gate.port, '/')).status, 403);
    assert.equal((await get(gate.port, `/?${LOGIN_PARAM}=${'b'.repeat(64)}`)).status, 403);
    assert.equal((await get(gate.port, '/', { cookie: `${CODE_COOKIE}=${'b'.repeat(64)}` })).status, 403);
    assert.deepEqual(cs.seen, [], 'nothing reached code-server');
  } finally { await gate.close(); await cs.close(); }
});

test('C2-2: the right link becomes an HttpOnly SameSite=Strict cookie, and the link leaves the address bar', async () => {
  const cs = await fakeCodeServer();
  const gate = await codeTokenGate({ socketPath: cs.socketPath, token: TOKEN });
  try {
    const r = await get(gate.port, `/?folder=%2Fp&${LOGIN_PARAM}=${TOKEN}`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/?folder=%2Fp', 'the token is removed from the next address');
    const c = String(r.headers['set-cookie']);
    assert.match(c, new RegExp(`^${CODE_COOKIE}=${TOKEN};`));
    assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/);
    const page = await get(gate.port, '/?folder=%2Fp', { cookie: `${CODE_COOKIE}=${TOKEN}` });
    assert.equal(page.status, 200);
    assert.match(page.body, /^workbench /);
  } finally { await gate.close(); await cs.close(); }
});

test("C2-3: VS Code's own empty tkn= on resource requests passes with the cookie (regression: themes and grammars got 403)", async () => {
  const cs = await fakeCodeServer();
  const gate = await codeTokenGate({ socketPath: cs.socketPath, token: TOKEN });
  try {
    const r = await get(gate.port, '/stable-x/vscode-remote-resource?path=%2Ftheme.json&tkn=', { cookie: `${CODE_COOKIE}=${TOKEN}` });
    assert.equal(r.status, 200);
    assert.ok(cs.seen.includes('/stable-x/vscode-remote-resource?path=%2Ftheme.json&tkn='), 'passed through unchanged');
  } finally { await gate.close(); await cs.close(); }
});

test('C2-4: a request naming another host is refused (DNS rebinding), even with the cookie', async () => {
  const cs = await fakeCodeServer();
  const gate = await codeTokenGate({ socketPath: cs.socketPath, token: TOKEN });
  try {
    const r = await get(gate.port, '/', { cookie: `${CODE_COOKIE}=${TOKEN}`, host: `evil.example:${gate.port}` });
    assert.equal(r.status, 421);
    assert.deepEqual(cs.seen, []);
  } finally { await gate.close(); await cs.close(); }
});

test('C2-5: websockets pass through with the cookie and are cut without it', async () => {
  const cs = await fakeCodeServer();
  const gate = await codeTokenGate({ socketPath: cs.socketPath, token: TOKEN });
  try {
    assert.deepEqual(await upgrade(gate.port), { upgraded: false, echoed: false });
    assert.deepEqual(await upgrade(gate.port, { cookie: `${CODE_COOKIE}=${TOKEN}` }), { upgraded: true, echoed: true });
    assert.deepEqual(cs.seen, ['ws /socket']);
  } finally { await gate.close(); await cs.close(); }
});

test('C2-6: the gate refuses to listen anywhere but this computer', async () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.5']) {
    await assert.rejects(codeTokenGate({ socketPath: '/nonexistent', token: TOKEN, host }), /only on this computer/);
  }
  const cs = await fakeCodeServer();
  const gate = await codeTokenGate({ socketPath: cs.socketPath, token: TOKEN, host: '127.0.0.1' });
  await gate.close(); await cs.close();
});
