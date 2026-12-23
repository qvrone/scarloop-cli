// m14 tests (tests first): the whole sites folder <home>/data/sites is kept off Time Machine the same way as the
// device key (.key). The site memory holds what the AI learned about each site; a backup disk must not carry that
// folder (the key alone was excluded before, the site files next to it were not). openSiteMemory in shadow/on on
// darwin asks `tmutil isexcluded <sites folder>`, adds the exclusion once when it is missing, and reports the result
// as store.sitesFolderTimeMachine {excluded, how, reason?}; off mode and other platforms report {excluded:false,
// how:'none'} and run nothing. The answer is cached per process per folder path with the key's rule (excluded:
// forever; failed: 60 s of the injected clock). A failure never throws and never stops the store from opening. Every
// test uses a fresh temp home under os.tmpdir() (inside the per-process temp root); the real ~/.scarloop is never
// touched. Zero model, zero network. Reads go through `store.sitesFolderTimeMachine?.…`, so a missing property fails
// an assertion, never a TypeError.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadOrCreateDeviceKey, makeFact, openSiteMemory } from '../src/site-memory/index.mjs';

const T0 = 1_764_000_000_000;
const WS = 'ws1';
const SITE = 'example.com';
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-s2a-tm-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const sitesDir = (home) => resolve(join(home, 'data', 'sites'));
const keyFileOf = (home) => resolve(join(home, 'data', 'sites', '.key'));

const OK = Object.freeze({ status: 0, stdout: '', stderr: '' });
const NOT_EXCLUDED = (p) => ({ status: 0, stdout: `[Included]    ${p}\n`, stderr: '' });
const EXCLUDED = (p) => ({ status: 0, stdout: `[Excluded]    ${p}\n`, stderr: '' });
const FAILED = Object.freeze({ status: 1, stdout: '', stderr: 'tmutil: not permitted' });

/**
 * An exec that answers by path. `folder` and `key` are each {isexcluded, addexclusion}, where a value is a result, an
 * Error (thrown), or a function of the path. With `stateful`, a path that got a successful addexclusion answers
 * [Excluded] to isexcluded afterwards (as the real tmutil does). Every call records whether its path existed then.
 */
function pathExec({ folder = {}, key = {}, stateful = true } = {}) {
  const calls = [];
  const added = new Set();
  const exec = (cmd, args) => {
    const [what, p] = args ?? [];
    const at = resolve(String(p));
    calls.push({ cmd, what, path: at, existed: existsSync(at) });
    const isFolder = at.endsWith(join('data', 'sites'));
    const plan = isFolder ? folder : key;
    let r;
    if (what === 'isexcluded' && stateful && added.has(at)) r = EXCLUDED(at);
    else {
      const v = plan[what] ?? (what === 'isexcluded' ? NOT_EXCLUDED : OK);
      r = typeof v === 'function' ? v(at) : v;
    }
    if (r instanceof Error) throw r;
    if (what === 'addexclusion' && r && r.status === 0 && !r.error) added.add(at);
    return r;
  };
  /** Calls of `what` (or any, when null) whose target is `path`. */
  const count = (path, what = null) => calls.filter((c) => c.path === resolve(path) && (what === null || c.what === what)).length;
  return { exec, calls, count };
}

function open(home, exec, { now = () => T0, platform = 'darwin', mode = 'on' } = {}) {
  return openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: mode }, exec, platform, now, allowUnsigned: true });
}

const pageFact = (keyId, i) => makeFact({
  kind: 'page', args: ['example.com', `https://example.com/p${i.toString(36)}`], src: 'run', builder: BUILDER, runId: 'run-1',
  auditSeq: 7, validFrom: T0, evidence: randomBytes(32).toString('hex'), keyId,
});

/** The store still works after a Time Machine failure: an append lands and loads. */
function assertStoreWorks(mem) {
  const r = mem.append(SITE, [pageFact(mem.keyId, 1)]);
  assert.equal(r?.appended, 1, 'the append succeeds');
  assert.equal(mem.load(SITE).facts.length, 1);
}

// =====================================================================================================================
// m14: the sites folder is excluded on open.
// Sabotage map: the folder check removed; addexclusion run every open (no cache); the check run before the folder
// exists; a failure thrown instead of reported; the key's result reported as the folder's.
describe('m14 sites folder kept off Time Machine', () => {
  test('not excluded yet, addexclusion status 0 -> {excluded:true, how:"tmutil"}; exactly one addexclusion of the folder', () => {
    const home = freshHome();
    const { exec, calls, count } = pathExec();
    const mem = open(home, exec);
    const tm = mem.sitesFolderTimeMachine;
    assert.equal(tm?.excluded, true, 'the folder is reported excluded');
    assert.equal(tm?.how, 'tmutil');
    assert.equal(tm?.reason, undefined, 'no reason on success');
    assert.equal(count(sitesDir(home), 'isexcluded'), 1, 'the folder is checked once');
    assert.equal(count(sitesDir(home), 'addexclusion'), 1, 'exactly one addexclusion of the folder');
    const add = calls.find((c) => c.what === 'addexclusion' && c.path === sitesDir(home));
    assert.equal(add?.cmd, 'tmutil');
    assert.ok(Object.keys(mem).includes('sitesFolderTimeMachine'), 'a plain enumerable property of the store');
    assert.deepEqual(JSON.parse(JSON.stringify(mem.sitesFolderTimeMachine ?? null)), { excluded: true, how: 'tmutil' });
  });

  test('a fresh home: the folder exists when it is checked and when the exclusion is added', () => {
    const home = freshHome();
    assert.equal(existsSync(sitesDir(home)), false, 'precondition: no sites folder yet');
    const { exec, calls } = pathExec();
    open(home, exec);
    const folderCalls = calls.filter((c) => c.path === sitesDir(home));
    assert.ok(folderCalls.length >= 1, 'the folder was checked');
    for (const c of folderCalls) assert.equal(c.existed, true, `${c.what} ran after the folder was made`);
    assert.ok(statSync(sitesDir(home)).isDirectory());
  });

  test('already excluded -> {excluded:true, how:"tmutil isexcluded"}; no addexclusion of the folder', () => {
    const home = freshHome();
    const { exec, count } = pathExec({ folder: { isexcluded: EXCLUDED } });
    const tm = open(home, exec).sitesFolderTimeMachine;
    assert.equal(tm?.excluded, true);
    assert.equal(tm?.how, 'tmutil isexcluded');
    assert.equal(count(sitesDir(home), 'isexcluded'), 1);
    assert.equal(count(sitesDir(home), 'addexclusion'), 0, 'nothing to add');
  });

  test('addexclusion fails with status 1 and stderr -> {excluded:false, how:"tmutil", reason naming it}; the store works', () => {
    const home = freshHome();
    const { exec, count } = pathExec({ folder: { addexclusion: FAILED } });
    const mem = open(home, exec);
    const tm = mem.sitesFolderTimeMachine;
    assert.equal(tm?.excluded, false);
    assert.equal(tm?.how, 'tmutil');
    assert.equal(typeof tm?.reason, 'string', 'a reason is given');
    assert.ok(tm.reason.includes('status 1'), `the reason names the status: ${tm.reason}`);
    assert.ok(tm.reason.includes('not permitted'), `the reason carries stderr: ${tm.reason}`);
    assert.equal(count(sitesDir(home), 'addexclusion'), 1);
    assertStoreWorks(mem);
  });

  test('addexclusion throws -> {excluded:false, how:"tmutil", reason with the message}; never thrown; the store works', () => {
    const home = freshHome();
    const { exec } = pathExec({ folder: { addexclusion: new Error('spawn tmutil ENOENT') } });
    let mem;
    assert.doesNotThrow(() => { mem = open(home, exec); }, 'a Time Machine failure never stops the store from opening');
    const tm = mem?.sitesFolderTimeMachine;
    assert.equal(tm?.excluded, false);
    assert.equal(tm?.how, 'tmutil');
    assert.equal(typeof tm?.reason, 'string');
    assert.ok(tm.reason.includes('spawn tmutil ENOENT'), `the reason carries the error: ${tm.reason}`);
    assertStoreWorks(mem);
  });

  test('isexcluded fails and addexclusion fails -> reason says "could not be checked"; the store works', () => {
    const home = freshHome();
    const { exec, count } = pathExec({ folder: { isexcluded: FAILED, addexclusion: FAILED } });
    const mem = open(home, exec);
    const tm = mem.sitesFolderTimeMachine;
    assert.equal(tm?.excluded, false);
    assert.equal(tm?.how, 'tmutil');
    assert.equal(typeof tm?.reason, 'string');
    assert.ok(tm.reason.includes('could not be checked'), `the reason says the check failed: ${tm.reason}`);
    assert.equal(count(sitesDir(home), 'addexclusion'), 1, 'a failed check still tries the addexclusion');
    assertStoreWorks(mem);
  });

  test('isexcluded throws but addexclusion succeeds -> {excluded:true, how:"tmutil"}', () => {
    const home = freshHome();
    const { exec, count } = pathExec({ folder: { isexcluded: new Error('tmutil hung') } });
    const tm = open(home, exec).sitesFolderTimeMachine;
    assert.equal(tm?.excluded, true);
    assert.equal(tm?.how, 'tmutil');
    assert.equal(count(sitesDir(home), 'addexclusion'), 1);
  });

  test('the same home opened 5 times -> the folder is checked once (isexcluded 1, addexclusion 1 on the first open)', () => {
    const home = freshHome();
    const { exec, count } = pathExec();
    for (let i = 0; i < 5; i += 1) {
      const tm = open(home, exec, { now: () => T0 + i * 1000 }).sitesFolderTimeMachine;
      assert.equal(tm?.excluded, true, `open ${i + 1}`);
    }
    assert.equal(count(sitesDir(home), 'isexcluded'), 1, 'isexcluded once in this process for this folder');
    assert.equal(count(sitesDir(home), 'addexclusion'), 1, 'addexclusion once, on the first open');
  });

  test('a failed answer is kept for 60 s of the injected clock, then tried again (not before)', () => {
    const home = freshHome();
    const { exec, count } = pathExec({ folder: { isexcluded: FAILED, addexclusion: FAILED } });
    let now = T0;
    const clock = () => now;
    for (let i = 0; i < 5; i += 1) {
      now = T0 + i * 10_000;
      const tm = open(home, exec, { now: clock }).sitesFolderTimeMachine;
      assert.equal(tm?.excluded, false, `open ${i + 1} reports the failure`);
      assert.ok(String(tm?.reason).includes('could not be checked'), `open ${i + 1} keeps the reason`);
    }
    now = T0 + 59_000;
    open(home, exec, { now: clock });
    assert.equal(count(sitesDir(home), 'isexcluded'), 1, 'six opens within 60 s of the failed check -> one check');
    assert.equal(count(sitesDir(home), 'addexclusion'), 1);
    now = T0 + 61_000;
    const tm = open(home, exec, { now: clock }).sitesFolderTimeMachine;
    assert.equal(count(sitesDir(home), 'isexcluded'), 2, 'after 61 s the folder is checked again');
    assert.equal(count(sitesDir(home), 'addexclusion'), 2);
    assert.equal(tm?.excluded, false);
  });

  test('a failure that clears is seen after 61 s: excluded true, then cached', () => {
    const home = freshHome();
    let broken = true;
    const { exec, count } = pathExec({ folder: { addexclusion: () => (broken ? FAILED : OK) } });
    let now = T0;
    const clock = () => now;
    assert.equal(open(home, exec, { now: clock }).sitesFolderTimeMachine?.excluded, false);
    broken = false;
    now = T0 + 30_000;
    assert.equal(open(home, exec, { now: clock }).sitesFolderTimeMachine?.excluded, false, 'still the cached failure');
    now = T0 + 61_000;
    assert.equal(open(home, exec, { now: clock }).sitesFolderTimeMachine?.excluded, true, 'tried again and now excluded');
    const checks = count(sitesDir(home), 'isexcluded');
    now = T0 + 10 * 60_000;
    open(home, exec, { now: clock });
    open(home, exec, { now: clock });
    assert.ok(checks >= 2, 'the folder was checked again after the failure');
    assert.ok(count(sitesDir(home), 'isexcluded') <= checks + 1, 'an excluded folder is not checked on every open');
  });

  test('two homes: each sites folder is checked on its own (cache keyed by folder path)', () => {
    const a = freshHome();
    const b = freshHome();
    const { exec, count } = pathExec({ folder: { isexcluded: EXCLUDED } });
    for (let i = 0; i < 3; i += 1) for (const h of [a, b]) open(h, exec);
    assert.equal(count(sitesDir(a), 'isexcluded'), 1);
    assert.equal(count(sitesDir(b), 'isexcluded'), 1);
  });

  test('non-darwin -> {excluded:false, how:"none"}; no exec call at all', () => {
    const home = freshHome();
    const { exec, calls } = pathExec();
    const mem = open(home, exec, { platform: 'linux' });
    assert.deepEqual(JSON.parse(JSON.stringify(mem.sitesFolderTimeMachine ?? null)), { excluded: false, how: 'none' });
    assert.deepEqual(calls, [], 'tmutil is never run off macOS');
  });

  test('off mode -> {excluded:false, how:"none"}; no exec call; nothing created', () => {
    const home = freshHome();
    const { exec, calls } = pathExec();
    const mem = open(home, exec, { mode: 'off' });
    assert.equal(mem.mode, 'off');
    assert.deepEqual(JSON.parse(JSON.stringify(mem.sitesFolderTimeMachine ?? null)), { excluded: false, how: 'none' });
    assert.deepEqual(calls, []);
    assert.equal(existsSync(sitesDir(home)), false);
  });

  test('shadow mode on darwin checks the folder too', () => {
    const home = freshHome();
    const { exec, count } = pathExec();
    const tm = open(home, exec, { mode: 'shadow' }).sitesFolderTimeMachine;
    assert.equal(tm?.excluded, true);
    assert.equal(count(sitesDir(home), 'addexclusion'), 1);
  });

  test('the key and the folder are independent: calls for both paths; each result is its own', () => {
    // key fine, folder failing
    const h1 = freshHome();
    const e1 = pathExec({ folder: { isexcluded: FAILED, addexclusion: FAILED } });
    const m1 = open(h1, e1.exec);
    assert.ok(e1.count(keyFileOf(h1)) >= 1, 'the key file got its own tmutil call');
    assert.ok(e1.count(sitesDir(h1)) >= 1, 'the sites folder got its own tmutil call');
    assert.equal(m1.timeMachine?.excluded, true, 'the key is excluded');
    assert.equal(m1.sitesFolderTimeMachine?.excluded, false, 'the folder failure is reported for the folder only');
    assert.ok(String(m1.sitesFolderTimeMachine?.reason).includes('could not be checked'));
    assert.equal(m1.timeMachine?.reason, undefined, 'the folder reason is not put on the key');

    // key failing (existing key: checked, add fails), folder fine
    const h2 = freshHome();
    loadOrCreateDeviceKey({ home: h2, exec: () => OK, platform: 'linux' }); // the key exists, not excluded yet
    const e2 = pathExec({ key: { isexcluded: FAILED, addexclusion: FAILED } });
    const m2 = open(h2, e2.exec);
    assert.equal(m2.timeMachine?.excluded, false, 'the key failure is the key\'s');
    assert.equal(m2.sitesFolderTimeMachine?.excluded, true, 'the folder is excluded all the same');
    assert.equal(e2.count(keyFileOf(h2), 'isexcluded'), 1);
    assert.equal(e2.count(sitesDir(h2), 'isexcluded'), 1);
    assert.equal(e2.count(sitesDir(h2), 'addexclusion'), 1);
    // every call is for one of the two paths, nothing else
    for (const c of [...e1.calls, ...e2.calls]) {
      assert.ok([keyFileOf(h1), sitesDir(h1), keyFileOf(h2), sitesDir(h2)].includes(c.path), `unexpected tmutil target ${c.path}`);
    }
  });
});
