// wiring: `scarloop agents run` with the REAL default host check (defaultRunCheck) and the REAL default git reader
// (defaultGit) of src/acp-command.mjs. Every other router test injects a scripted check and a scripted git; here
// neither `deps.runCheck` nor `deps.git` is given, so the defaults run. The harness is still the scripted fake
// (test/fake-acp-run.mjs fakeHarness): no real harness, no real agent, no model, no network. Design: draft 10, 3.10.1
// (e): the check is the person's own command, run in the run folder by the person's shell, with a time limit (10
// minutes) and the person's environment without SCARLOOP_ settings (the rule of agentEnv); Exit 0 is a pass; `no_change`
// reads `git status --porcelain` before and after the run when the folder is git.
//
// THE DEP THIS TEST NEEDS FROM THE CODE RUN: `deps.checkTimeoutMs` (a number of milliseconds; default 10 minutes, the
// design's limit). agentsCommand must hand it to the default check runner. Test (c) uses 200 ms.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentsCommand } from '../src/acp-command.mjs';
import { main } from '../src/cli.mjs';
import { NOW, fakeHarness, ledgerLinesOf } from './fake-acp-run.mjs';

const ZONE = 'Asia/Kolkata';
const AT = '2026-11-24T04:00:00.000Z';
const REAL_PROBES = Object.freeze({
  claude: { family: 'claude', offered: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'], agentVersion: null, at: AT, error: null },
  antigravity: { family: 'antigravity', offered: ['gemini-4-argon-low', 'claude-sonnet-5-5-medium', 'claude-opus-5-5-high'], agentVersion: null, at: AT, error: null },
});
const TASK = 'fix the typo in README.md';
const NO_CHANGE = Object.freeze({ restorePoint: null, writes: 0, unasked: [] });

/** Single-quote a text for sh. */
const sq = (t) => "'" + String(t).replace(/'/g, "'\\''") + "'";

function git(folder, args) {
  const r = spawnSync('git', args, { cwd: folder, encoding: 'utf8' });
  assert.equal(r.status, 0, 'git ' + args.join(' ') + ': ' + (r.stderr ?? ''));
}

/**
 * A temp root (the test's home folder), a router home and a run folder inside it. gitRepo: the run folder is a real git
 * repo with one commit. onRun(folder): called inside each scripted run, as an agent that writes without telling the
 * harness. attempts / rest: the scripted harness answers.
 */
function setup({ gitRepo = false, onRun = null, attempts = [], rest = {}, checkTimeoutMs } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qwiring-')));
  const routerHome = join(root, 'router');
  const scarloopHome = join(root, 'scarloop');
  const folder = join(root, 'proj');
  for (const d of [routerHome, scarloopHome, folder]) mkdirSync(d, { recursive: true });
  writeFileSync(join(folder, 'README.md'), '# demo\nTeh first line has a typo.\n');
  if (gitRepo) {
    git(folder, ['init', '-q']);
    git(folder, ['add', 'README.md']);
    git(folder, ['-c', 'user.name=priya', '-c', 'user.email=priya@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'first']);
  }
  const fake = fakeHarness(attempts, { probes: REAL_PROBES, rest });
  const harnessStream = async (...a) => { if (onRun) onRun(folder); return fake.harnessStream(...a); };
  const deps = {
    home: scarloopHome,
    env: { SCARLOOP_ROUTER_HOME: routerHome },
    now: NOW,
    zone: ZONE,
    terminal: null,
    cwd: folder,
    homeDir: root,
    ...(checkTimeoutMs !== undefined ? { checkTimeoutMs } : {}),
  };
  const ctx = { socket: fake.socket, harnessStream, harnessRequest: fake.harnessRequest };
  const run = (check) => agentsCommand(['run', '--folder', folder, ...(check !== null ? ['--check', check] : []), '--auto', TASK], deps, ctx);
  return { run, fake, routerHome, folder, deps };
}

function taskLines(c, r) {
  const m = /^task (t-[0-9A-Za-z-]+):/m.exec(r.stdout);
  assert.ok(m, 'the run prints its task id: ' + r.stdout + r.stderr);
  return ledgerLinesOf(c.routerHome, m[1]).filter((l) => typeof l.outcome === 'string');
}

test('t.router.wiring: (a) the default check runs without SCARLOOP_ settings and keeps the rest of the environment', async () => {
  process.env.SCARLOOP_WIRING_PROBE = '1';
  try {
    // A check that passes only when SCARLOOP_WIRING_PROBE is NOT in its environment. It passes before attempt 1 too,
    // so the task is `unchecked` (precheck passed); a leaked variable makes it fail every time (`check_failed`).
    const c = setup();
    const r = await c.run('test -z "$SCARLOOP_WIRING_PROBE"');
    const lines = taskLines(c, r);
    assert.ok(lines.length >= 1, r.stdout);
    assert.equal(lines[0].outcome, 'unchecked', 'the check saw a SCARLOOP_ variable: ' + r.stdout);
    assert.ok(lines.every((l) => l.outcome !== 'check_failed'), r.stdout);

    // The rest of the person's environment is kept: HOME is the real one.
    const c2 = setup();
    const r2 = await c2.run('test "$HOME" = ' + sq(process.env.HOME ?? ''));
    const lines2 = taskLines(c2, r2);
    assert.equal(lines2[0].outcome, 'unchecked', 'HOME was not kept: ' + r2.stdout);
  } finally {
    delete process.env.SCARLOOP_WIRING_PROBE;
  }
});

test('t.router.wiring: (b) exit 1 is check_failed and goes one size up; exit 0 after a run that changed a file is passed, checked', async () => {
  const c = setup();
  const r = await c.run('exit 1');
  const lines = taskLines(c, r);
  assert.ok(lines.length >= 2, 'one size up after a failed check: ' + r.stdout);
  assert.equal(lines[0].outcome, 'check_failed', r.stdout);
  assert.equal(lines[0].size, 'small', r.stdout);
  assert.equal(lines[1].size, 'medium', r.stdout);
  assert.notEqual(r.code, 0);

  // The check fails before attempt 1 (no done.txt) and passes after the run wrote it.
  const p = setup({ onRun: (folder) => writeFileSync(join(folder, 'done.txt'), 'done\n') });
  const rp = await p.run('test -f done.txt');
  const lp = taskLines(p, rp);
  assert.equal(lp.length, 1, rp.stdout);
  assert.equal(lp[0].outcome, 'passed', rp.stdout);
  assert.equal(lp[0].checked, true, rp.stdout);
  assert.equal(rp.code, 0, rp.stdout + rp.stderr);
});

test('t.router.wiring: (c) a check that runs past deps.checkTimeoutMs is timed out and counts as failed', async () => {
  // `sleep 2` would exit 0 (a pass) under the 10-minute default; at 200 ms it is cut off, so it is a failure, both
  // before attempt 1 and after it.
  const c = setup({ checkTimeoutMs: 200 });
  const started = Date.now();
  const r = await c.run('sleep 2');
  const took = Date.now() - started;
  const lines = taskLines(c, r);
  assert.ok(lines.length >= 1, r.stdout);
  assert.equal(lines[0].outcome, 'check_failed', 'a timed-out check is a failure: ' + r.stdout);
  assert.doesNotMatch(r.stdout, /your check already passes/);
  assert.ok(took < 2000 * (lines.length + 1), 'the time limit cut the check off (took ' + took + ' ms)');
});

test('t.router.wiring: (d) in a git folder no_change reads git status --porcelain; in a non-git folder git is unavailable', async () => {
  // The scripted run reports nothing changed (no restore point, no writes, nothing unasked), but the "agent" wrote a
  // file in its own process: git sees it, so no_change is false and the attempt is `unchecked`, not `unclear`.
  const writeNote = (folder) => writeFileSync(join(folder, 'NOTE.md'), 'a meeting note\n');
  const g = setup({ gitRepo: true, onRun: writeNote, attempts: [NO_CHANGE], rest: null });
  const rg = await g.run(null);
  const lg = taskLines(g, rg);
  assert.equal(lg.length, 1, rg.stdout);
  assert.equal(lg[0].outcome, 'unchecked', 'git saw the change: ' + rg.stdout);

  // Same run in a git folder where nothing is written: git status is the same before and after, so `unclear`.
  const same = setup({ gitRepo: true, attempts: [NO_CHANGE], rest: null });
  const rs = await same.run(null);
  const ls = taskLines(same, rs);
  assert.equal(ls[0].outcome, 'unclear', rs.stdout);

  // A non-git folder: git is unavailable, no_change uses the other three parts only, so the same write is unseen.
  const n = setup({ gitRepo: false, onRun: writeNote, attempts: [NO_CHANGE], rest: null });
  const rn = await n.run(null);
  const ln = taskLines(n, rn);
  assert.equal(ln.length, 1, rn.stdout);
  assert.equal(ln[0].outcome, 'unclear', 'outside git the write is not seen: ' + rn.stdout);
});

// t.router.cli_now: the terminal path. bin/scarloop.mjs calls main(argv, realDeps(...)), and realDeps.now returns a
// NUMBER of milliseconds (src/deps.mjs). The router expects now() to return a Date, so cli.mjs must hand it one.
// `agents usage` needs no harness; on an empty router home usageReport (src/agent-usage.mjs) still prints its header
// line "... every number is an estimate, a lower bound" and "no runs in the ledger yet".
async function usageThroughMain(now) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qclinow-')));
  try {
    const routerHome = join(root, 'router');
    const scarloopHome = join(root, 'scarloop');
    const cwd = join(root, 'proj');
    for (const d of [routerHome, scarloopHome, cwd]) mkdirSync(d, { recursive: true });
    // shaped like realDeps for the fields main reads on this path; env is only the router home, never process.env
    const deps = { scarloopHome, env: { SCARLOOP_ROUTER_HOME: routerHome }, terminal: null, pretty: false, cwd, now };
    return await main(['agents', 'usage'], deps);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('t.router.cli_now: `scarloop agents usage` through main with realDeps-shaped now (a number) works', async () => {
  const r = await usageThroughMain(() => Date.now());
  assert.doesNotMatch(r.stderr, /is not a function/, r.stderr);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /estimate/, r.stdout);
  assert.match(r.stdout, /no runs in the ledger yet/, r.stdout);
});

test('t.router.cli_now: a Date-returning now through main still works (both shapes accepted)', async () => {
  const r = await usageThroughMain(() => new Date('2026-11-24T10:00:00Z'));
  assert.doesNotMatch(r.stderr, /is not a function/, r.stderr);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /estimate/, r.stdout);
});
