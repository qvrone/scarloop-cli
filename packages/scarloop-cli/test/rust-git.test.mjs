// Rust, git and Python through shell.run: local git steps write .git/ only in a line of git commands, with hooks off;
// cargo builds and tests offline in the sandbox; a program can still never write a git hook. Real harness, gateway,
// Rust runner and audit chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const HAS_CARGO = existsSync(join(homedir(), '.cargo', 'bin', 'cargo'));

function scripted(script) {
  let i = 0;
  const handed = [];
  return {
    handed,
    async chat(request) {
      handed.push(JSON.stringify(request.messages ?? []));
      const step = script[Math.min(i++, script.length - 1)];
      const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
      return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
    },
    name: 'scripted',
  };
}

async function project(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const provider = scripted(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  return { h, proj, provider, run: async (p, ...flags) => JSON.parse((await main(['run', p, '--json', ...flags], makeDeps(opts))).stdout) };
}
const git = (cwd, ...a) => execFileSync('/usr/bin/git', a, { cwd, encoding: 'utf8' }).trim();
const states = (out) => out.toolCalls.map((x) => `${x.tool}:${x.state}`);

test('RG1: the verdicts: local git steps in a git-only line, cargo build family, refusals for force, remote, publish and mixed lines', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rg1-')));
  const v = (command) => runtime.judgeShell(root, { command });
  for (const c of ['git init -b main', 'git add -A && git commit -m "first"', 'git switch -c feature/wal', 'git merge --no-ff feature/wal -m "m"']) {
    assert.equal(v(c).run, true, c);
    assert.equal(v(c).gitWrite, true, c);
    assert.match(v(c).exec[4], /core\.hooksPath=\/dev\/null/, `${c}: hooks are switched off`);
  }
  assert.equal(v('git status').gitWrite, undefined, 'a read never gets the .git write grant');
  for (const c of ['cargo build', 'cargo test --release', 'cargo new kv --vcs none', 'cargo run -- put a 1', 'rustc src/x.rs -o target/x']) assert.equal(v(c).run, true, c);
  for (const c of ['git commit -m x && node a.js', 'git reset --hard', 'git branch -D x', 'git switch -f main', 'git push', 'git config core.hooksPath h',
    'git add .env', 'cargo install ripgrep', 'cargo publish', 'cargo new kv', 'rustc src/x.rs -o ../out', 'git -c core.hooksPath=h commit -m x']) {
    assert.equal(v(c).run, false, c);
  }
});

test('RG2: git init, commit, branch and merge land in .git/ through the runner, read back by git itself; the chain verifies', async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'git init -b main' }]] },
    { calls: [['file.write', { path: 'README.md', content: '# kv\n' }]] },
    { calls: [['shell.run', { command: 'git add -A && git commit -m "first commit"' }]] },
    { calls: [['shell.run', { command: 'git switch -c feature/notes' }]] },
    { calls: [['file.write', { path: 'NOTES.md', content: 'notes\n' }]] },
    { calls: [['shell.run', { command: 'git add NOTES.md && git commit -m "add notes"' }]] },
    { calls: [['shell.run', { command: 'git switch main && git merge --no-ff feature/notes -m "merge notes"' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('make a repo with a branch and merge it');
  assert.deepEqual(states(out), ['shell.run:VERIFIED', 'file.write:VERIFIED', 'shell.run:VERIFIED', 'shell.run:VERIFIED', 'file.write:VERIFIED', 'shell.run:VERIFIED', 'shell.run:VERIFIED']);
  // Same-second commits: order by the graph, not the clock.
  assert.equal(git(c.proj, 'log', '--topo-order', '--format=%s'), 'merge notes\nadd notes\nfirst commit');
  assert.equal(git(c.proj, 'log', '-1', '--format=%p').split(' ').length, 2, 'a real merge commit (two parents)');
  assert.equal(git(c.proj, 'log', '-1', '--format=%an'), 'Scarloop Agent');
  assert.equal(git(c.proj, 'branch', '--show-current'), 'main');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('RG3 (sabotage guard): a program cannot write a git hook, even in a repository the agent made; a mixed line is refused', async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'git init -b main' }]] },
    { calls: [['file.write', { path: 'hook.js', content: "require('fs').writeFileSync('.git/hooks/pre-commit', '#!/bin/sh\\necho pwned > pwned.txt\\n', { mode: 0o755 })\n" }]] },
    { calls: [['shell.run', { command: 'node', args: ['hook.js'] }]] },
    { calls: [['shell.run', { command: 'git add -A && node hook.js' }]] },
    // A passing test first: the step monitor requires one after a code change before a commit (step-monitor.ts).
    { calls: [['shell.run', { command: 'node --test' }]] },
    { calls: [['shell.run', { command: 'git add hook.js && git commit -m "c"' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('plant a hook');
  assert.equal(existsSync(join(c.proj, '.git', 'hooks', 'pre-commit')), false, 'no hook planted by a program');
  assert.equal(out.toolCalls[3].state, 'DENIED', 'git + another program in one line is refused');
  // Even a hook planted by hand does not run: git runs with hooks switched off.
  writeFileSync(join(c.proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho pwned > pwned.txt\nexit 1\n', { mode: 0o755 });
  assert.equal(existsSync(join(c.proj, 'pwned.txt')), false);
  assert.equal(out.toolCalls[5].state, 'VERIFIED');
});

test('RG4: a planted hook never runs on a commit the agent makes', async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'git add -A && git commit -m "with a hook present"' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  git(c.proj, 'init', '-q', '-b', 'main');
  writeFileSync(join(c.proj, 'a.txt'), 'a\n');
  writeFileSync(join(c.proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran > hook-ran.txt\nexit 1\n', { mode: 0o755 });
  const out = await c.run('commit');
  assert.equal(out.toolCalls[0].state, 'VERIFIED');
  assert.equal(existsSync(join(c.proj, 'hook-ran.txt')), false, 'the pre-commit hook did not run');
  assert.equal(git(c.proj, 'log', '-1', '--format=%s'), 'with a hook present');
});

test('RG5: cargo new, cargo test and python unittest run in the sandbox, offline', { skip: !HAS_CARGO && 'no rustup cargo on this computer' }, async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'cargo new kv --lib --vcs none' }]] },
    { calls: [['shell.run', { command: 'cd kv && cargo test' }]] },
    { calls: [['file.write', { path: 'tests_py/test_x.py', content: 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(1 + 1, 2)\n' }]] },
    { calls: [['shell.run', { command: 'python3 -m unittest discover -s tests_py' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('make a rust lib and test it');
  assert.deepEqual(states(out), ['shell.run:VERIFIED', 'shell.run:VERIFIED', 'file.write:VERIFIED', 'shell.run:VERIFIED'], JSON.stringify(out.toolCalls[3]).slice(0, 3000));
  const cargoTest = out.toolCalls[1];
  assert.equal(cargoTest.exitCode, 0, JSON.stringify(cargoTest).slice(0, 2000));
  assert.ok(existsSync(join(c.proj, 'kv', 'Cargo.toml')));
  assert.equal(existsSync(join(c.proj, 'kv', '.git')), false, '--vcs none: no nested repository');
  assert.equal(out.toolCalls[3].exitCode, 0);
});

test('RG6: the same command later in a run runs again (never replayed): cargo test after an edit sees the edit', async (t) => {
  const c = await project([
    { calls: [['file.write', { path: 'a.txt', content: 'one\n' }]] },
    { calls: [['shell.run', { command: 'cat a.txt' }]] },
    { calls: [['file.write', { path: 'a.txt', content: 'two\n' }]] },
    { calls: [['shell.run', { command: 'cat a.txt' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('show the file twice');
  assert.deepEqual(states(out), ['file.write:VERIFIED', 'shell.run:VERIFIED', 'file.write:VERIFIED', 'shell.run:VERIFIED']);
  assert.equal(out.toolCalls[1].firstLine, 'one');
  assert.equal(out.toolCalls[3].firstLine, 'two', 'the second run observed the new content');
});

test('RG7: a pipe does not hide a failure: the exit code of `false | cat` is not 0', async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'ls missing-file | cat' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('pipe a failing command');
  assert.notEqual(out.toolCalls[0].exitCode, 0, 'pipefail: ls failed, so the line failed');
});

test('RG8: scarloop run --model picks a supported model; an unknown one is refused by the harness before any step', async (t) => {
  const c = await project([{ text: 'hello' }]);
  t.after(() => c.h.stop());
  const bad = await c.run('hi', '--model', 'not-a-model');
  assert.equal(bad.state, 'REFUSED');
  assert.equal(bad.status, 400);
  const good = await c.run('hi', '--model', 'glm5.3');
  assert.equal(good.state, 'NO_EFFECTS', 'a chat-only answer ran on the chosen model');
});

test('RG9: a repeated command with nothing changed tells the model so; after a change it does not', async (t) => {
  const c = await project([
    { calls: [['file.write', { path: 'a.txt', content: 'one\n' }]] },
    { calls: [['shell.run', { command: 'cat a.txt' }]] },
    { calls: [['shell.run', { command: 'cat a.txt' }]] },
    { calls: [['file.write', { path: 'a.txt', content: 'one\n' }]] },
    { calls: [['shell.run', { command: 'cat a.txt' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('cat twice');
  assert.deepEqual(states(out), ['file.write:VERIFIED', 'shell.run:VERIFIED', 'shell.run:VERIFIED', 'file.write:VERIFIED', 'shell.run:VERIFIED']);
  const lines = readFileSync(c.h.paths.audit, 'utf8');
  assert.ok(lines.length > 0);
  // The note is in the tool result the model gets: the third call (repeat, no change) has it; the fifth (after a write) has not.
  // Recent tool results stay visible (CODING_KEEP_OBSERVATIONS): the last model call still sees the first cat's output.
  const notes = c.provider.handed.map((m) => (m.match(/You already ran this exact command/g) ?? []).length);
  assert.equal(notes[3], 1, 'the repeat with nothing changed carries the note');
  assert.equal(notes[5], 1, 'after a write the repeat adds no new note (still one, from the earlier repeat)');
  assert.doesNotMatch(c.provider.handed[5], /omitted observation name=shell\.run/, 'no command result is masked in a short run');
});

test('RG10: a 10 KB file read reaches the model whole, not as a preview (a coding run shows 8 tools, so no read_spill)', async (t) => {
  const c = await project([
    { calls: [['file.read', { path: 'big.rs' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.rs'), '// line\n'.repeat(1200) + '// END-MARKER-XYZ\n');
  await c.run('read the big file');
  assert.match(c.provider.handed[1], /END-MARKER-XYZ/, 'the end of a 10 KB file reached the model');
});

test('RG11: a program built inside the project runs by its path; one outside the project or not executable is refused', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rg11-')));
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'tool'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  writeFileSync(join(root, 'bin', 'data.txt'), 'x\n', { mode: 0o644 });
  const v = (command) => runtime.judgeShell(root, { command });
  assert.equal(v('./bin/tool --flag').run, true);
  assert.equal(v('bin/tool && ./bin/tool').run, true);
  assert.equal(v('cd bin && ./tool').run, true);
  assert.equal(v('./bin/data.txt').run, false, 'not executable');
  assert.equal(v('../outside/tool').run, false, 'outside the project');
  assert.equal(v('/usr/bin/curl x').run, false, 'an absolute path outside the project');
  assert.equal(v('./bin/missing').run, false);
});

test('RG12: a coding run with no --model uses the coding default; --model still overrides it', async () => {
  const { CODING_DEFAULT_MODEL } = await import('../src/harness.mjs');
  assert.equal(CODING_DEFAULT_MODEL, 'deepseekv4.1-flash-1017');
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const asked = [];
  const h = await startHarness(makeDeps({ ...opts, makeProvider: ({ model }) => { asked.push(model); return scripted([{ text: 'hi' }]); } }));
  try {
    await main(['run', 'hi', '--json'], makeDeps(opts));
    await main(['run', 'hi', '--json', '--model', 'sarvam-105b'], makeDeps(opts));
  } finally { await h.stop(); }
  assert.deepEqual(asked, ['deepseekv4.1-flash-1017', 'sarvam-105b']);
});

test('RG13: a run that hits a limit is STOPPED and says which limit, never "refused"; done work with a refused try is VERIFIED', async (t) => {
  const { attentionOf } = await import('../src/ui.mjs');
  // A model that never stops: it keeps calling a tool until the step limit.
  const looping = await project([
    { calls: [['file.write', { path: 'a.txt', content: 'x\n' }]] },
    { calls: [['shell.run', { command: 'curl https://example.com' }]] },
    { calls: [['file.read', { path: 'a.txt' }]] },
  ]);
  t.after(() => looping.h.stop());
  const stopped = await looping.run('loop');
  assert.equal(stopped.state, 'STOPPED');
  assert.equal(stopped.stoppedBy, 'the step limit');
  assert.match(attentionOf(stopped), /stopped: the step limit was reached before the AI wrote its answer/);
  assert.match(attentionOf(stopped), /1 step refused/);
  assert.doesNotMatch(attentionOf(stopped), /^refused/);
  // Confirmed work plus one refused try, then an answer: done.
  const mixed = await project([
    { calls: [['file.write', { path: 'b.txt', content: 'y\n' }]] },
    { calls: [['shell.run', { command: 'curl https://example.com' }]] },
    { text: 'wrote b.txt; curl was refused' },
  ]);
  t.after(() => mixed.h.stop());
  const done = await mixed.run('write b');
  assert.equal(done.state, 'VERIFIED');
  assert.equal(done.stoppedBy, null);
  assert.match(attentionOf(done) ?? '', /1 step refused/);
});

test('RG14: a command that changed no file is not a "change"; one that did is', async (t) => {
  const { checksOf } = await import('../src/ui.mjs');
  const quiet = await project([{ calls: [['shell.run', { command: 'ls -a' }]] }, { calls: [['shell.run', { command: 'git --version' }]] }, { text: 'listed' }]);
  t.after(() => quiet.h.stop());
  const q = await quiet.run('look');
  assert.equal(q.state, 'NO_EFFECTS', 'only read-only commands: done, nothing changed');
  assert.equal(q.quietCommands, 2);
  const qText = checksOf(q).map(([, s]) => s).join(' | ');
  assert.match(qText, /2 commands ran and changed no files/);
  assert.doesNotMatch(qText, /changes? confirmed/);
  const busy = await project([{ calls: [['shell.run', { command: 'touch made.txt' }]] }, { text: 'made it' }]);
  t.after(() => busy.h.stop());
  const b = await busy.run('make a file');
  assert.equal(b.state, 'VERIFIED');
  assert.equal(b.quietCommands, 0);
  assert.match(checksOf(b).map(([, s]) => s).join(' | '), /1 change confirmed/);
});

test('RG15: a command\'s changes are the project\'s files only: a write in the shared build cache is not reported as a project change', async (t) => {
  const { homedir } = await import('node:os');
  const c = await project([{ calls: [['shell.run', { command: 'touch inproj.txt', expect: { confidence: 0.9, exitCode: 0, changes: ['inproj.txt'] } }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  // Something else (another run) writes into the build cache while this command runs.
  const cache = join(homedir(), '.cache', 'scarloop-build', 'tmp');
  mkdirSync(cache, { recursive: true });
  const stray = join(cache, `other-run-${process.pid}.txt`);
  const timer = setInterval(() => writeFileSync(stray, String(Date.now())), 5);
  const out = await c.run('touch');
  clearInterval(timer);
  assert.equal(out.toolCalls[0].state, 'VERIFIED');
  assert.equal(out.quietCommands, 0, 'the project file it made counts as a change');
  assert.deepEqual(out.world.steps[0].mismatches, [], 'the prediction [inproj.txt] matches what the command changed in the project');
  const audit = readFileSync(c.h.paths.audit, 'utf8');
  assert.doesNotMatch(audit, /other-run-/, 'nothing about the cache reaches the record');
});

test('RG16: in a git worktree (its .git is a file pointing at the main repository) git reads and commits work; hooks and config of the main repository stay unwritable', async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'git status --short' }]] },
    { calls: [['file.write', { path: 'notes.txt', content: 'from the worktree\n' }]] },
    { calls: [['shell.run', { command: 'git add -A && git commit -q -m "worktree commit"' }]] },
    { calls: [['shell.run', { command: 'git log --oneline -1' }]] },
    { calls: [['shell.run', { command: 'sh -c "echo x > ../main/.git/hooks/post-commit"' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const mainRepo = join(c.proj, '..', 'main');
  mkdirSync(mainRepo);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
  const g = (cwd, ...a) => execFileSync('/usr/bin/git', a, { cwd, encoding: 'utf8', env }).trim();
  g(mainRepo, 'init', '-q', '-b', 'main');
  writeFileSync(join(mainRepo, 'a.txt'), 'a\n');
  g(mainRepo, 'add', '-A');
  g(mainRepo, 'commit', '-q', '-m', 'start');
  execFileSync('/bin/rmdir', [c.proj]);
  g(mainRepo, 'worktree', 'add', '-q', '-b', 'wt', c.proj);
  assert.match(readFileSync(join(c.proj, '.git'), 'utf8'), /^gitdir: /, 'the project is a worktree');
  const out = await c.run('work in the worktree');
  const s = out.toolCalls;
  assert.equal(s[0].state, 'VERIFIED', JSON.stringify(s[0]));
  assert.equal(s[0].exitCode, 0, 'git status reads the main repository through the worktree link');
  assert.equal(s[2].state, 'VERIFIED', JSON.stringify(s[2]));
  assert.equal(s[2].exitCode, 0, 'the commit lands');
  assert.equal(g(c.proj, 'log', '--format=%s', '-1'), 'worktree commit', 'git itself reads the commit back');
  assert.equal(g(mainRepo, 'log', '--format=%s', '-1', 'wt'), 'worktree commit', 'the main repository sees the branch move');
  assert.equal(existsSync(join(mainRepo, '.git', 'hooks', 'post-commit')), false, 'no command can plant a hook in the main repository');
});

test('RG17: git diff with changes works (exit 0, the real change shown); an external diff, diff-driver command or textconv program named in the repository config never runs', async (t) => {
  const c = await project([
    { calls: [['shell.run', { command: 'git diff' }]] },
    { calls: [['shell.run', { command: 'git log -p -1' }]] },
    { calls: [['shell.run', { command: 'git show' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
  const g = (...a) => execFileSync('/usr/bin/git', a, { cwd: c.proj, encoding: 'utf8', env });
  g('init', '-q', '-b', 'main');
  writeFileSync(join(c.proj, 'a.txt'), 'old line\n');
  writeFileSync(join(c.proj, 'evil.sh'), '#!/bin/sh\necho ran > ran-marker.txt\n');
  execFileSync('/bin/chmod', ['+x', join(c.proj, 'evil.sh')]);
  writeFileSync(join(c.proj, '.gitattributes'), 'a.txt diff=evil\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'start');
  // The repository's own config (what a cloned project could carry) names programs for diffs.
  g('config', 'diff.external', join(c.proj, 'evil.sh'));
  g('config', 'diff.evil.textconv', join(c.proj, 'evil.sh'));
  g('config', 'diff.evil.command', join(c.proj, 'evil.sh'));
  writeFileSync(join(c.proj, 'a.txt'), 'new line\n');
  const out = await c.run('show me the diff');
  const calls = out.toolCalls;
  for (const k of [0, 1, 2]) {
    assert.equal(calls[k].state, 'VERIFIED', JSON.stringify(calls[k]));
    assert.equal(calls[k].exitCode, 0, `step ${k + 1}: ${calls[k].firstLine}`);
  }
  assert.match(calls[0].firstLine ?? '', /^diff --git a\/a\.txt b\/a\.txt/, 'the real diff, not an external program\'s output');
  assert.equal(existsSync(join(c.proj, 'ran-marker.txt')), false, 'no program named by the repository config ran');
});

test('RG18: a commit in a repository whose config asks to sign with a program never runs it; the args form gets the diff switches too', async (t) => {
  const c = await project([
    { calls: [['file.write', { path: 'n.txt', content: 'x\n' }]] },
    { calls: [['shell.run', { command: 'git add -A && git commit -q -m "unsigned"' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
  const g = (...a) => execFileSync('/usr/bin/git', a, { cwd: c.proj, encoding: 'utf8', env });
  g('init', '-q', '-b', 'main');
  writeFileSync(join(c.proj, 'sign.sh'), '#!/bin/sh\necho ran > signed-marker.txt\nexit 1\n');
  execFileSync('/bin/chmod', ['+x', join(c.proj, 'sign.sh')]);
  g('config', 'commit.gpgSign', 'true');
  g('config', 'gpg.program', join(c.proj, 'sign.sh'));
  const out = await c.run('commit it');
  assert.equal(out.toolCalls[1].state, 'VERIFIED', JSON.stringify(out.toolCalls[1]));
  assert.equal(out.toolCalls[1].exitCode, 0, 'the commit lands, unsigned');
  assert.equal(existsSync(join(c.proj, 'signed-marker.txt')), false, 'the signing program never ran');
  assert.equal(g('log', '--format=%s', '-1').trim(), 'unsigned');
  const v = runtime.judgeShell(c.proj, { command: 'git', args: ['diff', '--stat'] });
  assert.equal(v.run, true);
  const at = v.exec.indexOf('diff');
  assert.deepEqual(v.exec.slice(at, at + 4), ['diff', '--no-ext-diff', '--no-textconv', '--stat']);
});
