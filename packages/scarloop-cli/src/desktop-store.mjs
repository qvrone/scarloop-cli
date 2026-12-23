// The desktop files on disk and the binary checks. Plain module, no bundle import.
//
// Layout: <scarloop home>/desktop/ (0700) holding config.json and rules/<sha256(app)[:32]>.json (each 0600, whatever the
// umask). Every write is atomic: a temp file in the same directory, write, fsync, rename, fsync of the directory, so a
// crash between steps leaves the old file whole and no temp file behind. The folder is outside every project, so the
// agent's own file tools cannot reach it.
//
// Every read is checked against the signed audit: `signedDigest(key)` (rebuilt by the harness from the verified chain,
// design 2.7) must equal the sha256 of the file bytes, else RULES_NOT_SIGNED / CONFIG_NOT_SIGNED. key is the first 12
// hex of sha256(app) for a rules file, and the word `config` for config.json. Nothing is cached: every call reads disk.
//
// The rules shape mirrors the library's `rulesBodySchema` (libs/agent-runtime/src/computer-use/desktop-rules-shape.ts),
// which the CLI can only reach through dist/runtime.mjs; the harness wiring (U3c) may pass the library schema as
// `rulesSchema` (anything with `safeParse`), which then runs IN ADDITION to the local check, never instead of it.
import { createHash, randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeniedApp } from './desktop-deny.mjs';

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
export const CONFIG_KEY = 'config';
/** The only places `desktop enable` looks for the binary (design 2.1, R4-M4): `bin` is not a setting. */
export const AGENT_DESKTOP_PATHS = Object.freeze(['/opt/homebrew/bin/agent-desktop', '/usr/local/bin/agent-desktop']);
export const CONFIG_KEYS = Object.freeze(['v', 'enabled', 'workspaceId', 'binPath', 'binSha256', 'hostApp']);
export const RULES_KEYS = Object.freeze(['v', 'workspaceId', 'app', 'at', 'rules']);
const MAX_ELEMENT_NAMES = 500;
const MAX_ELEMENT_LEN = 256;
const MAX_APP_LEN = 100;
const HEX64 = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
/** Rules file name: the first 32 hex of sha256(app). */
export const appFileId = (app) => sha256Hex(String(app)).slice(0, 32);
/** Key of the signed rule-change line (ruleId `ask_or_act.rules_<op>:<key>`): the first 12 hex of sha256(app). */
export const appKey = (app) => sha256Hex(String(app)).slice(0, 12);

export class DesktopStoreError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DesktopStoreError';
    this.code = code;
  }
}
const fail = (code, detail) => { throw new DesktopStoreError(code, detail); };

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

/** The library's appSchema, mirrored: 1..100, trimmed, no control character. Returns a problem or null. */
export function appProblem(app) {
  if (typeof app !== 'string' || app.length < 1 || app.length > MAX_APP_LEN) return 'app name must be 1 to 100 characters';
  if (app !== app.trim() || CONTROL.test(app)) return 'app name is not trimmed or has a control character';
  return null;
}

/** The config shape (design 2.1): exactly {v:1, enabled, workspaceId, binPath, binSha256, hostApp}; no `bin`. */
export function configProblem(c) {
  if (!isPlainObject(c)) return 'config is not an object';
  if (!exactKeys(c, CONFIG_KEYS)) return 'config keys must be exactly ' + CONFIG_KEYS.join(', ');
  if (c.v !== 1) return 'config version must be 1';
  if (typeof c.enabled !== 'boolean') return 'enabled must be true or false';
  if (typeof c.workspaceId !== 'string' || c.workspaceId === '' || c.workspaceId.length > 200) return 'workspaceId must be a non-empty string';
  if (c.hostApp !== null && appProblem(c.hostApp)) return 'hostApp must be null or an app name';
  if (c.enabled) {
    if (typeof c.binPath !== 'string' || !c.binPath.startsWith('/')) return 'an enabled config needs an absolute binPath';
    if (typeof c.binSha256 !== 'string' || !HEX64.test(c.binSha256)) return 'an enabled config needs binSha256 (64 lower-case hex)';
  } else {
    if (c.binPath !== null && (typeof c.binPath !== 'string' || !c.binPath.startsWith('/'))) return 'binPath must be null or absolute';
    if (c.binSha256 !== null && (typeof c.binSha256 !== 'string' || !HEX64.test(c.binSha256))) return 'binSha256 must be null or 64 hex';
  }
  return null;
}

/**
 * The rules file shape (design 2.1): {v:1, workspaceId, app, at, rules:{actionClasses:[], allowedElementNames:[...]}}.
 * Stricter than the library schema on purpose: actionClasses must be EMPTY (R4-B3) and the allowed-names list must be
 * present and non-empty (an empty list is unreadable here, unlike the SDK).
 */
export function rulesProblem(v, rulesSchema) {
  if (!isPlainObject(v)) return 'rules file is not an object';
  if (!exactKeys(v, RULES_KEYS)) return 'rules file keys must be exactly ' + RULES_KEYS.join(', ');
  if (v.v !== 1) return 'rules file version must be 1';
  if (typeof v.workspaceId !== 'string' || v.workspaceId === '') return 'workspaceId must be a non-empty string';
  const ap = appProblem(v.app);
  if (ap) return ap;
  if (typeof v.at !== 'string' || v.at === '') return 'at must be a time string';
  const r = v.rules;
  if (!isPlainObject(r)) return 'rules must be an object';
  if (!exactKeys(r, ['actionClasses', 'allowedElementNames'])) return 'rules keys must be exactly actionClasses, allowedElementNames';
  if (!Array.isArray(r.actionClasses)) return 'actionClasses must be a list';
  if (r.actionClasses.length !== 0) return 'actionClasses must be empty in this slice';
  const names = r.allowedElementNames;
  if (!Array.isArray(names)) return 'allowedElementNames must be a list';
  if (names.length === 0) return 'allowedElementNames is empty';
  if (names.length > MAX_ELEMENT_NAMES) return 'allowedElementNames holds more than 500 names';
  if (!names.every((n) => typeof n === 'string' && n.length >= 1 && n.length <= MAX_ELEMENT_LEN)) return 'every allowed element name must be 1 to 256 characters';
  if (rulesSchema && typeof rulesSchema.safeParse === 'function' && !rulesSchema.safeParse(r).success) return 'the shared rules schema refuses this body';
  return null;
}

const DEFAULT_FS = {
  openSync: nodeFs.openSync, writeSync: nodeFs.writeSync, fsyncSync: nodeFs.fsyncSync, closeSync: nodeFs.closeSync,
  renameSync: nodeFs.renameSync, rmSync: nodeFs.rmSync, readFileSync: nodeFs.readFileSync, mkdirSync: nodeFs.mkdirSync,
  chmodSync: nodeFs.chmodSync, existsSync: nodeFs.existsSync, lstatSync: nodeFs.lstatSync, readdirSync: nodeFs.readdirSync,
};

/**
 * The desktop files of one scarloop home.
 * @param {object} o
 * @param {string} o.home  the scarloop home
 * @param {(key: string) => string | undefined} o.signedDigest  latest signed readbackDigest per key (design 2.7)
 * @param {object} [o.fs]  node:fs functions to replace (tests inject failures)
 * @param {{safeParse: Function}} [o.rulesSchema]  the library rules schema, checked in addition to the local shape
 * @param {() => number} [o.now]  epoch ms for the `at` field
 */
export function desktopStore({ home, signedDigest, fs: fsHooks, rulesSchema, now = () => Date.now() } = {}) {
  if (typeof home !== 'string' || home === '') throw new Error('desktopStore needs a home');
  if (typeof signedDigest !== 'function') throw new Error('desktopStore needs a signedDigest getter');
  const fs = { ...DEFAULT_FS, ...(fsHooks ?? {}) };
  const dir = join(home, 'desktop');
  const configFile = join(dir, 'config.json');
  const rulesDir = join(dir, 'rules');
  const rulesFile = (app) => join(rulesDir, appFileId(app) + '.json');

  /** One directory level, 0700 whatever the umask; a symlink or a non-directory in its place is refused. */
  const ensureOne = (path) => {
    if (!fs.existsSync(path)) {
      try { fs.mkdirSync(path, { mode: DIR_MODE }); } catch (e) { if (e?.code !== 'EEXIST') throw e; }
    }
    const st = fs.lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) fail('DESKTOP_DIR_UNSAFE', 'not a plain directory');
    fs.chmodSync(path, DIR_MODE);
  };
  const ensureDir = (target = dir) => {
    fs.mkdirSync(home, { recursive: true, mode: DIR_MODE });
    ensureOne(dir);
    if (target !== dir) ensureOne(target);
  };
  const fsyncDir = (path) => {
    const fd = fs.openSync(path, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };

  /** Writes bytes atomically and returns the sha256 of the bytes read back (which must equal what was written). */
  const atomicWrite = (file, bytes) => {
    const folder = dirname(file);
    ensureDir(folder);
    const tmp = join(folder, '.' + basename(file) + '.' + randomBytes(6).toString('hex') + '.tmp');
    try {
      const fd = fs.openSync(tmp, 'wx', FILE_MODE);
      try {
        fs.chmodSync(tmp, FILE_MODE);
        fs.writeSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* the original error is the one that matters */ }
      throw e;
    }
    fsyncDir(folder);
    const back = fs.readFileSync(file);
    if (!Buffer.from(back).equals(Buffer.from(bytes))) fail('DESKTOP_WRITE_MISMATCH', 'the file did not read back as written');
    return sha256Hex(back);
  };

  /** The signed-digest compare: the file's bytes must hash to the latest signed readbackDigest for its key. */
  const requireSigned = (key, bytes, code) => {
    const expected = signedDigest(key);
    const actual = sha256Hex(bytes);
    if (typeof expected !== 'string' || expected.replace(/^sha256:/, '') !== actual) fail(code, 'the file does not match the latest signed change');
  };

  const readBytes = (file) => {
    try { return fs.readFileSync(file); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
  };

  return {
    dir, configFile, rulesDir, rulesFile, ensureDir, atomicWrite,

    /** Writes config.json (shape checked first; nothing written on a bad shape). Returns { digest }. */
    writeConfig(config) {
      const p = configProblem(config);
      if (p) fail('CONFIG_UNREADABLE', p);
      const bytes = Buffer.from(JSON.stringify(config, null, 2) + '\n');
      return { digest: atomicWrite(configFile, bytes) };
    },

    /**
     * Reads config.json on every call, strictly. Order: absent -> DESKTOP_DISABLED; not the signed bytes ->
     * CONFIG_NOT_SIGNED (nothing in an unsigned file is believed); unparsable or wrong shape -> CONFIG_UNREADABLE;
     * enabled:false -> DESKTOP_DISABLED; another workspace -> DESKTOP_WORKSPACE_MISMATCH. Returns the config.
     */
    readConfig({ workspaceId } = {}) {
      const bytes = readBytes(configFile);
      if (bytes === null) fail('DESKTOP_DISABLED', 'desktop control is not enabled');
      requireSigned(CONFIG_KEY, bytes, 'CONFIG_NOT_SIGNED');
      let c;
      try { c = JSON.parse(bytes.toString('utf8')); } catch { fail('CONFIG_UNREADABLE', 'config.json is not JSON'); }
      const p = configProblem(c);
      if (p) fail('CONFIG_UNREADABLE', p);
      if (!c.enabled) fail('DESKTOP_DISABLED', 'desktop control is turned off');
      if (typeof workspaceId !== 'string' || c.workspaceId !== workspaceId) fail('DESKTOP_WORKSPACE_MISMATCH', 'desktop control was enabled for another workspace');
      return c;
    },

    /**
     * Writes one app's rules (the person's list of element names). Refused, nothing written: a bad app name, a
     * deny-listed app, an empty or invalid list. Returns { digest, key, file }.
     */
    writeRules({ app, workspaceId, allowedElementNames }) {
      const ap = appProblem(app);
      if (ap) fail('POLICY_UNREADABLE', ap);
      if (isDeniedApp(app)) fail('DESKTOP_APP_DENIED', 'this app is on the deny-list');
      const body = {
        v: 1, workspaceId, app, at: new Date(now()).toISOString(),
        rules: { actionClasses: [], allowedElementNames: Array.isArray(allowedElementNames) ? [...allowedElementNames] : allowedElementNames },
      };
      const p = rulesProblem(body, rulesSchema);
      if (p) fail('POLICY_UNREADABLE', p);
      const file = rulesFile(app);
      return { digest: atomicWrite(file, Buffer.from(JSON.stringify(body, null, 2) + '\n')), key: appKey(app), file };
    },

    /**
     * Reads one app's rules on every call. Absent -> POLICY_UNREADABLE; bytes not the signed ones -> RULES_NOT_SIGNED;
     * unparsable, wrong shape, non-empty actionClasses, empty names, another app or workspace -> POLICY_UNREADABLE.
     * Returns the rules body { actionClasses: [], allowedElementNames }.
     */
    readRules({ app, workspaceId }) {
      const ap = appProblem(app);
      if (ap) fail('POLICY_UNREADABLE', ap);
      const bytes = readBytes(rulesFile(app));
      if (bytes === null) fail('POLICY_UNREADABLE', 'no rules for this app');
      requireSigned(appKey(app), bytes, 'RULES_NOT_SIGNED');
      let v;
      try { v = JSON.parse(bytes.toString('utf8')); } catch { fail('POLICY_UNREADABLE', 'the rules file is not JSON'); }
      const p = rulesProblem(v, rulesSchema);
      if (p) fail('POLICY_UNREADABLE', p);
      if (v.app !== app || v.workspaceId !== workspaceId) fail('POLICY_UNREADABLE', 'the rules file belongs to another app or workspace');
      return { actionClasses: [], allowedElementNames: [...v.rules.allowedElementNames] };
    },

    /** Removes one app's rules. Returns { digest: sha256 of the empty string, key, existed }. */
    forget(app) {
      const ap = appProblem(app);
      if (ap) fail('POLICY_UNREADABLE', ap);
      const file = rulesFile(app);
      const existed = fs.existsSync(file);
      fs.rmSync(file, { force: true });
      if (fs.existsSync(rulesDir)) fsyncDir(rulesDir);
      return { digest: sha256Hex(''), key: appKey(app), existed };
    },

    /** Every rules file, for `desktop status`: { app, file, signed }. A file that does not parse is listed with app null. */
    list() {
      let names;
      try { names = fs.readdirSync(rulesDir); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
      return names.filter((n) => /^[0-9a-f]{32}\.json$/.test(n)).sort().map((n) => {
        const file = join(rulesDir, n);
        const bytes = readBytes(file);
        let app = null;
        try { const v = JSON.parse(bytes.toString('utf8')); if (typeof v?.app === 'string' && appFileId(v.app) + '.json' === n) app = v.app; } catch { /* listed, unreadable */ }
        const signed = app !== null && bytes !== null && signedDigest(appKey(app))?.replace(/^sha256:/, '') === sha256Hex(bytes);
        return { app, file, signed };
      });
    },
  };
}

// ---- the binary (design 2.1, R4-M4) -------------------------------------------------------------------------------

const DEFAULT_BIN_FS = {
  exists: (p) => nodeFs.existsSync(p),
  realpath: (p) => nodeFs.realpathSync(p),
  stat: (p) => nodeFs.statSync(p),
  readFile: (p) => nodeFs.readFileSync(p),
};

/**
 * The file and every directory above it: the file is a regular file, not writable by group or others; it and every
 * directory up to `/` are owned by `uid` or root, and no directory is writable by others (group-writable directories
 * are allowed: Homebrew's Cellar is drwxrwxr-x group admin; the pinned sha256 is the real control). Returns a problem
 * or null.
 */
function binaryProblem(real, { stat, uid }) {
  let st;
  try { st = stat(real); } catch { return 'the binary cannot be read'; }
  if (!st.isFile()) return 'the binary is not a regular file';
  if ((st.mode & 0o022) !== 0) return 'the binary is writable by group or others';
  if (st.uid !== uid && st.uid !== 0) return 'the binary is owned by another user';
  let d = dirname(real);
  for (let i = 0; i < 64; i += 1) {
    let ds;
    try { ds = stat(d); } catch { return 'a directory above the binary cannot be read'; }
    if (!ds.isDirectory()) return 'a path above the binary is not a directory';
    if ((ds.mode & 0o002) !== 0) return 'a directory above the binary is writable by others';
    if (ds.uid !== uid && ds.uid !== 0) return 'a directory above the binary is owned by another user';
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return 'the path above the binary is too deep';
}

const binHooks = (hooks) => {
  const h = { ...DEFAULT_BIN_FS, ...(hooks ?? {}) };
  const uid = hooks?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  return { ...h, uid };
};

/**
 * `desktop enable`'s search: the first of AGENT_DESKTOP_PATHS that exists, taken through realpath and checked
 * (binaryProblem). Returns { binPath: the realpath, binSha256 }. None found: DESKTOP_BINARY_MISSING. The first one
 * found fails a check: DESKTOP_BINARY_UNSAFE (no fallback to the next path).
 * @param {{exists?, realpath?, stat?, readFile?, uid?}} [hooks]
 */
export function findBinary(hooks) {
  const h = binHooks(hooks);
  for (const candidate of AGENT_DESKTOP_PATHS) {
    if (!h.exists(candidate)) continue;
    let real;
    try { real = h.realpath(candidate); } catch { fail('DESKTOP_BINARY_UNSAFE', 'the binary path does not resolve'); }
    const p = binaryProblem(real, h);
    if (p) fail('DESKTOP_BINARY_UNSAFE', p);
    return { binPath: real, binSha256: sha256Hex(h.readFile(real)) };
  }
  fail('DESKTOP_BINARY_MISSING', 'agent-desktop was not found at ' + AGENT_DESKTOP_PATHS.join(' or '));
}

/**
 * Re-verifies the binary a config names before a spawn: present (else DESKTOP_BINARY_MISSING), its realpath still
 * itself, the same mode and owner checks, the same sha256 (else DESKTOP_BINARY_CHANGED). Returns { binPath, binSha256 }.
 */
export function checkBinary(config, hooks) {
  const h = binHooks(hooks);
  const binPath = config?.binPath;
  if (typeof binPath !== 'string' || !binPath.startsWith('/') || !h.exists(binPath)) fail('DESKTOP_BINARY_MISSING', 'no binary at the enabled path');
  let real;
  try { real = h.realpath(binPath); } catch { fail('DESKTOP_BINARY_MISSING', 'the binary path does not resolve'); }
  if (real !== binPath) fail('DESKTOP_BINARY_CHANGED', 'the binary path now resolves elsewhere');
  const p = binaryProblem(real, h);
  if (p) fail('DESKTOP_BINARY_CHANGED', p);
  let digest;
  try { digest = sha256Hex(h.readFile(real)); } catch { fail('DESKTOP_BINARY_MISSING', 'the binary cannot be read'); }
  if (digest !== config.binSha256) fail('DESKTOP_BINARY_CHANGED', 'the binary is not the one enabled');
  return { binPath: real, binSha256: digest };
}
