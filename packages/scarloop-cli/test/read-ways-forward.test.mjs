// F4 (large projects, 2026-12-01): file.read on a file over 512 KiB refuses a whole read, and over 8 MiB any read; the
// refusal names the ways forward, each as a call written out in full (tool name + JSON arguments), and every one of
// those calls is valid as written: it passes the tool's own argument schema, and the line-range one really reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codingTools, codeTools, projectSource } from '../dist/runtime.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-rwf-')));
test.after(() => rmSync(root, { recursive: true, force: true }));
const tools = [...codingTools(() => root), ...codeTools(() => root)];
const tool = (name) => tools.find((t) => t.name === name);
const ctx = (run) => ({ idempotencyKey: `${run}:0123456789abcdef` });
const read = (args, run = 'rwf') => tool('file.read').handler({ args, context: ctx(run) });

/** A file of `size` bytes that takes no disk space (all zeros). */
const sparse = (name, size) => {
  const fd = openSync(join(root, name), 'w');
  try { ftruncateSync(fd, size); } finally { closeSync(fd); }
};
/** Numbered lines of 12 bytes each ("line 000001\n"). */
const numbered = (n) => Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(6, '0')}`).join('\n') + '\n';

const RANGE_LIMIT = '(a read returns at most 60000 characters and says where it stopped)';
const QUESTION_LIMIT = '(a question covers at most 2097152 bytes of text)';
const FIND_NAME = '; find a name in it: code.search {"kind":"definition","query":"…"} (the index holds the first 200 symbols of each file)';
/** Over 512 KiB: the range; a whole question up to 2 MiB, a ranged one over it; code.search only for a file the index parses. */
const over512 = (rel, size, indexed = false) => `TOO_LARGE: ${rel} is over 524288 bytes: read a line range: file.read ${JSON.stringify({ path: rel, fromLine: 1, toLine: 2000 })} ${RANGE_LIMIT}; `
  + (size > 2097152
    ? `ask about part of it: file.read ${JSON.stringify({ path: rel, fromLine: 1, toLine: 20000, question: '…' })} ${QUESTION_LIMIT}`
    : `ask a question about it: file.read ${JSON.stringify({ path: rel, question: '…' })}`)
  + (indexed ? FIND_NAME : '') + `; the file is ${size} bytes`;
const over8M = (rel, size) => `TOO_LARGE: ${rel} is over 8388608 bytes: questions only: file.read returns none of its lines; `
  + `ask about it or a line range of it: file.read {"path":"${rel}","fromLine":1,"toLine":20000,"question":"…"} ${QUESTION_LIMIT}; the file is ${size} bytes`;

/** The message a call is refused with. */
const refusal = async (args) => {
  try { await read(args); } catch (e) { return e.message; }
  assert.fail(`file.read ${JSON.stringify(args)} was not refused`);
};
/** Every `<tool> {json}` call written in a message, in order. */
const callsIn = (msg) => [...msg.matchAll(/(file\.read|code\.search) (\{[^{}]*\})/g)].map((m) => ({ tool: m[1], args: JSON.parse(m[2]) }));
const filled = (args, value) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === '…' ? value : v]));

test('RWF-1: over 512 KiB, a whole read of a .txt names two ways forward (no code.search: the index does not parse it), each a call that works as written', async () => {
  writeFileSync(join(root, 'big.txt'), numbered(44_000));
  const size = statSync(join(root, 'big.txt')).size;
  assert.ok(size > 524288 && size < 2097152, `size ${size}`);
  const msg = await refusal({ path: 'big.txt' });
  assert.equal(msg, over512('big.txt', size));

  const calls = callsIn(msg);
  assert.deepEqual(calls.map((c) => c.tool), ['file.read', 'file.read']);
  for (const c of calls) {
    if (c.tool === 'file.read') {
      const args = filled(c.args, 'q');
      const parsed = tool('file.read').argsSchema.safeParse({ ...args, workspaceId: 'w' });
      assert.equal(parsed.success, true, `file.read ${JSON.stringify(args)}: ${JSON.stringify(parsed.error?.issues)}`);
    } else {
      const args = filled(c.args, 'x');
      const parsed = tool('code.search').argsSchema.safeParse(args);
      assert.equal(parsed.success, true, `code.search ${JSON.stringify(args)}: ${JSON.stringify(parsed.error?.issues)}`);
    }
  }
  // The line-range call, run through the handler exactly as written, returns lines 1-2000.
  const ranged = calls.find((c) => c.tool === 'file.read' && c.args.fromLine !== undefined && c.args.question === undefined);
  assert.deepEqual(ranged.args, { path: 'big.txt', fromLine: 1, toLine: 2000 });
  const r = await read(ranged.args);
  assert.equal(r.fromLine, 1);
  assert.equal(r.toLine, 2000);
  assert.equal(r.truncated, false);
  assert.equal(r.text, numbered(2000).slice(0, -1));
  assert.equal(r.coverage, 'returned lines 1-2000');
  assert.equal(r.next, undefined);
});

test('RWF-2: over 8 MiB, a whole read and a ranged read both say questions only, with a call that works (no code.search: over 1 MiB)', async () => {
  sparse('huge.bin', 9 * 1024 * 1024);
  const size = 9 * 1024 * 1024;
  for (const args of [{ path: 'huge.bin' }, { path: 'huge.bin', fromLine: 1, toLine: 2 }]) {
    const msg = await refusal(args);
    assert.equal(msg, over8M('huge.bin', size), JSON.stringify(args));
    const calls = callsIn(msg);
    assert.deepEqual(calls.map((c) => c.tool), ['file.read']);
    const fr = filled(calls[0].args, 'q');
    assert.deepEqual(fr, { path: 'huge.bin', fromLine: 1, toLine: 20000, question: 'q' });
    const p1 = tool('file.read').argsSchema.safeParse({ ...fr, workspaceId: 'w' });
    assert.equal(p1.success, true, JSON.stringify(p1.error?.issues));
  }
});

test('RWF-3: the boundaries: 524288 reads whole, 524289 refuses; 8388608 with a range reads, 8388609 refuses', async () => {
  writeFileSync(join(root, 'at512.txt'), Buffer.alloc(524288, 'a'));
  const whole = await read({ path: 'at512.txt' });
  assert.equal(whole.fromLine, 1);
  assert.equal(whole.lines, 1);

  writeFileSync(join(root, 'past512.txt'), Buffer.alloc(524289, 'a'));
  assert.equal(await refusal({ path: 'past512.txt' }), over512('past512.txt', 524289));

  // The file is zeros (no newline): one line, read without a refusal.
  sparse('at8m.bin', 8388608);
  const atEdit = await read({ path: 'at8m.bin', fromLine: 1, toLine: 2 });
  assert.equal(atEdit.fromLine, 1);

  sparse('past8m.bin', 8388609);
  assert.equal(await refusal({ path: 'past8m.bin', fromLine: 1, toLine: 2 }), over8M('past8m.bin', 8388609));
});

test('RWF-4: a file of exactly 8388608 bytes read whole gets the over-512-KiB message (a range still works there; over 2 MiB the question is ranged)', async () => {
  const rel = 'exact8m.bin';
  try {
    sparse(rel, 8388608);
    assert.equal(statSync(join(root, rel)).size, 8388608);
    const msg = await refusal({ path: rel });
    assert.equal(msg, over512(rel, 8388608));
    assert.ok(msg.includes('; the file is 8388608 bytes'), msg);
    assert.ok(msg.includes(`ask about part of it: file.read {"path":"${rel}","fromLine":1,"toLine":20000,"question":"…"} ${QUESTION_LIMIT}`), msg);
    assert.ok(!msg.includes('questions only'), msg);
    assert.ok(!msg.includes('code.search'), msg);
  } finally {
    rmSync(join(root, rel), { force: true });
  }
});

// ---- RWF-5: every printed way, run exactly as printed ------------------------------------------------------------

/** A line of exactly 100 characters holding one exported function. */
const fnLine = (i) => {
  const s = `export function fn_${String(i).padStart(5, '0')}() { return '`;
  return s + 'x'.repeat(100 - s.length - 4) + "'; }";
};
const fnFile = (n) => Array.from({ length: n }, (_, i) => fnLine(i + 1)).join('\n') + '\n';
const jsonLine = (i) => {
  const s = `  "key_${String(i).padStart(5, '0')}": "`;
  return s + 'y'.repeat(100 - s.length - 2) + '",';
};

test('RWF-5: for a 555 KB .ts, a 700 KiB .json, a 1.2 MB .ts and a 2.6 MB .ts, every printed call runs as printed and does what it says', async (t) => {
  const gen = join(root, 'gen');
  rmSync(gen, { recursive: true, force: true });
  mkdirSync(gen);
  const cases = [
    { rel: 'gen/a.ts', body: fnFile(5_500), indexed: true },
    { rel: 'gen/b.json', body: '{\n' + Array.from({ length: 7_100 }, (_, i) => jsonLine(i + 1)).join('\n') + '\n  "end": 0\n}\n', indexed: false },
    { rel: 'gen/c.ts', body: fnFile(12_000), indexed: false },
    { rel: 'gen/d.ts', body: fnFile(26_000), indexed: false },
  ];
  // The questions go to a stand-in RLM that reads exactly what the real one would (projectSource), so a refusal shows.
  const asked = [];
  const qtools = codingTools(() => root, null, () => async (ref, q) => {
    asked.push(ref);
    const s = await projectSource(root, ref);
    return { answer: 'ok', coverage: s.coverage, spend: { tokens: 0 }, allowance: { tokens: 1 }, treeId: 't' };
  });
  const qread = (args) => qtools.find((x) => x.name === 'file.read').handler({ args, context: ctx('rwf5q') });
  const search = codeTools(() => root);
  const codeSearch = (args) => search.find((x) => x.name === 'code.search').handler({ args });

  for (const c of cases) {
    writeFileSync(join(root, c.rel), c.body);
    const size = Buffer.byteLength(c.body);
    const lines = c.body.split('\n');
    assert.ok(size > 524288, `${c.rel}: ${size}`);
    const msg = await refusal({ path: c.rel });
    assert.equal(msg, over512(c.rel, size, c.indexed), c.rel);
    const calls = callsIn(msg);
    assert.equal(calls.some((x) => x.tool === 'code.search'), c.indexed, `${c.rel}: code.search printed only where the index holds the file`);
    for (const call of calls) {
      if (call.tool === 'file.read' && call.args.question === undefined) {
        // A range: the text is exactly those lines up to the returned toLine; a cut read names the call that goes on.
        const check = async (args) => {
          const r = await read(args);
          assert.equal(r.text, lines.slice(args.fromLine - 1, r.toLine).join('\n'), `${c.rel} ${JSON.stringify(args)}`);
          assert.ok(r.text.length <= 60000);
          if (r.truncated) {
            assert.deepEqual(r.next, { tool: 'file.read', args: { path: c.rel, fromLine: r.toLine + 1, toLine: args.toLine } });
            assert.equal(r.coverage, `returned lines ${args.fromLine}-${r.toLine} of the ${args.fromLine}-${args.toLine} asked (the 60000-character limit); `
              + `continue with file.read ${JSON.stringify(r.next.args)}`);
          } else {
            assert.equal(r.coverage, `returned lines ${args.fromLine}-${r.toLine}`);
          }
          return r;
        };
        const first = await check(call.args);
        assert.equal(first.truncated, true, `${c.rel}: 2000 lines of 100 characters are over 60000`);
        const second = await check(first.next.args);
        assert.equal(second.fromLine, first.toLine + 1);
      } else if (call.tool === 'file.read') {
        const r = await qread(filled(call.args, 'q'));
        assert.equal(r.answer, 'ok', `${c.rel}: ${JSON.stringify(call.args)} was answered, not refused`);
        assert.match(r.coverage, /^read (all of|lines)/);
      } else {
        const args = filled(call.args, 'x');
        let ran;
        try { ran = await codeSearch(args); } catch (e) {
          if (`${e?.code ?? ''} ${e?.message ?? ''}`.includes('SCARLOOP_INDEX_UNAVAILABLE')) { t.skip('SCARLOOP_INDEX_UNAVAILABLE: the index addon is not built'); continue; }
          throw e;
        }
        assert.ok(Array.isArray(ran.hits), 'the printed code.search runs');
        // The 201st function: found, or the coverage names a.ts among the files whose symbols are cut at 200.
        const r = await codeSearch({ kind: 'definition', query: 'fn_00201' });
        const found = r.hits.some((h) => h.name === 'fn_00201' && h.path === c.rel);
        if (!found) {
          assert.match(r.coverage, /files list only their first 200 symbols \([^)]*gen\/a\.ts/);
          assert.equal(r.complete, false);
        }
      }
    }
  }
  assert.deepEqual(asked, ['gen/a.ts', 'gen/b.json', 'gen/c.ts', 'gen/d.ts#L1-20000']);
});

test('RWF-6: a whole read over 60000 characters ends at the last whole line; a line alone over it returns its first 60000', async () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `${String(i + 1).padStart(4, '0')} ${'z'.repeat(95)}`);
  writeFileSync(join(root, 'wide.txt'), lines.join('\n') + '\n');
  const r = await read({ path: 'wide.txt' });
  // 100 characters a line plus its \n: 594 lines are 59993 characters, 595 would be 60094.
  assert.equal(r.toLine, 594);
  assert.equal(r.text, lines.slice(0, 594).join('\n'));
  assert.equal(r.truncated, true);
  assert.deepEqual(r.next, { tool: 'file.read', args: { path: 'wide.txt', fromLine: 595, toLine: 1001 } });
  assert.equal(r.coverage, 'returned lines 1-594 of the 1-1001 asked (the 60000-character limit); continue with file.read {"path":"wide.txt","fromLine":595,"toLine":1001}');
  assert.equal(Object.keys(r)[0], 'coverage');

  writeFileSync(join(root, 'long.txt'), 'a\n' + 'b'.repeat(70_000) + '\nc\n');
  const l = await read({ path: 'long.txt', fromLine: 2, toLine: 3 });
  assert.equal(l.toLine, 2);
  assert.equal(l.text, 'b'.repeat(60_000));
  assert.equal(l.truncated, true);
  assert.deepEqual(l.next, { tool: 'file.read', args: { path: 'long.txt', fromLine: 3, toLine: 3 } });
  assert.equal(l.coverage, 'line 2 is over 60000 characters: returned its first 60000; ask a question about it: file.read {"path":"long.txt","fromLine":2,"toLine":2,"question":"…"}'
    + '; continue with file.read {"path":"long.txt","fromLine":3,"toLine":3}');
  // A read that is not cut has no `next`.
  const s = await read({ path: 'long.txt', fromLine: 3, toLine: 3 });
  assert.equal(s.truncated, false);
  assert.equal(s.coverage, 'returned lines 3-3');
  assert.equal('next' in s, false);
});

test('RWF-8: a read from past the last line says how many lines the file has and that nothing is there', async () => {
  // 6501 lines, each ending in \n: file.read counts 6502 (the empty one after the last \n).
  writeFileSync(join(root, 'short.txt'), numbered(6501));
  for (const args of [{ path: 'short.txt', fromLine: 7000 }, { path: 'short.txt', fromLine: 7000, toLine: 7100 }, { path: 'short.txt', fromLine: 6503 }]) {
    const r = await read(args);
    assert.equal(r.lines, 6502);
    assert.equal(r.text, '', JSON.stringify(args));
    assert.equal(r.coverage, `the file has 6502 lines: nothing at line ${args.fromLine} or after`, JSON.stringify(args));
    assert.equal(r.truncated, false);
    assert.equal('next' in r, false);
  }
  // The last line itself is still a read.
  assert.equal((await read({ path: 'short.txt', fromLine: 6502 })).coverage, 'returned lines 6502-6502');
});

test('RWF-9: a line over 60000 characters: the coverage prints the question AND the continue call when a line follows in the asked range', async () => {
  writeFileSync(join(root, 'mid.txt'), 'a\n' + 'b'.repeat(70_000) + '\nc\nd');
  const ask = 'line 2 is over 60000 characters: returned its first 60000; ask a question about it: file.read {"path":"mid.txt","fromLine":2,"toLine":2,"question":"…"}';
  // In the middle (no toLine: the asked range ends at the file's last line, 4).
  const m = await read({ path: 'mid.txt', fromLine: 2 });
  assert.equal(m.text, 'b'.repeat(60_000));
  assert.deepEqual(m.next, { tool: 'file.read', args: { path: 'mid.txt', fromLine: 3, toLine: 4 } });
  assert.equal(m.coverage, ask + '; continue with file.read {"path":"mid.txt","fromLine":3,"toLine":4}');
  // The last asked line: no continue, no next.
  const l = await read({ path: 'mid.txt', fromLine: 2, toLine: 2 });
  assert.equal(l.text, 'b'.repeat(60_000));
  assert.equal(l.coverage, ask);
  assert.equal('next' in l, false);
});

test('RWF-7: code.search is printed for an indexed .ts of exactly 1048576 bytes (INDEX_PARSE_BYTES), not for 1048577', async () => {
  for (const [rel, size, indexed] of [['at1m.ts', 1048576, true], ['past1m.ts', 1048577, false]]) {
    try {
      sparse(rel, size);
      assert.equal(statSync(join(root, rel)).size, size);
      const msg = await refusal({ path: rel });
      assert.equal(msg.includes('find a name in it: code.search'), indexed, `${rel}: ${msg}`);
      assert.equal(msg, over512(rel, size, indexed));
    } finally {
      rmSync(join(root, rel), { force: true });
    }
  }
});
