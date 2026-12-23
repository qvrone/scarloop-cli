import './temp-root.mjs';
// Scarloop's own model (Sarvam, DeepSeek) is never used under an outside agent. The run is refused with a typed code
// BEFORE session/prompt is sent: when the model asked for is on OWN_MODEL_DENY, or when the model the agent itself
// confirms is. For opencode (whose provider Scarloop cannot see) a confirmed model of null is refused too, as
// MODEL_NOT_CONFIRMED. The fake agent's --methods-file shows what it received. No real agent, no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAcpSession } from '../src/acp-client.mjs';
import { FAKE, NO_GATE, cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

const script = (steps) => JSON.stringify(steps);
const PROMPT = script([{ do: 'say', text: 'the README typo is fixed' }]);

/** A fresh methods file, and the methods the fake agent received through it (none when it never started). */
function methodsLog() {
  const file = join(mkdtempSync(join(tmpdir(), 'qom-')), 'methods.jsonl');
  const methods = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'method').map((e) => e.method) : []);
  return { file, methods };
}

test('own model: the client calls beforePrompt once with {model, reportedModel}; a throw stops session/prompt', async () => {
  const log = methodsLog();
  const seen = [];
  const err = await runAcpSession({ command: process.execPath, args: [FAKE, '--models', 'gem-a-low,gem-a-high', '--methods-file', log.file], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE,
    prompt: PROMPT, beforePrompt: (o) => { seen.push(o); throw Object.assign(new Error('stop here'), { acpCode: 'OWN_MODEL' }); } }).then(() => null, (e) => e);
  assert.ok(err instanceof Error, 'the throw propagates out of prompt()');
  assert.equal(err.acpCode, 'OWN_MODEL');
  assert.deepEqual(seen, [{ model: null, reportedModel: 'gem-a-low' }]);
  assert.ok(log.methods().includes('session/new'), 'the session was opened');
  assert.ok(!log.methods().includes('session/prompt'), 'no session/prompt was sent');

  const ok = await runAcpSession({ command: process.execPath, args: [FAKE, '--models', 'gem-a-low,gem-a-high'], cwd: tmpdir(), env: cleanEnv(), gate: NO_GATE,
    prompt: PROMPT, model: 'gem-a-high', beforePrompt: (o) => { seen.push(o); } });
  assert.equal(ok.stopReason, 'end_turn');
  assert.deepEqual(seen[1], { model: 'gem-a-high', reportedModel: 'gem-a-low' }, 'model = the confirmed id after the switch');
});

test('own model: harness rows a-e', async (t) => {
  const logs = {
    sarvam: methodsLog(), deepseek: methodsLog(), confirmed: methodsLog(), normal: methodsLog(), opencode: methodsLog(), claude: methodsLog(),
  };
  const agents = {
    fx_sarvam: fakeAgent(['--models', 'sarvam-105b,gem-a-low', '--methods-file', logs.sarvam.file]),
    fx_deepseek: fakeAgent(['--models', 'deepseekv4.1-flash-1017,gem-a-low', '--methods-file', logs.deepseek.file]),
    // No model asked: the agent's own default (the first of --models) is reported in force, and it is Scarloop's own.
    fx_confirmed: fakeAgent(['--models', 'deepseek-x,gem-a-low', '--methods-file', logs.confirmed.file]),
    fx_normal: fakeAgent(['--models', 'gem-a-low,gem-a-high', '--methods-file', logs.normal.file]),
    // No --models and no config option: the agent confirms no model at all (null).
    opencode: fakeAgent(['--methods-file', logs.opencode.file]),
    claude: fakeAgent(['--methods-file', logs.claude.file]),
  };
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());

  // The model asked for is Scarloop's own: refused before the agent is even started.
  for (const [agent, model, log] of [['fx_sarvam', 'sarvam-105b', logs.sarvam], ['fx_deepseek', 'deepseekv4.1-flash-1017', logs.deepseek]]) {
    const r = await c.run({ agent, model, mode: 'auto', prompt: PROMPT });
    assert.equal(r.status, 502, `${agent}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'OWN_MODEL', JSON.stringify(r.body));
    assert.match(r.body.error, new RegExp(`refused: ${model.replace(/\./g, '\\.')} is a Scarloop model`));
    assert.ok(!log.methods().includes('session/prompt'), `${agent}: no session/prompt`);
    assert.deepEqual(log.methods(), [], `${agent}: the agent process was never started`);
    assert.equal(r.events.filter((e) => e.type === 'started').length, 0);
  }

  // Nothing asked, but the model the agent reports in force is Scarloop's own.
  const b = await c.run({ agent: 'fx_confirmed', mode: 'auto', prompt: PROMPT });
  assert.equal(b.status, 502, JSON.stringify(b.body));
  assert.equal(b.body.code, 'OWN_MODEL', JSON.stringify(b.body));
  assert.match(b.body.error, /refused: deepseek-x is a Scarloop model/);
  assert.ok(logs.confirmed.methods().includes('session/new'), 'the agent was asked which model it is on');
  assert.ok(!logs.confirmed.methods().includes('session/prompt'), 'no session/prompt');
  assert.equal(b.events.filter((e) => e.type === 'started').length, 0);

  // A normal model, asked or the agent's own default: the run starts and finishes.
  for (const body of [{ agent: 'fx_normal', model: 'gem-a-high' }, { agent: 'fx_normal' }]) {
    const r = await c.run({ ...body, mode: 'auto', prompt: PROMPT });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.events.filter((e) => e.type === 'started').length, 1);
  }
  assert.ok(logs.normal.methods().includes('session/prompt'), 'the guards are not a blanket refusal');

  // d. opencode with no confirmed model: refused as MODEL_NOT_CONFIRMED.
  const d = await c.run({ agent: 'opencode', mode: 'auto', prompt: PROMPT });
  assert.equal(d.status, 502, JSON.stringify(d.body));
  assert.equal(d.body.code, 'MODEL_NOT_CONFIRMED', JSON.stringify(d.body));
  assert.match(d.body.error, /model not confirmed/);
  assert.ok(logs.opencode.methods().includes('session/new'));
  assert.ok(!logs.opencode.methods().includes('session/prompt'), 'no session/prompt');

  // The same agent as claude: a null confirmed model is not refused (only opencode's is).
  const e = await c.run({ agent: 'claude', mode: 'auto', prompt: PROMPT });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.ok(logs.claude.methods().includes('session/prompt'));
});
