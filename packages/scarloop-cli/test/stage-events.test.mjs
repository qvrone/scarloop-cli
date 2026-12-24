// slice, unit 3: true stage labels. The harness names the stage of a run from the code that does the work (the door,
// the agent's process opening, each model round), never from a timer; the terminal shows the label and a timer that
// starts again at each stage. Fake adapter and scripted model only: no real model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { CODE_GOAL, CODE_TASK, doorSetup } from './front-helpers.mjs';
import { ACP, acpSetup, answer, callTools, doorGoal } from './acp-model-helpers.mjs';
import { TITLE, fmtSecs, stepSecs } from '../src/ui.mjs';
import { startRepl, timingLine } from '../src/repl.mjs';
import { screen } from './screen.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stagesOf = (events) => events.filter((e) => e.type === 'stage').map((e) => e.name + (e.round ? '#' + e.round : '') + (e.agent ? '@' + e.agent : ''));

test('ST-1: on acp:claude a run says door, then open, then model round 1, then model round 2 after a tool step, in that order', async (t) => {
  const c = await acpSetup({ door: 'on', adapterOptions: { replies: [doorGoal(CODE_GOAL), callTools(['file.write', { path: 'a.txt', content: 'x\n' }]), answer('Wrote a.txt.')] } });
  t.after(() => c.stop());
  const r = await c.stream(CODE_TASK, { model: ACP, task: CODE_TASK });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.deepEqual(stagesOf(r.events), ['door', 'open@Claude', 'model#1@Claude', 'model#2@Claude']);
  const at = (pred) => r.events.findIndex(pred);
  assert.ok(at((e) => e.type === 'stage' && e.name === 'door') < at((e) => e.type === 'front' || (e.type === 'stage' && e.name === 'open')), 'the door stage comes first');
  assert.ok(at((e) => e.type === 'stage' && e.name === 'model' && e.round === 2) > at((e) => e.state === 'VERIFIED' || e.state === 'PENDING'), 'round 2 starts after the tool step');
  assert.equal(c.adapter.spawns().length, 2, 'the door opened its own process and the run one: the door\'s open was not shown as the run\'s');
});

test('ST-2: the door shares the provider, but its own open and model are never shown (nothing before the door says "starting Claude")', async (t) => {
  const c = await acpSetup({ door: 'on', adapterOptions: { replies: [doorGoal(CODE_GOAL), answer('ok')] } });
  t.after(() => c.stop());
  const r = await c.stream(CODE_TASK, { model: ACP, task: CODE_TASK });
  const names = stagesOf(r.events);
  assert.equal(names.filter((n) => n.startsWith('open')).length, 1, 'one open, the run\'s');
  assert.equal(names[0], 'door');
  assert.equal(names[1], 'open@Claude');
});

test('ST-3: a provider that is not ACP says door then model, never open, and no agent name', async (t) => {
  const c = await doorSetup({ door: [CODE_GOAL], run: [{ text: 'Done.' }] });
  t.after(() => c.stop());
  const r = await c.stream(CODE_TASK, { task: CODE_TASK });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.deepEqual(stagesOf(r.events), ['door', 'model#1']);
});

test('ST-4: with the door off or skipped there is no door stage: the first stage is the run\'s own', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  const r = await c.stream(CODE_TASK, { model: ACP, task: CODE_TASK });
  assert.deepEqual(stagesOf(r.events), ['open@Claude', 'model#1@Claude']);
});

// ---- the terminal side: labels, a timer per stage, title, bell, footer ----
function tty({ settings = null, env = {}, clockStep = null } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  let ms = 0;
  const clock = () => ms;
  let release;
  let events;
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws', model: 'm', project: '/p' }, clock, settings, env,
    runTask: (prompt, onEvent) => { events = onEvent; return new Promise((r) => { release = r; }); }, audit: async () => ({ stdout: '' }) });
  return { input, raw: () => raw, advance: (n) => { ms += n; }, emit: (e) => events(e), finish: (b) => release(b), view: () => screen(raw, { cols: 100, rows: 30 }).filter(Boolean),
    key: async (k, w = 40) => { input.write(k); await wait(w); }, done, ms: () => ms };
}
const RESULT = (extra = {}) => ({ status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Hello.', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 6700, estimated: true }, budget: { maxTokens: 400_000 }, ...extra } });
const live = (t) => t.view().find((l) => /^[◐◓◑◒] /.test(l) && /(\d+s|\d+m)$/.test(l)) ?? '';

test('ST-5: the live row names the true stage and its timer starts again at each change; an old harness (no stage events) keeps the constant label', async () => {
  const t = tty();
  await t.key('hello');
  await t.key('\r', 120);
  assert.match(live(t), /the AI is planning… +0s/, 'before any stage event: the constant label (an older harness)');
  t.emit({ type: 'stage', name: 'door' });
  t.advance(4000);
  await wait(150);
  assert.match(live(t), /checking the request… +4s$/);
  t.emit({ type: 'stage', name: 'open', agent: 'Claude' });
  await wait(150);
  assert.match(live(t), /starting Claude… +0s$/, 'the timer started again');
  t.advance(1000);
  t.emit({ type: 'stage', name: 'model', round: 1, agent: 'Claude' });
  t.advance(9000);
  await wait(150);
  assert.match(live(t), /Claude is working… +9s$/);
  t.emit({ type: 'stage', name: 'model', round: 2, agent: 'Claude' });
  await wait(150);
  assert.match(live(t), /Claude is working \(round 2\)… +0s$/);
  t.emit({ type: 'stage', name: 'whatever-new' });
  await wait(100);
  assert.match(live(t), /round 2/, 'an unknown stage name is ignored');
  t.finish(RESULT());
  await wait(100);
  t.input.end(); await t.done;
});

test('ST-6: a non-ACP run says "the AI is working", not a provider name', async () => {
  const t = tty();
  await t.key('hello');
  await t.key('\r', 100);
  t.emit({ type: 'stage', name: 'model', round: 1 });
  await wait(150);
  assert.match(live(t), /the AI is working…/);
  t.finish(RESULT()); await wait(80);
  t.input.end(); await t.done;
});

test('ST-7: a finished step carries its own time, and the turn ends with its time and that tokens are an estimate; /details says where the time went', async () => {
  const t = tty();
  await t.key('hello');
  await t.key('\r', 100);
  t.emit({ type: 'stage', name: 'door' }); t.advance(4700);
  t.emit({ type: 'stage', name: 'open', agent: 'Claude' }); t.advance(600);
  t.emit({ type: 'stage', name: 'model', round: 1, agent: 'Claude' }); t.advance(3000);
  t.emit({ tool: 'file.write', label: 'a.txt', state: 'PENDING' }); t.advance(2100);
  t.emit({ tool: 'file.write', label: 'a.txt', state: 'VERIFIED' });
  t.emit({ type: 'stage', name: 'model', round: 2, agent: 'Claude' }); t.advance(6100);
  t.finish(RESULT());
  await wait(150);
  const text = t.view().join('\n');
  assert.match(text, /├ wrote +a\.txt +2\.1s/);
  assert.match(text, /✓ done {2}16s · about 6,700 tokens/);
  assert.match(text, /context 2%/);
  await t.key('/details'); await t.key('\r', 150);
  assert.match(t.view().join('\n'), /done 16s · door 4\.7s · open 0\.6s · model 9\.1s/, 'where the time went is in /details');
  t.input.end(); await t.done;
});

test('ST-8: the title says working, then done, once per change, and is reset on exit; nothing under SCARLOOP_PLAIN', async () => {
  const t = tty();
  await t.key('hello');
  await t.key('\r', 100);
  await wait(300); // many redraws pass: the title is not rewritten
  t.finish(RESULT()); await wait(100);
  const titles = [...t.raw().matchAll(/\u001b\]0;([^\u0007]*)\u0007/g)].map((m) => m[1]);
  assert.deepEqual(titles, [TITLE.idle, TITLE.working, TITLE.done], 'once per state change');
  t.input.end(); await t.done;
  assert.equal([...t.raw().matchAll(/\u001b\]0;([^\u0007]*)\u0007/g)].at(-1)[1], TITLE.idle, 'reset on exit');
  const quiet = tty({ env: { SCARLOOP_PLAIN: '1' } });
  await quiet.key('hello'); await quiet.key('\r', 100); quiet.finish(RESULT()); await wait(100);
  assert.doesNotMatch(quiet.raw(), /\u001b\]0;/);
  quiet.input.end(); await quiet.done;
});

test('ST-9: an ask turns the title to "needs you" and rings once under bell=asks; never under bell=off; done rings only under asks-and-done after 20 s', async () => {
  const run = async (bell, ms) => {
    const t = tty({ settings: { load: () => ({ bell }) } });
    await t.key('hello'); await t.key('\r', 100);
    t.emit({ type: 'run', cancelToken: 'tok' });
    t.emit({ type: 'ask', id: 'a1', tool: 'file.write', label: 'a.txt' });
    await wait(60);
    const asked = t.raw();
    t.advance(ms);
    t.finish(RESULT()); await wait(100);
    const out = { titles: [...t.raw().matchAll(/\u001b\]0;([^\u0007]*)\u0007/g)].map((m) => m[1]), bells: (t.raw().match(/\u0007/g) ?? []).length - (t.raw().match(/\u001b\]0;[^\u0007]*\u0007/g) ?? []).length, asked: (asked.match(/\u0007/g) ?? []).length - (asked.match(/\u001b\]0;[^\u0007]*\u0007/g) ?? []).length };
    t.input.write('\u0003'); await wait(40); t.input.end(); await t.done;
    return out;
  };
  const off = await run('off', 30_000);
  assert.ok(off.titles.includes(TITLE.asks));
  assert.equal(off.bells, 0, 'bell off: silent');
  const asks = await run('asks', 30_000);
  assert.equal(asks.asked, 1, 'one bell for the ask');
  assert.equal(asks.bells, 1, 'and none when the turn ends under bell=asks');
  const both = await run('asks-and-done', 30_000);
  assert.equal(both.bells, 2, 'the ask, then the end of a turn that ran 20 s or more');
  const quick = await run('asks-and-done', 5_000);
  assert.equal(quick.bells, 1, 'a short turn does not ring at its end');
});

test('ST-10: timers and labels: fmtSecs reads 0s, 59s, 1m 05s, 1h 00m 00s and never goes below 0; step times have one decimal', () => {
  assert.deepEqual([0, 999, 59_999, 65_000, 3_600_000, -5000].map(fmtSecs), ['0s', '0s', '59s', '1m 05s', '1h 00m 00s', '0s']);
  assert.equal(stepSecs(2100), '2.1s');
  assert.equal(timingLine({ totalMs: 14_000, stages: [{ name: 'door', ms: 4700 }, { name: 'open', ms: 600 }, { name: 'model', ms: 3000 }, { name: 'tool', ms: 2100 }, { name: 'model', ms: 6100 }] }), 'done 14s · door 4.7s · open 0.6s · model 9.1s');
  assert.equal(timingLine({ totalMs: 3000, stages: [{ name: 'start', ms: 3000 }] }), 'done 3s', 'an older harness: the whole time only');
});

test('ST-11: the header names the model\'s own provider: acp:claude is never shown as Sarvam', async () => {
  const { headerModelInfo, modelChoices } = await import('../src/providers.mjs');
  const rt = await import('../dist/runtime.mjs');
  const c = modelChoices(rt, { defaultModel: 'acp:claude' });
  assert.equal(headerModelInfo(c), 'Claude Code (your sign-in) · acp:claude');
  assert.doesNotMatch(headerModelInfo(c), /Sarvam/);
  assert.match(headerModelInfo(modelChoices(rt, {})), /^Sarvam · /, 'a Sarvam model keeps its provider\'s label');
});

test('ST-12: /settings bell saves and reads back; anything else is refused', async () => {
  const { applySetting } = await import('../src/providers.mjs');
  const { settingsStore } = await import('../src/compact.mjs');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const store = settingsStore(mkdtempSync(join(tmpdir(), 'bell-')));
  const r = applySetting(['bell', 'asks'], { settings: store, windows: {}, runtime: await import('../dist/runtime.mjs') });
  assert.equal(r.ok, true, r.line);
  assert.equal(store.load().bell, 'asks');
  assert.equal(applySetting(['bell', 'loud'], { settings: store, windows: {}, runtime: {} }).ok, false);
  assert.equal(store.load().bell, 'asks', 'a refused value changes nothing');
});
