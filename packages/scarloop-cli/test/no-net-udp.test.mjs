// Proof-fix P7: the zero-network guard (scripts/no-net.mjs) stubbed tcp, tls, dns, http, https, fetch, WebSocket,
// child processes and the provider, but not node:dgram: a UDP datagram sent with its own `lookup` function reached
// the network (on a Mac only the OS-level deny stopped it; anywhere else nothing would). dgram is now a counter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const child = (body) => spawnSync(process.execPath, ['--import', root + 'scripts/no-net.mjs', '--input-type=module', '-e',
  "import dgram from 'node:dgram'; const out = {}; const C = globalThis.__counters;\n" + body + "\nconsole.log(JSON.stringify({ out, C })); process.exit(0);"], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
const last = (r) => { assert.ok(r.stdout, 'the child printed nothing: ' + r.stderr.slice(0, 300)); return JSON.parse(r.stdout.trim().split('\n').pop()); };

test('P7: a UDP send through dgram with its own lookup throws and is counted', () => {
  const r = last(child(`
    try {
      const s = dgram.createSocket({ type: 'udp4', lookup: (h, o, cb) => cb(null, '127.0.0.1', 4) });
      s.send(Buffer.from('x'), 9, 'example.invalid', () => {});
      out.sent = true;
    } catch (e) { out.threw = String(e.message); }`));
  assert.equal(r.out.sent, undefined, 'the datagram was sent');
  assert.match(r.out.threw, /no-net: dgram/);
  assert.ok(r.C.dgram >= 1, 'counted: ' + JSON.stringify(r.C));
});

test('P7: building a socket from the class directly, and binding or connecting one, is counted too', () => {
  const r = last(child(`
    for (const [k, f] of Object.entries({
      newSocket: () => new dgram.Socket('udp4').send(Buffer.from('x'), 9, '127.0.0.1'),
      bind: () => dgram.Socket.prototype.bind.call({}, 0),
      connect: () => dgram.Socket.prototype.connect.call({}, 9, '127.0.0.1'),
    })) { try { f(); out[k] = 'ran'; } catch (e) { out[k] = String(e.message); } }`));
  for (const k of ['newSocket', 'bind', 'connect']) assert.match(r.out[k], /no-net: dgram/, k + ': ' + r.out[k]);
});

test('P7: the guard has sixteen counters, dgram among them, all zero until something trips them', () => {
  const r = last(child('void 0;'));
  assert.equal(Object.keys(r.C).length, 16);
  assert.ok('dgram' in r.C);
  assert.ok(Object.values(r.C).every((n) => n === 0));
});
