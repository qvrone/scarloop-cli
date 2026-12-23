// When a data call the page fires becomes USABLE as the `page_call` rung, and that the deep link it rests on never
// leaves a value behind.
//
// Why it exists: S4a only watched. S4b is the point where the AI may stop reading the screen and read what the page
// itself loaded, so every number that decides it must come from a count the host made, and every way to be wrong must
// make the call LESS usable, never more:
//   - call_proven(K) is a boolean made from counts in the run and is never stored; the fact loader refuses a stored one.
//   - 5 distinct runs (DESIGN) must read the table both ways with the same rows AND read_class@1 must have held in
//     that very run; one mismatch, one audit difference or a new shape puts the count back to 0.
//   - a deep link is kept as its pattern and slot names only; the filled URL (the person's words) lives in memory.
// Data: the S4a fixture visits (the same record shape the runner collects), with the canary strings of that file.
// Hard numbers below (4 equivalences are not enough, 5 are; every 10th use) are written out, not imported, so a
// weakened constant in the code turns a row red.
import './temp-root.mjs';
import test, { before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadFacts } from '../src/site-memory/fact-loader.mjs';
import { BUILDER_OF, makeFact } from '../src/site-memory/facts.mjs';
import { LINK_CLASS_BUILDER } from '../src/site-memory/link-class.mjs';
import { deepLinkId, linkPatternOf } from '../src/site-memory/link-pattern.mjs';
import { recordReach } from '../src/site-memory/link-ok.mjs';
import { callProven, compareRows, deepLinkUrl, pageCallInputs } from '../src/site-memory/page-call.mjs';
import { ROUTE_WORDS } from '../src/site-memory/page-reader.mjs';
import { createSiteShadow } from '../src/site-memory/shadow.mjs';
import { MAX_LOAD_LIMIT } from '../src/site-memory/store.mjs';

const PKG = fileURLToPath(new URL('..', import.meta.url));
const T0 = 1_764_000_000_000;
const SITE = 'desk.example';
const ORIGIN = 'https://desk.example';
const WS = 'ws1';
const DEVICE = 'dev-s4b-test';
const STEP = 'read-open-tickets';
const TABLE = 't1';
const PAGE = 'https://desk.example/home';
const COMP = 'c1';
const okExec = () => ({ status: 0, stderr: '' });
const sha = (x) => createHash('sha256').update(x).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const newSalt = () => randomBytes(32).toString('hex');
const tag = (salt, canon) => createHmac('sha256', Buffer.from(salt, 'hex')).update('qvrone.observe.v1|' + canon).digest('hex').slice(0, 16);
const leafTag = (salt, v) => tag(salt, typeof v === 'number' ? (v === 0 ? '0' : String(v)) : String(v).slice(0, 256));

// Canaries: the person's words in a link, a slug in a path and the rows the page shows. None may be kept anywhere.
const CANARY_Q = 'Jane QVCANARYq';
const CANARY_SLUG = 'qvslugacme';
const SUBJECTS = ['Printer jam QVCANARYa', 'Refund for QVCANARYb', 'Login loop QVCANARYc', 'VPN down QVCANARYd', 'Invoice QVCANARYe', 'Laptop QVCANARYf'];
const PEOPLE = ['Zelda QVCANARYp', 'Yusuf QVCANARYq2', 'Xena QVCANARYr', 'Wim QVCANARYs', 'Vera QVCANARYt', 'Uma QVCANARYu'];
const IDS = [101, 102, 103, 104, 105, 106];
const TOTALS = [1234.5, 99, 15.25, 3000, 42, 7.5];
const VALUES = [...IDS, ...SUBJECTS, ...TOTALS];
const SHAPE = Object.freeze(['$:object', '$/items:array', '$/items/[]:object', '$/items/[]/id:number', '$/items/[]/subject:string', '$/items/[]/total:number', '$/page:number']);
const SHAPE_2 = Object.freeze([...SHAPE, '$/items/[]/owner:string']);
const ROUTE = new Set([...ROUTE_WORDS, 'api']);
const CALL_ROWS = IDS.map((id, i) => [id, SUBJECTS[i]]);
const SCREEN_ROWS = IDS.map((id, i) => [String(id), SUBJECTS[i]]);

let siteRule;
before(async () => {
  execFileSync(process.execPath, [join(PKG, 'scripts/build-site-rule.mjs')], { cwd: PKG, stdio: 'pipe' });
  ({ siteRule } = await import(pathToFileURL(join(PKG, 'dist/site-rule.mjs')).href));
  assert.equal(siteRule?.available, true, `the built site rule loads: ${siteRule?.reason}`);
});

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55s4b-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((p) => join(dir, p)).filter((p) => statSync(p).isFile());
}
const factsOf = (sh) => {
  const l = sh.store.load(SITE, { limit: MAX_LOAD_LIMIT });
  return Array.isArray(l?.facts) ? l.facts : [];
};
const ofKind = (facts, kind) => facts.filter((f) => f?.kind === kind);
const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, error }; } };

function shadowOn(home, rule = siteRule, env = { SCARLOOP_SITES: 'shadow' }) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return createSiteShadow({ home, workspaceId: WS, auditFile: join(home, 'audit.jsonl'), privateKey, publicKey, rule, now: () => T0, env, exec: okExec, deviceId: DEVICE });
}

/** A record as the runner's collect gives it for the page's own data call, fired after the followed deep link. */
function record(salt, o = {}) {
  return {
    method: o.method ?? 'GET', status: 200, stamp: o.stamp ?? 'link', media: 'json', setCookie: false, own: true,
    pathShape: [tag(salt, o.tenant ?? CANARY_SLUG), tag(salt, 'api'), tag(salt, 'tickets')],
    params: [{ name: 'status', type: 'text' }],
    shape: [...(o.shape ?? SHAPE)], leaves: VALUES.map((v) => leafTag(salt, v)), cut: false,
  };
}

/**
 * One observed visit i of the deep link; returns the shadow's answer. From the 4th visit of one shape read_class@1 holds
 * (3 earlier runs), so each of those visits leaves call_read(K, H, run-i).
 */
function visit(sh, i, o = {}) {
  const s = newSalt();
  const reply = { records: [record(s, o)], counts: { seen: 1, parsed: 1, kept: 1 }, generation: i, capped: false };
  const tables = [{ id: TABLE, columns: [IDS.map(String), SUBJECTS, PEOPLE] }];
  return sh.observeVisit(SITE, { reply, salt: s, tables, runId: `run-${i}`, at: T0 + i * 1000, link: { page: PAGE, id: COMP } });
}

const LEARNED_HREF = `/tickets?status=3&q=${encodeURIComponent(CANARY_Q)}`;
const live = (f) => f.validTo === undefined;
const shadowLog = (home) => filesUnder(home).find((f) => f.endsWith('.shadow.jsonl'));
const lastLine = (home) => JSON.parse(readFileSync(shadowLog(home), 'utf8').trim().split('\n').at(-1));

/** The world: the deep link learned and reached by 3 runs, `visits` observed visits of its call. */
function world(o = {}) {
  const home = freshHome();
  const sh = shadowOn(home, o.rule === undefined ? siteRule : o.rule);
  assert.notEqual(sh.mode, 'off');
  const base = (n) => ({ src: 'run', auditSeq: n, evidence: sha('seed' + n) });
  sh.store.append(SITE, [makeFact({ kind: 'link_safe_at', args: [PAGE, COMP], src: 'run', builder: LINK_CLASS_BUILDER, runId: 'run-seed', auditSeq: 1, validFrom: T0 - 50_000, evidence: sha('safe') })]);
  for (let r = 1; r <= (o.reaches ?? 3); r += 1) recordReach(sh.store, SITE, { page: PAGE, id: COMP, runId: `run-reach-${r}`, at: T0 - 40_000 + r, base: base(r) });
  const link = sh.recordLink(SITE, { page: PAGE, id: COMP, origin: ORIGIN, href: LEARNED_HREF, name: 'Open tickets', optionParams: ['status'], runId: 'run-link', at: T0 - 30_000 });
  const outs = [];
  for (let i = 1; i <= (o.visits ?? 8); i += 1) outs.push(visit(sh, i));
  const K = outs.length > 0 ? ofKind(outs[0].facts, 'call')[0]?.args?.[0] : undefined;
  return { home, sh, link, outs, K };
}

/** Equivalence of run i (a visit with call_read when i >= 4). */
const equiv = (sh, K, i, o = {}) => sh.recordEquivalence(SITE, { K, runId: `run-${i}`, at: T0 + 100_000 + i, callRows: o.callRows ?? CALL_ROWS, screenRows: o.screenRows ?? SCREEN_ROWS });
const provenOf = (sh, K) => callProven(loadFacts(factsOf(sh)).accepted.filter(live), K);

describe('A55 S4b: rows compared in memory (compareRows)', () => {
  test('equal rows in canonical form: 1234.5 = "1,234.50", text trimmed; the order matters', () => {
    assert.equal(compareRows([[1234.5, 'a']], [['1,234.50', ' a ']]).equal, true);
    assert.equal(compareRows([[1, 'a'], [2, 'b']], [['2', 'b'], ['1', 'a']]).equal, false, 'a different order is a mismatch (fail closed)');
    assert.equal(compareRows([[1, 'a']], [[1, 'b']]).equal, false);
    assert.equal(compareRows([[1, 'a']], [[1, 'a'], [2, 'b']]).equal, false, 'a different number of rows');
  });
  test('no rows, or a reading that is not rows, is no evidence: not comparable, never equal', () => {
    for (const [a, b] of [[[], [[1]]], [[[1]], []], [null, [[1]]], [[[1]], 'x'], [[{ a: 1 }], [[1]]], [[[NaN]], [[1]]]]) {
      const r = compareRows(a, b);
      assert.equal(r.equal, false);
      assert.equal(r.comparable, false);
    }
  });
  test('the reason holds no cell', () => {
    const r = compareRows([['QVCANARYcell']], [['QVCANARYother']]);
    assert.ok(!JSON.stringify(r).includes('QVCANARY'));
  });
});

describe('T14 equivalence counting makes call_proven; a mismatch, an audit difference or a new shape takes it away', () => {
  test('visit 4 is the first with read_class@1 (3 earlier runs); the call feeds the table and the link made it (page_made)', () => {
    const w = world({ visits: 4 });
    assert.match(String(w.K), /^k[0-9a-f]{12}$/);
    const stored = factsOf(w.sh);
    assert.deepEqual(ofKind(stored, 'call_read').map((f) => f.args[2]), ['run-4']);
    assert.ok(ofKind(stored, 'page_made').some((f) => f.args[0] === w.K && f.args[1] === deepLinkId(PAGE, COMP)), 'page_made(K, U) from the stamp link');
    assert.ok(ofKind(stored, 'feeds').some((f) => f.args[0] === w.K && f.args[1] === TABLE));
  });

  test('4 equivalences: not proven; the 5th: proven (counts only, distinct runs, each with read_class@1 in that run)', () => {
    const w = world();
    for (let i = 4; i <= 7; i += 1) {
      const r = equiv(w.sh, w.K, i);
      assert.equal(r.verdict, 'match', `run ${i}: ${r.failed ?? r.why}`);
      assert.equal(r.proven, false, `after ${i - 3} equivalences`);
      assert.equal(r.matches, i - 3);
    }
    assert.equal(provenOf(w.sh, w.K).proven, false, '4 equivalences are not enough');
    const fifth = equiv(w.sh, w.K, 8);
    assert.equal(fifth.verdict, 'match');
    assert.equal(fifth.proven, true, '5 are');
    assert.equal(provenOf(w.sh, w.K).matches, 5);
  });

  test('the same run twice counts once', () => {
    const w = world();
    for (let n = 0; n < 6; n += 1) equiv(w.sh, w.K, 4);
    assert.equal(provenOf(w.sh, w.K).matches, 1);
  });

  test('one mismatch puts the count back to 0; five more are needed', () => {
    const w = world({ visits: 12 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    assert.equal(provenOf(w.sh, w.K).proven, true);
    const bad = equiv(w.sh, w.K, 9, { callRows: [[101, 'Printer jam changed']] , screenRows: [['101', 'Printer jam QVCANARYa']] });
    assert.equal(bad.verdict, 'mismatch');
    assert.equal(bad.proven, false);
    assert.equal(bad.matches, 0);
    for (let i = 10; i <= 11; i += 1) equiv(w.sh, w.K, i);
    assert.equal(provenOf(w.sh, w.K).proven, false, 'two more are not five');
    assert.equal(provenOf(w.sh, w.K).matches, 2);
  });

  test('a run whose visit was not a read under read_class@1 is not counted (no call_read in that run)', () => {
    const w = world({ visits: 3 }); // runs 1-3 have no call_read
    const r = equiv(w.sh, w.K, 2);
    assert.match(String(r.failed), /read_class@1 did not hold/);
    assert.equal(ofKind(factsOf(w.sh), 'call_equiv').length, 0, 'nothing was recorded');
  });

  test('a MISMATCH in a run with no call_read is still recorded: matches fall to 0 and the call is not proven (no fail-open)', () => {
    const w = world({ visits: 8 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    assert.equal(provenOf(w.sh, w.K).proven, true, 'proven before');
    const r = w.sh.recordEquivalence(SITE, { K: w.K, runId: 'run-2', at: T0 + 300_000, callRows: CALL_ROWS, screenRows: SCREEN_ROWS.slice(1) }); // run-2 has no call_read
    assert.equal(r.failed, undefined);
    assert.equal(r.verdict, 'mismatch');
    assert.equal(r.proven, false);
    assert.equal(r.matches, 0);
    assert.equal(provenOf(w.sh, w.K).proven, false);
  });

  test('an audit DIFFERENCE in a run with no call_read is still recorded and demotes; an audit match there is not counted', () => {
    const w = world({ visits: 8 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    const okNoRead = w.sh.recordAudit(SITE, { K: w.K, runId: 'run-2', at: T0 + 200_000, callRows: CALL_ROWS, screenRows: SCREEN_ROWS });
    assert.match(String(okNoRead.failed), /read_class@1 did not hold/);
    assert.equal(provenOf(w.sh, w.K).proven, true, 'a match without a read changes nothing');
    const d = w.sh.recordAudit(SITE, { K: w.K, runId: 'run-2', at: T0 + 200_001, callRows: CALL_ROWS, screenRows: SCREEN_ROWS.slice(1) });
    assert.equal(d.failed, undefined);
    assert.equal(d.verdict, 'differ');
    assert.equal(d.demoted, true);
    assert.equal(d.proven, false);
    assert.equal(provenOf(w.sh, w.K).matches, 0);
  });

  test('an equivalence written for a run with no call_read, or under another shape, is not counted (the count checks it too)', () => {
    const w = world({ visits: 8 });
    equiv(w.sh, w.K, 4);
    equiv(w.sh, w.K, 5);
    const H = ofKind(factsOf(w.sh), 'call_shape')[0].args[1];
    const forge = (h, run) => makeFact({ kind: 'call_equiv', args: [w.K, h, run, 'match'], src: 'run', builder: { name: 'page_call', version: '1' }, runId: run, auditSeq: 1, validFrom: T0 + 150_000, evidence: sha('f' + run), keyId: w.sh.store.keyId });
    w.sh.store.append(SITE, [forge(H, 'run-1'), forge(H, 'run-2'), forge(H, 'run-3'), forge(sha('another shape'), 'run-6'), forge(sha('another shape'), 'run-7')]);
    const p = provenOf(w.sh, w.K);
    assert.equal(p.matches, 2, 'only the two real ones');
    assert.equal(p.proven, false);
  });

  test('a record stamped press gives no page_made, even when a deep link was named for the visit', () => {
    const w = world({ visits: 0 });
    visit(w.sh, 1, { stamp: 'press' });
    assert.equal(ofKind(factsOf(w.sh), 'page_made').length, 0);
    visit(w.sh, 2, { stamp: 'link' });
    assert.equal(ofKind(factsOf(w.sh), 'page_made').length, 1);
  });

  test('no rows is neither a match nor a mismatch: nothing recorded', () => {
    const w = world({ visits: 4 });
    const r = equiv(w.sh, w.K, 4, { callRows: [], screenRows: [] });
    assert.equal(typeof r.failed, 'string');
    assert.equal(ofKind(factsOf(w.sh), 'call_equiv').length, 0);
  });

  test('an audit difference demotes: the count restarts; an audit match changes nothing', () => {
    const w = world({ visits: 12 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    const ok = w.sh.recordAudit(SITE, { K: w.K, runId: 'run-9', at: T0 + 200_000, callRows: CALL_ROWS, screenRows: SCREEN_ROWS, pagerTotal: 6 });
    assert.equal(ok.verdict, 'match');
    assert.equal(ok.proven, true, 'a matching audit keeps it');
    const diff = w.sh.recordAudit(SITE, { K: w.K, runId: 'run-10', at: T0 + 200_001, callRows: CALL_ROWS, screenRows: SCREEN_ROWS.slice(0, 5) });
    assert.equal(diff.verdict, 'differ');
    assert.equal(diff.demoted, true);
    assert.equal(diff.proven, false);
    assert.equal(provenOf(w.sh, w.K).matches, 0);
  });

  test("the call's row count against the page's own pager: a different total is a difference", () => {
    const w = world({ visits: 9 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    const r = w.sh.recordAudit(SITE, { K: w.K, runId: 'run-9', at: T0 + 200_000, callRows: CALL_ROWS, screenRows: SCREEN_ROWS, pagerTotal: 40 });
    assert.equal(r.verdict, 'differ');
    assert.equal(r.proven, false);
  });

  test('a new shape: the matches under the old shape do not count; the call is not proven until it is seen and checked again', () => {
    const w = world({ visits: 8 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    assert.equal(provenOf(w.sh, w.K).proven, true);
    visit(w.sh, 9, { shape: SHAPE_2 });
    const p = provenOf(w.sh, w.K);
    assert.equal(p.proven, false);
    assert.equal(p.matches, 0);
  });

  test('call_proven is never stored and the loader refuses one; an equivalence made by another builder is refused and not counted', () => {
    const w = world({ visits: 8 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    const forged = { ...ofKind(factsOf(w.sh), 'feeds')[0], kind: 'call_proven', args: [w.K] };
    assert.equal(loadFacts([forged]).accepted.length, 0, 'a stored call_proven is refused by name');
    const H = ofKind(factsOf(w.sh), 'call_shape')[0].args[1];
    const wrong = makeFact({ kind: 'call_equiv', args: [w.K, H, 'run-forged', 'match'], src: 'run', builder: { name: 'observe_host', version: '1' }, runId: 'run-forged', auditSeq: 1, validFrom: T0 + 1, evidence: sha('x'), keyId: w.sh.store.keyId });
    w.sh.store.append(SITE, [wrong]);
    assert.equal(BUILDER_OF.call_equiv, 'page_call');
    assert.equal(loadFacts([wrong]).accepted.length, 0, 'the loader refuses the wrong builder');
    assert.equal(provenOf(w.sh, w.K).matches, 5, 'the forged equivalence is not counted');
    for (const f of filesUnder(w.home).filter((x) => !x.endsWith('.key'))) assert.ok(!readFileSync(f, 'utf8').includes('"call_proven"'), `call_proven is in no stored line (${f})`);
  });

  test('every 10th use is audited; an asset change always; a difference restarts the count', () => {
    const w = world({ visits: 8 });
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    assert.equal(w.sh.auditDue(SITE, w.K).due, false, 'use 1');
    assert.equal(w.sh.auditDue(SITE, w.K, { assetChanged: true }).due, true);
    for (let u = 1; u <= 9; u += 1) {
      const r = w.sh.recordUse(SITE, { K: w.K, runId: `run-use-${u}`, at: T0 + 300_000 + u });
      assert.equal(r.appended, 1, `use ${u}`);
      assert.equal(r.due, u === 9, `use ${u + 1} is due only at the 10th`);
    }
    assert.equal(w.sh.auditDue(SITE, w.K).due, true, 'the 10th use');
    w.sh.recordAudit(SITE, { K: w.K, runId: 'run-8', at: T0 + 400_000, callRows: CALL_ROWS, screenRows: SCREEN_ROWS.slice(1) });
    assert.equal(w.sh.auditDue(SITE, w.K).uses, 0, 'a difference restarts the count');
  });

  test('a call that is not proven is not used: recordUse refuses it', () => {
    const w = world({ visits: 6 });
    const r = w.sh.recordUse(SITE, { K: w.K, runId: 'run-use-1', at: T0 + 1 });
    assert.equal(r.appended, 0);
    assert.match(String(r.failed), /not proven/);
  });
});

describe('the deep link pattern: names only (D7)', () => {
  const link = (href, o = {}) => linkPatternOf({ origin: ORIGIN, href, name: 'Open tickets', ...o });
  test('a pattern and slot names; a slot is an option when the page offers the value, else an input; no value is kept', () => {
    const r = link(LEARNED_HREF, { optionParams: ['status'] });
    assert.deepEqual(r, { pattern: ORIGIN + '/tickets', slots: [{ name: 'status', kind: 'option' }, { name: 'q', kind: 'input' }] });
    assert.ok(!JSON.stringify(r).includes('QVCANARY') && !JSON.stringify(r).includes('Jane'));
  });
  test('refused: another origin, a record id or slug in the path, a verb, a committing name, a method, a doubled name', () => {
    for (const [href, o] of [
      ['https://other.example/tickets', {}],
      ['/tickets/4821?status=1', {}],
      [`/${CANARY_SLUG}/tickets`, {}],
      ['/tickets/archive', {}],
      ['/tickets?delete=1', {}],
      ['/tickets', { name: 'Delete all' }],
      ['/tickets', { method: 'post' }],
      ['/tickets?a=1&a=2', {}],
      ['/tickets/../logout', {}],
      ['//evil.example/tickets', {}],
    ]) assert.equal(typeof link(href, o).failed, 'string', href);
  });
  test('a link with a user part or another scheme is refused', () => {
    assert.equal(typeof link('https://u:p@desk.example/tickets').failed, 'string');
    assert.equal(typeof link('javascript:alert(1)').failed, 'string');
  });
  test('recordLink stores link(U, Pattern) and link_param names: no query, no value, no canary', () => {
    const w = world({ visits: 0 });
    assert.equal(typeof w.link.deepLink, 'string');
    const stored = factsOf(w.sh);
    assert.deepEqual(ofKind(stored, 'link').map((f) => f.args), [[deepLinkId(PAGE, COMP), ORIGIN + '/tickets']]);
    assert.deepEqual(ofKind(stored, 'link_param').map((f) => f.args.slice(1)).sort(), [['q', 'input'], ['status', 'option']]);
    for (const f of filesUnder(w.home).filter((x) => !x.endsWith('.key'))) assert.ok(!readFileSync(f, 'utf8').includes('QVCANARY'), f);
  });
});

describe('filling the deep link in memory (D7)', () => {
  const OPTIONS = [{ name: 'status', label: 'Open', value: '3' }, { name: 'status', label: 'Closed', value: '4' }];
  test('every slot from a live option or the step input; the url is returned and nothing else', () => {
    const w = world({ visits: 0 });
    const r = w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs: { status: 'open', q: CANARY_Q }, liveOptions: OPTIONS });
    assert.equal(r.url, `${ORIGIN}/tickets?status=3&q=${encodeURIComponent(CANARY_Q)}`);
  });
  test('a slot with no input, an option no live option has, a word with two values: no url', () => {
    const w = world({ visits: 0 });
    assert.equal(w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs: { status: 'open' }, liveOptions: OPTIONS }).url, null, 'q has no value');
    assert.equal(w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs: { status: 'urgent', q: 'x' }, liveOptions: OPTIONS }).url, null);
    const two = [...OPTIONS, { name: 'status', label: 'Open', value: '9' }];
    assert.equal(w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs: { status: 'open', q: 'x' }, liveOptions: two }).url, null);
  });
  test("a value cannot add a parameter, a path or another origin: it is one encoded query value", () => {
    const w = world({ visits: 0 });
    const r = w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs: { status: 'open', q: 'x&delete=1#../../logout' }, liveOptions: OPTIONS });
    assert.equal(new URL(r.url).origin, ORIGIN);
    assert.equal(new URL(r.url).pathname, '/tickets');
    assert.deepEqual([...new URL(r.url).searchParams.keys()], ['status', 'q']);
  });
  test('no stored pattern, or a stored slot named like a verb (a forged link_param): no url', () => {
    const w = world({ visits: 0 });
    assert.equal(w.sh.deepLinkUrl(SITE, { page: PAGE, link: 'c9', inputs: {} }).url, null);
    const U = deepLinkId(PAGE, COMP);
    const forged = makeFact({ kind: 'link_param', args: [U, 'delete', 'input'], src: 'run', builder: { name: 'link_pattern', version: '1' }, runId: 'run-f', auditSeq: 1, validFrom: T0, evidence: sha('f') });
    w.sh.store.append(SITE, [forged]);
    assert.equal(w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs: { status: 'open', q: 'x', delete: '1' }, liveOptions: OPTIONS }).url, null);
  });
});

describe('the rule: page_call is chosen only when every input has a builder behind it', () => {
  const spec = (o = {}) => ({
    step: STEP, runId: 'run-now', pageLive: true, readOnly: true, policy: { mark: null, robotsText: '', aiDisallow: [], path: '/tickets' },
    pageCall: { table: TABLE, page: PAGE, link: COMP, inputs: { status: 'open', q: CANARY_Q }, liveOptions: [{ name: 'status', label: 'Open', value: '3' }], signedIn: true, ...o },
  });
  const proven = (w, n = 5) => { for (let i = 4; i < 4 + n; i += 1) equiv(w.sh, w.K, i); };

  test('a proven call, a link reached by 3 runs, every slot filled, signed in: the real rule chooses page_call; the answer holds no url', () => {
    const w = world();
    proven(w);
    const d = w.sh.shadowStep(SITE, spec());
    assert.equal(d.outcome, 'choose');
    assert.equal(d.rung, 'page_call');
    assert.ok(!JSON.stringify(d).includes('QVCANARY'));
    assert.equal(lastLine(w.home).rung, 'page_call');
    assert.equal(lastLine(w.home).pageCall.ready, true);
  });

  test('4 equivalences: the screen is read, and the line says how many are missing', () => {
    const w = world();
    proven(w, 4);
    const d = w.sh.shadowStep(SITE, spec());
    assert.equal(d.rung, 'screen');
    const line = lastLine(w.home);
    assert.equal(line.pageCall.ready, false);
    assert.match(line.pageCall.why, /4 checked equivalence/);
  });

  for (const [name, mk, wo] of [
    ['a link reached by only 2 runs', () => ({}), { reaches: 2 }],
    ['a slot with no input', () => ({ inputs: { status: 'open' } }), {}],
    ['not signed in', () => ({ signedIn: false }), {}],
    ["the page's scripts changed (asset)", () => ({ assetChanged: true }), {}],
    ['an option the page does not offer', () => ({ inputs: { status: 'urgent', q: 'x' } }), {}],
  ]) {
    test(`${name}: not page_call`, () => {
      const w = world(wo);
      proven(w);
      const d = w.sh.shadowStep(SITE, spec(mk()));
      assert.notEqual(d.rung, 'page_call');
    });
  }

  test('a write step (not read only) never uses page_call', () => {
    const w = world();
    proven(w);
    const d = w.sh.shadowStep(SITE, { ...spec(), readOnly: false });
    assert.notEqual(d.rung, 'page_call');
  });

  test('robots that disallow the path withhold page_call (D13)', () => {
    const w = world();
    proven(w);
    const d = w.sh.shadowStep(SITE, { ...spec(), policy: { mark: null, robotsText: 'User-agent: *\nDisallow: /tickets', aiDisallow: [], path: '/tickets' } });
    assert.notEqual(d.rung, 'page_call');
  });

  test('pageCallInputs is built from the facts: nothing given by the caller makes call_proven or link_ok', () => {
    const w = world();
    const r = pageCallInputs(factsOf(w.sh), spec().pageCall && { ...spec().pageCall, step: STEP });
    assert.equal(r.facts.call_proven, undefined);
    assert.ok(r.facts.link_ok, 'link_ok from the 3 reaches');
    const forged = pageCallInputs(factsOf(w.sh), { ...spec().pageCall, step: STEP, callProven: [w.K], linkOk: true });
    assert.equal(forged.facts.call_proven, undefined, 'an extra field is never read');
  });

  test('shadow off: the new methods do nothing and create nothing', () => {
    const home = freshHome();
    const sh = shadowOn(home, siteRule, {});
    for (const m of ['recordLink', 'recordEquivalence', 'recordAudit', 'recordUse', 'auditDue', 'deepLinkUrl']) assert.deepEqual(sh[m](SITE, {}), { mode: 'off' }, m);
    assert.deepEqual(readdirSync(home), []);
  });
});

describe('T19 values used in links reach no store file, log, audit line or reply', () => {
  test('the person\'s words in ?q= and a slug are in no file under home, no reply and no shadow line; the url exists only in memory', () => {
    const w = world();
    for (let i = 4; i <= 8; i += 1) equiv(w.sh, w.K, i);
    const replies = [];
    const inputs = { status: 'open', q: CANARY_Q };
    const liveOptions = [{ name: 'status', label: 'Open', value: '3' }];
    // The url is real and holds the canary, so the scan below is not vacuous.
    const url = w.sh.deepLinkUrl(SITE, { page: PAGE, link: COMP, inputs, liveOptions });
    assert.ok(url.url.includes(encodeURIComponent(CANARY_Q)), 'the filled url holds the person\'s words');
    replies.push(w.link, w.sh.recordUse(SITE, { K: w.K, runId: 'run-use-1', at: T0 + 500_000 }), w.sh.auditDue(SITE, w.K));
    replies.push(w.sh.shadowStep(SITE, { step: STEP, runId: 'run-now', pageLive: true, readOnly: true, policy: { mark: null, robotsText: '', aiDisallow: [], path: '/tickets' }, pageCall: { table: TABLE, page: PAGE, link: COMP, inputs, liveOptions, signedIn: true } }));
    replies.push(w.sh.recordAudit(SITE, { K: w.K, runId: 'run-8', at: T0 + 500_001, callRows: CALL_ROWS, screenRows: SCREEN_ROWS }));
    const needles = [CANARY_Q, 'QVCANARYq', encodeURIComponent(CANARY_Q), 'Jane', CANARY_SLUG, 'status=3', '?q=', ...SUBJECTS, ...PEOPLE];
    for (const r of replies) for (const n of needles) assert.ok(!JSON.stringify(r).includes(n), `${n} is not in a reply`);
    const files = filesUnder(w.home).filter((f) => !f.endsWith('.key'));
    assert.ok(files.length >= 3, 'the store, the audit and the shadow log exist');
    assert.ok(files.some((f) => f.endsWith('.shadow.jsonl')), 'the shadow log was written');
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const n of needles) assert.ok(!text.includes(n), `${n} is not in ${f}`);
    }
    // And the facts of the deep link itself hold the pattern and the names, nothing of the query.
    assert.deepEqual(ofKind(factsOf(w.sh), 'link').map((f) => f.args[1]), [ORIGIN + '/tickets']);
  });

  test('a path slug in the learned link is refused, so it can never be stored', () => {
    const w = world({ visits: 0 });
    const r = w.sh.recordLink(SITE, { page: PAGE, id: 'c2', origin: ORIGIN, href: `/${CANARY_SLUG}/tickets?q=x`, name: 'Mine', runId: 'run-link2', at: T0 });
    assert.match(String(r.failed), /record id or a slug/);
    for (const f of filesUnder(w.home).filter((x) => !x.endsWith('.key'))) assert.ok(!readFileSync(f, 'utf8').includes(CANARY_SLUG), f);
  });

  test('deepLinkUrl as a pure function takes the stored facts only', () => {
    const w = world({ visits: 0 });
    assert.equal(deepLinkUrl(factsOf(w.sh), { page: PAGE, link: COMP, inputs: { status: 'open', q: 'a' }, liveOptions: [{ name: 'status', label: 'Open', value: '3' }] }).url, `${ORIGIN}/tickets?status=3&q=a`);
  });
});
