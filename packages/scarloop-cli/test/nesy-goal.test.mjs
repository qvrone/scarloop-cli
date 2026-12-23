// NeSy in the scarloop CLI: the model writes what done means as a Datalog program (goal.set); the engine checks it,
// reads it back in plain words, and proves it at the end from what the harness observed. Each part is checked here
// through the real harness, gateway, ZEN tables, sandbox runner and audit chain, with a scripted model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { attentionOf, checksOf, renderRun } from '../src/ui.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function scripted(script) {
  let i = 0;
  const requests = [];
  return {
    requests,
    provider: {
      name: 'scripted',
      async chat(request) {
        requests.push(JSON.stringify(request));
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function coding(script, files = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  for (const [p, c] of Object.entries(files)) writeFileSync(join(project, p), c);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = scripted(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  return { h, project, model, run: async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout) };
}

const GOAL = 'greeted :- file_contains("hello.txt", "hello world").\ndone :- greeted, changed("hello.txt").';

test('NS-a: the model writes the goal, the engine proves it from what was observed, the person sees the verdict', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Wrote **hello.txt**.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  // The first model call is told to write the goal first, and is shown the tool.
  assert.match(c.model.requests[0], /your first step is goal\.set/);
  assert.match(c.model.requests[0], /goal\.set/);
  assert.equal(out.goal.status, 'proven');
  assert.match(out.goal.readBack, /Done when ALL of these are true:/);
  assert.match(out.goal.readBack, /file "hello.txt" was changed in this run/);
  assert.match(out.goal.readBack, /greeted holds when file "hello.txt" contains "hello world"/);
  assert.ok(checksOf(out).some(([good, text]) => good && /goal proven by the rules engine/.test(text)));
  assert.match(renderRun(out, 'x', { color: false }), /goal  \(written by the AI as rules; read back by the engine, not the AI\)/);
});

test('NS-b: a goal that is not proven sends the run back with the exact failing condition; fixing the work proves it', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'goodbye\n' }]] },
    { text: 'Done.' },
    { calls: [['file.read', { path: 'hello.txt' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Fixed: hello.txt now says hello world.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  const sentBack = c.model.requests.find((r) => r.includes('Not done yet: your goal is not proven'));
  assert.ok(sentBack, 'the run was sent back');
  assert.match(sentBack, /not true: greeted holds/);
  assert.equal(out.goal.status, 'proven');
  assert.equal(readFileSync(join(c.project, 'hello.txt'), 'utf8'), 'hello world\n');
});

test('NS-c: a goal that never becomes true is reported as not proven to the person, after at most two send-backs', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'done :- file_contains("hello.txt", "hello world").' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'nope\n' }]] },
    { text: 'Done.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  const backs = c.model.requests.filter((r) => r.includes('Not done yet: your goal is not proven')).length;
  assert.equal(backs, runtime.GOAL_SEND_BACK_MAX);
  assert.equal(out.goal.status, 'not_proven');
  assert.match(attentionOf(out), /goal not proven: not true: file "hello.txt" contains "hello world"/);
});

test('NS-d: the model cannot state its own evidence, and a goal that checks nothing is refused', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'changed("hello.txt").\ndone :- changed("hello.txt").' }]] },
    { calls: [['goal.set', { program: 'done.' }]] },
    { text: 'I could not write a goal.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  const all = c.model.requests.join('\n');
  assert.match(all, /goal program refused: line 1: \W{1,6}changed\W{1,6} is observed by the harness/);
  assert.match(all, /goal program refused: every `done` rule must check something the harness observes/);
  assert.equal(out.goal, null);
});

test('NS-e: a command\'s exit code is observed by code, so a failing command cannot prove a goal', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'done :- ran(C, 0), contains(C, "ls missing-dir").' }]] },
    { calls: [['shell.run', { command: 'ls missing-dir' }]] },
    { text: 'Listed it.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('list missing-dir');
  assert.equal(out.goal.status, 'not_proven');
  assert.match(out.goal.because[0], /not true: command C ran after the last change and exited 0/);
});

test('NS-f: the live view shows the plain-words read-back the moment the goal is accepted', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'ok' },
  ]);
  t.after(() => c.h.stop());
  const events = [];
  await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'write hello world into hello.txt', cwd: c.project }, (e) => events.push(e));
  const g = events.find((e) => e.type === 'step' && e.tool === 'goal.set' && e.goalReadBack);
  assert.ok(g, 'a goal step carried its read-back');
  assert.match(g.goalReadBack, /greeted holds when file "hello.txt" contains "hello world"/);
});

test('NS-g: a goal that never checks a name the person quoted gets possibleGaps (advice), and is still accepted', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'done :- changed("hello.txt").' }]] },
    { calls: [['goal.set', { program: 'done :- file_contains("hello.txt", "good morning"), changed("hello.txt").' }]] },
    { text: 'ok' },
  ]);
  t.after(() => c.h.stop());
  // A quote counts as checked when any of its distinctive words is checked, so it must not overlap the file name.
  await c.run('write "good morning" into hello.txt');
  const all = c.model.requests.join('\n');
  assert.match(all, /possibleGaps.{0,20}the person wrote .{1,6}good morning.{1,6}, but no condition of your goal checks it/);
  // The second goal checks it: its result carries no gaps.
  const second = c.model.requests[2] ?? '';
  assert.doesNotMatch(second.slice(second.lastIndexOf('goal.set')), /possibleGaps/);
});

test('NS-h: a goal that is not proven is sent back with the why-not trace down to the missing observed fact', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'goodbye\n' }]] },
    { text: 'Done.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  const sentBack = c.model.requests.find((r) => r.includes('Not done yet: your goal is not proven'));
  assert.ok(sentBack, 'the run was sent back');
  assert.match(sentBack, /Why \(what held, then the first thing that did not\)/);
  // The trace goes through `greeted` to the exact built-in that failed.
  assert.match(sentBack, /stopped at: file \\"hello.txt\\" contains \\"hello world\\"/);
  assert.ok(Array.isArray(out.goal.whyNot) && out.goal.whyNot.length > 0);
});

test('NS-i: goal.set takes the goal as a JSON clause list; code prints the Datalog and proves it the same way', async (t) => {
  const clauses = [
    { head: { pred: 'greeted', args: [] }, body: [{ atom: { pred: 'file_contains', args: [{ str: 'hello.txt' }, { str: 'hello world' }] }, negated: false }] },
    { head: { pred: 'done', args: [] }, body: [{ atom: { pred: 'greeted', args: [] }, negated: false }, { atom: { pred: 'changed', args: [{ str: 'hello.txt' }] }, negated: false }] },
  ];
  const c = await coding([
    { calls: [['goal.set', { clauses }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Wrote hello.txt.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  assert.equal(out.goal.status, 'proven');
  assert.match(out.goal.readBack, /greeted holds when file "hello.txt" contains "hello world"/);
  const bad = await coding([{ calls: [['goal.set', { clauses: [{ head: { pred: 'Done', args: [] }, body: [] }] }]] }, { text: 'ok' }]);
  t.after(() => bad.h.stop());
  const refused = await bad.run('write hello world into hello.txt');
  assert.equal(refused.goal ?? null, null);
  assert.ok(bad.model.requests.some((r) => r.includes('goal clauses refused')));
});

test('NS-j: a goal proven only by things the model wrote is sent back once, naming what is missing', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'done :- not changed("nope.txt").' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Done.' },
    { calls: [['goal.set', { program: 'done :- file_contains("hello.txt", "hello world").' }]] },
    { text: 'Fixed.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  // Requests carry the whole history, so count the note in the last request only.
  const s = c.model.requests.at(-1);
  const backs = (s.match(/proven only by things you wrote yourself/g) ?? []).length;
  assert.equal(backs, runtime.GOAL_SEEN_SEND_BACK_MAX);
  assert.equal(backs, 1);
  assert.equal(out.goal.status, 'proven');
  // The revised goal checks something the harness saw, so it is not own-only.
  assert.equal(out.goal.ownOnly, undefined);
});

test('NS-k: a model that ignores the own-only send-back is not sent back twice; the verdict stays proven and says so', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'done :- not changed("nope.txt").' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Done.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  // Requests carry the whole history, so count the note in the last request only.
  const s = c.model.requests.at(-1);
  const backs = (s.match(/proven only by things you wrote yourself/g) ?? []).length;
  assert.equal(backs, runtime.GOAL_SEEN_SEND_BACK_MAX);
  assert.equal(out.goal.status, 'proven');
  assert.equal(out.goal.ownOnly, true);
  assert.match(out.goal.trustNote, /wrote yourself/);
});

test('NS-l: a goal proven only by things the model wrote is not learned from (no rules, no tools kept)', async (t) => {
  const c = await coding([
    { calls: [['goal.set', { program: 'done :- not changed("nope.txt").' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Done.' },
  ]);
  t.after(() => c.h.stop());
  const out = await c.run('write hello world into hello.txt');
  assert.equal(out.goal.status, 'proven');
  assert.equal(out.goal.ownOnly, true);
  // Both learning gates skip an own-only proof, so the run reports nothing learned.
  assert.equal(out.rules ?? null, null);
  assert.equal(out.tools ?? null, null);
});
