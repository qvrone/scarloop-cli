// -addendum-1 A1a (AI11, and the persistence half of AI6): the classes file, one per app, beside the rules file. The
// audit chain is a plain array standing in for the signed, verified one the harness rebuilds (A1b wires the real one).
// What is asserted: the file is the person's (0700/0600, atomic, signed digest); a file that is changed, missing,
// unsigned, invalid or of another app never reads as empty; demotions are signed audit lines first and survive the
// file; a reset is a signed line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as realFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appKey } from '../src/desktop-store.mjs';
import { desktopClasses, unitKeyOf } from '../src/desktop-classes.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const CALC = { status: 'read', bundleId: 'com.apple.calculator' };
const OTHER = { status: 'read', bundleId: 'com.example.other' };
const UNREADABLE = { status: 'unreadable', reason: 'x' };
const U = { app: 'com.apple.calculator', role: 'button', nameKey: 'frobnicate' };
const U2 = { app: 'com.apple.calculator', role: 'checkbox', nameKey: 'show line numbers' };
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** The signed chain: append() records a line; signedDigest(key) is the latest readbackDigest for a key; classLines() the demote/reset/promote lines. */
function fakeAudit() {
  const chain = [];
  return {
    chain,
    append(rec) { chain.push(structuredClone(rec)); },
    signedDigest(key) {
      for (let i = chain.length - 1; i >= 0; i -= 1) if (chain[i].signKey === key) return chain[i].readbackDigest;
      return undefined;
    },
    classLines(app) {
      return chain.filter((r) => typeof r.ruleId === 'string' && r.ruleId.endsWith(':' + app) && /^desktop\.class_(demote|reset|promote):/.test(r.ruleId))
        .map((r) => ({ op: r.ruleId.slice('desktop.class_'.length, r.ruleId.indexOf(':')), unit: r.unit }));
    },
  };
}
function setup(extra = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cls-')));
  const audit = fakeAudit();
  const make = (over = {}) => desktopClasses({ home, audit, salt: 'install-salt', now: () => 1_700_000_000_000, ...extra, ...over });
  return { home, audit, make, cls: make() };
}
const A = (over = {}) => ({ app: 'Calculator', workspaceId: WS, identity: CALC, ...over });
const fileOf = (cls) => cls.classesFile(CALC.bundleId);
const codeOf = (r) => (r.ok ? 'OK' : r.code);

test('a fresh app has no file: the read is ok, empty, and writes nothing', () => {
  const { cls, home } = setup();
  const r = cls.read(A());
  assert.equal(r.ok, true);
  assert.equal(r.view.readable, true);
  assert.equal(r.view.isDemoted(U), false);
  assert.equal(r.view.isPromoted(U), false);
  assert.deepEqual(readdirSync(home), [], 'reading creates nothing');
});

test('the file lives beside the rules file under desktop/, 0700 dir, 0600 file whatever the umask, atomic', () => {
  const old = process.umask(0);
  try {
    const { cls, home } = setup();
    cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
    const f = fileOf(cls);
    assert.ok(f.startsWith(join(home, 'desktop', 'classes') + '/'), f);
    assert.equal(statSync(join(home, 'desktop', 'classes')).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, 'desktop')).mode & 0o777, 0o700);
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(home, 'desktop', 'classes')).filter((n) => n.endsWith('.tmp')), []);
    assert.equal(statSync(f).isFile(), true);
  } finally { process.umask(old); }
});

test('a demotion is a signed audit line FIRST, then the file; a fresh object reads it back', () => {
  const { cls, audit, make } = setup();
  cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  const demoteAt = audit.chain.findIndex((r) => r.ruleId.startsWith('desktop.class_demote:'));
  const writeAt = audit.chain.findIndex((r) => r.signKey === 'classes:' + appKey(CALC.bundleId));
  assert.ok(demoteAt >= 0 && writeAt > demoteAt, 'audit line before the file write: ' + JSON.stringify(audit.chain.map((r) => r.ruleId)));
  assert.equal(audit.chain[demoteAt].ruleId, 'desktop.class_demote:' + appKey(CALC.bundleId));
  assert.equal(audit.chain[demoteAt].reason, 'a_new_surface');
  assert.equal(audit.chain[demoteAt].run, 'run-1');
  const again = make().read(A());
  assert.equal(again.ok, true);
  assert.equal(again.view.isDemoted(U), true, 'a demotion lasts');
  assert.equal(again.view.isDemoted(U2), false, 'other elements are untouched');
});

test('the audit line is enough: if the file write fails, the element is still demoted', () => {
  const failing = { ...realFs, renameSync() { throw new Error('disk full'); } };
  const { audit, make } = setup();
  const bad = make({ fs: { renameSync: failing.renameSync } });
  assert.throws(() => bad.demote({ ...A(), unit: U, run: 'run-1', reason: 'b_focus_moved' }), /disk full/);
  assert.ok(audit.chain.some((r) => r.ruleId.startsWith('desktop.class_demote:')), 'the audit line was written first');
  const r = make().read(A());
  assert.equal(r.ok, true, 'no file and no signed file digest: not tampering');
  assert.equal(r.view.isDemoted(U), true);
});

test('learned rows are keyed hashes: the file and the audit line never hold the plain element name', () => {
  const { cls, audit } = setup();
  cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  const text = readFileSync(fileOf(cls), 'utf8');
  assert.ok(!text.includes('frobnicate'), 'the file has no plain name');
  assert.ok(!JSON.stringify(audit.chain).includes('frobnicate'), 'the audit has no plain name');
  assert.equal(cls.keyOf(U), cls.keyOf({ ...U }));
  assert.notEqual(cls.keyOf(U), desktopClasses({ home: setup().home, audit: fakeAudit(), salt: 'another', now: () => 0 }).keyOf(U), 'the key depends on the install salt');
  assert.equal(unitKeyOf(U), JSON.stringify([U.app, U.role, U.nameKey]), 'the same unit key text as the classifier');
});

test('AI11: flipping one byte of the file stops the run: never read as empty', () => {
  const { cls } = setup();
  cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  const f = fileOf(cls);
  const bytes = readFileSync(f);
  bytes[bytes.length - 5] ^= 0x01;
  writeFileSync(f, bytes);
  const r = cls.read(A());
  assert.equal(codeOf(r), 'classes_unreadable');
  assert.equal(r.view, undefined, 'no view at all, so no press reads "empty"');
});

test('AI11: truncated, garbage, wrong shape and empty files are unreadable', () => {
  for (const body of ['', '{', 'not json', '[]', '{"v":1}', JSON.stringify({ v: 2 })]) {
    const { cls, audit } = setup();
    cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
    const f = fileOf(cls);
    writeFileSync(f, body);
    audit.append({ ruleId: 'x', signKey: 'classes:' + appKey(CALC.bundleId), readbackDigest: 'sha256:' + sha(Buffer.from(body)) }); // even a signed one: the shape is checked
    assert.equal(codeOf(cls.read(A())), 'classes_unreadable', JSON.stringify(body));
  }
});

test('AI11: a file with no signed digest at all is unsigned: unreadable', () => {
  const a = setup();
  a.cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  const text = readFileSync(a.cls.classesFile(CALC.bundleId));
  const b = setup(); // same bytes, but a chain that never signed them
  b.cls.ensure(A());
  writeFileSync(b.cls.classesFile(CALC.bundleId), text);
  assert.equal(codeOf(b.cls.read(A())), 'classes_unreadable');
});

test('AI11: deleting the file does not un-demote: the run stops, and the audit still lists the demotion', () => {
  const { cls, audit } = setup();
  cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  rmSync(fileOf(cls));
  const r = cls.read(A());
  assert.equal(codeOf(r), 'classes_unreadable', 'a signed file that has vanished is unreadable, not empty');
  assert.equal(r.view, undefined);
  assert.deepEqual(audit.classLines(appKey(CALC.bundleId)).map((l) => l.op), ['demote'], 'the signed line is still there');
  assert.equal(cls.auditDemoted(A()).has(cls.keyOf(U)), true, 'and says which element is demoted');
});

test('AI11: a file of another app, another workspace or another identity is invalid', () => {
  const { cls } = setup();
  cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  const elsewhere = cls.read(A({ identity: OTHER }));
  assert.equal(elsewhere.ok, true, 'another bundle id is another file: fresh, and carries nothing of the first');
  assert.equal(elsewhere.view.isDemoted(U), false);
  assert.equal(codeOf(cls.read(A({ identity: UNREADABLE }))), 'classes_unreadable', 'an identity that cannot be read cannot be checked');
  assert.equal(codeOf(cls.read(A({ workspaceId: '22222222-2222-4222-8222-222222222222' }))), 'classes_unreadable', 'another workspace');
  // the bytes of the Calculator file placed under another app's name, and signed for it
  const { make, audit, home } = setup();
  const calc = make();
  calc.demote({ ...A(), unit: U, run: 'r', reason: 'a_new_surface' });
  const stolen = readFileSync(calc.classesFile(CALC.bundleId));
  const notes = make();
  notes.ensure({ app: 'Notes', workspaceId: WS, identity: OTHER });
  writeFileSync(notes.classesFile(OTHER.bundleId), stolen);
  audit.append({ ruleId: 'x', signKey: 'classes:' + appKey(OTHER.bundleId), readbackDigest: 'sha256:' + sha(stolen) });
  assert.equal(codeOf(notes.read({ app: 'Notes', workspaceId: WS, identity: OTHER })), 'classes_unreadable');
  void home;
});

test('a reset is a signed line and clears the demotion; a stale file cannot bring it back', () => {
  const { cls, audit, make } = setup();
  cls.demote({ ...A(), unit: U, run: 'run-1', reason: 'a_new_surface' });
  cls.reset({ ...A(), unit: U });
  assert.ok(audit.chain.some((r) => r.ruleId === 'desktop.class_reset:' + appKey(CALC.bundleId)));
  const r = make().read(A());
  assert.equal(r.ok, true);
  assert.equal(r.view.isDemoted(U), false);
  cls.demote({ ...A(), unit: U, run: 'run-2', reason: 'c_commit_or_person_appeared' });
  assert.equal(make().read(A()).view.isDemoted(U), true, 'a later demotion counts again');
});

test('a promotion never survives a demotion', () => {
  const { cls, make } = setup();
  cls.promote({ ...A(), unit: U });
  assert.equal(make().read(A()).view.isPromoted(U), true);
  cls.demote({ ...A(), unit: U, run: 'r', reason: 'a_new_surface' });
  const v = make().read(A()).view;
  assert.equal(v.isDemoted(U), true);
  assert.equal(v.isPromoted(U), false);
});

test('probation counters persist across objects, and a seeded app counts as one unit', () => {
  const { cls, make } = setup();
  cls.saveState({ ...A(), state: { units: { [cls.keyOf(U2)]: { clean: 3, state: 'probation' } }, seedClean: { 'com.apple.calculator': 4 } } });
  const r = make().read(A());
  assert.equal(r.ok, true);
  assert.equal(r.state.units[cls.keyOf(U2)].clean, 3);
  assert.equal(r.state.seedClean['com.apple.calculator'], 4);
  assert.equal(r.view.isDemoted(U2), false);
});

test('a demotion line written for one app does not demote an element of another', () => {
  const { cls, make } = setup();
  cls.demote({ ...A(), unit: U, run: 'r', reason: 'a_new_surface' });
  const other = make().read({ app: 'Notes', workspaceId: WS, identity: OTHER });
  assert.equal(other.ok, true);
  assert.equal(other.view.isDemoted({ ...U, app: 'com.example.other' }), false);
});

test('the shape check refuses a bad state before anything is written', () => {
  const { cls, audit } = setup();
  assert.throws(() => cls.saveState({ ...A(), state: { units: { k: { clean: -1, state: 'probation' } }, seedClean: {} } }), /classes/);
  assert.throws(() => cls.saveState({ ...A(), state: { units: { k: { clean: 1, state: 'owner' } }, seedClean: {} } }), /classes/);
  assert.throws(() => cls.saveState({ ...A(), state: { units: {}, seedClean: { 'bad id': 1 } } }), /classes/);
  assert.equal(audit.chain.length, 0);
});

test('review 1 (4): the file, its sign key and the audit lines are keyed by the verified bundle id, not the reported name', () => {
  const { cls, audit, make } = setup();
  cls.demote({ ...A({ app: 'Calculator' }), unit: U, run: 'r', reason: 'a_new_surface' });
  // the same bundle id, reported under another name, finds the same demotion
  const again = make().read(A({ app: 'Calc (renamed)' }));
  assert.equal(again.ok, true);
  assert.equal(again.view.isDemoted(U), true, 'one demotion, whatever the app is called');
  assert.equal(make().auditDemoted(A({ app: 'Rechner' })).has(cls.keyOf(U)), true);
  assert.ok(audit.chain.every((r) => !r.ruleId.endsWith(':' + appKey('Calculator')) && r.signKey !== 'classes:' + appKey('Calculator')), 'no line is keyed by the name');
  assert.ok(audit.chain.some((r) => r.ruleId === 'desktop.class_demote:' + appKey(CALC.bundleId)));
  assert.equal(readdirSync(cls.dir).length, 1, 'one file for the one bundle id');
  // a demotion under one name is not found for a different bundle id of the same name
  assert.equal(make().read(A({ app: 'Calculator', identity: OTHER })).view.isDemoted(U), false);
});

test('review 1 (4): an identity that was not read reads and writes no file: no probation, no learned class (fail closed)', () => {
  const { cls, audit, home } = setup();
  for (const identity of [UNREADABLE, undefined, null, { status: 'read' }, { status: 'unreadable', bundleId: 'com.apple.calculator' }]) {
    assert.equal(codeOf(cls.read(A({ identity }))), 'classes_unreadable');
    for (const op of ['demote', 'reset', 'promote']) assert.throws(() => cls[op]({ ...A({ identity }), unit: U, run: 'r', reason: 'a_new_surface' }), /classes|identity/i, op);
    assert.throws(() => cls.saveState({ ...A({ identity }), state: { units: {}, seedClean: {} } }), /identity|classes/i);
  }
  assert.equal(audit.chain.length, 0, 'nothing signed either');
  assert.deepEqual(readdirSync(home), [], 'nothing written');
  assert.equal(cls.auditDemoted(A({ identity: UNREADABLE })).size, 0);
});
