// -addendum-1 A1b: the watch window no longer asks for a derived press; it PRINTS one line for each (as the harness
// sends it, control and bidi characters shown as '?') and takes `stop`, which posts /v1/desktop/stop with the secret
// and allows nothing. Written BEFORE the code. A fake harness (an injected call function); no harness, no model.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runDesktopWatch } from '../src/desktop-watch.mjs';

const SECRET = 'planted-secret-' + 'e'.repeat(48);
const T = { timeout: 15000 };
const open = new Set();
afterEach(() => { for (const w of open) w.input.end(); open.clear(); });

function fakeHarness(notes) {
  const calls = [];
  const queue = [...notes];
  const call = async (method, path, body, secret) => {
    calls.push({ method, path, body, secret });
    if (path === '/v1/desktop/watch') return { status: 200, body: { watchId: 'w1', secret: SECRET } };
    if (secret !== SECRET) return { status: 403, body: { code: 'NOT_THE_WATCHER' } };
    if (path === '/v1/desktop/asks') return { status: 200, body: { asks: [], notes: queue.splice(0, queue.length) } };
    if (path === '/v1/desktop/stop') return { status: 200, body: { stopped: true } };
    return { status: 404, body: {} };
  };
  return { call, calls };
}
function window(h) {
  const input = new PassThrough();
  let out = '';
  const io = { out: (s) => { out += s; }, err: (s) => { out += s; } };
  const done = runDesktopWatch({ call: h.call, input, io, pollMs: 5, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  const w = { input, done, get out() { return out; } };
  open.add(w);
  return w;
}
/** Waits (bounded, ~3 s) for pred; a timeout is an ASSERTION failure naming what was missing. */
async function until(pred, what) {
  const end = Date.now() + 3000;
  while (!pred() && Date.now() <= end) await new Promise((r) => setTimeout(r, 5));
  assert.ok(pred(), 'timed out waiting for ' + what);
}

test('notes: each derived press is printed once, as a line, with control characters shown as ?', T, async () => {
  const h = fakeHarness([{ id: 'n1', text: 'pressing button "1" in Calculator: reversible, seed; rule act_rule@3' }, { id: 'n2', text: 'pressed\u001b[2J "2"' }]);
  const w = window(h);
  await until(() => w.out.includes('pressed?[2J "2"'), 'the second note');
  assert.equal(w.out.split('pressing button "1" in Calculator').length - 1, 1, 'printed once');
  assert.equal(w.out.includes('\u001b'), false);
  w.input.end();
  await w.done;
});

test('stop: typing stop posts /v1/desktop/stop with the secret; it is not a rules command and allows nothing', T, async () => {
  const h = fakeHarness([]);
  const w = window(h);
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/asks'), 'the first poll');
  w.input.write('stop\n');
  await until(() => h.calls.some((c) => c.path === '/v1/desktop/stop'), 'the stop request');
  const s = h.calls.find((c) => c.path === '/v1/desktop/stop');
  assert.equal(s.method, 'POST');
  assert.equal(s.secret, SECRET);
  assert.equal(h.calls.some((c) => c.path === '/v1/desktop/answer' || c.path === '/v1/desktop/rules'), false);
  await until(() => /stopped/.test(w.out), 'the stopped line');
  w.input.end();
  await w.done;
});
