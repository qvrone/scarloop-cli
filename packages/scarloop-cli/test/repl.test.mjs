// The interactive session (src/repl.mjs), driven through in-memory streams.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { promptWithContext, startRepl, CONTEXT_TURNS } from '../src/repl.mjs';

const RESULT = (answer) => ({
  status: 200,
  body: { runId: 'r', state: 'VERIFIED', writable: true, answer, error: null,
    runOutcome: { state: 'verified', effects: 1, verified: 1, unverified: 0, notDone: 0 }, readCheck: null,
    toolCalls: [{ tool: 'note.write', state: 'VERIFIED', ruleId: 'local_files.allow_note_write', ruleVersion: 1 }] },
});

function session(runTask, audit = async () => ({ stdout: 'audit: 3 line(s), all signed', stderr: '' })) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const prompts = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam' },
    runTask: async (p, onStep) => { prompts.push(p); return runTask(p, onStep); }, audit });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 30)); };
  return { type, end: async () => { input.end(); await done; }, text: () => text, prompts };
}

test('R-1: the session greets, runs each typed task through the harness, shows steps compactly, the full view behind /details, and waits again', async () => {
  const s = session(async () => RESULT('Wrote it.'));
  await s.type('write a note named todo with milk');
  await s.type('now add eggs');
  const compact = s.text();
  await s.type('/details');
  await s.end();
  const out = s.text();
  // The header: the name, version, model and workspace; the logo only on a terminal (logo.test.mjs).
  assert.match(out, /\n {2}Scarloop 0\.2\.0\n/);
  assert.match(out, /workspace ws-1/);
  assert.equal(s.prompts.length, 2);
  // One line per step and the answer; no box, and no checks line when every check passed.
  assert.match(compact, /\n {2}✓ note\.write written, read back, matches\n\n {2}Wrote it\.\n/);
  assert.doesNotMatch(compact, /task {3}write a note|checks\n|! /);
  // The full view of the last task is behind /details: task, every step with its rule, every check.
  const details = out.slice(compact.length);
  assert.match(details, /task {3}now add eggs/);
  assert.match(details, /1 {2}✓ note\.write +written, read back, matches +rule local_files\.allow_note_write@1/);
  assert.match(details, /✓ 1 change confirmed by reading it back/);
  assert.equal((out.match(/› /g) ?? []).length >= 3, true, 'a prompt after the banner and after each task');
  assert.match(out, /bye/);
});

test('R-2: earlier messages (yours only, the last few) travel with the next task; the AI\'s answers never do', async () => {
  const s = session(async () => RESULT('SECRET-ANSWER-TEXT'));
  for (const t of ['one', 'two', 'three', 'four']) await s.type(t);
  await s.end();
  assert.equal(s.prompts[0], 'one');
  assert.match(s.prompts[3], /Earlier in this session I asked:\n- one\n- two\n- three\n\nNow: four/);
  for (const p of s.prompts) assert.doesNotMatch(p, /SECRET-ANSWER-TEXT/);
  assert.equal(promptWithContext(['a', 'b', 'c', 'd', 'e'], 'f').split('\n- ').length - 1, CONTEXT_TURNS);
});

test('R-3: slash commands: /help lists them, /audit runs the check, unknown is refused, /exit leaves; none is sent as a task', async () => {
  const s = session(async () => RESULT('x'));
  await s.type('/help');
  await s.type('/audit');
  await s.type('/nope');
  await s.type('/exit');
  await s.end();
  const out = s.text();
  assert.match(out, /commands\n {2}\/help/);
  assert.match(out, /audit: 3 line\(s\), all signed/);
  assert.match(out, /unknown command; \/help lists them/);
  assert.equal(s.prompts.length, 0);
});

test('R-4: harness not running or refusing is said plainly, and the session stays open', async () => {
  let n = 0;
  const s = session(async () => (n++ === 0 ? { status: 0, body: {} } : { status: 403, body: { error: 'no\u001b[31m' } }));
  await s.type('first');
  await s.type('second');
  await s.end();
  const out = s.text();
  assert.match(out, /Scarloop is not running on this computer\. Start it with: scarloop start/);
  assert.match(out, /refused \(403\): no\[31m/);
  assert.doesNotMatch(out, /\u001b\[31m/);
});

test('R-5: steps print live, as they land, before the answer, and are not printed twice', async () => {
  const s = session(async (p, onStep) => {
    onStep({ type: 'step', tool: 'file.write', state: 'PENDING', label: 'src/a.js' });
    onStep({ type: 'step', tool: 'file.write', state: 'VERIFIED', label: 'src/a.js' });
    onStep({ type: 'step', tool: 'shell.run', state: 'DENIED', label: 'curl x', reason: 'network: curl reaches the network' });
    return RESULT('ok');
  });
  await s.type('do it');
  await s.end();
  const out = s.text();
  const live = out.indexOf('✓ file.write');
  assert.ok(live > 0, out);
  assert.ok(live < out.indexOf('  ok\n'), 'the live line comes before the answer');
  assert.match(out, /✗ shell\.run +curl x {2}refused: network/);
  // Steps came live, so the end of the run does not list the result's steps again.
  assert.doesNotMatch(out, /✓ note\.write/);
});

test('R-6: sessions are saved per task, listed newest first, and a resumed session brings its earlier messages and tokens back', async () => {
  const { mkdtempSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { sessionStore } = await import('../src/sessions.mjs');
  const home = mkdtempSync(join(tmpdir(), 'scarloop-sess-'));
  const store = sessionStore(home);
  const id = store.create();
  const withUsage = (answer, total) => { const r = RESULT(answer); r.body.usage = { promptTokens: 1, completionTokens: 1, totalTokens: total }; return r; };
  // Session one: two tasks, saved as they finish.
  let n = 0;
  const one = (() => {
    const input = new PassThrough(); const output = new PassThrough(); let text = ''; output.on('data', (c) => { text += c; });
    const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w' }, runTask: async () => withUsage('ok', 100 * ++n), audit: async () => ({ stdout: '' }),
      session: { id, turns: [], save: (t) => store.append(id, t) } });
    return { input, done, text: () => text };
  })();
  for (const l of ['first task', 'second task']) { one.input.write(l + '\n'); await new Promise((r) => setTimeout(r, 30)); }
  one.input.end(); await one.done;
  assert.equal(store.load(id).length, 2);
  assert.equal(statSync(join(home, 'sessions', id + '.jsonl')).mode & 0o777, 0o600);
  assert.deepEqual(store.list().map((x) => [x.id, x.turns, x.tokens, x.first]), [[id, 2, 300, 'first task']]);
  // Resume it: history and /cost include the earlier turns; the next task carries them as context.
  const prompts = [];
  const input = new PassThrough(); const output = new PassThrough(); let text = ''; output.on('data', (c) => { text += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w' }, runTask: async (p) => { prompts.push(p); return withUsage('ok', 5); }, audit: async () => ({ stdout: '' }),
    session: { id, turns: store.load(id), save: (t) => store.append(id, t) } });
  for (const l of ['/history', '/cost', 'third task']) { input.write(l + '\n'); await new Promise((r) => setTimeout(r, 30)); }
  input.end(); await done;
  assert.match(text, /resumed: 2 earlier tasks, last: second task/);
  assert.match(text, / 1 {2}✓ first task\n {3}2 {2}✓ second task/);
  assert.match(text, /300 tokens in 2 tasks/);
  assert.match(prompts[0], /- first task\n- second task\n\nNow: third task/);
  assert.equal(store.load(id).length, 3);
  assert.throws(() => store.load('../../etc/passwd'), /not a session id/);
});
