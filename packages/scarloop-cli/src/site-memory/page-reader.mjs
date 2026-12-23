// The page reader turns one snapshot of a page into typed site facts, so the AI knows a site's pages, components,
// forms, fields, tables and their headers from what code saw, and can recognise "the same button again" on later
// visits, while the site's content (names, emails, cells, typed values) is kept only as HMACs under the site's subkey
// and never readable.
//
// One read = one pass over the tree, then one tally visit, then the facts:
//   1 walk     every node once (no recursion into a malformed node): components, locators, forms and fields, selects
//              and their options, tables (header row, data rows, cells), lists and their items, the struct_fp parts,
//              the cell-hash set and the rows (for rule 3 and the instance id).
//   2 tally    one observe per literal path segment (M1, below), then one observe({pattern, instanceId, slots, cells,
//              at}) for the page, with hashes only (D3.1-D3.8); its `clear` set is the only way a text reaches a fact in
//              clear.
//   3 facts    page, struct_fp, component, component_text, locator, form, field, option_hash, options_count, option,
//              this page are listed in `unsafeLinks` for commit to retire). Each part is its own builder: a part that meets a malformed node emits nothing
//              and its reason goes in `failed`; the other parts still read.
//
// What is never kept (D3.4, D3.7): node.value, checked and typed values are never read at all; aria-label and title
// attributes are never read (only the computed accessible name, node.name, goes through the rule); cell texts leave
// read() only as 16-hex cell HMACs in the tally visit; a window-title part is stored in no form until it is clear.
// Raw text lives only in locals of one read() call (the memo maps included); nothing outlives the call but hashes.
//
// Cells for rule 2 (D3.2): table cells, row items (named nodes inside a data row) and list row items (named nodes
// inside a listitem). A select's own options are NOT cells: an option is cross-checked through its slot's cellHash
// against those cells, so a Priority option that equals a Priority column cell stays hashed; options go clear only
// when every option of that select is clear (D3.5). Under such a landmark no list row is opened and a named node is
// neither a cell nor a row item; it is a plain component that goes clear after enough instances like a button, and
// still meets the cell cross-check (C7) if the same text turns up as data elsewhere. A TABLE is data wherever it sits:
// a table inside a landmark (or a landmark inside a table row) keeps every cell and row item a cell.
//
// Ids (pinned by test/site-memory-s1b-reader.test.mjs): H(t) = hashText(subkey, 'text', t);
//   component C = 'c' + 12 hex of H(role|container|H(name)), container = the parent's role;
//   page ref    = origin + pattern when the page slot and every literal segment are clear, else origin + '/:h' + 16
//                 letters a-p of H(pattern).
//
// Path segments: a person's handle, a tenant or a record number in the path is as much data as a name on the page, and
// on real SaaS a sole workspace slug in every URL is the common case, so instance counting alone cannot show a segment
// is structure. Any segment with a digit is `:id` at once. Every other segment is clear only when it is a ROUTE_WORDS
// word (a pinned list) or a text the site already shows in clear (tally.hasClearText of its HMAC, e.g. a nav link
// "archive" for /archive); anything else is content and keeps the page ref hashed however often it is seen. Variance
// is judged on the SKELETON (segment count,:id positions, route words by text, ':v' for every other literal), never on
// the page's roles or node counts, so one button more or less (an own profile's "Edit profile", a tenant with one more
// feature) cannot hide that the value changed. Each ':v' value is a marker slot `seg|<position>|H(lower-cased value)`
// under the skeleton, observed with instance = the page's instance plus the values' hash; a second value at a position
// is a tally miss and that position is `:slug` from then on (the tally is persisted, so a restart forgets nothing).
// Route words keep /tickets and /settings apart as two routes.
//
// Retirements: read() returns `retired`, [{slot, pattern, reason}] with reason 'cell' | 'content' | 'rows' | 'missed'
// | 'pattern', for every clear slot the tally took back in this read. 'pattern': a path value turned out to vary, so
// every clear slot of the page patterns read under that value is retired (a heading "Priya Sharma" was the same on
// every instance of /u/priya/inbox only because there was one person). The tally keeps each retirement, and each
// varying value, in its persisted pending list; commit(store, site, result) appends the facts and then has
// store.purgeMatching remove, under the store lock, every live clear fact made from a pending item: by text HMAC
// (component_text, option, clear column), by header set, by path pattern HMAC (page refs), and for a varying path
// value by the token windows of clear texts ("John Smith Ltd" holds john-smith-ltd). An option is all or nothing
// (D3.5); a clear page ref purges every fact that carries it. The pending items are cleared only after the purge
// succeeded. ORDER: save the tally after read() and before commit() (and again after it), or pass commit a {persist}
// hook that saves it: commit calls persist before the append and after clearPending. Only then is a crash between
// append and purge retried by the next commit; a tally saved only after commit loses that read's pending list. Path
// values (m17) are hashed as their word tokens joined with '-' (pathWordOf), so jane.doe and jane_doe are one value.
import { createHash, createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { factKey, makeFact } from './facts.mjs';
import { LINK_CLASS_BUILDER, linkSafe } from './link-class.mjs';
import { MAX_APPEND_FACTS as PURGE_BATCH, MAX_LOAD_LIMIT } from './store.mjs';
import { siteKeyFromUrl, siteKeyProblem } from './subkey.mjs';
import { createTally, pendingItemOf } from './tally.mjs';
import { contentClass } from './text-class.mjs';

export const READER_BUILDER = Object.freeze({ name: 'page_reader', version: '1' });

/**
 * Lower-case, matched exactly (a "Tickets" segment is content). Anything else in a path is content unless the site
 * shows the same text in clear.
 */
export const ROUTE_WORDS = Object.freeze([
  'activity', 'admin', 'billing', 'companies', 'contacts', 'customers', 'dashboard', 'home', 'inbox', 'invoices', 'items',
  'lines', 'login', 'new', 'orders', 'projects', 'reports', 'search', 'settings', 'tickets', 'u', 'users',
]);
const ROUTE_SET = new Set(ROUTE_WORDS);
/** Longest run of word tokens compared with a varying path value; a path segment longer than this is not usual. */
const MAX_WINDOW_TOKENS = 16;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;
/**
 * A value with no word token at all is kept lower-cased as it is.
 */
function pathWordOf(seg) {
  const low = String(seg).toLowerCase();
  const tokens = low.split(WORD_SPLIT).filter((x) => x !== '');
  return tokens.length > 0 ? tokens.join('-') : low;
}

const COMPONENT_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'heading', 'text']);
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio']);
const SELECT_ROLES = new Set(['combobox', 'listbox']);
const TABLE_ROLES = new Set(['table', 'grid', 'treegrid']);
const CELL_ROLES = new Set(['cell', 'gridcell', 'rowheader']);
/** m8: the roles whose descendants are the site's own navigation (structure), at any depth below them. */
const LANDMARK_ROLES = new Set(['navigation', 'menu', 'menubar', 'tablist']);
const INPUT_TYPES = new Set(['email', 'number', 'tel', 'url', 'password', 'date', 'datetime-local', 'time', 'month', 'week',
  'search', 'color', 'range', 'file']);
/** Locator kinds in rank order (D4). Attribute names the runner may give for each. */
const LOCATORS = Object.freeze([
  [1, 'testid', ['testid', 'data-testid', 'dataTestid']],
  [2, 'id', ['id']],
  [3, 'name', ['name']],
  [4, 'for', ['for', 'htmlFor']],
]);
const ROLE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** A segment with any digit is a record number or id; it is never kept, not even as a counted slot. */
const ID_SEG = /\d/;
const HEX64 = /^[0-9a-f]{64}$/;
const HASHED_PATH = /^\/:h[a-p]{16}$/;
const TITLE_SPLIT = /\s+[|\-·—–:]\s+/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const KID_RE = /^[0-9a-f]{16}$/;
const MAX_NODES = 20_000;
const MAX_DEPTH = 256;
const MAX_ATTR_CHARS = 512;
const KEY_COL_MIN_ROWS = 10; // DESIGN
const US = '\u001f';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const letters = (hex) => {
  let s = '';
  for (let i = 0; i < 16; i += 1) s += String.fromCharCode(97 + parseInt(hex[i], 16));
  return s;
};
/** A text that may go clear: the D3.4 classes, length and words (facts.mjs's one rule), and no control character. */
const clearable = (t) => typeof t === 'string' && t !== '' && !CONTROL.test(t) && contentClass(t) === null
  && !(t.startsWith('/') && (t.includes('?') || t.includes('#')));

/** A node the walker can read: role a short word, name a string (or none), children a list (or none). */
function nodeProblem(n) {
  if (!isObj(n)) return 'a node is not an object';
  if (typeof n.role !== 'string' || !ROLE_RE.test(n.role)) return 'a node has no readable role';
  if (n.name !== undefined && n.name !== null && typeof n.name !== 'string') return 'a node name is not text';
  if (n.children !== undefined && n.children !== null && !Array.isArray(n.children)) return 'a node has children that are not a list';
  return null;
}

const METHOD_KEYS = Object.freeze(['dataMethod', 'data-method', 'dataTurboMethod', 'data-turbo-method']);

/**
 * The method a click on this link sends, for linkSafe: the first one given that is not GET (so a link carrying both
 * attributes is judged by the one that changes something), else a GET one, else undefined. A value that is not text is
 * passed on as it is, so linkSafe finds the link not safe rather than guessing.
 */
export function linkMethodOf(a) {
  if (!a) return undefined;
  let plain;
  for (const k of METHOD_KEYS) {
    const v = a[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return v;
    const m = v.trim().toLowerCase();
    if (m !== '' && m !== 'get') return v;
    plain ??= v;
  }
  return plain;
}

/** Nodes under a malformed node, counted the way the tree counts them (stats.nodes), never read. */
function countOnly(children) {
  let c = 0;
  for (const ch of children) {
    c += 1;
    if (Array.isArray(ch?.children)) c += countOnly(ch.children);
  }
  return c;
}

/**
 * The keys of the live facts made from pending purge items: {kind: 'text'|'page'|'headers'| 'literal', hash}. Slot
 * keys end in the text HMAC, so a fact matches by the HMAC of its clear text, never by comparing raw text with
 * anything kept. A 'literal' is a path value found to vary, as the HMAC of pathWordOf(value) (its lower-cased word
 * tokens joined with '-', m17): a clear text matches when a contiguous run of its lower-cased word tokens, joined
 * with '-' or nothing, has that HMAC ("Priya Sharma" holds priya, "John Smith Ltd" holds john-smith-ltd), so the
 * plain value is never needed or kept. When a match cannot be checked (a header set whose table has a hashed column)
 * the clear facts are purged: the safe side is a fact read again, not a name kept.
 * @param {(t: string) => string} Ht  the reader's H under the site subkey
 */
function purgeKeys(Ht, facts, items) {
  const texts = new Set();
  const headerSets = new Set();
  const pageHashes = new Set();
  const literals = new Set();
  for (const it of items) {
    if (!it || typeof it.hash !== 'string' || !HEX64.test(it.hash)) continue;
    if (it.kind === 'page') pageHashes.add(it.hash);
    else if (it.kind === 'headers') headerSets.add(it.hash);
    else if (it.kind === 'literal') literals.add(it.hash);
    else if (it.kind === 'text') texts.add(it.hash); // component, window title part, option, column header
  }
  const memo = new Map();
  const Hm = (t) => { let h = memo.get(t); if (h === undefined) { h = Ht(t); memo.set(t, h); } return h; };
  /** Whether the text holds a varying path value as a run of word tokens. */
  const holdsLiteral = (text) => {
    if (literals.size === 0 || typeof text !== 'string') return false;
    const tokens = text.toLowerCase().split(WORD_SPLIT).filter((x) => x !== '');
    for (let i = 0; i < tokens.length; i += 1) {
      for (let j = i + 1; j <= Math.min(tokens.length, i + MAX_WINDOW_TOKENS); j += 1) {
        const run = tokens.slice(i, j);
        // A value is hashed as its tokens joined with '-' (m17), so '-' covers '.', '_', '+' and '~' alike; the join
        // with nothing finds a handle written as one word ("J. Smith" holds jsmith).
        if (literals.has(Hm(run.join('-')))) return true;
        if (j - i > 1 && literals.has(Hm(run.join('')))) return true;
      }
    }
    return false;
  };
  const textGone = (t) => texts.has(Hm(t)) || holdsLiteral(t);
  const keys = new Set();
  const options = new Map();
  const columns = new Map();
  const deadRefs = new Set();
  const refRetired = (ref) => {
    let path;
    try { path = new URL(ref).pathname; } catch { return false; }
    if (HASHED_PATH.test(path)) return false;
    if (pageHashes.has(Hm(path))) return true;
    // A segment kept readable only because a clear text showed the same word is hashed the way litClear asks
    // hasClearText (the plain segment). When that text becomes data (a pending 'text' item), the segment is no longer
    // backed by site text, so the path ref is retired with it.
    return path.split('/').some((s) => s !== '' && s !== ':id' && s !== ':slug' && (texts.has(Hm(s)) || holdsLiteral(s)));
  };
  const group = (map, k, f) => { let l = map.get(k); if (!l) { l = []; map.set(k, l); } l.push(f); };
  for (const f of facts) {
    const a = f?.args;
    if (!Array.isArray(a)) continue;
    if (f.kind === 'component_text') { if (textGone(a[1])) keys.add(factKey(f)); }
    else if (f.kind === 'option') group(options, a[0], f);
    else if (f.kind === 'column') group(columns, a[0], f);
    // texts too (M4a): a text item alone can retire a path whose segment it made readable.
    else if (f.kind === 'page' && typeof a[1] === 'string' && (pageHashes.size > 0 || literals.size > 0 || texts.size > 0) && refRetired(a[1])) deadRefs.add(a[1]);
  }
  // D3.5: a select's options are clear all together or not at all.
  for (const list of options.values()) {
    if (list.some((f) => textGone(f.args[1]))) for (const f of list) keys.add(factKey(f));
  }
  for (const list of columns.values()) {
    const clearCols = list.filter((f) => !HEX64.test(String(f.args[2])));
    for (const f of clearCols) if (textGone(f.args[2])) keys.add(factKey(f));
    if (headerSets.size === 0 || clearCols.length === 0) continue;
    const whole = clearCols.length === list.length
      ? headerSets.has(Hm([...list].sort((x, y) => x.args[1] - y.args[1]).map((f) => f.args[2]).join(US)))
      : true; // a hashed column: the set cannot be checked
    if (whole) for (const f of clearCols) keys.add(factKey(f));
  }
  if (deadRefs.size > 0) {
    for (const f of facts) if (Array.isArray(f?.args) && f.args.some((x) => typeof x === 'string' && deadRefs.has(x))) keys.add(factKey(f));
  }
  return [...keys];
}

/**
 * A mark that is not live is nothing to do (STORE_NOT_LIVE). A mark that began after this read's time (a clock that
 * went back) is retired from its own start, because the read being committed now is the latest word on the page and
 * the store keeps no retirement before a fact began. Any other error is thrown to commit. Sets digests.retire to the
 * file's digest after the last retire that wrote (only then, so a commit with nothing to retire keeps the digests it
 * always had).
 */
function retireUnsafe(store, site, unsafeLinks, digests) {
  if (!Array.isArray(unsafeLinks)) return;
  const done = new Set();
  for (const u of unsafeLinks) {
    if (!isObj(u) || typeof u.page !== 'string' || typeof u.id !== 'string' || !Number.isSafeInteger(u.at) || u.at < 0) continue;
    const key = factKey({ kind: 'link_safe_at', args: [u.page, u.id] });
    if (done.has(key)) continue;
    done.add(key);
    let r;
    try {
      r = store.retire(site, key, u.at);
    } catch (e) {
      if (e?.code === 'STORE_NOT_LIVE') continue;
      if (e?.code !== 'BAD_RETIRE' || typeof store.load !== 'function') throw e;
      const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
      const live = (Array.isArray(loaded?.facts) ? loaded.facts : []).find((f) => f?.kind === 'link_safe_at' && factKey(f) === key);
      if (!live) continue;
      r = store.retire(site, key, Math.max(u.at, live.validFrom));
    }
    if (typeof r?.digest === 'string' && HEX64.test(r.digest)) digests.retire = r.digest;
  }
}

/**
 * @param {{subkeyFor: (site: string) => Buffer, keyId: string, tally?: object | null, tallyFor?: (site: string) => object,
 *   now?: () => number, instancesNeeded?: number, src?: string}} opts
 */
export function createPageReader(opts = {}) {
  if (!isObj(opts) || typeof opts.subkeyFor !== 'function') throw new TypeError('createPageReader needs subkeyFor(site)');
  if (typeof opts.keyId !== 'string' || !KID_RE.test(opts.keyId)) throw new TypeError('createPageReader needs keyId, the 16-hex device key id');
  const keyId = opts.keyId;
  const src = opts.src ?? 'read';
  const instancesNeeded = Number.isSafeInteger(opts.instancesNeeded) && opts.instancesNeeded > 0 ? opts.instancesNeeded : 5;
  const ownTally = opts.tally ?? (typeof opts.tallyFor === 'function' ? null : createTally({ instancesNeeded }));
  const tallyOf = (site) => (typeof opts.tallyFor === 'function' ? opts.tallyFor(site) : ownTally);
  /** site -> subkey (Buffer), so the per-site key is made once */
  const subkeys = new Map();

  function subkeyOf(site) {
    let k = subkeys.get(site);
    if (!k) {
      k = opts.subkeyFor(site);
      if (!Buffer.isBuffer(k) || k.length !== 32) throw new TypeError('subkeyFor must return the 32-byte site subkey');
      if (subkeys.size > 1_000) subkeys.clear();
      subkeys.set(site, k);
    }
    return k;
  }

  function read(snapshot, ctx) {
    const t0 = performance.now();
    const done = (out, nodes = 0) => ({ retired: [], ...out, stats: { nodes, ms: performance.now() - t0 } });

    // ---- inputs ----
    if (!isObj(ctx)) return done({ facts: [], failed: 'ctx must be {site, runId, auditSeq, at}' });
    if (ctx.mark === 'never' || ctx.mark === 'no_memory') return done({ facts: [], skipped: ctx.mark });
    if (ctx.mark !== undefined && ctx.mark !== null) return done({ facts: [], failed: 'ctx.mark is not a mark this reader knows, so nothing is read' });
    const site = ctx.site;
    if (siteKeyProblem(site) !== null) return done({ facts: [], failed: 'ctx.site is not a site key' });
    if (typeof ctx.runId !== 'string' || ctx.runId === '' || !Number.isSafeInteger(ctx.auditSeq) || ctx.auditSeq < 0
      || !Number.isSafeInteger(ctx.at) || ctx.at < 0) {
      return done({ facts: [], failed: 'ctx needs runId, auditSeq and at (epoch ms)' });
    }
    if (!isObj(snapshot) || typeof snapshot.url !== 'string') return done({ facts: [], failed: 'the snapshot has no url' });
    let url;
    try {
      url = new URL(snapshot.url);
      if (siteKeyFromUrl(snapshot.url) !== site) return done({ facts: [], failed: 'the snapshot url is not on ctx.site' });
    } catch {
      return done({ facts: [], failed: 'the snapshot url is not an http(s) page' });
    }
    const rootProblem = nodeProblem(snapshot.root);
    if (rootProblem) return done({ facts: [], failed: `the snapshot root is unreadable: ${rootProblem}` }, snapshot.root === undefined ? 0 : 1);
    // A cut read is never learned. A browse screen's runner marks a cut tree on its root, so the cut travels with the
    // tree; a caller's own flag counts too.
    if (snapshot.truncated === true || snapshot.root.truncated === true) {
      return done({ facts: [], failed: 'the read was cut (a page over the browse limits), and a cut read is never learned' }, 1);
    }

    const sub = subkeyOf(site);
    const tally = tallyOf(site);

    // ---- hashing, memoised per read (raw keys die with this call) ----
    const textMemo = new Map();
    const cellMemo = new Map();
    const H = (t) => {
      let h = textMemo.get(t);
      if (h === undefined) { h = createHmac('sha256', sub).update('text|' + t).digest('hex'); textMemo.set(t, h); }
      return h;
    };
    const cellH = (t) => {
      let h = cellMemo.get(t);
      if (h === undefined) { h = createHmac('sha256', sub).update('cell|' + t).digest('hex').slice(0, 16); cellMemo.set(t, h); }
      return h;
    };
    const idOf = (prefix, slot) => prefix + H(slot).slice(0, 12);

    // ---- the walk ----
    const failed = [];
    let nodes = 0;
    /** slot -> component {slot, role, nameHash, cellHash, name, id} (first occurrence) */
    const comps = new Map();
    /** C -> [rank, kind, hash][]; locator key -> count over the page (D4: resolves to exactly one) */
    const compLocs = new Map();
    const locCount = new Map();
    const forms = [];
    const fields = [];
    const selects = [];
    const tables = [];
    const groups = [];
    const cells = new Set();
    const structParts = new Set();

    const newGroup = () => { const g = { rows: [], slotRows: new Map() }; groups.push(g); return g; };
    const addCell = (text, row) => {
      const h = cellH(text);
      cells.add(h);
      if (row) row.sig.push(h);
      return h;
    };

    function walk(n, parentRole, depth, env, index) {
      nodes += 1;
      const problem = nodeProblem(n);
      if (problem || depth > MAX_DEPTH || nodes > MAX_NODES) {
        const why = problem ?? (depth > MAX_DEPTH ? 'the tree is deeper than the reader reads' : 'the tree has more nodes than the reader reads');
        if (env.table) env.table.broken ??= why;
        else failed.push(`components: ${why}; that node was skipped`);
        if (isObj(n) && Array.isArray(n.children)) nodes += countOnly(n.children);
        return;
      }
      const role = n.role.toLowerCase();
      const name = typeof n.name === 'string' ? n.name.trim() : '';
      const kids = Array.isArray(n.children) ? n.children : [];
      let next = env;

      if (TABLE_ROLES.has(role)) {
        const ordinal = tables.length;
        const tbl = { id: idOf('t', `table|${parentRole}|${H(name)}|${ordinal}`), headers: null, cols: [], dataRows: 0, broken: null, group: newGroup() };
        tables.push(tbl);
        structParts.add(`table|${H(name)}`);
        // A table is data even inside a navigation landmark (m8): its rows and cells are read as in any other table.
        next = { ...env, table: tbl, row: null, headerRow: null, inTableRow: false, nav: false };
      } else if (role === 'row' && env.table && !env.inTableRow) {
        const tbl = env.table;
        const isHeader = tbl.headers === null && kids.some((k) => isObj(k) && typeof k.role === 'string' && k.role.toLowerCase() === 'columnheader');
        if (isHeader) {
          tbl.headers = [];
          structParts.add('headerrow');
          next = { ...env, headerRow: tbl, inTableRow: true };
        } else {
          const row = { idx: tbl.group.rows.length, sig: [], group: tbl.group };
          tbl.group.rows.push(row);
          tbl.dataRows += 1;
          if (name !== '') addCell(name, row);
          structParts.add('row');
          next = { ...env, row, rowOfTable: tbl, inTableRow: true };
        }
      } else if (LANDMARK_ROLES.has(role) && !env.table) {
        // m8: from here down the page shows its own structure. A list row this landmark sits in is closed for its
        // descendants, so the menu's labels are not row items of that row. Inside a table the landmark falls through to
        // the branch below (a table's cells and row items are always cells).
        next = { ...env, nav: true, list: null, row: null };
      } else if (role === 'list' && !env.nav) {
        next = { ...env, list: newGroup() };
      } else if (role === 'listitem' && env.list) {
        const row = { idx: env.list.rows.length, sig: [], group: env.list };
        env.list.rows.push(row);
        if (name !== '') addCell(name, row);
        structParts.add('listitem');
        next = { ...env, list: null, row };
      } else if (role === 'columnheader' && env.headerRow) {
        env.headerRow.headers.push({ index, name });
        structParts.add(`columnheader|${H(name)}`);
      } else if (CELL_ROLES.has(role) && env.rowOfTable && env.row) {
        if (name !== '') {
          const h = addCell(name, env.row);
          const cols = env.rowOfTable.cols;
          (cols[index] ??= []).push(h);
        }
        next = { ...env, inCell: true };
      } else if (role === 'form') {
        const f = { id: idOf('f', `form|${parentRole}|${H(name)}|${forms.length}`) };
        forms.push(f);
        structParts.add(`form|${H(name)}`);
        next = { ...env, form: f };
      } else if (role === 'option' && env.select) {
        if (name !== '') env.select.options.push(name);
        next = { ...env, select: null, inOption: true };
      } else {
        // A named node inside a repeated row (not a cell itself) is a row item: data, so a cell for rule 2.
        if (env.row && name !== '' && !env.inOption) addCell(name, env.row);
        if (COMPONENT_ROLES.has(role) && name !== '' && !env.inOption) {
          const nameHash = H(name);
          const slot = `${role}|${parentRole}|${nameHash}`;
          let c = comps.get(slot);
          if (!c) {
            c = { slot, role, nameHash, cellHash: cellH(name), name, id: idOf('c', slot), inRowsOnly: true };
            comps.set(slot, c);
          }
          if (env.row) {
            const rows = env.row.group.slotRows;
            let set = rows.get(slot);
            if (!set) { set = new Set(); rows.set(slot, set); }
            set.add(env.row.idx);
          } else {
            c.inRowsOnly = false;
            structParts.add(`${role}|${nameHash}`);
          }
          // D4 locators: attribute values as HMACs only. aria-label and title are never read.
          const a = isObj(n.attrs) ? n.attrs : null;
          if (a) {
            for (const [rank, kind, keys] of LOCATORS) {
              let v;
              for (const k of keys) if (typeof a[k] === 'string' && a[k] !== '' && a[k].length <= MAX_ATTR_CHARS) { v = a[k]; break; }
              if (v === undefined) continue;
              const h = H(v);
              const lk = kind + US + h;
              locCount.set(lk, (locCount.get(lk) ?? 0) + 1);
              let list = compLocs.get(c.id);
              if (!list) { list = []; compLocs.set(c.id, list); }
              if (!list.some((x) => x[1] === kind && x[2] === h)) list.push([rank, kind, h]);
            }
          }
          // Whether this link is safe to follow, judged here from its href, name and data-method while they are in
          // hand; only the boolean outlives the read. One unsafe occurrence of the same component on this page makes
          // it unsafe on this page.
          if (role === 'link') {
            const href = a && typeof a.href === 'string' && a.href.length <= MAX_ATTR_CHARS ? a.href : '';
            const ok = href !== '' && linkSafe({ name, href, method: linkMethodOf(a) }).safe;
            c.linkSafe = (c.linkSafe ?? true) && ok;
          }
          if (env.form && FIELD_ROLES.has(role)) {
            let type = role;
            if (role === 'textbox' && a && typeof a.type === 'string') {
              const t = a.type.toLowerCase();
              if (INPUT_TYPES.has(t)) type = t;
            }
            const req = a ? a.required === true || a.required === 'true' || a.required === '' || a.required === 'required' : false;
            fields.push({ form: env.form, comp: c, type, req: req || n.required === true });
          }
          if (SELECT_ROLES.has(role)) {
            const sel = { comp: c, options: [] };
            selects.push(sel);
            next = { ...env, select: sel };
          }
        }
      }

      for (let i = 0; i < kids.length; i += 1) walk(kids[i], role, depth + 1, next, i);
    }

    const rootRole = snapshot.root.role.toLowerCase();
    nodes = 1;
    const rootKids = Array.isArray(snapshot.root.children) ? snapshot.root.children : [];
    const env0 = { table: null, row: null, rowOfTable: null, headerRow: null, inTableRow: false, list: null, form: null, select: null, inOption: false, inCell: false, nav: false };
    for (let i = 0; i < rootKids.length; i += 1) walk(rootKids[i], rootRole, 1, env0, i);

    // ---- window title parts (D3.4): slots only; stored in no form until clear ----
    const title = typeof snapshot.title === 'string' ? snapshot.title : (typeof snapshot.root.name === 'string' ? snapshot.root.name : '');
    const titleParts = [];
    for (const p of title.split(TITLE_SPLIT)) {
      const part = p.trim();
      if (part === '' || titleParts.some((x) => x.part === part)) continue;
      titleParts.push({ part, slot: `window|window|${H(part)}` });
    }

    // ---- the instance (D3.1): the:id /:slug values; else the set of rows (a list visit whose rows changed); else one
    // instance. The rows part is fixed by the walk; which segments are:slug is decided below. ----
    const sigs = [];
    for (const g of groups) for (const r of g.rows) sigs.push(r.sig.join(','));
    const rowsInstance = sigs.length === 0 ? 'static' : 'r:' + createHash('sha256').update(sigs.sort().join(';')).digest('hex');

    // ---- page pattern: digits ->:id; route words are structure; every other literal is a value observed under the
    // path's skeleton,:slug once a second value is seen at its position ----
    const origin = url.origin;
    const segs = url.pathname.split('/').filter((s) => s !== '');
    const isId = segs.map((s) => ID_SEG.test(s));
    const lits = [];
    /** literal positions that are not route words: values, whatever the page around them looks like */
    const vals = [];
    for (let i = 0; i < segs.length; i += 1) {
      if (isId[i]) continue;
      lits.push(i);
      if (!ROUTE_SET.has(segs[i])) vals.push(i);
    }
    /** positions found to vary (a second value under the same skeleton)::slug */
    const slugs = new Set();
    const instanceOf = () => {
      const parts = [];
      for (let i = 0; i < segs.length; i += 1) if (isId[i] || slugs.has(i)) parts.push(segs[i]);
      return parts.length > 0 ? 'v:' + cellH(parts.join('/')) : rowsInstance;
    };
    // The skeleton holds no value and no role: segment count,:id positions and route words by position (no roles, so
    // an optional button cannot split one route into two; route words, so /tickets and /settings stay two routes).
    const skeleton = segs.map((s, i) => (isId[i] ? ':id' : ROUTE_SET.has(s) ? s : ':v')).join('/');
    const skelPattern = `${origin}/:k${letters(H(`skeleton${US}${segs.length}${US}${skeleton}`))}`;
    // As its word tokens joined with '-' (m17), so the purge can find the value inside a text by its word tokens
    // whatever the separator (jane.doe, jane_doe, jane+doe); the cell hash is its own, so a table cell equal to the
    // value does not block the marker (the marker only counts values, it is never shown).
    const segWords = segs.map(pathWordOf);
    const segSlot = (i) => `seg|${i}|${H(segWords[i])}`;

    const retired = [];
    const noteRetired = (res, pattern) => {
      for (const slot of res.retired) retired.push({ slot, pattern, reason: res.why?.[slot] ?? 'missed' });
      for (const r of res.retiredElsewhere) retired.push({ slot: r.slot, pattern: r.pattern, reason: r.reason ?? 'cell' });
    };
    let tallyFailed = false;
    if (tally && vals.length > 0) {
      try {
        // Instance = the page's own instance (record ids, else its rows) plus the values: two values are always two
        // instances, so a new value is rule 1's miss for it and for the value seen before.
        const base = instanceOf();
        const valsHash = cellH(vals.map((i) => segs[i].toLowerCase()).join(US));
        const res = tally.observe({
          pattern: skelPattern, instanceId: `${base}|${valsHash}`, at: ctx.at,
          slots: vals.map((i) => ({ slot: segSlot(i), cellHash: cellH(`seg${US}${segs[i].toLowerCase()}`) })),
        });
        noteRetired(res, skelPattern);
        for (const i of vals) if (res.why?.[segSlot(i)] === 'missed') slugs.add(i);
      } catch (e) {
        tallyFailed = true;
        failed.push(`tally: ${typeof e?.code === 'string' ? e.code : 'refused the visit'}; nothing was promoted`);
      }
    }
    const instanceId = instanceOf();
    const pattern = '/' + segs.map((s, i) => (isId[i] ? ':id' : slugs.has(i) ? ':slug' : s)).join('/');
    const hashedRef = `${origin}/:h${letters(H(pattern))}`;

    // ---- the tally visit: hashes only ----
    const pageSlot = `page|window|${H(pattern)}`;
    const slots = [{ slot: pageSlot, cellHash: cellH(pattern) }];
    for (const c of comps.values()) {
      if (!c.inRowsOnly) slots.push({ slot: c.slot, cellHash: c.cellHash, content: contentClass(c.name) !== null });
    }
    for (const g of groups) {
      for (const [slot, set] of g.slotRows) {
        const c = comps.get(slot);
        slots.push({ slot, cellHash: c.cellHash, content: contentClass(c.name) !== null, rowCount: g.rows.length, inRows: set.size });
      }
    }
    for (const tp of titleParts) slots.push({ slot: tp.slot, cellHash: cellH(tp.part), content: contentClass(tp.part) !== null });
    for (const tbl of tables) {
      if (tbl.broken || !tbl.headers || tbl.headers.length === 0) continue;
      const names = tbl.headers.map((h) => h.name);
      tbl.setSlot = `headers|table|${H(names.join(US))}`;
      slots.push({ slot: tbl.setSlot, cellHash: cellH(names.join(US)) });
      for (const h of tbl.headers) {
        h.slot = `columnheader|row|${H(h.name)}`;
        slots.push({ slot: h.slot, cellHash: cellH(h.name), content: h.name !== '' && contentClass(h.name) !== null });
      }
    }
    for (const sel of selects) {
      sel.slots = sel.options.map((o) => `option|${sel.comp.id}|${H(o)}`);
      sel.options.forEach((o, i) => slots.push({ slot: sel.slots[i], cellHash: cellH(o), content: contentClass(o) !== null }));
    }

    let clear = new Set();
    if (tally && !tallyFailed) {
      try {
        const res = tally.observe({ pattern: hashedRef, instanceId, slots, cells: [...cells], at: ctx.at });
        noteRetired(res, hashedRef);
        clear = new Set(res.clear);
        // This page pattern was read while these values were taken as structure; if one later turns out to vary, the
        // tally retires what was earned here.
        if (typeof tally.link === 'function') for (const i of vals) if (!slugs.has(i)) tally.link(skelPattern, segSlot(i), hashedRef);
      } catch (e) {
        clear = new Set();
        failed.push(`tally: ${typeof e?.code === 'string' ? e.code : 'refused the visit'}; nothing was promoted`);
      }
    }
    const isClear = (slot, text) => clear.has(slot) && clearable(text);
    // The page ref is clear only when the page slot is, and every literal kept is a route word or a text the site
    // shows in clear (asked after this visit, so a cell on this page that retired that text counts).
    const litClear = (i) => ROUTE_SET.has(segs[i])
      || (!!tally && !tallyFailed && typeof tally.hasClearText === 'function' && tally.hasClearText(H(segs[i])));
    const pageClear = clear.has(pageSlot) && lits.every((i) => slugs.has(i) || litClear(i));

    // ---- facts ----
    const facts = [];
    const keys = new Set();
    const structFp = createHmac('sha256', sub).update(`text|struct_fp${US}${origin}${US}${H(pattern)}${US}${[...structParts].sort().join(US)}`).digest('hex');
    const evidence = createHmac('sha256', sub).update(`evidence|${H(pattern)}${US}${structFp}${US}${ctx.runId}${US}${ctx.auditSeq}`).digest('hex');
    const base = { src, builder: READER_BUILDER, runId: ctx.runId, auditSeq: ctx.auditSeq, validFrom: ctx.at, evidence, keyId };
    /** One builder's facts, all or nothing: a refusal drops that part and names why. Returns whether it was kept. */
    const part = (label, fn, builder = READER_BUILDER) => {
      const mine = [];
      const put = (kind, args) => mine.push(makeFact({ kind, args, ...base, builder }));
      try { fn(put); } catch (e) {
        failed.push(`${label}: ${typeof e?.code === 'string' ? e.code : 'a fact was refused'}`);
        return false;
      }
      for (const f of mine) {
        const k = factKey(f);
        if (!keys.has(k)) { keys.add(k); facts.push(f); }
      }
      return true;
    };

    let P = hashedRef;
    if (pageClear) {
      try { makeFact({ kind: 'page', args: [site, origin + pattern], ...base }); P = origin + pattern; } catch { /* the clear pattern is not a valid ref: stays hashed */ }
    }
    part('page', (put) => {
      put('page', [site, P]);
      put('struct_fp', [P, structFp]);
    });

    const componentsKept = part('components', (put) => {
      for (const c of comps.values()) {
        put('component', [P, c.id, c.role, c.nameHash]);
        if (isClear(c.slot, c.name)) put('component_text', [c.id, c.name]);
        for (const [rank, kind, h] of compLocs.get(c.id) ?? []) {
          if (locCount.get(kind + US + h) === 1) put('locator', [c.id, rank, kind, h]);
        }
      }
    });

    // Per page because the component id is the same for a same-looking link on every page of the site, and one page's
    // "Account" may go to /account while another's goes to /logout. Only the page ref and component id are kept: never
    // the href, the name or the method. No component facts, no link_safe_at: a safe mark for a component the memory
    // does not hold would point at nothing.
    if (componentsKept) {
      part('links', (put) => {
        for (const c of comps.values()) if (c.role === 'link' && c.linkSafe === true) put('link_safe_at', [P, c.id]);
      }, LINK_CLASS_BUILDER);
    }
    // Listed whatever the parts above kept, since retiring a mark only ever takes safety away. `at` is this read's
    // time, the retirement's validTo.
    const unsafeLinks = [];
    for (const c of comps.values()) if (c.role === 'link' && c.linkSafe === false) unsafeLinks.push({ page: P, id: c.id, at: ctx.at });

    part('window', (put) => {
      for (const tp of titleParts) {
        if (!isClear(tp.slot, tp.part)) continue;
        const C = idOf('c', `window|window|${H(tp.part)}`);
        put('component', [P, C, 'window', H(tp.part)]);
        put('component_text', [C, tp.part]);
      }
    });

    part('forms', (put) => {
      for (const f of forms) put('form', [P, f.id]);
      for (const fl of fields) put('field', [fl.form.id, fl.comp.id, fl.type, fl.req]);
    });

    part('options', (put) => {
      for (const sel of selects) {
        const C = sel.comp.id;
        for (const o of sel.options) put('option_hash', [C, H(o)]);
        put('options_count', [C, sel.options.length]);
        if (sel.options.length > 0 && sel.options.every((o, i) => isClear(sel.slots[i], o))) {
          for (const o of sel.options) put('option', [C, o]);
        }
      }
    });

    for (const tbl of tables) {
      if (tbl.broken) { failed.push(`tables: ${tbl.broken}; that table was not read`); continue; }
      part('tables', (put) => {
        put('table', [P, tbl.id]);
        const hs = tbl.headers ?? [];
        const setClear = tbl.setSlot !== undefined && clear.has(tbl.setSlot);
        for (const h of hs) {
          const clearHeader = setClear && isClear(h.slot, h.name);
          put('column', [tbl.id, h.index, clearHeader ? h.name : H(h.name)]);
          const col = tbl.cols[h.index];
          if (tbl.dataRows >= KEY_COL_MIN_ROWS && col && col.length === tbl.dataRows && new Set(col).size === col.length) {
            put('key_col', [tbl.id, h.index]);
          }
        }
      });
    }

    const out = { facts, retired, unsafeLinks };
    if (failed.length > 0) out.failed = failed.join('; ');
    return done(out, nodes);
  }

  /**
   * Stores one read: appends result.facts, then purges every live clear fact made from an item of the tally's pending
   * list (plus this read's own retirements), so a text found to be data is neither live nor readable as history. The
   * purge's keys are chosen by store.purgeMatching under the store lock, so a fact another writer appended in between
   * cannot survive. The pending items are cleared only after the purge succeeded: a failed purge (STORE_LOCKED,
   * STORE_CHANGED, a disk error) does not throw after the append went through, it returns {appended, purged: 0,
   * pending, error, digest, digests} and the next commit retries. Nothing pending: one in-place append, no load and
   * no rewrite. Returns {appended, purged, digest, digests: {append, purge}}: digest is the sha256 of the file this
   * commit left (the last write, or the file as it is when nothing was written), so a caller that signs signs what is
   * on disk.
   *
   * ORDER: the pending list of this read must be on disk before its facts are, else a crash between the append and
   * the purge leaves the text readable and nothing retries it. `persist` (a function, called with no arguments,
   * normally `() => saveTally(file, tally)`) is called (1) before the append and (2) again after clearPending, when
   * something was pending and the purge succeeded. A persist that throws before the append stops the commit: nothing
   * is appended, and it returns {appended: 0, purged: 0, error: 'PERSIST_FAILED', pending, digest, digests} without
   * throwing. One that throws after the purge returns the commit's result with error 'PERSIST_FAILED' (the purge
   * happened; the next commit purges the same items again, which finds nothing). A caller that passes no persist must
   * save the tally after read() and before commit(), and again after it. m21: a store with signedMode true MUST get
   * persist; without it commit writes nothing and returns {appended: 0, purged: 0, error: 'PERSIST_REQUIRED',
   * pending, digest: null, digests}.
   */
  function commit(store, site, result, commitOpts = {}) {
    if (!isObj(store) || typeof store.append !== 'function') throw new TypeError('commit needs the site store');
    if (siteKeyProblem(site) !== null) throw new TypeError('commit needs a site key');
    const persist = isObj(commitOpts) && typeof commitOpts.persist === 'function' ? commitOpts.persist : null;
    const facts = Array.isArray(result?.facts) ? result.facts : [];
    const digests = { append: null, purge: null };
    const digestOf = (r) => (typeof r?.digest === 'string' && HEX64.test(r.digest) ? r.digest : null);
    if (store.mode === 'off') return { mode: 'off', appended: 0, purged: 0, digest: null, digests };
    const tally = tallyOf(site);
    const items = new Map();
    const add = (x) => { if (x) items.set(`${x.kind}|${x.hash}`, x); };
    if (tally && typeof tally.pending === 'function') for (const x of tally.pending()) add(x);
    for (const r of Array.isArray(result?.retired) ? result.retired : []) add(pendingItemOf(r?.slot));
    const list = [...items.values()];
    // m21: on a signed store the order rule (pending list on disk before the facts) is not left to the caller. Without
    // persist a crash between append and purge would leave a signed file holding text that nothing retries, so the
    // commit refuses before any write (no intent, no byte) and says why.
    if (store.signedMode === true && !persist) {
      return { appended: 0, purged: 0, error: 'PERSIST_REQUIRED', pending: list.length, digest: null, digests };
    }
    if (persist) {
      try { persist(); } catch {
        return { appended: 0, purged: 0, error: 'PERSIST_FAILED', pending: list.length, digest: null, digests };
      }
    }
    let appended = 0;
    if (facts.length > 0) {
      // An append that throws stored nothing of this read; the pending list is in the tally, so nothing is lost.
      const r = store.append(site, facts);
      if (Number.isSafeInteger(r?.appended)) appended = r.appended;
      digests.append = digestOf(r);
    }
    // Done before the purge so a purge failure cannot leave a stale safe mark live. A retire that fails for any reason
    // but "already not live" is returned as the commit's error: the mark may still be live, and the caller must know.
    if (typeof store.retire === 'function') {
      try {
        retireUnsafe(store, site, result?.unsafeLinks, digests);
      } catch (e) {
        return { appended, purged: 0, pending: list.length, error: typeof e?.code === 'string' ? e.code : 'RETIRE_FAILED', digest: digests.retire ?? digests.append, digests };
      }
    }
    if (list.length === 0) {
      let digest = digests.retire ?? digests.append;
      if (digest === null) {
        // Nothing to write (m19): the store's read-only digest, which takes no lock and creates no folder, so a commit
        // with nothing to do leaves no trace on disk (null when the site has no file). A store without it: an empty
        // append, which writes nothing but may take the lock and make the workspace folder.
        try {
          digest = typeof store.digest === 'function' ? store.digest(site) : digestOf(store.append(site, []));
          if (typeof digest !== 'string' || !HEX64.test(digest)) digest = null;
        } catch { digest = null; }
      }
      return { appended, purged: 0, digest, digests };
    }
    const sub = subkeyOf(site);
    const Ht = (t) => createHmac('sha256', sub).update('text|' + t).digest('hex');
    let purged = 0;
    try {
      if (typeof store.purgeMatching === 'function') {
        // The keys are worked out once per list of facts the store hands over (under its lock): predicate(fact,
        // {live, validTo}, facts), where facts holds live AND retired facts (m12), so a text found to be data is purged
        // from history too, and a select's options or a table's columns are judged together whatever their state.
        let seen = null;
        let keys = null;
        // A store of the older form passes (fact, liveFacts): the list is then the second argument.
        const r = store.purgeMatching(site, (fact, info, all) => {
          const pool = Array.isArray(all) ? all : Array.isArray(info) ? info : null;
          if (pool === null) return new Set(purgeKeys(Ht, [fact], list)).has(factKey(fact));
          if (pool !== seen || keys === null) { seen = pool; keys = new Set(purgeKeys(Ht, pool, list)); }
          return keys.has(factKey(fact));
        });
        if (Number.isSafeInteger(r?.purged)) purged = r.purged;
        digests.purge = digestOf(r);
      } else if (typeof store.purge === 'function' && typeof store.load === 'function') {
        // A store without purgeMatching: keys from a load (outside its lock), in batches of what purge takes.
        const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
        const keys = purgeKeys(Ht, Array.isArray(loaded?.facts) ? loaded.facts : [], list);
        for (let i = 0; i < keys.length; i += PURGE_BATCH) {
          const r = store.purge(site, keys.slice(i, i + PURGE_BATCH));
          if (Number.isSafeInteger(r?.purged)) purged += r.purged;
          digests.purge = digestOf(r);
        }
      } else {
        return { appended, purged: 0, pending: list.length, error: 'NO_PURGE', digest: digests.retire ?? digests.append, digests };
      }
    } catch (e) {
      const pending = Math.max(list.length, tally && typeof tally.pending === 'function' ? tally.pending().length : 0);
      return { appended, purged: 0, pending, error: typeof e?.code === 'string' ? e.code : 'PURGE_FAILED', digest: digests.retire ?? digests.append, digests };
    }
    if (tally && typeof tally.clearPending === 'function') tally.clearPending(list);
    const done = { appended, purged, digest: digests.purge ?? digests.retire ?? digests.append, digests };
    if (persist) {
      try { persist(); } catch {
        return { ...done, error: 'PERSIST_FAILED', pending: tally && typeof tally.pending === 'function' ? tally.pending().length : 0 };
      }
    }
    return done;
  }

  return {
    read,
    commit,
    /** Ages the reader's tally on the injected clock. */
    age(now) {
      const t = ownTally ?? null;
      return t ? t.age(now) : { cellsRemoved: 0, slotsRemoved: 0 };
    },
  };
}
