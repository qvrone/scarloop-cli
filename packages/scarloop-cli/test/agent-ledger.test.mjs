// Tests for src/agent-ledger.mjs: the router home, the home guard and the hash chain over the router's own files,,
// 3.10.1 (g), rules 1 and 3 of "The agent can write the router's files", and final-review minor N4 (lock file, half
// last line, ledger reset, task file chained to the ledger head). Test ids: t.router.home_guard, t.router.file_chain.
// Hermetic: a real temp folder per test, real fs (so links, modes and the lock are real), injected now(), no network,
// no process, no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
  existsSync,
  statSync,
  symlinkSync,
  realpathSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import {
  GENESIS_HASH,
  LEDGER_FILE,
  LOCK_FILE,
  RouterHomeError,
  RouterFilesChanged,
  RouterLockBusy,
  canonicalJson,
  hashLine,
  routerHomeOf,
  routerHomeNote,
  assertHomeApart,
  appendLedger,
  readLedger,
  writeTask,
  readTask,
  resetLedger,
} from '../src/agent-ledger.mjs';

const NOW = () => new Date('2026-11-24T10:00:00.000Z');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function base() {
  // realpath so that /var -> /private/var on macOS does not change expected texts.
  return realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-ledger-')));
}

function homeIn(dir) {
  const home = join(dir, 'router');
  mkdirSync(home, { recursive: true });
  return home;
}

function entry(n) {
  return { kind: 'attempt', task: `t-000${n}`, agent: 'claude', size: 'small', outcome: 'passed', checked: true };
}

async function threeLines(home) {
  await appendLedger(home, entry(1), { now: NOW });
  await appendLedger(home, entry(2), { now: NOW });
  await appendLedger(home, entry(3), { now: NOW });
}

function ledgerPath(home) {
  return join(home, 'ledger.jsonl');
}

function rawLines(home) {
  return readFileSync(ledgerPath(home), 'utf8').split('\n').filter((l) => l !== '');
}

function writeLines(home, lines) {
  writeFileSync(ledgerPath(home), lines.map((l) => `${l}\n`).join(''));
}

function sortedCanon(value) {
  if (Array.isArray(value)) return `[${value.map(sortedCanon).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedCanon(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function assertChanged(fn, file, line) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RouterFilesChanged, `expected RouterFilesChanged, got ${err && err.name}`);
    assert.equal(err.message, `the router's files were changed outside Scarloop (${file}, line ${line})`);
    assert.equal(err.file, file);
    assert.equal(err.line, line);
    return true;
  });
}

function assertHomeRefused(fn, text) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RouterHomeError, `expected RouterHomeError, got ${err && err.name}`);
    assert.equal(err.message, text);
    return true;
  });
}

// ---------------------------------------------------------------- t.router.home_guard

test('t.router.home_guard: the router home is SCARLOOP_ROUTER_HOME when set, else <scarloopHome>/router', () => {
  assert.equal(routerHomeOf({ env: { SCARLOOP_ROUTER_HOME: '/tmp/priya-router' }, scarloopHome: '/home/priya/.scarloop' }), '/tmp/priya-router');
  assert.equal(routerHomeOf({ env: {}, scarloopHome: '/home/priya/.scarloop' }), '/home/priya/.scarloop/router');
  assert.equal(routerHomeOf({ env: { SCARLOOP_ROUTER_HOME: '' }, scarloopHome: '/home/arun/.scarloop' }), '/home/arun/.scarloop/router');
});

test('t.router.home_guard: a router home inside the run folder is refused', () => {
  const dir = base();
  const folder = join(dir, 'proj');
  mkdirSync(folder);
  const inside = join(folder, '.scarloop-router'); // does not exist yet: resolved through its parent
  assertHomeRefused(() => assertHomeApart(inside, folder), `the router home ${inside} is inside your run folder; move it`);
  // the same folder counts as inside
  assertHomeRefused(() => assertHomeApart(folder, folder), `the router home ${folder} is inside your run folder; move it`);
});

test('t.router.home_guard: a router home that contains the run folder is refused', () => {
  const dir = base();
  const home = homeIn(dir);
  const folder = join(home, 'work', 'proj');
  mkdirSync(folder, { recursive: true });
  assertHomeRefused(() => assertHomeApart(home, folder), `the router home ${home} contains your run folder; move it`);
});

test('t.router.home_guard: links are resolved on both sides', () => {
  const dir = base();
  const realProj = join(dir, 'real', 'proj');
  const realHome = join(realProj, 'router');
  mkdirSync(realHome, { recursive: true });
  symlinkSync(realProj, join(dir, 'lproj'));
  symlinkSync(realHome, join(dir, 'lhome'));
  // lexically apart, really inside: refused
  assertHomeRefused(
    () => assertHomeApart(join(dir, 'lhome'), join(dir, 'lproj')),
    `the router home ${realHome} is inside your run folder; move it`,
  );
  // lexically inside, really apart: fine
  const folder = join(dir, 'f');
  const elsewhere = join(dir, 'elsewhere');
  mkdirSync(folder);
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(folder, 'link'));
  assert.doesNotThrow(() => assertHomeApart(join(folder, 'link'), folder));
});

test('t.router.home_guard: a separate home is fine, also a sibling whose name starts with the folder name', () => {
  const dir = base();
  const folder = join(dir, 'proj');
  mkdirSync(folder);
  const sibling = join(dir, 'proj-router');
  mkdirSync(sibling);
  assert.doesNotThrow(() => assertHomeApart(sibling, folder));
  const other = homeIn(join(dir, 'home-of-arun'));
  assert.doesNotThrow(() => assertHomeApart(other, folder));
});

test('t.router.home_guard: with SCARLOOP_ROUTER_HOME set the route prints the override note, not set it is null', () => {
  assert.equal(
    routerHomeNote('/tmp/priya-router', { SCARLOOP_ROUTER_HOME: '/tmp/priya-router' }),
    'router home: /tmp/priya-router (override)',
  );
  assert.equal(routerHomeNote('/home/priya/.scarloop/router', {}), null);
  assert.equal(routerHomeNote('/home/priya/.scarloop/router', { SCARLOOP_ROUTER_HOME: '' }), null);
});

// ---------------------------------------------------------------- t.router.file_chain

test('t.router.file_chain: an untouched chain reads clean, hash = sha256(prev_hash + canonical body), mode 0600', async () => {
  const home = homeIn(base());
  assert.deepEqual(readLedger(home), { lines: [], head: GENESIS_HASH, halfLine: false });
  const first = await appendLedger(home, entry(1), { now: NOW });
  assert.equal(first.seq, 1);
  await appendLedger(home, entry(2), { now: NOW });
  const read = readLedger(home);
  assert.equal(read.lines.length, 2);
  assert.equal(read.halfLine, false);
  assert.equal(read.lines[0].prev_hash, GENESIS_HASH);
  assert.equal(read.lines[1].prev_hash, read.lines[0].hash);
  assert.equal(read.head, read.lines[1].hash);
  assert.deepEqual(read.lines.map((l) => l.seq), [1, 2]);
  assert.equal(read.lines[0].at, '2026-11-24T10:00:00.000Z');
  assert.equal(read.lines[0].agent, 'claude');
  // the scheme, recomputed independently
  const body = { ...entry(1), seq: 1, at: '2026-11-24T10:00:00.000Z' };
  const expected = createHash('sha256').update(GENESIS_HASH + sortedCanon(body)).digest('hex');
  assert.equal(read.lines[0].hash, expected);
  assert.equal(first.hash, expected);
  assert.equal(canonicalJson(body), sortedCanon(body));
  assert.equal(hashLine(GENESIS_HASH, body), expected);
  assert.equal(GENESIS_HASH, '0'.repeat(64));
  assert.equal(LEDGER_FILE, 'ledger.jsonl');
  assert.equal(statSync(ledgerPath(home)).mode & 0o777, 0o600);
  assert.equal(existsSync(join(home, LOCK_FILE)), false, 'the lock is released');
});

test('t.router.file_chain: a ledger line changed by one byte stops and names the file and line', async () => {
  const home = homeIn(base());
  await threeLines(home);
  const lines = rawLines(home);
  assert.ok(lines[1].includes('"t-0002"'));
  lines[1] = lines[1].replace('"t-0002"', '"t-0009"');
  writeLines(home, lines);
  assertChanged(() => readLedger(home), 'ledger.jsonl', 2);
  // nothing is appended on a broken chain
  await assert.rejects(appendLedger(home, entry(4), { now: NOW }), RouterFilesChanged);
});

test('t.router.file_chain: a ledger line deleted from the middle stops and names the file and line', async () => {
  const home = homeIn(base());
  await threeLines(home);
  const lines = rawLines(home);
  writeLines(home, [lines[0], lines[2]]);
  assertChanged(() => readLedger(home), 'ledger.jsonl', 2);
});

test('t.router.file_chain: two ledger lines swapped stop and name the file and line', async () => {
  const home = homeIn(base());
  await threeLines(home);
  const lines = rawLines(home);
  writeLines(home, [lines[0], lines[2], lines[1]]);
  assertChanged(() => readLedger(home), 'ledger.jsonl', 2);
});

test('t.router.file_chain: a middle line that is not JSON is a break, not a half line', async () => {
  const home = homeIn(base());
  await threeLines(home);
  const lines = rawLines(home);
  lines[1] = lines[1].slice(0, 20);
  writeLines(home, lines);
  assertChanged(() => readLedger(home), 'ledger.jsonl', 2);
});

test('t.router.file_chain: a task file changed by one byte stops and names the file and line', async () => {
  const home = homeIn(base());
  await appendLedger(home, entry(1), { now: NOW });
  const task = { id: 't-0001', goal: 'fix the README typo', size: 'small', check: 'npm test', attempts: [] };
  const written = await writeTask(home, task, { now: NOW });
  const path = join(home, 'tasks', 't-0001.json');
  assert.equal(written.path, path);
  assert.equal(readTask(home, 't-0001').goal, 'fix the README typo');
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace('README typo', 'README typp'));
  assertChanged(() => readTask(home, 't-0001'), 'tasks/t-0001.json', 1);
  // a rewritten check command is caught the same way
  writeFileSync(path, text.replace('"npm test"', '"npm tesT"'));
  assertChanged(() => readTask(home, 't-0001'), 'tasks/t-0001.json', 1);
  // the untouched text reads clean again
  writeFileSync(path, text);
  assert.equal(readTask(home, 't-0001').check, 'npm test');
});

test('t.router.file_chain: a task file records the ledger head at its writing and stays clean after later appends', async () => {
  const home = homeIn(base());
  await appendLedger(home, entry(1), { now: NOW });
  const headAtWriting = readLedger(home).head;
  const written = await writeTask(home, { id: 't-0002', goal: 'write the meeting note', attempts: [] }, { now: NOW });
  assert.equal(written.prev_hash, headAtWriting);
  await appendLedger(home, entry(2), { now: NOW });
  assert.notEqual(readLedger(home).head, headAtWriting);
  const task = readTask(home, 't-0002');
  assert.equal(task.prev_hash, headAtWriting);
  assert.equal(task.hash, written.hash);
  assert.equal(task.written_at, '2026-11-24T10:00:00.000Z');
  const path = join(home, 'tasks', 't-0002.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8').trimEnd().includes('\n'), false, 'a task file is one line');
  await assert.rejects(writeTask(home, { id: '../escape', goal: 'rename a file' }, { now: NOW }));
});

test('t.router.file_chain: two appends at the same time through the lock end in one valid chain (N4)', async () => {
  const home = homeIn(base());
  await appendLedger(home, entry(1), { now: NOW });
  // the hook runs between reading the head and writing: without the lock both appends read the same head
  const deps = { afterRead: () => sleep(5) };
  const results = await Promise.all([
    appendLedger(home, entry(2), { now: NOW, deps }),
    appendLedger(home, entry(3), { now: NOW, deps }),
  ]);
  assert.deepEqual(results.map((r) => r.seq).sort(), [2, 3]);
  const read = readLedger(home);
  assert.equal(read.lines.length, 3);
  assert.deepEqual(read.lines.map((l) => l.seq), [1, 2, 3]);
  assert.notEqual(read.lines[1].prev_hash, read.lines[2].prev_hash);
  assert.equal(read.lines[2].prev_hash, read.lines[1].hash);
  assert.equal(existsSync(join(home, LOCK_FILE)), false, 'the lock is released');
});

test('t.router.file_chain: a fresh lock held by someone else makes an append wait, then refuse; a stale lock is taken over (N4)', async () => {
  const home = homeIn(base());
  await appendLedger(home, entry(1), { now: NOW });
  const lock = join(home, LOCK_FILE);
  writeFileSync(lock, JSON.stringify({ pid: 1, at: '2026-11-24T10:00:00.000Z' }));
  await assert.rejects(
    appendLedger(home, entry(2), { now: NOW, deps: { lockWaitMs: 20, lockRetryMs: 2 } }),
    (err) => err instanceof RouterLockBusy,
  );
  assert.equal(readLedger(home).lines.length, 1, 'nothing was written while the lock was held');
  const old = new Date('2020-01-01T00:00:00.000Z');
  utimesSync(lock, old, old);
  const res = await appendLedger(home, entry(2), { now: NOW, deps: { lockWaitMs: 20, lockRetryMs: 2 } });
  assert.equal(res.seq, 2);
  assert.equal(readLedger(home).lines.length, 2);
  assert.equal(existsSync(lock), false);
});

test('t.router.file_chain: a half last line is ignored and reported, and the next append continues the chain (N4)', async () => {
  const home = homeIn(base());
  await appendLedger(home, entry(1), { now: NOW });
  await appendLedger(home, entry(2), { now: NOW });
  const before = readLedger(home);
  appendFileSync(ledgerPath(home), '{"kind":"attempt","task":"t-0003","se'); // a crash mid-write, no newline
  const read = readLedger(home);
  assert.equal(read.halfLine, true);
  assert.equal(read.lines.length, 2);
  assert.equal(read.head, before.head);
  const res = await appendLedger(home, entry(3), { now: NOW });
  assert.equal(res.seq, 3);
  const after = readLedger(home);
  assert.equal(after.halfLine, false);
  assert.equal(after.lines.length, 3);
  assert.equal(after.lines[2].prev_hash, before.head);
  assert.equal(after.lines[2].task, 't-0003');
});

test('t.router.file_chain: a complete last line with a wrong hash is a break, not a half line', async () => {
  const home = homeIn(base());
  await threeLines(home);
  const lines = rawLines(home);
  lines[2] = lines[2].replace('"t-0003"', '"t-0008"');
  writeLines(home, lines);
  assertChanged(() => readLedger(home), 'ledger.jsonl', 3);
});

test('t.router.file_chain: ledger reset refuses without a typed yes; with it the old file is kept and a new chain starts (N4)', async () => {
  const home = homeIn(base());
  await threeLines(home);
  const oldText = readFileSync(ledgerPath(home), 'utf8');
  await assert.rejects(resetLedger(home, { now: NOW }), /ledger reset needs a typed yes at a terminal/);
  await assert.rejects(resetLedger(home, { confirmed: 'yes', now: NOW }), /typed yes/);
  assert.equal(readFileSync(ledgerPath(home), 'utf8'), oldText, 'a refused reset changes nothing');
  // a broken chain is exactly what reset is for
  const lines = rawLines(home);
  writeLines(home, [lines[0], lines[2]]);
  const brokenText = readFileSync(ledgerPath(home), 'utf8');
  const { archivedTo } = await resetLedger(home, { confirmed: true, now: NOW });
  assert.equal(dirname(archivedTo), home);
  assert.match(basename(archivedTo), /^ledger\..+\.jsonl\.old$/);
  assert.equal(readFileSync(archivedTo, 'utf8'), brokenText, 'the old file is kept');
  const read = readLedger(home);
  assert.equal(read.halfLine, false);
  assert.equal(read.lines.length, 1);
  assert.equal(read.lines[0].kind, 'reset');
  assert.equal(read.lines[0].prev_hash, GENESIS_HASH);
  assert.equal(read.lines.filter((l) => l.kind === 'attempt').length, 0, 'all drop evidence is void');
  assert.equal(statSync(ledgerPath(home)).mode & 0o777, 0o600);
  const next = await appendLedger(home, entry(4), { now: NOW });
  assert.equal(next.seq, 2);
  assert.equal(readLedger(home).lines[1].prev_hash, read.head);
});
