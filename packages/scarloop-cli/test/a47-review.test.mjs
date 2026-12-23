// code-review follow-up (F1, F4, F8, F9). Written before the code: most of these fail on today's harness. F1: the boot
// refuses a stale runtime without askScope. F4: an ask card's args are cut by depth, by type for path/command, and as
// a whole above ASK_CARD_MAX. F8: only true or 'always' is a yes (harness acp path and memory-run). F9: the harness
// clears its askWhys map when a run ends. Review round 3 (written before the code):
//   R3-2                a command (or path) that fits alone is shown whole even when other fields push the card over the cap.
//   R3-3                a 100 KB path with 5,000 keys stays under the cap; the path is cut and says so.
//   nit-surrogate       a cut never splits a surrogate pair (content cut, path cut, the last stage's 1,024 cut).
//   nit-nested-command  a nested command and shell.run args[] over 16K are cut with a plain mark that says so.
//   nit-surrogate-bounds a plain cut keeps exactly the limit; a pair that ends at the limit stays whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
// A namespace import, so a not-yet-written export is undefined (a failing row), not a load error for the whole file.
import * as H from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { createMemoryRun } from '../src/memory-run.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const SOURCE = readFileSync(new URL('../src/harness.mjs', import.meta.url), 'utf8');
// Source censuses match the code with its comments removed, so a commented-out line cannot pass.
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
const bytes = (card) => Buffer.byteLength(JSON.stringify(card), 'utf8');

// Copied from memory-wiring.test.mjs (not exported there).
const QUOTE = 'on Sundays the shop closes at 7 pm';
const REMEMBER = 'remember: ' + QUOTE;
const rememberOf = (o = {}) => ({ name: 'shop-hours', quote: QUOTE, about: ['shop-hours'], needed_for: ['bookings'], kind: 'fact', ...o });
const talk2 = (about = [], extra = {}) => ({ v: 2, kind: 'talk', summary: 'a plain question', needs: [], success: [], about, ...extra });

// Copied from ask-pairing.test.mjs; `extraDeps` is assigned after makeDeps (makeDeps drops unknown keys).
async function harness(script, extra = {}, extraDeps = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let i = 0;
  const provider = { name: 's', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await H.startHarness(Object.assign(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000, ...extra }), extraDeps));
  return { h, proj };
}

test('F1: checkRuntimeAskScope refuses a runtime without askScope.getStore and accepts the built runtime', async () => {
  assert.equal(typeof H.checkRuntimeAskScope, 'function', 'checkRuntimeAskScope is not exported');
  for (const r of [{}, { askScope: {} }, undefined]) {
    let err = null;
    try { H.checkRuntimeAskScope(r); } catch (e) { err = e; }
    assert.ok(err instanceof Error, 'no throw for ' + JSON.stringify(r));
    assert.match(err.message, /^ASK_SCOPE:.*rebuild dist\/runtime\.mjs/);
  }
  const runtime = await import('../dist/runtime.mjs');
  assert.equal(H.checkRuntimeAskScope(runtime), undefined);
});

test('F1 census: the boot checks the runtime on the line right after loadRuntime()', () => {
  assert.match(code(SOURCE), /const runtime = await loadRuntime\(\);\n\s*checkRuntimeAskScope\(runtime\);/);
});

test('N1: a runtime whose ask scope has the wrong shape is refused (S2c review: the shape is 3; shapes 1, 2 and 4 are refused)', async () => {
  const ASK_SCOPE_SHAPE = H.ASK_SCOPE_SHAPE;
  const rt = await import('../dist/runtime.mjs');
  assert.equal(ASK_SCOPE_SHAPE, 3, 'harness ASK_SCOPE_SHAPE');
  assert.equal(rt.ASK_SCOPE_SHAPE, 3, 'runtime ASK_SCOPE_SHAPE');
  assert.equal(rt.ASK_SCOPE_SHAPE, ASK_SCOPE_SHAPE);
  const refused = (r, why) => {
    let err = null;
    try { H.checkRuntimeAskScope(r); } catch (e) { err = e; }
    assert.ok(err instanceof Error, 'no throw for ' + why);
    assert.match(err.message, /rebuild dist\/runtime\.mjs/);
  };
  refused({ askScope: { getStore: () => null } }, 'a stub scope with no shape constant');
  refused({ askScope: rt.askScope }, 'a round-1 bundle (no shape constant)');
  refused({ askScope: rt.askScope, ASK_SCOPE_SHAPE: 1 }, 'shape 1');
  refused({ askScope: rt.askScope, ASK_SCOPE_SHAPE: ASK_SCOPE_SHAPE - 1 }, 'shape 2 (one below)');
  refused({ askScope: rt.askScope, ASK_SCOPE_SHAPE: ASK_SCOPE_SHAPE + 1 }, 'shape 4 (one above)');
  assert.equal(H.checkRuntimeAskScope(rt), undefined);
});

test('F4-depth: a value nested deeper than 4 levels is marked as cut, never a silent {} or []', () => {
  const s = JSON.stringify(H.askArgs({ content: { a: { b: { c: { d: { e: { f: 'deep' } } } } } } }));
  assert.ok(s.includes('[cut: nested deeper than 4 levels]'), s);
  assert.ok(!s.includes('deep"'), s);
  assert.ok(!/"deep"/.test(s), s);
  const arr = JSON.stringify(H.askArgs({ content: [[[[[['deep']]]]]] }));
  assert.ok(arr.includes('[cut: nested deeper than 4 levels]'), arr);
  assert.ok(!/"deep"/.test(arr), arr);
});

test('F4-type: path and command are kept whole only when they are strings', () => {
  const c = H.askArgs({ command: { x: 'y'.repeat(40000) } }).command;
  assert.equal(typeof c?.x, 'string');
  assert.ok(c.x.length < 40000, 'a non-string command was not cut: ' + c.x.length);
  assert.ok(c.x.includes('cut'));
  const p = H.askArgs({ path: ['p'.repeat(20000)] }).path;
  assert.ok(Array.isArray(p) && typeof p[0] === 'string');
  assert.ok(p[0].length < 20000, 'a non-string path was not cut: ' + p[0].length);
  assert.equal(H.askArgs({ path: 'q'.repeat(20000) }).path.length, 20000);
  assert.equal(H.askArgs({ command: 'r'.repeat(20000) }).command.length, 20000);
});

const withinCap = (card) => {
  assert.equal(H.ASK_CARD_MAX, 65536);
  assert.ok(bytes(card) <= H.ASK_CARD_MAX, 'card is ' + bytes(card) + ' bytes');
};

test('N2-patch: a file.patch with five 16 KB changes still shows every path', () => {
  const a = { changes: [0, 1, 2, 3, 4].map((i) => ({ path: 'src/f' + i + '.js', oldText: 'a', newText: 'x'.repeat(16 * 1024) })) };
  const card = H.askArgs(a);
  withinCap(card);
  assert.ok(Array.isArray(card.changes), 'changes is not an array: ' + JSON.stringify(card.changes)?.slice(0, 200));
  assert.equal(card.changes.length, 5);
  for (let i = 0; i < 5; i++) assert.equal(card.changes[i].path, 'src/f' + i + '.js');
  assert.ok(String(card.changes[0].newText).includes('cut'), 'newText has no cut mark');
});

test('N2-nested-path: long nested paths stay whole while their contents shrink to the last step', () => {
  const p = (i) => 'dir/' + 'n'.repeat(300) + '/f' + i + '.js';
  const a = { changes: Array.from({ length: 100 }, (_, i) => ({ path: p(i), oldText: 'a', newText: 'x'.repeat(16 * 1024) })) };
  const card = H.askArgs(a);
  assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') <= H.ASK_CARD_MAX);
  assert.equal(card.changes.length, 100);
  for (let i = 0; i < 100; i += 1) assert.equal(card.changes[i].path, p(i), 'path ' + i + ' whole');
  assert.ok(card.changes[0].newText.length < 1024 && card.changes[0].newText.includes('cut'), 'contents cut to the 256 step');
});

test('N2-keys: 5,000 small keys cannot exceed the cap', () => {
  const a = { ...Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['k' + i, 'v' + i])), path: 'p.txt' };
  const card = H.askArgs(a);
  withinCap(card);
  assert.equal(card.path, 'p.txt');
  assert.equal(typeof card.cut, 'string');
  assert.match(card.cut, /\d+ bytes/);
});

test('N2-command: a 200 KB command is cut with a visible mark and does not hide the other fields', () => {
  const card = H.askArgs({ command: 'echo ' + 'y'.repeat(200 * 1024), cwd: 'sub', timeoutMs: 5 });
  withinCap(card);
  assert.ok(card.command.length < 200 * 1024, 'command is ' + card.command.length);
  assert.ok(card.command.includes('cannot be shown whole'), 'no mark on the command');
  assert.equal(card.cwd, 'sub');
  assert.equal(card.timeoutMs, 5);
});

test('N2-bytes: 45,000 Devanagari characters are counted in bytes', () => {
  // N2: 45,000 characters (under the cap in UTF-16 units), about 135 KB in UTF-8 (over it in bytes).
  const card = H.askArgs({ a: 'क'.repeat(15000), b: 'क'.repeat(15000), c: 'क'.repeat(15000) });
  withinCap(card);
  assert.ok(String(card.a).includes('cut'), 'a has no cut mark');
});

test('N2-path: a path is whole when it fits, and the card says so in words when it cannot', () => {
  const p = 'd'.repeat(300);
  assert.equal(H.askArgs({ path: p, content: 'c' }).path, p);
  const card = H.askArgs({ path: 'p'.repeat(70 * 1024) });
  withinCap(card);
  assert.ok(String(card.path).includes('cannot be shown whole'), 'no mark on the path');
});

test('N2-small: a card under the cap is unchanged', () => {
  assert.deepEqual(H.askArgs({ a: 'x'.repeat(100), path: 'q' }), { a: 'x'.repeat(100), path: 'q' });
});

test('F8-harness: isYesAnswer is true only for true and \'always\'', () => {
  assert.equal(typeof H.isYesAnswer, 'function', 'isYesAnswer is not exported');
  for (const a of [true, 'always']) assert.equal(H.isYesAnswer(a), true, JSON.stringify(a));
  for (const a of [{ no: 'x' }, 'yes', 1, undefined, null, false, 'true']) assert.equal(H.isYesAnswer(a), false, JSON.stringify(a));
});

test('F8-harness census: the acp permission path uses isYesAnswer', () => {
  assert.match(code(SOURCE), /allow = isYesAnswer\(await ask\(/);
});

async function memoryAsk(answer) {
  const { createMemoryChain } = await import('../dist/runtime.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-mem-'));
  const mr = createMemoryRun({ notesDir: dir, chain: createMemoryChain(), now: () => 0 });
  const m = mr.begin();
  let writes = 0;
  await mr.choose(m, { front: { verdict: 'plan', goal: talk2(['shop-hours'], { remember: rememberOf() }) }, message: REMEMBER,
    mode: 'ask', ask: async () => answer, writable: true, scan: () => ({ ok: true }), lessons: [], invoke: async () => { writes += 1; return {}; } });
  return { m, writes };
}

for (const answer of [{ no: 'x' }, 'yes', 1]) {
  test(`F8-memory: an ask answered ${JSON.stringify(answer)} is a no: nothing is written`, async () => {
    const { m, writes } = await memoryAsk(answer);
    assert.equal(writes, 0, 'the note was written on ' + JSON.stringify(answer));
    assert.equal(m.view.notSaved, 'you said no');
  });
}

test('F8-memory: an ask answered true writes', async () => {
  const { writes } = await memoryAsk(true);
  assert.ok(writes >= 1, 'a yes did not write');
});

test('F9: the harness clears its askWhys map when a run ends (an unread no does not stay)', async (t) => {
  let seen;
  const c = await harness([{ calls: [['file.write', { path: 'n.txt', content: 'x\n' }]] }, { text: 'done' }], {}, { onAskWhys: (m) => { seen = m; } });
  t.after(() => c.h.stop());
  let token = null;
  let asks = 0;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write', cwd: c.proj, mode: 'ask' }, (e) => {
    if (e.type === 'run') token = e.cancelToken;
    if (e.type === 'ask') {
      asks += 1;
      seen?.set(randomUUID(), 'person'); // an unread no, as an asker that never reads askWhy leaves
      harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow: false });
    }
  }, 30_000);
  assert.equal(r.status, 200);
  assert.equal(asks, 1);
  assert.ok(seen instanceof Map, 'deps.onAskWhys was not called with the askWhys map');
  assert.equal(seen.size, 0, 'askWhys still holds ' + seen.size + ' entries after the run ended');
});

// ---- Review round 3 ----

const fields200 = () => Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['f' + i, 'v'.repeat(250)]));
const keys5000 = () => Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['k' + i, 'v' + i]));

test('R3-2: a command that fits alone is shown whole even when other fields push the card over the cap', () => {
  const command = 'c'.repeat(20004);
  const card = H.askArgs({ command, ...fields200() });
  withinCap(card);
  assert.equal(card.command, command, 'command whole');
  assert.equal(typeof card.cut, 'string');
  assert.match(card.cut, /left off/);
  const path = 'p'.repeat(20004);
  const pcard = H.askArgs({ path, ...fields200() });
  withinCap(pcard);
  assert.equal(pcard.path, path, 'path whole');
  assert.equal(typeof pcard.cut, 'string');
  assert.match(pcard.cut, /left off/);
});

test('R3-3: a 100 KB path with 5,000 keys stays under the cap; the path is cut and says so', () => {
  const card = H.askArgs({ path: 'p'.repeat(100 * 1024), ...keys5000() });
  withinCap(card);
  assert.ok(card.path.length < 100 * 1024, 'path is ' + card.path.length);
  assert.ok(String(card.path).includes('cannot be shown whole'), 'no mark on the path');
});

test('nit-surrogate: a cut never splits a surrogate pair', () => {
  const lone = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
  const e = String.fromCodePoint(0x1F600);
  // (a) a content cut at 16,384 lands inside the pair.
  const a = H.askArgs({ path: 'f.txt', content: 'a'.repeat(16383) + e + 'b'.repeat(100) });
  assert.ok(String(a.content).includes('cut'), '(a) no cut mark');
  assert.equal(lone(a.content), false, '(a) content cut split a surrogate pair');
  // (b) a path cut at 16,384 lands inside the pair.
  const b = H.askArgs({ path: 'p'.repeat(16383) + e + 'p'.repeat(70 * 1024) });
  withinCap(b);
  assert.ok(String(b.path).includes('cannot be shown whole'), '(b) no mark on the path');
  assert.equal(lone(b.path), false, '(b) path cut split a surrogate pair');
  // (c) the last stage's 1,024 cut lands inside the pair.
  const c = H.askArgs({ path: 'p'.repeat(1023) + e + 'p'.repeat(100 * 1024), ...keys5000() });
  withinCap(c);
  assert.equal(lone(c.path), false, '(c) 1,024 cut split a surrogate pair');
});

test('nit-nested-command: a nested command and shell.run args[] over 16K are cut with a plain mark that says so', () => {
  const card = H.askArgs({ opts: { command: 'c'.repeat(20000) } });
  assert.ok(card.opts.command.length < 20000, 'nested command is ' + card.opts.command.length);
  assert.ok(card.opts.command.includes('[cut: 20000 characters]'), 'no plain mark on the nested command');
  const sh = H.askArgs({ command: 'echo', args: ['x'.repeat(20000)] });
  assert.equal(sh.command, 'echo');
  assert.ok(sh.args[0].includes('[cut: 20000 characters]'), 'no plain mark on args[0]');
});

test('nit-surrogate-bounds: a plain cut keeps exactly the limit; a pair that ends at the limit stays whole', () => {
  const e = String.fromCodePoint(0x1F600);
  const plain = H.askArgs({ path: 'f', content: 'a'.repeat(20000) });
  assert.ok(String(plain.content).startsWith('a'.repeat(16384) + ' ...[cut'), 'plain cut: ' + JSON.stringify(String(plain.content).slice(16380, 16420)));
  const pair = H.askArgs({ path: 'f', content: 'a'.repeat(16382) + e + 'b'.repeat(5000) });
  assert.ok(String(pair.content).startsWith('a'.repeat(16382) + e + ' ...[cut'), 'pair at the limit: ' + JSON.stringify(String(pair.content).slice(16378, 16420)));
});

//   M4-shape  the ask scope's shape is 3 (2 + the inner fresh guard) in the harness and the built runtime; a shape-2 bundle is refused.
test('M4-shape: ASK_SCOPE_SHAPE is 3 in the harness and the built runtime; a shape-2 runtime is refused', async () => {
  const rt = await import('../dist/runtime.mjs');
  assert.equal(H.ASK_SCOPE_SHAPE, 3, 'harness ASK_SCOPE_SHAPE');
  assert.equal(rt.ASK_SCOPE_SHAPE, 3, 'built runtime ASK_SCOPE_SHAPE (rebuild dist/runtime.mjs)');
  let err = null;
  try { H.checkRuntimeAskScope({ askScope: rt.askScope, ASK_SCOPE_SHAPE: 2 }); } catch (e) { err = e; }
  assert.ok(err instanceof Error, 'a shape-2 runtime (an old bundle) was accepted');
  assert.match(err.message, /rebuild dist\/runtime\.mjs/);
  assert.equal(H.checkRuntimeAskScope(rt), undefined, 'the built runtime is accepted');
});
