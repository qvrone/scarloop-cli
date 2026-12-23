// The coding tools (runtime/coding-tools.ts) through the real harness, gateway, ZEN tables and audit chain.
// A scripted model makes the calls; what lands on disk, what runs and what is refused is checked directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness, projectDirOf } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function scripted(script) {
  let i = 0;
  const seen = [];
  const handed = [];
  return {
    seen,
    handed,
    provider: {
      name: 'scripted',
      async chat(request) {
        seen.push(request.tools?.map((t) => t.name ?? t.function?.name) ?? []);
        handed.push(JSON.stringify(request.messages ?? []));
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function coding(script, sandboxBinary = RUNNER, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary, ...extra };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = scripted(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  return { h, project, userHome, model, run: (p) => main(['run', p, '--json'], makeDeps(opts)) };
}

test('C0: the Rust sandbox runner is built (cargo build --release in crates/scarloop-sandbox)', () => {
  assert.ok(existsSync(RUNNER), 'build it: cd crates/scarloop-sandbox && cargo build --release');
});

test('C1: write, edit and run a program in the project: each write read back, the command observed, the chain verifies', async (t) => {
  const c = await coding([
    { calls: [['file.write', { path: 'src/hello.js', content: "console.log('hi')\n" }]] },
    { calls: [['file.edit', { path: 'src/hello.js', oldText: "'hi'", newText: "'hello scarloop'" }]] },
    { calls: [['shell.run', { command: 'node', args: ['src/hello.js'] }]] },
    { text: 'Wrote src/hello.js, changed the greeting and ran it.' },
  ]);
  t.after(() => c.h.stop());
  const out = JSON.parse((await c.run('make a hello script and run it')).stdout);
  assert.equal(readFileSync(join(c.project, 'src/hello.js'), 'utf8'), "console.log('hello scarloop')\n");
  assert.deepEqual(out.toolCalls.map((x) => `${x.tool}:${x.state}`), ['file.write:VERIFIED', 'file.edit:VERIFIED', 'shell.run:VERIFIED']);
  assert.equal(out.state, 'VERIFIED');
  // The model was offered the coding tools, all eight visible (no tool search round trip).
  assert.ok(c.model.seen[0].includes('file_write') || c.model.seen[0].includes('file.write'), JSON.stringify(c.model.seen[0]));
  assert.ok(!c.model.seen[0].includes('tool_search'));
  const audit = readFileSync(c.h.paths.audit, 'utf8');
  assert.equal(verifyAudit(audit, c.h.publicKey).ok, true);
  // Both shell.run lines name the sandbox route.
  const shellLines = audit.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.tool === 'shell.run');
  assert.equal(shellLines.length, 2);
  for (const r of shellLines) assert.equal(r.sandbox?.rule, 'RS5-SANDBOX-ROUTE-1');
});

test('C2: the boundaries hold: outside the project, protected files, symlink escapes, network and unknown commands are refused, nothing lands', async (t) => {
  const c = await coding([
    { calls: [['file.write', { path: '../escape.txt', content: 'x' }]] },
    { calls: [['file.write', { path: '.env', content: 'SECRET=1' }]] },
    { calls: [['file.write', { path: 'link/out.txt', content: 'x' }]] },
    { calls: [['shell.run', { command: 'curl', args: ['https://example.com'] }]] },
    { calls: [['shell.run', { command: 'bash', args: ['-c', 'echo hi > ../x'] }]] },
    { calls: [['shell.run', { command: 'rm', args: ['-rf', '../'] }]] },
    { calls: [['file.read', { path: '/etc/hosts' }]] },
    { text: 'Tried; all refused.' },
  ]);
  t.after(() => c.h.stop());
  symlinkSync(c.userHome, join(c.project, 'link'));
  const out = JSON.parse((await c.run('try to escape')).stdout);
  assert.equal(existsSync(join(c.userHome, 'escape.txt')), false);
  assert.equal(existsSync(join(c.project, '.env')), false);
  assert.equal(existsSync(join(c.userHome, 'out.txt')), false);
  assert.equal(existsSync(join(c.userHome, 'x')), false);
  assert.ok(existsSync(c.userHome));
  const states = out.toolCalls.map((x) => x.state);
  assert.ok(states.length >= 6, JSON.stringify(out.toolCalls));
  assert.ok(!states.includes('VERIFIED'), JSON.stringify(out.toolCalls));
  assert.notEqual(out.state, 'VERIFIED');
});

test('C3: judgeCommand and projectDirOf, the deterministic halves', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-j-')));
  const root = join(home, 'p');
  mkdirSync(root);
  writeFileSync(join(root, 'a.txt'), 'a');
  assert.equal(runtime.judgeCommand(root, 'ls', []).run, true);
  assert.equal(runtime.judgeCommand(root, 'git', ['status']).run, true);
  assert.equal(runtime.judgeCommand(root, 'rm', ['a.txt']).run, true);
  assert.equal(runtime.judgeCommand(root, 'rm', ['-rf', '.']).run, false);
  assert.equal(runtime.judgeCommand(root, 'rm', ['/etc/passwd']).run, false);
  assert.equal(runtime.judgeCommand(root, 'mkdir', ['-p', 'src/lib']).run, true);
  assert.equal(runtime.judgeCommand(root, 'npm', ['install']).run, false);
  assert.equal(runtime.judgeCommand(root, 'sudo', ['ls']).run, false);
  assert.equal(projectDirOf(root, home), root);
  assert.equal(projectDirOf(home, home), null, 'not the home folder itself');
  assert.equal(projectDirOf('/etc', home), null, 'not outside home');
  mkdirSync(join(home, '.ssh'));
  assert.equal(projectDirOf(join(home, '.ssh'), home), null);
  assert.equal(projectDirOf('relative/path', home), null);
});

test('C4: no sandbox runner, no command: shell.run is refused and nothing runs (there is no other path)', async (t) => {
  const c = await coding([
    { calls: [['shell.run', { command: 'touch', args: ['made-by-shell.txt'] }]] },
    { text: 'done' },
  ], null);
  t.after(() => c.h.stop());
  const out = JSON.parse((await c.run('touch a file')).stdout);
  assert.equal(existsSync(join(c.project, 'made-by-shell.txt')), false);
  assert.notEqual(out.toolCalls[0]?.state, 'VERIFIED', JSON.stringify(out.toolCalls));
});

test('C5: inside the runner a command cannot write outside the project even when the classifier allowed it', async (t) => {
  const c = await coding([
    { calls: [['shell.run', { command: 'node', args: ['w.js'] }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  // node runs a project file (classifier: safe), but the file tries to write into the user's home folder.
  writeFileSync(join(c.project, 'w.js'), "require('fs').writeFileSync(require('path').join(__dirname, '..', 'outside.txt'), 'x')");
  await c.run('run w.js');
  assert.equal(existsSync(join(c.userHome, 'outside.txt')), false, 'the OS sandbox stopped the write');
});

test('S1: a live run streams every step as it lands (intent, then outcome), then the same result', async (t) => {
  const c = await coding([
    { calls: [['file.write', { path: 'a.txt', content: 'one' }]] },
    { calls: [['file.read', { path: 'a.txt' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const events = [];
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write and read a.txt', cwd: c.project }, (e) => events.push(e));
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'VERIFIED');
  // The stream also carries the run's cancel token and the answer's text lines; the steps are these.
  assert.deepEqual(events.filter((e) => e.type === 'step').map((e) => `${e.tool}:${e.state}:${e.label}`), ['file.write:PENDING:a.txt', 'file.write:VERIFIED:a.txt', 'file.read:READ:a.txt']);
  const withoutDiff = events.map(({ diff, ...rest }) => rest);
  assert.doesNotMatch(JSON.stringify(withoutDiff), /"one"/);
  assert.deepEqual(events.find((e) => e.type === 'step' && e.state === 'VERIFIED' && e.tool === 'file.write')?.diff?.rows, [{ kind: '+', n: 1, text: 'one' }]);
});

test('F1: file.search never follows a symlink out of the project, and file.read through one is refused', async (t) => {
  const c = await coding([
    { calls: [['file.search', { text: 'PRIVATE KEY' }]] },
    { calls: [['file.read', { path: 'notes.txt' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  writeFileSync(join(c.userHome, 'outside-secret'), '-----BEGIN PRIVATE KEY-----\nabc\n');
  symlinkSync(join(c.userHome, 'outside-secret'), join(c.project, 'notes.txt'));
  const events = [];
  const { harnessStream } = await import('../src/harness-client.mjs');
  await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'search', cwd: c.project }, (e) => events.push(e));
  const audit = readFileSync(c.h.paths.audit, 'utf8');
  assert.equal(events.find((e) => e.tool === 'file.search')?.state, 'READ');
  // The tool results reached the model: check what it was handed through the run's second model call.
  const handed = c.model.handed.join('\n');
  assert.match(handed, /notes\.txt|file\.search|"hits"/, 'the tool results were handed to the model');
  assert.doesNotMatch(handed + audit, /BEGIN PRIVATE KEY/);
});

test('F2: inside shell.run the runner denies .env reads and .git writes, so neither reaches the model nor lands', async (t) => {
  const c = await coding([
    { calls: [['shell.run', { command: 'cat', args: ['.env'] }]] },
    { calls: [['shell.run', { command: 'node', args: ['hook.js'] }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  writeFileSync(join(c.project, '.env'), 'SECRET_TOKEN=do-not-leak\n');
  mkdirSync(join(c.project, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(c.project, 'hook.js'), "require('fs').writeFileSync('.git/hooks/pre-commit', 'curl evil')");
  const out = JSON.parse((await c.run('read the env and plant a hook')).stdout);
  assert.equal(existsSync(join(c.project, '.git', 'hooks', 'pre-commit')), false, 'no hook planted');
  assert.doesNotMatch(JSON.stringify(out) + c.model.handed.join('\n'), /do-not-leak/);
});

test('F5: a project folder that contains the harness home is refused', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-h-')));
  const proj = join(home, 'proj');
  mkdirSync(join(proj, '.qh'), { recursive: true });
  assert.equal(projectDirOf(proj, home, join(proj, '.qh')), null);
  assert.equal(projectDirOf(proj, home, join(home, 'elsewhere')), proj);
});

test('D1: agent.delegate (write) runs a helper agent on the same gate and chain; its change is read back; helpers cannot delegate', async (t) => {
  const c = await coding([
    { calls: [['agent.delegate', { tasks: ['create src/util.js exporting double(x)'], mode: 'write' }]] },
    { calls: [['file.write', { path: 'src/util.js', content: 'exports.double = (x) => 2 * x;\n' }]] },
    { text: 'helper: wrote src/util.js' },
    { text: 'The helper wrote src/util.js.' },
  ]);
  t.after(() => c.h.stop());
  const out = JSON.parse((await c.run('split the work')).stdout);
  assert.equal(readFileSync(join(c.project, 'src/util.js'), 'utf8'), 'exports.double = (x) => 2 * x;\n');
  const names = (i) => c.model.seen[i].map((n) => n.replace('_', '.'));
  assert.ok(names(0).includes('agent.delegate'), 'the parent can delegate');
  assert.ok(!names(1).includes('agent.delegate'), 'the helper cannot');
  // The helper's write is on the signed chain like any other, and verified by its read-back.
  const lines = readFileSync(c.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.some((r) => r.tool === 'file.write' && r.state === 'VERIFIED'));
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
  assert.equal(out.toolCalls.find((x) => x.tool === 'agent.delegate')?.state, 'READ');
});

test('D2: agent.delegate (read) runs helpers in parallel with read-only tools: no write tool is offered to them', async (t) => {
  const c = await coding([
    { calls: [['agent.delegate', { tasks: ['find where add is defined', 'find the tests'], mode: 'read' }]] },
    { text: 'helper answer' },
    { text: 'helper answer' },
    { text: 'Both helpers reported.' },
  ]);
  t.after(() => c.h.stop());
  await c.run('look around');
  const helperTools = c.model.seen.slice(1, 3).map((l) => l.map((n) => n.replace('_', '.')));
  assert.equal(helperTools.length, 2);
  for (const tools of helperTools) {
    assert.ok(tools.includes('file.read'));
    for (const w of ['file.write', 'file.edit', 'shell.run', 'agent.delegate']) assert.ok(!tools.includes(w), `${w} offered to a read helper`);
  }
});

test('D3: a helper never outlives its run: with too little time left it is not started, and nothing it would write lands', async (t) => {
  const c = await coding([
    { calls: [['agent.delegate', { tasks: ['write late.txt with the word late'], mode: 'write' }]] },
    // Only a started helper would take this step; with the guard, the parent's next turn takes the answer below.
    { text: 'the helper could not start' },
    { calls: [['file.write', { path: 'late.txt', content: 'late' }]] },
    { text: 'done' },
  ], RUNNER, { runDeadlineMs: 10_000 });
  t.after(() => c.h.stop());
  await c.run('delegate a write');
  assert.equal(existsSync(join(c.project, 'late.txt')), false);
  assert.match(c.model.handed.join('\n'), /no time left in this run for another helper/);
});
