// `scarloop acp serve`: the editor permission round trip, written before the code. One line per test, naming the
// contract row it holds:
//   T8                   an ask is one session/request_permission: the full card, two one-time options; a yes posts allow true.
//   T9                   only optionId allow is a yes; reject is why person; every other answer is why client_error.
//   T9-cancel            during a cancel nothing is posted for an open question, whatever the client answers.
//   T10                  a yes keeps the card in_progress; its signed lines complete THAT card; no 'q-' card.
//   T10-race             the signed line before the answer's 200: the card stays completed.
//   T10-secret           (review m3) the outbound guard refuses before any question: no request_permission; its signed
//                        DENIED line is a card naming gateway.GUARD_OUTBOUND_SECRET.
//   T10-no-askId         an ask without askId uses its id for the card.
//   T11                  answer 404: the question had closed; 409: not delivered.
//   T11-run-ended        a dialog still open when the stream ends is withdrawn; a later reply posts nothing.
//   T11-timeout          the harness closes the ask itself (its signed line arrives): the dialog is withdrawn.
//   P-dup                a second reply to the same request posts nothing more.
//   P-other-id           a reply with an unknown id is ignored; the dialog still waits.
//   P-two-open           two open questions, each answered by its own request id.
//   P-W-prompt           a second prompt while a question waits is -32602; the question is untouched.
//   P-W-cancel-request   $/cancel_request for the prompt's id cancels the turn; another id changes nothing.
//   P-W-close            session/close while a question waits withdraws it; the prompt replies before close.
//   P-W-end              input end while a question waits withdraws it, cancels the run and resolves.
//   P-A-other            an answer status the server has no row for (500) changes no card (logged, escaped); NO_OUTCOME at turn end.
//   P-A-cancel           a cancel after the answer posts no second answer.
//   P-C-ask              an ask that arrives after the cancel opens no dialog.
//   P-N-reply            a reply when nothing is pending is logged and ignored.
//   P-dup-ask            the same ask twice opens one dialog.
//   P-other-session      answering one session's question never touches another session's card.
//   P-stale-yes          a yes after the sign-in went stale is forwarded as given (S2c: refused SESSION_NOT_FRESH; nothing lands).
//   P-signedout-yes      a yes after the sign-out is forwarded as given (S2c: a 401 aborts the run, cancelled; nothing lands).
//   G-awaited            the prompt replies only after the answer POST has finished.
//   G-harness-close-now  a signed line for a waiting question withdraws it at once, before the run ends.
//   G-not-selected-allow optionId allow without outcome selected is client_error.
//   G-no-id-askId        an ask with askId but no id fails its card "not asked" and asks nothing.
//   G-no-id-twice        two id-less asks with one askId open the card once.
//   G-shell-card         a shell ask shows the command with its args, kind execute, no location; rawInput is the args.
//   G-irreversible       a step that cannot be undone says why in the title and the content; a non-string is ignored.
//   G-args-not-object    an ask whose args is not an object shows rawInput {}.
//   G-locations          only a file tool's path inside cwd and already clean gets a location.
//   G-cancel-request-log a $/cancel_request that names no running prompt is logged once with its id.
//   G-shell-long         a command line over 200 characters is shown whole in the title (the harness label is cut at 200).
//   P-E                  while the turn is ending (stream over, answer POST in flight) a cancel makes it cancelled; a new prompt is -32602.
//   P-C-again            a $/cancel_request after a session/cancel posts no second cancel.
// Code review round 1 of S2b (written before the fixes):
//   m3-editor            no frame sent to the editor holds the withheld secret of a guard-refused call.
//   m4                   signed lines that came before the ask never reopen the settled card; the ask is logged, not asked.
//   (T9 gains a row: outcome cancelled with optionId reject is client_error, m7; every "nothing more" check waits on
//   flush(c), not on a timer, m8.)
// Harness values come from the recording (test/fixtures/acp-serve-results.json) or a named transform of it below.
import './helpers.mjs'; // first: sets a short TMPDIR (unix socket paths)
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  fakeHarness, homeAndProject, init, open, runOf, runWith, fixture, prompt, startServer, recordedHealth,
  ALLOW, REJECT, CANCELLED, permissionRequests, replyTo, replyError, withdrawals, flush,
} from './acp-serve-helpers.mjs';

// m8: no fixed-time sleep is left in this file. A check that nothing more was posted waits on flush(c) (every earlier
// line handled); a wait for the harness side waits on its own sign with until() (a failure bound, not a sleep).

async function until(cond, ms = 3000, what = '') {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms' + (what ? ': ' + what() : ''));
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function within(p, ms, what = 'not done') {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' (bound ' + ms + ' ms)')), ms); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}

// Own fake harness, own server, own home and project; initialized; one session open with cwd proj unless session false.
// wrap(harness) may give the server a harness that changes some calls of the fake. fake: more fakeHarness options
// (answerStatus, answerHold...). shutdownMs: passed to serveAcp only when given.
async function setup({ health = () => recordedHealth('READY'), runs = [], session = true, wrap, fake = {}, shutdownMs } = {}, t) {
  const { homeDir, proj } = homeAndProject();
  const f = fakeHarness({ health, runs, ...fake });
  const c = startServer({ harness: wrap ? wrap(f.harness) : f.harness, homeDir, shutdownMs });
  t.after(() => c.end());
  await init(c);
  if (!session) return { ...f, c, homeDir, proj };
  const opened = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  return { ...f, c, homeDir, proj, sessionId: opened.result.sessionId };
}

let reqId = 7_000_000;
const req = (method, params, rid = ++reqId) => ({ jsonrpc: '2.0', id: rid, method, params });

// ---- reading what the server sent -----------------------------------------------------------------------------------

const OPTIONS = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject', name: 'Refuse', kind: 'reject_once' },
];
const askOf = (name) => fixture(name).events.find((e) => e.type === 'ask');
const tokenOf = (name) => fixture(name).events.find((e) => e.type === 'run').cancelToken;
const cardIdOf = (e) => 'ask-' + (e.askId ?? e.id);
const isCard = (u) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update';
const cardOpens = (c, sessionId, id) => c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === id);
const cardUpdates = (c, sessionId, id) => c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === id);
const qCards = (c, sessionId) => c.updates(sessionId).filter((u) => isCard(u) && String(u.toolCallId).startsWith('q-'));
const statuses = (us) => us.map((u) => u.status);
const contentText = (u) => (Array.isArray(u?.content) ? u.content : []).map((x) => x?.content?.text ?? '').join('\n');
const said = (c) => () => 'stdout: ' + JSON.stringify(c.out).slice(0, 4000) + '\nlogs: ' + JSON.stringify(c.logs).slice(0, 2000);
// The index in c.out of a card update (tool_call_update) of card `id` that matches pred; -1 when none.
const updateIndex = (c, id, pred = () => true) => c.out.findIndex((m) => m.method === 'session/update'
  && m.params.update.sessionUpdate === 'tool_call_update' && m.params.update.toolCallId === id && pred(m.params.update));
const lastUpdateIndex = (c, id) => {
  let at = -1;
  c.out.forEach((m, i) => {
    if (m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call_update' && m.params.update.toolCallId === id) at = i;
  });
  return at;
};
const replyIndex = (c, id) => c.out.findIndex((m) => m.id === id && !m.method);

// The n-th (1-based) session/request_permission the server sent, waited for.
async function requestN(c, n = 1, ms = 3000) {
  await until(() => permissionRequests(c).length >= n, ms, said(c));
  return permissionRequests(c)[n - 1];
}

// No card update of this card ever said in_progress or completed (a no is never shown as a yes).
function neverYes(ups, label) {
  for (const u of ups) assert.ok(u.status !== 'in_progress' && u.status !== 'completed', label + ': ' + JSON.stringify(ups));
}

// ---- named transforms of recorded events ----------------------------------------------------------------------------

// Transform: the ask's args.path set to `path`, its label set to path.slice(0, 120) (harness.mjs askView cuts the label
// to 120 characters; args are passed whole), and the path of every step of that ask set to it. The recorder wrote short
// names only.
function withAskPath(events, path) {
  const ask = events.find((e) => e.type === 'ask');
  return events.map((e) => {
    if (e === ask) return { ...e, label: path.slice(0, 120), args: { ...e.args, path } };
    if (e.type === 'step' && e.askId === ask.askId) return { ...e, path };
    return e;
  });
}

// Transform: the ask's askId field deleted (only on the ask). Its steps keep their askId, which equals the ask's id:
// harness.mjs ask() always echoes the id as askId, so only a transform can show an ask without one.
function withoutAskIdField(events) {
  return events.map((e) => {
    if (e.type !== 'ask') return e;
    const copy = { ...e };
    delete copy.askId;
    return copy;
  });
}

// Transform: the events up to and including the (first) ask, nothing after; the run then ends with its result. A run
// that ends while its question is open (the harness ends a run on its wall clock or a fault with no signed line for it).
function askOnly(events) {
  const at = events.findIndex((e) => e.type === 'ask');
  return events.slice(0, at + 1);
}

// Transform: both ask events first, then every other event in its recorded order. The harness asks one at a time
// (agent.ts runs a non-read batch sequentially), so two open questions are this view's row alone: it checks the
// translator, not the harness.
function twoAsksOpen(events) {
  const first = events.findIndex((e) => e.type === 'ask');
  const asks = events.filter((e) => e.type === 'ask');
  const rest = events.slice(first).filter((e) => e.type !== 'ask');
  return [...events.slice(0, first), ...asks, ...rest];
}

// Transform: the ask event sent twice in a row (a harness that repeats a line; harness.mjs ask() emits each ask once).
function duplicateAsk(events) {
  const at = events.findIndex((e) => e.type === 'ask');
  return [...events.slice(0, at + 1), events[at], ...events.slice(at + 1)];
}

// Transform: the ask's id and askId with `suffix` added (harness.mjs ask() makes each id with randomUUID, so a control
// character in one can only come from a transform).
function withAskIdSuffix(events, suffix) {
  return events.map((e) => (e.type === 'ask' ? { ...e, id: e.id + suffix, askId: e.askId + suffix } : e));
}


test('T8: an ask becomes one request_permission with the full card, two one-time options, and a yes posts allow true', async (t) => {
  const e = askOf('asked_yes');
  const { c, sessionId, proj, answers } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  assert.equal(rq.jsonrpc, '2.0');
  assert.equal(typeof rq.id, 'string', JSON.stringify(rq));
  assert.ok(rq.id.startsWith('perm-'), JSON.stringify(rq.id));
  assert.deepEqual(Object.keys(rq.params).sort(), ['options', 'sessionId', 'toolCall']);
  assert.equal(rq.params.sessionId, sessionId);
  const tc = rq.params.toolCall;
  assert.deepEqual(Object.keys(tc).sort(), ['content', 'kind', 'locations', 'rawInput', 'status', 'title', 'toolCallId']);
  assert.equal(tc.toolCallId, 'ask-' + e.askId);
  for (const part of ['y.txt', 'ask_or_act.ask_rest@1', 'asks you first']) assert.ok(tc.title.includes(part), part + ': ' + tc.title);
  assert.ok(tc.title.startsWith('file.write y.txt — rule ask_or_act.ask_rest@1 asks you first'), tc.title);
  assert.equal(tc.kind, 'edit');
  assert.equal(tc.status, 'pending');
  const texts = tc.content.map((x) => x?.content?.text);
  assert.ok(texts.includes('+ y'), JSON.stringify(tc.content));
  assert.deepEqual(tc.locations, [{ path: join(proj, 'y.txt') }]);
  assert.deepEqual(tc.rawInput, e.args);
  assert.deepEqual(rq.params.options, OPTIONS);

  // The same card was opened first, as a session/update tool_call.
  const openAt = c.out.findIndex((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call'
    && m.params.update.toolCallId === tc.toolCallId);
  assert.ok(openAt !== -1 && openAt < c.out.indexOf(rq), 'the card was not opened before the request: ' + said(c)());
  const opened = c.out[openAt].params.update;
  assert.equal(opened.status, 'pending');
  assert.equal(opened.title, tc.title);
  assert.equal(opened.kind, tc.kind);
  assert.equal(permissionRequests(c).length, 1);
  assert.deepEqual(answers, [], 'something was posted before the editor answered');

  replyTo(c, rq, ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf('asked_yes'), allow: true }]);
  assert.equal(permissionRequests(c).length, 1);

  // A 300-character path is carried whole in the title, rawInput and locations.
  const long = ('d'.repeat(49) + '/').repeat(5) + 'f'.repeat(46) + '.txt';
  assert.equal(long.length, 300);
  const events = withAskPath(fixture('asked_yes').events, long);
  const b = await setup({ runs: [runWith('asked_yes', { events, waitAsks: true })] }, t);
  const pb = prompt(b.c, b.sessionId, 'write a long one');
  const rb = await requestN(b.c);
  assert.ok(rb.params.toolCall.title.includes(long), rb.params.toolCall.title);
  assert.equal(rb.params.toolCall.rawInput.path, long);
  assert.deepEqual(rb.params.toolCall.locations, [{ path: join(b.proj, long) }]);
  replyTo(b.c, rb, ALLOW);
  const rr = await b.c.reply(pb);
  assert.equal(rr.result?.stopReason, 'end_turn', JSON.stringify(rr));
});

test('T9: only allow is a yes; reject is person; every other answer is client_error; a refused card is never completed', async (t) => {
  const e = askOf('asked_client_error');
  const token = tokenOf('asked_client_error');
  const result = (value) => (c, rq) => replyTo(c, rq, value);
  const cases = [
    ['REJECT', result(REJECT), 'person'],
    ['CANCELLED outside a cancel', result(CANCELLED), 'client_error'],
    ['optionId allow_always', result({ outcome: { outcome: 'selected', optionId: 'allow_always' } }), 'client_error'],
    ['optionId xyz', result({ outcome: { outcome: 'selected', optionId: 'xyz' } }), 'client_error'],
    // review m7: reject is a person's no only when it was selected
    ['outcome cancelled with optionId reject', result({ outcome: { outcome: 'cancelled', optionId: 'reject' } }), 'client_error'],
    ['result {}', result({}), 'client_error'],
    ['outcome {}', result({ outcome: {} }), 'client_error'],
    ["result 'yes'", result('yes'), 'client_error'],
    ['result null', result(null), 'client_error'],
    ['error -32601', (c, rq) => replyError(c, rq, -32601, 'method not found'), 'client_error'],
    ['error -32603', (c, rq) => replyError(c, rq, -32603, 'internal error'), 'client_error'],
    ['result ALLOW with an error', (c, rq) => c.send({ jsonrpc: '2.0', id: rq.id, result: ALLOW, error: { code: -32603, message: 'both' } }), 'client_error'],
  ];
  for (const [label, act, why] of cases) {
    const { c, sessionId, answers } = await setup({ runs: [runOf('asked_client_error', { waitAsks: true })] }, t);
    const pid = prompt(c, sessionId, 'write e');
    const rq = await requestN(c);
    act(c, rq);
    const r = await c.reply(pid);
    assert.equal(r.error, undefined, label + ': ' + JSON.stringify(r));
    await flush(c);
    assert.deepEqual(answers, [{ id: e.id, cancelToken: token, allow: false, why }], label);
    const ups = cardUpdates(c, sessionId, cardIdOf(e));
    neverYes(ups, label);
    assert.equal(ups[0]?.status, 'failed', label + ': ' + JSON.stringify(ups));
    assert.ok(contentText(ups[0]).includes('refused (' + why + ')'), label + ': ' + JSON.stringify(ups[0]));
  }
});

test('T9-cancel: during a cancel nothing is posted for an open question, whatever the client answers', async (t) => {
  const e = askOf('asked_yes');
  const { c, sessionId, answers, cancels } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  replyTo(c, rq, ALLOW);
  replyTo(c, rq, CANCELLED);
  const r = await c.reply(pid);
  await flush(c);
  assert.deepEqual(answers, []);
  assert.ok(withdrawals(c).includes(rq.id), JSON.stringify(withdrawals(c)));
  const ups = cardUpdates(c, sessionId, cardIdOf(e));
  assert.equal(ups.at(-1)?.status, 'failed', JSON.stringify(ups));
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  assert.deepEqual(cancels, [tokenOf('asked_yes')]);
});

test('T10: a yes keeps the card in_progress; its signed lines complete THAT card; no second card', async (t) => {
  const e = askOf('asked_yes');
  const { c, sessionId } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  replyTo(c, await requestN(c), ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  const id = cardIdOf(e);
  assert.equal(cardOpens(c, sessionId, id).length, 1);
  const ups = cardUpdates(c, sessionId, id);
  assert.equal(ups[0]?.status, 'in_progress', JSON.stringify(ups));
  assert.ok(contentText(ups[0]).includes('you allowed it'), JSON.stringify(ups[0]));
  assert.equal(ups.at(-1).status, 'completed', JSON.stringify(ups));
  assert.ok(statuses(ups).every((s) => s === 'in_progress' || s === 'completed'), JSON.stringify(ups));
  assert.deepEqual(qCards(c, sessionId), []);
});

test("T10-race: the signed line arrives before the answer's 200: the card stays completed", async (t) => {
  const e = askOf('asked_yes');
  const id = cardIdOf(e);
  const box = {};
  // The harness takes the yes and the run goes on (its signed lines arrive); the 200 comes back only after the card completed.
  const answerHold = () => until(() => box.c !== undefined && cardUpdates(box.c, box.sessionId, id).some((u) => u.status === 'completed'), 5000,
    () => 'the card never completed while the answer was held');
  const s = await setup({ runs: [runOf('asked_yes', { waitAsks: true })], fake: { answerHold } }, t);
  box.c = s.c;
  box.sessionId = s.sessionId;
  const pid = prompt(s.c, s.sessionId, 'write y');
  replyTo(s.c, await requestN(s.c), ALLOW);
  const r = await s.c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  await flush(s.c);
  assert.deepEqual(s.answers, [{ id: e.id, cancelToken: tokenOf('asked_yes'), allow: true }]);
  const ups = cardUpdates(s.c, s.sessionId, id);
  assert.equal(ups.at(-1)?.status, 'completed', JSON.stringify(ups));
  const done = statuses(ups).indexOf('completed');
  assert.ok(!statuses(ups).slice(done).includes('in_progress'), JSON.stringify(ups));
});

// The recorded asked_secret run (re-recorded once review m3 lands: the wrapper no longer asks a call the outbound
// guard refuses). Its signed DENIED line is the only card the refusal shows.
test('T10-secret: the outbound guard refuses before any question: no request_permission; its signed DENIED line is a card that names gateway.GUARD_OUTBOUND_SECRET (review m3: the guard refuses before the ask)', async (t) => {
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_secret')] }, t);
  const pid = prompt(c, sessionId, 'write s');
  const r = await c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  await flush(c);
  assert.deepEqual(permissionRequests(c), [], 'a question was asked: ' + JSON.stringify(permissionRequests(c)));
  assert.deepEqual(answers, []);
  assert.ok(!fixture('asked_secret').events.some((ev) => ev.type === 'ask'), 'the recording still holds an ask event (record it again after m3)');
  const ups = c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call_update');
  const guard = ups.filter((u) => u.status === 'failed' && contentText(u).includes('gateway.GUARD_OUTBOUND_SECRET'));
  assert.equal(guard.length, 1, 'no single failed card naming the guard: ' + JSON.stringify(ups));
  const card = guard[0].toolCallId;
  assert.equal(cardOpens(c, sessionId, card).length, 1, JSON.stringify(c.updates(sessionId)));
  assert.ok(!statuses(cardUpdates(c, sessionId, card)).includes('completed'), JSON.stringify(cardUpdates(c, sessionId, card)));
});

test('m3-editor: no frame sent to the editor holds the withheld secret', async (t) => {
  const { c, sessionId } = await setup({ runs: [runOf('asked_secret')] }, t);
  const r = await c.reply(prompt(c, sessionId, 'write s'));
  assert.equal(r.error, undefined, JSON.stringify(r));
  await flush(c);
  for (const frame of c.sent) {
    assert.ok(!frame.includes('fixture-secret-1'), 'a frame holds the secret: ' + frame.slice(0, 600));
    assert.ok(!frame.includes('Bearer'), 'a frame holds the Bearer header: ' + frame.slice(0, 600));
  }
  assert.ok(!c.out.some((m) => m.method === 'session/request_permission'), said(c)());
});

// Transform: the ask's own signed step lines (PENDING and VERIFIED, by askId) moved before the ask event; every other
// event keeps its recorded order. This mirrors no harness order today (the wrapper asks before it runs the call, so
// its signed lines always follow the ask): a defence row for a settled card that an ask must never reopen.
function signedBeforeAsk(events) {
  const ask = events.find((ev) => ev.type === 'ask');
  const mine = (ev) => ev.type === 'step' && ev.askId === ask.askId && (ev.state === 'PENDING' || ev.state === 'VERIFIED');
  const signed = events.filter(mine);
  const rest = events.filter((ev) => !mine(ev));
  const at = rest.indexOf(ask);
  return [...rest.slice(0, at), ...signed, ...rest.slice(at)];
}

test('m4: signed lines that came before the ask never reopen the settled card', async (t) => {
  const e = askOf('asked_yes');
  const events = signedBeforeAsk(fixture('asked_yes').events);
  assert.equal(events.filter((ev) => ev.type === 'step' && ev.askId === e.askId).length >= 2, true, 'the recording has the PENDING and VERIFIED lines');
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events })] }, t);
  const r = await c.reply(prompt(c, sessionId, 'write y'));
  assert.equal(r.error, undefined, JSON.stringify(r));
  await flush(c);
  const id = cardIdOf(e);
  assert.equal(cardOpens(c, sessionId, id).length, 1, JSON.stringify(c.updates(sessionId)));
  const ups = cardUpdates(c, sessionId, id);
  assert.equal(ups.at(-1)?.status, 'completed', JSON.stringify(ups));
  const done = statuses(ups).indexOf('completed');
  assert.equal(done, ups.length - 1, 'an update came after completed: ' + JSON.stringify(ups));
  assert.deepEqual(permissionRequests(c), [], JSON.stringify(permissionRequests(c)));
  assert.deepEqual(answers, []);
  assert.ok(c.logs.some((l) => String(l).includes(e.id)), 'no log line names the ask: ' + JSON.stringify(c.logs));
});

test('T10-no-askId: an ask without askId uses its id for the card', async (t) => {
  const e = askOf('asked_yes');
  const events = withoutAskIdField(fixture('asked_yes').events);
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events, waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  assert.equal(rq.params.toolCall.toolCallId, 'ask-' + e.id);
  replyTo(c, rq, ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf('asked_yes'), allow: true }]);
  assert.equal(cardOpens(c, sessionId, 'ask-' + e.id).length, 1);
  assert.equal(cardUpdates(c, sessionId, 'ask-' + e.id).at(-1)?.status, 'completed');
  assert.deepEqual(qCards(c, sessionId), []);
});

test('T11: 404 closed, 409 not delivered', async (t) => {
  const e = askOf('asked_yes');
  for (const [status, words] of [[404, 'had closed'], [409, 'not delivered']]) {
    const events = askOnly(fixture('asked_yes').events);
    const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events, waitAsks: true })], fake: { answerStatus: status } }, t);
    const pid = prompt(c, sessionId, 'write y');
    replyTo(c, await requestN(c), ALLOW);
    const r = await c.reply(pid);
    assert.equal(r.error, undefined, status + ': ' + JSON.stringify(r));
    assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf('asked_yes'), allow: true }], String(status));
    const ups = cardUpdates(c, sessionId, cardIdOf(e));
    neverYes(ups, String(status));
    assert.equal(ups[0]?.status, 'failed', status + ': ' + JSON.stringify(ups));
    assert.ok(contentText(ups[0]).includes(words), status + ': ' + JSON.stringify(ups[0]));
  }
});

test('T11-run-ended: a dialog still open when the stream ends is withdrawn; a later reply posts nothing', async (t) => {
  const e = askOf('asked_yes');
  const events = askOnly(fixture('asked_yes').events);
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const r = await c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  const rq = permissionRequests(c)[0];
  assert.ok(rq, 'no request_permission was sent: ' + said(c)());
  assert.ok(withdrawals(c).includes(rq.id), JSON.stringify(withdrawals(c)));
  const id = cardIdOf(e);
  const ups = cardUpdates(c, sessionId, id);
  assert.equal(ups.at(-1)?.status, 'failed', JSON.stringify(ups));
  assert.ok(contentText(ups.at(-1)).includes('run ended'), JSON.stringify(ups.at(-1)));
  const at = updateIndex(c, id, (u) => u.status === 'failed');
  assert.ok(at !== -1 && at < replyIndex(c, pid), 'the card failed after the prompt reply');
  replyTo(c, rq, ALLOW);
  await flush(c);
  assert.deepEqual(answers, []);
});

test('T11-timeout: the harness closes the ask itself (its signed line arrives): the dialog is withdrawn', async (t) => {
  const e = askOf('asked_timeout');
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_timeout')] }, t);
  const pid = prompt(c, sessionId, 'write t');
  const r = await c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  const rq = permissionRequests(c)[0];
  assert.ok(rq, 'no request_permission was sent: ' + said(c)());
  assert.ok(withdrawals(c).includes(rq.id), JSON.stringify(withdrawals(c)));
  const ups = cardUpdates(c, sessionId, cardIdOf(e));
  neverYes(ups, 'asked_timeout');
  const failed = ups.find((u) => u.status === 'failed');
  assert.ok(failed, JSON.stringify(ups));
  assert.ok(contentText(failed).includes('no_answer'), JSON.stringify(failed));
  replyTo(c, rq, ALLOW);
  await flush(c);
  assert.deepEqual(answers, []);
});

test('P-dup: a second reply to the same request posts nothing more', async (t) => {
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  replyTo(c, rq, ALLOW);
  replyTo(c, rq, ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  await flush(c);
  assert.equal(answers.length, 1, JSON.stringify(answers));
  assert.ok(c.logs.some((l) => String(l).includes(rq.id)), 'no log names the second reply: ' + JSON.stringify(c.logs));
});

test('P-other-id: a reply with an unknown id is ignored; the dialog still waits and its own reply counts', async (t) => {
  const e = askOf('asked_yes');
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  replyTo(c, { id: rq.id === 'perm-999999' ? 'perm-999998' : 'perm-999999' }, ALLOW);
  const tail = rq.id.slice('perm-'.length);
  if (/^\d+$/.test(tail)) replyTo(c, { id: Number(tail) }, ALLOW); // the numeric form of the real id is another id
  await flush(c);
  assert.deepEqual(answers, []);
  assert.deepEqual(withdrawals(c), []);
  assert.deepEqual(cardUpdates(c, sessionId, cardIdOf(e)), []);
  replyTo(c, rq, ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf('asked_yes'), allow: true }]);
});

test('P-two-open: two open questions, each answered by its own request id', async (t) => {
  const asks = fixture('asked_two').events.filter((e) => e.type === 'ask');
  const token = tokenOf('asked_two');
  const events = twoAsksOpen(fixture('asked_two').events);
  // The steps are held until both answers were posted (the harness would wait on each question; here both stay open).
  const box = {};
  const wrap = (h) => ({
    ...h,
    stream: (p, b, on, ms, o) => h.stream(p, b, async (e) => {
      if (e?.type === 'step') await until(() => box.answers?.length === 2, 5000, () => 'answers: ' + JSON.stringify(box.answers));
      return on(e);
    }, ms, o),
  });
  const s = await setup({ runs: [runWith('asked_two', { events })], wrap }, t);
  box.answers = s.answers;
  const { c, sessionId, answers } = s;
  const pid = prompt(c, sessionId, 'write two');
  await requestN(c, 2);
  const [r1, r2] = permissionRequests(c);
  assert.notEqual(r1.id, r2.id);
  const byCard = (e) => permissionRequests(c).find((m) => m.params.toolCall.toolCallId === cardIdOf(e));
  const first = byCard(asks[0]);
  const second = byCard(asks[1]);
  assert.ok(first && second, JSON.stringify(permissionRequests(c)));
  replyTo(c, second, REJECT);
  await until(() => answers.length === 1, 3000, said(c));
  replyTo(c, first, ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.deepEqual(answers, [
    { id: asks[1].id, cancelToken: token, allow: false, why: 'person' },
    { id: asks[0].id, cancelToken: token, allow: true },
  ]);
  const ups2 = cardUpdates(c, sessionId, cardIdOf(asks[1]));
  assert.equal(ups2[0]?.status, 'failed', JSON.stringify(ups2));
  assert.ok(contentText(ups2[0]).includes('refused (person)'), JSON.stringify(ups2[0]));
  neverYes(ups2, 'the refused card');
  const ups1 = cardUpdates(c, sessionId, cardIdOf(asks[0]));
  assert.equal(ups1[0]?.status, 'in_progress', JSON.stringify(ups1));
  assert.ok(contentText(ups1[0]).includes('you allowed it'), JSON.stringify(ups1[0]));
  assert.equal(ups1.at(-1).status, 'completed', JSON.stringify(ups1));
});

test('P-W-prompt: a second prompt while a question waits is -32602 and the question is untouched', async (t) => {
  const e = askOf('asked_yes');
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  const second = await c.reply(prompt(c, sessionId, 'another'));
  assert.equal(second.error?.code, -32602, JSON.stringify(second));
  await flush(c);
  assert.equal(permissionRequests(c).length, 1);
  assert.deepEqual(withdrawals(c), []);
  assert.deepEqual(cardUpdates(c, sessionId, cardIdOf(e)), []);
  assert.deepEqual(answers, []);
  replyTo(c, rq, ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf('asked_yes'), allow: true }]);
});

test("P-W-cancel-request: $/cancel_request for the prompt's id cancels the turn; for another id it changes nothing", async (t) => {
  const e = askOf('asked_yes');
  const { c, sessionId, answers, cancels } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  c.send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'nope' } });
  await flush(c);
  assert.deepEqual(cancels, []);
  assert.deepEqual(withdrawals(c), []);
  assert.deepEqual(cardUpdates(c, sessionId, cardIdOf(e)), []);
  c.send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: pid } });
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await flush(c);
  assert.deepEqual(cancels, [tokenOf('asked_yes')]);
  assert.ok(withdrawals(c).includes(rq.id), JSON.stringify(withdrawals(c)));
  assert.deepEqual(answers, []);
  const ups = cardUpdates(c, sessionId, cardIdOf(e));
  assert.equal(ups[0]?.status, 'failed', JSON.stringify(ups));
  assert.ok(contentText(ups[0]).includes('withdrawn'), JSON.stringify(ups[0]));
});

test('P-W-close: session/close while a question waits withdraws it; the prompt replies cancelled before close replies {}', async (t) => {
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_yes', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  const close = req('session/close', { sessionId });
  c.send(close);
  const pr = await c.reply(pid);
  const cr = await c.reply(close.id);
  assert.equal(pr.result?.stopReason, 'cancelled', JSON.stringify(pr));
  assert.deepEqual(cr.result, {}, JSON.stringify(cr));
  assert.ok(c.out.indexOf(pr) < c.out.indexOf(cr), 'close replied before the prompt');
  assert.ok(withdrawals(c).includes(rq.id), JSON.stringify(withdrawals(c)));
  await flush(c);
  assert.deepEqual(answers, []);
});

test('P-W-end: input end while a question waits withdraws it, cancels the run and resolves', async (t) => {
  const { c, sessionId, answers, cancels } = await setup({ runs: [runOf('asked_yes', { hold: true, waitAsks: true })], shutdownMs: 1000 }, t);
  prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  c.end();
  // A timed bound that stays (m8): input end can only be waited on through serveAcp resolving, which the code itself
  // bounds by shutdownMs (1000 here); 5000 is the failure limit above it, not a sleep. No flush is possible: input ended.
  await within(c.done, 5000, 'serveAcp did not resolve after input end with a question open');
  assert.ok(withdrawals(c).includes(rq.id), JSON.stringify(withdrawals(c)));
  assert.ok(cancels.includes(tokenOf('asked_yes')), JSON.stringify(cancels));
  assert.deepEqual(answers, []);
});

test('P-A-other: an answer the harness does not take (500) changes no card; a missing outcome is NO_OUTCOME at turn end', async (t) => {
  const e = askOf('asked_yes');
  const events = askOnly(fixture('asked_yes').events);
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events, waitAsks: true })], fake: { answerStatus: 500 } }, t);
  const pid = prompt(c, sessionId, 'write y');
  replyTo(c, await requestN(c), ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(answers.length, 1, JSON.stringify(answers));
  await until(() => c.logs.some((l) => String(l).includes(e.id) && String(l).includes('500')), 2000, said(c));
  const id = cardIdOf(e);
  const ups = cardUpdates(c, sessionId, id);
  assert.deepEqual(statuses(ups), ['failed'], JSON.stringify(ups)); // the 500 changed nothing; only the turn end did
  assert.ok(contentText(ups[0]).includes('not confirmed'), JSON.stringify(ups[0]));
  assert.ok(lastUpdateIndex(c, id) < replyIndex(c, pid), 'the not confirmed card came after the prompt reply');

  // An ask id holding a control character reaches the log escaped, never raw.
  const ESC = '\u001b';
  const odd = withAskIdSuffix(askOnly(fixture('asked_yes').events), ESC + '[2J');
  const b = await setup({ runs: [runWith('asked_yes', { events: odd, waitAsks: true })], fake: { answerStatus: 500 } }, t);
  const pb = prompt(b.c, b.sessionId, 'write y');
  replyTo(b.c, await requestN(b.c), ALLOW);
  await b.c.reply(pb);
  assert.equal(b.answers[0]?.id, e.id + ESC + '[2J', 'the id was not posted as given');
  await until(() => b.c.logs.some((l) => String(l).includes(e.id) && String(l).includes('500')), 2000, said(b.c));
  for (const l of b.c.logs) assert.ok(!String(l).includes(ESC), 'a raw control character in the log: ' + JSON.stringify(l));
});

test('P-A-cancel: a cancel after the answer posts no second answer', async (t) => {
  const box = {};
  const answerHold = () => until(() => box.cancels?.length === 1, 5000, () => 'no cancel while the answer was held');
  const s = await setup({ runs: [runOf('asked_yes', { waitAsks: true, hold: true })], fake: { answerHold } }, t);
  box.cancels = s.cancels;
  const { c, sessionId, answers, cancels } = s;
  const pid = prompt(c, sessionId, 'write y');
  const rq = await requestN(c);
  replyTo(c, rq, ALLOW);
  await until(() => answers.length === 1, 3000, said(c));
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await flush(c);
  assert.equal(answers.length, 1, JSON.stringify(answers));
  assert.equal(answers[0].allow, true);
  assert.ok(!withdrawals(c).includes(rq.id), 'an answered question was withdrawn');
  assert.deepEqual(cancels, [tokenOf('asked_yes')]);
});

test('P-C-ask: an ask that arrives after the cancel opens no dialog', async (t) => {
  const e = askOf('asked_yes');
  let release;
  const gate = new Promise((r) => { release = r; });
  const { c, sessionId, answers, bodies } = await setup({ runs: [runWith('asked_yes', { before: () => gate })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  await until(() => bodies.length === 1, 3000, said(c));
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  await flush(c);
  release();
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await flush(c);
  assert.ok(!c.out.some((m) => m.method === 'session/request_permission'), said(c)());
  const ups = cardUpdates(c, sessionId, cardIdOf(e));
  assert.equal(ups[0]?.status, 'failed', JSON.stringify(ups));
  assert.ok(contentText(ups[0]).includes('withdrawn'), JSON.stringify(ups[0]));
  neverYes(ups, 'the ask after the cancel');
  assert.deepEqual(answers, []);
});

test('P-N-reply: a reply when nothing is pending is logged and ignored', async (t) => {
  const { c, answers } = await setup({}, t);
  const outBefore = c.out.length;
  const logsBefore = c.logs.length;
  replyTo(c, { id: 'perm-1' }, ALLOW);
  await until(() => c.logs.length > logsBefore, 2000, said(c));
  await flush(c);
  const added = c.out.slice(outBefore).filter((m) => !String(m.id).startsWith('flush-')); // the flush reply is ours
  assert.deepEqual(added, []);
  assert.ok(c.logs.slice(logsBefore).some((l) => String(l).includes('perm-1')), JSON.stringify(c.logs));
  assert.deepEqual(answers, []);
});

test('P-dup-ask: the same ask twice opens one dialog', async (t) => {
  const e = askOf('asked_yes');
  const events = duplicateAsk(fixture('asked_yes').events);
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events, waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  replyTo(c, await requestN(c), ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  await flush(c);
  assert.equal(permissionRequests(c).length, 1, JSON.stringify(permissionRequests(c)));
  assert.equal(cardOpens(c, sessionId, cardIdOf(e)).length, 1);
  assert.equal(answers.length, 1, JSON.stringify(answers));
});

test("P-other-session: answering one session's question never touches another session's card", async (t) => {
  const e1 = askOf('asked_yes');
  const e2 = askOf('asked_yes_after_stale'); // another recorded ask: its own id, so the two runs never share an answer
  const runs = [runOf('asked_yes', { waitAsks: true }), runOf('asked_yes_after_stale', { waitAsks: true })];
  const { c, proj, sessionId: s1, answers } = await setup({ runs }, t);
  const opened = await open(c, { cwd: proj, mcpServers: [] });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  const s2 = opened.result.sessionId;
  const p1 = prompt(c, s1, 'write y');
  await requestN(c, 1);
  const p2 = prompt(c, s2, 'write st');
  await requestN(c, 2);
  const q1 = permissionRequests(c).find((m) => m.params.sessionId === s1);
  const q2 = permissionRequests(c).find((m) => m.params.sessionId === s2);
  assert.ok(q1 && q2, JSON.stringify(permissionRequests(c)));
  assert.equal(q2.params.toolCall.toolCallId, cardIdOf(e2));
  replyTo(c, q1, ALLOW);
  const r1 = await c.reply(p1);
  assert.equal(r1.result?.stopReason, 'end_turn', JSON.stringify(r1));
  await flush(c);
  assert.deepEqual(answers, [{ id: e1.id, cancelToken: tokenOf('asked_yes'), allow: true }]);
  assert.deepEqual(cardUpdates(c, s2, cardIdOf(e2)), [], 'the second session card changed');
  assert.deepEqual(cardUpdates(c, s1, cardIdOf(e2)), []);
  assert.ok(!withdrawals(c).includes(q2.id), JSON.stringify(withdrawals(c)));
  replyTo(c, q2, ALLOW);
  const r2 = await c.reply(p2);
  assert.equal(r2.result?.stopReason, 'end_turn', JSON.stringify(r2));
  assert.deepEqual(answers[1], { id: e2.id, cancelToken: tokenOf('asked_yes_after_stale'), allow: true });
});

// The server still forwards the person's yes as given; the harness decides. A yes that arrives after the sign-in went
// stale is refused when the write is about to land (one DENIED gateway.SESSION_NOT_FRESH line with the ask's askId;
// "nothing was written"; the run ends normally). A 401 heartbeat aborts every live streamed run before the harness
// stops (result CANCELLED, endReason cancelled; the open ask resolves cancelled). Recorded `landed: false` for both.
// The answer is posted with the editor's yes; what the card shows comes from the signed lines.
async function yesForwarded(t, name, stopReason) {
  const e = askOf(name);
  assert.equal(fixture(name).landed, false, 'the recording says the change landed (record it again after S2c)');
  const { c, sessionId, answers } = await setup({ runs: [runOf(name, { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write it');
  replyTo(c, await requestN(c), ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, stopReason, JSON.stringify(r));
  assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf(name), allow: true }]);
  const ups = cardUpdates(c, sessionId, cardIdOf(e));
  assert.equal(ups.at(-1)?.status, 'failed', JSON.stringify(ups));
  assert.ok(!statuses(ups).includes('completed'), 'a refused write was shown completed: ' + JSON.stringify(ups));
  return { ups };
}

test('P-stale-yes: a yes after the sign-in went stale is forwarded as given; the harness decides (S2c: the write is refused gateway.SESSION_NOT_FRESH when it would land; nothing lands)', async (t) => {
  const { ups } = await yesForwarded(t, 'asked_yes_after_stale', 'end_turn');
  const last = contentText(ups.at(-1));
  assert.ok(last.includes('gateway.SESSION_NOT_FRESH'), last);
  assert.ok(last.includes('nothing was written'), last);
});

test('P-signedout-yes: a yes after the sign-out is forwarded as given; the harness decides (S2c: a 401 aborts the live run; the turn is cancelled and nothing lands)', async (t) => {
  await yesForwarded(t, 'asked_yes_after_signed_out', 'cancelled');
});

// ---------------------------------------------------------------------------------------------------------------------
// Sabotage round: one row per conditional of src/acp-server.mjs that was broken with every test green.

const RLO = String.fromCharCode(0x202e); // a bidi override, written by code point so this file holds none

// Transform: the (first) ask with only its `id` field deleted; askId is kept. harness.mjs ask() always sends an id (and
// echoes it as askId), so an id-less ask that still names its card can only come from a transform.
function askWithoutId(events) {
  return events.map((e) => {
    if (e.type !== 'ask') return e;
    const copy = { ...e };
    delete copy.id;
    return copy;
  });
}

// Transform: the (first) ask's fields replaced by `patch` (a key set to undefined is deleted). For asks the recorder never
// made (other tools, args or irreversible words); each caller says which askView field (src/harness.mjs) it mirrors.
function askPatched(events, patch) {
  const ask = events.find((e) => e.type === 'ask');
  return events.map((e) => {
    if (e !== ask) return e;
    const copy = { ...e, ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete copy[k];
    return copy;
  });
}

// Transform: the ask as a shell ask. askView builds a shell ask's label from its command and args joined by spaces, and
// a shell ask has no diff (a diff is built only for a file write).
function askAsShell(events) {
  return askPatched(events, { tool: 'shell.run', args: { command: 'npm', args: ['test', '--x'] }, label: 'npm test --x', diff: undefined });
}

// Transform: the ask's irreversible set to `why`. askView sends a string cut to 300 characters; a non-string is passed as
// given (a harness that sends another type).
function withIrreversible(events, why) {
  return askPatched(events, { irreversible: typeof why === 'string' ? why.slice(0, 300) : why });
}

// One run of `events` (named run `name`, no waitAsks: the run ends at once and the open question is withdrawn); the
// prompt replies without an error. Returns the setup, the first request_permission and its toolCall.
async function askCard(t, events, name = 'asked_yes') {
  const s = await setup({ runs: [runWith(name, { events })] }, t);
  const pid = prompt(s.c, s.sessionId, 'write y');
  const rq = await requestN(s.c);
  const r = await s.c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  return { ...s, pid, rq, tc: rq.params.toolCall };
}

const contentTexts = (tc) => (Array.isArray(tc?.content) ? tc.content : []).map((x) => x?.content?.text);

test('G-awaited: the prompt replies only after the answer POST has finished', async (t) => {
  const box = { c: undefined, released: false, outAtRelease: -1 };
  const isAnswerMessage = (m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk'
    && String(m.params.update.messageId).startsWith('answer-');
  // The harness takes the no and the run goes on to its end; the answer POST returns only once the answer text was said.
  const answerHold = async () => {
    await until(() => box.c !== undefined && box.c.out.some(isAnswerMessage), 5000, () => 'no answer message while the answer was held');
    box.outAtRelease = box.c.out.length;
    box.released = true;
  };
  const s = await setup({ runs: [runOf('asked_client_error', { waitAsks: true })], fake: { answerHold } }, t);
  box.c = s.c;
  const pid = prompt(s.c, s.sessionId, 'write e');
  replyTo(s.c, await requestN(s.c), REJECT);
  const r = await s.c.waitFor((m) => m.id === pid && !m.method, 6000);
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(box.released, true, 'the prompt replied while the answer POST was still held');
  const at = replyIndex(s.c, pid);
  assert.ok(at >= box.outAtRelease, 'the prompt reply (index ' + at + ') came before the answer POST finished (index ' + box.outAtRelease + ')');
  assert.equal(s.answers.length, 1, JSON.stringify(s.answers));
});

test('G-harness-close-now: a signed line for a waiting question withdraws it at once, before the run ends', async (t) => {
  const e = askOf('asked_timeout');
  const { c, sessionId, answers, cancels } = await setup({ runs: [runOf('asked_timeout', { hold: true })] }, t);
  const pid = prompt(c, sessionId, 'write t');
  const rq = await requestN(c);
  await until(() => cardUpdates(c, sessionId, cardIdOf(e)).some((u) => u.status === 'failed'), 3000, said(c));
  // The run is held open: only the signed line can have withdrawn the question.
  assert.equal(replyIndex(c, pid), -1, 'the prompt replied before the cancel');
  assert.deepEqual(cancels, []);
  assert.ok(withdrawals(c).includes(rq.id), 'not withdrawn on the signed line: ' + JSON.stringify(withdrawals(c)));
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await flush(c);
  assert.deepEqual(answers, []);
  assert.equal(withdrawals(c).filter((x) => x === rq.id).length, 1, JSON.stringify(withdrawals(c)));
});

test('G-not-selected-allow: optionId allow without outcome selected is client_error', async (t) => {
  const e = askOf('asked_client_error');
  const { c, sessionId, answers } = await setup({ runs: [runOf('asked_client_error', { waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write e');
  replyTo(c, await requestN(c), { outcome: { outcome: 'cancelled', optionId: 'allow' } });
  const r = await c.reply(pid);
  assert.equal(r.error, undefined, JSON.stringify(r));
  await flush(c);
  assert.deepEqual(answers, [{ id: e.id, cancelToken: tokenOf('asked_client_error'), allow: false, why: 'client_error' }]);
  const ups = cardUpdates(c, sessionId, cardIdOf(e));
  neverYes(ups, 'cancelled with optionId allow');
  assert.ok(contentText(ups[0]).includes('refused (client_error)'), JSON.stringify(ups));
});

test('G-no-id-askId: an ask with askId but no id fails its card "not asked" and asks nothing', async (t) => {
  const e = askOf('asked_yes');
  const events = askWithoutId(askOnly(fixture('asked_yes').events));
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events })] }, t);
  const r = await c.reply(prompt(c, sessionId, 'write y'));
  assert.equal(r.error, undefined, JSON.stringify(r));
  await flush(c);
  const id = 'ask-' + e.askId;
  assert.equal(cardOpens(c, sessionId, id).length, 1, said(c)());
  const ups = cardUpdates(c, sessionId, id);
  assert.equal(ups.at(-1)?.status, 'failed', JSON.stringify(ups));
  assert.ok(contentText(ups.at(-1)).includes('not asked'), JSON.stringify(ups.at(-1)));
  assert.deepEqual(permissionRequests(c), []);
  assert.deepEqual(answers, []);
});

test('G-no-id-twice: two id-less asks with one askId open the card once', async (t) => {
  const e = askOf('asked_yes');
  const events = duplicateAsk(askWithoutId(askOnly(fixture('asked_yes').events)));
  const { c, sessionId, answers } = await setup({ runs: [runWith('asked_yes', { events })] }, t);
  const r = await c.reply(prompt(c, sessionId, 'write y'));
  assert.equal(r.error, undefined, JSON.stringify(r));
  await flush(c);
  assert.equal(cardOpens(c, sessionId, 'ask-' + e.askId).length, 1, JSON.stringify(c.updates(sessionId)));
  assert.deepEqual(permissionRequests(c), []);
  assert.deepEqual(answers, []);
});

test('G-shell-card: a shell ask shows the command with its args, kind execute, no location; rawInput is the args', async (t) => {
  const { tc } = await askCard(t, askAsShell(askOnly(fixture('asked_yes').events)));
  assert.ok(tc.title.includes('shell.run npm test --x'), tc.title);
  assert.equal(tc.kind, 'execute');
  assert.deepEqual(tc.locations, []);
  assert.deepEqual(tc.rawInput, { command: 'npm', args: ['test', '--x'] });
});

test('G-irreversible: a step that cannot be undone says why in the title and the content; a non-string is ignored', async (t) => {
  const a = await askCard(t, withIrreversible(askOnly(fixture('asked_yes').events), 'it deletes the branch'));
  assert.ok(a.tc.title.includes('(cannot be undone: it deletes the branch)'), a.tc.title);
  assert.ok(contentTexts(a.tc).includes('cannot be undone: it deletes the branch'), JSON.stringify(a.tc.content));

  const b = await askCard(t, withIrreversible(askOnly(fixture('asked_yes').events), true));
  assert.ok(!b.tc.title.includes('cannot be undone'), b.tc.title);
  for (const text of contentTexts(b.tc)) assert.ok(!String(text).includes('cannot be undone'), JSON.stringify(b.tc.content));
});

test('G-args-not-object: an ask whose args is not an object shows rawInput {}', async (t) => {
  const e = askOf('asked_yes');
  // Transform: args ['x'] (askView passes args whole; a harness that sends a list).
  const { tc } = await askCard(t, askPatched(askOnly(fixture('asked_yes').events), { args: ['x'] }));
  assert.deepEqual(tc.rawInput, {});
  assert.ok(tc.title.includes(String(e.label)), tc.title);
});

test("G-locations: only a file tool's path inside cwd and already clean gets a location", async (t) => {
  const base = () => askOnly(fixture('asked_yes').events);
  // (a) a non-file tool with a path inside cwd (transform: askView passes args whole; the recorder asked file.write only)
  const a = await askCard(t, askPatched(base(), { tool: 'code.search', args: { path: 'src' } }));
  assert.equal(a.tc.kind, 'search');
  assert.deepEqual(a.tc.locations, []);
  // (b) a file tool's path outside cwd (withAskPath: askView's label is the path)
  const b = await askCard(t, withAskPath(base(), '../outside.txt'));
  assert.deepEqual(b.tc.locations, []);
  // (c) a file tool's path holding a bidi override
  const c = await askCard(t, withAskPath(base(), 'b' + RLO + '.txt'));
  assert.deepEqual(c.tc.locations, []);
  // (d) the recorded ask
  const d = await askCard(t, base());
  assert.deepEqual(d.tc.locations, [{ path: join(d.proj, 'y.txt') }]);
});

test('G-cancel-request-log: a $/cancel_request that names no running prompt is logged once with its id', async (t) => {
  const { c, cancels } = await setup({}, t);
  const rid = 'no-such-prompt-77';
  c.send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: rid } });
  const named = () => c.logs.filter((l) => String(l).includes('$/cancel_request') && String(l).includes(rid));
  await until(() => named().length > 0, 2000, said(c));
  await flush(c);
  assert.equal(named().length, 1, JSON.stringify(c.logs));
  assert.deepEqual(cancels, []);
});

test('G-shell-long: a command line over 200 characters is shown whole in the title (the harness label is cut at 200)', async (t) => {
  const args = { command: 'echo', args: ['a'.repeat(300)] };
  const whole = 'echo ' + 'a'.repeat(300);
  // Transform: built as askAsShell is; askView's label is [command, ...args].join(' ') cut to 200 characters, args whole.
  const events = askPatched(askOnly(fixture('asked_yes').events), { tool: 'shell.run', args, label: whole.slice(0, 200), diff: undefined });
  const { tc } = await askCard(t, events);
  assert.ok(tc.title.includes(whole), tc.title);
  assert.deepEqual(tc.rawInput, args);
});

test('P-E: while the turn is ending (its stream is over, an answer POST still in flight), a session/cancel makes the reply cancelled and a new prompt is -32602', async (t) => {
  const isAnswerMessage = (m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk'
    && String(m.params.update.messageId).startsWith('answer-');
  // The harness takes the no and the run goes on to its end; the answer POST returns only when the test releases it.
  let release;
  const held = new Promise((r) => { release = r; });
  const answerHold = () => held;
  const { c, sessionId, bodies } = await setup({ runs: [runOf('asked_client_error', { waitAsks: true })], fake: { answerHold } }, t);
  t.after(() => release());
  const pid = prompt(c, sessionId, 'write e');
  replyTo(c, await requestN(c), REJECT);
  // The answer text was said: the stream is over and the turn waits on the answer POST.
  await until(() => c.out.some(isAnswerMessage), 3000, said(c));
  assert.equal(replyIndex(c, pid), -1, 'the prompt replied while the answer POST was still held');
  const second = await c.reply(prompt(c, sessionId, 'another'));
  assert.equal(second.error?.code, -32602, JSON.stringify(second));
  c.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  await flush(c);
  release();
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await flush(c);
  assert.equal(bodies.length, 1, JSON.stringify(bodies));
});

test('P-C-again: a $/cancel_request after a session/cancel posts no second cancel', async (t) => {
  const { c, sessionId, cancels } = await setup({ runs: [runOf('verified', { hold: true })] }, t);
  const pid = prompt(c, sessionId, 'do it');
  await until(() => c.updates(sessionId).some((u) => u.sessionUpdate === 'tool_call'), 3000, said(c));
  c.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n'
    + JSON.stringify({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: pid } }) + '\n');
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'cancelled', JSON.stringify(r));
  await flush(c);
  assert.deepEqual(cancels, [tokenOf('verified')]);
});

// ---------------------------------------------------------------------------------------------------------------------
// code review round 1 (written before the code).

test('R1-dup-ask-words: the same ask event twice: the log says the second ask was ignored, one question per card', async (t) => {
  const e = askOf('asked_yes');
  const key = e.askId ?? e.id;
  const events = duplicateAsk(fixture('asked_yes').events);
  const { c, sessionId } = await setup({ runs: [runWith('asked_yes', { events, waitAsks: true })] }, t);
  const pid = prompt(c, sessionId, 'write y');
  replyTo(c, await requestN(c), ALLOW);
  const r = await c.reply(pid);
  assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
  await flush(c);
  assert.equal(permissionRequests(c).length, 1, JSON.stringify(permissionRequests(c)));
  const words = 'a second ask for ' + key + ' was ignored: one question per card';
  assert.ok(c.logs.some((l) => String(l).includes(words)), 'no log line says: ' + words + '; logs ' + JSON.stringify(c.logs).slice(0, 2000));
});
