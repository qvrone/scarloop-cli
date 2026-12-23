// The per-run hard caps, the price rule, the unattended warning, the refusal path and the teardown, as tests that CAN
// go red. Why this file exists: an independent review broke each of these in turn (removed the prompt-count check,
// removed the session-count check, made unattended() a no-op, took the acp price from the price file) and all 23 tests
// of acp-model.test.mjs stayed green. The caps are the only bound on how much of the owner's own Claude an unattended
// run can use, so a green here must mean something.
//
// Same fixtures as acp-model.test.mjs: the real harness (no deps.makeProvider), the real ACP client, a scripted fake adapter on
// a private PATH, a spy on every route to a Scarloop model. Evidence rule: counts of processes and prompts are read from the fake
// adapter's OWN log, never from the code under test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { harnessAttach, harnessRequest } from '../src/harness-client.mjs';
import { M1, M1_GOAL, doorSetup, join as pjoin, main, makeDeps } from './front-helpers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { startRepl } from '../src/repl.mjs';
import { sessionStore } from '../src/sessions.mjs';
import { tempHome } from './helpers.mjs';
import { ACP_NOMINAL_PRICE, ACP_UNATTENDED_WARNING, ACP_UNATTENDED_MAX_PROMPTS } from '../src/providers.mjs';
import { rlmPriceFor } from '../src/harness.mjs';
import { ACP, CODE_GOAL, CODE_TASK, SIGNED_OUT, acpSetup, answer, callTools, doorGoal } from './acp-model-helpers.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pids, ms = 4000) {
  const end = Date.now() + ms;
  while (pids.some(alive) && Date.now() < end) await wait(50);
  return !pids.some(alive);
}
/** A leaked agent process must be a NAMED failure, never a hang at process exit: kill what is left, then say so. */
function reap(pids) {
  const left = pids.filter(alive);
  for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  return left;
}
const acpScratchFolders = () => readdirSync(tmpdir()).filter((n) => n.startsWith('acp-model-'));
const MIN = 60_000;
/** n rounds of "write a file", then an answer: a loop that wants n + 1 model rounds. */
const rounds = (n, prefix = 'r') => [...Array.from({ length: n }, (_, i) => callTools(['file.write', { path: `${prefix}${i + 1}.txt`, content: `${i + 1}\n` }])), answer('done')];
const has = (c, name) => existsSync(pjoin(c.project, name));

// ---------------------------------------------------------------------------------------------------------------
// 14 (I12) the hard caps, through the real harness and the acpLimits seam.
test('14a prompt cap: a loop that wants 6 rounds with a cap of 3 sends exactly 3 prompts (read from the adapter), ends INCOMPLETE naming the limit, and never tries another model', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: rounds(5) }, deps: { acpLimits: { prompts: 3 } } });
  t.after(() => c.stop());
  const r = await c.post('write five files', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.state, 'INCOMPLETE', JSON.stringify({ state: r.body.state, error: r.body.error }));
  assert.match(String(r.body.error), /limit of 3 prompts/, 'the error names the limit and what it counts');
  assert.match(String(r.body.error), /does not switch to another model/);
  assert.equal(c.adapter.prompts().length, 3, 'the adapter received exactly the capped number of prompts: the check runs BEFORE the fourth is sent');
  assert.equal(r.body.acp?.prompts, 3);
  assert.equal(r.body.acp?.cap?.prompts, 3);
  assert.equal(r.body.model, ACP, 'the model id stays acp:claude');
  assert.equal(has(c, 'r3.txt'), true, 'the three allowed rounds ran');
  assert.equal(has(c, 'r4.txt'), false, 'the fourth never happened');
  assert.equal(c.spy.count(), 0, 'and nothing was handed to a Scarloop model');
  assert.equal(c.keychain.modelKeyReads(), 0);
});

test('14a-control the same loop under the default cap runs to its answer (so the cap above is what stopped the run, not the fixture)', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: rounds(5) } });
  t.after(() => c.stop());
  const r = await c.post('write five files', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.state, 'VERIFIED', JSON.stringify({ state: r.body.state, error: r.body.error }));
  assert.equal(c.adapter.prompts().length, 6);
  assert.equal(has(c, 'r5.txt'), true);
});

test('14b session cap: with a cap of 1 agent process the front door takes the one, the loop is refused a second, nothing else starts', async (t) => {
  const c = await acpSetup({ door: 'on', adapterOptions: { replies: [doorGoal(CODE_GOAL), ...rounds(2)] }, deps: { acpLimits: { sessions: 1 } } });
  t.after(() => c.stop());
  const r = await c.post(CODE_TASK, { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.state, 'INCOMPLETE', JSON.stringify({ state: r.body.state, error: r.body.error }));
  assert.match(String(r.body.error), /limit of 1 agent processes/);
  assert.equal(c.adapter.spawns().length, 1, 'the adapter started ONE process: the door\'s. The loop\'s open was refused before it spawned');
  assert.equal(r.body.acp?.sessions, 1);
  assert.equal(r.body.acp?.cap?.sessions, 1);
  assert.equal(r.body.model, ACP);
  assert.equal(c.spy.count(), 0);
});

test('14c unattended: a scheduled run on acp:claude is bound by the tighter unattended cap and its result carries the warning; the same run attended is not', async (t) => {
  const limits = { prompts: 10, unattendedPrompts: 2 };
  // Control first: attended, the same loop and the same limits go past the unattended number.
  const a = await acpSetup({ door: 'off', adapterOptions: { replies: rounds(5) }, deps: { acpLimits: limits } });
  t.after(() => a.stop());
  const attended = await a.post('write five files', { model: ACP });
  assert.equal(attended.body.state, 'VERIFIED', JSON.stringify({ state: attended.body.state, error: attended.body.error }));
  assert.ok(a.adapter.prompts().length > 2, 'attended, the run is not held to the unattended cap');
  assert.equal(attended.body.acp?.warnings, undefined, 'an attended run carries no unattended warning');
  assert.equal(attended.body.acp?.cap?.prompts, 10);

  // The scheduled run: same loop, same limits, fired by the scheduler with nobody watching.
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: [[{ do: 'pause', ms: 1500 }, { do: 'say', text: callTools(['file.write', { path: 's1.txt', content: '1\n' }]) }], ...rounds(5, 's').slice(1)] }, deps: { acpLimits: limits } });
  t.after(() => c.stop());
  assert.equal(settingsStore(c.home).save({ defaultModel: ACP }), true);
  const made = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'once', when: 'in 1m', task: 'write five files', cwd: c.project, zone: 'UTC' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const sessionId = made.body.schedule.sessionId;
  c.clock.t += 2 * MIN;
  await c.h.beatNow();
  const fired = await c.h.tickSchedules();
  assert.equal(fired.length, 1, 'the schedule fired once');
  // The run is still thinking (the adapter pauses 1.5 s): attach to read its own result.
  const seen = await harnessAttach(c.h.socketPath, sessionId, () => {}, 30_000);
  await fired[0].run;
  assert.equal(seen.attached?.state, 'running', 'attached while the scheduled run was going');
  assert.equal(seen.status, 200, JSON.stringify(seen.body).slice(0, 300));
  assert.equal(c.adapter.prompts().length, 2, 'the unattended run sent exactly the unattended number of prompts, read from the adapter');
  assert.deepEqual(seen.body.acp?.warnings, [ACP_UNATTENDED_WARNING], 'the run result carries the unattended warning');
  assert.equal(seen.body.acp?.cap?.prompts, 2, 'and shows the cap it was held to');
  assert.equal(seen.body.state, 'INCOMPLETE');
  assert.match(String(seen.body.error), /limit of 2 prompts/);
  assert.equal(c.spy.count(), 0);
});

test('14c-const the unattended cap is tighter than the attended one and the warning says whose sign-in and that nobody watches', () => {
  assert.ok(ACP_UNATTENDED_MAX_PROMPTS < 80);
  assert.match(ACP_UNATTENDED_WARNING, /your own Claude sign-in with nobody watching/);
  assert.match(ACP_UNATTENDED_WARNING, /billing is your Claude sign-in's/);
  assert.doesNotMatch(ACP_UNATTENDED_WARNING, /no money moves|\$|dollar/i);
});

// ---------------------------------------------------------------------------------------------------------------
// 7.4 the warning at the entry points a person uses to start work nobody watches.
test('14d `scarloop schedule` on acp:claude prints the billing warning, and the create response carries it; with another default model neither does', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: [answer('x')] } });
  t.after(() => c.stop());
  const cliDeps = () => ({ ...makeDeps(c.opts), env: c.env, localZone: 'UTC' });
  // Control: the saved provider is Sarvam, no acp default: no warning anywhere.
  const plain = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'once', when: 'in 1h', task: 'a plain task', cwd: c.project, zone: 'UTC' });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(plain.body.warnings, undefined, 'no acp default, no warning');
  const plainCli = await main(['schedule', 'in', '1h', 'another', 'plain', 'task'], cliDeps());
  assert.equal(plainCli.code, 0, plainCli.stderr);
  assert.doesNotMatch(plainCli.stdout, /Claude sign-in/);
  // The person chooses acp:claude as the default: both entry points say what an unattended run costs them.
  assert.equal(settingsStore(c.home).save({ defaultModel: ACP }), true);
  const api = await harnessRequest(c.h.socketPath, 'POST', '/v1/schedules', { kind: 'once', when: 'in 1h', task: 'acp task', cwd: c.project, zone: 'UTC' });
  assert.equal(api.status, 200, JSON.stringify(api.body));
  assert.deepEqual(api.body.warnings, [ACP_UNATTENDED_WARNING]);
  const cli = await main(['schedule', 'in', '1h', 'acp', 'cli', 'task'], cliDeps());
  assert.equal(cli.code, 0, cli.stderr);
  assert.ok(cli.stdout.includes(ACP_UNATTENDED_WARNING), cli.stdout);
  assert.doesNotMatch(cli.stdout + cli.stderr, /no money moves/i);
  assert.equal(c.adapter.spawns().length, 0, 'making a schedule starts no agent process');
});

test('14e /autonomous on acp:claude announces the unattended warning before its first turn; on another model it does not', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: [answer('nothing to do')] } });
  t.after(() => c.stop());
  const events = [];
  const r = await c.stream('work on the objective', { model: ACP, mode: 'auto', sessionId: randomUUID(), autonomous: { objective: 'keep the project tidy', gates: ['true'], maxTurns: 1 }, onEvent: (e) => events.push(e) });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const warns = events.filter((e) => e.type === 'warning');
  assert.deepEqual(warns.map((e) => e.text), [ACP_UNATTENDED_WARNING]);
  const firstTurn = events.findIndex((e) => e.type === 'autonomous' && e.phase === 'turn');
  assert.ok(firstTurn > events.indexOf(warns[0]), 'the warning comes before the first turn');
  assert.ok(c.adapter.spawns().length >= 1, 'it really went to the adapter');
  // Control: a scripted (non-acp) model, same request shape: no warning.
  const s = await doorSetup({ frontDoor: 'off', run: [{ text: 'ok' }] });
  t.after(() => s.stop());
  const ev2 = [];
  const r2 = await s.stream('work on the objective', { mode: 'auto', sessionId: randomUUID(), autonomous: { objective: 'keep the project tidy', gates: ['true'], maxTurns: 1 }, onEvent: (e) => ev2.push(e) });
  assert.equal(r2.status, 200, JSON.stringify(r2.body).slice(0, 300));
  assert.equal(ev2.filter((e) => e.type === 'warning').length, 0);
  assert.ok(ev2.some((e) => e.type === 'autonomous' && e.phase === 'turn'), 'the control loop did run its turn');
});

test('14f the REPL shows the unattended warning the harness sends: after /heartbeat and before the first /autonomous turn; a control without a warning shows none', async () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  const session = () => ({ id, turns: [], save: () => {}, goal: () => store.goal(id), setGoal: (g) => store.setGoal(id, g) });
  const view = { id: 'abcdef12-0000-4000-8000-000000000000', kind: 'every', state: 'active', every: 'every 30 min', nextLocal: '2026-11-13 12:00 Asia/Kolkata', nextUtc: '06:30 UTC', followsGoal: false, task: 'tidy', sessionId: id, runs: [] };
  const proof = { state: 'VERIFIED', ruleId: 'local.schedule', ruleVersion: 1 };
  const mk = ({ warnings, event }) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (x) => { text += x; });
    const schedules = { create: async () => ({ status: 200, body: { schedule: view, proof, ...(warnings ? { warnings } : {}) } }), list: async () => ({ status: 200, body: { schedules: [] } }), cancel: async () => ({ status: 200, body: {} }) };
    const runTask = async (_p, onEvent) => { if (event) onEvent(event); return { status: 200, body: { runId: randomUUID(), state: 'STOPPED', sessionSaved: true, autonomous: { state: 'STOPPED', stoppedBy: 'the turn limit (1)', turns: 1, tokens: 1, elapsedMs: 1, checks: [] } } }; };
    const done = startRepl({ input, output, mode: { color: false }, info: { version: '0', workspace: 'w', model: 'Sarvam', project: '/p' }, runTask, audit: async () => ({ stdout: '' }), session: session(), schedules });
    const send = async (line, until = /\n/) => { const at = text.length; input.write(line + '\n'); for (let k = 0; k < 200 && !until.test(text.slice(at)); k++) await wait(10); await wait(30); return text.slice(at); };
    return { send, close: async () => { input.end(); await done; } };
  };
  const warned = mk({ warnings: [ACP_UNATTENDED_WARNING], event: { type: 'warning', text: ACP_UNATTENDED_WARNING } });
  assert.ok((await warned.send('/heartbeat 30m tidy', /Claude sign-in/)).includes(ACP_UNATTENDED_WARNING), 'the heartbeat shows what the harness warned');
  await warned.send('/goal tidy the project');
  await warned.send('/gate true');
  const auto = await warned.send('/autonomous turns 1', /not done|stopped|goal stays open/);
  assert.ok(auto.includes(ACP_UNATTENDED_WARNING), 'the warning event is shown: ' + auto);
  await warned.close();
  const quiet = mk({ warnings: null, event: null });
  assert.doesNotMatch(await quiet.send('/heartbeat 30m tidy'), /Claude sign-in/);
  await quiet.close();
});

// ---------------------------------------------------------------------------------------------------------------
// 10 (I9) the price rule: a ledger placeholder that equals the price file, and never a price read from a file for acp.
test('10a ACP_NOMINAL_PRICE equals config/model-prices.json for acp:claude', () => {
  const file = JSON.parse(readFileSync(new URL('../../../config/model-prices.json', import.meta.url), 'utf8')).prices['acp:claude'];
  assert.equal(ACP_NOMINAL_PRICE.inputMicrosPerMTok, file.inputMicrosPerMTok);
  assert.equal(ACP_NOMINAL_PRICE.outputMicrosPerMTok, file.outputMicrosPerMTok);
  assert.deepEqual(Object.keys(ACP_NOMINAL_PRICE).sort(), ['inputMicrosPerMTok', 'outputMicrosPerMTok']);
  assert.equal(Object.isFrozen(ACP_NOMINAL_PRICE), true);
});

test('10b a real acp run hands the RLM tree the nominal price and never a price taken from a file (S8)', async (t) => {
  const seen = [];
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] }, deps: { rlmModelSeen: (m) => seen.push(m) } });
  t.after(() => c.stop());
  const r = await c.post('hello', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(seen.length, 1, 'the harness set the RLM model for the run');
  assert.equal(seen[0].modelId.length > 0, true);
  assert.equal(seen[0].price, ACP_NOMINAL_PRICE, 'the very placeholder, not a price object read from config/model-prices.json');
  assert.equal(rlmPriceFor(ACP), ACP_NOMINAL_PRICE);
});

test('10c from a packaged copy with config/ hidden the RLM price of an acp run is still the nominal one, not undefined (which the RLM tree prices as FALLBACK_PRICE)', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  const root = mkdtempSync(join(tmpdir(), 'pkg-'));
  const here = new URL('..', import.meta.url).pathname;
  for (const d of ['bin', 'src', 'dist']) cpSync(join(here, d), join(root, d), { recursive: true });
  cpSync(join(here, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(here, 'node_modules'), join(root, 'node_modules'), 'dir');
  assert.equal(existsSync(join(root, '..', '..', '..', 'config', 'model-prices.json')), false, 'config/ is not reachable from the copy');
  await c.h.stop();
  const pkg = await import(pathToFileURL(join(root, 'src/harness.mjs')).href);
  const prov = await import(pathToFileURL(join(root, 'src/providers.mjs')).href);
  assert.equal(pkg.priceOf('acp:claude'), undefined, 'the packaged shape: no file, so priceOf finds nothing (the price a careless build would fall to FALLBACK_PRICE on)');
  assert.deepEqual(pkg.rlmPriceFor(ACP), { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 });
  const seen = [];
  const h = await pkg.startHarness(c.mk({ rlmModelSeen: (m) => seen.push(m) }));
  t.after(() => h.stop());
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'hello', cwd: c.project, model: ACP }, 30_000);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].price, prov.ACP_NOMINAL_PRICE, 'the packaged run priced the acp model at the nominal placeholder');
  assert.notEqual(seen[0].price, undefined);
});

// ---------------------------------------------------------------------------------------------------------------
// I9 on the refusal path: a CANNOT after the door spoke through the owner's Claude still carries the honest marks and counts.
test('15 refusal path: a request the door says CANNOT is REFUSED with the same acp block and the same usage rule as any acp run (the agent\'s own count, or not_reported: A36 U9)', async (t) => {
  const c = await acpSetup({ door: 'on', adapterOptions: { replies: [doorGoal(M1_GOAL)] } });
  t.after(() => c.stop());
  const r = await c.post(M1, { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(r.body.state, 'REFUSED', JSON.stringify({ state: r.body.state, front: r.body.front?.verdict }));
  assert.equal(r.body.front?.estimated, true);
  // The fake adapter reports no count, so this path says not_reported too; an estimate is never shown as tokens.
  assert.equal(r.body.usage?.source, 'not_reported', JSON.stringify(r.body.usage));
  assert.notEqual(r.body.usage?.estimated, true, 'no estimate, on this path too');
  assert.equal(r.body.acp?.agent, 'claude', 'the acp block is present');
  assert.equal(r.body.acp?.sessions, c.adapter.spawns().length, 'its session count equals the processes that really started');
  assert.equal(r.body.acp?.prompts, c.adapter.prompts().length, 'its prompt count equals the prompts that really arrived');
  assert.equal(c.adapter.spawns().length, 1, 'only the door spoke to the agent');
  assert.equal(r.body.model, ACP);
  assert.doesNotMatch(JSON.stringify(r.body.acp) + JSON.stringify(r.body.usage), /no money moves|\$|dollar|costMicros/i);
  assert.equal(c.spy.count(), 0);
});

test('15-control a refusal on a non-acp model carries no acp block and no estimated mark (the marks are the acp path\'s, not every path\'s)', async (t) => {
  const { scriptedModel } = await import('./front-helpers.mjs');
  const s = await doorSetup({ frontDoor: 'on', model: scriptedModel({ door: [M1_GOAL] }) });
  t.after(() => s.stop());
  const r = await s.post(M1, {});
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.state, 'REFUSED');
  assert.equal(r.body.acp, undefined);
  assert.equal(r.body.usage?.estimated, undefined);
});

// ---------------------------------------------------------------------------------------------------------------
// 7 (I6) teardown: no agent process outlives the run, however the run ends. A leak is a NAMED failure here, never a hang.
async function endsClean(t, name, { replies, limits, drive }) {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies }, ...(limits ? { deps: { acpLimits: limits } } : {}) });
  let leaked = [];
  t.after(async () => { leaked = [...leaked, ...reap(c.adapter.spawns().map((e) => e.pid))]; await c.stop(); });
  const out = await drive(c);
  const pids = c.adapter.spawns().map((e) => e.pid);
  assert.ok(pids.length >= 1, name + ': the run really started an agent process');
  const cleared = await gone(pids);
  const stillThere = pids.filter(alive);
  assert.equal(cleared, true, name + ': agent process(es) still running after the run ended: ' + stillThere.join(','));
  assert.deepEqual(acpScratchFolders(), [], name + ': the scratch folder is gone');
  return { c, out };
}

test('7a teardown: after a success, a cap stop, a provider failure, a round timeout and a cancel, the agent process is gone and its scratch folder with it (a leak fails here by name, not by hanging)', async (t) => {
  await endsClean(t, 'success', { replies: rounds(2), drive: (c) => c.post('write two files', { model: ACP }) });
  await endsClean(t, 'cap stop', { replies: rounds(5), limits: { prompts: 2 }, drive: (c) => c.post('write files', { model: ACP }) });
  await endsClean(t, 'provider failure', { replies: [SIGNED_OUT], drive: (c) => c.post('hello', { model: ACP }) });
  const timed = await endsClean(t, 'round timeout', { replies: [[{ do: 'pause', ms: 30_000 }, { do: 'say', text: answer('late') }]], limits: { roundMs: 4000 }, drive: (c) => c.post('hello', { model: ACP }) });
  assert.equal(timed.out.body.state, 'INCOMPLETE');
  assert.match(String(timed.out.body.error), /timed out|ACP_TIMEOUT|did not answer/i, 'the timeout is named, not retried');
  await endsClean(t, 'cancel', {
    replies: [[{ do: 'pause', ms: 20_000 }, { do: 'say', text: answer('never') }]],
    drive: async (c) => {
      let token = null;
      const run = c.stream('hello', { model: ACP, onEvent: (e) => { if (e.type === 'run') token = e.cancelToken; } });
      const end = Date.now() + 5000;
      while ((token === null || c.adapter.prompts().length === 0) && Date.now() < end) await wait(25);
      assert.ok(token, 'the stream gave a cancel token');
      assert.equal((await c.cancel(token)).status, 200);
      return run;
    },
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 7 (M4, section 13.5) the per-round time is RECORDED, so the first real run can replace the ACP_ROUND_MS estimate.
test('7b the result records how long each loop round took (one entry per provider call, in ms), so a real run can measure instead of guess', async (t) => {
  const c = await acpSetup({ door: 'off', adapterOptions: { replies: [[{ do: 'pause', ms: 300 }, { do: 'say', text: callTools(['file.write', { path: 'm.txt', content: 'm\n' }]) }], answer('ok')] } });
  t.after(() => c.stop());
  const r = await c.post('write m.txt', { model: ACP });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const ms = r.body.acp?.roundMs;
  assert.ok(Array.isArray(ms), 'roundMs is recorded');
  assert.equal(ms.length, r.body.acp.chats, 'one entry per provider call');
  assert.ok(ms.every((x) => Number.isFinite(x) && x >= 0));
  assert.ok(ms[0] >= 250, 'the first round includes the scripted 300 ms the agent took: ' + ms[0]);
});
