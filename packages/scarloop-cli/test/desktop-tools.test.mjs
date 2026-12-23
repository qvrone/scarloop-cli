// The desktop building blocks of runtime/desktop-tools.ts (design 2.3, 2.4 steps 1-4 and 6, 2.6, 2.9), tested without
// a gateway (U4b wires them into createLocalGateway and repeats the gateway-level cases).
//
//   I4b   the narrowed act schema: `type` and `address` refused at parse (the gateway answers a parse failure
//         ARGS_INVALID), ref/perceivedRole/perceivedName required non-empty, a well-formed ref click PASSES (so a schema
//         that refuses everything goes red), the driver's JSON schema `required` is exactly the six fields, no
//         workspaceId, and a call without workspaceId passes once the gateway has scoped it.
//   I16b  the act's description carries the `replayed` / change `expectedEffect` sentence.
//   I27   BoundedApprovalStore: numbers derived from APPROVAL_STORE_RESET_AFTER (never a literal); bounded size, an open
//         approval never dropped, a dropped id cannot be spent.
//   I6c/I10-style  a returned snapshot refusal or unavailable result is THROWN (SNAPSHOT_REFUSED: <code> /
//         SNAPSHOT_UNAVAILABLE), so the sink can never sign it as an allowed read; a real read still returns ok.
//   I38   the deny-list at the capture leg: the requested name (nothing spawned) and the OS-reported name (requested
//         `term`, OS says `Terminal`): refused DESKTOP_APP_DENIED, zero clicks; a reported name outside the list is kept
//         for the card.
//   I43   DESKTOP_NO_RUN first on every call (source, snapshot, act precheck and handler), nothing spawned.
//   I1/I7/I7b/I9b/I50  POLICY_UNREADABLE on any rules problem (no file, a tampered file, another workspace, disabled,
//         the recorded host app), nothing spawned; actionClasses non-empty refused.
//   I28   the adapter is built with depth 40 and settle 3,000 ms by default and with the env values otherwise, read on
//         the far side of the pipe (the fake's own log).
// The OS layer is the library's fake MCP server; its AGENT_DESKTOP_FAKE_LOG is the independent count of what reached
// "agent-desktop" (an empty log means nothing was spawned). No model is called anywhere in this file.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopStore } from '../src/desktop-store.mjs';
import { isDeniedApp } from '../src/desktop-deny.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
// The test's own copy of the contract (design 2.3 item 7, I31): adding workspaceId or address to `required` goes red.
const REQUIRED = ['app', 'verb', 'ref', 'perceivedRole', 'perceivedName', 'expectedEffect'];
const VERBS = ['check', 'click', 'select', 'uncheck'];

const live = [];
after(async () => {
  for (const rt of live.splice(0)) await rt.dispose();
});

// ---- the fake OS layer -------------------------------------------------------------------------------------------
const calcTree = {
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
    { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: '0', states: ['enabled'] },
  ],
};
const snap = (app, tree = calcTree) => ({ data: { app, window: { id: 'w-1', title: app }, ref_count: 3, complete: true, tree } });
const noWindow = { error: { code: 'WINDOW_NOT_FOUND', message: 'no window', disposition: { delivery: 'not_delivered', retry: 'safe' } } };

function fakeServer(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u4a-fake-'));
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
  return { client, log, calls };
}

// ---- the files on disk, through the real desktop store -------------------------------------------------------------
function filesFor({ rules = { Calculator: ['1', '+'] }, hostApp = null, enabled = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'qv-u4a-home-'));
  const signed = new Map();
  const store = desktopStore({ home, signedDigest: (key) => signed.get(key) });
  const setConfig = (over = {}) => {
    const on = over.enabled ?? enabled;
    const c = {
      v: 1, enabled: on, workspaceId: over.workspaceId ?? WS,
      binPath: on ? '/opt/homebrew/bin/agent-desktop' : null, binSha256: on ? 'a'.repeat(64) : null,
      hostApp: over.hostApp === undefined ? hostApp : over.hostApp,
    };
    signed.set('config', store.writeConfig(c).digest);
  };
  setConfig();
  for (const [app, names] of Object.entries(rules)) {
    const w = store.writeRules({ app, workspaceId: WS, allowedElementNames: names });
    signed.set(w.key, w.digest);
  }
  return { home, store, signed, setConfig };
}

function sourceFor(files, { active = () => true, workspaceId = WS } = {}) {
  return runtime.createDesktopGovernanceSource({
    store: files.store,
    activeRun: active,
    isDenied: (app, host) => isDeniedApp(app, host),
    getConfig: (ws) => files.store.readConfig({ workspaceId: ws }),
    workspaceId,
  });
}

function runtimeFor(source, scenario = { snapshots: [snap('Calculator')] }, { env = {}, requireRun = source.requireRun, isDenied = (app) => isDeniedApp(app, null) } = {}) {
  const f = fakeServer(scenario);
  const logs = [];
  const rt = runtime.createDesktopRuntime({
    env, log: (m) => logs.push(m), binPath: '/nonexistent/agent-desktop', governance: source, isDenied, requireRun,
    client: () => f.client,
  });
  live.push(rt);
  return { rt, f, logs };
}

const ctx = (workspaceId = WS) => ({ workspaceId, sessionId: 's-1', idempotencyKey: 'k-1' });
const look = (rt, app, workspaceId = WS) => rt.snapshot.handler({ args: { app }, context: ctx(workspaceId), signal: new AbortController().signal });
const goodAct = () => ({
  workspaceId: WS, app: 'Calculator', verb: 'click', ref: '@e1', perceivedRole: 'button', perceivedName: '1',
  expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' },
});

// ---- I4b, I16b: the narrowed act ----------------------------------------------------------------------------------
test('I4b: the narrowed act schema refuses type and address and passes a well-formed ref click', () => {
  const { rt, f } = runtimeFor(sourceFor(filesFor()));
  const schema = rt.act.argsSchema;
  assert.equal(rt.act.name, 'computer_use.act');
  assert.equal(rt.act.riskClass, 'high_risk');
  // Positive case first: the z.never() (non-optional) form refuses every call and goes red here.
  const ok = schema.safeParse(goodAct());
  assert.equal(ok.success, true, JSON.stringify(ok.error?.issues));
  assert.equal(schema.safeParse({ ...goodAct(), verb: 'select', value: 'Monthly' }).success, true);
  for (const verb of ['check', 'uncheck']) assert.equal(schema.safeParse({ ...goodAct(), verb }).success, true, verb);
  // type: refused at parse (the gateway answers ARGS_INVALID), with and without a value.
  for (const extra of [{ verb: 'type' }, { verb: 'type', value: 'hunter2' }]) {
    const r = schema.safeParse({ ...goodAct(), ...extra });
    assert.equal(r.success, false, JSON.stringify(extra));
    assert.ok(r.error.issues.some((i) => i.path[0] === 'verb'), 'the verb is what is refused');
  }
  // address: refused (not silently stripped), with a ref and alone.
  const addr = { role: 'button', container: 'window "Calculator"' };
  assert.equal(schema.safeParse({ ...goodAct(), address: addr }).success, false);
  const { ref: _r, perceivedRole: _pr, perceivedName: _pn, ...noTarget } = goodAct();
  assert.equal(schema.safeParse({ ...noTarget, address: addr }).success, false);
  // ref, perceivedRole, perceivedName missing, empty or null.
  for (const field of ['ref', 'perceivedRole', 'perceivedName']) {
    const { [field]: _gone, ...missing } = goodAct();
    assert.equal(schema.safeParse(missing).success, false, `${field} missing`);
    assert.equal(schema.safeParse({ ...goodAct(), [field]: '' }).success, false, `${field} empty`);
    assert.equal(schema.safeParse({ ...goodAct(), [field]: null }).success, false, `${field} null`);
  }
  // Walk 6: the controller's step id is accepted (a whole number), a bad one is not; absent is today's call.
  assert.equal(schema.safeParse({ ...goodAct(), stepId: 4 }).success, true);
  assert.equal(schema.safeParse({ ...goodAct(), stepId: -1 }).success, false);
  assert.equal(schema.safeParse({ ...goodAct(), stepId: '4' }).success, false);
  // policy and reversibility stay server-side.
  assert.equal(schema.safeParse({ ...goodAct(), policy: {} }).success, false);
  assert.equal(schema.safeParse({ ...goodAct(), reversibility: 'reversible' }).success, false);
  // The scoped path: the driver sends no workspaceId; the gateway writes the run's in before parsing.
  const { workspaceId: _w, ...driverArgs } = goodAct();
  assert.equal('workspaceId' in driverArgs, false);
  assert.equal(schema.safeParse({ ...driverArgs, workspaceId: ctx().workspaceId }).success, true);
  assert.equal(f.log().length, 0, 'parsing spawns nothing');
});

test('I4b/I31: the driver JSON schema requires exactly the six fields, lists no workspaceId, address or type', () => {
  const { rt } = runtimeFor(sourceFor(filesFor()));
  const js = rt.act.parametersJsonSchema;
  assert.ok(js && typeof js === 'object', 'the act carries its own parametersJsonSchema');
  assert.deepEqual([...js.required].sort(), [...REQUIRED].sort());
  for (const hidden of ['workspaceId', 'address', 'policy', 'reversibility', 'stepId']) {
    assert.equal(Object.hasOwn(js.properties, hidden), false, `${hidden} is not shown to the driver`);
  }
  assert.deepEqual([...js.properties.verb.enum].sort(), VERBS);
  assert.equal(js.properties.verb.enum.includes('type'), false);
  for (const field of REQUIRED) assert.ok(Object.hasOwn(js.properties, field), `${field} is listed`);
  assert.deepEqual(runtime.desktopActParametersJsonSchema(), js);
});

test('I16b: the act description tells the driver about replayed and changing expectedEffect', () => {
  const { rt } = runtimeFor(sourceFor(filesFor()));
  assert.match(rt.act.description, /`replayed`/);
  assert.match(rt.act.description, /change `expectedEffect`/);
  assert.ok(rt.act.description.endsWith(runtime.DESKTOP_ACT_DESCRIPTION_EXTRA));
});

// BoundedApprovalStore -------------------------------------------------------------------------------------
const hex = (s) => createHash('sha256').update(String(s)).digest('hex');
function requestFor(id) {
  return {
    workspaceId: WS, toolName: 'computer_use.act', approvalId: id, args: { app: 'Calculator' }, argsRedacted: false,
    binding: {
      version: 1, workspaceId: WS, actorUserId: null, subjectId: null, surface: null, sessionId: 's-1', agentId: null,
      turnKey: 'k-1', toolName: 'computer_use.act', toolVersion: '1', argsDigest: hex(`args-${id}`), policyFingerprint: 'p',
    },
    bindingDigest: hex(id),
    ttlMs: runtime.DESKTOP_APPROVAL_TTL_MS,
  };
}
async function closedRequest(store, id) {
  await store.request(requestFor(id));
  await store.resolve({ workspaceId: WS, approvalId: id, status: 'approved', resolvedBy: 'person-terminal' });
  const spent = await store.consume({ workspaceId: WS, approvalId: id, bindingDigest: hex(id), consumedBy: null });
  assert.ok(spent, `${id} is spent once`);
}

test('I27: the store resets after APPROVAL_STORE_RESET_AFTER requests with none open; a dropped id cannot be spent', async () => {
  const N = runtime.APPROVAL_STORE_RESET_AFTER;
  assert.ok(Number.isInteger(N) && N > 0);
  assert.ok(runtime.DESKTOP_APPROVAL_TTL_MS === 300_000, 'the TTL is pinned to the drive step wait, not the library default');
  const store = new runtime.BoundedApprovalStore();
  // The first one is declined (closed), so after the reset it is gone.
  await store.request(requestFor('first'));
  await store.resolve({ workspaceId: WS, approvalId: 'first', status: 'rejected', resolvedBy: 'person-terminal' });
  for (let i = 1; i < N; i += 1) await closedRequest(store, `a${i}`);
  assert.equal(store.size(), N);
  assert.equal(store.resets, 0);
  // Request N + 1: none is open, so a fresh inner store first.
  await store.request(requestFor('next'));
  assert.equal(store.resets, 1);
  assert.ok(store.size() <= N, `size ${store.size()} is bounded by ${N}`);
  assert.equal(store.requests, N + 1);
  assert.equal(await store.find(WS, 'first'), undefined, 'the dropped record is gone');
  assert.equal(await store.consume({ workspaceId: WS, approvalId: 'a1', bindingDigest: hex('a1'), consumedBy: null }), undefined);
  // A dropped id cannot be approved and spent either.
  assert.equal(await store.resolve({ workspaceId: WS, approvalId: 'first', status: 'approved', resolvedBy: 'person-terminal' }), undefined);
  assert.equal(await store.consume({ workspaceId: WS, approvalId: 'first', bindingDigest: hex('first'), consumedBy: null }), undefined);
});

test('I27: an open approval is never dropped (pending, or approved and not spent)', async () => {
  const N = runtime.APPROVAL_STORE_RESET_AFTER;
  for (const state of ['pending', 'approved']) {
    const store = new runtime.BoundedApprovalStore();
    await store.request(requestFor('keep'));
    if (state === 'approved') await store.resolve({ workspaceId: WS, approvalId: 'keep', status: 'approved', resolvedBy: 'person-terminal' });
    for (let i = 0; i < N + 1; i += 1) await closedRequest(store, `b${i}`);
    assert.equal(store.resets, 0, `${state}: no reset while one is open`);
    assert.equal(await store.openCount(), 1);
    const kept = await store.find(WS, 'keep');
    assert.equal(kept?.status, state);
    // Settle it (the wrapper's finally): then the next request resets.
    const settled = await store.revoke(WS, 'keep');
    assert.ok(settled, `${state}: revoke settles it`);
    assert.equal(await store.openCount(), 0);
    await store.request(requestFor('after'));
    assert.equal(store.resets, 1, `${state}: reset once none is open`);
    assert.equal(await store.find(WS, 'keep'), undefined);
  }
});

test('I27: revoke spends an approved yes (a repeat meets a spent record) and rejects a pending one', async () => {
  const store = new runtime.BoundedApprovalStore();
  await store.request(requestFor('yes'));
  await store.resolve({ workspaceId: WS, approvalId: 'yes', status: 'approved', resolvedBy: 'person-terminal' });
  const revoked = await store.revoke(WS, 'yes');
  assert.ok(revoked?.consumedAt, 'the approved record is marked spent');
  assert.equal(await store.consume({ workspaceId: WS, approvalId: 'yes', bindingDigest: hex('yes'), consumedBy: null }), undefined, 'it cannot be spent again');
  await store.request(requestFor('ask'));
  assert.equal((await store.revoke(WS, 'ask'))?.status, 'rejected');
  assert.equal(await store.revoke(WS, 'nobody'), undefined);
});

// Fix U4b: the wrapper learns the id of the stop it just caused from the store (the thrown error's id is scrubbed).
test('pendingIdFor: the newest pending record for the tool; undefined once decided, for another tool or workspace', async () => {
  const store = new runtime.BoundedApprovalStore();
  assert.equal(await store.pendingIdFor(WS, 'computer_use.act'), undefined, 'empty store');
  await store.request(requestFor('older'));
  await store.request(requestFor('newer'));
  // Both are pending: the NEWEST is the one (an oldest-first walk returns 'older' and goes red).
  assert.equal(await store.pendingIdFor(WS, 'computer_use.act'), 'newer');
  // Another tool or another workspace: nothing.
  assert.equal(await store.pendingIdFor(WS, 'computer_use.snapshot'), undefined);
  assert.equal(await store.pendingIdFor(OTHER_WS, 'computer_use.act'), undefined);
  // Approved is no longer pending: the next pending one (the older) is returned.
  await store.resolve({ workspaceId: WS, approvalId: 'newer', status: 'approved', resolvedBy: 'person-terminal' });
  assert.equal(await store.pendingIdFor(WS, 'computer_use.act'), 'older');
  // Rejected is no longer pending either: none is left.
  await store.resolve({ workspaceId: WS, approvalId: 'older', status: 'rejected', resolvedBy: 'person-terminal' });
  assert.equal(await store.pendingIdFor(WS, 'computer_use.act'), undefined);
});

test('I27: an expired approval does not hold the reset up (it can be neither decided nor spent)', async () => {
  let now = Date.parse('2026-11-23T10:00:00.000Z');
  const store = new runtime.BoundedApprovalStore({ now: () => now });
  await store.request(requestFor('stale'));
  await store.resolve({ workspaceId: WS, approvalId: 'stale', status: 'approved', resolvedBy: 'person-terminal' });
  now += runtime.DESKTOP_APPROVAL_TTL_MS + 1;
  assert.equal(await store.consume({ workspaceId: WS, approvalId: 'stale', bindingDigest: hex('stale'), consumedBy: null }), undefined);
  for (let i = 0; i < runtime.APPROVAL_STORE_RESET_AFTER; i += 1) await closedRequest(store, `c${i}`);
  assert.equal(store.resets, 1);
});

// ---- I6c / I10-style: a returned refusal is thrown -----------------------------------------------------------------
function stubSnapshot(result) {
  return {
    name: 'computer_use.snapshot', description: 'stub', argsSchema: undefined, vendor: 'test', riskClass: 'read',
    reversibility: 'reversible', timeoutMs: 1000, handler: async () => result,
  };
}

test('I6c: guardedSnapshotTool throws a returned refusal or unavailable result, passes ok through', async () => {
  const input = { args: { app: 'Calculator' }, context: ctx(), signal: new AbortController().signal };
  await assert.rejects(
    runtime.guardedSnapshotTool(stubSnapshot({ status: 'refused', code: 'POLICY_UNREADABLE', reason: 'no rules' })).handler(input),
    { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: no rules/ },
  );
  await assert.rejects(
    runtime.guardedSnapshotTool(stubSnapshot({ status: 'unavailable', reason: 'no window' })).handler(input),
    { message: /^SNAPSHOT_UNAVAILABLE: no window/ },
  );
  await assert.rejects(runtime.guardedSnapshotTool(stubSnapshot({ status: 'odd' })).handler(input), { message: /^SNAPSHOT_UNAVAILABLE/ });
  await assert.rejects(runtime.guardedSnapshotTool(stubSnapshot(undefined)).handler(input), { message: /^SNAPSHOT_UNAVAILABLE/ });
  const ok = { status: 'ok', app: 'Calculator', screen: 'button "1"', elements: 1 };
  assert.deepEqual(await runtime.guardedSnapshotTool(stubSnapshot(ok)).handler(input), ok);
});

test('I6c/I1: through the real tools: no rules is SNAPSHOT_REFUSED POLICY_UNREADABLE with nothing spawned; no window is SNAPSHOT_UNAVAILABLE; a real read is ok and reads only', async () => {
  const files = filesFor();
  {
    const { rt, f } = runtimeFor(sourceFor(files));
    await assert.rejects(look(rt, 'Notes'), { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: / });
    // "Nothing spawned" = nothing read and nothing pressed: at most the client's desktop_version handshake.
    const noRulesCalls = f.log().filter((m) => m.method === 'tools/call').map((m) => m.params.name);
    assert.deepEqual(noRulesCalls.filter((n) => n !== 'desktop_version'), [], 'no rules: no snapshot and no action call');
    assert.ok(noRulesCalls.filter((n) => n === 'desktop_version').length <= 1, 'no rules: at most one version handshake');
  }
  {
    const { rt, f } = runtimeFor(sourceFor(files), { snapshots: [noWindow] });
    await assert.rejects(look(rt, 'Calculator'), { message: /^SNAPSHOT_UNAVAILABLE: / });
    assert.equal(f.calls('desktop_snapshot').length, 1);
  }
  {
    const { rt, f } = runtimeFor(sourceFor(files));
    const r = await look(rt, 'Calculator');
    assert.equal(r.status, 'ok');
    assert.equal(r.app, 'Calculator');
    assert.ok(r.elements > 0);
    // A snapshot reaches the fake as desktop_snapshot calls only (plus the client's desktop_version handshake), every
    // one for the app asked, and no action call of any kind.
    const toolCalls = f.log().filter((m) => m.method === 'tools/call').map((m) => m.params.name);
    for (const action of ['desktop_click', 'desktop_check', 'desktop_uncheck', 'desktop_select', 'desktop_set_value', 'desktop_type']) {
      assert.equal(toolCalls.includes(action), false, `${action}: a read presses nothing`);
    }
    assert.deepEqual(toolCalls.filter((n) => n !== 'desktop_version' && n !== 'desktop_snapshot'), [], 'only version and snapshot calls');
    const snaps = f.calls('desktop_snapshot');
    assert.ok(snaps.length >= 1, 'the read reached the fake');
    for (const s of snaps) assert.equal(s.params.arguments.app, 'Calculator', 'each snapshot is for the app asked');
  }
});

// ---- I38 / I9: the deny-list at the capture leg --------------------------------------------------------------------
test('I38: a denied requested name is refused before anything is spawned', async () => {
  const { rt, f } = runtimeFor(sourceFor(filesFor()), { snapshots: [snap('Terminal')] });
  for (const app of ['Terminal', 'terminal.app', 'System Settings', '1Password']) {
    await assert.rejects(rt.adapter.capture(app), { message: /^DESKTOP_APP_DENIED: /, code: 'DESKTOP_APP_DENIED' });
  }
  assert.equal(f.log().length, 0, 'nothing spawned for a denied requested name');
  assert.equal(rt.lastReportedApp(), null);
});

test('I38: an alias the OS resolves to a denied app (requested term, reported Terminal) is refused at capture, zero clicks', async () => {
  const files = filesFor({ rules: { term: ['1'] } });
  const { rt, f } = runtimeFor(sourceFor(files), { snapshots: [snap('Terminal')] });
  await assert.rejects(look(rt, 'term'), { message: /DESKTOP_APP_DENIED/ });
  assert.equal(f.calls('desktop_snapshot').length, 1, 'the read happened: the reported name is the one denied');
  for (const verb of ['desktop_click', 'desktop_check', 'desktop_uncheck', 'desktop_select', 'desktop_set_value']) {
    assert.equal(f.calls(verb).length, 0, `${verb}: nothing pressed`);
  }
  assert.equal(rt.lastReportedApp(), null, 'a denied capture is not kept for the card');
  // And straight at the adapter: the tree is never returned.
  await assert.rejects(rt.adapter.capture('term'), { message: /^DESKTOP_APP_DENIED: / });
});

test('I38/I15: a reported name outside the list is not refused and is kept for the card', async () => {
  const files = filesFor({ rules: { calc: ['1'] } });
  const { rt } = runtimeFor(sourceFor(files), { snapshots: [snap('Calculator')] });
  const r = await look(rt, 'calc');
  assert.equal(r.status, 'ok');
  assert.deepEqual(rt.lastReportedApp(), { requested: 'calc', reported: 'Calculator' });
});

test('I9/I9b: the governance source denies a listed app before reading rules, and the recorded host app', async () => {
  let reads = 0;
  const source = runtime.createDesktopGovernanceSource({
    store: { readRules: () => { reads += 1; return { actionClasses: [], allowedElementNames: ['1'] }; } },
    activeRun: () => true,
    isDenied: (app, host) => isDeniedApp(app, host),
    getConfig: () => ({ enabled: true, workspaceId: WS, hostApp: 'Notes' }),
    workspaceId: WS,
  });
  await assert.rejects(source.load({ workspaceId: WS, app: 'Terminal' }), { message: /^DESKTOP_APP_DENIED: / });
  await assert.rejects(source.load({ workspaceId: WS, app: 'Notes' }), { message: /^DESKTOP_APP_DENIED: / }, 'the recorded host');
  assert.equal(reads, 0, 'the deny-list is consulted before any rules file');
  const ok = await source.load({ workspaceId: WS, app: 'Calculator' });
  assert.deepEqual(ok, { actionClasses: [], policy: { allowedElementNames: ['1'] } });
});

// DESKTOP_NO_RUN -------------------------------------------------------------------------------------------
test('I43: with no desktop run open every call is DESKTOP_NO_RUN and nothing is spawned; the marker is read on every call', async () => {
  let active = false;
  const source = sourceFor(filesFor(), { active: () => active });
  await assert.rejects(source.load({ workspaceId: WS, app: 'Calculator' }), { message: /^DESKTOP_NO_RUN: / });
  assert.throws(() => source.requireRun(), { message: /^DESKTOP_NO_RUN: / });
  const { rt, f } = runtimeFor(source);
  await assert.rejects(look(rt, 'Calculator'), { message: /^DESKTOP_NO_RUN: / });
  await assert.rejects(rt.act.beforeApproval(goodAct(), ctx()), { message: /^DESKTOP_NO_RUN: / });
  await assert.rejects(
    rt.act.handler({ args: goodAct(), context: { ...ctx(), approvalId: 'x' }, signal: new AbortController().signal }),
    { message: /^DESKTOP_NO_RUN: / },
  );
  assert.equal(f.log().length, 0, 'nothing spawned without a run');
  // Set: the same source now loads (nothing cached).
  active = true;
  assert.deepEqual(await source.load({ workspaceId: WS, app: 'Calculator' }), { actionClasses: [], policy: { allowedElementNames: ['1', '+'] } });
  active = false;
  await assert.rejects(source.load({ workspaceId: WS, app: 'Calculator' }), { message: /^DESKTOP_NO_RUN: / });
});

test('I43: the source refuses on its own, even when a tool is built without requireRun', async () => {
  const source = sourceFor(filesFor(), { active: () => false });
  const readOrPress = (f) => f.log().filter((m) => m.method === 'tools/call' && m.params?.name !== 'desktop_version');
  {
    // As built by default (runtimeFor passes the source's requireRun): the tool's own check answers first, so the
    // driver sees DESKTOP_NO_RUN as its own code (design 2.3 item 8), and nothing is read.
    const { rt, f } = runtimeFor(source, { snapshots: [snap('Calculator')] });
    await assert.rejects(look(rt, 'Calculator'), { message: /^DESKTOP_NO_RUN: / });
    assert.equal(f.calls('desktop_snapshot').length, 0, 'no snapshot call');
    assert.deepEqual(readOrPress(f), [], 'nothing read or pressed');
  }
  {
    // Truly without requireRun (null: a default parameter would replace `undefined` with the source's requireRun):
    // the governance source itself refuses, which the library reports as POLICY_UNREADABLE carrying DESKTOP_NO_RUN.
    const { rt, f } = runtimeFor(source, { snapshots: [snap('Calculator')] }, { requireRun: null });
    await assert.rejects(look(rt, 'Calculator'), { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: .*DESKTOP_NO_RUN/ });
    assert.equal(f.calls('desktop_snapshot').length, 0, 'no snapshot call');
    assert.deepEqual(readOrPress(f), [], 'nothing read or pressed');
  }
});

// ---- POLICY_UNREADABLE: I7, I7b, I50, actionClasses --------------------------------------------------------------
test('I1/I7/I7b/I50: any rules or config problem fails closed, nothing spawned', async () => {
  const files = filesFor({ rules: { Calculator: ['1'], Notes: ['Save'] } });
  const source = sourceFor(files);
  // No rules file.
  await assert.rejects(source.load({ workspaceId: WS, app: 'Mail' }), { message: /POLICY_UNREADABLE/ });
  // Another workspace than the signed-in one.
  await assert.rejects(source.load({ workspaceId: OTHER_WS, app: 'Calculator' }), { message: /^DESKTOP_WORKSPACE_MISMATCH: / });
  // A rules file edited by hand (one byte): its bytes are not the signed ones.
  appendFileSync(files.store.rulesFile('Notes'), ' ');
  await assert.rejects(source.load({ workspaceId: WS, app: 'Notes' }), { message: /RULES_NOT_SIGNED/ });
  // The signed-in workspace changes between two calls: the next call fails.
  let signedIn = WS;
  const switching = sourceFor(files, { workspaceId: () => signedIn });
  assert.ok(await switching.load({ workspaceId: WS, app: 'Calculator' }));
  signedIn = OTHER_WS;
  await assert.rejects(switching.load({ workspaceId: WS, app: 'Calculator' }), { message: /^DESKTOP_WORKSPACE_MISMATCH: / });
  // Disabled between two calls (I50): read on every call.
  assert.ok(await source.load({ workspaceId: WS, app: 'Calculator' }));
  files.setConfig({ enabled: false });
  await assert.rejects(source.load({ workspaceId: WS, app: 'Calculator' }), { message: /DESKTOP_DISABLED/ });
  // Through the snapshot tool: each is a thrown SNAPSHOT_REFUSED: POLICY_UNREADABLE, nothing spawned.
  const { rt, f } = runtimeFor(source);
  await assert.rejects(look(rt, 'Calculator'), { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: .*DESKTOP_DISABLED/ });
  await assert.rejects(look(rt, 'Mail'), { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: / });
  await assert.rejects(look(rt, 'Calculator', OTHER_WS), { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: .*DESKTOP_WORKSPACE_MISMATCH/ });
  assert.equal(f.log().length, 0);
});

test('actionClasses non-empty, missing, or an empty names list is refused POLICY_UNREADABLE', async () => {
  const sourceWith = (rules) => runtime.createDesktopGovernanceSource({
    store: { readRules: () => rules },
    activeRun: () => true,
    isDenied: (app, host) => isDeniedApp(app, host),
    getConfig: () => ({ enabled: true, workspaceId: WS, hostApp: null }),
    workspaceId: WS,
  });
  const reversible = [{ verb: 'click', role: 'button', name: '1', reversibility: 'reversible' }];
  for (const [label, rules, why] of [
    ['a class row', { actionClasses: reversible, allowedElementNames: ['1'] }, /actionClasses/],
    ['no actionClasses', { allowedElementNames: ['1'] }, /actionClasses/],
    ['empty names', { actionClasses: [], allowedElementNames: [] }, /element names/],
    ['no names', { actionClasses: [] }, /element names/],
    ['a non-string name', { actionClasses: [], allowedElementNames: [1] }, /element names/],
  ]) {
    await assert.rejects(sourceWith(rules).load({ workspaceId: WS, app: 'Calculator' }), { message: /^POLICY_UNREADABLE: / }, label);
    await assert.rejects(sourceWith(rules).load({ workspaceId: WS, app: 'Calculator' }), { message: why }, label);
    const { rt, f } = runtimeFor(sourceWith(rules));
    await assert.rejects(look(rt, 'Calculator'), { message: /^SNAPSHOT_REFUSED: POLICY_UNREADABLE: / }, label);
    assert.equal(f.log().length, 0, `${label}: nothing spawned`);
  }
  const fine = await sourceWith({ actionClasses: [], allowedElementNames: ['1'] }).load({ workspaceId: WS, app: 'Calculator' });
  assert.deepEqual(fine.actionClasses, [], 'every act is classed terminal');
});

// ---- I28: depth and settle through the library's own functions ------------------------------------------------------
test('I28: depth 40 and settle 3,000 ms by default, the env values otherwise, seen on the far side of the pipe', async () => {
  const files = filesFor();
  {
    const { rt, f, logs } = runtimeFor(sourceFor(files));
    assert.equal(rt.maxDepth, 40);
    assert.deepEqual(rt.settle, { timeoutMs: 3000, intervalMs: 500 });
    await look(rt, 'Calculator');
    assert.equal(f.calls('desktop_snapshot')[0].params.arguments.max_depth, 40);
    assert.deepEqual(logs, []);
  }
  {
    const env = { AGENT_DESKTOP_SNAPSHOT_DEPTH: '17', AGENT_DESKTOP_SETTLE_MS: '1500' };
    const { rt, f } = runtimeFor(sourceFor(files), { snapshots: [snap('Calculator')] }, { env });
    assert.equal(rt.maxDepth, 17);
    assert.deepEqual(rt.settle, { timeoutMs: 1500, intervalMs: 500 });
    await look(rt, 'Calculator');
    assert.equal(f.calls('desktop_snapshot')[0].params.arguments.max_depth, 17);
  }
  {
    // A bad value is logged through the log the runtime was given, and the default is used.
    const { rt, logs } = runtimeFor(sourceFor(files), undefined, { env: { AGENT_DESKTOP_SNAPSHOT_DEPTH: 'deep' } });
    assert.equal(rt.maxDepth, 40);
    assert.equal(logs.length, 1);
  }
});

test('dispose kills the one child; a client is built but nothing is spawned until the first call', async () => {
  const { rt, f } = runtimeFor(sourceFor(filesFor()));
  assert.equal(rt.client.spawnCount, 0);
  await look(rt, 'Calculator');
  assert.equal(rt.client.spawnCount, 1);
  const pid = rt.client.pid;
  assert.ok(pid);
  await rt.dispose();
  assert.equal(rt.client.pid, undefined);
  assert.throws(() => process.kill(pid, 0));
  assert.ok(f.log().length > 0);
});
