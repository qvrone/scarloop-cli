// Proof-fix P3: nothing recorded which provider and model answered, so "never Sarvam" rested on one settings line.
// Now every front-door.jsonl line, every audit line a run writes (a signed field) and the run result carry it, the
// door's `estimated` mark is tested, and `scarloop status` shows the live provider and model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CODE_GOAL, CODE_TASK, M1, M1_GOAL, doorSetup, scriptedModel, makeDeps } from './front-helpers.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { settingsStore } from '../src/compact.mjs';

const READ_RUN = [{ calls: [['file.read', { path: 'AGENTS.md' }]] }, { text: 'Read it.' }];
const eventsOf = (c) => readFileSync(c.eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('P3: every front-door.jsonl line names the provider and model, a skip too, and `estimated` is true only for acp', async (t) => {
  for (const [name, est] of [['scripted', false], ['acp', true]]) {
    const c = await doorSetup({ model: scriptedModel({ name, door: [CODE_GOAL], run: READ_RUN }) });
    t.after(() => c.stop());
    assert.equal((await c.post(CODE_TASK, { task: CODE_TASK })).status, 200);
    await c.post('x', { task: 'do it' }); // a short follow-up: the door skips it before any model call
    const lines = eventsOf(c);
    assert.ok(lines.length >= 2, JSON.stringify(lines));
    for (const l of lines) {
      assert.equal(l.provider, name, 'provider on every line: ' + JSON.stringify(l));
      assert.ok(Object.hasOwn(l, 'model'), 'model on every line: ' + JSON.stringify(l));
      assert.equal(l.estimated, est, 'estimated on every line: ' + JSON.stringify(l));
    }
    assert.equal(lines.find((l) => l.verdict === 'plan')?.model, 'scripted', 'the model the door call answered with');
    assert.equal(lines.find((l) => l.verdict === 'skip')?.model, null, 'no call, no model');
  }
});

test('P3: the run record says who answered: audit lines carry a signed `by`, and so does the result and the refusal receipt', async (t) => {
  const c = await doorSetup({ door: [CODE_GOAL, M1_GOAL], run: READ_RUN });
  t.after(() => c.stop());
  const ran = await c.post(CODE_TASK, { task: CODE_TASK });
  assert.match(ran.body.answeredBy, /^scripted\/\S+$/);
  assert.equal(ran.body.answeredBy, 'scripted/' + ran.body.model, 'the model segment is the model of the run, not a constant');
  const mine = c.audit().filter((l) => l.tool === 'file.read');
  assert.ok(mine.length >= 1);
  for (const l of mine) assert.equal(l.by, ran.body.answeredBy, 'every audit line of the run names it');
  const refused = await c.post(M1, { task: M1 });
  assert.equal(refused.body.state, 'REFUSED');
  assert.equal(c.doorLines().at(-1).by, ran.body.answeredBy, 'the signed refusal receipt names it');
  assert.equal(c.verify().ok, true, c.verify().error);
  // The field is signed: changing it breaks the line.
  const text = readFileSync(c.paths.audit, 'utf8');
  const forged = text.replace(/"by":"scripted\//, '"by":"sarvam/');
  assert.notEqual(forged, text);
  assert.match(verifyAudit(forged, c.h.publicKey).error ?? '', /bad signature/);
});

test('P3: a line written outside any run (a plain tool call) carries no `by`', async (t) => {
  const c = await doorSetup({ door: [] });
  t.after(() => c.stop());
  const { harnessRequest } = await import('./front-helpers.mjs');
  await harnessRequest(c.h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name: 'n', text: 't' } });
  assert.ok(c.audit().length >= 2);
  for (const l of c.audit()) assert.equal(l.by, undefined);
});

test('P3: `scarloop status` shows the live provider and model, and a saved acp default says it is not a Scarloop provider', async (t) => {
  const c = await doorSetup({ door: [] });
  t.after(() => c.stop());
  const status = async () => (await main(['status'], makeDeps(c.opts))).stdout.split('\n').find((l) => /^ {2}model:/.test(l));
  const before = await status();
  assert.match(before ?? '', /^ {2}model: coding deepseekv4\.1-flash-1017, chat .*; provider Sarvam \(sarvam\)$/);
  settingsStore(c.home).save({ ...settingsStore(c.home).load(), defaultModel: 'acp:claude' });
  const after = await status();
  assert.match(after ?? '', /^ {2}model: coding acp:claude, chat acp:claude; your own Claude through ACP, not a Scarloop provider/);
});
