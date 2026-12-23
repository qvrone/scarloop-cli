// The AI creates and edits tools when it needs them. The frozen learned-tools code decides what is kept (contract
// check + held-out replay); the CLI records proven runs, mines them, offers kept tools by name, and runs every step of
// a learned tool through the same gateway path as a direct call. Unit checks, then the real harness with a scripted
// model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { renderCompact } from '../src/ui.mjs';
import { toolStore } from '../src/learned-tools.mjs';
import { improveLog } from '../src/improve-log.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const CATALOG = {
  file_read: { riskClass: 'read', reversibility: 'reversible', tables: [], connectors: [] },
  file_edit: { riskClass: 'reversible_write', reversibility: 'reversible', tables: [], connectors: [], undo: 'file_write' },
  file_write: { riskClass: 'reversible_write', reversibility: 'reversible', tables: [], connectors: [], undo: 'file_write' },
  shell_run: { riskClass: 'committing_write', reversibility: 'compensatable', tables: [], connectors: [] },
};
const ok = (toolName, args, value) => ({ toolName, outcome: 'success', args, value });
const markRun = (path) => [
  ok('goal.set', { program: 'x' }, { accepted: true }),
  ok('file.read', { path }, { path, text: 'status: todo\n' }),
  ok('file.edit', { path, oldText: 'todo', newText: 'done', expect: { confidence: 0.9 } }, { path, expectedDigest: 'e', readbackDigest: 'e', match: true, verification: { status: 'confirmed' } }),
];
const MARK_DONE = {
  name: 'mark_done', description: 'Mark a status file done.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  outputSchema: { type: 'object', properties: { edited: { type: 'string' } }, required: ['edited'] },
  steps: [{ tool: 'file.read', args: { path: { $ref: 'input.path' } } }, { tool: 'file.edit', args: { path: { $ref: 'input.path' }, oldText: 'todo', newText: 'done' } }],
  output: { edited: { $ref: 'steps.1.result.path' } },
};

test('LT-1: a run log keeps only direct, successful, learnable calls; others break a pattern; prediction and long text are dropped', () => {
  const long = 'x'.repeat(400);
  const log = runtime.callLog('local-run-1', [
    ok('goal.set', { program: 'p' }, {}),
    ok('file.read', { path: 'a.txt' }, { path: 'a.txt', text: long }),
    { toolName: 'file.edit', outcome: 'blocked', args: { path: 'a.txt' } },
    ok('learned__mark_done', { path: 'a.txt' }, {}),
    ok('shell.run', { command: 'ls', args: ['-l'] }, { exitCode: 0 }),
    ok('file.edit', { path: 'a.txt', oldText: 'a', newText: 'b', expect: { confidence: 1 } }, { path: 'a.txt', match: true }),
  ]);
  assert.deepEqual(log.calls.map((c) => c.tool), ['other', 'file_read', 'other', 'other', 'other', 'file_edit']);
  assert.deepEqual(log.calls[1].result, { path: 'a.txt' }, 'long text is never stored');
  assert.deepEqual(log.calls[5].args, { path: 'a.txt', old_text: 'a', new_text: 'b' }, 'the prediction is not part of the call');
});

test('LT-2: a proposal is parsed strictly and checked against the real catalog; code fills what code knows', () => {
  const good = runtime.checkProposal(MARK_DONE, CATALOG, 'local-run-7');
  assert.equal(good.ok, true);
  assert.equal(good.spec.riskClass, 'reversible_write');
  assert.deepEqual(good.spec.undo, { toolName: 'file_write' });
  assert.deepEqual(good.spec.contract.tools, ['file_read', 'file_edit', 'file_write']);
  // Declared weaker than its steps: refused by the contract check.
  const weak = runtime.checkProposal({ ...MARK_DONE, riskClass: 'read' }, CATALOG, 'r');
  assert.equal(weak.ok, false);
  assert.match(weak.reasons.join(';'), /riskClass read is weaker than its steps/);
  // A tool outside the learnable set (web text, goal, a learned tool) is not a known tool.
  const web = runtime.checkProposal({ ...MARK_DONE, steps: [{ tool: 'web.read', args: { url: { $ref: 'input.path' } } }], output: {} , outputSchema: { type: 'object', properties: {}, required: [] } }, CATALOG, 'r');
  assert.equal(web.ok, false);
  assert.match(web.reasons.join(';'), /web\.read|not a known tool|steps\.0/);
  // A literal that climbs out of the project names a frozen path.
  const climb = runtime.checkProposal({ ...MARK_DONE, steps: [MARK_DONE.steps[0], { tool: 'file.edit', args: { path: '../x', oldText: 'a', newText: { $ref: 'input.path' } } }] }, CATALOG, 'r');
  assert.equal(climb.ok, false);
  assert.match(climb.reasons.join(';'), /frozen/);
});

test('LT-3: a pattern in 3 proven runs is admitted through the held-out replay; 2 runs are not enough; a wrong proposal is refused', async () => {
  const learner = runtime.sandboxedLearner(RUNNER);
  let book = {};
  const root = '/proj';
  for (const [i, p] of ['a.txt', 'b.txt'].entries()) {
    const r = await runtime.learnToolsFromProvenRun({ book, root, runId: 'run-' + i, toolResults: markRun(p), catalog: CATALOG, learner, now: i });
    book = r.book;
    assert.deepEqual(r.kept, [], 'two runs are not enough');
    assert.deepEqual(r.refused, [], 'and nothing is even tried before a pattern is in three proven runs');
  }
  // The model proposed mark_done; it reproduces the calls but not the recorded final result (match, digests).
  book = runtime.addProposal(book, root, runtime.checkProposal(MARK_DONE, CATALOG, 'run-x').spec, 5);
  const r3 = await runtime.learnToolsFromProvenRun({ book, root, runId: 'run-2', toolResults: markRun('c.txt'), catalog: CATALOG, learner, now: 9 });
  assert.equal(r3.refused[0].name, 'mark_done');
  assert.equal(r3.refused[0].code, 'heldout_failed');
  assert.deepEqual(r3.kept.map((k) => [k.name, k.learner, k.heldOut]), [['file_read_then_file_edit', 'built-in', '1/1']]);
  // One improve loop: both decisions went through the same pipeline and scorer, at the right stage.
  assert.deepEqual(r3.verdicts.map((v) => [v.name, v.kept, v.stage]), [['mark_done', false, 'held_out'], ['file_read_then_file_edit', true, 'kept']]);
  const kept = runtime.keptToolsFor(r3.book, root);
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0].row.spec.inputSchema.required, ['path'], 'the path is the input; the edit is learned');
  // The same evidence is never judged twice.
  const again = await runtime.learnToolsFromProvenRun({ book: r3.book, root, runId: 'run-2', toolResults: markRun('c.txt'), catalog: CATALOG, learner, now: 10 });
  assert.deepEqual([again.kept, again.refused], [[], []]);
});

function scripted(script) {
  let i = 0;
  const requests = [];
  return {
    requests,
    provider: {
      name: 'scripted',
      async chat(request) {
        requests.push(request);
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function harness(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(project, f + '.txt'), 'status: todo\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = scripted(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  const run = async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout);
  return { h, home, project, model, run };
}
const GOAL = (p) => `done :- read("${p}"), changed("${p}"), file_contains("${p}", "status: done").`;
const direct = (p) => [
  { calls: [['goal.set', { program: GOAL(p) }]] },
  { calls: [['file.read', { path: p }]] },
  { calls: [['file.edit', { path: p, oldText: 'todo', newText: 'done' }]] },
  { text: `Marked ${p} done.` },
];
const toolNames = (req) => (req.tools ?? []).map((t) => t.name ?? t.function?.name);

test('LT-4: through the harness, three proven runs teach a tool; it is stored 0600, offered by name, and its steps are gated and audited', async (t) => {
  const NAME = 'learned__file_read_then_file_edit';
  const c = await harness([...direct('a.txt'), ...direct('b.txt'), ...direct('c.txt'),
    { calls: [['goal.set', { program: GOAL('d.txt') }]] },
    { calls: [[NAME, { path: 'd.txt' }]] },
    { text: 'Marked d.txt done with the learned tool.' }]);
  t.after(() => c.h.stop());
  const r1 = await c.run('mark a.txt done');
  assert.equal(r1.goal.status, 'proven');
  assert.equal(r1.tools.recorded, true);
  assert.deepEqual(r1.tools.kept, []);
  await c.run('mark b.txt done');
  const r3 = await c.run('mark c.txt done');
  assert.deepEqual(r3.tools.kept.map((k) => [k.name, k.heldOut]), [['file_read_then_file_edit', '1/1']]);
  assert.match(renderCompact(r3, { color: false }, { stepsShown: true, answerShown: true }), /tool kept for this project: learned__file_read_then_file_edit \(held-out 1\/1\)/);

  const store = toolStore(c.home);
  assert.equal(statSync(store.file).mode & 0o777, 0o600);
  assert.equal(store.kept(c.project).length, 1);

  const before = c.model.requests.length;
  const r4 = await c.run('mark d.txt done');
  assert.ok(toolNames(c.model.requests[before]).includes(NAME), 'the kept tool is offered by name');
  assert.equal(readFileSync(join(c.project, 'd.txt'), 'utf8'), 'status: done\n');
  // Each step is its own governed, audited call: the read, then the write read back from disk.
  assert.deepEqual(r4.toolCalls.map((x) => `${x.tool}:${x.state}`), ['goal.set:READ', 'file.read:READ', 'file.edit:VERIFIED', `${NAME}:READ`]);
  assert.equal(r4.goal.status, 'proven', 'the monitor saw the learned steps, so the goal is proven from them');
  assert.equal(r4.tools.recorded, false, 'a learned tool\'s own steps are never evidence for a tool');
  // One improve loop: the decision is in the one record, with the scorer that made it.
  const log = improveLog(c.home).recent();
  assert.ok(log.some((v) => v.kind === 'tool' && v.kept && v.name === 'file_read_then_file_edit' && v.heldOut.cases === 1 && v.scorer === runtime.IMPROVE_SCORER_DIGEST.slice(0, 16)));
});

test('LT-5: tool.propose checks the model\'s tool, tries it through the gateway, stores it as a proposal and never keeps it by itself', async (t) => {
  const c = await harness([
    { calls: [['tool.propose', { spec: { ...MARK_DONE, riskClass: 'read' } }]] },
    { calls: [['tool.propose', { spec: MARK_DONE, input: { path: 'a.txt' } }]] },
    { text: 'Proposed mark_done and tried it on a.txt.' },
  ]);
  t.after(() => c.h.stop());
  const r = await c.run('make a tool that marks a status file done, and use it on a.txt');
  const results = c.model.requests.at(-1).messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.match(results[0], /tool spec refused: .*riskClass read is weaker than its steps/);
  assert.match(results[1], /"accepted":true/);
  assert.match(results[1], /"trial":\{"tool":"mark_done","output":\{"edited":"a.txt"\}/);
  assert.equal(readFileSync(join(c.project, 'a.txt'), 'utf8'), 'status: done\n');
  assert.deepEqual(r.toolCalls.map((x) => `${x.tool}:${x.state}`), ['tool.propose:READ', 'file.read:READ', 'file.edit:VERIFIED', 'tool.propose:READ']);
  const store = toolStore(c.home);
  assert.deepEqual(store.proposals(c.project).map((p) => p.spec.name), ['mark_done']);
  assert.equal(store.kept(c.project).length, 0, 'proposing never keeps a tool');
});

test('LT-6 (boundary): in a read-only run, a learned tool\'s write step is refused with a signed line and nothing is written', async (t) => {
  const c = await harness([
    { calls: [['tool.propose', { spec: MARK_DONE, input: { path: 'b.txt' } }]] },
    { text: 'Could not.' },
  ]);
  t.after(() => c.h.stop());
  const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'look', cwd: c.project, mode: 'read' }, () => {});
  assert.equal(r.body.mode, 'read');
  assert.equal(readFileSync(join(c.project, 'b.txt'), 'utf8'), 'status: todo\n', 'nothing written');
  const calls = r.body.toolCalls.map((x) => `${x.tool}:${x.state}:${x.ruleId}`);
  assert.ok(calls.includes('file.edit:DENIED:gateway.LEARNED_STEP_NOT_ALLOWED'), calls.join(' '));
  assert.equal(r.body.tools, null, 'a read-only, unproven run teaches nothing');
});

test('LT-7: /forget-tool removes a kept tool: it is no longer offered or listed', async () => {
  const home = tempHome();
  const learner = runtime.sandboxedLearner(RUNNER);
  let book = {};
  for (const [i, p] of ['a.txt', 'b.txt', 'c.txt'].entries()) book = (await runtime.learnToolsFromProvenRun({ book, root: '/p', runId: 'r' + i, toolResults: markRun(p), catalog: CATALOG, learner, now: i })).book;
  const store = toolStore(home);
  store.save(book);
  assert.equal(store.kept('/p').length, 1);
  assert.equal(store.remove('/p', 2), false);
  assert.equal(store.remove('/p', 1), true);
  assert.equal(store.kept('/p').length, 0);
  assert.equal(runtime.keptToolsFor(store.load(), '/p').length, 0);
});
