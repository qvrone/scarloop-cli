// Remembered command grants in ask mode (src/grants.mjs), through the real harness, gateway, ZEN tables and signed
// audit chain. `a` (always) remembers the exact command line for the project; the same line is not asked again; any
// other line still is; a revoke or an expiry asks again; the gate judges every line either way; an irreversible line
// is never asked, so never remembered; grant changes are signed lines that verify with the rest of the chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { grantShape, grantStore, GrantRefused, MAX_GRANTS } from '../src/grants.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { PassThrough } from 'node:stream';
import { startRepl } from '../src/repl.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-grant-')));
  return { root, home: realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-home-'))) };
}

test('GR-1: a grant names one exact command line; never a prefix, a superset or another project', () => {
  const { root, home } = project();
  let at = 1_000_000;
  const judge = (args) => runtime.judgeShell(root, args);
  const store = grantStore(home, root, { judge, now: () => at });
  const made = store.remember({ command: 'touch made.txt' });
  assert.equal(made.existing, false);
  assert.match(made.digest, /^[0-9a-f]{64}$/);
  assert.ok(store.match({ command: 'touch made.txt', expect: { exitCode: 0 } }), 'the per-call prediction is not part of the shape');
  for (const other of ['touch made.txt other.txt', 'touch', 'touch made.txt && rm -rf src', 'touch  made.txt']) {
    assert.equal(store.match({ command: other }), null, other);
  }
  assert.equal(store.match({ command: 'touch', args: ['made.txt'] }), null, 'the argv form is its own shape');
  assert.equal(grantStore(home, project().root, { judge, now: () => at }).match({ command: 'touch made.txt' }), null, 'another project has none');
  // The same line again is the same grant; the file was written once.
  assert.equal(store.remember({ command: 'touch made.txt' }).existing, true);
  // Expiry: 24 h later it matches nothing and is listed as expired.
  at += 24 * 60 * 60 * 1000 + 1;
  assert.equal(store.match({ command: 'touch made.txt' }), null);
  assert.equal(store.list()[0].active, false);
});

test('GR-2: only a line the gate runs and that changes something is remembered; irreversible never is', () => {
  const { root, home } = project();
  const store = grantStore(home, root, { judge: (args) => runtime.judgeShell(root, args) });
  for (const [command, why] of [
    ['psql -c "DROP TABLE users"', /irreversible command is never remembered/],
    ['bash -c "psql -c \'TRUNCATE orders\'"', /irreversible command is never remembered/],
    ['psql -f migrations/001.sql', /irreversible command is never remembered/],
    ['curl https://example.com', /gate would run/],
    ['rm -rf /', /gate would run/],
    ['ls -la', /only looks/],
  ]) {
    assert.throws(() => store.remember({ command }), (e) => e instanceof GrantRefused && why.test(e.message), command);
  }
  // Even a judge that said run (a bug elsewhere) cannot make the store remember a line it marks irreversible: the
  // store reads the gate's explicit field, never the wording of why.
  const lax = grantStore(home, root, { judge: () => ({ run: true, irreversible: true, why: 'anything' }) });
  assert.throws(() => lax.remember({ command: 'psql -c "DROP TABLE users"' }), /irreversible command is never remembered/);
  assert.equal(existsSync(store.file), false, 'nothing was written');
  // The gate does not run an irreversible line on its own.
  const v = runtime.judgeShell(root, { command: 'psql', args: ['-c', 'DELETE FROM orders'] });
  assert.equal(v.run, false);
  assert.equal(v.irreversible, true);
  assert.match(v.why, /^irreversible: /);
});

// CS-3 review findings 2 and 7: lines the REAL gate used to run (a path program, cargo, a flagged npm script), each a
// database reset or migration. None runs on its own and none is ever remembered; each is put to a person instead.
test('GR-2b: a migration behind a path, cargo, an npm option or a launcher is irreversible at the real gate and never remembered', () => {
  const { root, home } = project();
  const executable = (rel, body = '#!/bin/sh\nexit 0\n') => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
    chmodSync(join(root, rel), 0o755);
  };
  executable('node_modules/.bin/prisma');
  executable('scripts/migrate.sh');
  executable('scripts/db-reset.sh');
  writeFileSync(join(root, 'package.json'), '{"scripts":{"migrate":"prisma migrate deploy"}}');
  const store = grantStore(home, root, { judge: (args) => runtime.judgeShell(root, args) });
  for (const a of [
    { command: 'npm run migrate' },
    { command: 'npm run --silent migrate' },
    { command: 'npm', args: ['run', '--if-present', 'migrate'] },
    { command: 'node scripts/migrate.js' },
    { command: './node_modules/.bin/prisma migrate reset --force' },
    { command: 'node_modules/.bin/prisma migrate reset --force' },
    { command: './scripts/migrate.sh' },
    { command: './scripts/db-reset.sh' },
    { command: 'cargo run --bin migrate' },
    { command: 'ls && ./scripts/db-reset.sh' },
  ]) {
    const label = a.args ? [a.command, ...a.args].join(' ') : a.command;
    const v = runtime.judgeShell(root, a);
    assert.equal(v.run, false, label + ' ran on its own');
    assert.equal(v.irreversible, true, label);
    assert.match(v.why, /irreversible: /, label);
    assert.throws(() => store.remember(a), (e) => e instanceof GrantRefused && /irreversible command is never remembered/.test(e.message), label);
  }
  assert.equal(existsSync(store.file), false, 'nothing was remembered');
  // Still run on their own: a path program and an npm script that are not migrations.
  executable('scripts/check.sh');
  assert.equal(runtime.judgeShell(root, { command: './scripts/check.sh' }).run, true);
  assert.equal(runtime.judgeShell(root, { command: 'npm run --silent build' }).run, true);
});

test('GR-3: bounded: at most MAX_GRANTS active grants; a damaged or foreign file holds none', () => {
  const { root, home } = project();
  const store = grantStore(home, root, { judge: () => ({ run: true, why: 'x' }) });
  for (let i = 0; i < MAX_GRANTS; i += 1) store.remember({ command: `touch f${i}.txt` });
  assert.throws(() => store.remember({ command: 'touch one-more.txt' }), /already has 100 active grants/);
  assert.equal(store.revoke(1).grant.revokedAt !== null, true);
  store.remember({ command: 'touch one-more.txt' });
  writeFileSync(store.file, '{not json');
  assert.equal(store.match({ command: 'touch one-more.txt' }), null);
  writeFileSync(store.file, JSON.stringify({ v: 1, project: '/somewhere/else', grants: [{ id: 'x', shape: grantShape({ command: 'touch a' }), expiresAt: Date.now() + 1e9, revokedAt: null }] }));
  assert.equal(store.match({ command: 'touch a' }), null);
});

/**
 * r2: a sandbox runner the test controls (GR-4). The harness spawns its sandboxBinary with one JSON request on stdin
 * and reads one JSON result (libs/agent-runtime/src/guard/sandbox-runner.ts); this stub records each request in
 * `calls` and answers a successful run (exit 0, no output, nothing changed). It runs nothing itself.
 */
function stubRunner() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-stub-runner-')));
  const calls = join(dir, 'calls.jsonl');
  const js = join(dir, 'runner.mjs');
  const result = { ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 1, stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: { created: [], modified: [], deleted: [], truncated: false }, sandbox: { platform: process.platform, landlock_abi: null, network_granted: false }, error: null };
  writeFileSync(js, `import { appendFileSync } from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => { appendFileSync(${JSON.stringify(calls)}, input.replace(/\\n/g, ' ') + '\\n'); process.stdout.write(${JSON.stringify(JSON.stringify(result))}); });
`);
  const bin = join(dir, 'scarloop-sandbox-stub');
  // The runner is spawned with an empty environment: node by its absolute path.
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)}\n`);
  chmodSync(bin, 0o755);
  return { bin, requests: () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

async function harness(script, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER, ...extra };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let i = 0;
  const provider = { name: 's', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000 }));
  return { h, proj, home, reset: () => { i = 0; } };
}

/** One ask-mode run; `answer(ask)` returns true, false or 'always'. */
async function askRun(c, prompt, answer) {
  const asks = [];
  let token = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt, cwd: c.proj, mode: 'ask' }, (e) => {
    if (e.type === 'run') token = e.cancelToken;
    if (e.type === 'ask') {
      asks.push(e.label);
      const a = answer(e);
      harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow: a !== false, ...(a === 'always' ? { remember: true } : {}) });
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { asks, body: r.body };
}

test('GR-4: in ask mode, always remembers the exact line: the same line is not asked again, another line is, and a revoke asks again; every grant change is signed (S2c r2: an always is remembered only when the call ends success, so the gateway gets a stub sandbox runner that answers a successful run)', async (t) => {
  const runner = stubRunner();
  const c = await harness([
    { calls: [['shell.run', { command: 'touch made.txt' }]] },
    { calls: [['shell.run', { command: 'touch other.txt' }]] },
    { text: 'done' },
  ], { sandboxBinary: runner.bin });
  t.after(() => c.h.stop());
  const first = await askRun(c, 'make two files', () => 'always');
  assert.deepEqual(first.asks, ['touch made.txt', 'touch other.txt']);
  // Both lines reached the (stub) runner and ended success, so each always was remembered.
  for (const line of ['made.txt', 'other.txt']) assert.ok(runner.requests().some((r) => JSON.stringify(r.command).includes(line)), line + ' reached the runner');
  const listed = await harnessRequest(c.h.socketPath, 'POST', '/v1/grants', { cwd: c.proj });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.grants.map((g) => [g.command, g.active]), [['touch other.txt', true], ['touch made.txt', true]]);

  // Same two lines again: neither is asked; the gate still records each step.
  c.reset();
  const second = await askRun(c, 'make two files again', () => { throw new Error('asked about a remembered line'); });
  assert.deepEqual(second.asks, []);
  assert.deepEqual(second.body.toolCalls.filter((x) => x.tool === 'shell.run').length, 2, 'both lines still went through the gate');

  // Revoke grant 1 (the newest: touch other.txt): that line is asked again, the other is not.
  const revoked = await harnessRequest(c.h.socketPath, 'POST', '/v1/grants/revoke', { cwd: c.proj, n: 1 });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.revoked.command, 'touch other.txt');
  c.reset();
  const third = await askRun(c, 'make two files a third time', () => true);
  assert.deepEqual(third.asks, ['touch other.txt']);
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/grants/revoke', { cwd: c.proj, n: 1 })).status, 404, 'a revoked grant is not revoked twice');

  // The chain: one signed intent + outcome per grant made and per revoke, and the whole chain verifies.
  const audit = readFileSync(c.h.paths?.audit ?? join(c.home, 'data', 'audit.jsonl'), 'utf8');
  const recs = audit.trim().split('\n').map((l) => JSON.parse(l));
  const grantLines = recs.filter((r) => r.tool.startsWith('command_grant.')).map((r) => `${r.tool}:${r.state}:${r.ruleId}`);
  assert.deepEqual(grantLines, [
    'command_grant.remember:PENDING:ask_or_act.person_always', 'command_grant.remember:VERIFIED:ask_or_act.person_always',
    'command_grant.remember:PENDING:ask_or_act.person_always', 'command_grant.remember:VERIFIED:ask_or_act.person_always',
    'command_grant.revoke:PENDING:ask_or_act.person_revoke', 'command_grant.revoke:VERIFIED:ask_or_act.person_revoke',
  ]);
  const v = verifyAudit(audit, c.h.publicKey);
  assert.equal(v.ok, true, v.error ?? '');
});

test('GR-5: a plain yes remembers nothing; grants need a project folder', async (t) => {
  const c = await harness([{ calls: [['shell.run', { command: 'touch once.txt' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  await askRun(c, 'once', () => true);
  c.reset();
  const again = await askRun(c, 'once more', () => true);
  assert.deepEqual(again.asks, ['touch once.txt']);
  assert.deepEqual((await harnessRequest(c.h.socketPath, 'POST', '/v1/grants', { cwd: c.proj })).body.grants, []);
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/grants', {})).status, 400);
});

// CS-3 review "partly": irreversible is ALWAYS a person's approval, never a refusal with no route and never remembered.
test('GR-7: in ask mode an irreversible line is put to the person every time; a yes lets that one call past the gate, always remembers nothing, no refuses it', async (t) => {
  const c = await harness([{ calls: [['shell.run', { command: './scripts/db-reset.sh' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  mkdirSync(join(c.proj, 'scripts'));
  writeFileSync(join(c.proj, 'scripts', 'db-reset.sh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(c.proj, 'scripts', 'db-reset.sh'), 0o755);
  const events = [];
  const first = await askRun(c, 'reset the database', (e) => { events.push(e); return 'always'; });
  assert.deepEqual(first.asks, ['./scripts/db-reset.sh']);
  assert.match(events[0].irreversible ?? '', /db-reset\.sh runs a database script/, 'the question says it cannot be undone');
  // The yes let this call past the gate to the runner (no runner binary in a checkout: it fails THERE, not at the gate).
  const step = first.body.toolCalls.find((x) => x.tool === 'shell.run');
  assert.ok(step, JSON.stringify(first.body.toolCalls));
  assert.equal(step.ruleId, 'local_files.allow_shell_run', 'the gate allowed the approved call');
  assert.doesNotMatch(String(step.reason ?? ''), /irreversible/, 'an approved call is not refused as irreversible');
  // `always` remembered nothing: the same line is asked again, and no grant line was signed.
  assert.deepEqual((await harnessRequest(c.h.socketPath, 'POST', '/v1/grants', { cwd: c.proj })).body.grants, []);
  c.reset();
  const second = await askRun(c, 'reset it again', () => false);
  assert.deepEqual(second.asks, ['./scripts/db-reset.sh']);
  const declined = second.body.toolCalls.find((x) => x.tool === 'shell.run');
  assert.match(String(declined?.reason ?? ''), /person said no/);
  const audit = readFileSync(c.h.paths?.audit ?? join(c.home, 'data', 'audit.jsonl'), 'utf8');
  assert.equal(audit.split('\n').filter((l) => l.includes('command_grant.')).length, 0, 'no grant was made');
});

test('GR-8: in full auto an irreversible line is refused (nobody to ask), and the refusal says how a person approves it', async (t) => {
  const c = await harness([{ calls: [['shell.run', { command: 'npm run --silent migrate' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'migrate', cwd: c.proj }, () => {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const step = r.body.toolCalls.find((x) => x.tool === 'shell.run');
  assert.ok(step, JSON.stringify(r.body.toolCalls));
  assert.match(String(step.reason ?? ''), /irreversible: /);
  assert.match(String(step.reason ?? ''), /ask mode/);
});

test('GR-6b: the REPL marks an irreversible question, and a answers it once (never remembered)', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 140; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const answers = [];
  let answered;
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1' }, audit: async () => ({ stdout: '' }),
    answer: async (a) => { answers.push(a); answered?.(); return { status: 200 }; },
    runTask: async (p, on) => {
      on({ type: 'run', cancelToken: 'tok' });
      on({ type: 'ask', id: 'q1', tool: 'shell.run', label: 'npm run migrate', irreversible: 'npm migrate runs a database migration' });
      await new Promise((r) => { answered = r; });
      return { status: 200, body: { state: 'VERIFIED', toolCalls: [], answer: 'done' } };
    } });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = async (k, ms = 60) => { input.write(k); await wait(ms); };
  await key('\u001b[Z');
  await key('migrate\r', 150);
  assert.match(raw, /cannot be undone/);
  await key('a', 150);
  assert.deepEqual(answers, [{ cancelToken: 'tok', id: 'q1', allow: true }]);
  assert.match(raw, /you said yes, this once: it cannot be undone, so it is never remembered/);
  input.end();
  await done;
});

test('GR-6: the REPL: a answers always (allow + remember), /grants lists, /revoke-grant N revokes through the harness', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 140; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const answers = [];
  const revoked = [];
  let answered;
  const grants = {
    list: async () => [{ id: 'g1', command: 'touch made.txt', expiresAt: Date.now() + 3_600_000, revokedAt: null, active: true }],
    revoke: async (n) => { revoked.push(n); return { command: 'touch made.txt' }; },
  };
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1' }, audit: async () => ({ stdout: '' }), grants,
    answer: async (a) => { answers.push(a); answered?.(); return { status: 200 }; },
    runTask: async (p, on) => {
      on({ type: 'run', cancelToken: 'tok' });
      on({ type: 'ask', id: 'q1', tool: 'shell.run', label: 'touch made.txt' });
      await new Promise((r) => { answered = r; });
      return { status: 200, body: { state: 'VERIFIED', toolCalls: [], answer: 'done' } };
    } });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = async (k, ms = 60) => { input.write(k); await wait(ms); };
  await key('\u001b[Z'); // Shift+Tab: ask before changes
  await key('make it\r', 150);
  assert.match(raw, /○ always in this project {2}a/);
  await key('a', 150);
  assert.deepEqual(answers, [{ cancelToken: 'tok', id: 'q1', allow: true, remember: true }]);
  assert.match(raw, /you said yes, and always in this project \(\/grants lists it\)/);
  await key('/grants\r', 150);
  assert.match(raw, /1\. touch made\.txt {2}\(until /);
  await key('/revoke-grant 1\r', 150);
  assert.deepEqual(revoked, [1]);
  assert.match(raw, /revoked: touch made\.txt/);
  input.end();
  await done;
});
