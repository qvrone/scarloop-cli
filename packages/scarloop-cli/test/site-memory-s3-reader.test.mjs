// The site memory exists so the AI reasons correctly about a site from what code saw there: a navigation menu is the
// site's structure (its labels may become clear, like any button), while a list of people is the site's data (every
// name a cell, never clear); and `struct_fp` says "the same page again" whatever records the page shows today, so a
// stored path can check it is on the page it expects before each hop. Zero model, zero network, temp homes only
// (temp-root.mjs). Hashes are computed HERE from a fixed device key.
//
// Sabotage map (each must turn a test red):
//  - nav labels still counted as cells / row items           -> N1 (clear after 5, cell set), N2, N3
//  - every named node under any list taken as structure       -> N2 (data list stays hashed, its names are cells)
//  - landmark check only on the direct parent                 -> N1 (nested under group/generic), menu/menubar/tablist
//  - the cell cross-check (C7) skipped for nav labels         -> N3
//  - a table inside a landmark loses its cells                -> N4
//  - struct_fp over clear text instead of the HMAC            -> F2 (promotion keeps struct_fp)
//  - struct_fp including row items (or one part per row)      -> F1 (rows and row counts change, row items are names)
//  - struct_fp not depending on the column header             -> F3
//  - struct_fp ignoring buttons / origin                       -> F4, F5, F6
//  - struct_fp depending on node order                         -> F7
//  - struct_fp over record values or the window title          -> F8
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { hashText, siteSubkey } from '../src/site-memory/subkey.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { createTally } from '../src/site-memory/tally.mjs';
import { ORIGIN, SITE, makeCorpus, node, snapshot } from './fixtures/site-memory/corpus.mjs';

const T0 = 1_764_000_000_000;
const DK = Buffer.alloc(32, 7);
const KID = 'a55b0000c0ffee01';
const HEX64 = /^[0-9a-f]{64}$/;
const SHOP = 'shop.example';
const SHOP_ORIGIN = 'https://shop.example';
const LANDMARKS = ['navigation', 'menu', 'menubar', 'tablist'];

// ---- hashing, computed independently of the reader ----
const subOf = (site = SITE) => siteSubkey(DK, site);
const H = (t, site = SITE) => hashText(subOf(site), 'text', t);
const cellH = (t, site = SITE) => hashText(subOf(site), 'cell', t).slice(0, 16);

// ---- reader helpers (the style of site-memory-s1b-reader.test.mjs) ----
function fixedReader() {
  const tally = createTally({ instancesNeeded: 5 });
  const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID, tally, now: () => T0, instancesNeeded: 5 });
  return { reader, tally };
}
function session(reader, site = SITE) {
  let seq = 0;
  return (snap) => {
    seq += 1;
    return reader.read(snap, { site, runId: `run-${seq}`, auditSeq: seq, at: T0 + seq * 1000 });
  };
}
const factsOf = (out) => (Array.isArray(out?.facts) ? out.facts : []);
const ofKind = (facts, kind) => facts.filter((f) => f?.kind === kind);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const has = (facts, kind, args) => facts.some((f) => f?.kind === kind && same(f.args, args));
/** The id of the component of this role whose name hashes to H(name), found by its hash (not by a computed id). */
const compId = (facts, role, name, site) => ofKind(facts, 'component').find((f) => f.args?.[2] === role && f.args?.[3] === H(name, site))?.args?.[1];
/** Whether `name` is kept in clear on a component of `role` in this read. */
function clearOn(facts, role, name, site) {
  const c = compId(facts, role, name, site);
  return c !== undefined && has(facts, 'component_text', [c, name]);
}
/** The tally's site-wide cell set (toJSON cells are [[hash16, day], ...]). */
function cellSet(tally) {
  const j = tally?.toJSON?.();
  return new Set(Array.isArray(j?.cells) ? j.cells.map((c) => (Array.isArray(c) ? c[0] : c)) : []);
}
const fpOf = (out) => ofKind(factsOf(out), 'struct_fp')[0]?.args?.[1];

// ---- navigation fixtures ----
const NAV = ['Tickets', 'Settings', 'Billing'];
/** A navigation menu built as a list of links: landmark > [group > generic >] list > listitem > link. */
function navMenu(landmark, labels = NAV, { nested = false } = {}) {
  const list = node('list', '', labels.map((l) => node('listitem', '', [node('link', l, [], { attrs: { href: `/${l.toLowerCase()}` } })])));
  return node(landmark, 'Main', [nested ? node('group', '', [node('generic', '', [list])]) : list]);
}
/** Order page i on the shop: a nav menu, a heading and a button; extra nodes after them. */
const orderPage = (i, nav, extra = []) => snapshot(`/orders/${70001 + i}`, 'Order | Shop', [
  nav, node('heading', 'Order'), node('button', 'Print'), ...extra,
], SHOP_ORIGIN);
/** A plain list of people: listitems under no landmark, each with a link carrying a person's name. */
const peopleList = (names) => node('list', 'Contacts', names.map((n, k) => node('listitem', '', [
  node('link', n, [], { attrs: { href: `/contacts/c${k}` } }),
])));

// =====================================================================================================================
// m8 navigation landmarks: named nodes under navigation / menu / menubar / tablist are structure, not cells.
describe('m8 navigation landmarks are structure, not data', () => {
  test('N1 a navigation menu built as a list: its labels are not cells and go clear after 5 instances, not before', () => {
    const { reader, tally } = fixedReader();
    const go = session(reader, SHOP);
    const outs = [0, 1, 2, 3, 4].map((i) => go(orderPage(i, navMenu('navigation'))));
    const cells = cellSet(tally);
    for (const l of NAV) {
      assert.ok(compId(factsOf(outs[4]), 'link', l, SHOP), `the nav link ${l} is a component`);
      assert.ok(!cells.has(cellH(l, SHOP)), `the nav label ${l} is not in the tally's cell set`);
      assert.ok(!clearOn(factsOf(outs[3]), 'link', l, SHOP), `${l} is not clear after only 4 instances`);
      assert.ok(clearOn(factsOf(outs[4]), 'link', l, SHOP), `${l} is clear (component_text) after 5 instances, like a button`);
    }
    assert.ok(clearOn(factsOf(outs[4]), 'button', 'Print', SHOP), 'the control: Print is clear after 5 instances');
  });

  for (const landmark of LANDMARKS) {
    test(`N1 a list menu nested at depth under ${landmark}: labels clear after 5 instances, never cells`, () => {
      const { reader, tally } = fixedReader();
      const go = session(reader, SHOP);
      const labels = ['Overview', 'Reports', 'Team'];
      let out;
      for (let i = 0; i < 5; i += 1) out = go(orderPage(i, navMenu(landmark, labels, { nested: true })));
      const cells = cellSet(tally);
      for (const l of labels) {
        assert.ok(!cells.has(cellH(l, SHOP)), `${landmark}: ${l} is not a cell`);
        assert.ok(clearOn(factsOf(out), 'link', l, SHOP), `${landmark}: ${l} is clear after 5 instances`);
      }
    });
  }

  test('N2 a plain list of data (no landmark) still counts every named node as a cell and stays hashed', () => {
    const C = makeCorpus('A', 51);
    const people = C.customers.slice(0, 4).map((c) => c.name);
    const { reader, tally } = fixedReader();
    const go = session(reader, SHOP);
    const outs = [];
    for (let i = 0; i < 7; i += 1) outs.push(go(orderPage(i, navMenu('navigation'), [peopleList(people)])));
    const cells = cellSet(tally);
    for (const p of people) {
      assert.ok(cells.has(cellH(p, SHOP)), `the person ${p} in a plain list is a cell`);
      assert.ok(compId(factsOf(outs[6]), 'link', p, SHOP), `the person's link is still a component (hashed)`);
      for (const out of outs) {
        const texts = ofKind(factsOf(out), 'component_text').map((f) => f.args?.[1]);
        assert.ok(!texts.includes(p), `the person ${p} is never clear`);
      }
    }
    // The same page's nav labels, read alongside the data list, are not cells and go clear.
    for (const l of NAV) {
      assert.ok(!cells.has(cellH(l, SHOP)), `the nav label ${l} beside a data list is not a cell`);
      assert.ok(clearOn(factsOf(outs[6]), 'link', l, SHOP), `the nav label ${l} is clear beside a data list`);
    }
  });

  test('N3 a nav label equal to a data cell elsewhere is retired by the cell cross-check (C7): clear -> hashed', () => {
    const { reader, tally } = fixedReader();
    const go = session(reader, SHOP);
    let out;
    for (let i = 0; i < 5; i += 1) out = go(orderPage(i, navMenu('navigation')));
    assert.ok(clearOn(factsOf(out), 'link', 'Billing', SHOP), 'Billing is clear after 5 orders');
    assert.ok(clearOn(factsOf(out), 'link', 'Tickets', SHOP), 'Tickets is clear after 5 orders');
    const customers = go(snapshot('/customers', 'Customers | Shop', [node('table', 'Customers', [
      node('row', '', [node('columnheader', 'Customer')]),
      node('row', '', [node('cell', 'Billing')]),
      node('row', '', [node('cell', 'Zaorv Quel')]),
      node('row', '', [node('cell', 'Zabrel Dra')]),
    ])], SHOP_ORIGIN));
    assert.ok(cellSet(tally).has(cellH('Billing', SHOP)), 'the customer named Billing is a cell');
    const retired = Array.isArray(customers?.retired) ? customers.retired : [];
    assert.ok(retired.some((r) => r?.reason === 'cell'), 'the read that saw the cell retired a clear text (reason cell)');
    for (let i = 5; i < 8; i += 1) {
      out = go(orderPage(i, navMenu('navigation')));
      const F = factsOf(out);
      assert.ok(compId(F, 'link', 'Billing', SHOP), `order ${i + 1}: the Billing link is still a component, hashed`);
      assert.ok(!clearOn(F, 'link', 'Billing', SHOP), `order ${i + 1}: Billing is hashed for good`);
      assert.ok(clearOn(F, 'link', 'Tickets', SHOP), `order ${i + 1}: Tickets is unaffected`);
      assert.ok(clearOn(F, 'link', 'Settings', SHOP), `order ${i + 1}: Settings is unaffected`);
    }
  });

  test('N4 a table inside a navigation landmark still has cells (cells and row items of a table are always cells)', () => {
    const C = makeCorpus('B', 52);
    const leads = C.people.slice(0, 3);
    const teams = C.pivotTeams.slice(0, 3);
    const { reader, tally } = fixedReader();
    const out = session(reader, SHOP)(snapshot('/reports', 'Reports | Shop', [
      node('navigation', 'Main', [node('table', 'Teams', [
        node('row', '', [node('columnheader', 'Team'), node('columnheader', 'Lead')]),
        ...teams.map((t, k) => node('row', '', [
          node('cell', t),
          node('cell', '', [node('link', leads[k], [], { attrs: { href: `/people/p${k}` } })]),
        ])),
      ])]),
    ], SHOP_ORIGIN));
    const F = factsOf(out);
    assert.equal(ofKind(F, 'table').length, 1, 'the table under the landmark is read');
    const cells = cellSet(tally);
    for (const t of teams) assert.ok(cells.has(cellH(t, SHOP)), `the table cell ${t} under a navigation landmark is a cell`);
    for (const p of leads) assert.ok(cells.has(cellH(p, SHOP)), `the row item ${p} (a link in a table row) is a cell`);
  });
});

// =====================================================================================================================
// T8 struct_fp (D11, [R2-m3]): HMAC over origin, path pattern and the set of (role, name HMAC) of elements that are not
// row items; row items are one slot. Computed over HMACs whether clear or not.
describe('T8 struct_fp: the same page whatever its records', () => {
  const C = makeCorpus('A', 61);
  const names = C.customers.map((c) => c.name);
  /**
   * List page visit i: a heading, two buttons, a table whose rows (count and texts) change per visit with a link per
   * row carrying a person's name (a row item), and a "Recent" list of people links whose count changes too.
   */
  function listPage(i, { origin = ORIGIN, header = 'Owner', button = 'New ticket', extraButton = false, reverse = false } = {}) {
    const n = 3 + ((i * 2) % 5);
    const rows = Array.from({ length: n }, (_, k) => C.tickets[(i * 4 + k) % C.tickets.length]);
    const owners = Array.from({ length: n }, (_, k) => names[(i * 3 + k) % names.length]);
    const bodyRows = rows.map((t, k) => node('row', '', [
      node('cell', t.subject),
      node('cell', '', [node('link', owners[k], [], { attrs: { href: `/people/p${(i * 3 + k) % names.length}` } })]),
    ]));
    const recent = Array.from({ length: 2 + (i % 3) }, (_, k) => names[(i + 5 + k) % names.length]);
    const recentItems = recent.map((p, k) => node('listitem', '', [node('link', p, [], { attrs: { href: `/people/r${k}` } })]));
    const kids = [
      node('heading', 'Tickets'),
      node('button', button, [], { attrs: { testid: 'new-ticket' } }),
      node('button', 'Refresh'),
      ...(extraButton ? [node('button', 'Export')] : []),
      node('table', 'Tickets', [
        node('row', '', [node('columnheader', 'Subject'), node('columnheader', header)]),
        ...(reverse ? [...bodyRows].reverse() : bodyRows),
      ]),
      node('list', 'Recent', reverse ? [...recentItems].reverse() : recentItems),
    ];
    // The window title carries a record value (a person), as a real tab title often does.
    return snapshot('/tickets', `Tickets - ${owners[0]}`, reverse ? kids.reverse() : kids, origin);
  }
  const fpOfFresh = (snap, site = SITE) => fpOf(session(fixedReader().reader, site)(snap));

  test('F1 rows that change (texts and counts, with row-item names) keep struct_fp', () => {
    const { reader } = fixedReader();
    const go = session(reader);
    const fps = [0, 1, 2, 3, 4, 5, 6].map((i) => fpOf(go(listPage(i))));
    assert.match(String(fps[0]), HEX64, 'struct_fp is 64 hex');
    for (let i = 1; i < fps.length; i += 1) assert.equal(fps[i], fps[0], `visit ${i + 1} (other rows, other row count) keeps struct_fp`);
  });

  test('F2 promoting a text to clear leaves struct_fp identical to the hashed-only read', () => {
    const { reader } = fixedReader();
    const go = session(reader);
    const outs = [0, 1, 2, 3, 4, 5].map((i) => go(listPage(i)));
    const F3 = factsOf(outs[3]);
    const F5 = factsOf(outs[5]);
    assert.ok(!clearOn(F3, 'button', 'New ticket'), 'visit 4: New ticket is still hashed');
    assert.ok(clearOn(F5, 'button', 'New ticket'), 'visit 6: New ticket is clear (the promotion happened)');
    assert.ok(clearOn(F5, 'heading', 'Tickets'), 'visit 6: the heading is clear too');
    assert.match(String(fpOf(outs[3])), HEX64);
    assert.equal(fpOf(outs[5]), fpOf(outs[3]), 'struct_fp is over name HMACs whether clear or not');
    // And the same read on a fresh reader (nothing clear) gives the same struct_fp as the promoted read.
    assert.equal(fpOfFresh(listPage(5)), fpOf(outs[5]), 'hashed-only read of the same page has the same struct_fp');
  });

  test('F3 a renamed column header changes struct_fp', () => {
    const a = fpOfFresh(listPage(0));
    const b = fpOfFresh(listPage(0, { header: 'Agent' }));
    assert.match(String(a), HEX64);
    assert.match(String(b), HEX64);
    assert.notEqual(b, a, 'Owner -> Agent changes struct_fp');
  });

  test('F4 a renamed button changes struct_fp', () => {
    const a = fpOfFresh(listPage(0));
    const b = fpOfFresh(listPage(0, { button: 'Create ticket' }));
    assert.match(String(b), HEX64);
    assert.notEqual(b, a, 'New ticket -> Create ticket changes struct_fp');
  });

  test('F5 an extra button changes struct_fp', () => {
    const a = fpOfFresh(listPage(0));
    const b = fpOfFresh(listPage(0, { extraButton: true }));
    assert.match(String(b), HEX64);
    assert.notEqual(b, a, 'one more button (Export) changes struct_fp');
  });

  test('F6 the same page on another origin (same site key, http) changes struct_fp', () => {
    const a = fpOfFresh(listPage(0));
    const b = fpOfFresh(listPage(0, { origin: 'http://desk.example' }));
    assert.match(String(b), HEX64, 'the http page is read under the same site');
    assert.notEqual(b, a, 'the origin is part of struct_fp');
  });

  test('F7 struct_fp does not depend on the order of the nodes', () => {
    const a = fpOfFresh(listPage(2));
    const b = fpOfFresh(listPage(2, { reverse: true }));
    assert.match(String(a), HEX64);
    assert.equal(b, a, 'the same elements in another order keep struct_fp');
  });

  test('F8 a single-record page keeps its struct_fp across visits with different record text', () => {
    // The settings record of person i: typed values, checked state, the selected option and the tab title change.
    const settings = (i) => snapshot('/settings', `Settings - ${C.people[i]}`, [
      node('heading', 'Settings'),
      node('form', 'Profile', [
        node('textbox', 'Display name', [], { attrs: { id: 'display-name', name: 'display_name' }, value: C.people[i] }),
        node('textbox', 'Email', [], { attrs: { type: 'email', name: 'email' }, value: C.customers[i].email }),
        node('checkbox', 'Email alerts', [], { attrs: { name: 'alerts' }, checked: i % 2 === 0 }),
        node('combobox', 'Language', [node('option', 'English', [], i % 2 === 0 ? { selected: true } : {}),
          node('option', 'Deutsch', [], i % 2 === 1 ? { selected: true } : {})], { attrs: { name: 'lang' } }),
        node('button', 'Save', [], { attrs: { testid: 'settings-save' } }),
      ]),
    ]);
    const { reader } = fixedReader();
    const go = session(reader);
    const fps = [0, 1, 2, 3].map((i) => fpOf(go(settings(i))));
    assert.match(String(fps[0]), HEX64);
    for (let i = 1; i < fps.length; i += 1) assert.equal(fps[i], fps[0], `record ${i + 1} keeps the settings page's struct_fp`);
  });
});
