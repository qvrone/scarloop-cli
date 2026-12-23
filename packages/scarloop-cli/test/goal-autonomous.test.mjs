// `/goal` keeps an objective open across a session's tasks until done, paused or cleared; `/autonomous` works on it
// alone within turn, token and time limits and ends PASSED only when every quality gate (a command the person chose,
// run through the gated shell.run in the Rust sandbox, one signed audit line) is VERIFIED with its exit 0 proven by
// its read-back. A reached limit, a refused gate, an unconfirmed change or a cancel never claims success. Through the
// real harness, gateway, ZEN tables, sandbox runner and signed audit (scripted model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { login } from '../src/device-login.mjs';
import { sessionStore } from '../src/sessions.mjs';
import { checkAutonomous, runAutonomous, turnPrompt, AUTONOMOUS_DEFAULTS } from '../src/autonomous.mjs';
import { parseAutonomous, promptWithContext, startRepl, statusLine } from '../src/repl.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SPEC = (over = {}) => checkAutonomous({ objective: 'make sum add', gates: ['node --test check.test.mjs'], maxTurns: 3, maxTokens: 10_000, maxWallClockMs: 60_000, ...over }).value;
const gate = (exitCode, state = 'VERIFIED') => async (command) => ({ command, state, ruleId: 'code_files', ruleVersion: 1, readbackDigest: 'a'.repeat(64), exitCode, output: 'not ok 1 - sum\n# fail 1', reason: state === 'DENIED' ? 'refused: network' : null });
const turnBody = (state = 'VERIFIED', tokens = 100) => ({ runId: randomUUID(), state, usage: { totalTokens: tokens }, answer: 'I changed sum.' });

// ---------------------------------------------------------------- the loop (autonomous.mjs) ----

test('P2-1: checkAutonomous: an objective and 1-5 gates are required; limits default and are bounded', () => {
  assert.equal(checkAutonomous({ objective: 'x', gates: [] }).ok, false, 'no gate: nothing could ever say it is done');
  assert.equal(checkAutonomous({ objective: '', gates: ['npm test'] }).ok, false);
  assert.equal(checkAutonomous({ objective: 'x', gates: ['a', 'b', 'c', 'd', 'e', 'f'] }).ok, false);
  assert.equal(checkAutonomous({ objective: 'x', gates: ['npm test'], maxTurns: 0 }).ok, false);
  assert.equal(checkAutonomous({ objective: 'x', gates: ['npm test'], maxTurns: 1.5 }).ok, false);
  assert.equal(checkAutonomous({ objective: 'x', gates: ['npm test'], maxWallClockMs: 1000 }).ok, false);
  const ok = checkAutonomous({ objective: ' x ', gates: [' npm test '] });
  assert.deepEqual(ok, { ok: true, value: { objective: 'x', gates: ['npm test'], ...AUTONOMOUS_DEFAULTS } });
});

test('P2-2: PASSED only when every gate is VERIFIED with exit 0 confirmed; the next turn sees the failing output, never the AI\'s earlier answer', async () => {
  const prompts = [];
  const exits = [1, 0];
  let g = 0;
  const events = [];
  const a = await runAutonomous({ spec: SPEC(), base: 'OBJECTIVE TEXT', emit: (e) => events.push(e),
    runTurn: async (p) => { prompts.push(p); return turnBody(); },
    runGate: async (c) => gate(exits[g++])(c) });
  assert.equal(a.state, 'PASSED');
  assert.equal(a.turns, 2);
  assert.equal(a.tokens, 200);
  assert.match(prompts[0], /^OBJECTIVE TEXT/);
  assert.match(prompts[0], /turn 1 of at most 3/);
  assert.match(prompts[0], /- node --test check.test.mjs/);
  assert.doesNotMatch(prompts[0], /After your last turn/);
  assert.match(prompts[1], /\[check node --test check.test.mjs: exit 1\]\nnot ok 1 - sum/);
  assert.doesNotMatch(prompts[1], /I changed sum/, 'the AI\'s own answer is never fed back (the read check stays honest)');
  assert.deepEqual(events.map((e) => e.phase), ['turn', 'turn-end', 'checks', 'turn', 'turn-end', 'checks']);
});

test('P2-3: a VERIFIED gate whose exit code its read-back did not prove (exitCode null) never passes; a reached turn limit is STOPPED, never PASSED', async () => {
  const a = await runAutonomous({ spec: SPEC({ maxTurns: 2 }), base: 'b', runTurn: async () => turnBody(), runGate: gate(null) });
  assert.equal(a.state, 'STOPPED');
  assert.equal(a.stoppedBy, 'the turn limit (2)');
  assert.equal(a.turns, 2);
  assert.equal(a.checks[0].pass, false);
});

test('P2-4: the token and time limits stop the loop (STOPPED, named); each turn is given only what is left', async () => {
  const budgets = [];
  const t = await runAutonomous({ spec: SPEC({ maxTokens: 1_500, maxTurns: 10 }), base: 'b', runTurn: async (_p, o) => { budgets.push(o.budget.maxSpend); return turnBody('VERIFIED', 900); }, runGate: gate(1) });
  assert.equal(t.state, 'STOPPED');
  assert.match(t.stoppedBy, /^the token limit/);
  assert.deepEqual(budgets, [1_500], 'the second turn would have had 600 tokens: below a turn\'s minimum, so it never started');
  let clock = 0;
  const w = await runAutonomous({ spec: SPEC({ maxWallClockMs: 60_000, maxTurns: 10 }), base: 'b', now: () => clock, runTurn: async (_p, o) => { budgets.push(o.budget.maxWallClockMs); clock += 30_000; return turnBody(); }, runGate: gate(1) });
  assert.equal(w.state, 'STOPPED');
  assert.match(w.stoppedBy, /^the time limit/);
  assert.equal(w.turns, 2);
  assert.deepEqual(budgets.slice(1), [60_000, 30_000]);
});

test('P2-5: an unconfirmed change (UNCERTAIN), a refused gate (REFUSED), two idle turns, a stale sign-in and a cancel each stop the loop without success', async () => {
  const u = await runAutonomous({ spec: SPEC(), base: 'b', runTurn: async () => turnBody('UNCERTAIN'), runGate: gate(0) });
  assert.equal(u.state, 'UNCERTAIN');
  assert.equal(u.checks, null, 'the gates never ran on an unconfirmed change');
  const r = await runAutonomous({ spec: SPEC(), base: 'b', runTurn: async () => turnBody(), runGate: gate(null, 'DENIED') });
  assert.equal(r.state, 'REFUSED');
  assert.match(r.stoppedBy, /refused the check node --test/);
  const idle = await runAutonomous({ spec: SPEC({ maxTurns: 10 }), base: 'b', runTurn: async () => turnBody('NO_EFFECTS'), runGate: gate(1) });
  assert.equal(idle.state, 'STOPPED');
  assert.equal(idle.turns, 2);
  assert.match(idle.stoppedBy, /no progress/);
  const stale = await runAutonomous({ spec: SPEC(), base: 'b', fresh: () => false, runTurn: async () => assert.fail('no turn on a stale sign-in'), runGate: gate(0) });
  assert.equal(stale.state, 'STOPPED');
  assert.equal(stale.turns, 0);
  const ac = new AbortController();
  const c = await runAutonomous({ spec: SPEC(), base: 'b', signal: ac.signal, runTurn: async () => { ac.abort(); return turnBody('CANCELLED'); }, runGate: async () => assert.fail('no gate after a cancel') });
  assert.equal(c.state, 'CANCELLED');
});

test('P2-6: turnPrompt quotes only the tail of a long gate output, without control characters', () => {
  const p = turnPrompt({ base: 'b', gates: ['npm test'], turn: 2, maxTurns: 3, last: [{ command: 'npm test', state: 'VERIFIED', exitCode: 1, pass: false, output: 'x'.repeat(5000) + '\u001b[31mEND' }] });
  assert.match(p, /…x+\[31mEND\n\[end of check\]/);
  assert.ok(p.length < 2500);
  assert.doesNotMatch(p, /\u001b/);
});

// ---------------------------------------------------------------- /goal in the session (repl.mjs) ----

test('P2-7: promptWithContext carries an open objective; /autonomous limits parse in any order and are bounded', () => {
  assert.equal(promptWithContext([], 'do x', null), 'do x');
  assert.equal(promptWithContext([], 'do x', 'ship v2'), 'The objective of this session (I set it with /goal; it stays open until it is done):\nship v2\n\nNow: do x');
  assert.match(promptWithContext(['a'], 'b', 'ship v2'), /^The objective[\s\S]+ship v2\n\nEarlier in this session I asked:\n- a\n\nNow: b$/);
  assert.deepEqual(parseAutonomous('/autonomous minutes 10 turns 3'), { maxTurns: 3, maxTokens: AUTONOMOUS_DEFAULTS.maxTokens, maxWallClockMs: 600_000 });
  assert.deepEqual(parseAutonomous('/autonomous', { maxTurns: 7 }).maxTurns, 7, 'the saved limits are the defaults next time');
  assert.match(parseAutonomous('/autonomous turns 0').error, /from 1 to 50/);
  assert.match(parseAutonomous('/autonomous turns').error, /pairs/);
  assert.match(parseAutonomous('/autonomous turns 2 turns 3').error, /each once/);
  assert.match(statusLine({ goal: 'make the build green and fast' }), /goal: make the build green and… /);
});

function repl({ session, runTask }) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (x) => { text += x; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0', workspace: 'w', model: 'Sarvam', project: '/p' }, runTask, audit: async () => ({ stdout: '' }), session });
  const send = async (line, until) => {
    const at = text.length;
    input.write(line + '\n');
    for (let k = 0; k < 200 && !(until ?? /\n/).test(text.slice(at)); k++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    return text.slice(at);
  };
  return { send, close: async () => { input.end(); await done; }, text: () => text };
}

test('P2-8: /goal keeps the objective in every task until paused, done or cleared; it is saved with the session (resume keeps it); /autonomous needs a gate', async () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  const session = () => ({ id, turns: store.load(id), save: (t) => store.append(id, t), goal: () => store.goal(id), setGoal: (g) => store.setGoal(id, g) });
  const prompts = [];
  const bodies = [];
  const runTask = async (prompt, _on, opts) => { prompts.push(prompt); bodies.push(opts); return { status: 200, body: { runId: randomUUID(), state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], usage: { totalTokens: 1 } } }; };
  const a = repl({ session: session(), runTask });
  assert.match(await a.send('/goal make the tests pass'), /goal set/);
  await a.send('look at src', /ok/);
  assert.match(prompts.at(-1), /^The objective of this session[^\n]*\nmake the tests pass\n/);
  assert.match(await a.send('/autonomous'), /needs at least one gate/);
  assert.equal(prompts.length, 1, 'refused before anything ran');
  assert.match(await a.send('/gate node --test'), /gate 1 added: node --test/);
  assert.match(await a.send('/goal pause'), /paused/);
  await a.send('look again', /ok/);
  assert.doesNotMatch(prompts.at(-1), /objective/, 'a paused goal is not in the prompt');
  assert.match(await a.send('/autonomous'), /paused: \/goal resume first/);
  await a.send('/goal resume');
  await a.close();
  // The goal file is private and whole; a resumed session reads it back.
  const f = join(home, 'sessions', id + '.goal.json');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(store.goal(id).gates, ['node --test']);
  const b = repl({ session: session(), runTask });
  await b.send('next', /ok/);
  assert.match(prompts.at(-1), /make the tests pass/, 'resume keeps the goal');
  // /autonomous sends the objective, the gates and the limits; the result renders; a limit is never "done".
  const runAuto = [];
  const c = repl({ session: session(), runTask: async (prompt, _on, opts) => { runAuto.push(opts); return { status: 200, body: { state: 'STOPPED', sessionSaved: true, autonomous: { state: 'STOPPED', stoppedBy: 'the turn limit (2)', turns: 2, tokens: 30, elapsedMs: 4000, checks: [{ command: 'node --test', pass: false }], saved: [] } } }; } });
  const out = await c.send('/autonomous turns 2 minutes 5', /goal stays open/);
  assert.deepEqual(runAuto[0].autonomous, { objective: 'make the tests pass', gates: ['node --test'], maxTurns: 2, maxTokens: AUTONOMOUS_DEFAULTS.maxTokens, maxWallClockMs: 300_000 });
  assert.equal(runAuto[0].timeoutMs, 300_000 + 120_000);
  assert.match(out, /✗ not done, stopped by the turn limit \(2\); the goal stays open/);
  assert.doesNotMatch(out, /goal done/);
  assert.match(out, /still failing: node --test/);
  assert.equal(store.goal(id).state, 'active');
  assert.deepEqual(store.goal(id).limits, { maxTurns: 2, maxTokens: AUTONOMOUS_DEFAULTS.maxTokens, maxWallClockMs: 300_000 }, 'the limits are kept for next time');
  assert.match(await c.send('/goal clear'), /cleared/);
  assert.equal(store.goal(id), null);
  await b.close();
  await c.close();
});

// ---------------------------------------------------------------- through the real harness ----

const CHECK = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.mjs';\ntest('sum adds', () => assert.equal(sum(2, 3), 5));\n";
const versions = { wrong0: 'export const sum = (a, b) => a - b;\n', wrong1: 'export const sum = (a, b) => a * b;\n', right: 'export const sum = (a, b) => a + b;\n' };

// A scripted model for the loop: each turn (named in its own prompt) reads and writes sum.mjs once, then answers.
function loopModel(plan) {
  const prompts = [];
  const provider = { name: 'scripted', async chat(req) {
    const msgs = req.messages ?? [];
    const first = String(msgs.find((m) => m.role === 'user')?.content ?? '');
    const turn = Number(/turn (\d+) of at most/.exec(first)?.[1] ?? 0);
    const acted = msgs.some((m) => m.role === 'assistant' && (m.toolCalls ?? []).length);
    if (!acted) prompts.push(first);
    const toolCalls = acted ? [] : [{ id: `t${turn}-r`, name: 'file.read', args: { path: 'sum.mjs' } }, { id: `t${turn}-w`, name: 'file.write', args: { path: 'sum.mjs', content: plan[turn - 1] } }];
    return { content: acted ? 'changed sum.mjs in turn ' + turn : null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'scripted' };
  } };
  return { provider, prompts };
}

async function harness(plan) {
  assert.ok(existsSync(RUNNER), 'build it: cargo build --release -p scarloop-sandbox');
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-p2-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'sum.mjs'), versions.wrong0);
  writeFileSync(join(project, 'check.test.mjs'), CHECK);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const m = loopModel(plan);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER, makeProvider: () => m.provider };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps(opts));
  return { h, home, project, m };
}
const autoRun = (c, sessionId, autonomous, extra = {}) => {
  const events = [];
  return harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'The objective of this session:\n' + autonomous.objective, task: '/autonomous', cwd: c.project, sessionId, stream: true, autonomous, ...extra }, (e) => events.push(e), 120_000)
    .then((r) => ({ ...r, events }));
};
const auditLines = (c) => readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('P2-9: through the harness: turn 1 leaves the gate red (exit 1, read back), turn 2 fixes it, the gate goes green: PASSED; every gate is a gated, sandboxed, signed shell.run; turns saved; the goal marked done', async (t) => {
  const c = await harness([versions.wrong1, versions.right, versions.right]);
  t.after(() => c.h.stop());
  const id = randomUUID();
  const store = sessionStore(c.home);
  store.setGoal(id, { objective: 'make sum add', state: 'active', gates: ['node --test check.test.mjs'] });
  const r = await autoRun(c, id, { objective: 'make sum add', gates: ['node --test check.test.mjs'], maxTurns: 4, maxTokens: 50_000, maxWallClockMs: 300_000 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = r.body.autonomous;
  assert.equal(a.state, 'PASSED', JSON.stringify(a));
  assert.equal(a.turns, 2);
  assert.equal(readFileSync(join(c.project, 'sum.mjs'), 'utf8'), versions.right);
  // The second turn's prompt quoted the red gate (exit 1 and its output); the first had none.
  assert.equal(c.m.prompts.length, 2);
  assert.doesNotMatch(c.m.prompts[0], /After your last turn/);
  assert.match(c.m.prompts[1], /\[check node --test check.test.mjs: exit 1\]/);
  assert.doesNotMatch(c.m.prompts[1], /changed sum.mjs in turn 1/, 'the AI\'s earlier answer is not fed back');
  // The checks events: red then green, each naming its rule and with its exit code proven by the read-back.
  const checks = r.events.filter((e) => e.type === 'autonomous' && e.phase === 'checks').map((e) => e.checks[0]);
  assert.deepEqual(checks.map((x) => [x.state, x.exitCode, x.pass]), [['VERIFIED', 1, false], ['VERIFIED', 0, true]]);
  for (const x of checks) { assert.ok(x.ruleId); assert.match(x.readbackDigest, /^[0-9a-f]{64}$/); }
  // The signed chain: verified whole; each gate is a shell.run with a signed intent then a VERIFIED, read-back outcome.
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
  const lines = auditLines(c);
  const runs = lines.filter((l) => l.tool === 'shell.run' && l.state !== 'PENDING');
  assert.equal(runs.length, 2, 'two gate runs, nothing else ran a command');
  for (const g of runs) {
    assert.equal(g.state, 'VERIFIED');
    assert.equal(g.ruleId, checks[0].ruleId);
    assert.ok(lines.some((l) => l.runId === g.runId && l.state === 'PENDING'), 'its signed intent came first');
  }
  assert.equal(lines.filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 2, 'each turn\'s write was read back');
  // The harness saved each turn in the session, and marked the goal done because the gates passed.
  const turns = store.load(id);
  assert.deepEqual(turns.map((x) => x.task), ['autonomous turn 1: make sum add', 'autonomous turn 2: make sum add']);
  assert.deepEqual(a.saved.map((x) => x.runId), turns.map((x) => x.runId));
  assert.equal(store.goal(id).state, 'done');
  assert.equal(store.goal(id).doneBy, 'gates');
});

test('P2-10: through the harness: the turn limit is reached with the gate still red: STOPPED, never PASSED; the goal stays open', async (t) => {
  const c = await harness([versions.wrong1, versions.wrong0]);
  t.after(() => c.h.stop());
  const id = randomUUID();
  const store = sessionStore(c.home);
  store.setGoal(id, { objective: 'make sum add', state: 'active', gates: ['node --test check.test.mjs'] });
  const r = await autoRun(c, id, { objective: 'make sum add', gates: ['node --test check.test.mjs'], maxTurns: 2, maxTokens: 50_000, maxWallClockMs: 300_000 });
  const a = r.body.autonomous;
  assert.equal(a.state, 'STOPPED');
  assert.equal(a.stoppedBy, 'the turn limit (2)');
  assert.deepEqual(a.checks.map((x) => [x.exitCode, x.pass]), [[1, false]]);
  assert.equal(store.goal(id).state, 'active');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('P2-11: through the harness: a gate the rule refuses (a network command) never runs and ends the loop REFUSED; requests without a session, a folder or full auto are refused', async (t) => {
  const c = await harness([versions.right]);
  t.after(() => c.h.stop());
  const id = randomUUID();
  const r = await autoRun(c, id, { objective: 'make sum add', gates: ['curl https://example.test/ok'], maxTurns: 3, maxTokens: 50_000, maxWallClockMs: 300_000 });
  assert.equal(r.body.autonomous.state, 'REFUSED', JSON.stringify(r.body.autonomous));
  assert.equal(r.body.autonomous.turns, 1);
  const lines = auditLines(c);
  assert.equal(lines.filter((l) => l.tool === 'shell.run' && l.state === 'VERIFIED').length, 0, 'the refused gate never ran');
  const denied = lines.filter((l) => l.tool === 'shell.run' && l.state === 'DENIED');
  assert.equal(denied.length, 1, 'the refusal itself is a signed line');
  assert.ok(denied[0].ruleId, 'naming the rule that refused it');
  assert.equal(r.body.autonomous.checks[0].ruleId, denied[0].ruleId);
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
  const spec = { objective: 'x', gates: ['node --test check.test.mjs'] };
  const noSession = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'x', cwd: c.project, stream: true, autonomous: spec }, () => {});
  assert.equal(noSession.status, 400);
  const ask = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'x', cwd: c.project, stream: true, sessionId: randomUUID(), mode: 'ask', autonomous: spec }, () => {});
  assert.equal(ask.status, 400);
  const noGate = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'x', cwd: c.project, stream: true, sessionId: randomUUID(), autonomous: { objective: 'x', gates: [] } }, () => {});
  assert.equal(noGate.status, 400);
  assert.match(noGate.body.error, /gate is how it knows/);
});

test('P2-12: the session shows each turn and each gate with its proof line (the rule that allowed it, whether its read-back confirmed it); PASSED says done and closes the goal', async () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  const session = { id, turns: [], save: (t) => store.append(id, t), goal: () => store.goal(id), setGoal: (g) => store.setGoal(id, g) };
  store.setGoal(id, { objective: 'make sum add', state: 'active', gates: ['node --test'] });
  const saved = { at: '2026-11-13T00:00:00.000Z', task: 'autonomous turn 1: make sum add', runId: 'r1', state: 'VERIFIED', tokens: 15, steps: [] };
  const a = repl({ session, runTask: async (_p, on) => {
    on({ type: 'autonomous', phase: 'turn', turn: 1, maxTurns: 3 });
    on({ type: 'autonomous', phase: 'turn-end', turn: 1, state: 'VERIFIED', tokens: 15, answer: 'changed sum' });
    on({ type: 'autonomous', phase: 'checks', turn: 1, checks: [{ command: 'node --test', state: 'VERIFIED', ruleId: 'code_files', ruleVersion: 3, exitCode: 0, pass: true, firstLine: 'ok' }] });
    return { status: 200, body: { state: 'PASSED', sessionSaved: true, autonomous: { state: 'PASSED', stoppedBy: null, turns: 1, tokens: 15, elapsedMs: 2000, checks: [{ command: 'node --test', pass: true }], saved: [saved] } } };
  } });
  const out = await a.send('/autonomous', /goal done/);
  assert.match(out, /── turn 1 of at most 3 ──/);
  assert.match(out, /turn 1: VERIFIED · 15 tokens/);
  assert.match(out, /✓ gate +node --test {2}exit 0\n {6}allowed by code_files@3 · read back confirmed/);
  assert.match(out, /✓ goal done: every check passed \(1 turn, 15 tokens, 2 s\)/);
  assert.equal(store.goal(id).state, 'done');
  assert.match(await a.send('/history'), /autonomous turn 1: make sum add/);
  assert.match(await a.send('/autonomous'), /the goal is done/);
  await a.close();
});
