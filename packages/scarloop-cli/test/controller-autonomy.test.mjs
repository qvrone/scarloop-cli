// -addendum-1 A1b step 0 (RESULT.md "What A1b needs" item 1, AD4): the classes file's lines on the signed chain, and
// back.
//   write     a classes write is a PENDING + VERIFIED pair of tool desktop.classes, ruleId desktop.classes_write:<appKey>, whose read-back digest
//             is the file's sha-256; the boot reader sets signedDigests['classes:<appKey>'] from it.
//   ops       a demotion, reset or promotion is one READ line desktop.class_<op>:<appKey>:<unit>[:<reason>]; the boot reader gives them back in
//             order, per app key, each with its unit (the keyed hash), so a demotion survives a restart.
//   shape     another record shape is refused before anything changes; a line of a chain that does not verify is never read (the harness
//             passes only a verified chain's lines; this file tests the per-line reader).
//   salt      the install salt is 32 random hex bytes in <home>/desktop/classes-salt, mode 0600, the same on a second read.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuditSink } from '../src/audit-sink.mjs';
import { appKey } from '../src/desktop-store.mjs';
import { classesAudit, installSalt, readClassesLine } from '../src/controller-autonomy.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const K = appKey('com.apple.calculator');
const U = 'ab'.repeat(16);
const D = 'cd'.repeat(32);

function rig() {
  const sink = createAuditSink({ write: async (fields) => fields, governance: (t) => (t === 'desktop.classes' ? 'desktop' : null) });
  const digests = new Map();
  const lines = new Map();
  return { sink, digests, lines, audit: classesAudit({ sink, workspaceId: WS, digests, lines }) };
}

test('write: a classes write is a signed PENDING + VERIFIED pair, and the reader rebuilds the digest from it', async () => {
  const r = rig();
  r.audit.append({ ruleId: 'desktop.classes_write:' + K, signKey: 'classes:' + K, readbackDigest: 'sha256:' + D });
  assert.equal(r.audit.signedDigest('classes:' + K), D, 'the digest is known at once');
  await r.audit.flush();
  assert.deepEqual(r.sink.lines.map((l) => [l.tool, l.state, l.ruleId]), [['desktop.classes', 'PENDING', 'desktop.classes_write:' + K], ['desktop.classes', 'VERIFIED', 'desktop.classes_write:' + K]]);
  assert.equal(r.sink.lines[1].readbackDigest, D);
  const digests = new Map();
  const lines = new Map();
  for (const l of r.sink.lines) readClassesLine(l, digests, lines);
  assert.equal(digests.get('classes:' + K), D);
});

test('ops: demote, reset and promote are READ lines; the reader gives them back in order, with their units', async () => {
  const r = rig();
  r.audit.append({ ruleId: 'desktop.class_demote:' + K, unit: U, run: 'controller', reason: 'a_new_surface' });
  r.audit.append({ ruleId: 'desktop.class_reset:' + K, unit: U });
  r.audit.append({ ruleId: 'desktop.class_demote:' + K, unit: U, reason: 'e_effect_not_held' });
  assert.deepEqual(r.audit.classLines(K).map((x) => x.op), ['demote', 'reset', 'demote']);
  await r.audit.flush();
  assert.ok(r.sink.lines.every((l) => l.state === 'READ' && l.tool === 'desktop.classes'));
  assert.equal(r.sink.lines[0].ruleId, `desktop.class_demote:${K}:${U}:a_new_surface`);
  const digests = new Map();
  const lines = new Map();
  for (const l of r.sink.lines) readClassesLine(l, digests, lines);
  assert.deepEqual(lines.get(K), [{ op: 'demote', unit: U }, { op: 'reset', unit: U }, { op: 'demote', unit: U }], 'a demotion survives a restart');
});

test('shape: another record is refused before anything changes; the reader ignores lines of other tools and states', () => {
  const r = rig();
  for (const rec of [{ ruleId: 'desktop.class_demote:' + K, unit: 'x' }, { ruleId: 'desktop.class_forget:' + K, unit: U }, { ruleId: 'desktop.classes_write:' + K, signKey: 'classes:other', readbackDigest: D }, { ruleId: 'nope' }]) {
    assert.throws(() => r.audit.append(rec), /CLASSES_AUDIT_SHAPE/);
  }
  assert.equal(r.digests.size, 0);
  assert.equal(r.lines.size, 0);
  const digests = new Map();
  const lines = new Map();
  readClassesLine({ tool: 'desktop.rules', state: 'READ', ruleId: `desktop.class_demote:${K}:${U}` }, digests, lines);
  readClassesLine({ tool: 'desktop.classes', state: 'DENIED', ruleId: `desktop.class_demote:${K}:${U}` }, digests, lines);
  readClassesLine({ tool: 'desktop.classes', state: 'UNCERTAIN', ruleId: 'desktop.classes_write:' + K, readbackDigest: D }, digests, lines);
  assert.equal(digests.size + lines.size, 0);
});

test('salt: 32 random hex bytes outside every project, mode 0600, stable', () => {
  const home = mkdtempSync(join(tmpdir(), 'qv-a1b-salt-'));
  const a = installSalt(home);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(installSalt(home), a);
  assert.equal(statSync(join(home, 'desktop', 'classes-salt')).mode & 0o777, 0o600);
  assert.notEqual(installSalt(mkdtempSync(join(tmpdir(), 'qv-a1b-salt-'))), a, 'per install');
});

// ---- review round 1 (A1b): the derive function of one run, with the real runtime and the real pinned rule, over fakes of the OS ----------
//   present   a derive with nobody present is no go for EVERY class and every state of the classes file (a graduated key too)
//   surprise reason (b) (a new app appeared) stops the run in plain words and does NOT demote
//   demote    a demotion that cannot be written is told to the person and refuses every later derive in the run
//   rule      the derive answer and its record carry the LOADED rule's version and sha (a stubbed @4 works)
import { controllerAutonomy } from '../src/controller-autonomy.mjs';

const runtimeLib = await import('../dist/runtime.mjs');
const actRuleMod = await import('../dist/act-rule.mjs');
const APPLE = { status: 'read', bundleId: 'com.apple.calculator', appPath: '/System/Applications/Calculator.app', signature: { kind: 'apple' }, adapterBundleId: 'com.apple.calculator' };
const PRESS = { toolName: 'computer_use.act', args: { app: 'Calculator', verb: 'click', perceivedRole: 'button', perceivedName: '1' } };
const CTX = { hasGoal: true, readBackDeclared: true };
const emptyState = () => ({ units: {}, seedClean: { } });
const root = (children = []) => ({ app: 'Calculator', root: { role: 'window', name: 'Calculator', children } });

function rig2({ present = true, state = emptyState(), apps = () => ['Calculator'], capture = () => root(), demote = () => undefined, rule = undefined, runtime = runtimeLib } = {}) {
  const calls = { demote: [], saved: [], notes: [] };
  const classes = {
    read: () => ({ ok: true, state, view: { readable: true, isDemoted: () => false, isPromoted: () => false } }),
    auditDemoted: () => new Set(),
    keyOf: (u) => Buffer.from(JSON.stringify(u)).toString('hex').slice(0, 32).padEnd(32, '0'),
    saveState: (x) => { calls.saved.push(x); },
    demote: (x) => { calls.demote.push(x); return demote(x); },
  };
  const auto = controllerAutonomy({
    runtime, decide: (i) => actRuleMod.actRule.decide(i), classes, flush: async () => undefined, workspaceId: WS,
    readIdentity: async () => APPLE, listApps: async () => ({ data: { apps: apps().map((name) => ({ name })) } }), capture: async () => capture(),
    present: () => present, notify: (t) => calls.notes.push(t), ...(rule ? { rule } : {}),
  });
  /** One press through the hands wrapper (the shell's facts for the press), as the wrapper calls derive. */
  const press = (over = {}) => auto.wrapHands({ read: async () => null, act: async () => auto.derive({ ...PRESS, ...over }) }).act({}, {}, {}, 'step-1', CTX);
  return { auto, calls, press };
}

test('present: a derive with nobody present is no go, on probation AND graduated, whatever derivePress says', async () => {
  const graduated = { units: {}, seedClean: { 'com.apple.calculator': 5 } };
  for (const state of [emptyState(), graduated]) {
    let derivePressCalls = 0;
    const stub = { ...runtimeLib, derivePress: () => { derivePressCalls += 1; return { go: false, why: 'stub' }; } };
    const r = rig2({ present: false, state, runtime: stub });
    const d = await r.press();
    assert.deepEqual([d.go, d.why], [false, 'not_present'], JSON.stringify(state));
    assert.equal(derivePressCalls, 0, 'the presence check comes before derivePress, for every class');
  }
});

test('present (real runtime): a graduated seed key with a person present is a go; with nobody present it is not', async () => {
  const graduated = { units: {}, seedClean: { 'com.apple.calculator': 5 } };
  assert.equal((await rig2({ present: true, state: graduated }).press()).go, true);
  assert.equal((await rig2({ present: false, state: graduated }).press()).go, false);
});

test('surprise (b): a background app appearing during a watched press stops the run in plain words and does not demote', async () => {
  let n = 0;
  const r = rig2({ apps: () => { n += 1; return n >= 2 ? ['Calculator', 'Backup Helper'] : ['Calculator']; } });
  const d = await r.press();
  assert.equal(d.go, true);
  const out = await r.auto.afterPress({ verdict: 'verified', delivered: true });
  assert.equal(out?.stop, 'surprise');
  assert.match(out.words, /new app/);
  assert.equal(r.calls.demote.length, 0, 'the key is not demoted');
  assert.equal(r.calls.saved.length, 0, 'and not counted clean either');
  assert.ok(r.calls.notes.some((t) => /new app/.test(t) && /key/.test(t)), r.calls.notes.join(' | '));
});

test('surprise (a): a new sheet still demotes the key (today\'s behaviour for (a), (c) and (d))', async () => {
  let n = 0;
  const r = rig2({ capture: () => { n += 1; return root(n >= 2 ? [{ role: 'sheet', name: 'Hello', children: [] }] : []); } });
  assert.equal((await r.press()).go, true);
  const out = await r.auto.afterPress({ verdict: 'verified', delivered: true });
  assert.equal(out?.stop, 'surprise');
  assert.equal(r.calls.demote.length, 1);
  assert.equal(r.calls.demote[0].reason, 'a_new_surface');
});

test('demote: a demotion that cannot be written is told to the person and refuses every later derive in the run', async () => {
  let n = 0;
  const r = rig2({ capture: () => { n += 1; return root(n >= 2 ? [{ role: 'sheet', name: 'Hello', children: [] }] : []); }, demote: () => { throw new Error('disk full'); } });
  assert.equal((await r.press()).go, true);
  const out = await r.auto.afterPress({ verdict: 'verified', delivered: true });
  assert.equal(out?.stop, 'surprise', 'the run still stops');
  assert.ok(r.calls.notes.some((t) => /could not be saved/.test(t)), r.calls.notes.join(' | '));
  const later = await r.press();
  assert.deepEqual([later.go, later.why], [false, 'demote_failed'], 'every later derive is refused (cards only)');
});

test('rule: the derive answer and its signed record carry the loaded rule\'s version and sha (a stubbed @4 works)', async () => {
  const rule = { ruleId: 'act_rule', ruleVersion: 4, ruleSha256: 'e'.repeat(64) };
  const d = await rig2({ rule }).press();
  assert.equal(d.go, true);
  assert.equal(d.ruleVersion, 4);
  assert.equal(d.ruleSha256, 'e'.repeat(64));
  assert.equal(d.record.ruleVersion, 4);
  d.announce();
});
