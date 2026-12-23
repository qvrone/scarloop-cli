// front door, part 2: who gets the door, the switch, the REPL, what a person SEES. Real harness, scripted model.
// Written before the code: each test below fails on today's harness (no door), and its positive half is what fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import {
  CODE_GOAL, CODE_TASK, DOOR_SYSTEM_START, DOOR_TOKENS, M1, M1_GOAL, M2, M2_GOAL, TALK_GOAL, doorSetup, makeDeps, main, reply, replSession, scriptedModel, until, join, existsSync, writeFileSync,
} from './front-helpers.mjs';
import { NoModelKey } from '../src/providers.mjs';

const unique = (base, n) => base + ' (' + n + ')';
const INVALID = 'this is prose, not a goal';
const HARNESS_SRC = readFileSync(new URL('../src/harness.mjs', import.meta.url), 'utf8');

function verdictOf(r, want, label) {
  assert.equal(r.status, 200, label + ': ' + JSON.stringify(r.body).slice(0, 200));
  assert.ok(r.body.front, label + ': body.front is missing (the door did not run on this route)');
  assert.equal(r.body.front.verdict, want, label + ': ' + JSON.stringify(r.body.front));
  assert.notEqual(r.body.front.why, 'fault', label + ': the door fell open with a fault');
}

// ---------------------------------------------------------------------------------------------------------------
// I9 / RF-1: every caller of the agent-run path gets the door, ON by default; the others never do.
test('I9 T6 RF-1 RF-17: with a bare harness (no setting, no env, no deps.frontDoor) EVERY caller gets the door and the scripted verdict, on both routes', async (t) => {
  const callers = [
    ['REPL turn 1 (stream, task set)', (c, p) => c.stream(p, { task: p })],
    ['REPL turn 2 (stream, context in the prompt)', (c, p) => c.stream('Earlier in this session I asked:\n- some earlier message about files\n\nNow: ' + p, { task: p })],
    ['SDK stream (no task)', (c, p) => c.stream(p)],
    ['VS Code panel (stream, a selection path)', (c, p) => c.stream(p, { selectionTask: 'src/a.js:3-9', mode: 'auto' })],
    ['SDK non-stream (no signal reaches the run)', (c, p) => c.post(p)],
    ['scarloop run (non-stream)', async (c, p) => { const r = await c.cli(p); return { status: r.code === 0 || r.body ? 200 : 0, body: r.body }; }],
  ];
  const c = await doorSetup({ frontDoor: 'bare', door: callers.flatMap(() => [M1_GOAL]).concat(callers.flatMap(() => [CODE_GOAL])) });
  t.after(() => c.stop());
  for (const [i, [label, call]] of callers.entries()) {
    const before = c.model.doors().length;
    const r = await call(c, unique(M1, 'caller ' + i));
    verdictOf(r, 'cannot', label);
    assert.equal(r.body.state, 'REFUSED', label);
    assert.equal(c.model.doors().length, before + 1, label + ': exactly one door call');
  }
  for (const [i, [label, call]] of callers.entries()) {
    const before = c.model.doors().length;
    const r = await call(c, unique(CODE_TASK, 'caller ' + i));
    verdictOf(r, 'plan', label + ' (code task)');
    assert.deepEqual([...r.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md'], label);
    assert.equal(c.model.doors().length, before + 1, label + ': exactly one door call');
  }
  assert.ok(!c.events().some((e) => e.why === 'fault'), 'no events line records a fault');
});

test('I9 T6 RF-1: drive makes no door call (its model is the driver), while a normal run on the same harness does; a census pins the call sites', async (t) => {
  const c = await doorSetup({ frontDoor: 'bare', door: [CODE_GOAL, CODE_GOAL] });
  t.after(() => c.stop());
  // positive control: an ordinary run on this harness gets the door.
  verdictOf(await c.stream(CODE_TASK, { task: CODE_TASK }), 'plan', 'control');
  const cli = async (...args) => { const r = await main(['drive', ...args], makeDeps(c.opts)); const j = r.stdout ? JSON.parse(r.stdout) : null; return j && { ...j, body: j }; };
  const open = await cli('open', unique(M1, 'drive'));
  assert.ok(open?.driveId, 'a driven run opened');
  assert.doesNotMatch(String(open.view), new RegExp(DOOR_SYSTEM_START.slice(0, 30)), 'the driver was handed a door request (it takes a driver turn)');
  const end = await cli('say', open.driveId, String(open.turn), 'done');
  assert.equal(end.body.result.body.front, undefined, 'a driven run carries no front field');
  assert.equal(c.model.doors().length, 1, 'only the control run called the door');
  // Census: the door is wired by `entry`. Three agentRun( call sites pass it: the stream route ('interactive'), the
  // non-stream route ('sdk') and, since 2026-12-19, the live sdk run ('sdk': `scarloop run` watched live). The stream
  // route may take exactly one entry from the body, 'acp-server', and is 'interactive' otherwise.
  const sites = HARNESS_SRC.split('\n').filter((l) => /\bagentRun\(/.test(l) && !/function agentRun\(/.test(l));
  const ENTRY = /entry:\s*(?:body\.entry === 'acp-server' \? 'acp-server' : )?['"](\w+)['"]/;
  const withEntry = sites.filter((l) => /entry:\s*/.test(l));
  assert.deepEqual(withEntry.map((l) => ENTRY.exec(l)?.[1] ?? 'unrecognised: ' + l.trim().slice(0, 200)).sort(), ['interactive', 'sdk', 'sdk'], 'the stream route, the non-stream route and the live sdk run, and only those, name an entry');
  const fromBody = withEntry.filter((l) => /body\.entry/.test(l));
  assert.equal(fromBody.length, 1, 'only the stream route reads an entry from the body');
  assert.match(fromBody[0], /entry: body\.entry === 'acp-server' \? 'acp-server' : 'interactive'/, 'and only the value acp-server is taken from it');
  // 2026-12-19, the live sdk run: one more line reads the body's entry, the one that picks that run, and it is this line
  // exactly (never in ask mode: a streamed ask stays the interactive session). Its run has the non-stream route's
  // options plus the stop signal, and nothing else.
  const reads = HARNESS_SRC.split('\n').filter((l) => /body\.entry/.test(l));
  assert.equal(reads.length, 2, 'the body\'s entry is read on two lines: the stream call site and the line that picks the live sdk run');
  assert.ok(reads.some((l) => l.trim() === "const sdkStream = route === 'agent' && body.stream === true && body.entry === 'sdk' && mode !== 'ask';"), 'the live sdk run is picked by exactly this line');
  const optionsOf = (l) => /agentRun\(body\.prompt, cwd, undefined, priorRunIds, (\{ .*?\.\.\.\(command \? \{ command \} : \{\}\) \})\)/.exec(l ?? '')?.[1];
  const sdkSites = withEntry.filter((l) => /entry: 'sdk'/.test(l));
  const liveOptions = optionsOf(sdkSites.find((l) => /if \(sdkStream\)/.test(l)));
  const plainOptions = optionsOf(sdkSites.find((l) => !/if \(sdkStream\)/.test(l)));
  assert.equal(typeof liveOptions, 'string', 'the live sdk call site was found');
  assert.equal(typeof plainOptions, 'string', 'the non-stream call site was found');
  assert.equal(liveOptions, plainOptions.replace('{ ', '{ signal: controller.signal, '), 'the live sdk run has the non-stream route\'s options plus the stop signal');
  assert.ok(sites.length >= 7, 'the census sees every call site (' + sites.length + ')');
});

// ---------------------------------------------------------------------------------------------------------------
// I18 / RF-2 / RF-7: the persisted switch.
test('I18 T6 RF-2 RF-7: `scarloop settings front-door off|on` flips a RUNNING harness for every client on the next request; garbage is ignored; the save is read back', async (t) => {
  const c = await doorSetup({ frontDoor: 'bare', door: Array(20).fill(M1_GOAL) });
  t.after(() => c.stop());
  const settings = (...w) => main(['settings', ...w], makeDeps(c.opts));
  const everyClient = async (tag) => {
    const n0 = c.model.doors().length;
    const out = [];
    out.push(await c.stream(unique(M1, tag + ' repl'), { task: unique(M1, tag + ' repl') }));
    out.push(await c.stream(unique(M1, tag + ' sdk stream')));
    out.push(await c.post(unique(M1, tag + ' sdk')));
    const cli = await c.cli(unique(M1, tag + ' cli'));
    out.push({ status: 200, body: cli.body });
    return { calls: c.model.doors().length - n0, out };
  };
  const off = await settings('front-door', 'off');
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /read back confirmed/, 'the save has its read-back');
  assert.equal(JSON.parse(readFileSync(join(c.home, 'settings.json'), 'utf8')).frontDoor, 'off');
  const a = await everyClient('off');
  assert.equal(a.calls, 0, 'off: 0 door calls for the REPL, SDK stream, SDK non-stream and scarloop run');
  for (const r of a.out) { assert.equal(r.body.front?.verdict, 'skip'); assert.equal(r.body.front?.why, 'switch_off'); }
  const on = await settings('front-door', 'on');
  assert.match(on.stdout, /read back confirmed/);
  const b = await everyClient('on');
  assert.equal(b.calls, 4, 'on again: one door call for each of the four clients, with no restart');
  // A garbage value is ignored (the default is on).
  writeFileSync(join(c.home, 'settings.json'), JSON.stringify({ frontDoor: 'maybe', compactAt: 80 }));
  const g = await c.post(unique(M1, 'garbage'));
  verdictOf(g, 'cannot', 'a garbage setting');
  const bad = await settings('front-door', 'sideways');
  assert.notEqual(bad.code, 0, 'an unknown word is refused, not saved');
});

test('I18 RF-2: SCARLOOP_FRONT_DOOR overrides the setting, deps.frontDoor overrides both, body front:"off" switches one request off', async (t) => {
  const envOff = await doorSetup({ frontDoor: 'bare', door: [M1_GOAL, M1_GOAL], deps: { env: { ...process.env, SCARLOOP_FRONT_DOOR: 'off' } } });
  const envOn = await doorSetup({ frontDoor: 'bare', door: [M1_GOAL], deps: { env: { ...process.env, SCARLOOP_FRONT_DOOR: 'on' } } });
  const pinned = await doorSetup({ frontDoor: 'off', door: [M1_GOAL] });
  const body = await doorSetup({ frontDoor: 'bare', door: [M1_GOAL, M1_GOAL] });
  t.after(() => { envOff.stop(); envOn.stop(); pinned.stop(); body.stop(); });
  writeFileSync(join(envOff.home, 'settings.json'), JSON.stringify({ frontDoor: 'on', compactAt: 80 }));
  writeFileSync(join(envOn.home, 'settings.json'), JSON.stringify({ frontDoor: 'off', compactAt: 80 }));
  writeFileSync(join(pinned.home, 'settings.json'), JSON.stringify({ frontDoor: 'on', compactAt: 80 }));
  const a = await envOff.post(M1);
  assert.equal(envOff.model.doors().length, 0, 'env off beats setting on');
  assert.equal(a.body.front?.why, 'switch_off');
  verdictOf(await envOn.post(M1), 'cannot', 'env on beats setting off');
  assert.equal(pinned.model.doors().length, 0, 'deps.frontDoor off beats a setting of on');
  const x = await body.post(unique(M1, 'x'), { front: 'off' });
  assert.equal(x.body.front?.why, 'body_off');
  assert.equal(body.model.doors().length, 0);
  verdictOf(await body.post(unique(M1, 'y')), 'cannot', 'the next request has the door again');
});

// ---------------------------------------------------------------------------------------------------------------
// I12 / RF-12: the old suite is pinned off, the door-on arm is real on both routes and is not satisfied by a set verdict alone.
test('I12 RF-12: makeDeps pins the door off for the old suite; the door-on arm adds exactly one provider call and acts on the scripted reply, on both routes', async (t) => {
  assert.equal(makeDeps({ home: '/x' }).frontDoor, 'off', 'test/helpers.mjs makeDeps pins frontDoor off');
  const off = await doorSetup({ frontDoor: 'off' });
  const on = await doorSetup({ door: [CODE_GOAL, M1_GOAL, CODE_GOAL, M1_GOAL] });
  t.after(() => { off.stop(); on.stop(); });
  for (const via of ['stream', 'post']) {
    const prompt = unique(CODE_TASK, via);
    const offBefore = off.model.calls.length;
    const a = via === 'stream' ? await off.stream(prompt, { task: prompt }) : await off.post(prompt);
    const offDelta = off.model.calls.length - offBefore;
    const before = on.model.calls.length;
    const b = via === 'stream' ? await on.stream(prompt, { task: prompt }) : await on.post(prompt);
    assert.equal(a.body.front, undefined, 'door off: no front field at all');
    verdictOf(b, 'plan', via + ' code task');
    assert.equal(on.model.calls.length - before, offDelta + 1, via + ': the old call count plus exactly one door call');
    const m = unique(M1, via);
    const c2 = via === 'stream' ? await on.stream(m, { task: m }) : await on.post(m);
    verdictOf(c2, 'cannot', via + ' M1');
  }
  assert.equal(on.model.doorsLeft(), 0, 'every scripted door reply was consumed AND acted on');
});

// ---------------------------------------------------------------------------------------------------------------
// I14: the REPL, turn 1, turn 2, override, short follow-up, through the real `scarloop` entry.
test('I14 T6 RF-1 F7: through the real REPL, turn 1 and turn 2 are scored; M1 again is overruled; a 3-word follow-up with context is skipped; `/settings front-door off` stops the door', async (t) => {
  const c = await doorSetup({ frontDoor: 'bare', door: [M1_GOAL, M2_GOAL, CODE_GOAL] });
  t.after(() => c.stop());
  const repl = replSession(c);
  try {
    await repl.send(M1, (s) => /Not found among the \d+ tools this harness lists/.test(s));
    await repl.send(M2, (s) => /Not found among the \d+ tools this harness lists/.test(s));
    assert.equal(c.model.doors().length, 2, 'turn 1 and turn 2 each made one door call');
    const second = c.model.doors()[1].request.messages[1].content;
    assert.ok(second.includes('webmail') && !second.includes('Earlier in this session'), 'turn 2 scored the typed message, not the context-wrapped prompt');
    await repl.send(M1, (s) => /Done\./.test(s));
    assert.equal(c.model.doors().length, 2, 'turn 3: M1 again (new context in front) is overruled: no door call');
    assert.equal(c.model.runs().length, 1, 'and it ran today\'s way');
    await repl.send('ok go ahead', (s) => /Done\./.test(s));
    assert.equal(c.model.doors().length, 2, 'turn 4: three words with context is short_followup');
    const ev = await until(() => (c.events().length >= 4 ? c.events() : null));
    assert.deepEqual(ev.map((e) => [e.verdict, e.why ?? null]).map(([v, w]) => (v === 'skip' ? w : v)), ['cannot', 'cannot', 'overruled', 'short_followup']);
    assert.deepEqual(ev.map((e) => e.ctx), [false, true, true, true], 'ctx records that earlier turns were sent');
    await repl.send('/settings front-door off', (s) => /read back confirmed/.test(s));
    await repl.send(unique(CODE_TASK, 'after off'), (s) => /Done\./.test(s));
    assert.equal(c.model.doors().length, 2, 'the REPL switch stopped the door on the next task');

  } finally {
    await repl.end();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// I19 / RF-9 / D6: UNKNOWN, secret skips and breaker pauses are visible lines, in every client.
test('I19 T7 RF-9 D6: an INVALID goal is a visible line in the REPL, in `scarloop run` (plain and pretty), in the stream as a `front` event and in body.front.line; PLAN has none', async (t) => {
  const line = 'front door: no goal written (invalid); running as usual';
  const fresh = async (door = [INVALID, INVALID]) => { const c = await doorSetup({ frontDoor: 'bare', door }); t.after(() => c.stop()); return c; };
  const a = await fresh();
  const s = await a.stream(unique(CODE_TASK, 'stream'), { task: unique(CODE_TASK, 'stream') });
  verdictOf(s, 'unknown', 'invalid goal');
  assert.equal(s.body.front.why, 'invalid');
  assert.equal(s.body.front.line, line);
  const ev = s.events.find((e) => e.type === 'front');
  assert.ok(ev, 'a `front` stream event was sent');
  assert.equal(ev.line, line);
  const b = await fresh();
  const plain = await b.cli(unique(CODE_TASK, 'plain'), { json: false });
  assert.ok(plain.stdout.includes(line), 'scarloop run prints the line:\n' + plain.stdout);
  const p = await fresh();
  const pretty = await p.cli(unique(CODE_TASK, 'pretty'), { json: false, pretty: { color: false } });
  assert.ok(pretty.stdout.includes(line), 'the pretty renderer prints the line:\n' + pretty.stdout);
  const r = await fresh();
  const repl = replSession(r);
  try {
    const shown = await repl.send(unique(CODE_TASK, 'repl'), (t2) => /Done\./.test(t2));
    assert.ok(shown.includes(line), 'the REPL prints the line (the CLI stream client must forward the `front` event):\n' + shown);
  } finally {
    await repl.end();
  }
  const g = await fresh([CODE_GOAL]);
  const plan = await g.stream(unique(CODE_TASK, 'plan'), { task: unique(CODE_TASK, 'plan') });
  verdictOf(plan, 'plan', 'valid goal');
  assert.equal(plan.body.front.line ?? null, null, 'a PLAN verdict has no visible line');
  assert.ok(!plan.events.some((e) => e.type === 'front'), 'and no front event');
});

test('I19 T7 RF-9: `scarloop settings front-door` prints the switch and the verdict mix of the events file (counts equal the file)', async (t) => {
  const c = await doorSetup({ frontDoor: 'bare', door: [M1_GOAL, CODE_GOAL, INVALID, INVALID] });
  t.after(() => c.stop());
  await c.post(unique(M1, 'a'));
  await c.post(unique(CODE_TASK, 'b'));
  await c.post(unique(CODE_TASK, 'c'));
  await c.post(unique(CODE_TASK, 'd'), { front: 'off' });
  const ev = (await until(() => (c.events().length >= 4 ? c.events() : null))) ?? c.events();
  assert.equal(ev.length, 4, 'one events line per request that reached the door (skips are counted too)');
  const r = await main(['settings', 'front-door'], makeDeps(c.opts));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^on; last 500: /m);
  for (const frag of ['cannot 1', 'plan 1', 'unknown 1 (invalid 1)', 'skip 1', 'tokens spent 4,000']) assert.ok(r.stdout.includes(frag), frag + ' in:\n' + r.stdout);
  for (const e of ev) {
    assert.ok(['at', 'runId', 'verdict', 'why', 'kind', 'facets', 'blocked', 'calls', 'tokens', 'ms', 'ctx'].every((k) => k in e), 'events line keys: ' + Object.keys(e));
    assert.doesNotMatch(JSON.stringify(e), /connect my mail|add a mean/, 'no request text in the events file');
  }
});

test('F9: the door\'s cost is on the record (usage, doorMs, providerCalls, events line) and a door holds the serialized chain: a second request waits', async (t) => {
  const c = await doorSetup({ door: [{ __reply: { content: JSON.stringify(CODE_GOAL), delay: 300 } }, CODE_GOAL] });
  t.after(() => c.stop());
  const a = c.stream(unique(CODE_TASK, 'first'), { task: unique(CODE_TASK, 'first') });
  await new Promise((r) => setTimeout(r, 60));
  const b = c.stream(unique(CODE_TASK, 'second'), { task: unique(CODE_TASK, 'second') });
  const [ra, rb] = await Promise.all([a, b]);
  verdictOf(ra, 'plan', 'first');
  verdictOf(rb, 'plan', 'second');
  assert.deepEqual(c.model.calls.map((x) => x.kind), ['door', 'run', 'door', 'run'], 'the second request\'s door call waited for the first run to end');
  assert.ok(ra.body.front.doorMs >= 250, 'doorMs is measured: ' + ra.body.front.doorMs);
  assert.equal(ra.body.front.providerCalls, 1);
  assert.equal(ra.body.usage.totalTokens, DOOR_TOKENS + 2, 'usage = the door\'s tokens plus the run\'s');
  assert.equal(c.events()[0].tokens, DOOR_TOKENS);
});

test('F10: a missing model key is HTTP 412 as today and makes no door call; the door works once the key is there', async (t) => {
  let down = true;
  const model = scriptedModel({ door: [CODE_GOAL] });
  const c = await doorSetup({ model, deps: { makeProvider: () => { if (down) throw new NoModelKey('no model key (test)'); return model.provider; } } });
  t.after(() => c.stop());
  const r = await c.post(unique(CODE_TASK, 'no key'));
  assert.equal(r.status, 412);
  assert.equal(r.body.ran, false);
  assert.equal(model.calls.length, 0, 'no door call without a provider');
  down = false;
  verdictOf(await c.post(unique(CODE_TASK, 'key back')), 'plan', 'after the key is back');
});

test('F11: an unwritable events file changes nothing about the verdict or the answer; the stats read-back still runs', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL] });
  t.after(() => c.stop());
  mkdirSync(c.eventsFile, { recursive: true }); // a directory where the file should be: every append fails
  const r = await c.post(M1);
  verdictOf(r, 'cannot', 'events file unwritable');
  assert.equal(statSync(c.eventsFile).isDirectory(), true);
  const stats = await main(['settings', 'front-door'], makeDeps(c.opts));
  assert.equal(stats.code, 0, 'the reader does not crash on an unreadable events file: ' + stats.stderr);
  void existsSync; void reply; void TALK_GOAL;
});
