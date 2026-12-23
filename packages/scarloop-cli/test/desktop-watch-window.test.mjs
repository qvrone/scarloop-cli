// The `scarloop desktop watch` window against a fake harness (an injected call function), on a plain stream. The real
// pseudo-terminal run of I47 is the orchestrator's (the window uses plain readline, no raw mode, for that). What this
// proves: the card is printed as received (after the control/bidi strip); only exactly `y` allows, and n, an empty
// line, garbage, `Y`, `yes`, ` y`, `y ` all deny; end of input with no card exits 0 and answers nothing; end of input
// while a card is shown answers no and exits non-zero; WATCHER_BUSY is a clear message; in-window `allow Calculator
// --element "1"` posts the rules change with the secret; `enable` needs a typed `yes`; the secret is never printed. No
// model is called (no harness is started at all).
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runDesktopWatch, isAllow, cardText, ANSWER_PROMPT, WATCH_EXIT } from '../src/desktop-watch.mjs';
import { ENABLE_PROMPT } from '../src/desktop-command.mjs';

const SECRET = 'planted-secret-' + 'f'.repeat(48);

function fakeHarness({ register = { status: 200, body: { watchId: 'w1', secret: SECRET } }, asks = [] } = {}) {
  const calls = [];
  const open = [...asks];
  const call = async (method, path, body, secret) => {
    calls.push({ method, path, body, secret });
    if (path === '/v1/desktop/watch') return register;
    if (secret !== SECRET) return { status: 403, body: { code: 'NOT_THE_WATCHER', error: 'not the watcher' } };
    if (path === '/v1/desktop/asks') return { status: 200, body: { asks: open.map((a) => ({ ...a })) } };
    if (path === '/v1/desktop/answer') {
      const i = open.findIndex((a) => a.id === body.id);
      if (i < 0) return { status: 404, body: { code: 'ASK_NOT_FOUND' } };
      open.splice(i, 1);
      return { status: 200, body: { answered: true, allow: body.allow === true } };
    }
    if (path === '/v1/desktop/rules' || path === '/v1/desktop/config') return { status: 200, body: { op: body.op } };
    return { status: 404, body: {} };
  };
  return { call, calls, open, answers: () => calls.filter((c) => c.path === '/v1/desktop/answer').map((c) => c.body) };
}

// FIX-U7c2: every test is bounded, and every window a test opened is closed after it, pass or fail. Ending the input
// makes runDesktopWatch break out and stop polling.
const T = { timeout: 15000 };
const openWindows = new Set();
afterEach(() => {
  for (const w of openWindows) w.input.end();
  openWindows.clear();
});

function window(h, extra = {}) {
  const input = new PassThrough();
  let out = '';
  let err = '';
  const io = { out: (s) => { out += s; }, err: (s) => { err += s; } };
  const done = runDesktopWatch({ call: h.call, input, io, pollMs: 5, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...extra });
  const w = { input, done, get out() { return out; }, get err() { return err; } };
  openWindows.add(w);
  return w;
}

async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Waits (bounded, ~3 s) until the fake harness has received n answers; rejects 'no answer was posted' otherwise. */
async function posted(h, n = 1, ms = 3000) {
  const end = Date.now() + ms;
  while (h.answers().length < n) {
    if (Date.now() > end) throw new Error('no answer was posted (wanted ' + n + ', got ' + h.answers().length + ' within ' + ms + ' ms)');
    await new Promise((r) => setTimeout(r, 5));
  }
  return h.answers();
}

/** The window's result, bounded (~3 s): rejects 'the window did not close' rather than waiting forever. */
async function closed(w, ms = 3000) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the window did not close within ' + ms + ' ms')), ms); });
  try { return await Promise.race([w.done, limit]); } finally { clearTimeout(timer); }
}
const count = (s, sub) => s.split(sub).length - 1;

const CARD = 'Scarloop asks: press this control?\nApp: "Calculator"\nControl: button "1"\nExpected: "the display shows 1"';

test('U7c answer rule: only exactly y allows', T, () => {
  assert.equal(isAllow('y'), true);
  for (const l of ['', 'n', 'Y', 'yes', ' y', 'y ', 'yy', 'garbage', 'no', '\u001b[A']) assert.equal(isAllow(l), false, JSON.stringify(l));
  assert.equal(cardText('a\u001b[2Jb‮c\rd'), 'a?[2Jb?c?d');
});

test('U7c window: the card is printed as received, y allows, and the secret goes with each call but is never printed', T, async () => {
  const h = fakeHarness({ asks: [{ id: 'ask-1', card: CARD, expiresAt: 0 }] });
  const w = window(h);
  await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
  assert.ok(w.out.includes('\n' + CARD + '\n'), 'the card is printed verbatim');
  w.input.write('y\n');
  const answers = await posted(h, 1);
  assert.deepEqual(answers, [{ id: 'ask-1', allow: true }]);
  w.input.end();
  const r = await closed(w);
  assert.equal(r.code, WATCH_EXIT.OK);
  for (const c of h.calls.filter((x) => x.path !== '/v1/desktop/watch')) assert.equal(c.secret, SECRET, c.path + ' carries the secret');
  assert.ok(h.calls.some((c) => c.method === 'GET' && c.path === '/v1/desktop/asks'), 'it polls');
  assert.equal(w.out.includes(SECRET) || w.err.includes(SECRET), false, 'the secret is never printed');
});

for (const typed of ['n', '', 'garbage', 'Y', 'yes', ' y', 'y ']) {
  test('U7c window: ' + JSON.stringify(typed) + ' is a no', T, async () => {
    const h = fakeHarness({ asks: [{ id: 'ask-2', card: CARD }] });
    const w = window(h);
    await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
    w.input.write(typed + '\n');
    // Judged by what was actually POSTED to the harness, not by what the window printed.
    const answers = await posted(h, 1);
    assert.equal(answers.length, 1, 'exactly one answer was posted');
    assert.notEqual(answers[0].allow, true, 'allow:true was posted for ' + JSON.stringify(typed));
    assert.deepEqual(answers[0], { id: 'ask-2', allow: false });
    assert.match(w.out, /nothing is pressed/);
    w.input.end();
    assert.equal((await closed(w)).code, WATCH_EXIT.OK);
    assert.equal(w.out.includes(SECRET) || w.err.includes(SECRET), false);
  });
}

test('U7c window: the heartbeat poll keeps going while a card waits for its answer', T, async () => {
  const h = fakeHarness({ asks: [{ id: 'ask-hb', card: CARD }] });
  const w = window(h);
  await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
  const polls = () => h.calls.filter((c) => c.path === '/v1/desktop/asks').length;
  const at = polls();
  await until(() => polls() >= at + 3, 'polls while the card is open');
  assert.equal(h.answers().length, 0);
  w.input.write('n\n');
  await posted(h, 1);
  w.input.end();
  await closed(w);
});

test('U7c window: end of input with no card exits 0 and answers nothing', T, async () => {
  const h = fakeHarness();
  const w = window(h);
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/asks'), 'a poll');
  w.input.end();
  const r = await closed(w);
  assert.equal(r.code, 0);
  assert.equal(h.answers().length, 0);
});

test('U7c window: end of input while a card is shown answers no and exits non-zero', T, async () => {
  const h = fakeHarness({ asks: [{ id: 'ask-3', card: CARD }] });
  const w = window(h);
  await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
  w.input.end();
  const r = await closed(w);
  assert.deepEqual(h.answers(), [{ id: 'ask-3', allow: false }]);
  assert.notEqual(r.code, 0);
});

test('U7c window: Ctrl-C while a card is shown answers no and exits non-zero', T, async () => {
  const h = fakeHarness({ asks: [{ id: 'ask-4', card: CARD }] });
  let fire = null;
  const w = window(h, { onInterrupt: (fn) => { fire = fn; return () => { fire = null; }; } });
  await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
  fire();
  const r = await closed(w);
  assert.deepEqual(h.answers(), [{ id: 'ask-4', allow: false }]);
  assert.notEqual(r.code, 0);
});

test('U7c window: a line typed before the card does not answer it (type-ahead)', T, async () => {
  const h = fakeHarness();
  const w = window(h);
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/asks'), 'a poll');
  w.input.write('y\n');
  await until(() => w.out.includes('no question is waiting'), 'the hint');
  h.open.push({ id: 'ask-5', card: CARD });
  await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
  assert.equal(h.answers().length, 0, 'the early y answered nothing');
  w.input.write('n\n');
  await posted(h, 1);
  assert.deepEqual(h.answers()[0], { id: 'ask-5', allow: false });
  w.input.end();
  await closed(w);
});

test('U7c window: control and bidi characters in a card are shown as ?', T, async () => {
  const h = fakeHarness({ asks: [{ id: 'ask-6', card: 'Control: button "\u001b[2J1‮\r"' }] });
  const w = window(h);
  await until(() => w.out.includes(ANSWER_PROMPT), 'the card');
  assert.equal(/[\u001b‮\r]/.test(w.out), false);
  assert.ok(w.out.includes('Control: button "?[2J1??"'));
  w.input.end();
  await closed(w);
});

test('U7c window: WATCHER_BUSY is a clear message, non-zero exit, nothing polled', T, async () => {
  const h = fakeHarness({ register: { status: 409, body: { error: 'a `scarloop desktop watch` is already attached', code: 'WATCHER_BUSY' } } });
  const w = window(h);
  const r = await closed(w);
  assert.equal(r.code, WATCH_EXIT.BUSY);
  assert.match(w.err, /WATCHER_BUSY/);
  assert.match(w.err, /already open/);
  assert.equal(h.calls.length, 1);
});

test('U7c window: allow Calculator --element "1" posts the rules change with the secret', T, async () => {
  const h = fakeHarness();
  const w = window(h);
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/asks'), 'a poll');
  w.input.write('allow Calculator --element "1"\n');
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/rules'), 'the rules post');
  const p = h.calls.find((c) => c.path === '/v1/desktop/rules');
  assert.equal(p.method, 'POST');
  assert.equal(p.secret, SECRET);
  assert.equal(p.body.op, 'allow');
  assert.equal(p.body.app, 'Calculator');
  assert.equal(p.body.element, '1');
  assert.equal(p.body.watcherSecret, SECRET);
  w.input.end();
  await closed(w);
  assert.equal(w.out.includes(SECRET) || w.err.includes(SECRET), false);
});

test('U7c window: enable needs a typed yes (y changes nothing), and records the host app', T, async () => {
  const h = fakeHarness();
  const w = window(h, { hostApp: 'Terminal', workspaceId: 'ws-1' });
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/asks'), 'a poll');
  w.input.write('enable\n');
  await until(() => count(w.out, ENABLE_PROMPT) === 1, 'the enable prompt');
  w.input.write('y\n');
  await until(() => w.out.includes('nothing changed'), 'the refusal');
  assert.equal(h.calls.filter((c) => c.path === '/v1/desktop/config').length, 0, 'y is not yes');
  w.input.write('enable\n');
  await until(() => count(w.out, ENABLE_PROMPT) === 2, 'the second prompt');
  w.input.write('yes\n');
  await until(() => h.calls.filter((c) => c.path === '/v1/desktop/config').length === 2, 'enable and host');
  const [en, host] = h.calls.filter((c) => c.path === '/v1/desktop/config');
  assert.deepEqual({ op: en.body.op, consented: en.body.consented, ws: en.body.workspaceId, secret: en.secret }, { op: 'enable', consented: true, ws: 'ws-1', secret: SECRET });
  assert.equal(host.body.op, 'host');
  assert.equal(host.body.hostApp, 'Terminal');
  w.input.end();
  await closed(w);
  assert.equal(w.out.includes(SECRET) || w.err.includes(SECRET), false);
});
