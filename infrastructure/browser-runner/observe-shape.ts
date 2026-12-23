/**
 * Pure shape extraction of a parsed JSON body and salted leaf tags. No I/O, no header, no device key: the only key is
 * the per-visit salt.
 *
 *   canonicalLeaf(value)        -> string | null. Strings: the first 256 characters (UTF-16 code units, no other
 *                                  change; the host normalises its cells to the same form). Numbers: the shortest
 *                                  decimal string, never an exponent (1234.50, 1234.5 and 1.2345e3 all give "1234.5";
 *                                  -0 gives "0"; 1e21 gives "1000000000000000000000"). Anything else: null (never
 *                                  tagged).
 *   tagOf(salt, value)          -> 16 lower-case hex: the first 64 bits of
 *                                  HMAC-SHA256(key = Buffer.from(salt, 'hex'), 'qvrone.observe.v1|' + canonicalLeaf).
 *                                  '' when the value has no canonical form or the salt is not usable hex.
 *   shapeOf(value, { salt })    -> { shape, leaves, cut, counts }
 *     shape   sorted, distinct entries `<path>:<type>`; path = '$' then '/<key>' per object key, '/[]' per array
 *             element, '/{*}' per map value; type one of string number bool null object array.
 *             A key crosses only under the parameter-name rule: at most 64 characters, [A-Za-z_][A-Za-z0-9_.\[\]-]*,
 *             no '@', no run of 4 digits. An object with any other key, or with more than 64 keys, is ONE map node:
 *             its keys never appear and all its values merge under '/{*}'. Arrays merge their first 50 elements only.
 *     leaves  distinct salted tags of string and number leaves, first-seen order (sorted keys, document order).
 *     cut     true when any cut hit: a node below depth 4 (root = 0; not described, not tagged), more than 500 shape
 *             entries, more than 5,000 leaf tags. A salt that is not usable hex also gives cut (no leaves at all),
 *             so a host bug can never produce an unkeyed tag or a shape that counts as a call_shape candidate.
 *     counts  non-negative integers; counts.paths = shape.length, counts.leaves = leaves.length; the rest say which
 *             cut hit and how much was walked (for the visit's audit counts; never a name, key or tag).
 *
 * Why the key rule: a JSON object keyed by people, emails, ids or dates would otherwise give its keys out as "shape".
 * Collapsing the WHOLE object (not just the odd key) to `{*}` means a map with one innocent-looking key among names
 * still says nothing about the names, and two responses of the same map give the same shape whatever their rows.
 *
 * Why the tags are salted per visit (C4): the host matches visible cells against these tags in memory for that visit
 * only; a per-visit salt makes the tags useless after the visit and keeps the device key out of the runner.
 *
 * Speed (w1 budget: p95 < 10 ms for a 2 MiB body including JSON.parse and tagging): one pass, sorted keys per
 * object, no regex per node (the key rule is a char-code loop), path strings built once per distinct child path and
 * shared by every merged element, leaves de-duplicated on the canonical string BEFORE hashing, and the HMAC's keyed
 * inner and outer states computed once per call and cloned per leaf (no key schedule per leaf). Recursion is bounded
 * by the depth cut (at most 5 frames), so a pathologically deep body cannot exhaust the stack.
 */
import { createHash, type Hash } from 'node:crypto';

export interface ShapeResult {
  shape: string[];
  leaves: string[];
  cut: boolean;
  counts: Record<string, number>;
}

const TAG_PREFIX = 'qvrone.observe.v1|';
const MAX_STRING = 256;
const MAX_DEPTH = 4;
const MAX_KEYS = 64;
const MAX_KEY_LEN = 64;
const MAX_ELEMENTS = 50;
const MAX_ENTRIES = 500;
const MAX_LEAVES = 5_000;
/** The salt is 32 random bytes from the host; fewer than 16 bytes is treated as a host bug, not a key. */
const MIN_SALT_HEX = 32;
const SHA256_BLOCK = 64;

// ---------------------------------------------------------------------------------------------------------------
// Canonical leaves

/**
 * A finite number as a plain decimal string. String(n) is already the shortest round-trip form; only its exponent
 * notation (|n| >= 1e21 or < 1e-6) is expanded, because a table cell never shows "1e+21" and the host must agree.
 */
function canonicalNumber(n: number): string | null {
  if (!Number.isFinite(n)) return null;
  if (n === 0) return '0'; // also -0
  const s = String(n);
  const e = s.indexOf('e');
  if (e === -1) return s;
  const neg = s.charCodeAt(0) === 45;
  const mantissa = s.slice(neg ? 1 : 0, e);
  const exp = Number(s.slice(e + 1));
  const dot = mantissa.indexOf('.');
  const digits = dot === -1 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  const point = (dot === -1 ? mantissa.length : dot) + exp; // position of the decimal point within `digits`
  let out: string;
  if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`;
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return neg ? `-${out}` : out;
}

export function canonicalLeaf(value: unknown): string | null {
  if (typeof value === 'string') return value.length > MAX_STRING ? value.slice(0, MAX_STRING) : value;
  if (typeof value === 'number') return canonicalNumber(value);
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Salted tags: HMAC-SHA256 with the keyed states made once and cloned per leaf

interface Tagger { inner: Hash; outer: Hash }

function isHexSalt(salt: unknown): salt is string {
  if (typeof salt !== 'string' || salt.length < MIN_SALT_HEX || salt.length % 2 !== 0) return false;
  for (let i = 0; i < salt.length; i += 1) {
    const c = salt.charCodeAt(i);
    const hex = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
    if (!hex) return false;
  }
  return true;
}

/**
 * HMAC per RFC 2104 with the inner state already holding (key ^ ipad) and the fixed purpose prefix, so each leaf
 * costs two state clones and two short compressions. Equal to createHmac('sha256', key).update(prefix + canon).
 */
function makeTagger(salt: unknown): Tagger | null {
  if (!isHexSalt(salt)) return null;
  let key = Buffer.from(salt, 'hex');
  if (key.length > SHA256_BLOCK) key = createHash('sha256').update(key).digest();
  const ipad = Buffer.alloc(SHA256_BLOCK, 0x36);
  const opad = Buffer.alloc(SHA256_BLOCK, 0x5c);
  for (let i = 0; i < key.length; i += 1) {
    ipad[i] ^= key[i];
    opad[i] ^= key[i];
  }
  const inner = createHash('sha256').update(ipad).update(TAG_PREFIX, 'utf8');
  const outer = createHash('sha256').update(opad);
  key.fill(0);
  ipad.fill(0);
  opad.fill(0);
  return { inner, outer };
}

function tagCanon(t: Tagger, canon: string): string {
  const innerDigest = t.inner.copy().update(canon, 'utf8').digest();
  return t.outer.copy().update(innerDigest).digest().toString('hex', 0, 8);
}

export function tagOf(salt: string, value: unknown): string {
  const canon = canonicalLeaf(value);
  if (canon === null) return '';
  const t = makeTagger(salt);
  return t === null ? '' : tagCanon(t, canon);
}

// ---------------------------------------------------------------------------------------------------------------
// Shape

/** The parameter-name rule (M1), as a char-code loop: no regex per node on a 2 MiB body. */
function keyCrosses(k: string): boolean {
  const n = k.length;
  if (n === 0 || n > MAX_KEY_LEN) return false;
  let run = 0;
  for (let i = 0; i < n; i += 1) {
    const c = k.charCodeAt(i);
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    const digit = c >= 48 && c <= 57;
    if (i === 0 && !letter) return false;
    if (!letter && !digit && c !== 46 && c !== 91 && c !== 93 && c !== 45) return false;
    run = digit ? run + 1 : 0;
    if (run >= 4) return false;
  }
  return true;
}

type NodeType = 'string' | 'number' | 'bool' | 'null' | 'object' | 'array';
const TYPES: readonly NodeType[] = ['string', 'number', 'bool', 'null', 'object', 'array'];

/** A path with its six possible entry strings, built lazily once and shared by every merged element on it. */
class PathRef {
  private readonly entries: (string | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined];
  private elems: PathRef | undefined;
  private map: PathRef | undefined;
  constructor(readonly path: string) {}
  entry(ti: number): string {
    let e = this.entries[ti];
    if (e === undefined) { e = `${this.path}:${TYPES[ti]}`; this.entries[ti] = e; }
    return e;
  }
  elem(): PathRef { return (this.elems ??= new PathRef(`${this.path}/[]`)); }
  mapValue(): PathRef { return (this.map ??= new PathRef(`${this.path}/{*}`)); }
  /** Named children: a fresh PathRef per (parent, key) pair seen; cached so merged siblings share it. */
  private named: Map<string, PathRef> | undefined;
  child(key: string): PathRef {
    const named = (this.named ??= new Map());
    let c = named.get(key);
    if (c === undefined) { c = new PathRef(`${this.path}/${key}`); named.set(key, c); }
    return c;
  }
}

function typeIndex(v: unknown): number {
  switch (typeof v) {
    case 'string': return 0;
    case 'number': return 1;
    case 'boolean': return 2;
    case 'object': return v === null ? 3 : Array.isArray(v) ? 5 : 4;
    default: return -1; // undefined, function, bigint, symbol: never produced by JSON.parse; not described
  }
}

function hasOwnKey(o: object): boolean {
  for (const k in o) if (Object.prototype.hasOwnProperty.call(o, k)) return true;
  return false;
}

export function shapeOf(value: unknown, opts: { salt: string }): ShapeResult {
  // Only the salt is read from opts: extra options (a device key, a site key) are ignored by construction.
  const tagger = makeTagger(opts !== null && typeof opts === 'object' ? opts.salt : undefined);

  const entries = new Set<string>();
  const leafSeen = new Set<string>(); // canonical strings already tagged (or seen after the leaf cap)
  const leaves: string[] = [];
  let cutDepth = 0;
  let cutPaths = 0;
  let cutLeaves = 0;
  let nodes = 0;
  let maps = 0;
  let entriesFull = false;
  let leavesFull = tagger === null; // no usable salt: no leaves at all (and cut, below)

  const addEntry = (e: string): void => {
    if (entries.has(e)) return;
    if (entries.size >= MAX_ENTRIES) { entriesFull = true; cutPaths += 1; return; }
    entries.add(e);
  };

  const addLeaf = (v: unknown): void => {
    if (leavesFull) return;
    const canon = canonicalLeaf(v);
    if (canon === null || leafSeen.has(canon)) return;
    if (leaves.length >= MAX_LEAVES) { leavesFull = true; cutLeaves += 1; return; }
    leafSeen.add(canon);
    leaves.push(tagCanon(tagger as Tagger, canon));
  };

  // Depth-first, keys sorted, document order: the order that makes every cut deterministic (m8).
  const visit = (v: unknown, at: PathRef, depth: number): void => {
    if (entriesFull && leavesFull) return; // nothing more can be recorded; the result is already cut
    const ti = typeIndex(v);
    if (ti < 0) return;
    nodes += 1;
    addEntry(at.entry(ti));
    if (ti <= 1) { addLeaf(v); return; }
    if (ti <= 3) return;
    if (depth >= MAX_DEPTH) {
      if (ti === 5 ? (v as unknown[]).length > 0 : hasOwnKey(v as object)) cutDepth += 1;
      return;
    }
    if (ti === 5) {
      const arr = v as unknown[];
      const n = arr.length < MAX_ELEMENTS ? arr.length : MAX_ELEMENTS;
      const el = at.elem();
      for (let i = 0; i < n; i += 1) visit(arr[i], el, depth + 1);
      return;
    }
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    let collapse = keys.length > MAX_KEYS;
    if (!collapse) for (let i = 0; i < keys.length; i += 1) if (!keyCrosses(keys[i])) { collapse = true; break; }
    if (collapse) {
      maps += 1;
      const mv = at.mapValue();
      for (let i = 0; i < keys.length; i += 1) visit(obj[keys[i]], mv, depth + 1);
      return;
    }
    for (let i = 0; i < keys.length; i += 1) visit(obj[keys[i]], at.child(keys[i]), depth + 1);
  };

  visit(value, new PathRef('$'), 0);

  const shape = Array.from(entries).sort();
  const noSalt = tagger === null ? 1 : 0;
  const cut = cutDepth > 0 || cutPaths > 0 || cutLeaves > 0 || noSalt > 0;
  return {
    shape,
    leaves,
    cut,
    counts: {
      paths: shape.length,
      leaves: leaves.length,
      nodes,
      maps,
      cut_depth: cutDepth,
      cut_paths: cutPaths,
      cut_leaves: cutLeaves,
      no_salt: noSalt,
    },
  };
}
