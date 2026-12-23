/**
 * Pure egress allowlist policy for dependency-fetch proxies (P5d).
 *
 * This module decides whether a CONNECT target (exact hostname + port) is
 * permitted and whether DNS answers are exclusively global unicast. It does
 * **not** perform TLS, HTTP, or socket I/O and is **not** by itself a secure
 * egress proxy.
 *
 * **Pinning contract (CONNECT proxy integrators):** Each call to
 * `evaluateConnectTarget` performs exactly one DNS resolution via the injected
 * resolver. On allow, the returned `vettedAddresses` list is frozen and is the
 * only set of destination addresses the proxy may dial for that authorization.
 * The proxy must pick one entry from that list (per its own strategy) and must
 * **not** resolve the hostname again until it starts a new authorization
 * (a new policy evaluation). Re-resolving after allow would void DNS rebinding
 * protection.
 */
import { isIP } from 'node:net';
import {
  isGlobalUnicastIp,
  normalizeIpForPolicy,
} from './global-unicast-ip.js';

export { isForbiddenIp, isGlobalUnicastIp, normalizeIpForPolicy } from './global-unicast-ip.js';

/** Server-configured allowlist entry; normalized at policy construction. */
export type EgressAllowlistEntry = Readonly<{
  host: string;
  port: number;
}>;

export type NormalizedAllowlistEntry = Readonly<{
  host: string;
  port: number;
}>;

export type DnsResolveResult = Readonly<{
  addresses: readonly string[];
}>;

/** Injectable resolver; unit tests use fakes — no live network required. */
export type DnsResolver = (hostname: string) => Promise<DnsResolveResult>;

export type EgressDenyCode =
  | 'invalid_target'
  | 'ip_literal_host'
  | 'forbidden_hostname'
  | 'ambiguous_hostname'
  | 'not_allowlisted'
  | 'dns_failure'
  | 'empty_dns_answer'
  | 'malformed_dns_answer'
  | 'forbidden_ip_in_dns'
  | 'mixed_dns_answer';

export type EgressDecision =
  | {
      allowed: true;
      host: string;
      port: number;
      /** Frozen dial targets for this authorization — proxy must not re-resolve the name. */
      vettedAddresses: readonly string[];
    }
  | {
      allowed: false;
      code: EgressDenyCode;
      reason: string;
    };

export type EgressPolicy = Readonly<{
  /** Immutable snapshot of the normalized allowlist (model cannot widen it). */
  allowlist: readonly NormalizedAllowlistEntry[];
  evaluateConnectTarget: (host: string, port: number) => Promise<EgressDecision>;
}>;

export type CreateEgressPolicyOptions = Readonly<{
  /** Exact host:port pairs from server configuration only. */
  allowlist: readonly EgressAllowlistEntry[];
  resolveDns: DnsResolver;
}>;

const LOCALHOST_NAMES = new Set(['localhost', 'localhost.localdomain']);

export function createEgressPolicy(options: CreateEgressPolicyOptions): EgressPolicy {
  const normalizedAllowlist = Object.freeze(
    options.allowlist.map((entry) => normalizeAllowlistEntry(entry)),
  );
  const allowlistKeys = new Set(
    normalizedAllowlist.map((entry) => allowlistKey(entry.host, entry.port)),
  );

  const evaluateConnectTarget = async (host: string, port: number): Promise<EgressDecision> => {
    const target = parseConnectTarget(host, port);
    if (target.ok !== true) {
      return { allowed: false, code: target.code, reason: target.reason };
    }

    const key = allowlistKey(target.host, target.port);
    if (!allowlistKeys.has(key)) {
      return {
        allowed: false,
        code: 'not_allowlisted',
        reason: `host:port ${key} is not on the server allowlist`,
      };
    }

    let resolved: DnsResolveResult;
    try {
      resolved = await options.resolveDns(target.host);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        allowed: false,
        code: 'dns_failure',
        reason: `DNS resolution failed for ${target.host}: ${message}`,
      };
    }

    const addresses = [...(resolved.addresses ?? [])];
    if (addresses.length === 0) {
      return {
        allowed: false,
        code: 'empty_dns_answer',
        reason: `DNS returned no addresses for ${target.host}`,
      };
    }

    const classified = classifyResolvedAddresses(addresses);
    if (classified.malformed.length > 0) {
      return {
        allowed: false,
        code: 'malformed_dns_answer',
        reason: `DNS for ${target.host} contained malformed address(es): ${classified.malformed.join(', ')}`,
      };
    }
    if (classified.forbidden.length > 0) {
      if (classified.vetted.length > 0) {
        return {
          allowed: false,
          code: 'mixed_dns_answer',
          reason: `DNS for ${target.host} returned both global unicast and non-global addresses`,
        };
      }
      return {
        allowed: false,
        code: 'forbidden_ip_in_dns',
        reason: `DNS for ${target.host} resolved to non-global address(es): ${classified.forbidden.join(', ')}`,
      };
    }

    const vettedAddresses = Object.freeze([...classified.vetted]) as readonly string[];
    return {
      allowed: true,
      host: target.host,
      port: target.port,
      vettedAddresses,
    };
  };

  return Object.freeze({
    allowlist: normalizedAllowlist,
    evaluateConnectTarget,
  });
}

/** Reject full URLs and other non-host shapes (model must not supply policy). */
export function parseConnectTarget(
  host: string,
  port: number,
):
  | { ok: true; host: string; port: number }
  | { ok: false; code: EgressDenyCode; reason: string } {
  if (typeof host !== 'string' || typeof port !== 'number') {
    return { ok: false, code: 'invalid_target', reason: 'host and port are required' };
  }

  const trimmedHost = host.trim();
  if (trimmedHost.length === 0) {
    return { ok: false, code: 'invalid_target', reason: 'host must not be empty' };
  }

  if (
    trimmedHost.includes('://') ||
    trimmedHost.includes('/') ||
    trimmedHost.includes('?') ||
    trimmedHost.includes('#') ||
    trimmedHost.includes('@') ||
    trimmedHost.includes(' ') ||
    trimmedHost.startsWith('[')
  ) {
    return {
      ok: false,
      code: 'invalid_target',
      reason: 'CONNECT target must be a hostname and port, not a URL or IP literal form',
    };
  }

  const portResult = normalizePort(port);
  if (portResult.ok !== true) {
    return { ok: false, code: 'invalid_target', reason: portResult.reason };
  }

  if (isIP(trimmedHost) !== 0) {
    return {
      ok: false,
      code: 'ip_literal_host',
      reason: 'CONNECT host must be a DNS name, not an IP literal',
    };
  }

  const hostResult = normalizeHostname(trimmedHost);
  if (hostResult.ok !== true) {
    return hostResult;
  }

  return { ok: true, host: hostResult.host, port: portResult.port };
}

function normalizeAllowlistEntry(entry: EgressAllowlistEntry): NormalizedAllowlistEntry {
  const portResult = normalizePort(entry.port);
  if (portResult.ok !== true) {
    throw new Error(`Invalid allowlist port for ${entry.host}: ${portResult.reason}`);
  }
  const hostResult = normalizeHostname(String(entry.host).trim());
  if (hostResult.ok !== true) {
    throw new Error(`Invalid allowlist host ${entry.host}: ${hostResult.reason}`);
  }
  return Object.freeze({ host: hostResult.host, port: portResult.port });
}

function allowlistKey(host: string, port: number): string {
  return `${host}:${port}`;
}

function normalizePort(port: number):
  | { ok: true; port: number }
  | { ok: false; reason: string } {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, reason: 'port must be an integer between 1 and 65535' };
  }
  return { ok: true, port };
}

function normalizeHostname(raw: string):
  | { ok: true; host: string }
  | { ok: false; code: EgressDenyCode; reason: string } {
  let host = raw.toLowerCase();
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (host.length === 0 || host.length > 253) {
    return { ok: false, code: 'invalid_target', reason: 'hostname length out of range' };
  }

  if (isIP(host) !== 0) {
    return {
      ok: false,
      code: 'ip_literal_host',
      reason: 'host must be a DNS name, not an IP literal',
    };
  }

  if (LOCALHOST_NAMES.has(host) || host.endsWith('.localhost')) {
    return { ok: false, code: 'forbidden_hostname', reason: 'localhost names are forbidden' };
  }

  if (host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, code: 'forbidden_hostname', reason: 'link-local style names are forbidden' };
  }

  if (isAmbiguousNumericOrIdnHost(host)) {
    return {
      ok: false,
      code: 'ambiguous_hostname',
      reason: 'hostname uses forbidden numeric or non-ASCII/IDN form',
    };
  }

  const labels = host.split('.');
  if (labels.some((label) => label.length === 0 || label.length > 63)) {
    return { ok: false, code: 'invalid_target', reason: 'hostname labels are invalid' };
  }

  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label) && !/^xn--[a-z0-9-]+$/.test(label)) {
      return { ok: false, code: 'invalid_target', reason: 'hostname contains invalid label characters' };
    }
    if (/^0\d/.test(label)) {
      return {
        ok: false,
        code: 'ambiguous_hostname',
        reason: 'hostname label uses ambiguous leading-zero numeric form',
      };
    }
  }

  return { ok: true, host };
}

function isAmbiguousNumericOrIdnHost(host: string): boolean {
  if (/[^\x00-\x7f]/.test(host)) {
    return true;
  }
  if (/^0x[0-9a-f.]+$/i.test(host)) {
    return true;
  }
  if (/^\d+$/.test(host)) {
    return true;
  }
  if (/^[\d.]+$/.test(host) && isIP(host) === 0) {
    return true;
  }
  return false;
}

function classifyResolvedAddresses(addresses: readonly string[]): {
  vetted: string[];
  forbidden: string[];
  malformed: string[];
} {
  const vetted: string[] = [];
  const forbidden: string[] = [];
  const malformed: string[] = [];
  for (const addr of addresses) {
    const normalized = normalizeIpForPolicy(addr);
    if (!normalized) {
      malformed.push(addr.trim() === '' ? '(empty)' : addr);
      continue;
    }
    if (isGlobalUnicastIp(normalized)) {
      vetted.push(normalized);
    } else {
      forbidden.push(normalized);
    }
  }
  return { vetted, forbidden, malformed };
}
