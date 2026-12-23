// P8 distribution: the release a one-command installer and `scarloop update` install from, and the install itself.
//
// A release is a folder (or an https:// origin) holding `latest.json`, one tarball per platform and `install.sh`.
// Nothing here uploads or publishes anything. The rules:
// - a tarball is installed only after its SHA-256 matches the manifest (and the --sha256 pin, when one is given);
//   a mismatch leaves every installed file as it was;
// - versions sit side by side under <home>/versions/<v> and an installed version is never overwritten unless the
//   person asks (update --force); `current` is swapped by renaming a temporary link;
// - <home>/bin/scarloop-sandbox (the Rust sandbox, the only path an AI-proposed command runs by) and <home>/bin/scarloop
//   point through `current`, so the CLI, its bundled gate (dist/runtime.mjs) and the sandbox always change together;
// - an install counts only when it is READ BACK: `current` names the version, the launcher prints that version, and
//   the sandbox the CLI will locate answers as a sandbox. A failed read-back puts the previous version back.
// - a version also carries crates/scarloop-index and crates/scarloop-logic, and the read-back
//   also checks that the installed CLI finds and runs both addons.
// - a version carries native.json (the sha-256 of the runner and both addons, written at release) and resolves them
//   only inside itself, each checked against it. Remote sources must be https://; a local folder or file:// is for a
// release built on this computer.
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseResult } from './sandbox.mjs';
import { NATIVE_MANIFEST, nativeBuild, nativeFiles, verifyShipped, writeNativeManifest } from './native.mjs';

export { nativeFiles } from './native.mjs';

export const MANIFEST_FILE = 'latest.json';
export const MANIFEST_SCHEMA = 'qvrone.release@1';
export const INSTALLED_FILE = 'installed.json';
export const INSTALLED_SCHEMA = 'qvrone.installed@1';
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
export const PLATFORMS = Object.freeze(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ARTIFACT_NAME = /^scarloop-[0-9A-Za-z.+-]+\.tar\.gz$/;
export const ROUTER_KNOWLEDGE = 'knowledge/router';
// Exact case: the file is pins.json; a case-insensitive disk (macOS) would hide a wrong-case name, Linux would not.
export const ROUTER_PINS = ROUTER_KNOWLEDGE + '/pins.json';

// Run in a fresh process from a folder outside the version: loads the version's bundle, indexes a one-file fixture
// and asks the logic engine one reachability question. Its last line is the JSON verdict.
const PROBE = `
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = process.argv[1];
const rt = await import(pathToFileURL(dir + '/dist/runtime.mjs').href);
const fixture = mkdtempSync(join(process.cwd(), 'fx-'));
writeFileSync(join(fixture, 'a.ts'), 'export function nativeProbe() { return 1; }\\n');
let index;
try {
  const r = rt.loadCodeIndex().indexRepo(fixture);
  index = r.files.some((f) => f.symbols.some((s) => s.name === 'nativeProbe')) ? 'ok' : 'it answered without the probe symbol';
} catch (e) {
  index = String(e?.message ?? e).split('\\n')[0];
}
const logic = await rt.answerLogic({ edges: [{ from: 'a', to: 'b', label: 'x' }], from: ['a'], goals: ['b'] }, {});
const logicOk = logic.status === 'answered' && logic.engine === 'rust-datalog' && logic.answers?.[0]?.holds === true;
console.log(JSON.stringify({ index, logic: logicOk ? 'ok' : (logic.reason ?? logic.status) + ': ' + (logic.detail ?? '') }));
`;

/** Problems with the Rust addons as the version at versionDir loads them ([] = both work), with no SCARLOOP_* override. */
export function probeNatives(versionDir) {
  const cwd = mkdtempSync(join(tmpdir(), 'scarloop-native-probe-'));
  try {
    const env = { ...process.env };
    for (const k of ['NODE_PATH', 'SCARLOOP_INDEX_ADDON', 'SCARLOOP_LOGIC_ADDON', 'SCARLOOP_NATIVE_INDEX']) delete env[k];
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE, versionDir], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    const lines = String(r.stdout ?? '').split('\n').filter((l) => l.trim() !== '');
    let out = null;
    try { out = JSON.parse(lines[lines.length - 1]); } catch { out = null; }
    if (r.status !== 0 || out === null || typeof out !== 'object') {
      return ['the code index addon and the logic addon could not be checked from ' + versionDir + ' (exit ' + r.status + '): ' + String(r.stderr ?? '').slice(-300)];
    }
    const problems = [];
    if (out.index !== 'ok') problems.push('the code index addon does not load from ' + versionDir + ': ' + out.index);
    if (out.logic !== 'ok') problems.push('the logic addon does not answer from ' + versionDir + ': ' + out.logic);
    return problems;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export class ReleaseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReleaseError';
    this.code = code;
  }
}

export function platformKey(platform = process.platform, arch = process.arch) {
  const key = platform + '-' + arch;
  if (!PLATFORMS.includes(key)) throw new ReleaseError('UNSUPPORTED', 'no scarloop release for ' + key);
  return key;
}

export const artifactName = (version, key) => 'scarloop-' + version + '-' + key + '.tar.gz';

export function parseManifest(text) {
  let m;
  try { m = JSON.parse(text); } catch { throw new ReleaseError('BAD_MANIFEST', 'the release manifest is not JSON'); }
  if (m?.schema !== MANIFEST_SCHEMA || typeof m.version !== 'string' || !SEMVER.test(m.version) || typeof m.artifacts !== 'object' || m.artifacts === null) {
    throw new ReleaseError('BAD_MANIFEST', 'the release manifest is not a ' + MANIFEST_SCHEMA + ' manifest');
  }
  for (const [key, a] of Object.entries(m.artifacts)) {
    if (!PLATFORMS.includes(key) || a?.file !== artifactName(m.version, key) || !ARTIFACT_NAME.test(a.file)
      || typeof a.sha256 !== 'string' || !HEX64.test(a.sha256) || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || a.bytes > MAX_ARTIFACT_BYTES) {
      throw new ReleaseError('BAD_MANIFEST', 'the release manifest has a malformed artifact (' + String(key).slice(0, 40) + ')');
    }
  }
  return { schema: m.schema, version: m.version, artifacts: m.artifacts };
}

// Semver order on major.minor.patch; a pre-release sorts before its release (pre-release labels compare as text).
export function compareVersions(a, b) {
  const pa = SEMVER.exec(a); const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new ReleaseError('BAD_VERSION', 'not a version: ' + String(pa ? b : a).slice(0, 40));
  for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
  if (pa[4] === pb[4]) return 0;
  if (pa[4] === undefined) return 1;
  if (pb[4] === undefined) return -1;
  return pa[4] < pb[4] ? -1 : 1;
}

export function sha256File(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

// https:// origins, file:// URLs and local folders. Anything else (plain http included) is refused: the checksum
// comes from the same origin as the tarball, so an unauthenticated transport would let one attacker change both.
export function sourceKind(source) {
  if (typeof source !== 'string' || source === '') throw new ReleaseError('NO_SOURCE', 'no release source');
  if (source.startsWith('https://')) return 'https';
  if (source.startsWith('file://')) return 'file';
  if (/^[a-z][a-z0-9+.-]*:/i.test(source)) throw new ReleaseError('BAD_SOURCE', 'a release source must be https://, file:// or a folder');
  return 'folder';
}

function localPath(source, name) {
  const base = sourceKind(source) === 'file' ? fileURLToPath(source) : source;
  return join(base, name);
}

/** Copies or downloads one release file to `dest`, refusing anything over maxBytes. */
export async function fetchReleaseFile(source, name, dest, { fetch = globalThis.fetch, maxBytes = MAX_ARTIFACT_BYTES } = {}) {
  if (sourceKind(source) !== 'https') {
    const from = localPath(source, name);
    let st;
    try { st = statSync(from); } catch { throw new ReleaseError('FETCH', 'the release has no ' + name); }
    if (!st.isFile() || st.size > maxBytes) throw new ReleaseError('FETCH', 'the release file ' + name + ' is not a file under ' + maxBytes + ' bytes');
    copyFileSync(from, dest);
    return;
  }
  const url = new URL(name, source.endsWith('/') ? source : source + '/');
  let res;
  try { res = await fetch(url, { redirect: 'follow' }); } catch { throw new ReleaseError('FETCH', 'could not reach the release source'); }
  if (!res.ok) throw new ReleaseError('FETCH', 'the release source answered ' + res.status + ' for ' + name);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > maxBytes) throw new ReleaseError('FETCH', 'the release file ' + name + ' is over ' + maxBytes + ' bytes');
  writeFileSync(dest, body);
}

/** Lists then extracts a tarball whose checksum was already checked. Absolute or `..` paths and links are refused. */
export function extractTarball(tarball, stage) {
  const list = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (list.status !== 0) throw new ReleaseError('BAD_ARCHIVE', 'the release archive cannot be read');
  for (const entry of list.stdout.split('\n').filter(Boolean)) {
    if (isAbsolute(entry) || /(^|\/)\.\.(\/|$)/.test(entry)) throw new ReleaseError('BAD_ARCHIVE', 'the release archive has a path outside its folder');
  }
  const x = spawnSync('tar', ['-xzf', tarball, '-C', stage], { encoding: 'utf8' });
  if (x.status !== 0) throw new ReleaseError('BAD_ARCHIVE', 'the release archive did not extract');
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) throw new ReleaseError('BAD_ARCHIVE', 'the release archive holds a link');
      if (e.isDirectory()) walk(p);
    }
  };
  walk(stage);
}

/** A sandbox binary answers an empty request with its own bad_request result; it runs nothing to do so. */
export function probeSandbox(binary) {
  const r = spawnSync(binary, [], { input: '{}', encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0) return false;
  try {
    const v = parseResult(r.stdout.trim());
    return v.ok === false && v.error?.code === 'bad_request';
  } catch {
    return false;
  }
}

/** A staged version must be the version it claims, carry the sandbox, and its bundled gate must load on its own. */
export function checkStage(stage, version) {
  let pkg;
  try { pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8')); } catch { throw new ReleaseError('BAD_RELEASE', 'the release has no package.json'); }
  if (pkg.version !== version) throw new ReleaseError('BAD_RELEASE', 'the release says ' + String(pkg.version).slice(0, 40) + ' but the manifest says ' + version);
  for (const f of ['bin/scarloop.mjs', 'dist/runtime.mjs', 'src/cli.mjs']) {
    if (!existsSync(join(stage, f))) throw new ReleaseError('BAD_RELEASE', 'the release has no ' + f);
  }
  // The agent router (agent-route.mjs, agent-size.mjs) reads its pinned tables from knowledge/router/ at run time:
  // pins.json and every table it names must be in the release.
  let routerPins;
  try { routerPins = JSON.parse(readFileSync(join(stage, ROUTER_PINS), 'utf8')); } catch { throw new ReleaseError('BAD_RELEASE', 'the release has no ' + ROUTER_PINS); }
  for (const name of Object.keys(routerPins ?? {})) {
    if (!existsSync(join(stage, ROUTER_KNOWLEDGE, name))) throw new ReleaseError('BAD_RELEASE', 'the release has no ' + ROUTER_KNOWLEDGE + '/' + name);
  }
  if (!probeSandbox(join(stage, 'bin', 'scarloop-sandbox'))) throw new ReleaseError('BAD_RELEASE', 'the release has no working sandbox runner (bin/scarloop-sandbox)');
  for (const f of nativeFiles()) {
    if (!existsSync(join(stage, f))) throw new ReleaseError('BAD_RELEASE', 'the release has no ' + f + ' (build it: ' + nativeBuild(f) + ', or scripts/release.mjs --cargo)');
  }
  if (!existsSync(join(stage, NATIVE_MANIFEST))) throw new ReleaseError('BAD_RELEASE', 'the release has no ' + NATIVE_MANIFEST + ' (build it with scripts/release.mjs)');
  const shipped = verifyShipped(stage);
  if (shipped.length) throw new ReleaseError('BAD_RELEASE', 'the release is refused: ' + shipped.join('; '));
  const env = { ...process.env };
  delete env.NODE_PATH;
  const load = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./dist/runtime.mjs')"], { cwd: stage, env, encoding: 'utf8', timeout: 60_000 });
  if (load.status !== 0) throw new ReleaseError('BAD_RELEASE', 'the release harness runtime does not load');
  const natives = probeNatives(stage);
  if (natives.length) throw new ReleaseError('BAD_RELEASE', 'the release is refused: ' + natives.join('; '));
}

/**
 * Builds a release stage from the package at `root`: the package files, its runtime dependencies, the sandbox runner
 * and the Rust addons from `crates`, then checks it. Missing addons are refused before anything is copied.
 */
export function stageRelease({ root, sandbox, crates }) {
  root = resolve(root);
  crates = resolve(crates);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const f of nativeFiles()) {
    const src = join(crates, f.slice('crates/'.length));
    if (!existsSync(src)) throw new ReleaseError('BAD_RELEASE', 'no ' + src + ' to ship as ' + f + ': build it with ' + nativeBuild(f) + ' (or scripts/release.mjs --cargo)');
  }
  const stage = mkdtempSync(join(tmpdir(), 'scarloop-release-'));
  try {
    for (const part of [...pkg.files, 'package.json']) cpSync(join(root, part), join(stage, part), { recursive: true, dereference: true });
    const deps = spawnSync(process.execPath, [join(root, 'scripts', 'stage-deps.mjs'), root, stage], { stdio: 'inherit' });
    if (deps.status !== 0) throw new ReleaseError('BAD_RELEASE', 'the runtime dependencies could not be staged');
    copyFileSync(sandbox, join(stage, 'bin', 'scarloop-sandbox'));
    chmodSync(join(stage, 'bin', 'scarloop-sandbox'), 0o755);
    for (const f of nativeFiles()) {
      mkdirSync(dirname(join(stage, f)), { recursive: true });
      copyFileSync(join(crates, f.slice('crates/'.length)), join(stage, f));
    }
    writeNativeManifest(stage);
    checkStage(stage, pkg.version);
    return stage;
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

function sameTree(a, b) {
  const list = (root) => {
    const out = [];
    const walk = (dir, rel) => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
        const p = join(dir, e.name); const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) walk(p, r);
        else out.push(r + ':' + (e.isSymbolicLink() ? 'link:' + readlinkSync(p) : sha256File(p)));
      }
    };
    walk(root, '');
    return out.join('\n');
  };
  return list(a) === list(b);
}

// Replaces `link` by renaming a fresh temporary link onto it (one rename: a reader sees the old or the new link).
function swapLink(link, target) {
  const tmp = join(dirname(link), '.' + randomBytes(6).toString('hex') + '.link');
  symlinkSync(target, tmp);
  renameSync(tmp, link);
}

const readLinkOrNull = (p) => { try { return readlinkSync(p); } catch { return null; } };

export function readInstalled(home) {
  try {
    const v = JSON.parse(readFileSync(join(home, INSTALLED_FILE), 'utf8'));
    return v?.schema === INSTALLED_SCHEMA ? v : null;
  } catch {
    return null;
  }
}

/** What the install must look like from the outside; returns the reasons it does not (empty = confirmed). */
export function readBack({ prefix, binDir, version }) {
  const problems = [];
  if (readLinkOrNull(join(prefix, 'current')) !== join('versions', version)) problems.push('current does not name ' + version);
  const launcher = join(prefix, 'bin', 'scarloop');
  const env = { ...process.env, SCARLOOP_HOME: prefix };
  delete env.NODE_PATH;
  const run = spawnSync(process.execPath, [launcher, '--version'], { encoding: 'utf8', env, timeout: 30_000 });
  if (run.status !== 0 || run.stdout !== version + '\n') problems.push('the launcher does not print ' + version);
  const runner = join(prefix, 'bin', 'scarloop-sandbox');
  const expected = join(prefix, 'versions', version, 'bin', 'scarloop-sandbox');
  if (!existsSync(runner)) problems.push('the CLI does not find the sandbox in ' + join(prefix, 'bin'));
  else {
    let same = false;
    try { same = realpathSync(runner) === realpathSync(expected); } catch { same = false; }
    if (!same) problems.push('the sandbox in ' + join(prefix, 'bin') + ' is not the one of ' + version);
    else if (!probeSandbox(runner)) problems.push('the installed sandbox does not answer');
  }
  for (const p of verifyShipped(join(prefix, 'versions', version))) problems.push('the installed version: ' + p);
  for (const p of probeNatives(join(prefix, 'versions', version))) problems.push('the installed CLI: ' + p);
  if (binDir) {
    let ok = false;
    try { ok = realpathSync(join(binDir, 'scarloop')) === realpathSync(join(prefix, 'versions', version, 'bin', 'scarloop.mjs')); } catch { ok = false; }
    if (!ok) problems.push('the launcher in ' + binDir + ' does not reach ' + version);
  }
  return problems;
}

/**
 * Moves a checked stage into <prefix>/versions/<version>, swaps `current`, links <prefix>/bin and the launcher, then
 * reads the install back. Every failure before the swap leaves the previous install untouched; a read-back failure
 * after it puts the previous `current` (and a replaced version folder) back.
 */
export function finalizeInstall({ prefix, binDir = null, stage, version, sha256, source, force = false, now = () => new Date() }) {
  prefix = resolve(prefix);
  if (!SEMVER.test(version) || !HEX64.test(sha256 ?? '')) throw new ReleaseError('USAGE', 'finalize needs a version and a sha256');
  const dest = join(prefix, 'versions', version);
  try {
    checkStage(stage, version);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  let created = false;
  let replaced = null;
  if (existsSync(dest)) {
    if (sameTree(stage, dest)) rmSync(stage, { recursive: true, force: true });
    else if (!force) {
      rmSync(stage, { recursive: true, force: true });
      throw new ReleaseError('INSTALL_CONFLICT', dest + ' already exists with different content; refusing to overwrite (scarloop update --force replaces it)');
    } else {
      replaced = dest + '.old-' + randomBytes(4).toString('hex');
      renameSync(dest, replaced);
      renameSync(stage, dest);
    }
  } else {
    renameSync(stage, dest);
    created = true;
  }
  const previous = readLinkOrNull(join(prefix, 'current'));
  const bin = join(prefix, 'bin');
  mkdirSync(bin, { recursive: true });
  swapLink(join(prefix, 'current'), join('versions', version));
  swapLink(join(bin, 'scarloop-sandbox'), join('..', 'current', 'bin', 'scarloop-sandbox'));
  swapLink(join(bin, 'scarloop'), join('..', 'current', 'bin', 'scarloop.mjs'));
  if (binDir) {
    mkdirSync(binDir, { recursive: true });
    swapLink(join(binDir, 'scarloop'), join(prefix, 'current', 'bin', 'scarloop.mjs'));
  }
  const problems = readBack({ prefix, binDir, version });
  if (problems.length) {
    if (previous) swapLink(join(prefix, 'current'), previous);
    else rmSync(join(prefix, 'current'), { force: true });
    if (replaced) { rmSync(dest, { recursive: true, force: true }); renameSync(replaced, dest); }
    else if (created) rmSync(dest, { recursive: true, force: true });
    throw new ReleaseError('READBACK', 'the install did not read back (' + problems.join('; ') + '); ' + (previous ? 'the previous version is current again' : 'nothing is installed'));
  }
  if (replaced) rmSync(replaced, { recursive: true, force: true });
  const record = {
    schema: INSTALLED_SCHEMA, version, sha256, source, binDir: binDir ? resolve(binDir) : null,
    sandboxSha256: sha256File(join(dest, 'bin', 'scarloop-sandbox')), at: now().toISOString(),
  };
  const file = join(prefix, INSTALLED_FILE);
  const tmp = file + '.' + randomBytes(4).toString('hex');
  writeFileSync(tmp, JSON.stringify(record, null, 1) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  const back = readInstalled(prefix);
  if (back?.version !== version || back.sha256 !== sha256) throw new ReleaseError('READBACK', 'the install record did not read back');
  return { version, sha256, sandboxSha256: record.sandboxSha256, previous: previous ? previous.replace(/^versions\//, '') : null };
}

/**
 * `scarloop update [--force]`: the newest release from the source the install came from (or SCARLOOP_RELEASE_URL).
 * Same version: nothing to do (--force reinstalls it). An older release is refused (--force allows it).
 * The tarball is checked against the manifest before it is opened; the install itself is finalized by the NEW
 * release's own code (as install.sh does), so a release that changes its layout installs itself.
 */
export async function update({ home, version, env = process.env, fetch = globalThis.fetch, force = false, platform = process.platform, arch = process.arch }) {
  home = resolve(home);
  const installed = readInstalled(home);
  const source = env.SCARLOOP_RELEASE_URL || installed?.source;
  if (!source) throw new ReleaseError('NO_SOURCE', 'no release source: set SCARLOOP_RELEASE_URL (https://, file:// or a folder) or install with install.sh');
  sourceKind(source);
  const versions = join(home, 'versions');
  mkdirSync(versions, { recursive: true });
  const dl = mkdtempSync(join(versions, '.dl-'));
  let stage = null;
  try {
    await fetchReleaseFile(source, MANIFEST_FILE, join(dl, MANIFEST_FILE), { fetch, maxBytes: MAX_MANIFEST_BYTES });
    const manifest = parseManifest(readFileSync(join(dl, MANIFEST_FILE), 'utf8'));
    const key = platformKey(platform, arch);
    const art = manifest.artifacts[key];
    if (!art) throw new ReleaseError('NO_ARTIFACT', 'release ' + manifest.version + ' has nothing for ' + key);
    const order = compareVersions(manifest.version, version);
    if (order === 0 && !force) return { state: 'UP_TO_DATE', version };
    if (order < 0 && !force) throw new ReleaseError('DOWNGRADE', 'the release (' + manifest.version + ') is older than this scarloop (' + version + '); scarloop update --force installs it');
    const tarball = join(dl, art.file);
    await fetchReleaseFile(source, art.file, tarball, { fetch, maxBytes: art.bytes });
    const got = sha256File(tarball);
    if (got !== art.sha256) throw new ReleaseError('CHECKSUM', 'checksum mismatch for ' + art.file + ' (expected ' + art.sha256 + ', got ' + got + '); nothing changed');
    stage = mkdtempSync(join(versions, '.stage-'));
    extractTarball(tarball, stage);
    const args = ['finalize', '--prefix', home, '--stage', stage, '--version', manifest.version, '--sha256', art.sha256, '--source', source];
    if (installed?.binDir) args.push('--bin-dir', installed.binDir);
    if (force) args.push('--force');
    const run = spawnSync(process.execPath, [join(stage, 'src', 'release.mjs'), ...args], { encoding: 'utf8', timeout: 5 * 60_000 });
    let out = null;
    try { out = JSON.parse(run.stdout.trim().split('\n').pop()); } catch { out = null; }
    if (run.status !== 0 || out?.ok !== true) {
      throw new ReleaseError(out?.code ?? 'FINALIZE', out?.message ?? 'the new release could not install itself');
    }
    return { state: 'VERIFIED', version: manifest.version, from: version, sha256: art.sha256 };
  } finally {
    rmSync(dl, { recursive: true, force: true });
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

/** The Homebrew formula for one release: the committed template with each platform's URL and SHA-256 filled in. */
export function renderFormula(template, { version, artifacts, baseUrl }) {
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  let out = template.replaceAll('@@VERSION@@', version);
  for (const key of PLATFORMS) {
    const a = artifacts[key];
    // A platform this release has no build for keeps no url line: brew refuses it rather than fetching a wrong file.
    out = a
      ? out.replaceAll('@@URL:' + key + '@@', base + a.file).replaceAll('@@SHA256:' + key + '@@', a.sha256)
      : out.split('\n').filter((l) => !l.includes(':' + key + '@@')).join('\n');
  }
  if (out.includes('@@')) throw new ReleaseError('BAD_TEMPLATE', 'the formula template has a placeholder left');
  return out;
}

// `node src/release.mjs finalize ...`: run by install.sh and by `scarloop update` from the verified, extracted release.
// Prints one JSON line; exit 0 only when the install read back.
// The path is compared after realpath: /tmp is a link to /private/tmp on macOS, and import.meta.url is the real path.
const isMain = () => { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (process.argv[1] && isMain()) {
  const [cmd, ...rest] = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--force') opts.force = true;
    else if (rest[i].startsWith('--') && rest[i + 1] !== undefined) opts[rest[i].slice(2)] = rest[++i];
  }
  let code = 1;
  try {
    if (cmd !== 'finalize' || !opts.prefix || !opts.stage) throw new ReleaseError('USAGE', 'usage: release.mjs finalize --prefix DIR --stage DIR --version V --sha256 HEX --source SRC [--bin-dir DIR] [--force]');
    const r = finalizeInstall({ prefix: opts.prefix, binDir: opts['bin-dir'] ?? null, stage: opts.stage, version: opts.version, sha256: opts.sha256, source: opts.source ?? null, force: Boolean(opts.force) });
    process.stdout.write(JSON.stringify({ ok: true, ...r }) + '\n');
    code = 0;
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, code: error.code ?? 'ERROR', message: String(error.message).slice(0, 500) }) + '\n');
  }
  process.exitCode = code;
}
