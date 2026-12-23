// A write never lands on a sign-in that is not fresh.
//
// Every run (not only a driven run) checks the sign-in at the moment a write is about to land, and in ask mode also
// after the person's yes. Not fresh: nothing is written, one signed DENIED line names gateway.SESSION_NOT_FRESH, and
// the model reads one exact sentence. Per write, not a latch. While not fresh an ask-mode run asks nothing. Three 401
// heartbeats in a row abort every live streamed run (CANCELLED, stoppedBy the signed-out sentence) before the harness
// stops. A driven run keeps its words.
//
// Tests:
//   F1  a yes that arrives after the sign-in went stale writes nothing and the model is told why
//   F2  while the sign-in is stale no question is asked; the write is refused with the sentence
//   F3  stale, then fresh again: the next write in the same run lands (per write, not a latch)
//   F4  an auto run that goes stale mid-run reads but does not write, and the model reads the sentence
//   F5  three 401 heartbeats in a row abort the live run with the signed-out sentence; the open ask is signed DENIED
//       SESSION_NOT_FRESH; nothing lands
//   F6  a driven run keeps its own stale words (a source check: see the test)
//   F7  a helper's write on a stale sign-in is refused like the parent's
//   F8  a run that is not streamed is not aborted by three 401s, but its next write is refused with the signed-out words
//   F9  a plain cancel keeps stoppedBy null
//
// Scratch harnesses only (the harness() of test/tools/record-acp-serve-fixtures.mjs): a temp home, a fake keychain, a
// scripted fetch whose /heartbeat answers cloud.beat, a clock moved by tick(ms), a scripted provider (zero model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));

// The new words (literal, as in fresh-writes-r2.test.mjs). The signed-out sentence is also the stoppedBy of a run
// aborted by the sign-out (the old separate stop words are gone).
const STALE_SENTENCE = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
const RULE = 'gateway.SESSION_NOT_FRESH';
const SIGNED_OUT_SENTENCE = 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.';
// A sign-out needs three 401s in a row (one 401, then resends after deps.sleep(heartbeatRetryMs)). These deps make the
// resends immediate; the cloud answers 401 from a finite queue, so beatNow() sees three in a row. The sleep yields to
// timers (a macrotask), so the bounded waits (within) can still fire when a resend loop never signs out; and the 401s
// are a finite budget (cloud.queue), so such a loop ends on its own.
const FAST_RESEND = { sleep: () => new Promise((r) => setImmediate(r)), heartbeatRetryMs: 0 };

// A scratch harness. Each script step is a plain step ({calls, text}) or an async function (c, req) => step, called
// when the provider is asked (so it can change the sign-in mid-run). Every request's messages are kept in c.requests
// (JSON text, one per provider call, in order); c.beats keeps every state a step's beatNow() returned.
async function harness(script, extra = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'hello\n');
  // Cloud.queue answers first (one status per heartbeat, in order), then cloud.beat; cloud.seen keeps every status the
  // cloud answered.
  const cloud = { beat: 204, queue: [], seen: [] };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }],
    [/\/heartbeat$/, () => { const status = cloud.queue.length ? cloud.queue.shift() : cloud.beat; cloud.seen.push(status); return { status }; }],
  ]);
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary: extra.sandboxBinary ?? null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const c = { h: null, proj, home, cloud, requests: [], beats: [], tick: (ms) => { clock += ms; } };
  let i = 0;
  const provider = { name: 's', async chat(req) {
    c.requests.push(JSON.stringify(req?.messages ?? []));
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

// The sign-in goes stale: the heartbeat fails and the clock moves past three intervals.
const goStale = async (c) => { c.cloud.beat = 503; c.tick(100_000); c.beats.push(await c.h.beatNow()); };
// The sign-in is fresh again: one heartbeat is answered.
const goFresh = async (c) => { c.cloud.beat = 204; c.beats.push(await c.h.beatNow()); };
// A wait for something the harness should do, bounded (as in fresh-writes-r2.test.mjs): a code that never does it fails
// the row with `what`, never by the runner's timeout (a timeout is not a red). The timer is cleared when the promise settles.
const within = (p, ms, what) => {
  let timer = null;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' (not within ' + ms + ' ms)')), ms); });
  return Promise.race([Promise.resolve(p), limit]).finally(() => clearTimeout(timer));
};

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
const show = (r) => JSON.stringify({ status: r.status, state: r.body?.state, stoppedBy: r.body?.stoppedBy, events: r.events.map((e) => e.type + (e.state ? ':' + e.state : '') + (e.ruleId ? ':' + e.ruleId : '') + (e.label ? ':' + e.label : '')) });

test('F1: a yes that arrives after the sign-in went stale writes nothing and the model is told why (S2c review: new stale words)', async (t) => {
  const c = await harness([{ calls: [write('st.txt')] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  let asked = null;
  let pending = null;
  const r = await run(c, { mode: 'ask' }, (e, token) => {
    if (pending) return;
    asked = e;
    pending = (async () => {
      await goStale(c);
      await answer(c, e, token, true);
    })();
    pending.catch(() => {}); // awaited below
  });
  assert.ok(asked, 'the write was asked while the sign-in was fresh: ' + show(r));
  await pending;
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(existsSync(join(c.proj, 'st.txt')), false, 'a yes on a stale sign-in writes nothing');
  const denied = steps(r, 'file.write', 'DENIED');
  assert.equal(denied.length, 1, show(r));
  assert.equal(denied[0].ruleId, RULE);
  assert.equal(denied[0].askId, asked.id, 'the refusal names the ask it answers');
  assert.equal(denied[0].reason, STALE_SENTENCE);
  assert.equal(deniedFresh(c).length, 1, 'one signed DENIED line');
  // The write was returned by provider call 1; call 2 holds its tool result.
  assert.ok(c.requests.length >= 2, 'the model was asked again after the refusal');
  assert.ok(c.requests[1].includes(STALE_SENTENCE), 'the model reads the sentence: ' + c.requests[1].slice(-600));
});

test('F2: while the sign-in is stale no question is asked; the write is refused with the sentence (S2c review: new stale words; the guard\'s own heartbeat still fails)', async (t) => {
  const c = await harness([
    { calls: [read()] },
    async (cc) => { await goStale(cc); return { calls: [write('n.txt')] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  // Should a question come anyway, say no at once (the test fails on the ask, not on a 3 s timeout).
  const r = await run(c, { mode: 'ask' }, (e, token) => { answer(c, e, token, false).catch(() => {}); });
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(r.events.filter((e) => e.type === 'ask').length, 0, 'no question that cannot succeed: ' + show(r));
  assert.equal(existsSync(join(c.proj, 'n.txt')), false);
  const denied = steps(r, 'file.write', 'DENIED');
  assert.equal(denied.length, 1, show(r));
  assert.equal(denied[0].ruleId, RULE);
  assert.equal(denied[0].reason, STALE_SENTENCE);
  assert.equal(deniedFresh(c).length, 1, 'one signed DENIED line');
  assert.equal(steps(r, 'file.read', 'READ').length, 1, 'reading still works: ' + show(r));
  assert.ok(c.requests[2]?.includes(STALE_SENTENCE), 'the model reads the sentence');
});

test('F3: stale, then fresh again: the next write in the same run lands (per write, not a latch) (S2c review: new stale words)', async (t) => {
  const c = await harness([
    { calls: [write('a.txt')] },
    async (cc) => { await goStale(cc); return { calls: [write('b.txt')] }; },
    async (cc) => { await goFresh(cc); return { calls: [write('c.txt')] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE', 'READY']);
  assert.equal(r.events.filter((e) => e.type === 'result').length <= 1, true);
  assert.equal(r.status, 200, show(r));
  assert.equal(existsSync(join(c.proj, 'a.txt')), true, 'written while fresh');
  assert.equal(existsSync(join(c.proj, 'b.txt')), false, 'refused while stale');
  assert.equal(existsSync(join(c.proj, 'c.txt')), true, 'fresh again: the next write lands in the same run');
  const b = r.events.filter((e) => e.type === 'step' && e.tool === 'file.write' && e.label === 'b.txt' && e.state === 'DENIED');
  assert.equal(b.length, 1, show(r));
  assert.equal(b[0].ruleId, RULE);
  assert.equal(b[0].reason, STALE_SENTENCE);
  assert.equal(deniedFresh(c).length, 1, 'only b.txt was refused');
  assert.ok(c.requests[2].includes(STALE_SENTENCE), 'the model reads the sentence after b.txt');
});

test('F4: an auto run that goes stale mid-run reads but does not write, and the model reads the sentence (S2c review: new stale words)', async (t) => {
  const c = await harness([
    { calls: [read()] },
    async (cc) => { await goStale(cc); return { calls: [read(), write('x.txt')] }; },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const r = await run(c, { mode: 'auto' });
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(steps(r, 'file.read', 'READ').length, 2, 'the read after the sign-in went stale still reads: ' + show(r));
  assert.equal(existsSync(join(c.proj, 'x.txt')), false);
  const denied = steps(r, 'file.write', 'DENIED');
  assert.equal(denied.length, 1, show(r));
  assert.equal(denied[0].ruleId, RULE);
  assert.equal(denied[0].reason, STALE_SENTENCE);
  assert.equal(deniedFresh(c).length, 1, 'one signed DENIED line');
  assert.ok(c.requests[2].includes(STALE_SENTENCE), 'the model reads the sentence: ' + c.requests[2]?.slice(-600));
});

test('F5: a 401 heartbeat aborts the live run with a named reason; nothing lands (S2c review: three 401s in a row; stoppedBy is the signed-out sentence; the open ask is signed SESSION_NOT_FRESH)', async (t) => {
  const c = await harness([{ calls: [write('r.txt')] }, { text: 'done' }], FAST_RESEND);
  t.after(() => c.h.stop());
  let beat = null;
  // S2c review: bounded, so a code that never signs out fails this row instead of hanging to the runner's timeout.
  const r = await within(run(c, { mode: 'ask' }, () => {
    if (beat) return;
    // At most 12 answers of 401, then 503: a code that never signs out still ends.
    c.cloud.seen = [];
    c.cloud.queue = Array(12).fill(401);
    c.cloud.beat = 503;
    beat = c.h.beatNow(); // not answered: the 401s alone must end the run
    beat.catch(() => {}); // awaited below
  }), 10_000, 'the run did not end after three 401s in a row');
  assert.ok(beat, 'the write was asked: ' + show(r));
  assert.equal(r.body?.state, 'CANCELLED', show(r));
  assert.equal(r.body?.stoppedBy, SIGNED_OUT_SENTENCE);
  assert.equal(existsSync(join(c.proj, 'r.txt')), false);
  assert.equal(await within(beat, 10_000, 'the heartbeat did not settle after three 401s in a row'), 'SIGNED_OUT');
  assert.deepEqual(c.cloud.seen, [401, 401, 401], 'exactly three 401s before the sign-out: ' + JSON.stringify(c.cloud.seen));
  assert.equal(await within(c.h.done, 10_000, 'the harness did not stop after three 401s in a row'), 5, 'the harness then stops');
  // The ask open at the sign-out: one signed DENIED SESSION_NOT_FRESH line with the signed-out words, never PERSON_DECLINED.
  const denied = deniedFresh(c);
  assert.equal(denied.length, 1, JSON.stringify(auditLines(c).map((l) => l.tool + ':' + l.state + ':' + l.ruleId)));
  assert.equal(denied[0].reason, SIGNED_OUT_SENTENCE);
  assert.equal(auditLines(c).filter((l) => String(l.ruleId).includes('PERSON_DECLINED')).length, 0, 'not PERSON_DECLINED');
});

test('F6: a driven run keeps its own stale words', () => {
  // A driven run is opened through the drive-open route and its model is the outside driver (createDriveBridge in
  // src/harness.mjs): the run waits on the bridge for every turn, so it cannot be driven from this test without the
  // drive protocol (ops open/prompt/tool/reply), which is outside the files this slice names. Instead: the driven
  // branch of the write guard (comments stripped) still builds its own words.
  const src = readFileSync(new URL('../src/harness.mjs', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/(^|\s)\/\/.*$/, '$1')).join('\n');
  assert.ok(src.includes('a driven run changes nothing until it is'), 'the driven run\'s stale words are gone');
  assert.match(src, /opts\.driven[^\n]*a driven run changes nothing until it is/, 'the words are on the driven branch');
});

test('F7: a helper\'s write on a stale sign-in is refused like the parent\'s (S2c review: new stale words)', async (t) => {
  // A P5 write helper (test/helpers-team.test.mjs): agent.spawn runs the helper's turn on the same provider and gateway.
  // The spawn's helper.record is written while fresh; the helper's first model call makes the sign-in stale and writes.
  const c = await harness([
    { calls: [['agent.spawn', { name: 'fixer', mode: 'write', task: 'write h.txt' }]] },
    async (cc) => { await goStale(cc); return { calls: [write('h.txt')] }; },
    { text: 'could not write' },
    { text: 'done' },
  ], { sandboxBinary: existsSync(RUNNER) ? RUNNER : null });
  t.after(() => c.h.stop());
  const r = await run(c, { mode: 'auto', sessionId: '22222222-2222-4222-8222-222222222222' });
  assert.equal(r.status, 200, show(r));
  assert.deepEqual(c.beats, ['STALE'], 'the helper was run and asked the model: ' + show(r));
  assert.equal(existsSync(join(c.proj, 'h.txt')), false, 'the helper wrote nothing');
  const denied = deniedFresh(c);
  assert.equal(denied.length, 1, JSON.stringify(auditLines(c).map((l) => l.tool + ':' + l.state + ':' + l.ruleId)));
  assert.equal(denied[0].reason, STALE_SENTENCE);
  assert.ok(c.requests[2].includes(STALE_SENTENCE), 'the helper reads the sentence');
});

test('F8: a run that is not streamed is not aborted by a 401, but its next write is refused with the signed-out words (S2c review: three 401s in a row; new signed-out words)', async (t) => {
  // S2c review: the cloud answers 401 to the beat and to both resends (FAST_RESEND makes the resends immediate), so the
  // sign-in reads SIGNED_OUT after three 401s in a row.
  // The 401 is answered from inside provider call 2, but beatNow() is NOT awaited there: on a sign-out beatNow awaits stop(5),
  // and stop awaits the serialized chain, which holds this very run (waiting on this provider call): awaiting it here
  // would never end. The step waits only until the state reads SIGNED_OUT (set before stop starts), then writes.
  let beat = null;
  const c = await harness([
    { calls: [read()] },
    async (cc) => {
      // A finite 401 budget, then 503.
      cc.cloud.seen = [];
      cc.cloud.queue = Array(12).fill(401);
      cc.cloud.beat = 503;
      beat = cc.h.beatNow();
      beat.catch(() => {}); // awaited below
      for (let n = 0; n < 400 && cc.h.status().name !== 'SIGNED_OUT'; n++) await new Promise((r) => setTimeout(r, 5));
      return { calls: [write('so.txt')] };
    },
    { text: 'done' },
  ], FAST_RESEND);
  t.after(() => c.h.stop());
  // Not streamed (mode auto, no stream): the run is not in liveRuns, so the sign-out does not abort it.
  // S2c review: bounded, so a code that never signs out fails this row instead of hanging to the runner's timeout.
  const r = await within(harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'p', task: 'p', cwd: c.proj, mode: 'auto' }, 30_000),
    10_000, 'the run did not end after three 401s in a row');
  assert.ok(beat, 'provider call 2 answered the 401');
  assert.equal(await within(beat, 10_000, 'the heartbeat did not settle after three 401s in a row'), 'SIGNED_OUT');
  assert.deepEqual(c.cloud.seen, [401, 401, 401], 'exactly three 401s before the sign-out: ' + JSON.stringify(c.cloud.seen));
  assert.equal(await within(c.h.done, 10_000, 'the harness did not stop after three 401s in a row'), 5, 'the harness then stops');
  assert.equal(existsSync(join(c.proj, 'so.txt')), false, 'a write on a signed-out sign-in lands nothing');
  // The audit file outlives the stop: one signed DENIED line names the rule, with the signed-out words.
  const denied = deniedFresh(c);
  assert.equal(denied.length, 1, JSON.stringify(auditLines(c).map((l) => l.tool + ':' + l.state + ':' + l.ruleId)));
  assert.equal(denied[0].reason, SIGNED_OUT_SENTENCE);
  // The run was not aborted: the model was asked a third time and reads EXACTLY the signed-out sentence.
  assert.equal(c.requests.length, 3, 'the run went on after the 401 (not aborted)');
  assert.ok(c.requests[2].includes(SIGNED_OUT_SENTENCE), 'the model reads the signed-out sentence: ' + c.requests[2].slice(-600));
  assert.ok(!c.requests[2].includes(STALE_SENTENCE), 'not the stale words');
  // The response is sent once the run's serialized step ends; stop() closes the server only after that chain settles.
  // Should the socket close first (status 0), the audit line and the provider's recorded request above are the proof.
  if (r.status !== 0) {
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 600));
    assert.notEqual(r.body?.state, 'CANCELLED', 'a run that is not streamed is not aborted by the sign-out');
    assert.equal(r.body?.stoppedBy ?? null, null);
    if (Array.isArray(r.body?.toolCalls)) {
      const seen = JSON.stringify(r.body.toolCalls);
      assert.ok(seen.includes(RULE) && seen.includes('DENIED'), 'the result names the refusal: ' + seen.slice(0, 600));
    }
  }
});

test('F9: a plain cancel keeps stoppedBy null', async (t) => {
  const c = await harness([{ calls: [write('k.txt')] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  let cancel = null;
  const r = await run(c, { mode: 'ask' }, (_e, token) => {
    if (cancel) return;
    cancel = harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token });
  });
  assert.ok(cancel, 'the write was asked: ' + show(r));
  assert.equal((await cancel).status, 200);
  assert.equal(r.body?.state, 'CANCELLED', show(r));
  assert.equal(r.body?.stoppedBy, null, 'a plain cancel names no reason: ' + show(r));
  assert.equal(existsSync(join(c.proj, 'k.txt')), false);
  assert.equal(deniedFresh(c).length, 0, 'a cancel is not a sign-in refusal');
});
