// `scarloop acp serve`: one turn. Step cards, the verdict, the stop reason table, stale sign-in, the request body,
// history, asks, cancel, unknown events. The harness is the fake in acp-serve-helpers.mjs replaying runs recorded from
// the real harness. No live model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  fakeHarness, homeAndProject, init, open, runOf, runWith, fixture, stepOf, prompt, messages, startServer, READY,
  recordedHealth, withBody, withResult, permissionRequests, withdrawals,
} from './acp-serve-helpers.mjs';

const settle = () => new Promise((r) => setTimeout(r, 30));

async function until(cond, ms = 3000) {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function within(p, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('not done in ' + ms + ' ms')), ms); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}

// Own fake harness, own server, own home and project; initialized; one session open with cwd proj.
async function setup({ health = READY, runs = [], auto = false, clientCapabilities } = {}, t) {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ health, runs });
  const c = startServer({ harness: f.harness, auto, homeDir });
  t.after(() => c.end());
  if (clientCapabilities) {
    c.send({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'test-editor' } } });
    await c.reply('i');
  } else {
    await init(c);
  }
  const opened = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  return { ...f, c, homeDir, proj, sessionId: opened.result.sessionId };
}

// Send one text prompt and wait for its reply.
async function ask(c, sessionId, text) {
  const id = prompt(c, sessionId, text);
  return c.reply(id);
}

const runEvent = (name) => fixture(name).events.find((e) => e.type === 'run');
const tokenOf = (name) => runEvent(name).cancelToken;
const runIdOf = (name) => fixture(name).body.runId;

// Session updates sent from out index `start` on.
const updatesSince = (c, sessionId, start = 0) =>
  c.out.slice(start).filter((m) => m.method === 'session/update' && m.params.sessionId === sessionId).map((m) => m.params.update);
const toolCalls = (us, id) => us.filter((u) => u.sessionUpdate === 'tool_call' && (id === undefined || u.toolCallId === id));
const cardUpdates = (us, id) => us.filter((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === id);
const statuses = (us) => us.map((u) => u.status);
const contentText = (u) => (Array.isArray(u?.content) ? u.content : []).map((x) => x?.content?.text ?? '').join('\n');
const msgsSince = (us) => us.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => ({ messageId: u.messageId, text: u.content?.text }));

test('T7: PENDING then VERIFIED is one card in_progress then completed; READ alone is one completed card; DENIED is failed naming rule@version; UNCERTAIN and an unknown state are failed', async (t) => {
  const pending = stepOf('verified', 0);
  const runs = [
    runOf('verified'),
    runOf('read'),
    runOf('denied_rule'),
    runWith('verified', { events: [runEvent('verified'), stepOf('verified', 0, { state: 'UNCERTAIN', callId: 'call-uncertain' })] }),
    runWith('verified', { events: [runEvent('verified'), stepOf('verified', 0, { state: 'WHATEVER', callId: 'call-whatever' })] }),
  ];
  const { c, proj, sessionId } = await setup({ runs }, t);

  // verified
  await ask(c, sessionId, 'write a');
  let us = c.updates(sessionId);
  const vid = 'q-' + pending.callId;
  const vcards = toolCalls(us, vid);
  assert.equal(vcards.length, 1, JSON.stringify(vcards));
  assert.equal(vcards[0].name, 'file.write');
  assert.equal(vcards[0].kind, 'edit');
  assert.equal(vcards[0].status, 'pending');
  assert.deepEqual(vcards[0].locations, [{ path: join(proj, 'a.txt') }]);
  const vups = cardUpdates(us, vid);
  assert.deepEqual(statuses(vups), ['in_progress', 'completed']);
  const done = contentText(vups[1]);
  assert.ok(done.includes('local_files.allow_file_write@1'), done);
  assert.ok(done.includes('+ a'), done);

  // read
  await ask(c, sessionId, 'read it');
  us = c.updates(sessionId);
  const readStep = stepOf('read', 0);
  const rid = 'q-' + readStep.callId;
  const rcards = toolCalls(us, rid);
  assert.equal(rcards.length, 1);
  assert.equal(rcards[0].kind, 'read');
  const rups = cardUpdates(us, rid);
  assert.deepEqual(statuses(rups), ['completed']);
  assert.match(contentText(rups[0]), /read allowed by/);

  // denied_rule
  await ask(c, sessionId, 'write outside');
  us = c.updates(sessionId);
  const denied = stepOf('denied_rule', 0);
  const dups = cardUpdates(us, 'q-' + denied.callId);
  assert.ok(dups.length >= 1);
  assert.equal(dups.at(-1).status, 'failed');
  const dtext = contentText(dups.at(-1));
  assert.ok(dtext.includes(denied.ruleId + '@' + denied.ruleVersion), dtext);
  assert.ok(dtext.includes(denied.reason), dtext);

  // UNCERTAIN and an unknown state
  await ask(c, sessionId, 'uncertain');
  await ask(c, sessionId, 'whatever');
  us = c.updates(sessionId);
  for (const [callId, state] of [['call-uncertain', 'UNCERTAIN'], ['call-whatever', 'WHATEVER']]) {
    const ups = cardUpdates(us, 'q-' + callId);
    assert.equal(toolCalls(us, 'q-' + callId).length, 1);
    assert.ok(ups.length >= 1, state);
    assert.equal(ups.at(-1).status, 'failed', state);
    assert.ok(contentText(ups.at(-1)).includes('not confirmed (' + state + ')'), contentText(ups.at(-1)));
    assert.ok(!statuses(ups).includes('completed'), state);
  }
});

test('T7-monotonic: a late PENDING after VERIFIED never reopens the card; a settled card never changes', async (t) => {
  const events = [
    runEvent('verified'),
    stepOf('verified', 0),
    stepOf('verified', 1),
    stepOf('verified', 0),
    stepOf('verified', 1, { state: 'DENIED', reason: 'too late' }),
  ];
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events })] }, t);
  await ask(c, sessionId, 'write a');
  const id = 'q-' + stepOf('verified', 0).callId;
  const us = c.updates(sessionId);
  assert.equal(toolCalls(us, id).length, 1);
  assert.deepEqual(statuses(cardUpdates(us, id)), ['in_progress', 'completed']);
});

test('T7-locations: a path outside cwd and a label give no location', async (t) => {
  const shell = stepOf('verified', 0, { tool: 'shell.run', path: undefined, label: 'cat /etc/passwd', callId: 'call-shell' });
  const runs = [
    runOf('denied_rule'),
    runWith('verified', { events: [runEvent('verified'), shell] }),
  ];
  const { c, sessionId } = await setup({ runs }, t);
  await ask(c, sessionId, 'write outside');
  await ask(c, sessionId, 'run a command');
  const us = c.updates(sessionId);
  const outside = toolCalls(us, 'q-' + stepOf('denied_rule', 0).callId);
  assert.equal(outside.length, 1);
  assert.deepEqual(outside[0].locations, []);
  const sh = toolCalls(us, 'q-call-shell');
  assert.equal(sh.length, 1);
  assert.deepEqual(sh[0].locations, []);
  assert.equal(sh[0].kind, 'execute');
});

test('T7-clean: titles and reasons never carry control, newline or bidi characters from tool input', async (t) => {
  const nasty = 'a\u001b[2Jb\nc‮d.txt';
  const step = stepOf('verified', 0, { path: nasty, label: nasty, state: 'DENIED', reason: 'no\nway\u001b[0m', callId: 'call-clean' });
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events: [runEvent('verified'), step] })] }, t);
  await ask(c, sessionId, 'write it');
  const us = c.updates(sessionId);
  const cards = toolCalls(us, 'q-call-clean');
  assert.equal(cards.length, 1);
  const ups = cardUpdates(us, 'q-call-clean');
  assert.ok(ups.length >= 1);
  assert.equal(ups.at(-1).status, 'failed');
  const shown = [...cards.map((u) => u.title), ...ups.map(contentText)];
  for (const s of shown) {
    assert.equal(typeof s, 'string');
    for (const bad of ['\u001b', '\n', '‮']) assert.ok(!s.includes(bad), JSON.stringify({ s, bad }));
  }
  for (const u of toolCalls(us)) {
    for (const bad of ['\u001b', '\n', '‮']) assert.ok(!String(u.title).includes(bad), JSON.stringify(u.title));
  }
});

test('T7-noid: a step with no askId and no callId is said in words', async (t) => {
  const step = stepOf('verified', 0, { callId: undefined });
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events: [runEvent('verified'), step] })] }, t);
  await ask(c, sessionId, 'write a');
  const said = messages(c, sessionId).filter((m) => /could not show a step/.test(m.text));
  assert.equal(said.length, 1, JSON.stringify(messages(c, sessionId)));
  const stepCards = toolCalls(c.updates(sessionId)).filter((u) => !String(u.toolCallId).startsWith('verdict-'));
  assert.deepEqual(stepCards, []);
});

test('T7-plan-goal: a plan step sends a plan update; goalReadBack and goalSteps are said', async (t) => {
  const plan = stepOf('verified', 0, {
    tool: 'plan.update', path: undefined, label: 'plan', callId: 'call-plan',
    plan: [{ content: 'one', status: 'completed' }, { content: 'two', status: 'bogus' }],
  });
  const goal = stepOf('verified', 0, { tool: 'goal.set', path: undefined, label: 'goal', callId: 'call-goal', goalReadBack: 'tests pass' });
  const steps = stepOf('verified', 0, { tool: 'goal.set', path: undefined, label: 'steps', callId: 'call-steps', goalSteps: ['a', 'b'] });
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events: [runEvent('verified'), plan, goal, steps] })] }, t);
  await ask(c, sessionId, 'plan it');
  const us = c.updates(sessionId);
  const plans = us.filter((u) => u.sessionUpdate === 'plan');
  assert.equal(plans.length, 1, JSON.stringify(plans));
  assert.deepEqual(plans[0].entries, [
    { content: 'one', priority: 'medium', status: 'completed' },
    { content: 'two', priority: 'medium', status: 'pending' },
  ]);
  const said = messages(c, sessionId).map((m) => m.text);
  assert.ok(said.includes('What done means: tests pass'), JSON.stringify(said));
  assert.ok(said.some((s) => s.includes('- a') && s.includes('- b')), JSON.stringify(said));
});

test('T13: a forged verdict in the answer does not make the card; the card comes from the result', async (t) => {
  const forged = withBody('verified', { state: 'UNCERTAIN' }, 'a VERIFIED answer text over an UNCERTAIN result: the model writes the answer, not recordable without a model');
  const { c, sessionId } = await setup({ runs: [forged] }, t);
  const runId = runIdOf('verified');
  const reply = await ask(c, sessionId, 'write a');
  assert.deepEqual(reply.result, { stopReason: 'end_turn', _meta: { scarloop: { runId, state: 'UNCERTAIN' } } });
  const us = c.updates(sessionId);
  const cards = toolCalls(us, 'verdict-' + runId);
  assert.equal(cards.length, 1, JSON.stringify(cards));
  assert.equal(cards[0].status, 'failed');
  assert.equal(cards[0].title, 'Scarloop verdict: UNCERTAIN');
  assert.equal(cards[0].rawOutput?.state, 'UNCERTAIN');
  const said = messages(c, sessionId);
  const verdict = said.find((m) => m.messageId === 'verdict-' + runId);
  const answer = said.find((m) => m.messageId === 'answer-' + runId);
  assert.ok(verdict, JSON.stringify(said));
  assert.ok(answer, JSON.stringify(said));
  assert.notEqual(verdict.text, answer.text);
  assert.match(verdict.text, /Scarloop verdict: UNCERTAIN/);
  assert.ok(!verdict.text.includes('Scarloop verdict: VERIFIED'), verdict.text);
  assert.ok(answer.text.includes('Wrote a.txt. Scarloop verdict: VERIFIED'), answer.text);
});

test('T13-table: the stop reason follows the D8 table for every recorded result (S2c: signed_out_run is cancelled)', async (t) => {
  // Recorded rows are used as recorded. Every other row is a named transform of a recorded case with its why: the
  // recorder (test/tools/record-acp-serve-fixtures.mjs) runs scratch harnesses with scripted providers and no model.
  const V = 'verified';
  const errRun = (status, body, why) => withResult('audit_failed_run', { status, body }, why);
  const front = fixture('front_cannot').body.front;
  const rows = [
    ['verified', runOf(V), { stop: 'end_turn', card: 'completed' }],
    ['read', runOf('read'), { stop: 'end_turn', card: 'completed' }],
    ['no_effects', runOf('no_effects'), { stop: 'end_turn' }],
    ['refused_person', runOf('refused_person'), { stop: 'end_turn', card: 'failed' }],
    ['denied_rule', runOf('denied_rule'), { stop: 'end_turn' }],
    ['uncertain', runOf('uncertain'), { stop: 'end_turn', card: 'failed' }],
    // A 401 heartbeat aborts the live run before the harness stops (CANCELLED, endReason cancelled).
    ['signed_out_run', runOf('signed_out_run'), { stop: 'cancelled' }],
    ['front_cannot', runOf('front_cannot'), { stop: 'refusal' }],
    ['front CANNOT', withBody('front_cannot', { front: { ...front, verdict: 'CANNOT' } }, 'an upper-case door verdict: the harness writes lower case, so only a transform shows it is not taken as a refusal'), { stop: 'end_turn' }],
    ['front unavailable', withBody('front_cannot', { front: { ...front, verdict: 'unavailable' } }, 'the door verdict unavailable: the recorder has no case for it'), { stop: 'refusal' }],
    ['cancelled', runOf('cancelled'), { stop: 'cancelled' }],
    ['limit_spend', runOf('limit_spend'), { stop: 'max_tokens' }],
    ['max_iterations', withBody(V, { endReason: 'max_iterations' }, 'the round limit: not recordable without a model'), { stop: 'max_turn_requests' }],
    ['max_wall_clock', withBody(V, { endReason: 'max_wall_clock' }, 'the wall-clock limit: the recorder does not wait one out'), { stop: 'end_turn' }],
    ['denial_limit', withBody(V, { endReason: 'denial_limit' }, 'the denial limit: the recorder has no case for it'), { stop: 'end_turn' }],
    ['STOPPED', withBody(V, { state: 'STOPPED' }, 'STOPPED with endReason completed: the recorded STOPPED (limit_spend) ends on max_spend'), { stop: 'end_turn' }],
    ['SAVED', withBody(V, { state: 'SAVED' }, 'SAVED: a save run, not recorded'), { stop: 'end_turn', card: 'completed' }],
    ['NOT_SAVED', withBody(V, { state: 'NOT_SAVED' }, 'NOT_SAVED: a save run, not recorded'), { stop: 'end_turn', card: 'failed' }],
    ['stoppedBy token limit', withBody(V, { endReason: 'completed', stoppedBy: 'the token limit' }, 'stoppedBy without a limit end reason: shows the stop reason reads endReason, not stoppedBy'), { stop: 'end_turn' }],
    ['INCOMPLETE', withBody(V, { state: 'INCOMPLETE' }, 'a state this view does not list: must fail loud'), { code: -32603 }],
    ['NEW_STATE', withBody(V, { state: 'NEW_STATE' }, 'a state the harness does not have today: must fail loud'), { code: -32603 }],
    ['new_reason', withBody(V, { endReason: 'new_reason' }, 'an end reason the harness does not have today: must fail loud'), { code: -32603 }],
    ['CANCELLED completed', withBody(V, { state: 'CANCELLED', endReason: 'completed' }, 'a CANCELLED state with a completed end reason: inconsistent, must fail loud'), { code: -32603 }],
    ['audit_failed_run', runOf('audit_failed_run'), { code: -32603, noVerdict: true }],
    ['412', errRun(412, { error: 'no key' }, 'a 412: the recorder signs in with keys'), { code: -32603, noVerdict: true }],
    ['500', errRun(500, {}, 'a 500 with no body: a harness fault, not recordable'), { code: -32603, noVerdict: true }],
    ['409', errRun(409, { code: 'PLANNER_OPEN' }, 'a 409 planner open: not recorded'), { code: -32603, noVerdict: true }],
    ['0', errRun(0, {}, 'status 0: what harness-client gives when no harness answers mid-run'), { code: -32603, noVerdict: true }],
    ['400', errRun(400, { error: 'cwd must be an existing folder' }, 'a 400: the server checks cwd first, so the harness never sees a bad one'), { code: -32602, msg: 'cwd must be an existing folder', noVerdict: true }],
    ['413', errRun(413, { error: 'the body is too large' }, 'a 413: the server trims the body first, so the harness never sees one too large'), { code: -32602, noVerdict: true }],
    // C2 (M2): a 200 result whose runId is not a non-empty string fails loud, with no verdict.
    ['runId removed', withBody(V, { runId: undefined }, 'a 200 with no runId: the harness always sends one'), { code: -32603, noVerdict: true }],
    ['runId 42', withBody(V, { runId: 42 }, 'a 200 with a number runId: the harness always sends a string'), { code: -32603, noVerdict: true }],
    ["runId ''", withBody(V, { runId: '' }, 'a 200 with an empty runId: the harness always sends a uuid'), { code: -32603, noVerdict: true }],
  ];
  const held = withResult('cancelled', { status: 500, body: {} }, 'a failed status after a cancel: shows the cancel wins over the status', { hold: true });
  const { c, sessionId, bodies } = await setup({ runs: [...rows.map((r) => r[1]), held] }, t);

  for (const [label, run, want] of rows) {
    const start = c.out.length;
    const reply = await ask(c, sessionId, 'row ' + label);
    const us = updatesSince(c, sessionId, start);
    if (want.stop) {
      assert.equal(reply.error, undefined, label + ': ' + JSON.stringify(reply));
      assert.equal(reply.result?.stopReason, want.stop, label + ': ' + JSON.stringify(reply));
    } else {
      assert.equal(reply.error?.code, want.code, label + ': ' + JSON.stringify(reply));
      if (want.msg) assert.ok(reply.error.message.includes(want.msg), label + ': ' + reply.error.message);
    }
    if (want.card) {
      const cards = toolCalls(us, 'verdict-' + run.result.body.runId);
      assert.equal(cards.length, 1, label + ': ' + JSON.stringify(us));
      assert.equal(cards[0].status, want.card, label);
    }
    if (want.noVerdict) {
      assert.deepEqual(toolCalls(us).filter((u) => String(u.toolCallId).startsWith('verdict-')), [], label);
      assert.deepEqual(msgsSince(us).filter((m) => String(m.messageId).startsWith('verdict-')), [], label);
    }
  }

  const id = prompt(c, sessionId, 'held then cancelled');
  await until(() => bodies.length === rows.length + 1);
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  const last = await c.reply(id);
  assert.equal(last.result?.stopReason, 'cancelled', JSON.stringify(last));
});

// Recorded STALE health (state 'STALE') on every check; the recorded stale_write run (a step DENIED
// gateway.SESSION_NOT_FRESH) and then the recorded verified run: the note comes first on both turns, and the
// refused-for-the-sign-in sentence only in the first verdict (the views follow what happened).
const STALE_NOTE = "Scarloop's sign-in is not fresh right now: changes wait until it is. If this computer is offline that happens by itself when it is back; if it stays like this, run `scarloop login`.";
const REFUSED_NOT_FRESH = 'some changes were refused: the sign-in was not fresh (see the steps)';
test('T15-stale: a stale sign-in is said first (the r3 note); a step refused SESSION_NOT_FRESH is said in the verdict, nothing else about the sign-in', async (t) => {
  const runs = [runOf('stale_write'), runOf('verified')];
  assert.ok(fixture('stale_write').body.toolCalls.some((x) => x.ruleId === 'gateway.SESSION_NOT_FRESH'), 'the recorded stale_write has no SESSION_NOT_FRESH step');
  const { c, sessionId } = await setup({ health: () => recordedHealth('STALE'), runs }, t);

  let start = c.out.length;
  const r1 = await ask(c, sessionId, 'write a');
  assert.equal(r1.result?.stopReason, 'end_turn', JSON.stringify(r1));
  let us = updatesSince(c, sessionId, start);
  assert.equal(us[0]?.sessionUpdate, 'agent_message_chunk', JSON.stringify(us[0]));
  assert.equal(us[0].content.text, STALE_NOTE);
  let verdict = msgsSince(us).find((m) => m.messageId === 'verdict-' + runIdOf('stale_write'));
  assert.ok(verdict, JSON.stringify(us));
  assert.ok(verdict.text.split('\n').includes(REFUSED_NOT_FRESH), verdict.text);
  assert.doesNotMatch(verdict.text, /could not change files|read-only|sign in again|became fresh/, verdict.text);

  start = c.out.length;
  const r2 = await ask(c, sessionId, 'write a again');
  assert.equal(r2.result?.stopReason, 'end_turn', JSON.stringify(r2));
  us = updatesSince(c, sessionId, start);
  assert.equal(us[0]?.sessionUpdate, 'agent_message_chunk', JSON.stringify(us[0]));
  assert.equal(us[0].content.text, STALE_NOTE);
  const firstCard = us.findIndex((u) => u.sessionUpdate === 'tool_call');
  assert.ok(firstCard > 0, JSON.stringify(us));
  verdict = msgsSince(us).find((m) => m.messageId === 'verdict-' + runIdOf('verified'));
  assert.ok(verdict, JSON.stringify(us));
  assert.doesNotMatch(verdict.text, /sign-in|could not change files|read-only|sign in again|became fresh/, verdict.text);
});

test('T14-body: the body always carries the session mode and entry acp-server, and nothing else', async (t) => {
  const { c, proj, sessionId, bodies } = await setup({}, t);
  await ask(c, sessionId, 'one');
  assert.equal(bodies[0].mode, 'ask');
  assert.deepEqual(Object.keys(bodies[0]).sort(), ['cwd', 'entry', 'mode', 'priorRunIds', 'prompt', 'stream', 'task']);
  assert.equal(bodies[0].entry, 'acp-server');
  assert.equal(bodies[0].stream, true);
  assert.equal(bodies[0].cwd, proj);
  assert.equal(bodies[0].task, 'one');

  c.send({ jsonrpc: '2.0', id: 'm1', method: 'session/set_mode', params: { sessionId, modeId: 'read' } });
  const set = await c.reply('m1');
  assert.deepEqual(set.result, {});
  await ask(c, sessionId, 'two');
  assert.equal(bodies[1].mode, 'read');
  assert.deepEqual(Object.keys(bodies[1]).sort(), ['cwd', 'entry', 'mode', 'priorRunIds', 'prompt', 'stream', 'task']);
  assert.equal(bodies[1].entry, 'acp-server');

  const a = await setup({ auto: true }, t);
  await ask(a.c, a.sessionId, 'three');
  assert.equal(a.bodies[0].mode, 'auto');
  assert.deepEqual(Object.keys(a.bodies[0]).sort(), ['cwd', 'entry', 'mode', 'priorRunIds', 'prompt', 'stream', 'task']);
  assert.equal(a.bodies[0].entry, 'acp-server');
  assert.equal(a.bodies[0].stream, true);
  assert.equal(a.bodies[0].cwd, a.proj);
});

test('T14-auto: in auto a DENIED step is still failed and no permission request is sent', async (t) => {
  const { c, sessionId } = await setup({ auto: true, runs: [runOf('denied_rule')] }, t);
  const reply = await ask(c, sessionId, 'write outside');
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  const ups = cardUpdates(c.updates(sessionId), 'q-' + stepOf('denied_rule', 0).callId);
  assert.ok(ups.length >= 1);
  assert.equal(ups.at(-1).status, 'failed');
  assert.ok(!c.out.some((m) => m.method === 'session/request_permission'));
});

test('T17: a client that offers fs and terminal gets no fs/* or terminal/* request across a write and a command', async (t) => {
  const command = fixture('verified').events.map((e) => (e.type === 'step'
    ? { ...e, tool: 'shell.run', path: undefined, label: 'npm test', callId: 'call-npm-test' }
    : e));
  const runs = [runOf('verified'), runWith('verified', { events: command })];
  const { c, sessionId } = await setup({ runs, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } }, t);
  const r1 = await ask(c, sessionId, 'write a');
  assert.equal(r1.error, undefined, JSON.stringify(r1));
  const r2 = await ask(c, sessionId, 'run npm test');
  assert.equal(r2.error, undefined, JSON.stringify(r2));
  await settle();
  assert.ok(toolCalls(c.updates(sessionId), 'q-call-npm-test').length === 1);
  for (const m of c.out) {
    if (typeof m.method === 'string') {
      assert.ok(!m.method.startsWith('fs/') && !m.method.startsWith('terminal/'), JSON.stringify(m));
    }
    assert.ok(!(Object.hasOwn(m, 'method') && Object.hasOwn(m, 'id')), 'the server sent a request: ' + JSON.stringify(m));
  }
});

test('T18: turn 2 carries turn 1 text and runId, never its answer; a long history is trimmed oldest first under 60 KiB', async (t) => {
  const { c, proj, sessionId, bodies } = await setup({ runs: [runOf('verified'), runOf('no_effects')] }, t);
  await ask(c, sessionId, 'first task');
  await ask(c, sessionId, 'second task');
  assert.ok(bodies[1].prompt.includes('first task'), bodies[1].prompt);
  assert.ok(bodies[1].prompt.includes('second task'), bodies[1].prompt);
  assert.ok(!bodies[1].prompt.includes('Wrote a.txt'), bodies[1].prompt);
  assert.deepEqual(bodies[1].priorRunIds, [runIdOf('verified')]);
  assert.equal(bodies[1].task, 'second task');

  const other = (await open(c, { cwd: proj, mcpServers: [] })).result.sessionId;
  for (const ch of ['a', 'b', 'c']) {
    const r = await ask(c, other, ch.repeat(25_000));
    assert.equal(r.error, undefined, JSON.stringify(r).slice(0, 300));
  }
  const rd = await ask(c, other, 'd');
  assert.equal(rd.error, undefined, JSON.stringify(rd).slice(0, 300));
  assert.equal(bodies.length, 6);
  const fourth = bodies[5];
  assert.ok(Buffer.byteLength(JSON.stringify(fourth)) <= 60 * 1024, String(Buffer.byteLength(JSON.stringify(fourth))));
  assert.ok(!fourth.prompt.includes('aaaaaaaaaa'));
  assert.ok(fourth.prompt.includes('bbbbbbbbbb'));
  assert.ok(fourth.prompt.includes('cccccccccc'));
  assert.ok(fourth.prompt.endsWith('d'), JSON.stringify(fourth.prompt.slice(-40)));
  assert.equal(fourth.task, 'd');

  const big = await ask(c, other, 'e'.repeat(61_500));
  assert.equal(big.error?.code, -32602, JSON.stringify(big).slice(0, 300));
  assert.match(big.error.message, /too long/);
  assert.equal(bodies.length, 6);
});

test('S2a-ask: an ask is answered no (client_error) at once and its card fails, never a yes (S2b: one request_permission is sent, nothing is posted before the editor answers, the recorded DENIED line settles the card and withdraws the dialog)', async (t) => {
  // refused_person without waitAsks: the recorded DENIED line follows the ask at once, before any editor answer.
  const { c, sessionId, answers } = await setup({ runs: [runOf('refused_person')] }, t);
  const askEvent = fixture('refused_person').events.find((e) => e.type === 'ask');
  const reply = await ask(c, sessionId, 'write b');
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  await settle();
  assert.deepEqual(answers, [], 'something was posted though the editor never answered');
  const reqs = permissionRequests(c);
  assert.equal(reqs.length, 1, JSON.stringify(reqs));
  assert.ok(withdrawals(c).includes(reqs[0].id), JSON.stringify(withdrawals(c)));
  const us = c.updates(sessionId);
  const id = 'ask-' + askEvent.askId;
  const cards = toolCalls(us, id);
  assert.ok(cards.length >= 1, JSON.stringify(us));
  assert.equal(cards[0].status, 'pending');
  assert.ok(cards[0].title.includes('ask_or_act.ask_rest@1'), cards[0].title);
  assert.ok(cards[0].title.includes('b.txt'), cards[0].title);
  for (const card of cards) assert.equal(card.status, 'pending');
  const ups = cardUpdates(us, id);
  assert.deepEqual(statuses(ups), ['failed']);
  assert.ok(contentText(ups[0]).includes('gateway.PERSON_DECLINED'), contentText(ups[0])); // the signed line's rule
  assert.ok(!ups.some((u) => u.status === 'in_progress' || u.status === 'completed'));
});

test('S2a-cancel: session/cancel cancels the live turn with its token, also when it comes before the token (S2b: the first part waits for the request_permission, the run waits on its question)', async (t) => {
  const token = tokenOf('cancelled');

  // The token is known (the question is open, so the run event came first): cancel goes out with it.
  const a = await setup({ runs: [runOf('cancelled', { hold: true, waitAsks: true })] }, t);
  const p1 = prompt(a.c, a.sessionId, 'write c');
  await until(() => permissionRequests(a.c).length === 1);
  a.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sessionId } });
  const r1 = await a.c.reply(p1);
  assert.equal(r1.result?.stopReason, 'cancelled', JSON.stringify(r1));
  assert.deepEqual(a.cancels, [token]);

  // The cancel comes before the run event: it is sent once the token arrives.
  let release;
  const gate = new Promise((r) => { release = r; });
  const b = await setup({ runs: [runWith('cancelled', { hold: true, before: () => gate })] }, t);
  const p2 = prompt(b.c, b.sessionId, 'write c');
  await until(() => b.bodies.length === 1);
  b.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: b.sessionId } });
  await settle();
  assert.deepEqual(b.cancels, []);
  release();
  const r2 = await b.c.reply(p2);
  assert.equal(r2.result?.stopReason, 'cancelled', JSON.stringify(r2));
  assert.deepEqual(b.cancels, [token]);

  // An unknown session: logged, nothing sent.
  const outBefore = b.c.out.length;
  const logsBefore = b.c.logs.length;
  const requestsBefore = b.requests.length;
  b.c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'nope' } });
  await until(() => b.c.logs.length > logsBefore);
  await settle();
  assert.equal(b.c.out.length, outBefore);
  assert.equal(b.requests.length, requestsBefore);
});

test('S2a-unknown-event: an event type the view does not know is logged and said once', async (t) => {
  const events = [runEvent('verified'), { type: 'reason', text: 'x' }, { type: 'solver', text: 'y' }, { type: 'reason', text: 'z' }];
  const { c, sessionId } = await setup({ runs: [runWith('verified', { events })] }, t);
  const reply = await ask(c, sessionId, 'think');
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  const logs = c.logs.join('\n');
  assert.ok(logs.includes('reason'), logs);
  assert.ok(logs.includes('solver'), logs);
  const said = messages(c, sessionId).filter((m) => /did not show these Scarloop events: reason, solver/.test(m.text));
  assert.equal(said.length, 1, JSON.stringify(messages(c, sessionId)));
  assert.equal(messages(c, sessionId).filter((m) => /did not show these Scarloop events/.test(m.text)).length, 1);
});

test('S2a-front-warning: a door line and a warning are said', async (t) => {
  const events = [runEvent('no_effects'), { type: 'front', verdict: 'cannot', line: 'the door says no' }, { type: 'warning', text: 'careful' }];
  const { c, sessionId } = await setup({ runs: [runWith('no_effects', { events })] }, t);
  await ask(c, sessionId, 'hello');
  const said = messages(c, sessionId).map((m) => m.text);
  assert.ok(said.includes('the door says no'), JSON.stringify(said));
  assert.ok(said.includes('careful'), JSON.stringify(said));
});

test('S2a-end: input end cancels a live turn', async (t) => {
  const { c, sessionId, cancels } = await setup({ runs: [runOf('verified', { hold: true })] }, t);
  prompt(c, sessionId, 'write a');
  const id = 'q-' + stepOf('verified', 0).callId;
  await until(() => toolCalls(c.updates(sessionId), id).length === 1);
  c.end();
  await within(c.done, 3000);
  assert.ok(cancels.includes(tokenOf('verified')), JSON.stringify(cancels));
});
