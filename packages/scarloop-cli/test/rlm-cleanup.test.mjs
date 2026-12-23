// F2 (2026-12-01): every RLM tree folder is removed when its tree ends, whatever happened (a cell that throws, runs past
// its time, is cancelled, or a runner that fails), and folders left by earlier processes are swept at harness start.
// Measured before the fix: 901 folders in the owner's ~/.cache/scarloop-rlm, 899 of them from a failed runner, whose
// rejected kernel promise made release() throw before it removed the folder. Every folder here is under a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { RunnerRlmSandbox, sweepRlmCache, RLM_TREE_DIR, RLM_SWEEP_AGE_MS } from '../dist/runtime.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

let unhandled = 0;
process.on('unhandledRejection', () => { unhandled++; });
/** No unhandled rejection, after giving a late one a few turns to arrive. */
async function noUnhandled() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(unhandled, 0, 'no unhandled rejection');
}

const hex8 = () => randomBytes(4).toString('hex');
const treeName = () => `rlm-${randomUUID()}-${hex8()}`;
const childName = () => `rlm-${randomUUID()}-c1-${hex8()}-${hex8()}`;
const tempBase = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-rlc-')));

/** A sandbox in a fresh tree folder under a temp cache, with one cell file written. */
async function sandbox(binary, code) {
  const dir = join(tempBase(), treeName());
  mkdirSync(dir);
  const sb = new RunnerRlmSandbox(dir, binary, 20_000);
  await sb.writeWorkspaceFile('cell-1.js', Buffer.from(code), { kind: 'create' });
  return { sb, dir };
}

test('RLC-0: the tree-folder shape matches a root and a child tree, and nothing else', () => {
  assert.ok(RLM_TREE_DIR.test(treeName()));
  assert.ok(RLM_TREE_DIR.test(childName()));
  assert.ok(!RLM_TREE_DIR.test('keep-me'));
  assert.ok(!RLM_TREE_DIR.test(`rlm-${randomUUID()}`));
  assert.ok(!RLM_TREE_DIR.test(treeName() + '/x'));
});

test('RLC-1: a cell that prints, then release: the folder is gone', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const { sb, dir } = await sandbox(RUNNER, 'console.log("hi there")');
  const r = await sb.exec({ command: 'node', args: ['cell-1.js'], timeoutMs: 5_000 });
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /hi there/);
  await sb.release();
  assert.equal(existsSync(dir), false);
  await noUnhandled();
});

test('RLC-2: a cell that throws, then release: the folder is gone', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const { sb, dir } = await sandbox(RUNNER, 'throw new Error("boom")');
  const r = await sb.exec({ command: 'node', args: ['cell-1.js'], timeoutMs: 5_000 });
  assert.equal(r.exitCode, 1);
  assert.match(r.stdout, /boom/);
  await sb.release();
  assert.equal(existsSync(dir), false);
  await noUnhandled();
});

test('RLC-3: a cell past its time, then release: the folder is gone', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const { sb, dir } = await sandbox(RUNNER, 'while (true) {}');
  await sb.exec({ command: 'node', args: ['cell-1.js'], timeoutMs: 1_500 });
  await sb.release();
  assert.equal(existsSync(dir), false);
  await noUnhandled();
});

test('RLC-4: a cell cancelled 300 ms in, then release: the folder is gone', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const { sb, dir } = await sandbox(RUNNER, 'const end = Date.now() + 4000; while (Date.now() < end) {}');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const started = Date.now();
  const r = await sb.exec({ command: 'node', args: ['cell-1.js'], timeoutMs: 10_000 }, ac.signal);
  assert.equal(r.exitCode, null);
  assert.ok(Date.now() - started < 3_000, 'the cancel returned at once');
  await sb.release();
  assert.equal(existsSync(dir), false);
  await noUnhandled();
});

test('RLC-5: the runner fails (prints non-JSON; a missing binary): terminated, release resolves, the folder is gone, nothing unhandled', async () => {
  const bin = join(tempBase(), 'bad-runner.sh');
  writeFileSync(bin, '#!/bin/sh\necho not-json\n');
  chmodSync(bin, 0o755);
  for (const binary of [bin, join(tempBase(), 'no-such-runner')]) {
    const { sb, dir } = await sandbox(binary, 'console.log(1)');
    const r = await sb.exec({ command: 'node', args: ['cell-1.js'], timeoutMs: 2_000 });
    assert.equal(r.sandboxTerminated, true, binary);
    await sb.release(); // resolves: before the fix it threw the runner's error here
    assert.equal(existsSync(dir), false, `the folder is gone (${binary})`);
    assert.ok(sb.kernelError, 'the runner\'s error is kept');
  }
  await noUnhandled();
});

// ---- through the harness (helpers as in rlm.test.mjs) -------------------------------------------------------------

const usage = { promptTokens: 10, completionTokens: 10, totalTokens: 20 };
const reply = (content, toolCalls = []) => ({ content, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage, model: 's' });

function models({ agent, root }) {
  const seen = { agent: [], root: [] };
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
          return reply(root[Math.min(r++, root.length - 1)]);
        }
        if (system.startsWith('Answer the question using only the provided context slice')) return reply('helper says nothing');
        seen.agent.push(JSON.stringify(req.messages ?? []));
        const step = agent[Math.min(a++, agent.length - 1)];
        return reply(step.text ?? null, (step.calls ?? []).map(([name, args], n) => ({ id: `c${a}-${n}`, name, args })));
      },
    },
  };
}

/** The harness of rlm.test.mjs; `before(userHome)` runs before it starts; `binary` = the sandbox runner it uses. */
async function project(m, before = () => {}, binary = RUNNER) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  before(userHome);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: binary };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => m.provider }));
  return { h, proj, userHome, run: async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout) };
}

const noise = (n) => Array.from({ length: n }, (_, i) => `NOISE-LINE-${i} lorem ipsum dolor sit amet`).join('\n');

test('RLC-6: a whole tree to its end through the harness: the cache folder (under the temp home) holds nothing after', async (t) => {
  if (!existsSync(RUNNER)) { t.skip('sandbox runner not built'); return; }
  const m = models({
    agent: [{ calls: [['file.read', { path: 'big.txt', question: 'What is the secret code?' }]] }, { text: 'The code is 4417.' }],
    root: ["```js\nconst t = RLM.context();\nconst i = t.indexOf('secret code is');\nconsole.log(t.slice(i, i + 25));\n```", 'FINAL: 4417'],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.txt'), noise(3000) + '\nthe secret code is 4417\n' + noise(2000));
  const out = await c.run('find the code');
  assert.equal(out.toolCalls[0].state, 'READ');
  const cache = join(c.userHome, '.cache', 'scarloop-rlm');
  assert.equal(existsSync(cache), true, 'the tree ran in the temp home\'s cache');
  assert.deepEqual(readdirSync(cache), [], 'the tree folder was removed');
  await noUnhandled();
});

test('RLC-7: the sweep removes only old tree folders, never through a link, never outside the cache folder', async () => {
  const base = tempBase();
  const cache = join(base, 'scarloop-rlm');
  mkdirSync(cache);
  const twoDaysAgo = new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
  const make = (dir, old) => { mkdirSync(dir); writeFileSync(join(dir, 'cell-1.js'), 'x'); if (old) utimesSync(dir, twoDaysAgo, twoDaysAgo); return dir; };
  const oldTree = make(join(cache, treeName()), true);
  const oldChild = make(join(cache, childName()), true);
  const young = make(join(cache, treeName()), false);
  const keepMe = make(join(cache, 'keep-me'), true);
  const outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'precious.txt'), 'keep');
  const link = join(cache, treeName());
  symlinkSync(outside, link);
  lutimesSync(link, twoDaysAgo, twoDaysAgo);
  const sibling = make(join(base, treeName()), true);

  const r = await sweepRlmCache(cache);
  assert.deepEqual(r.removed.sort(), [oldTree, oldChild].map((p) => p.slice(cache.length + 1)).sort());
  assert.equal(r.kept, 3);
  assert.equal(existsSync(oldTree), false);
  assert.equal(existsSync(oldChild), false);
  assert.equal(existsSync(young), true);
  assert.equal(existsSync(keepMe), true);
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'the link is kept');
  assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep', 'the folder it points to is untouched');
  assert.equal(existsSync(sibling), true, 'a folder next to the cache is untouched');

  // The boundary: exactly RLM_SWEEP_AGE_MS old is kept, one ms more is removed.
  const edge = make(join(cache, treeName()), false);
  utimesSync(edge, 1_700_000_000, 1_700_000_000);
  const m = statSync(edge).mtimeMs;
  assert.equal(m, 1_700_000_000_000);
  const kept = await sweepRlmCache(cache, { now: () => m + RLM_SWEEP_AGE_MS });
  assert.equal(kept.removed.length, 0);
  assert.equal(existsSync(edge), true);
  const gone = await sweepRlmCache(cache, { now: () => m + RLM_SWEEP_AGE_MS + 1 });
  assert.deepEqual(gone.removed, [edge.slice(cache.length + 1)]);
  assert.equal(existsSync(edge), false);
  assert.equal(existsSync(young), true, 'the young one is still there (its age is now, not the edge time)');
  await noUnhandled();
});

test('RLC-8: a cache folder that is itself a symlink is never swept', async () => {
  const base = tempBase();
  const real = join(base, 'real-cache');
  mkdirSync(real);
  const old = join(real, treeName());
  mkdirSync(old);
  const twoDaysAgo = new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
  utimesSync(old, twoDaysAgo, twoDaysAgo);
  const link = join(base, 'scarloop-rlm');
  symlinkSync(real, link);
  const r = await sweepRlmCache(link);
  assert.deepEqual(r, { removed: [], kept: 0 });
  assert.equal(existsSync(old), true);
  // A missing folder: nothing to do, no error.
  assert.deepEqual(await sweepRlmCache(join(base, 'missing', 'scarloop-rlm')), { removed: [], kept: 0 });
  await noUnhandled();
});

test('RLC-10: a cache folder that is a link, named with a trailing "/", is never swept (lstat of "link/" would follow it)', async () => {
  const base = tempBase();
  const real = join(base, 'real-cache');
  mkdirSync(real);
  const old = join(real, treeName());
  mkdirSync(old);
  writeFileSync(join(old, 'cell-1.js'), 'x');
  const twoDaysAgo = new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
  utimesSync(old, twoDaysAgo, twoDaysAgo);
  const link = join(base, 'scarloop-rlm');
  symlinkSync(real, link);
  assert.deepEqual(await sweepRlmCache(link + '/'), { removed: [], kept: 0 });
  assert.equal(existsSync(join(old, 'cell-1.js')), true, 'the old tree folder behind the link is untouched');
  await noUnhandled();
});

test('RLC-11: the runner fails during a tree: the agent is told the runner\'s reason (RLM_SANDBOX_FAILED), not a bare code', async (t) => {
  const bin = join(tempBase(), 'bad-runner.sh');
  writeFileSync(bin, '#!/bin/sh\necho not-json\n');
  chmodSync(bin, 0o755);
  const m = models({
    agent: [{ calls: [['file.read', { path: 'small.txt', question: 'What is the code?' }]] }, { text: 'done' }],
    root: ["```js\nconsole.log(RLM.context().slice(0, 20));\n```", 'FINAL: 4417'],
  });
  const c = await project(m, () => {}, bin);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'small.txt'), 'the code is 4417\n');
  await c.run('find the code');
  assert.ok(m.seen.agent.length >= 2, 'the agent was asked again after the read');
  assert.ok(m.seen.agent[1].includes('RLM_SANDBOX_FAILED: the sandbox runner failed: sandbox runner printed non-JSON'), m.seen.agent[1].slice(-2000));
  const cache = join(c.userHome, '.cache', 'scarloop-rlm');
  if (existsSync(cache)) assert.deepEqual(readdirSync(cache), [], 'the failed tree\'s folder was removed');
  await noUnhandled();
});

test('RLC-12: a tree-named link in the cache to an OLD tree-named folder outside: the link is kept, the folder and its file intact', async () => {
  const base = tempBase();
  const cache = join(base, 'scarloop-rlm');
  mkdirSync(cache);
  const twoDaysAgo = new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
  const outside = join(base, treeName());
  mkdirSync(outside);
  writeFileSync(join(outside, 'precious.txt'), 'keep');
  utimesSync(outside, twoDaysAgo, twoDaysAgo);
  const link = join(cache, treeName());
  symlinkSync(outside, link);
  lutimesSync(link, twoDaysAgo, twoDaysAgo);
  const r = await sweepRlmCache(cache);
  assert.deepEqual(r, { removed: [], kept: 1 });
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'the link is kept (judged as a link, never as what it points to)');
  assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep');
  await noUnhandled();
});

test('RLC-13: the tree-folder shape is anchored at the start: x-<tree> and anything-<tree> are kept by the sweep', async () => {
  const name = treeName();
  assert.ok(RLM_TREE_DIR.test(name));
  assert.equal(RLM_TREE_DIR.test('x' + name), false);
  const base = tempBase();
  const cache = join(base, 'scarloop-rlm');
  mkdirSync(cache);
  const twoDaysAgo = new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
  const make = (n) => { const d = join(cache, n); mkdirSync(d); writeFileSync(join(d, 'f'), 'x'); utimesSync(d, twoDaysAgo, twoDaysAgo); return d; };
  const x = make(`x-${name}`);
  const anything = make(`anything-${name}`);
  const real = make(name);
  const r = await sweepRlmCache(cache);
  assert.deepEqual(r, { removed: [name], kept: 2 });
  assert.equal(existsSync(join(x, 'f')), true);
  assert.equal(existsSync(join(anything, 'f')), true);
  assert.equal(existsSync(real), false);
  await noUnhandled();
});

// ---- RLC-14..19: the sweep's root is refused unless it is an absolute folder named scarloop-rlm ------------------------
// Never anything in the real cwd or the real home: the relative roots run in a fresh temp folder (chdir back in finally).

const twoDaysAgoDate = () => new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
/** An OLD tree-named folder holding a marker file, in `dir`; returns the marker's path. */
const oldTreeWithMarker = (dir) => {
  const t = join(dir, treeName());
  mkdirSync(t, { recursive: true });
  const marker = join(t, 'marker.txt');
  writeFileSync(marker, 'keep');
  utimesSync(t, twoDaysAgoDate(), twoDaysAgoDate());
  return marker;
};

/** Sweep `root` from inside a fresh temp folder holding an old tree folder and a scarloop-rlm child with another. */
async function sweepFromTemp(root) {
  const cwd = tempBase();
  const markers = [oldTreeWithMarker(cwd), oldTreeWithMarker(join(cwd, 'scarloop-rlm'))];
  const back = process.cwd();
  process.chdir(cwd);
  try {
    return { r: await sweepRlmCache(root), markers };
  } finally {
    process.chdir(back);
  }
}

for (const [id, root, refused] of [
  ['RLC-14', '', 'the cache folder is not named (an empty path)'],
  ['RLC-15', '.', 'the cache folder "." is not an absolute path'],
  ['RLC-16', 'scarloop-rlm', 'the cache folder "scarloop-rlm" is not an absolute path'],
]) {
  test(`${id}: the sweep refuses the root ${JSON.stringify(root)} and deletes nothing in the current folder`, async () => {
    const { r, markers } = await sweepFromTemp(root);
    assert.deepEqual(r, { removed: [], kept: 0, refused });
    for (const m of markers) assert.equal(readFileSync(m, 'utf8'), 'keep', m);
    await noUnhandled();
  });
}

test('RLC-17: the sweep refuses the filesystem root (only the return value is checked; nothing is placed there)', async () => {
  assert.deepEqual(await sweepRlmCache('/'), { removed: [], kept: 0, refused: 'the cache folder is the filesystem root' });
  await noUnhandled();
});

test('RLC-18: the sweep refuses the home folder (only the return value is checked; nothing is placed there)', async () => {
  assert.deepEqual(await sweepRlmCache(homedir()), { removed: [], kept: 0, refused: 'the cache folder is the home folder' });
  assert.deepEqual(await sweepRlmCache(homedir() + '/'), { removed: [], kept: 0, refused: 'the cache folder is the home folder' });
  await noUnhandled();
});

test('RLC-19: the sweep refuses an absolute folder not named scarloop-rlm; the old tree folder in it is untouched', async () => {
  const dir = join(tempBase(), 'cache');
  const marker = oldTreeWithMarker(dir);
  assert.deepEqual(await sweepRlmCache(dir), { removed: [], kept: 0, refused: `the cache folder "${dir}" is not named scarloop-rlm` });
  assert.equal(readFileSync(marker, 'utf8'), 'keep');
  await noUnhandled();
});

test('RLC-9: the harness sweeps its cache folder at start: an old tree folder is gone, a young one stays', async (t) => {
  let oldTree;
  let young;
  const m = models({ agent: [{ text: 'done' }], root: ['FINAL: none'] });
  const c = await project(m, (userHome) => {
    const cache = join(userHome, '.cache', 'scarloop-rlm');
    mkdirSync(cache, { recursive: true });
    oldTree = join(cache, treeName());
    mkdirSync(join(oldTree, 'rlm', 'queue'), { recursive: true });
    writeFileSync(join(oldTree, '.kernel.js'), 'x');
    const twoDaysAgo = new Date(Date.now() - 2 * RLM_SWEEP_AGE_MS);
    utimesSync(oldTree, twoDaysAgo, twoDaysAgo);
    young = join(cache, treeName());
    mkdirSync(young);
  });
  t.after(() => c.h.stop());
  assert.equal(existsSync(oldTree), false, 'the old tree folder was swept');
  assert.equal(existsSync(young), true, 'a young one is left (it may belong to a live tree)');
  await noUnhandled();
});
