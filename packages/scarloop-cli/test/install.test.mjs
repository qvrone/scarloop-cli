import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const installer = join(pkgRoot, 'scripts', 'install.sh');
const expected = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version;

function install(prefix, binDir) {
  return spawnSync('bash', [installer, '--prefix', prefix, '--bin-dir', binDir], { encoding: 'utf8' });
}

test('G-1.1b: installer creates a launcher that runs the installed version', () => {
  const t = mkdtempSync(join(tmpdir(), 'scarloop-install-'));
  try {
    const prefix = join(t, 'p');
    const bin = join(t, 'b');
    const r = install(prefix, bin);
    assert.equal(r.status, 0, r.stderr);
    const run = spawnSync(join(bin, 'scarloop'), ['--version'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, expected + '\n');
    assert.equal(readFileSync(join(prefix, 'versions', expected, 'package.json'), 'utf8').includes(expected), true);
    // `current` is a symlink to the version dir, and the launcher resolves through it.
    assert.equal(readlinkSync(join(prefix, 'current')), join('versions', expected));
    assert.equal(readlinkSync(join(bin, 'scarloop')), join(prefix, 'current', 'bin', 'scarloop.mjs'));
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test('G-1.1c: re-install of the same version is idempotent; a changed installed version is refused, never overwritten', () => {
  const t = mkdtempSync(join(tmpdir(), 'scarloop-install-'));
  try {
    const prefix = join(t, 'p');
    const bin = join(t, 'b');
    assert.equal(install(prefix, bin).status, 0);
    assert.equal(install(prefix, bin).status, 0);
    const installedSrc = join(prefix, 'versions', expected, 'src', 'cli.mjs');
    writeFileSync(installedSrc, readFileSync(installedSrc, 'utf8') + '\n// tampered\n');
    const r = install(prefix, bin);
    assert.equal(r.status, 4);
    assert.match(r.stderr, /refusing to overwrite/);
    assert.match(readFileSync(installedSrc, 'utf8'), /tampered/);
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test('t.router.install_ships_tables: the installed version carries knowledge/router/pins.json and every table it names, at the same relative path', () => {
  const t = mkdtempSync(join(tmpdir(), 'scarloop-install-'));
  try {
    const prefix = join(t, 'p');
    const r = install(prefix, join(t, 'b'));
    assert.equal(r.status, 0, r.stderr);
    const version = join(prefix, 'versions', expected);
    const router = join(version, 'knowledge', 'router');
    const pinsFile = join(router, 'pins.json');
    assert.equal(existsSync(pinsFile), true, 'no knowledge/router/pins.json in the installed version');
    const names = Object.keys(JSON.parse(readFileSync(pinsFile, 'utf8')));
    assert.ok(names.length > 0, 'pins.json names no table');
    for (const name of names) assert.equal(existsSync(join(router, name)), true, 'the installed version has no knowledge/router/' + name);
    // A nested "files" part must not be flattened to its last folder name.
    assert.equal(existsSync(join(version, 'router')), false, 'knowledge/router was installed as versions/<v>/router');
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

const bootFixture = join(pkgRoot, 'test', 'fixtures', 'boot-installed.mjs');

test('G-1.1d: the INSTALLED harness boots outside the repo and makes a VERIFIED governed write', () => {
  const t = mkdtempSync(join(tmpdir(), 'scarloop-install-'));
  try {
    const prefix = join(t, 'p');
    const r = install(prefix, join(t, 'b'));
    assert.equal(r.status, 0, r.stderr);
    const current = join(prefix, 'current');
    assert.equal(existsSync(join(current, 'dist', 'runtime.mjs')), true);
    assert.equal(existsSync(join(current, 'node_modules', '@gorules', 'zen-engine', 'package.json')), true);
    // The prefix is under tmpdir, so nothing from the repo's node_modules is on the installed tree's module path.
    const boot = spawnSync(process.execPath, [bootFixture, current], { encoding: 'utf8', env: { ...process.env, NODE_PATH: '' }, timeout: 60_000 });
    assert.equal(boot.status, 0, boot.stdout + boot.stderr);
    const out = JSON.parse(boot.stdout.trim().split('\n').pop());
    assert.equal(out.state, 'VERIFIED', boot.stdout);
    assert.equal(out.rule, 'local_files.allow_note_write');
    assert.match(out.readback, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

// A copy of the package outside the repo: no monorepo esbuild, so the bundle is not rebuilt; its own deps stay resolvable.
function packageCopy(t, { dist }) {
  const copy = join(t, 'pkg');
  mkdirSync(copy);
  for (const part of ['bin', 'src', 'scripts', 'knowledge', 'package.json', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']) cpSync(join(pkgRoot, part), join(copy, part), { recursive: true });
  symlinkSync(join(pkgRoot, 'node_modules'), join(copy, 'node_modules'), 'dir');
  if (dist) {
    cpSync(join(pkgRoot, 'dist'), join(copy, 'dist'), { recursive: true });
    if (dist === 'broken') writeFileSync(join(copy, 'dist', 'runtime.mjs'), "import 'scarloop-no-such-package';\n");
  }
  return copy;
}

test('G-1.1e: an install whose harness runtime is missing or cannot load is refused and leaves nothing behind', () => {
  for (const dist of [null, 'broken']) {
    const t = mkdtempSync(join(tmpdir(), 'scarloop-install-'));
    try {
      const copy = packageCopy(t, { dist });
      const prefix = join(t, 'p');
      const r = spawnSync('bash', [join(copy, 'scripts', 'install.sh'), '--prefix', prefix, '--bin-dir', join(t, 'b')], { encoding: 'utf8' });
      assert.equal(r.status, 5, `${dist}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /nothing installed/);
      assert.equal(existsSync(join(prefix, 'current')), false);
      assert.equal(existsSync(join(prefix, 'versions', expected)), false);
      assert.equal(existsSync(join(t, 'b', 'scarloop')), false);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  }
});
