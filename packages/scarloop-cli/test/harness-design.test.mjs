// .3, from the harness-design papers (arXiv 2609.00006, a source study of 11 coding agents; arXiv 2609.20804,
// controlled ablations): a plan the model keeps and sees every step; read-before-edit enforced in code; verify-on-stop
// (changed code must be run before the final answer); a stop when one failing call keeps repeating. Real harness,
// gateway, ZEN tables, Rust runner and signed chain; the model is scripted.
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness, stepView } from '../src/harness.mjs';
import { planRows } from '../src/repl.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const runtime = await import('../dist/runtime.mjs');

async function project() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let script = [];
  let i = 0;
  const handed = [];
  const provider = { name: 's', async chat(req) {
    handed.push(req.messages ?? []);
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  // `last` repeats the final script entry (a model that keeps answering the same way).
  const run = async (steps, last = { text: 'done' }) => { script = [...steps, last]; i = 0; handed.length = 0; return JSON.parse((await main(['run', 'go', '--json'], makeDeps(opts))).stdout); };
  return { h, proj, run, handed, calls: () => i };
}
const states = (out) => out.toolCalls.map((x) => `${x.tool}:${x.state}`);
const text = (msgs) => msgs.map((m) => String(m.content ?? '')).join('\n');

test('HD-1: plan.update keeps the plan; every later model call sees it, the first call is reminded, and it is never stored in the history', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([
    { calls: [['plan.update', { steps: [{ content: 'Write a.js', status: 'in_progress' }, { content: 'Run it', status: 'pending' }] }]] },
    { calls: [['file.write', { path: 'a.js', content: 'console.log(1)\n' }]] },
    { calls: [['plan.update', { steps: [{ content: 'Write a.js', status: 'completed' }, { content: 'Run it', status: 'in_progress' }] }]] },
    { calls: [['shell.run', { command: 'node a.js' }]] },
  ]);
  assert.equal(states(out)[0], 'plan.update:READ', JSON.stringify(out.toolCalls[0]));
  assert.match(text(c.handed[0]), /<plan>No plan yet\. For a task of about 3 or more steps/, 'the first call is reminded');
  assert.match(text(c.handed[1]), /1\. \[>\] Write a\.js\n2\. \[ \] Run it/, 'the plan is shown on the next call');
  assert.match(text(c.handed[3]), /1\. \[x\] Write a\.js\n2\. \[>\] Run it/, 'the updated plan replaces the old one');
  // Shown once per call: the newest copy only (it is not appended to the run's stored messages).
  assert.equal(text(c.handed[3]).split('Your current plan').length - 1, 1);
  assert.doesNotMatch(text(c.handed[1]), /No plan yet/, 'the reminder is for the first call only');
  // A bad plan (two steps in progress) is refused by the schema; nothing else changes.
  const bad = await c.run([{ calls: [['plan.update', { steps: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' }] }]] }]);
  assert.notEqual(bad.toolCalls[0]?.state, 'READ');
});

test('HD-2: file.edit and file.write over an existing file need a file.read in this run; a change since the read means read again; a new file needs none', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'cfg.txt'), 'mode=old\n');
  writeFileSync(join(c.proj, 'w.txt'), 'keep me\n');
  const out = await c.run([
    { calls: [['file.edit', { path: 'cfg.txt', oldText: 'old', newText: 'new' }]] },
    { calls: [['file.write', { path: 'w.txt', content: 'replaced\n' }]] },
    { calls: [['file.write', { path: 'fresh.txt', content: 'new file\n' }]] },
    { calls: [['file.read', { path: 'cfg.txt' }]] },
    { calls: [['shell.run', { command: 'echo mode=other > cfg.txt' }]] },
    { calls: [['file.edit', { path: 'cfg.txt', oldText: 'other', newText: 'new' }]] },
    { calls: [['file.read', { path: 'cfg.txt' }]] },
    { calls: [['file.edit', { path: 'cfg.txt', oldText: 'other', newText: 'new' }]] },
    { calls: [['file.edit', { path: 'cfg.txt', oldText: 'new', newText: 'newer' }]] },
  ]);
  const s = states(out);
  const reasons = out.toolCalls.map((x) => x.reason ?? '');
  assert.notEqual(s[0], 'file.edit:VERIFIED');
  assert.match(reasons[0], /NOT_READ: read cfg\.txt with file\.read in this run before changing it/);
  assert.notEqual(s[1], 'file.write:VERIFIED');
  assert.match(reasons[1], /NOT_READ: read w\.txt/);
  assert.equal(readFileSync(join(c.proj, 'w.txt'), 'utf8'), 'keep me\n', 'the unread file was not replaced');
  assert.equal(s[2], 'file.write:VERIFIED', 'a new file needs no read');
  assert.notEqual(s[5], 'file.edit:VERIFIED');
  assert.match(reasons[5], /CHANGED_SINCE_READ: cfg\.txt changed since you read it/);
  assert.equal(s[7], 'file.edit:VERIFIED', 'after reading it again the edit goes through');
  assert.equal(s[8], 'file.edit:VERIFIED', 'its own edit counts as seen');
  assert.equal(readFileSync(join(c.proj, 'cfg.txt'), 'utf8'), 'mode=newer\n');
  // Each run starts unread: a read in an earlier run does not carry over.
  const next = await c.run([{ calls: [['file.edit', { path: 'cfg.txt', oldText: 'newer', newText: 'x' }]] }]);
  assert.match(next.toolCalls[0].reason ?? '', /NOT_READ/);
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('HD-3a: verify-on-stop: a final answer after changing code that never ran is sent back; running it lets the answer through', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([
    { calls: [['file.write', { path: 'x.py', content: 'print(2)\n' }]] },
    { text: 'All done.' },
    { calls: [['shell.run', { command: 'python3 x.py' }]] },
    { text: 'Wrote x.py and ran it: it printed 2.' },
  ]);
  assert.match(out.answer, /^Wrote x\.py and ran it: it printed 2\./);
  assert.match(text(c.handed[2]), /Not done yet: you changed code in this run but never ran, built or tested it/);
  assert.deepEqual(out.obligations, []);
  assert.deepEqual(states(out), ['file.write:VERIFIED', 'shell.run:VERIFIED']);
});

test('HD-3b: verify-on-stop is bounded: a model that never runs its code is sent back twice, then its answer goes through with the obligation still shown', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([{ calls: [['file.write', { path: 'y.js', content: 'module.exports = 1;\n' }]] }], { text: 'Finished.' });
  assert.match(out.answer, /^Finished\./);
  assert.equal(c.calls(), 4, 'the write, two answers sent back, the answer that went through');
  assert.deepEqual(out.obligations.map((o) => o.rule), ['changed_code_is_run']);
  // A run that changed no code is never sent back.
  const plain = await c.run([{ text: 'hello' }]);
  assert.match(plain.answer, /^hello/);
  assert.equal(c.calls(), 1);
});

test('HD-3c: one failing call repeated: refused after 3 failures, and the run stops at 6 tries, STOPPED and named, not at the step limit', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  const out = await c.run([], { calls: [['file.read', { path: 'missing.txt' }]] });
  assert.equal(out.state, 'STOPPED');
  assert.match(out.stoppedBy, /the same failing step repeating \(file\.read, 6 tries\)/);
  assert.ok(c.calls() <= 7, `stopped early (${c.calls()} model calls, the step limit is 25)`);
});

test('HD units: planText marks done, in progress and pending; the live view shows the plan as a checklist', () => {
  assert.equal(runtime.planText([{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }]), '1. [x] a\n2. [>] b\n3. [ ] c');
  const steps = [{ content: 'Read the parser', status: 'completed' }, { content: 'Fix the bug', status: 'in_progress' }, { content: 'Run the tests', status: 'pending' }];
  const view = stepView({ tool: 'plan.update', state: 'READ', ruleId: 'r', ruleVersion: 1 }, { args: { steps } });
  assert.equal(view.label, '1/3 done');
  assert.deepEqual(view.plan, steps);
  assert.equal(stepView({ tool: 'file.read', state: 'READ' }, { args: { path: 'a.js' } }).plan, undefined);
  const plain = { dim: (t) => `<dim>${t}</dim>`, bold: (t) => `<b>${t}</b>` };
  assert.equal(planRows(steps, plain), '\n<dim>      ✓ Read the parser</dim>\n      <b>▸ Fix the bug</b>\n      ○ Run the tests');
  // The model's words are made safe for the terminal: an escape sequence in a step is not passed through.
  assert.doesNotMatch(planRows([{ content: 'x\u001b[2Jy', status: 'pending' }], plain), /\u001b/);
});

test('HD-2b: a line-range read allows an exact file.edit but not replacing the whole file; a full read allows both', async (t) => {
  const c = await project();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.txt'), Array.from({ length: 30 }, (_, k) => `line ${k + 1}`).join('\n') + '\n');
  const out = await c.run([
    { calls: [['file.read', { path: 'big.txt', fromLine: 1, toLine: 10 }]] },
    { calls: [['file.write', { path: 'big.txt', content: 'all gone\n' }]] },
    { calls: [['file.edit', { path: 'big.txt', oldText: 'line 5\n', newText: 'line five\n' }]] },
    { calls: [['file.read', { path: 'big.txt' }]] },
    { calls: [['file.write', { path: 'big.txt', content: 'replaced after a full read\n' }]] },
  ]);
  const s = states(out);
  assert.notEqual(s[1], 'file.write:VERIFIED');
  assert.match(out.toolCalls[1].reason ?? '', /NOT_READ: read all of big\.txt with file\.read \(no line range\) before replacing the whole file/);
  assert.equal(s[2], 'file.edit:VERIFIED', 'an exact edit of quoted lines needs only those lines');
  assert.equal(s[4], 'file.write:VERIFIED', 'after a full read the whole file may be replaced');
  assert.equal(readFileSync(join(c.proj, 'big.txt'), 'utf8'), 'replaced after a full read\n');
});

test('HD units: the run key the tools derive is the run key the gateway built the call key from', () => {
  for (const runKey of ['local-run-6f1c', 'a:b:c', 'local-helper-x']) {
    const key = runtime.intentKeyFor(runKey, 'file.read', { path: 'a.js', workspaceId: 'w' });
    assert.equal(runtime.runKeyOf({ idempotencyKey: key }), runKey);
  }
  assert.equal(runtime.runKeyOf({}), null);
});

test('HD units: in a worktree the runner may write the worktree git folder and shared objects/refs/logs only on a git line; never hooks, config or the whole shared .git', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-wt-')));
  const main = join(base, 'main');
  const wt = join(base, 'wt');
  mkdirSync(main);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
  const g = (cwd, ...a) => execFileSync('/usr/bin/git', a, { cwd, env, stdio: 'pipe' });
  g(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'a.txt'), 'a\n');
  g(main, 'add', '-A');
  g(main, 'commit', '-q', '-m', 's');
  g(main, 'worktree', 'add', '-q', '-b', 'wt', wt);
  const common = realpathSync(join(main, '.git'));
  const dirs = runtime.worktreeGitDirs(wt);
  assert.deepEqual(dirs, { gitdir: join(common, 'worktrees', 'wt'), common });
  const write = runtime.runnerRequest(wt, ['/usr/bin/git', 'commit'], true).allow_write;
  assert.ok(write.includes(dirs.gitdir) && write.includes(join(common, 'objects')) && write.includes(join(common, 'refs')));
  for (const p of [common, join(common, 'hooks'), join(common, 'config')]) assert.equal(write.includes(p), false, p);
  assert.ok(write.every((p) => !p.startsWith(join(common, 'hooks'))));
  const plain = runtime.runnerRequest(wt, ['/bin/ls'], false);
  assert.equal(plain.allow_write.some((p) => p.startsWith(common)), false, 'a non-git line writes nothing of the shared repository');
  assert.ok(plain.allow_read.includes(common), 'but git reads need the shared repository');
  // A crafted .git file in another folder that the repository never registered gets nothing.
  const fake = join(base, 'fake');
  mkdirSync(fake);
  writeFileSync(join(fake, '.git'), `gitdir: ${join(common, 'worktrees', 'wt')}\n`);
  assert.equal(runtime.worktreeGitDirs(fake), null);
  assert.equal(runtime.runnerRequest(fake, ['/usr/bin/git', 'commit'], true).allow_write.some((p) => p.startsWith(common)), false);
});

test('M1 (security review): the runner never grants ~/.cargo itself, so credentials.toml (crates.io token) and config.toml stay unreadable; bin, registry, git and ~/.rustup are granted', () => {
  const realHome = process.env.HOME;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-home-')));
  for (const d of ['.cargo/bin', '.cargo/registry', '.cargo/git', '.rustup']) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, '.cargo', 'credentials.toml'), '[registry]\ntoken = "secret"\n');
  writeFileSync(join(home, '.cargo', 'config.toml'), '');
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-proj-')));
  process.env.HOME = home;
  let req;
  try { req = runtime.runnerRequest(project, ['/bin/ls'], false); } finally { process.env.HOME = realHome; }
  const roots = [...req.allow_read, ...req.allow_write];
  const covers = (file) => roots.some((r) => file === r || file.startsWith(r + '/'));
  for (const h of [home, realHome].filter(Boolean)) {
    for (const f of ['credentials.toml', 'credentials', 'config.toml', 'config']) {
      assert.equal(covers(join(h, '.cargo', f)), false, `${join(h, '.cargo', f)} is readable inside the runner: ${roots.join(', ')}`);
    }
  }
  for (const d of ['.cargo/bin', '.cargo/registry', '.cargo/git', '.rustup']) assert.ok(req.allow_read.includes(join(home, d)), d);
});
