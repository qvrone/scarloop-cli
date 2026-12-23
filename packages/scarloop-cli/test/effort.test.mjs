// slice, unit 4: /effort with the read-back guard. Pinned levels only are compared; the level list comes from the
// model's own session/new answer, never from a built-in list. The fake adapter models the real key handling (it
// answers the level only when _meta.claudeCode.options.effort carried it), so a renamed key goes red here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { harnessRequest } from './front-helpers.mjs';
import { CODE_GOAL, CODE_TASK, ACP, acpSetup, answer, doorGoal } from './acp-model-helpers.mjs';
import { checkEffort, effortRowOf, isUnpinnedEffort, withEffortMeta } from '../src/acp-client.mjs';
import { startRepl } from '../src/repl.mjs';
import { screen } from './screen.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const EFFORT = { levels: ['low', 'medium', 'high'], default: 'high' };
const setup = (o = {}) => acpSetup({ door: 'off', adapterOptions: { replies: [answer('ok')], effort: EFFORT }, ...o });

test('EF-1: a pinned level is sent where the adapter reads it, read back in force, and shown on the result', async (t) => {
  const c = await setup();
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP, effort: 'low' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.notEqual(r.body.state, 'INCOMPLETE', r.body.error);
  assert.equal(c.adapter.sessionNews()[0].meta.claudeCode.options.effort, 'low', 'the key the real adapter reads');
  assert.deepEqual([r.body.acp.effort.current, r.body.acp.effort.asked], ['low', 'low']);
});

test('EF-2: no level chosen: nothing is sent and nothing is compared, so the adapter\'s own "high" is not a refusal', async (t) => {
  const c = await setup();
  t.after(() => c.stop());
  for (const effort of [undefined, 'auto', 'default']) {
    const r = await c.post('hello', { model: ACP, ...(effort ? { effort } : {}) });
    assert.notEqual(r.body.state, 'INCOMPLETE', effort + ': ' + r.body.error);
    assert.equal(r.body.acp.effort.current, 'high');
    assert.equal(r.body.acp.effort.asked, null);
  }
  assert.ok(c.adapter.sessionNews().every((s) => s.meta?.claudeCode?.options?.effort === undefined), 'no effort key was sent');
});

test('EF-3: a level the model does not offer is refused with the model\'s own list, before any prompt is sent', async (t) => {
  const c = await setup();
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP, effort: 'max' });
  assert.equal(r.body.state, 'INCOMPLETE');
  assert.match(String(r.body.error), /offers no effort "max" \(it offers: low, medium, high\)/);
  assert.equal(c.adapter.prompts().length, 0, 'no model turn ran');
});

test('EF-4: an agent that ignores the key (reports another level in force) ends the run: never a run on another effort', async (t) => {
  // The fake only honours the real key. This run sends the level where it is NOT read, by pinning one the row does not carry
  // as current: the adapter\'s answer says "high" while "low" was asked.
  const row = [{ id: 'effort', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] }];
  assert.throws(() => checkEffort(row, 'low'), /asked for but the agent reports "high" in force/);
  assert.doesNotThrow(() => checkEffort(row, 'high'));
  assert.doesNotThrow(() => checkEffort(row, 'auto'), 'unpinned: no comparison');
  assert.throws(() => checkEffort([{ id: 'mode' }], 'low'), /no effort setting/);
  assert.throws(() => checkEffort(null, 'low'), /no effort setting/);
});

test('EF-5: the door keeps its own default: only the run\'s session carries the pinned level', async (t) => {
  const c = await acpSetup({ door: 'on', adapterOptions: { replies: [doorGoal(CODE_GOAL), answer('ok')], effort: EFFORT } });
  t.after(() => c.stop());
  const r = await c.post(CODE_TASK, { model: ACP, effort: 'low' });
  assert.notEqual(r.body.state, 'INCOMPLETE', r.body.error);
  const news = c.adapter.sessionNews();
  assert.equal(news.length, 2);
  assert.equal(news[0].meta?.claudeCode?.options?.effort, undefined, 'the door\'s session: no effort');
  assert.equal(news[1].meta.claudeCode.options.effort, 'low', 'the run\'s session');
});

test('EF-6: the harness refuses a word that is no effort level (ultra) with 400', async (t) => {
  const c = await setup();
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP, effort: 'ultra' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /effort must be one of/);
});

test('EF-7: the level list is read from the model with no prompt (one process, zero prompts), then served from what it said; a failing adapter gives no list', async (t) => {
  const c = await setup();
  t.after(() => c.stop());
  const a = await harnessRequest(c.h.socketPath, 'GET', '/v1/effort', undefined, 20_000);
  assert.deepEqual(a.body.levels, ['low', 'medium', 'high']);
  assert.equal(a.body.current, 'high');
  assert.equal(c.adapter.spawns().length, 1);
  assert.equal(c.adapter.prompts().length, 0, 'the probe sent no prompt');
  const b = await harnessRequest(c.h.socketPath, 'GET', '/v1/effort', undefined, 20_000);
  assert.deepEqual(b.body.levels, ['low', 'medium', 'high']);
  assert.equal(c.adapter.spawns().length, 1, 'the second answer came from the first');
  const none = await acpSetup({ adapter: null });
  t.after(() => none.stop());
  const d = await harnessRequest(none.h.socketPath, 'GET', '/v1/effort', undefined, 20_000);
  assert.deepEqual(d.body.levels, []);
  assert.ok(d.body.unavailable, 'a reason, not a list from memory');
});

test('EF-8: a model with no effort row says so; the helpers read nested option groups', () => {
  assert.equal(effortRowOf([{ id: 'model' }]), null);
  assert.deepEqual(effortRowOf([{ id: 'effort', currentValue: 'low', options: [{ group: 'g', options: [{ value: 'low' }, { value: 'max' }] }] }]), { levels: ['low', 'max'], current: 'low' });
  assert.equal(isUnpinnedEffort('default'), true);
  assert.equal(isUnpinnedEffort('low'), false);
  assert.deepEqual(withEffortMeta({ claudeCode: { options: { tools: [] } } }, 'low').claudeCode.options, { tools: [], effort: 'low' });
});

// ---- the session side ----
function tty({ levels = ['low', 'medium', 'high'], unavailable = null } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const sent = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws', model: 'Claude Code (your sign-in) · acp:claude', project: '/p' },
    effortLevels: async () => ({ status: 200, body: unavailable ? { levels: [], unavailable } : { levels, current: 'high' } }),
    runTask: async (p, on, opts) => { sent.push(opts); return { status: 200, body: { runId: 'r', state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], usage: { totalTokens: 10 }, acp: { effort: { current: sent.at(-1)?.effort ?? 'high', asked: sent.at(-1)?.effort ?? null } } } }; },
    audit: async () => ({ stdout: '' }) });
  return { input, sent, raw: () => raw, view: () => screen(raw, { cols: 100, rows: 30 }).filter(Boolean), key: async (k, ms = 60) => { input.write(k); await wait(ms); }, done };
}

test('EF-9: /effort low pins the next tasks; /effort auto clears it; ultra and a level the model does not list are refused with its list', async () => {
  const t = tty();
  await t.key('/effort low'); await t.key('\r', 120);
  await t.key('hello'); await t.key('\r', 150);
  assert.equal(t.sent[0].effort, 'low');
  await t.key('/effort ultra'); await t.key('\r', 100);
  assert.match(t.view().join('\n'), /not an effort level: ultra/);
  await t.key('/effort max'); await t.key('\r', 100);
  assert.match(t.view().join('\n'), /offers no effort "max".*it offers: low, medium, high/);
  await t.key('again'); await t.key('\r', 150);
  assert.equal(t.sent[1].effort, 'low', 'a refused level changed nothing');
  await t.key('/effort auto'); await t.key('\r', 100);
  await t.key('third'); await t.key('\r', 150);
  assert.equal(t.sent[2].effort, undefined, 'auto sends no effort');
  assert.match(t.view().join('\n'), /done \d+s · effort high \(the model's own\)/, 'the footer says the level the adapter reported, and that it was its own');
  t.input.end(); await t.done;
});

test('EF-10: /effort alone opens a picker with the levels the model offers; with none known it offers only auto and says why', async () => {
  const t = tty();
  await t.key('/effort'); await t.key('\r', 200);
  const picker = t.view().filter((l) => /^ {2}[› ] [● ] [a-z]/.test(l));
  assert.deepEqual(picker.map((l) => l.replace(/^ +[› ] [● ] /, '').split(/ {2}/)[0]), ['auto', 'low', 'medium', 'high']);
  await t.key('\u001b[B'); await t.key('\r', 120);
  await t.key('x'); await t.key('\r', 150);
  assert.equal(t.sent[0].effort, 'low');
  t.input.end(); await t.done;
  const u = tty({ unavailable: 'adapter not found' });
  await u.key('/effort'); await u.key('\r', 200);
  const rows = u.view().filter((l) => /^ {2}[› ] [● ] [a-z]/.test(l));
  assert.equal(rows.length, 1);
  assert.match(u.view().join('\n'), /levels unavailable: adapter not found/);
  await u.key('\u001b', 650);
  u.input.end(); await u.done;
});
