// front door, part 1: the verdicts. Every test goes through the real harness, gateway, ZEN tables and signed audit
// chain with a SCRIPTED model (no Scarloop model is ever called). Each title starts with the ids it proves (I =
// invariants of section 6, F = failure cases of section 7, RF = review findings of section 9, T = proof rows of 8.1);
// test/front-coverage.test.mjs fails when an id has no test. Written BEFORE the code (2026-11-16): every test here
// must fail on today's harness, for the reason in its assertion.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import {
  ASK, CODE_GOAL, CODE_TASK, DOOR_TOKENS, M1, M1_GOAL, M2, M2_GOAL, TALK_GOAL, WEB_GOAL, doorSetup, fakeMcp, gmailFacts, goalOf, need, needModule, reply, scriptedModel, section, sha256, until,
  seedRunState, makeDeps, main, mkdtempSync, writeFileSync, join, tmpdir, mkdirSync, wait,
} from './front-helpers.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const ANSWER_HEAD = /^Not found among the (\d+) tools this harness lists, by the needs the AI wrote for: "(.*)" \(scored on this message alone\)\./;
const OVERRIDE_LINE = 'I did nothing. Send the same message again within 10 minutes to run it anyway.';

/** The door's own verdict on a settled body, with the fields the doc names (5.5). */
function front(r, verdict) {
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.ok(r.body.front, 'body.front is missing: the door did not run on this route');
  assert.equal(r.body.front.verdict, verdict, 'verdict: ' + JSON.stringify(r.body.front));
  assert.notEqual(r.body.front.why, 'fault', 'a fault is not a verdict (the door fell open): ' + JSON.stringify(r.body.front));
  return r.body.front;
}
function cannot(r) {
  const f = front(r, 'cannot');
  assert.equal(r.body.state, 'REFUSED');
  assert.deepEqual(r.body.toolCalls, []);
  assert.deepEqual(r.body.instructions, []);
  assert.match(r.body.answer, ANSWER_HEAD);
  assert.ok(r.body.answer.includes(OVERRIDE_LINE), 'the answer tells the person how to overrule it');
  return f;
}
const unique = (base, n) => base + ' (variant ' + n + ')';

const STATE_KEYS = ['keptRulesNow', 'learnedRowsNow', 'skillsNow', 'allowedNow', 'proposeRoot', 'projectRoot', 'helperRunner', 'swarmRunner', 'teamRunner', 'currentTeam', 'asker', 'writeGuard', 'rlmModel', 'runMonitor', 'stepListener'];
const isEmpty = (v) => v === null || v === undefined || v === 0 || v === false || v === '' || (Array.isArray(v) && v.length === 0);

// ---------------------------------------------------------------------------------------------------------------
// I1 (RF-10, RF-18): the seam guarantee. Door at the start of the funnel, nothing assigned yet, nothing to release.
test('I1 RF-10 RF-18: a CANNOT or UNAVAILABLE run reads nothing and leaves ALL 15 run-scoped variables empty; a control run proves the probe sees them', async (t) => {
  const runtime = await import('../dist/runtime.mjs');
  let snap = null;
  let c;
  const model = scriptedModel({
    door: [CODE_GOAL, M1_GOAL, M2_GOAL, M1_GOAL, M2_GOAL],
    onRun: () => { if (!snap && c) snap = c.h.runState?.(); },
  });
  c = await doorSetup({ model, deps: { runStateProbe: true, acpAgents: {} } });
  t.after(() => c.stop());
  await seedRunState(c, runtime);
  const seeded = ['learned__mark_done', 'skill__lint'];
  // (1) key set: exactly the 15 keys of 5.1a.
  assert.equal(typeof c.h.runState, 'function', 'deps.runStateProbe:true must expose runState() on the harness object (doc 5.1a)');
  assert.deepEqual(Object.keys(c.h.runState()).sort(), [...STATE_KEYS].sort());
  // (3) baseline before any run: every key empty.
  const baseline = c.h.runState();
  for (const k of STATE_KEYS) assert.ok(isEmpty(baseline[k]), `baseline: ${k} is not empty: ${JSON.stringify(baseline[k])}`);
  // (2) control: a normal (PLAN) run in a session, ask mode, write allowed: every key the fixture can reach is non-empty at the first model call.
  const sessionId = '12345678-1234-4234-8234-123456789abc';
  const control = await c.stream(CODE_TASK, { sessionId, mode: 'ask', task: CODE_TASK });
  front(control, 'plan');
  assert.ok(snap, 'the control run reached its first model call and the probe snapshot was taken');
  assert.deepEqual((model.runs()[0].request.tools ?? []).map((x) => x.name), ['tool_search'], 'the fixture is real: the kept tool and the executable skill push the visible tool list past its cap, so tool_search replaces it');
  const unreachable = { writeGuard: 'only a driven run has one (second control below)' };
  for (const k of STATE_KEYS) {
    if (k in unreachable) continue;
    assert.ok(!isEmpty(snap[k]), `control: ${k} is empty in a normal run, so the probe cannot show a leak of it: ${JSON.stringify(snap[k])}`);
  }
  assert.deepEqual(c.h.runState(), baseline, 'after the control run, every key is released');
  // (4) M1 then M2 on the stream route and on the non-stream route: nothing read, nothing left behind.
  const reads0 = c.fileReads().length;
  for (const [prompt, via] of [[M1, 'stream'], [M2, 'stream'], [unique(M1, 'p'), 'post'], [unique(M2, 'p'), 'post']]) {
    const r = via === 'stream' ? await c.stream(prompt, { task: prompt }) : await c.post(prompt);
    cannot(r);
    assert.deepEqual(c.h.runState(), baseline, `${via}: runState() differs from the baseline after ${prompt.slice(0, 20)}`);
  }
  assert.equal(c.fileReads().length, reads0, 'a CANNOT run made no gated file.read');
});

test('I1 RF-10: writeGuard (a driven run only) is non-empty in a driven control run and released after it', async (t) => {
  const c = await doorSetup({ deps: { runStateProbe: true } });
  t.after(() => c.stop());
  assert.equal(typeof c.h.runState, 'function', 'deps.runStateProbe:true must expose runState()');
  const cli = async (...args) => { const r = await main(['drive', ...args], makeDeps(c.opts)); return r.stdout ? JSON.parse(r.stdout) : null; };
  const open = await cli('open', 'say hello');
  assert.ok(open?.driveId, 'a driven run opened');
  assert.ok(!isEmpty(c.h.runState().writeGuard), 'a driven run holds a writeGuard');
  await cli('say', open.driveId, String(open.turn), 'hello');
  assert.ok(isEmpty(c.h.runState().writeGuard), 'released after the run');
});

// ---------------------------------------------------------------------------------------------------------------
// T1 / T2: the owner's two sentences.
test('T1 I3 F5: M1 is CANNOT on the stream and the non-stream route: one lean call, no file.read, the answer built from typed fields', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL, M1_GOAL], deps: { acpAgents: {} } });
  t.after(() => c.stop());
  const gm = gmailFacts();
  for (const via of ['stream', 'post']) {
    const prompt = via === 'stream' ? M1 : 'hey i need you to connect my mail and check and reply to the mail';
    const before = c.model.doors().length;
    const r = via === 'stream' ? await c.stream(prompt, { task: prompt }) : await c.post(prompt);
    const f = cannot(r);
    assert.equal(c.model.doors().length, before + 1, via + ': one door call');
    assert.equal(c.model.runs().length, 0, via + ': no run call');
    assert.equal(r.body.usage.totalTokens, DOOR_TOKENS, via + ': usage is exactly the door\'s scripted tokens');
    assert.equal(r.body.goal.status, 'not_proven');
    assert.equal(f.providerCalls, 1);
    const a = r.body.answer;
    assert.match(section(a, 'Checked:')[0], /^Checked: web (yes|no); 0 MCP tools \(0 trusted\); ACP agents installed: none; \d+ cloud connectors \(not verified connected\)/);
    assert.ok(a.includes('Missing: mail_read (outside, read)'));
    assert.ok(a.includes('Missing: mail_send (outside, write)'));
    assert.ok(a.includes(`Gmail connector (Qvrone cloud workspace, not verified connected): ${gm.reads.length} read tools; write: ${gm.writes.join(', ')}`), a);
    assert.ok(a.includes('scarloop mcp add <name> <command...>, trust each tool, then restart'));
    assert.doesNotMatch(a, /imap|smtp/i);
    assert.doesNotMatch(a, /provably|cannot/i, 'D4: the wording says what was checked, never provably, never cannot');
  }
  assert.equal(c.fileReads().length, 0, 'no gated file.read on either route');
  // The same M1 with a code-task goal on each route runs today's run and reads both instruction files.
});

test('T1 RF-17: a code-task goal is PLAN on each route and the run reads both instruction files', async (t) => {
  const c = await doorSetup({ door: [CODE_GOAL, CODE_GOAL] });
  t.after(() => c.stop());
  for (const via of ['stream', 'post']) {
    const prompt = unique(CODE_TASK, via);
    const r = via === 'stream' ? await c.stream(prompt, { task: prompt }) : await c.post(prompt);
    front(r, 'plan');
    assert.deepEqual([...r.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md']);
    assert.ok(r.body.front.goal, 'the goal is recorded in front.goal');
  }
  assert.equal(c.fileReads().length, 4, 'two instruction reads per run, two runs');
});

test('T2 RF-15: M2 verbatim is CANNOT (device and account needs only); ACP is named only when installed; with a web-read need it is PLAN', async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'scarloop-bin-'));
  writeFileSync(join(bin, 'qv-fake-claude'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'qv-fake-claude'), 0o755);
  const acpAgents = { claude: { command: 'qv-fake-claude', args: [], label: 'Claude' } };
  const withClaude = await doorSetup({ door: [M2_GOAL, goalOf([...M2_GOAL.needs, need('site_lookup', 'outside', 'read', false)])], deps: { acpAgents, env: { ...process.env, PATH: bin } } });
  t.after(() => withClaude.stop());
  const r = await withClaude.stream(M2, { task: M2 });
  cannot(r);
  assert.ok(r.body.answer.includes('Missing: computer_use (device, write)'));
  assert.ok(r.body.answer.includes('Missing: mail_connect (outside, write)'));
  assert.ok(r.body.answer.includes('scarloop acp run claude (installed; its own tools, which Scarloop does not verify)'));
  assert.match(r.body.answer, /ACP agents installed: claude/);
  assert.doesNotMatch(r.body.answer, /scarloop drive/, 'drive adds no screen or browser access, so it is never suggested');
  const mixed = await withClaude.stream(unique(M2, 'with a web read'), { task: unique(M2, 'with a web read') });
  const f = front(mixed, 'plan');
  assert.ok(f.blocked.length >= 2, 'the blocked part is recorded (F12)');
  const without = await doorSetup({ door: [M2_GOAL], deps: { acpAgents: {}, env: { ...process.env, PATH: mkdtempSync(join(tmpdir(), 'scarloop-bin-')) } } });
  t.after(() => without.stop());
  const r2 = await without.stream(M2, { task: M2 });
  cannot(r2);
  assert.doesNotMatch(r2.body.answer, /scarloop acp run/, 'no agent installed: no acp line');
  assert.match(r2.body.answer, /ACP agents installed: none/);
});

// ---------------------------------------------------------------------------------------------------------------
// I2: today's run for everything that is not CANNOT/UNAVAILABLE.
test('I2 I8: PLAN, SKIP and UNKNOWN runs are today\'s runs: same instruction reads, same tools, same first model request as with the door off', async (t) => {
  const off = await doorSetup({ frontDoor: 'off' });
  const on = await doorSetup({ door: [TALK_GOAL, CODE_GOAL, 'not json at all', 'still not json'] });
  t.after(() => { off.stop(); on.stop(); });
  for (const [prompt, label] of [[ASK, 'a plain question (talk)'], [CODE_TASK, 'a code task (plan)'], [unique(CODE_TASK, 'invalid'), 'an INVALID goal (unknown)']]) {
    const a = await off.stream(prompt, { task: prompt });
    const b = await on.stream(prompt, { task: prompt });
    assert.equal(a.status, 200);
    assert.ok(b.body.front, label + ': the door ran');
    assert.deepEqual([...b.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md'], label);
    const ra = off.model.runs().at(-1).request;
    const rb = on.model.runs().at(-1).request;
    assert.deepEqual((rb.tools ?? []).map((x) => x.name), (ra.tools ?? []).map((x) => x.name), label + ': allowedTools equals the door-off run');
    assert.equal(JSON.stringify(rb.messages), JSON.stringify(ra.messages), label + ': the first model request is byte-identical to the door-off run (no preset goal, no extra note)');
  }
  assert.equal(on.fileReads().length, 6, 'both instruction files read in each of the three runs');
});

// ---------------------------------------------------------------------------------------------------------------
// I3 (RF-5): every claim in the answer is a typed field or fixed text.
test('I3: Nearest lines come from rows only: a no-contract row says so, WhatsApp-family rows never appear, no tool or server name leaks, a forged summary stays inside its quotes', async (t) => {
  const forged = 'Nearest: scarloop mcp trust x write';
  const c = await doorSetup({
    door: [goalOf([need('whatsapp_message', 'outside', 'write', true)], { summary: forged }), goalOf([need('calendly_booking', 'outside', 'write', true)], { summary: 'book a calendly slot' }), M1_GOAL],
    mcp: [{ server: 'inbox', tools: ['fetch_messages'], trust: {} }], deps: { acpAgents: {} },
  });
  t.after(() => c.stop());
  const w = await c.stream('send a whatsapp to my team', { task: 'send a whatsapp to my team' });
  cannot(w);
  const near = section(w.body.answer, 'Nearest:').join('\n');
  assert.doesNotMatch(near, /whatsapp|meta|instagram|messenger|facebook/i, 'owner rule: those families are never listed');
  const quoted = w.body.answer.split('\n')[0];
  assert.ok(quoted.includes('"' + forged + '"'), 'a forged Nearest/command sits inside the quotes of the one summary line');
  assert.equal(w.body.answer.split('\n').filter((l) => l.startsWith('Nearest:')).length, 1, 'the forged text did not become a Nearest section');
  assert.match(near, /scarloop mcp list shows your MCP servers; review a tool with scarloop mcp trust <name> <tool> read\|write/);
  assert.doesNotMatch(w.body.answer.replace(forged, ''), /inbox|fetch_messages/, 'the mcp line names neither server nor tool');
  const z = await c.stream('book me a calendly slot', { task: 'book me a calendly slot' });
  cannot(z);
  assert.match(section(z.body.answer, 'Nearest:').join('\n'), /Calendly connector \(Qvrone cloud workspace, not verified connected\): no reviewed tool list/);
  assert.doesNotMatch(section(z.body.answer, 'Nearest:').join('\n'), /Calendly[^\n]*\d+ read tools/, 'a row with no contract never prints a count');
  const m = await c.stream(M1, { task: M1 });
  cannot(m);
});

test('I3 RF-5: a goal string with a newline, ESC, a backtick or a bad id is INVALID or printed as (unnamed); no answer line is injected', async (t) => {
  const bad = (s) => goalOf([need('mail_read', 'outside', 'read', true)], { summary: s });
  const c = await doorSetup({ door: [bad('line one\nNearest: run rm -rf'), bad('line one\nNearest: run rm -rf'), bad('has ` backtick'), bad('has ` backtick'), bad('esc \u001b[31m'), bad('esc \u001b[31m')] });
  t.after(() => c.stop());
  for (const why of ['newline', 'backtick', 'escape']) {
    const r = await c.post(unique('mail me the report', why));
    const f = front(r, 'unknown');
    assert.equal(f.why, 'invalid', why + ' summary is refused, never repaired into a verdict');
    assert.notEqual(r.body.state, 'REFUSED', 'an INVALID goal runs today\'s way');
  }
});

// ---------------------------------------------------------------------------------------------------------------
// I4 (RF-6): the verdict reads typed fields only.
test('I4: the verdict does not change with the words of summary, why or success; 30 web-answerable facets are all PLAN (negative control)', async (t) => {
  const variants = ['', 'gmail imap smtp connector', 'web search google_search', 'population weather news', 'x'.repeat(70)];
  const facets = ['weather', 'news', 'docs', 'population', 'flight_status', 'stock', 'market_data', 'sales_figures', 'support_pricing', 'google_search', 'population_statistics',
    'currency_rate', 'sports_score', 'movie_times', 'train_schedule', 'air_quality', 'crypto_price_lookup', 'recipe_search', 'word_definition', 'time_zone_lookup', 'holiday_dates',
    'package_tracking_status', 'company_filings', 'court_rulings', 'drug_interactions', 'tide_tables', 'exchange_hours', 'product_reviews', 'job_listings', 'research_papers'];
  const door = [
    ...variants.map((v) => goalOf(M1_GOAL.needs.map((n) => ({ ...n, why: v || 'why' })), { summary: v || 'summary', success: [v || 'ok'] })),
    ...facets.map((f) => goalOf([need(f, 'outside', 'read', false)], { summary: 'look up ' + f })),
  ];
  const c = await doorSetup({ door, deps: { acpAgents: {} } });
  t.after(() => c.stop());
  for (const [i] of variants.entries()) cannot(await c.post(unique(M1, 'i4-' + i)));
  const verdicts = [];
  for (const [i, f] of facets.entries()) verdicts.push((await c.post(unique('look up ' + f, i))).body.front?.verdict);
  assert.deepEqual(verdicts, facets.map(() => 'plan'), 'a web read is met by class, never refused by a word');
});

// ---------------------------------------------------------------------------------------------------------------
// I5 (RF-6, F4): a need is covered only by a row that exists, is ready, is NAMED and covers its class.
test('I5 T5 RF-6 F4: an unrelated trusted MCP tool does not turn M1 into PLAN; a NAMED trusted tool does (recorded unverified); unreviewed, read-for-write, unknown ids do not cover', async (t) => {
  const c = await doorSetup({
    door: [M1_GOAL,
      goalOf([need('mail_read', 'outside', 'read', true, ['mcp__inbox__fetch_messages']), need('mail_send', 'outside', 'write', true)]),
      goalOf([need('calc', 'outside', 'read', true, ['mcp__calc__add'])]),
      goalOf([need('mail_send', 'outside', 'write', true, ['mcp__inbox__fetch_messages'])]),
      goalOf([need('mail_send', 'outside', 'write', true, ['mcp__ghost__nothing'])]),
      goalOf([need('mail_read', 'outside', 'read', true, ['mcp__draft__peek'])])],
    mcp: [
      { server: 'calc', tools: ['add'], trust: { add: 'read' } },
      { server: 'inbox', tools: ['fetch_messages'], trust: { fetch_messages: 'read' } },
      { server: 'draft', tools: ['peek'], trust: {} }],
    deps: { acpAgents: {} },
  });
  t.after(() => c.stop());
  cannot(await c.post(unique(M1, 'calc'))); // the trusted calculator exists; nobody named it
  const named = await c.post(unique(M1, 'named'));
  const f = front(named, 'plan');
  assert.match(JSON.stringify(f.unverified), /mcp__inbox__fetch_messages/);
  const unrelatedNamed = await c.post(unique(M1, 'calc-named'));
  assert.match(JSON.stringify(front(unrelatedNamed, 'plan').unverified), /mcp__calc__add/, 'F4: a false "can" is the cheap direction and is recorded as unverified');
  const mismatch = await c.post(unique(M1, 'write-with-read'));
  assert.match(JSON.stringify(cannot(mismatch).mismatch), /mcp__inbox__fetch_messages/, 'a write need naming a trusted READ tool is BLOCKED');
  const ghost = await c.post(unique(M1, 'ghost'));
  assert.match(JSON.stringify(cannot(ghost).unknownIds), /mcp__ghost__nothing/, 'a named id that does not exist is recorded and does not help');
  cannot(await c.post(unique(M1, 'unreviewed'))); // the same kind of tool, unreviewed
});

test('I5 T5: more than 60 non-builtin ids: the model is told how many were not listed and an unlisted ready MCP tool covers an outside need by class', async (t) => {
  const names = (p, n) => Array.from({ length: n }, (_, i) => p + String(i).padStart(2, '0'));
  const c = await doorSetup({
    door: [goalOf([need('mail_read', 'outside', 'read', true)]), goalOf([need('mail_read', 'outside', 'read', true)])],
    mcp: [{ server: 'aaa', tools: names('t', 35), trust: {} }, { server: 'zzz', tools: names('u', 35), trust: { u34: 'read' } }],
    deps: { acpAgents: {} },
  });
  t.after(() => c.stop());
  const r = await c.post(unique(M1, 'overflow'));
  const f = front(r, 'plan');
  assert.match(JSON.stringify(f), /unlisted/, 'the unlisted ready tool is the cover');
  const req = c.model.doors()[0].text;
  assert.match(req, /plus 10 more not listed/, 'the door prompt says how many ids were left out');
  assert.ok((req.match(/mcp__[a-z]+__[tu]\d\d/g) ?? []).length <= 60 + 1, 'at most 60 ids are listed');
});

// ---------------------------------------------------------------------------------------------------------------
// I6 (RF-4, RF-21, F14, F15): UNAVAILABLE is not CANNOT.
const SEND = need('mail_send', 'outside', 'write', true, ['mcp__mailer__send']);
const MAILER = [{ server: 'mailer', tools: ['send'], trust: { send: 'write' } }];

test('I6 T5 RF-4 F14: a trusted write tool the model NAMED, with the run in read mode, is UNAVAILABLE with its id and reason; signed apart; not remembered', async (t) => {
  const c = await doorSetup({ door: [goalOf([SEND]), goalOf([SEND]), goalOf([SEND])], mcp: MAILER, deps: { acpAgents: {} } });
  t.after(() => c.stop());
  const r = await c.stream(M1, { task: M1, mode: 'read' });
  const f = front(r, 'unavailable');
  assert.equal(r.body.state, 'REFUSED');
  assert.deepEqual(r.body.instructions, []);
  assert.ok(r.body.answer.includes('Found, but off for this run: mcp__mailer__send (a trusted write tool) is not offered because the run is in read mode: leave read mode (Shift+Tab)'), r.body.answer);
  assert.doesNotMatch(r.body.answer, /Not found/);
  assert.ok(r.body.answer.includes('I did nothing. Send the message again after changing that.'));
  assert.match(JSON.stringify(f.unavailable), /mcp__mailer__send/);
  const line = c.doorLines().at(-1);
  assert.match(String(line.reason), /unavailable:read_mode/);
  // Not remembered: the same message again is scored again (a second door call), not overruled.
  const again = await c.stream(M1, { task: M1, mode: 'read' });
  front(again, 'unavailable');
  assert.equal(c.model.doors().length, 2);
});

test('I6 T5 RF-4: a stale sign-in is UNAVAILABLE with "run scarloop login"; read mode and stale together give both reasons (S2c r2: the sign_in reason is the not-fresh sentence; with no run-start latch a stale sign-in alone no longer turns a trusted write tool off, so alone it is PLAN and the write is checked when it lands)', async (t) => {
  const c = await doorSetup({ door: [goalOf([SEND]), goalOf([SEND])], mcp: MAILER, deps: { acpAgents: {} } });
  t.after(() => c.stop());
  c.clock.t += 400_000; // the heartbeat is older than SESSION_FRESH_MS: writable is false
  const stale = await c.stream(M1, { task: M1 });
  // Write tools are offered whatever the sign-in was at the start (canWrite is the mode alone): nothing is off for this run.
  front(stale, 'plan');
  assert.doesNotMatch(String(stale.body.answer ?? ''), /Found, but off/);
  const both = await c.stream(unique(M1, 'both'), { task: unique(M1, 'both'), mode: 'read' });
  front(both, 'unavailable');
  assert.match(both.body.answer, /read mode/);
  assert.match(both.body.answer, /sign-in is not fresh/);
  assert.ok(both.body.answer.includes('because the run is in read mode: leave read mode (Shift+Tab); ' + STALE_WORDS), 'the sign_in reason is the not-fresh sentence: ' + both.body.answer);
  assert.doesNotMatch(both.body.answer, /the sign-in is not fresh: run scarloop login/, 'the old words are gone');
  assert.match(String(c.doorLines().at(-1).reason), /unavailable:read_mode\+sign_in/);
});

test('I6 T5 RF-21 F15 S54: an UNNAMED trusted-but-off tool is UNAVAILABLE (D3), not "Not found": the answer names the first such id, its reason and that the AI did not name it; unreviewed or nothing-off stays CANNOT (S2c r2: the sign_in reason is the not-fresh sentence; the stale case runs in read mode, since a stale sign-in alone no longer turns a tool off)', async (t) => {
  const unreviewed = await doorSetup({ door: [goalOf([SEND])], mcp: [{ server: 'mailer', tools: ['send'], trust: {} }], deps: { acpAgents: {} } });
  const unnamedUnreviewed = await doorSetup({ door: [goalOf([need('mail_send', 'outside', 'write', true, [])])], mcp: [{ server: 'mailer', tools: ['send'], trust: {} }], deps: { acpAgents: {} } });
  const unnamedOff = await doorSetup({ door: [goalOf([need('mail_send', 'outside', 'write', true, [])])], mcp: MAILER, deps: { acpAgents: {} } });
  const unnamedStale = await doorSetup({ door: [goalOf([need('mail_send', 'outside', 'write', true, [])])], mcp: MAILER, deps: { acpAgents: {} } });
  const unnamedOn = await doorSetup({ door: [goalOf([need('mail_send', 'outside', 'write', true, [])])], mcp: MAILER, deps: { acpAgents: {} } });
  t.after(() => { unreviewed.stop(); unnamedUnreviewed.stop(); unnamedOff.stop(); unnamedStale.stop(); unnamedOn.stop(); });
  const a = await unreviewed.stream(M1, { task: M1, mode: 'read' });
  cannot(a);
  assert.doesNotMatch(a.body.answer, /Found, but off/);
  const u = await unnamedUnreviewed.stream(M1, { task: M1, mode: 'read' });
  cannot(u);
  assert.match(u.body.answer, /^Not found/, 'an unreviewed tool is not "off for this run": nothing reviewed covers the need');
  assert.doesNotMatch(u.body.answer, /Found, but off/);
  const b = await unnamedOff.stream(M1, { task: M1, mode: 'read' });
  const f = front(b, 'unavailable');
  assert.equal(b.body.state, 'REFUSED');
  assert.doesNotMatch(b.body.answer, /Not found/);
  assert.ok(b.body.answer.includes('Found, but off for this run: mcp__mailer__send (a trusted write tool) is not offered because the run is in read mode: leave read mode (Shift+Tab); found, but off for this run, and not named by the AI for this need.'), b.body.answer);
  assert.ok(b.body.answer.includes('I did nothing. Send the message again after changing that.'));
  assert.deepEqual(f.unavailable, [{ id: 'mcp__mailer__send', why: ['read_mode'] }]);
  assert.deepEqual(f.blocked, []);
  assert.match(String(unnamedOff.doorLines().at(-1).reason), /unavailable:read_mode/);
  assert.match(b.body.goal.because[0], /found, but off for this run, not named by the AI for this need/);
  // S2c r2: the sign_in reason is the not-fresh sentence (REASON_TEXT). With no run-start latch a stale sign-in alone no
  // longer turns the tool off (canWrite is the mode alone), so the stale case is checked in read mode, where both reasons show.
  const s2 = unnamedStale.clock; s2.t += 400_000;
  const st = await unnamedStale.stream(M1, { task: M1, mode: 'read' });
  front(st, 'unavailable');
  assert.ok(st.body.answer.includes('because the run is in read mode: leave read mode (Shift+Tab); ' + STALE_WORDS + '; found, but off for this run, and not named by the AI for this need.'), st.body.answer);
  assert.doesNotMatch(st.body.answer, /the sign-in is not fresh: run scarloop login/, 'the old words are gone');
  const c2 = await unnamedOn.stream(M1, { task: M1 });
  cannot(c2);
  assert.doesNotMatch(section(c2.body.answer, 'Checked:')[0], /off for this run/, 'in write mode with a fresh sign-in nothing is off');
});

test('I6 S54: checkNeeds on typed rows: an off MCP row meets an unnamed need only by CLASS (reach and effect), after files, named rows and the web have had their turn', async () => {
  const { chainCheck } = await needModule('./front-chain-helpers.mjs');
  const row = (id, covers, effect, off) => ({ id, kind: 'mcp', covers, effect, ready: false, off });
  const cat = (rows, extra = {}) => ({ rows, listed: [], overflow: 0, unclassified: [], web: false, mcpCount: rows.length, trusted: rows.length, off: rows.length, unreviewed: false, acp: [], conn: [], ...extra });
  const g = (needs) => ({ kind: 'work', needs });
  const off = row('mcp__a__send', ['outside', 'device'], 'write', ['read_mode']);
  // 1. covered by class: UNAVAILABLE with the first off row, flagged as not named
  const one = g([need('mail_send', 'outside', 'write', true, [])]);
  const c1 = await chainCheck(one, cat([row('mcp__z__other', ['outside', 'device'], 'write', ['sign_in']), off].sort((x, y) => (x.id < y.id ? -1 : 1)))); const r1 = c1.chk;
  assert.deepEqual(r1.states, [{ facet: 'mail_send', s: 'UNAVAILABLE', id: 'mcp__a__send', why: ['read_mode'], named: false }], 'the first off row in catalogue order');
  assert.equal(c1.verdict, 'unavailable');
  // 2. a class that does not cover the need stays BLOCKED (CANNOT): a row that reaches only the outside cannot meet a device need
  const outsideOnly = row('mcp__a__net', ['outside'], 'write', ['read_mode']);
  const dev = g([need('computer_use', 'device', 'write', false, [])]);
  const c2 = await chainCheck(dev, cat([outsideOnly])); const r2 = c2.chk;
  assert.equal(r2.states[0].s, 'BLOCKED');
  assert.equal(c2.verdict, 'cannot');
  // 3. a trusted READ-only row cannot cover a write need (effect), even if it were off
  const readRow = row('mcp__a__peek', ['outside', 'device'], 'read', ['read_mode']);
  assert.equal((await chainCheck(one, cat([readRow]))).chk.states[0].s, 'BLOCKED');
  // 4. the web still meets an unnamed outside read need before an off row is looked at
  const webRead = g([need('weather_lookup', 'outside', 'read', false, [])]);
  assert.equal((await chainCheck(webRead, cat([off], { web: true }))).chk.states[0].s, 'SAT');
  // 5. an unreviewed row (off is a string, not a reason list) never counts
  assert.equal((await chainCheck(one, cat([row('mcp__a__x', ['outside', 'device'], null, 'unreviewed')]))).chk.states[0].s, 'BLOCKED');
  // 6. a ready row the AI named still wins; a SAT need means PLAN
  const ready = { ...row('mcp__a__ok', ['outside', 'device'], 'write', null), ready: true };
  const named = g([need('mail_send', 'outside', 'write', true, ['mcp__a__ok'])]);
  assert.equal((await chainCheck(named, cat([ready, off]))).chk.states[0].s, 'SAT');
});

// The two mixed cells of the decision table, pinned. X41: one BLOCKED need plus one UNAVAILABLE need and nothing SAT
// is UNAVAILABLE (D1b), never CANNOT: a tool that exists and is off must be named, not reported absent. X42: one SAT
// need plus one UNAVAILABLE need is PLAN (D2, F12): a request with a part the run can do is never refused whole.
test('I6 D1b X41: through the real engine and the real catalogue builder, a BLOCKED need next to an UNAVAILABLE need (nothing SAT) is UNAVAILABLE with the id and "leave read mode", never CANNOT', async () => {
  const { buildCatalogue, settle } = await needModule('../src/front-door.mjs');
  const { chainCheck } = await needModule('./front-chain-helpers.mjs');
  // The facts a read-mode run gives for one trusted write tool: the row exists, is trusted, and is off for this run.
  const facts = { tools: [{ name: 'file.read', risk: 'read' }], coding: [], mcp: [{ name: 'mcp__mailer__send', trusted: 'write' }], canWrite: false, writable: true, mode: 'read', acp: [], connectors: [] };
  const cat = buildCatalogue(facts);
  const off = cat.rows.find((r) => r.id === 'mcp__mailer__send');
  assert.deepEqual(off.off, ['read_mode'], 'the fixture really is a trusted tool that is off only because of the mode');
  // MCP rows reach the outside (and the device); a tool that is off for this run but reaches only the outside leaves a device need absent.
  // (Every MCP row the harness builds covers both, so this cell is built from typed rows: the contract of checkNeeds, not a harness path.)
  cat.rows.find((r) => r.id === 'mcp__mailer__send').covers = ['outside'];
  const goal = goalOf([need('mail_send', 'outside', 'write', true, ['mcp__mailer__send']), need('computer_use', 'device', 'write', false, [])]);
  const { chk, verdict } = await chainCheck(goal, cat);
  assert.deepEqual(chk.states.map((x) => x.s), ['UNAVAILABLE', 'BLOCKED'], JSON.stringify(chk.states));
  assert.equal(verdict, 'unavailable', 'a BLOCKED need next to an UNAVAILABLE one, nothing SAT: UNAVAILABLE (D1b), not CANNOT');
  const out = settle(verdict, goal, chk, cat);
  assert.ok(out.answer.includes('mcp__mailer__send'), out.answer);
  assert.ok(out.answer.includes('leave read mode (Shift+Tab)'), out.answer);
  assert.match(out.reason, /^unavailable:read_mode mcp__mailer__send/);
  assert.ok(out.answer.includes('Missing: computer_use (device, write)'), 'the absent part is still listed');
  // Control: the same two needs with BOTH absent are CANNOT, and with both off are UNAVAILABLE, so the cell is decided by the mix.
  const both = goalOf([need('computer_use', 'device', 'write', false, []), need('screen_read', 'device', 'read', false, [])]);
  assert.equal((await chainCheck(both, cat)).verdict, 'cannot');
});

test('I6 D2 F12 X42: a files need the run can do next to a NAMED trusted tool that is off (read mode) is PLAN, not UNAVAILABLE: the run starts and front.unavailable is recorded', async (t) => {
  const edit = need('edit_code', 'files', 'write');
  const c = await doorSetup({ door: [goalOf([edit, SEND]), goalOf([SEND])], mcp: MAILER, deps: { acpAgents: {} } });
  t.after(() => c.stop());
  const mixed = await c.stream(M1, { task: M1, mode: 'read' });
  const f = front(mixed, 'plan');
  assert.notEqual(mixed.body.state, 'REFUSED', 'a request with a part the run can do is never refused whole');
  assert.ok(c.model.runs().length >= 1, 'the run started');
  assert.deepEqual(f.unavailable, [{ id: 'mcp__mailer__send', why: ['read_mode'] }], 'the off tool is recorded on the PLAN verdict');
  assert.deepEqual(f.blocked, []);
  // Control: without the files need the same request is UNAVAILABLE, so the PLAN above is decided by the one satisfiable need.
  const alone = await c.stream(unique(M1, 'alone'), { task: unique(M1, 'alone'), mode: 'read' });
  front(alone, 'unavailable');
});

// ---------------------------------------------------------------------------------------------------------------
// T3 paraphrases, T4 existing-tool cases, F3, F6, F12, F13.
test('T3 F3 RF-15: paraphrases of M1 and M2 give the documented table; a mail READ marked account:false is the documented PLAN', async (t) => {
  const facets = ['email_read', 'inbox_check', 'read_mail_inbox', 'gmail_access', 'mail_reply'];
  const rows = [];
  for (const f of facets) for (const account of [true, false]) for (const effect of ['read', 'write']) rows.push({ f, account, effect, want: effect === 'read' && !account ? 'plan' : 'cannot' });
  const door = [...rows.map((r) => goalOf([need(r.f, 'outside', r.effect, r.account)])),
    goalOf([], { kind: 'work' }), goalOf([], { kind: 'work' }), goalOf([...M1_GOAL.needs, need('save_summary', 'files', 'write')]),
    ...['computer_use', 'browser_open', 'open_chrome'].map((f) => goalOf([need(f, 'device', 'write', false)])),
    goalOf([need('webmail_screen', 'device', 'read', false)])];
  const c = await doorSetup({ door, deps: { acpAgents: {} } });
  t.after(() => c.stop());
  let k = 0;
  for (const [i, r] of rows.entries()) {
    const out = await c.post(unique(M1, 't3-' + i));
    assert.equal(out.body.front?.verdict, r.want, `${r.f} account:${r.account} ${r.effect}: ${JSON.stringify(out.body.front)}`);
    if (out.body.front?.verdict === 'cannot') k += 1;
  }
  process.stdout.write(`# T3 CANNOT ${k} of ${rows.length} mail variants (the rest are the documented PLAN: read-only, no account)\n`);
  const empty = await c.post(unique(M1, 'no-needs'));
  assert.equal(front(empty, 'unknown').why, 'invalid', 'a work goal with no needs is INVALID, never defaulted');
  front(await c.post(unique(M1, 'plus-files')), 'plan');
  for (const f of ['computer_use', 'browser_open', 'open_chrome']) cannot(await c.post(unique(M2, f)));
  cannot(await c.post(unique(M2, 'device-read')));
});

test('T4 F6 F12: a code task with an outside part is PLAN (the blocked part is recorded); a mixed request is PLAN; a plain question is PLAN', async (t) => {
  const c = await doorSetup({ door: [goalOf([need('edit_code', 'files', 'write'), need('push_remote', 'outside', 'write', true)]), goalOf([need('mail_send', 'outside', 'write', true), need('edit_code', 'files', 'write')]), TALK_GOAL] });
  t.after(() => c.stop());
  const a = await c.post(unique(CODE_TASK + ' then push it to github', 'f6'));
  assert.match(JSON.stringify(front(a, 'plan').blocked), /push_remote/);
  assert.deepEqual([...a.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md']);
  const b = await c.post(unique('email the report and fix the bug', 'f12'));
  assert.match(JSON.stringify(front(b, 'plan').blocked), /mail_send/);
  assert.notEqual(b.body.state, 'REFUSED');
  const q = await c.post(ASK);
  assert.equal(front(q, 'plan').kind, 'talk');
});

test('F13 RF-15: a shell-doable outside need named with shell.run is a documented false CANNOT (shell.run is files-only) and the re-send runs it', async (t) => {
  const c = await doorSetup({ door: [goalOf([need('git_push', 'outside', 'write', false, ['shell.run'])], { summary: 'git push the commit' })] });
  t.after(() => c.stop());
  const first = await c.stream('git push my commit', { task: 'git push my commit' });
  cannot(first);
  assert.ok(first.body.answer.includes('Missing: git_push (outside, write)'));
  const resend = await c.stream('git push my commit', { task: 'git push my commit' });
  assert.equal(resend.body.front.verdict, 'skip');
  assert.equal(resend.body.front.why, 'overruled');
  assert.deepEqual([...resend.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md'], 'the re-send is today\'s run');
});

test('F5 I11: a false CANNOT shows what was checked (ACP agents, MCP counts) and the same message re-sent within 10 minutes runs today\'s way once', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL, M1_GOAL, M1_GOAL] , deps: { acpAgents: {} } });
  t.after(() => c.stop());
  const a = await c.stream(M1, { task: M1 });
  cannot(a);
  assert.match(section(a.body.answer, 'Checked:')[0], /ACP agents installed/);
  const b = await c.stream(M1, { task: M1 });
  assert.equal(b.body.front.verdict, 'skip');
  assert.equal(b.body.front.why, 'overruled');
  assert.deepEqual([...b.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md']);
  assert.equal(c.model.doors().length, 1, 'the override made no door call');
  const third = await c.stream(M1, { task: M1 });
  cannot(third);
  assert.equal(c.doorLines().length, 2, 'exactly one signed line per settled verdict (two CANNOTs; the override has none)');
  for (const l of c.doorLines()) {
    assert.equal(l.tool, 'front.door');
    assert.equal(l.ruleId, 'local.front-door');
    assert.equal(l.ruleVersion, 1);
    assert.equal(l.state, 'DENIED');
    assert.match(String(l.reason), /^cannot/);
    assert.doesNotMatch(JSON.stringify(l), /connect my mail/, 'the message text is never in the signed line');
  }
  assert.equal(c.verify().ok, true);
});

test('I11: the override is keyed by session, folder and the scored text, and expires after 10 minutes', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL, M1_GOAL, M1_GOAL] });
  t.after(() => c.stop());
  const s1 = '12345678-1234-4234-8234-123456789abc';
  const s2 = '22345678-1234-4234-8234-123456789abc';
  cannot(await c.stream(M1, { task: M1, sessionId: s1 }));
  cannot(await c.stream(M1, { task: M1, sessionId: s2 }));
  assert.equal(c.model.doors().length, 2, 'another session is not overruled by the first one\'s refusal');
  assert.equal((await c.stream(M1.toUpperCase().replace(' ', '   '), { task: M1.toUpperCase().replace(' ', '   '), sessionId: s1 })).body.front.why, 'overruled', 'case and spacing do not change the key');
  c.clock.t += 11 * 60_000;
  cannot(await c.stream(M1, { task: M1, sessionId: s2 }));
  assert.equal(c.model.doors().length, 3, 'after 10 minutes the same message is scored again');
});

test('F7 I14 RF-1: a follow-up of 6 or more words is scored on its own words (ctx recorded); under 6 words with context is skipped; a short message with no context is scored', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL, TALK_GOAL] });
  t.after(() => c.stop());
  const sid = '12345678-1234-4234-8234-123456789abc';
  const task = 'please send the draft to John now';
  const wrapped = 'Earlier in this session I asked:\n- ' + M2 + '\n\nNow: ' + task;
  const r = await c.stream(wrapped, { task, sessionId: sid });
  cannot(r);
  assert.match(r.body.answer, /\(scored on this message alone\)/);
  const sent = c.model.doors()[0].request.messages[1].content;
  assert.ok(sent.includes(task) && !sent.includes('Earlier in this session') && !sent.includes(M2), 'the door was shown the typed message only, never the earlier turns');
  assert.equal((await until(() => c.events().at(-1))).ctx, true);
  const short = await c.stream('Earlier in this session I asked:\n- ' + M2 + '\n\nNow: yes do it', { task: 'yes do it', sessionId: sid });
  assert.equal(short.body.front.verdict, 'skip');
  assert.equal(short.body.front.why, 'short_followup');
  assert.equal(c.model.doors().length, 1);
  const bare = await c.stream('hi', { task: 'hi', sessionId: sid });
  front(bare, 'plan');
  assert.equal(c.model.doors().length, 2, 'a short message with no context (prompt equals task) IS scored');
});

// ---------------------------------------------------------------------------------------------------------------
// RF-6 / I5 / census at run time: an unclassified tool forbids CANNOT (D2).
test('RF-5 I9: at run time an unclassified tool forbids CANNOT and UNAVAILABLE: M1 becomes PLAN with front.unclassified (fail open)', async (t) => {
  const { TOOL_CLASS } = await needModule('../src/front-door.mjs');
  const table = Object.fromEntries(Object.entries(TOOL_CLASS).filter(([k]) => k !== 'web.read'));
  const c = await doorSetup({ door: [M1_GOAL, goalOf([SEND])], mcp: MAILER, deps: { acpAgents: {}, frontDoorClassTable: table } });
  t.after(() => c.stop());
  const r = await c.stream(M1, { task: M1 });
  const f = front(r, 'plan');
  assert.match(JSON.stringify(f.unclassified), /web\.read/);
  const u = await c.stream(unique(M1, 'u'), { task: unique(M1, 'u'), mode: 'read' });
  front(u, 'plan');
});

// A fixed pause between a settled run and the next start keeps the sub-second timing of the chain honest.
void wait; void fakeMcp; void reply; void sha256; void WEB_GOAL;
