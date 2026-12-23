// The CLI behaves like Claude Code, part 2. Through the real harness, gateway, ZEN tables and audit chain (scripted
// model): the answer streams in as `text` lines, Esc/Ctrl-C cancels a run through the cancel route and the run ends
// CANCELLED with a consistent audit, @path attaches a project file through the gated file.read (never one outside the
// project), /model switches among the models the harness supports, and every run carries its token budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarness, supportedModels } from '../src/harness.mjs';
import { ACP_MODELS } from '../src/providers.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { login, publicKeyOf, loadSignIn } from '../src/device-login.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

// step: {text, calls, wait: ms the model "thinks" before answering (it ignores the abort, like a slow provider)}
function model(script) {
  let i = 0;
  const requests = [];
  const chosen = [];
  let onCall = null;
  const provider = {
    name: 'scripted',
    async chat(request) {
      requests.push(request.messages.map((m) => m.content ?? '').join('\n'));
      const step = script[Math.min(i++, script.length - 1)];
      onCall?.(i);
      if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
      const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
      return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'scripted' };
    },
  };
  return { provider, requests, chosen, calls: () => i, onCall: (fn) => { onCall = fn; }, make: ({ model: m }) => { chosen.push(m ?? null); return provider; } };
}

async function harness(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const m = model(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: m.make }));
  const audit = async () => {
    const { privateKey } = await loadSignIn(makeDeps(opts));
    return verifyAudit(readFileSync(h.paths.audit, 'utf8'), publicKeyOf(privateKey).publicKeyPem);
  };
  return { h, project, userHome, m, audit };
}

test('CC2-a: the answer streams in as text lines after the steps and before the result; the harness trailer is not streamed', async (t) => {
  const c = await harness([{ calls: [['file.write', { path: 'a.txt', content: 'one' }]] }, { text: 'Wrote **a.txt**.\nIt has one line.' }]);
  t.after(() => c.h.stop());
  const events = [];
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write a.txt', cwd: c.project }, (e) => events.push(e));
  assert.equal(r.status, 200);
  assert.equal(events[0].type, 'run');
  assert.match(events[0].cancelToken, /^[0-9a-f-]{36}$/);
  const kinds = events.map((e) => e.type);
  assert.ok(kinds.lastIndexOf('step') < kinds.indexOf('text'), 'text comes after every step');
  const text = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  assert.match(text, /^Wrote \*\*a\.txt\*\*\.\nIt has one line\.\n/);
  assert.doesNotMatch(text, /Run record:|Read check:/);
  // The streamed text is the returned (gated) answer, not a draft.
  assert.ok(r.body.answer.startsWith(text.trimEnd()));
});

test('CC2-b: cancel stops the run before its next step: state CANCELLED, the planned write never lands, the audit chain stays whole', async (t) => {
  const c = await harness([
    { calls: [['file.write', { path: 'a.txt', content: 'one' }]] },
    { wait: 400, calls: [['file.write', { path: 'b.txt', content: 'two' }]] },
    { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  let token = null;
  let cancelled = null;
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write a then b', cwd: c.project }, (e) => {
    if (e.type === 'run') token = e.cancelToken;
    // As soon as the first write is recorded (the model is now "thinking" on step 2), press Esc.
    if (e.type === 'step' && e.tool === 'file.write' && e.state === 'VERIFIED' && !cancelled) {
      cancelled = harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token });
    }
  });
  assert.equal((await cancelled).status, 200);
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'CANCELLED');
  assert.equal(r.body.endReason, 'cancelled');
  assert.equal(readFileSync(join(c.project, 'a.txt'), 'utf8'), 'one', 'the step before the cancel stands, read back');
  assert.equal(existsSync(join(c.project, 'b.txt')), false, 'the step after the cancel never ran');
  assert.equal(c.m.calls(), 2, 'no model call after the cancel');
  assert.deepEqual(r.body.toolCalls.map((x) => `${x.tool}:${x.state}`), ['file.write:VERIFIED']);
  const v = await c.audit();
  assert.equal(v.ok, true);
  assert.equal(v.open ?? null, null, 'no intent is left without an outcome');
  // A token is single-run: once the run is over (or for a made-up token) the route refuses.
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token })).status, 404);
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', {})).status, 404);
  // The harness takes the next run normally.
  const next = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'hi', cwd: c.project }, () => {});
  assert.equal(next.status, 200);
  assert.notEqual(next.body.state, 'CANCELLED');
});

test('CC2-c: @path attaches a project file through the gated file.read; outside or protected paths are named, never attached', async (t) => {
  const c = await harness([{ text: 'Read it.' }]);
  t.after(() => c.h.stop());
  writeFileSync(join(c.project, 'notes.md'), 'ALPHA-INSIDE-CONTENT');
  writeFileSync(join(c.project, '.env'), 'SECRET_IN_ENV=1');
  writeFileSync(join(c.userHome, 'outside.txt'), 'OUTSIDE-CONTENT');
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'summarise @notes.md', cwd: c.project, attach: ['notes.md', '../outside.txt', '.env'] }, () => {});
  assert.equal(r.status, 200);
  const sent = c.m.requests[0];
  assert.match(sent, /\[file notes\.md\]\nALPHA-INSIDE-CONTENT\n\[end of notes\.md\]/);
  assert.doesNotMatch(sent, /OUTSIDE-CONTENT/);
  assert.doesNotMatch(sent, /SECRET_IN_ENV/);
  assert.match(sent, /@\.\.\/outside\.txt was not attached/);
  assert.match(sent, /@\.env was not attached/);
  // Each attachment is a governed, audited read: it shows as a step and sits in the signed chain.
  assert.ok(r.body.toolCalls.some((x) => x.tool === 'file.read' && x.state === 'READ'));
  assert.equal((await c.audit()).ok, true);
  // Without a project folder there is nothing to attach from.
  const none = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'x', attach: ['notes.md'] });
  assert.equal(none.status, 400);
});

test('CC2-d: /v1/models lists the tool-capable models; a run uses the one named; an unknown one is refused before the model is asked', async (t) => {
  const c = await harness([{ text: 'ok' }]);
  t.after(() => c.h.stop());
  const list = await harnessRequest(c.h.socketPath, 'GET', '/v1/models');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.models, [...supportedModels(runtime), ...Object.keys(ACP_MODELS)]); // merge-fix: the person's own outside agents are listed after the Scarloop providers
  assert.ok(list.body.models.includes('sarvam-105b') && list.body.models.includes('glm5.3'));
  assert.equal(list.body.default, 'deepseekv4.1-flash-1017', 'the coding default');
  assert.equal(list.body.chatDefault, 'deepseekv4.1-flash-1017', 'the chat default too');
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'hi', cwd: c.project, model: 'glm5.3' }, () => {});
  assert.equal(r.status, 200);
  assert.equal(r.body.model, 'glm5.3');
  assert.deepEqual(c.m.chosen, ['glm5.3']);
  const bad = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'hi', cwd: c.project, model: 'gpt-9' }, () => {});
  assert.equal(bad.status, 400);
  assert.deepEqual(c.m.chosen, ['glm5.3'], 'no provider was made for the refused model');
  // CC2-e: every run carries its token budget, for the context indicator.
  assert.equal(r.body.budget.maxTokens, 400_000);
  assert.equal(r.body.usage.totalTokens, 15);
});
