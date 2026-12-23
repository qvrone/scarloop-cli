#!/usr/bin/env node
// Builds a release of the scarloop CLI for THIS platform into a folder. It never uploads or publishes anything.
//
//   node scripts/release.mjs --out <dir> [--sandbox <path>] [--crates <dir>] [--cargo] [--skip-build] [--base-url https://...]
//
// The tarball holds bin/ (with the Rust sandbox runner as bin/scarloop-sandbox), src/, dist/ (the release build of the
// bundled gate, dist/runtime.mjs), package.json, the runtime's native dependencies, and crates/scarloop-index and
// crates/scarloop-logic. The folder gets:
//   scarloop-<v>-<os>-<arch>.tar.gz   latest.json (version, file, sha256, bytes per platform)   SHA256SUMS
//   install.sh (the one-command installer)   scarloop.rb (the Homebrew formula for this release)
// Running it again for another platform with the same version adds that platform to latest.json.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stampState } from '../src/symbolic-stamp.mjs';
import {
  MANIFEST_FILE, MANIFEST_SCHEMA, artifactName, parseManifest, platformKey, probeSandbox, renderFormula, sha256File, stageRelease,
} from '../src/release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const repo = resolve(root, '../..');
const fail = (msg) => { process.stderr.write('release: ' + msg + '\n'); process.exitCode = 1; };

const opts = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--cargo' || argv[i] === '--skip-build') opts[argv[i].slice(2)] = true;
  else if (['--out', '--sandbox', '--base-url', '--crates'].includes(argv[i]) && argv[i + 1] !== undefined) opts[argv[i].slice(2)] = argv[++i];
  else { opts.bad = true; break; }
}

let stage = null;
try {
  if (opts.bad || !opts.out) throw new Error('usage: release.mjs --out <dir> [--sandbox <path>] [--crates <dir>] [--cargo] [--skip-build] [--base-url https://...]');
  if (opts['base-url'] && !opts['base-url'].startsWith('https://')) throw new Error('--base-url must be https://');
  const out = resolve(opts.out);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const key = platformKey();

  if (!opts['skip-build']) {
    const b = spawnSync(process.execPath, [join(root, 'scripts', 'build-runtime.mjs')], { stdio: 'inherit' });
    if (b.status !== 0) throw new Error('the runtime bundle did not build');
  }
  // 2.5: a release carries the big test's stamp; --skip-build needs it fresh.
  const bench = join(root, 'scripts', 'stamp-bench.mjs');
  if (!opts['skip-build'] && spawnSync(process.execPath, [bench], { stdio: 'inherit' }).status) {
    throw new Error('the big test stamp was not written (stamp-bench failed)');
  }
  const stamp = stampState(root);
  if (stamp.state !== 'FRESH') {
    throw new Error('the big test stamp is ' + stamp.state + ': run npm run stamp-bench');
  }
  if (opts.cargo) {
    const c = spawnSync('cargo', ['build', '--release', '--locked', '-p', 'scarloop-sandbox'], { cwd: repo, stdio: 'inherit' });
    if (c.status !== 0) throw new Error('cargo build of the sandbox runner failed');
    const ix = spawnSync(process.execPath, [join(repo, 'crates', 'scarloop-index', 'build-addon.cjs')], { cwd: repo, stdio: 'inherit' });
    if (ix.status !== 0) throw new Error('building the code index addon failed');
    const lg = spawnSync(process.execPath, [join(repo, 'crates', 'scarloop-logic', 'build-addon.cjs')], { cwd: repo, stdio: 'inherit' });
    if (lg.status !== 0) throw new Error('building the logic addon failed');
  }
  const sandbox = resolve(opts.sandbox ?? join(repo, 'target', 'release', 'scarloop-sandbox'));
  if (!existsSync(sandbox)) throw new Error('no sandbox runner at ' + sandbox + ' (build it: --cargo, or cargo build --release -p scarloop-sandbox)');
  // A release without a real runner would ship a CLI that refuses every command, or worse, a stand-in.
  if (!probeSandbox(sandbox)) throw new Error(sandbox + ' does not answer as the scarloop sandbox runner');

  stage = stageRelease({ root, sandbox, crates: resolve(opts.crates ?? join(repo, 'crates')) });

  mkdirSync(out, { recursive: true });
  const file = artifactName(version, key);
  // COPYFILE_DISABLE: macOS tar would otherwise add ._ resource files.
  const tar = spawnSync('tar', ['-czf', join(out, file), '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: 'inherit' });
  if (tar.status !== 0) throw new Error('tar failed');
  const artifact = { file, sha256: sha256File(join(out, file)), bytes: statSync(join(out, file)).size, sandboxSha256: sha256File(sandbox) };

  let manifest = { schema: MANIFEST_SCHEMA, version, artifacts: {} };
  if (existsSync(join(out, MANIFEST_FILE))) {
    const prev = parseManifest(readFileSync(join(out, MANIFEST_FILE), 'utf8'));
    if (prev.version === version) manifest = { ...prev, artifacts: { ...prev.artifacts } };
  }
  manifest.artifacts[key] = artifact;
  parseManifest(JSON.stringify(manifest));
  writeFileSync(join(out, MANIFEST_FILE), JSON.stringify(manifest, null, 1) + '\n');
  writeFileSync(join(out, 'SHA256SUMS'), Object.values(manifest.artifacts).map((a) => a.sha256 + '  ' + a.file).join('\n') + '\n');
  copyFileSync(join(root, 'scripts', 'install-release.sh'), join(out, 'install.sh'));
  chmodSync(join(out, 'install.sh'), 0o755);
  const template = readFileSync(join(root, 'packaging', 'homebrew', 'scarloop.rb'), 'utf8');
  writeFileSync(join(out, 'scarloop.rb'), renderFormula(template, { version, artifacts: manifest.artifacts, baseUrl: opts['base-url'] ?? pathToFileURL(out).href }));
  process.stdout.write(JSON.stringify({ ok: true, version, platform: key, file, sha256: artifact.sha256, bytes: artifact.bytes }) + '\n');
} catch (error) {
  fail(error.message);
} finally {
  if (stage) rmSync(stage, { recursive: true, force: true });
}
