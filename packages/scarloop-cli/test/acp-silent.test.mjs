// §8.1 S2b: the SILENCE clock. When Claude's usage window runs out, the ACP adapter sends nothing and the prompt would
// hang for the whole 30-minute dead-man clock. A prompt during which the agent sends nothing for silentMs, while no
// tool call is open and no agent request is being served, is ended with the typed code ACP_SILENT. Proven here with
// the scripted fake agent: a hang ends early (S2b-1); a trickle of messages restarts the clock (S2b-2); an open tool
// call (S2b-3) and a request being served (S2b-4) pause it; and the harness passes deps.acpSilentMs to a held job's
// session (S2b-5); a completed tool call stops pausing it (S2b-6); it is off between prompts of a held session
// (S2b-7); a silentMs that is not a positive integer falls back to the default (S2b-8). No real agent, no network, no
// model.
//
// Sabotage (each must turn the named test red; revert after):
//   remove the listen() call after each parsed message -> S2b-2 fails (the clock is never restarted, the trickle is
//   ended)
//   drop `openTools.size > 0` from listen -> S2b-3 fails (the clock runs through the tool call)
//   drop `serving > 0` from listen AND the quiet() when a request starts -> S2b-4 fails (the clock runs while a
//   permission is being decided)
//   make listen() return at once -> S2b-1 and S2b-5 fail (nothing ends a silent prompt before the dead-man clock)
//   never remove a completed tool call from openTools -> S2b-6 fails (a finished tool would pause the clock for ever)
//   remove `silentMs: deps.acpSilentMs` from the harness's openAcpSession call -> S2b-5 fails (the 10-minute default
//   applies; the prompt does not end in time)
//   remove `inPrompt = false;` from prompt's finally -> S2b-7 fails (the message between prompts restarts the clock
//   and ends the session)
//   use silentMs raw -> S2b-8 fails (0, -5, null, Infinity, NaN, 2 ** 31 become a ~1 ms clock)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ACP_SILENT_MS, openAcpSession, runAcpSession } from '../src/acp-client.mjs';
import { FAKE, NO_GATE, cleanEnv } from './acp-codes-helpers.mjs';
import { harnessRequest, harnessStream } from './front-helpers.mjs';
import { acpSetup } from './acp-model-helpers.mjs';

const script = (steps) => JSON.stringify(steps);
const direct = (steps, more = {}) => runAcpSession({ command: process.execPath, args: [FAKE], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE,
  prompt: script(steps), silentMs: 300, timeoutMs: 10_000, ...more });

const JOBS = '/v1/acp-jobs';
const openJob = (c) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project }, 30_000);
const promptJob = (c, jobId, text, events = []) => harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text }, (e) => events.push(e), 30_000);

test('S2b-1 an agent that goes silent mid-prompt is ended early with ACP_SILENT (not after the dead-man clock)', async () => {
  assert.equal(ACP_SILENT_MS, 600_000, 'the default silence clock is 10 minutes');
  assert.equal(typeof openAcpSession, 'function');
  const t0 = Date.now();
  const err = await direct([{ do: 'say', text: 'working' }, { do: 'hang' }]).then(() => null, (e) => e);
  const took = Date.now() - t0;
  assert.ok(err instanceof Error, 'the silent prompt was ended');
  assert.equal(err.acpCode, 'ACP_SILENT', err.message);
  assert.match(err.message, /usage limit may be reached/);
  assert.ok(took < 3000, `ended in ${took} ms, well before the 10 s dead-man clock`);
});

test('S2b-2 a trickle of messages longer than silentMs in total keeps the prompt alive (each message restarts the clock)', async () => {
  const r = await direct([{ do: 'trickle', every: 100, times: 8 }, { do: 'say', text: 'done' }], { silentMs: 500 });
  assert.equal(r.stopReason, 'end_turn', 'the prompt resolved');
});

test('S2b-3 an open tool call pauses the clock: 900 ms of silence inside a tool call does not end the prompt', async () => {
  const r = await direct([{ do: 'toolwait', ms: 900 }, { do: 'say', text: 'done' }]);
  assert.equal(r.stopReason, 'end_turn', 'the prompt resolved');
});

test('S2b-4 serving an agent request pauses the clock: a permission answered after 900 ms does not end the prompt', async () => {
  let asked = 0;
  const gate = { ...NO_GATE, permission: () => { asked += 1; return new Promise((res) => setTimeout(() => res(true), 900)); } };
  // selfwrite asks session/request_permission with NO tool_call update first, so only the request being served pauses the clock
  const cwd = mkdtempSync(join(tmpdir(), 's2b4-'));
  const t0 = Date.now();
  const r = await direct([{ do: 'selfwrite', path: 'a.txt', content: 'x' }, { do: 'say', text: 'done' }], { gate, cwd });
  const took = Date.now() - t0;
  assert.equal(r.stopReason, 'end_turn', 'the prompt resolved');
  assert.equal(asked, 1, 'the gate was asked once');
  assert.ok(took >= 900, `the 900 ms wait really happened (took ${took} ms)`);
});

test('S2b-5 harness: a held job whose agent goes silent answers the prompt with code ACP_SILENT (deps.acpSilentMs is passed)', { timeout: 15_000 }, async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [[{ do: 'say', text: 'working' }, { do: 'hang' }]] }, deps: { acpSilentMs: 300 } });
  t.after(() => c.stop());
  const opened = await openJob(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  const t0 = Date.now();
  const r = await promptJob(c, jobId, 'go');
  const took = Date.now() - t0;
  assert.equal(r.body.code, 'ACP_SILENT', JSON.stringify(r.body));
  assert.ok(took < 5000, `answered in ${took} ms`);
});

test('S2b-6 a tool call that has completed no longer pauses the clock: silence after it ends the prompt with ACP_SILENT', async () => {
  const t0 = Date.now();
  const err = await direct([{ do: 'toolwait', ms: 200 }, { do: 'hang' }]).then(() => null, (e) => e);
  assert.ok(err instanceof Error, 'the silent prompt was ended');
  assert.equal(err.acpCode, 'ACP_SILENT', err.message);
  assert.ok(Date.now() - t0 < 3000, 'ended soon after the tool call completed');
});

test('S2b-7 a held session is not timed while idle between prompts: a message that arrives between them does not end it', async () => {
  const session = await openAcpSession({ command: process.execPath, args: [FAKE], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE, silentMs: 300, timeoutMs: 10_000 });
  try {
    // prompt 1 ends at once; its "late" message comes 100 ms AFTER the turn ended, between the prompts
    const r1 = await session.prompt(script([{ do: 'late', ms: 100 }, { do: 'say', text: 'one' }]));
    assert.equal(r1.stopReason, 'end_turn', 'prompt 1 resolved');
    await new Promise((r) => setTimeout(r, 700)); // longer than silentMs: a clock running between prompts would end the session
    const r2 = await session.prompt(script([{ do: 'say', text: 'two' }]));
    assert.equal(r2.stopReason, 'end_turn', 'prompt 2 resolved in the same session');
  } finally {
    session.close();
  }
});

test('S2b-8 a silentMs that is not a positive safe integer falls back to the default (it never becomes a ~1 ms clock)', async () => {
  for (const v of [0, -5, null, Infinity, NaN, 2 ** 31]) {
    const r = await direct([{ do: 'pause', ms: 150 }, { do: 'say', text: 'ok' }], { silentMs: v });
    assert.equal(r.stopReason, 'end_turn', `silentMs ${v}: the prompt resolved`);
  }
});
