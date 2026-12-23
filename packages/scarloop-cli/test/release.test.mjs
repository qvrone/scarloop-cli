// distribution. A release built here (scripts/release.mjs), the one-command installer (install.sh beside it) on a
// clean SCARLOOP_HOME, `scarloop update [--force]`, the read-back that undoes a bad install, and the Homebrew formula.
// Nothing is uploaded: every release lives in a temp folder and is installed from there.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReleaseError, compareVersions, parseManifest, platformKey, probeSandbox, renderFormula, sourceKind,
} from '../src/release.mjs';
import { locateRunner } from '../src/sandbox.mjs';
import { main } from '../src/cli.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const CRATES = fileURLToPath(new URL('../../../crates', import.meta.url));
const VERSION = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version;
const NEXT = VERSION.replace(/(\d+)$/, (n) => String(Number(n) + 1));
const AFTER = VERSION.replace(/(\d+)$/, (n) => String(Number(n) + 2));
const KEY = platformKey();
const bootFixture = join(pkgRoot, 'test', 'fixtures', 'boot-installed.mjs');

// Flips the last byte: same size, different content, so only the checksum can catch it.
function flipLastByte(file) {
  const b = readFileSync(file);
  b[b.length - 1] ^= 0xff;
  writeFileSync(file, b);
}
const tmp = (name) => mkdtempSync(join(tmpdir(), name));
const cleanEnv = (extra) => { const env = { ...process.env, ...extra }; delete env.SCARLOOP_RELEASE_URL; delete env.NODE_PATH; return { ...env, ...extra }; };

// A copy of the package at another version (no monorepo esbuild there, so --skip-build with the dist copied).
function packageAt(version, edit = null) {
  const copy = join(tmp('scarloop-pkg-'), 'pkg');
  mkdirSync(copy);
  for (const part of ['bin', 'src', 'dist', 'knowledge', 'scripts', 'packaging', 'package.json', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']) cpSync(join(pkgRoot, part), join(copy, part), { recursive: true });
  symlinkSync(join(pkgRoot, 'node_modules'), join(copy, 'node_modules'), 'dir');
  const pkg = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8'));
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2) + '\n');
  if (edit) edit(copy);
  return copy;
}

function release(root, out, extra = []) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'release.mjs'), '--out', out, '--skip-build', '--sandbox', RUNNER, '--crates', CRATES, ...extra], { encoding: 'utf8', timeout: 120_000 });
}

function installer(rel, home, bin, extra = []) {
  return spawnSync('bash', [join(rel, 'install.sh'), '--from', rel, '--bin-dir', bin, ...extra], { encoding: 'utf8', env: cleanEnv({ SCARLOOP_HOME: home }), timeout: 120_000 });
}

function scarloop(home, args, env = {}) {
  return spawnSync(process.execPath, [join(home, 'bin', 'scarloop'), ...args], { encoding: 'utf8', env: cleanEnv({ SCARLOOP_HOME: home, ...env }), timeout: 180_000 });
}

const manifestOf = (rel) => parseManifest(readFileSync(join(rel, 'latest.json'), 'utf8'));
const leftovers = (home) => (existsSync(join(home, 'versions')) ? readdirSync(join(home, 'versions')).filter((n) => n.startsWith('.')) : []);

// Built once: the release of this package, and one at the next version.
let REL; let REL_NEXT;
test.before(() => {
  assert.ok(existsSync(RUNNER), 'build the sandbox runner first: cargo build --release -p scarloop-sandbox');
  REL = join(tmp('scarloop-rel-'), 'rel');
  const r = release(pkgRoot, REL);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  REL_NEXT = join(tmp('scarloop-rel-'), 'rel');
  const n = release(packageAt(NEXT), REL_NEXT);
  assert.equal(n.status, 0, n.stdout + n.stderr);
});

test('P8-1: the release folder holds the tarball (runtime bundle + sandbox), latest.json with its SHA-256, SHA256SUMS, install.sh and the formula', () => {
  const m = manifestOf(REL);
  assert.equal(m.version, VERSION);
  const a = m.artifacts[KEY];
  assert.equal(a.file, `scarloop-${VERSION}-${KEY}.tar.gz`);
  const sha = spawnSync('shasum', ['-a', '256', join(REL, a.file)], { encoding: 'utf8' }).stdout.split(' ')[0];
  assert.equal(a.sha256, sha);
  assert.equal(a.bytes, statSync(join(REL, a.file)).size);
  assert.equal(readFileSync(join(REL, 'SHA256SUMS'), 'utf8'), `${sha}  ${a.file}\n`);
  const list = spawnSync('tar', ['-tzf', join(REL, a.file)], { encoding: 'utf8' }).stdout;
  for (const f of ['./bin/scarloop.mjs', './bin/scarloop-sandbox', './dist/runtime.mjs', './dist/outbound-worker.js', './src/release.mjs', './package.json', './node_modules/@gorules/zen-engine/package.json',
    './crates/scarloop-index/index.cjs', `./crates/scarloop-index/scarloop-index.${KEY}.node`, `./crates/scarloop-logic/scarloop-logic.${KEY}.node`]) {
    assert.ok(list.split('\n').includes(f), f + ' missing from the tarball');
  }
  assert.ok(existsSync(join(REL, 'install.sh')));
});

test('P8-2: one command installs on a clean SCARLOOP_HOME: CLI, runtime and sandbox in <home>/bin, read back, and the installed harness makes a VERIFIED write', () => {
  const t = tmp('scarloop-home-');
  const home = join(t, 'home');
  const bin = join(t, 'b');
  const r = installer(REL, home, bin);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /sha256 [0-9a-f]{64} checked/);
  assert.match(r.stdout, new RegExp(`scarloop ${VERSION.replaceAll('.', '\\.')} installed and read back`));
  assert.equal(readlinkSync(join(home, 'current')), join('versions', VERSION));
  // <home>/bin: the launcher and the Rust sandbox runner, both through `current`.
  assert.equal(realpathSync(join(home, 'bin', 'scarloop')), realpathSync(join(home, 'versions', VERSION, 'bin', 'scarloop.mjs')));
  assert.equal(realpathSync(join(home, 'bin', 'scarloop-sandbox')), realpathSync(join(home, 'versions', VERSION, 'bin', 'scarloop-sandbox')));
  assert.equal(locateRunner({}, home), join(home, 'bin', 'scarloop-sandbox'));
  assert.ok(probeSandbox(join(home, 'bin', 'scarloop-sandbox')));
  assert.equal(spawnSync(join(bin, 'scarloop'), ['--version'], { encoding: 'utf8' }).stdout, VERSION + '\n');
  const rec = JSON.parse(readFileSync(join(home, 'installed.json'), 'utf8'));
  assert.equal(rec.version, VERSION);
  assert.equal(rec.sha256, manifestOf(REL).artifacts[KEY].sha256);
  assert.equal(realpathSync(rec.source), realpathSync(REL));
  assert.match(rec.at, /Z$/);
  assert.equal(statSync(join(home, 'installed.json')).mode & 0o777, 0o600);
  const doctor = scarloop(home, ['doctor']);
  assert.match(doctor.stdout, /sandbox runner: found/);
  assert.deepEqual(leftovers(home), []);
  // The release build of the gate runs from the install, with nothing from the repo on its module path.
  const boot = spawnSync(process.execPath, [bootFixture, join(home, 'current')], { encoding: 'utf8', env: cleanEnv({}), timeout: 60_000 });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const out = JSON.parse(boot.stdout.trim().split('\n').pop());
  assert.equal(out.state, 'VERIFIED', boot.stdout);
  assert.match(out.readback, /^[0-9a-f]{64}$/);
});

function tamperedCopy(rel, how) {
  const copy = join(tmp('scarloop-bad-'), 'rel');
  cpSync(rel, copy, { recursive: true });
  how(copy);
  return copy;
}

test('P8-3: the installer checks the SHA-256 before it opens anything: a changed tarball, a changed manifest sum or a wrong pin installs nothing', () => {
  const file = manifestOf(REL).artifacts[KEY].file;
  const cases = [
    ['tarball', tamperedCopy(REL, (c) => flipLastByte(join(c, file))), [], /checksum mismatch/],
    ['manifest', tamperedCopy(REL, (c) => {
      const m = JSON.parse(readFileSync(join(c, 'latest.json'), 'utf8'));
      m.artifacts[KEY].sha256 = 'a'.repeat(64);
      writeFileSync(join(c, 'latest.json'), JSON.stringify(m));
    }), [], /checksum mismatch/],
    ['pin', REL, ['--sha256', 'b'.repeat(64)], /you pinned/],
  ];
  for (const [name, rel, extra, why] of cases) {
    const t = tmp('scarloop-home-');
    const home = join(t, 'home');
    const r = installer(rel, home, join(t, 'b'), extra);
    assert.equal(r.status, 6, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, why, name);
    assert.match(r.stderr, /nothing installed/, name);
    assert.equal(existsSync(join(home, 'current')), false, name);
    assert.equal(existsSync(join(home, 'bin')), false, name);
    assert.equal(existsSync(join(home, 'versions', VERSION)), false, name);
    assert.equal(existsSync(join(t, 'b', 'scarloop')), false, name);
  }
});

test('P8-4: scarloop update installs the newer release side by side and reads it back; again = up to date; an older one needs --force', () => {
  const t = tmp('scarloop-home-');
  const home = join(t, 'home');
  const bin = join(t, 'b');
  assert.equal(installer(REL, home, bin).status, 0);
  const up = scarloop(home, ['update'], { SCARLOOP_RELEASE_URL: REL_NEXT });
  assert.equal(up.status, 0, up.stdout + up.stderr);
  assert.match(up.stdout, new RegExp(`${VERSION.replaceAll('.', '\\.')} -> ${NEXT.replaceAll('.', '\\.')}: sha256 [0-9a-f]{64} checked, installed side by side, read back: VERIFIED`));
  assert.equal(readlinkSync(join(home, 'current')), join('versions', NEXT));
  assert.ok(existsSync(join(home, 'versions', VERSION, 'bin', 'scarloop.mjs')), 'the earlier version stays');
  assert.equal(spawnSync(join(bin, 'scarloop'), ['--version'], { encoding: 'utf8' }).stdout, NEXT + '\n');
  assert.equal(realpathSync(join(home, 'bin', 'scarloop-sandbox')), realpathSync(join(home, 'versions', NEXT, 'bin', 'scarloop-sandbox')));
  assert.equal(JSON.parse(readFileSync(join(home, 'installed.json'), 'utf8')).version, NEXT);
  assert.deepEqual(leftovers(home), []);

  const again = scarloop(home, ['update'], { SCARLOOP_RELEASE_URL: REL_NEXT });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, `scarloop ${NEXT} is up to date\n`);

  const back = scarloop(home, ['update'], { SCARLOOP_RELEASE_URL: REL });
  assert.equal(back.status, 13, back.stdout + back.stderr);
  assert.match(back.stderr, /older than this scarloop/);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', NEXT));
  const forced = scarloop(home, ['update', '--force'], { SCARLOOP_RELEASE_URL: REL });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', VERSION));
});

test('P8-5: update refuses a tarball whose SHA-256 does not match, and changes nothing', () => {
  const t = tmp('scarloop-home-');
  const home = join(t, 'home');
  assert.equal(installer(REL, home, join(t, 'b')).status, 0);
  const bad = tamperedCopy(REL_NEXT, (c) => flipLastByte(join(c, manifestOf(REL_NEXT).artifacts[KEY].file)));
  const r = scarloop(home, ['update'], { SCARLOOP_RELEASE_URL: bad });
  assert.equal(r.status, 13, r.stdout + r.stderr);
  assert.match(r.stderr, /checksum mismatch .* nothing changed/);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', VERSION));
  assert.equal(existsSync(join(home, 'versions', NEXT)), false);
  assert.deepEqual(leftovers(home), []);
  assert.equal(JSON.parse(readFileSync(join(home, 'installed.json'), 'utf8')).version, VERSION);
});

test('P8-6: a release that does not read back (its launcher answers the wrong version) is undone: the previous version is current again', () => {
  const t = tmp('scarloop-home-');
  const home = join(t, 'home');
  const bin = join(t, 'b');
  assert.equal(installer(REL, home, bin).status, 0);
  const broken = join(tmp('scarloop-rel-'), 'rel');
  const pkg = packageAt(AFTER, (c) => writeFileSync(join(c, 'bin', 'scarloop.mjs'), "#!/usr/bin/env node\nprocess.stdout.write('0.0.0\\n');\n"));
  assert.equal(release(pkg, broken).status, 0);
  const r = scarloop(home, ['update'], { SCARLOOP_RELEASE_URL: broken });
  assert.equal(r.status, 13, r.stdout + r.stderr);
  assert.match(r.stderr, /did not read back \(the launcher does not print/);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', VERSION));
  assert.equal(existsSync(join(home, 'versions', AFTER)), false);
  assert.equal(spawnSync(join(bin, 'scarloop'), ['--version'], { encoding: 'utf8' }).stdout, VERSION + '\n');
  assert.equal(JSON.parse(readFileSync(join(home, 'installed.json'), 'utf8')).version, VERSION);
});

test('P8-7: an installed version is never overwritten silently: re-install is idempotent, a changed one is refused, update --force replaces it', () => {
  const t = tmp('scarloop-home-');
  const home = join(t, 'home');
  const bin = join(t, 'b');
  assert.equal(installer(REL, home, bin).status, 0);
  assert.equal(installer(REL, home, bin).status, 0);
  const cli = join(home, 'versions', VERSION, 'src', 'cli.mjs');
  appendFileSync(cli, '\n// tampered\n');
  const r = installer(REL, home, bin);
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /refusing to overwrite/);
  assert.match(readFileSync(cli, 'utf8'), /tampered/);
  const f = scarloop(home, ['update', '--force'], { SCARLOOP_RELEASE_URL: REL });
  assert.equal(f.status, 0, f.stdout + f.stderr);
  assert.doesNotMatch(readFileSync(cli, 'utf8'), /tampered/);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', VERSION));
  assert.deepEqual(leftovers(home), []);
});

test('P8-8: the Homebrew formula: each platform URL and SHA-256 filled from the release, Ruby syntax checked, missing platforms carry no URL', () => {
  const rb = readFileSync(join(REL, 'scarloop.rb'), 'utf8');
  const a = manifestOf(REL).artifacts[KEY];
  assert.match(rb, new RegExp(`version "${VERSION.replaceAll('.', '\\.')}"`));
  assert.ok(rb.includes(`sha256 "${a.sha256}"`));
  assert.ok(rb.includes(a.file));
  assert.ok(rb.includes('SCARLOOP_SANDBOX_BIN: libexec/"bin/scarloop-sandbox"'));
  assert.equal(rb.includes('@@'), false);
  const ruby = spawnSync('ruby', ['-c', join(REL, 'scarloop.rb')], { encoding: 'utf8' });
  if (ruby.error?.code !== 'ENOENT') assert.equal(ruby.stdout.trim(), 'Syntax OK', ruby.stderr);
  const template = readFileSync(join(pkgRoot, 'packaging', 'homebrew', 'scarloop.rb'), 'utf8');
  const one = renderFormula(template, { version: '1.2.3', artifacts: { 'linux-x64': { file: 'scarloop-1.2.3-linux-x64.tar.gz', sha256: 'c'.repeat(64) } }, baseUrl: 'https://example.test/r' });
  assert.equal((one.match(/^\s*url /gm) ?? []).length, 1);
  assert.ok(one.includes('url "https://example.test/r/scarloop-1.2.3-linux-x64.tar.gz"'));
  assert.throws(() => renderFormula(template + '\n# @@OTHER@@\n', { version: '1.2.3', artifacts: {}, baseUrl: 'https://x.test' }), ReleaseError);
});

test('P8-9: the manifest, the source and the release build are checked: malformed sums, plain http and a stand-in sandbox are refused', () => {
  const good = { schema: 'qvrone.release@1', version: '1.0.0', artifacts: { [KEY]: { file: `scarloop-1.0.0-${KEY}.tar.gz`, sha256: 'd'.repeat(64), bytes: 10 } } };
  assert.equal(parseManifest(JSON.stringify(good)).version, '1.0.0');
  for (const bad of [
    { ...good, schema: 'other' },
    { ...good, artifacts: { [KEY]: { ...good.artifacts[KEY], sha256: 'D'.repeat(64) } } },
    { ...good, artifacts: { [KEY]: { ...good.artifacts[KEY], file: '../evil.tar.gz' } } },
    { ...good, artifacts: { 'plan9-x64': good.artifacts[KEY] } },
  ]) assert.throws(() => parseManifest(JSON.stringify(bad)), ReleaseError);
  assert.throws(() => sourceKind('http://example.test/r'), ReleaseError);
  assert.equal(sourceKind('https://example.test/r'), 'https');
  assert.equal(compareVersions('0.2.10', '0.2.9'), 1);
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  const out = join(tmp('scarloop-rel-'), 'rel');
  const r = spawnSync(process.execPath, [join(pkgRoot, 'scripts', 'release.mjs'), '--out', out, '--skip-build', '--sandbox', '/bin/cat'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not answer as the scarloop sandbox runner/);
  assert.equal(existsSync(out), false);
  const h = spawnSync('bash', [join(pkgRoot, 'scripts', 'install-release.sh'), '--from', 'http://example.test/r'], { encoding: 'utf8', env: cleanEnv({ SCARLOOP_HOME: join(tmp('scarloop-home-'), 'h') }) });
  assert.equal(h.status, 2);
});

test('P8-10: update is a CLI command (usage, help) and without a release source it says so and changes nothing', async () => {
  const home = join(tmp('scarloop-home-'), 'h');
  const r = await main(['update'], { scarloopHome: home, version: VERSION, env: {}, fetch: globalThis.fetch });
  assert.equal(r.code, 13);
  assert.match(r.stderr, /no release source/);
  assert.equal(existsSync(join(home, 'current')), false);
  const u = await main(['nope'], { scarloopHome: home, version: VERSION, env: {} });
  assert.match(u.stdout + u.stderr, /update \[--force\]/);
});
