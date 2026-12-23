// The CLI behaves like Claude Code, part 1. "hey" once ran `whoami && pwd`, whoami was refused as unknown, the command
// step read "written, read back", and the refusal was counted as a change not done. Each part is checked here through
// the real harness, gateway, ZEN tables, Rust sandbox runner and audit chain, with a scripted model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { commandSeen, refusedIntents, sha256Hex, startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { checksOf, renderRun } from '../src/ui.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function scripted(script) {
  let i = 0;
  const requests = [];
  return {
    requests,
    provider: {
      name: 'scripted',
      async chat(request) {
        requests.push(JSON.stringify(request));
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function coding(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = scripted(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  return { h, project, userHome, model, run: async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout) };
}

test('CC1-a: the agent is told to answer a greeting in words; "hey" answered with no tool runs nothing', async (t) => {
  const c = await coding([{ text: 'Hi! What would you like to work on?' }]);
  t.after(() => c.h.stop());
  const out = await c.run('hey');
  const sent = c.model.requests[0];
  assert.match(sent, /just answer it in words and call no tool/);
  assert.match(sent, /Never run tools to look around unless the task needs it/);
  assert.deepEqual(out.toolCalls, []);
  assert.equal(out.state, 'NO_EFFECTS');
  assert.match(renderRun(out, 'hey', { color: false }), /\(no tools used\)/);
});

test('CC1-b1: a command line is judged command by command; anything the parser does not model is refused', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-line-')));
  mkdirSync(join(root, 'sub'));
  const ok = (line) => { const v = runtime.judgeShell(root, { command: line }); assert.equal(v.run, true, line + ': ' + v.why); return v.exec; };
  const no = (line, why) => { const v = runtime.judgeShell(root, { command: line }); assert.equal(v.run, false, line + ' ran'); if (why) assert.match(v.why, why, line); };
  // The reported case, and the harmless commands the CLI adds (whoami, date, uname, hostname, id), plus echo and which.
  // pipefail first, so a pipe that hides a failure still reports it (rust-git.test.mjs RG7).
  const [shell, dashO, pipefail, dashC, script] = ok('whoami && pwd');
  assert.deepEqual([dashO, pipefail], ['-o', 'pipefail']);
  assert.equal(shell, '/bin/bash');
  assert.equal(dashC, '-c');
  assert.match(script, /^'\/[^']*\/whoami' && '\/[^']*\/pwd'$/);
  for (const l of ['date', 'date -u +%Y-%m-%d', 'uname -a', 'hostname', 'id -u', 'which node', 'echo hello world', 'ls -la | head -5',
    'git status; git diff', 'ls\npwd\n', 'ls || echo none', 'ls 2>&1 | wc -l', 'echo hi > out.txt', 'cat < out.txt', 'ls > /dev/null', 'cd sub && ls', 'ls *.txt']) ok(l);
  // Every simple command is classified, not only the first.
  no('ls && curl https://example.com', /curl: network/);
  no('pwd | nc example.com 80', /network/);
  no('echo ok; npm install left-pad', /npm: network/);
  no('ls || frobnicate', /frobnicate: unclassified/);
  no('ls && bash -c "rm -rf /"', /bash/);
  no('ls\nsudo ls', /sudo/);
  // Substitutions, variables, subshells, background, heredocs, assignments, ~.
  for (const l of ['echo $(whoami)', 'echo `whoami`', 'echo $HOME', 'echo "${PATH}"', 'echo "$(id)"']) no(l, /substitution/);
  no('(ls)', /subshell/);
  no('ls &', /background/);
  no('cat <<EOF', /heredoc/);
  no('cat <(ls)', /heredoc|<\(/);
  no('FOO=1 ls', /VAR=value/);
  no('cat ~/.ssh/id_rsa', /home folder/);
  // Redirects outside the project or into protected files.
  no('echo x > ../escape.txt', /outside the project/);
  no('echo x >> /tmp/x', /outside the project/);
  no('echo SECRET=1 > .env', /protected/);
  no('ls > *.txt', /pattern/);
  // Secrets in the environment are never printed.
  no('printenv', /printenv/);
  no('printenv PATH', /printenv/);
  no('env', /env/);
  // A changer with a pattern, cd outside a && chain or out of the project, and rm of the whole project.
  no('rm *.txt', /name the files/);
  no('cd sub; rm a', /cd is run only in a chain joined by &&/);
  no('cd .. && ls', /outside the project/);
  no('cd sub && rm -r ..', /whole project/);
  no('date -s 0101', /date/);
  no('hostname evil', /hostname/);
  no('ls &&', /empty command/);
  // What bash runs is rebuilt from what was judged: every word single-quoted, a pattern made ./-relative.
  assert.match(ok("echo 'a b' \"c'd\"")[4], /^'\/[^']*\/echo' 'a b' 'c'\\''d'$/);
  assert.match(ok('ls *.txt')[4], / '\.\/'\*'\.txt'$/);
  // The argv form still works, and is still judged as one program.
  assert.equal(runtime.judgeShell(root, { command: 'whoami', args: [] }).run, true);
  // Every git run gets the hooks-off options first (rust-git.test.mjs), then the argv as given.
  const gitExec = runtime.judgeShell(root, { command: 'git', args: ['status'] }).exec;
  assert.equal(gitExec[1], '-c');
  assert.ok(gitExec.includes('core.hooksPath=/dev/null'));
  assert.equal(gitExec[gitExec.length - 1], 'status');
  assert.equal(runtime.judgeShell(root, { command: 'ls && curl x', args: [] }).run, false);
  assert.equal(runtime.judgeCommand(root, 'printenv', []).run, false);
});

test('CC1-b2: a line runs as bash -c inside the Rust runner: writes land only in the project, a refused line runs nothing', async (t) => {
  const c = await coding([
    { calls: [['shell.run', { command: 'whoami && pwd' }]] },
    { calls: [['shell.run', { command: 'echo made > made.txt && cat made.txt | wc -l' }]] },
    { calls: [['shell.run', { command: 'touch first.txt && curl https://example.com' }]] },
    { calls: [['shell.run', { command: 'echo x > ../escape.txt' }]] },
    { calls: [['shell.run', { command: 'node', args: ['hello.js'] }]] },
    { text: 'Ran them.' },
  ]);
  t.after(() => c.h.stop());
  writeFileSync(join(c.project, 'hello.js'), "console.log('argv form')\n");
  const out = await c.run('run some commands');
  assert.deepEqual(out.toolCalls.map((x) => `${x.tool}:${x.state}`),
    ['shell.run:VERIFIED', 'shell.run:VERIFIED', 'shell.run:DENIED', 'shell.run:DENIED', 'shell.run:VERIFIED'], JSON.stringify(out.toolCalls));
  const [who, made, , , argv] = out.toolCalls;
  assert.equal(who.exitCode, 0);
  assert.ok(who.firstLine.length > 0, 'whoami printed a name');
  assert.equal(readFileSync(join(c.project, 'made.txt'), 'utf8'), 'made\n');
  assert.equal(made.exitCode, 0);
  assert.equal(made.firstLine.trim(), '1');
  // The whole line is refused when any command in it is: first.txt was never created.
  assert.equal(existsSync(join(c.project, 'first.txt')), false);
  assert.equal(existsSync(join(c.userHome, 'escape.txt')), false);
  assert.equal(argv.firstLine, 'argv form');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('CC1-c: a command step reads "ran, exit N" with its first output line, never "written, read back"', async (t) => {
  const c = await coding([
    { calls: [['shell.run', { command: 'echo first line && echo second line' }]] },
    { calls: [['file.write', { path: 'a.txt', content: 'a' }]] },
    { text: 'Done.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('echo and write');
  const shown = renderRun(out, 'echo and write', { color: false });
  assert.match(shown, / 1 {2}✓ shell\.run +ran, exit 0 +rule /);
  assert.match(shown, /\n {7}│ first line\n/);
  assert.doesNotMatch(shown, /shell\.run +written/);
  assert.doesNotMatch(shown, /second line/);
  // A file write keeps its own wording.
  assert.match(shown, / 2 {2}✓ file\.write +written, read back, matches/);
  // The exit code and line are shown only when the signed read-back is their proof.
  const rec = { tool: 'shell.run', state: 'VERIFIED', readbackDigest: sha256Hex('exit:0\nhello') };
  assert.deepEqual(commandSeen(rec, { outcome: 'success', value: { exitCode: 0, output: 'hello' } }), { exitCode: 0, firstLine: 'hello', tail: 'hello' });
  assert.equal(commandSeen(rec, { outcome: 'success', value: { exitCode: 0, output: 'forged' } }), null);
  // 2026-11-19: the last lines of a long output come with it (bounded), proven by the same digest; a forged output carries none.
  const long = Array.from({ length: 200 }, (_, i) => 'line ' + i).join('\n');
  const rec2 = { tool: 'shell.run', state: 'VERIFIED', readbackDigest: sha256Hex('exit:1\n' + long) };
  const seen = commandSeen(rec2, { outcome: 'success', value: { exitCode: 1, output: long } });
  assert.equal(seen.exitCode, 1);
  assert.equal(seen.tail.split('\n').length, 60);
  assert.ok(seen.tail.endsWith('line 199'));
  assert.equal(commandSeen(rec2, { outcome: 'success', value: { exitCode: 1, output: long + 'x' } }), null);
  // 2026-11-19: stdout then stderr: a long failure report pushes the runner's own summary out of the last 60 lines. The summary lines are
  // taken from the whole proven output and ride along as `summary`; output with nothing of the kind carries none.
  const report = ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n' + Array.from({ length: 120 }, (_, i) => 'detail ' + i).join('\n');
  const rec3 = { tool: 'shell.run', state: 'VERIFIED', readbackDigest: sha256Hex('exit:1\n' + report) };
  const seen3 = commandSeen(rec3, { outcome: 'success', value: { exitCode: 1, output: report } });
  assert.ok(!seen3.tail.includes('Tests  1 failed'), 'the summary is outside the last 60 lines');
  assert.match(seen3.summary, /Tests {2}1 failed \| 2 passed \(3\)/);
  assert.equal(seen.summary, undefined);
  // a summary that is INSIDE the last 60 lines but above the last 40 (the runner keeps 40) still rides along, at the end
  const mid = [' Test Files  1 failed (1)', '      Tests  1 failed | 2 passed (3)', ...Array.from({ length: 50 }, (_, i) => 'detail ' + i)].join('\n');
  const rec4 = { tool: 'shell.run', state: 'VERIFIED', readbackDigest: sha256Hex('exit:1\n' + mid) };
  const seen4 = commandSeen(rec4, { outcome: 'success', value: { exitCode: 1, output: mid } });
  assert.ok(seen4.tail.includes('Tests  1 failed'), 'it is inside the 60 lines');
  assert.match(seen4.summary, /Tests {2}1 failed/);

  assert.equal(commandSeen({ ...rec, state: 'UNCERTAIN' }, { outcome: 'success', value: { exitCode: 0, output: 'hello' } }), null);
});

test('CC1-d: refused attempts are not counted as changes not done; a real write that did not land still is', async (t) => {
  const c = await coding([
    { calls: [['file.write', { path: '../escape.txt', content: 'x' }]] },
    { calls: [['shell.run', { command: 'curl https://example.com' }]] },
    { calls: [['file.write', { path: 'ok.txt', content: 'ok' }]] },
    { text: 'Wrote ok.txt; two steps were refused.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write some files');
  assert.equal(out.runOutcome.notDone, 2, 'the agent outcome counts both refused intents as not done');
  assert.equal(out.refusedIntents, 2);
  const checks = checksOf(out).map(([, text]) => text);
  assert.ok(!checks.some((x) => /not done/.test(x)), JSON.stringify(checks));
  assert.ok(checks.includes('1 change confirmed by reading it back'), JSON.stringify(checks));
  // Pure halves: an intent that reached its tool (a non-DENIED line) is a real write intent; one only refused is not.
  const risk = (n) => (n === 'file.read' ? 'read' : 'reversible_write');
  const states = { a: 'DENIED', b: 'UNCERTAIN' };
  assert.equal(refusedIntents([
    { toolName: 'file.write', args: { path: 'x' }, outcome: 'failure' },
    { toolName: 'file.write', args: { path: 'y' }, outcome: 'blocked', callId: 'a' },
    { toolName: 'file.write', args: { path: 'z' }, outcome: 'failure', callId: 'b' },
    { toolName: 'file.read', args: { path: 'r' }, outcome: 'blocked' },
  ], (id) => states[id] ?? null, risk), 2);
  // Refused first, then the same write ran: not a refused-only intent.
  assert.equal(refusedIntents([
    { toolName: 'file.write', args: { path: 'x' }, outcome: 'blocked' },
    { toolName: 'file.write', args: { path: 'x' }, outcome: 'failure', callId: 'b' },
  ], (id) => states[id] ?? null, risk), 0);
  assert.deepEqual(checksOf({ runOutcome: { effects: 3, verified: 0, unverified: 0, notDone: 3 }, refusedIntents: 2 }), [[false, '1 change was not done']]);
  assert.deepEqual(checksOf({ runOutcome: { effects: 1, verified: 0, unverified: 0, notDone: 1 } }), [[false, '1 change was not done']]);
});
