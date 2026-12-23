import './temp-root.mjs';
// A builder run's commands.
//   S3b-*   a command runs through the REAL Rust runner with the builder profile; its signed lines (start, intent, outcome), its
//           refusal (one DENIED line with the row), the scratch folder's life, the sweep at harness start
//   T7      caps: the whole process tree is killed at the wall cap, a setsid fails, an abort kills a running command
//   T8      output: counted, kept at most 1 MiB, truncated; the shown text is head 4,000 + tail 16,000 + the summary lines
//   T15     budget: attempt 81 is refused; a refused line repeated ends at B6; looks do not spend it
//   T16     no fallback: a missing runner is B1 and nothing spawns; the old request and the old handler are never used
//   T19     queue: a command runs off the harness queue; two builder commands never overlap
//   T31     sign-in: a stale sign-in is refused with the not-fresh words and counted as an attempt
//   T33     run gate: a permission waits until the command ends; a command waits for an open file call by id (B7a at the bound);
//           a waiting permission holds no queue; the lock order is builderLock then runBusy
//   T34     order: facts rebuilt under the lock; two parallel calls at ran 39: one runs; the walks never run inside a queued step
//   T36e    the builder's command ends in the SAME function as the handler (finishCommand)
//   T40-T43 review round 1: the fence (a partial walk never replaces the list; looks closed once a walk was over), the cap of 4 looks at
//           once, a call with no id is open, the kill (many aborts leak nothing; an exited runner is never signalled)
//   T38     the look class: no write grant, first 200 lines, one READ line, 300 looks then B6b, no wait for the lock
// Every new name is read from the runtime namespace or the live harness, so on code without S3b every test fails by assertion.
// No model, no network: the scripted fake agent (fixtures/fake-acp-agent.mjs), a real harness on temp homes, the real runner
// (never port 3001, never the real ~/.scarloop). Seams (deps): builderLimits, builderLockWaitMs, builderOpenCallWaitMs,
// builderStart, builderWalkDelayMs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as client from '../src/acp-client.mjs';
import * as audit from '../src/audit.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { toolAnswer } from '../src/mcp-tools-server.mjs';
import { cleanEnv, fakeAgent, setupHarness, RUNNER } from './acp-codes-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const SRC = fileURLToPath(new URL('../runtime/coding-tools.ts', import.meta.url));
const RULE = 'local.acp-builder-command';
const JOBS = '/v1/acp-jobs';
const WORDS = {
  B1: 'no sandbox runner on this computer, so no command runs (set SCARLOOP_SANDBOX_BIN to the built scarloop-sandbox, or build crates/scarloop-sandbox)',
  B6: 'this round used its budget (80 attempts, 40 commands, 1200 s): report what you have',
  B6b: 'this round used its 300 searches and listings: report what you have',
  B7: 'another builder command is running; try again',
  B7a: 'a file edit or read of this round is still open; try again',
  B8: 'git is run by the coordinator, not in a builder round',
  B10_OTHER: 'no network and no installs here (the coordinator prepares dependencies). ',
  B10_DOWNLOAD: 'tools are run by name (vitest, tsc, eslint, prettier) or with `npm test` / `npm run <script>`; nothing is downloaded here. ',
};
const script = (steps) => JSON.stringify(steps);
/** A line the judge refuses and that is NOT a look (git status is read-only, so it is a look): it spends an attempt. */
const INSTALL = { command: 'npm', args: ['install'] };
const isInstallRefusal = (r) => r.body.refused?.startsWith(WORDS.B10_OTHER) === true;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
};
const jsonLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const gone = (pid) => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

/** A harness with a fake `claude` (builder session) and a plain `fake`; every builder run's run id and secret are collected. */
async function harness({ deps = {}, env: envExtra = {}, claudeFlags = [] } = {}) {
  const env = { ...cleanEnv(), ACP_BUILDER_RUN_ENABLED: 'true', ...envExtra };
  const seen = [];
  const events = join(realpathSync(mkdtempSync(join(tmpdir(), 'qs3b-ev-'))), 'events.jsonl');
  const c = await setupHarness({
    agents: { claude: fakeAgent(['--events-file', events, ...claudeFlags], { sessionMeta: client.CLAUDE_SESSION_META }) },
    deps: { env, acpBuilderMcp: (o) => { seen.push(o); return []; }, ...deps },
  });
  const audits = () => jsonLines(c.h.paths.audit);
  const put = (rel, text, base = c.proj) => { mkdirSync(join(base, rel, '..'), { recursive: true }); writeFileSync(join(base, rel), text); };
  const runs = [];
  /** Start a builder run in `cwd` (default the project); resolves once its run id and secret are known. The agent runs `steps`. */
  async function open({ cwd = c.proj, steps = [{ do: 'pause', ms: 60_000 }] } = {}) {
    const before = seen.length;
    const evs = [];
    let cancelToken = null;
    const runP = harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd, agent: 'claude', mode: 'auto', builder: true, prompt: script(steps) },
      (o) => { evs.push(o); if (o.type === 'run') cancelToken = o.cancelToken; }, 180_000);
    const got = await Promise.race([until(() => seen.length > before).then((ok) => (ok ? seen[before] : null)), runP.then(() => null)]);
    assert.ok(got, 'acpBuilderMcp was called: the builder run started: ' + JSON.stringify(await Promise.race([runP, sleep(200).then(() => null)])));
    const run = {
      ...got, events: evs, runP,
      post: (args, tool = 'scarloop_run') => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId: got.runId, secret: got.secret, tool, args }, 180_000),
      end: async () => {
        if (cancelToken) await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken }, 10_000).catch(() => null);
        await Promise.race([runP, sleep(30_000)]);
      },
    };
    runs.push(run);
    return run;
  }
  const done = async () => { for (const r of runs) await r.end().catch(() => null); await c.h.stop(); };
  const mine = (run) => audits().filter((l) => (l.cmd && l.cmd.rk) || true).filter((l) => l.tool === 'shell.run' || l.tool === 'acp.builder_start');
  return { ...c, seen, events, audits, put, open, done, mine,
    verifies: () => { const v = audit.verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey); assert.equal(v.ok, true, 'the audit verifies: ' + JSON.stringify(v)); },
    eventsLog: () => jsonLines(events) };
}
const cmdLines = (lines) => lines.filter((l) => l.tool === 'shell.run' || l.tool === 'acp.builder_start');
const states = (lines) => cmdLines(lines).map((l) => `${l.tool}:${l.state}`);

test('S3b-run: a command runs through the sandbox with the builder profile: exit and output come back; three signed lines (start, intent, outcome) that verify; the arguments are in none of them', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('ok.js', "console.log('hello from ok'); require('fs').writeFileSync('out.txt', 'made');\n");
  c.put('fail.js', "console.log('failing'); process.exit(3);\n");
  const run = await c.open();
  const before = c.audits().length;
  const MARK = 'ARG-MARKER-' + randomUUID();
  const ok = await run.post({ command: 'node', args: ['ok.js', '--note=' + MARK] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.exitCode, 0, JSON.stringify(ok.body));
  assert.match(ok.body.shown, /hello from ok/);
  assert.equal(readFileSync(join(c.proj, 'out.txt'), 'utf8'), 'made', 'the command wrote in its folder');
  const bad = await run.post({ command: 'node', args: ['fail.js'] });
  assert.equal(bad.body.exitCode, 3, 'a failing command is an answer, not a refusal: ' + JSON.stringify(bad.body));
  const lines = c.audits().slice(before);
  assert.deepEqual(states(lines), ['acp.builder_start:READ', 'shell.run:PENDING', 'shell.run:VERIFIED', 'acp.builder_start:READ', 'shell.run:PENDING', 'shell.run:VERIFIED']);
  const [start, intent, outcome] = lines;
  const mark = c.audits().find((l) => l.tool === 'acp.builder_run' && l.state === 'READ');
  for (const l of [start, intent, outcome]) {
    assert.equal(l.ruleId, RULE, 'the rule that decided is the builder rule, never the gateway table');
    assert.equal(l.ruleVersion, 2);
    assert.equal(l.cmd?.rk, mark.cmd.rk, 'every line carries the run key of the run\'s mark');
  }
  assert.equal(intent.actionDigest, outcome.actionDigest, 'intent and outcome are one action');
  assert.equal(intent.runId, outcome.runId);
  assert.equal(outcome.sandbox?.rule, 'RS5-SANDBOX-ROUTE-1', 'the outcome names the sandbox route');
  assert.equal(intent.sandbox?.rule, 'RS5-SANDBOX-ROUTE-1');
  assert.equal(outcome.readbackDigest, sha('exit:0\nhello from ok\n'), 'VERIFIED with the read-back: sha256 of "exit:N\\n" + the raw output');
  assert.equal(lines[5].readbackDigest, sha('exit:3\nfailing\n'));
  assert.equal(JSON.stringify(lines).includes(MARK), false, 'no argument in the audit (I6)');
  assert.equal(JSON.stringify(lines).includes(c.proj), false, 'no path in the audit (I6)');
  c.verifies();
});

test('S3b-refuse: a refused command is ONE signed DENIED line naming the row and nothing else: the answer carries the rule\'s own words; no start line, nothing ran', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('touch.js', "require('fs').writeFileSync('canary.txt', 'ran');\n");
  const run = await c.open();
  const before = c.audits().length;
  const git = await run.post({ command: 'git', args: ['status'] });
  assert.deepEqual(git.body, { refused: WORDS.B8 }, JSON.stringify(git.body));
  const npx = await run.post({ command: 'npx', args: ['vitest', 'run'] });
  assert.equal(npx.status, 200);
  assert.ok(String(npx.body.refused).startsWith(WORDS.B10_DOWNLOAD), JSON.stringify(npx.body));
  const lines = c.audits().slice(before);
  assert.deepEqual(states(lines), ['shell.run:DENIED', 'shell.run:DENIED']);
  for (const l of lines.slice(0, 2)) {
    assert.equal(l.decision, 'deny');
    assert.equal(l.ruleId, RULE);
    assert.equal(l.cmd?.kind, 'refused', 'A56 S4: a refusal is its own cmd kind (S3b deviation 1 closed)');
    assert.equal(l.readbackDigest, null);
  }
  assert.match(lines[0].reason, /B8/);
  assert.match(lines[1].reason, /B10/);
  // B11: a server or watcher script is a hint row with its own words (the single-run alternatives).
  c.put('package.json', JSON.stringify({ name: 'p', scripts: { dev: 'node touch.js', test: 'node touch.js' } }));
  const dev = await run.post({ command: 'npm', args: ['run', 'dev'] });
  assert.equal(dev.body.refused, 'a server cannot listen here and a watcher never ends: use `vitest run <files>` or `npm test`', JSON.stringify(dev.body));
  assert.match(c.audits().findLast((l) => l.tool === 'shell.run').reason, /B11/);
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false);
  assert.equal(JSON.stringify(lines).includes('vitest'), false, 'the refusal reason holds the row and the program name, not the arguments');
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false);
  c.verifies();
});

test('S3b-args: the tool call\'s arguments are checked: no command, a non-string argument, a wrong tool: 400 / refused, no line, nothing ran', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const run = await c.open();
  const before = c.audits().length;
  for (const args of [{}, { command: '' }, { command: 5 }, { command: 'node', args: 'ok.js' }, { command: 'node', args: [1] }, null]) {
    const r = await run.post(args);
    assert.equal(r.status, 400, JSON.stringify(args) + ' -> ' + JSON.stringify(r));
  }
  assert.equal(c.audits().length, before, 'a malformed call writes nothing');
});

test('S3b-scratch: the run\'s scratch folder exists while the run lives and is gone after it; a stale run-* of a dead owner is swept at harness start, a live other owner\'s is kept', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'qs3b-home-')));
  const root = join(home, '.cache', 'scarloop-build', 'builder');
  mkdirSync(join(root, 'run-dead'), { recursive: true });
  writeFileSync(join(root, 'run-dead', '.owner'), JSON.stringify({ pid: 999_999, instance: 'old' }));
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => other.kill());
  mkdirSync(join(root, 'run-live'), { recursive: true });
  writeFileSync(join(root, 'run-live', '.owner'), JSON.stringify({ pid: other.pid, instance: 'other-harness' }));
  const mine0 = join(home, 'proj');
  mkdirSync(mine0);
  const c = await harness({ deps: { homeDir: home } });
  t.after(() => c.done());
  assert.equal(existsSync(join(root, 'run-dead')), false, 'a dead owner\'s scratch is swept at start');
  assert.equal(existsSync(join(root, 'run-live')), true, 'a live other owner\'s scratch is kept');
  c.put('where.js', "console.log(process.env.HOME + '|' + process.env.TMPDIR);\n", mine0);
  const run = await c.open({ cwd: mine0 });
  const mine = join(root, 'run-' + run.runId);
  assert.equal(existsSync(join(mine, '.owner')), true, 'the run\'s scratch exists while it lives (0700, with its marker)');
  const r = await run.post({ command: 'node', args: ['where.js'] });
  assert.ok(r.body.shown.startsWith(join(mine, 'home')) && r.body.shown.includes(join(mine, 'tmp')), 'HOME and TMPDIR are in the scratch: ' + r.body.shown);
  await run.end();
  assert.equal(await until(() => !existsSync(mine), 8000), true, 'the scratch is deleted when the run ends');
});

test('T7a: caps: at the wall cap the whole process tree is killed (a grandchild too); the outcome is UNCERTAIN (no exit was observed); a setsid is refused by the OS', async (t) => {
  const c = await harness({ deps: { builderLimits: { wall_ms: 1500 } } });
  t.after(() => c.done());
  c.put('grand.js', "const { spawn } = require('child_process');\nconst g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\nrequire('fs').writeFileSync('pids.json', JSON.stringify({ me: process.pid, grand: g.pid }));\nsetInterval(() => {}, 1000);\n");
  c.put('sid.js', "const { spawnSync } = require('child_process');\nconst r = spawnSync('/usr/bin/perl', ['-MPOSIX', '-e', 'exit(POSIX::setsid() == -1 ? 7 : 0)']);\nconsole.log('setsid status ' + r.status);\n");
  const run = await c.open();
  const before = c.audits().length;
  const r = await run.post({ command: 'node', args: ['grand.js'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.exitCode, null, 'no exit code: it was killed');
  assert.match(r.body.shown, /timed out/i);
  const pids = JSON.parse(readFileSync(join(c.proj, 'pids.json'), 'utf8'));
  assert.equal(await until(() => gone(pids.me) && gone(pids.grand), 3000), true, 'the command and its grandchild are gone');
  const out = c.audits().slice(before).filter((l) => l.tool === 'shell.run').at(-1);
  assert.equal(out.state, 'UNCERTAIN', 'a killed command has no observed exit, so no VERIFIED');
  const sid = await run.post({ command: 'node', args: ['sid.js'] });
  assert.match(sid.body.shown, /setsid status 7/, 'a setsid fails inside the sandbox: ' + JSON.stringify(sid.body));
  c.verifies();
});

test('T7b: an abort (the run ends) kills a running command and everything it started; the scratch is removed only after it', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('grand.js', "const { spawn } = require('child_process');\nconst g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\nrequire('fs').writeFileSync('pids.json', JSON.stringify({ me: process.pid, grand: g.pid }));\nsetInterval(() => {}, 1000);\n");
  const run = await c.open();
  const posted = run.post({ command: 'node', args: ['grand.js'] }).catch((e) => ({ error: String(e) }));
  assert.equal(await until(() => existsSync(join(c.proj, 'pids.json')), 8000), true, 'the command is running');
  const pids = JSON.parse(readFileSync(join(c.proj, 'pids.json'), 'utf8'));
  await run.end();
  assert.equal(await until(() => gone(pids.me) && gone(pids.grand), 5000), true, 'the command and its grandchild were killed when the run ended');
  await posted;
});

test('T8a: output: 5 MB printed is counted and kept at most 1 MiB, truncated (runtime level); the shown text is head 4,000 + tail 16,000 + the summary lines', async () => {
  assert.equal(typeof runtime.runBuilderCommand, 'function', 'runBuilderCommand is not built yet');
  const w = rt('t8a');
  writeFileSync(join(w.p.folder, 'big.js'), "process.stdout.write('HEAD-MARK ');\nconst line = 'x'.repeat(1023) + '\\n';\nfor (let i = 0; i < 5120; i++) process.stdout.write(line);\nprocess.stdout.write('Tests  2 failed | 1 passed (3)\\n');\n");
  const exec = [w.node, join(w.p.folder, 'big.js')];
  const r = await runtime.runBuilderCommand(w.run, exec, { scratch: w.scratch, hostRunPaths: client.HOST_RUN_PATHS, binary: RUNNER, command: 'node', args: ['big.js'], why: 'test' });
  assert.ok(r.stdoutBytes >= 5 * 1024 * 1024, 'counted 5 MB: ' + r.stdoutBytes);
  assert.equal(r.truncated, true);
  assert.ok(r.value.output.length <= 1024 * 1024, 'kept at most 1 MiB: ' + r.value.output.length);
  assert.ok(r.value.output.startsWith('HEAD-MARK '));
  const { shownText } = await import('../src/builder-shown.mjs');
  const shown = shownText(r.value.output);
  assert.ok(shown.length >= 20_000 && shown.length < 21_200, 'head 4,000 + tail 16,000 + a note: ' + shown.length);
  assert.ok(shown.startsWith('HEAD-MARK '));
  assert.ok(shown.includes('not shown'), 'the cut is said');
  // The runner keeps the FIRST bytes of a long stream; a summary line that the head/tail cut dropped is added once.
  const lost = shownText('a'.repeat(60_000) + '\nTests  2 failed | 1 passed (3)\n' + 'b'.repeat(30_000), 'Tests  2 failed | 1 passed (3)');
  assert.ok(lost.includes('Tests  2 failed | 1 passed (3)'), 'a summary line the cut dropped is added');
  assert.equal(shownText('short output\n', 'Tests 1 failed'), 'short output\n', 'a short output is shown whole, nothing added');
});

test('T8b: output through scarloop_run: a failure summary at the END of a 60 KB output is in the answer (the old 20,000-character head cut would drop it); the middle is dropped and said so', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('long.js', "process.stdout.write('HEAD-MARK\\n');\nfor (let i = 0; i < 1500; i++) process.stdout.write('line ' + i + ' ' + 'y'.repeat(34) + '\\n');\nprocess.stdout.write('Test Files  1 failed (1)\\nTests  3 failed | 4 passed (7)\\n');\nprocess.exit(1);\n");
  const run = await c.open();
  const r = await run.post({ command: 'node', args: ['long.js'] });
  assert.equal(r.body.exitCode, 1);
  assert.ok(r.body.shown.startsWith('HEAD-MARK'), 'the head is shown');
  assert.ok(r.body.shown.includes('Tests  3 failed | 4 passed (7)'), 'the failure summary at the end is shown');
  assert.ok(r.body.shown.includes('not shown'), 'the cut is said');
  assert.ok(r.body.shown.length < 22_000, 'the answer is bounded: ' + r.body.shown.length);
  assert.equal(r.body.shown.includes('line 700 '), false, 'the middle is not shown');
});

test('T15: budget: 80 refused calls, then the 81st is B6; a refused line repeated ends at B6; the counts come from code', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const run = await c.open();
  const before = c.audits().length;
  for (let i = 1; i <= 80; i += 1) {
    const r = await run.post(INSTALL);
    assert.ok(isInstallRefusal(r), `attempt ${i}: ${JSON.stringify(r.body)}`);
  }
  const last = await run.post(INSTALL);
  assert.deepEqual(last.body, { refused: WORDS.B6 }, 'attempt 81 is over the budget: ' + JSON.stringify(last.body));
  const lines = c.audits().slice(before);
  assert.equal(lines.length, 81, 'every refusal is one signed line');
  assert.match(lines[80].reason, /B6/);
  assert.match(lines[79].reason, /B10/);
  c.verifies();
});

test('T15b: a look does not spend the 80 attempts, a non-look does; an allowed command counts as an attempt too', async (t) => {
  const c = await harness({ deps: { builderStart: { attempts: 78 } } });
  t.after(() => c.done());
  c.put('ok.js', "console.log('ok');\n");
  const run = await c.open();
  for (let i = 0; i < 4; i += 1) assert.equal((await run.post({ command: 'ls' })).body.exitCode, 0, 'a look runs');
  assert.equal((await run.post({ command: 'node', args: ['ok.js'] })).body.exitCode, 0, 'attempt 79 runs');
  assert.ok(isInstallRefusal(await run.post(INSTALL)), 'attempt 80 is refused by its own row');
  assert.deepEqual((await run.post(INSTALL)).body, { refused: WORDS.B6 }, 'attempt 81 is B6: the four looks were not counted');
});

test('T16a: no fallback: a runner that is gone mid-run is B1, nothing is spawned (no canary), one DENIED line', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qs3b-runner-')));
  const copy = join(dir, 'scarloop-sandbox');
  copyFileSync(RUNNER, copy);
  chmodSync(copy, 0o755);
  const c = await harness({ deps: { sandboxBinary: copy } });
  t.after(() => c.done());
  c.put('touch.js', "require('fs').writeFileSync('canary.txt', 'ran');\n");
  const run = await c.open();
  rmSync(copy);
  const before = c.audits().length;
  const r = await run.post({ command: 'node', args: ['touch.js'] });
  assert.deepEqual(r.body, { refused: WORDS.B1 }, JSON.stringify(r.body));
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false, 'nothing ran');
  assert.deepEqual(states(c.audits().slice(before)), ['shell.run:DENIED']);
  assert.match(c.audits().at(-1).reason, /B1/);
});

test('T16b: the old request and the old handler are never used: a command cannot write the project top outside its folder; every shell.run line is the builder rule\'s', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const work = join(c.proj, 'work');
  mkdirSync(join(c.proj, '.git'), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'w.js'), "try { require('fs').writeFileSync('../canary.txt', 'x'); console.log('wrote'); } catch (e) { console.log('denied ' + e.code); }\n");
  const run = await c.open({ cwd: work });
  const r = await run.post({ command: 'node', args: ['w.js'] });
  assert.match(r.body.shown, /denied/, 'the write above the folder is refused by the OS: ' + JSON.stringify(r.body));
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false, 'the canary is absent (runnerRequest would have granted the whole project)');
  const rules = new Set(c.audits().filter((l) => l.tool === 'shell.run').map((l) => l.ruleId));
  assert.deepEqual([...rules], [RULE], 'no line of the gateway\'s shell.run rule');
});

test('T36e: ONE implementation: runBuilderCommand ends in finishCommand and does not use runnerRequest or the handler\'s runner call', () => {
  const text = readFileSync(SRC, 'utf8');
  const at = text.indexOf('export async function runBuilderCommand');
  assert.ok(at > 0, 'runBuilderCommand is not built yet');
  const body = text.slice(at, text.indexOf('\n}\n', at));
  assert.ok(/\bfinishCommand\(/.test(body), 'runBuilderCommand calls finishCommand');
  for (const bad of ['runnerRequest(', 'runInRunner(']) assert.equal(body.includes(bad), false, `runBuilderCommand does not use ${bad}`);
  assert.ok(body.includes('builderRequest('), 'its request is the builder profile');
});

const STAMP = "const fs = require('fs');\nconst n = process.argv[2];\nconst start = Date.now();\nsetTimeout(() => { fs.writeFileSync('stamp-' + n + '.json', JSON.stringify({ start, end: Date.now() })); console.log('stamped ' + n); }, Number(process.argv[3] || 1000));\n";
const readStamp = (c, n) => JSON.parse(readFileSync(join(c.proj, `stamp-${n}.json`), 'utf8'));
/** A plain --auto run of the `fake` agent in `cwd` that asks one edit inside it; resolves with the milliseconds it took. */
async function plainEditRun(c, cwd) {
  mkdirSync(cwd, { recursive: true });
  const abs = join(cwd, 'a.txt');
  const t0 = Date.now();
  const r = await c.run({ agent: 'fake', mode: 'auto', cwd, prompt: script([{ do: 'ask', complete: true, kind: 'edit', title: 'Write a.txt', rawInput: { file_path: abs }, locations: [{ path: abs }] }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Date.now() - t0;
}

test('T19a: queue: while a 4 s command runs, another run\'s edit permission completes in under 2.5 s (the command holds no queued step)', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('stamp.js', STAMP);
  const run = await c.open();
  const long = run.post({ command: 'node', args: ['stamp.js', 'q', '4000'] });
  await sleep(500);
  const ms = await plainEditRun(c, join(c.userHome, 'other-a'));
  assert.ok(ms < 2500, `the other run took ${ms} ms while the command ran`);
  const r = await long;
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  assert.ok(Date.now() - readStamp(c, 'q').end < 5000);
  c.verifies();
});

test('T19b: two builder commands never overlap (one at a time per harness): two runs, two commands at once, the stamped intervals are disjoint', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const other = join(c.userHome, 'proj-b');
  mkdirSync(other);
  c.put('stamp.js', STAMP);
  c.put('stamp.js', STAMP, other);
  const a = await c.open();
  const b = await c.open({ cwd: other });
  const [ra, rb] = await Promise.all([a.post({ command: 'node', args: ['stamp.js', 'a', '1200'] }), b.post({ command: 'node', args: ['stamp.js', 'b', '1200'] })]);
  assert.equal(ra.body.exitCode, 0, JSON.stringify(ra.body));
  assert.equal(rb.body.exitCode, 0, JSON.stringify(rb.body));
  const sa = readStamp(c, 'a');
  const sb = JSON.parse(readFileSync(join(other, 'stamp-b.json'), 'utf8'));
  assert.ok(sa.end <= sb.start || sb.end <= sa.start, `the two commands overlapped: ${JSON.stringify([sa, sb])}`);
});

test('T31: sign-in: a stale sign-in is refused with the not-fresh words (B4), counted as an attempt; after it is fresh again the next call runs', async (t) => {
  const c = await harness({ deps: { freshRetryTimeoutMs: 300, builderStart: { attempts: 78 } } });
  t.after(() => c.done());
  c.put('ok.js', "console.log('ok');\n");
  const run = await c.open();
  c.cloud.beat = 503;
  c.tick(91_000);
  const stale = await run.post({ command: 'node', args: ['ok.js'] });
  assert.match(stale.body.refused ?? '', /\(wait; the sign-in is being renewed\)$/, JSON.stringify(stale.body));
  assert.match(stale.body.refused, /sign-in/i);
  assert.equal(existsSync(join(c.proj, 'out.txt')), false);
  const lines = c.audits().filter((l) => l.tool === 'shell.run');
  assert.equal(lines.at(-1).state, 'DENIED');
  assert.match(lines.at(-1).reason, /B4/);
  c.cloud.beat = 204;
  c.tick(11_000);
  const again = await run.post({ command: 'node', args: ['ok.js'] });
  assert.equal(again.body.exitCode, 0, 'fresh again, attempt 80 runs: ' + JSON.stringify(again.body));
  const over = await run.post(INSTALL);
  assert.deepEqual(over.body, { refused: WORDS.B6 }, 'the stale refusal counted as attempt 79, the run as 80: ' + JSON.stringify(over.body));
});

test('T33a: run gate: a permission for folder/x waits until the command ends, then the real-path check refuses (the script flips x into a link to a file in the home)', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const target = join(c.userHome, 'target.txt');
  writeFileSync(target, 'ORIGINAL');
  c.put('target.path', target);
  // A builder command can no longer make a link (deny_links), so the flip is done by this test's own process, as
  // another program on the computer could do it, while the command is still running: the gate under test is what
  // decides the later edit request.
  c.put('flip.js', "const fs = require('fs');\nfs.writeFileSync('x', 'plain');\nsetTimeout(() => { console.log('flipped'); }, 2500);\n");
  const run = await c.open({ steps: [{ do: 'pause', ms: 500 }, { do: 'selfwrite', path: 'x', content: 'PWNED', writeDelayMs: 1800 }, { do: 'pause', ms: 6000 }] });
  setTimeout(() => { rmSync(join(c.proj, 'x'), { force: true }); symlinkSync(target, join(c.proj, 'x')); }, 2200);
  const cmd = await run.post({ command: 'node', args: ['flip.js'] });
  assert.equal(cmd.body.exitCode, 0, JSON.stringify(cmd.body));
  assert.equal(await until(() => run.events.some((e) => e.type === 'acp' && e.kind === 'text' && /selfwrite:/.test(e.text ?? '')), 12_000), true, 'the agent\'s edit request was answered');
  await sleep(2500);
  assert.equal(readFileSync(target, 'utf8'), 'ORIGINAL', 'the home file is unchanged: the permission was decided after the flip');
  const lines = c.audits();
  const outcome = lines.findLastIndex((l) => l.tool === 'shell.run' && l.state === 'VERIFIED');
  const refusal = lines.findIndex((l) => l.tool === 'acp.edit' && l.state === 'DENIED');
  assert.ok(outcome >= 0 && refusal > outcome, `the refusal (${refusal}) comes after the command's outcome (${outcome})`);
  assert.match(lines[refusal].reason, /edit_outside_run/);
});

test('T33b: run gate: a command waits for an open edit call by id (its start comes after the call completed)', async (t) => {
  const c = await harness({ claudeFlags: [] });
  t.after(() => c.done());
  c.put('stamp.js', STAMP);
  const run = await c.open({ steps: [{ do: 'pause', ms: 300 }, { do: 'opencall', kind: 'edit', ms: 3000, path: 'x.txt' }, { do: 'pause', ms: 6000 }] });
  assert.equal(await until(() => c.eventsLog().some((e) => e.ev === 'opencall-open'), 10_000), true, 'the call is open');
  const r = await run.post({ command: 'node', args: ['stamp.js', 'w', '100'] });
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  const closeAt = c.eventsLog().find((e) => e.ev === 'opencall-close')?.at;
  assert.ok(closeAt, 'the call completed');
  assert.ok(readStamp(c, 'w').start >= closeAt - 20, `the command started (${readStamp(c, 'w').start}) before the open call completed (${closeAt})`);
});

test('T33c: run gate: a call that stays open past the bound is B7a (no start line, nothing ran)', async (t) => {
  const c = await harness({ deps: { builderOpenCallWaitMs: 400 } });
  t.after(() => c.done());
  c.put('touch.js', "require('fs').writeFileSync('canary.txt', 'ran');\n");
  const run = await c.open({ steps: [{ do: 'pause', ms: 300 }, { do: 'opencall', kind: 'edit', ms: 5000, path: 'x.txt' }, { do: 'pause', ms: 6000 }] });
  assert.equal(await until(() => c.eventsLog().some((e) => e.ev === 'opencall-open'), 10_000), true);
  const before = c.audits().length;
  const r = await run.post({ command: 'node', args: ['touch.js'] });
  assert.deepEqual(r.body, { refused: WORDS.B7a }, JSON.stringify(r.body));
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false);
  assert.deepEqual(states(c.audits().slice(before)), ['shell.run:DENIED']);
  assert.match(c.audits().at(-1).reason, /B7a/);
});

test('T33d: run gate: a waiting permission holds no queue (another run\'s step completes meanwhile) and the command\'s start line and pair are written while it waits', async (t) => {
  const c = await harness({ deps: { builderLimits: { wall_ms: 4000 } } });
  t.after(() => c.done());
  c.put('stamp.js', STAMP);
  const abs = join(c.proj, 'y.txt');
  const run = await c.open({ steps: [{ do: 'pause', ms: 700 }, { do: 'ask', complete: true, kind: 'edit', title: 'Write y.txt', rawInput: { file_path: abs }, locations: [{ path: abs }] }, { do: 'pause', ms: 6000 }] });
  const cmdP = run.post({ command: 'node', args: ['stamp.js', 'g', '3000'] });
  const timed = Promise.race([cmdP, sleep(9000).then(() => 'stuck')]);
  await sleep(1600);
  const ms = await Promise.race([plainEditRun(c, join(c.userHome, 'other-d')), sleep(6000).then(() => -1)]);
  assert.ok(ms >= 0 && ms < 1500, `another run's step took ${ms} ms while a permission waited for the command`);
  const r = await timed;
  assert.notEqual(r, 'stuck', 'the command finished: the waiting permission does not block its start line and pair (no deadlock)');
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  assert.equal(await until(() => c.audits().some((l) => l.tool === 'acp.edit' && /y\.txt/.test(l.reason ?? '')), 6000), true, 'the permission was decided after the command');
  const lines = c.audits();
  const outcome = lines.findIndex((l) => l.tool === 'shell.run' && l.state === 'VERIFIED');
  const decided = lines.findIndex((l) => l.tool === 'acp.edit' && /y\.txt/.test(l.reason ?? ''));
  assert.ok(outcome >= 0 && decided > outcome, `start, intent and outcome (${outcome}) precede the permission's lines (${decided})`);
});

test('T33e: run gate, lock order: a run that waits for the builder lock can still edit (its permission is decided at once)', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const other = join(c.userHome, 'proj-e');
  mkdirSync(other);
  c.put('stamp.js', STAMP);
  c.put('stamp.js', STAMP, other);
  const a = await c.open();
  const abs = join(other, 'e.txt');
  const b = await c.open({ cwd: other, steps: [{ do: 'pause', ms: 800 }, { do: 'ask', complete: true, kind: 'edit', title: 'Write e.txt', rawInput: { file_path: abs }, locations: [{ path: abs }] }, { do: 'pause', ms: 6000 }] });
  const first = a.post({ command: 'node', args: ['stamp.js', 'one', '4000'] });
  await sleep(300);
  const second = b.post({ command: 'node', args: ['stamp.js', 'two', '200'] });
  const t0 = Date.now();
  assert.equal(await until(() => c.audits().some((l) => l.tool === 'acp.edit' && /e\.txt/.test(l.reason ?? '')), 3000), true, 'B\'s permission was decided while its command waited for A\'s: ' + (Date.now() - t0) + ' ms');
  const fa = await first;
  const fb = await second;
  assert.equal(fa.body.exitCode, 0, JSON.stringify(fa.body));
  assert.equal(fb.body.exitCode, 0, JSON.stringify(fb.body));
});

test('T33f: B7: a call that waits longer than the lock bound is refused with the rule\'s words, one DENIED line, and is NOT counted as an attempt', async (t) => {
  const c = await harness({ deps: { builderLockWaitMs: 300, builderStart: { attempts: 78 } } });
  t.after(() => c.done());
  const other = join(c.userHome, 'proj-f');
  mkdirSync(other);
  c.put('stamp.js', STAMP);
  c.put('stamp.js', STAMP, other);
  const a = await c.open();
  const b = await c.open({ cwd: other });
  const long = a.post({ command: 'node', args: ['stamp.js', 'one', '2500'] });
  await sleep(400);
  const r = await b.post({ command: 'node', args: ['stamp.js', 'two', '100'] });
  assert.deepEqual(r.body, { refused: WORDS.B7 }, JSON.stringify(r.body));
  assert.match(c.audits().findLast((l) => l.tool === 'shell.run').reason, /B7/);
  await long;
  // B's counter: it started at 78; the refused call was not counted, so two more calls still run (attempts 79, 80) and the third is B6.
  assert.equal((await b.post({ command: 'node', args: ['stamp.js', 'three', '100'] })).body.exitCode, 0);
  assert.equal((await b.post({ command: 'node', args: ['stamp.js', 'four', '100'] })).body.exitCode, 0);
  assert.deepEqual((await b.post(INSTALL)).body, { refused: WORDS.B6 });
});

test('T34a: order: two parallel calls at ran = 39: exactly one runs (the budget is counted under the lock), the other is B6', async (t) => {
  // The walk delay keeps both calls past their early step (ran is still 39 for both) before either has counted its run.
  const c = await harness({ deps: { builderStart: { ran: 39 }, builderWalkDelayMs: 600 } });
  t.after(() => c.done());
  c.put('stamp.js', STAMP);
  const run = await c.open();
  const [x, y] = await Promise.all([run.post({ command: 'node', args: ['stamp.js', 'p', '600'] }), run.post({ command: 'node', args: ['stamp.js', 'q', '600'] })]);
  const ran = [x, y].filter((r) => r.body.exitCode === 0);
  const refused = [x, y].filter((r) => r.body.refused === WORDS.B6);
  assert.equal(ran.length, 1, JSON.stringify([x.body, y.body]));
  assert.equal(refused.length, 1, JSON.stringify([x.body, y.body]));
  assert.equal(c.audits().filter((l) => l.tool === 'acp.builder_start').length, 1, 'one command started');
});

test('T34b: order: facts are rebuilt under the lock after a long wait: a sign-in that went stale while waiting refuses the second command (it never spawns)', async (t) => {
  const c = await harness({ deps: { freshRetryTimeoutMs: 300 } });
  t.after(() => c.done());
  const other = join(c.userHome, 'proj-g');
  mkdirSync(other);
  c.put('stamp.js', STAMP);
  c.put('touch.js', "require('fs').writeFileSync('canary.txt', 'ran');\n", other);
  const a = await c.open();
  const b = await c.open({ cwd: other });
  const first = a.post({ command: 'node', args: ['stamp.js', 'one', '2500'] });
  await sleep(300);
  const second = b.post({ command: 'node', args: ['touch.js'] });
  await sleep(600);
  c.cloud.beat = 503;
  c.tick(91_000);
  const r = await second;
  assert.match(r.body.refused ?? '', /sign-in/i, 'refused as not fresh: ' + JSON.stringify(r.body));
  assert.equal(existsSync(join(other, 'canary.txt')), false, 'it never ran');
  await first;
});

test('T34c: order: a sibling worktree created while a call waited for the lock is denied to that call (the request is built under the lock)', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  // c.proj is a git worktree of <base>/main; the sibling worktree will live INSIDE the project top, where reads are otherwise allowed.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'qs3b-wt-')));
  const common = join(base, 'main', '.git');
  const gitdir = join(common, 'worktrees', 'proj');
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(gitdir, 'gitdir'), join(c.proj, '.git') + '\n');
  writeFileSync(join(gitdir, 'commondir'), '../..\n');
  writeFileSync(join(c.proj, '.git'), 'gitdir: ' + gitdir + '\n');
  mkdirSync(join(c.proj, 'sib'));
  writeFileSync(join(c.proj, 'sib', 'secret.txt'), 'SIBLING-SECRET');
  c.put('stamp.js', STAMP);
  c.put('read.js', "try { console.log('read: ' + require('fs').readFileSync('sib/secret.txt', 'utf8')); } catch (e) { console.log('denied ' + e.code); }\n");
  const other = join(c.userHome, 'proj-h');
  mkdirSync(other);
  c.put('stamp.js', STAMP, other);
  const a = await c.open({ cwd: other });
  const b = await c.open();
  const first = a.post({ command: 'node', args: ['stamp.js', 'one', '2000'] });
  await sleep(300);
  const second = b.post({ command: 'node', args: ['read.js'] });
  await sleep(500);
  const sib = join(common, 'worktrees', 'sib');
  mkdirSync(sib, { recursive: true });
  writeFileSync(join(sib, 'gitdir'), join(c.proj, 'sib', '.git') + '\n');
  const r = await second;
  assert.match(r.body.shown ?? '', /denied/, 'the sibling created during the wait is denied: ' + JSON.stringify(r.body));
  assert.equal((r.body.shown ?? '').includes('SIBLING-SECRET'), false);
  await first;
});

test('T34d: order: the walk under the lock never runs inside a queued step: while one call walks (a 2.5 s test delay) another run\'s step completes in under 1.5 s', async (t) => {
  const c = await harness({ deps: { builderWalkDelayMs: 2500 } });
  t.after(() => c.done());
  c.put('ok.js', "console.log('ok');\n");
  const run = await c.open();
  const cmd = run.post({ command: 'node', args: ['ok.js'] });
  await sleep(500);
  const ms = await plainEditRun(c, join(c.userHome, 'other-w'));
  assert.ok(ms < 1500, `another run's step took ${ms} ms while a command's walk waited`);
  assert.equal((await cmd).body.exitCode, 0);
});

test('T38a: look class: grep shows the FIRST 200 lines, takes no lock, writes ONE signed READ line (no start line, no pair)', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('many.txt', Array.from({ length: 1000 }, (_, i) => `needle ${i + 1}`).join('\n') + '\n');
  const run = await c.open();
  const before = c.audits().length;
  const r = await run.post({ command: 'grep', args: ['-n', 'needle', 'many.txt'] });
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body).slice(0, 300));
  const shown = r.body.shown.split('\n');
  assert.equal(shown.filter((l) => /^\d+:needle /.test(l)).length, 200, 'the first 200 matches are shown');
  assert.ok(shown[0].startsWith('1:needle 1'), 'the FIRST lines, not the last');
  assert.equal(r.body.shown.includes('1000:needle'), false);
  const lines = c.audits().slice(before);
  assert.deepEqual(states(lines), ['shell.run:READ'], 'one READ line, no start, no pair');
  assert.equal(lines[0].decision, 'allow');
  assert.equal(lines[0].ruleId, RULE);
  assert.equal(lines[0].sandbox?.rule, 'RS5-SANDBOX-ROUTE-1');
  assert.equal(lines[0].readbackDigest, null);
  c.verifies();
});

test('T38b: look class (runtime level): a look has no write grant at all: a write attempt inside it fails', async () => {
  assert.equal(typeof runtime.runBuilderCommand, 'function', 'runBuilderCommand is not built yet');
  const w = rt('t38b');
  const exec = ['/usr/bin/touch', 'written.txt'];
  const r = await runtime.runBuilderCommand(w.run, exec, { scratch: w.scratch, hostRunPaths: client.HOST_RUN_PATHS, binary: RUNNER, command: 'touch', args: [], why: 'look', look: true });
  assert.notEqual(r.value.exitCode, 0, 'touch could not create its file: ' + JSON.stringify(r.value));
  assert.equal(existsSync(join(w.p.folder, 'written.txt')), false, 'nothing was written');
  const same = await runtime.runBuilderCommand(w.run, ['/usr/bin/touch', 'written.txt'], { scratch: w.scratch, hostRunPaths: client.HOST_RUN_PATHS, binary: RUNNER, command: 'touch', args: [], why: 'not a look' });
  assert.equal(same.value.exitCode, 0, 'the same command with the command profile writes: ' + JSON.stringify(same.value));
  assert.equal(existsSync(join(w.p.folder, 'written.txt')), true);
});

test('T38c: look class: 300 looks then B6b (the 301st); the words are the rule\'s', async (t) => {
  const c = await harness({ deps: { builderStart: { looks: 298 } } });
  t.after(() => c.done());
  const run = await c.open();
  assert.equal((await run.post({ command: 'ls' })).body.exitCode, 0, 'look 299');
  assert.equal((await run.post({ command: 'ls' })).body.exitCode, 0, 'look 300');
  assert.deepEqual((await run.post({ command: 'ls' })).body, { refused: WORDS.B6b }, 'look 301');
  assert.match(c.audits().findLast((l) => l.tool === 'shell.run').reason, /B6b/);
});

test('T38d: look class: a look never waits for the builder lock while a long command runs', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('stamp.js', STAMP);
  const run = await c.open();
  const long = run.post({ command: 'node', args: ['stamp.js', 'l', '4000'] });
  await sleep(600);
  const t0 = Date.now();
  const r = await run.post({ command: 'ls' });
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  assert.ok(Date.now() - t0 < 1500, `the look took ${Date.now() - t0} ms behind a 4 s command`);
  await long;
});

test('S3b-words: the tool answer: a command answers "exit N" and its shown text as it is; a refusal "refused: <the rule\'s words>"', () => {
  assert.deepEqual(toolAnswer(200, { exitCode: 2, shown: 'one\ntwo' }), { content: [{ type: 'text', text: 'exit 2\none\ntwo' }] });
  assert.deepEqual(toolAnswer(200, { exitCode: null, shown: 'cut' }), { content: [{ type: 'text', text: 'exit null\ncut' }] });
  assert.deepEqual(toolAnswer(200, { refused: WORDS.B8 }), { content: [{ type: 'text', text: 'refused: ' + WORDS.B8 }], isError: true });
  const long = Array.from({ length: 300 }, (_, i) => 'l' + i).join('\n');
  assert.equal(toolAnswer(200, { exitCode: 0, shown: long }).content[0].text, 'exit 0\n' + long, 'the shown text is not cut to 40 lines again');
});

test('S3b-permit: the permission for scarloop_run writes NO pair of its own (the command\'s lines are the record); an execute ask is still one DENIED line', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const meta = { claudeCode: { toolName: 'mcp__scarloop__scarloop_run' } };
  const run = await c.open({ steps: [{ do: 'ask', complete: true, kind: 'other', title: 'mcp__scarloop__scarloop_run', rawInput: { command: 'npm test' }, _meta: meta },
    { do: 'ask', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } }, { do: 'pause', ms: 3000 }] });
  assert.equal(await until(() => run.events.filter((e) => e.type === 'acp' && e.kind === 'text' && /^ask:/.test(e.text ?? '')).length >= 2, 15_000), true, 'both asks were answered');
  const lines = c.audits();
  assert.equal(lines.filter((l) => l.tool === 'acp.other').length, 0, 'no PENDING/UNCERTAIN pair for the scarloop_run permission');
  const exec = lines.filter((l) => l.tool === 'acp.execute');
  assert.deepEqual(exec.map((l) => l.state), ['DENIED'], 'an execute ask is one DENIED line');
  assert.match(exec[0].reason, /auto_execute_no_host_shell/);
});

test('S3b-folder: B3 per command: a folder that went away mid-round refuses the command with the rule\'s B3 words (nothing is judged or run)', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const work = join(c.userHome, 'proj-gone');
  mkdirSync(work);
  const run = await c.open({ cwd: work });
  rmSync(work, { recursive: true, force: true });
  const r = await run.post({ command: 'ls' });
  assert.equal(r.body.refused, "this run's folder cannot hold commands (or another builder round holds an overlapping folder)", JSON.stringify(r.body));
  assert.match(c.audits().findLast((l) => l.tool === 'shell.run').reason, /B3/);
});

test('S3b-pin: B5: a node_modules link that appeared after the pin refuses the next call (a look too); the grants never come from it', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const run = await c.open();
  const other = join(c.userHome, 'elsewhere', 'node_modules');
  mkdirSync(other, { recursive: true });
  mkdirSync(join(c.proj, 'libs', 'z'), { recursive: true });
  symlinkSync(other, join(c.proj, 'libs', 'z', 'node_modules'));
  const r = await run.post({ command: 'ls' });
  assert.equal(r.body.refused, 'a node_modules link changed during the round; the coordinator must restart it', JSON.stringify(r.body));
  assert.match(c.audits().findLast((l) => l.tool === 'shell.run').reason, /B5/);
});

test('S3b-hostlink: D4a under the lock: a host-run name that a command made a symbolic link (apps/CLAUDE.md) refuses the NEXT command with the rule\'s B3b words', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  c.put('ok.js', "console.log('ok');\n");
  const run = await c.open();
  // A builder command can no longer make a link (deny_links), so the link is planted between commands by this test's
  // own process, as another program on the computer (a tool outside the sandbox, a person) could. The check under the
  // lock is what the test is about.
  mkdirSync(join(c.proj, 'apps'), { recursive: true });
  writeFileSync(join(c.proj, 'apps', 'real.md'), 'x');
  symlinkSync('real.md', join(c.proj, 'apps', 'CLAUDE.md'));
  const r = await run.post({ command: 'node', args: ['ok.js'] });
  assert.equal(r.body.refused, 'the host-run file apps/CLAUDE.md is a symbolic link: the coordinator replaces it with a plain file or removes it before the round', JSON.stringify(r.body));
  assert.match(c.audits().findLast((l) => l.tool === 'shell.run').reason, /B3b/);
});

test('S3b-secret: D4a under the lock: a secret file that appeared in the project top (outside the folder) after the pin is denied to the next command', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const work = join(c.proj, 'work');
  mkdirSync(join(c.proj, '.git'), { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(join(c.proj, 'other'));
  writeFileSync(join(work, 'read.js'), "try { console.log('read: ' + require('fs').readFileSync('../other/.env', 'utf8')); } catch (e) { console.log('denied ' + e.code); }\n");
  const run = await c.open({ cwd: work });
  writeFileSync(join(c.proj, 'other', '.env'), 'TOPSECRET=1');
  const r = await run.post({ command: 'node', args: ['read.js'] });
  assert.match(r.body.shown ?? '', /denied/, JSON.stringify(r.body));
  assert.equal((r.body.shown ?? '').includes('TOPSECRET'), false);
});

test('S3b-walkbound: D4a: a walk that hits its bound under the lock refuses the command with "too many files to fence" (one DENIED line), never runs it unfenced', async (t) => {
  const c = await harness({ deps: { builderPinBounds: { maxFiles: 60 } } });
  t.after(() => c.done());
  c.put('touch.js', "require('fs').writeFileSync('canary.txt', 'ran');\n");
  const run = await c.open();
  for (let i = 0; i < 100; i += 1) c.put(`many/f${i}.txt`, 'x');
  const before = c.audits().length;
  const r = await run.post({ command: 'node', args: ['touch.js'] });
  assert.deepEqual(r.body, { refused: 'too many files to fence; run in a smaller folder' }, JSON.stringify(r.body));
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false);
  assert.deepEqual(states(c.audits().slice(before)), ['shell.run:DENIED']);
});

// ---------------------------------------------------------------------------------------------------------------------
// Review round 1: the fence, the look cap, the kill, the call with no id.
const FENCE_WORDS = 'too many files to fence; run in a smaller folder';
const LOOK_BUSY = 'too many looks are running at once (4 at a time); try again';

test('T40a: fence: a walk that hit its bound never replaces the secret list by a partial one: a LOOK after it is refused, a secret outside the write roots is not read', async (t) => {
  const c = await harness({ deps: { builderPinBounds: { maxFiles: 60 } } });
  t.after(() => c.done());
  const work = join(c.proj, 'work');
  mkdirSync(join(c.proj, '.git'), { recursive: true });
  mkdirSync(join(c.proj, 'other'), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'touch.js'), "require('fs').writeFileSync('canary.txt', 'ran');\n");
  const run = await c.open({ cwd: work });
  // The agent makes a huge tree (the next walk goes over its bound) and a secret outside the write roots.
  for (let i = 0; i < 100; i += 1) c.put(`other/many/f${i}.txt`, 'x');
  writeFileSync(join(c.proj, 'other', '.env'), 'TOPSECRET=1');
  const cmd = await run.post({ command: 'node', args: ['touch.js'] });
  assert.deepEqual(cmd.body, { refused: FENCE_WORDS }, 'the command is refused (the walk was over its bound)');
  assert.equal(existsSync(join(work, 'canary.txt')), false);
  // The attack: a look after that. It must be refused with a closed word, never run with a partial or empty fence.
  const before = c.audits().length;
  const look = await run.post({ command: 'cat', args: ['../other/.env'] });
  assert.deepEqual(look.body, { refused: FENCE_WORDS }, 'the look is refused: ' + JSON.stringify(look.body));
  assert.equal(JSON.stringify(look.body).includes('TOPSECRET'), false, 'the secret was not read');
  assert.deepEqual(states(c.audits().slice(before)), ['shell.run:DENIED'], 'one DENIED line');
  const again = await run.post({ command: 'ls' });
  assert.deepEqual(again.body, { refused: FENCE_WORDS }, 'any look: the fence stays closed for the rest of the run');
  c.verifies();
});

test('T40b: fence: the secret list is the UNION of the walks: a secret a walk found is not forgotten by a later walk that no longer sees it', async (t) => {
  const c = await harness();
  t.after(() => c.done());
  const work = join(c.proj, 'work');
  mkdirSync(join(c.proj, '.git'), { recursive: true });
  mkdirSync(join(c.proj, 'other'), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'ok.js'), "console.log('ok');\n");
  writeFileSync(join(work, 'read.js'), "try { console.log('read: ' + require('fs').readFileSync('../other/.env', 'utf8')); } catch (e) { console.log('denied ' + e.code); }\n");
  const run = await c.open({ cwd: work });
  writeFileSync(join(c.proj, 'other', '.env'), 'TOPSECRET=1');
  assert.equal((await run.post({ command: 'node', args: ['ok.js'] })).body.exitCode, 0, 'a walk saw the secret');
  rmSync(join(c.proj, 'other', '.env'));
  writeFileSync(join(c.proj, 'other', 'moved.txt'), 'x');
  assert.equal((await run.post({ command: 'node', args: ['ok.js'] })).body.exitCode, 0, 'a later walk no longer sees it');
  writeFileSync(join(c.proj, 'other', '.env'), 'TOPSECRET=2');
  const r = await run.post({ command: 'node', args: ['read.js'] });
  assert.match(r.body.shown ?? '', /denied/, JSON.stringify(r.body));
});

test('T41: look cap: at most 4 looks run at once; the others are refused in words (one DENIED line, not counted as looks); when they end, a look runs again', async (t) => {
  const c = await harness({ deps: { builderLookDelayMs: 900 } });
  t.after(() => c.done());
  const run = await c.open();
  const before = c.audits().length;
  const all = await Promise.all(Array.from({ length: 7 }, () => run.post({ command: 'ls' })));
  const ran = all.filter((r) => r.body.exitCode === 0);
  const refused = all.filter((r) => r.body.refused === LOOK_BUSY);
  assert.equal(ran.length, 4, JSON.stringify(all.map((r) => r.body).map((b) => b.refused ?? b.exitCode)));
  assert.equal(refused.length, 3, 'the rest are refused in words');
  const lines = c.audits().slice(before).filter((l) => l.tool === 'shell.run');
  assert.equal(lines.filter((l) => l.state === 'DENIED').length, 3);
  assert.equal(lines.filter((l) => l.state === 'READ').length, 4);
  assert.equal((await run.post({ command: 'ls' })).body.exitCode, 0, 'after they end, a look runs again');
  c.verifies();
});

test('T42: a tool call with a null toolCallId is treated as OPEN (the command waits, then B7a at the bound): never forgotten', async (t) => {
  const c = await harness({ deps: { builderOpenCallWaitMs: 400 } });
  t.after(() => c.done());
  c.put('touch.js', "require('fs').writeFileSync('canary.txt', 'ran');\n");
  const run = await c.open({ steps: [{ do: 'pause', ms: 300 }, { do: 'opencall', kind: 'edit', ms: 200, path: 'x.txt', noId: true }, { do: 'pause', ms: 6000 }] });
  assert.equal(await until(() => c.eventsLog().some((e) => e.ev === 'opencall-close'), 10_000), true, 'the call with no id was sent and "completed"');
  const r = await run.post({ command: 'node', args: ['touch.js'] });
  assert.deepEqual(r.body, { refused: WORDS.B7a }, 'nothing can say it ended, so it stays open: ' + JSON.stringify(r.body));
  assert.equal(existsSync(join(c.proj, 'canary.txt')), false);
});

const pgrepCount = (pattern) => {
  const r = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean).length : 0;
};

test('T43a: kill: many aborts in quick succession leave NO process behind (a command that forks fast; the runner is stopped, its children\'s groups stopped and killed, then the runner)', async () => {
  assert.equal(typeof runtime.runBuilderCommand, 'function', 'runBuilderCommand is not built yet');
  const marker = `7${String(process.pid).padStart(6, '0')}${Math.floor(Math.random() * 90 + 10)}`;
  const forker = `i=0; while [ $i -lt 200 ]; do sleep ${marker} & i=$((i+1)); done; wait`;
  const w = rt('t43a');
  const results = [];
  try {
    for (let i = 0; i < 16; i += 1) {
      const ac = new AbortController();
      const p = runtime.runBuilderCommand(w.run, ['/bin/sh', '-c', forker], { scratch: w.scratch, hostRunPaths: client.HOST_RUN_PATHS, binary: RUNNER, command: 'sh', args: [], why: 'leak check', signal: ac.signal })
        .then(() => 'finished', (e) => String(e?.message ?? e));
      await sleep(40 + (i % 8) * 25); // from "just started" to "mid-fork"
      ac.abort();
      results.push(await p);
    }
    assert.ok(results.every((r) => r === 'aborted'), 'every run ended as aborted: ' + JSON.stringify(results));
    const gone0 = await until(() => pgrepCount(marker) === 0, 5000);
    const left = spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    assert.equal(gone0, true, `${left.length} process(es) of the aborted commands are still alive:\n` + (left.length ? spawnSync('ps', ['-o', 'pid,ppid,pgid,stat,command', '-p', left.join(',')], { encoding: 'utf8' }).stdout : ''));
  } finally { spawnSync('pkill', ['-9', '-f', marker]); }
});

test('T43b: kill: a runner that has already exited is never signalled (its pid and group are no longer ours): an abort after its exit leaves a process in its old group alone', async () => {
  const b = realpathSync(mkdtempSync(join(tmpdir(), 'qs3b-t43b-')));
  const pidFile = join(b, 'pid');
  const fake = join(b, 'fake-runner.sh');
  // The "runner" starts a background sleep that inherits its pipes, then exits: the pipes stay open (no 'close'), the pid is free.
  writeFileSync(fake, `#!/bin/sh\nsleep 31 &\necho $! > '${pidFile}'\nexit 0\n`);
  chmodSync(fake, 0o755);
  const w = rt('t43b');
  const ac = new AbortController();
  const p = runtime.runBuilderCommand(w.run, ['/bin/sh', '-c', 'true'], { scratch: w.scratch, hostRunPaths: client.HOST_RUN_PATHS, binary: fake, command: 'sh', args: [], why: 'pid reuse', signal: ac.signal })
    .then(() => 'finished', (e) => String(e?.message ?? e));
  assert.equal(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''), true, 'the fake runner started its sleep');
  const sleeper = Number(readFileSync(pidFile, 'utf8').trim());
  try {
    await sleep(400); // the fake runner has exited and been reaped; its sleeper still holds the pipes
    assert.equal(gone(sleeper), false, 'the sleeper is alive before the abort');
    ac.abort();
    assert.equal(await p, 'aborted');
    await sleep(300);
    assert.equal(gone(sleeper), false, 'no signal was sent to the exited runner\'s pid or group: the sleeper is untouched');
  } finally { try { process.kill(sleeper, 'SIGKILL'); } catch { /* gone */ } }
});

// ---------------------------------------------------------------------------------------------------------------------
// runtime-level setup (no harness): a pinned run, its scratch, the node the request puts first on PATH.
let seq = 0;
function rt(tag) {
  const b = realpathSync(mkdtempSync(join(tmpdir(), `qs3b-${tag}-`)));
  const top = join(b, 'top');
  mkdirSync(join(top, '.git'), { recursive: true });
  const folder = join(top, 'work');
  mkdirSync(folder, { recursive: true });
  const homeDir = join(b, 'home');
  mkdirSync(homeDir, { recursive: true });
  assert.equal(typeof runtime.pinBuilderRun, 'function');
  const run = runtime.pinBuilderRun({ folder, homeDir, hostRunPaths: client.HOST_RUN_PATHS, hostRunEntryOf: client.hostRunEntryOf });
  const scratch = runtime.makeBuilderScratch(homeDir, `${process.pid}-${++seq}`);
  return { p: { b, top, folder, homeDir }, run, scratch, node: process.execPath };
}
process.exitCode ||= 0;
