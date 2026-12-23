// An INSTALLED version (a folder holding native.json, written at release) resolves every shipped file ONLY inside its
// own folder, and only when the file's sha-256 matches native.json: never a copy outside it, never an override
// variable (an override variable naming the version's own file (the Homebrew formula does this) is the same file and
// is checked like it). native.json is looked at first: a folder holding it is installed wherever it sits. A folder
// inside versions/ is installed even without native.json (a broken install: everything is refused). A CHECKOUT
// (packages/scarloop-cli inside a git work tree with the Cargo workspace: ../../.git and ../../Cargo.toml) is "dev": an
// override variable is used and said, else the checkout's own build. Anything else resolves nothing.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const NATIVE_MANIFEST = 'native.json';
export const NATIVE_SCHEMA = 'qvrone.native@1';
export const RUNNER_FILE = 'bin/scarloop-sandbox';

// The Rust engines a version carries, in the checkout's layout (crates/ beside dist/).
export function nativeFiles(platform = process.platform, arch = process.arch) {
  return [
    'crates/scarloop-index/index.cjs',
    `crates/scarloop-index/scarloop-index.${platform}-${arch}.node`,
    `crates/scarloop-logic/scarloop-logic.${platform}-${arch}.node`,
  ];
}

/** Every native file a version ships: the sandbox runner and the engines. */
export function shippedFiles(platform = process.platform, arch = process.arch) {
  return [RUNNER_FILE, ...nativeFiles(platform, arch)];
}

const [, INDEX_NODE, LOGIC_NODE] = nativeFiles();
const ENV_OF = { [RUNNER_FILE]: 'SCARLOOP_SANDBOX_BIN', [INDEX_NODE]: 'SCARLOOP_INDEX_ADDON', [LOGIC_NODE]: 'SCARLOOP_LOGIC_ADDON' };
const LABEL_OF = (rel) => (rel === RUNNER_FILE ? 'sandbox runner' : rel.startsWith('crates/scarloop-logic/') ? 'logic addon' : 'code index addon');

/** The command that builds one shipped file in a checkout. */
export function nativeBuild(rel) {
  if (rel === RUNNER_FILE) return 'cargo build --release --locked -p scarloop-sandbox';
  if (rel.startsWith('crates/scarloop-logic/')) return 'node crates/scarloop-logic/build-addon.cjs';
  return 'node crates/scarloop-index/build-addon.cjs';
}

const reinstall = (rel) => `reinstall scarloop from a release built with scripts/release.mjs --cargo (in a checkout: ${nativeBuild(rel)})`;

/**
 * 'installed', 'dev' or 'none'. native.json first: a folder holding it is 'installed', wherever it sits. A folder
 * inside versions/ is 'installed' even without native.json (a broken install: everything is refused). 'dev' only for
 * packages/scarloop-cli inside a git checkout with the Cargo workspace (../../.git and ../../Cargo.toml). Anything else
 * is 'none'.
 */
export function nativeMode(root) {
  let real;
  try { real = realpathSync(root); } catch { real = resolve(root); }
  if (existsSync(join(root, NATIVE_MANIFEST))) return 'installed';
  // An install whose native.json is gone is a broken install, never a checkout: everything is refused.
  if (basename(dirname(real)) === 'versions') return 'installed';
  // A checkout: packages/scarloop-cli inside a git work tree with the Cargo workspace.
  if (real.endsWith(sep + join('packages', 'scarloop-cli')) && existsSync(join(real, '..', '..', '.git')) && existsSync(join(real, '..', '..', 'Cargo.toml'))) return 'dev';
  return 'none';
}

const hashes = new Map();
// The cache is keyed by path, size and mtime: a same-size replacement that keeps the old mtime is not seen until the process restarts (the same trust as the bundle beside it).
/** The sha-256 (hex) of a file, cached by path, size and mtime. */
export function sha256Of(file) {
  const st = statSync(file);
  const key = `${file}\0${st.size}\0${st.mtimeMs}`;
  const hit = hashes.get(key);
  if (hit) return hit;
  const sum = createHash('sha256').update(readFileSync(file)).digest('hex');
  hashes.set(key, sum);
  return sum;
}

/** Writes root/native.json with the sha-256 of every shipped file present under root; returns what it wrote. */
export function writeNativeManifest(root) {
  const files = {};
  for (const rel of shippedFiles()) {
    const p = join(root, rel);
    let st = null;
    try { st = statSync(p); } catch { st = null; }
    if (st?.isFile()) files[rel] = sha256Of(p);
  }
  const manifest = { schema: NATIVE_SCHEMA, files };
  writeFileSync(join(root, NATIVE_MANIFEST), JSON.stringify(manifest, null, 1) + '\n');
  return manifest;
}

function readManifest(root) {
  try {
    const m = JSON.parse(readFileSync(join(root, NATIVE_MANIFEST), 'utf8'));
    if (m?.schema !== NATIVE_SCHEMA || typeof m.files !== 'object' || m.files === null || Array.isArray(m.files)) return null;
    return m;
  } catch {
    return null;
  }
}

/**
 * Where the version (or checkout) at root finds `rel`: { ok: true, mode, rel, path } or { ok: false, mode, rel, why }.
 * mode: 'installed' (inside root, hash-checked), 'override' (a checkout's override variable), 'dev' (a checkout's build).
 */
export function resolveNative(root, rel, env = process.env) {
  const mode = nativeMode(root);
  const name = ENV_OF[rel];
  const set = name && env[name] ? env[name] : null;
  if (mode === 'installed') {
    let own = false;
    if (set) {
      try { own = realpathSync(set) === realpathSync(join(root, rel)); } catch { own = false; }
    }
    if (set && !own) {
      return { ok: false, mode, rel, why: `${name} is set to ${set}: an installed scarloop uses only its own ${rel}, checked against ${NATIVE_MANIFEST}; unset ${name} (or run scarloop from a checkout to use another build); ${reinstall(rel)}` };
    }
    const m = readManifest(root);
    if (!m) return { ok: false, mode, rel, why: `${join(root, NATIVE_MANIFEST)} cannot be read: ${reinstall(rel)}` };
    if (!m.files[rel]) return { ok: false, mode, rel, why: `this install does not carry ${rel}: ${reinstall(rel)}` };
    const path = join(root, rel);
    let st;
    try { st = lstatSync(path); } catch { return { ok: false, mode, rel, why: `${rel} is missing from ${root}: ${reinstall(rel)}` }; }
    if (!st.isFile()) return { ok: false, mode, rel, why: `${rel} in ${root} is not a regular file: ${reinstall(rel)}` };
    if (sha256Of(path) !== m.files[rel]) {
      return { ok: false, mode, rel, why: `${rel} in ${root} does not match its release hash in ${NATIVE_MANIFEST}: ${reinstall(rel)}` };
    }
    return { ok: true, mode: 'installed', rel, path };
  }
  if (mode === 'dev') {
    if (set) {
      return existsSync(set)
        ? { ok: true, mode: 'override', rel, path: set, variable: name }
        : { ok: false, mode, rel, why: `${name} names ${set}, which does not exist` };
    }
    const top = join(root, '..', '..');
    const candidates = rel === RUNNER_FILE
      ? [join(top, 'target', 'release', 'scarloop-sandbox'), join(top, 'target', 'debug', 'scarloop-sandbox'),
        join(top, 'crates', 'scarloop-sandbox', 'target', 'release', 'scarloop-sandbox'), join(top, 'crates', 'scarloop-sandbox', 'target', 'debug', 'scarloop-sandbox')]
      : [join(top, rel)];
    const found = candidates.find((c) => existsSync(c));
    if (found) return { ok: true, mode: 'dev', rel, path: resolve(found) };
    return { ok: false, mode, rel, why: `no ${rel} in this checkout (build it: ${nativeBuild(rel)})` };
  }
  return { ok: false, mode, rel, why: `${root} is neither an installed scarloop (no ${NATIVE_MANIFEST}) nor a checkout: ${reinstall(rel)}` };
}

/**
 * Problems with the shipped files of the version at root ([] = each is inside it and matches native.json). Each problem
 * names the engine ("the code index addon", "the logic addon", "the sandbox runner") and the file it is about.
 */
export function verifyShipped(root) {
  const problems = [];
  if (!readManifest(root)) problems.push(`no readable ${NATIVE_MANIFEST} in ${root}: ${reinstall(RUNNER_FILE)}`);
  let realRoot;
  try { realRoot = realpathSync(root); } catch { realRoot = resolve(root); }
  for (const rel of shippedFiles()) {
    const r = resolveNative(root, rel, {});
    let why = null;
    if (!r.ok) why = r.why.includes(rel) ? r.why : `${rel}: ${r.why}`;
    else {
      let real;
      try { real = realpathSync(r.path); } catch { real = r.path; }
      if (!real.startsWith(realRoot + sep)) why = `${rel} resolves outside ${root}: ${r.path}`;
    }
    if (why) problems.push(`the ${LABEL_OF(rel)}: ${why}`);
  }
  return problems;
}
