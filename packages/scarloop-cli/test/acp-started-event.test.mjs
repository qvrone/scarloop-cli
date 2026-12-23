// t.harness.started_event (design 3.10.1 (j) changes 3 and 5), END TO END: the real harness writes the stream line
// {type:'started', agent, model} once, after the model check passed and as session/prompt is sent; the REAL
// harnessStream of src/harness-client.mjs reads it over the harness's unix socket; a tiny counting stub in this file
// stands in for the router (the real router counts in R1c, when this test is re-run against it). A refused run has no
// started event. A scripted OLD harness that sends a 200 result with no started is caught by the stub's self-check.
// `scarloop acp run` prints exactly what it printed before the event existed. Scripted fake agent only: no network, no
// real agent, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpCommand } from '../src/acp-command.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

const script = (steps) => JSON.stringify(steps);
const MODELS = ['gem-a-low', 'gem-a-high', 'gem-b-medium'];
const SAY = script([{ do: 'say', text: 'the README typo is fixed' }]);
const NO_STARTED = 'the harness sent no started event (old harness?)';

/**
 * The router stub: counts `started` events and applies the self-check of 3.10.1 (j) change 3 (a 200 result with no
 * started event is refused, with the design's text). Returns {starts, outcome, text}.
 */
function routerStub(result, events) {
  const starts = events.filter((e) => e.type === 'started').length;
  if (result.status === 200 && starts === 0) return { starts, outcome: 'refused', text: NO_STARTED };
  return { starts, outcome: result.status === 200 ? 'ran' : 'not_started', text: null };
}

const agents = {
  mdl: fakeAgent(['--models', MODELS.join(',')]),
  set_model_error: fakeAgent(['--models', MODELS.join(','), '--error-on', 'session/set_model', '--error-message', 'that model is not on your plan']),
  confirm_other: fakeAgent(['--models', MODELS.join(','), '--model-confirm', 'other']),
  session_new_error: fakeAgent(['--error-on', 'session/new', '--error-message', 'no session today']),
};

test('t.harness.started_event: a confirmed run gives exactly one started naming the confirmed model, after the run line and before the first text; starts = 1', async (t) => {
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'mdl', mode: 'auto', model: 'gem-a-high', prompt: SAY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const started = r.events.filter((e) => e.type === 'started');
  assert.equal(started.length, 1, JSON.stringify(r.events));
  assert.equal(started[0].agent, 'mdl');
  assert.equal(started[0].model, 'gem-a-high', 'the confirmed id');
  assert.equal(started[0].model, r.body.model, 'the same model the result names');
  const at = r.events.indexOf(started[0]);
  const runAt = r.events.findIndex((e) => e.type === 'run');
  const textAt = r.events.findIndex((e) => e.type === 'acp' && e.kind === 'text');
  assert.ok(runAt >= 0 && runAt < at, 'started comes after the run line (sent before the model check)');
  assert.ok(textAt > at, 'started comes before the first text: ' + JSON.stringify(r.events.map((e) => e.type)));
  assert.deepEqual(routerStub(r, r.events), { starts: 1, outcome: 'ran', text: null });
});

test('t.harness.started_event: a run with no model asked gives one started with model null; starts = 1', async (t) => {
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: SAY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const started = r.events.filter((e) => e.type === 'started');
  assert.equal(started.length, 1, JSON.stringify(r.events));
  assert.equal(started[0].agent, 'fake');
  assert.equal(started[0].model, null);
  assert.equal(routerStub(r, r.events).starts, 1);
});

test('t.harness.started_event: MODEL_NOT_CONFIRMED and SESSION_REFUSED fixtures give no started; starts = 0', async (t) => {
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  for (const [agent, code, model] of [['set_model_error', 'MODEL_NOT_CONFIRMED', 'gem-a-high'], ['confirm_other', 'MODEL_NOT_CONFIRMED', 'gem-a-high'], ['session_new_error', 'SESSION_REFUSED', null]]) {
    const r = await c.run({ agent, mode: 'auto', ...(model ? { model } : {}), prompt: SAY });
    assert.equal(r.status, 502, agent + ': ' + JSON.stringify(r.body));
    assert.equal(r.body.code, code, agent + ': ' + JSON.stringify(r.body));
    assert.ok(r.events.some((e) => e.type === 'run'), agent + ': the stream was read (the run line came)');
    assert.equal(r.events.filter((e) => e.type === 'started').length, 0, agent + ': ' + JSON.stringify(r.events));
    assert.equal(routerStub(r, r.events).starts, 0, agent);
  }
});

test('t.harness.started_event: an old harness that sends a 200 result with no started is refused, "the harness sent no started event (old harness?)"', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qold-'));
  const sock = join(dir, 's.sock');
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'run', cancelToken: 'tok-old-1', agent: 'fake', model: null }) + '\n');
      res.write(JSON.stringify({ type: 'acp', kind: 'text', text: 'renamed the helper' }) + '\n');
      res.end(JSON.stringify({ type: 'result', status: 200, body: { agent: 'fake', model: null, stopReason: 'end_turn', permissions: null, writes: [], unasked: [] } }) + '\n');
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => new Promise((r) => server.close(r)));
  const events = [];
  const r = await harnessStream(sock, '/v1/acp-runs', { agent: 'fake', prompt: SAY }, (o) => events.push(o), 5_000);
  assert.equal(r.status, 200);
  assert.ok(events.some((e) => e.type === 'run'), 'the stream was read');
  assert.deepEqual(routerStub(r, events), { starts: 0, outcome: 'refused', text: NO_STARTED });
});

// Owner 2026-11-26 (agent marks): the started event now prints ONE line naming who is working; nothing else changes.
test('t.harness.started_event: scarloop acp run prints what it printed before plus one "<agent> is working" line', async (t) => {
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  const exit = { OK: 0, USAGE: 2, NOT_RUNNING: 3, RUN_NOT_VERIFIED: 4 };
  const once = async (stream) => {
    const printed = [];
    const deps = { cwd: c.proj, homeDir: c.userHome, print: (s) => printed.push(s), askYesNo: async () => false, onInterrupt: () => () => {} };
    const r = await acpCommand(['run', 'mdl', '--auto', '--model', 'gem-a-high', SAY], deps, { socket: c.h.socketPath, harnessRequest, harnessStream: stream, exit });
    return { ...r, printed: printed.join('') };
  };
  // "Before": the same reader with every started line taken out, as the stream was before the event existed.
  let dropped = 0;
  const oldStream = (sock, path, body, onEvent, ms) => harnessStream(sock, path, body, (e) => { if (e.type === 'started') { dropped += 1; return; } onEvent(e); }, ms);
  const now = await once(harnessStream);
  const before = await once(oldStream);
  assert.equal(dropped, 1, 'the real stream did carry one started event');
  assert.equal(now.code, exit.OK, now.stderr + now.stdout);
  assert.equal(now.printed, 'mdl is working (gem-a-high)\n' + before.printed);
  assert.deepEqual({ ...now, printed: null }, { ...before, printed: null });
  assert.match(now.printed, /\[mdl\] the README typo is fixed/);
  assert.doesNotMatch(now.printed + now.stdout, /started/);
});
