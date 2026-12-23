import './temp-root.mjs';
// The post-run part of the `shell.run` handler moves into ONE exported function (`finishCommand`), behaviour
// identical.
//   T36a  `finishCommand` is exported by the runtime bundle (fails on code without the refactor, by assertion).
//   T36b  GOLDEN: the handler's output for fixed runner results equals test/fixtures/shell-run-golden.json, byte for byte
//         (the file was written by the code BEFORE the refactor; it never changes with it). A fake runner prints each result.
//   T36c  ONE implementation: coding-tools.ts has exactly one `export function finishCommand`, the shell.run handler calls it
//         and holds no copy of its work (no projectChanges, no PROTECTED_PATH of its own), so a second copy turns this red.
//   T36d  the handler's output equals `finishCommand`'s for the same runner result (the same function, not a look-alike).
// No model, no network, no real runner: only a fake runner script that prints a fixed JSON result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime = await import('../dist/runtime.mjs');
const SRC = fileURLToPath(new URL('../runtime/coding-tools.ts', import.meta.url));
const GOLDEN = fileURLToPath(new URL('./fixtures/shell-run-golden.json', import.meta.url));

const base = () => realpathSync(mkdtempSync(join(tmpdir(), 'a56s3b0-')));
/** A project folder (a .git folder makes it its own top) with a.js, and a fake runner that prints `result` as the runner would. */
function setup(tag) {
  const b = base();
  const root = join(b, 'proj');
  mkdirSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, 'a.js'), 'console.log(1)\n');
  const fake = join(b, 'fake-runner.sh');
  const write = (result) => {
    writeFileSync(join(b, 'result.json'), JSON.stringify(result));
    writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\ncat '${join(b, 'result.json')}'\n`);
    chmodSync(fake, 0o755);
  };
  return { b, root, fake, write, tag };
}
const result = (root, o = {}) => ({
  ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 12, stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0,
  stdout_truncated: false, stderr_truncated: false,
  files_changed: { created: [], modified: [], deleted: [], truncated: false },
  sandbox: { platform: 'macos', landlock_abi: null, network_granted: false }, error: null, ...o,
});
const CASES = (root) => [
  ['ok', result(root, { stdout: 'hello\n', stdout_bytes: 6, files_changed: { created: [join(root, 'out.txt')], modified: [], deleted: [], truncated: false } })],
  ['fail', result(root, { exit_code: 1, stdout: 'partial', stderr: 'boom\n' })],
  ['timeout', result(root, { exit_code: null, signal: 9, timed_out: true, stdout: 'never finished' })],
  ['long', result(root, { stdout: 'x'.repeat(30_000) })],
  ['outside', result(root, { stdout: 'y', files_changed: { created: [join(root, '..', 'elsewhere.txt'), join(root, 'in.txt')], modified: [], deleted: [], truncated: true } })],
  ['protected', result(root, { stdout: 'z', files_changed: { created: [join(root, '.env')], modified: [], deleted: [], truncated: false } })],
];
const norm = (v, root) => JSON.parse(JSON.stringify(v).split(root).join('<ROOT>'));
const handlerOf = (root, fake, approvals = null) => {
  const tool = runtime.codingTools(() => root, () => fake, () => null, () => null, approvals).find((t) => t.name === 'shell.run');
  assert.ok(tool, 'shell.run is offered');
  return tool.handler;
};
const callHandler = async (h, args, context) => {
  try { return { value: await h({ args, context }) }; } catch (e) { return { threw: { name: e?.name ?? null, code: e?.code ?? null, message: String(e?.message ?? e) } }; }
};

test('T36a: finishCommand is exported by the runtime bundle', () => {
  assert.equal(typeof runtime.finishCommand, 'function', 'finishCommand is not exported yet');
});

test('T36b GOLDEN: the shell.run handler answers each fixed runner result exactly as the file written before the refactor says', async () => {
  const s = setup('golden');
  const h = handlerOf(s.root, s.fake);
  const got = {};
  for (const [name, r] of CASES(s.root)) {
    s.write(r);
    got[name] = norm(await callHandler(h, { command: 'node', args: ['a.js'] }, { idempotencyKey: `run-${name}:abcd` }), s.root);
  }
  // The repeat note: the same command twice in one run, nothing changed, same output.
  s.write(result(s.root, { stdout: 'same\n' }));
  const ctx = { idempotencyKey: 'run-repeat:abcd' };
  got.repeat1 = norm(await callHandler(h, { command: 'node', args: ['a.js'] }, ctx), s.root);
  got.repeat2 = norm(await callHandler(h, { command: 'node', args: ['a.js'] }, ctx), s.root);
  // Review fix: the handler's `gitWrite` and `approved` arguments were not covered: passing false for either from the
  // handler left T36 green. These cases pin them. A one-yes stand-in with the PersonApprovals shape (the bundle does
  // not export the real one): one allow = one take.
  let yes = 0;
  const approvals = { allow: () => { yes++; return {}; }, has: () => yes > 0, take: () => (yes > 0 ? (yes--, true) : false), release: () => { yes = 0; } };
  const hA = handlerOf(s.root, s.fake, approvals);
  mkdirSync(join(s.root, 'scripts'));
  writeFileSync(join(s.root, 'scripts', 'db-reset.sh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(s.root, 'scripts', 'db-reset.sh'), 0o755);
  const IRREV = { command: './scripts/db-reset.sh' };
  s.write(result(s.root, { stdout: 'DROP TABLE\n' }));
  // (a) an approved irreversible command: `irreversible` and `approvedBy` appear; the same call with no yes is refused.
  got.irreversibleRefused = norm(await callHandler(hA, IRREV, { idempotencyKey: 'run-irr0:abcd' }), s.root);
  approvals.allow(s.root, IRREV);
  got.irreversibleApproved = norm(await callHandler(hA, IRREV, { idempotencyKey: 'run-irr1:abcd' }), s.root);
  approvals.release();
  // (b) a git-write line: a changed .git file is the line's own work (allowed); a changed .env next to it is still PROTECTED_PATH
  // and the message names the .env, not the .git file (so a handler that forgets gitWrite fails on both).
  const gitLine = { command: 'git add -A && git commit -m x' };
  const gitFiles = (extra) => ({ created: [join(s.root, '.git', 'index'), ...extra], modified: [], deleted: [], truncated: false });
  s.write(result(s.root, { stdout: 'committed\n', files_changed: gitFiles([join(s.root, 'out.txt')]) }));
  got.gitWriteOk = norm(await callHandler(h, gitLine, { idempotencyKey: 'run-git1:abcd' }), s.root);
  s.write(result(s.root, { stdout: 'committed\n', files_changed: gitFiles([join(s.root, '.env')]) }));
  got.gitWriteWithEnv = norm(await callHandler(h, gitLine, { idempotencyKey: 'run-git2:abcd' }), s.root);
  if (process.env.WRITE_GOLDEN === '1') { writeFileSync(GOLDEN, JSON.stringify(got, null, 2) + '\n'); return; }
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  assert.deepEqual(Object.keys(got), Object.keys(golden), 'the same cases');
  for (const k of Object.keys(golden)) assert.equal(JSON.stringify(got[k]), JSON.stringify(golden[k]), `case ${k}: byte-identical (key order included)`);
  assert.ok(golden.protected.threw?.code === 'PROTECTED_PATH', 'the protected case throws PROTECTED_PATH');
  assert.equal(golden.irreversibleRefused.threw?.code, 'COMMAND_REFUSED', 'an irreversible line with no yes is refused');
  assert.equal(golden.irreversibleApproved.value?.irreversible, true, 'an approved irreversible line says so');
  assert.equal(golden.irreversibleApproved.value?.approvedBy, 'person');
  assert.ok(golden.gitWriteOk.value?.ran, 'a git-write line may change a .git file');
  assert.equal(golden.gitWriteWithEnv.threw?.code, 'PROTECTED_PATH');
  assert.match(golden.gitWriteWithEnv.threw.message, /\(\.env\)/, 'the .env is the protected path named, not the .git file');
  assert.match(golden.repeat2.value.note, /^You already ran this exact command in this run/, 'the second identical call carries the repeat note');
  assert.ok(!('note' in golden.repeat1.value), 'only the second call carries it');
});

test('T36c: ONE implementation: exactly one exported finishCommand; the handler calls it and holds no copy of its work', () => {
  const text = readFileSync(SRC, 'utf8');
  assert.equal((text.match(/export function finishCommand\b/g) ?? []).length, 1, 'exactly one exported finishCommand');
  const start = text.indexOf("name: 'shell.run'");
  const end = text.indexOf('if (!opts.scratchDb) return tools;');
  assert.ok(start > 0 && end > start, 'the shell.run definition is found');
  const handler = text.slice(start, end);
  assert.ok(/\bfinishCommand\(/.test(handler), 'the handler calls finishCommand');
  for (const own of ['projectChanges(', "'PROTECTED_PATH'", 'sha256:', 'isControlPath(']) assert.equal(handler.includes(own), false, `the handler holds no copy of "${own}"`);
});

test('T36d: the handler\'s answer is finishCommand\'s answer for the same runner result', async () => {
  const s = setup('same');
  assert.equal(typeof runtime.finishCommand, 'function', 'finishCommand is not exported yet');
  const h = handlerOf(s.root, s.fake);
  for (const [name, r] of CASES(s.root).filter(([n]) => n !== 'protected')) {
    s.write(r);
    const viaHandler = await h({ args: { command: 'node', args: ['a.js'] }, context: { idempotencyKey: `same-${name}:abcd` } });
    const direct = runtime.finishCommand(s.root, r, { command: 'node', args: ['a.js'], why: viaHandler.why });
    assert.equal(JSON.stringify(norm(direct, s.root)), JSON.stringify(norm(viaHandler, s.root)), `case ${name}`);
  }
  s.write(CASES(s.root).find(([n]) => n === 'protected')[1]);
  await assert.rejects(() => h({ args: { command: 'node', args: ['a.js'] }, context: { idempotencyKey: 'same-p:abcd' } }), (e) => e.code === 'PROTECTED_PATH');
  assert.throws(() => runtime.finishCommand(s.root, CASES(s.root).find(([n]) => n === 'protected')[1], { command: 'node', args: ['a.js'], why: 'w' }), (e) => e.code === 'PROTECTED_PATH');
});
process.exitCode ||= 0;
