// Ship the existing Rust with the CLI. An installed version (<home>/versions/<v>/) carries, beside bin/scarloop-sandbox,
// the code index addon and the logic addon in the same layout as the repo checkout, and the installed CLI finds and
// runs each of them with no SCARLOOP_* override. A release missing one is refused by name with the command that builds
// it; an installed engine that goes missing fails loudly (use, read-back, doctor).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkStage, finalizeInstall, nativeFiles, probeNatives, probeSandbox, readBack, sha256File, stageRelease,
} from '../src/release.mjs';
import { locateRunner } from '../src/sandbox.mjs';
import {
  NATIVE_MANIFEST, RUNNER_FILE, nativeMode, resolveNative, shippedFiles, verifyShipped, writeNativeManifest,
} from '../src/native.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const REPO = resolve(pkgRoot, '../..');
const CRATES = join(REPO, 'crates');
const RUNNER = process.env.SCARLOOP_SANDBOX_BIN || join(REPO, 'target', 'release', 'scarloop-sandbox');
const KEY = process.platform + '-' + process.arch;
const VERSION = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version;
const INDEX_NODE = `crates/scarloop-index/scarloop-index.${KEY}.node`;
const LOGIC_NODE = `crates/scarloop-logic/scarloop-logic.${KEY}.node`;
const BUILD_ALL = 'cargo build --release -p scarloop-sandbox; node crates/scarloop-index/build-addon.cjs; node crates/scarloop-logic/build-addon.cjs';

// A new temp folder, removed when the test ends.
function tmp(t, name = 'scarloop-ns-') {
  const dir = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SCRUB = ['NODE_PATH', 'SCARLOOP_INDEX_ADDON', 'SCARLOOP_LOGIC_ADDON', 'SCARLOOP_SANDBOX_BIN', 'SCARLOOP_NATIVE_INDEX', 'SCARLOOP_RELEASE_URL'];
function scrubbedEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of SCRUB) delete env[k];
  return { ...env, ...extra };
}

// Runs in a fresh process from a folder outside the repo: loads the installed runtime, indexes a one-file fixture
// and asks the logic engine one reachability question.
const SCRIPT = `
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = process.argv[1];
const rt = await import(pathToFileURL(dir + '/dist/runtime.mjs').href);
const fixture = mkdtempSync(join(tmpdir(), 'scarloop-ns-fx-'));
writeFileSync(join(fixture, 'a.ts'), 'export function shippedProbe() { return 1; }\\n');
let index;
try {
  const r = rt.loadCodeIndex().indexRepo(fixture);
  index = { ok: true, found: r.files.some((f) => f.symbols.some((s) => s.name === 'shippedProbe')) };
} catch (e) {
  index = { ok: false, code: e.code ?? null, message: String(e.message) };
}
const logic = await rt.answerLogic({ edges: [{ from: 'a', to: 'b', label: 'x' }], from: ['a'], goals: ['b'] }, {});
console.log(JSON.stringify({ index, logic }));
`;

function probeInstalled(t, versionDir) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT, versionDir], {
    cwd: tmp(t), env: scrubbedEnv(), encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
  return JSON.parse(lines[lines.length - 1]);
}

function stageGood(t) {
  let stage;
  assert.doesNotThrow(() => { stage = stageRelease({ root: pkgRoot, sandbox: RUNNER, crates: CRATES }); }, 'a release of this package with the built engines must stage and pass checkStage');
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  return stage;
}

function installGood(t) {
  const stage = stageGood(t);
  const prefix = join(tmp(t), 'home');
  mkdirSync(join(prefix, 'versions'), { recursive: true }); // as install-release.sh does before it hands over to finalize
  finalizeInstall({ prefix, stage, version: VERSION, sha256: 'a'.repeat(64), source: 'native-ship test' });
  return prefix;
}

function copyOf(t, stage) {
  const copy = join(tmp(t), 'stage');
  cpSync(stage, copy, { recursive: true, verbatimSymlinks: true });
  return copy;
}

test.before(() => {
  const missing = [RUNNER, join(CRATES, 'scarloop-index', `scarloop-index.${KEY}.node`), join(CRATES, 'scarloop-logic', `scarloop-logic.${KEY}.node`)]
    .filter((f) => !existsSync(f));
  if (missing.length) assert.fail(`missing ${missing.join(', ')}; build them first: ${BUILD_ALL}`);
});

test('NS-1: nativeFiles names the three shipped engines for this platform, and a staged release carries them byte for byte with the sandbox runner', (t) => {
  assert.deepEqual(nativeFiles(), ['crates/scarloop-index/index.cjs', INDEX_NODE, LOGIC_NODE]);
  const stage = stageGood(t);
  for (const f of nativeFiles()) {
    assert.equal(sha256File(join(stage, f)), sha256File(join(CRATES, f.slice('crates/'.length))), f);
  }
  assert.equal(sha256File(join(stage, 'bin', 'scarloop-sandbox')), sha256File(RUNNER));
});

test('NS-2: the packaged CLI, installed outside the repo with no SCARLOOP_* override, finds and runs each binary: the code index, the logic engine and the sandbox runner', (t) => {
  const prefix = installGood(t);
  assert.ok(!realpathSync(prefix).startsWith(realpathSync(REPO) + '/'), 'the install must live outside the repo');
  const p = probeInstalled(t, join(prefix, 'current'));
  assert.deepEqual(p.index, { ok: true, found: true });
  assert.equal(p.logic.status, 'answered');
  assert.equal(p.logic.engine, 'rust-datalog');
  assert.equal(p.logic.answers[0].holds, true);
  assert.equal(locateRunner({}, prefix), join(prefix, 'bin', 'scarloop-sandbox'));
  assert.ok(probeSandbox(join(prefix, 'bin', 'scarloop-sandbox')));
  assert.deepEqual(probeNatives(join(prefix, 'current')), []);
  assert.deepEqual(readBack({ prefix, version: VERSION }), []);
});

test('NS-3: a release without one of the engines is refused by name with the command that builds it', (t) => {
  // (a) a staged release with one engine file removed.
  const stage = stageGood(t);
  for (const f of nativeFiles()) {
    const copy = copyOf(t, stage);
    rmSync(join(copy, f));
    assert.throws(() => checkStage(copy, VERSION),
      (e) => e.code === 'BAD_RELEASE' && e.message.includes(f) && /build-addon\.cjs|release\.mjs --cargo/.test(e.message), f);
  }
  // (b) a crates folder that lacks the engines.
  const empty = tmp(t);
  assert.throws(() => stageRelease({ root: pkgRoot, sandbox: RUNNER, crates: empty }),
    (e) => e.code === 'BAD_RELEASE' && e.message.includes('node crates/scarloop-index/build-addon.cjs'));
  const indexOnly = tmp(t);
  mkdirSync(join(indexOnly, 'scarloop-index'));
  for (const name of ['index.cjs', `scarloop-index.${KEY}.node`]) cpSync(join(CRATES, 'scarloop-index', name), join(indexOnly, 'scarloop-index', name));
  assert.throws(() => stageRelease({ root: pkgRoot, sandbox: RUNNER, crates: indexOnly }),
    (e) => e.code === 'BAD_RELEASE' && e.message.includes('node crates/scarloop-logic/build-addon.cjs'));
});

test('NS-4: an engine file that is present but does not load is refused before anything is packed', (t) => {
  const stage = stageGood(t);
  const badIndex = copyOf(t, stage);
  writeFileSync(join(badIndex, INDEX_NODE), 'not a library\n');
  assert.throws(() => checkStage(badIndex, VERSION), (e) => e.code === 'BAD_RELEASE' && /code index addon/.test(e.message));
  const badLogic = copyOf(t, stage);
  writeFileSync(join(badLogic, LOGIC_NODE), 'not a library\n');
  assert.throws(() => checkStage(badLogic, VERSION), (e) => e.code === 'BAD_RELEASE' && /logic addon/.test(e.message));
  const badLoader = copyOf(t, stage);
  writeFileSync(join(badLoader, 'crates/scarloop-index/index.cjs'), 'module.exports = { load() { return {}; } };\n');
  assert.throws(() => checkStage(badLoader, VERSION), (e) => e.code === 'BAD_RELEASE' && /code index addon/.test(e.message));
});

test('NS-5: an installed engine that goes missing fails loudly at use, in the read-back and never as an empty answer', (t) => {
  const prefix = installGood(t);
  const v = join(prefix, 'versions', VERSION);
  rmSync(join(v, INDEX_NODE));
  const p = probeInstalled(t, join(prefix, 'current'));
  assert.equal(p.index.ok, false);
  assert.equal(p.index.code, 'SCARLOOP_INDEX_UNAVAILABLE');
  assert.match(p.index.message, /build-addon\.cjs/);
  assert.equal(p.logic.status, 'answered');
  rmSync(join(v, LOGIC_NODE));
  const p2 = probeInstalled(t, join(prefix, 'current'));
  assert.equal(p2.logic.status, 'unknown');
  assert.equal(p2.logic.reason, 'addon_not_found');
  assert.match(p2.logic.detail, /build-addon\.cjs/);
  const problems = readBack({ prefix, version: VERSION });
  assert.ok(problems.some((x) => /code index addon/.test(x)), JSON.stringify(problems));
  assert.ok(problems.some((x) => /logic addon/.test(x)), JSON.stringify(problems));
  assert.equal(probeNatives(join(prefix, 'current')).length, 2);
});

test('NS-6: scarloop doctor on the installed CLI says where each engine stands; information only, the exit code does not change', (t) => {
  const prefix = installGood(t);
  const run = (args) => spawnSync(process.execPath, [join(prefix, 'bin', 'scarloop'), ...args], {
    cwd: tmp(t), env: scrubbedEnv({ SCARLOOP_HOME: prefix }), encoding: 'utf8', timeout: 180_000,
  });
  const a = run(['doctor']);
  assert.match(a.stdout, /^code index addon: found/m, a.stdout + a.stderr);
  assert.match(a.stdout, /^logic addon: found/m, a.stdout + a.stderr);
  const v = join(prefix, 'versions', VERSION);
  rmSync(join(v, INDEX_NODE));
  rmSync(join(v, LOGIC_NODE));
  const b = run(['doctor']);
  assert.match(b.stdout, /^code index addon: not found: .*build-addon\.cjs/m, b.stdout + b.stderr);
  assert.match(b.stdout, /^logic addon: not found: .*build-addon\.cjs/m, b.stdout + b.stderr);
  assert.equal(b.status, a.status);
  assert.doesNotMatch(b.stderr, /addon/);
});

test('NS-7: the checkout installer installs the runner from the Cargo workspace target and the two engines, and the installed CLI finds them', (t) => {
  const dir = tmp(t);
  const r = spawnSync('bash', [join(pkgRoot, 'scripts', 'install.sh'), '--prefix', join(dir, 'p'), '--bin-dir', join(dir, 'b')], {
    encoding: 'utf8', env: scrubbedEnv(), timeout: 300_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /no sandbox runner build found/);
  const built = join(REPO, 'target', 'release', 'scarloop-sandbox');
  assert.ok(existsSync(built), 'cargo build --release -p scarloop-sandbox first');
  assert.ok(existsSync(join(dir, 'p', 'bin', 'scarloop-sandbox')), 'the installer did not install the sandbox runner: ' + r.stderr);
  assert.equal(sha256File(join(dir, 'p', 'bin', 'scarloop-sandbox')), sha256File(built));
  assert.doesNotMatch(r.stderr, /build-addon\.cjs/);
  for (const f of nativeFiles()) assert.ok(existsSync(join(dir, 'p', 'versions', VERSION, f)), f);
  const p = probeInstalled(t, join(dir, 'p', 'current'));
  assert.deepEqual(p.index, { ok: true, found: true });
  assert.equal(p.logic.status, 'answered');
});

test("NS-8: the logic addon's build script looks for the library in the target folder Cargo reports (the workspace target), not the crate's own", () => {
  const { libPath } = createRequire(import.meta.url)(join(CRATES, 'scarloop-logic', 'build-addon.cjs'));
  const lib = { darwin: 'libscarloop_logic.dylib', linux: 'libscarloop_logic.so' }[process.platform];
  assert.equal(libPath(), join(REPO, 'target', 'release', lib));
});


// The good build of one shipped file, from the checkout.
function goodSource(rel) {
  return rel === RUNNER_FILE ? RUNNER : join(CRATES, rel.slice('crates/'.length));
}

// Puts a good copy of every shipped file at every outside location an old look-up could reach from an install.
function outsideCopies(prefix) {
  for (const rel of shippedFiles()) {
    const dests = [join(prefix, rel), join(dirname(prefix), rel)];
    if (rel === RUNNER_FILE) {
      dests.push(join(prefix, 'target', 'release', 'scarloop-sandbox'),
        join(prefix, 'crates', 'scarloop-sandbox', 'target', 'release', 'scarloop-sandbox'));
    }
    for (const dest of dests) {
      mkdirSync(dirname(dest), { recursive: true });
      rmSync(dest, { force: true }); // never write through a link into the version
      copyFileSync(goodSource(rel), dest);
      if (rel === RUNNER_FILE) chmodSync(dest, 0o755);
    }
  }
}

// locateRunner from the installed version's own sandbox.mjs, in a fresh process outside the repo.
function installedRunner(t, prefix, env = {}) {
  const r = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    'const { locateRunner } = await import(process.argv[1]); console.log(JSON.stringify(locateRunner(JSON.parse(process.argv[2]), process.argv[3])));',
    pathToFileURL(join(prefix, 'current', 'src', 'sandbox.mjs')).href, JSON.stringify(env), prefix,
  ], { cwd: tmp(t), env: scrubbedEnv(), encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
  return JSON.parse(lines[lines.length - 1]);
}

function doctorOut(t, prefix, extraEnv = {}) {
  const r = spawnSync(process.execPath, [join(prefix, 'bin', 'scarloop'), 'doctor'], {
    cwd: tmp(t), env: scrubbedEnv({ SCARLOOP_HOME: prefix, ...extraEnv }), encoding: 'utf8', timeout: 180_000,
  });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
}

// The five checks shared by NS-9 and NS-10: read-back, resolveNative, use, doctor (verifyShipped is checked by the caller).
function assertRefusedEverywhere(t, prefix, rel, whyPart) {
  const v = join(prefix, 'versions', VERSION);
  const back = readBack({ prefix, version: VERSION });
  assert.ok(back.some((p) => p.includes(rel)), rel + ': ' + JSON.stringify(back));
  const r = resolveNative(v, rel, {});
  assert.equal(r.ok, false, rel + ': ' + JSON.stringify(r));
  assert.equal(r.mode, 'installed', rel);
  assert.ok(r.why.includes('release.mjs --cargo'), rel + ': ' + r.why);
  if (whyPart) assert.ok(r.why.includes(whyPart), rel + ': ' + r.why);
  if (rel === RUNNER_FILE) {
    assert.equal(installedRunner(t, prefix), null, rel);
  } else {
    const p = probeInstalled(t, join(prefix, 'current'));
    if (rel.startsWith('crates/scarloop-index/')) {
      assert.equal(p.index.ok, false, rel + ': ' + JSON.stringify(p));
      assert.equal(p.index.code, 'SCARLOOP_INDEX_UNAVAILABLE', rel);
    } else {
      assert.equal(p.logic.status, 'unknown', rel + ': ' + JSON.stringify(p));
    }
  }
  const d = doctorOut(t, prefix);
  if (rel === RUNNER_FILE) assert.doesNotMatch(d.stdout + d.stderr, /sandbox runner: found/, rel);
  else if (rel.startsWith('crates/scarloop-index/')) assert.doesNotMatch(d.stdout, /^code index addon: found/m, rel + ': ' + d.stdout);
  else assert.doesNotMatch(d.stdout, /^logic addon: found/m, rel + ': ' + d.stdout);
}

test('NS-9: a shipped file missing from the installed version is refused by name even when a copy sits at every outside location an old look-up reached', (t) => {
  for (const rel of shippedFiles()) {
    const prefix = installGood(t);
    outsideCopies(prefix);
    const v = join(prefix, 'versions', VERSION);
    rmSync(join(v, rel));
    const problems = verifyShipped(v);
    assert.ok(problems.some((p) => p.includes(rel)), rel + ': ' + JSON.stringify(problems));
    assertRefusedEverywhere(t, prefix, rel);
  }
});

test('NS-10: a shipped file that does not match its release hash is refused at load, in the read-back and by the doctor', (t) => {
  for (const rel of shippedFiles()) {
    const prefix = installGood(t);
    const v = join(prefix, 'versions', VERSION);
    appendFileSync(join(v, rel), '\n');
    const problems = verifyShipped(v);
    assert.ok(problems.some((p) => p.includes(rel) && p.includes('release hash')), rel + ': ' + JSON.stringify(problems));
    assertRefusedEverywhere(t, prefix, rel, 'release hash');
  }
});

test('NS-11: in an installed version an override variable is refused by name, never used; in a checkout it is used and said', (t) => {
  const prefix = installGood(t);
  const v = join(prefix, 'versions', VERSION);
  for (const [rel, name] of [[RUNNER_FILE, 'SCARLOOP_SANDBOX_BIN'], [nativeFiles()[1], 'SCARLOOP_INDEX_ADDON'], [nativeFiles()[2], 'SCARLOOP_LOGIC_ADDON']]) {
    const r = resolveNative(v, rel, { [name]: goodSource(rel) });
    assert.equal(r.ok, false, rel + ': ' + JSON.stringify(r));
    assert.ok(r.why.includes(name), rel + ': ' + r.why);
  }
  assert.equal(installedRunner(t, prefix, { SCARLOOP_SANDBOX_BIN: RUNNER }), null);
  const d = doctorOut(t, prefix, { SCARLOOP_INDEX_ADDON: goodSource(nativeFiles()[1]) });
  assert.match(d.stdout, /^code index addon: not found: .*SCARLOOP_INDEX_ADDON/m, d.stdout + d.stderr);

  // In the checkout.
  assert.equal(nativeMode(pkgRoot), 'dev');
  const c = resolveNative(pkgRoot, nativeFiles()[1], { SCARLOOP_INDEX_ADDON: goodSource(nativeFiles()[1]) });
  assert.ok(c.ok, JSON.stringify(c));
  assert.equal(c.mode, 'override');
  const c2 = resolveNative(pkgRoot, nativeFiles()[2], {});
  assert.ok(c2.ok, JSON.stringify(c2));
  assert.equal(c2.mode, 'dev');
  assert.equal(c2.path, join(REPO, nativeFiles()[2]));
});

test('NS-12: the release check scrubs override variables from its probe, so a good parent-process override cannot hide a staged engine', (t) => {
  const stage = stageGood(t);
  const saved = { SCARLOOP_INDEX_ADDON: process.env.SCARLOOP_INDEX_ADDON, SCARLOOP_LOGIC_ADDON: process.env.SCARLOOP_LOGIC_ADDON };
  process.env.SCARLOOP_INDEX_ADDON = goodSource(nativeFiles()[1]);
  process.env.SCARLOOP_LOGIC_ADDON = goodSource(nativeFiles()[2]);
  try {
    assert.deepEqual(probeNatives(stage), []);
    const copy = copyOf(t, stage);
    writeFileSync(join(copy, INDEX_NODE), 'not a library\n');
    writeNativeManifest(copy); // the hash matches, so only the load can fail
    const problems = probeNatives(copy);
    assert.ok(problems.some((p) => /code index addon/.test(p)), JSON.stringify(problems));
  } finally {
    for (const [k, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  }
});

test('NS-13: the doctor says where each engine was found, inside the installed version', (t) => {
  const prefix = installGood(t);
  const d = doctorOut(t, prefix);
  const v = realpathSync(join(prefix, 'versions', VERSION));
  for (const label of ['sandbox runner', 'code index addon', 'logic addon']) {
    const m = d.stdout.match(new RegExp('^' + label + ': found \\(installed, ([^)]+)\\)', 'm'));
    assert.ok(m, label + ': ' + d.stdout + d.stderr);
    assert.ok(realpathSync(m[1]).startsWith(v + '/'), label + ' found outside the version: ' + m[1]);
  }
});

test('NS-14: a staged release carries native.json with the sha-256 of every shipped file, and a stage without it or with a wrong entry is refused by name', (t) => {
  const stage = stageGood(t);
  const man = JSON.parse(readFileSync(join(stage, NATIVE_MANIFEST), 'utf8'));
  assert.equal(man.schema, 'qvrone.native@1');
  assert.deepEqual(Object.keys(man.files).sort(), shippedFiles().slice().sort());
  for (const rel of shippedFiles()) assert.equal(man.files[rel], sha256File(join(stage, rel)), rel);

  const a = copyOf(t, stage);
  rmSync(join(a, NATIVE_MANIFEST));
  assert.throws(() => checkStage(a, VERSION), (e) => e.code === 'BAD_RELEASE' && e.message.includes(NATIVE_MANIFEST));

  const b = copyOf(t, stage);
  const m2 = JSON.parse(readFileSync(join(b, NATIVE_MANIFEST), 'utf8'));
  m2.files[nativeFiles()[2]] = '0'.repeat(64);
  writeFileSync(join(b, NATIVE_MANIFEST), JSON.stringify(m2));
  assert.throws(() => checkStage(b, VERSION),
    (e) => e.code === 'BAD_RELEASE' && e.message.includes(nativeFiles()[2]) && e.message.includes('release hash'));

  const c = copyOf(t, stage);
  const m3 = JSON.parse(readFileSync(join(c, NATIVE_MANIFEST), 'utf8'));
  m3.files[RUNNER_FILE] = '0'.repeat(64);
  writeFileSync(join(c, NATIVE_MANIFEST), JSON.stringify(m3));
  assert.throws(() => checkStage(c, VERSION),
    (e) => e.code === 'BAD_RELEASE' && e.message.includes(RUNNER_FILE) && e.message.includes('release hash'));
});

test('NS-15: the checkout installer puts the runner inside the version and writes native.json, so the installed CLI resolves everything inside it', (t) => {
  const dir = tmp(t);
  const install = () => spawnSync('bash', [join(pkgRoot, 'scripts', 'install.sh'), '--prefix', join(dir, 'p'), '--bin-dir', join(dir, 'b')], {
    encoding: 'utf8', env: scrubbedEnv(), timeout: 300_000,
  });
  const r = install();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const v = join(dir, 'p', 'versions', VERSION);
  assert.ok(existsSync(join(v, RUNNER_FILE)), 'the installer did not put the runner inside the version: ' + r.stderr);
  assert.ok(existsSync(join(v, NATIVE_MANIFEST)), 'the installer did not write native.json: ' + r.stderr);
  assert.deepEqual(verifyShipped(v), []);
  const found = installedRunner(t, join(dir, 'p'));
  assert.ok(found, 'the installed CLI did not find its runner');
  assert.equal(realpathSync(found), realpathSync(join(v, RUNNER_FILE)));
  const again = install();
  assert.equal(again.status, 0, 'a second install must succeed: ' + again.stdout + again.stderr);
});

test('NS-16: every cargo build a release runs is --locked', () => {
  for (const file of [join(pkgRoot, 'scripts', 'release.mjs'), join(CRATES, 'scarloop-index', 'build-addon.cjs'), join(CRATES, 'scarloop-logic', 'build-addon.cjs')]) {
    const text = readFileSync(file, 'utf8');
    const builds = text.match(/\['build',[^\]]*\]/g) ?? [];
    assert.ok(builds.length > 0, file);
    for (const b of builds) assert.ok(b.includes("'--locked'"), file + ': ' + b);
  }
});

test('NS-17: an override that names the version\'s own runner (the Homebrew formula sets SCARLOOP_SANDBOX_BIN so) is the same file and is used; any other path is refused', (t) => {
  const prefix = installGood(t);
  const v = join(prefix, 'versions', VERSION);
  const r = resolveNative(v, RUNNER_FILE, { SCARLOOP_SANDBOX_BIN: join(v, RUNNER_FILE) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.path, join(v, RUNNER_FILE));
  assert.equal(installedRunner(t, prefix, { SCARLOOP_SANDBOX_BIN: join(v, RUNNER_FILE) }) !== null, true);
  const r2 = resolveNative(v, RUNNER_FILE, { SCARLOOP_SANDBOX_BIN: RUNNER });
  assert.equal(r2.ok, false, JSON.stringify(r2));
  assert.ok(r2.why.includes('SCARLOOP_SANDBOX_BIN'), r2.why);
});

test('NS-18: a shipped file replaced by a symlink (even to a good build with the right bytes) is refused: an installed version uses only its own regular files', (t) => {
  for (const rel of [RUNNER_FILE, nativeFiles()[1], nativeFiles()[2]]) {
    const prefix = installGood(t);
    const v = join(prefix, 'versions', VERSION);
    const outside = join(tmp(t), 'copy');
    copyFileSync(join(v, rel), outside); // the version's own bytes, so the hash would match
    rmSync(join(v, rel));
    symlinkSync(outside, join(v, rel));
    const r = resolveNative(v, rel, {});
    assert.equal(r.ok, false, rel);
    assert.match(r.why, /not a regular file/, rel);
  }
});

test('NS-19: a version folder with no native.json is a broken install and never looks outside for the runner', (t) => {
  const prefix = installGood(t);
  const v = join(prefix, 'versions', VERSION);
  rmSync(join(v, NATIVE_MANIFEST));
  for (const p of [join(prefix, 'target', 'release', 'scarloop-sandbox'), join(prefix, 'crates', 'scarloop-sandbox', 'target', 'release', 'scarloop-sandbox')]) {
    mkdirSync(dirname(p), { recursive: true });
    copyFileSync(RUNNER, p);
    chmodSync(p, 0o755);
  }
  rmSync(join(prefix, 'bin', 'scarloop-sandbox'), { force: true });
  assert.equal(installedRunner(t, prefix), null);
  const r = resolveNative(v, nativeFiles()[2], {});
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.mode, 'installed');
  assert.match(r.why, /cannot be read/);
});


// A fake repo checkout at top: Cargo.toml, .git, the engines under crates/ and a built runner under target/release.
function fakeCheckoutAt(top) {
  mkdirSync(top, { recursive: true });
  writeFileSync(join(top, 'Cargo.toml'), '[workspace]\n');
  mkdirSync(join(top, '.git'), { recursive: true });
  for (const rel of nativeFiles()) {
    const dest = join(top, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(CRATES, rel.slice('crates/'.length)), dest);
  }
  const runner = join(top, 'target', 'release', 'scarloop-sandbox');
  mkdirSync(dirname(runner), { recursive: true });
  copyFileSync(RUNNER, runner);
  chmodSync(runner, 0o755);
  return top;
}

test('NS-20: native.json wins over a checkout-shaped location: a version placed at <fake checkout>/packages/scarloop-cli, its own files gone and every override naming an outside copy, refuses all three', (t) => {
  const stage = stageGood(t);
  const top = fakeCheckoutAt(join(tmp(t), 'fake'));
  const root = join(top, 'packages', 'scarloop-cli');
  mkdirSync(join(top, 'packages'), { recursive: true });
  cpSync(stage, root, { recursive: true, verbatimSymlinks: true });
  for (const rel of shippedFiles()) rmSync(join(root, rel));
  const env = {
    SCARLOOP_SANDBOX_BIN: join(top, 'target', 'release', 'scarloop-sandbox'),
    SCARLOOP_INDEX_ADDON: join(top, nativeFiles()[1]),
    SCARLOOP_LOGIC_ADDON: join(top, nativeFiles()[2]),
  };
  assert.equal(nativeMode(root), 'installed');
  const problems = verifyShipped(root);
  for (const rel of shippedFiles()) {
    const r = resolveNative(root, rel, env);
    assert.equal(r.ok, false, rel + ': ' + JSON.stringify(r));
    const r0 = resolveNative(root, rel, {});
    assert.equal(r0.ok, false, rel + ': ' + JSON.stringify(r0));
    assert.ok(problems.some((p) => p.includes(rel)), rel + ': ' + JSON.stringify(problems));
  }

  // The normal install case: a fake checkout at <home>, which is root/../.. of versions/<v>.
  const prefix = installGood(t);
  fakeCheckoutAt(prefix);
  const v = join(prefix, 'versions', VERSION);
  for (const rel of shippedFiles()) rmSync(join(v, rel));
  assert.equal(nativeMode(v), 'installed');
  assert.equal(installedRunner(t, prefix), null);
  assert.equal(installedRunner(t, prefix, { SCARLOOP_SANDBOX_BIN: join(prefix, 'target', 'release', 'scarloop-sandbox') }), null);
  const p = probeInstalled(t, join(prefix, 'current'));
  assert.equal(p.index.ok, false, JSON.stringify(p));
  assert.equal(p.logic.status, 'unknown', JSON.stringify(p));
  const back = readBack({ prefix, version: VERSION });
  for (const rel of shippedFiles()) assert.ok(back.some((x) => x.includes(rel)), rel + ': ' + JSON.stringify(back));
});

test('NS-21: an installed version whose native.json is gone is a broken install: everything refused, never a checkout and never an unchecked runner', (t) => {
  const prefix = installGood(t);
  const v = join(prefix, 'versions', VERSION);
  rmSync(join(v, NATIVE_MANIFEST));
  fakeCheckoutAt(prefix);
  for (const rel of nativeFiles()) rmSync(join(v, rel));
  assert.equal(nativeMode(v), 'installed');
  for (const rel of shippedFiles()) {
    const r = resolveNative(v, rel, {});
    assert.equal(r.ok, false, rel + ': ' + JSON.stringify(r));
    assert.match(r.why, /cannot be read/, rel);
  }
  // The runner file is still in the version and <home>/bin links to it, but nothing is checked without native.json.
  assert.equal(installedRunner(t, prefix), null);
  assert.equal(installedRunner(t, prefix, { SCARLOOP_SANDBOX_BIN: RUNNER }), null);
  const p = probeInstalled(t, join(prefix, 'current'));
  assert.equal(p.index.ok, false, JSON.stringify(p));
  assert.equal(p.logic.status, 'unknown', JSON.stringify(p));
  const d = doctorOut(t, prefix);
  assert.doesNotMatch(d.stdout, /^(code index addon|logic addon|sandbox runner): found/m, d.stdout + d.stderr);
});

test('NS-22: a folder outside versions/ with no native.json is a checkout only at packages/scarloop-cli; a checkout-shaped parent elsewhere does not make it one', (t) => {
  const stage = stageGood(t);
  const top = fakeCheckoutAt(join(tmp(t), 'fake'));
  // root/../.. is top, which has .git, Cargo.toml and crates/ with a good logic addon: only the
  // packages/scarloop-cli rule keeps it from being taken as a checkout.
  const root = join(top, 'tools', 'app');
  mkdirSync(join(top, 'tools'), { recursive: true });
  cpSync(stage, root, { recursive: true, verbatimSymlinks: true });
  rmSync(join(root, NATIVE_MANIFEST));
  rmSync(join(root, nativeFiles()[2]));
  assert.equal(nativeMode(root), 'none');
  const r = resolveNative(root, nativeFiles()[2], {});
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.mode, 'none');
});
