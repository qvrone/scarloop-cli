// tests: the page reader and the text classes. The site memory exists so the AI reasons correctly about a site from
// what code saw there; these tests pin that the reader turns recorded snapshots into the right typed facts, and that
// what it keeps in clear is only what never changes and is never in the data: no name, email, cell, typed value,
// aria-label, title or window-title part of a record. Zero model, zero network.
//
// Pins this file makes for the build round (decided API in the S1b brief, spelled out where the brief left a choice):
//  - hashes: H(t) = hashText(siteSubkey(deviceKey, site), 'text', t); computed HERE from a fixed device key, never
//    copied from the reader.
//  - component id: C = 'c' + first 12 hex of H(role + '|' + container + '|' + H(name)), container = the role of the
//    node's PARENT ('window' for children of the root, 'form' inside a form, 'row', 'listitem', ...).
//  - components: button, link, textbox, searchbox, combobox, checkbox, radio, heading, text (not cells, not options).
//  - locator kinds and ranks: testid 1, id 2, name 3, for 4; the hash is H(attribute value).
//  - page ref: origin + path pattern when clear; else origin + '/:h' + 16 letters a-p, one per hex nibble of
//    H(path pattern) (the pattern starts with '/', e.g. '/settings', '/tickets/new', '/tickets/:id').
//  - column index I is the 0-based column position.
//  - a window-title part kept in clear is component(P, C, 'window', H(part)) + component_text(C, part).
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { FACT_KINDS, factProblem, makeFact } from '../src/site-memory/facts.mjs';
import { hashText, siteSubkey } from '../src/site-memory/subkey.mjs';
import { openSiteMemory } from '../src/site-memory/store.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { contentClass, jsonKeyVariance } from '../src/site-memory/text-class.mjs';
import {
  CHIP_MISSING_ON, LIST_HEADERS, ORIGIN, PRIORITIES, SITE, countNodes, makeCorpus, node, snapshot,
} from './fixtures/site-memory/corpus.mjs';

// tally.mjs is written by another builder and may not exist yet: a missing module must fail tests by assertion,
// never by an import error, so it is loaded here and checked where it is needed.
const tallyMod = await import('../src/site-memory/tally.mjs').catch(() => null);

const T0 = 1_764_000_000_000;
const DAY = 86_400_000;
const WS = 'ws1';
const DK = Buffer.alloc(32, 7);
const KID = 'a55b0000c0ffee01';
const HEX64 = /^[0-9a-f]{64}$/;
const SHOP = 'shop.example';
const SHOP_ORIGIN = 'https://shop.example';
const READER_KINDS = new Set(['page', 'struct_fp', 'component', 'component_text', 'locator', 'form', 'field', 'option_hash',
  'options_count', 'option', 'table', 'column', 'key_col']);
// The reader also runs the link classifier, so `link_safe_at` is the one link-related kind it may emit; the legacy
// `link_safe` never. Edges, links, link params, live edges, session state and asset builds stay out. (LINK_SAFE_KIND
// below is the legacy name, kept for other uses.)
const LINK_SAFE_KIND = 'link_safe';
const LATER_KINDS = ['edge', 'link', 'link_param', 'live_edge', 'session_state', 'asset_build'];

// ---- hashing, computed independently of the reader ----
const subOf = (site = SITE) => siteSubkey(DK, site);
const Hs = (sub, t) => hashText(sub, 'text', t);
const cellHs = (sub, t) => hashText(sub, 'cell', t).slice(0, 16);
const cidS = (sub, role, container, name) => 'c' + Hs(sub, `${role}|${container}|${Hs(sub, name)}`).slice(0, 12);
const H = (t, site = SITE) => Hs(subOf(site), t);
const cid = (role, container, name, site = SITE) => cidS(subOf(site), role, container, name);
const letters = (hex) => [...hex.slice(0, 16)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const hashedRefS = (sub, pattern, origin = ORIGIN) => `${origin}/:h${letters(Hs(sub, pattern))}`;
const hashedRef = (pattern, origin = ORIGIN, site = SITE) => hashedRefS(subOf(site), pattern, origin);

// ---- reader helpers ----
const newTally = () => (typeof tallyMod?.createTally === 'function' ? tallyMod.createTally({ instancesNeeded: 5, now: () => T0 }) : null);

function fixedReader(tally = newTally()) {
  const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID, tally, now: () => T0, instancesNeeded: 5 });
  return { reader, tally };
}

/** Reads snapshots in order with increasing run ids, audit sequence numbers and times; records each ctx. */
function session(reader, site = SITE, t0 = T0) {
  let seq = 0;
  const go = (snap, extra = {}) => {
    seq += 1;
    const ctx = { site, runId: `run-${seq}`, auditSeq: seq, at: t0 + seq * 1000, ...extra };
    const out = reader.read(snap, ctx);
    go.log.push({ snap, ctx, out });
    return out;
  };
  go.log = [];
  return go;
}

const factsOf = (out) => (Array.isArray(out?.facts) ? out.facts : []);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const has = (facts, kind, args) => facts.some((f) => f.kind === kind && same(f.args, args));
const ofKind = (facts, kind) => facts.filter((f) => f.kind === kind);
function mustHave(facts, kind, args, why = '') {
  assert.ok(has(facts, kind, args), `expected ${kind}(${args.map((a) => JSON.stringify(a)).join(', ')}) ${why}; got kinds: ${[...new Set(facts.map((f) => f.kind))].join(', ') || 'none'}`);
}
function mustNotHave(facts, kind, args, why = '') {
  assert.ok(!has(facts, kind, args), `did not expect ${kind}(${args.map((a) => JSON.stringify(a)).join(', ')}) ${why}`);
}
const allArgs = (facts) => facts.flatMap((f) => f.args.map(String));
const clearTexts = (facts) => ofKind(facts, 'component_text').map((f) => f.args[1]);

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55r-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const openStore = (home) => openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: () => ({ status: 0, stderr: '' }), now: () => T0, allowUnsigned: true });
const siteFileOf = (home, site) => join(home, 'data', 'sites', WS, site + '.jsonl');
const tallyFileOf = (home, site) => join(home, 'data', 'sites', WS, site + '.tally.json');
/** Every file under the home except the device key (journals, temp files, locks, tally files). */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((p) => join(dir, p))
    .filter((p) => statSync(p).isFile() && basename(p) !== '.key');
}
function saveTallyIn(home, site, tally) {
  if (tally && typeof tallyMod?.saveTally === 'function') tallyMod.saveTally(tallyFileOf(home, site), tally);
}
function assertNoCanaryInFiles(home, canaries, label) {
  const files = filesUnder(home);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const c of canaries) {
      assert.ok(!text.includes(c), `${label}: canary ${JSON.stringify(c)} is readable in ${file}`);
    }
  }
  return files;
}
const uniq = (xs) => [...new Set(xs)];
/**
 * Stores one read the way a caller must: reader.commit(store, site, result) appends the facts and purges what the
 * read retired. Before commit exists, the plain append it replaces (so a missing commit shows up as a text still
 * readable, by assertion).
 */
function commitVia(reader, mem, site, out) {
  if (typeof reader?.commit === 'function') return reader.commit(mem, site, out);
  const f = factsOf(out);
  return f.length > 0 ? mem.append(site, f) : null;
}

// =====================================================================================================================
// T1 golden: each fact type from recorded snapshots, with hashes computed here.
describe('T1 golden facts from recorded snapshots', () => {
  let G;
  const golden = () => {
    if (G) return G;
    const C = makeCorpus('A', 11);
    const { reader } = fixedReader();
    const go = session(reader);
    const list = [0, 1, 2, 3, 4].map((i) => go(C.listVisit(i)));
    // Six tickets (the chip is missing on ticket 2, CHIP_MISSING_ON). `tickets` is a route word, so the page's roles
    // no longer split the path into shapes; the 5th ticket makes /tickets/:id clear.
    const detail = [0, 1, 2, 3, 4, 5].map((i) => go(C.detailVisit(i)));
    const settings = go(C.settingsVisit());
    const form = go(C.formVisit(0));
    G = { C, go, list, detail, settings, form };
    return G;
  };

  test('T1 list page: page, struct_fp, components, locators, options, table, columns, key_col', () => {
    const { list } = golden();
    const L = factsOf(list[4]);
    const L3 = factsOf(list[3]);
    const P = ORIGIN + '/tickets';
    mustHave(L, 'page', [SITE, P], 'on the 5th list visit with changed rows (pattern clear)');
    mustHave(L3, 'page', [SITE, hashedRef('/tickets')], 'on the 4th visit (pattern still hashed)');
    mustNotHave(L3, 'page', [SITE, P], 'before 5 instances');

    const fps = ofKind(L, 'struct_fp').filter((f) => f.args[0] === P);
    assert.equal(fps.length, 1, 'one struct_fp for the list page');
    assert.match(fps[0].args[1], HEX64);
    for (let i = 0; i < 4; i += 1) {
      const fp = ofKind(factsOf(list[i]), 'struct_fp');
      assert.equal(fp.length, 1, `visit ${i + 1} has one struct_fp`);
      assert.equal(fp[0].args[1], fps[0].args[1], `rows changed and a pattern was promoted, struct_fp kept (visit ${i + 1})`);
    }

    const Cn = cid('button', 'window', 'New ticket');
    mustHave(L, 'component', [P, Cn, 'button', H('New ticket')]);
    mustHave(L, 'locator', [Cn, 1, 'testid', H('new-ticket')]);
    mustHave(L, 'component_text', [Cn, 'New ticket'], 'after 5 instances');
    mustNotHave(L3, 'component_text', [Cn, 'New ticket'], 'after only 4 instances');
    mustHave(L, 'component', [P, cid('heading', 'window', 'Tickets'), 'heading', H('Tickets')]);

    const Cp = cid('combobox', 'window', 'Priority');
    mustHave(L, 'component', [P, Cp, 'combobox', H('Priority')]);
    mustHave(L, 'locator', [Cp, 2, 'id', H('filter-priority')]);
    mustHave(L, 'locator', [Cp, 3, 'name', H('priority')]);
    for (const p of PRIORITIES) mustHave(L, 'option_hash', [Cp, H(p)]);
    mustHave(L, 'options_count', [Cp, 4]);
    assert.equal(ofKind(L, 'option').filter((f) => f.args[0] === Cp).length, 0, 'Priority options are cells too: never clear');

    const Cs = cid('combobox', 'window', 'Sort by');
    mustHave(L, 'options_count', [Cs, 2]);
    mustHave(L, 'option', [Cs, 'Newest'], 'every option universal and in no cell');
    mustHave(L, 'option', [Cs, 'Oldest']);
    mustNotHave(L3, 'option', [Cs, 'Newest'], 'before 5 instances');

    const tables = ofKind(L, 'table').filter((f) => f.args[0] === P);
    assert.equal(tables.length, 1, 'one table on the list page');
    const T = tables[0].args[1];
    LIST_HEADERS.forEach((h, i) => mustHave(L, 'column', [T, i, h], 'header set clear after 5 changed-row visits'));
    const T3 = ofKind(L3, 'table')[0]?.args[1];
    mustHave(L3, 'column', [T3, 0, H('ID')], 'header hashed on the 4th visit');
    mustHave(L, 'key_col', [T, 0], 'ID unique over 12 rows');
    mustHave(L, 'key_col', [T, 1], 'Subject unique over 12 rows');
    mustNotHave(L, 'key_col', [T, 2], 'Status repeats');
    mustNotHave(L, 'key_col', [T, 5], 'a customer is twice in the list');
    assert.equal(ofKind(L, 'form').length + ofKind(L, 'field').length, 0, 'no form on the list page');
  });

  test('T1 detail page: clear pattern, located buttons, hashed record texts', () => {
    const { C, detail } = golden();
    const D = factsOf(detail[4]);
    const D3 = factsOf(detail[3]);
    const P = ORIGIN + '/tickets/:id';
    mustHave(D, 'page', [SITE, P], 'after 5 distinct ids, the chip missing on one of them');
    mustHave(D3, 'page', [SITE, hashedRef('/tickets/:id')], 'after 4 distinct ids');
    const Csave = cid('button', 'window', 'Save');
    const Ccancel = cid('button', 'window', 'Cancel');
    mustHave(D, 'component', [P, Csave, 'button', H('Save')]);
    mustHave(D, 'locator', [Csave, 1, 'testid', H('save')]);
    mustHave(D, 'component_text', [Csave, 'Save']);
    mustHave(D, 'locator', [Ccancel, 2, 'id', H('cancel')]);
    mustHave(D, 'component_text', [Ccancel, 'Cancel']);
    mustNotHave(D3, 'component_text', [Csave, 'Save'], 'after 4 instances');
    const t = C.tickets[4];
    mustHave(D, 'component', [P, cid('heading', 'window', t.subject), 'heading', H(t.subject)], 'the record title, hashed');
    mustHave(D, 'component', [P, cid('link', 'window', t.company.name), 'link', H(t.company.name)], 'the company link, hashed');
    for (const txt of clearTexts(D)) assert.ok(!C.canaries.includes(txt), `record text in clear: ${txt}`);
  });

  test('T1 settings page: one record, hashed ref, still located (D4), nothing clear', () => {
    const { settings } = golden();
    const S = factsOf(settings);
    const P = hashedRef('/settings');
    mustHave(S, 'page', [SITE, P]);
    mustNotHave(S, 'page', [SITE, ORIGIN + '/settings'], 'a single record never reaches 5 instances');
    const forms = ofKind(S, 'form').filter((f) => f.args[0] === P);
    assert.equal(forms.length, 1, 'one form');
    const F = forms[0].args[1];
    const Cd = cid('textbox', 'form', 'Display name');
    mustHave(S, 'field', [F, Cd, 'textbox', false]);
    mustHave(S, 'locator', [Cd, 2, 'id', H('display-name')]);
    mustHave(S, 'locator', [Cd, 3, 'name', H('display_name')]);
    mustHave(S, 'field', [F, cid('checkbox', 'form', 'Email alerts'), 'checkbox', false]);
    const Csave = cid('button', 'form', 'Save');
    mustHave(S, 'component', [P, Csave, 'button', H('Save')]);
    mustHave(S, 'locator', [Csave, 1, 'testid', H('settings-save')]);
    assert.equal(ofKind(S, 'component_text').length, 0, 'nothing clear on a page seen once');
  });

  test('T1 form page: form, fields with type and required, options hashed, locators by rank', () => {
    const { form } = golden();
    const Fx = factsOf(form);
    const P = hashedRef('/tickets/new');
    mustHave(Fx, 'page', [SITE, P]);
    const forms = ofKind(Fx, 'form').filter((f) => f.args[0] === P);
    assert.equal(forms.length, 1, 'one form');
    const F = forms[0].args[1];
    const Csubj = cid('textbox', 'form', 'Subject');
    mustHave(Fx, 'field', [F, Csubj, 'textbox', true], 'Subject is required (sabotage: drop required)');
    mustHave(Fx, 'locator', [Csubj, 2, 'id', H('subject')]);
    mustHave(Fx, 'locator', [Csubj, 3, 'name', H('subject')]);
    mustHave(Fx, 'field', [F, cid('textbox', 'form', 'Customer email'), 'email', false], 'Type from attrs.type');
    const Cp = cid('combobox', 'form', 'Priority');
    const Ca = cid('combobox', 'form', 'Assignee');
    mustHave(Fx, 'field', [F, Cp, 'combobox', false]);
    mustHave(Fx, 'field', [F, Ca, 'combobox', false]);
    for (const p of PRIORITIES) mustHave(Fx, 'option_hash', [Cp, H(p)]);
    mustHave(Fx, 'options_count', [Cp, 4]);
    mustHave(Fx, 'options_count', [Ca, 4]);
    assert.equal(ofKind(Fx, 'option').length, 0, 'no option in clear on a page seen once');
    const Cn = cid('checkbox', 'form', 'Notify customer');
    mustHave(Fx, 'field', [F, Cn, 'checkbox', false]);
    mustHave(Fx, 'locator', [Cn, 4, 'for', H('notify')]);
    mustHave(Fx, 'field', [F, cid('radio', 'form', 'Public'), 'radio', false]);
    mustHave(Fx, 'field', [F, cid('radio', 'form', 'Internal'), 'radio', false]);
  });

  test('T1 every fact is valid, carries the read ctx, and is a reader kind (link_safe_at is the one link kind; no edges)', () => {
    const { go } = golden();
    let total = 0;
    for (const { snap, ctx, out } of go.log) {
      const facts = factsOf(out);
      total += facts.length;
      assert.equal(out?.stats?.nodes, countNodes(snap.root), `stats.nodes counts the tree of ${snap.url}`);
      assert.ok(Number.isFinite(out?.stats?.ms) && out.stats.ms >= 0, 'stats.ms is a time');
      assert.equal(out.failed, undefined, `no builder failed on ${snap.url}`);
      const pageRefs = new Set(ofKind(facts, 'page').map((f) => f.args[1]));
      for (const f of facts) {
        assert.notEqual(f.kind, 'link_safe', 'the legacy site-wide link_safe is never emitted');
        assert.equal(factProblem(f), null, `${f.kind} is a valid fact`);
        assert.ok(!LATER_KINDS.includes(f.kind), `${f.kind} is never emitted by the reader`);
        if (f.kind === 'link_safe_at') {
          assert.equal(f.builder?.name, 'link_class', 'link_safe_at is made by the link classifier');
          assert.equal(f.args.length, 2, 'link_safe_at has two args: page ref, component id');
          assert.ok(pageRefs.has(f.args[0]), `link_safe_at names the page of this read: ${f.args[0]}`);
          assert.equal(typeof f.args[1], 'string', 'link_safe_at names a component id');
        } else {
          assert.ok(READER_KINDS.has(f.kind), `the reader emits only its kinds, got ${f.kind}`);
        }
        assert.equal(f.runId, ctx.runId);
        assert.equal(f.auditSeq, ctx.auditSeq);
        assert.equal(f.validFrom, ctx.at);
        if (f.hashed) assert.equal(f.kid, KID, 'hashed facts carry the device key id');
      }
    }
    assert.ok(total > 50, `the golden reads produce facts (got ${total})`);
  });

  test('T1 a builder given a broken node emits nothing for that part and says why', () => {
    const { reader } = fixedReader();
    const go = session(reader);
    const snap = snapshot('/broken', 'Broken | Desk', [
      node('button', 'Save', [], { attrs: { testid: 'save' } }),
      node('table', 'Broken', [
        node('row', '', [node('columnheader', 'ID'), node('columnheader', 'Name')]),
        { role: 'row', name: '', children: 'garbage' },
      ]),
    ]);
    const out = go(snap);
    const facts = factsOf(out);
    assert.equal(typeof out?.failed, 'string', 'failed names the reason');
    assert.ok(out.failed.length > 0, 'failed is not empty');
    for (const k of ['table', 'column', 'key_col']) assert.equal(ofKind(facts, k).length, 0, `no ${k} from the broken table`);
    mustHave(facts, 'component', [hashedRef('/broken'), cid('button', 'window', 'Save'), 'button', H('Save')], 'the other parts still read');
  });

  test('T1 struct_fp (D11): rows that change keep it, a renamed column changes it', () => {
    const C = makeCorpus('A', 12);
    const { reader } = fixedReader();
    const go = session(reader);
    const fpOf = (out) => ofKind(factsOf(out), 'struct_fp')[0]?.args[1];
    const a = fpOf(go(C.listVisit(0)));
    const b = fpOf(go(C.listVisit(1)));
    const renamed = C.listVisit(2);
    renamed.root.children.find((n) => n.role === 'table').children[0].children[2].name = 'State';
    const c = fpOf(go(renamed));
    assert.match(String(a), HEX64);
    assert.equal(b, a, 'changed rows keep struct_fp');
    assert.match(String(c), HEX64);
    assert.notEqual(c, a, 'a renamed column changes struct_fp');
  });
});

// =====================================================================================================================
// T3 differential corpus: data sets A and B in two real stores.
// Sabotage map: existential >= 2 (company on 2 of 6 details leaks), skip the cell cross-check (tenant tag of A and
// the chip leak), sibling >= 2 (the team in the 2-row Watchers list leaks), keep aria-label (company in the Save
// aria-label leaks), options verbatim (Priority/people options), skip content classes (support email leaks), skip
// JSON-key variance (people's names as stable keys).
function runCorpus(set, seed) {
  const C = makeCorpus(set, seed);
  const home = freshHome();
  const mem = openStore(home);
  const tally = newTally();
  const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
  const go = session(reader);
  const reads = {
    list: [], detail: [], company: [], settings: [], form: [], pivot: [],
    profile: [], activity: [], tenant: [], inbox: [], orderItems: [], invoiceLines: [],
    ownProfile: [], tenantFeature: [],
  };
  const all = [];
  const visit = (k, snap) => {
    const out = go(snap);
    reads[k].push(out);
    all.push(...factsOf(out));
    commitVia(reader, mem, SITE, out);
  };
  for (let i = 0; i < 7; i += 1) visit('list', C.listVisit(i));
  for (let i = 0; i < 6; i += 1) visit('detail', C.detailVisit(i));
  for (let i = 0; i < 6; i += 1) visit('company', C.companyVisit(i));
  for (let i = 0; i < 3; i += 1) visit('settings', C.settingsVisit());
  for (let i = 0; i < 3; i += 1) visit('form', C.formVisit(i));
  for (let i = 0; i < 6; i += 1) visit('pivot', C.pivotVisit(i));
  for (const k of ['profile', 'activity', 'tenant', 'inbox', 'orderItems', 'invoiceLines']) {
    const make = C[`${k}Visit`];
    for (let i = 0; i < 7; i += 1) visit(k, typeof make === 'function' ? make(i) : C.settingsVisit());
  }
  for (const k of ['ownProfile', 'tenantFeature']) {
    const make = C[`${k}Visit`];
    for (let i = 0; i < 12; i += 1) visit(k, typeof make === 'function' ? make(i) : C.settingsVisit());
  }
  saveTallyIn(home, SITE, tally);
  return { C, home, mem, tally, reads, all, sub: mem.subkeyFor(SITE) };
}

/** Non-hashed facts with key-derived parts masked: ids -> '*', hashed refs -> ':H'. Equal between A and B. */
function clearProjection(facts) {
  const out = new Set();
  for (const f of facts) {
    if (f.hashed) continue;
    const types = FACT_KINDS[f.kind].types;
    out.add(JSON.stringify([f.kind, ...f.args.map((a, i) => {
      if (types[i] === 'id') return '*';
      if (types[i] === 'ref') return String(a).replace(/:h[a-p]{16}/g, ':H');
      return a;
    })]));
  }
  return out;
}

describe('T3 differential corpus (two seeded data sets, two real stores)', () => {
  let R;
  const runs = () => (R ??= { A: runCorpus('A', 101), B: runCorpus('B', 202) });
  const allCanaries = () => uniq([...runs().A.C.canaries, ...runs().B.C.canaries]);

  test('T3a no canary of A or B is readable in any file under either store, or in any fact', () => {
    const { A, B } = runs();
    for (const run of [A, B]) {
      assert.ok(existsSync(siteFileOf(run.home, SITE)), `set ${run.C.set}: the reader's facts reached the store`);
      assert.ok(existsSync(tallyFileOf(run.home, SITE)), `set ${run.C.set}: the tally was saved next to the journal`);
      const files = assertNoCanaryInFiles(run.home, allCanaries(), `set ${run.C.set}`);
      assert.ok(files.length >= 2, 'journal and tally files were scanned');
      const json = JSON.stringify(run.all);
      for (const c of allCanaries()) assert.ok(!json.includes(c), `set ${run.C.set}: canary ${JSON.stringify(c)} in a fact`);
    }
  });

  test('T3b the set of clear facts from A equals the set from B', () => {
    const { A, B } = runs();
    const a = clearProjection(A.all);
    const b = clearProjection(B.all);
    assert.ok(a.has(JSON.stringify(['component_text', '*', 'Save'])), 'Save is clear in A (the run produced clear facts)');
    assert.ok(a.has(JSON.stringify(['column', '*', 0, 'ID'])), 'the ID header is clear in A');
    const onlyA = [...a].filter((x) => !b.has(x));
    const onlyB = [...b].filter((x) => !a.has(x));
    assert.deepEqual({ onlyA, onlyB }, { onlyA: [], onlyB: [] }, 'what is kept in clear does not depend on the records');
  });

  test('T3c Priority and Assignee options stay hashed; the chip on 5 of 6 tickets stays hashed', () => {
    for (const run of Object.values(runs())) {
      const { sub, reads, C } = run;
      const listFacts = reads.list.flatMap(factsOf);
      const formFacts = reads.form.flatMap(factsOf);
      const CpL = cidS(sub, 'combobox', 'window', 'Priority');
      const CaL = cidS(sub, 'combobox', 'window', 'Assignee');
      const CpF = cidS(sub, 'combobox', 'form', 'Priority');
      const CaF = cidS(sub, 'combobox', 'form', 'Assignee');
      const last = factsOf(reads.list.at(-1));
      for (const p of PRIORITIES) mustHave(last, 'option_hash', [CpL, Hs(sub, p)], `set ${C.set}`);
      for (const person of C.people) mustHave(last, 'option_hash', [CaL, Hs(sub, person)], `set ${C.set}`);
      mustHave(last, 'options_count', [CpL, 4]);
      for (const c of [CpL, CaL]) assert.equal(listFacts.filter((f) => f.kind === 'option' && f.args[0] === c).length, 0, `set ${C.set}: list options in clear`);
      for (const c of [CpF, CaF]) assert.equal(formFacts.filter((f) => f.kind === 'option' && f.args[0] === c).length, 0, `set ${C.set}: form options in clear`);
      const P = ORIGIN + '/tickets/:id';
      const sixth = factsOf(reads.detail[5]);
      const chip = C.tickets[5].assignee;
      mustHave(sixth, 'component', [P, cidS(sub, 'text', 'window', chip), 'text', Hs(sub, chip)], `set ${C.set}: the chip, hashed, after the 6th visit`);
      for (const out of reads.detail) {
        for (const txt of clearTexts(factsOf(out))) assert.ok(!C.people.includes(txt), `set ${C.set}: chip ${txt} in clear`);
      }
      const missing = factsOf(reads.detail[CHIP_MISSING_ON]);
      const absent = C.tickets[CHIP_MISSING_ON].assignee;
      assert.ok(!allArgs(missing).includes(Hs(sub, absent)), `set ${C.set}: no chip on the ticket without one`);
    }
  });

  test('T3d Save, Cancel and the headers ID, Subject, Status are clear after 5 instances and not before', () => {
    for (const run of Object.values(runs())) {
      const { sub, reads, C } = run;
      const tableOf = (facts) => ofKind(facts, 'table')[0]?.args[1];
      const l4 = factsOf(reads.list[3]);
      const l5 = factsOf(reads.list[4]);
      for (const [i, h] of [[0, 'ID'], [1, 'Subject'], [2, 'Status']]) {
        mustNotHave(l4, 'column', [tableOf(l4), i, h], `set ${C.set}: after 4 list visits`);
        mustHave(l5, 'column', [tableOf(l5), i, h], `set ${C.set}: after 5 list visits`);
      }
      const d4 = factsOf(reads.detail[3]);
      const d5 = factsOf(reads.detail[4]);
      for (const name of ['Save', 'Cancel']) {
        const c = cidS(sub, 'button', 'window', name);
        mustNotHave(d4, 'component_text', [c, name], `set ${C.set}: after 4 tickets`);
        mustHave(d5, 'component_text', [c, name], `set ${C.set}: after 5 tickets`);
      }
    }
  });

  test('T3d pivot headers (months shift each visit) stay hashed, Team included', () => {
    for (const run of Object.values(runs())) {
      const { sub, reads, C } = run;
      const last = factsOf(reads.pivot.at(-1));
      const T = ofKind(last, 'table')[0]?.args[1];
      mustHave(last, 'column', [T, 0, Hs(sub, 'Team')], `set ${C.set}: the header set is not universal`);
      for (const f of reads.pivot.flatMap(factsOf).filter((x) => x.kind === 'column')) {
        assert.match(String(f.args[2]), HEX64, `set ${C.set}: pivot header in clear`);
      }
    }
  });

  test('T3e a clear text is retired the moment it shows as a cell (C7), and a clear one retires when missing once', () => {
    const { reader } = fixedReader();
    const go = session(reader, SHOP);
    const P = SHOP_ORIGIN + '/orders/:id';
    const order = (i, { print = true } = {}) => snapshot(`/orders/${70001 + i}`, 'Order | Shop', [
      node('button', 'Escalate', [], { attrs: { id: 'esc' } }),
      ...(print ? [node('button', 'Print')] : []),
      node('button', 'Close'),
    ], SHOP_ORIGIN);
    const Cesc = cid('button', 'window', 'Escalate', SHOP);
    const Cprint = cid('button', 'window', 'Print', SHOP);
    const Cclose = cid('button', 'window', 'Close', SHOP);
    let out;
    for (let i = 0; i < 5; i += 1) out = go(order(i));
    mustHave(factsOf(out), 'component_text', [Cesc, 'Escalate'], 'after 5 orders');
    mustHave(factsOf(out), 'component_text', [Cprint, 'Print'], 'after 5 orders');
    go(snapshot('/orders', 'Orders | Shop', [node('table', 'Orders', [
      node('row', '', [node('columnheader', 'Note')]),
      node('row', '', [node('cell', 'Escalate')]),
      node('row', '', [node('cell', 'Refunded')]),
      node('row', '', [node('cell', 'Shipped')]),
    ])], SHOP_ORIGIN));
    out = go(order(5, { print: false }));
    mustNotHave(factsOf(out), 'component_text', [Cesc, 'Escalate'], 'Escalate showed as a cell');
    mustHave(factsOf(out), 'component_text', [Cclose, 'Close'], 'Close is unaffected');
    for (let i = 6; i < 9; i += 1) {
      out = go(order(i));
      mustHave(factsOf(out), 'page', [SHOP, P]);
      mustNotHave(factsOf(out), 'component_text', [Cesc, 'Escalate'], `retired for good (order ${i + 1})`);
      mustNotHave(factsOf(out), 'component_text', [Cprint, 'Print'], `missing once, retired for good (order ${i + 1})`);
      mustHave(factsOf(out), 'component', [P, Cprint, 'button', H('Print', SHOP)], 'still located by its hash');
    }
  });

  test('T3g names and record numbers in the path: after the second value the page ref is the :slug / :id pattern', () => {
    const expected = {
      profile: '/:slug', activity: '/users/:slug/activity', tenant: '/:slug/tickets', inbox: '/u/:slug/inbox',
      orderItems: '/orders/:id/items', invoiceLines: '/invoices/:id/lines',
    };
    for (const run of Object.values(runs())) {
      const { sub, reads, C } = run;
      for (const [k, pattern] of Object.entries(expected)) {
        assert.equal(reads[k].length, 7, `set ${C.set}: 7 ${k} visits were read`);
        const allowed = [ORIGIN + pattern, hashedRefS(sub, pattern)];
        // record numbers: every visit; names: from the second value on (visit 2 and later)
        const from = k === 'orderItems' || k === 'invoiceLines' ? 0 : 1;
        reads[k].slice(from).forEach((out, j) => {
          const ref = ofKind(factsOf(out), 'page')[0]?.args[1];
          assert.ok(allowed.includes(ref), `set ${C.set}: ${k} visit ${from + j + 1}: the page ref is not the ${pattern} pattern`);
        });
      }
    }
  });

  test('T3h (M1b) own vs other profile, tenant vs tenant with one more feature: hashed while one value, :slug after', () => {
    const cases = { ownProfile: ['/users/:slug', 'profileOwners'], tenantFeature: ['/:slug/projects', 'featureTenants'] };
    for (const run of Object.values(runs())) {
      const { sub, reads, C } = run;
      for (const [k, [pattern, valuesKey]] of Object.entries(cases)) {
        assert.equal(reads[k].length, 12, `set ${C.set}: 12 ${k} visits were read`);
        assert.ok(Array.isArray(C[valuesKey]) && C[valuesKey].length === 2, `set ${C.set}: the corpus has two ${valuesKey}`);
        reads[k].slice(0, 6).forEach((out, j) => {
          const ref = String(ofKind(factsOf(out), 'page')[0]?.args[1]);
          assert.match(ref, /^https:\/\/desk\.example\/:h[a-p]{16}$/, `set ${C.set}: ${k} visit ${j + 1}: one value only, the ref stays hashed`);
        });
        const allowed = [ORIGIN + pattern, hashedRefS(sub, pattern)];
        reads[k].slice(6).forEach((out, j) => {
          const ref = ofKind(factsOf(out), 'page')[0]?.args[1];
          assert.ok(allowed.includes(ref), `set ${C.set}: ${k} visit ${7 + j} (second value, other page structure): the ref is not the ${pattern} pattern`);
        });
      }
    }
  });

  test('T3f JSON keys that differ between two responses of the same call are varying, never stable', () => {
    const C = makeCorpus('A', 101);
    const [a, b] = C.jsonPair();
    const v = jsonKeyVariance(a, b);
    assert.ok(v.varying.includes('byAssignee'), `the map keyed by people is varying: ${JSON.stringify(v.varying)}`);
    assert.ok(!v.stable.includes('byAssignee'));
    for (const p of ['data', 'data.items', 'data.items[].id', 'data.items[].subject', 'data.total']) {
      assert.ok(v.stable.includes(p), `fixed key ${p} is stable: ${JSON.stringify(v.stable)}`);
    }
    for (const s of v.stable) for (const c of C.canaries) assert.ok(!s.includes(c), `a person's name is a stable key: ${s}`);
  });
});

// =====================================================================================================================
// T3b one subkey per site; ageing on the injected clock.
describe('T3b per-site hashes and ageing', () => {
  test('T3b the same canary text on two sites gives different hashes', () => {
    const C = makeCorpus('A', 31);
    const text = C.people[0];
    const { reader } = fixedReader();
    const page = (origin) => snapshot('/team', 'Team', [node('heading', text)], origin);
    const a = factsOf(reader.read(page('https://desk.example'), { site: 'desk.example', runId: 'r1', auditSeq: 1, at: T0 }));
    const b = factsOf(reader.read(page('https://other.example'), { site: 'other.example', runId: 'r2', auditSeq: 2, at: T0 }));
    const ha = ofKind(a, 'component').find((f) => f.args[2] === 'heading')?.args[3];
    const hb = ofKind(b, 'component').find((f) => f.args[2] === 'heading')?.args[3];
    assert.equal(ha, H(text, 'desk.example'));
    assert.equal(hb, H(text, 'other.example'));
    assert.notEqual(ha, hb, 'one subkey per site');
  });

  test('T3b cell and unpromoted text hashes are gone from the tally after 30 days; clear ones stay', () => {
    const { reader, tally } = fixedReader();
    assert.ok(tally && typeof tally.age === 'function' && typeof tally.toJSON === 'function', 'tally.mjs createTally gives age and toJSON');
    const C = makeCorpus('B', 32);
    const sub = subOf(SHOP);
    const go = session(reader, SHOP);
    const visitPage = (i) => snapshot('/orders', 'Orders | Shop', [
      node('heading', `Orders for ${C.customers[i].name}`),
      node('button', 'Save'),
      node('table', 'Orders', [
        node('row', '', [node('columnheader', 'Customer')]),
        ...[0, 1, 2].map((k) => node('row', '', [node('cell', C.tickets[i * 3 + k].subject)])),
      ]),
    ], SHOP_ORIGIN);
    let out;
    for (let i = 0; i < 5; i += 1) out = go(visitPage(i));
    const Csave = cid('button', 'window', 'Save', SHOP);
    mustHave(factsOf(out), 'component_text', [Csave, 'Save']);
    const cell = cellHs(sub, C.tickets[0].subject);
    const head = Hs(sub, `Orders for ${C.customers[0].name}`).slice(0, 16);
    const state = () => JSON.stringify(tally.toJSON());
    assert.ok(state().includes(cell), 'the cell hash is in the tally before ageing');
    assert.ok(state().includes(head), 'the unpromoted heading hash is in the tally before ageing');
    tally.age(T0 + 29 * DAY);
    assert.ok(state().includes(cell) && state().includes(head), 'kept at 29 days on the injected clock (not Date.now)');
    tally.age(T0 + 31 * DAY);
    assert.ok(!state().includes(cell), 'the cell hash aged out');
    assert.ok(!state().includes(head), 'the unpromoted text hash aged out');
    const late = session(reader, SHOP, T0 + 31 * DAY);
    out = late(visitPage(5));
    mustHave(factsOf(out), 'component_text', [Csave, 'Save'], 'a clear text never ages out');
  });
});

// =====================================================================================================================
// T4 values never stored; aria-label and title never stored; window title parts; text classes.
describe('T4 values, attributes and titles never stored', () => {
  test('T4 typed values, checked values and cell values are in no store file and in no fact', () => {
    const C = makeCorpus('A', 41);
    const home = freshHome();
    const mem = openStore(home);
    const tally = newTally();
    const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
    const sub = mem.subkeyFor(SHOP);
    const go = session(reader, SHOP);
    const values = [];
    const cells = [];
    const all = [];
    for (let i = 0; i < 6; i += 1) {
      const typed = C.typed[i];
      const checkedValue = `${C.companies[i].slug}-gift`;
      const combo = C.people[i % 4];
      const rowCells = [0, 1, 2].map((k) => C.tickets[i * 3 + k].subject);
      values.push(typed, checkedValue, combo, C.searchTyped);
      cells.push(...rowCells);
      const out = go(snapshot(`/orders/${80001 + i}`, 'Order | Shop', [
        node('searchbox', 'Search', [], { attrs: { name: 'q' }, value: C.searchTyped }),
        node('form', 'Order', [
          node('textbox', 'Note', [], { attrs: { id: 'note' }, value: typed }),
          node('checkbox', 'Gift', [], { attrs: { name: 'gift' }, checked: true, value: checkedValue }),
          node('combobox', 'Size', [node('option', 'Small'), node('option', 'Large')], { attrs: { name: 'size' }, value: combo }),
          node('button', 'Save', [], { attrs: { testid: 'save' } }),
        ]),
        node('table', 'Lines', [
          node('row', '', [node('columnheader', 'Item')]),
          ...rowCells.map((c) => node('row', '', [node('cell', c)])),
        ]),
      ], SHOP_ORIGIN));
      const f = factsOf(out);
      all.push(...f);
      if (f.length > 0) mem.append(SHOP, f);
    }
    saveTallyIn(home, SHOP, tally);
    assert.ok(all.length > 0, 'the reader produced facts');
    assert.ok(existsSync(siteFileOf(home, SHOP)), 'facts reached the store');
    const secrets = uniq([...values, ...cells]);
    assertNoCanaryInFiles(home, secrets, 'T4');
    const json = JSON.stringify(all);
    const args = new Set(allArgs(all));
    for (const v of secrets) {
      assert.ok(!json.includes(v), `value ${JSON.stringify(v)} in a fact`);
      assert.ok(!args.has(Hs(sub, v)), `the text HMAC of a value or cell ${JSON.stringify(v)} is in a fact`);
      assert.ok(!json.includes(cellHs(sub, v)), `the cell HMAC of ${JSON.stringify(v)} is in a fact`);
    }
  });

  test('T4 aria-label and title are never stored, not even hashed; the accessible name is', () => {
    const ARIA = 'Save invoice for Acme Corp';
    const TITLE = 'secret tooltip';
    const home = freshHome();
    const mem = openStore(home);
    const tally = newTally();
    const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
    const sub = mem.subkeyFor(SHOP);
    const go = session(reader, SHOP);
    const all = [];
    for (let i = 0; i < 6; i += 1) {
      const f = factsOf(go(snapshot(`/invoices/${90001 + i}`, 'Invoice | Shop', [
        node('button', 'Save', [], { attrs: { ariaLabel: ARIA, title: TITLE } }),
      ], SHOP_ORIGIN)));
      all.push(...f);
      if (f.length > 0) mem.append(SHOP, f);
    }
    saveTallyIn(home, SHOP, tally);
    const C = cidS(sub, 'button', 'window', 'Save');
    mustHave(all, 'component', [SHOP_ORIGIN + '/invoices/:id', C, 'button', Hs(sub, 'Save')], 'named by the computed name');
    assertNoCanaryInFiles(home, [ARIA, TITLE, 'Acme Corp'], 'T4 attrs');
    const json = JSON.stringify(all);
    for (const s of [ARIA, TITLE, 'Acme Corp']) {
      assert.ok(!json.includes(s), `${s} in a fact`);
      assert.ok(!json.includes(Hs(sub, s)), `the HMAC of ${s} in a fact`);
    }
  });

  test('T4 window title: the invariant part may become clear, the record part never in any form', () => {
    const C = makeCorpus('A', 43);
    const { reader } = fixedReader();
    const go = session(reader);
    const P = ORIGIN + '/tickets/:id';
    const titleOf = (i) => `Tickets - ${C.companies[i].name}`;
    const outs = [0, 1, 2, 3, 4].map((i) => go(snapshot(`/tickets/${40101 + i}`, titleOf(i), [node('button', 'Save')])));
    for (let i = 0; i < 4; i += 1) {
      assert.equal(ofKind(factsOf(outs[i]), 'component').filter((f) => f.args[2] === 'window').length, 0,
        `visit ${i + 1}: a title part that is not clear is stored in no form`);
    }
    const last = factsOf(outs[4]);
    const win = ofKind(last, 'component').filter((f) => f.args[2] === 'window');
    assert.equal(win.length, 1, 'one window component after 5 instances');
    assert.equal(win[0].args[3], H('Tickets'));
    assert.ok(has(last, 'component_text', [win[0].args[1], 'Tickets']), 'Tickets is clear on a window component');
    assert.equal(win[0].args[0], P, 'on the ticket page');
    const json = JSON.stringify(outs.flatMap(factsOf));
    for (let i = 0; i < 5; i += 1) {
      for (const s of [C.companies[i].name, titleOf(i)]) {
        assert.ok(!json.includes(s), `title part ${s} in clear`);
        assert.ok(!json.includes(H(s)), `title part ${s} hashed`);
      }
    }
  });

  test('T4 contentClass: each always-content class, and plain words are not content', () => {
    const cases = [
      ['kx.vale@orvane.example', 'email'],
      ['+1 415 555 0100', 'phone'],
      ['https://kx.example/a', 'url'],
      ['48213', 'number'],
      ['1/2/2026', 'date'],
      ['2026-1-2', 'date'],
      ['This text is definitely longer than forty characters in all', 'long'],
      ['one two three four five six', 'long'],
    ];
    for (const [text, cls] of cases) assert.equal(contentClass(text), cls, `${JSON.stringify(text)} is ${cls}`);
    for (const text of ['Save', 'Status', 'New ticket', 'Top 10', 'Page 2', 'one two three four five']) {
      assert.equal(contentClass(text), null, `${JSON.stringify(text)} is not content`);
    }
  });

  test('T4 contentClass agrees with the clear-text rule of facts.mjs (one rule, not a fork)', () => {
    const samples = ['Save', 'a@b.example', '+44 20 7946 0958', 'see https://x.example', '12345', '123', '1/2/2026',
      '2026-1-2', 'Top 10', 'Room 1234', 'Status', 'call 415 555 0100', 'v1.2'];
    let agreed = 0;
    for (const s of samples) {
      let refused = false;
      try {
        makeFact({ kind: 'component_text', args: ['c1', s], src: 'read', builder: { name: 't', version: '1' }, runId: 'r', auditSeq: 1, validFrom: T0, evidence: 'a'.repeat(64) });
      } catch { refused = true; }
      assert.equal(contentClass(s) !== null, refused, `${JSON.stringify(s)}: contentClass and facts.mjs disagree`);
      agreed += 1;
    }
    assert.equal(agreed, samples.length);
  });

  test('T4 jsonKeyVariance: fixed keys stable, a map keyed by names varying, depth at most 4', () => {
    const fixed = jsonKeyVariance({ id: 1, status: 'open', meta: { page: 1 } }, { id: 2, status: 'closed', meta: { page: 3 } });
    assert.deepEqual([...fixed.stable].sort(), ['id', 'meta', 'meta.page', 'status']);
    assert.deepEqual(fixed.varying, []);
    const mapped = jsonKeyVariance({ counts: { 'Zaorv Quel': 1, 'Zabrel Dra': 2 } }, { counts: { 'Zakesh Mox': 4 } });
    assert.ok(mapped.varying.includes('counts'), 'a map whose key set differs is varying');
    assert.ok(mapped.stable.every((p) => !p.includes('Za')), 'no name key is stable');
    const deep = jsonKeyVariance({ a: { b: { c: { d: { e: { f: 1 } } } } } }, { a: { b: { c: { d: { e: { f: 2 } } } } } });
    assert.ok(deep.stable.includes('a.b.c.d'), 'depth 4 is read');
    for (const p of [...deep.stable, ...deep.varying]) assert.ok(p.split('.').length <= 4, `deeper than 4: ${p}`);
    const arr = jsonKeyVariance({ rows: [{ x: 1 }] }, { rows: [{ x: 2 }, { x: 3 }] });
    assert.ok(arr.stable.includes('rows[].x'), 'arrays use []');
  });
});

// =====================================================================================================================
// Gate: a 2,000-node snapshot reads in a sane time (the p95 < 20 ms gate is measured by a script, not here).
describe('Gate: reader time on a 2,000-node snapshot', () => {
  test('a 2,000-node snapshot reads with a median under 250 ms over 5 reads', () => {
    const heads = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
    const big = (v) => snapshot('/big', 'Big | Desk', [
      node('heading', 'Big'), node('button', 'Save'), node('button', 'Extra'),
      node('table', 'Big', [
        node('row', '', heads.map((h) => node('columnheader', h))),
        ...Array.from({ length: 284 }, (_, r) => node('row', '', heads.map((_, c) => node('cell', `v${v}r${r}c${c}`)))),
      ]),
    ]);
    assert.equal(countNodes(big(0).root), 2000);
    const { reader } = fixedReader();
    const go = session(reader);
    const times = [];
    for (let v = 0; v < 5; v += 1) {
      const snap = big(v);
      const t = performance.now();
      const out = go(snap);
      times.push(performance.now() - t);
      assert.equal(out?.stats?.nodes, 2000, 'all 2,000 nodes were read');
      assert.ok(factsOf(out).length > 0, 'facts were made');
    }
    times.sort((a, b) => a - b);
    assert.ok(times[2] < 250, `median ${times[2].toFixed(1)} ms`);
  });
});

// =====================================================================================================================
// T1 key_col: key_col(T, I) only when column I's cells are unique over at least 10 data rows, and it carries only the
// table id and the column index. Sabotage map: KEY_COL_MIN_ROWS 10 -> 1 (or 9) fails the 9-row test; dropping the
// uniqueness check fails the repeated-cell test; putting a cell in the fact fails the no-cell-text test.
describe('T1 key_col: unique over at least 10 rows, table id and column index only', () => {
  /** One table page: a header row, then `rows` data rows; cellAt(r, c) gives the text of row r, column c. */
  const keyTable = (headers, rows, cellAt) => snapshot('/accounts', 'Accounts | Desk', [
    node('table', 'Accounts', [
      node('row', '', headers.map((h) => node('columnheader', h))),
      ...Array.from({ length: rows }, (_, r) => node('row', '', headers.map((_, c) => node('cell', cellAt(r, c))))),
    ]),
  ]);
  const readOnce = (snap) => {
    const { reader } = fixedReader();
    const out = session(reader)(snap);
    const facts = factsOf(out);
    assert.equal(out.failed, undefined, 'no builder failed');
    const tables = ofKind(facts, 'table');
    assert.equal(tables.length, 1, 'one table read');
    return { facts, T: tables[0].args[1] };
  };
  const cellText = (r, c) => `Qz${c === 0 ? 'acct' : 'owner'}${String.fromCharCode(97 + r)}vel`;

  test('T1 key_col: 10 data rows with all-different first-column cells emit key_col(T, 0)', () => {
    const { facts, T } = readOnce(keyTable(['Account'], 10, cellText));
    mustHave(facts, 'column', [T, 0, H('Account')], 'the column is read');
    mustHave(facts, 'key_col', [T, 0], 'unique over exactly 10 rows');
    assert.equal(ofKind(facts, 'key_col').length, 1, 'one key_col, for the one column');
  });

  test('T1 key_col: the same table with 9 data rows emits no key_col (sabotage: KEY_COL_MIN_ROWS lowered)', () => {
    const { facts, T } = readOnce(keyTable(['Account'], 9, cellText));
    mustHave(facts, 'column', [T, 0, H('Account')], 'the column is still read');
    mustNotHave(facts, 'key_col', [T, 0], 'unique, but over only 9 rows');
    assert.equal(ofKind(facts, 'key_col').length, 0, 'no key_col under 10 rows');
  });

  test('T1 key_col: one table with 1 row emits no key_col (a single row is trivially unique)', () => {
    const { facts } = readOnce(keyTable(['Account', 'Owner'], 1, cellText));
    assert.equal(ofKind(facts, 'key_col').length, 0, 'no key_col from one row');
  });

  test('T1 key_col: 12 rows, one repeated cell in column 0 gives no key_col there; unique column 1 still does', () => {
    const cellAt = (r, c) => (c === 0 && r === 11 ? cellText(3, 0) : cellText(r, c));
    const { facts, T } = readOnce(keyTable(['Account', 'Owner'], 12, cellAt));
    mustNotHave(facts, 'key_col', [T, 0], 'column 0 repeats one cell');
    mustHave(facts, 'key_col', [T, 1], 'column 1 is unique over 12 rows');
    assert.equal(ofKind(facts, 'key_col').length, 1, 'only the unique column');
  });

  test('T1 key_col: carries only the table id and the column index; no cell text, hashed or clear, in any fact', () => {
    const headers = ['Account', 'Owner'];
    const rows = 12;
    const snap = keyTable(headers, rows, cellText);
    const { facts, T } = readOnce(snap);
    const keyCols = ofKind(facts, 'key_col');
    assert.equal(keyCols.length, 2, 'both columns are unique over 12 rows');
    for (const f of keyCols) {
      assert.equal(f.args.length, 2, 'key_col has two args');
      assert.equal(f.args[0], T, 'arg 0 is the table id');
      assert.ok(Number.isSafeInteger(f.args[1]) && f.args[1] >= 0 && f.args[1] < headers.length, 'arg 1 is a column index');
    }
    const sub = subOf();
    const json = JSON.stringify(facts);
    const args = new Set(allArgs(facts));
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < headers.length; c += 1) {
        const t = cellText(r, c);
        assert.ok(!json.includes(t), `cell ${t} in clear in a fact`);
        assert.ok(!args.has(Hs(sub, t)), `the text HMAC of cell ${t} in a fact`);
        assert.ok(!json.includes(cellHs(sub, t)), `the cell HMAC of cell ${t} in a fact`);
      }
    }
  });
});

// Any segment with a digit is:id. Round 2 (m10, M1b): every other literal is clear only when it is a ROUTE_WORDS word
// or equal to a text the tally holds clear; any other literal is content, hashed in the page ref however many
// instances. Variance is judged per SKELETON (segment count,:id positions, route words, ':v' for content; no page
// roles); a second value at the same position makes it:slug for both pages, and the clear facts made from the first
// value are purged (M2). The slug state lives in the persisted tally, so here the tally is loaded from its file and a
// NEW reader is made for every single visit. Sabotage map: slug state kept in reader memory (restart forgets it),
// first segment never a slug, single words never a slug, record numbers under 4 digits literal, no purge of the
// earlier clear page ref.
const APP = 'app.example';
const APP_ORIGIN = 'https://app.example';
/**
 * Where a name could be read. A name made only of the letters a-p could also sit by chance inside a hashed page ref
 * (':h' + 16 letters a-p), so such a name is searched with a path or JSON delimiter around it.
 */
const leakForms = (name) => (/[^a-p]/.test(name) ? [name] : [`/${name}/`, `/${name}"`, `"${name}"`]);
function assertNoLeak(text, names, label) {
  for (const n of names) {
    for (const form of leakForms(n)) assert.ok(!text.includes(form), `${label}: ${JSON.stringify(n)} is readable (${JSON.stringify(form)})`);
  }
}
function assertNoLeakInFiles(home, names, label) {
  for (const file of filesUnder(home)) assertNoLeak(readFileSync(file, 'utf8'), names, `${label}, in ${file}`);
}
/** One app page: the same roles on every visit, and three rows that change with k (each visit a new instance). */
const appPage = (path, k) => snapshot(path, 'Workspace | App', [
  node('heading', 'Overview'),
  node('button', 'Refresh'),
  node('table', 'Items', [
    node('row', '', [node('columnheader', 'Item')]),
    ...[0, 1, 2].map((j) => node('row', '', [node('cell', `Qitem vex ${k * 3 + j}`)])),
  ]),
], APP_ORIGIN);
const pageRefOf = (out) => ofKind(factsOf(out), 'page')[0]?.args[1];

/**
 * Every visit as after a restart: the tally is loaded from its file, a new reader is made, the read is committed to the
 * real store and the tally saved again. Nothing a reader keeps in memory survives from one visit to the next.
 */
function persistedRun(home, site = APP) {
  assert.equal(typeof tallyMod?.loadTally, 'function', 'tally.mjs exports loadTally');
  assert.equal(typeof tallyMod?.saveTally, 'function', 'tally.mjs exports saveTally');
  let mem = openStore(home);
  const file = tallyFileOf(home, site);
  let seq = 0;
  const go = (path, k) => {
    seq += 1;
    const { tally } = tallyMod.loadTally(file);
    const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
    const out = reader.read(appPage(path, k), { site, runId: `m1-${seq}`, auditSeq: seq, at: T0 + seq * 1000 });
    assert.equal(out?.failed, undefined, `visit ${seq} was read whole`);
    commitVia(reader, mem, site, out);
    tallyMod.saveTally(file, tally);
    return out;
  };
  /** A new store object too (the process restarted). */
  go.restart = () => { mem = openStore(home); };
  go.sub = () => mem.subkeyFor(site);
  return go;
}

/**
 * 6 visits under the first value, then 6 under the second, then the first again. From the first visit of the second
 * value on, no name may be readable in any fact or in any byte under the home, and every page ref is the slug pattern
 * (clear or hashed).
 */
function twoValues({ first, second, names, slugPattern, restart = false }) {
  const home = freshHome();
  const go = persistedRun(home);
  for (let k = 0; k < 6; k += 1) {
    const out = go(first, k);
    const label = `${first}: visit ${k + 1} of 6 (one value only: content, hashed however many instances)`;
    assertNoLeak(JSON.stringify(factsOf(out)), names, label);
    assertNoLeakInFiles(home, names, label);
  }
  if (restart) go.restart();
  const allowed = [APP_ORIGIN + slugPattern, hashedRefS(go.sub(), slugPattern, APP_ORIGIN)];
  const after = [];
  const plan = [...Array.from({ length: 6 }, () => second), first];
  plan.forEach((path, j) => {
    const out = go(path, 6 + j);
    after.push(out);
    const label = `${path}: visit ${j + 1} after the second value was seen`;
    assertNoLeak(JSON.stringify(factsOf(out)), names, label);
    assertNoLeakInFiles(home, names, label);
    assert.ok(allowed.includes(pageRefOf(out)), `${label}: the page ref is not the ${slugPattern} pattern (clear or hashed)`);
  });
  return { home, after };
}

describe('M1 path segments are content until shown to be structure (tally from its file, a new reader every visit)', () => {
  test('M1 first segment: /jane-doe then /bob-ray', () => {
    twoValues({ first: '/jane-doe', second: '/bob-ray', names: ['jane-doe', 'bob-ray'], slugPattern: '/:slug' });
  });

  test('M1 single word: /u/jane/inbox then /u/bob/inbox', () => {
    twoValues({ first: '/u/jane/inbox', second: '/u/bob/inbox', names: ['jane', 'bob'], slugPattern: '/u/:slug/inbox' });
  });

  test('M1 later segment with a restart in between: /users/jane-doe/activity then /users/bob-ray/activity', () => {
    twoValues({
      first: '/users/jane-doe/activity', second: '/users/bob-ray/activity', names: ['jane-doe', 'bob-ray'],
      slugPattern: '/users/:slug/activity', restart: true,
    });
  });

  test('M1 tenant in the path: /acme-corp/tickets then /globex/tickets; another tenant pair keeps the same clear facts', () => {
    const a = twoValues({ first: '/acme-corp/tickets', second: '/globex/tickets', names: ['acme-corp', 'globex'], slugPattern: '/:slug/tickets' });
    const b = twoValues({ first: '/initech-co/tickets', second: '/umbrella/tickets', names: ['initech-co', 'umbrella'], slugPattern: '/:slug/tickets' });
    const pa = [...clearProjection(a.after.flatMap(factsOf))].sort();
    const pb = [...clearProjection(b.after.flatMap(factsOf))].sort();
    assert.deepEqual(pa, pb, 'what is kept in clear does not depend on the tenant');
  });

  test('M1 record numbers: /orders/A123/items and /invoices/INV-042/lines are :id from the first visit; 6 numbers make the pattern clear', () => {
    const home = freshHome();
    const go = persistedRun(home);
    const cases = [
      ['/orders/A123/items', 'A123', '/orders/:id/items', (k) => `A${201 + k}`, (no) => `/orders/${no}/items`],
      ['/invoices/INV-042/lines', 'INV-042', '/invoices/:id/lines', (k) => `INV-${String(51 + k).padStart(3, '0')}`, (no) => `/invoices/${no}/lines`],
    ];
    for (const [path, no, pattern, nextNo, pathOf] of cases) {
      const allowed = [APP_ORIGIN + pattern, hashedRefS(go.sub(), pattern, APP_ORIGIN)];
      for (let k = 0; k < 6; k += 1) {
        const out = go(path, k);
        const label = `${path}: visit ${k + 1}`;
        assertNoLeak(JSON.stringify(factsOf(out)), [no], label);
        assertNoLeakInFiles(home, [no], label);
        assert.ok(allowed.includes(pageRefOf(out)), `${label}: the page ref is not the ${pattern} pattern`);
      }
      const nos = [];
      let out;
      for (let k = 0; k < 6; k += 1) {
        nos.push(nextNo(k));
        out = go(pathOf(nos.at(-1)), 20 + k);
        assertNoLeak(JSON.stringify(factsOf(out)), [no, ...nos], `${pattern}: number ${k + 1}`);
      }
      assert.equal(pageRefOf(out), APP_ORIGIN + pattern, `${pattern}: after 6 different record numbers the pattern is clear`);
      assertNoLeakInFiles(home, [no, ...nos], `${pattern}: after 6 record numbers`);
    }
  });

  test('M1 residue closed (m10): a sole tenant seen on 8 instances stays hashed; never readable', () => {
    const home = freshHome();
    const go = persistedRun(home);
    for (let k = 0; k < 8; k += 1) {
      const out = go('/acme-corp/tickets', k);
      const label = `visit ${k + 1}`;
      assertNoLeak(JSON.stringify(factsOf(out)), ['acme-corp'], label);
      assertNoLeakInFiles(home, ['acme-corp'], label);
      assert.match(String(pageRefOf(out)), /^https:\/\/app\.example\/:h[a-p]{16}$/,
        `${label}: RESIDUE closed: a sole tenant is content, so the page ref stays hashed`);
    }
  });

  test('M1 /tickets seen on 6 instances, with no other value at that position, is clear', () => {
    const home = freshHome();
    const go = persistedRun(home);
    let out;
    for (let k = 0; k < 6; k += 1) {
      out = go('/tickets', k);
      if (k < 4) assert.notEqual(pageRefOf(out), APP_ORIGIN + '/tickets', `visit ${k + 1}: not clear before 5 instances`);
    }
    assert.equal(pageRefOf(out), APP_ORIGIN + '/tickets');
  });
});

// Hashed variants (component, option_hash, options_count, hashed columns, hashed refs) stay.
const RETIRE_REASONS = new Set(['cell', 'content', 'rows', 'missed']);

function m2Setup() {
  const home = freshHome();
  const mem = openStore(home);
  const tally = newTally();
  const reader = createPageReader({ subkeyFor: mem.subkeyFor, keyId: mem.keyId, tally, now: () => T0, instancesNeeded: 5 });
  return { home, mem, reader, sub: mem.subkeyFor(APP), go: session(reader, APP), file: siteFileOf(home, APP) };
}
function commitOf(reader, mem) {
  assert.equal(typeof reader?.commit, 'function', 'reader.commit(store, site, result) must exist');
  return (out) => reader.commit(mem, APP, out);
}
const retiredOf = (out) => {
  assert.ok(Array.isArray(out?.retired), 'read() returns `retired`, an array of {slot, pattern, reason}');
  for (const r of out.retired) {
    assert.ok(RETIRE_REASONS.has(r?.reason), `a retired entry has reason cell, content, rows or missed: ${JSON.stringify(r?.reason)}`);
    assert.equal(typeof r?.slot, 'string', 'a retired entry names its slot');
    assert.equal(typeof r?.pattern, 'string', 'a retired entry names its pattern');
  }
  return out.retired;
};
/** A ticket: an Assignee select (options given), an optional chip, extra nodes, and Save. */
function ticketPage(i, { chip = 'Zara Quill', options = ['Zara Quill', 'Zed Moro'], extra = [] } = {}) {
  return snapshot(`/tickets/${5001 + i}`, 'Ticket | App', [
    node('heading', 'Ticket'),
    ...(options.length > 0 ? [node('combobox', 'Assignee', options.map((o) => node('option', o)), { attrs: { id: 'assignee' } })] : []),
    ...(chip ? [node('text', chip)] : []),
    ...extra,
    node('button', 'Save'),
  ], APP_ORIGIN);
}
function assertNotInStore(mem, texts, label) {
  const live = JSON.stringify(mem.load(APP).facts);
  const hist = JSON.stringify(mem.load(APP, { history: true }).facts);
  for (const t of texts) {
    assert.ok(!live.includes(t), `${label}: ${JSON.stringify(t)} is in a live fact`);
    assert.ok(!hist.includes(t), `${label}: ${JSON.stringify(t)} is still readable with load(site, {history: true})`);
  }
}

describe('M2 retirements reach the store and are purged (reader -> real store -> load)', () => {
  test('M2a PR #82 repro: 6 tickets with one assignee, then that name as a table cell: chip and every option purged', () => {
    const { home, mem, reader, sub, go, file } = m2Setup();
    const commit = commitOf(reader, mem);
    for (let i = 0; i < 6; i += 1) commit(go(ticketPage(i)));
    const before = readFileSync(file, 'utf8');
    assert.ok(before.includes('Zara Quill') && before.includes('Zed Moro'),
      'precondition: on every ticket and in no cell yet, the chip and the options went clear (design D3.1)');

    const list = go(snapshot('/team', 'Team | App', [node('table', 'Team', [
      node('row', '', [node('columnheader', 'Name')]),
      ...['Zara Quill', 'Quon Ilex', 'Qir Vash'].map((n) => node('row', '', [node('cell', n)])),
    ])], APP_ORIGIN));
    const hz = Hs(sub, 'Zara Quill');
    const byCell = retiredOf(list).filter((r) => r.reason === 'cell' && r.slot.endsWith(hz));
    assert.ok(byCell.length >= 2, `the chip slot and the option slot of "Zara Quill" are retired as cells (got ${byCell.length})`);

    const res = commit(list);
    assert.ok(Number.isSafeInteger(res?.appended) && res.appended >= 0, 'commit returns appended');
    assert.ok(Number.isSafeInteger(res?.purged) && res.purged >= 3, `chip text + both options purged (purged ${res?.purged})`);
    assertNotInStore(mem, ['Zara Quill', 'Zed Moro'], 'M2a');
    assertNoCanaryInFiles(home, ['Zara Quill', 'Zed Moro'], 'M2a');

    const live = mem.load(APP).facts;
    const Ca = cidS(sub, 'combobox', 'window', 'Assignee');
    mustHave(live, 'option_hash', [Ca, hz], 'the hashed option stays');
    mustHave(live, 'option_hash', [Ca, Hs(sub, 'Zed Moro')], 'the hashed option stays');
    mustHave(live, 'options_count', [Ca, 2]);
    assert.equal(ofKind(live, 'option').filter((f) => f.args[0] === Ca).length, 0, 'option is all or nothing: no option of that select left');
    const Cchip = cidS(sub, 'text', 'window', 'Zara Quill');
    assert.ok(live.some((f) => f.kind === 'component' && f.args[1] === Cchip && f.args[3] === hz), 'the chip is still located by its hash');
    mustHave(live, 'component_text', [cidS(sub, 'button', 'window', 'Save'), 'Save'], 'a clear fact not made from a retired slot stays');
  });

  test('M2b a chip clear on 5 tickets and missed on the 6th is purged from the store', () => {
    const chip = 'Quorin Vale';
    const { home, mem, reader, sub, go, file } = m2Setup();
    const commit = commitOf(reader, mem);
    for (let i = 0; i < 5; i += 1) commit(go(ticketPage(i, { chip, options: [] })));
    assert.ok(readFileSync(file, 'utf8').includes(chip), 'precondition: the chip is clear after 5 tickets');
    const sixth = go(ticketPage(5, { chip: null, options: [] }));
    const hc = Hs(sub, chip);
    assert.ok(retiredOf(sixth).some((r) => r.reason === 'missed' && r.slot.endsWith(hc)), 'the chip slot is retired as missed');
    const res = commit(sixth);
    assert.ok(Number.isSafeInteger(res?.purged) && res.purged >= 1, `the chip text is purged (purged ${res?.purged})`);
    assertNotInStore(mem, [chip], 'M2b');
    assertNoCanaryInFiles(home, [chip], 'M2b');
    const Cchip = cidS(sub, 'text', 'window', chip);
    assert.ok(mem.load(APP).facts.some((f) => f.kind === 'component' && f.args[1] === Cchip && f.args[3] === hc), 'still located by its hash');
  });

  test('M2c a text of a content class never reaches the store, through commit', () => {
    const email = 'help@quorin-desk.example';
    const phone = '+1 415 555 0199';
    const { home, mem, reader, go } = m2Setup();
    const commit = commitOf(reader, mem);
    for (let i = 0; i < 6; i += 1) commit(go(ticketPage(i, { options: [], extra: [node('text', email), node('text', phone)] })));
    assertNotInStore(mem, [email, phone], 'M2c');
    assertNoCanaryInFiles(home, [email, phone], 'M2c');
  });

  test('M2d commit with nothing retired appends in place and purges nothing: same inode, earlier bytes kept', () => {
    const { mem, reader, go, file } = m2Setup();
    const commit = commitOf(reader, mem);
    let prev = null;
    let ino = null;
    let last = null;
    for (let i = 0; i < 6; i += 1) {
      last = go(ticketPage(i, { options: [] }));
      assert.deepEqual(retiredOf(last), [], `ticket ${i + 1}: nothing retired`);
      const res = commit(last);
      assert.equal(res?.purged, 0, `ticket ${i + 1}: nothing purged`);
      const bytes = readFileSync(file);
      if (prev !== null) {
        assert.equal(statSync(file).ino, ino, `ticket ${i + 1}: same inode (in place, no rewrite)`);
        assert.ok(bytes.subarray(0, prev.length).equals(prev), `ticket ${i + 1}: every earlier byte kept`);
      }
      prev = bytes;
      ino = statSync(file).ino;
    }
    const again = commit(last);
    assert.equal(again?.appended, 0, 'the same result again appends nothing');
    assert.equal(again?.purged, 0);
    assert.ok(readFileSync(file).equals(prev), 'the file is unchanged');
    assert.equal(statSync(file).ino, ino);
  });
});

// Sabotage map: default instancesNeeded 5 -> 2; named nodes inside a row not counted as cells (D3.2 row items).
describe('m5 reader defaults and row items', () => {
  test('m5 no tally and no instancesNeeded: the reader uses 5 (4 instances hashed, the 5th clear)', () => {
    const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID });
    const go = session(reader, SHOP);
    const C = cid('button', 'window', 'Approve', SHOP);
    const page = (i) => snapshot(`/orders/${60001 + i}`, 'Order | Shop', [node('button', 'Approve')], SHOP_ORIGIN);
    for (let i = 0; i < 4; i += 1) mustNotHave(factsOf(go(page(i))), 'component_text', [C, 'Approve'], `after ${i + 1} instances`);
    mustHave(factsOf(go(page(4))), 'component_text', [C, 'Approve'], 'after 5 instances');
  });

  test('m5 a named node inside a data row that is not a cell is a row item (a cell): a Save button with its text never goes clear', () => {
    const { reader } = fixedReader();
    const go = session(reader, SHOP);
    const Csave = cid('button', 'window', 'Save', SHOP);
    const page = (base, i, withRowItem) => snapshot(`/${base}/${61001 + i}`, 'Case | Shop', [
      node('button', 'Save'),
      node('table', 'Notes', [
        node('row', '', [node('columnheader', 'Note')]),
        ...[0, 1, 2].map((k) => node('row', '', [
          node('cell', `Qnote vex ${i * 3 + k}`),
          ...(withRowItem ? [node('link', 'Save')] : []), // a child of the row, not of a cell
        ])),
      ]),
    ], SHOP_ORIGIN);
    for (let i = 0; i < 6; i += 1) {
      const facts = factsOf(go(page('cases', i, true)));
      assert.ok(!clearTexts(facts).includes('Save'), `case ${i + 1}: "Save" is a row item, so data: never clear`);
      mustNotHave(facts, 'component_text', [Csave, 'Save']);
    }
    // Control on a site where "Save" was never a row item: the same button goes clear after 5.
    const { reader: r2 } = fixedReader();
    const go2 = session(r2, 'memo.example');
    const C2 = cid('button', 'window', 'Save', 'memo.example');
    let out;
    for (let i = 0; i < 5; i += 1) {
      out = go2({ ...page('memos', i, false), url: `https://memo.example/memos/${61001 + i}` });
    }
    mustHave(factsOf(out), 'component_text', [C2, 'Save'], 'control: without the row item, Save is clear after 5');
  });
});
