// The desktop files and the binary checks. Pure module tests: no harness, no model, no bundle. The signed digest map
// is a plain Map standing in for the one the harness rebuilds from the audit chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_DESKTOP_PATHS, CONFIG_KEY, appFileId, appKey, checkBinary, desktopStore, findBinary,
} from '../src/desktop-store.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const sha = (b) => createHash('sha256').update(b).digest('hex');

function setup(extra = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-desk-')));
  const signed = new Map();
  const store = desktopStore({ home, signedDigest: (k) => signed.get(k), now: () => 1_700_000_000_000, ...extra });
  return { home, signed, store };
}

/** Write through the store and record the signed digest, as the harness's recordRuleChange does. */
function allow(ctx, app, names, ws = WS) {
  const r = ctx.store.writeRules({ app, workspaceId: ws, allowedElementNames: names });
  ctx.signed.set(r.key, r.digest);
  return r;
}
const enabledConfig = (over = {}) => ({ v: 1, enabled: true, workspaceId: WS, binPath: '/opt/homebrew/Cellar/agent-desktop/1.2.0/bin/agent-desktop', binSha256: 'a'.repeat(64), hostApp: 'Terminal', ...over });
function enable(ctx, cfg = enabledConfig()) {
  const r = ctx.store.writeConfig(cfg);
  ctx.signed.set(CONFIG_KEY, r.digest);
  return r;
}
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'NO_THROW'; };
const modeOf = (p) => statSync(p).mode & 0o777;
const tmpLeft = (dir) => readdirSync(dir).filter((n) => n.endsWith('.tmp'));

function withUmask(mask, fn) {
  const old = process.umask(mask);
  try { return fn(); } finally { process.umask(old); }
}

test('paths: rules file is sha256(app)[:32], signed key is sha256(app)[:12]', () => {
  const { home, store } = setup();
  assert.equal(store.dir, join(home, 'desktop'));
  assert.equal(store.configFile, join(home, 'desktop', 'config.json'));
  assert.equal(store.rulesFile('Calculator'), join(home, 'desktop', 'rules', sha('Calculator').slice(0, 32) + '.json'));
  assert.equal(appFileId('Calculator'), sha('Calculator').slice(0, 32));
  assert.equal(appKey('Calculator'), sha('Calculator').slice(0, 12));
});

test('read-back: rules written then read through the same source equal what was written', () => {
  const ctx = setup();
  const r = allow(ctx, 'Calculator', ['1', '+', 'Save: draft']);
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(r.digest, sha(readFileSync(r.file)));
  assert.deepEqual(ctx.store.readRules({ app: 'Calculator', workspaceId: WS }), { actionClasses: [], allowedElementNames: ['1', '+', 'Save: draft'] });
  const v = JSON.parse(readFileSync(r.file, 'utf8'));
  assert.deepEqual(Object.keys(v).sort(), ['app', 'at', 'rules', 'v', 'workspaceId']);
  assert.equal(v.at, new Date(1_700_000_000_000).toISOString());
});

test('I1: no rules file is POLICY_UNREADABLE', () => {
  const ctx = setup();
  assert.equal(codeOf(() => ctx.store.readRules({ app: 'Calculator', workspaceId: WS })), 'POLICY_UNREADABLE');
});

test('I7: a rules file for another app is unreadable (identity), even when its bytes are signed for the asked app', () => {
  const ctx = setup();
  const r = allow(ctx, 'Notes', ['Save']);
  // Plant Notes' signed file under Calculator's name and sign it there too: only the identity check can refuse it.
  const target = ctx.store.rulesFile('Calculator');
  writeFileSync(target, readFileSync(r.file));
  ctx.signed.set(appKey('Calculator'), r.digest);
  assert.equal(codeOf(() => ctx.store.readRules({ app: 'Calculator', workspaceId: WS })), 'POLICY_UNREADABLE');
});

test('I7: a rules file for another workspace is unreadable (identity)', () => {
  const ctx = setup();
  allow(ctx, 'Calculator', ['1'], OTHER_WS);
  assert.equal(codeOf(() => ctx.store.readRules({ app: 'Calculator', workspaceId: WS })), 'POLICY_UNREADABLE');
  assert.deepEqual(ctx.store.readRules({ app: 'Calculator', workspaceId: OTHER_WS }).allowedElementNames, ['1']);
});

/** Plant bytes as the file and sign them, so only the shape check can refuse. */
function plantSigned(ctx, app, bytes) {
  realFs.mkdirSync(ctx.store.rulesDir, { recursive: true });
  writeFileSync(ctx.store.rulesFile(app), bytes);
  ctx.signed.set(appKey(app), sha(bytes));
}
const body = (over = {}, rules = {}) => JSON.stringify({ v: 1, workspaceId: WS, app: 'Calculator', at: '2026-11-23T00:00:00.000Z', rules: { actionClasses: [], allowedElementNames: ['1'], ...rules }, ...over });

test('I7: a corrupt, wrongly shaped, class-carrying or empty-list file is unreadable (one case each)', () => {
  const cases = {
    corrupt: '{"v":1, not json',
    empty_list: body({}, { allowedElementNames: [] }),
    missing_list: JSON.stringify({ v: 1, workspaceId: WS, app: 'Calculator', at: 'x', rules: { actionClasses: [] } }),
    action_class: body({}, { actionClasses: [{ verb: 'click', role: 'button', name: '1', reversibility: 'reversible' }] }),
    extra_key: body({ bin: '/tmp/x' }),
    wrong_version: body({ v: 2 }),
    name_too_long: body({}, { allowedElementNames: ['x'.repeat(257)] }),
    name_empty: body({}, { allowedElementNames: [''] }),
  };
  for (const [label, bytes] of Object.entries(cases)) {
    const ctx = setup();
    plantSigned(ctx, 'Calculator', Buffer.from(bytes));
    assert.equal(codeOf(() => ctx.store.readRules({ app: 'Calculator', workspaceId: WS })), 'POLICY_UNREADABLE', label);
  }
  // The positive twin: the same planting with a good body is readable, so the cases above fail on their shape.
  const ok = setup();
  plantSigned(ok, 'Calculator', Buffer.from(body()));
  assert.deepEqual(ok.store.readRules({ app: 'Calculator', workspaceId: WS }).allowedElementNames, ['1']);
});

test('I7: an empty list is refused at write time too, and nothing is written', () => {
  const ctx = setup();
  assert.equal(codeOf(() => ctx.store.writeRules({ app: 'Calculator', workspaceId: WS, allowedElementNames: [] })), 'POLICY_UNREADABLE');
  assert.equal(realFs.existsSync(ctx.store.rulesFile('Calculator')), false);
  assert.equal(codeOf(() => ctx.store.writeRules({ app: ' Calculator', workspaceId: WS, allowedElementNames: ['1'] })), 'POLICY_UNREADABLE', 'untrimmed app');
});

test('a deny-listed app is refused at write time, nothing written', () => {
  const ctx = setup();
  for (const app of ['Terminal', 'terminal.app', '1Password']) {
    assert.equal(codeOf(() => ctx.store.writeRules({ app, workspaceId: WS, allowedElementNames: ['x'] })), 'DESKTOP_APP_DENIED', app);
    assert.equal(realFs.existsSync(ctx.store.rulesFile(app)), false, app);
  }
});

test('the library schema, when passed, runs in addition to the local check', () => {
  let calls = 0;
  const refuseAll = { safeParse: () => { calls += 1; return { success: false }; } };
  const ctx = setup({ rulesSchema: refuseAll });
  assert.equal(codeOf(() => ctx.store.writeRules({ app: 'Calculator', workspaceId: WS, allowedElementNames: ['1'] })), 'POLICY_UNREADABLE');
  assert.equal(calls, 1);
});

test('RULES_NOT_SIGNED: a hand-edited file, a file with no signed line, and an absent digest are refused', () => {
  const ctx = setup();
  const r = allow(ctx, 'Calculator', ['1']);
  // Hand edit: still a perfectly good shape, one more name.
  const edited = readFileSync(r.file, 'utf8').replace('"1"', '"1", "Delete"');
  writeFileSync(r.file, edited);
  assert.equal(codeOf(() => ctx.store.readRules({ app: 'Calculator', workspaceId: WS })), 'RULES_NOT_SIGNED');
  // One byte changed (a trailing space).
  const ctx2 = setup();
  const r2 = allow(ctx2, 'Calculator', ['1']);
  writeFileSync(r2.file, readFileSync(r2.file, 'utf8') + ' ');
  assert.equal(codeOf(() => ctx2.store.readRules({ app: 'Calculator', workspaceId: WS })), 'RULES_NOT_SIGNED');
  // Written, never signed.
  const ctx3 = setup();
  ctx3.store.writeRules({ app: 'Calculator', workspaceId: WS, allowedElementNames: ['1'] });
  assert.equal(codeOf(() => ctx3.store.readRules({ app: 'Calculator', workspaceId: WS })), 'RULES_NOT_SIGNED');
  // The latest signed digest wins: an older signed version is no longer accepted.
  const ctx4 = setup();
  const old = allow(ctx4, 'Calculator', ['1']);
  const oldBytes = readFileSync(old.file);
  allow(ctx4, 'Calculator', ['1', '2']);
  writeFileSync(old.file, oldBytes);
  assert.equal(codeOf(() => ctx4.store.readRules({ app: 'Calculator', workspaceId: WS })), 'RULES_NOT_SIGNED');
});

test('forget removes the file; reading it after is POLICY_UNREADABLE; digest is sha256 of the empty string', () => {
  const ctx = setup();
  allow(ctx, 'Calculator', ['1']);
  const f = ctx.store.forget('Calculator');
  assert.equal(f.digest, sha(''));
  assert.equal(f.key, appKey('Calculator'));
  assert.equal(f.existed, true);
  assert.equal(realFs.existsSync(ctx.store.rulesFile('Calculator')), false);
  ctx.signed.set(f.key, f.digest);
  assert.equal(codeOf(() => ctx.store.readRules({ app: 'Calculator', workspaceId: WS })), 'POLICY_UNREADABLE');
});

test('list shows each rules file with whether its bytes are signed', () => {
  const ctx = setup();
  allow(ctx, 'Calculator', ['1']);
  ctx.store.writeRules({ app: 'Notes', workspaceId: WS, allowedElementNames: ['Save'] });
  const listed = Object.fromEntries(ctx.store.list().map((e) => [e.app, e.signed]));
  assert.deepEqual(listed, { Calculator: true, Notes: false });
});

// ---- config.json -------------------------------------------------------------------------------------------------

test('config: written and read back; read on every call (no cache)', () => {
  const ctx = setup();
  enable(ctx);
  assert.deepEqual(ctx.store.readConfig({ workspaceId: WS }), enabledConfig());
  // Disabled through a signed change between two calls: the next read sees it.
  enable(ctx, enabledConfig({ enabled: false }));
  assert.equal(codeOf(() => ctx.store.readConfig({ workspaceId: WS })), 'DESKTOP_DISABLED');
});

test('config: absent is DESKTOP_DISABLED', () => {
  const ctx = setup();
  assert.equal(codeOf(() => ctx.store.readConfig({ workspaceId: WS })), 'DESKTOP_DISABLED');
});

test('I7b: another workspace, and a workspace that changes between two calls', () => {
  const ctx = setup();
  enable(ctx);
  assert.equal(ctx.store.readConfig({ workspaceId: WS }).workspaceId, WS);
  assert.equal(codeOf(() => ctx.store.readConfig({ workspaceId: OTHER_WS })), 'DESKTOP_WORKSPACE_MISMATCH');
  assert.equal(codeOf(() => ctx.store.readConfig({})), 'DESKTOP_WORKSPACE_MISMATCH');
});

test('I7c: a hand-edited config.json (hostApp null, enabled flipped, workspaceId changed) is CONFIG_NOT_SIGNED', () => {
  for (const edit of [{ hostApp: null }, { enabled: false }, { workspaceId: OTHER_WS }]) {
    const ctx = setup();
    enable(ctx);
    writeFileSync(ctx.store.configFile, JSON.stringify(enabledConfig(edit), null, 2) + '\n');
    assert.equal(codeOf(() => ctx.store.readConfig({ workspaceId: edit.workspaceId ?? WS })), 'CONFIG_NOT_SIGNED', JSON.stringify(edit));
  }
  const ctx = setup();
  ctx.store.writeConfig(enabledConfig());
  assert.equal(codeOf(() => ctx.store.readConfig({ workspaceId: WS })), 'CONFIG_NOT_SIGNED', 'written, never signed');
});

test('I7c: a config carrying `bin`, or missing a field, is refused by its shape (write and read)', () => {
  const ctx = setup();
  assert.equal(codeOf(() => ctx.store.writeConfig({ ...enabledConfig(), bin: '/tmp/agent-desktop' })), 'CONFIG_UNREADABLE');
  assert.equal(realFs.existsSync(ctx.store.configFile), false);
  const { hostApp, ...noHost } = enabledConfig();
  void hostApp;
  assert.equal(codeOf(() => ctx.store.writeConfig(noHost)), 'CONFIG_UNREADABLE');
  assert.equal(codeOf(() => ctx.store.writeConfig(enabledConfig({ binSha256: 'nothex' }))), 'CONFIG_UNREADABLE');
  // Planted and signed: still refused by its shape on read.
  realFs.mkdirSync(ctx.store.dir, { recursive: true });
  const bytes = Buffer.from(JSON.stringify({ ...enabledConfig(), bin: '/tmp/agent-desktop' }));
  writeFileSync(ctx.store.configFile, bytes);
  ctx.signed.set(CONFIG_KEY, sha(bytes));
  assert.equal(codeOf(() => ctx.store.readConfig({ workspaceId: WS })), 'CONFIG_UNREADABLE');
});

// ---- I34: modes and atomic writes ---------------------------------------------------------------------------------

for (const mask of [0o000, 0o022, 0o277]) {
  test(`I34: directory 0700 and every file 0600 with umask ${mask.toString(8).padStart(3, '0')}`, () => {
    const ctx = setup();
    withUmask(mask, () => {
      enable(ctx);
      allow(ctx, 'Calculator', ['1']);
      allow(ctx, 'Calculator', ['1', '2']);
    });
    assert.equal(modeOf(ctx.store.dir), 0o700);
    assert.equal(modeOf(ctx.store.rulesDir), 0o700);
    assert.equal(modeOf(ctx.store.configFile), 0o600);
    assert.equal(modeOf(ctx.store.rulesFile('Calculator')), 0o600);
    assert.deepEqual(tmpLeft(ctx.store.dir), []);
    assert.deepEqual(tmpLeft(ctx.store.rulesDir), []);
  });
}

test('I34: a directory that was made too open is put back to 0700 on the next write', () => {
  const ctx = setup();
  allow(ctx, 'Calculator', ['1']);
  realFs.chmodSync(ctx.store.dir, 0o755);
  realFs.chmodSync(ctx.store.rulesDir, 0o777);
  allow(ctx, 'Calculator', ['2']);
  assert.equal(modeOf(ctx.store.dir), 0o700);
  assert.equal(modeOf(ctx.store.rulesDir), 0o700);
});

for (const step of ['writeSync', 'fsyncSync', 'renameSync']) {
  test(`I34: a crash at ${step} leaves the old file byte-identical and no temp file behind`, () => {
    let armed = false;
    const hooks = {
      [step]: (...a) => { if (armed) { armed = false; throw new Error(`crash at ${step}`); } return realFs[step](...a); },
    };
    const ctx = setup({ fs: hooks });
    const first = allow(ctx, 'Calculator', ['1']);
    const before = readFileSync(first.file);
    enable(ctx);
    const cfgBefore = readFileSync(ctx.store.configFile);
    armed = true;
    assert.throws(() => ctx.store.writeRules({ app: 'Calculator', workspaceId: WS, allowedElementNames: ['1', '2'] }), new RegExp(`crash at ${step}`));
    assert.ok(readFileSync(first.file).equals(before), 'old rules file whole');
    assert.deepEqual(tmpLeft(ctx.store.rulesDir), []);
    assert.deepEqual(ctx.store.readRules({ app: 'Calculator', workspaceId: WS }).allowedElementNames, ['1'], 'still the signed old file');
    armed = true;
    assert.throws(() => ctx.store.writeConfig(enabledConfig({ enabled: false })), new RegExp(`crash at ${step}`));
    assert.ok(readFileSync(ctx.store.configFile).equals(cfgBefore), 'old config whole');
    assert.deepEqual(tmpLeft(ctx.store.dir), []);
  });
}

// ---- the binary ---------------------------------------------------------------------------------------------------

const ME = 501;
/** A fake filesystem for the binary checks: path -> { mode, uid, dir?, link?, bytes? }. */
function fakeBin(entries, uid = ME) {
  const get = (p) => { const e = entries[p]; if (!e) { const err = new Error('ENOENT ' + p); err.code = 'ENOENT'; throw err; } return e; };
  return {
    uid,
    exists: (p) => Object.hasOwn(entries, p),
    realpath: (p) => { let cur = p; for (let i = 0; i < 8; i += 1) { const e = get(cur); if (!e.link) return cur; cur = e.link; } throw new Error('ELOOP'); },
    stat: (p) => { const e = get(p); return { mode: e.mode, uid: e.uid, isFile: () => !e.dir, isDirectory: () => Boolean(e.dir) }; },
    readFile: (p) => Buffer.from(get(p).bytes ?? ''),
  };
}
const REAL = '/opt/homebrew/Cellar/agent-desktop/1.2.0/bin/agent-desktop';
function homebrewTree(over = {}) {
  return {
    '/': { dir: true, mode: 0o755, uid: 0 },
    '/opt': { dir: true, mode: 0o755, uid: 0 },
    '/opt/homebrew': { dir: true, mode: 0o755, uid: ME },
    '/opt/homebrew/bin': { dir: true, mode: 0o755, uid: ME },
    '/opt/homebrew/Cellar': { dir: true, mode: 0o775, uid: ME }, // group-writable, as measured: allowed
    '/opt/homebrew/Cellar/agent-desktop': { dir: true, mode: 0o755, uid: ME },
    '/opt/homebrew/Cellar/agent-desktop/1.2.0': { dir: true, mode: 0o755, uid: ME },
    '/opt/homebrew/Cellar/agent-desktop/1.2.0/bin': { dir: true, mode: 0o755, uid: ME },
    [REAL]: { mode: 0o755, uid: ME, bytes: 'the real binary' },
    '/opt/homebrew/bin/agent-desktop': { link: REAL, mode: 0o755, uid: ME },
    ...over,
  };
}

test('findBinary: the fixed list only; realpath taken; group-writable Cellar allowed; sha256 of the file', () => {
  assert.deepEqual([...AGENT_DESKTOP_PATHS], ['/opt/homebrew/bin/agent-desktop', '/usr/local/bin/agent-desktop']);
  const found = findBinary(fakeBin(homebrewTree()));
  assert.deepEqual(found, { binPath: REAL, binSha256: sha('the real binary') });
  // Root-owned install under /usr/local is fine too.
  const usr = {
    '/': { dir: true, mode: 0o755, uid: 0 }, '/usr': { dir: true, mode: 0o755, uid: 0 },
    '/usr/local': { dir: true, mode: 0o755, uid: 0 }, '/usr/local/bin': { dir: true, mode: 0o755, uid: 0 },
    '/usr/local/bin/agent-desktop': { mode: 0o755, uid: 0, bytes: 'root copy' },
  };
  assert.equal(findBinary(fakeBin(usr)).binPath, '/usr/local/bin/agent-desktop');
});

test('I7c: findBinary refuses a missing binary, a group/world-writable file, another owner, a world-writable directory', () => {
  assert.equal(codeOf(() => findBinary(fakeBin({ '/': { dir: true, mode: 0o755, uid: 0 } }))), 'DESKTOP_BINARY_MISSING');
  const cases = {
    group_writable_file: { [REAL]: { mode: 0o775, uid: ME, bytes: 'x' } },
    world_writable_file: { [REAL]: { mode: 0o757, uid: ME, bytes: 'x' } },
    other_owner_file: { [REAL]: { mode: 0o755, uid: 777, bytes: 'x' } },
    world_writable_dir: { '/opt/homebrew/Cellar/agent-desktop/1.2.0/bin': { dir: true, mode: 0o777, uid: ME } },
    other_owner_dir: { '/opt/homebrew/Cellar/agent-desktop': { dir: true, mode: 0o755, uid: 777 } },
    // A program named agent-desktop in a writable directory (it may print agent-desktop 1.2.0; the version is not trusted).
    planted_in_tmp: { '/opt/homebrew/bin/agent-desktop': { link: '/tmp/agent-desktop', mode: 0o755, uid: ME }, '/tmp': { dir: true, mode: 0o1777, uid: 0 }, '/tmp/agent-desktop': { mode: 0o755, uid: ME, bytes: 'echo agent-desktop 1.2.0' } },
  };
  for (const [label, over] of Object.entries(cases)) {
    assert.equal(codeOf(() => findBinary(fakeBin(homebrewTree(over)))), 'DESKTOP_BINARY_UNSAFE', label);
  }
});

test('I7c: checkBinary passes the enabled binary and names every change DESKTOP_BINARY_CHANGED', () => {
  const tree = homebrewTree();
  const cfg = { ...findBinary(fakeBin(tree)) };
  assert.deepEqual(checkBinary(cfg, fakeBin(tree)), cfg);
  const changed = {
    sha256: homebrewTree({ [REAL]: { mode: 0o755, uid: ME, bytes: 'swapped' } }),
    mode: homebrewTree({ [REAL]: { mode: 0o777, uid: ME, bytes: 'the real binary' } }),
    owner: homebrewTree({ [REAL]: { mode: 0o755, uid: 777, bytes: 'the real binary' } }),
    realpath: homebrewTree({ [REAL]: { link: '/opt/homebrew/Cellar/agent-desktop/1.3.1/bin/agent-desktop', mode: 0o755, uid: ME },
      '/opt/homebrew/Cellar/agent-desktop/1.3.1': { dir: true, mode: 0o755, uid: ME },
      '/opt/homebrew/Cellar/agent-desktop/1.3.1/bin': { dir: true, mode: 0o755, uid: ME },
      '/opt/homebrew/Cellar/agent-desktop/1.3.1/bin/agent-desktop': { mode: 0o755, uid: ME, bytes: 'the real binary' } }),
    dir_opened: homebrewTree({ '/opt/homebrew/Cellar/agent-desktop/1.2.0': { dir: true, mode: 0o777, uid: ME } }),
  };
  for (const [label, t] of Object.entries(changed)) {
    assert.equal(codeOf(() => checkBinary(cfg, fakeBin(t))), 'DESKTOP_BINARY_CHANGED', label);
  }
  const gone = homebrewTree();
  delete gone[REAL];
  assert.equal(codeOf(() => checkBinary(cfg, fakeBin(gone))), 'DESKTOP_BINARY_MISSING');
  assert.equal(codeOf(() => checkBinary({ binPath: null, binSha256: null }, fakeBin(tree))), 'DESKTOP_BINARY_MISSING');
});
