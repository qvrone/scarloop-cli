// Plan B1, lessons part: failed, refused or unconfirmed runs teach lessons by themselves, in the background, through
// refine.mjs's own machinery (2 replays, kept only if both went better). Scripted model only: no real model is called
// anywhere in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFailureLearner, failureLearningState, learnFailuresPerDay, learnFailuresSwitch, LEARN_FAILURES_PER_DAY, turnOfRun,
} from '../src/failure-learner.mjs';
import { lessonStore, realLessons } from '../src/refine.mjs';
import { improveLog } from '../src/improve-log.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { FORM, FORM_TEXT as LESSON, pickForm } from './lesson-forms.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const REFUSED = { runId: 'f1', state: 'REFUSED', toolCalls: [{ tool: 'shell.run', state: 'DENIED', reason: 'network: curl reaches the network' }], readCheck: null, world: null };
const UNCONFIRMED = { runId: 'f2', state: 'UNCERTAIN', toolCalls: [{ tool: 'file.write', state: 'UNCERTAIN', reason: 'read-back differs' }], readCheck: null, world: null };
const FAILED = { runId: 'f3', state: 'INCOMPLETE', toolCalls: [{ tool: 'file.edit', state: 'FAILED', reason: 'no match' }], readCheck: null, world: null };
const OK = { runId: 'ok', state: 'VERIFIED', toolCalls: [{ tool: 'file.write', state: 'VERIFIED' }], readCheck: null, world: null };
const BETTER = (n) => ({ runId: 'rp' + n, state: 'NO_EFFECTS', toolCalls: [{ tool: 'web.read', state: 'READ' }] });
const WORSE = (n) => ({ runId: 'rp' + n, state: 'REFUSED', toolCalls: [{ tool: 'shell.run', state: 'DENIED' }] });

/** A learner with hand-fired timers, a scripted model and scripted replays. */
function rig({ replays = [BETTER, BETTER], reply = pickForm, busy = () => false, switchNow = () => 'on', perDay = () => 3, now = () => Date.UTC(2026, 11, 21, 10), onReplay, onPropose } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-fl-'));
  const store = lessonStore(home);
  const timers = [];
  const calls = { propose: 0, replay: 0, recorded: [], serialized: 0 };
  let learner;
  learner = createFailureLearner({
    scarloopHome: home, homeDir: home, store, busy, switchNow, perDay, now, quietMs: 30_000, pollMs: 5,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    serialize: async (fn) => { calls.serialized += 1; return fn(); },
    propose: async (prompt) => { calls.propose += 1; onPropose?.(); return typeof reply === 'function' ? reply(prompt) : reply; },
    replay: async (task, lessonTexts) => { const k = calls.replay++; await onReplay?.(learner, task, lessonTexts); return replays[k](k + 1); },
    record: (v, extra) => calls.recorded.push({ v, extra }),
  });
  const fire = async () => { while (timers.length) { const t = timers.shift(); t.fn(); await learner.idlePromise(); } };
  return { home, store, learner, calls, timers, fire };
}
const P = mkdtempSync(join(tmpdir(), 'scarloop-flp-'));
writeFileSync(join(P, 'a.txt'), 'hello');
const failNote = (body, extra = {}) => ({ task: 'fetch example.com', cwd: null, body, ...extra });

test('FL-1: a refused run is queued, a background step proposes one lesson, replays it twice, keeps it only when both went better', async () => {
  const r = rig();
  const q = r.learner.note({ ...failNote(REFUSED), cwd: P });
  assert.deepEqual(q, { queued: true, why: null });
  // Nothing ran in the run's own path: no model call, no replay, only a timer armed for the quiet period.
  assert.equal(r.calls.propose, 0);
  assert.equal(r.calls.replay, 0);
  assert.equal(r.timers.length, 1);
  assert.equal(r.timers[0].ms, 30_000);
  await r.fire();
  assert.equal(r.calls.propose, 1);
  assert.equal(r.calls.replay, 2);
  const kept = r.store.load();
  assert.equal(kept.length, 1);
  assert.match(kept[0].text, /^When shell\.run ends with DENIED: /);
  assert.equal(kept[0].origin, 'failure');
  assert.deepEqual(kept[0].from.runIds, ['f1']);
  assert.deepEqual(kept[0].proof.replayRunIds, ['rp1', 'rp2']);
  // A lesson learned from a failure is read by the person's own runs (only practice lessons are kept out).
  assert.equal(realLessons(kept).length, 1);
  // The same improve record as /refine, marked where it came from.
  assert.equal(r.calls.recorded.length, 1);
  assert.equal(r.calls.recorded[0].extra.origin, 'failure');
  assert.equal(r.calls.recorded[0].v[0].kind, 'lesson');
  assert.equal(r.calls.recorded[0].v[0].kept, true);
  assert.equal(r.calls.recorded[0].v[0].heldOut.cases, 2);
  // Read back from disk: one attempt spent today, the outcome recorded.
  const st = JSON.parse(readFileSync(join(r.home, 'failure-learning.json'), 'utf8'));
  assert.equal(st.attempts, 1);
  assert.equal(st.day, '2026-12-21');
  assert.equal(st.recent.at(-1).kept, true);
});

test('FL-2: the keep rule is refine\'s: one replay not better and the lesson is not kept', async () => {
  const second = rig({ replays: [BETTER, WORSE] });
  second.learner.note({ ...failNote(REFUSED), cwd: P });
  await second.fire();
  assert.equal(second.calls.replay, 2);
  assert.equal(second.store.load().length, 0);
  assert.match(second.learner.state.load().recent.at(-1).why, /replay 2 was not better/);
  // A worse first replay stops at once: no second model run is spent.
  const first = rig({ replays: [WORSE, BETTER] });
  first.learner.note({ ...failNote(REFUSED), cwd: P });
  await first.fire();
  assert.equal(first.calls.replay, 1);
  assert.equal(first.store.load().length, 0);
});

test('FL-3: refused, unconfirmed and failed runs queue; a successful, empty or cancelled run never does', async () => {
  for (const body of [REFUSED, UNCONFIRMED, FAILED]) {
    const r = rig();
    assert.equal(r.learner.note({ ...failNote(body), cwd: P }).queued, true, body.state);
  }
  const r = rig();
  for (const body of [OK, { ...OK, state: 'NO_EFFECTS', toolCalls: [] }, { ...REFUSED, state: 'CANCELLED' },
    { ...OK, toolCalls: [{ tool: 'file.write', state: 'VERIFIED' }, { tool: 'shell.run', state: 'DENIED' }] }]) {
    assert.equal(r.learner.note({ ...failNote(body), cwd: P }).queued, false, JSON.stringify(body));
  }
  // A refusal with no step in the record (the front door's own refusal) has nothing to learn from.
  assert.match(r.learner.note({ ...failNote({ runId: 'fd', state: 'REFUSED', toolCalls: [] }), cwd: P }).why, /nothing to learn/);
  // No project, or a driven run, is not replayed.
  assert.match(r.learner.note(failNote(REFUSED)).why, /no project/);
  assert.match(r.learner.note({ ...failNote(REFUSED), cwd: P, driven: true }).why, /driven/);
  assert.equal(r.learner.pending(), 0);
  await r.fire();
  assert.equal(r.calls.propose, 0);
  assert.equal(r.calls.replay, 0);
});

test('FL-4: a replay or practice run never queues itself, and nothing is noted while one of our replays runs', async () => {
  const r = rig();
  assert.match(r.learner.note({ ...failNote(REFUSED), cwd: P, lessonsOverride: [LESSON] }).why, /replay or practice/);
  assert.match(r.learner.note({ ...failNote(REFUSED), cwd: P, replay: true }).why, /replay or practice/);
  // A replay that itself ends refused (as a person's run would look) does not queue while our replay is running.
  const seen = [];
  const loop = rig({ onReplay: (learner) => { seen.push(learner.note({ task: 'fetch example.com', cwd: P, body: { ...REFUSED, runId: 'inner' } })); } });
  loop.learner.note({ ...failNote(REFUSED), cwd: P });
  await loop.fire();
  assert.equal(seen.length, 2);
  for (const s of seen) assert.equal(s.queued, false);
  assert.equal(loop.learner.pending(), 0);
  assert.equal(loop.calls.propose, 1, 'no second learning round from its own replays');
});

test('FL-5: budget: one lesson per failure (at most 2 replays), and the per-day cap holds across runs and resets on a new UTC day', async () => {
  // One failure asks for one form, so at most 2 replays are spent.
  const r = rig({ replays: [BETTER, BETTER, BETTER, BETTER] });
  r.learner.note({ ...failNote(REFUSED), cwd: P });
  await r.fire();
  assert.equal(r.calls.propose, 1);
  assert.equal(r.calls.replay, 2);
  assert.equal(r.store.load().length, 1);
  // Cap 1 a day: the first failure spends it; the second is refused at note time and never drained.
  let t = Date.UTC(2026, 11, 21, 23, 0);
  const c = rig({ perDay: () => 1, now: () => t, replays: [BETTER, BETTER, BETTER, BETTER] });
  assert.equal(c.learner.note({ ...failNote(REFUSED), cwd: P }).queued, true);
  assert.equal(c.learner.note({ ...failNote(UNCONFIRMED), task: 'write the file', cwd: P }).queued, true);
  await c.fire();
  assert.equal(c.calls.propose, 1, 'the second queued failure is not drained past the cap');
  assert.equal(c.learner.pending(), 0);
  assert.match(c.learner.state.load().recent.at(-1).why, /daily cap of 1/);
  assert.match(c.learner.note({ ...failNote(FAILED), task: 'edit it', cwd: P }).why, /daily cap/);
  // A new UTC day: the cap is fresh.
  t = Date.UTC(2026, 11, 22, 0, 5);
  assert.equal(c.learner.note({ ...failNote(FAILED), task: 'edit it', cwd: P }).queued, true);
  // The cap's sources: deps beat the environment beat the default (3); junk is ignored; 0 means none.
  assert.equal(learnFailuresPerDay({}), LEARN_FAILURES_PER_DAY);
  assert.equal(LEARN_FAILURES_PER_DAY, 3);
  assert.equal(learnFailuresPerDay({ env: { SCARLOOP_LEARN_FAILURES_PER_DAY: '7' } }), 7);
  assert.equal(learnFailuresPerDay({ env: { SCARLOOP_LEARN_FAILURES_PER_DAY: 'lots' } }), 3);
  assert.equal(learnFailuresPerDay({ env: { SCARLOOP_LEARN_FAILURES_PER_DAY: '999' } }), 3);
  assert.equal(learnFailuresPerDay({ deps: { learnFailuresPerDay: 0 }, env: { SCARLOOP_LEARN_FAILURES_PER_DAY: '7' } }), 0);
  const zero = rig({ perDay: () => 0 });
  assert.match(zero.learner.note({ ...failNote(REFUSED), cwd: P }).why, /daily cap/);
  // The queue is small and never holds the same task twice.
  const q = rig();
  assert.equal(q.learner.note({ ...failNote(REFUSED), cwd: P }).queued, true);
  assert.match(q.learner.note({ ...failNote(REFUSED), cwd: P }).why, /already queued/);
  for (let i = 0; i < 4; i++) assert.equal(q.learner.note({ ...failNote(REFUSED), task: 'task ' + i, cwd: P }).queued, true);
  assert.match(q.learner.note({ ...failNote(REFUSED), task: 'one more', cwd: P }).why, /queue is full/);
});

test('FL-6: the off switch: deps beat SCARLOOP_LEARN_FAILURES beat the saved setting; unset is off; off queues nothing', async () => {
  assert.equal(learnFailuresSwitch({}), 'off');
  assert.equal(learnFailuresSwitch({ settings: { learnFailures: 'on' } }), 'on');
  assert.equal(learnFailuresSwitch({ settings: { learnFailures: 'off' } }), 'off');
  assert.equal(learnFailuresSwitch({ env: { SCARLOOP_LEARN_FAILURES: 'on' }, settings: { learnFailures: 'off' } }), 'on');
  assert.equal(learnFailuresSwitch({ env: { SCARLOOP_LEARN_FAILURES: 'off' } }), 'off');
  assert.equal(learnFailuresSwitch({ deps: { learnFailures: 'on' }, env: { SCARLOOP_LEARN_FAILURES: 'off' } }), 'on');
  assert.equal(learnFailuresSwitch({ env: { SCARLOOP_LEARN_FAILURES: 'maybe' } }), 'off');
  const r = rig({ switchNow: () => 'off' });
  assert.deepEqual(r.learner.note({ ...failNote(REFUSED), cwd: P }), { queued: false, why: 'off' });
  assert.equal(r.timers.length, 0);
  // Turned off after queueing: the queued run is dropped, no model call is spent.
  let sw = 'on';
  const later = rig({ switchNow: () => sw });
  later.learner.note({ ...failNote(REFUSED), cwd: P });
  sw = 'off';
  await later.fire();
  assert.equal(later.calls.propose, 0);
});

test('FL-7: nothing runs in the reply path: the step waits while the harness is busy, and stop ends it', async () => {
  let busy = true;
  const r = rig({ busy: () => busy });
  r.learner.note({ ...failNote(REFUSED), cwd: P });
  // The quiet timer fires while a person's run holds the chain: the step only re-arms itself.
  const t = r.timers.shift();
  t.fn();
  assert.equal(r.calls.propose, 0);
  assert.equal(r.timers.length, 1);
  assert.equal(r.learner.idlePromise(), null, 'the background step did not start while busy');
  busy = false;
  await r.fire();
  assert.equal(r.calls.propose, 1);
  assert.equal(r.calls.replay, 2);
  assert.equal(r.calls.serialized, 2, 'every replay goes through the serialized chain');
  // A person's run that starts after the proposal: the replay waits for it, then goes through the chain.
  let busy2 = false;
  const mid = rig({ busy: () => busy2, onPropose: () => { busy2 = true; } });
  mid.learner.note({ ...failNote(REFUSED), cwd: P });
  const first = mid.timers.shift();
  first.fn();
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.equal(mid.calls.propose, 1);
  assert.equal(mid.calls.replay, 0, 'no replay while the person\'s run holds the harness');
  busy2 = false;
  await mid.fire();
  assert.equal(mid.calls.replay, 2);
  // stop(): the queue is dropped and no timer is left.
  const s = rig();
  s.learner.note({ ...failNote(REFUSED), cwd: P });
  s.learner.stop();
  assert.equal(s.timers.length, 0);
  assert.equal(s.learner.pending(), 0);
  assert.equal(s.learner.note({ ...failNote(REFUSED), cwd: P }).why, 'stopped');
  // turnOfRun keeps only the record's own fields, and of a reason only its code-made error code (review of #298, blocker).
  assert.deepEqual(turnOfRun('t', { runId: 'x', state: 'REFUSED', toolCalls: [{ tool: 'a', state: 'DENIED', reason: 'r', extra: 1 }], readCheck: null }).steps, [{ tool: 'a', state: 'DENIED' }]);
  assert.deepEqual(turnOfRun('t', { runId: 'x', state: 'REFUSED', toolCalls: [{ tool: 'a', state: 'DENIED', reason: 'NOT_READ: read it first', ruleId: 'RS5-X-1' }] }).steps, [{ tool: 'a', state: 'DENIED', reason: 'NOT_READ', rule: 'RS5-X-1' }]);
});

async function harnessRig(t, extraDeps, script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-flu-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'a.txt'), 'hello');
  let i = 0;
  const calls = [];
  const provider = { name: 's', async chat(req) {
    calls.push(JSON.stringify(req.messages));
    const step = script[Math.min(i++, script.length - 1)];
    if (step.wait) await step.wait; // A model call held until the test lets it go
    const toolCalls = (step.calls ?? []).map(([name, args], k) => ({ id: `c${i}-${k}`, name, args }));
    return { content: step.form ? pickForm(req.messages.map((m) => String(m.content)).join('\n')) : step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome,
    sandboxBinary: fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url)), makeProvider: () => provider };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness({ ...makeDeps(opts), learnFailuresQuietMs: 30, learnFailuresPollMs: 5, ...extraDeps });
  t.after(() => h.stop());
  return { h, home, userHome, project, calls };
}
const SCRIPT = [
  { calls: [['shell.run', { command: 'curl', args: ['https://example.com'] }]] }, { text: 'curl was refused.' },
  { form: true },
  { calls: [['file.read', { path: 'a.txt' }]] }, { text: 'read it instead' },
  { calls: [['file.read', { path: 'a.txt' }]] }, { text: 'read it instead' },
  { text: 'ok' },
];
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };

test('FL-8: through the harness: a refused run replies first, then learns a lesson in the background; the next run is told it', async (t) => {
  const { h, home, userHome, project, calls } = await harnessRig(t, { learnFailures: 'on' }, SCRIPT);
  const first = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'fetch example.com', cwd: project }, 60_000);
  assert.equal(first.body.state, 'REFUSED', JSON.stringify(first.body).slice(0, 400));
  // The reply came back with only the run's own two model calls: no proposal, no replay in the reply path.
  assert.equal(calls.length, 2);
  assert.ok(await until(() => lessonStore(home).load().length === 1), 'a lesson is learned in the background');
  const l = lessonStore(home).load()[0];
  assert.match(l.text, /^When shell\.run ends with (DENIED|COMMAND_REFUSED)/);
  assert.equal(l.origin, 'failure');
  assert.equal(l.project, project, 'decision 17: the automatic lesson is keyed by its project');
  assert.deepEqual(l.from.runIds, [first.body.runId]);
  assert.equal(l.proof.replayRunIds.length, 2);
  assert.ok(await until(() => improveLog(home).recent().some((v) => v.kind === 'lesson' && v.kept && v.origin === 'failure' && v.runId === first.body.runId && v.heldOut.cases === 2)));
  assert.equal(calls.length, 7, '2 for the run, 1 proposal, 2 replays of 2 calls each');
  // The replays did not queue themselves: no further model call happens.
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(calls.length, 7);
  // The replay copies are gone, and the next run is told the lesson.
  const cache = join(userHome, '.cache', 'scarloop-replay');
  assert.equal(existsSync(cache) ? (await import('node:fs')).readdirSync(cache).length : 0, 0);
  await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'say ok', cwd: project }, 60_000);
  assert.match(calls.at(-1), /Lessons learned from earlier runs[\s\S]*When shell\.run ends with /);
  // Read back from disk: one attempt spent.
  assert.equal(JSON.parse(readFileSync(join(home, 'failure-learning.json'), 'utf8')).attempts, 1);
});

test('FL-9: through the harness, off: SCARLOOP_LEARN_FAILURES=off queues nothing and spends no model call', async (t) => {
  const { h, home, project, calls } = await harnessRig(t, { env: { ...process.env, SCARLOOP_LEARN_FAILURES: 'off' } }, SCRIPT);
  const first = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'fetch example.com', cwd: project }, 60_000);
  assert.equal(first.body.state, 'REFUSED');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(calls.length, 2);
  assert.equal(lessonStore(home).load().length, 0);
  assert.equal(existsSync(join(home, 'failure-learning.json')), false);
});

test('FL-10 (decision 20): cancel() drops the queue, aborts the replay in progress (its signal), keeps no lesson, and says how many chain entries were ours', async () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-fl-c-'));
  const store = lessonStore(home);
  let release;
  const gate = new Promise((r) => { release = r; });
  const seen = { replays: 0, signal: null };
  let inChainSeen = -1;
  const learner = createFailureLearner({
    scarloopHome: home, homeDir: home, store, busy: () => false, switchNow: () => 'on', perDay: () => 3, quietMs: 1, pollMs: 1,
    serialize: async (fn) => fn(),
    propose: async () => JSON.stringify(FORM),
    replay: async (task, lessonTexts, copy, signal) => { seen.replays += 1; seen.signal = signal; inChainSeen = learner.inChain(); await gate; return BETTER(seen.replays); },
  });
  learner.note({ ...failNote(REFUSED), cwd: P });
  learner.note({ ...failNote(UNCONFIRMED), task: 'another task', cwd: P });
  assert.equal(learner.pending(), 2);
  assert.ok(await (async () => { for (let i = 0; i < 500 && seen.replays === 0; i++) await new Promise((r) => setTimeout(r, 2)); return seen.replays === 1; })(), 'the first replay started');
  assert.equal(inChainSeen, 1);
  assert.equal(seen.signal.aborted, false);
  const c = learner.cancel('undo');
  assert.deepEqual(c, { inChain: 1, cancelled: true });
  assert.equal(seen.signal.aborted, true, 'the replay in progress is told to stop');
  assert.equal(learner.pending(), 0, 'the queue is dropped');
  release();
  await learner.idlePromise();
  assert.equal(seen.replays, 1, 'no second replay after the cancel');
  assert.equal(store.load().length, 0, 'no lesson is kept from a cancelled step');
  const recent = failureLearningState(home).load().recent;
  assert.equal(recent.length, 1);
  assert.equal(recent[0].kept, false);
  assert.equal(learner.inChain(), 0);
  // Nothing running: cancel changes nothing and the learner keeps working for later failures.
  assert.deepEqual(learner.cancel('shutdown'), { inChain: 0, cancelled: false });
  assert.equal(learner.note({ ...failNote(FAILED), task: 'third task', cwd: P }).queued, true);
  learner.stop();
});

for (const route of ['shutdown', 'undo']) {
  test(`FL-11 ${route} (decision 20, through the harness): ${route} cancels the background replay instead of answering 409`, async (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const script = SCRIPT.map((s, i) => (i === 3 ? { ...s, wait: gate } : s));
    const { h, home, project, calls } = await harnessRig(t, { learnFailures: 'on' }, script);
    // A failed assertion never leaves the held model call (and so h.stop) waiting: released in finally.
    try {
      const first = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'fetch example.com', cwd: project }, 60_000);
      assert.equal(first.body.state, 'REFUSED');
      assert.ok(await until(() => calls.length === 4), route + ': the first replay is at its first model call');
      if (route === 'shutdown') {
        const r = await harnessRequest(h.socketPath, 'POST', '/v1/shutdown', {});
        assert.equal(r.status, 200, 'shutdown: ' + JSON.stringify(r.body));
        assert.equal(r.body.stopping, true);
        release();
      } else {
        const pending = harnessRequest(h.socketPath, 'POST', '/v1/undo', { cwd: project }, 60_000);
        await new Promise((r) => setTimeout(r, 50));
        release();
        const r = await pending;
        assert.doesNotMatch(String(r.body?.error ?? ''), /a run is in progress/, 'undo: ' + JSON.stringify(r.body));
      }
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(calls.length, 4, route + ': the replay stopped at its next step; no second replay ran');
      assert.equal(lessonStore(home).load().length, 0, route + ': no lesson is kept from the cancelled step');
    } finally { release(); }
  });
}
