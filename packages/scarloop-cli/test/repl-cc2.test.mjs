// in the interactive session (src/repl.mjs): compact output, the streamed answer, one attention line, Esc and Ctrl-C
// cancel, multi-line input, @path mentions, /model and the context indicator. The last test drives the real `scarloop`
// entry (cli.mjs main) against a real harness, so the wiring to the routes is proven, not assumed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { continues, mentionsOf, startRepl } from '../src/repl.mjs';
import { attentionOf, contextLine } from '../src/ui.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const OK = (extra = {}) => ({
  status: 200,
  body: { runId: 'r', state: 'VERIFIED', writable: true, answer: 'Wrote it.\n\nRun record: 1 change confirmed.', error: null,
    runOutcome: { state: 'verified', effects: 1, verified: 1, unverified: 0, notDone: 0 }, readCheck: null,
    toolCalls: [{ tool: 'note.write', state: 'VERIFIED', ruleId: 'local_files.allow_note_write', ruleVersion: 1 }],
    usage: { promptTokens: 1000, completionTokens: 234, totalTokens: 1234 }, budget: { maxTokens: 400_000 }, ...extra },
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function session(runTask, { tty = false, project = null, cancel = null, models = null } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  if (tty) { output.isTTY = true; output.columns = 100; }
  let text = '';
  output.on('data', (c) => { text += c; });
  const calls = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w', project },
    runTask: async (p, onEvent, opts) => { calls.push({ prompt: p, opts: opts ?? {} }); return runTask(p, onEvent, opts); },
    audit: async () => ({ stdout: '' }), cancel, models });
  return { input, calls, text: () => text, type: async (raw, ms = 40) => { input.write(raw); await wait(ms); }, end: async () => { input.end(); await done; } };
}

test('CC2-R1: the answer streams in as it arrives, once, before the run ends; nothing else follows when all is well', async () => {
  let seenBeforeEnd = '';
  const s = session(async (_p, on) => {
    on({ type: 'run', cancelToken: 't' });
    on({ type: 'step', tool: 'note.write', state: 'PENDING', label: 'todo' });
    on({ type: 'step', tool: 'note.write', state: 'VERIFIED', label: 'todo' });
    on({ type: 'text', delta: 'Wrote **it**.\n' });
    on({ type: 'text', delta: 'Second line.\n' });
    await wait(5);
    seenBeforeEnd = s.text();
    return OK();
  });
  await s.type('write a note\n');
  await s.end();
  const out = s.text();
  assert.match(seenBeforeEnd, /\n {2}Wrote it\.\n {2}Second line\.\n/, 'the lines were on screen while the run was still going');
  assert.equal(out.split('Wrote it.').length - 1, 1, 'the answer is not printed again at the end');
  assert.doesNotMatch(out, /Run record|task {3}|checks\n|! /);
  assert.match(out, /1,234 \/ 400,000 tokens \(0%\)/, 'the context indicator');
});

test('CC2-R2: ONE short attention line, only when something needs it, pointing at /details', async () => {
  const bad = OK({ state: 'NO_EFFECTS', runOutcome: null, readCheck: { checked: true, unfounded: 1, missing: 2 } });
  const s = session(async () => bad);
  await s.type('list my notes\n');
  await s.end();
  const lines = s.text().split('\n').filter((l) => l.startsWith('  ! '));
  assert.deepEqual(lines, ['  ! 1 name in the answer was not in what the tools returned · 2 items the tools returned were left out of the answer  (/details)']);
  assert.equal(attentionOf(OK().body), null);
  assert.equal(attentionOf({ ...OK().body, state: 'CANCELLED', error: 'aborted' }), 'cancelled');
  assert.equal(attentionOf({ ...OK().body, state: 'REFUSED', toolCalls: [{ state: 'DENIED', ruleId: 'gateway.SESSION_NOT_FRESH' }] }),
    'refused · some changes were refused: the sign-in was not fresh (see the steps)');
  assert.equal(attentionOf({ ...OK().body, state: 'REFUSED', writable: false }), 'refused');
  assert.equal(contextLine(200_000, 400_000), '200,000 / 400,000 tokens (50%)');
});

test('CC2-R3: Esc during a task sends the run\'s own cancel token; the run ends cancelled and the session goes on', async () => {
  const cancelled = [];
  let release;
  const s = session(async (_p, on) => {
    on({ type: 'run', cancelToken: 'tok-1' });
    await new Promise((r) => { release = r; });
    return OK({ state: 'CANCELLED', endReason: 'cancelled', answer: null, toolCalls: [] });
  }, { tty: true, cancel: async (t) => { cancelled.push(t); release(); return { status: 200, body: { cancelled: true } }; } });
  await s.type('long task\r');
  await s.type('\u001b', 700); // a lone Esc resolves after readline's escape timeout
  assert.deepEqual(cancelled, ['tok-1']);
  assert.match(s.text(), /stopping the task…/);
  assert.match(s.text(), /✗ cancelled {2}1 change, checked · \/details/);
  await s.end();
});

test('CC2-R4: Ctrl-C during a task cancels it too (and does not leave the session); a stop before the token arrives is sent when it does', async () => {
  const cancelled = [];
  let release;
  const stopped = new Promise((r) => { release = r; });
  let sendToken;
  let n = 0;
  const s = session(async (_p, on) => {
    if (++n > 1) return OK();
    await new Promise((r) => { sendToken = r; });
    on({ type: 'run', cancelToken: 'tok-2' });
    await stopped;
    return OK({ state: 'CANCELLED', answer: null, toolCalls: [] });
  }, { tty: true, cancel: async (t) => { cancelled.push(t); release(); return { status: 200, body: {} }; } });
  await s.type('long task\r');
  await s.type('\u0003');
  assert.deepEqual(cancelled, [], 'no token yet');
  sendToken();
  await wait(30);
  assert.deepEqual(cancelled, ['tok-2']);
  await s.type('second\r');
  assert.equal(s.calls.length, 2, 'the session stayed open and took the next task');
  assert.match(s.text(), /✗ cancelled/);
  await s.end();
});

test('CC2-R5: multi-line input: a trailing backslash, Option/Alt+Enter and Shift+Enter (CSI u) continue the same message', async () => {
  assert.equal(continues('a \\'), true);
  assert.equal(continues('a'), false);
  const piped = session(async () => OK());
  await piped.type('first line \\\n');
  await piped.type('second line\n');
  await piped.end();
  assert.deepEqual(piped.calls.map((c) => c.prompt), ['first line \nsecond line']);
  const tty = session(async () => OK(), { tty: true });
  await tty.type('abc\u001b\r');
  await tty.type('def\u001b[13;2u');
  await tty.type('ghi\r');
  await tty.end();
  assert.deepEqual(tty.calls.map((c) => c.prompt), ['abc\ndef\nghi']);
});

test('CC2-R6: @path mentions are sent as attachments only inside a project; an e-mail-like word is not a mention', async () => {
  assert.deepEqual(mentionsOf('explain @src/a.js and @README.md.'), ['src/a.js', 'README.md']);
  assert.deepEqual(mentionsOf('mail me@example.com'), []);
  const s = session(async () => OK(), { project: '/p' });
  await s.type('explain @src/a.js, then @src/a.js again\n');
  await s.end();
  assert.deepEqual(s.calls[0].opts.attach, ['src/a.js']);
  const none = session(async () => OK());
  await none.type('explain @src/a.js\n');
  await none.end();
  assert.equal(none.calls[0].opts.attach, undefined);
});

test('CC2-R7: /model shows the harness\'s models and switches only to one of them', async () => {
  const s = session(async () => OK(), { models: async () => ({ status: 200, body: { models: ['glm5.3', 'sarvam-105b'], default: 'sarvam-105b' } }) });
  await s.type('/model\n');
  await s.type('/model gpt-9\n');
  await s.type('one\n');
  await s.type('/model glm5.3\n');
  await s.type('two\n');
  await s.end();
  const out = s.text();
  assert.match(out, /model sarvam-105b\n {4}glm5\.3\n {2}● sarvam-105b/);
  assert.match(out, /✗ not a model the harness supports: gpt-9/);
  assert.deepEqual(s.calls.map((c) => c.opts.model ?? null), [null, 'glm5.3']);
});

test('CC2-R8 (live path): `scarloop` on a terminal, against the real harness: /model, @file and Esc reach the routes', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'notes.md'), 'ATTACHED-NOTES-TEXT');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const requests = [];
  const chosen = [];
  let n = 0;
  const provider = { name: 's', async chat(req) {
    requests.push(req.messages.map((m) => m.content ?? '').join('\n'));
    n += 1;
    if (n === 1) return { content: 'Summary of the notes.', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
    // Second task: the model "thinks" (ignores the abort), then wants a write that must never land.
    await wait(1500);
    return { content: null, toolCalls: [{ id: 'w', name: 'file.write', args: { path: 'late.txt', content: 'x' } }], wantsTools: true, finishReason: 'tool_calls', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: ({ model }) => { chosen.push(model ?? null); return provider; } }));
  t.after(() => h.stop());
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100;
  let text = '';
  output.on('data', (c) => { text += c; });
  const deps = { ...makeDeps(opts), pretty: { color: false }, terminal: { input, output }, version: 'v' };
  const done = main([], deps);
  await wait(50);
  input.write('/model glm5.3\r'); await wait(100);
  input.write('summarise @notes.md\r'); await wait(400);
  input.write('write late.txt\r'); await wait(150);
  input.write('\u001b'); await wait(2000);
  input.end();
  await done;
  assert.deepEqual(chosen, ['glm5.3', 'glm5.3']);
  assert.match(requests[0], /\[file notes\.md\]\nATTACHED-NOTES-TEXT/);
  assert.match(text, /Summary of the notes\./);
  assert.match(text, /✗ cancelled {2}\/details/);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(join(project, 'late.txt')), false, 'Esc stopped the run before the write');
});
