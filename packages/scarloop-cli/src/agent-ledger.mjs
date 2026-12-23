// The router's own files: the router home, the guard that keeps it apart from the run folder, and the hash chain over
// the ledger and the task files. 3.10.1 (g) "The router home" and "The agent can write the router's files" rules 1 and
// 3, plus final-review minor N4 (lock file, half last line, ledger reset, a task file chained to its own content plus
// the ledger head). Node built-ins only. Time is injected (now()); no network, no process, no model.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const CHECK_CHAIN = true;
const GUARD_HOME = true;
const TAKE_LOCK = true;
const HALF_LINE_OK = true;

export const GENESIS_HASH = '0'.repeat(64);
export const LEDGER_FILE = 'ledger.jsonl';
export const LOCK_FILE = '.lock';
export const TASKS_DIR = 'tasks';
export const LOCK_STALE_MS = 30000;
export const LOCK_WAIT_MS = 2000;
export const LOCK_RETRY_MS = 2;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export class RouterHomeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RouterHomeError';
  }
}

export class RouterFilesChanged extends Error {
  constructor(file, line) {
    super(`the router's files were changed outside Scarloop (${file}, line ${line})`);
    this.name = 'RouterFilesChanged';
    this.file = file;
    this.line = line;
  }
}

export class RouterLockBusy extends Error {
  constructor() {
    super("another scarloop agents run is writing the router's files; try again");
    this.name = 'RouterLockBusy';
  }
}

// ---------------------------------------------------------------- the injected clock

// now omitted means the real clock; a returned number is epoch milliseconds; a returned Date is used as is.
function isoOf(now) {
  const t = (typeof now === 'function' ? now : Date.now)();
  return (t instanceof Date ? t : new Date(t)).toISOString();
}

// ---------------------------------------------------------------- hashing

export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    if (typeof value.toJSON === 'function') return canonicalJson(value.toJSON());
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== 'function')
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashLine(prevHash, body) {
  return createHash('sha256').update(prevHash + canonicalJson(body)).digest('hex');
}

// ---------------------------------------------------------------- the router home

export function routerHomeOf({ env = {}, scarloopHome } = {}) {
  const override = env.SCARLOOP_ROUTER_HOME;
  if (typeof override === 'string' && override !== '') return path.resolve(override);
  return path.join(scarloopHome, 'router');
}

export function routerHomeNote(home, env = {}) {
  const override = env.SCARLOOP_ROUTER_HOME;
  if (typeof override === 'string' && override !== '') return `router home: ${home} (override)`;
  return null;
}

// A path that does not exist yet is resolved through its nearest existing parent, the rest joined back.
function realOf(p, realpath) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return rest.length ? path.join(realpath(cur), ...rest) : realpath(cur);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isInsideOrEqual(outer, inner) {
  const rel = path.relative(outer, inner);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function assertHomeApart(home, folder, { realpath } = {}) {
  if (!GUARD_HOME) return;
  const rp = realpath || fs.realpathSync;
  const realHome = realOf(home, rp);
  const realFolder = realOf(folder, rp);
  if (isInsideOrEqual(realFolder, realHome)) {
    throw new RouterHomeError(`the router home ${realHome} is inside your run folder; move it`);
  }
  if (isInsideOrEqual(realHome, realFolder)) {
    throw new RouterHomeError(`the router home ${realHome} contains your run folder; move it`);
  }
}

// ---------------------------------------------------------------- the lock

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

function removeQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

export async function takeLock(home, deps = {}) {
  const lock = path.join(home, LOCK_FILE);
  const waitMs = deps.lockWaitMs ?? LOCK_WAIT_MS;
  const retryMs = deps.lockRetryMs ?? LOCK_RETRY_MS;
  const nowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const started = nowMs();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', FILE_MODE);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date(nowMs()).toISOString() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => removeQuiet(lock);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }
    let stale = false;
    try {
      stale = nowMs() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
      continue; // released between our open and stat: try again at once
    }
    if (stale) {
      removeQuiet(lock);
      continue;
    }
    if (nowMs() - started >= waitMs) throw new RouterLockBusy();
    await sleep(retryMs);
  }
}

async function lockFor(home, deps) {
  if (!TAKE_LOCK) return () => {};
  return takeLock(home, deps);
}

// ---------------------------------------------------------------- the ledger

function readLedgerFull(home) {
  const file = path.join(home, LEDGER_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { lines: [], head: GENESIS_HASH, halfLine: false, keepBytes: 0 };
    throw err;
  }
  const pieces = text.split('\n');
  if (pieces.length && pieces[pieces.length - 1] === '') pieces.pop();
  const lines = [];
  let prev = GENESIS_HASH;
  let halfLine = false;
  let keepBytes = 0;
  for (let i = 0; i < pieces.length; i += 1) {
    const n = i + 1;
    let parsed;
    try {
      parsed = JSON.parse(pieces[i]);
    } catch {
      parsed = undefined;
    }
    const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    if (!isObject) {
      if (i === pieces.length - 1 && HALF_LINE_OK) {
        halfLine = true;
        keepBytes = i === 0 ? 0 : Buffer.byteLength(`${pieces.slice(0, i).join('\n')}\n`, 'utf8');
        break;
      }
      throw new RouterFilesChanged(LEDGER_FILE, n);
    }
    if (CHECK_CHAIN) {
      const { prev_hash: prevHash, hash, ...body } = parsed;
      if (prevHash !== prev || hash !== hashLine(prevHash, body)) throw new RouterFilesChanged(LEDGER_FILE, n);
    }
    lines.push(parsed);
    prev = parsed.hash;
  }
  return { lines, head: prev, halfLine, keepBytes };
}

export function readLedger(home) {
  const { lines, head, halfLine } = readLedgerFull(home);
  return { lines, head, halfLine };
}

function writeLine(file, line) {
  fs.appendFileSync(file, `${line}\n`, { mode: FILE_MODE });
  fs.chmodSync(file, FILE_MODE);
}

export async function appendLedger(home, entry, { now, deps = {} } = {}) {
  ensureDir(home);
  const release = await lockFor(home, deps);
  try {
    const read = readLedgerFull(home);
    if (deps.afterRead) await deps.afterRead();
    const file = path.join(home, LEDGER_FILE);
    if (read.halfLine) fs.truncateSync(file, read.keepBytes);
    const seq = read.lines.length + 1;
    const at = isoOf(now);
    const body = { ...entry, seq, at };
    const prevHash = read.head;
    const hash = hashLine(prevHash, body);
    writeLine(file, JSON.stringify({ ...body, prev_hash: prevHash, hash }));
    return { hash, seq, halfLineDropped: read.halfLine };
  } finally {
    release();
  }
}

export async function resetLedger(home, { confirmed, now, deps = {} } = {}) {
  if (confirmed !== true) throw new Error('ledger reset needs a typed yes at a terminal');
  ensureDir(home);
  const release = await lockFor(home, deps);
  try {
    const file = path.join(home, LEDGER_FILE);
    const at = isoOf(now);
    let archivedTo = null;
    if (fs.existsSync(file)) {
      const ts = at.replace(/[:.]/g, '-');
      archivedTo = path.join(home, `ledger.${ts}.jsonl.old`);
      fs.renameSync(file, archivedTo);
    }
    const body = { kind: 'reset', archived: archivedTo ? path.basename(archivedTo) : null, seq: 1, at };
    const hash = hashLine(GENESIS_HASH, body);
    writeLine(file, JSON.stringify({ ...body, prev_hash: GENESIS_HASH, hash }));
    return { archivedTo };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- task files

function taskPath(home, id) {
  if (typeof id !== 'string' || !TASK_ID.test(id)) throw new RouterHomeError('bad task id');
  return path.join(home, TASKS_DIR, `${id}.json`);
}

export async function writeTask(home, task, { now, deps = {} } = {}) {
  const file = taskPath(home, task && task.id);
  ensureDir(home);
  const release = await lockFor(home, deps);
  try {
    const prevHash = readLedger(home).head;
    const body = { ...task, written_at: isoOf(now) };
    const hash = hashLine(prevHash, body);
    ensureDir(path.join(home, TASKS_DIR));
    fs.writeFileSync(file, `${JSON.stringify({ ...body, prev_hash: prevHash, hash })}\n`, { mode: FILE_MODE });
    fs.chmodSync(file, FILE_MODE);
    return { path: file, prev_hash: prevHash, hash };
  } finally {
    release();
  }
}

export function readTask(home, id) {
  const file = taskPath(home, id);
  const rel = `${TASKS_DIR}/${id}.json`;
  const text = fs.readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RouterFilesChanged(rel, 1);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RouterFilesChanged(rel, 1);
  if (CHECK_CHAIN) {
    const { prev_hash: prevHash, hash, ...body } = parsed;
    if (typeof prevHash !== 'string' || !HEX64.test(prevHash) || hash !== hashLine(prevHash, body)) {
      throw new RouterFilesChanged(rel, 1);
    }
  }
  return parsed;
}
