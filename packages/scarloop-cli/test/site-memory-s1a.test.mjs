// tests: the site memory store and its device key. The site memory exists so the AI reasons correctly about a site and
// finds missing facts itself; these tests pin that what it keeps is whole, bound to this device's key, and never holds
// content, a cookie or a token. Every test uses a fresh temp home under os.tmpdir() (inside the per-process temp
// root); the real ~/.scarloop is never touched. Zero model, zero network.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, truncateSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FACT_KINDS, MAX_SITE_FILE_BYTES, SiteStoreError, factKey, hashText, loadOrCreateDeviceKey, makeFact, openSiteMemory,
  siteSubkey, sitesSwitch,
} from '../src/site-memory/index.mjs';
import { LEGACY_FACT_KINDS } from '../src/site-memory/facts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const T0 = 1_764_000_000_000;
const WS = 'ws1';
const SITE = 'example.com';
const BUILDER = Object.freeze({ name: 'test-builder', version: '1' });
const HEX64 = /^[0-9a-f]{64}$/;
const ZERO64 = '0'.repeat(64);

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const hex64 = () => randomBytes(32).toString('hex');
const modeOf = (p) => statSync(p).mode & 0o777;

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'a55-'));
  assert.ok(!home.startsWith(join(homedir(), '.scarloop')), 'a test home must never be the real ~/.scarloop');
  return home;
}
const sitesDir = (home) => join(home, 'data', 'sites');
const keyFileOf = (home) => join(sitesDir(home), '.key');
const siteFileOf = (home, site = SITE, ws = WS) => join(sitesDir(home), ws, site + '.jsonl');
function mustExist(p) { assert.ok(existsSync(p), `expected ${p} to exist`); return p; }
function readExisting(p) { mustExist(p); return readFileSync(p); }
const listAll = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : []);

function recordingExec(result = { status: 0, stderr: '' }) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, args]);
    if (result instanceof Error) throw result;
    return result;
  };
  return { exec, calls };
}
const okExec = () => recordingExec().exec;

// A store in shadow/on needs a signed digest getter AND the audit key, or allowUnsigned (tests and local previews
// only). A test that passes signedDigest gets a real signed store; every other test opts out explicitly.
const TEST_AUDIT_KEY = randomBytes(32);
function openOn(home, extra = {}) {
  const sign = extra.signedDigest !== undefined ? { auditKey: TEST_AUDIT_KEY } : { allowUnsigned: true };
  return openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec: okExec(), now: () => T0, ...sign, ...extra });
}

/** Asserts fn throws an error with this code whose message names each string in `names`. */
function throwsCode(fn, code, names = [], extra) {
  assert.throws(fn, (e) => {
    assert.equal(e?.code, code, `expected code ${code}, got ${e?.code}: ${e?.message}`);
    for (const n of names) assert.ok(String(e.message).includes(n), `message should name ${n}: ${e.message}`);
    if (extra) extra(e);
    return true;
  });
}

function mk(kind, args, keyId, over = {}) {
  return makeFact({
    kind, args, src: 'run', builder: BUILDER, runId: 'run-1', auditSeq: 7, validFrom: T0, evidence: hex64(), keyId, ...over,
  });
}

// Realistic clear arguments per kind. Indexes the kind marks as hashed are filled with a 64-hex HMAC instead.
const SAMPLE_ARGS = {
  page: ['example.com', 'https://example.com/tickets'],
  struct_fp: ['https://example.com/tickets', null],
  component: ['https://example.com/tickets', 'c1', 'button', null],
  component_text: ['c1', 'Save'],
  locator: ['c1', 1, 'data-testid', null],
  form: ['https://example.com/tickets/new', 'f1'],
  field: ['f1', 'c2', 'text', true],
  option_hash: ['c3', null],
  options_count: ['c3', 4],
  option: ['c3', 'Open'],
  table: ['https://example.com/tickets', 't1'],
  column: ['t1', 0, 'Status'],
  key_col: ['t1', 0],
  edge: ['https://example.com/tickets', 'c1', 'https://example.com/tickets/:id'],
  link: ['u1', 'https://example.com/tickets'],
  link_param: ['u1', 'priority', 'option'],
  session_state: ['example.com', 'signed_in', T0],
  asset_build: ['example.com', null],
};
const ARITY = Object.fromEntries(Object.entries(SAMPLE_ARGS).map(([k, v]) => [k, v.length]));
// The indexes that are an HMAC by definition: these at least must be hashed.
const MUST_HASH = { struct_fp: [1], component: [3], locator: [3], option_hash: [1] };
// The kinds that exist to hold clear text: never hashed.
const ALWAYS_CLEAR = ['page', 'component_text', 'option'];

function argsFor(kind) {
  const spec = FACT_KINDS[kind];
  const hashed = new Set(Array.isArray(spec?.hashedArgs) ? spec.hashedArgs : MUST_HASH[kind] ?? []);
  return SAMPLE_ARGS[kind].map((a, i) => (hashed.has(i) ? hex64() : a));
}

// ---- switch (D14) -------------------------------------------------------------------------------------------------
describe('D14 switch', () => {
  test('unset and garbage are off; shadow and on are honoured', () => {
    assert.equal(sitesSwitch({ SCARLOOP_SITES: 'shadow' }), 'shadow');
    assert.equal(sitesSwitch({ SCARLOOP_SITES: 'on' }), 'on');
    assert.equal(sitesSwitch({}), 'off');
    assert.equal(sitesSwitch({ SCARLOOP_SITES: '' }), 'off');
    assert.equal(sitesSwitch({ SCARLOOP_SITES: 'ON' }), 'off');
    assert.equal(sitesSwitch({ SCARLOOP_SITES: 'true' }), 'off');
    assert.equal(sitesSwitch({ SCARLOOP_SITES: 'garbage' }), 'off');
    assert.equal(sitesSwitch(undefined), 'off');
  });

  test('off: every method is a no-op returning {mode:"off"} and nothing is created under home', () => {
    for (const env of [{}, { SCARLOOP_SITES: 'garbage' }]) {
      const home = freshHome();
      const before = listAll(home);
      const mem = openSiteMemory({ home, workspaceId: WS, env, exec: okExec(), now: () => T0 });
      assert.equal(mem.mode, 'off');
      const fact = { kind: 'page', args: ['example.com', 'https://example.com/'] };
      assert.deepEqual(mem.append(SITE, [fact]), { mode: 'off' });
      assert.deepEqual(mem.retire(SITE, 'k', T0), { mode: 'off' });
      assert.deepEqual(mem.load(SITE), { mode: 'off' });
      assert.deepEqual(mem.forget(SITE), { mode: 'off' });
      assert.deepEqual(mem.siteKeyFor('https://example.com/x'), { mode: 'off' });
      assert.deepEqual(listAll(home), before, 'off must create nothing under home');
      assert.equal(existsSync(join(home, 'data')), false);
    }
  });

  test('shadow and on open the store with a device key', () => {
    for (const mode of ['shadow', 'on']) {
      const home = freshHome();
      const mem = openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: mode }, exec: okExec(), now: () => T0, allowUnsigned: true });
      assert.equal(mem.mode, mode);
      assert.ok(Buffer.isBuffer(mem.deviceKey) && mem.deviceKey.length === 32);
      assert.ok(!mem.deviceKey.equals(Buffer.alloc(32)), 'the device key must be random, not zeros');
      assert.match(mem.keyId, /^[0-9a-f]{16}$/);
      mustExist(keyFileOf(home));
    }
  });
});

// ---- T2a: the signed digest ---------------------------------------------------------------------------------------
describe('T2a digest', () => {
  function seeded() {
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/tickets'], mem.keyId)]);
    mem.append(SITE, [mk('form', ['https://example.com/tickets/new', 'f1'], mem.keyId)]);
    const file = mustExist(siteFileOf(home));
    return { home, file, digest: sha256(readFileSync(file)) };
  }

  test('a signed digest that does not match -> STORE_DIGEST_MISMATCH naming the file', () => {
    const { home, file } = seeded();
    const asked = [];
    const mem = openOn(home, { signedDigest: (k) => { asked.push(k); return 'sha256:' + ZERO64; } });
    throwsCode(() => mem.load(SITE), 'STORE_DIGEST_MISMATCH', [file], (e) => assert.ok(e instanceof SiteStoreError));
    assert.ok(asked.includes(SITE), 'the getter is asked for the site key');
  });

  test('a matching digest loads with signed:true, with or without the sha256: prefix', () => {
    const { home, file, digest } = seeded();
    for (const d of [digest, 'sha256:' + digest]) {
      const r = openOn(home, { signedDigest: () => d }).load(SITE);
      assert.equal(r.signed, true);
      assert.equal(r.facts.length, 2);
      assert.equal(r.bytes, statSync(file).size);
      assert.equal(r.lines, 2);
    }
  });

  test('no getter -> loads chain-only with signed:false', () => {
    const { home } = seeded();
    const r = openOn(home).load(SITE);
    assert.equal(r.signed, false);
    assert.equal(r.facts.length, 2);
  });

  test('a getter returning undefined for an existing file -> STORE_DIGEST_MISMATCH', () => {
    const { home, file } = seeded();
    throwsCode(() => openOn(home, { signedDigest: () => undefined }).load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
  });

  test('append and retire return the sha256 of the whole file bytes (what gets signed)', () => {
    const home = freshHome();
    const mem = openOn(home);
    const f = mk('page', ['example.com', 'https://example.com/a'], mem.keyId);
    const a = mem.append(SITE, [f]);
    assert.equal(a.file, siteFileOf(home));
    assert.equal(a.digest, sha256(readExisting(a.file)));
    const r = mem.retire(SITE, factKey(f), T0 + 1);
    assert.equal(r.digest, sha256(readExisting(r.file)));
  });
});

// ---- T2b: the line chain alone catches edits (no getter) -----------------------------------------------------------
describe('T2b line tamper', () => {
  function threeLines() {
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/tickets-a'], mem.keyId)]);
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/tickets-b'], mem.keyId)]);
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/tickets-c'], mem.keyId)]);
    const file = mustExist(siteFileOf(home));
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    assert.equal(lines.length, 4, 'three lines and a trailing newline');
    assert.equal(lines[3], '');
    return { home, file, text, lines };
  }

  test('every line has v:1, rising seq, op, prev (zeros first) and h', () => {
    const { lines } = threeLines();
    let lastSeq = -Infinity;
    lines.slice(0, 3).forEach((l, i) => {
      const o = JSON.parse(l);
      assert.equal(o.v, 1);
      assert.equal(o.op, 'assert');
      assert.ok(Number.isInteger(o.seq) && o.seq > lastSeq);
      lastSeq = o.seq;
      assert.match(o.prev, HEX64);
      assert.match(o.h, HEX64);
      if (i === 0) assert.equal(o.prev, ZERO64);
      else assert.notEqual(o.prev, ZERO64);
    });
  });

  test('one byte of a fact changed in the middle line -> STORE_LINE_TAMPERED at line 2', () => {
    const { home, file, lines } = threeLines();
    assert.ok(lines[1].includes('/tickets-b'));
    lines[1] = lines[1].replace('/tickets-b', '/tickets-x');
    writeFileSync(file, lines.join('\n'));
    throwsCode(() => openOn(home).load(SITE), 'STORE_LINE_TAMPERED', [file], (e) => assert.match(e.message, /line\D{0,3}2\b/i));
  });

  test('a middle line deleted -> STORE_CHAIN_BROKEN', () => {
    const { home, file, lines } = threeLines();
    writeFileSync(file, [lines[0], lines[2], ''].join('\n'));
    throwsCode(() => openOn(home).load(SITE), 'STORE_CHAIN_BROKEN', [file], (e) => assert.match(e.message, /line\D{0,3}2\b/i));
  });

  /** Re-encodes a parsed line exactly as the store does: h = sha256 of the JSON without h, appended as the last field. */
  function reencode(o) {
    const body = { ...o };
    delete body.h;
    const json = JSON.stringify(body);
    return json.slice(0, -1) + ',"h":"' + sha256(json) + '"}';
  }

  test('reencode reproduces a real line byte for byte (so a forged line differs only where the test says)', () => {
    const { lines } = threeLines();
    for (const l of lines.slice(0, 3)) assert.equal(reencode(JSON.parse(l)), l);
  });

  test('line 2 replaced by a self-consistent line with the right seq but a wrong prev -> STORE_CHAIN_BROKEN at line 2, not seq', () => {
    const { home, file, lines } = threeLines();
    const real = JSON.parse(lines[1]);
    const otherH = JSON.parse(lines[2]).h;
    for (const wrongPrev of [ZERO64, otherH]) {
      assert.notEqual(wrongPrev, real.prev);
      const forged = reencode({ ...real, prev: wrongPrev });
      const fo = JSON.parse(forged);
      // only prev (and so its own h) differ; seq, op, v and the fact are the real ones
      assert.equal(fo.seq, 2);
      assert.equal(fo.seq, real.seq);
      assert.equal(sha256(forged.slice(0, -(',"h":"'.length + 64 + '"}'.length)) + '}'), fo.h, 'the forged line hashes correctly');
      const strip = ({ prev, h, ...rest }) => rest; // eslint-disable-line no-unused-vars
      assert.deepEqual(strip(fo), strip(real));
      writeFileSync(file, [lines[0], forged, lines[2], ''].join('\n'));
      throwsCode(() => openOn(home).load(SITE), 'STORE_CHAIN_BROKEN', [file], (e) => {
        assert.match(e.message, /line\D{0,3}2\b/i);
        const rest = e.message.split(file).join('');
        assert.match(rest, /prev/);
        assert.doesNotMatch(rest, /seq/i, 'the refusal is the prev check, not the seq check');
      });
    }
  });

  test('lines 2 and 3 swapped (each internally valid) -> STORE_CHAIN_BROKEN', () => {
    const { home, file, lines } = threeLines();
    writeFileSync(file, [lines[0], lines[2], lines[1], ''].join('\n'));
    throwsCode(() => openOn(home).load(SITE), 'STORE_CHAIN_BROKEN', [file], (e) => assert.match(e.message, /line\D{0,3}2\b/i));
  });

  test('truncated mid-last-line -> STORE_TORN', () => {
    const { home, file, text } = threeLines();
    writeFileSync(file, text.slice(0, text.length - 10));
    throwsCode(() => openOn(home).load(SITE), 'STORE_TORN', [file], (e) => assert.match(e.message, /line\D{0,3}3\b/i));
  });

  test('a last line without its newline -> STORE_TORN', () => {
    const { home, file, text } = threeLines();
    writeFileSync(file, text.slice(0, text.length - 1));
    throwsCode(() => openOn(home).load(SITE), 'STORE_TORN', [file]);
  });

  test('a line "[]" -> STORE_BAD_LINE', () => {
    const { home, file, text } = threeLines();
    writeFileSync(file, text + '[]\n');
    throwsCode(() => openOn(home).load(SITE), 'STORE_BAD_LINE', [file], (e) => assert.match(e.message, /line\D{0,3}4\b/i));
  });

  test('a refused file is not changed by load', () => {
    const { home, file, lines } = threeLines();
    lines[1] = lines[1].replace('/tickets-b', '/tickets-x');
    const bad = lines.join('\n');
    writeFileSync(file, bad);
    throwsCode(() => openOn(home).load(SITE), 'STORE_LINE_TAMPERED', [file]);
    assert.equal(readFileSync(file, 'utf8'), bad);
  });
});

// ---- T2c: key loss (D2) --------------------------------------------------------------------------------------------
describe('T2c key loss', () => {
  test('a new device key drops hashed rows (exact count), keeps clear facts, says so once, leaves the file alone', () => {
    const home = freshHome();
    const mem = openOn(home);
    const sub = mem.subkeyFor(SITE);
    const h = (t) => hashText(sub, 'text', t);
    const clear = [
      mk('page', ['example.com', 'https://example.com/tickets'], mem.keyId),
      mk('form', ['https://example.com/tickets/new', 'f1'], mem.keyId),
      mk('component_text', ['c1', 'Save'], mem.keyId),
    ];
    const hashed = [
      mk('struct_fp', ['https://example.com/tickets', h('fp')], mem.keyId),
      mk('option_hash', ['c3', h('Urgent')], mem.keyId),
      mk('component', ['https://example.com/tickets', 'c1', 'button', h('Save')], mem.keyId),
    ];
    mem.append(SITE, [...clear, ...hashed]);
    assert.equal(mem.load(SITE).facts.length, 6);

    const keyFile = mustExist(keyFileOf(home));
    writeFileSync(keyFile, randomBytes(32));
    chmodSync(keyFile, 0o600);
    const file = mustExist(siteFileOf(home));
    const bytesBefore = readFileSync(file);

    const mem2 = openOn(home);
    assert.notEqual(mem2.keyId, mem.keyId);
    const r = mem2.load(SITE);
    assert.equal(r.dropped, 3);
    assert.deepEqual(r.facts.map(factKey).sort(), clear.map(factKey).sort());
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /device key changed/);
    assert.match(r.problems[0], /\b3\b/);
    assert.ok(readFileSync(file).equals(bytesBefore), 'load never rewrites the file');
  });
});

// ---- T2d: key hygiene ----------------------------------------------------------------------------------------------
describe('T2d key hygiene', () => {
  test('32 bytes, file 0600 and folder 0700 even under umask 0; the second call returns the same key', () => {
    const home = freshHome();
    const old = process.umask(0);
    let a;
    try { a = loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' }); } finally { process.umask(old); }
    assert.ok(Buffer.isBuffer(a.key));
    assert.equal(a.key.length, 32);
    assert.ok(!a.key.equals(Buffer.alloc(32)));
    assert.equal(a.created, true);
    assert.equal(a.file, keyFileOf(home));
    assert.equal(modeOf(mustExist(a.file)), 0o600);
    assert.equal(modeOf(sitesDir(home)), 0o700);
    assert.ok(readFileSync(a.file).equals(a.key));
    assert.equal(a.keyId, createHmac('sha256', a.key).update('qvrone.site-memory.v1|key-id').digest('hex').slice(0, 16));
    const b = loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' });
    assert.equal(b.created, false);
    assert.ok(b.key.equals(a.key));
    assert.equal(b.keyId, a.keyId);
  });

  test('a planted key file with mode 0644 -> KEY_MODE naming the file; the file is untouched', () => {
    const home = freshHome();
    mkdirSync(sitesDir(home), { recursive: true, mode: 0o700 });
    const file = keyFileOf(home);
    const planted = randomBytes(32);
    writeFileSync(file, planted);
    chmodSync(file, 0o644);
    throwsCode(() => loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' }), 'KEY_MODE', [file]);
    assert.ok(readFileSync(file).equals(planted));
    assert.equal(modeOf(file), 0o644);
  });

  test('a group-readable key (0640) is refused too', () => {
    const home = freshHome();
    mkdirSync(sitesDir(home), { recursive: true, mode: 0o700 });
    const file = keyFileOf(home);
    writeFileSync(file, randomBytes(32));
    chmodSync(file, 0o640);
    throwsCode(() => loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' }), 'KEY_MODE', [file]);
  });

  test('a key file of the wrong length -> KEY_BAD', () => {
    for (const len of [0, 16, 31, 33, 64]) {
      const home = freshHome();
      mkdirSync(sitesDir(home), { recursive: true, mode: 0o700 });
      const file = keyFileOf(home);
      writeFileSync(file, randomBytes(len));
      chmodSync(file, 0o600);
      throwsCode(() => loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' }), 'KEY_BAD', [file]);
    }
  });

  test('a key file holding the audit key bytes -> KEY_REUSED', () => {
    const home = freshHome();
    mkdirSync(sitesDir(home), { recursive: true, mode: 0o700 });
    const auditKey = randomBytes(32);
    const file = keyFileOf(home);
    writeFileSync(file, auditKey);
    chmodSync(file, 0o600);
    throwsCode(() => loadOrCreateDeviceKey({ home, auditKey, exec: okExec(), platform: 'linux' }), 'KEY_REUSED', [file]);
  });

  test('a fresh key never equals the audit key and lives under no "audit" name', () => {
    const home = freshHome();
    const auditKey = randomBytes(32);
    const r = loadOrCreateDeviceKey({ home, auditKey, exec: okExec(), platform: 'linux' });
    assert.equal(r.key.length, 32);
    assert.ok(!r.key.equals(auditKey));
    assert.equal(r.file, keyFileOf(home));
    assert.ok(!/audit/i.test(relative(home, r.file)), 'the key path must not be under an audit name');
    mustExist(r.file);
  });

  test('the store uses the device key, never the audit key', () => {
    const home = freshHome();
    const auditKey = randomBytes(32);
    const mem = openOn(home, { auditKey });
    assert.equal(mem.deviceKey.length, 32);
    assert.ok(!mem.deviceKey.equals(auditKey));
    assert.ok(readExisting(keyFileOf(home)).equals(mem.deviceKey));
  });
});

// ---- C10: the key file is kept out of Time Machine ------------------------------------------------------------------
describe('C10 Time Machine exclusion', () => {
  test('darwin + tmutil status 0 -> exactly one call addexclusion <key file>, excluded:true', () => {
    const home = freshHome();
    const { exec, calls } = recordingExec({ status: 0, stderr: '' });
    const r = loadOrCreateDeviceKey({ home, exec, platform: 'darwin' });
    assert.deepEqual(calls, [['tmutil', ['addexclusion', keyFileOf(home)]]]);
    assert.deepEqual(r.timeMachine, { excluded: true, how: 'tmutil' });
    mustExist(keyFileOf(home));
  });

  test('darwin + tmutil non-zero -> excluded:false with a reason, no throw, key still made', () => {
    const home = freshHome();
    const { exec, calls } = recordingExec({ status: 1, stderr: 'tmutil: not permitted' });
    const r = loadOrCreateDeviceKey({ home, exec, platform: 'darwin' });
    assert.equal(calls.length, 1);
    assert.equal(r.timeMachine.excluded, false);
    assert.equal(r.timeMachine.how, 'tmutil');
    assert.equal(typeof r.timeMachine.reason, 'string');
    assert.ok(r.timeMachine.reason.length > 0);
    assert.equal(r.key.length, 32);
    mustExist(keyFileOf(home));
  });

  test('darwin + exec throws -> excluded:false with a reason, no throw', () => {
    const home = freshHome();
    const { exec, calls } = recordingExec(new Error('spawn tmutil ENOENT'));
    const r = loadOrCreateDeviceKey({ home, exec, platform: 'darwin' });
    assert.equal(calls.length, 1);
    assert.equal(r.timeMachine.excluded, false);
    assert.equal(r.timeMachine.how, 'tmutil');
    assert.ok(typeof r.timeMachine.reason === 'string' && r.timeMachine.reason.length > 0);
    mustExist(keyFileOf(home));
  });

  test('a second call (key exists) asks tmutil isexcluded once and, when excluded, does not add it again', () => {
    const home = freshHome();
    const first = recordingExec();
    loadOrCreateDeviceKey({ home, exec: first.exec, platform: 'darwin' });
    assert.equal(first.calls.length, 1);
    const second = recordingExec({ status: 0, stdout: `[Excluded]    ${keyFileOf(home)}\n`, stderr: '' });
    const r = loadOrCreateDeviceKey({ home, exec: second.exec, platform: 'darwin' });
    assert.equal(r.created, false);
    assert.deepEqual(second.calls, [['tmutil', ['isexcluded', keyFileOf(home)]]]);
    assert.deepEqual(r.timeMachine, { excluded: true, how: 'tmutil isexcluded' });
  });

  test('non-darwin -> no exec call, {excluded:false, how:"none"}', () => {
    const home = freshHome();
    const { exec, calls } = recordingExec();
    const r = loadOrCreateDeviceKey({ home, exec, platform: 'linux' });
    assert.equal(calls.length, 0);
    assert.deepEqual(r.timeMachine, { excluded: false, how: 'none' });
    assert.equal(r.created, true);
    mustExist(keyFileOf(home));
  });
});

// ---- T3b key part: per-site subkeys ---------------------------------------------------------------------------------
describe('T3b-key per-site subkeys', () => {
  const PURPOSES = ['text', 'cell', 'evidence', 'link'];
  const CANARY = 'Jane Canary-Doe';

  test('subkey and hash follow the formula exactly', () => {
    const dk = randomBytes(32);
    const sub = siteSubkey(dk, SITE);
    const want = createHmac('sha256', dk).update('qvrone.site-memory.v1|' + SITE).digest();
    assert.ok(Buffer.isBuffer(sub) && sub.equals(want));
    for (const p of PURPOSES) {
      assert.equal(hashText(sub, p, CANARY), createHmac('sha256', want).update(p + '|' + CANARY).digest('hex'));
    }
  });

  test('the same canary on two sites hashes differently for every purpose', () => {
    const dk = randomBytes(32);
    const a = siteSubkey(dk, 'a.example.com');
    const b = siteSubkey(dk, 'b.example.com');
    assert.ok(!a.equals(b));
    for (const p of PURPOSES) {
      const ha = hashText(a, p, CANARY);
      const hb = hashText(b, p, CANARY);
      assert.match(ha, HEX64);
      assert.match(hb, HEX64);
      assert.notEqual(ha, hb);
    }
  });

  test('same site and purpose -> identical; different purposes -> all different', () => {
    const dk = randomBytes(32);
    const s = siteSubkey(dk, SITE);
    const s2 = siteSubkey(dk, SITE);
    const hs = PURPOSES.map((p) => hashText(s, p, CANARY));
    hs.forEach((x) => assert.match(x, HEX64));
    assert.deepEqual(PURPOSES.map((p) => hashText(s2, p, CANARY)), hs);
    assert.equal(new Set(hs).size, PURPOSES.length);
  });

  test('the subkey differs from the device key; changing the device key changes every hash', () => {
    const dk1 = randomBytes(32);
    const dk2 = randomBytes(32);
    const s1 = siteSubkey(dk1, SITE);
    const s2 = siteSubkey(dk2, SITE);
    assert.equal(s1.length, 32);
    assert.ok(!s1.equals(dk1));
    for (const p of PURPOSES) {
      const h1 = hashText(s1, p, CANARY);
      assert.match(h1, HEX64);
      assert.notEqual(h1, hashText(s2, p, CANARY));
    }
  });

  test('an unknown purpose -> BAD_PURPOSE', () => {
    const s = siteSubkey(randomBytes(32), SITE);
    for (const p of ['', 'name', 'TEXT', 'text|x', undefined]) throwsCode(() => hashText(s, p, CANARY), 'BAD_PURPOSE');
  });

  test('a bad site key -> BAD_SITE (path traversal, slashes, upper case, ports)', () => {
    const dk = randomBytes(32);
    for (const bad of ['../x', 'a/b', 'Example.com', '', '.a', 'a.', '-a', 'a b', 'a\\b', '..', 'a:123456', 'a:', undefined]) {
      throwsCode(() => siteSubkey(dk, bad), 'BAD_SITE');
    }
    for (const good of ['example.com', 'localhost:3001', 'a', 'sub.example-1.co']) {
      assert.equal(siteSubkey(dk, good).length, 32);
    }
  });

  test('the store refuses a bad site key and writes nothing outside its folder', () => {
    const home = freshHome();
    const mem = openOn(home);
    mustExist(keyFileOf(home));
    const before = listAll(home);
    const f = mk('page', ['example.com', 'https://example.com/'], mem.keyId);
    for (const bad of ['../x', 'a/b', '../../escape']) {
      throwsCode(() => mem.append(bad, [f]), 'BAD_SITE');
      throwsCode(() => mem.load(bad), 'BAD_SITE');
      throwsCode(() => mem.forget(bad), 'BAD_SITE');
    }
    assert.deepEqual(listAll(home), before);
  });
});

// ---- facts -----------------------------------------------------------------------------------------
describe('facts', () => {
  const KID = 'abcdef0123456789';

  test('FACT_KINDS covers the S1a kinds with their arity and is frozen; live_edge is derived, not stored', () => {
    assert.ok(Object.isFrozen(FACT_KINDS));
    // adds link_safe_at(P, C): link C on page P the classifier found safe to follow (ref + id, never hashed). (C1, D7
    // amendment (4)) adds link_reach(P, C, R): run R followed link C on page P (ref + id + id, never hashed). adds
    // call(K, method, route), call_shape(K, H), call_seen(K, H, R) and feeds(K, T). adds call_read(K, H, R),
    // page_made(K, U), call_equiv(K, H, R, verdict), call_audit(K, H, R, verdict), call_use(K, R).
    const S4A_KINDS = ['call', 'call_shape', 'call_seen', 'feeds', 'call_read', 'page_made', 'call_equiv', 'call_audit', 'call_use'];
    // The controller's learned desktop paths (keyed hashes only), written by controller-memory.mjs.
    const S3_CU_KINDS = ['cu_path', 'cu_step', 'cu_goal_text', 'cu_goal_dl', 'cu_use', 'cu_edge'];
    assert.deepEqual(Object.keys(FACT_KINDS).sort(), [...Object.keys(SAMPLE_ARGS), 'link_safe_at', 'link_reach', ...S4A_KINDS, ...S3_CU_KINDS].sort());
    assert.equal(FACT_KINDS.call?.arity, 3, 'call arity');
    assert.deepEqual([...(FACT_KINDS.call?.types ?? [])], ['id', 'method', 'ref'], 'call is (call id, method, route skeleton)');
    assert.deepEqual([...(FACT_KINDS.call?.hashedArgs ?? [])], [], 'call has no hashed args');
    assert.equal(FACT_KINDS.call_shape?.arity, 2, 'call_shape arity');
    assert.deepEqual([...(FACT_KINDS.call_shape?.types ?? [])], ['id', 'hash'], 'call_shape is (call id, shape HMAC)');
    assert.deepEqual([...(FACT_KINDS.call_shape?.hashedArgs ?? [])], [1], 'call_shape hashes its shape');
    assert.equal(FACT_KINDS.call_seen?.arity, 3, 'call_seen arity');
    assert.deepEqual([...(FACT_KINDS.call_seen?.types ?? [])], ['id', 'hash', 'id'], 'call_seen is (call id, shape HMAC, run id)');
    assert.deepEqual([...(FACT_KINDS.call_seen?.hashedArgs ?? [])], [1], 'call_seen hashes its shape');
    assert.equal(FACT_KINDS.feeds?.arity, 2, 'feeds arity');
    assert.deepEqual([...(FACT_KINDS.feeds?.types ?? [])], ['id', 'id'], 'feeds is (call id, table id)');
    assert.deepEqual([...(FACT_KINDS.feeds?.hashedArgs ?? [])], [], 'feeds has no hashed args');
    assert.equal(Object.hasOwn(FACT_KINDS, 'call_proven'), false, 'call_proven is never a stored kind (D9)');
    assert.equal(FACT_KINDS.link_safe_at?.arity, 2, 'link_safe_at arity');
    assert.deepEqual([...(FACT_KINDS.link_safe_at?.types ?? [])], ['ref', 'id'], 'link_safe_at is (page ref, component id)');
    assert.deepEqual([...(FACT_KINDS.link_safe_at?.hashedArgs ?? [])], [], 'link_safe_at has no hashed args');
    assert.equal(FACT_KINDS.link_reach?.arity, 3, 'link_reach arity');
    assert.deepEqual([...(FACT_KINDS.link_reach?.types ?? [])], ['ref', 'id', 'id'], 'link_reach is (page ref, component id, run id)');
    assert.deepEqual([...(FACT_KINDS.link_reach?.hashedArgs ?? [])], [], 'link_reach has no hashed args');
    // link_param's second arg is a URL parameter NAME (type param), not a reader-made id.
    assert.deepEqual([...(FACT_KINDS.link_param?.types ?? [])], ['id', 'param', 'slot'], 'link_param is (link id, param name, slot kind)');
    assert.equal(Object.hasOwn(FACT_KINDS, 'link_safe'), false, 'the legacy link_safe is not a live kind');
    assert.ok(Object.isFrozen(LEGACY_FACT_KINDS));
    assert.deepEqual(Object.keys(LEGACY_FACT_KINDS), ['link_safe']);
    assert.equal(LEGACY_FACT_KINDS.link_safe?.arity, 1, 'legacy link_safe arity');
    assert.equal(Object.hasOwn(FACT_KINDS, 'live_edge'), false);
    for (const [kind, arity] of Object.entries(ARITY)) {
      assert.equal(FACT_KINDS[kind]?.arity, arity, `${kind} arity`);
      assert.ok(Array.isArray(FACT_KINDS[kind].hashedArgs), `${kind} hashedArgs`);
      for (const i of FACT_KINDS[kind].hashedArgs) assert.ok(Number.isInteger(i) && i >= 0 && i < arity);
    }
    for (const [kind, idx] of Object.entries(MUST_HASH)) {
      for (const i of idx) assert.ok(FACT_KINDS[kind].hashedArgs.includes(i), `${kind} arg ${i} must be hashed`);
    }
    for (const kind of ALWAYS_CLEAR) assert.deepEqual([...FACT_KINDS[kind].hashedArgs], [], `${kind} is clear`);
  });

  test('every kind validates; hashed facts carry kid, clear facts do not; validTo unset', () => {
    assert.ok(Object.keys(FACT_KINDS).length > 0, 'no kinds defined');
    for (const kind of Object.keys(SAMPLE_ARGS)) {
      const args = argsFor(kind);
      const f = mk(kind, args, KID);
      const hashed = FACT_KINDS[kind].hashedArgs.length > 0;
      assert.equal(f.kind, kind);
      assert.deepEqual(f.args, args);
      assert.equal(f.src, 'run');
      assert.deepEqual(f.builder, BUILDER);
      assert.equal(f.runId, 'run-1');
      assert.equal(f.auditSeq, 7);
      assert.equal(f.validFrom, T0);
      assert.match(f.evidence, HEX64);
      assert.equal(f.validTo, undefined);
      assert.equal(f.hashed, hashed, `${kind} hashed`);
      if (hashed) assert.equal(f.kid, KID);
      else assert.equal(Object.hasOwn(f, 'kid'), false, `${kind} is clear and must not carry kid`);
    }
  });

  test('every src in watch|run|read|shared is accepted; anything else -> BAD_FACT naming src', () => {
    for (const src of ['watch', 'run', 'read', 'shared']) assert.equal(mk('page', argsFor('page'), KID, { src }).src, src);
    for (const src of ['model', '', 'RUN', undefined]) throwsCode(() => mk('page', argsFor('page'), KID, { src }), 'BAD_FACT', ['src']);
  });

  test('a raw (non-hex) value in a hashed arg -> BAD_FACT', () => {
    throwsCode(() => mk('component', ['https://example.com/', 'c1', 'button', 'Save'], KID), 'BAD_FACT');
    throwsCode(() => mk('option_hash', ['c3', 'Urgent'], KID), 'BAD_FACT');
    throwsCode(() => mk('struct_fp', ['https://example.com/', hex64().toUpperCase()], KID), 'BAD_FACT');
    throwsCode(() => mk('locator', ['c1', 1, 'id', hex64().slice(0, 63)], KID), 'BAD_FACT');
  });

  test('a hashed fact without a key id -> BAD_FACT', () => {
    throwsCode(() => mk('struct_fp', ['https://example.com/', hex64()], undefined), 'BAD_FACT');
  });

  test('a field or arg key named cookie, token, header, password, value, authorization, set-cookie -> BAD_FACT', () => {
    for (const name of ['cookie', 'token', 'header', 'password', 'value', 'authorization', 'set-cookie']) {
      throwsCode(() => mk('page', argsFor('page'), KID, { [name]: 'sessionid=abc123SECRET' }), 'BAD_FACT', [name]);
      throwsCode(() => mk('field', ['f1', 'c2', 'text', { [name]: 'sessionid=abc123SECRET' }], KID), 'BAD_FACT');
    }
  });

  const NEVER_NAMES = ['cookie', 'cookies', 'token', 'header', 'headers', 'password', 'value', 'authorization', 'set-cookie',
    'Cookie', 'SET-COOKIE', 'Authorization', 'PASSWORD'];

  test('makeFact: a never-kept field name (any case) is refused by name with "never kept", not as an unknown field', () => {
    for (const name of NEVER_NAMES) {
      throwsCode(() => mk('page', argsFor('page'), KID, { [name]: 'sessionid=abc123SECRET' }), 'BAD_FACT', ['never kept', `"${name}"`],
        (e) => assert.doesNotMatch(e.message, /unknown field/, `${name} must be refused as never kept`));
    }
  });

  test('store append: a hand-made fact with a never-kept field (any case) is refused by name with "never kept"', () => {
    const home = freshHome();
    const mem = openOn(home);
    const good = mk('page', ['example.com', 'https://example.com/a'], mem.keyId);
    for (const name of NEVER_NAMES) {
      const bad = { ...good, [name]: 'sessionid=abc123SECRET' };
      throwsCode(() => mem.append(SITE, [bad]), 'BAD_FACT', ['never kept', `"${name}"`],
        (e) => assert.doesNotMatch(e.message, /unknown field/, `${name} must be refused as never kept`));
    }
    assert.equal(existsSync(siteFileOf(home)), false, 'nothing was written');
  });

  test('builder with an extra key: makeFact keeps only {name, version}; a hand-made one is refused BAD_FACT by shape', () => {
    // Today builder keys are not checked against the never-kept names: makeFact copies only name and version (the extra
    // key is dropped), and the store refuses a hand-made builder with any third key because builder must be exactly
    // {name, version}.
    const f = mk('page', argsFor('page'), KID, { builder: { name: 'x', version: '1', cookie: 'y' } });
    assert.deepEqual(f.builder, { name: 'x', version: '1' });
    assert.ok(!JSON.stringify(f).includes('cookie'));
    const home = freshHome();
    const mem = openOn(home);
    const good = mk('page', ['example.com', 'https://example.com/a'], mem.keyId);
    throwsCode(() => mem.append(SITE, [{ ...good, builder: { name: 'x', version: '1', cookie: 'y' } }]), 'BAD_FACT', ['builder']);
    assert.equal(existsSync(siteFileOf(home)), false, 'nothing was written');
  });

  test('evidence that is not a 64-hex digest -> BAD_FACT naming evidence', () => {
    for (const evidence of ['not-hex', hex64().slice(0, 40), 'sha256:' + hex64(), '', undefined, 'sessionid=abc123SECRET']) {
      throwsCode(() => mk('page', argsFor('page'), KID, { evidence }), 'BAD_FACT', ['evidence']);
    }
  });

  test('wrong arity, unknown kind, live_edge, bad validFrom -> BAD_FACT', () => {
    throwsCode(() => mk('page', ['example.com'], KID), 'BAD_FACT');
    throwsCode(() => mk('page', ['example.com', 'https://example.com/', 'x'], KID), 'BAD_FACT');
    throwsCode(() => mk('bogus', ['a'], KID), 'BAD_FACT', ['bogus']);
    throwsCode(() => mk('live_edge', ['p1', 'a', 'p2'], KID), 'BAD_FACT');
    for (const validFrom of [1.5, '2026-12-02', undefined, -1]) {
      throwsCode(() => mk('page', argsFor('page'), KID, { validFrom }), 'BAD_FACT', ['validFrom']);
    }
  });

  test('factKey is canonical: stable across object key order, differs by kind or args', () => {
    const a = makeFact({ kind: 'link_param', args: ['u1', 'priority', 'option'], src: 'run', builder: { name: 'b', version: '1' }, runId: 'r1', auditSeq: 1, validFrom: T0, evidence: hex64(), keyId: KID });
    const b = makeFact({ keyId: KID, evidence: hex64(), validFrom: T0 + 5, auditSeq: 2, runId: 'r2', builder: { version: '1', name: 'b' }, src: 'read', args: ['u1', 'priority', 'option'], kind: 'link_param' });
    assert.equal(typeof factKey(a), 'string');
    assert.ok(factKey(a).length > 0);
    assert.equal(factKey(a), factKey(b));
    assert.equal(factKey({ ...a }), factKey(Object.fromEntries(Object.entries(a).reverse())));
    assert.notEqual(factKey(a), factKey(mk('link_param', ['u1', 'status', 'option'], KID)));
    assert.notEqual(factKey(mk('page', ['example.com', 'u1'], KID)), factKey(mk('link', ['example.com', 'u1'], KID)));
  });
});

// ---- append-and-retire (D2, D5) -------------------------------------------------------------------------------------
describe('T2 append-and-retire store', () => {
  test('folders 0700 and file 0600 even under umask 0; path <home>/data/sites/<ws>/<site>.jsonl', () => {
    const home = freshHome();
    const old = process.umask(0);
    let r;
    try {
      const mem = openOn(home);
      r = mem.append(SITE, [mk('page', ['example.com', 'https://example.com/'], mem.keyId)]);
    } finally { process.umask(old); }
    assert.equal(r.file, siteFileOf(home));
    assert.equal(r.appended, 1);
    assert.equal(modeOf(mustExist(r.file)), 0o600);
    assert.equal(modeOf(join(sitesDir(home), WS)), 0o700);
    assert.equal(modeOf(sitesDir(home)), 0o700);
    assert.ok(readdirSync(join(sitesDir(home), WS)).every((n) => !n.endsWith('.tmp')), 'no temp file left behind');
  });

  test('re-appending a live fact is idempotent; live count is exact', () => {
    const home = freshHome();
    const mem = openOn(home);
    const fs3 = [
      mk('page', ['example.com', 'https://example.com/a'], mem.keyId),
      mk('page', ['example.com', 'https://example.com/b'], mem.keyId),
      mk('table', ['https://example.com/a', 't1'], mem.keyId),
    ];
    assert.equal(mem.append(SITE, fs3).appended, 3);
    const file = mustExist(siteFileOf(home));
    const before = readFileSync(file);
    const again = mk('page', ['example.com', 'https://example.com/a'], mem.keyId, { runId: 'run-2' });
    assert.equal(mem.append(SITE, [again]).appended, 0);
    assert.ok(readFileSync(file).equals(before), 'an idempotent append writes nothing');
    const r = mem.load(SITE);
    assert.equal(r.facts.length, 3);
    assert.deepEqual(r.facts.map(factKey).sort(), fs3.map(factKey).sort());
  });

  test('retire appends one line, keeps every earlier byte, and keeps history reachable', () => {
    const home = freshHome();
    const mem = openOn(home);
    const keep = mk('page', ['example.com', 'https://example.com/a'], mem.keyId);
    const gone = mk('page', ['example.com', 'https://example.com/b'], mem.keyId);
    mem.append(SITE, [keep, gone]);
    const file = mustExist(siteFileOf(home));
    const before = readFileSync(file);
    const r = mem.retire(SITE, factKey(gone), T0 + 1000);
    assert.equal(r.file, file);
    const after = readFileSync(file);
    assert.ok(after.subarray(0, before.length).equals(before), 'nothing is rewritten');
    const added = after.subarray(before.length).toString('utf8');
    assert.equal(added.split('\n').filter(Boolean).length, 1);
    const line = JSON.parse(added);
    assert.equal(line.op, 'retire');
    assert.equal(line.key, factKey(gone));
    assert.equal(line.validTo, T0 + 1000);

    const live = mem.load(SITE);
    assert.deepEqual(live.facts.map(factKey), [factKey(keep)]);
    const hist = mem.load(SITE, { history: true });
    const old = hist.facts.find((f) => factKey(f) === factKey(gone));
    assert.ok(old, 'the retired fact is in the history');
    assert.equal(old.validTo, T0 + 1000);
    assert.ok(hist.facts.some((f) => factKey(f) === factKey(keep) && f.validTo === undefined));

    assert.equal(mem.append(SITE, [gone]).appended, 1, 'a retired fact can be asserted again');
    assert.equal(mem.load(SITE).facts.length, 2);
  });

  test('every load has a limit: 600 appended, default 500, {limit:10} gives 10', () => {
    const home = freshHome();
    const mem = openOn(home);
    const many = Array.from({ length: 600 }, (_, i) => mk('page', ['example.com', `https://example.com/p${i}`], mem.keyId));
    assert.equal(mem.append(SITE, many).appended, 600);
    assert.equal(mem.load(SITE).facts.length, 500);
    assert.equal(mem.load(SITE, { limit: 10 }).facts.length, 10);
    assert.equal(mem.load(SITE).lines, 600);
  });

  test('load of a site with no file -> empty, not an error', () => {
    const home = freshHome();
    const mem = openOn(home, { signedDigest: () => undefined });
    mustExist(keyFileOf(home));
    const r = mem.load('never-seen.example');
    assert.deepEqual(r.facts, []);
    assert.equal(r.dropped, 0);
    assert.equal(r.lines, 0);
  });

  test('forget removes the site file; a second forget reports removed:false', () => {
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/'], mem.keyId)]);
    mem.append('other.example', [mk('page', ['other.example', 'https://other.example/'], mem.keyId)]);
    const file = mustExist(siteFileOf(home));
    // Forget returns the forget event the caller signs: the digest of the empty file, and the file it names.
    assert.deepEqual(mem.forget(SITE), { removed: true, digest: sha256(''), file });
    assert.equal(existsSync(file), false);
    mustExist(siteFileOf(home, 'other.example'));
    assert.deepEqual(mem.forget(SITE), { removed: false, digest: sha256(''), file });
  });

  test('a file over MAX_SITE_FILE_BYTES -> STORE_TOO_LARGE naming the file, before it is read', () => {
    assert.equal(MAX_SITE_FILE_BYTES, 20 * 1024 * 1024);
    const home = freshHome();
    const mem = openOn(home);
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/'], mem.keyId)]);
    const file = mustExist(siteFileOf(home));
    truncateSync(file, MAX_SITE_FILE_BYTES + 1); // sparse: no real 20 MiB written; the zeros would read as a bad line
    throwsCode(() => mem.load(SITE), 'STORE_TOO_LARGE', [file], (e) => assert.ok(e instanceof SiteStoreError));
    throwsCode(() => openOn(home, { signedDigest: () => ZERO64 }).load(SITE), 'STORE_TOO_LARGE', [file]);
  });
});

// ---- I1: no content in the store -------------------------------------------------------------------------------------
describe('I1 no-content canary', () => {
  const NAME = 'Jane Canary-Doe';
  const COOKIE = 'sessionid=abc123SECRET';
  const URL_TOKEN = 'https://crm.example.com/contacts?token=tok_CANARY_77';
  const NEEDLES = [NAME, 'Canary-Doe', COOKIE, 'abc123SECRET', URL_TOKEN, 'tok_CANARY_77', 'token='];

  function filesUnder(dir) {
    return listAll(dir).map((n) => join(dir, n)).filter((p) => statSync(p).isFile());
  }

  test('hashed canaries never appear in any byte of any store file (key file excluded)', () => {
    const home = freshHome();
    const mem = openOn(home);
    const sub = mem.subkeyFor(SITE);
    mem.append(SITE, [
      mk('component', ['https://example.com/contacts', 'c9', 'link', hashText(sub, 'text', NAME)], mem.keyId),
      mk('option_hash', ['c3', hashText(sub, 'text', NAME)], mem.keyId),
      mk('locator', ['c9', 2, 'id', hashText(sub, 'text', COOKIE)], mem.keyId),
      mk('struct_fp', ['https://example.com/contacts', hashText(sub, 'link', URL_TOKEN)], mem.keyId, { evidence: hashText(sub, 'evidence', URL_TOKEN) }),
    ]);
    const files = filesUnder(sitesDir(home)).filter((p) => p !== keyFileOf(home));
    assert.ok(files.length >= 1, 'the store wrote a file');
    let total = 0;
    for (const p of files) {
      const text = readFileSync(p).toString('latin1');
      total += text.length;
      for (const n of NEEDLES) {
        assert.ok(!text.includes(n), `${n} found in ${p}`);
        assert.ok(!text.includes(encodeURIComponent(n)), `${n} (url-encoded) found in ${p}`);
      }
    }
    assert.ok(total > 0);
    assert.equal(mem.load(SITE).facts.length, 4);
  });

  test('putting a canary in a field or a hashed arg is refused, and the store file never holds it', () => {
    const home = freshHome();
    const mem = openOn(home);
    const good = mk('page', ['example.com', 'https://example.com/contacts'], mem.keyId);
    mem.append(SITE, [good]);
    throwsCode(() => mk('component', ['https://example.com/contacts', 'c9', 'link', NAME], mem.keyId), 'BAD_FACT');
    throwsCode(() => mk('page', ['example.com', 'https://example.com/'], mem.keyId, { cookie: COOKIE }), 'BAD_FACT', ['cookie']);
    throwsCode(() => mk('page', ['example.com', 'https://example.com/'], mem.keyId, { token: URL_TOKEN }), 'BAD_FACT', ['token']);
    throwsCode(() => mk('page', ['example.com', 'https://example.com/'], mem.keyId, { value: NAME }), 'BAD_FACT', ['value']);
    throwsCode(() => mk('page', ['example.com', 'https://example.com/'], mem.keyId, { evidence: COOKIE }), 'BAD_FACT', ['evidence']);
    // a hand-made fact that skipped makeFact is checked again by the store
    const sneaky = { ...good, args: ['example.com', 'https://example.com/other'], cookie: COOKIE };
    throwsCode(() => mem.append(SITE, [sneaky]), 'BAD_FACT', ['cookie']);
    const rawHash = { ...mk('option_hash', ['c3', hex64()], mem.keyId), args: ['c3', NAME] };
    throwsCode(() => mem.append(SITE, [rawHash]), 'BAD_FACT');
    const text = readExisting(siteFileOf(home)).toString('latin1');
    for (const n of NEEDLES) assert.ok(!text.includes(n), `${n} reached the store file`);
  });
});

// ---- the live path does not use the site memory yet (S1a is store only) ----------------------------------------------
/** Every site-memory import specifier in a source text (static, dynamic, side-effect and require forms). */
function siteMemoryImportsOf(source) {
  const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]*site-memory[^'"]*)['"]/g;
  return [...source.matchAll(IMPORT)].map((m) => m[1]);
}
/**
 * The one exception: src/browser-local.mjs may import the pure pinned-list module, and nothing else from site-memory.
 * Any other file importing site-memory, or any other specifier (store, index, shadow, facts), fails.
 */
const CONTROLLER_MEMORY_IMPORTS = new Set(['./site-memory/store.mjs', './site-memory/site-audit.mjs', './site-memory/facts.mjs',
  './site-memory/subkey.mjs', './site-memory/switch.mjs', './site-memory/device-key.mjs']);
function siteMemoryImportsFit(rel, specifiers) {
  if (specifiers.length === 0) return true;
  // controller-memory.mjs is the controller's one door to the store (app as the site key), reached only when
  // SCARLOOP_SITES is shadow or on. It may import exactly these modules and nothing else.
  if (rel === 'controller-memory.mjs') return specifiers.every((s) => CONTROLLER_MEMORY_IMPORTS.has(s));
  return rel === 'browser-local.mjs' && specifiers.length === 1 && specifiers[0] === './site-memory/psl.mjs';
}

describe('S1a live path untouched', () => {
  test('no file in src outside src/site-memory imports site-memory, except browser-local.mjs -> psl.mjs alone', () => {
    const src = join(here, '..', 'src');
    const own = join(src, 'site-memory');
    const offenders = [];
    let scanned = 0;
    let pslSeen = false;
    for (const rel of readdirSync(src, { recursive: true }).map(String)) {
      const p = join(src, rel);
      if (p === own || p.startsWith(own + '/')) continue;
      if (!/\.(m?js|cjs|ts|mts)$/.test(p) || !statSync(p).isFile()) continue;
      scanned += 1;
      const specs = siteMemoryImportsOf(readFileSync(p, 'utf8'));
      if (!siteMemoryImportsFit(rel, specs)) offenders.push(`${rel}: ${specs.join(', ')}`);
      else if (specs.length > 0) pslSeen = true;
    }
    assert.ok(scanned > 0, 'scanned the CLI source');
    assert.deepEqual(offenders, []);
    assert.ok(pslSeen, 'browser-local.mjs imports ./site-memory/psl.mjs (the scan sees the one exception)');
  });

  test('the guard goes red: a store/index import, a second import, or another file is caught', () => {
    const pslOnly = "import { registrableDomain } from './site-memory/psl.mjs';\nconst x = 1;\n";
    const indexToo = "import { registrableDomain } from './site-memory/psl.mjs';\nimport { openSiteMemory } from './site-memory/index.mjs';\n";
    const indexOnly = "const m = await import('./site-memory/index.mjs');\n";
    assert.deepEqual(siteMemoryImportsOf(pslOnly), ['./site-memory/psl.mjs']);
    assert.deepEqual(siteMemoryImportsOf(indexToo), ['./site-memory/psl.mjs', './site-memory/index.mjs']);
    assert.deepEqual(siteMemoryImportsOf(indexOnly), ['./site-memory/index.mjs']);
    assert.equal(siteMemoryImportsFit('browser-local.mjs', siteMemoryImportsOf(pslOnly)), true);
    assert.equal(siteMemoryImportsFit('browser-local.mjs', siteMemoryImportsOf(indexToo)), false);
    assert.equal(siteMemoryImportsFit('browser-local.mjs', siteMemoryImportsOf(indexOnly)), false);
    assert.equal(siteMemoryImportsFit('other.mjs', siteMemoryImportsOf(pslOnly)), false);
    for (const s of ['store', 'shadow', 'facts']) {
      assert.equal(siteMemoryImportsFit('browser-local.mjs', [`./site-memory/${s}.mjs`]), false, s);
    }
    assert.equal(siteMemoryImportsFit('anything.mjs', []), true);
  });
});

const wsDirOf = (home, ws = WS) => join(sitesDir(home), ws);
const lockFileOf = (home, site = SITE, ws = WS) => join(wsDirOf(home, ws), '.' + site + '.lock');
/** Lock and temp files left in a workspace folder (there must be none after any call returns). */
const leftovers = (home, ws = WS) => (existsSync(wsDirOf(home, ws))
  ? readdirSync(wsDirOf(home, ws)).filter((n) => n.endsWith('.lock') || n.endsWith('.tmp')).sort()
  : []);
function writeLock(home, body) {
  mkdirSync(wsDirOf(home), { recursive: true, mode: 0o700 });
  chmodSync(wsDirOf(home), 0o700);
  const p = lockFileOf(home);
  writeFileSync(p, JSON.stringify(body), { mode: 0o600 });
  return p;
}
/** The pid of a process that has already exited. */
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(Number.isInteger(r.pid) && r.pid > 0, 'spawned a short-lived process');
  return r.pid;
}
function runWriterChild(home, tag, count) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, 'site-memory-writer-child.mjs'), home, WS, SITE, String(tag), String(count)], {
      env: { ...process.env, SCARLOOP_SITES: 'on' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ code: -1, out, err: err + String(e) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

// ---- M1: one writer at a time per site (lock file) -----------------------------------------------------------------
describe('M1 per-site lock', () => {
  test('3 real processes x 100 appends: no error, 300 reported = 300 present, chain verifies, no lock or tmp left', { timeout: 180_000 }, async () => {
    const home = freshHome();
    openOn(home); // the key exists before the writers start
    const runs = await Promise.all([0, 1, 2].map((tag) => runWriterChild(home, tag, 100)));
    const results = runs.map((r) => {
      let parsed = null;
      try { parsed = JSON.parse(r.out.trim().split('\n').pop()); } catch { /* asserted below */ }
      return { ...r, parsed };
    });
    for (const r of results) assert.ok(r.parsed && Array.isArray(r.parsed.errors), `a writer printed no result (exit ${r.code}): ${r.err.slice(0, 500)}`);
    const errorCounts = {};
    for (const r of results) for (const c of r.parsed.errors) errorCounts[c] = (errorCounts[c] ?? 0) + 1;
    const reported = results.reduce((n, r) => n + r.parsed.reported, 0);
    let present = null;
    let loadError = null;
    try { present = openOn(home).load(SITE, { limit: 1000 }).facts.length; } catch (e) { loadError = e?.code ?? String(e); }
    assert.deepEqual(
      { errorCounts, reported, present, loadError, leftovers: leftovers(home) },
      { errorCounts: {}, reported: 300, present: 300, loadError: null, leftovers: [] },
      'every append a writer was told succeeded must be in the file, and none may be refused',
    );
  });

  test('a stale lock (dead pid, or `at` 2 minutes old) does not block the append and is removed', () => {
    for (const body of [{ pid: deadPid(), at: Date.now() }, { pid: process.pid, at: Date.now() - 120_000 }]) {
      const home = freshHome();
      const mem = openOn(home, { lockTimeoutMs: 200 });
      const lock = writeLock(home, body);
      let r;
      let err = null;
      try { r = mem.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], mem.keyId)]); } catch (e) { err = e?.code ?? String(e); }
      assert.equal(err, null, `a stale lock must not block (${JSON.stringify(body)})`);
      assert.equal(r?.appended, 1);
      assert.equal(existsSync(lock), false, `the stale lock is removed (${JSON.stringify(body)})`);
      assert.deepEqual(leftovers(home), []);
    }
  });

  test('a lock held by a live process -> STORE_LOCKED within lockTimeoutMs naming the lock; site file and lock untouched', () => {
    const home = freshHome();
    const mem = openOn(home, { lockTimeoutMs: 200 });
    mem.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], mem.keyId)]);
    const file = mustExist(siteFileOf(home));
    const before = readFileSync(file);
    const lock = writeLock(home, { pid: process.pid, at: Date.now() });
    const lockBytes = readFileSync(lock);
    const t = Date.now();
    throwsCode(() => mem.append(SITE, [mk('page', ['example.com', 'https://example.com/b'], mem.keyId)]), 'STORE_LOCKED', [lock]);
    assert.ok(Date.now() - t < 5_000, 'it gives up near lockTimeoutMs, not after the 10 s default');
    assert.ok(readFileSync(file).equals(before), 'the site file is unchanged');
    assert.ok(existsSync(lock) && readFileSync(lock).equals(lockBytes), 'a live process\'s lock is not taken from it');
  });

  test('retire also refuses while a live lock is held', () => {
    const home = freshHome();
    const mem = openOn(home, { lockTimeoutMs: 200 });
    const f = mk('page', ['example.com', 'https://example.com/a'], mem.keyId);
    mem.append(SITE, [f]);
    const before = readExisting(siteFileOf(home));
    const lock = writeLock(home, { pid: process.pid, at: Date.now() });
    throwsCode(() => mem.retire(SITE, factKey(f), T0 + 1), 'STORE_LOCKED', [lock]);
    assert.ok(readFileSync(siteFileOf(home)).equals(before));
  });
});

// ---- M1/m2: the changed-since-read check (STORE_CHANGED) -------------------------------------------------------------
describe('M1 STORE_CHANGED', () => {
  test('the file replaced (new inode) between temp write and rename -> STORE_CHANGED naming the file; the replacement stays', () => {
    const other = freshHome();
    const om = openOn(other);
    om.append(SITE, [mk('page', ['example.com', 'https://example.com/other-a'], om.keyId), mk('page', ['example.com', 'https://example.com/other-b'], om.keyId)]);
    const altBytes = readExisting(siteFileOf(other));

    const home = freshHome();
    const plain = openOn(home);
    plain.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], plain.keyId)]);
    const file = mustExist(siteFileOf(home));
    assert.ok(!readFileSync(file).equals(altBytes));
    const calls = [];
    const mem = openOn(home, {
      hooks: {
        beforeRename(f) {
          calls.push(f);
          const staged = join(home, 'replacement.jsonl');
          writeFileSync(staged, altBytes, { mode: 0o600 });
          renameSync(staged, f);
        },
      },
    });
    throwsCode(() => mem.append(SITE, [mk('page', ['example.com', 'https://example.com/b'], mem.keyId)]), 'STORE_CHANGED', [file]);
    assert.deepEqual(calls, [file]);
    assert.ok(readFileSync(file).equals(altBytes), 'the replacing file is what is on disk');
    assert.deepEqual(leftovers(home), [], 'no tmp file left and the lock released');
  });

  test('beforeRename runs once with the site file, after the temp is written, under the lock; a no-op hook lets the append through', () => {
    const home = freshHome();
    const seen = [];
    const mem = openOn(home, {
      hooks: {
        beforeRename(file) {
          seen.push({
            file,
            tmp: readdirSync(wsDirOf(home)).some((n) => n.endsWith('.tmp')),
            locked: existsSync(lockFileOf(home)),
          });
        },
      },
    });
    const r = mem.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], mem.keyId)]);
    assert.equal(r.appended, 1);
    assert.deepEqual(seen, [{ file: siteFileOf(home), tmp: true, locked: true }]);
    assert.deepEqual(leftovers(home), []);
    assert.equal(mem.load(SITE).facts.length, 1);
  });
});

// C10 is reported through the store and checked for an existing key ------------------------------------------
describe('M2 C10 checked, not assumed', () => {
  const EXCLUDED = (f) => ({ status: 0, stdout: `[Excluded]    ${f}\n`, stderr: '' });
  const NOT_EXCLUDED = (f) => ({ status: 0, stdout: `[Not Excluded]    ${f}\n`, stderr: '' });
  const OK = { status: 0, stdout: '', stderr: '' };
  const FAILED = { status: 1, stdout: '', stderr: 'tmutil: not permitted' };

  // m14: the store also runs tmutil for the sites folder (tested in site-memory-s2a-tm.test.mjs); these tests are
  // about the key file, so `calls` records only calls whose target is a key file. Every call still gets an answer.
  function tmExec(isexcluded, addexclusion) {
    const calls = [];
    const exec = (cmd, args) => {
      if (typeof args?.[1] === 'string' && basename(args[1]) === '.key') calls.push([cmd, args]);
      const r = args?.[0] === 'isexcluded' ? isexcluded : addexclusion;
      if (r instanceof Error) throw r;
      return r;
    };
    return { exec, calls };
  }
  /** A home whose key already exists (made without darwin, so nothing was excluded then). */
  function homeWithKey() {
    const home = freshHome();
    loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' });
    return home;
  }
  const VIA = {
    direct: (home, exec, platform) => loadOrCreateDeviceKey({ home, exec, platform }).timeMachine,
    store: (home, exec, platform) => openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec, platform, allowUnsigned: true }).timeMachine,
  };

  test('the store exposes timeMachine for a new key (darwin, tmutil ok -> excluded:true)', () => {
    const home = freshHome();
    const { exec, calls } = tmExec(EXCLUDED(keyFileOf(home)), OK);
    const mem = openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec, platform: 'darwin', allowUnsigned: true });
    assert.deepEqual(calls, [['tmutil', ['addexclusion', keyFileOf(home)]]]);
    assert.deepEqual(mem.timeMachine, { excluded: true, how: 'tmutil' });
  });

  test('the store exposes a failed exclusion for a new key (never silent)', () => {
    const home = freshHome();
    const { exec } = tmExec(EXCLUDED(keyFileOf(home)), FAILED);
    const tm = openSiteMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: 'on' }, exec, platform: 'darwin', allowUnsigned: true }).timeMachine;
    assert.equal(tm?.excluded, false);
    assert.ok(typeof tm?.reason === 'string' && tm.reason.length > 0, 'the reason is given');
  });

  for (const [via, open] of Object.entries(VIA)) {
    test(`${via}: existing key, isexcluded says [Excluded] -> excluded:true how "tmutil isexcluded", addexclusion not called`, () => {
      const home = homeWithKey();
      const { exec, calls } = tmExec(EXCLUDED(keyFileOf(home)), OK);
      const tm = open(home, exec, 'darwin');
      assert.deepEqual(calls, [['tmutil', ['isexcluded', keyFileOf(home)]]]);
      assert.deepEqual(tm, { excluded: true, how: 'tmutil isexcluded' });
    });

    test(`${via}: existing key, [Not Excluded] -> addexclusion retried once; status 0 -> excluded:true how "tmutil"`, () => {
      const home = homeWithKey();
      const { exec, calls } = tmExec(NOT_EXCLUDED(keyFileOf(home)), OK);
      const tm = open(home, exec, 'darwin');
      assert.deepEqual(calls, [['tmutil', ['isexcluded', keyFileOf(home)]], ['tmutil', ['addexclusion', keyFileOf(home)]]]);
      assert.deepEqual(tm, { excluded: true, how: 'tmutil' });
    });

    test(`${via}: existing key, [Not Excluded] and addexclusion fails -> excluded:false with a reason`, () => {
      const home = homeWithKey();
      const { exec, calls } = tmExec(NOT_EXCLUDED(keyFileOf(home)), FAILED);
      const tm = open(home, exec, 'darwin');
      assert.deepEqual(calls, [['tmutil', ['isexcluded', keyFileOf(home)]], ['tmutil', ['addexclusion', keyFileOf(home)]]]);
      assert.equal(tm?.excluded, false);
      assert.ok(typeof tm?.reason === 'string' && tm.reason.length > 0);
    });

    for (const [what, isx] of [['fails (status 1)', { status: 1, stdout: '', stderr: 'tmutil: error' }], ['throws', new Error('spawn tmutil ENOENT')]]) {
      test(`${via}: existing key, isexcluded ${what} -> excluded:false, "could not be checked", addexclusion tried`, () => {
        const home = homeWithKey();
        const { exec, calls } = tmExec(isx, FAILED);
        let tm;
        assert.doesNotThrow(() => { tm = open(home, exec, 'darwin'); });
        assert.deepEqual(calls, [['tmutil', ['isexcluded', keyFileOf(home)]], ['tmutil', ['addexclusion', keyFileOf(home)]]]);
        assert.equal(tm?.excluded, false);
        assert.match(String(tm?.reason ?? ''), /could not be checked/i);
      });
    }

    test(`${via}: existing key on non-darwin -> no exec, {excluded:false, how:"none"}`, () => {
      const home = homeWithKey();
      const { exec, calls } = tmExec(EXCLUDED(keyFileOf(home)), OK);
      const tm = open(home, exec, 'linux');
      assert.deepEqual(calls, []);
      assert.deepEqual(tm, { excluded: false, how: 'none' });
    });
  }

  test('"set when it was made" appears nowhere (no unchecked claim in the code or a result)', () => {
    const dir = join(here, '..', 'src', 'site-memory');
    const hits = readdirSync(dir).filter((n) => /\.m?js$/.test(n) && /set when it was made/i.test(readFileSync(join(dir, n), 'utf8')));
    assert.deepEqual(hits, []);
    const home = homeWithKey();
    const tm = loadOrCreateDeviceKey({ home, exec: tmExec(NOT_EXCLUDED(keyFileOf(home)), FAILED).exec, platform: 'darwin' }).timeMachine;
    assert.doesNotMatch(JSON.stringify(tm ?? {}), /set when it was made/i);
  });
});

// ---- M3: a missing file is a mismatch when a non-empty digest was signed ---------------------------------------------
describe('M3 missing file vs signed digest', () => {
  const ABC = sha256('abc');
  const EMPTY = sha256('');

  for (const d of [ABC, 'sha256:' + ABC]) {
    test(`file missing, getter returns a non-empty digest (${d.startsWith('sha256:') ? 'prefixed' : 'bare'}) -> load and append refuse, nothing written`, () => {
      const home = freshHome();
      const mem = openOn(home, { signedDigest: () => d });
      const file = siteFileOf(home);
      throwsCode(() => mem.load(SITE), 'STORE_DIGEST_MISMATCH', [file]);
      throwsCode(() => mem.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], mem.keyId)]), 'STORE_DIGEST_MISMATCH', [file]);
      assert.equal(existsSync(file), false, 'append wrote nothing');
    });
  }

  for (const [name, d] of [['undefined', undefined], ['the empty digest', EMPTY], ['the prefixed empty digest', 'sha256:' + EMPTY]]) {
    test(`file missing, getter returns ${name} -> load is empty, append works`, () => {
      const home = freshHome();
      const mem = openOn(home, { signedDigest: () => d });
      assert.deepEqual(mem.load(SITE).facts, []);
      assert.equal(mem.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], mem.keyId)]).appended, 1);
    });
  }
});

// ---- M4: content never reaches the store in clear --------------------------------------------------------------------
describe('M4 content in clear', () => {
  const KID = 'abcdef0123456789';

  /** Runs make(v) for each v: lists the values not refused, refused with another code, or echoed in the message. */
  function refusals(make, values) {
    const out = { leaked: [], wrongCode: [], echoed: [] };
    for (const v of values) {
      try { make(v); out.leaked.push(v); } catch (e) {
        if (e?.code !== 'BAD_FACT') out.wrongCode.push(`${v} -> ${e?.code}`);
        else if (v.length >= 6 && String(e?.message).includes(v)) out.echoed.push(v);
      }
    }
    return out;
  }
  const NONE = { leaked: [], wrongCode: [], echoed: [] };
  function acceptances(make, values) {
    const refused = [];
    for (const v of values) { try { make(v); } catch (e) { refused.push(`${v} -> ${e?.code}: ${e?.message}`); } }
    return refused;
  }
  const withArg = (kind, i, v) => { const a = argsFor(kind); a[i] = v; return a; };
  /** The same check through the store: a hand-made fact (a good one with one arg swapped) is refused by append too. */
  function viaStore(kind, i) {
    const home = freshHome();
    const mem = openOn(home);
    const good = mk(kind, argsFor(kind), mem.keyId);
    return { home, make: (v) => mem.append(SITE, [{ ...good, args: withArg(kind, i, v) }]) };
  }

  const BAD_IDS = ['Jane Doe jane.doe@acme.com +91 98765 43210 salary 100000', 'a b', '9876543210', 'x@y', 'a'.repeat(65), ''];
  const GOOD_IDS = ['c1', 'f12', 't1000', 'u_1.a-b:c'];
  const ID_SLOTS = [['component_text', 0], ['form', 1], ['field', 0], ['link_param', 1]];

  test('id args: a short token only (makeFact), values never echoed', () => {
    for (const [kind, i] of ID_SLOTS) {
      assert.deepEqual(refusals((v) => mk(kind, withArg(kind, i, v), KID), BAD_IDS), NONE, `${kind} arg ${i}`);
      assert.deepEqual(acceptances((v) => mk(kind, withArg(kind, i, v), KID), GOOD_IDS), [], `${kind} arg ${i}`);
    }
  });

  test('id args: append refuses a hand-made fact with a free-text id, and writes nothing', () => {
    const { home, make } = viaStore('component_text', 0);
    assert.deepEqual(refusals(make, BAD_IDS), NONE);
    assert.equal(existsSync(siteFileOf(home)), false, 'nothing was written');
  });

  const BAD_REFS = [
    'tickets?token=abc', 'mailto:jane@acme.com?subject=hi', '/a#b', 'https://example.com/a?b=1',
    'mailto:jane@acme.com', 'https://u:p@example.com/',
    'mailto:x', 'tel:123', 'javascript:alert', 'data:text/plain,hi',
    'https://example.com/' + 'a'.repeat(240),
    '/orders/123456', 'https://example.com/orders/123456',
  ];
  const GOOD_REFS = [
    '/tickets', '/tickets/:id', 'https://app.example.com/tickets', 'https://app.example.com:8443/tickets',
    'Finder:window', 'System Settings:window',
  ];
  const REF_SLOTS = [['page', 1], ['struct_fp', 0], ['component', 0], ['form', 0], ['table', 0], ['edge', 0], ['edge', 2], ['link', 1]];

  test('ref args: no query/fragment in any form, no user part, http(s) only, at most 256 chars, no 4+ digit run in the path', () => {
    assert.ok(BAD_REFS[10].length > 256);
    for (const [kind, i] of REF_SLOTS) {
      assert.deepEqual(refusals((v) => mk(kind, withArg(kind, i, v), KID), BAD_REFS), NONE, `${kind} arg ${i}`);
      assert.deepEqual(acceptances((v) => mk(kind, withArg(kind, i, v), KID), GOOD_REFS), [], `${kind} arg ${i}`);
    }
  });

  test('ref args: append refuses the same, and writes nothing', () => {
    const { home, make } = viaStore('link', 1);
    assert.deepEqual(refusals(make, BAD_REFS), NONE);
    assert.equal(existsSync(siteFileOf(home)), false, 'nothing was written');
  });

  const BAD_CLEAR = [
    'jane.doe@acme.com', '+91 98765 43210', '98765 43210', '(555) 123-4567', 'Order 20241', 'https://x.com',
    '2024-05-17', '17/05/2024',
  ];
  const GOOD_CLEAR = ['Save', 'Priority', 'Status', 'Due', 'Sign in', 'Page 2 of 9'];
  const CLEAR_SLOTS = [['component_text', 1], ['option', 1], ['column', 2]];

  test('clear args (D3.4 always-content classes): email, phone, 4+ digit run, URL, date refused', () => {
    for (const [kind, i] of CLEAR_SLOTS) {
      assert.deepEqual(refusals((v) => mk(kind, withArg(kind, i, v), KID), BAD_CLEAR), NONE, `${kind} arg ${i}`);
      assert.deepEqual(acceptances((v) => mk(kind, withArg(kind, i, v), KID), GOOD_CLEAR), [], `${kind} arg ${i}`);
    }
  });

  test('clear args: append refuses the same, and writes nothing', () => {
    for (const [kind, i] of CLEAR_SLOTS) {
      const { home, make } = viaStore(kind, i);
      assert.deepEqual(refusals(make, BAD_CLEAR), NONE, `${kind} arg ${i}`);
      assert.equal(existsSync(siteFileOf(home)), false, `${kind}: nothing was written`);
    }
  });
});

// ---- m1: workspace ids are lower case only ---------------------------------------------------------------------------
describe('m1 workspace ids', () => {
  const openWs = (home, workspaceId) => openSiteMemory({ home, workspaceId, env: { SCARLOOP_SITES: 'on' }, exec: okExec(), now: () => T0, allowUnsigned: true });

  test('"ABC" is refused BAD_WORKSPACE; "abc" and "a-b_c.d" are accepted', () => {
    throwsCode(() => openWs(freshHome(), 'ABC'), 'BAD_WORKSPACE');
    for (const ws of ['abc', 'a-b_c.d']) assert.doesNotThrow(() => openWs(freshHome(), ws), ws);
  });

  test('after a fact in "abc", opening "ABC" still throws and "abc" still shows its fact (no case-insensitive collision)', () => {
    const home = freshHome();
    const a = openWs(home, 'abc');
    a.append(SITE, [mk('page', ['example.com', 'https://example.com/a'], a.keyId)]);
    throwsCode(() => openWs(home, 'ABC'), 'BAD_WORKSPACE');
    assert.equal(openWs(home, 'abc').load(SITE).facts.length, 1);
  });
});

// ---- m2: the device key is random ------------------------------------------------------------------------------------
describe('m2 key randomness', () => {
  const NOT_RANDOM = [
    ['16 random + 16 zero bytes', () => Buffer.concat([randomBytes(16), Buffer.alloc(16)])],
    ['32 zero bytes', () => Buffer.alloc(32)],
    ['32 identical non-zero bytes', () => Buffer.alloc(32, 0x41)],
  ];
  for (const [name, bytes] of NOT_RANDOM) {
    test(`a key file of ${name} -> KEY_BAD naming the file, never replaced`, () => {
      const home = freshHome();
      mkdirSync(sitesDir(home), { recursive: true, mode: 0o700 });
      const file = keyFileOf(home);
      const planted = bytes();
      writeFileSync(file, planted);
      chmodSync(file, 0o600);
      throwsCode(() => loadOrCreateDeviceKey({ home, exec: okExec(), platform: 'linux' }), 'KEY_BAD', [file]);
      throwsCode(() => openOn(home), 'KEY_BAD', [file]);
      assert.ok(readFileSync(file).equals(planted), 'the key file is never replaced');
    });
  }

  test('two fresh homes give two different keys, each with at least 20 distinct byte values', () => {
    const a = loadOrCreateDeviceKey({ home: freshHome(), exec: okExec(), platform: 'linux' }).key;
    const b = loadOrCreateDeviceKey({ home: freshHome(), exec: okExec(), platform: 'linux' }).key;
    assert.ok(!a.equals(b));
    assert.ok(new Set(a).size >= 20, `key a has ${new Set(a).size} distinct bytes`);
    assert.ok(new Set(b).size >= 20, `key b has ${new Set(b).size} distinct bytes`);
  });
});
