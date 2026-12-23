// `scarloop acp run <agent> --model <id>` and the model menu in `scarloop acp list` (src/acp-command.mjs).
// The harness is a fake: harnessStream/harnessRequest record what was sent and answer as POST /v1/acp-runs does.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpCommand, parseRun } from '../src/acp-command.mjs';

const EXIT = { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 };

function setup({ answerModel = undefined } = {}) {
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'acp-run-model-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const sent = [];
  const ctx = {
    socket: '/nowhere.sock',
    exit: EXIT,
    harnessRequest: async (_s, method, path) => {
      if (method === 'GET' && path === '/v1/acp-agents') {
        return { status: 200, body: { agents: [
          { name: 'antigravity', label: 'Antigravity (Google)', installed: true, models: ['gemini-4-argon-medium', 'claude-opus-5-5-high', 'gpt-oss-120b-medium'] },
          { name: 'opencode', label: 'opencode', installed: true },
        ] } };
      }
      return { status: 200, body: {} };
    },
    harnessStream: async (_s, path, body) => {
      sent.push({ path, body });
      return { status: 200, body: { agent: body.agent, model: answerModel === undefined ? (body.model ?? null) : answerModel, stopReason: 'end_turn', permissions: { allowed: 0, refused: 0 }, restorePoint: null, unasked: [] } };
    },
  };
  const deps = { cwd: proj, homeDir: userHome, print: () => {}, onInterrupt: () => () => {} };
  return { ctx, deps, sent };
}

test('ACP-RUN-MODEL: --model is sent to POST /v1/acp-runs and the summary names the model the agent confirmed', async () => {
  const c = setup();
  const r = await acpCommand(['run', 'antigravity', '--auto', '--model', 'claude-opus-5-5-high', 'say hi'], c.deps, c.ctx);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.equal(c.sent[0].path, '/v1/acp-runs');
  assert.equal(c.sent[0].body.model, 'claude-opus-5-5-high');
  assert.match(r.stdout.split('\n')[0], /^finished \(antigravity, mode auto, model claude-opus-5-5-high; 0 allowed, 0 refused\)$/);

  // The line names what the harness reports was confirmed, not what was asked.
  const d = setup({ answerModel: 'gpt-oss-120b-medium' });
  const r2 = await acpCommand(['run', 'antigravity', '--model', 'claude-opus-5-5-high', 'say hi'], d.deps, d.ctx);
  assert.match(r2.stdout, /model gpt-oss-120b-medium;/);
  assert.doesNotMatch(r2.stdout, /claude-opus/);
});

test('ACP-RUN-NO-MODEL: without --model no model is sent and the summary is as before', async () => {
  const c = setup();
  const r = await acpCommand(['run', 'antigravity', '--auto', 'say hi'], c.deps, c.ctx);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.equal(Object.hasOwn(c.sent[0].body, 'model'), false);
  assert.match(r.stdout.split('\n')[0], /^finished \(antigravity, mode auto; 0 allowed, 0 refused\)$/);
});

test('ACP-RUN-MODEL-PARSE: --model needs one valid id, given once', async () => {
  assert.equal(parseRun(['antigravity', '--model', 'gemini-3.8-flash-high', 'task']).model, 'gemini-3.8-flash-high');
  assert.equal(parseRun(['antigravity', 'task']).model, null);
  assert.match(parseRun(['antigravity', '--model', 'a', '--model', 'b', 'task']).error, /give --model once/);
  assert.match(parseRun(['antigravity', 'task', '--model']).error, /--model takes a model id/);
  assert.match(parseRun(['antigravity', '--model', '--auto', 'task']).error, /--model takes a model id/);
  assert.match(parseRun(['antigravity', '--model', 'bad id!', 'task']).error, /not a model id/);
  assert.match(parseRun(['antigravity', '--model', 'x'.repeat(101), 'task']).error, /not a model id/);
  const c = setup();
  const r = await acpCommand(['run', 'antigravity', '--model', 'a/b', 'say hi'], c.deps, c.ctx);
  assert.equal(r.code, EXIT.USAGE);
  assert.equal(c.sent.length, 0, 'nothing was sent to the harness');
  assert.match(r.stderr, /--model <id>/, 'the usage names the flag');
});

test('ACP-LIST-MODELS: scarloop acp list prints the model menu the harness sends', async () => {
  const c = setup();
  const r = await acpCommand(['list'], c.deps, c.ctx);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.match(r.stdout, /models \(--model\): gemini-4-argon-medium, claude-opus-5-5-high, gpt-oss-120b-medium/);
  assert.equal((r.stdout.match(/models \(--model\)/g) ?? []).length, 1, 'only the agent with a menu shows one');
});
