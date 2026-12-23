// Claude Code's ACP adapter offers its models as a CONFIG OPTION, not as models.availableModels (raw probe of
// @agentclientprotocol/claude-agent-acp 0.107.0, 2026-11-24): session/new has no `models` field, session/set_model is
// -32601, and session/set_config_option {configId:"model", value} switches and answers the new currentValue. The scripted
// agent (fixtures/fake-acp-agent.mjs --claude-config) behaves that way. No real agent and no model is reached.
//
// Sabotages (src/acp-client.mjs):
//   drop the configOptions fallback of the offered list -> (a) and (e) red
//   confirm without comparing currentValue -> (c) red
//   call session/set_model instead of set_config_option -> (b) red (d) The Antigravity path (availableModels +
// set_model + config_option_update) is also covered, unchanged, by test/acp-model-confirm.test.mjs
// 'ACP-MODEL-CONFIRM-AFTER: a confirmation after the answer (base id + thought level) starts the run on that model';
// the (d) test here adds that it never calls set_config_option.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_MODEL_ID, configModelValues, modelOptionOf, openAcpSession } from '../src/acp-client.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { FAKE, NO_GATE, cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

const CLAUDE_OFFERED = ['opus', 'claude-fable-5-2[1m]', 'sonnet', 'haiku'];
const dir = () => realpathSync(mkdtempSync(join(tmpdir(), 'acp-claude-cfg-')));
const lines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const methodsOf = (p) => lines(p).filter((l) => l.ev === 'method').map((l) => l.method);

function open(flags, { model = null, modelConfirmMs = 300 } = {}) {
  const cwd = dir();
  const methods = join(cwd, 'methods.jsonl');
  const said = [];
  const onUpdate = (u) => { if (u?.sessionUpdate === 'agent_message_chunk') said.push(u.content?.text ?? ''); };
  const p = openAcpSession({ command: process.execPath, args: [FAKE, ...flags, '--methods-file', methods], cwd, env: cleanEnv(), gate: NO_GATE, onUpdate, model, modelConfirmMs, timeoutMs: 20_000 });
  return { p, said, methods };
}

/** The open must be refused with this typed code; a session that opened anyway is closed (a broken build fails, never hangs). */
async function refusedWith(p, acpCode, re = /./) {
  let s;
  try { s = await p; } catch (e) { assert.equal(e.acpCode, acpCode, e.message); assert.match(e.message, re); return e; }
  s.close();
  assert.fail('the run started on model ' + s.modelInForce + ' although it must have been refused with ' + acpCode);
}

test('claude-cfg helpers: the model option by id or category; values (else ids) in order, groups flattened, "default" left out', () => {
  assert.equal(modelOptionOf(null), null);
  assert.equal(modelOptionOf([{ id: 'effort', options: [] }]), null);
  assert.equal(modelOptionOf([{ id: 'llm', category: 'model', options: [] }]).id, 'llm');
  assert.deepEqual(configModelValues({ options: [{ value: 'default' }, { value: 'opus' }, { id: 'sonnet', name: 'Sonnet' }, { name: 'group', options: [{ value: 'haiku' }] }, { name: 'no id' }] }),
    ['opus', 'sonnet', 'haiku']);
  // The id shape stays: "claude-fable-5-2[1m]" is shown in the offered list but cannot be asked for; the router's class words fit.
  assert.equal(ACP_MODEL_ID.test('claude-fable-5-2[1m]'), false);
  for (const id of ['haiku', 'sonnet', 'opus']) assert.equal(ACP_MODEL_ID.test(id), true, id);
});

test('claude-cfg (a): with no models field, offeredModels are the model option\'s values in the agent\'s order, without "default"; current is its currentValue', async () => {
  const { p, methods } = open(['--claude-config']);
  const s = await p;
  try {
    assert.deepEqual(s.offeredModels, CLAUDE_OFFERED);
    assert.equal(s.reportedModel, 'opus');
    assert.equal(s.modelInForce, null, 'no model asked: no switch');
    const m = methodsOf(methods);
    assert.equal(m.includes('session/set_config_option'), false, JSON.stringify(m));
    assert.equal(m.includes('session/set_model'), false, JSON.stringify(m));
  } finally { s.close(); }
});

test('claude-cfg (b): a run asking "haiku" switches with session/set_config_option (never set_model), is confirmed, and its result model is "haiku"', async () => {
  const { p, said, methods } = open(['--claude-config'], { model: 'haiku' });
  const s = await p;
  try {
    assert.equal(s.modelInForce, 'haiku');
    const r = await s.prompt(JSON.stringify([{ do: 'model' }]));
    assert.equal(r.model, 'haiku');
    assert.deepEqual(r.offeredModels, CLAUDE_OFFERED);
    assert.ok(said.includes('model: haiku (set_model calls: 0, set_config_option calls: 1)'), said.join(' | '));
    const m = methodsOf(methods);
    assert.ok(m.includes('session/set_config_option'), JSON.stringify(m));
    assert.equal(m.includes('session/set_model'), false, JSON.stringify(m));
    assert.ok(m.indexOf('session/set_config_option') < m.indexOf('session/prompt'), 'the switch comes before the prompt: ' + JSON.stringify(m));
  } finally { s.close(); }
});

test('claude-cfg (c): set_config_option answering ANOTHER currentValue refuses the run with MODEL_NOT_CONFIRMED, before any prompt', async () => {
  const { p, methods } = open(['--claude-config', '--claude-config-answer', 'opus'], { model: 'sonnet' });
  await refusedWith(p, 'MODEL_NOT_CONFIRMED', /"sonnet" was asked for but the agent reports "opus"/);
  assert.equal(methodsOf(methods).includes('session/prompt'), false);
});

test('claude-cfg (c2): a failed set_config_option is MODEL_NOT_CONFIRMED', async () => {
  const { p } = open(['--claude-config', '--error-on', 'session/set_config_option'], { model: 'sonnet' });
  await refusedWith(p, 'MODEL_NOT_CONFIRMED', /session\/set_config_option/);
});

test('claude-cfg (c3): "default" and a model the option does not list are MODEL_NOT_OFFERED, with the offered list', async () => {
  for (const model of ['default', 'gpt-oss-120b-medium']) {
    const { p, methods } = open(['--claude-config'], { model });
    const e = await refusedWith(p, 'MODEL_NOT_OFFERED');
    assert.deepEqual(e.offered, CLAUDE_OFFERED, model);
    assert.equal(methodsOf(methods).includes('session/set_config_option'), false, model);
  }
});

test('claude-cfg (d): an agent with models.availableModels still switches with session/set_model (Antigravity path), never set_config_option', async () => {
  const { p, methods } = open(['--models', 'gem-a-low,gem-a-high'], { model: 'gem-a-high' });
  const s = await p;
  try {
    assert.equal(s.modelInForce, 'gem-a-high');
    assert.deepEqual(s.offeredModels, ['gem-a-low', 'gem-a-high']);
    const m = methodsOf(methods);
    assert.ok(m.includes('session/set_model'), JSON.stringify(m));
    assert.equal(m.includes('session/set_config_option'), false, JSON.stringify(m));
  } finally { s.close(); }
});

test('claude-cfg (e): POST /v1/acp-models returns the model option\'s list for a Claude-style agent, and switches nothing', async (t) => {
  const methods = join(dir(), 'methods.jsonl');
  const c = await setupHarness({ agents: { cc: fakeAgent(['--claude-config', '--methods-file', methods]) } });
  t.after(() => c.h.stop());
  const r = await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-models', { cwd: c.proj, agent: 'cc' }, 20_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.agent, 'cc');
  assert.deepEqual(r.body.offered, CLAUDE_OFFERED);
  assert.equal(r.body.current, 'opus');
  const m = methodsOf(methods);
  assert.equal(m.includes('session/prompt'), false, JSON.stringify(m));
  assert.equal(m.includes('session/set_config_option'), false, JSON.stringify(m));
});
