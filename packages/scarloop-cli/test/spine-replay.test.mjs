// The replay rows. A run is RECORDED once through the real harness (scripted model, so no spend) and REPLAYED through
// a second harness whose provider and gateway are stand-ins: the model replies and tool results come from the
// recording and nothing is executed.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GOAL_SCENARIO, scenarioSetup, snapshot, SCENARIO, SCENARIO_PROMPT } from './spine-helpers.mjs';

/** Record the scenario once (the real gateway runs: out.txt is written in the recording's project). */
async function record({ scenario = SCENARIO, ...extra } = {}) {
  const got = [];
  const c = await scenarioSetup({ scenario, deps: { spine: { sink: (r) => got.push(r) } }, ...extra });
  try {
    const out = await c.stream(SCENARIO_PROMPT, { task: SCENARIO_PROMPT });
    assert.equal(out.status, 200, JSON.stringify(out.body).slice(0, 200));
    assert.equal(got.length, 1, 'one record per run');
    return { rec: got[0], body: out.body, wroteOut: existsSync(join(c.project, 'out.txt')), project: c.project, projectReal: realpathSync(c.project), home: c.home, homeFiles: snapshot(c.home, { skip: ['run'] }).join('\n') };
  } finally { await c.stop(); }
}

/** Replay a recording: a scripted model that must never be reached (any call is counted), a decoy user home. */
async function replay(recording, { prompt = SCENARIO_PROMPT, scenario = SCENARIO } = {}) {
  const got = [];
  const real = { calls: 0 };
  const makeProvider = () => ({ name: 'real-spy', async chat() { real.calls += 1; throw new Error('a REAL provider was called in a replay'); } });
  const c = await scenarioSetup({ scenario, deps: { makeProvider, spine: { replay: recording, sink: (r) => got.push(r) } }, model: { provider: { name: 'unused' }, calls: [], doors: () => [], runs: () => [], doorsLeft: () => 0 } });
  try {
    await mkdirDecoy(c.userHome);
    const before = snapshot(c.userHome);
    const out = await c.stream(prompt, { task: prompt });
    const after = snapshot(c.userHome);
    return { rec: got[0], body: out.body, status: out.status, real, before, after, project: c.project, home: c.home, c };
  } finally { await c.stop(); }
}
async function mkdirDecoy(userHome) {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(userHome, '.scarloop'), { recursive: true });
  writeFileSync(join(userHome, '.scarloop', 'decoy.txt'), 'the real Scarloop home must not change\n');
}

test('R1 a recording holds the model replies, the tool results and the request sizes of one run, and no path of the temp project', async () => {
  const { rec, wroteOut, project, projectReal } = await record();
  assert.equal(wroteOut, true, 'the recorded run really wrote out.txt');
  assert.equal(rec.v, 1);
  assert.deepEqual(rec.calls.map((c) => c.kind), ['door', 'run', 'run', 'run']);
  assert.ok(rec.calls.every((c) => c.reply && c.promptParts && c.tokensEstimate.label === 'ESTIMATE'));
  assert.ok(rec.gateway.length >= 3, 'the instruction files and the two tool calls went through the gateway: ' + rec.gateway.map((g) => g.tool).join());
  assert.ok(rec.gateway.every((g) => /^[0-9a-f]{16}$/.test(g.argsDigest) && /^[0-9a-f]{16}$/.test(g.resultDigest)));
  assert.equal(JSON.stringify(rec).includes(project), false, 'the temp project path is replaced by <PROJECT>');
  assert.equal(JSON.stringify(rec).includes(projectReal), false);
  assert.equal(rec.request.project, '<PROJECT>');
  assert.equal(rec.request.prompt, SCENARIO_PROMPT);
  assert.ok(rec.sections.length >= 2 && rec.sections[0].label === 'request');
  assert.ok(rec.sections.some((s) => s.label === 'instructions' && s.chars > 0), 'the instruction files are a labelled section');
});

test('R2 a replay reproduces every request size and every tool call of the recorded run, with nothing executed', async () => {
  const { rec } = await record();
  const r = await replay(rec);
  assert.equal(r.status, 200);
  assert.equal(r.rec.replay.completed, true, JSON.stringify(r.rec.replay));
  assert.equal(r.rec.replay.diverged, null);
  assert.deepEqual(r.rec.calls.map((c) => c.kind), rec.calls.map((c) => c.kind));
  assert.deepEqual(r.rec.calls.map((c) => c.promptParts), rec.calls.map((c) => c.promptParts), 'the same request sizes, call by call');
  assert.deepEqual(r.rec.calls.map((c) => c.prefixChars), rec.calls.map((c) => c.prefixChars));
  assert.deepEqual(r.rec.gateway.map((g) => [g.tool, g.argsDigest, g.resultDigest]), rec.gateway.map((g) => [g.tool, g.argsDigest, g.resultDigest]));
});

test('R3 0 real gateway calls: no handler ran, out.txt was not written', async () => {
  const { rec } = await record();
  const r = await replay(rec);
  assert.equal(r.rec.counters.realGateway, 0, 'the stand-in never reached the real gateway');
  assert.equal(r.rec.counters.runStateTools, 0, 'and this run has no goal or plan call');
  assert.equal(existsSync(join(r.project, 'out.txt')), false, 'the recorded write was NOT executed');
  assert.equal(readFileSync(join(r.project, 'notes.txt'), 'utf8'), SCENARIO.files['notes.txt']);
});

test('R4 0 real provider calls, the door included: the harness never builds a real provider in a replay', async () => {
  const { rec } = await record();
  const r = await replay(rec);
  assert.equal(r.real.calls, 0);
  assert.ok(r.rec.calls.some((c) => c.kind === 'door'), 'the door call was answered by the stand-in');
  assert.equal('realProvider' in r.rec.counters, false, 'no dead counter: the spy above is the evidence');
});

test('R5 divergence is keyed on what the stand-ins are asked for: a missing door reply stops the replay, a different tool call stops it, a different request text does not', async () => {
  const { rec } = await record();
  // (a) the provider is asked for a door reply that was not recorded
  const noDoor = JSON.parse(JSON.stringify(rec));
  noDoor.calls = noDoor.calls.filter((c) => c.kind !== 'door');
  const a = await replay(noDoor);
  assert.equal(a.rec.replay.completed, false);
  assert.deepEqual(Object.assign({}, a.rec.replay.diverged, { why: undefined }), { stage: 'provider', kind: 'door', position: 0, why: undefined });
  assert.equal(a.real.calls, 0, 'never a real call instead');
  // (b) the gateway is asked for a (tool, args digest) other than the recorded one at that position
  const bent = JSON.parse(JSON.stringify(rec));
  const at = bent.gateway.findIndex((g) => g.tool === 'file.write');
  bent.gateway[at].argsDigest = '0'.repeat(16);
  const b = await replay(bent);
  assert.equal(b.rec.replay.completed, false);
  assert.equal(b.rec.replay.diverged.stage, 'gateway');
  assert.equal(b.rec.replay.diverged.position, at);
  assert.equal(b.rec.replay.diverged.tool, 'file.write');
  assert.equal(b.rec.counters.realGateway, 0);
  assert.equal(existsSync(join(b.project, 'out.txt')), false);
  // (c) the request TEXT may differ (a flag changes it by design): the same asks still complete, and the request is bigger
  const c = await replay(rec, { prompt: SCENARIO_PROMPT + ' (please be quick about it)' });
  assert.equal(c.rec.replay.completed, true, JSON.stringify(c.rec.replay));
  assert.ok(c.rec.calls[1].promptParts.userChars > rec.calls[1].promptParts.userChars);
});

test('R6 no file is written under the person\'s home, a decoy ~/.scarloop or the project root (before and after snapshot of a temp HOME)', async () => {
  const { rec } = await record();
  const r = await replay(rec);
  assert.equal(r.rec.replay.completed, true);
  assert.deepEqual(r.after, r.before, 'the decoy home and the project root are exactly as they were');
  assert.ok(r.before.some((l) => l.startsWith('.scarloop/decoy.txt')), 'the decoy was in the snapshot');
  assert.ok(r.before.some((l) => l.startsWith('proj/notes.txt')), 'the project was in the snapshot');
});

test('R7 the replay runs in a temporary Scarloop home with learning off: a run that proves its goal learns nothing', async () => {
  // The control: the same scenario, recorded as a person's own run, DOES learn (a rule book and a tool book are written).
  const { rec, homeFiles, body } = await record({ scenario: GOAL_SCENARIO });
  assert.equal(body.goal.status, 'proven');
  assert.match(homeFiles, /rules\.json/, 'control: a normal run learns, so the check below can fail');
  assert.match(homeFiles, /tools\.json/);
  assert.ok(rec.durations.learnFromProvenRun >= 0 && 'learnToolsFromProvenRun' in rec.durations, 'the duration of the two learning calls is counted: ' + JSON.stringify(rec.durations));
  // The replay: the goal is proven again (the stand-in result tells the run monitor the file changed), and nothing is learned.
  const r = await replay(rec, { scenario: GOAL_SCENARIO });
  assert.equal(r.rec.replay.completed, true, JSON.stringify(r.rec.replay));
  assert.equal(r.rec.counters.runStateTools, 1, 'goal.set ran (it only keeps the run\'s goal in memory); nothing else did');
  assert.equal(r.rec.counters.realGateway, 0);
  assert.equal(r.body.goal.status, 'proven', 'the replayed run proved its goal, so learning WOULD have run');
  const files = snapshot(r.home, { skip: ['run'] }).join('\n');
  assert.doesNotMatch(files, /rules\.json|tools\.json/, 'no learned rule or tool file: ' + files);
  assert.equal(r.rec.replay.learningOff, true);
  assert.deepEqual(r.rec.calls.map((c) => c.promptParts), rec.calls.map((c) => c.promptParts), 'with the goal and its derived-steps note kept in memory the request sizes are the recorded ones');
  assert.deepEqual(r.rec.durations, {}, 'and the learning calls did not run');
});
