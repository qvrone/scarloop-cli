// `scarloop agents route|usage|unlimit|ledger reset|probe` (src/acp-command.mjs agentsCommand), driven like acpCommand
// with a SCRIPTED harness (test/fake-acp-run.mjs fakeHarness): no real harness, no agent, no model, no network. Design
// draft 10, 3.10.1 step 1 (the dry run), (f) unlimit, (g) the router home note and the ledger reset (review minor N4),
// (h) usage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentsCommand } from '../src/acp-command.mjs';
import { appendLedger, readLedger } from '../src/agent-ledger.mjs';
import { markLimited, readMarks } from '../src/agent-usage.mjs';
import { NOW, fakeHarness, tempDirs } from './fake-acp-run.mjs';

const ZONE = 'Asia/Kolkata';
const AT = '2026-11-24T04:00:00.000Z';
const REAL_PROBES = Object.freeze({
  claude: { family: 'claude', offered: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'], agentVersion: null, at: AT, error: null },
  antigravity: { family: 'antigravity', offered: ['gemini-4-argon-low', 'claude-sonnet-5-5-medium', 'claude-opus-5-5-high'], agentVersion: null, at: AT, error: null },
});

function setup({ override = true, terminal = null, answer = null, attempts = [] } = {}) {
  const { home: routerHome, folder } = tempDirs();
  const scarloopHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-home-')));
  const fake = fakeHarness(attempts, { probes: REAL_PROBES });
  let streamed = 0;
  const harnessStream = async (...a) => { streamed += 1; return fake.harnessStream(...a); };
  const asked = [];
  const deps = {
    home: scarloopHome,
    env: override ? { SCARLOOP_ROUTER_HOME: routerHome } : {},
    now: NOW,
    zone: ZONE,
    terminal,
    askTyped: async (q) => { asked.push(q); return answer; },
    cwd: folder,
    homeDir: realpathSync(tmpdir()),
  };
  const ctx = { socket: fake.socket, harnessStream, harnessRequest: fake.harnessRequest };
  const run = (args) => agentsCommand(args, deps, ctx);
  return { run, ctx, fake, deps, routerHome, folder, asked, streamedCount: () => streamed };
}

test('scarloop agents route: a dry run prints the facts, the size and model lines with their why, the home note, and runs nothing', async () => {
  const c = setup();
  const r = await c.run(['route', 'fix the typo in README.md']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^facts:/m);
  assert.match(r.stdout, /^size: (small|medium|large)\s+why:/m);
  assert.match(r.stdout, /^model: (claude|antigravity) \S+\s+why:/m);
  assert.ok(r.stdout.includes('router home: ' + c.routerHome + ' (override)'), r.stdout);
  assert.equal(c.streamedCount(), 0, 'no stream is opened');
  assert.equal(c.fake.requests.length, 0, 'no run request');
  assert.ok(c.fake.others.every((o) => o.path !== '/v1/acp-runs'), 'no run request through harnessRequest either');
});

test('scarloop agents route: without the override there is no router home note', async () => {
  const c = setup({ override: false });
  const r = await c.run(['route', 'write the meeting note for Monday']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stdout, /\(override\)/);
  assert.equal(c.fake.requests.length, 0);
});

test('scarloop agents usage: prints estimates labelled a lower bound and the limits line', async () => {
  const c = setup();
  await appendLedger(c.routerHome, { task: 't-0001', n: 1, size: 'small', family: 'antigravity', model: 'gemini-4-argon-low', outcome: 'unchecked', judged: true, checked: false, started: true, minutes: 3, sent: 400, received: 400 }, { now: () => new Date('2026-11-24T03:00:00.000Z') });
  await markLimited(c.routerHome, 'claude', '2026-11-24T11:30:00.000Z', 'its message');
  const r = await c.run(['usage']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /about 200 tokens \(estimate, a lower bound\)/);
  assert.ok(r.stdout.includes('claude limited until 17:00 (its message)'), r.stdout);
  assert.doesNotMatch(r.stdout, /\bleft\b/i);
  assert.equal(c.fake.requests.length, 0);
});

test('scarloop agents unlimit: clears the mark and appends an unlimit line; an unknown family is a usage error', async () => {
  const c = setup();
  await markLimited(c.routerHome, 'claude', '2026-11-24T11:30:00.000Z', 'its message');
  const r = await c.run(['unlimit', 'claude']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /claude is no longer marked limited/);
  assert.equal(readMarks(c.routerHome, NOW).claude, undefined);
  const lines = readLedger(c.routerHome).lines;
  assert.equal(lines.at(-1).kind, 'unlimit');
  assert.equal(lines.at(-1).family, 'claude');
  const bad = await c.run(['unlimit', 'nobody']);
  assert.equal(bad.code, 2);
});

test('scarloop agents ledger reset: refuses without a terminal yes and changes nothing; a typed yes starts a new chain', async () => {
  const entry = { task: 't-0001', n: 1, size: 'small', family: 'claude', model: 'claude-haiku-5-5', outcome: 'passed', judged: true, checked: true, started: true, minutes: 1, sent: 4, received: 4 };
  const noTty = setup();
  await appendLedger(noTty.routerHome, entry, { now: NOW });
  const r1 = await noTty.run(['ledger', 'reset']);
  assert.equal(r1.code, 1);
  assert.equal(readLedger(noTty.routerHome).lines.length, 1);
  assert.equal(readLedger(noTty.routerHome).lines[0].task, 't-0001');

  const wrong = setup({ terminal: {}, answer: 'y' });
  await appendLedger(wrong.routerHome, entry, { now: NOW });
  const r2 = await wrong.run(['ledger', 'reset']);
  assert.equal(r2.code, 1, 'only a typed yes resets');
  assert.equal(readLedger(wrong.routerHome).lines[0].task, 't-0001');

  const yes = setup({ terminal: {}, answer: 'yes' });
  await appendLedger(yes.routerHome, entry, { now: NOW });
  const r3 = await yes.run(['ledger', 'reset']);
  assert.equal(r3.code, 0, r3.stderr + r3.stdout);
  assert.equal(yes.asked.length, 1);
  const after = readLedger(yes.routerHome).lines;
  assert.equal(after.length, 1);
  assert.equal(after[0].kind, 'reset');
});

test('scarloop agents probe: asks the harness for the family model list and prints it', async () => {
  const c = setup();
  const r = await c.run(['probe', 'antigravity']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.ok(r.stdout.includes('claude-sonnet-5-5-medium'), r.stdout);
  assert.ok(c.fake.others.some((o) => o.method === 'POST' && o.path === '/v1/acp-models' && o.body?.agent === 'antigravity'));
  assert.equal(c.fake.requests.length, 0);
});

// ---------------------------------------------------------------- t.router.ask_needs_terminal
// Ask mode with no terminal and no answer function: every edit would be refused, which no model can get past. The
// run is refused before anything starts: no probe, no run, no ledger line, no task file.

const ASK_NEEDS_TERMINAL = 'refused: --ask needs a terminal to answer each edit; run it in a terminal, or pass --auto';

function assertNothingStarted(c) {
  assert.equal(c.streamedCount(), 0, 'no run stream');
  assert.equal(c.fake.requests.length, 0, 'no run request');
  assert.equal(c.fake.others.length, 0, 'no probe or other harness request');
  assert.equal(existsSync(join(c.routerHome, 'tasks')), false, 'no task file');
  assert.equal(existsSync(join(c.routerHome, 'ledger.jsonl')), false, 'no ledger line');
}

test('t.router.ask_needs_terminal: ask mode (default or --ask) with no terminal is refused before any start, one line, usage code', async () => {
  for (const args of [['run', 'fix the typo in README.md'], ['run', '--ask', 'fix the typo in README.md']]) {
    const c = setup();
    const r = await c.run(args);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.equal(r.stdout, '', JSON.stringify(args));
    assert.equal(r.stderr, ASK_NEEDS_TERMINAL + '\n', JSON.stringify(args));
    assertNothingStarted(c);
  }
});

test('t.router.ask_needs_terminal: a --resume in ask mode with no terminal is refused the same way', async () => {
  const c = setup();
  const r = await c.run(['run', '--resume', 't-20261124-0a1b2c3d']);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, ASK_NEEDS_TERMINAL + '\n');
  assertNothingStarted(c);
});

test('t.router.ask_needs_terminal: --auto with no terminal runs as today', async () => {
  const c = setup({ attempts: [{}] });
  const r = await c.run(['run', '--auto', 'fix the typo in README.md']);
  assert.ok(!(r.stdout + r.stderr).includes(ASK_NEEDS_TERMINAL), r.stdout + r.stderr);
  assert.equal(c.fake.requests.length, 1, 'one run: ' + r.stdout + r.stderr);
  assert.equal(c.fake.requests[0].body.mode, 'auto');
  assert.equal(r.code, 0, r.stderr + r.stdout);
});

test('t.router.ask_needs_terminal: ask mode with a terminal, or with an answer function, runs as today', async () => {
  const withTerminal = setup({ terminal: {}, attempts: [{}] });
  const r1 = await withTerminal.run(['run', 'fix the typo in README.md']);
  assert.ok(!(r1.stdout + r1.stderr).includes(ASK_NEEDS_TERMINAL), r1.stdout + r1.stderr);
  assert.equal(withTerminal.fake.requests.length, 1, r1.stdout + r1.stderr);
  assert.equal(withTerminal.fake.requests[0].body.mode, 'ask');
  assert.equal(r1.code, 0, r1.stderr + r1.stdout);

  const withAnswer = setup({ attempts: [{}] });
  withAnswer.deps.askYesNo = async () => true;
  const r2 = await withAnswer.run(['run', '--ask', 'fix the typo in README.md']);
  assert.ok(!(r2.stdout + r2.stderr).includes(ASK_NEEDS_TERMINAL), r2.stdout + r2.stderr);
  assert.equal(withAnswer.fake.requests.length, 1, r2.stdout + r2.stderr);
  assert.equal(r2.code, 0, r2.stderr + r2.stdout);
});

test('scarloop agents: no subcommand or an unknown one is a usage error', async () => {
  const c = setup();
  for (const args of [[], ['fly'], ['ledger'], ['ledger', 'drop']]) {
    const r = await c.run(args);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.match(r.stderr, /^usage: scarloop agents/, JSON.stringify(args));
  }
});

test('in the session (deps.families): only a connected agent is asked for its models or picked, who got the task and why is told before it starts, and none connected runs nothing', async () => {
  const c = setup({ override: false, attempts: [{ text: 'done' }] });
  const picks = [];
  const r = await agentsCommand(['run', '--auto', 'fix the typo in README.md'], { ...c.deps, families: ['claude', 'codex'], runCheck: () => null, git: () => '', onPick: (x) => picks.push([x.family, x.model, x.size, x.row, c.fake.requests.length]) }, c.ctx);
  assert.deepEqual(picks, [['claude', 'claude-haiku-5-5', 'small', 's.r6', 0]], r.stderr + r.stdout);
  assert.deepEqual(c.fake.requests.map((q) => q.agent ?? q.body?.agent), ['claude']);
  assert.ok(!JSON.stringify(c.fake.others).includes('antigravity'), 'not connected: not even asked for its models');
  assert.equal(r.result.attempts.length, 1);
  const none = setup({ override: false });
  const n = await agentsCommand(['run', '--auto', 'fix it'], { ...none.deps, families: ['codex'] }, none.ctx);
  assert.equal(n.code, 1);
  assert.match(n.stderr, /neither is connected: \/acp connects one/);
  assert.equal(none.fake.requests.length + none.fake.others.length, 0);
});
