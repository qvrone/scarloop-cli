// F2 (2026-12-01): the RLM tells the truth about its limits. A file over 2 MiB is refused with the reason and the next
// step (never the bare RLM_SOURCE_FAILED), a line range works on a file of any size (it is streamed), and a folder is
// read in walk order up to the limit, saying exactly where it stopped. Every folder here is under a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { projectSource, compareProjectPaths, RLM_FOLDER_READ_MS } from '../dist/runtime.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const LIMIT = 2097152;
const tempRoot = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-rll-')));

/** Numbered lines, `count` of them, about 60 bytes each. */
const numbered = (count) => Array.from({ length: count }, (_, i) => `line ${i + 1} ${'x'.repeat(50)}`);

/** The exact error of a rejected promise. */
async function rejectsWith(p, message) {
  await assert.rejects(p, (e) => { assert.equal(e.message, message); return true; });
}

test('RLL-1: a file of exactly 2 MiB is read whole; one byte more is refused with the reason and the next step', async () => {
  const root = tempRoot();
  writeFileSync(join(root, 'big.txt'), 'a'.repeat(LIMIT));
  const r = await projectSource(root, 'big.txt');
  assert.equal(r.text.length, LIMIT);
  assert.equal(r.coverage, `read all of big.txt (${LIMIT} bytes)`);
  writeFileSync(join(root, 'big.txt'), 'a'.repeat(LIMIT + 1));
  await rejectsWith(projectSource(root, 'big.txt'),
    `TOO_LARGE: big.txt is ${LIMIT + 1} bytes, over the RLM's 2 MiB limit (2097152 bytes): ask about a line range: `
    + 'file.read {"path":"big.txt","fromLine":1,"toLine":20000,"question":"…"}');
});

test('RLL-2: a line range of a 3 MiB file, and of a 9 MiB file (over 8 MiB), returns exactly those lines', async () => {
  const root = tempRoot();
  const lines = numbered(55_000);
  writeFileSync(join(root, 'big.txt'), lines.join('\n') + '\n');
  assert.ok(Buffer.byteLength(lines.join('\n')) > 3 * 1024 * 1024);
  const r = await projectSource(root, 'big.txt#L10-12');
  const want = lines.slice(9, 12).join('\n');
  assert.equal(r.text, want);
  assert.equal(r.coverage, `read lines 10-12 of big.txt (${Buffer.byteLength(want)} bytes)`);

  const huge = numbered(160_000);
  writeFileSync(join(root, 'huge.txt'), huge.join('\n') + '\n');
  assert.ok(Buffer.byteLength(huge.join('\n')) > 8 * 1024 * 1024);
  const h = await projectSource(root, 'huge.txt#L5-6');
  assert.equal(h.text, huge.slice(4, 6).join('\n'));
  assert.equal(h.coverage, `read lines 5-6 of huge.txt (${Buffer.byteLength(huge.slice(4, 6).join('\n'))} bytes)`);
});

test('RLL-3: a range whose text is over 2 MiB is refused with its size and the next step', async () => {
  const root = tempRoot();
  const lines = numbered(55_000);
  writeFileSync(join(root, 'big.txt'), lines.join('\n') + '\n');
  const n = Buffer.byteLength(lines.slice(0, 50_000).join('\n'));
  assert.ok(n > LIMIT);
  await rejectsWith(projectSource(root, 'big.txt#L1-50000'),
    `TOO_LARGE: big.txt lines 1-50000 are ${n} bytes, over the RLM's 2 MiB limit (2097152 bytes): ask about a smaller line range (fromLine, toLine)`);
});

test('RLL-4: a folder over 2 MiB is a clean prefix in walk order with one trailer line; a folder that fits is read whole', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'src', 'sub'), { recursive: true });
  const files = ['src/a.txt', 'src/B.txt', 'src/sub/c.txt', 'src/d.txt', 'src/e.txt', 'src/sub/a.txt', 'src/f.txt'];
  const bodies = new Map(files.map((f, i) => [f, String.fromCharCode(97 + i).repeat(400 * 1024)]));
  for (const f of files) writeFileSync(join(root, f), bodies.get(f));
  const order = [...files].sort(compareProjectPaths);
  // Five 400 KiB files fit in 2 MiB, the sixth does not: the read stops there.
  const prefix = order.slice(0, 5).map((f) => `=== ${f} ===\n${bodies.get(f)}\n`).join('');
  const trailer = `=== not read: 2 files from "${order[5]}" on (the 2 MiB limit) ===\n`;
  const r = await projectSource(root, 'src');
  assert.equal(order[5], 'src/sub/a.txt');
  assert.equal(r.text, prefix + trailer);
  assert.ok(Buffer.byteLength(r.text) <= LIMIT);
  assert.equal(r.coverage, `read 5 of 7 files in src (${Buffer.byteLength(r.text)} bytes); STOPPED at the 2 MiB limit before "src/sub/a.txt": 2 files not read; ask about a sub-folder or a line range`);

  mkdirSync(join(root, 'small'));
  writeFileSync(join(root, 'small', 'one.txt'), 'one\n');
  writeFileSync(join(root, 'small', 'two.txt'), 'two\n');
  const s = await projectSource(root, 'small');
  assert.equal(s.text, '=== small/one.txt ===\none\n\n=== small/two.txt ===\ntwo\n\n');
  assert.equal(s.coverage, `read all 2 files in small (${Buffer.byteLength(s.text)} bytes)`);
  assert.doesNotMatch(s.text, /=== not read/);
});

test('RLL-5: a folder with a file over 512 KiB, a binary file and .env: the big file is named, the rest counted, .env never read', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'mix'));
  writeFileSync(join(root, 'mix', 'big.txt'), 'b'.repeat(600 * 1024));
  writeFileSync(join(root, 'mix', 'bin.dat'), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(root, 'mix', '.env'), 'SECRET_TOKEN=never-in-the-rlm\n');
  writeFileSync(join(root, 'mix', 'ok.txt'), 'hello\n');
  const r = await projectSource(root, 'mix');
  assert.equal(r.text, '=== mix/ok.txt ===\nhello\n\n=== not read: 1 over 512 KiB; 1 binary ===\n');
  assert.equal(r.coverage, `read 1 of 3 files in mix (${Buffer.byteLength(r.text)} bytes); skipped 1 over 512 KiB (mix/big.txt); skipped 1 binary; skipped 1 protected`);
  assert.doesNotMatch(r.text, /never-in-the-rlm/);
});

test('RLL-8: a range numbers lines exactly as file.read does (\\n only, \\r kept); a character across a 64 KiB chunk stays whole', async () => {
  const root = tempRoot();
  const rows = Array.from({ length: 50 }, (_, i) => (i === 6 ? 'row 7 te\rxt' : `row ${i + 1} text`));
  writeFileSync(join(root, 'crlf.txt'), rows.join('\r\n') + '\r\n');
  const whole = readFileSync(join(root, 'crlf.txt'), 'utf8').split('\n');
  assert.equal(whole.length, 51);
  for (const [from, to] of [[1, 3], [5, 9], [7, 7], [6, 8], [48, 51], [48, 60], [50, 50]]) {
    const r = await projectSource(root, `crlf.txt#L${from}-${to}`);
    const want = whole.slice(from - 1, to).join('\n');
    assert.equal(r.text, want, `lines ${from}-${to}`);
    assert.equal(r.coverage, `read lines ${from}-${Math.min(to, whole.length)} of crlf.txt (${Buffer.byteLength(want)} bytes)`);
  }
  const open = await projectSource(root, 'crlf.txt#L3-');
  assert.equal(open.text, whole.slice(2).join('\n'));

  // Line 1 is 65530 bytes plus its \n; line 2's multi-byte character starts at byte 65535, across the 65536 boundary.
  for (const ch of ['é', '😀']) {
    const line2 = 'yyyy' + ch + 'z';
    writeFileSync(join(root, 'wide.txt'), 'x'.repeat(65530) + '\n' + line2 + '\nlast\n');
    assert.equal(Buffer.byteLength('x'.repeat(65530) + '\nyyyy'), 65535);
    const r = await projectSource(root, 'wide.txt#L2-2');
    assert.equal(r.text, line2, `${ch} came back whole`);
    assert.equal(r.coverage, `read lines 2-2 of wide.txt (${Buffer.byteLength(line2)} bytes)`);
    const both = await projectSource(root, 'wide.txt#L1-3');
    assert.equal(both.text, readFileSync(join(root, 'wide.txt'), 'utf8').split('\n').slice(0, 3).join('\n'));
  }
});

test('RLL-9: a range of exactly 2 MiB is read; one byte more is refused with the exact message', async () => {
  const root = tempRoot();
  // 2048 lines of 1024 bytes each with their \n, the first one a byte longer and no \n after the last: exactly 2 MiB.
  const lines = Array.from({ length: 2048 }, (_, i) => (i === 0 ? 'a'.repeat(1024) : 'a'.repeat(1023)));
  writeFileSync(join(root, 'exact.txt'), lines.join('\n') + '\nafter\n');
  assert.equal(Buffer.byteLength(lines.join('\n')), LIMIT);
  const r = await projectSource(root, 'exact.txt#L1-2048');
  assert.equal(r.text, lines.join('\n'));
  assert.equal(r.coverage, `read lines 1-2048 of exact.txt (${LIMIT} bytes)`);
  lines[0] += 'a';
  writeFileSync(join(root, 'exact.txt'), lines.join('\n') + '\nafter\n');
  await rejectsWith(projectSource(root, 'exact.txt#L1-2048'),
    `TOO_LARGE: exact.txt lines 1-2048 are ${LIMIT + 1} bytes, over the RLM's 2 MiB limit (2097152 bytes): ask about a smaller line range (fromLine, toLine)`);
});

test('RLL-10: a 3 GiB file asked about whole is refused by its size, before any read, at once', async () => {
  const root = tempRoot();
  const f = join(root, 'huge.bin');
  // Sparse: the size is 3 GiB, the disk holds nothing.
  try {
    const fd = openSync(f, 'w');
    try { ftruncateSync(fd, 3 * 1024 ** 3); } finally { closeSync(fd); }
    const started = Date.now();
    await rejectsWith(projectSource(root, 'huge.bin'),
      'TOO_LARGE: huge.bin is 3221225472 bytes, over the RLM\'s 2 MiB limit (2097152 bytes): ask about a line range: '
      + 'file.read {"path":"huge.bin","fromLine":1,"toLine":20000,"question":"…"}');
    assert.ok(Date.now() - started < 2_000, 'refused at once, nothing was read');
  } finally {
    if (existsSync(f)) unlinkSync(f);
  }
});

/** A folder `dir` of files whose parts (`=== path ===\n` + text + `\n`) are the given byte sizes; returns paths and bodies. */
function partsFolder(root, dir, partSizes) {
  mkdirSync(join(root, dir));
  return partSizes.map((size, i) => {
    const path = `${dir}/f${i + 1}.txt`;
    const body = 'p'.repeat(size - Buffer.byteLength(`=== ${path} ===\n`) - 1);
    writeFileSync(join(root, path), body);
    return { path, body, part: `=== ${path} ===\n${body}\n` };
  });
}

test('RLL-11: a folder whose parts sum to exactly 2 MiB is read whole; one byte more stops before the last file', async () => {
  const root = tempRoot();
  const sizes = [400 * 1024, 400 * 1024, 400 * 1024, 400 * 1024];
  sizes.push(LIMIT - sizes.reduce((a, b) => a + b, 0));
  const files = partsFolder(root, 'exact', sizes);
  const r = await projectSource(root, 'exact');
  assert.equal(r.text, files.map((f) => f.part).join(''));
  assert.equal(Buffer.byteLength(r.text), LIMIT);
  assert.equal(r.coverage, `read all 5 files in exact (${LIMIT} bytes)`);
  assert.doesNotMatch(r.text, /=== not read/);

  appendFileSync(join(root, 'exact/f5.txt'), 'p');
  const s = await projectSource(root, 'exact');
  const trailer = '=== not read: 1 files from "exact/f5.txt" on (the 2 MiB limit) ===\n';
  assert.equal(s.text, files.slice(0, 4).map((f) => f.part).join('') + trailer);
  assert.equal(s.coverage, `read 4 of 5 files in exact (${Buffer.byteLength(s.text)} bytes); STOPPED at the 2 MiB limit before "exact/f5.txt": 1 files not read; ask about a sub-folder or a line range`);
});

test('RLL-12: when the trailer does not fit after the read parts, the stop moves back a file and the text stays within 2 MiB', async () => {
  const root = tempRoot();
  // Five parts end 3 bytes short of 2 MiB; a sixth small file does not fit, and neither does the trailer naming it.
  const sizes = [400 * 1024, 400 * 1024, 400 * 1024, 400 * 1024];
  sizes.push(LIMIT - 3 - sizes.reduce((a, b) => a + b, 0));
  sizes.push(30);
  const files = partsFolder(root, 'near', sizes);
  const r = await projectSource(root, 'near');
  const trailer = '=== not read: 2 files from "near/f5.txt" on (the 2 MiB limit) ===\n';
  assert.ok(Buffer.byteLength(r.text) <= LIMIT);
  assert.ok(r.text.endsWith(trailer), 'the text ends with the trailer line');
  assert.equal(r.text, files.slice(0, 4).map((f) => f.part).join('') + trailer);
  assert.doesNotMatch(r.text, /=== near\/f5\.txt ===/, 'the file the stop names is not in the text');
  assert.equal(r.coverage, `read 4 of 6 files in near (${Buffer.byteLength(r.text)} bytes); STOPPED at the 2 MiB limit before "near/f5.txt": 2 files not read; ask about a sub-folder or a line range`);
});

test('RLL-13: a folder with .env is never "read all": the protected file is counted, its text absent', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'prot'));
  writeFileSync(join(root, 'prot', 'a.txt'), 'alpha\n');
  writeFileSync(join(root, 'prot', 'b.txt'), 'beta\n');
  writeFileSync(join(root, 'prot', '.env'), 'SECRET_TOKEN=never-in-the-rlm\n');
  const r = await projectSource(root, 'prot');
  assert.equal(r.text, '=== prot/a.txt ===\nalpha\n\n=== prot/b.txt ===\nbeta\n\n');
  assert.equal(r.coverage, `read 2 of 2 files in prot (${Buffer.byteLength(r.text)} bytes); skipped 1 protected`);
  assert.doesNotMatch(r.text, /never-in-the-rlm/);
});

test('RLL-14: a listing stopped by the walk time is never "read all"', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'src'));
  for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) writeFileSync(join(root, 'src', `${n}.txt`), `${n}\n`);
  let t = 0;
  // Every look at the clock is 4 s later: the walk passes RLM_FOLDER_WALK_MS (10 s) before it has listed every file.
  const r = await projectSource(root, 'src', { now: () => (t += 4000) });
  assert.match(r.coverage, /\(the listing stopped before every file was counted\)/);
  assert.ok(!r.coverage.startsWith('read all'), r.coverage);
});

test('RLL-16: a folder holding only files over 512 KiB names them and a line-range question; binary-only says what it skipped; empty keeps the old sentence', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'bigs'));
  writeFileSync(join(root, 'bigs', 'one.txt'), 'o'.repeat(600 * 1024));
  writeFileSync(join(root, 'bigs', 'two.log'), 't'.repeat(700 * 1024));
  const msg = 'NOT_FOUND: bigs has no text file under 512 KiB: 2 over 512 KiB (bigs/one.txt, bigs/two.log); '
    + 'ask about each by line range: file.read {"path":"bigs/one.txt","fromLine":1,"toLine":20000,"question":"…"}';
  await rejectsWith(projectSource(root, 'bigs'), msg);
  // The printed question works: the line range of the first file is read.
  const call = JSON.parse(msg.slice(msg.indexOf('file.read ') + 'file.read '.length));
  const r = await projectSource(root, `${call.path}#L${call.fromLine}-${call.toLine}`);
  assert.equal(r.text, 'o'.repeat(600 * 1024));

  mkdirSync(join(root, 'bins'));
  writeFileSync(join(root, 'bins', 'x.dat'), Buffer.from([1, 0, 2]));
  // A binary file was looked at and skipped, so the folder is not "without text files": it says what it skipped.
  await rejectsWith(projectSource(root, 'bins'), 'NOT_FOUND: bins: no text file read; skipped 1 binary');
  mkdirSync(join(root, 'empty'));
  await rejectsWith(projectSource(root, 'empty'), 'NOT_FOUND: empty has no text files');
});

// "has no text files" only when nothing was skipped and the listing was whole ------------------------------

const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;
/** The exact error of a rejected promise, and it never says "has no text files". */
async function rejectsTruly(p, message) {
  await assert.rejects(p, (e) => { assert.equal(e.message, message); assert.ok(!e.message.includes('has no text files'), e.message); return true; });
}

test('RLL-21: a folder that cannot be read, asked about itself: "no text file read" and the folder named', async (t) => {
  if (isRoot()) { t.skip('root reads a mode-000 folder'); return; }
  const root = tempRoot();
  const locked = join(root, 'locked');
  mkdirSync(locked);
  writeFileSync(join(locked, 'a.txt'), 'alpha\n');
  chmodSync(locked, 0o000);
  try {
    await rejectsTruly(projectSource(root, 'locked'), 'NOT_FOUND: locked: no text file read; skipped 1 folders that could not be read (locked/)');
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('RLL-22: a folder whose only child is a folder that cannot be read: the child is named', async (t) => {
  if (isRoot()) { t.skip('root reads a mode-000 folder'); return; }
  const root = tempRoot();
  const locked = join(root, 'outer', 'locked');
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, 'a.txt'), 'alpha\n');
  chmodSync(locked, 0o000);
  try {
    await rejectsTruly(projectSource(root, 'outer'), 'NOT_FOUND: outer: no text file read; skipped 1 folders that could not be read (outer/locked/)');
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('RLL-23: a listing that stops at its entry limit before any file: where it stopped and "ask about a sub-folder"', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'lim', 'a'), { recursive: true });
  writeFileSync(join(root, 'lim', 'a', 'x.txt'), 'text\n');
  await rejectsTruly(projectSource(root, 'lim', { walkMaxEntries: 1 }),
    'NOT_FOUND: lim: no text file read; STOPPED at the listing limit (1 entries) after "lim/a/": ask about a sub-folder');
});

test('RLL-24: an empty folder, and one holding only an empty folder, still say "has no text files"', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'empty'));
  await rejectsWith(projectSource(root, 'empty'), 'NOT_FOUND: empty has no text files');
  mkdirSync(join(root, 'nest', 'inner'), { recursive: true });
  await rejectsWith(projectSource(root, 'nest'), 'NOT_FOUND: nest has no text files');
});

test('RLL-17: a path holding a `"` gives a refusal whose printed call is valid JSON', async () => {
  const root = tempRoot();
  const name = 'q"big.log';
  writeFileSync(join(root, name), 'a'.repeat(LIMIT + 5));
  let message = '';
  await assert.rejects(projectSource(root, name), (e) => { message = e.message; return true; });
  assert.equal(message, `TOO_LARGE: ${name} is ${LIMIT + 5} bytes, over the RLM's 2 MiB limit (2097152 bytes): ask about a line range: `
    + 'file.read {"path":"q\\"big.log","fromLine":1,"toLine":20000,"question":"…"}');
  const args = JSON.parse(message.slice(message.indexOf('file.read ') + 'file.read '.length));
  assert.deepEqual(args, { path: name, fromLine: 1, toLine: 20000, question: '…' });
});

test('RLL-18: a file under 2 MiB as bytes but over it as text (not UTF-8) is refused with both sizes, never read', async () => {
  const root = tempRoot();
  const body = Buffer.alloc(2_097_142, 0xe9);
  writeFileSync(join(root, 'latin.txt'), body);
  const decoded = Buffer.byteLength(body.toString('utf8'));
  assert.ok(decoded > LIMIT, `decoded ${decoded}`);
  await rejectsWith(projectSource(root, 'latin.txt'),
    `TOO_LARGE: latin.txt is 2097142 bytes (${decoded} bytes as text), over the RLM's 2 MiB limit (2097152 bytes): ask about a line range: `
    + 'file.read {"path":"latin.txt","fromLine":1,"toLine":20000,"question":"…"}');
});

test('RLL-19: a folder read past RLM_FOLDER_READ_MS stops and says where, with an injected clock', async () => {
  assert.equal(RLM_FOLDER_READ_MS, 20_000);
  const root = tempRoot();
  mkdirSync(join(root, 'slow'));
  for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(root, 'slow', `${n}.txt`), `${n}\n`);
  // The walk looks at the clock 4 times (its deadline, then before b, c and d); the read sets its deadline (5th) and looks
  // before b (6th) at time 0, then before c (7th) at 30 s: past the 20 s, so it stops before slow/c.txt.
  let calls = 0;
  const r = await projectSource(root, 'slow', { now: () => (calls++ < 6 ? 0 : 30_000) });
  const text = '=== slow/a.txt ===\na\n\n=== slow/b.txt ===\nb\n\n=== not read: 2 files from "slow/c.txt" on (the time limit) ===\n';
  assert.equal(r.text, text);
  assert.equal(r.coverage, `read 2 of 4 files in slow (${Buffer.byteLength(text)} bytes); STOPPED at the time limit (20 s) before "slow/c.txt": 2 files not read; ask about a sub-folder`);
});

test('RLL-20: one binary rule, a NUL byte in the first 8 KiB: a 400 KiB file with NUL at byte 0 is skipped and counted; NUL at byte 20,000 is text', async () => {
  const root = tempRoot();
  mkdirSync(join(root, 'nul'));
  // Byte 0 is NUL; the rest is text that must never reach the RLM.
  const bin = Buffer.alloc(400 * 1024, 'BINARY-TEXT-NEVER-READ ');
  bin[0] = 0;
  writeFileSync(join(root, 'nul', 'a.bin'), bin);
  // One NUL at byte 20,000, past the 8 KiB probe: the file is text and is read whole, the NUL with it.
  const txt = Buffer.alloc(30_000, 't');
  txt[20_000] = 0;
  writeFileSync(join(root, 'nul', 'b.txt'), txt);
  const r = await projectSource(root, 'nul');
  const text = `=== nul/b.txt ===\n${txt.toString('utf8')}\n=== not read: 1 binary ===\n`;
  assert.equal(r.text, text);
  assert.ok(r.text.includes('\u0000'), 'the NUL past the first 8 KiB is read as text');
  assert.doesNotMatch(r.text, /BINARY-TEXT-NEVER-READ/);
  assert.equal(r.coverage, `read 1 of 2 files in nul (${Buffer.byteLength(text)} bytes); skipped 1 binary`);
});

// ---- RLL-6: through the real harness (helpers as in rlm.test.mjs) -------------------------------------------------

const usage = { promptTokens: 10, completionTokens: 10, totalTokens: 20 };
const reply = (content, toolCalls = []) => ({ content, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage, model: 's' });

function models({ agent, root, helper = () => 'helper says nothing' }) {
  const seen = { agent: [], root: [], helper: [] };
  let a = 0;
  let r = 0;
  return {
    seen,
    provider: {
      name: 'scripted',
      async chat(req) {
        const system = String(req.messages?.[0]?.content ?? '');
        if (system.startsWith('You answer a question about a large text')) {
          seen.root.push(JSON.stringify(req.messages));
          if (typeof root === 'function') return reply(root(JSON.parse(String(req.messages[1].content))));
          return reply(root[Math.min(r++, root.length - 1)]);
        }
        if (system.startsWith('Answer the question using only the provided context slice')) { seen.helper.push(String(req.messages[1].content)); return reply(helper(String(req.messages[1].content))); }
        seen.agent.push(JSON.stringify(req.messages ?? []));
        const step = agent[Math.min(a++, agent.length - 1)];
        return reply(step.text ?? null, (step.calls ?? []).map(([name, args], n) => ({ id: `c${a}-${n}`, name, args })));
      },
    },
  };
}

async function project(m) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => m.provider }));
  return { h, proj, userHome, run: async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout) };
}

test('RLL-6: a question about a 3 MiB file: the agent is told why and what to ask instead, never RLM_SOURCE_FAILED', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const m = models({
    agent: [{ calls: [['file.read', { path: 'big.txt', question: 'q' }]] }, { text: 'done' }],
    root: ['FINAL: never asked'],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.txt'), 'z'.repeat(3 * 1024 * 1024));
  await c.run('ask about the big file');
  assert.ok(m.seen.agent.length >= 2, 'the agent was asked again after the read');
  const next = m.seen.agent[1];
  assert.ok(next.includes("over the RLM's 2 MiB limit (2097152 bytes): ask about a line range"), 'the reason and the next step reached the model');
  assert.ok(!next.includes('RLM_SOURCE_FAILED'), 'never the bare code');
  assert.equal(m.seen.root.length, 0, 'no tree was started for a text it cannot take');
});

test('RLL-15: a folder question: the agent and the run\'s file.read entry both carry the exact coverage line', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const m = models({
    agent: [{ calls: [['file.read', { path: 'docs', question: 'q' }]] }, { text: 'done' }],
    root: ['FINAL: ok'],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  mkdirSync(join(c.proj, 'docs'));
  writeFileSync(join(c.proj, 'docs', 'a.txt'), 'alpha\n');
  writeFileSync(join(c.proj, 'docs', 'b.txt'), 'beta\n');
  const n = Buffer.byteLength('=== docs/a.txt ===\nalpha\n\n=== docs/b.txt ===\nbeta\n\n');
  const want = `read all 2 files in docs (${n} bytes)`;
  const out = await c.run('ask about docs');
  assert.ok(m.seen.agent.length >= 2, 'the agent was asked again after the read');
  assert.ok(m.seen.agent[1].includes(want), 'the coverage reached the model');
  const call = out.toolCalls.find((x) => x.tool === 'file.read');
  assert.ok(call, 'the run lists the file.read call');
  assert.equal(call.state, 'READ');
  assert.equal(call.coverage, want, 'the person\'s line carries the same coverage');
});
