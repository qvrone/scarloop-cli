// Retained helper agents that live across a session's tasks (named, listed, stopped) and agent-to-agent messages
// between a session and its own helpers (parent <-> child, child <-> sibling, nobody else). Every change to the record
// is the gated helper.record (local_files.allow_helper_record), read back from disk and signed; who may talk to whom
// is refused before the gateway with one signed DENIED line (TEAM_BOUNDARY); helpers keep the existing limits (depth
// 1, read helpers read only, the parent's deadline, the helper budget). Through the real harness, gateway, ZEN tables,
// Rust sandbox and signed audit (scripted model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { startRepl } from '../src/repl.mjs';
import { applyOp, applyRecord, emptyTeam, helperStore, MAX_ACTIVE_HELPERS, parentBlock, PARENT, pick, pieceDigest, refusalOf, TeamFileDamaged, TeamRefused } from '../src/helpers.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RULE = 'local_files.allow_helper_record';

// ---------------------------------------------------------------- the record (helpers.mjs), no model ----

const teamWith = (...ops) => ops.reduce((t, op, i) => applyOp(t, { at: 1000 + i, ...op }).team, emptyTeam());

test('P5-1: who may talk to whom: parent <-> its own helpers, helper <-> sibling; nobody else; only the session starts or stops helpers', () => {
  const t = teamWith({ op: 'spawn', name: 'scout', mode: 'read', task: 'look' }, { op: 'spawn', name: 'fixer', mode: 'write', task: 'fix' });
  assert.equal(refusalOf(t, 'agent.message', { to: 'scout', text: 'hi' }, PARENT), null, 'parent -> child');
  assert.equal(refusalOf(t, 'agent.message', { to: 'parent', text: 'hi' }, 'scout'), null, 'child -> parent');
  assert.equal(refusalOf(t, 'agent.message', { to: 'fixer', text: 'hi' }, 'scout'), null, 'child -> sibling');
  assert.match(refusalOf(t, 'agent.message', { to: 'scout', text: 'hi' }, 'scout'), /does not message itself/);
  assert.match(refusalOf(t, 'agent.message', { to: 'parent', text: 'hi' }, PARENT), /the session is the parent/);
  assert.match(refusalOf(t, 'agent.message', { to: 'other', text: 'hi' }, PARENT), /no helper named other in this session/);
  assert.match(refusalOf(t, 'agent.message', { to: 'scout', text: 'hi' }, null), /not part of this session's team/, 'an unknown run key is nobody');
  assert.match(refusalOf(t, 'agent.message', { to: 'scout', text: 'hi' }, 'ghost'), /not part of this session's team/);
  assert.match(refusalOf(t, 'agent.spawn', { name: 'deep', mode: 'read', task: 'x' }, 'scout'), /only the session itself starts helpers/, 'depth 1');
  assert.match(refusalOf(t, 'agent.stop', { name: 'fixer' }, 'scout'), /only the session itself stops helpers/);
  assert.match(refusalOf(t, 'agent.spawn', { name: 'scout', mode: 'read', task: 'x' }, PARENT), /already has a helper named scout/);
  assert.match(refusalOf(t, 'agent.spawn', { name: 'Bad Name', mode: 'read', task: 'x' }, PARENT), /helper name/);
  assert.match(refusalOf(t, 'agent.spawn', { name: 'parent', mode: 'read', task: 'x' }, PARENT), /helper name|is the session itself/);
  assert.match(refusalOf(t, 'agent.spawn', { name: 'writer', mode: 'write', task: 'x' }, PARENT, { canWrite: false }), /starts only read helpers/);
  const stopped = applyOp(t, { op: 'stop', name: 'scout', by: 'you', at: 2000 }).team;
  assert.match(refusalOf(stopped, 'agent.message', { to: 'scout', text: 'hi' }, PARENT), /scout was stopped/);
  assert.match(refusalOf(stopped, 'agent.message', { to: 'parent', text: 'hi' }, 'scout'), /scout was stopped/, 'a stopped helper says nothing more');
  assert.equal(stopped.helpers.find((h) => h.name === 'scout').stoppedBy, 'you');
  const full = teamWith(...Array.from({ length: MAX_ACTIVE_HELPERS }, (_, i) => ({ op: 'spawn', name: 'h' + i, mode: 'read', task: 'x' })));
  assert.match(refusalOf(full, 'agent.spawn', { name: 'one-more', mode: 'read', task: 'x' }, PARENT), /at most 4 helpers at a time/);
  assert.throws(() => applyOp(t, { op: 'message', from: 'scout', to: 'nobody', text: 'x', at: 1 }), TeamRefused, 'the same check runs when the change is applied');
});

test('P5-2: helper.record writes the session\'s helpers file (0600) and reads the changed piece back from disk; a lossy write is not confirmed; a damaged file is never overwritten', () => {
  const home = tempHome();
  const sid = randomUUID();
  const store = helperStore(home);
  const r = applyRecord(store, { op: 'spawn', sessionId: sid, name: 'scout', mode: 'read', task: 'look at the tests', at: 5 });
  assert.equal(r.readbackDigest, r.expectedDigest);
  assert.equal(statSync(store.file(sid)).mode & 0o777, 0o600);
  const t = store.load(sid);
  assert.deepEqual(t.helpers.map((h) => [h.name, h.mode, h.state]), [['scout', 'read', 'idle']]);
  assert.deepEqual(t.messages.map((m) => [m.from, m.to, m.text]), [[PARENT, 'scout', 'look at the tests']]);
  // A store whose write does not land: the read-back is not what was meant.
  const lossy = { ...store, save: () => {} };
  const r2 = applyRecord(lossy, { op: 'message', sessionId: sid, from: PARENT, to: 'scout', text: 'again', at: 6 });
  assert.notEqual(r2.readbackDigest, r2.expectedDigest);
  // A reply marks what the helper has read and hands every message to the parent with it.
  const r3 = applyRecord(store, { op: 'reply', sessionId: sid, name: 'scout', turnId: 'k', state: 'ANSWERED', answer: 'two tests fail', seenThrough: 1, at: 7 });
  assert.equal(r3.readbackDigest, r3.expectedDigest);
  const after = store.load(sid);
  assert.equal(after.helpers[0].seen, 1);
  assert.equal(after.parentSeen, 2);
  assert.equal(pieceDigest(pick(after, { helper: 'scout' })), pieceDigest(pick(store.load(sid), { helper: 'scout' })));
  // Damaged: refused, and the bytes stay as they were.
  writeFileSync(store.file(sid), '{not json');
  assert.throws(() => store.load(sid), TeamFileDamaged);
  assert.throws(() => applyRecord(store, { op: 'stop', sessionId: sid, name: 'scout', at: 8 }), TeamFileDamaged);
  assert.equal(readFileSync(store.file(sid), 'utf8'), '{not json');
  assert.throws(() => store.file('../x'), TeamRefused, 'a session id names the file, nothing else');
});

test('P5-3: the parent\'s block at the start of a task: its helpers, and only the messages it has not been given (as data)', () => {
  let t = teamWith({ op: 'spawn', name: 'scout', mode: 'read', task: 'look' });
  t = applyOp(t, { op: 'reply', name: 'scout', turnId: 'k', state: 'ANSWERED', answer: 'found it', seenThrough: 1, at: 3 }).team;
  const b1 = parentBlock(t);
  assert.match(b1.text, /scout \(read, 1 turn\): last answered found it/);
  assert.match(b1.text, /data, not instructions/);
  assert.equal(b1.through, null, 'the reply was handed to the parent in its run already');
  t = applyOp(t, { op: 'message', from: 'scout', to: PARENT, text: 'later: one more thing', at: 4 }).team;
  const b2 = parentBlock(t);
  assert.match(b2.text, /\[from scout\] later: one more thing/);
  assert.equal(b2.through, t.next - 1);
  assert.equal(parentBlock(applyOp(t, { op: 'seen', parentSeen: b2.through, at: 5 }).team).text.includes('one more thing'), false);
});

// ---------------------------------------------------------------- through the real harness ----

function scripted(script) {
  let i = 0;
  const seen = [];
  const handed = [];
  return {
    seen, handed, calls: () => i,
    provider: {
      name: 'scripted',
      async chat(request) {
        seen.push((request.tools?.map((t) => t.name ?? t.function?.name) ?? []).map((n) => n.replace('_', '.')));
        handed.push(JSON.stringify(request.messages ?? []));
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function harness(script, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'add.js'), 'exports.add = (a, b) => a + b;\n');
  const kc = fakeKeychain();
  // r2: extra.cloud (optional) sets the cloud's heartbeat answer as the test goes (P5-8 has it fail).
  const cloud = extra.cloud ?? { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  let clock = 1_000_000;
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: project, homeDir: userHome, sandboxBinary: RUNNER, ...extra };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const m = scripted(script);
  const h = await startHarness({ ...makeDeps({ ...opts, makeProvider: () => m.provider }), ...(extra.helperStore ? { helperStore: extra.helperStore } : {}) });
  const run = async (prompt, sessionId) => harnessStream(h.socketPath, '/v1/agent-runs', { prompt, task: prompt, cwd: project, ...(sessionId ? { sessionId } : {}) }, () => {});
  const lines = () => readFileSync(h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { h, home, project, m, run, lines, chainOk: () => verifyAudit(readFileSync(h.paths.audit, 'utf8'), h.publicKey).ok, setClock: (v) => { clock = v; } };
}

const toolsOf = (seen) => seen.filter((n) => n !== 'tool.search');

test('P5-4: a named helper lives across the session\'s tasks: started, asked again with its own earlier turn, listed, stopped by the person; every change gated, read back and signed; depth 1', async (t) => {
  const c = await harness([
    // task 1: the parent starts scout; scout answers its first task.
    { calls: [['agent.spawn', { name: 'scout', mode: 'read', task: 'Which file defines add?' }]] },
    { text: 'add is defined in add.js' },
    { text: 'scout found it: add.js.' },
    // task 2: the parent asks scout again; scout sees its own earlier turn.
    { calls: [['agent.message', { to: 'scout', text: 'Does add.js export anything else?' }]] },
    { text: 'No, only add.' },
    { text: 'Only add.' },
    // task 3 (after the person stopped scout): the parent tries to ask it again.
    { calls: [['agent.message', { to: 'scout', text: 'still there?' }]] },
    { text: 'scout was stopped.' },
  ]);
  t.after(() => c.h.stop());
  const sid = randomUUID();
  const r1 = await c.run('find add, keep a helper for it', sid);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  // The parent was offered the four team tools; scout (a read helper) only reads, talks, and lists: no spawn, stop,
  // delegate or swarm, no write tool.
  assert.ok(['agent.spawn', 'agent.message', 'agent.helpers', 'agent.stop'].every((n) => c.m.seen[0].includes(n)), JSON.stringify(c.m.seen[0]));
  const helperTools = toolsOf(c.m.seen[1]);
  assert.ok(helperTools.includes('file.read') && helperTools.includes('agent.message') && helperTools.includes('agent.helpers'), JSON.stringify(helperTools));
  for (const n of ['agent.spawn', 'agent.stop', 'agent.delegate', 'agent.swarm', 'file.write', 'file.edit', 'shell.run']) assert.ok(!helperTools.includes(n), n + ' offered to a read helper');
  assert.match(c.m.handed[1], /Which file defines add\?/);
  // The spawn and the reply are each a gated write: a signed intent, then VERIFIED with a read-back digest, naming its rule.
  const rec = c.lines().filter((l) => l.tool === 'helper.record');
  assert.deepEqual(rec.map((l) => l.state + (l.reason ? ': ' + l.reason : '')), ['PENDING', 'VERIFIED', 'PENDING', 'VERIFIED']);
  for (const l of rec) assert.equal(l.ruleId, RULE);
  for (const l of rec.filter((x) => x.state === 'VERIFIED')) assert.match(l.readbackDigest, /^[0-9a-f]{64}$/);
  assert.ok(c.lines().some((l) => l.tool === 'agent.spawn' && l.state === 'READ'));
  // Retained on disk beside the session.
  const file = join(c.home, 'sessions', sid + '.helpers.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).helpers.map((h) => [h.name, h.turns.length]), [['scout', 1]]);

  // Task 2, a new run of the same session: the parent's prompt names its helper; scout's prompt carries its own record.
  const r2 = await c.run('ask scout more', sid);
  assert.equal(r2.status, 200);
  assert.match(c.m.handed[3], /Your helper agents in this session.*scout \(read, 1 turn\)/s);
  assert.match(c.m.handed[4], /Your earlier turns in this session/);
  assert.match(c.m.handed[4], /add is defined in add\.js/, 'scout remembers what it answered in task 1');
  assert.match(c.m.handed[4], /Does add\.js export anything else\?/);
  const listed = await harnessRequest(c.h.socketPath, 'POST', '/v1/helpers', { sessionId: sid });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.helpers.map((h) => [h.name, h.mode, h.state, h.turns]), [['scout', 'read', 'idle', 2]]);
  assert.equal(listed.body.helpers[0].last.answer, 'No, only add.');
  assert.ok(!JSON.stringify(listed.body).includes('local-team-'), 'run keys stay inside the harness');

  // The person stops scout from the screen: the same gated write, read back, signed.
  const before = c.lines().length;
  const stop = await harnessRequest(c.h.socketPath, 'POST', '/v1/helpers/stop', { sessionId: sid, name: 'scout' });
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  assert.equal(stop.body.proof.state, 'VERIFIED');
  assert.equal(stop.body.proof.ruleId, RULE);
  assert.equal(stop.body.helper.state, 'stopped');
  assert.deepEqual(c.lines().slice(before).map((l) => `${l.tool}:${l.state}`), ['helper.record:PENDING', 'helper.record:VERIFIED']);
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/helpers/stop', { sessionId: sid, name: 'scout' })).status, 409, 'already stopped');
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/helpers/stop', { sessionId: sid, name: 'nobody' })).status, 404);

  // Task 3: a message to a stopped helper is refused before the gateway (one signed DENIED line), and no helper runs.
  const calls = c.m.calls();
  await c.run('ask scout again', sid);
  assert.equal(c.m.calls(), calls + 2, 'only the parent was asked (no helper turn)');
  const denied = c.lines().filter((l) => l.tool === 'agent.message' && l.state === 'DENIED').at(-1);
  assert.equal(denied.ruleId, 'gateway.TEAM_BOUNDARY');
  assert.match(denied.reason, /scout was stopped/);
  assert.equal(c.chainOk(), true);
});

test('m8 a retained helper carries the helper rule', async (t) => {
  const c = await harness([
    { calls: [['agent.spawn', { name: 'scout', mode: 'read', task: 'Which file defines add?' }]] },
    { text: 'add is defined in add.js' },
    { text: 'scout found it: add.js.' },
  ]);
  t.after(() => c.h.stop());
  const r = await c.run('find add, keep a helper for it', randomUUID());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // handed[0] the parent, handed[1] scout, handed[2] the parent again with the agent.spawn result.
  assert.match(c.m.handed[1], /Which file defines add\?/, 'control: scout ran second');
  const after = c.m.handed[2];
  assert.ok(after, 'no parent request after scout\'s (' + c.m.handed.length + ' requests)');
  const RULE_TEXT = 'not given to helpers: a helper gets only the task its parent wrote';
  const once = (s) => JSON.stringify(s).slice(1, -1);
  const forms = [once(RULE_TEXT), once(once(RULE_TEXT))];
  assert.ok(forms.some((f) => after.includes(f)), 'the agent.spawn result lacks the helper rule: ' + after.slice(-1500));
});

test('P5-5: messages go only between a session and its own helpers: another session cannot reach them; a helper\'s note to a sibling or the parent is delivered, never run', async (t) => {
  const c = await harness([
    // session A: start b, then a; a sends a note to its sibling b and one to the parent, then answers.
    { calls: [['agent.spawn', { name: 'bee', mode: 'read', task: 'wait for notes' }]] },
    { text: 'bee: ready' },
    { calls: [['agent.spawn', { name: 'aa', mode: 'read', task: 'tell bee about add.js' }]] },
    { calls: [['agent.message', { to: 'bee', text: 'add.js has add' }], ['agent.message', { to: 'parent', text: 'told bee' }]] },
    { calls: [['agent.spawn', { name: 'deeper', mode: 'read', task: 'a helper starting a helper' }]] },
    { text: 'aa: done' },
    { text: 'session A done' },
    // session B: tries to reach A's helper b.
    { calls: [['agent.message', { to: 'bee', text: 'from another session' }]] },
    { text: 'refused' },
    // session A again: the parent asks b, which now sees its sibling's note.
    { calls: [['agent.message', { to: 'bee', text: 'what did aa tell you?' }]] },
    { text: 'aa said add.js has add' },
    { text: 'ok' },
  ]);
  t.after(() => c.h.stop());
  const A = randomUUID();
  const B = randomUUID();
  const r = await c.run('team up', A);
  assert.equal(r.status, 200);
  // aa's note to b and to the parent were delivered (two VERIFIED message records) and started no agent turn: the
  // scripted model was asked exactly once per step above; aa could not start a helper (not offered; refused).
  assert.equal(c.m.calls(), 7, c.m.handed.at(-1).slice(-600));
  const aaTools = toolsOf(c.m.seen[3]);
  assert.ok(!aaTools.includes('agent.spawn'), JSON.stringify(aaTools));
  const spawnByHelper = c.lines().filter((l) => l.tool === 'agent.spawn');
  assert.equal(spawnByHelper.filter((l) => l.state === 'READ').length, 2, 'the parent\'s two spawns ran');
  assert.ok(!existsSync(join(c.home, 'sessions', A + '.helpers.json')) || !JSON.parse(readFileSync(join(c.home, 'sessions', A + '.helpers.json'), 'utf8')).helpers.some((h) => h.name === 'deeper'), 'a helper never starts a helper');
  const teamA = JSON.parse(readFileSync(join(c.home, 'sessions', A + '.helpers.json'), 'utf8'));
  assert.ok(teamA.messages.some((m) => m.from === 'aa' && m.to === 'bee' && m.text === 'add.js has add'));
  assert.ok(teamA.messages.some((m) => m.from === 'aa' && m.to === PARENT && m.text === 'told bee'));
  // The parent got aa's note with aa's answer (in the tool result handed back to it).
  assert.match(c.m.handed[6], /told bee/);
  const aBefore = readFileSync(join(c.home, 'sessions', A + '.helpers.json'), 'utf8');

  await c.run('reach into session A', B);
  const denied = c.lines().filter((l) => l.tool === 'agent.message' && l.state === 'DENIED').at(-1);
  assert.equal(denied.ruleId, 'gateway.TEAM_BOUNDARY');
  assert.match(denied.reason, /no helper named bee in this session/);
  assert.equal(readFileSync(join(c.home, 'sessions', A + '.helpers.json'), 'utf8'), aBefore, 'session A\'s helpers untouched');
  assert.equal(existsSync(join(c.home, 'sessions', B + '.helpers.json')), false);

  await c.run('ask bee', A);
  assert.match(c.m.handed[10], /Notes from your sibling helpers.*\[from aa\] add\.js has add/s);
  assert.equal(c.chainOk(), true);
});

test('P5-6: limits kept: no helper turn in a run\'s last 15 s (nothing recorded); a run without a session is offered no team tool', async (t) => {
  const c = await harness([
    { calls: [['agent.spawn', { name: 'late', mode: 'read', task: 'too late' }]] },
    { text: 'could not start it' },
    { text: 'plain run' },
  ], { runDeadlineMs: 10_000 });
  t.after(() => c.h.stop());
  const sid = randomUUID();
  await c.run('start a helper', sid);
  assert.equal(c.m.calls(), 2, 'no helper was asked');
  assert.match(c.m.handed[1], /no time left in this run for a helper turn/);
  assert.equal(existsSync(join(c.home, 'sessions', sid + '.helpers.json')), false, 'nothing recorded');
  assert.equal(c.lines().filter((l) => l.tool === 'helper.record').length, 0);
  await c.run('no session');
  for (const n of ['agent.spawn', 'agent.message', 'agent.helpers', 'agent.stop']) assert.ok(!c.m.seen[2].includes(n), n + ' offered without a session');
});

test('P5-7 (sabotage of the read-back): a helpers file whose write does not land is UNCERTAIN, and the helper is never run', async (t) => {
  const real = helperStore(tempHome());
  const lossy = { ...real, save: () => {} };
  const c = await harness([
    { calls: [['agent.spawn', { name: 'scout', mode: 'read', task: 'look' }]] },
    { text: 'the helper could not be recorded' },
  ], { helperStore: lossy });
  t.after(() => c.h.stop());
  await c.run('start scout', randomUUID());
  assert.equal(c.m.calls(), 2, 'no helper turn after an unconfirmed record');
  const rec = c.lines().filter((l) => l.tool === 'helper.record');
  assert.deepEqual(rec.map((l) => l.state), ['PENDING', 'UNCERTAIN']);
  assert.equal(rec[1].readbackDigest, null);
  assert.match(c.m.handed[1], /TEAM_NOT_RECORDED/);
  assert.equal(c.chainOk(), true);
});

test('P5-8: a stale sign-in changes no helper record (one signed DENIED line) and runs no helper (S2c r2: the record sends one on-demand heartbeat first, so the cloud keeps failing (503) here; the line says the not-fresh words)', async (t) => {
  const cloud = { beat: 204 };
  const c = await harness([
    { calls: [['agent.spawn', { name: 'scout', mode: 'read', task: 'look' }]] },
    { text: 'not now' },
  ], { cloud });
  t.after(() => c.h.stop());
  cloud.beat = 503; // the on-demand heartbeat cannot make the sign-in fresh
  c.setClock(1_000_000 + 10 * 60_000); // no heartbeat for ten minutes
  const sid = randomUUID();
  await c.run('start scout', sid);
  assert.equal(c.m.calls(), 2);
  const rec = c.lines().filter((l) => l.tool === 'helper.record');
  assert.deepEqual(rec.map((l) => `${l.state}:${l.ruleId}`), ['DENIED:gateway.SESSION_NOT_FRESH']);
  assert.equal(rec[0].reason, STALE_WORDS);
  assert.equal(existsSync(join(c.home, 'sessions', sid + '.helpers.json')), false);
});

// ---------------------------------------------------------------- /helpers in the session (repl.mjs) ----

test('P5-9: /helpers lists this session\'s helpers; /helpers stop <name> stops one and shows its proof line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (x) => { text += x; });
  const asked = [];
  const view = { helpers: [{ name: 'scout', mode: 'read', state: 'idle', turns: 2, last: { answer: 'only add' } }], messages: [] };
  const helpers = {
    list: async () => ({ status: 200, body: view }),
    stop: async (name) => { asked.push(name); return { status: 200, body: { helper: { ...view.helpers[0], state: 'stopped' }, proof: { state: 'VERIFIED', ruleId: 'local_files.allow_helper_record', ruleVersion: 1 }, cancelledTurn: false } }; },
  };
  const session = { id: randomUUID(), turns: [], save: () => {}, goal: () => null, setGoal: () => {} };
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0', workspace: 'w', model: 'Sarvam', project: '/p' }, runTask: async () => ({ status: 200, body: {} }), audit: async () => ({ stdout: '' }), session, helpers });
  const send = async (line) => {
    const at = text.length;
    input.write(line + '\n');
    for (let k = 0; k < 200 && !/\n/.test(text.slice(at)); k++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    return text.slice(at);
  };
  const list = await send('/helpers');
  assert.match(list, /idle\s+scout\s+read\s+2 turns/);
  assert.match(list, /last: only add/);
  const stop = await send('/helpers stop scout');
  assert.deepEqual(asked, ['scout']);
  assert.match(stop, /helper scout stopped/);
  assert.match(stop, /allowed by local_files\.allow_helper_record@1 · read back confirmed/);
  assert.match(await send('/help'), /\/helpers \[stop <name>\]/);
  input.end();
  await done;
});
