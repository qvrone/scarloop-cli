// tally tests (tests first): the invariance rule's memory. The tally remembers hashes only and decides, per page
// pattern and slot, whether a text may be kept in clear or only as its HMAC. The site memory exists so the AI
// recognises "the same button again" on a site and reasons over it; these tests pin that a site's content (names,
// tags, option values equal to cells, typed text) never becomes clear, that one missing instance or one matching cell
// hashes a text again for ever, and that the state is plain hashes, tamper-checked, and small enough to keep. Zero
// model, zero network. Every test makes its own temp folder under os.tmpdir() (inside the per-process temp root); the
// real ~/.scarloop is never touched. Slot keys and cell hashes are made with the real per-site subkey (subkey.mjs).
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SiteStoreError } from '../src/site-memory/errors.mjs';
import { hashText, siteSubkey } from '../src/site-memory/subkey.mjs';
import { createTally, loadTally, saveTally } from '../src/site-memory/tally.mjs';

const T0 = 1_764_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * 60 * 60 * 1000;
const AGE_MS = 30 * DAY;
const MIB4 = 4 * 1024 * 1024;

const SUB = siteSubkey(randomBytes(32), 'example.com');
const textH = (t) => hashText(SUB, 'text', t);
const cellH = (t) => hashText(SUB, 'cell', t).slice(0, 16);
const idOf = (pattern, i) => createHash('sha256').update(`${pattern}#${i}`).digest('hex').slice(0, 16);
/** One page element as the page reader hands it over: its slot key and the 64-bit `cell` HMAC of its text. */
const el = (role, container, text) => Object.freeze({ slot: `${role}|${container}|${textH(text)}`, cellHash: cellH(text) });
const visit = (pattern, instanceId, slots, { cells = [], at = T0 } = {}) => ({ pattern, instanceId, slots, cells, at });
const sorted = (a) => [...a].sort();

/** Observes instances from..from+n-1 of one pattern, one minute apart from at0; returns each call's result. */
function instances(t, pattern, from, n, slotsOf, { at0 = T0, cellsOf = () => [] } = {}) {
  const out = [];
  for (let i = from; i < from + n; i++) {
    out.push(t.observe(visit(pattern, idOf(pattern, i), slotsOf(i), { cells: cellsOf(i), at: at0 + i * MIN })));
  }
  return out;
}

/** A refusal with this code, of the site memory's own error type, whose message matches `re`. */
function expectCode(fn, code, re, label) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err !== null, `${label}: expected a refusal with ${code}; nothing was thrown`);
  assert.ok(err instanceof SiteStoreError, `${label}: expected a SiteStoreError, got ${err?.name}: ${err?.message}`);
  assert.equal(err.code, code, `${label}: wrong code (${err.message})`);
  if (re) assert.match(err.message, re, `${label}: the message must name the field or file`);
  return err;
}

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-tally-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const tallyFileOf = (home) => join(home, 'tallies', 'example.com.tally.json');
function readExisting(p) { assert.ok(existsSync(p), `expected ${p} to exist`); return readFileSync(p, 'utf8'); }

/** Changes the first leaf (depth first, skipping the top-level h and version) so the content no longer matches `h`. */
function tamperLeaf(obj) {
  const copy = JSON.parse(JSON.stringify(obj));
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) if (mutate(node, i)) return true;
      return false;
    }
    for (const k of Object.keys(node)) if (mutate(node, k)) return true;
    return false;
  };
  const mutate = (parent, k) => {
    const v = parent[k];
    if (typeof v === 'number') { parent[k] = v + 1; return true; }
    if (typeof v === 'boolean') { parent[k] = !v; return true; }
    if (typeof v === 'string' && v.length > 0) { parent[k] = v.slice(0, -1) + (v.endsWith('0') ? '1' : '0'); return true; }
    if (v && typeof v === 'object') return walk(v);
    return false;
  };
  for (const k of Object.keys(copy)) {
    if (k === 'h' || k === 'v' || k === 'version') continue;
    if (mutate(copy, k)) return copy;
  }
  assert.fail('the state has no field besides h and its version to change');
}

const SAVE = el('button', 'form', 'Save');

describe('rule 1 (D3.1): clear only when present on every one of at least 5 distinct instances', () => {
  test('4 distinct instances keep a text hashed; the 5th makes it clear and reports it as promoted', () => {
    const t = createTally();
    const r = instances(t, '/tickets/:id', 0, 4, () => [SAVE]);
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), false, '4 instances are not enough');
    for (const x of r) assert.deepEqual(x.promoted, [], 'nothing is promoted before the 5th instance');
    const [fifth] = instances(t, '/tickets/:id', 4, 1, () => [SAVE]);
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), true, '"Save" on all 5 distinct instances is clear');
    assert.deepEqual(fifth.promoted, [SAVE.slot]);
    assert.ok(fifth.clear.includes(SAVE.slot), 'clear lists the slots clear after this call');
    assert.deepEqual(fifth.retired, []);
    const [sixth] = instances(t, '/tickets/:id', 5, 1, () => [SAVE]);
    assert.deepEqual(sixth.promoted, [], 'an already clear slot is not promoted again');
    assert.ok(sixth.clear.includes(SAVE.slot));
  });

  test('the same instanceId again is not a new instance', () => {
    const t = createTally();
    const p = '/tickets/:id';
    t.observe(visit(p, idOf(p, 0), [SAVE], { at: T0 }));
    t.observe(visit(p, idOf(p, 0), [SAVE], { at: T0 + MIN }));
    t.observe(visit(p, idOf(p, 0), [SAVE], { at: T0 + 2 * MIN }));
    instances(t, p, 1, 3, () => [SAVE], { at0: T0 + 10 * MIN });
    assert.equal(t.isClear(p, SAVE.slot), false, '6 visits but only 4 distinct instances: still hashed');
    instances(t, p, 4, 1, () => [SAVE], { at0: T0 + 10 * MIN });
    assert.equal(t.isClear(p, SAVE.slot), true, 'the 5th distinct instance makes it clear');
  });

  test('a slot first seen on instance 3 is not universal, however many instances follow', () => {
    const t = createTally();
    const LATE = el('button', 'form', 'Archive');
    instances(t, '/tickets/:id', 0, 2, () => [SAVE]);
    instances(t, '/tickets/:id', 2, 8, () => [SAVE, LATE]);
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), true);
    assert.equal(t.isClear('/tickets/:id', LATE.slot), false, 'absent from instances 1 and 2, so never clear');
  });

  test('instancesNeeded is honoured (3 here)', () => {
    const t = createTally({ instancesNeeded: 3 });
    instances(t, '/p', 0, 2, () => [SAVE]);
    assert.equal(t.isClear('/p', SAVE.slot), false);
    instances(t, '/p', 2, 1, () => [SAVE]);
    assert.equal(t.isClear('/p', SAVE.slot), true);
  });
});

describe('rule 2 (D3.1, §3.6): the first instance without a clear slot retires it for ever; existential is never enough', () => {
  test('a clear text missing on one instance goes back to a hash and is never promoted again', () => {
    const t = createTally();
    const OTHER = el('heading', 'main', 'Ticket');
    instances(t, '/tickets/:id', 0, 5, () => [SAVE, OTHER]);
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), true);
    const [missed] = instances(t, '/tickets/:id', 5, 1, () => [OTHER]);
    assert.deepEqual(missed.retired, [SAVE.slot], 'the missing clear slot is retired in that call');
    assert.ok(!missed.clear.includes(SAVE.slot));
    assert.equal(typeof missed.reasons[SAVE.slot], 'string', 'the retirement says why');
    assert.ok(missed.reasons[SAVE.slot].length > 0);
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), false);
    assert.equal(t.isClear('/tickets/:id', OTHER.slot), true, 'the other clear slot is untouched');
    const later = instances(t, '/tickets/:id', 6, 10, () => [SAVE, OTHER]);
    for (const x of later) assert.ok(!x.promoted.includes(SAVE.slot), 'missed is permanent');
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), false);
  });

  test('existential >= 2 (seen on 2, 3 or 5 of 6 instances) never makes a text clear', () => {
    const t = createTally();
    const TAG = el('link', 'tags', 'Tenant Gold');
    const COMPANY = el('heading', 'main', 'Acme Corp');
    const CHIP = el('button', 'assignee', 'Jane Doe');
    instances(t, '/tickets/:id', 0, 6, (i) => [
      SAVE,
      ...(i < 2 ? [TAG] : []),
      ...(i < 3 ? [COMPANY] : []),
      ...(i !== 3 ? [CHIP] : []), // the assignee chip on 5 of 6 tickets
    ]);
    assert.equal(t.isClear('/tickets/:id', SAVE.slot), true);
    assert.equal(t.isClear('/tickets/:id', TAG.slot), false, 'seen on 2 of 6');
    assert.equal(t.isClear('/tickets/:id', COMPANY.slot), false, 'seen on 3 of 6');
    assert.equal(t.isClear('/tickets/:id', CHIP.slot), false, 'seen on 5 of 6');
  });
});

describe('rule 3 (D3.2, C7): a text equal to a cell is never clear', () => {
  test('a Priority column plus a Priority select: the options stay hashed, the headers go clear', () => {
    const t = createTally();
    const p = '/tickets';
    const LEVELS = ['Low', 'Medium', 'High', 'Urgent'];
    const OPTS = LEVELS.map((l) => el('option', 'priority', l));
    const HEADERS = ['ID', 'Subject', 'Status', 'Priority'].map((h) => el('columnheader', 'table', h));
    // List visits whose row set changed: each shows different rows; "Low" first appears as a cell on the 5th visit.
    const rows = [['Urgent', 'High'], ['High'], ['Medium', 'Urgent'], ['High', 'Medium'], ['Low'], ['Urgent', 'Low']];
    const r = instances(t, p, 0, 6, () => [...HEADERS, ...OPTS], {
      cellsOf: (i) => [...rows[i].map(cellH), cellH(`subject ${i}`), cellH(`#${1000 + i}`)],
    });
    for (const h of HEADERS) assert.equal(t.isClear(p, h.slot), true, 'each header on every visit and in no cell');
    for (const o of OPTS) {
      assert.equal(t.isClear(p, o.slot), false, 'an option whose text is also a cell stays hashed');
      assert.equal(typeof r[5].reasons[o.slot], 'string', 'the blocked option says why');
    }
  });

  test('the cell set is site-wide: a cell seen once on another page blocks the text', () => {
    const t = createTally();
    const COMPANY = el('heading', 'main', 'Acme Corp');
    t.observe(visit('/reports', idOf('/reports', 0), [], { cells: [COMPANY.cellHash], at: T0 }));
    instances(t, '/account', 0, 6, () => [SAVE, COMPANY], { at0: T0 + MIN });
    assert.equal(t.isClear('/account', SAVE.slot), true);
    assert.equal(t.isClear('/account', COMPANY.slot), false, 'the same text was a table cell elsewhere on the site');
  });

  test('a clear slot whose cell hash later arrives is retired in that same call and stays hashed for ever', () => {
    const t = createTally();
    const STATUS = el('columnheader', 'table', 'Status');
    instances(t, '/p', 0, 5, () => [SAVE, STATUS]);
    assert.equal(t.isClear('/p', SAVE.slot), true);
    const [hit] = instances(t, '/p', 5, 1, () => [SAVE, STATUS], { cellsOf: () => [SAVE.cellHash] });
    assert.deepEqual(hit.retired, [SAVE.slot], 'retired in the call where its cell hash arrived');
    assert.ok(!hit.clear.includes(SAVE.slot));
    assert.equal(t.isClear('/p', SAVE.slot), false);
    assert.equal(t.isClear('/p', STATUS.slot), true);
    instances(t, '/p', 6, 8, () => [SAVE, STATUS]);
    assert.equal(t.isClear('/p', SAVE.slot), false, 'never promoted again');
  });

  test('a cell arriving on another page also takes a clear slot back to a hash', () => {
    const t = createTally();
    instances(t, '/p', 0, 5, () => [SAVE]);
    assert.equal(t.isClear('/p', SAVE.slot), true);
    t.observe(visit('/list', idOf('/list', 0), [], { cells: [SAVE.cellHash], at: T0 + HOUR }));
    assert.equal(t.isClear('/p', SAVE.slot), false);
  });
});

describe('rule 4 (D3.4): content is never clear', () => {
  test('content:true stays hashed whatever the counts', () => {
    const t = createTally();
    const EMAIL = el('link', 'header', 'support@example.com');
    const r = instances(t, '/p', 0, 7, () => [SAVE, { ...EMAIL, content: true }]);
    assert.equal(t.isClear('/p', SAVE.slot), true);
    assert.equal(t.isClear('/p', EMAIL.slot), false);
    assert.equal(typeof r[6].reasons[EMAIL.slot], 'string', 'it says why');
  });
});

describe('rule 5 (D3.3): inside a repeated container, identical in all of >= 3 rows on every instance', () => {
  test('3 of 3 rows goes clear; 2 of 2 rows and 2 of 3 rows never', () => {
    const t = createTally();
    const OPEN = el('button', 'row', 'Open');
    const EDIT = el('button', 'row', 'Edit');
    const REPLY = el('button', 'row', 'Reply');
    instances(t, '/list', 0, 6, () => [
      SAVE,
      { ...OPEN, rowCount: 3, inRows: 3 },
      { ...EDIT, rowCount: 2, inRows: 2 },
      { ...REPLY, rowCount: 3, inRows: 2 },
    ]);
    assert.equal(t.isClear('/list', OPEN.slot), true);
    assert.equal(t.isClear('/list', EDIT.slot), false, 'fewer than 3 rows');
    assert.equal(t.isClear('/list', REPLY.slot), false, 'present in 2 of 3 rows');
  });

  test('every earlier instance counts: one short instance blocks for ever; a short instance after promotion retires', () => {
    const t = createTally();
    const OPEN = el('button', 'row', 'Open');
    const VIEW = el('button', 'row', 'View');
    instances(t, '/list', 0, 5, (i) => [
      { ...OPEN, rowCount: 3, inRows: i === 0 ? 2 : 3 },
      { ...VIEW, rowCount: 3, inRows: 3 },
    ]);
    assert.equal(t.isClear('/list', VIEW.slot), true);
    assert.equal(t.isClear('/list', OPEN.slot), false, 'in 2 of 3 rows on the first instance');
    const [short] = instances(t, '/list', 5, 1, () => [{ ...OPEN, rowCount: 3, inRows: 3 }, { ...VIEW, rowCount: 4, inRows: 3 }]);
    assert.deepEqual(short.retired, [VIEW.slot], 'in 3 of 4 rows now: back to a hash');
    assert.equal(t.isClear('/list', VIEW.slot), false);
    instances(t, '/list', 6, 6, () => [{ ...OPEN, rowCount: 3, inRows: 3 }, { ...VIEW, rowCount: 3, inRows: 3 }]);
    assert.equal(t.isClear('/list', OPEN.slot), false);
    assert.equal(t.isClear('/list', VIEW.slot), false);
  });
});

describe('rule 6 (D3.8): ageing and caps', () => {
  test('age removes cells and unpromoted slots last seen more than ageMs ago, never a clear slot', () => {
    const t = createTally();
    const ONCE = el('heading', 'main', 'Only once');
    const [a, b] = [cellH('cell a'), cellH('cell b')];
    t.observe(visit('/list', idOf('/list', 0), [], { cells: [a, b], at: T0 }));
    instances(t, '/p', 0, 5, (i) => (i === 0 ? [SAVE, ONCE] : [SAVE]), { at0: T0 });
    t.observe(visit('/list', idOf('/list', 1), [], { cells: [b], at: T0 + 10 * DAY }));
    assert.equal(t.isClear('/p', SAVE.slot), true);
    assert.equal(t.cellCount(), 2);
    assert.equal(t.size(), 2, 'Save and Only once');
    assert.deepEqual(t.age(T0 + AGE_MS), { cellsRemoved: 0, slotsRemoved: 0 }, 'exactly ageMs old is kept');
    assert.deepEqual(t.age(T0 + 4 * MIN + AGE_MS + 1), { cellsRemoved: 0, slotsRemoved: 1 }, 'Only once goes; cell a is 30 whole days old: kept');
    assert.equal(t.cellCount(), 2);
    assert.equal(t.size(), 1);
    assert.deepEqual(t.age(T0 + 31 * DAY), { cellsRemoved: 1, slotsRemoved: 0 }, 'cell a is 31 days old');
    assert.equal(t.cellCount(), 1);
    assert.deepEqual(t.age(T0 + 1000 * DAY), { cellsRemoved: 1, slotsRemoved: 0 }, 'a clear slot never ages out');
    assert.equal(t.isClear('/p', SAVE.slot), true);
  });

  test('ageing residue: a cell hash that aged out no longer blocks a NEW slot with that hash (an old blocked slot stays hashed)', () => {
    const t = createTally();
    const company = 'Acme Corp';
    const OLD = el('heading', 'main', company);
    t.observe(visit('/list', idOf('/list', 0), [], { cells: [OLD.cellHash], at: T0 }));
    assert.equal(t.cellCount(), 1);
    for (let i = 0; i < 4; i++) t.observe(visit('/p', idOf('/p', i), [OLD], { at: T0 + i * 9 * DAY }));
    assert.deepEqual(t.age(T0 + 31 * DAY), { cellsRemoved: 1, slotsRemoved: 0 }, 'the cell is 31 days old, the slot 4');
    assert.equal(t.cellCount(), 0);
    t.observe(visit('/p', idOf('/p', 4), [OLD], { at: T0 + 31 * DAY }));
    assert.equal(t.isClear('/p', OLD.slot), false, 'the slot seen next to its cell stays hashed');
    // The documented residue: the same text as a new slot, after its cell aged out, can go clear.
    const NEW = Object.freeze({ slot: `heading|aside|${textH(company)}`, cellHash: OLD.cellHash });
    instances(t, '/q', 0, 5, () => [NEW], { at0: T0 + 31 * DAY });
    assert.equal(t.isClear('/q', NEW.slot), true, 'ageing residue: an aged-out cell no longer blocks a new slot');
  });

  test('cells are capped at cellCap, least recently seen out, so the newest cap stay', () => {
    const t = createTally({ cellCap: 10 });
    const seeCell = (name, at) => t.observe(visit('/list', idOf('/list', at), [], { cells: [cellH(name)], at }));
    for (let i = 1; i <= 10; i++) seeCell(`cell-${i}`, T0 + i * MIN);
    seeCell('cell-1', T0 + 11 * MIN); // seen again: now among the newest
    seeCell('cell-11', T0 + 12 * MIN);
    seeCell('cell-12', T0 + 13 * MIN);
    assert.equal(t.cellCount(), 10);
    const [c1, c2, c3, c12] = ['cell-1', 'cell-2', 'cell-3', 'cell-12'].map((n) => el('heading', 'main', n));
    instances(t, '/p', 0, 5, () => [c1, c2, c3, c12], { at0: T0 + HOUR });
    assert.equal(t.isClear('/p', c2.slot), true, 'cell-2 was pushed out');
    assert.equal(t.isClear('/p', c3.slot), true, 'cell-3 was pushed out');
    assert.equal(t.isClear('/p', c1.slot), false, 'cell-1 was seen again and stayed');
    assert.equal(t.isClear('/p', c12.slot), false, 'the newest cell stays');
  });

  test('slots are capped at maxSlots, the oldest unpromoted out first, a clear slot never', () => {
    const t = createTally({ maxSlots: 4 });
    const S = el('button', 'form', 'Save');
    const K = el('button', 'form', 'Kept long ago');
    const Z = el('button', 'form', 'Recent');
    const W = el('button', 'form', 'Newest');
    const W2 = el('button', 'form', 'Newest two');
    instances(t, '/s', 0, 5, () => [S], { at0: T0 });
    assert.equal(t.isClear('/s', S.slot), true);
    instances(t, '/x', 0, 4, () => [K], { at0: T0 + HOUR });
    instances(t, '/z', 0, 4, () => [Z], { at0: T0 + 2 * HOUR });
    instances(t, '/w', 0, 1, () => [W], { at0: T0 + 3 * HOUR });
    assert.equal(t.size(), 4);
    instances(t, '/w', 1, 1, () => [W, W2], { at0: T0 + 3 * HOUR });
    assert.equal(t.size(), 4, 'one over the cap: one slot out');
    assert.equal(t.isClear('/s', S.slot), true, 'the oldest slot is clear, so it stays');
    instances(t, '/z', 4, 1, () => [Z], { at0: T0 + 4 * HOUR });
    assert.equal(t.isClear('/z', Z.slot), true, 'a newer unpromoted slot kept its history');
    instances(t, '/x', 4, 1, () => [K], { at0: T0 + 5 * HOUR });
    assert.equal(t.isClear('/x', K.slot), false, 'the oldest unpromoted slot lost its history: new on the 5th instance');
    assert.equal(t.size(), 4);
  });
});

describe('rule 7: bad input refused by name; the state never holds a raw text', () => {
  const CANARY_T = 'Jane Doe canary 7731';
  const CANARY_V = 'acme-canary-7731@example.com';
  const CANARY_L = 'Tenant Gold canary 7731';

  test('each bad field is refused with TALLY_BAD_INPUT naming the field, never echoing a value, state unchanged', () => {
    const t = createTally();
    instances(t, '/p', 0, 5, () => [SAVE]);
    assert.equal(t.isClear('/p', SAVE.slot), true);
    const before = JSON.stringify(t.toJSON());
    const ok = () => visit('/p', idOf('/p', 9), [SAVE], { at: T0 + HOUR });
    const long = 'x'.repeat(4096);
    const cases = [
      ['slot with text', { ...ok(), slots: [{ ...SAVE, text: CANARY_T }] }, /\btext\b/],
      ['slot with value', { ...ok(), slots: [{ ...SAVE, value: CANARY_V }] }, /\bvalue\b/],
      ['cellHash upper case', { ...ok(), slots: [{ ...SAVE, cellHash: 'ABCDEF' + SAVE.cellHash.slice(6) }] }, /cellHash/],
      ['cellHash 15 hex', { ...ok(), slots: [{ ...SAVE, cellHash: SAVE.cellHash.slice(1) }] }, /cellHash/],
      ['cellHash 64 hex', { ...ok(), slots: [{ ...SAVE, cellHash: hashText(SUB, 'cell', 'Save') }] }, /cellHash/],
      ['cellHash missing', { ...ok(), slots: [{ slot: SAVE.slot }] }, /cellHash/],
      ['a cell not 16 hex', { ...ok(), cells: ['not a hash at all'] }, /\bcells\b/],
      ['cells not an array', { ...ok(), cells: 'abc' }, /\bcells\b/],
      ['slots not an array', { ...ok(), slots: 'abc' }, /\bslots\b/],
      ['slot not a string', { ...ok(), slots: [{ ...SAVE, slot: 42 }] }, /\bslot\b/],
      ['slot empty', { ...ok(), slots: [{ ...SAVE, slot: '' }] }, /\bslot\b/],
      ['slot too long', { ...ok(), slots: [{ ...SAVE, slot: long }] }, /\bslot\b/],
      ['pattern missing', { ...ok(), pattern: undefined }, /\bpattern\b/],
      ['pattern too long', { ...ok(), pattern: '/' + long }, /\bpattern\b/],
      ['instanceId not a string', { ...ok(), instanceId: 7 }, /\binstanceId\b/],
      ['instanceId too long', { ...ok(), instanceId: long }, /\binstanceId\b/],
      ['at fractional', { ...ok(), at: T0 + 0.5 }, /\bat\b/],
      ['at a string', { ...ok(), at: String(T0) }, /\bat\b/],
      ['at missing', { ...ok(), at: undefined }, /\bat\b/],
    ];
    for (const [label, bad, re] of cases) {
      const e = expectCode(() => t.observe(bad), 'TALLY_BAD_INPUT', re, label);
      assert.ok(!e.message.includes(CANARY_T) && !e.message.includes(CANARY_V), `${label}: the message echoes a value`);
      assert.ok(!e.message.includes(long), `${label}: the message echoes the long value`);
      assert.equal(JSON.stringify(t.toJSON()), before, `${label}: a refused visit changed the state`);
    }
  });

  test('the serialised state and the saved file hold no raw text of the session', () => {
    const home = freshHome();
    const file = tallyFileOf(home);
    const t = createTally();
    instances(t, '/p', 0, 5, () => [SAVE, el('heading', 'main', CANARY_T)], { cellsOf: (i) => [cellH(`${CANARY_V} ${i}`)] });
    assert.equal(t.isClear('/p', SAVE.slot), true);
    for (const bad of [{ ...SAVE, text: CANARY_T }, { ...SAVE, value: CANARY_V }]) {
      try { t.observe(visit('/p', idOf('/p', 7), [bad], { at: T0 + HOUR })); } catch { /* refused, as pinned above */ }
    }
    // A property the tally does not know is refused or dropped, never kept.
    try { t.observe(visit('/p', idOf('/p', 8), [SAVE, { ...el('link', 'x', 'y'), label: CANARY_L }], { at: T0 + HOUR })); } catch { /* refused */ }
    const state = JSON.stringify(t.toJSON());
    saveTally(file, t);
    const onDisk = readExisting(file);
    for (const [where, s] of [['toJSON', state], ['file', onDisk]]) {
      for (const c of [CANARY_T, CANARY_V, CANARY_L, 'Save']) assert.ok(!s.includes(c), `${where} holds the raw text "${c}"`);
    }
  });
});

describe('rule 8: toJSON / fromJSON', () => {
  /** A state with every kind of decision: clear, retired, blocked by a cell, content, and partial counts. */
  function richTally() {
    const t = createTally();
    const STATUS = el('columnheader', 'table', 'Status');
    const GONE = el('button', 'form', 'Close');
    const CELLED = el('option', 'priority', 'Urgent');
    const EMAIL = el('link', 'header', 'a@b.example');
    const P = el('button', 'form', 'Partial');
    instances(t, '/a', 0, 6, (i) => [SAVE, STATUS, CELLED, { ...EMAIL, content: true }, ...(i < 5 ? [GONE] : [])], {
      cellsOf: () => [CELLED.cellHash],
    });
    instances(t, '/b', 0, 4, () => [P]);
    return { t, all: [['/a', SAVE], ['/a', STATUS], ['/a', GONE], ['/a', CELLED], ['/a', EMAIL], ['/b', P]], P };
  }

  test('round-trips every decision exactly and goes on deciding the same', () => {
    const { t, all, P } = richTally();
    assert.equal(t.isClear('/a', SAVE.slot), true);
    const j = t.toJSON();
    assert.deepEqual(JSON.parse(JSON.stringify(j)), j, 'plain JSON');
    assert.ok(Number.isInteger(j.v ?? j.version), 'the state is versioned');
    assert.ok(typeof j.h === 'string' && /^[0-9a-f]{64}$/.test(j.h), 'the state carries h, a sha256 hex');
    const u = createTally.fromJSON(JSON.parse(JSON.stringify(j)));
    for (const [p, e] of all) assert.equal(u.isClear(p, e.slot), t.isClear(p, e.slot), `${p} ${e.slot}`);
    assert.equal(u.cellCount(), t.cellCount());
    assert.equal(u.size(), t.size());
    const next = visit('/b', idOf('/b', 4), [P], { at: T0 + HOUR });
    const rt = t.observe(next);
    const ru = u.observe(structuredClone(next));
    assert.deepEqual(rt.promoted, [P.slot], 'the 5th instance promotes on the original');
    assert.deepEqual(ru, rt, 'and identically on the copy');
  });

  test('a changed field, a changed h or a missing h is refused TALLY_TAMPERED', () => {
    const { t } = richTally();
    const j = t.toJSON();
    assert.ok(typeof j.h === 'string' && /^[0-9a-f]{64}$/.test(j.h), 'the state carries h');
    createTally.fromJSON(JSON.parse(JSON.stringify(j))); // the untouched state loads
    expectCode(() => createTally.fromJSON(tamperLeaf(j)), 'TALLY_TAMPERED', null, 'a changed field');
    expectCode(() => createTally.fromJSON({ ...j, h: (j.h.startsWith('0') ? '1' : '0') + j.h.slice(1) }), 'TALLY_TAMPERED', null, 'a changed h');
    const { h: _h, ...noH } = j;
    expectCode(() => createTally.fromJSON(noH), 'TALLY_TAMPERED', null, 'no h');
  });
});

// Shape: cells: [[hash16, dayNumber], ...], day = floor(ms / day).
/** Stable canonical JSON (keys sorted at every depth), as tally.mjs computes its self-hash h. */
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
const withSelfHash = (body) => ({ ...body, h: createHash('sha256').update(canonicalJson(body)).digest('hex') });
const dayOf = (ms) => Math.floor(ms / DAY);

describe('m3 (D3.8): cells keep a day number, not a millisecond', () => {
  const D = dayOf(T0);
  const DAY0 = D * DAY;

  test('toJSON cells are [[hash16, dayNumber], ...]: no cell time finer than a day', () => {
    const t = createTally();
    const [a, b, c] = ['m3 a', 'm3 b', 'm3 c'].map(cellH);
    t.observe(visit('/list', idOf('/list', 0), [], { cells: [a, b], at: T0 + 1234 }));
    t.observe(visit('/list', idOf('/list', 1), [], { cells: [c], at: T0 + 3 * DAY + 777 }));
    const j = t.toJSON();
    assert.ok(Array.isArray(j.cells), 'cells is an array');
    assert.equal(j.cells.length, 3, 'one entry per cell');
    for (const e of j.cells) {
      assert.ok(Array.isArray(e) && e.length === 2, `a cell entry is [hash16, dayNumber]: ${JSON.stringify(e).slice(0, 80)}`);
      assert.match(String(e[0]), /^[0-9a-f]{16}$/, 'the first item is the 16-hex cell hash');
      assert.ok(Number.isSafeInteger(e[1]) && e[1] >= 0 && e[1] < 1e6, `the second item is a day number below 10^6, got ${e[1]}`);
    }
    const days = new Map(j.cells.map((e) => [e?.[0], e?.[1]]));
    assert.equal(days.get(a), dayOf(T0 + 1234));
    assert.equal(days.get(b), dayOf(T0 + 1234));
    assert.equal(days.get(c), dayOf(T0 + 3 * DAY + 777));
  });

  test('two cells seen at different milliseconds of one day serialise identically in time', () => {
    const a = cellH('m3 same day');
    const t1 = createTally();
    const t2 = createTally();
    t1.observe(visit('/list', idOf('/list', 0), [], { cells: [a], at: DAY0 + 1000 }));
    t2.observe(visit('/list', idOf('/list', 0), [], { cells: [a], at: DAY0 + 20 * HOUR + 4321 }));
    assert.deepEqual(t1.toJSON().cells, t2.toJSON().cells, 'the cell part of the state carries no time finer than the day');
    const t = createTally();
    const [x, y] = [cellH('m3 x'), cellH('m3 y')];
    t.observe(visit('/list', idOf('/list', 0), [], { cells: [x], at: DAY0 + 1000 }));
    t.observe(visit('/list', idOf('/list', 1), [], { cells: [y], at: DAY0 + 5 * HOUR }));
    const days = t.toJSON().cells.map((e) => (Array.isArray(e) ? e[1] : e));
    assert.equal(days.length, 2);
    assert.equal(days[0], days[1], 'both cells carry the same day');
  });

  test('age counts whole days: a cell of day D is kept while now\'s day - D <= 30, also after a save and load', () => {
    const a = cellH('m3 late cell');
    const late = DAY0 + 23 * HOUR;
    const t = createTally();
    t.observe(visit('/list', idOf('/list', 0), [], { cells: [a], at: late }));
    const u = createTally.fromJSON(JSON.parse(JSON.stringify(t.toJSON())));
    for (const [name, x] of [['the tally', t], ['the reloaded tally', u]]) {
      assert.deepEqual(x.age((D + 30) * DAY + 23 * HOUR + MIN), { cellsRemoved: 0, slotsRemoved: 0 },
        `${name}: day D+30, later in the day than the cell was seen: kept (30 whole days)`);
      assert.equal(x.cellCount(), 1);
      assert.deepEqual(x.age((D + 31) * DAY), { cellsRemoved: 1, slotsRemoved: 0 }, `${name}: day D+31: removed`);
      assert.equal(x.cellCount(), 0);
    }
  });

  test('fromJSON of the old millisecond form is refused TALLY_TAMPERED', () => {
    const v = createTally().toJSON().v;
    const h = cellH('m3 old');
    const oldRuns = withSelfHash({ v, patterns: [], slots: [], cells: [[T0 + 123, [h]]] });
    expectCode(() => createTally.fromJSON(oldRuns), 'TALLY_TAMPERED', null, 'the old [[ms, [hash, ...]], ...] form');
    const msPairs = withSelfHash({ v, patterns: [], slots: [], cells: [[h, T0 + 123]] });
    expectCode(() => createTally.fromJSON(msPairs), 'TALLY_TAMPERED', null, 'a millisecond in the [hash, day] form');
  });
});

describe('rule 9: order of slots and cells within a visit does not matter', () => {
  test('the same visits with slots and cells in other orders give the same decisions', () => {
    const STATUS = el('columnheader', 'table', 'Status');
    const OPEN = el('button', 'row', 'Open');
    const URGENT = el('option', 'priority', 'Urgent');
    const EMAIL = el('link', 'header', 'a@b.example');
    const TAG = el('link', 'tags', 'Tenant Gold');
    const CHIP = el('button', 'assignee', 'Jane Doe');
    const ALL = [SAVE, STATUS, OPEN, URGENT, EMAIL, TAG, CHIP];
    const visits = [];
    for (let i = 0; i < 7; i++) {
      const slots = [SAVE, STATUS, { ...OPEN, rowCount: 3, inRows: 3 }, URGENT, { ...EMAIL, content: true }];
      if (i < 2) slots.push(TAG);
      if (i !== 5) slots.push(CHIP);
      const cells = [URGENT.cellHash, cellH(`row ${i} a`), cellH(`row ${i} b`)];
      if (i === 6) cells.push(STATUS.cellHash);
      visits.push(visit('/tickets', idOf('/tickets', i), slots, { cells, at: T0 + i * MIN }));
    }
    const rotate = (a, k) => a.map((_, j) => a[(j + k) % a.length]);
    const orders = [
      (v) => v,
      (v, i) => ({ ...v, slots: [...v.slots].reverse(), cells: [...v.cells].reverse() }),
      (v, i) => ({ ...v, slots: rotate(v.slots, i + 1), cells: rotate(v.cells, i + 2) }),
    ];
    const runs = orders.map((order) => {
      const t = createTally();
      const results = visits.map((v, i) => {
        const r = t.observe(order(structuredClone(v), i));
        return { clear: sorted(r.clear), promoted: sorted(r.promoted), retired: sorted(r.retired) };
      });
      return { results, finals: ALL.map((e) => t.isClear('/tickets', e.slot)) };
    });
    const [a] = runs;
    assert.deepEqual(a.results[4].promoted, sorted([SAVE.slot, STATUS.slot, OPEN.slot, CHIP.slot]));
    assert.deepEqual(a.results[5].retired, [CHIP.slot], 'the chip misses instance 6');
    assert.deepEqual(a.results[6].retired, [STATUS.slot], 'Status becomes a cell on instance 7');
    assert.deepEqual(a.results[6].clear, sorted([SAVE.slot, OPEN.slot]));
    for (const r of runs.slice(1)) assert.deepEqual(r, a);
  });
});

describe('rule 10: patterns do not interfere', () => {
  test('instances, misses and decisions are per pattern', () => {
    const t = createTally();
    // The same instance id strings on both patterns are still different instances.
    for (let i = 0; i < 3; i++) t.observe(visit('/a/:id', `i${i}`, [SAVE], { at: T0 + i * MIN }));
    for (let i = 0; i < 2; i++) t.observe(visit('/b/:id', `i${i}`, [SAVE], { at: T0 + (10 + i) * MIN }));
    assert.equal(t.isClear('/a/:id', SAVE.slot), false, '3 + 2 instances are not 5 of one pattern');
    assert.equal(t.isClear('/b/:id', SAVE.slot), false);
    for (let i = 3; i < 5; i++) t.observe(visit('/a/:id', `i${i}`, [SAVE], { at: T0 + (20 + i) * MIN }));
    assert.equal(t.isClear('/a/:id', SAVE.slot), true);
    assert.equal(t.isClear('/b/:id', SAVE.slot), false);
    const rb = t.observe(visit('/b/:id', 'i2', [], { at: T0 + 30 * MIN }));
    assert.deepEqual(rb.retired, [], 'a miss on /b retires nothing on /a');
    assert.ok(!rb.clear.includes(SAVE.slot), 'clear lists this pattern only');
    assert.equal(t.isClear('/a/:id', SAVE.slot), true);
  });
});

describe('persistence: saveTally / loadTally', () => {
  test('save then load: atomic temp+rename, file 0600 in a 0700 folder whatever the umask, decisions kept', () => {
    const home = freshHome();
    const file = tallyFileOf(home);
    mkdirSync(dirname(file), { mode: 0o755 });
    chmodSync(dirname(file), 0o755);
    const t = createTally();
    instances(t, '/p', 0, 5, () => [SAVE], { cellsOf: (i) => [cellH(`c${i}`)] });
    const old = process.umask(0o000);
    try { saveTally(file, t); } finally { process.umask(old); }
    assert.ok(existsSync(file), 'the tally file exists');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dirname(file)), [basename(file)], 'no temp file left behind');
    const ino = statSync(file).ino;
    t.observe(visit('/p', idOf('/p', 5), [SAVE], { at: T0 + HOUR }));
    saveTally(file, t);
    assert.notEqual(statSync(file).ino, ino, 'a save replaces the file by rename, never rewrites it in place');
    assert.deepEqual(readdirSync(dirname(file)), [basename(file)]);
    const { tally: u, existed } = loadTally(file);
    assert.equal(existed, true);
    assert.equal(u.isClear('/p', SAVE.slot), true);
    assert.equal(u.cellCount(), 5);
    assert.equal(u.size(), t.size());
  });

  test('a missing file gives a new empty tally with the options, existed false', () => {
    const home = freshHome();
    const file = tallyFileOf(home);
    const { tally, existed } = loadTally(file, { instancesNeeded: 3 });
    assert.equal(existed, false);
    assert.equal(tally.size(), 0);
    assert.equal(tally.cellCount(), 0);
    instances(tally, '/p', 0, 3, () => [SAVE]);
    assert.equal(tally.isClear('/p', SAVE.slot), true, 'the options reach the new tally');
    saveTally(file, tally);
    assert.equal(loadTally(file).existed, true);
  });

  test('a file whose h does not match, or that is not JSON, is refused TALLY_TAMPERED naming the file', () => {
    const home = freshHome();
    const file = tallyFileOf(home);
    const t = createTally();
    instances(t, '/p', 0, 5, () => [SAVE], { cellsOf: (i) => [cellH(`c${i}`)] });
    saveTally(file, t);
    const j = JSON.parse(readExisting(file));
    const put = (s) => writeFileSync(file, s, { mode: 0o600 });
    const esc = new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    put(JSON.stringify(tamperLeaf(j)));
    const e1 = expectCode(() => loadTally(file), 'TALLY_TAMPERED', esc, 'a changed field');
    assert.ok(e1 instanceof SiteStoreError);
    put(JSON.stringify({ ...j, h: '0'.repeat(64) }));
    expectCode(() => loadTally(file), 'TALLY_TAMPERED', esc, 'a changed h');
    put('{"v":1,"cells":[');
    expectCode(() => loadTally(file), 'TALLY_TAMPERED', esc, 'not JSON');
    put('');
    expectCode(() => loadTally(file), 'TALLY_TAMPERED', esc, 'an empty file');
  });

  test('a file over 4 MiB is refused TALLY_TOO_LARGE before it is read; exactly 4 MiB is read', () => {
    const home = freshHome();
    const file = tallyFileOf(home);
    mkdirSync(dirname(file), { mode: 0o700 });
    const esc = new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    writeFileSync(file, Buffer.alloc(MIB4 + 1, 0x7b), { mode: 0o600 });
    expectCode(() => loadTally(file), 'TALLY_TOO_LARGE', esc, 'over 4 MiB');
    writeFileSync(file, Buffer.alloc(MIB4, 0x7b), { mode: 0o600 });
    expectCode(() => loadTally(file), 'TALLY_TAMPERED', esc, 'exactly 4 MiB of garbage is read, then refused as not JSON');
  });

  test('a full tally (50,000 cells, 20,000 slots) saves under 4 MiB and loads back whole', () => {
    const home = freshHome();
    const file = tallyFileOf(home);
    const t = createTally();
    for (let v = 0; v < 50; v++) {
      const cells = [];
      for (let k = 0; k < 1000; k++) cells.push(cellH(`cell ${v * 1000 + k}`));
      t.observe(visit('/list', idOf('/list', v), [], { cells, at: T0 + v * MIN }));
    }
    const slots = [];
    for (let s = 0; s < 20_000; s++) slots.push(el('button', 'main', `label ${s}`));
    instances(t, '/detail/:id', 0, 5, () => slots, { at0: T0 + HOUR });
    assert.equal(t.cellCount(), 50_000);
    assert.equal(t.size(), 20_000);
    saveTally(file, t);
    assert.ok(existsSync(file), 'the tally file exists');
    const bytes = statSync(file).size;
    assert.ok(bytes < MIB4, `the full tally is ${bytes} bytes; it must stay under 4 MiB`);
    const { tally: u } = loadTally(file);
    assert.equal(u.cellCount(), 50_000);
    assert.equal(u.size(), 20_000);
    assert.equal(u.isClear('/detail/:id', slots[12_345].slot), true);
  });
});

// 'text' | 'segment' | 'pattern', hash} (hashes only), added whenever observe retires a clear slot (on the visited
// pattern or elsewhere); it is persisted (covered by the self-hash) and removed only by clearPending(items), which the
// page reader calls after a purge succeeded. For a component, option, header or window-title slot the item is {kind:
// 'text', hash: <the slot's 64-hex text HMAC>}. M1b / m10: hasClearText(textHash) says whether some clear slot, in any
// pattern, ends with that text HMAC. Sabotage map: pending not persisted (or outside h), clearPending clearing
// everything, pending holding a slot key.
const PENDING_KINDS = new Set(['text', 'segment', 'pattern']);
function pendingOf(t, label = 'pending') {
  assert.equal(typeof t?.pending, 'function', 'tally.pending() must exist');
  const p = t.pending();
  assert.ok(Array.isArray(p), `${label}: pending() returns an array`);
  for (const it of p) {
    assert.deepEqual(Object.keys(it ?? {}).sort(), ['hash', 'kind'], `${label}: an item is {kind, hash} and nothing else`);
    assert.ok(PENDING_KINDS.has(it.kind), `${label}: kind is text, segment or pattern, got ${JSON.stringify(it.kind)}`);
    assert.match(String(it.hash), /^[0-9a-f]{64}$/, `${label}: hash is 64 hex`);
  }
  return p;
}
const hasItem = (p, kind, hash) => p.some((x) => x?.kind === kind && x?.hash === hash);
function clearPendingOf(t) {
  assert.equal(typeof t?.clearPending, 'function', 'tally.clearPending(items) must exist');
  return (items) => t.clearPending(items);
}

describe('M2b pending purges: kept by the tally until the store purged them', () => {
  const WREN = el('text', 'window', 'Wren Oxley');
  const OTHER = el('heading', 'window', 'Ticket');

  /** Save and Wren clear on /t/:id; then Wren shows as a cell on /team (retired elsewhere). */
  function retiredByCell() {
    const t = createTally();
    instances(t, '/t/:id', 0, 5, () => [SAVE, WREN, OTHER]);
    assert.equal(t.isClear('/t/:id', WREN.slot), true, 'precondition: Wren is clear');
    const before = pendingOf(t, 'before');
    t.observe(visit('/team', idOf('/team', 0), [], { cells: [WREN.cellHash], at: T0 + HOUR }));
    return { t, before };
  }

  test('nothing is pending until a clear slot is retired; a retirement elsewhere (a cell) is pending as {text, hash}', () => {
    const { t, before } = retiredByCell();
    assert.deepEqual(before, [], 'nothing pending while nothing was retired');
    const p = pendingOf(t, 'after the cell');
    assert.deepEqual(p, [{ kind: 'text', hash: textH('Wren Oxley') }], 'exactly the retired text, by its text HMAC');
    assert.ok(!JSON.stringify(p).includes('Wren'), 'no raw text');
  });

  test('a clear text missing on a new instance of its own pattern is pending too', () => {
    const t = createTally();
    instances(t, '/t/:id', 0, 5, () => [SAVE, OTHER]);
    const [missed] = instances(t, '/t/:id', 5, 1, () => [OTHER]);
    assert.deepEqual(missed.retired, [SAVE.slot], 'precondition: Save is retired in that call');
    assert.ok(hasItem(pendingOf(t), 'text', textH('Save')), 'the missed text is pending');
  });

  test('pending() returns a copy: changing it changes nothing in the tally', () => {
    const { t } = retiredByCell();
    const p = pendingOf(t);
    p.length = 0;
    p.push({ kind: 'text', hash: '0'.repeat(64) });
    assert.deepEqual(pendingOf(t), [{ kind: 'text', hash: textH('Wren Oxley') }]);
  });

  test('pending stays over later visits until clearPending(items) removes exactly the items given', () => {
    const { t } = retiredByCell();
    instances(t, '/t/:id', 5, 3, () => [SAVE, OTHER, WREN]);
    instances(t, '/t/:id', 8, 1, () => [WREN, OTHER]); // Save missed: a second item
    const p = pendingOf(t);
    assert.ok(hasItem(p, 'text', textH('Wren Oxley')) && hasItem(p, 'text', textH('Save')), 'both retirements pending');
    const clear = clearPendingOf(t);
    clear([]);
    assert.equal(pendingOf(t).length, p.length, 'clearPending([]) removes nothing');
    clear([{ kind: 'text', hash: textH('Wren Oxley') }]);
    assert.deepEqual(pendingOf(t), [{ kind: 'text', hash: textH('Save') }], 'only the item given is removed');
    clear(pendingOf(t));
    assert.deepEqual(pendingOf(t), []);
  });

  test('pending is persisted under the self-hash: round-trips, a changed list or a raw text in it is TALLY_TAMPERED', () => {
    const { t } = retiredByCell();
    const hash = textH('Wren Oxley');
    const j = t.toJSON();
    const u = createTally.fromJSON(JSON.parse(JSON.stringify(j)));
    assert.deepEqual(pendingOf(u, 'fromJSON'), pendingOf(t), 'fromJSON keeps the pending list');
    const k = Object.keys(j).find((key) => key !== 'h' && Array.isArray(j[key])
      && j[key].some((x) => x !== null && typeof x === 'object' && !Array.isArray(x) && x.hash === hash));
    assert.ok(k, 'the state carries the pending items as {kind, hash} objects in a top-level list');
    expectCode(() => createTally.fromJSON({ ...j, [k]: [] }), 'TALLY_TAMPERED', null, 'pending emptied, h kept');
    const { h: _h, ...body } = j;
    expectCode(() => createTally.fromJSON(withSelfHash({ ...body, [k]: [{ kind: 'text', hash: 'Wren Oxley' }] })),
      'TALLY_TAMPERED', null, 'a raw text in place of a hash, h recomputed');
    expectCode(() => createTally.fromJSON(withSelfHash({ ...body, [k]: [{ kind: 'name', hash }] })),
      'TALLY_TAMPERED', null, 'an unknown kind, h recomputed');
    expectCode(() => createTally.fromJSON(withSelfHash({ ...body, [k]: [{ kind: 'text', hash, text: 'Wren Oxley' }] })),
      'TALLY_TAMPERED', null, 'an item with another property, h recomputed');

    const home = freshHome();
    const file = tallyFileOf(home);
    saveTally(file, t);
    assert.ok(!readExisting(file).includes('Wren'), 'the file holds no raw text');
    const { tally: v } = loadTally(file);
    assert.deepEqual(pendingOf(v, 'loadTally'), pendingOf(t));
    clearPendingOf(v)(pendingOf(v));
    saveTally(file, v);
    assert.deepEqual(pendingOf(loadTally(file).tally, 'after clear + save'), [], 'a cleared list stays cleared on disk');
  });
});

describe('M1b / m10 hasClearText: some clear slot, in any pattern, ends with that text HMAC', () => {
  test('clear texts are known by their text HMAC; counting, blocked, retired and unknown texts are not', () => {
    const t = createTally();
    assert.equal(typeof t.hasClearText, 'function', 'tally.hasClearText(textHash) must exist');
    const ARCHIVE = el('link', 'nav', 'archive');
    const PARTIAL = el('button', 'form', 'Partial');
    const WREN = el('text', 'window', 'Wren Oxley');
    const EMAIL = el('link', 'header', 'a@b.example');
    instances(t, '/a', 0, 5, () => [ARCHIVE, WREN, { ...EMAIL, content: true }]);
    instances(t, '/b', 0, 4, () => [PARTIAL]);
    assert.equal(t.hasClearText(textH('archive')), true, 'clear on /a');
    assert.equal(t.hasClearText(textH('Partial')), false, '4 instances: still counting');
    assert.equal(t.hasClearText(textH('a@b.example')), false, 'content: never clear');
    assert.equal(t.hasClearText(textH('never seen')), false, 'unknown');
    assert.equal(t.hasClearText(textH('Wren Oxley')), true);
    t.observe(visit('/team', idOf('/team', 0), [], { cells: [WREN.cellHash], at: T0 + HOUR }));
    assert.equal(t.hasClearText(textH('Wren Oxley')), false, 'retired by a cell: no longer clear');
    const u = createTally.fromJSON(JSON.parse(JSON.stringify(t.toJSON())));
    assert.equal(u.hasClearText(textH('archive')), true, 'the same after a round-trip');
    assert.equal(u.hasClearText(textH('Wren Oxley')), false);
  });
});
