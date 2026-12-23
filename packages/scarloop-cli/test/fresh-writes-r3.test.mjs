// The reviewer's executed sketches Z1, Z2, Z4 (test/REVIEW-SKETCHES-R2), turned into rows of the round-2 contract,
// plus the desktop wiring (D1) and the team-merge rollback exception (B1).
//
// Rows (one test each; every wait is bounded by within(), which rejects with a message, so a code that never does the
// thing fails an assertion here, never the runner's timeout):
//   Z1-memory-save-signed          through the harness: a yes after the sign-in went stale writes no note, notSaved is the
//                                  stale sentence, and the audit has EXACTLY one DENIED gateway.SESSION_NOT_FRESH note.write line
//   Z1b-memory-before-question     the sign-in is already not fresh when the save is decided: the stale sentence (never
//                                  "sign in again first"), no question, one DENIED line
//   Z2-autonomous-gate-waits       the sign-in goes stale during an /autonomous turn and the cloud answers again after one
//                                  look: the loop reports the stale sentence once, waits, then the gates run; never REFUSED
//                                  for it (a gate refused as not fresh, if any, is ONE line with the stale-command sentence)
//   Z2b-autonomous-signed-out      three 401s in a row during the turn: the loop ends STOPPED with the signed-out sentence
//   Z4-preapproved-handed-write    (O1 acp run, O3 held job, O4 team piece) a handed-over write whose edit was ALREADY allowed
//                                  lands on a sign-in that went stale: nothing on disk, one DENIED gateway.SESSION_NOT_FRESH
//                                  file.write line, the agent reads the stale sentence. Only the guard set inside
//                                  makeAcpGate's atomically stands between that write and the disk (no second permit).
//   D1-desktop-wiring              a --desktop drive through the harness; the sign-in goes stale before the person's yes to a
//                                  press: nothing pressed, a DENIED computer_use.act line naming SESSION_NOT_FRESH. Only the
//                                  freshGuard the harness passes to the desktop wrapper is checked after the yes.
//   B1-rollback-own-write          team-merge of two files, the sign-in goes stale after file 1: file 2 refused SESSION_NOT_FRESH,
//                                  file 1 restored, ONE signed checkpoint.restore line ruleId harness.rollback_own_write
//                                  (reason ROLLBACK_OWN_WRITE: ...), the chain verifies
//   B1b-restore-other-run          while not fresh, /v1/undo of an EARLIER run's checkpoint is refused (409 with the stale
//                                  sentence and SIGNIN_STALE, or a DENIED gateway.SESSION_NOT_FRESH line); the file is unchanged
//   H1-autonomous-gate-unit        runAutonomous with fakes: the first gate answers DENIED gateway.SESSION_NOT_FRESH, the
//                                  second VERIFIED exit 0: one waiting report (the stale sentence), one wait, the gates run
//                                  again (runGate twice), PASSED, never REFUSED
//   H2-gate-check-stale            /autonomous; the sign-in goes stale AT the gate check (the harness clock jumps when
//                                  gateCheck reads it) and stays stale: exactly one DENIED gateway.SESSION_NOT_FRESH
//                                  shell.run line with the stale-command sentence, and no other shell.run line
//   H3-practice-test-stale         /v1/practice; the sign-in goes stale while the model proposes, so practiceTest (the
//                                  red-first run) finds it not fresh: the same one DENIED line, no other shell.run line
//
// Review round 3:
//   -rollback-any-stop a merge whose sign-in goes stale after file 1 and whose file 2 was changed by hand (so it
//                                  stops on the hand change, not on a freshness line): the restore is the named exception
//                                  (harness.rollback_own_write), never the bare checkpoint.restore (local_files.allow_rest);
//                                  the hand change stays. Control: a fresh merge stopped by a hand change uses the normal restore.
//   W1-views-follow-the-run        a run started just after the lid opened (STALE, then the cloud answers again) writes its file:
//                                  the terminal view, the attention line and the `scarloop run` line say nothing about read-only or
//                                  signing in. A run with a step refused gateway.SESSION_NOT_FRESH says exactly
//                                  'some changes were refused: the sign-in was not fresh (see the steps)' in those views and in
//                                  the editor verdict.
//
// Scratch harnesses only (temp homes, fake keychains, a scripted fetch whose /heartbeat answers cloud.beat, a clock the
// test moves, scripted providers / the fake ACP agent / the fake agent-desktop: no model at all). Words are literal here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { runAutonomous } from '../src/autonomous.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { createWatcherHolder } from '../src/desktop-watcher.mjs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { harnessPaths } from '../src/harness.mjs';
import { renderRun, attentionOf } from '../src/ui.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { doorSetup } from './front-helpers.mjs';
import { world } from './job-helpers.mjs';
import {
  fakeHarness as acpFakeHarness, homeAndProject, init as acpInit, open as acpOpen, prompt as acpPrompt, messages as acpMessages,
  startServer as acpStartServer, runOf, withBody, recordedHealth,
} from './acp-serve-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RULE = 'gateway.SESSION_NOT_FRESH';
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const FAKE_DESKTOP = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));

// The contract sentences (literal: the tests hold the text, not the code's constants).
const STALE_WORDS = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
const SIGNED_OUT_WORDS = 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.';
const STALE_COMMAND_WORDS = 'your sign-in is not fresh, so nothing was run or written. Use file.read, file.search or code.search to look; commands do not run until the sign-in is fresh. If this computer is offline, that happens by itself when it is back; if it stays like this, run `scarloop login`.';
const ROLLBACK_START = "ROLLBACK_OWN_WRITE: the sign-in was not fresh; restored this merge's own writes: ";

const within = (p, ms, what) => {
  let timer = null;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' (not within ' + ms + ' ms)')), ms); });
  return Promise.race([Promise.resolve(p), limit]).finally(() => clearTimeout(timer));
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await pause(20); }
  return cond();
}
const readAudit = (file) => { try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const lineList = (lines) => JSON.stringify(lines.map((l) => l.tool + ':' + l.state + ':' + l.ruleId));
const said = (events) => events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => String(e.text));
const evShow = (events) => JSON.stringify(events.map((e) => e.type + ':' + (e.tool ?? e.phase ?? '') + ':' + (e.state ?? '') + (e.text ? ':' + String(e.text).slice(0, 200) : ''))).slice(0, 3000);
const sha = (s) => createHash('sha256').update(s).digest('hex');

// =====================================================================================================================
// Z1: the memory save through the harness
const QUOTE = 'on Sundays the shop closes at 7 pm';
const MEMORY_GOAL = { v: 2, kind: 'talk', summary: 'a plain question', needs: [], success: [], about: ['shop-hours'],
  remember: { name: 'shop-hours', quote: QUOTE, about: ['shop-hours'], needed_for: ['bookings'], kind: 'fact' } };

async function memorySetup(t) {
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const c = await doorSetup({ door: [MEMORY_GOAL], deps: { memoryPick: 'on', fetch, freshRetryTimeoutMs: 200 } });
  t.after(() => c.stop());
  return { c, cloud };
}
const memoryLines = (c) => c.audit().filter((l) => l.tool === 'note.write');

test('Z1-memory-save-signed: through the harness, a yes after the sign-in went stale writes no note, says the stale sentence, and signs ONE DENIED SESSION_NOT_FRESH note.write line', async (t) => {
  const { c, cloud } = await memorySetup(t);
  let token = null;
  let asks = 0;
  const answers = [];
  const r = await within(c.stream('remember: ' + QUOTE, { mode: 'ask', onEvent: (e) => {
    if (e.type === 'run') token = e.cancelToken;
    if (e.type !== 'ask') return;
    asks += 1;
    cloud.beat = 503; // the cloud stops answering while the question is open
    c.clock.t += 100_000; // and more than 90 s pass
    const a = harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { id: e.id, cancelToken: token, allow: true }, 5000);
    a.catch(() => {});
    answers.push(a);
  } }), 20_000, 'the run did not end');
  const lines = memoryLines(c);
  assert.equal(asks, 1, 'the person was asked once: ' + JSON.stringify(r.body).slice(0, 400));
  assert.equal(existsSync(join(c.paths.notesDir, 'shop-hours.txt')), false, 'the note file exists');
  assert.equal(lines.filter((l) => l.state === 'VERIFIED').length, 0, 'a note was written on a stale sign-in: ' + lineList(lines));
  assert.equal(r.body?.state, 'NOT_SAVED', JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.front?.memory?.notSaved, STALE_WORDS);
  const denied = lines.filter((l) => l.state === 'DENIED' && l.ruleId === RULE);
  assert.equal(denied.length, 1, 'EXACTLY one signed DENIED gateway.SESSION_NOT_FRESH note.write line: ' + lineList(c.audit()));
  assert.equal(denied[0].reason, STALE_WORDS);
  assert.equal(lines.filter((l) => l.state === 'DENIED').length, 1, 'no other refusal line for the note: ' + lineList(lines));
});

test('Z1b-memory-before-question: the sign-in is already not fresh when the save is decided: the stale sentence (not "sign in again first"), one DENIED line, no note', async (t) => {
  const { c, cloud } = await memorySetup(t);
  cloud.beat = 503;
  c.clock.t += 100_000;
  assert.equal(await within(c.h.beatNow(), 5000, 'the heartbeat did not settle'), 'STALE');
  let token = null;
  let asks = 0;
  const r = await within(c.stream('remember: ' + QUOTE, { mode: 'ask', onEvent: (e) => {
    if (e.type === 'run') token = e.cancelToken;
    if (e.type !== 'ask') return;
    // Should a question come anyway, answer yes at once (the row fails on the count, not on a timeout).
    asks += 1;
    harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { id: e.id, cancelToken: token, allow: true }, 5000).catch(() => {});
  } }), 20_000, 'the run did not end');
  const lines = memoryLines(c);
  assert.equal(existsSync(join(c.paths.notesDir, 'shop-hours.txt')), false, 'a note was written on a stale sign-in');
  assert.equal(lines.filter((l) => l.state === 'VERIFIED').length, 0, lineList(lines));
  assert.equal(r.body?.state, 'NOT_SAVED', JSON.stringify(r.body).slice(0, 400));
  assert.notEqual(r.body.front?.memory?.notSaved, 'sign in again first', 'the old words');
  assert.equal(r.body.front?.memory?.notSaved, STALE_WORDS);
  assert.equal(asks, 0, 'a question that cannot succeed was asked');
  const denied = lines.filter((l) => l.state === 'DENIED' && l.ruleId === RULE);
  assert.equal(denied.length, 1, 'one signed DENIED gateway.SESSION_NOT_FRESH note.write line: ' + lineList(c.audit()));
  assert.equal(denied[0].reason, STALE_WORDS);
});

// /autonomous
// =====================================================================================================================
// The scratch harness of fresh-writes-r2.test.mjs, with the deps made from `c` (so a deps.sleep can move the test clock).
async function harness(script, depsOf = () => ({}), { sandboxBinary = null } = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'hello\n');
  // cloud.queue: answers given one per heartbeat request, in order, before cloud.beat; cloud.seen keeps every answer.
  const cloud = { beat: 204, queue: [], seen: [] };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }],
    [/\/heartbeat$/, () => { const status = cloud.queue.length ? cloud.queue.shift() : cloud.beat; cloud.seen.push(status); return { status }; }],
  ]);
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const c = { h: null, proj, home, cloud, requests: [], tick: (ms) => { clock += ms; }, now: () => clock };
  let i = 0;
  const provider = { name: 's', async chat(req) {
    c.requests.push(JSON.stringify(req?.messages ?? []));
    const at = Math.min(i++, script.length - 1);
    const raw = script[at];
    const step = typeof raw === 'function' ? await raw(c, req) : raw;
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  c.h = await startHarness(Object.assign(makeDeps({ ...opts, makeProvider: () => provider, askTimeoutMs: 3000 }), depsOf(c)));
  return c;
}
const autonomousRun = (c, spec, events, ms = 60_000) => within(harnessStream(c.h.socketPath, '/v1/agent-runs', {
  prompt: 'The objective of this session:\n' + spec.objective, task: '/autonomous', cwd: c.proj, sessionId: randomUUID(), stream: true, autonomous: spec,
}, (e) => events.push(e), ms + 30_000), ms, 'the autonomous loop did not end');
const summaryOf = (r, events) => r.body?.autonomous ?? events.filter((e) => e.type === 'result').at(-1)?.body?.autonomous ?? null;

test('Z2-autonomous-gate-waits: the sign-in goes stale during a turn and the cloud answers again after one look: one waiting report, then the gates run; never REFUSED for the sign-in', async (t) => {
  const c = await harness([
    async (cc) => {
      cc.cloud.beat = 503;
      cc.tick(100_000);
      assert.equal(await within(cc.h.beatNow(), 5000, 'the heartbeat did not settle'), 'STALE');
      // The cloud answers 503 once more (one look), then 204 again.
      cc.cloud.queue = [503];
      cc.cloud.beat = 204;
      return { text: 'nothing to change' };
    },
    { text: 'nothing to change' },
  ], (cc) => {
    // The loop's wait between looks is its own real timer (FRESH_WAIT_MS, 5 s: the harness passes runAutonomous no
    // deps.sleep), and the harness allows one on-demand heartbeat per 10 s of deps.now. So the harness clock moves as real
    // time would while the loop sleeps (real time elapsed, on top of the test's own ticks): the look 10 s after the last
    // on-demand heartbeat may send the next one. A frozen clock never allows it, and the loop would wait for ever.
    const realStart = Date.now();
    return {
      freshRetryTimeoutMs: 200,
      now: () => cc.now() + (Date.now() - realStart),
      // The injectable sleep (the heartbeat's 401 pause): it moves the test clock by the time it sleeps, then yields to timers.
      sleep: async (ms) => { cc.tick(Number(ms) || 0); await new Promise((r) => setImmediate(r)); },
    };
  }, { sandboxBinary: existsSync(RUNNER) ? RUNNER : null });
  t.after(() => c.h.stop());
  const events = [];
  const spec = { objective: 'keep it green', gates: ['node --version'], maxTurns: 2, maxTokens: 50_000, maxWallClockMs: 600_000 };
  const r = await autonomousRun(c, spec, events);
  const a = summaryOf(r, events);
  const shell = readAudit(c.h.paths.audit).filter((l) => l.tool === 'shell.run');
  const observed = 'autonomous=' + JSON.stringify(a).slice(0, 400) + ' shell=' + lineList(shell) + ' cloud=' + JSON.stringify(c.cloud.seen);
  assert.ok(a, 'no autonomous summary: ' + JSON.stringify(r.body).slice(0, 400));
  const waiting = events.filter((e) => e.type === 'autonomous' && e.phase === 'waiting');
  assert.equal(waiting.length, 1, 'one waiting report: ' + evShow(events));
  assert.equal(waiting[0].reason, STALE_WORDS);
  // A gate refused as not fresh (if the loop let one through) is ONE line, with the stale-command sentence.
  const notFresh = shell.filter((l) => l.ruleId === RULE);
  assert.ok(notFresh.length <= 1, 'the gates were refused as not fresh more than once: ' + observed);
  for (const l of notFresh) assert.equal(l.reason, STALE_COMMAND_WORDS, 'a refused gate check reads the stale-command sentence');
  // The gates then run on the fresh sign-in.
  assert.ok(shell.some((l) => l.ruleId !== RULE && l.state !== 'PENDING'), 'the gates never ran once the sign-in was fresh: ' + observed);
  // Never REFUSED (nor stopped) because of the sign-in.
  assert.doesNotMatch(String(a.stoppedBy ?? ''), /sign-in|SESSION_NOT_FRESH|not fresh/, 'the loop was ended by the sign-in: ' + observed);
  if (a.state === 'REFUSED') assert.doesNotMatch(JSON.stringify(a.checks ?? []), /SESSION_NOT_FRESH/, 'REFUSED for the sign-in: ' + observed);
  assert.ok(a.turns >= 1, observed);
});

test('Z2b-autonomous-signed-out: three 401s in a row during a turn end the loop STOPPED with the signed-out sentence', async (t) => {
  let beat = null;
  let signedOut = false;
  const c = await harness([
    async (cc) => {
      cc.cloud.beat = 401;
      beat = cc.h.beatNow(); // not awaited: on SIGNED_OUT it awaits stop(5), which awaits this run
      beat.catch(() => {});
      signedOut = await until(() => cc.h.status().name === 'SIGNED_OUT', 5000);
      return { text: 'nothing to change' };
    },
    { text: 'nothing to change' },
  ], () => ({ sleep: () => new Promise((r) => setImmediate(r)), heartbeatRetryMs: 0, freshRetryTimeoutMs: 200 }));
  t.after(() => c.h.stop());
  const events = [];
  const spec = { objective: 'keep it green', gates: ['node --version'], maxTurns: 2, maxTokens: 50_000, maxWallClockMs: 600_000 };
  const r = await autonomousRun(c, spec, events, 20_000);
  assert.ok(signedOut, 'three 401s in a row did not sign out: ' + JSON.stringify(c.cloud.seen));
  assert.equal(await within(beat, 10_000, 'the heartbeat did not settle'), 'SIGNED_OUT');
  const a = summaryOf(r, events);
  assert.ok(a, 'no autonomous summary: ' + JSON.stringify(r.body).slice(0, 400) + ' ' + evShow(events));
  assert.equal(a.state, 'STOPPED', JSON.stringify(a).slice(0, 400));
  assert.equal(a.stoppedBy, SIGNED_OUT_WORDS);
  assert.equal(await within(c.h.done, 10_000, 'the harness did not stop after three 401s in a row'), 5);
});

// =====================================================================================================================
// Z4: a handed-over write whose edit was ALREADY allowed (O1 acp run, O3 held job, O4 team piece)
async function outside() {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'a.txt'), 'old\n');
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary: null, askTimeoutMs: 5_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness({ ...makeDeps({ ...opts, makeProvider: () => { throw new Error('an outside-agent run called a Scarloop model'); } }),
    acpAgents: { fake: { command: process.execPath, args: [FAKE_ACP], label: 'fake agent' } }, env: { ...process.env }, freshRetryTimeoutMs: 200 });
  return { h, proj, cloud, tick: (ms) => { clock += ms; } };
}
// The agent's script: the edit is asked (and allowed while fresh), it pauses, then hands the write over.
const PREAPPROVED = JSON.stringify([
  { do: 'ask', kind: 'edit', title: 'Edit a.txt', rawInput: { path: 'a.txt' } },
  { do: 'pause', ms: 1500 },
  { do: 'write', path: 'a.txt', content: 'written while stale\n' },
  { do: 'say', text: 'end' },
]);
// Once the edit's allowed line (UNCERTAIN) is seen, the sign-in goes stale during the agent's pause.
function staleAfterAllowedEdit(c) {
  const box = { p: null };
  box.on = (e) => {
    if (e.type === 'step' && e.tool === 'acp.edit' && e.state === 'UNCERTAIN' && !box.p) {
      c.cloud.beat = 503;
      c.tick(100_000);
      box.p = c.h.beatNow();
      box.p.catch(() => {});
    }
  };
  return box;
}
async function z4Check(c, events, box, label) {
  assert.ok(box.p, label + ': the edit was not allowed while the sign-in was fresh (no UNCERTAIN acp.edit step): ' + evShow(events));
  assert.equal(await within(box.p, 5000, label + ': the heartbeat did not settle'), 'STALE');
  const lines = readAudit(c.h.paths.audit);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n', label + ': a handed-over write landed on a stale sign-in: ' + lineList(lines));
  const denied = lines.filter((l) => l.tool === 'file.write' && l.state === 'DENIED' && l.ruleId === RULE);
  assert.equal(denied.length, 1, label + ': one signed DENIED gateway.SESSION_NOT_FRESH file.write line: ' + lineList(lines));
  assert.equal(denied[0].reason, STALE_WORDS, label);
  assert.equal(lines.filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED').length, 0, label + ': ' + lineList(lines));
  const err = said(events).find((x) => x.startsWith('write: '));
  assert.ok(err && err.startsWith('write: error '), label + ': the agent was not told the write failed: ' + JSON.stringify(said(events)));
  assert.ok(err.includes(STALE_WORDS), label + ': the agent\'s error does not hold the whole stale sentence: ' + err);
}

test('Z4-preapproved-handed-write (O1 acp run): an edit allowed while fresh, then the handed-over write after the sign-in went stale: nothing lands', async (t) => {
  const c = await outside();
  t.after(() => c.h.stop());
  const box = staleAfterAllowedEdit(c);
  const events = [];
  const r = await within(harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'fake', mode: 'auto', prompt: PREAPPROVED },
    (e) => { events.push(e); box.on(e); }, 60_000), 30_000, 'the acp run did not end');
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  await z4Check(c, events, box, 'O1');
});

test('Z4-preapproved-handed-write (O3 held job): an edit allowed while fresh, then the handed-over write after the sign-in went stale: nothing lands', async (t) => {
  const c = await outside();
  t.after(() => c.h.stop());
  const opened = await within(harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'open', agent: 'fake', cwd: c.proj }, 30_000), 30_000, 'the job did not open');
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  const box = staleAfterAllowedEdit(c);
  const events = [];
  const r = await within(harnessStream(c.h.socketPath, '/v1/acp-jobs', { op: 'prompt', jobId, text: PREAPPROVED },
    (e) => { events.push(e); box.on(e); }, 30_000), 30_000, 'the job prompt did not end');
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  await z4Check(c, events, box, 'O3');
  await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'close', jobId }, 10_000);
});

test('Z4-preapproved-handed-write (O4 team piece): an edit allowed while fresh, then the handed-over write after the sign-in went stale: nothing lands', async (t) => {
  const c = await outside();
  t.after(() => c.h.stop());
  const box = staleAfterAllowedEdit(c);
  const events = [];
  const r = await within(harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'fake', mode: 'auto', confine: true, prompt: PREAPPROVED },
    (e) => { events.push(e); box.on(e); }, 60_000), 30_000, 'the team piece run did not end');
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  await z4Check(c, events, box, 'O4');
});

// =====================================================================================================================
// D1: the desktop wiring (a --desktop drive, as test/desktop-watch.test.mjs starts one)
const ACT = 'computer_use.act';
const BIN = Object.freeze({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) });
const calc = (display) => ({ role: 'window', name: 'Calculator', children: [
  { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
  { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
  { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
] });
const deskSnap = (tree) => ({ data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: 3, complete: true, tree } });
// desktop-watch.test.mjs PRESS_ONE: the act's reads, then the read-back (a yes presses once).
const PRESS_ONE = { snapshots: [deskSnap(calc('0')), deskSnap(calc('0')), deskSnap(calc('0')), deskSnap(calc('0')), deskSnap(calc('0')), deskSnap(calc('1'))] };
const press = () => ({ app: 'Calculator', verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: '1',
  expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' } });

function fakeDesktopOs() {
  const dir = mkdtempSync(join(tmpdir(), 'qv-d1-fake-'));
  const scenarioPath = join(dir, 'scenario.json');
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(PRESS_ONE));
  writeFileSync(logPath, '');
  const clientFor = () => new runtime.AgentDesktopClient({ command: process.execPath, prefixArgs: [FAKE_DESKTOP],
    env: { ...process.env, AGENT_DESKTOP_FAKE_SCENARIO: scenarioPath, AGENT_DESKTOP_FAKE_LOG: logPath }, timeoutMs: 5000 });
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const clicks = () => log().filter((m) => m.method === 'tools/call' && m.params?.name === 'desktop_click').length;
  return { clientFor, clicks };
}

test('D1-desktop-wiring: a desktop drive whose sign-in goes stale before the person\'s yes to a press presses nothing (a DENIED computer_use.act line, SESSION_NOT_FRESH)', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-d1-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'a project\n');
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, () => ({ status: cloud.beat })],
  ]);
  let clock = 1_000_000;
  const now = () => clock;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now, cwd: proj, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const os = fakeDesktopOs();
  // The person's window outlives the 100 s jump below (a 10 s expiry would end the run as DESKTOP_WATCHER_LOST, which also
  // presses nothing, and the row would pass for the wrong reason).
  const watcher = createWatcherHolder({ now, expiryMs: 10 * 60_000 });
  const box = { h: null, secret: null, asked: 0, beat: null, watcherLive: null };
  const baseEnv = { ...process.env };
  delete baseEnv.SCARLOOP_TRACE_FILE;
  const h = await startHarness({
    ...makeDeps({ ...opts, makeProvider: () => { throw new Error('SCARLOOP_MODEL_FORBIDDEN'); } }),
    desktopWatcher: watcher, desktopFindBinary: () => ({ ...BIN }), desktopRunSeam: true, platform: 'darwin',
    desktopBinaryHooks: { exists: () => true }, desktopCheckBinary: (cfg) => ({ binPath: cfg.binPath, binSha256: cfg.binSha256 }),
    desktopVersionProbe: async () => '1.2.0', desktopPermissions: async () => ({ accessibility: 'granted' }),
    desktopClient: os.clientFor, env: baseEnv, freshRetryTimeoutMs: 200,
    // The person's yes (the harness's test seam for the watcher's answer): the sign-in goes stale first, then yes.
    desktopPersonAsk: async () => {
      box.asked += 1;
      cloud.beat = 503;
      clock += 100_000;
      box.watcherLive = watcher.current() !== null;
      box.beat = await within(box.h.beatNow(), 5000, 'the heartbeat did not settle');
      return true;
    },
  });
  box.h = h;
  t.after(() => h.stop());
  box.secret = watcher.register().secret;
  const post = (path, body) => harnessRequest(h.socketPath, 'POST', path, body, 30_000);
  assert.equal((await post('/v1/desktop/config', { op: 'enable', consented: true, workspaceId: WS, watcherSecret: box.secret })).status, 200);
  assert.equal((await post('/v1/desktop/rules', { op: 'allow', app: 'Calculator', element: '1', watcherSecret: box.secret })).status, 200);
  const r = await within(post('/v1/drive/open', { prompt: 'press 1 in Calculator', cwd: proj, desktop: true }), 20_000, 'the drive did not open');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const driveId = r.body.driveId;
  const step = post('/v1/drive/step', { driveId, turn: r.body.turn, calls: [{ name: ACT, args: press() }], waitMs: 300 });
  step.catch(() => {});
  const actDenied = () => readAudit(h.paths.audit).filter((l) => l.tool === ACT && l.state === 'DENIED' && JSON.stringify(l).includes('SESSION_NOT_FRESH'));
  const seen = await until(() => actDenied().length >= 1 || os.clicks() > 0, 15_000);
  await within(step, 15_000, 'the drive step did not answer');
  const lines = readAudit(h.paths.audit);
  assert.equal(box.asked, 1, 'the person was asked once (the press reached its yes): ' + lineList(lines));
  assert.equal(box.beat, 'STALE');
  assert.equal(box.watcherLive, true, 'the watcher was still live (the run was not lost to it)');
  assert.equal(lines.filter((l) => l.tool === ACT && JSON.stringify(l).includes('PERSON_DECLINED')).length, 0, 'the yes was read as a no: ' + lineList(lines));
  assert.equal(os.clicks(), 0, 'a press landed after a yes on a stale sign-in');
  assert.ok(seen && actDenied().length === 1, 'one DENIED computer_use.act line naming SESSION_NOT_FRESH: ' + lineList(lines));
  await post('/v1/drive/cancel', { driveId });
});

// =====================================================================================================================
// B1: the team-merge rollback exception
const A = 'notes/a.md';
const B = 'notes/b.md';
const A0 = 'Alpha note: ship the beta on Friday.\n';
const B0 = 'Beta note: call the vendor.\n';

// A job-helpers world whose /heartbeat answers cloud.beat (the world's own fetch always answers 204).
async function mergeWorld(extraDeps = (_w, _cloud) => ({})) {
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const ref = { w: null };
  const w = await world({ files: { [A]: A0, [B]: B0 }, deps: { fetch, freshRetryTimeoutMs: 200, ...extraDeps(ref, cloud) } });
  ref.w = w;
  return { w, cloud };
}

test('B1-rollback-own-write: a merge whose sign-in goes stale after file 1: file 2 refused SESSION_NOT_FRESH, file 1 restored by ONE signed harness.rollback_own_write line, the chain verifies', async (t) => {
  const { w } = await mergeWorld((ref, cloud) => ({
    // 100 s pass after file 1 and the cloud stops answering (no heartbeat in between).
    teamMergeAfterWrite: async (p) => { if (p === A) { cloud.beat = 503; ref.w.set(ref.w.now() + 100_000); } },
  }));
  t.after(() => w.stop());
  assert.equal(await w.beat(), 'READY');
  const r = await within(w.req('POST', '/v1/team-merge', { cwd: w.project, key: 'piece-b1', files: [
    { path: A, content: 'Alpha, merged.\n', baseSha256: sha(A0) }, { path: B, content: 'Beta, merged.\n', baseSha256: sha(B0) }] }), 20_000, 'the merge did not answer');
  const all = w.chain();
  const show = 'status=' + r.status + ' body=' + JSON.stringify(r.body).slice(0, 500) + ' lines=' + lineList(all);
  assert.equal(r.status, 200, show);
  assert.deepEqual(r.body.merged, [A], show);
  assert.equal(r.body.failed?.path, B, show);
  assert.ok(String(r.body.failed?.reason ?? '').includes(STALE_WORDS), 'the refusal of file 2 holds the stale sentence: ' + show);
  // File 2 refused SESSION_NOT_FRESH, nothing on disk for it.
  const writes = all.filter((l) => l.tool === 'file.write' && l.state !== 'PENDING');
  const refusedB = writes.filter((l) => l.state === 'DENIED' && l.ruleId === RULE);
  assert.equal(refusedB.length, 1, 'file 2 is refused as not fresh: ' + show);
  assert.equal(refusedB[0].reason, STALE_WORDS);
  assert.equal(readFileSync(join(w.project, B), 'utf8'), B0, 'file 2 changed');
  // File 1 put back.
  assert.equal(readFileSync(join(w.project, A), 'utf8'), A0, 'file 1 was not restored: ' + show);
  assert.equal(r.body.restored, true, show);
  // ONE signed restore line, the harness's own, naming the exception.
  const restores = all.filter((l) => l.tool === 'checkpoint.restore' && l.state !== 'PENDING');
  assert.equal(restores.length, 1, 'one checkpoint.restore outcome line: ' + show);
  assert.equal(restores[0].ruleId, 'harness.rollback_own_write', show);
  assert.equal(restores[0].ruleVersion, 1);
  assert.ok(String(restores[0].reason ?? '').startsWith(ROLLBACK_START), 'the reason names the exception: ' + restores[0].reason);
  assert.ok(String(restores[0].reason).includes(A), 'the reason names the restored path: ' + restores[0].reason);
  const v = w.chainOk();
  assert.equal(v.ok, true, 'the signed chain verifies: ' + JSON.stringify(v));
});

test('B1b-restore-other-run: while not fresh, /v1/undo of an earlier run\'s checkpoint is refused and the file is unchanged', async (t) => {
  const { w, cloud } = await mergeWorld();
  t.after(() => w.stop());
  assert.equal(await w.beat(), 'READY');
  // An earlier run (a merge while fresh) leaves its restore point.
  const first = await within(w.req('POST', '/v1/team-merge', { cwd: w.project, key: 'piece-old', files: [{ path: A, content: 'Alpha, merged.\n', baseSha256: sha(A0) }] }), 20_000, 'the first merge did not answer');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.merged, [A], JSON.stringify(first.body));
  // The sign-in goes stale.
  cloud.beat = 503;
  w.set(w.now() + 100_000);
  assert.equal(await w.beat(), 'STALE');
  const before = w.chain().length;
  const r = await within(w.req('POST', '/v1/undo', { run: 'piece-old' }), 20_000, 'the undo did not answer');
  const added = w.chain().slice(before);
  const show = 'status=' + r.status + ' body=' + JSON.stringify(r.body).slice(0, 400) + ' new lines=' + lineList(added);
  assert.equal(readFileSync(join(w.project, A), 'utf8'), 'Alpha, merged.\n', 'a restore of another run landed on a stale sign-in: ' + show);
  assert.equal(added.filter((l) => l.tool === 'checkpoint.restore' && (l.state === 'VERIFIED' || l.state === 'UNCERTAIN')).length, 0, show);
  const deniedLine = added.filter((l) => l.tool === 'checkpoint.restore' && l.state === 'DENIED' && l.ruleId === RULE);
  if (deniedLine.length === 0) {
    assert.equal(r.status, 409, show);
    assert.equal(r.body.error, STALE_WORDS, 'the route answers the stale sentence (never "run scarloop login" alone): ' + show);
    assert.equal(r.body.code, 'SIGNIN_STALE', show);
  } else {
    assert.equal(deniedLine.length, 1, show);
    assert.equal(deniedLine[0].reason, STALE_WORDS, show);
    assert.notEqual(r.status, 200, show);
  }
  const v = w.chainOk();
  assert.equal(v.ok, true, 'the signed chain verifies: ' + JSON.stringify(v));
});

// =====================================================================================================================
// H1-H3: the three not-fresh checks that stayed green under mutation (runAutonomous's gate branch, gateCheck, practiceTest)
test('H1-autonomous-gate-unit: a gate refused as not fresh makes runAutonomous wait and run the gates again (PASSED), never REFUSED', async () => {
  const events = [];
  const sleeps = [];
  let gates = 0;
  let turns = 0;
  const spec = { objective: 'keep it green', gates: ['node --version'], maxTurns: 3, maxTokens: 50_000, maxWallClockMs: 600_000 };
  const a = await within(runAutonomous({
    spec, base: 'The objective of this session:\nkeep it green',
    fresh: () => true, // fresh at the top of every turn and before the gates: only the gate's own answer says not fresh
    runTurn: async () => { turns += 1; return { state: 'VERIFIED', usage: { totalTokens: 10 }, runId: 'run-' + turns, answer: 'changed one file' }; },
    runGate: async (command) => {
      gates += 1;
      if (gates === 1) return { command, state: 'DENIED', ruleId: RULE, ruleVersion: 0, readbackDigest: null, exitCode: null, output: '', reason: STALE_COMMAND_WORDS };
      return { command, state: 'VERIFIED', ruleId: 'shell.allow', ruleVersion: 1, readbackDigest: 'd'.repeat(64), exitCode: 0, output: 'v22.0.0\n', reason: null };
    },
    // The injectable sleep: returns at once (one turn of the event loop, so within()'s timer can still fire on a loop).
    sleep: async (ms) => { sleeps.push(ms); if (sleeps.length > 50) throw new Error('the loop slept more than 50 times'); await new Promise((r) => setImmediate(r)); },
    emit: (e) => events.push(e),
  }), 5000, 'runAutonomous did not end');
  const observed = 'summary=' + JSON.stringify(a).slice(0, 500) + ' gates=' + gates + ' sleeps=' + JSON.stringify(sleeps) + ' events=' + JSON.stringify(events.map((e) => e.phase));
  assert.notEqual(a.state, 'REFUSED', 'a gate refused as not fresh ended the loop REFUSED: ' + observed);
  assert.equal(a.state, 'PASSED', observed);
  assert.equal(gates, 2, 'runGate was not called again after the not-fresh refusal: ' + observed);
  const waiting = events.filter((e) => e.type === 'autonomous' && e.phase === 'waiting');
  assert.equal(waiting.length, 1, 'one waiting report: ' + observed);
  assert.equal(waiting[0].reason, STALE_WORDS);
  assert.equal(sleeps.length, 1, 'one wait before the gates ran again: ' + observed);
  assert.equal(turns, 1, 'the wait spent a turn: ' + observed);
  assert.equal(a.checks?.length, 1, observed);
  assert.equal(a.checks[0].pass, true, observed);
});

test('H2-gate-check-stale: /autonomous, the sign-in goes stale at the gate check and stays stale: ONE DENIED SESSION_NOT_FRESH shell.run line (command sentence), no other shell.run line', async (t) => {
  // Why the clock: runAutonomous looks at the sign-in (freshNow) right before it calls runGate, and nothing the test can
  // reach runs between that look and gateCheck's own. So the harness clock (deps.now) jumps 100 s and the cloud stops
  // answering at the FIRST read made with gateCheck on the call stack (fresh() inside gateCheck's freshNow). From then
  // on the sign-in is not fresh and stays so (503 with a frozen clock; FRESH_ON_DEMAND_MS keeps later looks to fresh()).
  const flip = { at: null };
  const c = await harness([{ text: 'nothing to change' }], (cc) => ({
    freshRetryTimeoutMs: 200,
    now: () => {
      if (flip.at === null && /\bgateCheck\b/.test(String(new Error().stack ?? ''))) {
        flip.at = cc.now();
        cc.cloud.beat = 503;
        cc.tick(100_000);
      }
      return cc.now();
    },
  }), { sandboxBinary: existsSync(RUNNER) ? RUNNER : null });
  t.after(() => c.h.stop());
  const events = [];
  const spec = { objective: 'keep it green', gates: ['node --version'], maxTurns: 2, maxTokens: 50_000, maxWallClockMs: 600_000 };
  const run = autonomousRun(c, spec, events, 30_000);
  run.catch(() => {});
  const isWaiting = (e) => e.type === 'autonomous' && e.phase === 'waiting';
  // The loop waits for ever on a sign-in that stays stale (its own 5 s timer, the time limit is real time): once it
  // reports waiting (or ended some other way), it is cancelled with its token.
  await until(() => events.some(isWaiting) || events.some((e) => e.type === 'result'), 15_000);
  const token = events.find((e) => e.type === 'run')?.cancelToken;
  if (token) await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token }, 5000).catch(() => {});
  const r = await run;
  const a = summaryOf(r, events);
  const shell = readAudit(c.h.paths.audit).filter((l) => l.tool === 'shell.run');
  const observed = 'autonomous=' + JSON.stringify(a).slice(0, 400) + ' shell=' + lineList(shell) + ' cloud=' + JSON.stringify(c.cloud.seen) + ' events=' + evShow(events);
  assert.ok(flip.at !== null, 'the gate check was never reached: ' + observed);
  assert.equal(shell.length, 1, 'exactly one shell.run line (the refusal), no command ran: ' + observed);
  assert.equal(shell[0].state, 'DENIED', observed);
  assert.equal(shell[0].ruleId, RULE, observed);
  assert.equal(shell[0].reason, STALE_COMMAND_WORDS, 'the refused gate check reads the stale-command sentence');
  const waiting = events.filter(isWaiting);
  assert.equal(waiting.length, 1, 'one waiting report: ' + observed);
  assert.equal(waiting[0].reason, STALE_WORDS);
  assert.ok(a, 'no autonomous summary: ' + JSON.stringify(r.body).slice(0, 400));
  assert.notEqual(a.state, 'REFUSED', 'REFUSED for the sign-in: ' + observed);
  assert.equal(a.state, 'CANCELLED', observed);
});

// A task practice.mjs checkTask accepts: its test fails on the starting files (so the red-first run is the first shell.run).
const PRACTICE_TASK = {
  title: 'Fix the sum',
  prompt: 'Make the function sum in sum.mjs return the sum of its two numbers a and b.',
  files: { 'sum.mjs': 'export function sum(a, b) {\n  return 0;\n}\n' },
  test: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.mjs';\n\ntest('adds two numbers', () => {\n  assert.equal(sum(1, 2), 3);\n});\n",
};

test('H3-practice-test-stale: /v1/practice, the sign-in goes stale while the model proposes: practiceTest signs ONE DENIED SESSION_NOT_FRESH shell.run line (command sentence), no other shell.run line', async (t) => {
  // The route's own look (freshNow) passes; the proposal (the scripted model's first answer) is where the sign-in goes
  // stale, so the red-first test run (practiceTest) is the first thing that finds it not fresh. It stays not fresh.
  const c = await harness([
    async (cc) => {
      cc.cloud.beat = 503;
      cc.tick(100_000);
      assert.equal(await within(cc.h.beatNow(), 5000, 'the heartbeat did not settle'), 'STALE');
      return { text: JSON.stringify({ tasks: [PRACTICE_TASK] }) };
    },
    { text: 'nothing to change' },
  ], () => ({ freshRetryTimeoutMs: 200 }), { sandboxBinary: existsSync(RUNNER) ? RUNNER : null });
  t.after(() => c.h.stop());
  const r = await within(harnessRequest(c.h.socketPath, 'POST', '/v1/practice', { n: 1 }, 30_000), 30_000, 'the practice call did not answer');
  const shell = readAudit(c.h.paths.audit).filter((l) => l.tool === 'shell.run');
  const observed = 'status=' + r.status + ' body=' + JSON.stringify(r.body).slice(0, 600) + ' shell=' + lineList(shell) + ' cloud=' + JSON.stringify(c.cloud.seen);
  assert.equal(r.status, 200, observed);
  assert.equal(c.cloud.beat, 503, 'the sign-in stayed not fresh');
  assert.equal(shell.length, 1, 'exactly one shell.run line (the refusal), no test command ran: ' + observed);
  assert.equal(shell[0].state, 'DENIED', observed);
  assert.equal(shell[0].ruleId, RULE, observed);
  assert.equal(shell[0].reason, STALE_COMMAND_WORDS, 'the refused test run reads the stale-command sentence');
  const row = r.body?.tasks?.[0];
  assert.equal(row?.outcome, 'skipped', observed);
  assert.match(String(row?.why ?? ''), /^the test cannot run on the starting files/, observed);
  assert.equal(c.requests.length, 1, 'only the proposal reached the model (no solve ran): ' + observed);
});

// =====================================================================================================================
// Review round 3: (the restore path is chosen at the restore, whatever stopped the merge)
const HAND = 'changed by hand\n';
const CHANGED_START = 'the file changed since the piece started';

test('A7-rollback-any-stop: the sign-in goes stale after file 1 and file 2 was changed by hand: the merge stops on the hand change and the restore is harness.rollback_own_write, never local_files.allow_rest', async (t) => {
  const { w } = await mergeWorld((ref, cloud) => ({
    // After file 1: 100 s pass, the cloud stops answering, and the person edits file 2 by hand.
    teamMergeAfterWrite: async (p) => {
      if (p !== A) return;
      cloud.beat = 503;
      ref.w.set(ref.w.now() + 100_000);
      writeFileSync(join(ref.w.project, B), HAND);
    },
  }));
  t.after(() => w.stop());
  assert.equal(await w.beat(), 'READY');
  const r = await within(w.req('POST', '/v1/team-merge', { cwd: w.project, key: 'piece-a7', files: [
    { path: A, content: 'Alpha, merged.\n', baseSha256: sha(A0) }, { path: B, content: 'Beta, merged.\n', baseSha256: sha(B0) }] }), 20_000, 'the merge did not answer');
  const all = w.chain();
  const show = 'status=' + r.status + ' body=' + JSON.stringify(r.body).slice(0, 500) + ' lines=' + lineList(all);
  assert.equal(r.status, 200, show);
  assert.deepEqual(r.body.merged, [A], show);
  assert.equal(r.body.failed?.path, B, show);
  // The stop is the hand change (the base check), not a freshness line: the row is about "whatever stopped the merge".
  assert.ok(String(r.body.failed?.reason ?? '').startsWith(CHANGED_START), 'the merge did not stop on the hand change: ' + show);
  assert.equal(all.filter((l) => l.tool === 'file.write' && l.ruleId === RULE).length, 0, 'file 2 was refused as not fresh (the row needs the hand-change stop): ' + show);
  // The restore that runs while the sign-in is not fresh is the named exception, signed by the harness.
  const restores = all.filter((l) => l.tool === 'checkpoint.restore' && l.state !== 'PENDING');
  assert.equal(restores.length, 1, 'one checkpoint.restore outcome line: ' + show);
  assert.notEqual(restores[0].ruleId, 'local_files.allow_rest', 'the bare restore ran while the sign-in was not fresh: ' + show);
  assert.equal(restores[0].ruleId, 'harness.rollback_own_write', show);
  assert.equal(restores[0].ruleVersion, 1, show);
  assert.ok(String(restores[0].reason ?? '').startsWith(ROLLBACK_START), 'the reason names the exception: ' + restores[0].reason);
  assert.ok(String(restores[0].reason).includes(A), 'the reason names the restored path: ' + restores[0].reason);
  // File 1 put back; the person's hand change to file 2 kept (the rollback restores only this merge's own writes).
  assert.equal(readFileSync(join(w.project, A), 'utf8'), A0, 'file 1 was not restored: ' + show);
  assert.equal(readFileSync(join(w.project, B), 'utf8'), HAND, 'the hand change to file 2 was overwritten: ' + show);
  assert.equal(r.body.restored, true, show);
  const v = w.chainOk();
  assert.equal(v.ok, true, 'the signed chain verifies: ' + JSON.stringify(v));
});

test('A7-rollback-any-stop (control): a fresh merge stopped by a hand change uses the normal restore, not the exception', async (t) => {
  const { w } = await mergeWorld((ref) => ({
    teamMergeAfterWrite: async (p) => { if (p === A) writeFileSync(join(ref.w.project, B), HAND); },
  }));
  t.after(() => w.stop());
  assert.equal(await w.beat(), 'READY');
  const r = await within(w.req('POST', '/v1/team-merge', { cwd: w.project, key: 'piece-a7c', files: [
    { path: A, content: 'Alpha, merged.\n', baseSha256: sha(A0) }, { path: B, content: 'Beta, merged.\n', baseSha256: sha(B0) }] }), 20_000, 'the merge did not answer');
  const all = w.chain();
  const show = 'status=' + r.status + ' body=' + JSON.stringify(r.body).slice(0, 500) + ' lines=' + lineList(all);
  assert.equal(r.status, 200, show);
  assert.deepEqual(r.body.merged, [A], show);
  assert.ok(String(r.body.failed?.reason ?? '').startsWith(CHANGED_START), show);
  const restores = all.filter((l) => l.tool === 'checkpoint.restore' && l.state !== 'PENDING');
  assert.equal(restores.length, 1, show);
  // On a fresh sign-in the normal restore runs. b.md was changed by hand, so the store skips it and the outcome is
  // UNCERTAIN (checkpoint.restore:UNCERTAIN:local_files.allow_rest); the row pins the rule, not the state.
  assert.equal(restores[0].ruleId, 'local_files.allow_rest', 'a fresh restore did not use the normal rule: ' + show);
  assert.equal(all.filter((l) => l.ruleId === 'harness.rollback_own_write').length, 0, 'a fresh restore used the not-fresh exception: ' + show);
  assert.equal(readFileSync(join(w.project, A), 'utf8'), A0, 'file 1 was not restored: ' + show);
  assert.equal(r.body.restored, true, show);
});

// =====================================================================================================================
// Review round 3: W1 (the views follow what happened, not the start-of-run writable flag)
const REFUSED_NOT_FRESH = 'some changes were refused: the sign-in was not fresh (see the steps)';
const SIGNIN_TALK = /read-only|sign in again|sign-in|signed in/;
const PLAIN = { color: false };
const headOf = (view) => view.split('\n').find((l) => /SCARLOOP/.test(l)) ?? '';

// A fake harness socket for `scarloop run` (main(['run', ...])): health READY, and POST /v1/agent-runs answers `body`.
async function runLineServer(t, body) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const socket = harnessPaths(home).socket;
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const server = createServer((rq, res) => {
    rq.resume();
    rq.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (rq.method === 'POST' && rq.url === '/v1/agent-runs') res.end(JSON.stringify(body));
      else if (rq.method === 'GET' && rq.url === '/v1/health') res.end(JSON.stringify({ ...recordedHealth('READY').body, lastHeartbeatOkAt: Date.now() }));
      else { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(socket, ok); });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { ...makeDeps({ home, homeDir: userHome, cwd: proj }), scarloopHome: home, homeDir: userHome, cwd: proj };
}

// The editor verdict text of one recorded/transformed run through serveAcp with a fake harness.
async function editorVerdict(t, run) {
  const { homeDir, proj } = homeAndProject();
  const f = acpFakeHarness({ health: () => recordedHealth('READY'), runs: [run] });
  const c = acpStartServer({ harness: f.harness, homeDir });
  t.after(() => c.end());
  await acpInit(c);
  const opened = await acpOpen(c, { cwd: proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  const sessionId = opened.result.sessionId;
  const reply = await within(c.reply(acpPrompt(c, sessionId, 'write a')), 5000, 'the editor prompt did not answer');
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  const text = acpMessages(c, sessionId).find((m) => m.messageId === 'verdict-' + run.result.body.runId)?.text;
  assert.ok(text !== undefined, 'no verdict message: ' + JSON.stringify(acpMessages(c, sessionId)));
  return text;
}

test('W1-views-follow-the-run: a run started just after the lid opened writes its file; no view says read-only or sign in again', async (t) => {
  const c = await harness([{ calls: [['file.write', { path: 'lid.txt', content: 'lid\n' }]] }, { text: 'done' }]);
  t.after(() => c.h.stop());
  // The lid was closed: the cloud did not answer and 100 s passed.
  c.cloud.beat = 503;
  c.tick(100_000);
  assert.equal(await within(c.h.beatNow(), 5000, 'the heartbeat did not settle'), 'STALE');
  // The computer is back: the cloud answers again; nobody calls beatNow before the run starts.
  c.cloud.beat = 204;
  const r = await within(harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'p', task: 'p', cwd: c.proj, entry: 'interactive', mode: 'auto' }, () => {}, 30_000), 20_000, 'the run did not end');
  const b = r.body;
  const observed = 'writable=' + b?.writable + ' state=' + b?.state + ' steps=' + lineList(b?.toolCalls ?? []);
  assert.equal(r.status, 200, JSON.stringify(b).slice(0, 400));
  assert.equal(existsSync(join(c.proj, 'lid.txt')), true, 'the write did not land: ' + observed);
  assert.ok(b.toolCalls.some((x) => x.tool === 'file.write' && x.state === 'VERIFIED'), observed);
  assert.equal(b.toolCalls.filter((x) => x.ruleId === RULE).length, 0, observed);
  // The terminal views (the full view and its head; the compact attention line).
  const view = renderRun(b, 'p', PLAIN);
  assert.doesNotMatch(headOf(view), SIGNIN_TALK, 'the head: ' + headOf(view));
  assert.doesNotMatch(view, /read-only|sign in again/, 'the view calls a run that wrote a file read-only: ' + observed);
  assert.ok(!view.includes(REFUSED_NOT_FRESH), 'no step was refused for the sign-in');
  assert.doesNotMatch(String(attentionOf(b) ?? ''), SIGNIN_TALK, 'the attention line: ' + attentionOf(b));
  // The `scarloop run` line of the same body.
  const deps = await runLineServer(t, b);
  const out = await within(main(['run', 'p'], deps), 10_000, 'scarloop run did not answer');
  const first = String(out.stdout).split('\n')[0];
  assert.equal(first, 'run ' + b.runId + ': ' + b.state, 'the scarloop run line: ' + JSON.stringify(out));
  assert.doesNotMatch(String(out.stdout), /read-only|sign in again/, String(out.stdout));
  // The editor verdict of the same body.
  const v = await editorVerdict(t, withBody('verified', { ...b }, 'the W1 body as the real harness sent it (started STALE, wrote)'));
  assert.doesNotMatch(v, /read-only|sign in again|could not change files|sign-in/, v);
});

test('W1-views-follow-the-run (refused): a step refused gateway.SESSION_NOT_FRESH is said with the one sentence in every view', async (t) => {
  // The recorded stale_write body: one file.write DENIED gateway.SESSION_NOT_FRESH (and writable false).
  const stale = runOf('stale_write');
  const sb = stale.result.body;
  assert.ok(sb.toolCalls.some((x) => x.ruleId === RULE), 'the recorded stale_write has no SESSION_NOT_FRESH step');
  // The same step under writable TRUE: the views follow the step, not the flag.
  for (const [label, b] of [['writable false', sb], ['writable true', { ...sb, writable: true }]]) {
    const view = renderRun(b, 'p', PLAIN);
    assert.ok(view.includes(REFUSED_NOT_FRESH), label + ': the terminal view: ' + view);
    assert.doesNotMatch(view, /read-only|sign in again/, label + ': ' + view);
    const att = String(attentionOf(b) ?? '');
    assert.ok(att.includes(REFUSED_NOT_FRESH), label + ': the attention line: ' + att);
    assert.doesNotMatch(att, /read-only|sign in again/, label + ': ' + att);
    const deps = await runLineServer(t, b);
    const out = await within(main(['run', 'p'], deps), 10_000, 'scarloop run did not answer');
    assert.ok(String(out.stdout).includes(REFUSED_NOT_FRESH), label + ': the scarloop run line: ' + JSON.stringify(out));
    assert.doesNotMatch(String(out.stdout), /read-only|sign in again/, label + ': ' + out.stdout);
  }
  // The editor verdict: the sentence, as its own line.
  const v = await editorVerdict(t, stale);
  assert.ok(v.split('\n').includes(REFUSED_NOT_FRESH), v);
  assert.doesNotMatch(v, /read-only|sign in again|could not change files/, v);
  const vTrue = await editorVerdict(t, withBody('stale_write', { writable: true }, 'the same refused step under writable true: the verdict follows the step'));
  assert.ok(vTrue.split('\n').includes(REFUSED_NOT_FRESH), vTrue);
  // Control: writable false with no such step (a run that wrote): nothing about the sign-in anywhere.
  const wrote = { ...runOf('verified').result.body, writable: false };
  assert.doesNotMatch(renderRun(wrote, 'p', PLAIN), SIGNIN_TALK);
  assert.doesNotMatch(String(attentionOf(wrote) ?? ''), SIGNIN_TALK);
  const deps = await runLineServer(t, wrote);
  const out = await within(main(['run', 'p'], deps), 10_000, 'scarloop run did not answer');
  assert.equal(String(out.stdout).split('\n')[0], 'run ' + wrote.runId + ': VERIFIED', JSON.stringify(out));
  const vw = await editorVerdict(t, withBody('verified', { writable: false }, 'writable false over a run that wrote'));
  assert.doesNotMatch(vw, /read-only|sign in again|could not change files|sign-in/, vw);
});
