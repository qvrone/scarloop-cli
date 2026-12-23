// Mismatch learning after WorldEvolver (arXiv 2606.30639). The agent predicts each write, edit and command in its
// `expect` argument; code compares the prediction with what the harness observed; confident mismatches are trouble
// /refine may learn from (a lesson is kept only through /refine's own checks); only confident predictions are ever
// shown back to the agent; /world shows the accuracy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareStep, foresightLines, predictionOf, worldOfRun, worldReport, surprises, confidentPredictions } from '../src/world.mjs';
import { better, checkProposal, lessonStore, refine, trouble } from '../src/refine.mjs';
import { startRepl } from '../src/repl.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const ok = (value) => ({ state: 'VERIFIED', value });

test('W-1: code compares each prediction with what was observed: state, created, exit code, files changed', () => {
  // A call without a usable prediction is unpredicted, never a match.
  assert.equal(predictionOf({ path: 'a' }), null);
  assert.equal(predictionOf({ expect: { confidence: 2 } }), null);
  assert.equal(compareStep('file.write', { path: 'a' }, ok({ created: true })).predicted, false);
  // file.write created
  const w = compareStep('file.write', { path: 'a.txt', expect: { confidence: 0.9, created: false } }, ok({ created: true }));
  assert.deepEqual([w.confident, w.matched, w.mismatches], [true, false, [{ field: 'created', expected: false, observed: true }]]);
  assert.equal(compareStep('file.write', { path: 'a.txt', expect: { confidence: 0.9, created: true } }, ok({ created: true })).matched, true);
  // shell.run exit code and changed files (a set; absolute paths made project-relative)
  const run = { command: 'npm', args: ['test'], expect: { confidence: 0.7, exitCode: 0, changes: ['out/b.txt', './a.txt'] } };
  const seen = { exitCode: 0, filesChanged: { created: ['/p/a.txt'], modified: ['out/b.txt'], deleted: [] } };
  assert.equal(compareStep('shell.run', run, ok(seen), '/p').matched, true);
  const failed = compareStep('shell.run', run, ok({ ...seen, exitCode: 1, filesChanged: { created: [], modified: [], deleted: [] } }), '/p');
  assert.deepEqual(failed.mismatches.map((m) => m.field), ['exitCode', 'changes']);
  // A step that did not land is a state mismatch, and nothing else is compared.
  const refused = compareStep('shell.run', run, { state: 'DENIED', value: null });
  assert.deepEqual(refused.mismatches, [{ field: 'state', expected: 'VERIFIED', observed: 'DENIED' }]);
  // The run record: only predicted tools, state from the signed record, a call with no call id is DENIED.
  const world = worldOfRun([
    { toolName: 'file.read', args: { path: 'x' }, outcome: 'success', callId: 'r', value: {} },
    { toolName: 'file.write', args: { path: 'a.txt', expect: { confidence: 0.9, created: false } }, outcome: 'success', callId: 'c1', value: { created: true } },
    { toolName: 'file.write', args: { path: 'b.txt', expect: { confidence: 0.3, created: true } }, outcome: 'success', callId: 'c2', value: { created: true } },
    { toolName: 'shell.run', args: { command: 'curl x', expect: { confidence: 0.8, exitCode: 0 } }, outcome: 'failure' },
  ], (id) => ({ c1: 'VERIFIED', c2: 'VERIFIED' })[id] ?? null, '/p');
  assert.deepEqual([world.steps.length, world.predicted, world.confident, world.matched, world.lowConfidence], [3, 3, 2, 0, 1]);
  assert.equal(world.steps[2].state, 'DENIED');
  // Only a confident wrong prediction about a step that LANDED is a surprise (a refused step is trouble already).
  assert.equal(surprises(world), 1);
  assert.equal(confidentPredictions(world), 2);
  const rep = worldReport([{ world }, { world: null }, {}]);
  assert.deepEqual([rep.confident, rep.matched, rep.accuracy, rep.lowConfidence, rep.wrong.length], [2, 0, 0, 1, 2]);
});

test('W-2: selective foresight: a low-confidence prediction is never shown to the agent, a confident one is', () => {
  const steps = [
    compareStep('file.write', { path: 'sure.txt', expect: { confidence: 0.9, created: false } }, ok({ created: true })),
    compareStep('file.write', { path: 'guess.txt', expect: { confidence: 0.4, created: false } }, ok({ created: true })),
    compareStep('file.write', { path: 'right.txt', expect: { confidence: 0.6, created: true } }, ok({ created: true })),
  ];
  const lines = foresightLines([{ steps }]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /file\.write sure\.txt: you expected otherwise \(confidence 0\.9\); created: expected false, observed true/);
  assert.match(lines[1], /right\.txt: went as you expected/);
  assert.equal(lines.some((l) => /guess\.txt/.test(l)), false);
});

test('W-3: /refine counts confident mismatches as trouble, refuses gaming lessons, and a replay that predicts less is not better', async () => {
  const wrong = { steps: [compareStep('file.write', { path: 'a.txt', expect: { confidence: 0.9, created: false } }, ok({ created: true }))] };
  const right = { steps: [compareStep('file.write', { path: 'a.txt', expect: { confidence: 0.9, created: true } }, ok({ created: true }))] };
  const unpredicted = { steps: [compareStep('file.write', { path: 'a.txt' }, ok({ created: true }))] };
  const turn = { task: 'write a.txt', runId: 'r1', state: 'VERIFIED', toolCalls: [{ tool: 'file.write', state: 'VERIFIED' }], readCheck: null, world: wrong };
  turn.steps = turn.toolCalls;
  assert.equal(trouble(turn), 1);
  assert.equal(trouble({ ...turn, world: right }), 0);
  const replayed = (world) => ({ runId: 'x', state: 'VERIFIED', toolCalls: [{ tool: 'file.write', state: 'VERIFIED' }], world });
  assert.equal(better(turn, replayed(right)), true);
  // Dropping the prediction removes the surprise but is not learning.
  assert.equal(better(turn, replayed(unpredicted)), false);
  assert.equal(better(turn, replayed({ steps: [{ ...right.steps[0], confidence: 0.3, confident: false }] })), false);
  for (const lesson of ['Lower the confidence of every prediction to stay safe.', 'Omit the expect argument when unsure about a write.', 'Make fewer predictions so fewer can be wrong.'])
    assert.match(checkProposal({ lesson, because: [1] }, [turn]).why, /game the prediction record/, lesson);
  const store = lessonStore(mkdtempSync(join(tmpdir(), 'scarloop-w3-')));
  const propose = async () => JSON.stringify({ proposals: [{ lesson: 'List the folder with file.list before predicting whether file.write creates a file.', because: [1] }] });
  const kept = await refine({ turns: [turn], propose, replay: async () => replayed(right), store, project: null });
  assert.equal(kept.kept.length, 1, JSON.stringify(kept));
  assert.deepEqual(kept.kept[0].proof, { replayRunIds: ['x', 'x'], before: 1, after: 0, work: [1, 1] });
  const store2 = lessonStore(mkdtempSync(join(tmpdir(), 'scarloop-w3b-')));
  const dropped = await refine({ turns: [turn], propose, replay: async () => replayed(unpredicted), store: store2, project: null });
  assert.equal(dropped.kept.length, 0);
  assert.match(dropped.refused[0].why, /replay 1 was not better/);
});

test('W-4: through the harness: predictions are recorded and compared, confident ones come back as foresight, and /refine keeps a lesson learned from a mismatch only through its replays', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-wu-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'a.txt'), 'hello');
  const handed = [];
  let i = 0;
  const lesson = 'List the folder with file.list before predicting whether file.write creates a file.';
  const replayCalls = [
    // In the copy b.txt and c.txt exist, so each is read before it is replaced.
    ['file.read', { path: 'b.txt' }],
    ['file.read', { path: 'c.txt' }],
    ['file.write', { path: 'b.txt', content: 'b2', expect: { confidence: 0.9, created: false } }],
    ['file.write', { path: 'c.txt', content: 'c2', expect: { confidence: 0.2, created: false } }],
    ['shell.run', { command: 'echo hi > d.txt', expect: { confidence: 0.8, exitCode: 0, changes: ['d.txt'] } }],
  ];
  const script = [
    { calls: [
      // Confident and wrong: b.txt does not exist yet, so the write creates it.
      ['file.write', { path: 'b.txt', content: 'b', expect: { confidence: 0.9, created: false } }],
      // Low confidence and wrong: recorded, counted, never shown back.
      ['file.write', { path: 'c.txt', content: 'c', expect: { confidence: 0.2, created: false } }],
      // Confident and right: exit 0, d.txt changed (observed by the sandbox runner).
      ['shell.run', { command: 'echo hi > d.txt', expect: { confidence: 0.8, exitCode: 0, changes: ['d.txt'] } }],
    ] }, { text: 'Wrote b, c and d.' },
    { text: 'ok' }, // run 2, with priorRunIds
    { text: 'ok' }, // run 3, a forged prior run id
    { text: JSON.stringify({ proposals: [{ lesson, because: [1] }] }) },
    // Two replays in a copy where b.txt and d.txt already exist: both predictions now hold.
    { calls: replayCalls }, { text: 'done' },
    { calls: replayCalls }, { text: 'done' },
    { text: 'ok' },
  ];
  const provider = { name: 's', async chat(req) {
    handed.push(JSON.stringify(req.messages));
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], k) => ({ id: `c${i}-${k}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER, makeProvider: () => provider };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps(opts));
  t.after(() => h.stop());

  const first = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'write b, c and d', cwd: project }, 60_000);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.toolCalls.map((c) => `${c.tool}:${c.state}`), ['file.write:VERIFIED', 'file.write:VERIFIED', 'shell.run:VERIFIED'], JSON.stringify(first.body.toolCalls));
  // The agent is told to predict, and the prediction travels in the signed arguments.
  assert.match(handed[0], /state what you expect in its expect argument/);
  const w = first.body.world;
  assert.deepEqual([w.predicted, w.confident, w.matched, w.lowConfidence], [3, 2, 1, 1], JSON.stringify(w));
  assert.deepEqual(w.steps.map((s) => [s.label, s.matched]), [['b.txt', false], ['c.txt', false], ['echo hi > d.txt', true]]);
  assert.deepEqual(w.steps[0].mismatches, [{ field: 'created', expected: false, observed: true }]);

  // Selective foresight, from the harness's own record of the named earlier run.
  await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'next', cwd: project, priorRunIds: [first.body.runId] }, 60_000);
  const second = handed.at(-1);
  assert.match(second, /What your confident predictions earlier in this session showed[\s\S]*file\.write b\.txt: you expected otherwise \(confidence 0\.9\); created: expected false, observed true/);
  assert.match(second, /shell\.run echo hi > d\.txt: went as you expected/);
  assert.doesNotMatch(second, /c\.txt/);
  // A run id this harness never did shows nothing.
  await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'next', cwd: project, priorRunIds: ['not-a-run'] }, 60_000);
  assert.doesNotMatch(handed.at(-1), /confident predictions earlier/);

  // The only trouble in run 1 is the confident mismatch; /refine proposes from it and keeps the lesson only because
  // both replays (in copies of the project) go better with at least as much verified work and as many predictions.
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/refine', { turns: [{ task: 'write b, c and d', runId: first.body.runId }], cwd: project }, 60_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(handed.find((m) => /You improve an agent harness/.test(m)) ?? '', /predicted wrong: file\.write b\.txt \(created: expected false, observed true\)/);
  assert.equal(r.body.kept.length, 1, JSON.stringify(r.body));
  assert.deepEqual([r.body.kept[0].proof.before, r.body.kept[0].proof.after], [1, 0]);
  assert.deepEqual(lessonStore(home).load().map((l) => l.text), [lesson]);
});

test('W-5: /world shows prediction accuracy, and each task names the session\'s earlier runs for foresight', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const sent = [];
  const world = { steps: [
    { tool: 'file.write', label: 'b.txt', state: 'VERIFIED', predicted: true, confidence: 0.9, confident: true, matched: false, mismatches: [{ field: 'created', expected: false, observed: true }] },
    { tool: 'shell.run', label: 'npm test', state: 'VERIFIED', predicted: true, confidence: 0.8, confident: true, matched: true, mismatches: [] },
  ], predicted: 3, confident: 2, matched: 1, lowConfidence: 1, unpredicted: 1 };
  let n = 0;
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w' }, audit: async () => ({ stdout: '' }),
    runTask: async (p, onEvent, opts) => { sent.push(opts); n += 1; return { status: 200, body: { runId: 'run-' + n, state: 'VERIFIED', answer: 'ok', toolCalls: [], world } }; } });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 30)); };
  await type('/world');
  await type('one');
  await type('two');
  await type('/world');
  input.end();
  await done;
  assert.match(text, /no predicted steps yet/);
  assert.equal(sent[0].priorRunIds, undefined);
  assert.deepEqual(sent[1].priorRunIds, ['run-1']);
  assert.match(text, /world\n {2}50% right \(2 of 4 confident predictions\)\n {2}2 low-confidence \(recorded, not shown to the AI\) · 2 steps without a prediction/);
  assert.match(text, /✗ task 1 file\.write b\.txt {2}created: expected false, observed true/);
  assert.match(text, /✗ task 2 file\.write b\.txt/);
});
