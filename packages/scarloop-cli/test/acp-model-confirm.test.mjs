// The model read-back (openAcpSession): after session/set_model the run starts only when the agent CONFIRMS the model it
// was asked for. A scripted agent (fixtures/fake-acp-agent.mjs --model-confirm ...) confirms the way Antigravity does
// (real probe 2026-11-20: set_model answers {}, a config_option_update follows), confirms before the answer, confirms
// ANOTHER model, or never confirms. No real agent and no model is reached.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACP_AGENTS, ACP_MODEL_ID, modelConfirms, modelReportOf, openAcpSession, reportedModelId } from '../src/acp-client.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const OFFERED = 'gemini-4-argon-medium,claude-opus-5-5-high,gpt-oss-120b-medium';
const gate = { read: async () => '', write: async () => {}, permission: async () => false };

function open({ how = 'after', model = 'claude-opus-5-5-high', modelConfirmMs = 300 } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'acp-confirm-')));
  const said = [];
  const updates = [];
  const onUpdate = (u) => { updates.push(u); if (u?.sessionUpdate === 'agent_message_chunk') said.push(u.content?.text ?? ''); };
  const p = openAcpSession({ command: process.execPath, args: [FAKE, '--model-confirm', how], cwd, env: { ...process.env, FAKE_ACP_MODELS: OFFERED },
    gate, onUpdate, model, modelConfirmMs, timeoutMs: 20_000 });
  return { p, said, updates };
}

/** The open must be refused with `re`; a session that opened anyway is closed (so a broken build fails here, never hangs). */
async function refused(p, re) {
  let s;
  try { s = await p; } catch (e) { assert.match(e.message, re); return; }
  s.close();
  assert.fail('the run started on model ' + s.modelInForce + ' although it must have been refused');
}

test('ACP-MODEL-CONFIRM-AFTER: a confirmation after the answer (base id + thought level) starts the run on that model', async () => {
  const { p, said } = open({ how: 'after' });
  const s = await p;
  try {
    assert.equal(s.modelInForce, 'claude-opus-5-5-high');
    const r = await s.prompt(JSON.stringify([{ do: 'model' }]));
    assert.equal(r.model, 'claude-opus-5-5-high');
    assert.ok(said.some((t) => t === 'model: claude-opus-5-5-high (set_model calls: 1)'), said.join(' | '));
  } finally { s.close(); }
});

test('ACP-MODEL-CONFIRM-BEFORE: a confirmation that arrives before set_model\'s answer is still seen', async () => {
  const { p } = open({ how: 'before', model: 'gpt-oss-120b-medium' });
  const s = await p;
  try {
    assert.equal(s.modelInForce, 'gpt-oss-120b-medium');
    const r = await s.prompt(JSON.stringify([{ do: 'model' }]));
    assert.equal(r.model, 'gpt-oss-120b-medium');
  } finally { s.close(); }
});

test('ACP-MODEL-CONFIRM-STALE: a report still naming the old model, followed by the right one within the wait, starts the run', async () => {
  const { p } = open({ how: 'stale', modelConfirmMs: 2000 });
  const s = await p;
  try { assert.equal(s.modelInForce, 'claude-opus-5-5-high'); } finally { s.close(); }
});

test('ACP-MODEL-CONFIRM-ANSWER: a currentModelId in the set_model answer itself is a confirmation', async () => {
  const { p } = open({ how: 'answer', modelConfirmMs: 1 });
  const s = await p;
  try { assert.equal(s.modelInForce, 'claude-opus-5-5-high'); } finally { s.close(); }
});

test('ACP-MODEL-CONFIRM-OTHER: an agent that confirms ANOTHER model is refused, with both ids in the message', async () => {
  const { p } = open({ how: 'other' });
  await refused(p, /"claude-opus-5-5-high" was asked for but the agent reports "fake-other-model-high" in force, so the run did not start/);
});

test('ACP-MODEL-CONFIRM-NEVER: an agent that never confirms is refused after the wait (never assumed)', async () => {
  const { p } = open({ how: 'never', modelConfirmMs: 200 });
  const t0 = Date.now();
  await refused(p, /the agent did not confirm it switched to claude-opus-5-5-high, so the run did not start/);
  assert.ok(Date.now() - t0 >= 150, 'it waited for the confirmation');
});

test('ACP-MODEL-CONFIRM-NOT-OFFERED: a model the agent does not list is still refused before set_model', async () => {
  const { p } = open({ model: 'claude-opus-9' });
  await refused(p, /the agent offers no "claude-opus-9" model/);
});

test('ACP-MODEL-CONFIRM-NONE: no model asked: no set_model, no wait, nothing in force', async () => {
  const { p, said } = open({ model: null, how: 'never', modelConfirmMs: 60_000 });
  const t0 = Date.now();
  const s = await p;
  try {
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(s.modelInForce, null);
    const r = await s.prompt(JSON.stringify([{ do: 'model' }]));
    assert.equal(r.model, null);
    assert.ok(said.some((t) => /\(set_model calls: 0\)$/.test(t)), said.join(' | '));
  } finally { s.close(); }
});

test('ACP-MODEL-REPORT: the probe\'s config_option_update shape is read, and only the asked id matches', () => {
  const probe = (model, level) => ({ sessionUpdate: 'config_option_update', configOptions: [
    { id: 'model', category: 'model', currentValue: model }, { id: 'thought_level', category: 'thought_level', currentValue: level }, { id: 'mode', currentValue: 'default' }] });
  const opus = modelReportOf(probe('claude-opus-5-5', 'high'));
  assert.deepEqual(opus, { model: 'claude-opus-5-5', level: 'high' });
  assert.equal(modelConfirms('claude-opus-5-5-high', opus), true);
  assert.equal(modelConfirms('claude-opus-5-5-low', opus), false);
  assert.equal(modelConfirms('claude-sonnet-5-5-high', opus), false);
  assert.equal(reportedModelId('claude-opus-5-5-low', opus), 'claude-opus-5-5-high');
  const gpt = modelReportOf(probe('gpt-oss-120b-medium', 'default'));
  assert.equal(modelConfirms('gpt-oss-120b-medium', gpt), true);
  assert.equal(reportedModelId('claude-opus-5-5-high', gpt), 'gpt-oss-120b-medium');
  assert.equal(modelReportOf({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'default' }] }), null);
  assert.equal(modelReportOf({ sessionUpdate: 'agent_message_chunk' }), null);
  assert.equal(modelConfirms('x', null), false);
});

test('ACP-MODEL-MENU: the Antigravity menu holds the probe\'s Claude, Sonnet and GPT ids beside Gemini, each a valid model id', () => {
  const menu = ACP_AGENTS.antigravity.models;
  for (const id of ['claude-opus-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-low', 'claude-sonnet-5-5-high', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-low', 'gpt-oss-120b-medium', 'gemini-4-argon-medium']) {
    assert.ok(menu.includes(id), id);
  }
  for (const id of menu) assert.ok(typeof id === 'string' && ACP_MODEL_ID.test(id), id);
  assert.equal(new Set(menu).size, menu.length);
});
