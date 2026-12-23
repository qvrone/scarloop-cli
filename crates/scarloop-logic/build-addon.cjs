'use strict';
// spike: builds the napi addon for THIS platform, named for it (same recipe as crates/scarloop-index).
//   darwin-arm64  libscarloop_logic.dylib -> scarloop-logic.darwin-arm64.node
//   linux-x64     libscarloop_logic.so    -> scarloop-logic.linux-x64.node
const { spawnSync } = require('node:child_process');
const { copyFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const LIB = { darwin: 'libscarloop_logic.dylib', linux: 'libscarloop_logic.so', win32: 'scarloop_logic.dll' };

function targetDir(dir) {
  if (process.env.CARGO_TARGET_DIR) return process.env.CARGO_TARGET_DIR;
  const m = spawnSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (m.status !== 0) throw new Error(`SCARLOOP_LOGIC_BUILD: cargo metadata failed (exit ${m.status})`);
  return JSON.parse(m.stdout).target_directory;
}

function libPath() {
  const lib = LIB[process.platform];
  if (!lib) throw new Error(`SCARLOOP_LOGIC_BUILD: no recipe for ${process.platform}-${process.arch}`);
  return path.join(targetDir(__dirname), 'release', lib);
}

function build() {
  const dir = __dirname;
  const lib = LIB[process.platform];
  if (!lib) throw new Error(`SCARLOOP_LOGIC_BUILD: no recipe for ${process.platform}-${process.arch}`);
  const r = spawnSync('cargo', ['build', '--release', '--locked', '--features', 'napi', '--lib'], { cwd: dir, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`SCARLOOP_LOGIC_BUILD: cargo build failed (exit ${r.status})`);
  // Cargo decides where it builds: ask it.
  const out = libPath();
  if (!existsSync(out)) throw new Error(`SCARLOOP_LOGIC_BUILD: cargo reported success but ${out} does not exist`);
  const dest = path.join(dir, `scarloop-logic.${process.platform}-${process.arch}.node`);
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

module.exports = { build, libPath };
