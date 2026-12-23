// CLI tests for `scarloop procedure draft|confirm|list|remove|qwen` and `/procedure` in the REPL.
// Uses fake formalizer bundle and fake ports only (no real model, no spawn, no network).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../src/cli.mjs';
import { makeAttemptLedger } from '../src/procedure.mjs';
import { REPL_COMMANDS, menuCommands, startRepl } from '../src/repl.mjs';
import { replProcedure } from '../src/procedure.mjs';
import { styler } from '../src/ui.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { makeFakeAntigravityRunner, makeFakeBundle, makeFakePending, makeFakePorts } from './procedure-fakes.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('PROC-DRAFT-NO-TTY: draft without a terminal prints the screen and confirm command, writes pending only, and stops started Qwen in finally', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  let qwenStopped = 0;
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => bundle,
    formalizerPorts: async () => makeFakePorts({ startedQwen: true, onStopQwen: () => { qwenStopped += 1; } }),
  };

  const r = await main(['procedure', 'draft', 'when I ship a release: bump version, write notes'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /draft procedure: ship_release/);
  assert.match(r.stdout, /to keep it as a trial for you: scarloop procedure confirm ship_release [0-9a-f]{4}/);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'pending', 'ship_release.json')), true);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), false);
  assert.equal(qwenStopped, 1, 'started Qwen was stopped in finally');
});

test('PROC-UNTRUSTED-NOT-LOADED: an unconfirmed pending draft is never loaded into scarloop steps', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => bundle,
    formalizerPorts: async () => makeFakePorts(),
  };

  // Draft without confirming -> pending only
  const d = await main(['procedure', 'draft', 'when I ship a release: bump version, write notes'], deps);
  assert.equal(d.code, 0, d.stderr);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'pending', 'ship_release.json')), true);

  // scarloop steps --facts for ship_release MUST NOT see the unconfirmed pending draft
  const s = await main(['steps', '--facts', JSON.stringify({ v: 1, class: 'ship_release', has: [], lacks: [], wants: [] })], deps);
  assert.equal(s.code, 7, 'unknown class because unconfirmed pending draft is not loaded: ' + s.stdout);
  assert.match(s.stderr, /unknown class "ship_release"/);
});

test('PROC-CONFIRM-LIST-REMOVE: confirm with matching code keeps the trial, wrong code fails exit 7, list and remove work', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => bundle,
    formalizerPorts: async () => makeFakePorts(),
  };

  const emptyList = await main(['procedure', 'list'], deps);
  assert.equal(emptyList.code, 0);
  assert.match(emptyList.stdout, /no trial procedures yet/);

  const d = await main(['procedure', 'draft', 'when I ship a release: bump version, write notes'], deps);
  assert.equal(d.code, 0, d.stderr);
  const m = /scarloop procedure confirm ship_release ([0-9a-f]{4})/.exec(d.stdout);
  assert.ok(m, 'confirm command printed with 4-hex code: ' + d.stdout);
  const code = m[1];

  // Wrong code -> exit 7, nothing kept
  const wrong = await main(['procedure', 'confirm', 'ship_release', '0000'], deps);
  assert.equal(wrong.code, 7);
  assert.match(wrong.stderr, /did not match/);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), false);

  // Right code -> exit 0, file exists
  const ok = await main(['procedure', 'confirm', 'ship_release', code], deps);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /confirmed trial procedure ship_release/);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), true);

  // List shows it
  const listed = await main(['procedure', 'list'], deps);
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /ship_release\s+ship_release\s+v1\s+trial/);

  // Remove revokes it
  const rem = await main(['procedure', 'remove', 'ship_release'], deps);
  assert.equal(rem.code, 0, rem.stderr);
  assert.match(rem.stdout, /removed trial procedure ship_release/);

  const afterRem = await main(['procedure', 'list'], deps);
  assert.equal(afterRem.code, 0);
  assert.match(afterRem.stdout, /revoked/);
});

test('PROC-CODE-AFTER-CARD: with a terminal, the card and confirm screen are printed BEFORE asking for the code, then typing the code keeps the trial', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.on('data', (c) => { raw += c.toString('utf8'); });

  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    terminal: { input, output },
    loadSteps: async () => bundle,
    formalizerPorts: async () => makeFakePorts(),
  };

  const p = main(['procedure', 'draft', 'when I ship a release: bump version, write notes'], deps);
  try {
    await wait(80);
    // Before we type anything, the card AND the code prompt must both be visible, with the card BEFORE the prompt
    const cardAt = raw.indexOf('PLAN READY');
    const promptAt = raw.indexOf('confirm code');
    assert.ok(cardAt >= 0, 'the derived card appeared before asking for the code: ' + raw);
    assert.ok(promptAt > cardAt, 'the confirm code prompt comes AFTER the card');
    const m = /type code: ([0-9a-f]{4})/.exec(raw);
    assert.ok(m, 'screen printed the code');

    input.write(m[1] + '\n');
    const r = await p;
    assert.equal(r.code, 0, r.stderr);
    assert.match(raw, /kept as a trial procedure for you: ship_release/);
    assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), true);
  } finally {
    input.end();
    await p.catch(() => {});
  }
});

test('PROC-REFUSED-UNAVAILABLE: refused prints one plain line per reason then no procedure kept and saved-answers path; unavailable prints why then the same lines', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const exchangesFile = join(home, 'data', 'procedures', 'exchanges.jsonl');

  const refBundle = await makeFakeBundle({
    mode: 'refused',
    refuseReasons: [
      { rule: 'bt.dep_missing', stage: 'S8', text: 'tag step is missing a dependency on tests' },
      { rule: 'copy.shingle', stage: 'S4', text: 'step wording copies too many words from the source' },
    ],
  });
  const refDeps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => refBundle,
    formalizerPorts: async () => makeFakePorts(),
  };
  const r1 = await main(['procedure', 'draft', 'do a release'], refDeps);
  assert.equal(r1.code, 7);
  assert.match(r1.stderr, /- tag step is missing a dependency on tests/);
  assert.match(r1.stderr, /- step wording copies too many words from the source/);
  assert.match(r1.stderr, /no procedure was kept \(nothing was admitted\)/);
  assert.ok(r1.stderr.includes("the model's raw answers were saved for you to read: " + exchangesFile), r1.stderr);

  const replRef = await replProcedure(refDeps).run('draft "do a release"', styler(false));
  assert.match(replRef.lines.join('\n'), /no procedure was kept \(nothing was admitted\)/);
  assert.ok(replRef.lines.join('\n').includes("the model's raw answers were saved for you to read: " + exchangesFile));

  const unavailBundle = await makeFakeBundle({ mode: 'unavailable', unavailableWhy: 'local model is unreachable' });
  const unavailDeps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => unavailBundle,
    formalizerPorts: async () => makeFakePorts(),
  };
  const r2 = await main(['procedure', 'draft', 'do a release'], unavailDeps);
  assert.equal(r2.code, 7);
  assert.match(r2.stderr, /local model is unreachable/);
  assert.match(r2.stderr, /no procedure was kept \(nothing was admitted\)/);
  assert.ok(r2.stderr.includes("the model's raw answers were saved for you to read: " + exchangesFile), r2.stderr);

  const replUnavail = await replProcedure(unavailDeps).run('draft "do a release"', styler(false));
  assert.match(replUnavail.lines.join('\n'), /no procedure was kept \(nothing was admitted\)/);
  assert.ok(replUnavail.lines.join('\n').includes("the model's raw answers were saved for you to read: " + exchangesFile));
});

test('PROC-REFUSED-EXCHANGES: a refused draft prints the saved-answers line with the real path and writes the F and typer exchanges to exchanges.jsonl', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const exchangesFile = join(home, 'data', 'procedures', 'exchanges.jsonl');
  const bundle = await makeFakeBundle({
    onDraft: async (_args, ports) => {
      await ports.f.call({ system: 'F-SYS', user: 'draft a release procedure', maxTokens: 512 });
      await ports.typer.call({ system: 'TYPER-SYS', user: 'classify example 1', maxTokens: 256 });
      return {
        status: 'refused',
        reasons: [{ rule: 'bt.dep_missing', stage: 'S8', text: 'tag step is missing a dependency on tests' }],
        stats: { fTurns: 1, r1Turns: 0, r2Turns: 0, typerTurns: 1, repairs: 0, stagesRun: ['S0', 'S1'], ms: 5 },
      };
    },
  });
  let made = 0;
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => bundle,
    makeAcpProvider: async () => {
      const idx = made++;
      return {
        name: 'acp',
        acp: { stats: () => ({ sessions: 1 }) },
        chat: async () => ({
          content: idx === 0 ? '{"v":1,"draft":"f-raw"}' : '{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}',
          model: 'claude-sonnet',
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10, estimated: true },
        }),
      };
    },
    fetch: async (url) => new Response('ok', { status: url.endsWith('/health') ? 200 : 404 }),
  };

  const r = await main(['procedure', 'draft', 'when I ship a release: bump version, tag'], deps);
  assert.equal(r.code, 7);
  assert.match(r.stderr, /no procedure was kept \(nothing was admitted\)/);
  assert.ok(r.stderr.includes("the model's raw answers were saved for you to read: " + exchangesFile), 'stderr prints exchanges path: ' + r.stderr);
  assert.equal(existsSync(exchangesFile), true, 'exchanges.jsonl exists after refused draft');

  const rows = readFileSync(exchangesFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].purpose, 'formalizer');
  assert.equal(rows[0].provider, 'acp:claude');
  assert.equal(rows[0].reply, '{"v":1,"draft":"f-raw"}');
  assert.equal(rows[1].purpose, 'typer');
  assert.equal(rows[1].provider, 'acp:claude');
  assert.equal(rows[1].reply, '{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}');
});

test('PROC-FILE-BOUNDS: --file accepts <=12KB plain text inside cwd or home, rejects outside/binary/oversized, and words cap is 4KB', async () => {
  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const outside = mkdtempSync(join(tmpdir(), 'proc-out-'));
  const bundle = await makeFakeBundle({ id: 'db_migrate', cls: 'db_migrate' });
  const deps = {
    ...makeDeps({ home, cwd, homeDir: home }),
    pretty: null,
    loadSteps: async () => bundle,
    formalizerPorts: async () => makeFakePorts(),
  };

  // Valid runbook inside cwd
  const okFile = join(cwd, 'runbook.txt');
  writeFileSync(okFile, 'Before migrating: back up the database, run the migration, verify the schema.');
  const rOk = await main(['procedure', 'draft', '--file', 'runbook.txt'], deps);
  assert.equal(rOk.code, 0, rOk.stderr);
  assert.equal(bundle.calls.draft[0].args.sourceKind, 'runbook');

  // Outside both cwd and home -> refused with EXIT.USAGE (2)
  const outFile = join(outside, 'secret.txt');
  writeFileSync(outFile, 'step one, step two');
  const rOut = await main(['procedure', 'draft', '--file', outFile], deps);
  assert.equal(rOut.code, 2);
  assert.match(rOut.stderr, /inside the working folder or your home folder/);

  // Oversized runbook (> 12 KB) -> refused
  const bigFile = join(cwd, 'big.txt');
  writeFileSync(bigFile, 'a'.repeat(12 * 1024 + 5));
  const rBig = await main(['procedure', 'draft', '--file', 'big.txt'], deps);
  assert.equal(rBig.code, 2);
  assert.match(rBig.stderr, /12 KB/);

  // Binary runbook -> refused
  const binFile = join(cwd, 'bin.dat');
  writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
  const rBin = await main(['procedure', 'draft', '--file', 'bin.dat'], deps);
  assert.equal(rBin.code, 2);
  assert.match(rBin.stderr, /plain text/);

  // person_words > 4 KB -> refused
  const rWordsBig = await main(['procedure', 'draft', 'x'.repeat(4 * 1024 + 10)], deps);
  assert.equal(rWordsBig.code, 2);
  assert.match(rWordsBig.stderr, /4 KB/);

  // Both words and --file -> refused
  const rBoth = await main(['procedure', 'draft', 'some words', '--file', 'runbook.txt'], deps);
  assert.equal(rBoth.code, 2);
});

test('PROC-QWEN-CLI: scarloop procedure qwen status|start|stop returns plain output and exit codes', async () => {
  const home = tempHome();
  let running = false;
  const fakeCtl = () => ({
    status: async () => ({ running, owned: running, pid: running ? 999 : null, url: 'http://127.0.0.1:8091', gguf: '/x.gguf' }),
    start: async () => { running = true; return { ok: true, started: true, text: 'local model started on http://127.0.0.1:8091 (process 999)' }; },
    stop: async () => { running = false; return { ok: true, stopped: true, text: 'local model stopped (process 999)' }; },
  });
  const deps = { ...makeDeps({ home }), pretty: null, qwenControl: fakeCtl };

  const st0 = await main(['procedure', 'qwen', 'status'], deps);
  assert.equal(st0.code, 6, 'NOT_RUNNING when stopped');
  assert.match(st0.stdout, /not running/);

  const start = await main(['procedure', 'qwen', 'start'], deps);
  assert.equal(start.code, 0);
  assert.match(start.stdout, /started/);

  const st1 = await main(['procedure', 'qwen', 'status'], deps);
  assert.equal(st1.code, 0);
  assert.match(st1.stdout, /running.*started by Scarloop/);

  const stop = await main(['procedure', 'qwen', 'stop'], deps);
  assert.equal(stop.code, 0);
  assert.match(stop.stdout, /stopped/);
});

test('PROC-ATTEMPTS-LEDGER: counts per sourceSha per UTC day', () => {
  const home = tempHome();
  const root = join(home, 'data', 'procedures');
  let clock = Date.parse('2026-11-20T10:00:00Z');
  const ledger = makeAttemptLedger(root, () => clock);
  assert.equal(ledger.count('sha-a'), 0);
  ledger.record('sha-a');
  ledger.record('sha-a');
  ledger.record('sha-b');
  assert.equal(ledger.count('sha-a'), 2);
  assert.equal(ledger.count('sha-b'), 1);
  // Next day resets
  clock = Date.parse('2026-11-21T00:01:00Z');
  assert.equal(ledger.count('sha-a'), 0);
});

test('PROC-REPL-COMMAND: /procedure is in REPL_COMMANDS and menuCommands, and /procedure draft + code works in REPL', async () => {
  assert.ok(REPL_COMMANDS.some(([c]) => c.startsWith('/procedure')));
  assert.ok(menuCommands().some((c) => c.name === '/procedure'));

  const home = tempHome();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => bundle,
    formalizerPorts: async () => makeFakePorts(),
  };

  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.on('data', (c) => { raw += c.toString('utf8'); });
  const done = startRepl({
    input, output, mode: { color: false },
    info: { version: '0.2.0', workspace: 'ws', model: 'm', project: cwd },
    procedure: replProcedure(deps),
    runTask: async () => ({ status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'ok', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 1 }, budget: { maxTokens: 10 } } }),
    audit: async () => ({ stdout: '' }),
  });

  try {
    input.write('/procedure draft "when I ship a release: bump version, write notes"\n');
    await wait(150);
    const m = /type code: ([0-9a-f]{4})/.exec(raw);
    assert.ok(m, 'REPL printed confirm screen with code: ' + raw);
    input.write(m[1] + '\n');
    await wait(150);
    assert.match(raw, /kept as a trial procedure for you: ship_release/);
    assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), true);
  } finally {
    input.end();
    await done;
  }
});

test('PROC-REVIEWER-ANTIGRAVITY: procedure draft --reviewer antigravity wires runCli with real {code, stdout, stderr} split (reply JSON on stderr)', async () => {
  const home = tempHome();
  const qHome = join(home, '.scarloop');
  mkdirSync(qHome, { recursive: true });
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const seenArgvs = [];
  let reviewerReply = null;
  const bundle = await makeFakeBundle({
    id: 'ship_release',
    cls: 'ship_release',
    onDraft: async (args, ports) => {
      assert.equal(ports.reviewer?.provider, 'acp:antigravity');
      reviewerReply = JSON.parse(await ports.reviewer.call({ system: 'R1 sys', user: 'R1 user', maxTokens: 500 }));
      const { pending, screen } = makeFakePending({
        id: 'ship_release',
        cls: 'ship_release',
        words: args.words,
        reviewer: ports.reviewer.provider,
      });
      return {
        status: 'ready',
        pending,
        screen,
        stats: { fTurns: 1, r1Turns: 1, r2Turns: 1, typerTurns: 2, repairs: 0, stagesRun: ['S0', 'S1', 'S9'], ms: 5 },
      };
    },
  });
  const deps = {
    ...makeDeps({ home: qHome, cwd, homeDir: home }),
    pretty: null,
    loadSteps: async () => bundle,
    makeAcpProvider: async () => ({
      name: 'acp',
      acp: { stats: () => ({ sessions: 1 }) },
      chat: async () => ({ content: '{}', model: 'claude-sonnet', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, estimated: true } }),
    }),
    runCli: makeFakeAntigravityRunner(
      { v: 1, examples: [{ request: 'Ship release 2.4', kind: 'positive' }] },
      { onCall: (argv) => seenArgvs.push(argv) },
    ),
  };

  const r = await main(['procedure', 'draft', 'when I ship a release: bump version, write notes', '--reviewer', 'antigravity'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(seenArgvs.length, 1);
  assert.deepEqual(seenArgvs[0].slice(0, 5), ['acp', 'run', 'antigravity', '--auto', '--folder']);
  assert.deepEqual(reviewerReply, { v: 1, examples: [{ request: 'Ship release 2.4', kind: 'positive' }] });
});
