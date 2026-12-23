// round C tests: the site ledger through real audit lines (m-f) and the shadow caller (m21).
//
// Why these exist: the site memory is trusted only through the signed digest of each site file, and after a restart the
// only record of those digests is the signed run audit. So the ledger must come back from real audit lines EXACTLY as it
// was (a skipped line would change which file is accepted), a broken chain must give an empty ledger (every site file is
// then unsigned and named), and the audit chain must keep verifying whatever crash order happened. The shadow caller is
// the first real caller of the site rule: it learns pages into the signed store and records what the rule worked out
// for a step, and it never performs the step.
//
// Pins this file makes beyond the brief (spelled out so the build round can match them):
//  - the writer mapping: tool 'sites.store', ruleId 'sites.write:<site key>', ruleVersion 1, decision 'allow'; an intent
//    is PENDING (actionDigest = intended digest, readbackDigest null); a committed of the open intent's digest is ONE
//    VERIFIED line with the intent's runId (readbackDigest = the digest); a committed with no open intent of that digest
//    is PENDING + VERIFIED back to back; a new intent while one is open first writes UNCERTAIN with the open intent's
//    paired fields. A writer created on a file whose last line is an open sites.store PENDING treats it as open.
//  - the shadow object exposes `store` (the signed store it opened) and `close()`; stepSpec.step is the step name
//    written to the shadow log; stepSpec.act is a callback the shadow must never call.
//  - a rule whose decide THROWS is recorded as outcome 'rule_error' and shadowStep does not throw.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastLineOf, sealRecord, verifyAuditFiles } from '../src/audit.mjs';
import { createSiteLedger } from '../src/site-memory/site-ledger.mjs';
import { openSiteMemory } from '../src/site-memory/store.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { createTally } from '../src/site-memory/tally.mjs';
import { createSiteAuditWriter, rebuildLedgerFromAudit, siteOfRuleId } from '../src/site-memory/site-audit.mjs';
import { createSiteShadow } from '../src/site-memory/shadow.mjs';
import { SITE, makeCorpus } from './fixtures/site-memory/corpus.mjs';

const T0 = 1_764_000_000_000;
const WS = 'ws1';
const DEVICE = 'dev-s2b-test';
const A = 'a.example';
const B = 'b.example';
const C3 = 'c.example';
const okExec = () => ({ status: 0, stderr: '' });
const sha = (x) => createHash('sha256').update(x).digest('hex');
const dg = (n) => sha('digest-' + n);
const SHADOW_LINE_KEYS = ['at', 'clause', 'ms', 'outcome', 'ruleSha256', 'rung', 'site', 'source', 'step'];

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55s2b-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey, privateKey, auditKey: privateKey.export({ type: 'pkcs8', format: 'der' }) };
}
const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, error }; } };
const auditLines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)) : []);
const siteLines = (file) => auditLines(file).filter((r) => r.tool === 'sites.store');
const wsDirOf = (home) => join(home, 'data', 'sites', WS);
const siteFileOf = (home, site) => join(wsDirOf(home), site + '.jsonl');
const fileDigest = (path) => sha(readFileSync(path));
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((p) => join(dir, p)).filter((p) => statSync(p).isFile());
}
function newWriter(file, k) {
  return createSiteAuditWriter({ file, privateKey: k.privateKey, deviceId: DEVICE, workspaceId: WS, now: () => T0 });
}
/** The ledger's hooks wired to call the CURRENT writer (so a test can swap writers to play a restart). */
function wiredLedger(getWriter) {
  const ledger = createSiteLedger();
  const w = ledger.wire({
    hooks: {
      intent: (s, d) => getWriter().writeIntent(s, d),
      committed: (s, d) => getWriter().writeCommitted(s, d),
    },
  });
  return { ledger, hooks: w.hooks };
}
function openSigned(home, k, ledger, own) {
  return openSiteMemory({
    home, workspaceId: WS, env: { SCARLOOP_SITES: 'shadow' }, exec: okExec, now: () => T0, auditKey: k.auditKey,
    ...ledger.wire({ hooks: own }),
  });
}
function readerFor(store) {
  return createPageReader({ subkeyFor: (s) => store.subkeyFor(s), keyId: store.keyId, tally: createTally({ instancesNeeded: 5, now: () => T0 }), now: () => T0, instancesNeeded: 5 });
}
function factsFrom(reader, snap, n) {
  const out = reader.read(snap, { site: SITE, runId: `run-${n}`, auditSeq: n, at: T0 + n * 1000 });
  const facts = Array.isArray(out?.facts) ? out.facts : [];
  assert.ok(facts.length > 0, `the page reader made facts from visit ${n} (fixture sanity)`);
  return facts;
}
/** Appends one sealed foreign line (another tool of the harness) to the chain. */
function appendForeign(file, k, fields) {
  const prev = existsSync(file) ? lastLineOf(file) : null;
  const { line } = sealRecord({ deviceId: DEVICE, workspaceId: WS, at: new Date(T0).toISOString(), ...fields }, prev, k.privateKey);
  appendFileSync(file, line + '\n', { mode: 0o600 });
}
const stateOf = (ledger, sites) => Object.fromEntries(sites.map((s) => [s, { signed: ledger.signedDigest(s) ?? null, pending: ledger.pendingDigest(s) ?? null }]));

// =====================================================================================================================
// m-f: the writer and the rebuild
describe('m-f the site ledger through real audit lines', () => {
  test('siteOfRuleId reads the site key of a sites.write rule id only', () => {
    assert.equal(siteOfRuleId('sites.write:desk.example'), 'desk.example');
    assert.equal(siteOfRuleId('sites.write:a.example'), 'a.example');
    assert.equal(siteOfRuleId('ask_or_act.rules_add:config'), null);
    assert.equal(siteOfRuleId('sites.write:'), null, 'no site key');
    assert.equal(siteOfRuleId('sites.write:Not A Site'), null, 'not a valid site key');
    assert.equal(siteOfRuleId(42), null);
  });

  test('(a) restart: lines verify, map as pinned, and the rebuilt ledger has the same events (M1 and a lost commit)', () => {
    const home = freshHome();
    const k = keys();
    const file = join(home, 'audit.jsonl');
    let writer = newWriter(file, k);
    const { ledger, hooks } = wiredLedger(() => writer);

    hooks.intent(A, dg(1));
    // Synchronous: the line is on disk when writeIntent returns.
    assert.equal(siteLines(file).length, 1, 'the intent line is on disk as soon as the hook returns');
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the audit file is 0600');
    hooks.committed(A, dg(1));
    hooks.intent(A, dg(2)); // its commit is lost (the process kept going, the committed line never came)
    hooks.intent(A, dg(3)); // closes the open intent with UNCERTAIN first
    hooks.committed(A, dg(3));
    hooks.intent(B, dg(4)); // lost commit ...
    hooks.committed(B, dg(4)); // ... then M1: the next write commits the pending file first
    hooks.intent(B, dg(5));
    hooks.committed(B, dg(5));
    hooks.intent(A, dg(6)); // a crash after this intent: open at the end of the file

    const v = verifyAuditFiles(file, k.publicKey);
    assert.equal(v.ok, true, `the chain verifies: ${v.error}`);
    const lines = siteLines(file);
    assert.equal(lines.length, auditLines(file).length, 'every line is a sites.store line');
    assert.deepEqual(lines.map((r) => r.state), ['PENDING', 'VERIFIED', 'PENDING', 'UNCERTAIN', 'PENDING', 'VERIFIED', 'PENDING', 'VERIFIED', 'PENDING', 'VERIFIED', 'PENDING']);
    assert.equal(v.count, 11);
    for (const r of lines) {
      assert.equal(r.tool, 'sites.store');
      assert.equal(r.ruleVersion, 1);
      assert.equal(r.decision, 'allow');
      assert.equal(r.workspaceId, WS);
      assert.equal(r.deviceId, DEVICE);
      assert.match(r.ruleId, /^sites\.write:[ab]\.example$/);
      const rest = JSON.stringify({ ...r, ruleId: null });
      assert.ok(!rest.includes('a.example') && !rest.includes('b.example'), 'the site key is in the ruleId only');
    }
    const [p1, v1, p2, u2, p3, v3, p4, v4] = lines;
    assert.equal(p1.ruleId, 'sites.write:a.example');
    assert.equal(p1.actionDigest, dg(1));
    assert.equal(p1.readbackDigest, null);
    assert.equal(v1.runId, p1.runId, 'the outcome carries its intent\'s runId');
    assert.equal(v1.actionDigest, dg(1));
    assert.equal(v1.readbackDigest, dg(1));
    for (const key of ['runId', 'tool', 'ruleId', 'ruleVersion', 'decision', 'actionDigest']) {
      assert.deepEqual(u2[key], p2[key], `the UNCERTAIN line carries the open intent's ${key}`);
    }
    assert.equal(p2.actionDigest, dg(2));
    assert.equal(p3.actionDigest, dg(3));
    assert.equal(v3.readbackDigest, dg(3));
    assert.equal(p4.ruleId, 'sites.write:b.example');
    assert.equal(v4.runId, p4.runId, 'M1: the commit of the pending file closes its own intent, one VERIFIED line');
    assert.equal(v4.readbackDigest, dg(4));

    const rebuilt = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(rebuilt.ok, true, `rebuilt: ${rebuilt.error}`);
    assert.deepEqual(rebuilt.ledger.events(), ledger.events(), 'the rebuilt ledger has exactly the original events');
    assert.deepEqual(stateOf(rebuilt.ledger, [A, B]), { [A]: { signed: dg(3), pending: dg(6) }, [B]: { signed: dg(5), pending: null } });

    // Restart: a new writer on the same file sees the open intent at its end; the settle commit closes it.
    writer.close();
    writer = newWriter(file, k);
    hooks.committed(A, dg(6));
    const v2 = verifyAuditFiles(file, k.publicKey);
    assert.equal(v2.ok, true, `after the restart the chain still verifies: ${v2.error}`);
    const after = siteLines(file);
    assert.equal(after.length, 12);
    assert.equal(after[11].state, 'VERIFIED');
    assert.equal(after[11].runId, after[10].runId, 'the new writer closed the open intent it found at the end of the file');
    assert.deepEqual(rebuildLedgerFromAudit(file, k.publicKey).ledger.events(), ledger.events());
  });

  test('(a) a committed with no open intent of its digest is PENDING + VERIFIED; other tools are ignored on rebuild', () => {
    const home = freshHome();
    const k = keys();
    const file = join(home, 'audit.jsonl');
    const writer = newWriter(file, k);
    // A line of another tool first: the writer chains to whatever the file's last line is.
    appendForeign(file, k, { runId: 'r-read', tool: 'fs.read', ruleId: 'local.read', ruleVersion: 1, decision: 'allow', state: 'READ', actionDigest: dg(90), readbackDigest: null });
    writer.writeCommitted(A, dg(1));
    // A foreign tool whose rule id LOOKS like a site write: never a site event.
    appendForeign(file, k, { runId: 'r-foreign', tool: 'desktop.rules', ruleId: 'sites.write:a.example', ruleVersion: 1, decision: 'allow', state: 'PENDING', actionDigest: dg(91), readbackDigest: null });
    appendForeign(file, k, { runId: 'r-foreign', tool: 'desktop.rules', ruleId: 'sites.write:a.example', ruleVersion: 1, decision: 'allow', state: 'VERIFIED', actionDigest: dg(91), readbackDigest: dg(91) });
    writer.writeIntent(B, dg(2));

    const v = verifyAuditFiles(file, k.publicKey);
    assert.equal(v.ok, true, `the chain verifies across foreign lines: ${v.error}`);
    const lines = siteLines(file);
    assert.deepEqual(lines.map((r) => r.state), ['PENDING', 'VERIFIED', 'PENDING']);
    assert.equal(lines[0].runId, lines[1].runId);
    assert.equal(lines[0].actionDigest, dg(1));
    assert.equal(lines[1].readbackDigest, dg(1));

    const rebuilt = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(rebuilt.ok, true, `rebuilt: ${rebuilt.error}`);
    assert.deepEqual(rebuilt.ledger.events(), [
      { kind: 'intent', site: A, digest: dg(1) },
      { kind: 'committed', site: A, digest: dg(1) },
      { kind: 'intent', site: B, digest: dg(2) },
    ]);
    assert.deepEqual(stateOf(rebuilt.ledger, [A, B]), { [A]: { signed: dg(1), pending: null }, [B]: { signed: null, pending: dg(2) } });
  });

  test('(b) crash: the committed line is lost, the restart rebuilds the ledger, the file loads pending, then commits', () => {
    const home = freshHome();
    const k = keys();
    const file = join(home, 'audit.jsonl');
    const C = makeCorpus('A', 21);
    let writer = newWriter(file, k);
    let throwOnce = false;
    const own = {
      intent: (s, d) => writer.writeIntent(s, d),
      committed: (s, d) => {
        if (throwOnce) { throwOnce = false; throw new Error('the committed line was lost'); }
        writer.writeCommitted(s, d);
      },
    };
    const ledger1 = createSiteLedger();
    const store1 = openSigned(home, k, ledger1, own);
    assert.equal(store1.signedMode, true);
    const reader = readerFor(store1);
    const first = store1.append(SITE, factsFrom(reader, C.listVisit(0), 1));
    throwOnce = true;
    assert.throws(() => store1.append(SITE, factsFrom(reader, C.detailVisit(0), 2)), /committed line was lost/);
    const onDisk = fileDigest(siteFileOf(home, SITE));
    assert.notEqual(onDisk, first.digest, 'the second write reached the disk');
    writer.close();

    // Restart: a new process knows only the audit file.
    const rebuilt = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(rebuilt.ok, true, `rebuilt: ${rebuilt.error}`);
    assert.equal(rebuilt.ledger.signedDigest(SITE), first.digest, 'the last committed digest came back');
    assert.equal(rebuilt.ledger.pendingDigest(SITE), onDisk, 'the unfinished intent came back');
    writer = newWriter(file, k);
    const store2 = openSigned(home, k, rebuilt.ledger, own);
    const loaded = attempt(() => store2.load(SITE));
    assert.equal(loaded.ok, true, `the file ahead of its audit line loads: ${loaded.error?.code} ${loaded.error?.message}`);
    assert.equal(loaded.value.signed, 'pending');

    const third = attempt(() => store2.append(SITE, factsFrom(readerFor(store2), C.settingsVisit(), 3)));
    assert.equal(third.ok, true, `the next write goes through: ${third.error?.message}`);
    const again = attempt(() => store2.load(SITE));
    assert.equal(again.ok, true, `loads after the write: ${again.error?.message}`);
    assert.equal(again.value.signed, true, 'the pending file was committed, then the new write');
    const v = verifyAuditFiles(file, k.publicKey);
    assert.equal(v.ok, true, `the chain verifies after the crash and restart: ${v.error}`);
    const states = siteLines(file).map((r) => r.state);
    assert.deepEqual(states.slice(-2), ['PENDING', 'VERIFIED']);
    const last = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(last.ok, true);
    assert.equal(last.ledger.signedDigest(SITE), fileDigest(siteFileOf(home, SITE)));
    assert.equal(last.ledger.pendingDigest(SITE), undefined);
  });

  test('(c) a tampered audit gives ok:false and an EMPTY ledger, and the store then refuses the site file by name', () => {
    const home = freshHome();
    const k = keys();
    const file = join(home, 'audit.jsonl');
    const C = makeCorpus('A', 22);
    const writer = newWriter(file, k);
    const own = { intent: (s, d) => writer.writeIntent(s, d), committed: (s, d) => writer.writeCommitted(s, d) };
    const store = openSigned(home, k, createSiteLedger(), own);
    const reader = readerFor(store);
    store.append(SITE, factsFrom(reader, C.listVisit(0), 1));
    store.append(SITE, factsFrom(reader, C.detailVisit(0), 2));
    writer.close();

    const clean = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(clean.ok, true, `the untouched chain rebuilds: ${clean.error}`);
    assert.equal(clean.ledger.events().length, 4, 'two writes, two events each');
    const reopened = attempt(() => openSigned(home, k, clean.ledger, {}).load(SITE));
    assert.equal(reopened.ok && reopened.value.signed, true, 'with the untouched chain the file loads signed');

    // Flip one hex character of the digest in a MIDDLE line: still JSON, no longer signed.
    const text = readFileSync(file, 'utf8').split('\n');
    const at = text[1].indexOf('"actionDigest":"') + '"actionDigest":"'.length;
    assert.ok(at > 20, 'the second line has an action digest');
    text[1] = text[1].slice(0, at) + (text[1][at] === 'a' ? 'b' : 'a') + text[1].slice(at + 1);
    writeFileSync(file, text.join('\n'));

    const bad = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(bad.ok, false, 'a chain that does not verify is not used');
    assert.equal(typeof bad.error, 'string');
    assert.ok(bad.error.length > 0, 'the error says why');
    assert.deepEqual(bad.ledger.events(), [], 'fail closed: an EMPTY ledger, not the lines before the break');
    assert.equal(bad.ledger.signedDigest(SITE), undefined);
    const refused = attempt(() => openSigned(home, k, bad.ledger, {}).load(SITE));
    assert.equal(refused.ok, false, 'the site file is not used');
    assert.equal(refused.error?.code, 'STORE_DIGEST_MISMATCH');
    assert.ok(String(refused.error?.message).includes(siteFileOf(home, SITE)), 'the refusal names the file');
  });

  test('(d) a multi-site, multi-write history rebuilds to exactly the same digests per site', () => {
    const home = freshHome();
    const k = keys();
    const file = join(home, 'audit.jsonl');
    const writer = newWriter(file, k);
    const { ledger, hooks } = wiredLedger(() => writer);
    hooks.intent(A, dg(1)); hooks.committed(A, dg(1));
    hooks.intent(B, dg(2)); hooks.committed(B, dg(2));
    hooks.intent(A, dg(3)); // lost
    hooks.intent(B, dg(4)); hooks.committed(B, dg(4)); // closes A's open intent (UNCERTAIN) first
    hooks.committed(A, dg(3)); // M1 settle with no open intent: PENDING + VERIFIED
    hooks.intent(A, dg(5)); hooks.committed(A, dg(5));
    hooks.intent(C3, dg(6)); hooks.committed(C3, dg(6));
    hooks.intent(C3, dg(7)); // lost
    hooks.intent(A, dg(8)); // lost; closes C's open intent
    hooks.intent(B, dg(9)); hooks.committed(B, dg(9)); // closes A's
    hooks.committed(C3, dg(7)); // M1 settle
    hooks.intent(C3, dg(10)); // open at the end
    writer.close();

    const want = { [A]: { signed: dg(5), pending: dg(8) }, [B]: { signed: dg(9), pending: null }, [C3]: { signed: dg(7), pending: dg(10) } };
    assert.deepEqual(stateOf(ledger, [A, B, C3]), want, 'fixture sanity: the in-process ledger');
    const v = verifyAuditFiles(file, k.publicKey);
    assert.equal(v.ok, true, `the chain verifies: ${v.error}`);
    assert.equal(siteLines(file).filter((r) => r.state === 'UNCERTAIN').length, 3, 'three open intents were closed by a later intent');
    const rebuilt = rebuildLedgerFromAudit(file, k.publicKey);
    assert.equal(rebuilt.ok, true, `rebuilt: ${rebuilt.error}`);
    assert.deepEqual(stateOf(rebuilt.ledger, [A, B, C3]), want, 'every site: the same signed and pending digest after the rebuild');
  });
});

// =====================================================================================================================
// m21: the shadow caller
function fakeRule(decision) {
  const calls = [];
  return {
    calls,
    rule: {
      available: true,
      ruleSha256: sha('fake site_rule@3'),
      decide(input) {
        calls.push(input);
        if (decision instanceof Error) throw decision;
        return Object.freeze({ ...decision });
      },
    },
  };
}
const GO = { outcome: 'navigate', rung: 'stored_path', clause: 'fastest_checked', source: 'memory' };
function stepSpec(acts) {
  return {
    step: 'open-tickets',
    pageLive: true,
    readOnly: true,
    located: false,
    policy: { mark: null, robotsText: '', aiDisallow: [], path: '/tickets' },
    act: (...a) => { acts.push(a); },
  };
}
function shadowOn(home, k, rule, extra = {}) {
  return createSiteShadow({
    home, workspaceId: WS, auditFile: join(home, 'audit.jsonl'), privateKey: k.privateKey, publicKey: k.publicKey, rule,
    now: () => T0, env: { SCARLOOP_SITES: 'shadow' }, exec: okExec, deviceId: DEVICE, ...extra,
  });
}
const shadowLog = (home, site = SITE) => join(wsDirOf(home), site + '.shadow.jsonl');
const shadowLines = (home) => (existsSync(shadowLog(home)) ? readFileSync(shadowLog(home), 'utf8').split('\n').filter((l) => l !== '') : []);

describe('m21 the shadow caller', () => {
  test('(e) switch off creates nothing; on: learn, then shadowStep records the rule\'s outcome and acts on nothing', () => {
    const k = keys();
    const C = makeCorpus('A', 31);
    // Off: no-ops, nothing under home, the rule never asked.
    const offHome = freshHome();
    const offRule = fakeRule(GO);
    const offActs = [];
    const off = createSiteShadow({ home: offHome, workspaceId: WS, auditFile: join(offHome, 'audit.jsonl'), privateKey: k.privateKey, publicKey: k.publicKey, rule: offRule.rule, now: () => T0, env: {}, exec: okExec, deviceId: DEVICE });
    assert.equal(off.mode, 'off');
    assert.deepEqual(off.learn(SITE, C.listVisit(0), { site: SITE, runId: 'run-1', auditSeq: 1, at: T0 }), { mode: 'off' });
    assert.deepEqual(off.shadowStep(SITE, stepSpec(offActs)), { mode: 'off' });
    assert.deepEqual(readdirSync(offHome), [], 'the switch off creates nothing under home');
    assert.equal(offRule.calls.length, 0);
    assert.equal(offActs.length, 0);

    // On (shadow).
    const home = freshHome();
    const { rule, calls } = fakeRule(GO);
    const acts = [];
    const sh = shadowOn(home, k, rule);
    assert.notEqual(sh.mode, 'off', 'SCARLOOP_SITES=shadow turns the shadow on');
    assert.equal(sh.store?.signedMode, true, 'the store is opened signed');
    const learned = attempt(() => sh.learn(SITE, C.listVisit(0), { site: SITE, runId: 'run-1', auditSeq: 1, at: T0 + 1000 }));
    assert.equal(learned.ok, true, `learn: ${learned.error?.message}`);
    assert.ok(learned.value && typeof learned.value === 'object' && learned.value.mode !== 'off', 'learn returns the commit result');
    assert.ok(existsSync(join(wsDirOf(home), SITE + '.tally.json')), 'commit was given persist: the tally is saved');
    assert.ok(existsSync(siteFileOf(home, SITE)), 'the facts were stored');

    const got = attempt(() => sh.shadowStep(SITE, stepSpec(acts)));
    assert.equal(got.ok, true, `shadowStep: ${got.error?.message}`);
    for (const f of ['outcome', 'rung', 'clause', 'source']) assert.equal(got.value?.[f], GO[f], `returns the rule's ${f}`);
    assert.equal(calls.length, 1, 'the rule was asked once');
    assert.equal(acts.length, 0, 'shadow: the step is never performed');

    const lines = shadowLines(home);
    assert.equal(lines.length, 1, 'one shadow line per step');
    const rec = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(rec).sort(), SHADOW_LINE_KEYS);
    assert.equal(rec.site, SITE);
    assert.equal(rec.step, 'open-tickets');
    assert.equal(rec.outcome, GO.outcome);
    assert.equal(rec.rung, GO.rung);
    assert.equal(rec.clause, GO.clause);
    assert.equal(rec.source, GO.source);
    assert.equal(rec.ruleSha256, rule.ruleSha256);
    assert.ok(Number.isFinite(rec.ms) && rec.ms >= 0, 'ms is the time the rule took');
    assert.equal(statSync(shadowLog(home)).mode & 0o777, 0o600, 'the shadow log is 0600');
    const auditFile = join(home, 'audit.jsonl');
    for (const c of C.canaries) {
      assert.ok(!lines[0].includes(c), `no page text in the shadow log (${c})`);
      assert.ok(!JSON.stringify(calls[0]).includes(c), `no page text in the rule input (${c})`);
      if (existsSync(auditFile)) assert.ok(!readFileSync(auditFile, 'utf8').includes(c), `no page text in the audit (${c})`);
    }
    const audit = siteLines(auditFile);
    assert.ok(audit.length >= 2, 'the write went through the audit: sites.store lines');
    assert.ok(audit.every((r) => r.ruleId === 'sites.write:' + SITE));
    const v = verifyAuditFiles(auditFile, k.publicKey);
    assert.equal(v.ok, true, `the audit verifies: ${v.error}`);
    for (const f of filesUnder(home)) {
      if (f.endsWith('.key')) continue;
      assert.equal(statSync(f).mode & 0o077, 0, `${f} is open to no group or others`);
    }
    sh.close?.();
  });

  test('(f) rule_error is recorded as an outcome and nothing acts, also when decide throws', () => {
    const k = keys();
    const C = makeCorpus('A', 32);
    for (const [label, decision] of [
      ['returned', { outcome: 'rule_error', rung: null, clause: null, source: null }],
      ['thrown', new Error('engine failed')],
    ]) {
      const home = freshHome();
      const { rule, calls } = fakeRule(decision);
      const acts = [];
      const sh = shadowOn(home, k, rule);
      assert.notEqual(sh.mode, 'off', label);
      attempt(() => sh.learn(SITE, C.listVisit(0), { site: SITE, runId: 'run-1', auditSeq: 1, at: T0 + 1000 }));
      const got = attempt(() => sh.shadowStep(SITE, stepSpec(acts)));
      assert.equal(got.ok, true, `${label}: shadowStep does not throw (${got.error?.message})`);
      assert.equal(got.value?.outcome, 'rule_error', `${label}: the outcome is rule_error`);
      assert.equal(calls.length, 1, `${label}: the rule was asked`);
      assert.equal(acts.length, 0, `${label}: nothing acts`);
      const lines = shadowLines(home);
      assert.equal(lines.length, 1, `${label}: one shadow line`);
      assert.equal(JSON.parse(lines[0]).outcome, 'rule_error', `${label}: recorded as an outcome`);
      sh.close?.();
    }
  });

  test('(g) restart: a second shadow on the same home and audit loads the learned facts signed', () => {
    const home = freshHome();
    const k = keys();
    const C = makeCorpus('A', 33);
    const first = shadowOn(home, k, fakeRule(GO).rule);
    assert.notEqual(first.mode, 'off');
    const learned = attempt(() => first.learn(SITE, C.listVisit(0), { site: SITE, runId: 'run-1', auditSeq: 1, at: T0 + 1000 }));
    assert.equal(learned.ok, true, `learn: ${learned.error?.message}`);
    const before = attempt(() => first.store.load(SITE));
    assert.equal(before.ok, true, `first load: ${before.error?.message}`);
    first.close?.();

    const second = shadowOn(home, k, fakeRule(GO).rule);
    assert.notEqual(second.mode, 'off');
    const after = attempt(() => second.store.load(SITE));
    assert.equal(after.ok, true, `the restarted shadow reads the site: ${after.error?.code} ${after.error?.message}`);
    assert.equal(after.value.signed, true, 'loads signed:true from the rebuilt ledger');
    assert.ok(after.value.facts.length > 0);
    assert.deepEqual(after.value.facts, before.value.facts, 'the same facts');
    const step = attempt(() => second.shadowStep(SITE, stepSpec([])));
    assert.equal(step.ok, true, `shadowStep after the restart: ${step.error?.message}`);
    assert.equal(step.value?.outcome, GO.outcome);
    second.close?.();
  });
});
