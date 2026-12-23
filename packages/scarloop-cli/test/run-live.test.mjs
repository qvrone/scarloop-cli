// `scarloop run "<task>"` watched live (2026-12-19; src/run-printer.mjs, cli.mjs agentRunCommand, harness.mjs sdk stream).
// The real CLI command against the real harness with a scripted model (no real model is called), and the printer alone
// on a fake screen.
//
//   RL-G6  in a pipe the live lines carry no cursor control code (no ESC, CR or BEL byte)
//   RL-G7  a live `scarloop run` is still the 'sdk' entry: the same tools as the plain request, never the interactive set
//   RL-G8  against a harness that does not say it keeps the entry (an older one), the run is not streamed at all
//   RL-G9  the pinned view never draws a failed call as done, and what it drew is wiped when the run ends
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { harnessPaths, startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { createRunPrinter, liveKind, RECENT_ROWS } from '../src/run-printer.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { screen } from './screen.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const CONTROL = /[\u001b\r\u0007]/;
const reply = (calls, text = null) => ({ content: text, toolCalls: calls.map(([name, args], n) => ({ id: 'c' + n + '-' + name, name, args })), wantsTools: calls.length > 0,
  finishReason: calls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' });

/** A real harness with a scripted model. `script` is one reply per model round; the last one repeats. */
async function setup(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  let i = 0;
  const provider = { name: 'scripted', async chat() { const r = script[Math.min(i, script.length - 1)]; i += 1; return r; } };
  const offered = [];
  const h = await startHarness({ ...makeDeps({ ...opts, makeProvider: () => provider }), offeredToolsProbe: (o) => offered.push(o) });
  return { h, home, project, opts, offered, restart: () => { i = 0; } };
}
const SCRIPT = [
  reply([['plan.update', { steps: [{ content: 'write the note', status: 'in_progress' }, { content: 'say what was done', status: 'pending' }] }]]),
  reply([['file.write', { path: 'note.txt', content: 'hello\n' }]]),
  reply([['plan.update', { steps: [{ content: 'write the note', status: 'completed' }, { content: 'say what was done', status: 'in_progress' }] }]]),
  reply([], 'Wrote note.txt.'),
];

test('RL-1 + RL-G6: in a pipe `scarloop run` says each step as it happens on the error stream, in plain lines with no control code; standard output is the record, unchanged', async (t) => {
  const c = await setup(SCRIPT);
  t.after(() => c.h.stop());
  const deps = makeDeps(c.opts); // no `pretty`, no `stderrTTY`: a pipe
  const r = await main(['run', 'write a note'], deps);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const live = deps.printed.join('');
  assert.ok(!CONTROL.test(live), 'no ESC, CR or BEL byte in the live lines: ' + JSON.stringify(live.match(/[\u001b\r\u0007].{0,12}/)?.[0] ?? ''));
  const lines = live.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  // plan.update is the model's own list: the harness reports it as READ (a dot), not as a checked change.
  assert.ok(at(/^ {2}· plan\.update +0\/2 done/) >= 0, live);
  assert.ok(at(/^ {6}▸ write the note$/) > at(/· plan\.update +0\/2 done/), 'the plan is printed under its update');
  assert.ok(at(/^ {2}… file\.write +note\.txt +started$/) >= 0, 'a call is said when it starts\n' + live);
  assert.ok(at(/^ {2}✓ file\.write +note\.txt .*read back, matches$/) > at(/file\.write +note\.txt +started$/), 'and when it ends, with what the harness found\n' + live);
  assert.ok(at(/^ {2}· plan\.update +1\/2 done/) > at(/✓ file\.write/), 'in the order it happened');
  assert.ok(at(/^ {2}the AI is working \(round 2\)…$/) >= 0, 'the stage the harness names is a line too');
  assert.equal(readFileSync(join(c.project, 'note.txt'), 'utf8'), 'hello\n', 'the write really landed');
  // Standard output: the same record as before this change (state line, one line per tool call, the answer).
  assert.match(r.stdout, /^run [0-9a-f-]+: VERIFIED\n/);
  assert.match(r.stdout, /\n {2}file\.write VERIFIED by \S+@\S+ read-back \S+\n/);
  assert.match(r.stdout, /\n\nWrote note\.txt\.\n\nRun record: 1 change confirmed\.\n$/);
  assert.ok(!CONTROL.test(r.stdout));
  assert.ok(!/started|read back, matches/.test(r.stdout), 'nothing live leaks into standard output');
});

test('RL-G7: a live `scarloop run` is the sdk entry with exactly the tools the plain request gets; --json is never streamed', async (t) => {
  const c = await setup(SCRIPT);
  t.after(() => c.h.stop());
  const health = await harnessRequest(c.h.socketPath, 'GET', '/v1/health');
  assert.equal(health.body.sdkStream, true, 'this harness says it keeps the sdk entry on a live run');
  const liveDeps = makeDeps(c.opts);
  await main(['run', 'write a note'], liveDeps);
  assert.ok(liveDeps.printed.join('').includes('started'), 'that run was watched live');
  c.restart();
  const jsonDeps = makeDeps(c.opts);
  const j = await main(['run', 'write a note', '--json'], jsonDeps);
  assert.equal(typeof JSON.parse(j.stdout).runId, 'string', 'one JSON object on standard output');
  assert.deepEqual(jsonDeps.printed, [], '--json prints nothing live');
  assert.equal(c.offered.length, 2);
  const [live, plain] = c.offered;
  assert.equal(live.entry, 'sdk', 'the live run is the sdk entry, never the interactive session');
  assert.equal(plain.entry, 'sdk');
  assert.deepEqual(live.tools, plain.tools, 'the same tools offered');
  assert.deepEqual([live.browse, live.unattended, live.driven, live.desktop], [plain.browse, plain.unattended, plain.driven, plain.desktop]);
  // The harness's own side of the rule: an sdk live run takes no session. (In ask mode the body's entry is ignored and
  // the streamed run is the interactive session, as before: test/ask-pairing.test.mjs H2-via.)
  const sess = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'x', cwd: c.project, entry: 'sdk', sessionId: randomUUID() }, () => {});
  assert.equal(sess.status, 400);
  assert.match(sess.body.error, /an sdk run has no session/);
  // And no loop (/autonomous): a loop belongs to a session, so it is refused with or without one.
  const loop = { objective: 'keep the project tidy', gates: ['true'], maxTurns: 1 };
  const auto = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'x', cwd: c.project, entry: 'sdk', mode: 'auto', autonomous: loop }, () => {});
  assert.equal(auto.status, 400);
  // The words too. Without a session the loop's own rule refuses it first; the sdk rule names the loop as well
  // (harness.mjs, "this rule does not lean on that one"), which only decides if the first rule is ever gone.
  assert.match(auto.body.error, /autonomous runs belong to a session/);
  const autoSess = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'x', cwd: c.project, entry: 'sdk', mode: 'auto', sessionId: randomUUID(), autonomous: loop }, () => {});
  assert.equal(autoSess.status, 400);
  assert.match(autoSess.body.error, /an sdk run has no session/);
  assert.equal(c.offered.length, 2, 'none of the refused requests started a run');
});

test('RL-G8: a harness that does not say it keeps the sdk entry on a live run gets the plain request, as before', async (t) => {
  const home = tempHome();
  const socket = harnessPaths(home).socket;
  mkdirSync(join(socket, '..'), { recursive: true });
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/health') return res.end(JSON.stringify({ state: 'READY' })); // an older harness: no sdkStream
      res.end(JSON.stringify({ runId: 'r1', state: 'NO_EFFECTS', toolCalls: [], answer: 'Hello.', error: null }));
    });
  });
  await new Promise((r) => server.listen(socket, r));
  t.after(() => server.close());
  const deps = makeDeps({ home });
  const r = await main(['run', 'say hello'], deps);
  assert.equal(r.code, 0, r.stderr);
  const posts = seen.filter((x) => x.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.stream, undefined, 'not streamed');
  assert.equal(posts[0].body.entry, undefined);
  assert.deepEqual(deps.printed, [], 'nothing live is printed');
  assert.equal(r.stdout, 'run r1: NO_EFFECTS\n\nHello.\n');
});

test('RL-G6b: the pinned view is chosen only for a person on a real terminal who has not asked for plain output', () => {
  const tty = { columns: () => 100, rows: () => 30 };
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: tty, env: {} }), 'pinned');
  assert.equal(liveKind({ pretty: null, stderrTTY: tty, env: {} }), 'plain', 'standard output is a pipe (| tee), or SCARLOOP_PLAIN=1');
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: null, env: {} }), 'plain', 'the error stream is a pipe');
  assert.equal(liveKind({ pretty: { color: false }, stderrTTY: tty, env: { NO_COLOR: '1' } }), 'plain', 'NO_COLOR');
  // NO_COLOR and SCARLOOP_PLAIN are read by liveKind itself, also when the caller says colour is on.
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: tty, env: { NO_COLOR: '1' } }), 'plain', 'NO_COLOR, read here');
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: tty, env: { SCARLOOP_PLAIN: '1' } }), 'plain', 'SCARLOOP_PLAIN=1, read here');
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: tty, env: { NO_COLOR: '' } }), 'pinned', 'an empty NO_COLOR turns nothing off (no-color.org)');
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: tty, env: { CI: 'true' } }), 'plain', 'CI');
  assert.equal(liveKind({ pretty: { color: true }, stderrTTY: tty, env: { TERM: 'dumb' } }), 'plain', 'a dumb terminal');
  assert.equal(liveKind(), 'plain', 'nothing known: plain');
});

/** The pinned printer on a fake 80x24 screen with a hand clock and no real timer. */
function pinnedPrinter() {
  let raw = '';
  let ms = 0;
  const p = createRunPrinter({ write: (t) => { raw += t; }, kind: 'pinned', columns: () => 80, rows: () => 24, clock: () => ms, setInterval: () => ({ unref() {} }), clearInterval: () => {} });
  const plain = (l) => l.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  return { p, advance: (n) => { ms += n; }, view: () => screen(raw.replace(/\n/g, '\r\n'), { cols: 80, rows: 24 }).filter(Boolean).map(plain), raw: () => raw };
}
const step = (tool, state, extra = {}) => ({ type: 'step', tool, state, ...extra });

test('RL-5 + RL-G9: on a terminal the plan, the last finished calls and the running calls are drawn in place; a failed call is never a tick; all of it is wiped at the end', () => {
  const t = pinnedPrinter();
  t.p.onEvent({ type: 'stage', name: 'model', round: 1 });
  assert.match(t.view().at(-1), /^ {2}. the AI is working… +0s$/);
  t.p.onEvent(step('plan.update', 'VERIFIED', { callId: 'p', label: '0/2 done', plan: [{ content: 'write the note', status: 'in_progress' }, { content: 'run the tests', status: 'pending' }] }));
  t.p.onEvent(step('file.write', 'PENDING', { callId: 'a', label: 'note.txt' }));
  t.advance(2000);
  t.p.onEvent(step('shell.run', 'PENDING', { callId: 'b', label: 'npm test' }));
  let v = t.view();
  assert.match(v[0], /^ {2}plan {2}0\/2 done · the AI's own list$/);
  assert.deepEqual(v.slice(1, 3), ['    ▸ write the note', '    ○ run the tests']);
  assert.match(v[3], /^ {2}✓ plan\.update +0\/2 done$/, 'the finished call');
  assert.match(v[4], /^ {2}. file\.write +note\.txt +2s$/);
  assert.match(v[5], /^ {2}. shell\.run +npm test +0s$/);
  assert.equal(v.length, 6, 'drawn once, in place:\n' + v.join('\n'));
  t.p.onEvent(step('file.write', 'FAILED', { callId: 'a', label: 'note.txt', reason: 'disk full' }));
  v = t.view();
  const failed = v.find((l) => /file\.write +note\.txt/.test(l)) ?? '';
  assert.match(failed, /^ {2}✗ file\.write +note\.txt.* failed$/, v.join('\n'));
  assert.ok(!v.some((l) => /✓ file\.write/.test(l)), 'never a tick for the failed call');
  assert.equal(v.filter((l) => /plan {2}0\/2 done/.test(l)).length, 1, 'the plan is on screen once');
  // More finished calls than the area keeps: only the last few stay.
  for (let i = 0; i < RECENT_ROWS + 3; i += 1) t.p.onEvent(step('file.read', 'READ', { callId: 'r' + i, label: 'f' + i + '.txt' }));
  v = t.view();
  assert.equal(v.filter((l) => /file\.read/.test(l)).length, RECENT_ROWS);
  assert.ok(v.some((l) => /f7\.txt/.test(l)) && !v.some((l) => /f0\.txt/.test(l)), 'the newest ones');
  // The run ends while shell.run never reported.
  t.p.end();
  v = t.view();
  assert.deepEqual(v.filter((l) => /file\.read|✗ file\.write|. shell\.run +npm test +\d+s$/.test(l)), [], 'the drawn rows are wiped:\n' + v.join('\n'));
  assert.match(v[0], /^ {2}■ shell\.run +npm test +no result: the run ended before this call reported$/);
  assert.match(v[1], /^ {2}plan {2}0\/2 done when the run ended · the AI's own list$/);
  assert.deepEqual(v.slice(2), ['    ▸ write the note  not finished', '    ○ run the tests']);
});

test('RL-6: the plain printer says a call that never reported, and leaves the answer to the record', () => {
  const out = [];
  const p = createRunPrinter({ write: (t) => out.push(t), kind: 'plain' });
  p.onEvent(step('shell.run', 'PENDING', { callId: 'b', label: 'npm test' }));
  p.onEvent({ type: 'text', delta: 'an answer line\n' });
  p.onEvent(step('file.write', 'DENIED', { callId: 'c', label: 'x.txt', reason: 'outside the project' }));
  p.end();
  const text = out.join('');
  assert.ok(!CONTROL.test(text));
  assert.match(text, /^ {2}… shell\.run +npm test +started$/m);
  assert.match(text, /^ {2}✗ file\.write +x\.txt +refused: outside the project$/m);
  assert.match(text, /^ {2}■ shell\.run +npm test +no result: the run ended before this call reported$/m);
  assert.ok(!/an answer line/.test(text));
  assert.ok(!/✓/.test(text));
});
