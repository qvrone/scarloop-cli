// Checkpoints a person can restore (src/checkpoints.mjs): the shadow history outside the project, restore to step N
// byte for byte, a restore that is itself a checkpoint, a crash between write and rename that leaves no half file, the
// coding tools writing through it, and the REPL's /checkpoints and /restore N.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { checkpointStore, TMP_SUFFIX } from '../src/checkpoints.mjs';
import { startRepl } from '../src/repl.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const STORE = fileURLToPath(new URL('../src/checkpoints.mjs', import.meta.url));

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cp-')));
  const home = join(base, 'qhome');
  const project = join(base, 'proj');
  mkdirSync(project);
  return { home, project };
}
/** Every file in the project (relative path -> sha256), recursively. */
function tree(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p); else out[relative(root, p)] = sha(readFileSync(p));
    }
  };
  walk(root);
  return out;
}

test('CP-1: every write is checkpointed outside the project; restore to each step N is byte-identical; a restore is a checkpoint and undoes', () => {
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.txt'), 'a0\n');
  const binary = randomBytes(8192);
  writeFileSync(join(project, 'logo.bin'), binary);
  const store = checkpointStore(home, project);
  const snapshots = [];
  const step = (rel, bytes) => { snapshots.push(tree(project)); const r = store.write(rel, bytes, { run: 'run-1', tool: 'file.write' }); assert.equal(r.match, true); return r; };
  assert.equal(step('a.txt', 'a1\n').seq, 1);
  step('src/new.ts', 'export const n = 1;\n');
  step('logo.bin', Buffer.concat([binary, Buffer.from([0, 255, 0, 10])]));
  step('a.txt', 'a2\n');
  // Writing the same bytes again is not a change: no checkpoint.
  assert.equal(store.write('a.txt', 'a2\n').seq, null);
  const head = tree(project);
  // The shadow history is outside the project and its git: the project holds only its own files.
  assert.deepEqual(Object.keys(head).sort(), ['a.txt', 'logo.bin', 'src/new.ts']);
  assert.ok(!store.dir.startsWith(project));
  assert.equal(store.list().length, 4);

  for (let n = 1; n <= 4; n += 1) {
    const r = store.restore(n);
    assert.deepEqual(tree(project), snapshots[n - 1], `restore to ${n}`);
    const undo = store.restore(r.seq);
    assert.deepEqual(tree(project), head, `undo of restore to ${n}`);
    assert.equal(store.list().at(-2).kind, 'restore');
    assert.equal(store.list().at(-2).restoredTo, n);
    assert.equal(undo.files.length, r.files.length);
  }
  // Restore to 2 removes the file created at 2; the bytes of every other file are the originals, byte for byte.
  store.restore(2);
  assert.equal(existsSync(join(project, 'src/new.ts')), false);
  assert.ok(readFileSync(join(project, 'logo.bin')).equals(binary));
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'a1\n');
  // Already there: nothing recorded.
  assert.equal(store.restore(2).seq, null);
  assert.throws(() => store.restore(999), /there is no checkpoint 999/);
});

test('CP-2: a crash between write and rename leaves the file whole and no half file once the store is opened again', () => {
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.txt'), 'original\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { checkpointStore } = await import(${JSON.stringify(STORE)});
    const store = checkpointStore(${JSON.stringify(home)}, ${JSON.stringify(project)}, { beforeRename: () => process.kill(process.pid, 'SIGKILL') });
    store.write('a.txt', 'NEW CONTENT THAT NEVER LANDS\\n'.repeat(1000));
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  // The crash really was between write and rename: the fully written temp file is there, the file itself is untouched.
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'original\n');
  const left = readdirSync(project).filter((n) => n.endsWith(TMP_SUFFIX));
  assert.equal(left.length, 1);
  // The next open (any write, restore or list-then-recover) removes it.
  const store = checkpointStore(home, project);
  store.recover();
  assert.deepEqual(readdirSync(project), ['a.txt']);
  // The checkpoint was recorded before the write; its "before" is the real content, so restoring to it changes nothing.
  assert.equal(store.list().length, 1);
  assert.equal(store.restore(1).seq, null);
  // The lock the killed process held is taken over (stale) or was never left: the store still writes.
  assert.equal(store.write('a.txt', 'second\n').match, true);
  store.restore(2);
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'original\n');
});

test('CP-3: a saved content that is missing or altered refuses the restore before any file is touched', () => {
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.txt'), 'zero\n');
  writeFileSync(join(project, 'b.txt'), 'bee\n');
  const store = checkpointStore(home, project);
  store.write('b.txt', 'bee 2\n');
  store.write('a.txt', 'one\n');
  writeFileSync(join(store.dir, 'objects', sha(Buffer.from('zero\n'))), 'tampered');
  const before = tree(project);
  assert.throws(() => store.restore(1), /does not match its hash; nothing was restored/);
  assert.deepEqual(tree(project), before);
});

test('CP-4: file.write and file.edit through the coding tools are checkpointed; /restore puts the bytes back', async () => {
  const runtime = await import('../dist/runtime.mjs');
  const { home, project } = fixture();
  writeFileSync(join(project, 'hello.js'), "console.log('hi')\n");
  const writer = (root, rel, content, meta) => checkpointStore(home, root).write(rel, content, meta);
  const tools = runtime.codingTools(() => project, undefined, undefined, () => writer);
  const tool = (name) => tools.find((t) => t.name === name);
  const ctx = { idempotencyKey: 'run-cp4:0123456789abcdef' };
  await tool('file.read').handler({ args: { path: 'hello.js' }, context: ctx });
  const e = await tool('file.edit').handler({ args: { path: 'hello.js', oldText: "'hi'", newText: "'hello'" }, context: ctx });
  assert.equal(e.match, true);
  assert.equal(e.checkpoint, 1);
  const w = await tool('file.write').handler({ args: { path: 'lib/new.js', content: 'module.exports = 1;\n' }, context: ctx });
  assert.equal(w.checkpoint, 2);
  const store = checkpointStore(home, project);
  assert.deepEqual(store.list().map((c) => [c.seq, c.tool, c.files[0].path]), [[1, 'file.edit', 'hello.js'], [2, 'file.write', 'lib/new.js']]);
  store.restore(1);
  assert.equal(readFileSync(join(project, 'hello.js'), 'utf8'), "console.log('hi')\n");
  assert.equal(existsSync(join(project, 'lib/new.js')), false);
  // Without a history configured the tools still write atomically (unique temp name, nothing left behind).
  const plain = runtime.codingTools(() => project);
  await plain.find((t) => t.name === 'file.write').handler({ args: { path: 'x.txt', content: 'x' }, context: { idempotencyKey: 'run-cp4b:0123456789abcdef' } });
  assert.deepEqual(readdirSync(project).filter((n) => n.endsWith(TMP_SUFFIX)), []);
});

test('CP-5: the REPL lists checkpoints with /checkpoints and restores with /restore N, which says how to undo it', async () => {
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.txt'), 'a0\n');
  const store = checkpointStore(home, project);
  store.write('a.txt', 'a1\n', { tool: 'file.write' });
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws', model: 'm' },
    runTask: async () => ({ status: 500, body: {} }), audit: async () => ({ stdout: '', stderr: '' }), checkpoints: store });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 30)); };
  await type('/checkpoints');
  await type('/restore 1');
  await type('/restore 7');
  input.end();
  await done;
  assert.match(text, /\n {2} {2}1 {2}edit +a\.txt/);
  assert.match(text, /✓ restored to before checkpoint 1: a\.txt {2}\(this is checkpoint 2; \/restore 2 undoes it\)/);
  assert.match(text, /✗ not restored: there is no checkpoint 7/);
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'a0\n');
});

test('CP-6: through the real harness (scripted model, no paid model): the agent\'s write and edit land in the project\'s shadow history', async (t) => {
  const { login } = await import('../src/device-login.mjs');
  const { startHarness } = await import('../src/harness.mjs');
  const { main } = await import('../src/cli.mjs');
  const { fakeKeychain, makeDeps, tempHome, scriptedFetch } = await import('./helpers.mjs');
  const WS = '11111111-1111-4111-8111-111111111111';
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const script = [
    { calls: [['file.write', { path: 'src/hello.js', content: "console.log('hi')\n" }]] },
    { calls: [['file.edit', { path: 'src/hello.js', oldText: "'hi'", newText: "'hello'" }]] },
    { text: 'Wrote and changed src/hello.js.' },
  ];
  let i = 0;
  const provider = { name: 'scripted', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
  } };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  t.after(() => h.stop());
  const out = JSON.parse((await main(['run', 'make a hello script', '--json'], makeDeps(opts))).stdout);
  assert.deepEqual(out.toolCalls.map((x) => `${x.tool}:${x.state}`), ['file.write:VERIFIED', 'file.edit:VERIFIED']);
  const store = checkpointStore(home, project);
  assert.ok(!store.dir.startsWith(project));
  assert.deepEqual(store.list().map((c) => [c.seq, c.tool, c.files[0].path, c.files[0].before === null]), [[1, 'file.write', 'src/hello.js', true], [2, 'file.edit', 'src/hello.js', false]]);
  store.restore(2);
  assert.equal(readFileSync(join(project, 'src/hello.js'), 'utf8'), "console.log('hi')\n");
});

test('CP-7: opening the session in a project sweeps the temp file a killed write left, before the AI writes anything', async () => {
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.txt'), 'original\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { checkpointStore } = await import(${JSON.stringify(STORE)});
    const store = checkpointStore(${JSON.stringify(home)}, ${JSON.stringify(project)}, { beforeRename: () => process.kill(process.pid, 'SIGKILL') });
    store.write('a.txt', 'NEVER LANDS\\n');
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(readdirSync(project).filter((n) => n.endsWith(TMP_SUFFIX)).length, 1, 'the crash left its temp file');
  // The real entry point: bare `scarloop` on a terminal in the project. No task is typed, so nothing writes.
  const { main } = await import('../src/cli.mjs');
  const { makeDeps } = await import('./helpers.mjs');
  const input = new PassThrough();
  const output = new PassThrough();
  output.on('data', () => {});
  const done = main([], { ...makeDeps({ home, cwd: project }), pretty: { color: false }, terminal: { input, output }, version: 'v' });
  await new Promise((r) => setTimeout(r, 50));
  input.end();
  await done;
  assert.deepEqual(readdirSync(project), ['a.txt'], 'the temp file is gone once the session opened');
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'original\n');
});

test('CP-8: a damaged pending list (non-string entries, not a list) does not stop writes or restores', () => {
  for (const damaged of ['[1, {"x": 2}, null]', '{"not": "a list"}', 'not json']) {
    const { home, project } = fixture();
    const store = checkpointStore(home, project);
    assert.equal(store.write('a.txt', 'one\n').match, true);
    writeFileSync(join(store.dir, 'pending.json'), damaged);
    assert.equal(store.write('a.txt', 'two\n').match, true, `a write after pending.json = ${damaged}`);
    store.restore(1);
    assert.equal(existsSync(join(project, 'a.txt')), false, 'restored to before the file existed');
    assert.deepEqual(readdirSync(project), []);
  }
});

// Merge (lane/coding-agent-scale + linear-gaps): ours' file.patch (T2) writes through CS-2's shadow history too. Without
// the checkpoint passed to its writer, a patch would change files the history never saw, while file.write and file.edit
// were recorded: a silent no-op in /checkpoints and /restore.
test('CP-9: file.patch is checkpointed: a 2-file patch is 2 history entries, and /restore puts both files back', async () => {
  const runtime = await import('../dist/runtime.mjs');
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.js'), 'export const a = 1;\n');
  const before = tree(project);
  const writer = (root, rel, content, meta) => checkpointStore(home, root).write(rel, content, meta);
  const tools = runtime.codingTools(() => project, undefined, undefined, () => writer);
  const patch = tools.find((t) => t.name === 'file.patch');
  const ctx = { idempotencyKey: 'run-cp9:0123456789abcdef' };
  await tools.find((t) => t.name === 'file.read').handler({ args: { path: 'a.js' }, context: ctx });
  const r = await patch.handler({ args: { changes: [{ path: 'a.js', oldText: 'a = 1', newText: 'a = 2' }, { path: 'lib/b.js', content: 'export const b = 2;\n' }] }, context: ctx });
  assert.equal(r.verification.status, 'confirmed');
  const store = checkpointStore(home, project);
  assert.deepEqual(store.list().map((c) => [c.seq, c.tool, c.files.map((f) => f.path)]), [[1, 'file.patch', ['a.js']], [2, 'file.patch', ['lib/b.js']]]);
  assert.equal(readFileSync(join(project, 'a.js'), 'utf8'), 'export const a = 2;\n');
  store.restore(1);
  assert.deepEqual(tree(project), before, 'restore to the patch\'s first checkpoint puts the project back byte for byte');
});

test('CP-10: a patch whose second write fails leaves the project as before, and the history shows the rollback instead of a write that is not on disk', async (t) => {
  const runtime = await import('../dist/runtime.mjs');
  const { home, project } = fixture();
  writeFileSync(join(project, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(project, 'b.js'), 'export const b = 1;\n');
  const before = tree(project);
  const writer = (root, rel, content, meta) => checkpointStore(home, root).write(rel, content, meta);
  const tools = runtime.codingTools(() => project, undefined, undefined, () => writer);
  const patch = tools.find((t) => t.name === 'file.patch');
  const ctx = { idempotencyKey: 'run-cp10:0123456789abcdef' };
  for (const path of ['a.js', 'b.js']) await tools.find((t) => t.name === 'file.read').handler({ args: { path }, context: ctx });
  let n = 0;
  // The first write goes through the history for real; the second fails (a full disk).
  runtime.setPatchWriterForTest(async (abs, content, limit, checkpoint) => {
    n += 1;
    if (n === 2) throw new Error('disk full (test)');
    return checkpoint.writer(checkpoint.root, checkpoint.rel, content, checkpoint.meta);
  });
  t.after(() => runtime.setPatchWriterForTest(null));
  await assert.rejects(patch.handler({ args: { changes: [{ path: 'a.js', oldText: 'a = 1', newText: 'a = 2' }, { path: 'b.js', content: 'export const b = 2;\n' }] }, context: ctx }), /every file was put back/);
  assert.deepEqual(tree(project), before, 'the project is as before');
  const list = checkpointStore(home, project).list();
  assert.deepEqual(list.map((c) => [c.tool, c.files[0].path]), [['file.patch', 'a.js'], ['file.patch.rollback', 'a.js']], 'the write and its rollback are both recorded');
  // The last history entry for a.js puts back what is on disk: replaying the history ends where the disk is.
  assert.equal(list[1].files[0].after, list[0].files[0].before);
});
