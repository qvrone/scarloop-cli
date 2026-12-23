/**
 * Fail-closed global unicast classification for egress authorization.
 * Only addresses unambiguously usable as public internet unicast pass.
 */
import { isIP } from 'node:net';

/** [network, prefixLength] — any match rejects the address. */
const NON_GLOBAL_IPV4_CIDRS: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['255.255.255.255', 32],
];

/** IPv6 prefixes that are never global unicast (includes transition / doc space). */
const NON_GLOBAL_IPV6_PREFIXES: readonly (readonly [string, number])[] = [
  ['::', 128],
  ['::1', 128],
  ['fe80::', 10],
  ['fc00::', 7],
  ['ff00::', 8],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:db8::', 32],
  ['2001:20::', 28],
  ['2001:30::', 28],
  ['2002::', 16],
];

export function normalizeIpForPolicy(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const withoutZone = trimmed.split('%')[0]!;
  const kind = isIP(withoutZone);
  if (kind === 4) {
    return normalizeIpv4String(withoutZone);
  }
  if (kind === 6) {
    return normalizeIpv6String(withoutZone);
  }
  return null;
}

export function isGlobalUnicastIp(address: string): boolean {
  const normalized = normalizeIpForPolicy(address);
  if (!normalized) {
    return false;
  }
  const kind = isIP(normalized);
  if (kind === 4) {
    return isGlobalUnicastIpv4(normalized);
  }
  if (kind === 6) {
    return isGlobalUnicastIpv6(normalized);
  }
  return false;
}

/** True for malformed, non-global, or special-use space (fail-closed). */
export function isForbiddenIp(address: string): boolean {
  return !isGlobalUnicastIp(address);
}

function isGlobalUnicastIpv4(ip: string): boolean {
  const value = ipv4ToUint32(ip);
  if (value === null) {
    return false;
  }
  for (const [network, prefix] of NON_GLOBAL_IPV4_CIDRS) {
    if (ipv4InCidr(value, network, prefix)) {
      return false;
    }
  }
  return true;
}

function isGlobalUnicastIpv6(address: string): boolean {
  const hextets = parseIpv6Hextets(address);
  if (!hextets) {
    return false;
  }

  for (const [prefix, length] of NON_GLOBAL_IPV6_PREFIXES) {
    if (ipv6InCidr(hextets, prefix, length)) {
      return false;
    }
  }

  if (ipv6InCidr(hextets, '64:ff9b::', 96)) {
    const tail = ipv4FromHextets(hextets[6]!, hextets[7]!);
    return tail !== null && isGlobalUnicastIpv4(tail);
  }

  const embedded = extractEmbeddedIpv4(hextets);
  if (embedded) {
    return isGlobalUnicastIpv4(embedded);
  }

  if ((hextets[0]! & 0xe000) !== 0x2000) {
    return false;
  }

  return true;
}

function normalizeIpv4String(ip: string): string | null {
  const value = ipv4ToUint32(ip);
  if (value === null) {
    return null;
  }
  return uint32ToIpv4(value);
}

function normalizeIpv6String(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (isIP(lower) !== 6) {
    return null;
  }
  return lower;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    if (part.length > 1 && part.startsWith('0')) {
      return null;
    }
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function uint32ToIpv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.');
}

function ipv4InCidr(value: number, network: string, prefixLength: number): boolean {
  const net = ipv4ToUint32(network);
  if (net === null) {
    return true;
  }
  if (prefixLength === 0) {
    return true;
  }
  const mask = prefixLength === 32 ? 0xffff_ffff : (~0 << (32 - prefixLength)) >>> 0;
  return (value & mask) === (net & mask);
}

function parseIpv6Hextets(address: string): number[] | null {
  const expanded = expandIpv6DottedTail(address.toLowerCase());
  const lower = expanded.toLowerCase();
  if (!lower.includes('::')) {
    const parts = lower.split(':');
    if (parts.length !== 8) {
      return null;
    }
    const hextets: number[] = [];
    for (const part of parts) {
      if (part.length === 0 || part.length > 4) {
        return null;
      }
      const value = Number.parseInt(part, 16);
      if (Number.isNaN(value) || value < 0 || value > 0xffff) {
        return null;
      }
      hextets.push(value);
    }
    return hextets;
  }

  const [head, tail] = lower.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  if (headParts.length + tailParts.length > 7) {
    return null;
  }
  const hextets: number[] = [];
  for (const part of headParts) {
    if (part.length === 0 || part.length > 4) {
      return null;
    }
    const value = Number.parseInt(part, 16);
    if (Number.isNaN(value) || value < 0 || value > 0xffff) {
      return null;
    }
    hextets.push(value);
  }
  const missing = 8 - headParts.length - tailParts.length;
  for (let i = 0; i < missing; i += 1) {
    hextets.push(0);
  }
  for (const part of tailParts) {
    if (part.length === 0 || part.length > 4) {
      return null;
    }
    const value = Number.parseInt(part, 16);
    if (Number.isNaN(value) || value < 0 || value > 0xffff) {
      return null;
    }
    hextets.push(value);
  }
  if (hextets.length !== 8) {
    return null;
  }
  return hextets;
}

function ipv6InCidr(hextets: readonly number[], network: string, prefixLength: number): boolean {
  const net = parseIpv6Hextets(network);
  if (!net) {
    return false;
  }
  for (let bit = 0; bit < prefixLength; bit += 1) {
    const idx = Math.floor(bit / 16);
    const bitInWord = 15 - (bit % 16);
    const a = (hextets[idx]! >> bitInWord) & 1;
    const b = (net[idx]! >> bitInWord) & 1;
    if (a !== b) {
      return false;
    }
  }
  return true;
}

function extractEmbeddedIpv4(hextets: readonly number[]): string | null {
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return ipv4FromHextets(hextets[6]!, hextets[7]!);
  }

  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    (hextets[6] !== 0 || hextets[7] !== 0)
  ) {
    return ipv4FromHextets(hextets[6]!, hextets[7]!);
  }

  if (hextets[0] === 0x2002) {
    const a = (hextets[1]! >> 8) & 0xff;
    const b = hextets[1]! & 0xff;
    const c = (hextets[2]! >> 8) & 0xff;
    const d = hextets[2]! & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }

  return null;
}

function ipv4FromHextets(hi: number, lo: number): string | null {
  const a = (hi >> 8) & 0xff;
  const b = hi & 0xff;
  const c = (lo >> 8) & 0xff;
  const d = lo & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

/** Node accepts dotted IPv4 tails; normalize to pure hex hextets for parsing. */
function expandIpv6DottedTail(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) {
    const packed = ipv4StringToHextetPair(mapped[1]!);
    if (packed) {
      return `::ffff:${packed[0]}:${packed[1]}`;
    }
  }

  const nat64 = /^64:ff9b::(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (nat64) {
    const packed = ipv4StringToHextetPair(nat64[1]!);
    if (packed) {
      return `64:ff9b:0:0:0:0:${packed[0]}:${packed[1]}`;
    }
  }

  const compatible = /^::(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (compatible) {
    const packed = ipv4StringToHextetPair(compatible[1]!);
    if (packed) {
      return `::0:0:0:0:0:0:${packed[0]}:${packed[1]}`;
    }
  }

  return address;
}

function ipv4StringToHextetPair(v4: string): [string, string] | null {
  const value = ipv4ToUint32(v4);
  if (value === null) {
    return null;
  }
  const hi = (value >>> 16) & 0xffff;
  const lo = value & 0xffff;
  return [hi.toString(16), lo.toString(16)];
}
