// A write never lands on a sign-in that is not fresh, checked AT LANDING (freshNow), with the new words, a 401 rule of
// three in a row, no run-start latch, and an autonomous loop that waits instead of stopping. Written BEFORE the code:
// most rows fail on today's harness.
//
// Rows (one test each):
//   R1-words-stale               a stale mid-run write: the step reason and the model's next request hold the stale words exactly
//   R1-tools-classes             shell.run (a command that only looks), file.edit, file.patch are refused with the stale words; file.read reads
//   R1-in-a-row                  from the 3rd refusal in a row the reason adds the in-a-row sentence; a landed write resets the count
//   R1-start-stale               a run that STARTS stale is still offered file.write; once fresh the write lands
//   R1-lid-open                  a run that starts stale, cloud back without beatNow: the guard's own heartbeat makes it fresh
//   R1-401-once                  one 401 makes the sign-in stale (a write is refused); the resend succeeds: READY, writes land, nothing stops
//   R1-401-streak-resets         401, 204, then 401, 401 (each resend takes the next answer): a 204 restarts the streak, so
//                                the device is not signed out and the live run is not cancelled
//   R1-401-thrice                three 401s in a row: every live streamed run ends CANCELLED with the signed-out words; the harness stops
//   R1-401-during-write          a write that passed before the 401s is recorded VERIFIED; the next write is refused (order of lines)
//   R1-no-checkpoint-for-refused a yes after the sign-in went stale leaves no restore point for that file
//   R1-no-checkpoint-existing    a refused change to an EXISTING file (README.md) leaves no restore point for it
//   R1-autonomous-waits          runAutonomous waits (one 'waiting' event) instead of stopping; a time limit still stops it
//
// Scratch harnesses only (the harness() of test/fresh-writes.test.mjs): a temp home, a fake keychain, a scripted fetch
// whose /heartbeat answers cloud.beat, a clock moved by tick(ms), a scripted provider (zero model). The words are
// literal sentences here, never imported constants.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { checkpointStore } from '../src/checkpoints.mjs';
import { runAutonomous } from '../src/autonomous.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const RULE = 'gateway.SESSION_NOT_FRESH';

const STALE_WORDS = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
const SIGNED_OUT_WORDS = 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.';
// The in-a-row sentence is now said from the 3rd refusal on (it was 'This is the third write refused in a row: ...'),
// and a refused command (shell.run, db.scratch_test) has its own words.
const REFUSED_IN_A_ROW_WORDS = 'Three or more writes were refused in a row: stop trying to write, and tell the person what is not done.';
const IN_A_ROW = STALE_WORDS + ' ' + REFUSED_IN_A_ROW_WORDS;
const STALE_COMMAND_WORDS = 'your sign-in is not fresh, so nothing was run or written. Use file.read, file.search or code.search to look; commands do not run until the sign-in is fresh. If this computer is offline, that happens by itself when it is back; if it stays like this, run `scarloop login`.';
// Every resend sleep yields to timers (a macrotask), so a bounded wait (within) can still fire.
const YIELD_SLEEP = () => new Promise((r) => setImmediate(r));

// A scratch harness (fresh-writes.test.mjs), plus: c.tools keeps the tool names each provider request offered.
async function harness(script, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'hello\n');
  // cloud.queue: answers given one per heartbeat request, in order, before cloud.beat; cloud.seen keeps every status
  // answered.
  const cloud = { beat: 204, queue: [], seen: [] };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }],
    [/\/heartbeat$/, () => {
      const status = cloud.queue.length ? cloud.queue.shift() : cloud.beat;
      cloud.seen?.push(status);
      return { status };
    }],
  ]);
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary: extra.sandboxBinary ?? null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const c = { h: null, proj, home, cloud, requests: [], tools: [], beats: [], tick: (ms) => { clock += ms; } };
  let i = 0;
  const provider = { name: 's', async chat(req) {
    c.requests.push(JSON.stringify(req?.messages ?? []));
    c.tools.push((req?.tools ?? []).map((t) => t?.name));
    const at = Math.min(i++, script.length - 1);
    const raw = script[at];
    const step = typeof raw === 'function' ? await raw(c, req) : raw;
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: step.usage ?? USAGE, model: 's' };
  } };
  const { sandboxBinary: _s, ...depsExtra } = extra;
  const deps = Object.assign(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000 }), depsExtra);
  c.h = await startHarness(deps);
  return c;
}

const goStale = async (c) => { c.cloud.beat = 503; c.tick(100_000); c.beats.push(await c.h.beatNow()); };
const goFresh = async (c) => { c.cloud.beat = 204; c.beats.push(await c.h.beatNow()); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// A wait for something the harness should do, bounded: a code that never does it fails this row with `what`, never by
// the runner's timeout (a timeout is not a red). The timer is cleared when the promise settles.
const within = (p, ms, what) => {
  let timer = null;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' (not within ' + ms + ' ms)')), ms); });
  return Promise.race([Promise.resolve(p), limit]).finally(() => clearTimeout(timer));
};
const until = async (cond, ms = 2000) => { for (let n = 0; n < ms / 5 && !cond(); n++) await pause(5); return cond(); };

async function run(c, body, onAsk) {
  const events = [];
  let token = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'p', task: 'p', cwd: c.proj, entry: 'acp-server', ...body }, (e) => {
    events.push(e);
    if (e.type === 'run') token = e.cancelToken;
    if (e.type === 'ask' && onAsk) onAsk(e, token);
  }, 30_000);
  return { status: r.status, body: r.body, events };
}

const answer = (c, e, token, allow) => harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow });
const write = (path, content = path + '\n') => ['file.write', { path, content }];
const read = (path = 'README.md') => ['file.read', { path }];
const auditLines = (c) => readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const deniedFresh = (c, tool = 'file.write') => auditLines(c).filter((l) => l.tool === tool && l.state === 'DENIED' && l.ruleId === RULE);
const steps = (r, tool, state) => r.events.filter((e) => e.type === 'step' && e.tool === tool && (!state || e.state === state));
const stepOf = (r, label, state = 'DENIED') => r.events.filter((e) => e.type === 'step' && e.tool === 'file.write' && e.label === label && e.state === state);
const show = (r) => JSON.stringify({ status: r.status, state: r.body?.state, stoppedBy: r.body?.stoppedBy, events: r.events.map((e) => e.type + (e.state ? ':' + e.state : '') + (e.ruleId ? ':' + e.ruleId : '') + (e.label ? ':' + e.label : '')) });
const lineShow = (c) => JSON.stringify(auditLines(c).map((l) => l.tool + ':' + l.state + ':' + l.ruleId));

// deps.sleep the test controls: every sleep is held until release(); after it, sleeps resolve at once.
function heldSleep() {
  const held = [];
  let released = false;
  return {
    held,
    sleep: () => (released ? Promise.resolve() : new Promise((r) => held.push(r))),
    release: () => { released = true; for (const r of held.splice(0)) r(); },
  };
}

test('R1-words-stale: a stale mid-run write is refused with the stale words; the model reads them exactly', async (t) => {
  const c = await harness([
    { calls: [read()] },
    async (cc) => { await goStale(cc); return { calls: [write('x.txt')] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(existsSync(join(c.proj, 'x.txt')), false);
  const denied = steps(r, 'file.write', 'DENIED');
  assert.equal(denied.length, 1, show(r));
  assert.equal(denied[0].ruleId, RULE);
  assert.equal(denied[0].reason, STALE_WORDS);
  assert.equal(deniedFresh(c).length, 1, 'one signed DENIED line: ' + lineShow(c));
  assert.equal(deniedFresh(c)[0].reason, STALE_WORDS);
  assert.ok(c.requests[2]?.includes(STALE_WORDS), 'the model reads the stale words: ' + String(c.requests[2]).slice(-600));
});

test('R1-tools-classes: shell.run (only looks), file.edit and file.patch are refused with the stale words (shell.run: the command words, review round 2); file.read reads', async (t) => {
  // A landed write between the two stale stretches keeps every refusal below the in-a-row count (R1-in-a-row).
  const c = await harness([
    { calls: [read()] },
    async (cc) => { await goStale(cc); return { calls: [['shell.run', { command: 'ls' }], ['file.edit', { path: 'README.md', old_string: 'hello', new_string: 'bye' }], read()] }; },
    async (cc) => { await goFresh(cc); return { calls: [write('ok.txt')] }; },
    async (cc) => { await goStale(cc); return { calls: [['file.patch', { patch: '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-hello\n+patched\n' }]] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE', 'READY', 'STALE']);
  for (const tool of ['shell.run', 'file.edit', 'file.patch']) {
    // A refused command says STALE_COMMAND_WORDS (the guard is called with the tool name).
    const words = tool === 'shell.run' ? STALE_COMMAND_WORDS : STALE_WORDS;
    const d = steps(r, tool, 'DENIED');
    assert.equal(d.length, 1, tool + ': ' + show(r));
    assert.equal(d[0].ruleId, RULE, tool);
    assert.equal(d[0].reason, words, tool);
    const lines = deniedFresh(c, tool);
    assert.equal(lines.length, 1, tool + ': one signed DENIED line: ' + lineShow(c));
    assert.equal(lines[0].reason, words, tool);
  }
  assert.equal(readFileSync(join(c.proj, 'README.md'), 'utf8'), 'hello\n', 'the project is unchanged');
  assert.equal(existsSync(join(c.proj, 'ok.txt')), true, 'the write while fresh landed');
  assert.equal(steps(r, 'file.read', 'READ').length, 2, 'file.read reads while stale: ' + show(r));
});

test('R1-in-a-row: from the 3rd refusal in a row the reason adds the in-a-row sentence; a landed write resets the count', async (t) => {
  // One write per model turn, so the order of the refusals is the order of the turns.
  const c = await harness([
    async (cc) => { await goStale(cc); return { calls: [write('w1.txt')] }; },
    { calls: [write('w2.txt')] },
    { calls: [write('w3.txt')] },
    { calls: [write('w4.txt')] },
    async (cc) => { await goFresh(cc); return { calls: [write('ok.txt')] }; },
    async (cc) => { await goStale(cc); return { calls: [write('w5.txt')] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE', 'READY', 'STALE']);
  const reasonOf = (label) => {
    const d = stepOf(r, label);
    assert.equal(d.length, 1, label + ': ' + show(r));
    assert.equal(d[0].ruleId, RULE, label);
    return d[0].reason;
  };
  assert.equal(reasonOf('w1.txt'), STALE_WORDS, '1st');
  assert.equal(reasonOf('w2.txt'), STALE_WORDS, '2nd');
  assert.equal(reasonOf('w3.txt'), IN_A_ROW, '3rd');
  assert.equal(reasonOf('w4.txt'), IN_A_ROW, '4th');
  assert.equal(existsSync(join(c.proj, 'ok.txt')), true, 'fresh again: the write lands');
  assert.equal(reasonOf('w5.txt'), STALE_WORDS, 'a later refusal starts again without the extra sentence');
  for (const f of ['w1.txt', 'w2.txt', 'w3.txt', 'w4.txt', 'w5.txt']) assert.equal(existsSync(join(c.proj, f)), false, f);
  // The signed lines hold the same words.
  const reasons = deniedFresh(c).map((l) => l.reason);
  assert.deepEqual(reasons, [STALE_WORDS, STALE_WORDS, IN_A_ROW, IN_A_ROW, STALE_WORDS], lineShow(c));
  assert.ok(c.requests[3]?.includes(IN_A_ROW), 'the model reads the in-a-row sentence after the 3rd refusal');
});

test('R1-start-stale: a run that starts stale is offered file.write; once fresh the write lands', async (t) => {
  const c = await harness([
    { calls: [read()] },
    async (cc) => { await goFresh(cc); return { calls: [write('s.txt')] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  await goStale(c);
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE', 'READY']);
  assert.ok(c.tools[0]?.includes('file.write'), 'no run-start latch: the first request offers file.write: ' + JSON.stringify(c.tools[0]));
  assert.equal(existsSync(join(c.proj, 's.txt')), true, 'the write lands once fresh: ' + show(r));
  assert.equal(deniedFresh(c).length, 0, lineShow(c));
  assert.equal(r.status, 200, show(r));
  assert.ok('writable' in (r.body ?? {}), '`writable` stays in the result body');
});

test('R1-lid-open: a run that starts stale writes once the cloud answers, without beatNow (the guard\'s own heartbeat)', async (t) => {
  const c = await harness([
    { calls: [write('lid.txt')] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  await goStale(c);
  c.cloud.beat = 204; // the computer is back online; nobody calls beatNow
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(existsSync(join(c.proj, 'lid.txt')), true, 'the write lands in the same run: ' + show(r));
  assert.equal(deniedFresh(c).length, 0, lineShow(c));
  assert.equal(c.h.status().name, 'READY');
});

test('R1-401-once: one 401 makes the sign-in stale; the resend succeeds: READY, the next write lands, nothing stops', async (t) => {
  const s = heldSleep();
  let beat = null;
  let heldSeen = false;
  let staleSeen = null;
  let settled = null;
  const c = await harness([
    { calls: [read()] },
    async (cc) => {
      // Exactly one 401 from a finite queue; the resend (held below) gets cloud.beat.
      cc.cloud.seen = [];
      cc.cloud.queue = [401];
      cc.cloud.beat = 503;
      beat = cc.h.beatNow();
      beat.catch(() => {});
      heldSeen = await until(() => s.held.length >= 1);
      staleSeen = cc.h.status().name;
      return { calls: [write('held.txt')] }; // made while the resend is held
    },
    async (cc) => {
      cc.cloud.beat = 204;
      s.release();
      // Inside the provider a rejection would end the run on its own error; the message becomes `settled` instead, so
      // the assertion below fails with it.
      settled = await within(beat, 5000, 'the resend after one 401 was not answered').catch((e) => e.message);
      return { calls: [write('after.txt')] };
    },
    { text: 'done' },
  ], { sleep: s.sleep, heartbeatRetryMs: 0, freshRetryTimeoutMs: 100 });
  t.after(async () => { s.release(); await c.h.stop(); });
  const r = await within(run(c, { mode: 'auto' }), 10_000, 'the run did not end after one 401 and a resend answered 204');
  assert.ok(heldSeen, 'the resend after the first 401 waits on deps.sleep');
  assert.notEqual(staleSeen, 'READY', 'after one 401 the sign-in is not fresh');
  assert.notEqual(staleSeen, 'SIGNED_OUT', 'one 401 does not sign out');
  assert.equal(existsSync(join(c.proj, 'held.txt')), false, 'a write while the resend is held lands nothing');
  const d = stepOf(r, 'held.txt');
  assert.equal(d.length, 1, show(r));
  assert.equal(d[0].ruleId, RULE);
  assert.equal(d[0].reason, STALE_WORDS);
  assert.equal(settled, 'READY', 'the resend was answered 204');
  assert.deepEqual(c.cloud.seen, [401, 204], 'one 401, then the resend answered 204: ' + JSON.stringify(c.cloud.seen));
  assert.equal(existsSync(join(c.proj, 'after.txt')), true, 'the next write lands: ' + show(r));
  assert.equal(r.status, 200, show(r));
  assert.notEqual(r.body?.state, 'CANCELLED', 'the run is not cancelled: ' + show(r));
  assert.equal(r.body?.stoppedBy ?? null, null);
  assert.equal(c.h.status().name, 'READY');
  const health = await within(harnessRequest(c.h.socketPath, 'GET', '/v1/health'), 5000, 'the harness did not answer /v1/health after one 401');
  assert.equal(health.status, 200, 'the harness keeps running');
});

test('R1-401-streak-resets: 401, 204, then 401, 401: the 204 restarts the streak, so the device is not signed out and the run is not cancelled', async (t) => {
  // heartbeatRetryMs 0 and an immediate sleep: every resend after a 401 is sent at once and takes the next queued answer.
  // Beat 1: 401, resend 204 (READY; the streak restarts). Beat 2: 401, resend 401, resend 204 (READY). A streak that does
  // not restart after the 204 reads 401, 401, 401 in a row at beat 2's second answer and signs out.
  // The beats are made inside a provider step of a live streamed run, never awaited unbounded there: on a sign-out
  // beatNow awaits stop(5), which awaits this very run.
  let first = null;
  let second = null;
  let stateAfter = null;
  const c = await harness([
    { calls: [read()] },
    async (cc) => {
      cc.cloud.beat = 204;
      cc.cloud.seen = [];
      cc.cloud.queue = [401, 204];
      const b1 = cc.h.beatNow();
      b1.catch(() => {});
      first = await within(b1, 5000, 'the beat answered 401 then 204 did not settle').catch((e) => e.message);
      cc.cloud.queue = [401, 401];
      const b2 = cc.h.beatNow();
      b2.catch(() => {});
      second = await within(b2, 5000, 'the beat answered 401, 401, then 204 did not settle (signed out?)').catch((e) => e.message);
      stateAfter = cc.h.status().name;
      return { calls: [write('after.txt')] };
    },
    { text: 'done' },
  ], { sleep: YIELD_SLEEP, heartbeatRetryMs: 0 });
  t.after(() => c.h.stop());
  const r = await within(run(c, { mode: 'auto' }), 10_000, 'the run did not end after 401, 204, 401, 401');
  assert.deepEqual(c.cloud.seen.slice(0, 5), [401, 204, 401, 401, 204], 'each resend took the next answer: ' + JSON.stringify(c.cloud.seen));
  assert.equal(first, 'READY', 'beat 1: 401 then 204');
  assert.equal(second, 'READY', 'beat 2: the streak restarted after the 204, so 401, 401 is two in a row, not four');
  assert.notEqual(stateAfter, 'SIGNED_OUT', 'not signed out after 401, 204, 401, 401');
  assert.equal(stateAfter, 'READY');
  assert.notEqual(r.body?.state, 'CANCELLED', 'the live run is not cancelled: ' + show(r));
  assert.equal(r.body?.stoppedBy ?? null, null, show(r));
  assert.equal(r.status, 200, show(r));
  assert.equal(existsSync(join(c.proj, 'after.txt')), true, 'the next write lands: ' + show(r));
  assert.equal(c.h.status().name, 'READY');
  const health = await within(harnessRequest(c.h.socketPath, 'GET', '/v1/health'), 5000, 'the harness did not answer /v1/health');
  assert.equal(health.status, 200, 'the harness keeps running');
});

test('R1-401-thrice: three 401s in a row cancel every live streamed run with the signed-out words; the harness stops', async (t) => {
  // Runs are serialized (one agent run at a time), so only run A can be held at an ask; run B is live (streamed, in
  // liveRuns, its `run` event sent) and waits its turn behind A. Both must end CANCELLED by the sign-out.
  const c = await harness([{ calls: [write('a.txt')] }, { calls: [write('b.txt')] }, { text: 'done' }], { sleep: YIELD_SLEEP, heartbeatRetryMs: 0 });
  t.after(() => c.h.stop());
  let beat = null;
  let bRun = null;
  const bEvents = [];
  let fired = null;
  const a = run(c, { mode: 'ask' }, (e) => {
    if (fired) return;
    fired = (async () => {
      let bStarted = false;
      bRun = harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'p', task: 'p', cwd: c.proj, entry: 'acp-server', mode: 'ask' }, (ev) => {
        bEvents.push(ev);
        if (ev.type === 'run') bStarted = true;
      }, 30_000);
      await until(() => bStarted);
      // At most 12 answers of 401, then 503.
      c.cloud.seen = [];
      c.cloud.queue = Array(12).fill(401);
      c.cloud.beat = 503;
      beat = c.h.beatNow();
      beat.catch(() => {});
    })();
    fired.catch(() => {});
  });
  const rA = await within(a, 10_000, 'run A did not end after three 401s in a row');
  await within(fired, 5000, 'run B did not start while run A was held at an ask');
  assert.ok(bRun, 'run A was held at an ask: ' + show(rA));
  const rB = await within(bRun, 10_000, 'run B did not end after three 401s in a row');
  assert.equal(await within(beat, 10_000, 'the heartbeat did not settle after three 401s in a row'), 'SIGNED_OUT');
  assert.deepEqual(c.cloud.seen, [401, 401, 401], 'exactly three 401s before the sign-out: ' + JSON.stringify(c.cloud.seen));
  assert.equal(rA.body?.state, 'CANCELLED', 'A: ' + show(rA));
  assert.equal(rA.body?.stoppedBy, SIGNED_OUT_WORDS, 'A stoppedBy');
  const resultB = bEvents.find((e) => e.type === 'result') ?? { body: rB.body };
  assert.equal(resultB.body?.state, 'CANCELLED', 'B: ' + JSON.stringify(resultB).slice(0, 600));
  assert.equal(resultB.body?.stoppedBy, SIGNED_OUT_WORDS, 'B stoppedBy');
  assert.equal(existsSync(join(c.proj, 'a.txt')), false);
  assert.equal(existsSync(join(c.proj, 'b.txt')), false);
  // A's open ask: a signed DENIED SESSION_NOT_FRESH line with the signed-out words, never PERSON_DECLINED.
  const lines = auditLines(c);
  const asked = lines.filter((l) => l.tool === 'file.write' && l.state === 'DENIED' && l.ruleId === RULE && l.reason === SIGNED_OUT_WORDS);
  assert.ok(asked.length >= 1, 'the open ask is signed as not fresh: ' + lineShow(c));
  assert.equal(lines.filter((l) => String(l.ruleId).includes('PERSON_DECLINED')).length, 0, 'not PERSON_DECLINED: ' + lineShow(c));
  assert.equal(await within(c.h.done, 10_000, 'the harness did not stop after three 401s in a row'), 5, 'the harness stops');
});

test('R1-401-during-write: a write that passed before the 401s is recorded VERIFIED; the next write is refused', async (t) => {
  // The harness cannot hold a file.write mid-flight with these files (file.write runs to its read-back inside one
  // gateway call; no seam pauses it between the guard and the outcome). Instead: the order of the signed lines.
  // Not streamed (like fresh-writes F8): the run is not in liveRuns, so the sign-out does not abort it and its next
  // write reaches the guard.
  let beat = null;
  const c = await harness([
    { calls: [write('w1.txt')] },
    async (cc) => {
      // At most 12 answers of 401, then 503.
      cc.cloud.seen = [];
      cc.cloud.queue = Array(12).fill(401);
      cc.cloud.beat = 503;
      beat = cc.h.beatNow(); // not awaited: on SIGNED_OUT it awaits stop(5), which awaits this run
      beat.catch(() => {});
      await until(() => cc.h.status().name === 'SIGNED_OUT');
      return { calls: [write('w2.txt')] };
    },
    { text: 'done' },
  ], { sleep: YIELD_SLEEP, heartbeatRetryMs: 0 });
  t.after(() => c.h.stop());
  await within(harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'p', task: 'p', cwd: c.proj, mode: 'auto' }, 30_000), 10_000, 'the run did not end after three 401s in a row');
  assert.equal(await within(beat, 10_000, 'the heartbeat did not settle after three 401s in a row'), 'SIGNED_OUT');
  assert.deepEqual(c.cloud.seen, [401, 401, 401], 'exactly three 401s before the sign-out: ' + JSON.stringify(c.cloud.seen));
  assert.equal(await within(c.h.done, 10_000, 'the harness did not stop after three 401s in a row'), 5);
  assert.equal(existsSync(join(c.proj, 'w1.txt')), true, 'the write before the 401s landed');
  assert.equal(existsSync(join(c.proj, 'w2.txt')), false, 'the write after them did not');
  const lines = auditLines(c);
  const w1 = lines.findIndex((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
  const w2 = lines.findIndex((l) => l.tool === 'file.write' && l.state === 'DENIED' && l.ruleId === RULE);
  assert.ok(w1 >= 0, 'w1 has its outcome line, VERIFIED: ' + lineShow(c));
  assert.ok(w2 >= 0, 'w2 is refused: ' + lineShow(c));
  assert.ok(w1 < w2, 'w1 is recorded before w2 is refused');
  assert.equal(lines[w2].reason, SIGNED_OUT_WORDS);
});

test('R1-no-checkpoint-for-refused: a yes after the sign-in went stale leaves no restore point for that file', async (t) => {
  const c = await harness([{ calls: [write('ok.txt')] }, { calls: [write('st.txt')] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  let n = 0;
  const pending = [];
  const r = await run(c, { mode: 'ask' }, (e, token) => {
    n += 1;
    const p = n === 1 ? answer(c, e, token, true) : (async () => { await goStale(c); await answer(c, e, token, true); })();
    p.catch(() => {});
    pending.push(p);
  });
  await Promise.all(pending);
  assert.equal(n, 2, 'both writes were asked: ' + show(r));
  assert.equal(existsSync(join(c.proj, 'ok.txt')), true);
  assert.equal(existsSync(join(c.proj, 'st.txt')), false);
  assert.equal(stepOf(r, 'st.txt').length, 1, show(r));
  assert.equal(stepOf(r, 'st.txt')[0].reason, STALE_WORDS);
  const files = checkpointStore(c.h.paths.home ?? c.home, c.proj).list(1000).flatMap((entry) => entry.files.map((f) => f.path));
  assert.ok(files.includes('ok.txt'), 'the landed write has its restore point (the store is the harness\'s): ' + JSON.stringify(files));
  assert.ok(!files.includes('st.txt'), 'the refused write has none: ' + JSON.stringify(files));
});

test('R1-no-checkpoint-existing: a refused change to an EXISTING file leaves no restore point for it', async (t) => {
  // checkpointSteps calls store.before(...) before the write and store.after only on success; list() hides a NEW file
  // that never had an after, so the row above cannot see a restore point a refused write leaves. README.md exists.
  const c = await harness([{ calls: [write('ok.txt')] }, { calls: [write('README.md', 'changed\n')] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  let n = 0;
  const pending = [];
  const r = await run(c, { mode: 'ask' }, (e, token) => {
    n += 1;
    const p = n === 1 ? answer(c, e, token, true) : (async () => { await goStale(c); await answer(c, e, token, true); })();
    p.catch(() => {});
    pending.push(p);
  });
  await Promise.all(pending);
  assert.equal(n, 2, 'both writes were asked: ' + show(r));
  assert.equal(existsSync(join(c.proj, 'ok.txt')), true);
  assert.equal(readFileSync(join(c.proj, 'README.md'), 'utf8'), 'hello\n', 'the existing file is unchanged');
  assert.equal(stepOf(r, 'README.md').length, 1, show(r));
  assert.equal(stepOf(r, 'README.md')[0].reason, STALE_WORDS);
  const files = checkpointStore(c.h.paths.home ?? c.home, c.proj).list(1000).flatMap((entry) => entry.files.map((f) => f.path));
  assert.ok(files.includes('ok.txt'), 'the landed write has its restore point: ' + JSON.stringify(files));
  assert.ok(!files.includes('README.md'), 'the refused change to an existing file has none: ' + JSON.stringify(files));
  // The run store (runtime/checkpoints.ts, the harness's checkpointDir <dataDir>/checkpoints): checkpointSteps calls
  // store.before(...) BEFORE the inner invoke, so a landing guard placed inside (below) it would leave README.md in the
  // run's raw file (existed: true, before: its saved bytes, after: null). store.list() and a restore both pass over such an
  // entry (the run has ok.txt with an after; README.md still holds its before), so the raw files are read here.
  const entries = runStoreEntries(c);
  assert.ok(entries.some((e) => e.path === 'ok.txt' && e.after !== null),
    'the run store holds the landed write (so this is the harness\'s store): ' + JSON.stringify(entries));
  assert.deepEqual(entries.filter((e) => e.path === 'README.md'), [],
    'a refused change to an existing file saves no before in the run store (the guard is outside the checkpoint)');
});

// Every file entry of the runtime checkpoint store's raw run files (<dir>/checkpoints/runs/<run key>.json, CheckpointManifest
// {runKey, root, at, files: [{path, existed, before, after}]}), unfiltered (store.list() hides a run with no `after`). The
// folder is found under the harness's home (paths.dataDir/checkpoints/runs), at most 5 levels down.
function runStoreEntries(c) {
  const roots = [...new Set([c.h.paths?.dataDir, c.h.paths?.home, c.home].filter((p) => typeof p === 'string'))];
  const dirs = new Set();
  const walk = (dir, depth) => {
    let items = [];
    try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (!it.isDirectory()) continue;
      const sub = join(dir, it.name);
      if (it.name === 'runs' && dir.endsWith('/checkpoints')) dirs.add(sub);
      else if (depth > 0) walk(sub, depth - 1);
    }
  };
  for (const r of roots) walk(r, 5);
  const out = [];
  for (const d of dirs) {
    for (const n of readdirSync(d).filter((x) => x.endsWith('.json'))) {
      const m = JSON.parse(readFileSync(join(d, n), 'utf8'));
      for (const f of m.files ?? []) out.push({ run: m.runKey, ...f });
    }
  }
  return out;
}

test('R1-autonomous-waits: a stale check waits (one waiting event) and then runs the turn; a time limit still stops it', async () => {
  const spec = { objective: 'o', gates: ['npm test'], maxTurns: 3, maxTokens: 100_000, maxWallClockMs: 60_000 };
  // (a) fresh() false on the first check, true after one wait.
  {
    let clock = 0;
    let waits = 0;
    const events = [];
    let turnsRun = 0;
    const summary = await runAutonomous({
      spec, base: 'b', now: () => clock, emit: (e) => events.push(e),
      fresh: () => waits >= 1,
      sleep: async (ms) => { waits += 1; clock += Math.max(Number(ms) || 0, 1); if (waits > 10_000) throw new Error('the loop never stopped waiting'); },
      runTurn: async () => { turnsRun += 1; return { state: 'COMPLETED', usage: { totalTokens: 1 }, runId: 'r' + turnsRun, answer: 'ok' }; },
      runGate: async (command) => ({ command, state: 'VERIFIED', exitCode: 0, output: '' }),
    });
    const waiting = events.filter((e) => e.type === 'autonomous' && e.phase === 'waiting');
    assert.equal(waiting.length, 1, 'one waiting event: ' + JSON.stringify(events));
    assert.equal(waiting[0].reason, STALE_WORDS);
    assert.ok(waits >= 1, 'it waited');
    assert.equal(turnsRun, 1, 'the turn ran after the wait');
    assert.notEqual(summary.state, 'STOPPED', JSON.stringify(summary));
    assert.equal(summary.state, 'PASSED');
  }
  // (b) fresh() never true: the time limit stops it, not the sign-in.
  {
    let clock = 0;
    let waits = 0;
    const events = [];
    let turnsRun = 0;
    const summary = await runAutonomous({
      spec, base: 'b', now: () => clock, emit: (e) => events.push(e),
      fresh: () => false,
      sleep: async (ms) => { waits += 1; clock += Math.max(Number(ms) || 0, 5_000); if (waits > 10_000) throw new Error('the loop never stopped waiting'); },
      runTurn: async () => { turnsRun += 1; return { state: 'COMPLETED', usage: { totalTokens: 1 } }; },
      runGate: async (command) => ({ command, state: 'VERIFIED', exitCode: 0, output: '' }),
    });
    assert.equal(turnsRun, 0, 'no turn on a sign-in that never came back');
    assert.equal(summary.state, 'STOPPED', JSON.stringify(summary));
    assert.match(String(summary.stoppedBy), /time limit/);
    assert.doesNotMatch(String(summary.stoppedBy), /sign-in/);
    assert.equal(events.filter((e) => e.type === 'autonomous' && e.phase === 'waiting').length, 1, 'the waiting event is sent once');
  }
});
