// bench (b): every network, process and provider entry point of the child is a throwing counter (node --import
// scripts/no-net.mjs). The sync makes NAMED imports see the stubs.
import { createRequire, syncBuiltinESMExports } from 'node:module';

const need = createRequire(import.meta.url);
const counters = (globalThis.__counters = {});
const trip = (name) => {
  counters[name] = 0;
  return () => { counters[name] += 1; throw new Error('no-net: ' + name); };
};
const [net, tls, dns, http, https, cp, dgram] =
  ['net', 'tls', 'dns', 'http', 'https', 'child_process', 'dgram'].map((m) => need('node:' + m));
net.connect = trip('net.connect');
net.Socket.prototype.connect = trip('net.Socket.connect');
tls.connect = trip('tls.connect');
dns.lookup = trip('dns.lookup');
for (const [m, n] of [[http, 'http'], [https, 'https']]) {
  for (const k of ['request', 'get']) m[k] = trip(n + '.' + k);
}
for (const k of ['spawn', 'exec', 'execFile', 'fork']) cp[k] = trip('child_process.' + k);
// UDP (P7): a datagram socket with its own `lookup` never meets the dns stub. One counter.
const udp = trip('dgram');
dgram.createSocket = udp;
for (const k of ['bind', 'connect', 'send']) dgram.Socket.prototype[k] = udp;
dgram.Socket = new Proxy(dgram.Socket, { construct: udp });
globalThis.fetch = trip('fetch');
globalThis.WebSocket = trip('WebSocket');
globalThis.__provider = { chat: trip('provider') };
syncBuiltinESMExports();
