// The `desktop` option of createLocalGateway and the wrapper chain (design 2.3 items 1-8 and the paragraphs after, 2.4
// steps 1-4 and 6, 2.9, section 5).
//
//   I13b  computer_use.act through the WHOLE wrapper chain (checkpoint, ask, rehearse, monitor, team, secret handle,
//         write guard, all on): the only ask is the desktop wrapper's card (U5) for the gateway's approval stop,
//         stored once in the BoundedApprovalStore with the pinned TTL; the ask-mode asker is never called; after
//         the person's yes the second invoke makes exactly one fake click; no checkpoint
//         file, no rehearsal, no monitor/team/guard refusal. computer_use.snapshot the same. askBeforeChanges is the one
//         wrapper that touched computer_use.* (it asked the person a second, generic question): it now passes them through.
//   2.3 item 5 (measured): with the CLI run context and NO autonomy store, the approved terminal act is accepted by the
//         handler (one press), so the fixed-store fallback is not needed.
//   wrapper slot: the desktop wrapper is second, directly after checkpointSteps (DESKTOP_WRAPPER_POSITION): a call an
//         outer wrapper refuses never reaches it, and it sees a file.write before the checkpoint does.
//   I10/I10b/I24  the computer_use_desktop table is upserted (version 1); the approval-stop line is DENIED and does not
//         name the allow row; the approved act's outcome line names computer_use_desktop.allow_desktop_act_owner_rules v1.
//   I13   file.write, file.read and shell.run behave the same with the desktop option on; nothing asks.
//   I14   an unreviewed mcp__ and skill__ high_risk tool are still refused with the store on; no card, nothing runs.
//   I4b/I16b/I30/I31  through the gateway: verb `type` and `address` are ARGS_INVALID with nothing spawned; a call with
//         no workspaceId reaches the approval stop; the offered act carries the description sentence and the six-field
//         JSON schema; no duplicate tool name; no desktop tool without the option.
//   I24/I28/I30 the adapter inside a desktop gateway has the SDK's depth and settle (default and env override, seen on
//         the far side of the pipe). createDesktopRuntime.dispose kills the child.
//   I36   no computer_use.* tool is learnable.
// The OS layer is the library's fake MCP server; its AGENT_DESKTOP_FAKE_LOG is the independent count of what reached
// "agent-desktop". No model and no harness are used anywhere in this file (no provider exists to call).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopStore } from '../src/desktop-store.mjs';
import { isDeniedApp } from '../src/desktop-deny.mjs';
import { createAuditSink } from '../src/audit-sink.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const ACT = 'computer_use.act';
const SNAPSHOT = 'computer_use.snapshot';
const ALLOW_ROW = 'computer_use_desktop.allow_desktop_act_owner_rules';
// The test's own copy of the contract (design 2.3 item 7, I31).
const REQUIRED = ['app', 'verb', 'ref', 'perceivedRole', 'perceivedName', 'expectedEffect'];
const ACTIONS = ['desktop_click', 'desktop_check', 'desktop_uncheck', 'desktop_select', 'desktop_set_value'];

const live = [];
after(async () => {
  for (const rt of live.splice(0)) await rt.dispose();
});

// ---- the fake OS layer -------------------------------------------------------------------------------------------
const calc = (display) => ({
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
    { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
  ],
});
const snap = (tree) => ({ data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: 3, complete: true, tree } });
// The act's reads, in order: the ref precheck before the card, the ref precheck before the approved run, the gate,
// the attempt's before, the re-gate the press binds to; then the read-back (the last entry repeats).
const PRESS_ONE = { snapshots: [snap(calc('0')), snap(calc('0')), snap(calc('0')), snap(calc('0')), snap(calc('0')), snap(calc('1'))] };

function fakeServer(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u4b-fake-'));
  const scenarioPath = join(dir, 'scenario.json');
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  writeFileSync(logPath, '');
  const client = new runtime.AgentDesktopClient({
    command: process.execPath,
    prefixArgs: [FAKE],
    env: { ...process.env, AGENT_DESKTOP_FAKE_SCENARIO: scenarioPath, AGENT_DESKTOP_FAKE_LOG: logPath },
    timeoutMs: 5000,
  });
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = (name) => log().filter((m) => m.method === 'tools/call' && m.params?.name === name);
  const presses = () => log().filter((m) => m.method === 'tools/call' && ACTIONS.includes(m.params?.name));
  return { client, log, calls, presses };
}

// ---- the files on disk, through the real desktop store -------------------------------------------------------------
function filesFor({ rules = { Calculator: ['1', '+'] } } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'qv-u4b-home-'));
  const signed = new Map();
  const store = desktopStore({ home, signedDigest: (key) => signed.get(key) });
  signed.set('config', store.writeConfig({
    v: 1, enabled: true, workspaceId: WS, binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64), hostApp: null,
  }).digest);
  for (const [app, names] of Object.entries(rules)) {
    const w = store.writeRules({ app, workspaceId: WS, allowedElementNames: names });
    signed.set(w.key, w.digest);
  }
  return { home, store, signed };
}

function sourceFor(files) {
  return runtime.createDesktopGovernanceSource({
    store: files.store,
    activeRun: () => true,
    isDenied: (app, host) => isDeniedApp(app, host),
    getConfig: (ws) => files.store.readConfig({ workspaceId: ws }),
    workspaceId: WS,
  });
}

const ctx = () => ({ workspaceId: WS, sessionId: 's-1', idempotencyKey: 'k-1' });
// What a driver sends: no workspaceId (the gateway scopes it from the run before parsing).
const press = (over = {}) => ({
  app: 'Calculator', verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: '1',
  expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' }, ...over,
});
const settle = (p) => p.then((returned) => ({ returned }), (thrown) => ({ thrown }));
// The approval id is taken from the store, never from the thrown error: the CLI gateway's secret scrubber rewrites hex
// runs in the error and its card (measured, fix U4b), so the thrown id is not the stored one.

/**
 * A gateway with the desktop option, over the real desktop store, the real governance source, the real tools, the
 * real BoundedApprovalStore and the real audit sink (its lines collected in memory). `extra` adds wrappers.
 */
async function desktopGateway({ scenario = PRESS_ONE, env = {}, extra = {}, observe, rules, wrapper } = {}) {
  const files = filesFor(rules ? { rules } : {});
  const source = sourceFor(files);
  const f = fakeServer(scenario);
  const logs = [];
  const rt = runtime.createDesktopRuntime({
    env, log: (m) => logs.push(m), binPath: '/nonexistent/agent-desktop', governance: source,
    isDenied: (app) => isDeniedApp(app, null), requireRun: source.requireRun, client: () => f.client,
  });
  live.push(rt);
  const store = new runtime.BoundedApprovalStore();
  let gw = null;
  const sink = createAuditSink({
    write: async (fields) => fields,
    governance: (name) => gw?.list().find((d) => d.name === name)?.governedBy ?? null,
  });
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-u4b-notes-'));
  const { gateway, tables } = await runtime.createLocalGateway({
    workspaceId: WS, notesDir, fs: fsp, auditSink: sink,
    desktop: { runtime: rt, governance: source, approvalStore: store, wrapper: { ...(wrapper ?? {}), ...(observe ? { observe } : {}) } },
    ...extra,
  });
  gw = gateway;
  return { gateway, tables, sink, store, rt, f, logs };
}

const actLines = (sink) => sink.lines.filter((l) => l.tool === ACT);
const WRAPPER_REFUSAL = /MONITOR_|SESSION_NOT_FRESH|TEAM_BOUNDARY|WORLD_REHEARSAL|GOAL_WOULD|PERSON_DECLINED|SECRET_|SWARM_PATH/;

// ---- I13b: the whole chain -----------------------------------------------------------------------------------------
test('I13b: computer_use.act through the whole wrapper chain: one ask (the stored approval stop), one click after the yes, no checkpoint, no rehearsal, no wrapper refusal', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qv-u4b-proj-')));
  const cpDir = mkdtempSync(join(tmpdir(), 'qv-u4b-cp-'));
  const worldDir = mkdtempSync(join(tmpdir(), 'qv-u4b-world-'));
  const restoreDir = mkdtempSync(join(tmpdir(), 'qv-u4b-restore-'));
  const askedTools = [];
  const teamAsked = [];
  const monitor = runtime.createRunMonitor(root);
  const extra = {
    projectRoot: () => root,
    // A path that is not a runner: rehearse and shell.run would fail loudly if anything reached them.
    sandboxRunner: () => join(root, 'no-runner-here'),
    checkpointDir: cpDir,
    // Ask mode on, answering yes: if it is ever asked about computer_use.* the count shows it.
    asker: () => async (step) => { askedTools.push(step.tool); return true; },
    worldDataDir: worldDir,
    runMonitor: () => monitor,
    // A team runner that refuses everything it is asked: it must never be asked about computer_use.*.
    teamRunner: () => ({
      refusal: (tool) => { teamAsked.push(tool); return 'this test refuses every team call'; },
      spawn: async () => ({}), message: async () => ({}), list: () => [], stop: async () => ({}),
    }),
    envSet: { resolve: async () => { throw new Error('no secret is resolved in this test'); }, restoreDir },
    writeGuard: () => null,
  };
  // U5: the desktop wrapper's card is the one ask; the person (injected) checks the stored record, then says yes.
  const cards = [];
  let seenAtAsk = null;
  let storeRef = null;
  const personAsk = async (view) => {
    cards.push(view);
    const id = await storeRef.pendingIdFor(WS, ACT);
    const rec = id ? await storeRef.find(WS, id) : undefined;
    seenAtAsk = { id, rec, presses: f.presses().length, asked: [...askedTools] };
    return true;
  };
  const { gateway, store, f, sink } = await desktopGateway({ extra, wrapper: { personAsk } });
  storeRef = store;
  const tools = await gateway.forRun(ctx());

  const second = await settle(tools.invoke(ACT, press(), ctx()));
  assert.ok(second.returned, `the approved act runs, got ${String(second.thrown?.message)}`);
  assert.equal(cards.length, 1, 'exactly one card (the desktop wrapper)');
  assert.ok(seenAtAsk, 'the person was asked');
  const approvalId = seenAtAsk.id;
  assert.match(String(approvalId), /^apr_/);
  assert.equal(seenAtAsk.rec?.status, 'pending', 'the card is shown for a stored, pending record');
  assert.equal(seenAtAsk.rec?.toolName, ACT);
  assert.equal(Date.parse(seenAtAsk.rec.expiresAt) - Date.parse(seenAtAsk.rec.requestedAt), runtime.DESKTOP_APPROVAL_TTL_MS,
    'the stored yes lives DESKTOP_APPROVAL_TTL_MS, not the library default');
  assert.equal(seenAtAsk.presses, 0, 'nothing pressed before the yes');
  assert.deepEqual(seenAtAsk.asked, [], 'askBeforeChanges asked nothing about computer_use.* (one ask only)');
  assert.equal(second.returned.outcome, 'success', JSON.stringify(second.returned));
  // 2.3 item 5, measured: no autonomy store anywhere, the CLI run context (no userId): the terminal act is accepted.
  assert.notEqual(second.returned.value?.status, 'refused', JSON.stringify(second.returned.value));
  // The REAL desktop wrapper handled the stop (its view, field by field), not a pass-through of the raw result.
  assert.deepEqual(Object.keys(second.returned.value).sort(), ['code', 'readBack', 'reason', 'said', 'status'], JSON.stringify(second.returned.value));
  const wrapperCodes = [runtime.DESKTOP_VERB_NOT_IN_SLICE, runtime.DESKTOP_ADDRESS_NOT_IN_SLICE, runtime.DESKTOP_CONSENT_NAME,
    runtime.APPROVAL_NOT_PENDING, runtime.DESKTOP_PERSON_DECLINED];
  assert.deepEqual(sink.lines.filter((l) => wrapperCodes.some((c) => l.ruleId === `gateway.${c}`)), [], 'no desktop wrapper refusal line');
  assert.equal(f.calls('desktop_click').length, 1, 'exactly one fake click');
  assert.equal(f.presses().length, 1, 'and no other press of any kind');
  assert.equal(store.requests, 1, 'no second card');
  assert.ok((await store.find(WS, approvalId))?.consumedAt, 'the yes was spent by the press');

  // computer_use.snapshot through the same chain: a read, no ask.
  const look = await settle(tools.invoke(SNAPSHOT, { app: 'Calculator' }, ctx()));
  assert.equal(look.returned?.outcome, 'success', String(look.thrown?.message ?? JSON.stringify(look.returned)));
  assert.equal(look.returned.value.status, 'ok');

  assert.deepEqual(askedTools, [], 'the asker was never called for computer_use.*');
  assert.deepEqual(teamAsked, [], 'the team boundary never judged computer_use.*');
  assert.equal(existsSync(join(cpDir, 'runs')), false, 'no checkpoint file');
  assert.deepEqual(readdirSync(worldDir), [], 'no rehearsal and nothing learned');
  for (const l of sink.lines) {
    assert.doesNotMatch(`${l.ruleId} ${l.reason ?? ''}`, WRAPPER_REFUSAL, `no wrapper refused a desktop call: ${JSON.stringify(l)}`);
  }
  assert.equal(store.requests, 1);
});

// ---- the wrapper slot ----------------------------------------------------------------------------------------------
test('wrapper slot: placeDesktopWrapper puts it directly after checkpointSteps (innermost when checkpoints are off)', () => {
  assert.equal(runtime.DESKTOP_WRAPPER_POSITION, 1);
  assert.deepEqual(runtime.placeDesktopWrapper(['cp', 'ask', 'monitor', 'guard'], 'D', true), ['cp', 'D', 'ask', 'monitor', 'guard']);
  assert.deepEqual(runtime.placeDesktopWrapper(['ask', 'guard'], 'D', false), ['D', 'ask', 'guard']);
  assert.deepEqual(runtime.placeDesktopWrapper(['cp', 'ask'], null, true), ['cp', 'ask'], 'no desktop option: the chain is unchanged');
});

test('wrapper slot, in a real gateway: an outer refusal never reaches the desktop wrapper, and it sees a file.write before the checkpoint does', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qv-u4b-proj-')));
  const cpDir = mkdtempSync(join(tmpdir(), 'qv-u4b-cp-'));
  let guard = 'the sign-in is stale (test)';
  const seen = [];
  const { gateway, f } = await desktopGateway({
    extra: { projectRoot: () => root, checkpointDir: cpDir, writeGuard: () => guard },
    observe: (tool) => seen.push({ tool, checkpointed: existsSync(join(cpDir, 'runs')) }),
  });
  const tools = await gateway.forRun(ctx());
  // The write guard is outermost: its refusal is final and the desktop wrapper (inside it) never sees the call.
  const refused = await settle(tools.invoke(ACT, press(), ctx()));
  assert.equal(refused.returned?.outcome, 'blocked', String(refused.thrown?.message ?? ''));
  assert.equal(refused.returned.code, 'SESSION_NOT_FRESH');
  assert.deepEqual(seen.filter((s) => s.tool === ACT), [], 'the desktop wrapper sits inside the write guard');
  assert.equal(f.log().length, 0, 'nothing spawned');
  // The checkpoint is innermost: when the desktop wrapper sees a file.write, no checkpoint has been written yet.
  guard = null;
  await settle(tools.invoke('file.write', { path: 'a.txt', content: 'hello\n' }, ctx()));
  const write = seen.find((s) => s.tool === 'file.write');
  assert.ok(write, 'the desktop wrapper saw the file.write');
  assert.equal(write.checkpointed, false, 'the desktop wrapper sits outside the checkpoint');
  assert.equal(existsSync(join(cpDir, 'runs')), true, 'and the checkpoint did run, inside it');
});

test('I24/I10/I10b: the table is upserted (v1); the approval-stop line is DENIED without the allow row; the approved press names allow_desktop_act_owner_rules v1', async () => {
  const { gateway, tables, store, sink, f } = await desktopGateway();
  const active = await tables.listActive(WS);
  const table = active.find((t) => t.name === runtime.COMPUTER_USE_DESKTOP_TABLE);
  assert.ok(table, `the computer_use_desktop table is active: ${active.map((t) => t.name).join(', ')}`);
  assert.equal(table.version, 1);
  assert.equal(gateway.list().find((d) => d.name === ACT)?.governedBy, runtime.COMPUTER_USE_DESKTOP_TABLE);
  // Straight at the gateway (U5's wrapper would ask and settle the record; this test reads the gateway's own lines).
  const first = await settle(gateway.invoke(ACT, press(), ctx()));
  assert.ok(first.thrown, `held for approval (with the table missing it is POLICY_TABLE_MISSING): ${JSON.stringify(first.returned)}`);
  assert.equal(first.thrown.reason, 'awaiting_decision');
  const stop = actLines(sink);
  assert.ok(stop.length >= 1, 'the approval stop wrote a line');
  assert.equal(stop[0].state, 'DENIED', JSON.stringify(stop[0]));
  for (const l of stop) assert.notEqual(l.ruleId, ALLOW_ROW, `the stop does not name the allow row: ${JSON.stringify(l)}`);
  const approvalId = await store.pendingIdFor(WS, ACT);
  assert.match(String(approvalId), /^apr_/);
  await store.resolve({ workspaceId: WS, approvalId, status: 'approved', resolvedBy: 'person-terminal' });
  const before = actLines(sink).length;
  const second = await gateway.invoke(ACT, press(), { ...ctx(), approvalId });
  assert.equal(second.outcome, 'success');
  assert.equal(f.calls('desktop_click').length, 1);
  const pressed = actLines(sink).slice(before);
  const outcome = pressed.find((l) => l.state === 'VERIFIED' || l.state === 'UNCERTAIN');
  assert.ok(outcome, `an outcome line: ${JSON.stringify(pressed)}`);
  // VERIFIED for a prose proof is U6 (F1); the rule the line names is decided here.
  assert.equal(outcome.ruleId, ALLOW_ROW);
  assert.equal(outcome.ruleVersion, 1);
});

test('the id in the thrown error is not trusted: the store gives the real one', async () => {
  const { gateway, store, f } = await desktopGateway();
  const first = await settle(gateway.invoke(ACT, press(), ctx()));
  assert.ok(first.thrown, `held for approval: ${JSON.stringify(first.returned)}`);
  assert.equal(first.thrown.reason, 'awaiting_decision');
  // Nothing is asserted about the thrown id's text: the scrubber may rewrite it.
  const approvalId = await store.pendingIdFor(WS, ACT);
  assert.match(String(approvalId), /^apr_/);
  const record = await store.find(WS, approvalId);
  assert.equal(record?.status, 'pending', 'the store id names a pending record');
  assert.equal(record?.toolName, ACT);
  assert.equal(store.requests, 1);
  assert.equal(f.presses().length, 0);
});

test('I30: without the desktop option there is no desktop tool and no desktop table', async () => {
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-u4b-notes-'));
  const sink = createAuditSink({ write: async (fields) => fields, governance: () => null });
  const { gateway, tables } = await runtime.createLocalGateway({ workspaceId: WS, notesDir, fs: fsp, auditSink: sink });
  assert.deepEqual(gateway.list().filter((d) => d.name.startsWith('computer_use.')).map((d) => d.name), []);
  assert.equal((await tables.listActive(WS)).some((t) => t.name === runtime.COMPUTER_USE_DESKTOP_TABLE), false);
});

// ---- I4b, I16b, I30, I31 through the gateway -----------------------------------------------------------------------
test('I4b/I16b/I30/I31: the offered tools, and type/address refused at parse with nothing spawned', async () => {
  const { gateway, store, f } = await desktopGateway();
  const tools = await gateway.forRun(ctx());
  const names = tools.list().map((d) => d.name);
  assert.equal(new Set(names).size, names.length, `no duplicate tool name: ${names.join(', ')}`);
  assert.equal(names.filter((n) => n === ACT).length, 1);
  assert.equal(names.filter((n) => n === SNAPSHOT).length, 1);
  const act = gateway.list().find((d) => d.name === ACT);
  assert.equal(act.riskClass, 'high_risk');
  assert.match(act.description, /`replayed`/);
  assert.match(act.description, /change `expectedEffect`/);
  assert.deepEqual([...act.parametersJsonSchema.required].sort(), [...REQUIRED].sort());
  for (const hidden of ['workspaceId', 'address']) assert.equal(Object.hasOwn(act.parametersJsonSchema.properties, hidden), false, hidden);
  // Straight at the gateway (every wrapper bypassed): refused at parse, before any read, card or press.
  await assert.rejects(gateway.invoke(ACT, press({ verb: 'type', value: 'hunter2' }), ctx()), /Invalid arguments for computer_use\.act/);
  await assert.rejects(gateway.invoke(ACT, press({ address: { role: 'button', container: 'window "Calculator"' } }), ctx()), /Invalid arguments for computer_use\.act/);
  assert.equal(f.log().length, 0, 'nothing spawned for a refused parse');
  assert.equal(store.requests, 0, 'no card');
  // A call with no workspaceId passes validation (the gateway scopes it) and reaches the approval stop.
  const scoped = await settle(gateway.invoke(ACT, press(), ctx()));
  assert.equal(scoped.thrown?.reason, 'awaiting_decision', String(scoped.thrown?.message ?? JSON.stringify(scoped.returned)));
  assert.equal(store.requests, 1);
  assert.equal(f.presses().length, 0);
});

// ---- I13: the other tools are unchanged ----------------------------------------------------------------------------
test('I13: file.write, file.read and shell.run behave the same with the desktop option on, and nothing asks', async () => {
  // Each gateway gets its own fresh project root: with one shared root the second run's file.write of a.txt would meet
  // the file the first run created (NOT_READ), which is the write rule working, not a difference the desktop made.
  const freshRoot = () => realpathSync(mkdtempSync(join(tmpdir(), 'qv-u4b-proj-')));
  const calls = [
    ['file.write', { path: 'a.txt', content: 'hello\n' }],
    ['file.read', { path: 'a.txt' }],
    ['shell.run', { command: 'ls' }],
  ];
  const norm = (r, root) => (r.thrown
    ? { threw: String(r.thrown?.message ?? r.thrown).split(root).join('<root>') }
    : { outcome: r.returned.outcome, code: r.returned.code ?? null });
  const run = async (gateway, root) => {
    const tools = await gateway.forRun(ctx());
    const out = [];
    for (const [name, args] of calls) out.push(norm(await settle(tools.invoke(name, args, ctx())), root));
    return out;
  };
  const plainRoot = freshRoot();
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-u4b-notes-'));
  const plainSink = createAuditSink({ write: async (fields) => fields, governance: () => null });
  const plain = await runtime.createLocalGateway({ workspaceId: WS, notesDir, fs: fsp, auditSink: plainSink, projectRoot: () => plainRoot, sandboxRunner: () => null });
  const without = await run(plain.gateway, plainRoot);
  const desktopRoot = freshRoot();
  const { gateway, store, f } = await desktopGateway({ extra: { projectRoot: () => desktopRoot, sandboxRunner: () => null } });
  const withDesktop = await run(gateway, desktopRoot);
  assert.deepEqual(withDesktop, without);
  assert.equal(without[0].outcome, 'success', `file.write runs as before: ${JSON.stringify(without[0])}`);
  assert.equal(store.requests, 0, 'none of them was held for an approval');
  assert.equal(f.log().length, 0, 'and nothing reached agent-desktop');
});

// ---- I14: unreviewed high_risk tools stay refused ------------------------------------------------------------------
test('I14/I14b: an unreviewed mcp__ and skill__ high_risk tool are still refused with the approval store on', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qv-u4b-proj-')));
  let mcpCalls = 0;
  let skillRechecks = 0;
  const mcp = [{
    name: 'mcp__srv__danger', server: 'srv', tool: 'danger', description: 'does something', inputSchema: { type: 'object', properties: {} },
    trusted: null, call: async () => { mcpCalls += 1; return { text: 'ran', isError: false }; },
  }];
  const skill = { name: 'danger', toolName: 'skill__danger', scope: 'project', description: 'does something', body: '', run: ['echo', 'hi'], reviewed: null, readDirs: [] };
  const skills = { list: () => [skill], recheck: () => { skillRechecks += 1; return { class: null, exec: null }; } };
  const { gateway, store, f } = await desktopGateway({ extra: { projectRoot: () => root, sandboxRunner: () => null, mcp, skills } });
  const tools = await gateway.forRun(ctx());
  assert.equal(tools.list().find((d) => d.name === 'mcp__srv__danger')?.riskClass, 'high_risk');
  assert.equal(tools.list().find((d) => d.name === 'skill__danger')?.riskClass, 'high_risk');
  for (const [name, code] of [['mcp__srv__danger', /MCP_UNREVIEWED/], ['skill__danger', /SKILL_UNREVIEWED/]]) {
    for (const context of [ctx(), { ...ctx(), approvalId: 'apr_forged_by_the_model_000000000' }]) {
      const r = await settle(tools.invoke(name, {}, context));
      const text = r.thrown ? String(r.thrown.message) : `${r.returned.outcome} ${r.returned.code ?? ''} ${r.returned.reason ?? ''}`;
      assert.ok(r.thrown || r.returned.outcome !== 'success', `${name}: refused, got ${text}`);
      assert.match(text, code, `${name}: refused for the right reason`);
    }
  }
  assert.equal(mcpCalls, 0, 'the MCP server was never called');
  assert.equal(store.requests, 0, 'no card exists for them, so nothing can resolve one');
  assert.equal(f.log().length, 0);
  // Whether the skill was re-read is the skill source's own business; it never ran (no runner, no exec).
  void skillRechecks;
});

// ---- I24/I28/I30: the adapter in a desktop gateway ------------------------------------------------------------------
test('I28: the adapter in a desktop gateway has the SDK depth and settle (defaults, and the env override), seen on the far side of the pipe', async () => {
  {
    const { gateway, rt, f, logs } = await desktopGateway({ scenario: { snapshots: [snap(calc('0'))] } });
    assert.equal(rt.maxDepth, 40);
    assert.deepEqual(rt.settle, { timeoutMs: 3000, intervalMs: 500 });
    const tools = await gateway.forRun(ctx());
    const r = await tools.invoke(SNAPSHOT, { app: 'Calculator' }, ctx());
    assert.equal(r.outcome, 'success');
    assert.equal(f.calls('desktop_snapshot')[0].params.arguments.max_depth, 40);
    assert.deepEqual(logs, []);
  }
  {
    const env = { AGENT_DESKTOP_SNAPSHOT_DEPTH: '17', AGENT_DESKTOP_SETTLE_MS: '1500' };
    const { gateway, rt, f } = await desktopGateway({ scenario: { snapshots: [snap(calc('0'))] }, env });
    assert.equal(rt.maxDepth, 17);
    assert.deepEqual(rt.settle, { timeoutMs: 1500, intervalMs: 500 });
    const tools = await gateway.forRun(ctx());
    await tools.invoke(SNAPSHOT, { app: 'Calculator' }, ctx());
    assert.equal(f.calls('desktop_snapshot')[0].params.arguments.max_depth, 17);
  }
});

test('I48: createDesktopRuntime.dispose kills the child the gateway spawned', async () => {
  const { gateway, rt, f } = await desktopGateway({ scenario: { snapshots: [snap(calc('0'))] } });
  assert.equal(rt.client.spawnCount, 0, 'nothing spawned until the first call');
  const tools = await gateway.forRun(ctx());
  await tools.invoke(SNAPSHOT, { app: 'Calculator' }, ctx());
  assert.equal(rt.client.spawnCount, 1);
  const pid = rt.client.pid;
  assert.ok(pid);
  assert.ok(f.calls('desktop_snapshot').length >= 1, 'the read reached the fake');
  await rt.dispose();
  assert.equal(rt.client.pid, undefined);
  assert.throws(() => process.kill(pid, 0), 'the child is gone');
});

test('I36: no computer_use.* tool is learnable', () => {
  const learnable = [...runtime.LEARNABLE_TOOLS];
  assert.ok(learnable.length > 0);
  assert.deepEqual(learnable.filter((n) => String(n).startsWith('computer_use.')), []);
});
