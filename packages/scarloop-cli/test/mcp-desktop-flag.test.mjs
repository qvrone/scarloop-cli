// (design 2.2 first paragraph and step 6(b); I41, I45 at unit size).
// `--desktop` on `scarloop drive open "<task>"` and `scarloop mcp --drive "<task>"`: accepted only as the LAST argument,
//    once; it adds desktop:true to POST /v1/drive/open; without it no `desktop` field is sent; a refused open prints
//    the harness's error AND its code.
// The MCP waiting regression (the MEASURED stall of section 1 row 80), with small clocks, against the REAL
//    createDriveMcp and the REAL createDriveBridge: after a step answers {kind:'waiting'} the next tool call posts
//    /v1/drive/next and never re-posts the consumed turn, so no call returns 409 DRIVE_NO_SUCH_TURN.
// No model is called anywhere here: the bridge's provider is the driver (this test), and no harness is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDriveMcp, parseMcpDrive, driveRefusal, DRIVE_STILL_RUNNING } from '../src/mcp-stdio.mjs';
import { createDriveBridge } from '../src/drive.mjs';
import { main } from '../src/cli.mjs';
import { harnessPaths } from '../src/harness.mjs';

const rpc = (handle) => { let n = 0; return (method, params) => handle({ jsonrpc: '2.0', id: ++n, method, params }); };

test('U7c flag: mcp --drive takes --desktop as the last argument only (argv length 3 or 4)', () => {
  assert.deepEqual(parseMcpDrive(['mcp', '--drive', 'press 1']), { task: 'press 1', desktop: false });
  assert.deepEqual(parseMcpDrive(['mcp', '--drive', 'press 1', '--desktop']), { task: 'press 1', desktop: true });
  assert.equal(parseMcpDrive(['mcp', '--drive', 'press 1', '--desktop', 'extra']), null, 'an unknown 5th word is refused');
  assert.equal(parseMcpDrive(['mcp', '--drive', 'press 1', '--desktop', '--desktop']), null, 'twice is refused');
  assert.equal(parseMcpDrive(['mcp', '--drive', '--desktop', 'press 1']), null, 'not last is refused');
  assert.equal(parseMcpDrive(['mcp', '--drive', 'press 1', 'second task']), null, 'a second task is refused');
  assert.equal(parseMcpDrive(['mcp', '--drive', 'press 1', '--other']), null);
  assert.equal(parseMcpDrive(['mcp', '--drive']), null);
});

test('U7c flag: a bad --desktop position on mcp --drive and drive open is a usage error (exit 2), nothing posted', async () => {
  const home = mkdtempSync(join(tmpdir(), 'q7c-'));
  for (const argv of [
    ['mcp', '--drive', 'press 1', '--desktop', 'extra'],
    ['mcp', '--drive', 'press 1', '--desktop', '--desktop'],
    ['drive', 'open', '--desktop', 'press 1'],
    ['drive', 'open', 'press 1', '--desktop', '--desktop'],
    ['drive', 'open', 'press 1', '--desktop', '--mode', 'auto'],
    ['drive', 'open', 'press 1', '--desktop', 'x'],
    ['drive', 'open', 'press 1', '--mode', '--desktop'],
  ]) {
    const r = await main(argv, { scarloopHome: home, cwd: home, mcpStreams: () => { throw new Error('must not serve'); } });
    assert.equal(r.code, 2, argv.join(' ') + ' -> ' + r.stderr);
  }
});

test('U7c flag: createDriveMcp posts desktop:true only when asked, and a refusal names error AND code', async () => {
  for (const desktop of [true, false]) {
    const posts = [];
    const handle = createDriveMcp({ harness: async (m, p, b) => { posts.push({ m, p, b }); return { status: 409, body: { error: 'no `scarloop desktop watch` is attached', code: 'DESKTOP_NO_WATCHER' } }; }, version: 't', task: 'press 1', cwd: '/tmp/x', desktop });
    const r = await rpc(handle)('tools/list', {});
    assert.equal(posts.length, 1);
    assert.equal(posts[0].p, '/v1/drive/open');
    if (desktop) assert.equal(posts[0].b.desktop, true);
    else assert.equal('desktop' in posts[0].b, false, 'without the flag no desktop field is sent');
    assert.match(r.error.message, /no `scarloop desktop watch` is attached/);
    assert.match(r.error.message, /DESKTOP_NO_WATCHER/);
  }
  assert.equal(driveRefusal({ error: 'DRIVE_NO_SUCH_TURN: turn 1 is not waiting' }), 'DRIVE_NO_SUCH_TURN: turn 1 is not waiting');
  assert.equal(driveRefusal({ error: 'x', code: 'C' }), 'x (C)');
  assert.equal(driveRefusal({ code: 'C' }), '(C)');
  assert.equal(driveRefusal({ error: 'C: x', code: 'C' }), 'C: x');
});

// A fake harness on the real socket path: records every body, answers /v1/drive/open with a 409 {error, code}
// when the body carries desktop:true (so the refusal printing is checked too), else 200.
async function fakeHarness(home) {
  const socket = harnessPaths(home).socket;
  mkdirSync(dirname(socket), { recursive: true });
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
      seen.push({ method: req.method, path: req.url, body });
      const refuse = body.desktop === true;
      res.writeHead(refuse ? 409 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(refuse ? { error: 'Accessibility is not granted to the app this runs in', code: 'ACCESSIBILITY_NOT_GRANTED' } : { driveId: 'd1', kind: 'waiting' }));
    });
  });
  await new Promise((r) => server.listen(socket, r));
  return { seen, close: () => new Promise((r) => server.close(r)) };
}

test('U7c flag: scarloop drive open "<task>" --desktop posts desktop:true; a refused open prints error and code', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'q7c-'));
  const h = await fakeHarness(home);
  t.after(() => h.close());
  const plainOpen = await main(['drive', 'open', 'press 1'], { scarloopHome: home, cwd: home });
  assert.equal(plainOpen.code, 0, plainOpen.stderr);
  assert.equal('desktop' in h.seen[0].body, false, 'without the flag no desktop field is sent');
  const withFlags = await main(['drive', 'open', 'press 1', '--mode', 'read', '--desktop'], { scarloopHome: home, cwd: home });
  assert.equal(h.seen[1].path, '/v1/drive/open');
  assert.equal(h.seen[1].body.desktop, true);
  assert.equal(h.seen[1].body.mode, 'read');
  assert.equal(h.seen[1].body.prompt, 'press 1');
  assert.notEqual(withFlags.code, 0);
  assert.match(withFlags.stderr, /Accessibility is not granted/);
  assert.match(withFlags.stderr, /ACCESSIBILITY_NOT_GRANTED/);
  const bare = await main(['drive', 'open', 'press 1', '--desktop'], { scarloopHome: home, cwd: home });
  assert.equal(h.seen[2].body.desktop, true);
  assert.match(bare.stderr, /ACCESSIBILITY_NOT_GRANTED/);
});

// The routes the harness puts around the bridge (harness.mjs drive-open, drive-step, drive-next), with the same
// semantics: open and next wait on bridge.next; step answers the turn (a throw is 409 {error}) and then waits on
// bridge.next for the step wait. Small clocks: the step wait is 40 ms on the injected clock, and the route advances
// that clock by the whole wait as soon as bridge.next has taken its deadline, so the wait ends on its next wake-up
// (the bridge's own 40 ms timer) whatever Date.now says.
function routes(bridge, clock, { stepWaitMs = 40 } = {}) {
  const posts = [];
  const wait = (ms) => { const p = bridge.next(ms); clock.advance(ms); return p; };
  const harness = async (method, path, body) => {
    posts.push({ path, body });
    if (path === '/v1/drive/open') return { status: 200, body: { driveId: 'd1', ...(await wait(1000)) } };
    if (path === '/v1/drive/next') return { status: 200, body: await wait(stepWaitMs) };
    if (path === '/v1/drive/step') {
      try { bridge.answer(Number(body.turn), { calls: body.calls ?? [], text: body.text ?? null }); } catch (e) { return { status: 409, body: { error: String(e.message) } }; }
      return { status: 200, body: await wait(stepWaitMs) };
    }
    return { status: 404, body: { error: 'no route' } };
  };
  return { harness, posts };
}

// Every bridge timer is unref'd (drive.mjs), and while the run waits for the person's yes nothing else holds the event
// loop, so without this the loop empties during call 1's step wait and node:test CANCELS the test ('Promise resolution
// is still pending but the event loop has already resolved'). The real harness's HTTP server is what holds the loop in
// production; this ref'd interval plays that part. With it a real hang runs into the per-test timeout and is a FAIL,
// never a silent cancel.
test('U7c waiting regression (I45 unit size): a slow yes does not stall the MCP driver; the consumed turn is never re-posted', { timeout: 15000 }, async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  let calls = 0;
  const makeProvider = () => { calls += 1; throw new Error('SCARLOOP_MODEL_FORBIDDEN'); };
  let clockMs = 1_000_000;
  const clock = { now: () => clockMs, advance: (ms) => { clockMs += ms; } };
  const bridge = createDriveBridge({ idleMs: 5000, now: clock.now });
  const tools = [{ name: 'computer_use.act', description: 'press one allowed control', parameters: { type: 'object' } }];
  let giveYes;
  const personYes = new Promise((r) => { giveYes = r; });
  // The run: its model is the bridge. Turn 1 proposes an act; the act waits for the person (longer than the step
  // wait); turn 2 is the final answer.
  const run = (async () => {
    const r1 = await bridge.provider.chat({ messages: [{ role: 'user', content: 'press 1 in Calculator' }], tools });
    assert.equal(r1.toolCalls[0].name, 'computer_use.act');
    await personYes;
    const r2 = await bridge.provider.chat({ messages: [{ role: 'user', content: 'press 1' }, { role: 'assistant', content: '' }, { role: 'tool', name: 'computer_use.act', content: 'pressed' }], tools });
    bridge.end({ status: 200, body: { state: 'VERIFIED', answer: r2.content } });
  })();
  run.catch(() => {}); // a failure inside the run is reported by the `await run` below, not as an unhandled rejection
  const { harness, posts } = routes(bridge, clock);
  const stepPostsOf = (turn) => posts.filter((p) => p.path === '/v1/drive/step' && p.body.turn === turn).length;
  const call = rpc(createDriveMcp({ harness, version: 't', task: 'press 1 in Calculator', cwd: '/tmp/x', desktop: true }));
  const texts = [];
  const list = await call('tools/list', {});
  assert.ok(list.result.tools.some((x) => x.name === 'computer_use__act'));

  // Call 1: the act is posted for turn 1; the person has not answered within the step wait: "Still running".
  const c1 = await call('tools/call', { name: 'computer_use__act', arguments: { app: 'Calculator' } });
  texts.push(c1.result.content[0].text);
  assert.equal(c1.result.content[0].text, DRIVE_STILL_RUNNING);
  const stepsBefore = posts.filter((p) => p.path === '/v1/drive/step').length;

  // Call 2 (still no yes): it only waits. It must post /v1/drive/next, not the consumed turn 1.
  assert.equal(stepPostsOf(1), 1, 'call 1 posted turn 1 once');
  const c2 = await call('tools/call', { name: 'run_finish', arguments: { answer: 'done' } });
  texts.push(c2.result.content[0].text);
  assert.doesNotMatch(c2.result.content[0].text, /DRIVE_NO_SUCH_TURN|refused by the harness \(409\)/, 'call 2 is not a 409 for the consumed turn');
  assert.equal(c2.result.isError, undefined, 'call 2 is not an error');
  assert.equal(posts.at(-1).path, '/v1/drive/next', 'call 2 posts /v1/drive/next');
  assert.equal(stepPostsOf(1), 1, 'the consumed turn 1 is never re-posted');
  assert.equal(posts.filter((p) => p.path === '/v1/drive/step').length, stepsBefore, 'no drive-step for the consumed turn');
  assert.equal(c2.result.content[0].text, DRIVE_STILL_RUNNING, 'with no yes yet, call 2 only waits again');

  // The person answers late; the run asks its model again (turn 2).
  giveYes();
  let c3 = await call('tools/call', { name: 'run_finish', arguments: { answer: 'done' } });
  texts.push(c3.result.content[0].text);
  for (let i = 0; i < 20 && c3.result.content[0].text === DRIVE_STILL_RUNNING; i++) {
    c3 = await call('tools/call', { name: 'run_finish', arguments: { answer: 'done' } });
    texts.push(c3.result.content[0].text);
  }
  assert.match(c3.result.content[0].text, /result of computer_use\.act/, 'the next call returns the new turn');

  // run_finish on turn 2 is accepted and the run ends.
  const fin = await call('tools/call', { name: 'run_finish', arguments: { answer: 'Pressed 1.' } });
  texts.push(fin.result.content[0].text);
  assert.match(fin.result.content[0].text, /The run has ended/);
  await run;

  for (const text of texts) assert.doesNotMatch(text,/DRIVE_NO_SUCH_TURN|refused by the harness \(409\)/);
  const stepTurns = posts.filter((p) => p.path === '/v1/drive/step').map((p) => p.body.turn);
  assert.deepEqual(stepTurns, [1, 2], 'each turn is posted once');
  assert.equal(calls, 0, 'no model was called');
  void makeProvider;
});
