// The tally, the invariance rule's memory. It decides, per page pattern and slot, whether a text may be kept in clear
// or only as its HMAC, so the AI recognises "the same button again" on a site while the site's content (names, tags,
// option values that are also cells, typed text) never lands readable in the store.
//
// It remembers HASHES ONLY: slot keys (`role|container|<64-hex text HMAC>`), 64-bit `cell` HMACs, sha256 digests of
// instance ids, counts and times. A visit carrying any other property (a `text`, a `value`, a `label`) is refused
// whole with TALLY_BAD_INPUT naming the property, never echoing its value, and the state is left unchanged. The page
// pattern (`/tickets/:id`) is kept as given: it is the page's structure (D3.4 already turned varying segments into
// `:id`/`:slug`), and it is the name the caller asks `isClear` by.
//
// The rules, each pinned by test/site-memory-s1b-tally.test.mjs:
// 1 (D3.1) a slot is clear only when present on EVERY distinct instance of its pattern, over >= instancesNeeded (5)
//   distinct instances. A slot first seen after the pattern's first instance was missed there: never clear. The first
//   new instance without a slot marks it missed for ever (a clear one is retired in that call). A repeat visit of an
//   instance already counted adds nothing and misses nothing.
// 2 (D3.2, C7) a slot whose `cell` HMAC is in the site-wide cell set is hashed for ever; a cell arriving later (on any
//   page) retires a clear slot with that hash in the same call. Cells are processed before slots, so a cell that first
//   appears on the 5th instance blocks the promotion of that very call.
// 3 (D3.3) a slot reported inside a repeated container (rowCount, inRows) must be in all of >= 3 rows on every
//   instance; one short instance blocks it for ever (and retires it when clear).
// 4 (D3.4) `content: true` is never clear.
// 5 (D3.8) cells are capped at cellCap (least recently seen out) and age out ageMs after last seen, counted in whole
//   days: a cell keeps only the DAY it was last seen, so the file cannot group the cells
//   of one page view by their millisecond; a cell of day D is kept while nowDay - D <= ageMs / 1 day. Unpromoted slots
//   (counting or blocked) age out by their millisecond and are capped at maxSlots, least recently seen out first. A clear slot
//   never ages and is never evicted. A slot that comes back after it aged out or was evicted is a NEW slot: its pattern
//   already had instances without it, so it is missed for ever (its history is lost on the safe side).
//   AGEING RESIDUE (accepted, DESIGN): blocks are flags on the slot, not lookups, so a slot once blocked by a cell stays
//   hashed after the cell ages out; but a cell hash that aged out (or was pushed out by the cap) no longer blocks a NEW
//   slot with that hash. A text that was a cell more than 30 days ago and never since can therefore go clear on a slot
//   first seen afterwards. The 30-day limit and the cap are the design's trade between memory size and this residue.
//
// Persistence: toJSON() is plain JSON with `v` (version) and `h` = sha256 hex of the canonical JSON of everything else
// (a self-hash: it catches a changed or torn file, it is not a signature). Cells are [[hash16, dayNumber], ...]; the
// older [[ms, [hash, ...]], ...] form, or a millisecond where the day belongs, is refused (a day number is below 10^6).
// fromJSON refuses a missing or wrong `h` and any malformed field with TALLY_TAMPERED.
//
// Results: observe also returns `why` (slot -> 'missed' | 'cell' | 'content' | 'rows' for every slot of the visit that
// is hashed for ever, and every slot retired in the call) and each retiredElsewhere entry carries `reason`, so the
// page reader can tell the store which clear facts to purge and why. peek(pattern, slot, instanceId) says what a visit
// would find for one slot without changing anything: the page reader uses it to see that a path segment varies before
// it picks the tally patterns of the other segments. saveTally writes temp + fsync + rename + folder fsync, file 0600
// in a 0700 folder whatever the umask; loadTally fstats before reading and refuses a file over 4 MiB with
// TALLY_TOO_LARGE.
//
// Path values: the page reader observes each content segment of a path as a slot `seg|<position>|H(lower-cased
// segment)` under the path's SKELETON pattern. Such a slot is a variance marker, never a text: it is never promoted
// (else hasClearText would call a handle a site text), and it never matches a cell (the reader gives it its own cell
// hash). A second value at a position is rule 1's miss (the old value's slot is blocked 'm', the new one is added
// 'm'). link(skeleton, segSlot, pagePattern) remembers which page patterns were read while that value was still taken
// as structure; when the slot is blocked, every clear slot of those patterns is retired with reason 'pattern' (status
// 'p'), because the evidence that made them clear (the same on every instance of ONE value) is what the second value
// proved wrong. A seg slot still counting and holding links never ages or is evicted, so a value last seen long ago
// cannot lose the patterns it must retire (there is at most one such slot per skeleton position).
//
// Pending purges: every retirement of a clear slot and every path value found to vary is added to a persisted
// `pending` list ({kind: 'text'|'page'|'headers'|'literal', hash}, hashes only). The store's purge is a separate step
// that can fail; the list is cleared (clearPending) only after a purge succeeded, so a failure or a crash between
// append and purge is retried by the next commit instead of leaving the text readable for ever. ORDER: a crash is
// retried only if the pending list of a read is on disk BEFORE its facts are appended. Save the tally after read() and
// before commit(), and again after it; or pass commit(store, site, result, {persist}) a hook that saves the tally:
// commit calls it before the append and again after clearPending. A tally saved only after commit loses the pending
// list of a read that crashed between append and purge, and nothing retries it. hasClearText(hash) says whether any
// clear slot ends in that text HMAC: the reader keeps a path literal in clear only when it is a route word or a text
// the site already shows in clear. Only slots the reader writes in clear on their own count (components and
// window-title parts, M3a): option, columnheader, header-set, page and path-value slots do not.
//
// Speed: observe is called once per page read with up to ~2,000 slots; everything is Map/Set lookups, linear in the
// visit plus (on a new instance) the pattern's own slots. No O(n^2).
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DIR_MODE, FILE_MODE, ensurePrivateDir, fsyncDir, readFull, writeFull } from './device-key.mjs';
import { fail } from './errors.mjs';

export const TALLY_VERSION = 1;
export const MAX_TALLY_BYTES = 4 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
export const TALLY_DEFAULTS = Object.freeze({
  instancesNeeded: 5, // D3.1 (DESIGN)
  cellCap: 50_000, // D3.8 (DESIGN)
  ageMs: 30 * DAY_MS, // D3.8 (DESIGN)
  maxSlots: 20_000, // DESIGN: keeps a full tally under 4 MiB
});
const MAX_PATTERN_CHARS = 512;
const MAX_INSTANCE_ID_CHARS = 256;
const MAX_SLOT_CHARS = 512;
const MAX_SLOTS_PER_VISIT = 50_000;
const MAX_CELLS_PER_VISIT = 100_000;
/** Distinct instance digests remembered per pattern (oldest out); an instance older than this would count again. */
const INSTANCES_KEPT = 512;

const HEX16 = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SLOT_TAIL = /\|[0-9a-f]{64}$/; // a slot key ends in the text HMAC: the text itself is never part of it
const CONTROL = /[\u0000-\u001f\u007f]/;
const VISIT_KEYS = new Set(['pattern', 'instanceId', 'slots', 'cells', 'at']);
const SLOT_KEYS = new Set(['slot', 'cellHash', 'content', 'rowCount', 'inRows']);

// Slot status: counting, clear, or the reason it is hashed for ever.
const OPEN = 'o';
const CLEAR = 'c';
const BLOCK_REASONS = Object.freeze({
  m: 'missing on an instance of this page pattern, so it is not the same on every record (D3.1): hashed for ever',
  x: 'equal to a table cell seen on this site, so it is data (D3.2): hashed for ever',
  t: 'marked as content (D3.4): never clear',
  r: 'inside a repeated container but not in all of at least 3 rows on every instance (D3.3): hashed for ever',
  p: 'on a page pattern whose path value turned out to vary, so it may be that value\'s data : hashed for ever',
});
const STATUSES = new Set([OPEN, CLEAR, ...Object.keys(BLOCK_REASONS)]);
/** One word per block code, for callers that act on the reason (the reader's purge), not only show it. */
const BLOCK_WORDS = Object.freeze({ m: 'missed', x: 'cell', t: 'content', r: 'rows', p: 'pattern' });
/** Page patterns remembered per path value; the oldest is retired (not forgotten) when one more comes. */
const MAX_LINKS = 64;
const PENDING_KINDS = new Set(['text', 'page', 'headers', 'literal']);
/** A path-value marker slot (see "Path values" above). */
const isSeg = (slot) => slot.startsWith('seg|');
/**
 * An option or a column header is written in clear only when its whole select or header set is (D3.5); a header-set
 * slot, a page slot and a path value marker are never a text on the page. A clear slot of these roles is no evidence
 * that the site shows its text in clear.
 */
const NOT_SHOWN_ALONE = new Set(['option', 'columnheader', 'headers', 'page', 'seg']);
/** Whether a clear slot's text is written in clear by the reader (a component or a window-title part). */
const shownClear = (slot) => !NOT_SHOWN_ALONE.has(slot.slice(0, slot.indexOf('|')));

/**
 * What a store purge must look for when `slot` is retired: its kind and the 64-hex HMAC its key ends in. A seg slot's
 * tail is the HMAC of the lower-cased path value: purged by the token windows of clear texts ('literal').
 */
export function pendingItemOf(slot) {
  if (typeof slot !== 'string') return null;
  const hash = slot.slice(slot.lastIndexOf('|') + 1);
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const kind = slot.startsWith('page|') ? 'page' : slot.startsWith('headers|') ? 'headers' : isSeg(slot) ? 'literal' : 'text';
  return { kind, hash };
}
/** A day number, not a millisecond: days since 1970 stay below this until the year 4700. */
const MAX_DAY = 1_000_000;
const dayOf = (ms) => Math.floor(ms / DAY_MS);

const bad = (detail) => fail('TALLY_BAD_INPUT', detail);
const tampered = (detail) => fail('TALLY_TAMPERED', detail);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTime = (v) => Number.isSafeInteger(v) && v >= 0;
/** A property name safe to put in a message (names our own fields; anything odd is not echoed). */
const nameOf = (k) => (/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(k) ? k : 'a property');
const okText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !CONTROL.test(s);
const okSlot = (s) => okText(s, MAX_SLOT_CHARS) && SLOT_TAIL.test(s);
const instanceDigest = (id) => createHash('sha256').update(`qvrone.site-memory.v1|instance|${id}`).digest('hex').slice(0, 16);

/** Stable canonical JSON (keys sorted at every depth), the model of audit.mjs `canonical`, copied, not imported. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
const selfHash = (body) => createHash('sha256').update(canonical(body)).digest('hex');

function readOptions(o) {
  if (o === undefined || o === null) o = {};
  if (!isObj(o)) bad('the tally options must be an object');
  const out = { ...TALLY_DEFAULTS };
  for (const k of ['instancesNeeded', 'cellCap', 'ageMs', 'maxSlots']) {
    if (o[k] === undefined) continue;
    const min = k === 'ageMs' ? 0 : 1;
    if (!Number.isSafeInteger(o[k]) || o[k] < min) bad(`${k} must be a whole number >= ${min}`);
    out[k] = o[k];
  }
  return out;
}

/** Checks a whole visit before anything changes; returns its normalised form. Messages name fields, never values. */
function readVisit(v) {
  if (!isObj(v)) bad('the visit must be an object {pattern, instanceId, slots, cells, at}');
  for (const k of Object.keys(v)) if (!VISIT_KEYS.has(k)) bad(`${nameOf(k)} is not a visit field; the tally takes hashes only`);
  if (!okText(v.pattern, MAX_PATTERN_CHARS)) bad(`pattern must be a string of 1 to ${MAX_PATTERN_CHARS} characters without control characters`);
  if (typeof v.instanceId !== 'string' || v.instanceId.length === 0 || v.instanceId.length > MAX_INSTANCE_ID_CHARS) {
    bad(`instanceId must be a string of 1 to ${MAX_INSTANCE_ID_CHARS} characters`);
  }
  if (!isTime(v.at)) bad('at must be epoch milliseconds, a whole number >= 0');
  if (!Array.isArray(v.slots)) bad('slots must be an array');
  if (v.slots.length > MAX_SLOTS_PER_VISIT) bad(`slots holds more than ${MAX_SLOTS_PER_VISIT} entries`);
  const cellsIn = v.cells === undefined ? [] : v.cells;
  if (!Array.isArray(cellsIn)) bad('cells must be an array of 16 hex cell hashes');
  if (cellsIn.length > MAX_CELLS_PER_VISIT) bad(`cells holds more than ${MAX_CELLS_PER_VISIT} entries`);

  /** slot -> {cellHash, content, rowsOk} (a slot listed twice is merged: content or a short row on either counts) */
  const slots = new Map();
  for (let i = 0; i < v.slots.length; i++) {
    const s = v.slots[i];
    const at = `slots[${i}]`;
    if (!isObj(s)) bad(`${at} must be an object {slot, cellHash}`);
    for (const k of Object.keys(s)) if (!SLOT_KEYS.has(k)) bad(`${at}.${nameOf(k)} is not allowed: the tally takes hashes only`);
    if (!okSlot(s.slot)) bad(`${at}.slot must be a slot key of 1 to ${MAX_SLOT_CHARS} characters ending in |<64 hex text HMAC>`);
    if (typeof s.cellHash !== 'string' || !HEX16.test(s.cellHash)) bad(`${at}.cellHash must be 16 lower-case hex (a 64-bit cell HMAC)`);
    if (s.content !== undefined && typeof s.content !== 'boolean') bad(`${at}.content must be true or false`);
    let rowsOk = null;
    if (s.rowCount !== undefined || s.inRows !== undefined) {
      if (!Number.isSafeInteger(s.rowCount) || s.rowCount < 0) bad(`${at}.rowCount must be a whole number >= 0`);
      if (!Number.isSafeInteger(s.inRows) || s.inRows < 0 || s.inRows > s.rowCount) bad(`${at}.inRows must be a whole number from 0 to rowCount`);
      rowsOk = s.rowCount >= 3 && s.inRows === s.rowCount;
    }
    const prev = slots.get(s.slot);
    if (prev) {
      prev.content = prev.content || s.content === true;
      if (rowsOk !== null) prev.rowsOk = prev.rowsOk === null ? rowsOk : prev.rowsOk && rowsOk;
    } else {
      slots.set(s.slot, { cellHash: s.cellHash, content: s.content === true, rowsOk });
    }
  }
  const cells = new Set();
  for (let i = 0; i < cellsIn.length; i++) {
    if (typeof cellsIn[i] !== 'string' || !HEX16.test(cellsIn[i])) bad(`cells[${i}] must be 16 lower-case hex (a 64-bit cell HMAC)`);
    cells.add(cellsIn[i]);
  }
  // Sorted, so the order of slots and cells within a visit never changes a decision or an eviction.
  return { pattern: v.pattern, inst: instanceDigest(v.instanceId), at: v.at, slots, slotOrder: [...slots.keys()].sort(), cells: [...cells].sort() };
}

/**
 * @param {{instancesNeeded?: number, cellCap?: number, ageMs?: number, maxSlots?: number}} [opts]
 */
export function createTally(opts = {}) {
  return makeTally(readOptions(opts), null);
}

/** Loads a state made by toJSON (h checked first); options as for createTally. */
createTally.fromJSON = (obj, opts = {}) => makeTally(readOptions(opts), obj);

function makeTally(o, from) {
  /** pattern -> {p, count, at, inst: Set<digest> (insertion order, oldest first), slots: Map<slot, entry>, clear: Set<slot>} */
  const patterns = new Map();
  /** cell hash -> last seen; Map order is least recently seen first */
  const cells = new Map();
  /** every entry not clear (counting or blocked), least recently seen first: the ageing and eviction order */
  const lru = new Map();
  /** cell hash -> Set of entries still counting or clear, so a cell arriving later finds them at once */
  const byCell = new Map();
  /** text HMAC -> number of clear slots ending in it (hasClearText) */
  const clearTexts = new Map();
  /** `kind|hash` -> {kind, hash}: purges not yet confirmed done by the store */
  const pend = new Map();
  /** seg entries holding links (toJSON writes only these) */
  const linked = new Set();
  let total = 0;

  const keyOf = (p, slot) => `${p}\n${slot}`; // neither a pattern nor a slot key holds a control character
  function noteClear(e, d) {
    if (!shownClear(e.slot)) return;
    const t = e.slot.slice(e.slot.lastIndexOf('|') + 1);
    const n = (clearTexts.get(t) ?? 0) + d;
    if (n > 0) clearTexts.set(t, n); else clearTexts.delete(t);
  }
  function addPending(item) {
    if (item) pend.set(`${item.kind}|${item.hash}`, item);
  }
  /** A seg slot still counting with links is kept: it is the only way back to the patterns it must retire. */
  const keep = (e) => e.links !== undefined && e.links !== null && e.status === OPEN;

  function patternOf(p, at) {
    let ps = patterns.get(p);
    if (!ps) { ps = { p, count: 0, at, inst: new Set(), slots: new Map(), clear: new Set() }; patterns.set(p, ps); }
    return ps;
  }
  function indexCell(e) {
    let set = byCell.get(e.cellHash);
    if (!set) { set = new Set(); byCell.set(e.cellHash, set); }
    set.add(e);
  }
  function unindexCell(e) {
    const set = byCell.get(e.cellHash);
    if (!set) return;
    set.delete(e);
    if (set.size === 0) byCell.delete(e.cellHash);
  }
  function addEntry(ps, slot, cellHash, n, status, at) {
    const e = { ps, slot, cellHash, n, status, at, key: keyOf(ps.p, slot) };
    ps.slots.set(slot, e);
    total++;
    if (status === CLEAR) { ps.clear.add(slot); noteClear(e, 1); } else lru.set(e.key, e);
    if (status === OPEN || status === CLEAR) indexCell(e);
    return e;
  }
  function removeEntry(e) {
    if (e.status === CLEAR) noteClear(e, -1);
    e.ps.slots.delete(e.slot);
    e.ps.clear.delete(e.slot);
    lru.delete(e.key);
    linked.delete(e);
    unindexCell(e);
    total--;
  }
  /** Every clear slot of page pattern p is retired ('pattern'); each goes to pending through block. */
  function retirePattern(p, ctx) {
    const ps = patterns.get(p);
    if (!ps) return;
    for (const slot of [...ps.clear]) block(ps.slots.get(slot), 'p', ctx);
  }
  function touch(e, at) {
    if (at > e.at) e.at = at;
    if (e.status !== CLEAR) { lru.delete(e.key); lru.set(e.key, e); }
  }
  /** Hashed for ever. A clear entry is retired: back into the ageing order, and reported. */
  function block(e, code, ctx) {
    if (e.status !== OPEN && e.status !== CLEAR) return;
    const wasClear = e.status === CLEAR;
    if (wasClear) noteClear(e, -1);
    e.status = code;
    unindexCell(e);
    if (isSeg(e.slot) && code === 'm') {
      // The path value at this position varies: purge it wherever it shows in clear, and retire what was earned
      // under the page patterns read while it was taken as structure.
      addPending(pendingItemOf(e.slot));
      const links = e.links;
      e.links = null;
      linked.delete(e);
      if (links) for (const p of links) retirePattern(p, ctx);
    }
    if (wasClear) {
      addPending(pendingItemOf(e.slot));
      e.ps.clear.delete(e.slot);
      lru.set(e.key, e);
      if (ctx) {
        if (e.ps.p === ctx.pattern) {
          ctx.retired.push(e.slot);
          ctx.reasons[e.slot] = BLOCK_REASONS[code];
          ctx.why[e.slot] = BLOCK_WORDS[code];
        } else ctx.retiredElsewhere.push({ pattern: e.ps.p, slot: e.slot, reason: BLOCK_WORDS[code] });
      }
    }
  }
  function promote(e, ctx) {
    e.status = CLEAR;
    e.ps.clear.add(e.slot);
    noteClear(e, 1);
    lru.delete(e.key);
    ctx.promoted.push(e.slot);
  }
  /** Remembers the cell with its day only (m3): the millisecond of the visit is never kept. */
  function seeCell(h, at) {
    const day = dayOf(at);
    const prev = cells.get(h);
    cells.delete(h);
    cells.set(h, prev !== undefined && prev > day ? prev : day);
  }
  function capCells() {
    if (cells.size <= o.cellCap) return;
    for (const h of cells.keys()) {
      if (cells.size <= o.cellCap) break;
      cells.delete(h);
    }
  }
  function capSlots() {
    if (total <= o.maxSlots) return;
    for (const e of lru.values()) {
      if (total <= o.maxSlots) break;
      if (!keep(e)) removeEntry(e);
    }
  }

  function observe(visit) {
    const v = readVisit(visit); // refuses before any change
    const ctx = { pattern: v.pattern, promoted: [], retired: [], retiredElsewhere: [], reasons: {}, why: {} };

    // Cells first (D3.2): a cell on this very visit blocks a promotion in this call.
    for (const h of v.cells) {
      seeCell(h, v.at);
      const hit = byCell.get(h);
      if (hit) for (const e of [...hit]) block(e, 'x', ctx);
    }
    capCells();

    const ps = patternOf(v.pattern, v.at);
    if (v.at > ps.at) ps.at = v.at;
    const isNew = !ps.inst.has(v.inst);
    if (isNew) {
      ps.inst.add(v.inst);
      ps.count++;
      if (ps.inst.size > INSTANCES_KEPT) ps.inst.delete(ps.inst.values().next().value);
      // D3.1: a new instance without a slot means the slot is not on every record.
      for (const e of ps.slots.values()) if (!v.slots.has(e.slot)) block(e, 'm', ctx);
    }
    for (const slot of v.slotOrder) {
      const s = v.slots.get(slot);
      let e = ps.slots.get(slot);
      if (!e) {
        // Seen now but not on the pattern's earlier instances (or its history aged out): missed there, for ever.
        e = addEntry(ps, slot, s.cellHash, 1, ps.count > 1 ? 'm' : OPEN, v.at);
        if (e.status === 'm' && isSeg(slot)) addPending(pendingItemOf(slot)); // a new value where another was seen
      } else {
        if (isNew) e.n++;
        touch(e, v.at);
      }
      if (cells.has(e.cellHash)) block(e, 'x', ctx);
      if (s.content) block(e, 't', ctx);
      if (s.rowsOk === false) block(e, 'r', ctx);
      if (e.status === OPEN && e.n >= o.instancesNeeded && !isSeg(slot)) promote(e, ctx);
      if (e.status !== OPEN && e.status !== CLEAR) {
        ctx.reasons[slot] = BLOCK_REASONS[e.status];
        ctx.why[slot] = BLOCK_WORDS[e.status];
      }
    }
    capSlots();

    ctx.retiredElsewhere.sort((a, b) => (a.pattern === b.pattern ? cmp(a.slot, b.slot) : cmp(a.pattern, b.pattern)));
    return {
      clear: [...ps.clear].sort(),
      promoted: ctx.promoted.sort(),
      retired: ctx.retired.sort(),
      reasons: ctx.reasons,
      why: ctx.why,
      retiredElsewhere: ctx.retiredElsewhere,
    };
  }

  /**
   * What a visit of `pattern` as `instanceId` would find for `slot`, changing nothing: 'clear', 'open', a block word
   * ('missed', 'cell', 'content', 'rows'), or 'new' for a slot not yet known that would start counting. A slot not yet
   * known on a pattern that already had another instance is 'missed' (rule 1: it was not on that instance).
   */
  function peek(pattern, slot, instanceId) {
    const ps = patterns.get(pattern);
    if (!ps) return 'new';
    const e = ps.slots.get(slot);
    if (e) return e.status === CLEAR ? 'clear' : e.status === OPEN ? 'open' : BLOCK_WORDS[e.status];
    const isNew = typeof instanceId !== 'string' || !ps.inst.has(instanceDigest(instanceId));
    return ps.count + (isNew ? 1 : 0) > 1 ? 'missed' : 'new';
  }

  function age(now) {
    if (!isTime(now)) bad('now must be epoch milliseconds, a whole number >= 0');
    const cutoff = now - o.ageMs; // exactly ageMs old is kept
    // Cells carry a day (m3): kept while today minus their day is at most ageMs in days.
    const nowDay = dayOf(now);
    const maxDays = o.ageMs / DAY_MS;
    let cellsRemoved = 0;
    let slotsRemoved = 0;
    for (const [h, day] of cells) if (nowDay - day > maxDays) { cells.delete(h); cellsRemoved++; }
    // lru holds only entries that are not clear: a clear slot never ages out.
    for (const e of lru.values()) if (e.at < cutoff && !keep(e)) { removeEntry(e); slotsRemoved++; }
    // A pattern with nothing left and not seen for ageMs starts again from nothing.
    for (const [p, ps] of patterns) if (ps.slots.size === 0 && ps.at < cutoff) patterns.delete(p);
    return { cellsRemoved, slotsRemoved };
  }

  function toJSON() {
    const pIndex = new Map();
    const pats = [];
    for (const ps of patterns.values()) {
      pIndex.set(ps.p, pats.length);
      pats.push({ p: ps.p, n: ps.count, at: ps.at, inst: [...ps.inst] });
    }
    const row = (e) => [pIndex.get(e.ps.p), e.slot, e.cellHash, e.n, e.status, e.at];
    // Entries not clear in ageing order (so eviction resumes exactly), then the clear ones.
    const slots = [...lru.values()].map(row);
    for (const ps of patterns.values()) for (const s of ps.clear) slots.push(row(ps.slots.get(s)));
    // Cells in least-recently-seen order (so the cap resumes exactly), each with its day only: [[hash, day], ...].
    const cellDays = [];
    for (const [h, day] of cells) cellDays.push([h, day]);
    const body = { v: TALLY_VERSION, patterns: pats, slots, cells: cellDays };
    // Written only when non-empty, so a tally without path links or pending purges keeps the round-1 form. Both are
    // inside the self-hash when present.
    if (linked.size > 0) body.links = [...linked].map((e) => [pIndex.get(e.ps.p), e.slot, [...e.links]]);
    if (pend.size > 0) body.pending = pendingList().map((x) => ({ kind: x.kind, hash: x.hash }));
    return { ...body, h: selfHash(body) };
  }

  function pendingList() {
    return [...pend.values()].sort((a, b) => (a.kind === b.kind ? cmp(a.hash, b.hash) : cmp(a.kind, b.kind))).map((x) => ({ ...x }));
  }

  /**
   * Remembers that page pattern `pagePattern` was read while the path value of seg slot `slot` (under skeleton
   * `pattern`) was taken as structure. Only a slot still counting takes links (a blocked one is already:slug).
   */
  function link(pattern, slot, pagePattern) {
    if (!okText(pagePattern, MAX_PATTERN_CHARS)) bad(`pagePattern must be a string of 1 to ${MAX_PATTERN_CHARS} characters without control characters`);
    const e = patterns.get(pattern)?.slots.get(slot);
    if (!e || e.status !== OPEN || !isSeg(slot)) return false;
    if (!e.links) e.links = new Set();
    if (e.links.has(pagePattern)) return true;
    if (e.links.size >= MAX_LINKS) {
      // Dropping a link must not drop what it would retire: the oldest pattern's clear slots are retired now.
      const oldest = e.links.values().next().value;
      e.links.delete(oldest);
      retirePattern(oldest, null);
    }
    e.links.add(pagePattern);
    linked.add(e);
    return true;
  }

  function load(obj) {
    if (!isObj(obj)) tampered('the tally state is not an object');
    const { h, ...body } = obj;
    if (typeof h !== 'string' || !HEX64.test(h)) tampered('the tally state carries no self-hash h');
    if (selfHash(body) !== h) tampered('the tally state does not match its self-hash h');
    if (body.v !== TALLY_VERSION) tampered(`the tally state has version ${Number.isSafeInteger(body.v) ? body.v : '?'}; this code reads ${TALLY_VERSION}`);
    const malformed = (what) => tampered(`malformed tally state: ${what}`);
    if (!Array.isArray(body.patterns) || !Array.isArray(body.slots) || !Array.isArray(body.cells)) malformed('patterns, slots and cells must be arrays');
    const byIndex = [];
    for (const p of body.patterns) {
      if (!isObj(p) || !okText(p.p, MAX_PATTERN_CHARS) || patterns.has(p.p)) malformed('a pattern');
      if (!Number.isSafeInteger(p.n) || p.n < 0 || !isTime(p.at) || !Array.isArray(p.inst)) malformed('a pattern');
      const ps = patternOf(p.p, p.at);
      ps.count = p.n;
      for (const d of p.inst) {
        if (typeof d !== 'string' || !HEX16.test(d) || ps.inst.has(d)) malformed('an instance digest');
        ps.inst.add(d);
      }
      byIndex.push(ps);
    }
    for (const r of body.slots) {
      if (!Array.isArray(r) || r.length !== 6) malformed('a slot row');
      const [pi, slot, cellHash, n, status, at] = r;
      const ps = Number.isSafeInteger(pi) ? byIndex[pi] : undefined;
      if (!ps || !okSlot(slot) || ps.slots.has(slot)) malformed('a slot row');
      if (typeof cellHash !== 'string' || !HEX16.test(cellHash)) malformed('a slot cell hash');
      if (!Number.isSafeInteger(n) || n < 0 || !STATUSES.has(status) || !isTime(at)) malformed('a slot row');
      addEntry(ps, slot, cellHash, n, status, at);
    }
    for (const pair of body.cells) {
      // [hash16, day]; the old [ms, [hash, ...]] runs and a millisecond in the day's place are refused, not converted.
      if (!Array.isArray(pair) || pair.length !== 2) malformed('a cell entry');
      const [c, day] = pair;
      if (typeof c !== 'string' || !HEX16.test(c) || cells.has(c)) malformed('a cell hash');
      if (!Number.isSafeInteger(day) || day < 0 || day >= MAX_DAY) malformed('a cell day');
      cells.set(c, day);
    }
    if (body.links !== undefined) {
      if (!Array.isArray(body.links)) malformed('links must be an array');
      for (const r of body.links) {
        if (!Array.isArray(r) || r.length !== 3 || !Array.isArray(r[2]) || r[2].length === 0 || r[2].length > MAX_LINKS) malformed('a link row');
        const ps = Number.isSafeInteger(r[0]) ? byIndex[r[0]] : undefined;
        const e = ps && typeof r[1] === 'string' ? ps.slots.get(r[1]) : undefined;
        if (!e || e.status !== OPEN || !isSeg(e.slot) || e.links) malformed('a link row');
        const set = new Set();
        for (const p of r[2]) {
          if (!okText(p, MAX_PATTERN_CHARS) || set.has(p)) malformed('a linked pattern');
          set.add(p);
        }
        e.links = set;
        linked.add(e);
      }
    }
    if (body.pending !== undefined) {
      if (!Array.isArray(body.pending)) malformed('pending must be an array');
      for (const r of body.pending) {
        // {kind, hash} with exactly those two keys; anything else (an extra property, a raw text) is refused.
        if (!isObj(r) || Object.keys(r).length !== 2 || !Object.hasOwn(r, 'kind') || !Object.hasOwn(r, 'hash')) malformed('a pending item');
        if (!PENDING_KINDS.has(r.kind) || typeof r.hash !== 'string' || !HEX64.test(r.hash)) malformed('a pending item');
        if (pend.has(`${r.kind}|${r.hash}`)) malformed('a pending item');
        addPending({ kind: r.kind, hash: r.hash });
      }
    }
    capCells();
    capSlots();
  }

  if (from !== null) load(from);

  return {
    /** @returns {{clear: string[], promoted: string[], retired: string[], reasons: Record<string, string>, why: Record<string, string>, retiredElsewhere: {pattern: string, slot: string, reason: string}[]}} */
    observe,
    peek,
    isClear(pattern, slot) {
      const ps = patterns.get(pattern);
      return ps ? ps.clear.has(slot) : false;
    },
    cellCount() { return cells.size; },
    link,
    /** Whether some clear component or window-title slot ends in this 64-hex text HMAC (M3a: no other slot counts). */
    hasClearText(hash) { return typeof hash === 'string' && clearTexts.has(hash); },
    /** Purges not yet confirmed done: [{kind, hash}], sorted, copies. */
    pending: pendingList,
    /** Drops these items (after the store confirmed the purge); returns how many were pending. */
    clearPending(items) {
      let n = 0;
      if (!Array.isArray(items)) return n;
      for (const x of items) if (x && pend.delete(`${x.kind}|${x.hash}`)) n++;
      return n;
    },
    age,
    size() { return total; },
    toJSON,
  };
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Atomic save: temp file 0600 + fsync, rename over the tally, folder fsync; the folder is held at 0700. */
export function saveTally(file, tally) {
  if (typeof file !== 'string' || file === '') bad('file must be a path');
  if (!tally || typeof tally.toJSON !== 'function') bad('tally must be a tally made by createTally');
  const buf = Buffer.from(JSON.stringify(tally.toJSON()), 'utf8');
  if (buf.length > MAX_TALLY_BYTES) fail('TALLY_TOO_LARGE', `${file} would hold ${buf.length} bytes; a tally is at most ${MAX_TALLY_BYTES}`);
  const dir = dirname(file);
  fs.mkdirSync(dirname(dir), { recursive: true, mode: DIR_MODE }); // only made when missing, never re-moded
  ensurePrivateDir(dir);
  const tmp = join(dir, `.${basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  let renamed = false;
  try {
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, FILE_MODE);
    try {
      fs.fchmodSync(fd, FILE_MODE); // the umask cannot widen it
      writeFull(fd, buf);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) { try { fs.rmSync(tmp, { force: true }); } catch { /* the real error matters more */ } }
  }
  fsyncDir(dir);
}

/**
 * Loads a tally file; a missing file gives a new empty tally with `opts`. The size is checked by fstat before a byte
 * is read. Every refusal names the file.
 * @returns {{tally: ReturnType<typeof createTally>, existed: boolean}}
 */
export function loadTally(file, opts = {}) {
  if (typeof file !== 'string' || file === '') bad('file must be a path');
  const options = readOptions(opts);
  const { O_RDONLY, O_NOFOLLOW } = fs.constants;
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW); } catch (e) {
    if (e?.code === 'ENOENT') return { tally: makeTally(options, null), existed: false };
    if (e?.code === 'ELOOP') tampered(`${file} is a link, not the tally file`);
    throw e;
  }
  let text;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) tampered(`${file} is not a plain file`);
    if (st.size > MAX_TALLY_BYTES) fail('TALLY_TOO_LARGE', `${file} holds ${st.size} bytes; a tally is at most ${MAX_TALLY_BYTES}, so it is not read`);
    const buf = Buffer.alloc(st.size);
    if (readFull(fd, buf) !== st.size) tampered(`${file} could not be read whole`);
    text = buf.toString('utf8');
  } finally { fs.closeSync(fd); }
  let obj;
  try { obj = JSON.parse(text); } catch { tampered(`${file} is not JSON`); }
  try {
    return { tally: makeTally(options, obj), existed: true };
  } catch (e) {
    if (e?.code === 'TALLY_TAMPERED') tampered(`${file}: ${e.message.replace(/^TALLY_TAMPERED: /, '')}`);
    throw e;
  }
}
