'use strict';
// Builds the napi addon for THIS platform and names the artifact for it.
//   darwin-arm64  libscarloop_index.dylib -> scarloop-index.darwin-arm64.node   (the Mac)
//   linux-x64     libscarloop_index.so    -> scarloop-index.linux-x64.node      (the server)
// `index.cjs` loads `scarloop-index.<platform>-<arch>.node` first, then `scarloop-index.node`. It builds the
// library only (`--lib`): the CLI binary does not link against the Node API symbols.
const { spawnSync } = require('node:child_process');
const { copyFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const LIB = { darwin: 'libscarloop_index.dylib', linux: 'libscarloop_index.so', win32: 'scarloop_index.dll' };

function platformName() {
  return `${process.platform}-${process.arch}`;
}

/** The artifact a build on this platform produces, or null when the platform has no recipe here. */
function artifactName() {
  return LIB[process.platform] ? `scarloop-index.${platformName()}.node` : null;
}

function targetDir(dir) {
  if (process.env.CARGO_TARGET_DIR) return process.env.CARGO_TARGET_DIR;
  const m = spawnSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (m.status !== 0) throw new Error(`SCARLOOP_INDEX_BUILD: cargo metadata failed (exit ${m.status})`);
  return JSON.parse(m.stdout).target_directory;
}

function build() {
  const dir = __dirname;
  const lib = LIB[process.platform];
  if (!lib) throw new Error(`SCARLOOP_INDEX_BUILD: no recipe for ${platformName()}; supported: darwin-arm64, linux-x64`);
  const r = spawnSync('cargo', ['build', '--release', '--locked', '--features', 'napi', '--lib'], { cwd: dir, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`SCARLOOP_INDEX_BUILD: cargo build failed (exit ${r.status})`);
  // Cargo decides where it builds: ask it.
  const out = path.join(targetDir(dir), 'release', lib);
  if (!existsSync(out)) throw new Error(`SCARLOOP_INDEX_BUILD: cargo reported success but ${out} does not exist`);
  const dest = path.join(dir, artifactName());
  copyFileSync(out, dest);
  return dest;
}

if (require.main === module) {
  try {
    console.log(build());
  } catch (e) {
    console.error(String(e && e.message));
    process.exitCode = 1;
  }
}

module.exports = { build, artifactName, platformName };
