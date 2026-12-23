// code review round 1 (written before the code): the sign-in is checked when a write lands for the OUTSIDE agents too
// (makeAcpGate: `scarloop acp run`, a held ACP job, a team piece, the job's MCP shell.run), for a memory save after the
// person's yes, and the run view names why a run was stopped.
//
// Tests (contract rows):
//   W0  src/harness.mjs exports the S2c words and notFreshWords
//   O1-acp-run-write   a handed-over file.write after the sign-in went stale: nothing on disk, a signed DENIED
//                      gateway.SESSION_NOT_FRESH line, STALE_WORDS in the agent's error and in the person's step
//   O2-acp-permission  the agent's own edit permission on a stale sign-in: refused without asking; and a person's yes that
//                      arrives after the sign-in went stale is refused the same way
//   O3-held-job        the same for a held ACP job (POST /v1/acp-jobs, steps mode)
//   O4-team-piece      the same for a team piece's run (POST /v1/acp-runs with confine: true, what team-run.mjs posts)
//   O5-mcp-shell       the job's MCP shell.run (op 'tool', scarloop_run) on a stale sign-in: refused, signed, nothing ran
//   O6-memory-save     a save whose yes arrives after the sign-in went stale writes no note (STALE_WORDS); the sign-in is
//                      read at save time (not the run-start latch); an aborted run is not "you said no"
//   O8-ui-stopped      the run view of a CANCELLED run stopped by the sign-out says 'stopped: ' + SIGNED_OUT_WORDS
//
// Scratch harnesses only: a temp home, a fake keychain, a scripted fetch whose /heartbeat answers cloud.beat, a clock
// moved by tick(ms), the scripted ACP agent test/fixtures/fake-acp-agent.mjs (no model at all). The sign-in goes stale
// exactly as in test/fresh-writes.test.mjs (heartbeat 503, the clock moved past the fresh window, one beatNow()).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { createMemoryRun } from '../src/memory-run.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const RULE = 'gateway.SESSION_NOT_FRESH';

// The contract words (literal: the tests hold the text, not the code's own constant).
const STALE_WORDS = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
const SIGNED_OUT_WORDS = 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.';
// A refused command (shell.run) says this instead.
const STALE_COMMAND_WORDS = 'your sign-in is not fresh, so nothing was run or written. Use file.read, file.search or code.search to look; commands do not run until the sign-in is fresh. If this computer is offline, that happens by itself when it is back; if it stays like this, run `scarloop login`.';

// A scratch harness with the fake ACP agent. agentArgs: argv flags for the fake (a job's agent gets a stripped env).
async function outside({ agentArgs = [] } = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'a.txt'), 'old\n');
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }],
    [/\/heartbeat$/, () => ({ status: cloud.beat })],
  ]);
  let clock = 1_000_000;
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome,
    sandboxBinary: existsSync(RUNNER) ? RUNNER : null, askTimeoutMs: 5_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const deps = { ...makeDeps({ ...opts, makeProvider: () => { throw new Error('an outside-agent run called a Scarloop model'); } }),
    acpAgents: { fake: { command: process.execPath, args: [FAKE, ...agentArgs], label: 'fake agent' } },
    env: { ...process.env } };
  const h = await startHarness(deps);
  const c = { h, proj, home, cloud, beats: [], tick: (ms) => { clock += ms; } };
  return c;
}

// The sign-in goes stale: the heartbeat fails and the clock moves past the fresh window.
const goStale = async (c) => { c.cloud.beat = 503; c.tick(100_000); c.beats.push(await c.h.beatNow()); };

const script = (steps) => JSON.stringify(steps);
const auditLines = (c) => readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const deniedFresh = (c) => auditLines(c).filter((l) => l.state === 'DENIED' && l.ruleId === RULE);
const lineList = (c) => JSON.stringify(auditLines(c).map((l) => `${l.tool}:${l.state}:${l.ruleId}`));
const said = (events) => events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text);
const show = (r) => JSON.stringify({ status: r.status, body: r.body, events: r.events.map((e) => e.type + (e.state ? ':' + e.state : '') + (e.ruleId ? ':' + e.ruleId : '') + (e.text ? ':' + String(e.text).slice(0, 300) : '')) }).slice(0, 4000);

// One `scarloop acp run` (POST /v1/acp-runs). onEvent(e, token) sees every event as it comes.
async function acpRun(c, body, onEvent = () => {}) {
  const events = [];
  let token = null;
  const r = await harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, ...body }, (e) => {
    events.push(e);
    if (e.type === 'run') token = e.cancelToken;
    onEvent(e, token);
  }, 60_000);
  return { status: r.status, body: r.body, events };
}
const answer = (c, e, token, allow) => harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { cancelToken: token, id: e.id, allow });

// The run goes stale once its stream has started; the agent pauses first so the beat is answered before it acts.
function staleOnStart(c) {
  const box = { p: null };
  box.on = (e) => { if (e.type === 'run' && !box.p) { box.p = goStale(c); box.p.catch(() => {}); } };
  return box;
}


test('W0: src/harness.mjs exports the S2c words and notFreshWords', async () => {
  const H = await import('../src/harness.mjs');
  assert.equal(H.STALE_WORDS, STALE_WORDS);
  assert.equal(H.SIGNED_OUT_WORDS, SIGNED_OUT_WORDS);
  assert.equal(typeof H.notFreshWords, 'function', 'notFreshWords is not exported');
  assert.equal(H.notFreshWords('SIGNED_OUT'), SIGNED_OUT_WORDS);
  assert.equal(H.notFreshWords('STALE'), STALE_WORDS);
  assert.equal(H.notFreshWords('READY'), STALE_WORDS);
  assert.equal(H.SIGNED_OUT_STOP, undefined, 'SIGNED_OUT_STOP is removed');
});

test('O1-acp-run-write: an outside agent\'s handed-over write after the sign-in went stale lands nothing; the agent and the person read STALE_WORDS', async (t) => {
  const c = await outside();
  t.after(() => c.h.stop());
  const s = staleOnStart(c);
  const r = await acpRun(c, { agent: 'fake', mode: 'auto', prompt: script([
    { do: 'pause', ms: 1500 },
    { do: 'read', path: 'a.txt' },
    { do: 'write', path: 'o1.txt', content: 'written while stale\n' },
    { do: 'say', text: 'end' },
  ]) }, s.on);
  await s.p;
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(r.status, 200, show(r));
  assert.equal(existsSync(join(c.proj, 'o1.txt')), false, 'a handed-over write landed on a stale sign-in');
  const texts = said(r.events);
  assert.equal(texts[0], 'read: "old\\n"', 'looking at files still works: ' + JSON.stringify(texts));
  const err = texts.find((x) => x.startsWith('write: '));
  assert.ok(err && err.startsWith('write: error '), 'the agent was not told the write failed: ' + JSON.stringify(texts));
  assert.ok(err.includes(STALE_WORDS), 'the agent\'s error does not hold STALE_WORDS: ' + err);
  const lines = deniedFresh(c);
  assert.equal(lines.length, 1, 'one signed DENIED gateway.SESSION_NOT_FRESH line: ' + lineList(c));
  assert.equal(lines[0].reason, STALE_WORDS);
  assert.equal(lines[0].ruleVersion, 0);
  const steps = r.events.filter((e) => e.type === 'step' && e.state === 'DENIED' && e.ruleId === RULE);
  assert.equal(steps.length, 1, 'the person sees the refusal: ' + show(r));
  assert.equal(steps[0].reason, STALE_WORDS);
  assert.ok(!r.events.some((e) => e.type === 'step' && e.tool === 'file.write' && e.state === 'VERIFIED'), show(r));
  const v = verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, 'the signed chain verifies: ' + JSON.stringify(v));
});

test('O2-acp-permission: an outside agent\'s edit permission on a stale sign-in is refused without asking; a yes that arrives after the sign-in went stale is refused too', async (t) => {
  // (a) stale before the agent asks: the person is never asked.
  const c = await outside();
  t.after(() => c.h.stop());
  const s = staleOnStart(c);
  const asked = [];
  const r = await acpRun(c, { agent: 'fake', mode: 'ask', prompt: script([
    { do: 'pause', ms: 1500 },
    { do: 'ask', kind: 'edit', title: 'Edit a.txt', rawInput: { path: 'a.txt' } },
  ]) }, (e, token) => {
    s.on(e);
    // Should a question come anyway, answer no at once (the test fails on the ask, not on a timeout).
    if (e.type === 'ask') { asked.push(e); answer(c, e, token, false).catch(() => {}); }
  });
  await s.p;
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(r.status, 200, show(r));
  assert.deepEqual(asked, [], 'the person was asked a question that cannot succeed');
  assert.deepEqual(said(r.events), ['ask: reject'], show(r));
  const a = deniedFresh(c);
  assert.equal(a.length, 1, 'one signed DENIED line: ' + lineList(c));
  assert.equal(a[0].tool, 'acp.edit');
  assert.equal(a[0].ruleVersion, 0);
  assert.equal(a[0].reason, STALE_WORDS);
  assert.equal(readFileSync(join(c.proj, 'a.txt'), 'utf8'), 'old\n');

  // (b) fresh when asked; the person's yes arrives after the sign-in went stale.
  const d = await outside();
  t.after(() => d.h.stop());
  let pending = null;
  const r2 = await acpRun(d, { agent: 'fake', mode: 'ask', prompt: script([
    { do: 'ask', kind: 'edit', title: 'Edit a.txt', rawInput: { path: 'a.txt' } },
  ]) }, (e, token) => {
    if (e.type !== 'ask' || pending) return;
    pending = (async () => { await goStale(d); await answer(d, e, token, true); })();
    pending.catch(() => {});
  });
  assert.ok(pending, 'the edit was asked while the sign-in was fresh: ' + show(r2));
  await pending;
  assert.deepEqual(d.beats, ['STALE']);
  assert.deepEqual(said(r2.events), ['ask: reject'], 'a yes on a stale sign-in was passed to the agent: ' + show(r2));
  const b = deniedFresh(d);
  assert.equal(b.length, 1, 'one signed DENIED line: ' + lineList(d));
  assert.equal(b[0].tool, 'acp.edit');
  assert.equal(b[0].ruleVersion, 0);
  assert.equal(b[0].reason, STALE_WORDS);
  assert.ok(!auditLines(d).some((l) => l.tool === 'acp.edit' && l.state === 'UNCERTAIN'), 'the edit was allowed: ' + lineList(d));
  assert.equal(r2.body?.permissions?.allowed, 0, JSON.stringify(r2.body?.permissions));
});

test('O3-held-job: a held ACP job\'s handed-over write after the sign-in went stale lands nothing (signed SESSION_NOT_FRESH, STALE_WORDS)', async (t) => {
  const c = await outside();
  t.after(() => c.h.stop());
  const opened = await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'open', agent: 'fake', cwd: c.proj }, 30_000);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  const events = [];
  const s = staleOnStart(c);
  const r = await harnessStream(c.h.socketPath, '/v1/acp-jobs', { op: 'prompt', jobId, text: script([
    { do: 'pause', ms: 1500 },
    { do: 'write', path: 'j.txt', content: 'written while stale\n' },
  ]) }, (e) => { events.push(e); s.on(e); }, 30_000);
  await s.p;
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(existsSync(join(c.proj, 'j.txt')), false, 'a held job\'s write landed on a stale sign-in');
  const lines = deniedFresh(c);
  assert.equal(lines.length, 1, 'one signed DENIED line: ' + lineList(c));
  assert.equal(lines[0].reason, STALE_WORDS);
  const steps = events.filter((e) => e.type === 'step' && e.state === 'DENIED' && e.ruleId === RULE);
  assert.equal(steps.length, 1, 'the job stream shows the refusal: ' + JSON.stringify(events).slice(0, 3000));
  assert.equal(steps[0].reason, STALE_WORDS);
  await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'close', jobId }, 10_000);
});

test('O4-team-piece: a team piece\'s run (confined) writes nothing after the sign-in went stale (signed SESSION_NOT_FRESH, STALE_WORDS)', async (t) => {
  // A team piece is one POST /v1/acp-runs with confine: true (src/team-run.mjs); the same gate, confined to the folder.
  const c = await outside();
  t.after(() => c.h.stop());
  const s = staleOnStart(c);
  const r = await acpRun(c, { agent: 'fake', mode: 'auto', confine: true, prompt: script([
    { do: 'pause', ms: 1500 },
    { do: 'write', path: 'piece.txt', content: 'written while stale\n' },
  ]) }, s.on);
  await s.p;
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(r.status, 200, show(r));
  assert.equal(existsSync(join(c.proj, 'piece.txt')), false, 'a team piece\'s write landed on a stale sign-in');
  const err = said(r.events).find((x) => x.startsWith('write: '));
  assert.ok(err?.includes(STALE_WORDS), 'the agent\'s error does not hold STALE_WORDS: ' + err);
  const lines = deniedFresh(c);
  assert.equal(lines.length, 1, 'one signed DENIED line: ' + lineList(c));
  assert.equal(lines[0].reason, STALE_WORDS);
});

test('O5-mcp-shell: the outside agent\'s MCP shell.run (scarloop_run) on a stale sign-in is refused with a signed SESSION_NOT_FRESH line; nothing runs', async (t) => {
  // The job secret only reaches the agent (in session/new's mcpServers); the fake records it with --events-file.
  const evDir = mkdtempSync(join(tmpdir(), 'qv-o5-'));
  const evFile = join(evDir, 'events.jsonl');
  const c = await outside({ agentArgs: ['--events-file', evFile] });
  t.after(() => c.h.stop());
  const opened = await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'open', agent: 'fake', cwd: c.proj }, 30_000);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  const news = readFileSync(evFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'session/new');
  const secret = news[0]?.mcpServers?.[0]?.env?.find((e) => e.name === 'SCARLOOP_JOB_SECRET')?.value;
  assert.equal(typeof secret, 'string', 'the job secret was not in session/new: ' + JSON.stringify(news));
  // A prompt in progress (a Scarloop tool runs only inside one); once its stream started: stale, then the MCP call.
  let call = null;
  const events = [];
  const r = await harnessStream(c.h.socketPath, '/v1/acp-jobs', { op: 'prompt', jobId, text: script([{ do: 'pause', ms: 3000 }]) }, (e) => {
    events.push(e);
    if (e.type !== 'run' || call) return;
    call = (async () => {
      await goStale(c);
      return harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'tool', jobId, secret, tool: 'scarloop_run', args: { command: 'touch', args: ['ran.txt'] } }, 30_000);
    })();
    call.catch(() => {});
  }, 30_000);
  assert.ok(call, 'the prompt never started: ' + JSON.stringify(r.body));
  const got = await call;
  assert.deepEqual(c.beats, ['STALE']);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(typeof got.body.refused, 'string', 'the call was not refused: ' + JSON.stringify(got.body));
  assert.ok(got.body.refused.includes(STALE_COMMAND_WORDS), 'the refusal does not hold STALE_COMMAND_WORDS: ' + got.body.refused);
  assert.equal(existsSync(join(c.proj, 'ran.txt')), false, 'the command ran on a stale sign-in');
  const lines = deniedFresh(c).filter((l) => l.tool === 'shell.run');
  assert.equal(lines.length, 1, 'one signed DENIED shell.run line: ' + lineList(c));
  assert.equal(lines[0].reason, STALE_COMMAND_WORDS);
  const steps = events.filter((e) => e.type === 'step' && e.tool === 'shell.run');
  assert.equal(steps.length, 1, JSON.stringify(events).slice(0, 3000));
  assert.equal(steps[0].state, 'DENIED');
  assert.equal(steps[0].ruleId, RULE);
  await harnessRequest(c.h.socketPath, 'POST', '/v1/acp-jobs', { op: 'close', jobId }, 10_000);
});

// ---- O6: memory save -------------------------------------------------------------------------------------------------
// memory-run.mjs directly, with a stand-in chain (the save table itself is runtime/memory-chain.ts and has its own tests):
// decideSave asks when the point's signin is 'ok' and refuses 'signin' otherwise; pick is incomplete (no notes).
// o.fresh is the harness's freshNow (async); o.notFreshWords() gives the words the harness would say
// (() => notFreshWords(state.name)); o.signal is the run's cancel signal.
const MESSAGE = 'remember: on Sundays the shop closes at 7 pm';
const REM = { name: 'shop-hours', quote: 'on Sundays the shop closes at 7 pm', about: ['shop-hours'], needed_for: [], kind: 'fact' };

function memoryRig() {
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-o6-notes-'));
  const points = [];
  const chain = {
    clauses: null,
    pick: () => ({ complete: false, fault: true }),
    decideSave: async (point) => { points.push(point); return point.signin === 'ok' ? { verdict: 'ask', rule: 'stand-in' } : { verdict: 'refuse', say: 'signin', rule: 'stand-in' }; },
  };
  const run = createMemoryRun({ notesDir, chain, now: () => Date.UTC(2026, 11, 1) });
  const writes = [];
  const invoke = async (tool, args) => {
    writes.push({ tool, args });
    writeFileSync(join(notesDir, args.name + '.txt'), args.text);
    return { outcome: 'success', value: { verification: { status: 'confirmed' }, readbackDigest: 'd'.repeat(64) } };
  };
  const save = async (o) => {
    const m = run.begin();
    await run.choose(m, { front: { verdict: 'plan', goal: { v: 2, kind: 'talk', about: ['shop-hours'], remember: REM } }, sessionId: 's-1', runId: 'r-1',
      message: MESSAGE, mode: 'ask', scan: () => ({ ok: true }), lessons: [], invoke, notFreshWords: () => STALE_WORDS, ...o });
    return m;
  };
  return { notesDir, points, writes, save, noteFile: join(notesDir, REM.name + '.txt') };
}

test('O6-memory-save: a yes that arrives after the sign-in went stale writes no note; the sign-in is read at save time; an aborted run is not "you said no"', async () => {
  // (a) fresh when asked, stale when the yes arrives.
  const a = memoryRig();
  let stale = false;
  let askedA = 0;
  const ma = await a.save({ writable: true, fresh: async () => !stale, ask: async () => { askedA += 1; stale = true; return true; } });
  assert.equal(askedA, 1, 'the person was asked');
  assert.equal(a.writes.length, 0, 'the note was written after the sign-in went stale');
  assert.equal(existsSync(a.noteFile), false);
  assert.equal(ma.view.notSaved, STALE_WORDS, 'the refusal does not say STALE_WORDS: ' + JSON.stringify(ma.view.saved));

  // (b) the run started stale (writable false) but the sign-in is fresh when the save is decided: it is asked and saved.
  const b = memoryRig();
  let askedB = 0;
  const mb = await b.save({ writable: false, fresh: async () => true, ask: async () => { askedB += 1; return true; } });
  assert.equal(b.points[0]?.signin, 'ok', 'signinOk came from the run-start latch, not from fresh() at save time: ' + JSON.stringify(b.points[0]));
  assert.equal(askedB, 1);
  assert.equal(mb.view.notSaved, undefined, JSON.stringify(mb.view.saved));
  assert.equal(existsSync(b.noteFile), true);

  // (c) the run was cancelled before the answer: not reported as "you said no".
  const c = memoryRig();
  const ctl = new AbortController();
  const mc = await c.save({ writable: true, fresh: async () => true, signal: ctl.signal, ask: async () => { ctl.abort(); return false; } });
  assert.equal(c.writes.length, 0);
  assert.notEqual(mc.view.notSaved, 'you said no', 'a cancelled run was reported as the person saying no');
  assert.equal(mc.view.notSaved, 'the run was cancelled before an answer');
});

// ---- O8: the run view -----------------------------------------------------------------------------------------------

test('O8-ui-stopped: the run view of a CANCELLED run stopped by the sign-out says why', async () => {
  // attentionOf (src/ui.mjs): the one line a finished run shows when something needs attention.
  const ui = await import('../src/ui.mjs');
  const body = (stoppedBy) => ({ runId: 'r-1', state: 'CANCELLED', stoppedBy, writable: true, mode: 'ask', answer: null, toolCalls: [], obligations: [],
    error: null, runOutcome: null, readCheck: null, endReason: 'cancelled' });
  const line = ui.attentionOf(body(SIGNED_OUT_WORDS));
  assert.ok(String(line).includes('stopped: ' + SIGNED_OUT_WORDS), 'the view does not say why the run stopped: ' + line);
  // A plain cancel names no reason.
  const plain = ui.attentionOf(body(null));
  assert.ok(!String(plain).includes('stopped: '), 'a plain cancel was given a reason: ' + plain);
});
