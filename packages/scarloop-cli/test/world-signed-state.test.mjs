// Proof-fix P5 and P6: /world takes each step's state from the SIGNED record, never from the model or from "what is
// left over". A call that FAILED used to carry no call id, so /world fell back to DENIED; it now takes the signed
// state of that call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness, withCallIds } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { startRepl } from '../src/repl.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { actionDigest } from '../src/audit-sink.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const EXPECT = { confidence: 0.9, created: true };
const WRITE = [{ calls: [['file.write', { path: 'a.txt', content: 'hello\n', expect: EXPECT }]] }, { text: 'Wrote a.txt.' }];

async function setup(t, checkpointWriter) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  let i = 0;
  const provider = { name: 'scripted', async chat() {
    const step = WRITE[Math.min(i++, WRITE.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], k) => ({ id: `c${i}-${k}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
  } };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null, makeProvider: () => provider };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness({ ...makeDeps(opts), checkpointWriter });
  t.after(() => h.stop());
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'write a.txt', cwd: project }, 60_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { h, project, body: r.body };
}

async function worldScreen(world) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w' }, audit: async () => ({ stdout: '' }),
    runTask: async () => ({ status: 200, body: { runId: 'run-1', state: 'UNCERTAIN', answer: 'ok', toolCalls: [], world } }) });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 40)); };
  await type('one');
  await type('/world');
  input.end();
  await done;
  return text;
}

// A writer that lands other bytes: the handler reports the mismatch, so there is no confirmed read-back.
const LANDS_OTHER = () => ({ seq: null, expectedDigest: 'a'.repeat(64), readbackDigest: 'b'.repeat(64), match: false });

test('P5: a write the signed record calls UNCERTAIN is UNCERTAIN in /world, not VERIFIED', async (t) => {
  const c = await setup(t, LANDS_OTHER);
  const line = c.body.toolCalls.find((x) => x.tool === 'file.write');
  assert.equal(line.state, 'UNCERTAIN', 'the signed record: ' + JSON.stringify(line));
  const [step] = c.body.world.steps;
  assert.equal(step.state, 'UNCERTAIN', 'the world record takes the signed state: ' + JSON.stringify(step));
  assert.deepEqual(step.mismatches, [{ field: 'state', expected: 'VERIFIED', observed: 'UNCERTAIN' }]);
  const screen = await worldScreen(c.body.world);
  assert.match(screen, /file\.write a\.txt\s+state: expected VERIFIED, observed UNCERTAIN/, '/world shows it: ' + screen);
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('P5: a call that FAILED takes its signed state (UNCERTAIN: the intent was recorded), not the DENIED a missing call id fell back to', async (t) => {
  const c = await setup(t, () => { throw new Error('disk full'); });
  const line = c.body.toolCalls.find((x) => x.tool === 'file.write');
  assert.equal(line.state, 'UNCERTAIN', 'the signed record: ' + JSON.stringify(line));
  const [step] = c.body.world.steps;
  assert.equal(step.state, 'UNCERTAIN', 'not DENIED: ' + JSON.stringify(step));
});

test('P5 control: a write that lands as asked is VERIFIED in the record and in /world', async (t) => {
  const c = await setup(t, undefined);
  assert.equal(c.body.toolCalls.find((x) => x.tool === 'file.write').state, 'VERIFIED');
  assert.deepEqual([c.body.world.steps[0].state, c.body.world.steps[0].matched], ['VERIFIED', true]);
});

test('P5 (review): a result takes the signed line of its own tool AND action digest, never just the first line of the same tool', () => {
  const WS = '11111111-1111-4111-8111-111111111111';
  const digest = (args) => actionDigest({ toolName: 'file.write', args: { ...args, workspaceId: WS, workspace_id: WS } });
  const line = (runId, args) => ({ rec: { tool: 'file.write', runId, actionDigest: digest(args) } });
  const a = { path: 'a.txt', content: 'a' };
  const b = { path: 'b.txt', content: 'b' };
  // The call on a.txt left no signed line at all; the call on b.txt has one. By tool alone, a.txt would take b.txt's id.
  const out = withCallIds([{ toolName: 'file.write', outcome: 'failure', args: a }, { toolName: 'file.write', outcome: 'failure', args: b }], [line('id-b', b)], WS);
  assert.equal(out[0].callId, undefined, 'no line of its own, no id');
  assert.equal(out[1].callId, 'id-b');
  // Two identical calls take the two identical lines in call order, once each.
  const twin = withCallIds([{ toolName: 'file.write', outcome: 'failure', args: a }, { toolName: 'file.write', outcome: 'failure', args: a }], [line('x1', a), line('x2', a)], WS);
  assert.deepEqual(twin.map((t) => t.callId), ['x1', 'x2']);
});
