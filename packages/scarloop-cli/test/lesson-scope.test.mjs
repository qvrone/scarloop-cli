// Swarm decisions 17 and 19 (2026-12-21): lessons are keyed by project, with a small global list the person keeps by
// hand; automatic lessons (the failure learner's) sit in their own slot and never push out a lesson kept with /refine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { lessonStore, realLessons, refine } from '../src/refine.mjs';
import { ALL_FORMS } from './lesson-forms.mjs';
import { MAX_AUTO_LESSONS, MAX_GLOBAL_LESSONS, MAX_KEPT_LESSONS, lessonAppliesTo, trimLessons } from '../src/lesson-scope.mjs';
import { settingsStore } from '../src/compact.mjs';
import { startRepl } from '../src/repl.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const BAD = { task: 'fetch the page', runId: 'r1', state: 'REFUSED', steps: [{ tool: 'shell.run', state: 'DENIED', reason: 'network' }], readCheck: null };
const better = async () => ({ runId: 'x', state: 'NO_EFFECTS', toolCalls: [{ tool: 'web.read', state: 'READ' }] });
const lessonText = (n) => `Read the file with file.read before editing it, case ${n}.`;
const dirs = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-ls-')));
  const a = join(root, 'a');
  const b = join(root, 'b');
  for (const d of [a, b]) { mkdirSync(d); writeFileSync(join(d, 'x.txt'), 'x'); }
  return { root, a, b };
};

test('LS-1 (decision 17): a lesson /refine keeps in project A carries A; runs in A read it, runs in B and runs with no project do not', async () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-ls-h-'));
  const { a, b } = dirs();
  const store = lessonStore(home);
  const out = await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: lessonText(1), because: [1] }] }), replay: better, store, project: a, home });
  assert.equal(out.kept.length, 1);
  const all = store.load();
  assert.equal(all[0].project, a, 'read back from lessons.json: the lesson is keyed by its project');
  assert.deepEqual(realLessons(all, a).map((l) => l.text), [lessonText(1)]);
  assert.deepEqual(realLessons(all, b), []);
  assert.deepEqual(realLessons(all, null), []);
  // Without a project argument realLessons is unchanged (practice and older callers).
  assert.equal(realLessons(all).length, 1);
  // A lesson kept before lessons had a project, and a global one, reach every run.
  store.add({ text: 'old lesson', at: 'x' });
  store.add({ text: 'global lesson', project: b, global: true, at: 'x' });
  assert.deepEqual(realLessons(store.load(), b).map((l) => l.text), ['old lesson', 'global lesson']);
  assert.deepEqual(realLessons(store.load(), null).map((l) => l.text), ['old lesson', 'global lesson']);
  // The same text may be learned again in another project (the "already a lesson" check reads this project's lessons).
  const again = await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: lessonText(1), because: [1] }] }), replay: better, store, project: b, home });
  assert.equal(again.kept.length, 1);
  const inA = await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: lessonText(1), because: [1] }] }), replay: better, store, project: a, home });
  assert.equal(inA.kept.length, 0);
  assert.match(inA.refused[0].why, /already a lesson/);
  // A practice lesson never gets a project (its folder is a throw-away copy).
  const ph = mkdtempSync(join(tmpdir(), 'scarloop-ls-p-'));
  const ps = lessonStore(ph);
  await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: lessonText(2), because: [1] }] }), replay: better, store: ps, project: a, home, origin: 'practice' });
  assert.equal(ps.load()[0].project, undefined);
  assert.equal(lessonAppliesTo({ text: 't', project: a }, a + '-other'), false, 'exact folder, never a prefix');
});

test('LS-2 (decision 17): the global list is kept by hand: /lessons global N and local N, at most MAX_GLOBAL_LESSONS, a snapshot first, read back', async () => {
  const home = tempHome();
  const { a } = dirs();
  const store = lessonStore(home);
  for (let n = 1; n <= MAX_GLOBAL_LESSONS + 1; n++) store.add({ text: lessonText(n), project: a, at: 'x' });
  store.add({ text: 'practice only', origin: 'practice', at: 'x' });
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 't', workspace: 'ws', model: 'm' }, session: null, settings: settingsStore(home), lessons: store,
    runTask: async () => ({ status: 200, body: { state: 'VERIFIED', answer: 'x', toolCalls: [] } }), audit: async () => ({ stdout: '', stderr: '' }) });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 40)); };
  for (let n = 1; n <= MAX_GLOBAL_LESSONS; n++) await type('/lessons global ' + n);
  await type('/lessons global ' + (MAX_GLOBAL_LESSONS + 1));
  await type('/lessons global ' + (MAX_GLOBAL_LESSONS + 2));
  await type('/lessons local 1');
  await type('/lessons local 1');
  await type('/lessons global ' + (MAX_GLOBAL_LESSONS + 1));
  await type('/lessons');
  input.end();
  await done;
  assert.match(text, /lesson 1 is now global: every project reads it/);
  assert.match(text, new RegExp(`✗ the global list holds at most ${MAX_GLOBAL_LESSONS} lessons`));
  assert.match(text, /✗ a practice lesson steers practice only, so it cannot be global/);
  assert.match(text, /lesson 1 is back in its own project/);
  assert.match(text, /✗ lesson 1 is not global/);
  assert.match(text, new RegExp(`1 {2}${lessonText(1).replace(/[.]/g, '\\.')} {2}\\(problems undefined → undefined, proven by 1 replays; project ${a.replace(/[/.]/g, '\\$&')}\\)`));
  assert.match(text, / 2 {2}.*; global\)/);
  const back = store.load();
  assert.equal(back.filter((l) => l.global === true).length, MAX_GLOBAL_LESSONS);
  assert.equal(back[0].global, undefined);
  assert.equal(back[MAX_GLOBAL_LESSONS].global, true, 'after local 1 there was room for lesson 11');
  assert.deepEqual(store.snapshots().slice(0, 2).map((x) => x.why), ['before /lessons global ' + (MAX_GLOBAL_LESSONS + 1), 'before /lessons local 1']);
});

test('LS-3 (decision 19): automatic lessons have their own slot: they never push out lessons kept with /refine, and each slot trims on its own', async () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-ls-t-'));
  const { a, b } = dirs();
  const store = lessonStore(home);
  for (let n = 1; n <= MAX_KEPT_LESSONS; n++) store.add({ text: 'kept ' + n, project: a, at: 'x' });
  for (let n = 1; n <= MAX_AUTO_LESSONS + 5; n++) store.add({ form: ALL_FORMS[n], project: a, origin: 'failure', at: 'x' });
  let all = store.load();
  assert.equal(all.filter((l) => l.origin !== 'failure').length, MAX_KEPT_LESSONS, 'every lesson kept with /refine is still there');
  assert.deepEqual(all.filter((l) => l.origin === 'failure').map((l) => l.form), Array.from({ length: MAX_AUTO_LESSONS }, (_, i) => ALL_FORMS[i + 6]), 'the oldest automatic lessons went');
  // One more kept lesson pushes out the oldest KEPT one only.
  store.add({ text: 'kept 21', project: a, at: 'x' });
  all = store.load();
  assert.equal(all.some((l) => l.text === 'kept 1'), false);
  assert.equal(all.filter((l) => l.origin === 'failure').length, MAX_AUTO_LESSONS);
  // Slots are per project: project B's lessons never push out A's.
  for (let n = 1; n <= MAX_AUTO_LESSONS; n++) store.add({ form: ALL_FORMS[n], project: b, origin: 'failure', at: 'x' });
  all = store.load();
  assert.equal(all.filter((l) => l.project === a).length, MAX_KEPT_LESSONS + MAX_AUTO_LESSONS);
  // The same trim on a rollback, and the order of the list is kept.
  const list = [{ text: 'k', project: a }, ...Array.from({ length: MAX_AUTO_LESSONS + 1 }, (_, i) => ({ text: 'f' + i, project: a, origin: 'failure' }))];
  assert.deepEqual(trimLessons(list).map((l) => l.text), ['k', ...Array.from({ length: MAX_AUTO_LESSONS }, (_, i) => 'f' + (i + 1))]);
});

test('LS-4 (decision 17, through the harness): a lesson kept in project A reaches a run in A and never a run in project B', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-lsu-')));
  const a = join(userHome, 'a');
  const b = join(userHome, 'b');
  for (const d of [a, b]) { mkdirSync(d); writeFileSync(join(d, 'x.txt'), 'x'); }
  const calls = [];
  const provider = { name: 's', async chat(req) { calls.push(JSON.stringify(req.messages)); return { content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' }; } };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: a, homeDir: userHome,
    sandboxBinary: fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url)), makeProvider: () => provider };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  lessonStore(home).add({ text: 'LESSON-OF-A prefer small diffs here', project: a, at: 'x' });
  lessonStore(home).add({ text: 'LESSON-GLOBAL read before you write', project: b, global: true, at: 'x' });
  const h = await startHarness({ ...makeDeps(opts), learnFailures: 'off' });
  t.after(() => h.stop());
  await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'say ok', cwd: b }, 60_000);
  const inB = calls.at(-1);
  assert.doesNotMatch(inB, /LESSON-OF-A/, 'a run in project B is not steered by project A');
  assert.match(inB, /LESSON-GLOBAL/);
  await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'say ok', cwd: a }, 60_000);
  assert.match(calls.at(-1), /Lessons learned from earlier runs[\s\S]*LESSON-OF-A/);
  assert.match(calls.at(-1), /LESSON-GLOBAL/);
});
