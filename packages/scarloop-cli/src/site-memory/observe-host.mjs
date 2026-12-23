// The facts the host makes from the runner's `observe` collect reply, so the AI learns which data call a page fires
// and which table it fills, without a value, a key path, a tag or a route slug ever being kept.
//
// What comes in: records of SHAPES only (observe.ts ObserveRecord): method, status, action stamp, media class, a
// set-cookie yes/no, own host yes/no, path segments as ':id' or salted 16-hex tags, parameter names with a value type,
// the JSON key-path shape (clear key names that passed the runner's parameter-name rule, '{*}' for a collapsed map), and
// salted 64-bit leaf tags. The salt is the visit's own (C4): the tags die with it and the device key never reaches the
// runner.
//
//   skeletonOf(record, {salt, routeWordsClear})  the route skeleton (M2): ':id' stays; a salted tag becomes the clear
//                     word w of routeWordsClear whose tag (first 16 hex of HMAC(salt, 'qvrone.observe.v1|' + w)) equals
//                     it, else ':v' (a slug, a tenant, a handle). Words are matched exactly (no case folding), so the
//                     skeleton never holds a word the host did not already hold clear. No segments:
//   callKey(record, skeleton, subkey)  'k' + 12 hex of HMAC(site subkey, 'qvrone.observe.call.v1|' + method | skeleton
//                     | the sorted SET of parameter names). Value types are not part of K, so ?status=open and
//                     ?status= are one call; the subkey makes K mean nothing on another device or site.
//   readClass1(record, {skeleton, history, key, shapeHash, runId})  read_class@1 (READ_CLASS_1, a pinned table reviewed
//                     like a rule) -> {candidate, why}. A candidate is a call the page fires that only reads: every row
//                     must hold, and the visit count is by DISTINCT earlier runs with the same K and shape.
//   callFacts({records, site, subkey, keyId?, salt, routeWordsClear, runId, at, base, history})  -> {facts, candidates}:
//                     call(K, Method, Skeleton) for every own record; call_shape(K, H) and ONE call_seen(K, H, R) per
//                     visit for an uncut JSON shape (H = site-subkey HMAC of the sorted shape entries, never the paths);
//                     candidates = the distinct K that read_class@1 takes, each with one call_read(K, H, R); with `link`
//                     (the deep link U the run followed) a record stamped 'link' also gives page_made(K, U). call_proven
//                     is never made here (S4b page-call.mjs counts it, D9).
//   keyedRecords({records, subkey, salt, routeWordsClear})  the own records with their K, for feedsOf. Host memory only:
//                     the result holds leaf tags and must never be stored, logged or returned to a caller.
//   feedsOf({records, tables, salt})  -> [{K, T}] (m7, per column): a column matches when at least 80% of its non-empty
//                     cells, in canonical form, are among the leaf tags of K's response in this visit, and it holds at
//                     least 4 distinct values; T is fed when at least half of its columns with that variety match and at
//                     least one does. Low-variety columns (Open/Closed, small numbers) never carry a match, because
//                     they would match almost any response.
// Pins beyond the brief are listed in test/site-observe-host.test.mjs's header.
import { createHmac } from 'node:crypto';
import { factKey, makeFact } from './facts.mjs';
import { linkSafe } from './link-class.mjs';

export const OBSERVE_HOST_BUILDER = Object.freeze({ name: 'observe_host', version: '1' });

/**
 * read_class@1, the pinned table. Change only through the design: each row is a property a call must have to be taken
 * as a read of the page's own data. `minVisits` counts distinct EARLIER runs (the site's own repeats, never the
 * current visit) with the same K and call_shape.
 */
export const READ_CLASS_1 = Object.freeze({
  id: 'read_class@1',
  method: 'GET',
  status: 200,
  media: 'json',
  own: true,
  setCookie: false,
  stamps: Object.freeze(['navigate', 'link']),
  cut: false,
  verbs: 'link_class@1 LINK_VERBS, whole tokens, in a clear route word or a parameter name',
  minVisits: 3,
});

const TAG_PREFIX = 'qvrone.observe.v1|';
const CALL_KEY_LABEL = 'qvrone.observe.call.v1|';
const SHAPE_LABEL = 'qvrone.observe.shape.v1|';
const US = '\u001f';
const HEX16 = /^[0-9a-f]{16}$/;
const HEX = /^[0-9a-f]+$/;
/** The runner's salt is 32 random bytes; fewer than 16 is a caller bug, and then no tag is ever translated or matched. */
const MIN_SALT_HEX = 32;
const MAX_LEAF_CHARS = 256;
/** A clear route word must itself be a plain path word, so the skeleton stays a valid page pattern. */
const ROUTE_WORD_RE = /^[A-Za-z][A-Za-z0-9._~-]{0,63}$/;
const FEED_MATCH_TENTHS = 8; // DESIGN: 80% of a column's cells
const FEED_MATCH_TENTHS_DEN = 10;
const FEED_MIN_DISTINCT = 4; // DESIGN
/** A cell that is a plain or thousands-separated number: 1234.5, 1,234.50, -7. */
const NUMBER_CELL = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';
const isLive = (f) => isObj(f) && f.validTo === undefined;
const usableSalt = (salt) => typeof salt === 'string' && salt.length >= MIN_SALT_HEX && salt.length % 2 === 0 && HEX.test(salt);

/** The tagger of one visit (the runner's tagOf, observe-shape.ts), or null when the salt is not usable. */
function taggerOf(salt) {
  if (!usableSalt(salt)) return null;
  const key = Buffer.from(salt, 'hex');
  return (canon) => createHmac('sha256', key).update(TAG_PREFIX + canon).digest('hex').slice(0, 16);
}

/** A record the runner marked as from this site's own registrable domain (and not third party). */
const isOwn = (r) => isObj(r) && r.own === true && r.thirdParty !== true;

/** The parameter names of a record, distinct and sorted; anything that is not a name is skipped. */
function paramNames(record) {
  const list = Array.isArray(record?.params) ? record.params : [];
  return [...new Set(list.filter((p) => isObj(p) && typeof p.name === 'string').map((p) => p.name))].sort();
}

/** The record's shape as its sorted distinct entries, or null when it has none (not JSON, or no entry). */
function shapeEntries(record) {
  if (!Array.isArray(record?.shape) || record.shape.length === 0) return null;
  if (!record.shape.every((e) => typeof e === 'string')) return null;
  return [...new Set(record.shape)].sort();
}

/** The one canonical text of a shape, the input of H and of the audit's shape-list digest. */
export function canonicalShape(record) {
  const s = shapeEntries(record);
  return s === null ? null : s.join('\n');
}

/**
 * The route skeleton of a record (M2). See the file header.
 * @param {{pathShape?: string[]}} record
 * @param {{salt: string, routeWordsClear: Iterable<string>}} opts
 * @returns {string}
 */
export function skeletonOf(record, opts = {}) {
  const segs = Array.isArray(record?.pathShape) ? record.pathShape : [];
  if (segs.length === 0) return '/';
  const tag = taggerOf(opts?.salt);
  const words = new Map();
  if (tag !== null && opts?.routeWordsClear && typeof opts.routeWordsClear[Symbol.iterator] === 'function') {
    for (const w of opts.routeWordsClear) {
      if (typeof w === 'string' && ROUTE_WORD_RE.test(w) && !/\d/.test(w)) words.set(tag(w.slice(0, MAX_LEAF_CHARS)), w);
    }
  }
  const out = segs.map((s) => {
    if (s === ':id') return ':id';
    if (typeof s === 'string' && HEX16.test(s) && words.has(s)) return words.get(s);
    return ':v';
  });
  return '/' + out.join('/');
}

/**
 * 'k' + 12 hex of a site-subkey HMAC over method, skeleton and the SET of parameter names.
 * @returns {string} '' when the subkey is not a 32-byte key
 */
export function callKey(record, skeleton, subkey) {
  if (!Buffer.isBuffer(subkey) || subkey.length !== 32) return '';
  const method = typeof record?.method === 'string' ? record.method.toUpperCase() : '';
  const text = CALL_KEY_LABEL + method + US + String(skeleton) + US + paramNames(record).join(US);
  return 'k' + createHmac('sha256', subkey).update(text).digest('hex').slice(0, 12);
}

/** H: the site-subkey HMAC (64 hex) of the canonical shape, or null when the record has no shape. */
function shapeHashOf(record, subkey) {
  const c = canonicalShape(record);
  if (c === null || !Buffer.isBuffer(subkey) || subkey.length !== 32) return null;
  return createHmac('sha256', subkey).update(SHAPE_LABEL + c).digest('hex');
}

/** Distinct earlier runs (never `runId`) with a live call_seen(K, H, R). */
function earlierVisits(history, key, shapeHash, runId) {
  const runs = new Set();
  for (const f of Array.isArray(history) ? history : []) {
    if (!isLive(f) || f.kind !== 'call_seen' || !Array.isArray(f.args) || f.args.length !== 3) continue;
    if (f.args[0] !== key || f.args[1] !== shapeHash || f.args[2] === runId) continue;
    runs.add(f.args[2]);
  }
  return runs.size;
}

/**
 * read_class@1 for one record of this visit. `why` says the first row that does not hold, in plain words, never a
 * value, a name or a tag.
 * @param {object} record
 * @param {{skeleton: string, history: object[], key: string, shapeHash: string|null, runId: string}} opts
 * @returns {{candidate: boolean, why: string}}
 */
export function readClass1(record, opts = {}) {
  const no = (why) => ({ candidate: false, why });
  const t = READ_CLASS_1;
  if (!isObj(record)) return no('there is no record to judge');
  if (record.method !== t.method) return no('the call is not a GET, so it may change something');
  if (record.status !== t.status) return no('the call was not answered 200');
  if (record.media !== t.media) return no('the response was not JSON that parsed');
  if (!isOwn(record)) return no("the call went to another site than the page's own");
  if (record.setCookie !== t.setCookie) return no('the response set a cookie, so it may change the session');
  if (!t.stamps.includes(record.stamp)) return no('the call came after a press or at an unknown moment, not after a navigation or a followed link');
  if (record.cut !== t.cut) return no('the shape hit a cut, so it is not known whole');
  const shapeHash = opts?.shapeHash;
  if (typeof shapeHash !== 'string' || shapeHash === '') return no('the call has no shape to compare across visits');
  const skeleton = typeof opts?.skeleton === 'string' ? opts.skeleton : '';
  if (!skeleton.startsWith('/')) return no('the call has no route skeleton');
  // The verb table of link_class@1 (whole tokens) over the clear route words and the parameter names.
  const verb = linkSafe({ href: skeleton, paramNames: paramNames(record) });
  if (!verb.safe) return no(`the route or a parameter name reads as a state-changing verb (${verb.why})`);
  const seen = earlierVisits(opts?.history, opts?.key, shapeHash, opts?.runId);
  if (seen < t.minVisits) return no(`the page fired this call with this shape on ${seen} earlier visit(s); ${t.minVisits} are needed`);
  return { candidate: true, why: `${t.id}: a GET read of the page's own JSON, seen on ${seen} earlier visits with the same shape` };
}

/** The own records, each with its skeleton and K. Host memory only (see the file header). */
export function keyedRecords({ records, subkey, salt, routeWordsClear } = {}) {
  const out = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!isOwn(r)) continue;
    const skeleton = skeletonOf(r, { salt, routeWordsClear });
    const key = callKey(r, skeleton, subkey);
    if (key === '') continue;
    out.push({ ...r, skeleton, key });
  }
  return out;
}

/**
 * The call facts of one visit. See the file header. A record whose fact cannot be made (a skeleton too long to be a
 * page pattern, a method outside the list, a run id that is not an id) adds nothing; the others still count.
 * @returns {{facts: object[], candidates: string[]}}
 */
export function callFacts(input = {}) {
  const i = isObj(input) ? input : {};
  const base = isObj(i.base) ? i.base : {};
  const keyId = isStr(i.keyId) ? i.keyId : base.keyId;
  const facts = [];
  const keys = new Set();
  const candidates = [];
  const add = (kind, args) => {
    let f;
    try {
      f = makeFact({
        kind, args, src: base.src, builder: OBSERVE_HOST_BUILDER, runId: i.runId, auditSeq: base.auditSeq,
        validFrom: i.at, evidence: base.evidence, ...(keyId !== undefined ? { keyId } : {}),
      });
    } catch {
      return false;
    }
    const k = factKey(f);
    if (!keys.has(k)) { keys.add(k); facts.push(f); }
    return true;
  };
  for (const r of keyedRecords({ records: i.records, subkey: i.subkey, salt: i.salt, routeWordsClear: i.routeWordsClear })) {
    const method = typeof r.method === 'string' ? r.method.toUpperCase() : '';
    if (!add('call', [r.key, method, r.skeleton])) continue;
    // The page fired K after the run followed deep link U (the runner's stamp 'link', M4); a press never counts.
    if (isStr(i.link) && r.stamp === 'link') add('page_made', [r.key, i.link]);
    // A cut shape is not known whole: it is never kept as a shape and never counts as a visit of one (m8).
    if (r.cut === true) continue;
    const H = shapeHashOf(r, i.subkey);
    if (H === null) continue;
    add('call_shape', [r.key, H]);
    add('call_seen', [r.key, H, i.runId]);
    const v = readClass1(r, { skeleton: r.skeleton, history: i.history, key: r.key, shapeHash: H, runId: i.runId });
    if (v.candidate) {
      // The visit's own verdict, kept so an equivalence run is counted only when read_class@1 held in THAT run.
      add('call_read', [r.key, H, i.runId]);
      if (!candidates.includes(r.key)) candidates.push(r.key);
    }
  }
  return { facts, candidates };
}

/** The canonical forms of a visible cell, as the runner canonicalises leaves (observe-shape.ts canonicalLeaf). */
function cellForms(cell) {
  if (typeof cell !== 'string' && typeof cell !== 'number') return [];
  const s = String(cell).trim();
  if (s === '') return [];
  const forms = [s.slice(0, MAX_LEAF_CHARS)];
  if (NUMBER_CELL.test(s)) {
    const n = Number(s.replace(/,/g, ''));
    if (Number.isFinite(n)) {
      const c = n === 0 ? '0' : String(n);
      if (!c.includes('e') && !forms.includes(c)) forms.push(c);
    }
  }
  return forms;
}

/**
 * Which tables the visit's calls fill, per column (m7). Records must carry `key` (K). Returns {K, T} only: no value,
 * no column name, no tag.
 * @param {{records: object[], tables: {id: string, columns: unknown[][]}[], salt: string}} input
 * @returns {{K: string, T: string}[]}
 */
export function feedsOf(input = {}) {
  const i = isObj(input) ? input : {};
  const tag = taggerOf(i.salt);
  if (tag === null) return [];
  const leavesByKey = new Map();
  for (const r of Array.isArray(i.records) ? i.records : []) {
    if (!isOwn(r) || !isStr(r.key) || !Array.isArray(r.leaves)) continue;
    let set = leavesByKey.get(r.key);
    if (!set) { set = new Set(); leavesByKey.set(r.key, set); }
    for (const l of r.leaves) if (typeof l === 'string') set.add(l);
  }
  if (leavesByKey.size === 0) return [];
  // Each column's cells as their tag lists, once per visit: hashing is the cost, matching is set lookups.
  const tables = [];
  for (const t of Array.isArray(i.tables) ? i.tables : []) {
    if (!isObj(t) || !isStr(t.id) || !Array.isArray(t.columns)) continue;
    const columns = [];
    for (const col of t.columns) {
      if (!Array.isArray(col)) continue;
      const cells = col.map(cellForms).filter((f) => f.length > 0);
      const distinct = new Set(cells.map((f) => f[0])).size;
      if (distinct < FEED_MIN_DISTINCT) continue; // low variety never carries a match
      columns.push(cells.map((f) => f.map(tag)));
    }
    tables.push({ id: t.id, columns });
  }
  const out = [];
  for (const [K, leaves] of leavesByKey) {
    for (const t of tables) {
      if (t.columns.length === 0) continue;
      let matched = 0;
      for (const cells of t.columns) {
        const hits = cells.filter((tags) => tags.some((x) => leaves.has(x))).length;
        // In whole numbers (hits / cells >= 8 / 10), so 4 of 5 is exactly the 80% it reads as.
        if (hits * FEED_MATCH_TENTHS_DEN >= cells.length * FEED_MATCH_TENTHS) matched += 1;
      }
      if (matched >= 1 && matched * 2 >= t.columns.length) out.push({ K, T: t.id });
    }
  }
  return out;
}
