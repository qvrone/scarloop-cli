/**
 * 3.1 (local mode) — the egress floor of a local mini screen: a loopback CONNECT proxy inside the runner process, the
 * browser's ONLY proxy.
 *
 * In container mode the network is not the runner's job (an internal Docker network whose only exit is the egress
 * sidecar). On the person's Mac there is no such network, so this proxy is it. What it does, in this order, for every
 * request:
 *
 *   CONNECT only. A plain-HTTP request (absolute-URI GET, an Upgrade) is
 *      refused with 403: nothing is ever relayed in plaintext.
 *   Port 443 only.
 *   The host is a DNS name (no IP literal, no localhost/.local/.internal:
 *      `parseConnectTarget` from the egress policy the sidecar uses) and is on
 *      the screen's list: an exact host, or a listed `*.suffix` (never on a
 *      shared-hosting domain, refused when the list is parsed).
 *   The per-launch `Proxy-Authorization` token (407 without it), so no
 *      other local process can borrow the tunnel.
 *   The name is resolved ONCE; every address must be global unicast (no
 *      loopback, private, link-local, 169.254.169.254, CGNAT, ULA...), and
 *      the tunnel dials that resolved address, never the name again.
 *
 * Every decision is one line on the log (stderr, never stdout): host, port and
 * reason only. No URL path, no header, no token.
 */
import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isGlobalUnicastIp, normalizeIpForPolicy, parseConnectTarget } from '../../libs/agent-runtime/src/isolated-execution/egress-policy.js';

/** Design §10 M3: a `*.suffix` on any of these would admit every tenant of the platform. */
export const SHARED_HOSTING_SUFFIXES = Object.freeze([
  'amazonaws.com', 'cloudfront.net', 'azurewebsites.net', 'herokuapp.com', 'github.io', 'vercel.app', 'netlify.app',
]);
export const LOCAL_PROXY_LIMITS = Object.freeze({ maxHosts: 16, maxTunnels: 64, connectTimeoutMs: 15_000 });
const TLS_PORT = 443;

export class HostListError extends Error {}

export interface HostList {
  readonly exact: ReadonlySet<string>;
  readonly suffixes: readonly string[];
  /** True when `host` is an exact entry, or a subdomain of a listed `*.suffix` (never the bare suffix itself). */
  allows(host: string): boolean;
}

function normalHost(raw: string): string | null {
  const t = parseConnectTarget(raw, TLS_PORT);
  return t.ok === true ? t.host : null;
}

/** `SCARLOOP_ALLOWED_HOSTS`: a JSON array of 1..16 lower-case host names or `*.suffix` entries. Anything else throws. */
export function parseHostList(raw: string | undefined): HostList {
  let list: unknown;
  try {
    list = JSON.parse(raw ?? '');
  } catch {
    throw new HostListError('SCARLOOP_ALLOWED_HOSTS must be a JSON array of host names');
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > LOCAL_PROXY_LIMITS.maxHosts) {
    throw new HostListError(`SCARLOOP_ALLOWED_HOSTS must list 1..${LOCAL_PROXY_LIMITS.maxHosts} hosts`);
  }
  const exact = new Set<string>();
  const suffixes: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string') throw new HostListError('every host must be a string');
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(2);
      const s = normalHost(suffix);
      if (s === null || s !== suffix || s.split('.').length < 2) throw new HostListError(`"${entry.slice(0, 80)}" is not a "*.name.tld" entry`);
      if (SHARED_HOSTING_SUFFIXES.some((d) => s === d || s.endsWith(`.${d}`))) {
        throw new HostListError(`"*.${s}" is on a shared-hosting domain: list the exact host instead`);
      }
      suffixes.push(s);
    } else {
      const h = normalHost(entry);
      if (h === null || h !== entry) throw new HostListError(`"${entry.slice(0, 80)}" is not an exact lower-case host name`);
      exact.add(h);
    }
  }
  const frozenSuffixes = Object.freeze([...suffixes]);
  return Object.freeze({
    exact,
    suffixes: frozenSuffixes,
    allows: (host: string) => {
      const h = normalHost(host);
      return h !== null && (exact.has(h) || frozenSuffixes.some((s) => h.endsWith(`.${s}`)));
    },
  });
}

/** One name to its addresses, resolved once per tunnel. */
export type Resolver = (host: string) => Promise<readonly string[]>;

export const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Tests only (the runner honours it only with `--fixtures`): `{"host": "ip" | ["ip", ...]}`.
 * A name that is not in the map does not resolve; nothing falls through to real DNS.
 */
export function parseTestResolver(raw: string): Resolver {
  let map: unknown;
  try {
    map = JSON.parse(raw);
  } catch {
    throw new HostListError('SCARLOOP_TEST_RESOLVE must be a JSON object');
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new HostListError('SCARLOOP_TEST_RESOLVE must be a JSON object');
  const table = new Map<string, string[]>();
  for (const [host, value] of Object.entries(map as Record<string, unknown>)) {
    const list = Array.isArray(value) ? value : [value];
    if (!list.every((a) => typeof a === 'string')) throw new HostListError('SCARLOOP_TEST_RESOLVE values must be address strings');
    table.set(host, list as string[]);
  }
  return async (host) => {
    const found = table.get(host);
    if (!found) throw new Error('not in the test resolver');
    return found;
  };
}

/** A log value: host-ish characters only, bounded, so a hostile target cannot forge a line. */
export function logValue(value: unknown): string {
  const s = String(value ?? '').replace(/[^A-Za-z0-9._:[\]-]/g, '?').slice(0, 120);
  return s.length ? s : '-';
}

export interface LocalProxyOptions {
  hosts: HostList;
  username: string;
  token: string;
  resolve: Resolver;
  /** One line per decision (the runner writes it to stderr). */
  log: (line: string) => void;
}

export interface LocalProxy {
  readonly port: number;
  close(): Promise<void>;
}

const STATUS: Record<number, string> = {
  403: 'Forbidden', 407: 'Proxy Authentication Required', 502: 'Bad Gateway', 503: 'Service Unavailable',
};

function refuseRaw(socket: Socket, code: number, extra = ''): void {
  try {
    socket.end(`HTTP/1.1 ${code} ${STATUS[code] ?? 'Error'}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

/** `host:port` or `[v6]:port` from a CONNECT request line. */
function splitTarget(target: string): { host: string; port: number } {
  const m = /^(\[[^\]]{1,64}\]|[^:[\]]{1,253}):(\d{1,5})$/.exec(target);
  if (!m) return { host: target.slice(0, 120), port: -1 };
  return { host: m[1]!, port: Number(m[2]) };
}

export async function startLocalProxy(o: LocalProxyOptions): Promise<LocalProxy> {
  const expected = Buffer.from(`Basic ${Buffer.from(`${o.username}:${o.token}`, 'utf8').toString('base64')}`, 'utf8');
  const authorised = (header: unknown): boolean => {
    if (typeof header !== 'string') return false;
    const got = Buffer.from(header.trim(), 'utf8');
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const line = (verdict: 'allow' | 'deny', host: unknown, port: unknown, tail: string) =>
    o.log(`proxy ${verdict} host=${logValue(host)} port=${logValue(port)} ${tail}`);
  const sockets = new Set<Socket>();
  let tunnels = 0;

  const server = createServer();
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
  });

  // Plain HTTP is never relayed: an absolute-URI request or an Upgrade is refused.
  const plainTarget = (req: IncomingMessage) => {
    try {
      const u = new URL(req.url ?? '');
      return { host: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') };
    } catch {
      return { host: '-', port: '-' };
    }
  };
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const t = plainTarget(req);
    line('deny', t.host, t.port, 'reason=plain_http');
    res.writeHead(403, { connection: 'close', 'content-length': '0' });
    res.end();
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const t = plainTarget(req);
    line('deny', t.host, t.port, 'reason=plain_http');
    refuseRaw(socket as Socket, 403);
  });

  server.on('connect', (req: IncomingMessage, duplex: Duplex, head: Buffer) => {
    const client = duplex as Socket;
    client.on('error', () => undefined);
    void (async () => {
      const { host, port } = splitTarget(req.url ?? '');
      const deny = (code: number, h: unknown, reason: string, extra = '') => {
        line('deny', h, port, `reason=${reason}`);
        refuseRaw(client, code, extra);
      };
      // Port 443 only.
      if (port !== TLS_PORT) return deny(403, host, 'port');
      // A DNS name, on the list.
      const target = parseConnectTarget(host, TLS_PORT);
      if (target.ok !== true) return deny(403, host, target.code);
      if (!o.hosts.allows(target.host)) return deny(403, target.host, 'off_list');
      // This launch's token.
      if (!authorised(req.headers['proxy-authorization'])) {
        return deny(407, target.host, 'no_auth', 'Proxy-Authenticate: Basic realm="scarloop"\r\n');
      }
      if (tunnels >= LOCAL_PROXY_LIMITS.maxTunnels) return deny(503, target.host, 'busy');
      // Resolve once; every address global unicast; dial that address.
      let answer: readonly string[];
      try {
        answer = await o.resolve(target.host);
      } catch {
        return deny(502, target.host, 'dns_failure');
      }
      const addresses = answer.map((a) => normalizeIpForPolicy(a));
      if (addresses.length === 0 || addresses.some((a) => !a)) return deny(502, target.host, 'dns_failure');
      if (addresses.some((a) => !isGlobalUnicastIp(a!))) return deny(403, target.host, 'non_public');
      const ip = addresses[0]!;
      line('allow', target.host, port, `ip=${logValue(ip)}`);

      tunnels += 1;
      let open = true;
      let connected = false;
      const upstream = connect({ host: ip, port: TLS_PORT });
      sockets.add(upstream);
      const finish = () => {
        if (!open) return;
        open = false;
        tunnels -= 1;
        sockets.delete(upstream);
        upstream.destroy();
        client.destroy();
      };
      upstream.setTimeout(LOCAL_PROXY_LIMITS.connectTimeoutMs, () => {
        if (connected) return;
        line('deny', target.host, port, 'reason=connect_timeout');
        refuseRaw(client, 502);
        open = false; tunnels -= 1; sockets.delete(upstream); upstream.destroy();
      });
      upstream.once('connect', () => {
        connected = true;
        upstream.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('error', () => {
        if (!connected && open) {
          line('deny', target.host, port, 'reason=connect_failed');
          refuseRaw(client, 502);
          open = false; tunnels -= 1; sockets.delete(upstream); upstream.destroy();
          return;
        }
        finish();
      });
      upstream.on('close', finish);
      client.on('close', finish);
    })().catch(() => client.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => { server.off('error', reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  return Object.freeze({
    port,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  });
}
