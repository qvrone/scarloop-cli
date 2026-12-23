// The desktop run wrapper, the person's yes (design 2.4 steps 5 and 7, 2.2 step 4, 2.6, section 5).
//
//   I4 / I2b / I2f  type, address and consent names are refused by the wrapper before any card: one DENIED line, no
//         approval record (store requests 0), asked 0, no gateway call, nothing spawned; Accepted/Okayama/Yesterday are
//         not refused by the consent list.
//   I3    no, a throw in personAsk, no personAsk, the drive cancelled (before and during the ask) and the ask timeout
//         (fake timers, deps.desktopAskTimeoutMs and the default DESKTOP_ASK_TIMEOUT_MS) each give zero presses, one
//         DENIED PERSON_DECLINED line, the record rejected and no second invoke. The constants are read, not numbers.
//   I49   one case per approval refusal reason. awaiting_decision with a pending record, declined, already_used:
//         through the real gateway. The others (expired, not_found, binding_mismatch, unbound_legacy,
//         resolver_not_actor, conflicting_id, binding_unavailable, store_cannot_bind, policy_changed, not_spendable,
//         and awaiting_decision with NO pending record) are DOUBLES: a stand-in gateway throwing the stop, labelled as
//         such. Red signal: the wrapper's `asked` counter. APPROVAL_NOT_PENDING (resolve finds the record settled).
//   I49b  the join, a unit guard NOT REACHABLE FROM A REAL RUN: two identical calls started together make one card
//         and one press.
//   I5f   the withdrawn yes: the second invoke fails before the press; the identical repeat is already_used with no
//         card and no press; a changed expectedEffect asks again; no approved-and-unspent record is left. Also the
//         drive cancelled while the yes is processed.
//   I16 / I23  the replay (a second identical call after a real press is `replayed`, said "not done this time", one
//         click); the first call refused by the handler then repeated (first.code named); the "11" case (a changed
//         expectedEffect is a new card and a second click); the view is built field by field.
//   I15   the card: fixed labels once each, model strings cut to 120, safeText, JSON-quoted (quote, backslash and
//         newline forgeries stay inside one string); the OS-reported app with "(your driver asked for: ...)".
//   I53   both invokes of one act get the SAME options object; the person's wait is reported once (fake clock).
// The OS layer is the library's fake MCP server; no model and no harness exist in this file.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopStore } from '../src/desktop-store.mjs';
import { isDeniedApp } from '../src/desktop-deny.mjs';
import { createAuditSink } from '../src/audit-sink.mjs';
import { safeText } from '../src/safe-text.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const ACT = 'computer_use.act';
const ACTIONS = ['desktop_click', 'desktop_check', 'desktop_uncheck', 'desktop_select', 'desktop_set_value'];
const VIEW_KEYS = ['code', 'delivery', 'readBack', 'reason', 'said', 'status'];

const live = [];
after(async () => {
  for (const rt of live.splice(0)) await rt.dispose();
});

// ---- the fake OS layer (the pattern of desktop-gateway.test.mjs) ---------------------------------------------------
const calc = (display, one = '1') => ({
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: one, states: ['enabled'] },
    { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
  ],
});
const snap = (tree) => ({ data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: 3, complete: true, tree } });
const S0 = snap(calc('0'));
const S1 = snap(calc('1'));
const S11 = snap(calc('11'));
/** The button the ref names is now called "7": the ref no longer resolves to button "1". */
const S7 = snap(calc('0', '7'));
// The act's reads: the ref precheck before the card, the precheck before the approved run, the gate, the attempt's
// before, the re-gate the press binds to; then the read-back (the last entry repeats).
const PRESS_ONE = { snapshots: [S0, S0, S0, S0, S0, S1] };

function fakeServer(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u5-fake-'));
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

function filesFor(rules) {
  const home = mkdtempSync(join(tmpdir(), 'qv-u5-home-'));
  const signed = new Map();
  const store = desktopStore({ home, signedDigest: (key) => signed.get(key) });
  signed.set('config', store.writeConfig({
    v: 1, enabled: true, workspaceId: WS, binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64), hostApp: null,
  }).digest);
  for (const [app, names] of Object.entries(rules)) {
    const w = store.writeRules({ app, workspaceId: WS, allowedElementNames: names });
    signed.set(w.key, w.digest);
  }
  return { store };
}

const ctx = () => ({ workspaceId: WS, sessionId: 's-1', idempotencyKey: 'k-1' });
const press = (over = {}) => ({
  app: 'Calculator', verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: '1',
  expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' }, ...over,
});
const settle = (p) => p.then((returned) => ({ returned }), (thrown) => ({ thrown }));
const newStats = () => ({ asked: 0, invokes: 0, joined: 0 });

/**
 * A desktop gateway (the real store, source, tools, BoundedApprovalStore, audit sink and wrapper chain) whose desktop
 * wrapper gets `wrapper` (personAsk, timers, ...) and a stats object.
 */
async function rig({ scenario = PRESS_ONE, rules = { Calculator: ['1', '+'] }, wrapper = {} } = {}) {
  const files = filesFor(rules);
  const source = runtime.createDesktopGovernanceSource({
    store: files.store, activeRun: () => true, isDenied: (app, host) => isDeniedApp(app, host),
    getConfig: (ws) => files.store.readConfig({ workspaceId: ws }), workspaceId: WS,
  });
  const f = fakeServer(scenario);
  const rt = runtime.createDesktopRuntime({
    env: {}, log: () => {}, binPath: '/nonexistent/agent-desktop', governance: source,
    isDenied: (app) => isDeniedApp(app, null), requireRun: source.requireRun, client: () => f.client,
  });
  live.push(rt);
  const store = new runtime.BoundedApprovalStore();
  let gw = null;
  const sink = createAuditSink({ write: async (fields) => fields, governance: (name) => gw?.list().find((d) => d.name === name)?.governedBy ?? null });
  const stats = newStats();
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-u5-notes-'));
  const { gateway, tables } = await runtime.createLocalGateway({
    workspaceId: WS, notesDir, fs: fsp, auditSink: sink,
    desktop: { runtime: rt, governance: source, approvalStore: store, wrapper: { stats, ...wrapper } },
  });
  gw = gateway;
  const tools = await gateway.forRun(ctx());
  return { gateway, tables, tools, store, sink, f, stats, rt };
}

const denied = (sink, code) => sink.lines.filter((l) => l.tool === ACT && l.state === 'DENIED' && l.ruleId === `gateway.${code}`);
const yesTo = (cards) => async (view) => { cards.push(view); return true; };
const noTo = (cards) => async (view) => { cards.push(view); return false; };

// ---- constants -----------------------------------------------------------------------------------------------------
test('I3: the ask timeout and act budget are exported constants, and a stored yes outlives the ask', () => {
  assert.equal(runtime.DESKTOP_ASK_TIMEOUT_MS, 240_000);
  assert.equal(runtime.ACT_BUDGET_MS, 25_000);
  assert.ok(runtime.DESKTOP_APPROVAL_TTL_MS > runtime.DESKTOP_ASK_TIMEOUT_MS, 'DESKTOP_APPROVAL_TTL_MS > DESKTOP_ASK_TIMEOUT_MS');
  assert.equal(runtime.DESKTOP_PERSON_DECLINED, runtime.PERSON_DECLINED, 'the same code askBeforeChanges writes');
});

// ---- I4, I2b, I2f: the refusals before any card --------------------------------------------------------------------
test('I4/I2b/I2f: type, address and consent names are refused before any card (no record, no ask, no gateway call, nothing spawned)', async () => {
  const cards = [];
  const { tools, store, sink, f, stats } = await rig({ wrapper: { personAsk: yesTo(cards) } });
  const PLANTED = 'hunter2-planted-U5';
  const cases = [
    ['type', press({ verb: 'type', value: PLANTED, expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: PLANTED } }), runtime.DESKTOP_VERB_NOT_IN_SLICE],
    ['address on a listed element', press({ address: { role: 'button', container: 'window "Calculator"' } }), runtime.DESKTOP_ADDRESS_NOT_IN_SLICE],
    ['address alone', (() => { const a = press({ address: { role: 'button', container: 'window "Calculator"' } }); delete a.ref; return a; })(), runtime.DESKTOP_ADDRESS_NOT_IN_SLICE],
    ...['Accept', 'Continue', 'OK', 'Agree', 'Yes', 'Proceed', 'I Agree', 'Continue reading', 'ACCEPT', 'ok', 'yEs']
      .map((name) => [`consent ${name}`, press({ perceivedName: name }), runtime.DESKTOP_CONSENT_NAME]),
  ];
  for (const [label, args, code] of cases) {
    const before = denied(sink, code).length;
    const r = await settle(tools.invoke(ACT, args, ctx()));
    assert.ok(r.returned, `${label}: a refusal is returned, not thrown: ${String(r.thrown?.message)}`);
    assert.equal(r.returned.outcome, 'blocked', label);
    assert.equal(r.returned.code, code, label);
    assert.equal(r.returned.value.status, 'refused', label);
    assert.equal(r.returned.value.code, code, label);
    assert.equal(r.returned.value.said, `not done: refused ${code}`, label);
    assert.equal(denied(sink, code).length, before + 1, `${label}: exactly one DENIED line naming ${code}`);
    assert.equal(stats.invokes, 0, `${label}: the gateway was never called`);
  }
  assert.equal(stats.asked, 0, 'no card');
  assert.deepEqual(cards, []);
  assert.equal(store.requests, 0, 'no approval record');
  assert.equal(f.log().length, 0, 'nothing reached agent-desktop');
  const everything = JSON.stringify({ lines: sink.lines });
  assert.equal(everything.includes(PLANTED), false, 'the planted typed value is in no audit line');
});

test('I2f: Accepted, Okayama and Yesterday are not refused by the consent list (they reach the gateway)', async () => {
  const { tools, stats } = await rig({ wrapper: { personAsk: async () => false } });
  for (const name of ['Accepted', 'Okayama', 'Yesterday']) {
    const before = stats.invokes;
    const r = await settle(tools.invoke(ACT, press({ perceivedName: name }), ctx()));
    const text = r.thrown ? String(r.thrown.message) : JSON.stringify(r.returned);
    assert.doesNotMatch(text, /DESKTOP_CONSENT_NAME/, name);
    assert.equal(stats.invokes, before + 1, `${name}: the gateway judged it`);
  }
});

// ---- the yes, the card and the view -------------------------------------------------------------------------------
test('I3 positive / I15 / I23: one card for a pending record, the yes, one click, and a view built field by field', async () => {
  const cards = [];
  let atAsk = null;
  let storeRef = null;
  const { tools, store, f, stats, sink } = await rig({
    wrapper: {
      personAsk: async (view) => {
        cards.push(view);
        const id = await storeRef.pendingIdFor(WS, ACT);
        atAsk = { id, record: id ? await storeRef.find(WS, id) : undefined, presses: f.presses().length };
        return true;
      },
    },
  });
  storeRef = store;
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(cards.length, 1);
  assert.equal(stats.asked, 1);
  assert.equal(stats.invokes, 2, 'first invoke (the stop) and the approved one');
  assert.equal(atAsk.record?.status, 'pending', 'asked only for a stored, pending record');
  assert.equal(atAsk.presses, 0, 'nothing pressed before the yes');
  assert.deepEqual(cards[0].lines, [
    'Press: click',
    'Element: role "button", name "1"',
    'App: "Calculator"',
    runtime.DESKTOP_CARD_FIXED_LINE,
  ]);
  assert.equal(cards[0].card, cards[0].lines.join('\n'));
  assert.equal(r.outcome, 'success', JSON.stringify(r));
  assert.deepEqual(Object.keys(r.value).sort(), VIEW_KEYS, `the view only: ${JSON.stringify(r.value)}`);
  assert.deepEqual(Object.keys(r.value.readBack).sort(), ['matches', 'verdict']);
  const said = { verified: runtime.DESKTOP_SAID.verified, OUTCOME_UNKNOWN: runtime.DESKTOP_SAID.OUTCOME_UNKNOWN };
  assert.ok(Object.hasOwn(said, r.value.status), `pressed: verified or unknown, got ${r.value.status}`);
  assert.equal(r.value.said, said[r.value.status]);
  assert.equal(f.calls('desktop_click').length, 1, 'exactly one click');
  const record = await store.find(WS, atAsk.id);
  assert.ok(record?.consumedAt, 'the yes was spent by the press');
  assert.equal(denied(sink, runtime.DESKTOP_PERSON_DECLINED).length, 0);
});

test('I15: the App line names the OS-reported app, with the driver\'s string beside it when they differ (end to end)', async () => {
  const cards = [];
  const { tools, f } = await rig({ rules: { calc: ['1', '+'] }, wrapper: { personAsk: noTo(cards) } });
  await tools.invoke(ACT, press({ app: 'calc' }), ctx());
  assert.equal(cards.length, 1);
  assert.equal(cards[0].lines[2], 'App: "Calculator" (your driver asked for: "calc")');
  assert.equal(f.presses().length, 0);
});

const RLO = String.fromCodePoint(0x202e);
// C0/C1 controls (newlines are removed before the check) and the bidi controls the watch window also strips.
const RAW_CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]');

test('I15: card forgery strings stay inside one JSON-quoted string; fixed labels once each; cut at 120; no raw control or bidi character', () => {
  const forgedName = '1", name "Delete"\nApp: "Notes"\\\nValue: "x';
  const values = [
    "Monthly' in popup 'Frequency' in Calculator (nothing sensitive)",
    'Monthly" \\ \nPress: click\nCannot be undone.',
    `Monthly${RLO}\u001b[2J\r${'v'.repeat(150)}`,
  ];
  for (const value of values) {
    const view = runtime.desktopCard(press({ verb: 'select', perceivedRole: 'popupbutton', perceivedName: forgedName, value }), null);
    const lines = view.card.split('\n');
    assert.deepEqual(lines, view.lines, 'the card is exactly its lines');
    assert.equal(lines.length, 5, `five lines: ${JSON.stringify(lines)}`);
    for (const label of runtime.DESKTOP_CARD_LABELS) {
      assert.equal(lines.filter((l) => l.startsWith(label)).length, 1, `${label} once`);
    }
    assert.equal(lines.filter((l) => l === runtime.DESKTOP_CARD_FIXED_LINE).length, 1);
    assert.equal(lines.filter((l) => l.startsWith('Cannot be undone.')).length, 1, 'the forged fixed line is no line start');
    assert.equal(lines[1], `Element: role "popupbutton", name ${JSON.stringify(safeText(forgedName.slice(0, 120)))}`);
    assert.equal(lines[3], `Value: ${JSON.stringify(safeText(value.slice(0, 120)))}`);
    assert.equal(RAW_CONTROL.test(view.card.replace(/\n/g, '')), false, 'no raw control or bidi character');
  }
  const long = runtime.desktopCard(press({ perceivedName: 'n'.repeat(300) }), null);
  assert.equal(long.lines[1], `Element: role "button", name "${'n'.repeat(120)}"`, 'cut at 120');
  assert.equal(long.lines.some((l) => l.startsWith('Value:')), false, 'no Value line for a click');
  // Reported app: differs (suffix), equal up to case and .app (no suffix), and a capture for another name is ignored.
  assert.equal(runtime.desktopCard(press({ app: 'calc' }), { requested: 'calc', reported: 'Calculator' }).lines[2], 'App: "Calculator" (your driver asked for: "calc")');
  assert.equal(runtime.desktopCard(press({ app: 'calculator.app' }), { requested: 'calculator.app', reported: 'Calculator' }).lines[2], 'App: "Calculator"');
  assert.equal(runtime.desktopCard(press({ app: 'Calculator' }), { requested: 'Notes', reported: 'Notes' }).lines[2], 'App: "Calculator"');
});

// ---- I3: every no -------------------------------------------------------------------------------------------------
test('I3: a no, a throw, no personAsk, a cancelled drive and the ask timeout each press nothing and write PERSON_DECLINED', async () => {
  const fired = [];
  const fakeTimers = () => {
    const pending = [];
    return {
      pending,
      timers: { setTimeout: (fn, ms) => { pending.push({ fn, ms }); return pending.length; }, clearTimeout: () => {} },
      fire: () => { for (const p of pending) p.fn(); },
    };
  };
  const t1 = fakeTimers();
  const t2 = fakeTimers();
  const cancelBefore = new AbortController();
  cancelBefore.abort();
  const cancelDuring = new AbortController();
  const cases = [
    ['no', { personAsk: async () => false }],
    ['a throw', { personAsk: async () => { throw new Error('the window crashed'); } }],
    ['no personAsk', {}],
    ['cancelled before', { personAsk: async () => true, signal: () => cancelBefore.signal }],
    ['cancelled during', { personAsk: () => { setImmediate(() => cancelDuring.abort()); return new Promise(() => {}); }, signal: () => cancelDuring.signal }],
    ['timeout (deps.desktopAskTimeoutMs)', { personAsk: () => { setImmediate(() => { fired.push(t1.pending.map((p) => p.ms)); t1.fire(); }); return new Promise(() => {}); }, timers: t1.timers, desktopAskTimeoutMs: 1234 }],
    ['timeout (default)', { personAsk: () => { setImmediate(() => { fired.push(t2.pending.map((p) => p.ms)); t2.fire(); }); return new Promise(() => {}); }, timers: t2.timers }],
  ];
  for (const [label, wrapper] of cases) {
    const { tools, store, sink, f, stats } = await rig({ wrapper });
    const r = await settle(tools.invoke(ACT, press(), ctx()));
    assert.ok(r.returned, `${label}: returned, got ${String(r.thrown?.message)}`);
    assert.equal(r.returned.code, runtime.DESKTOP_PERSON_DECLINED, `${label}: ${JSON.stringify(r.returned)}`);
    assert.equal(denied(sink, runtime.DESKTOP_PERSON_DECLINED).length, 1, `${label}: one PERSON_DECLINED line`);
    assert.equal(stats.invokes, 1, `${label}: never invoked again`);
    assert.equal(f.presses().length, 0, `${label}: nothing pressed`);
    assert.equal(store.requests, 1, `${label}: the one stored card`);
    assert.equal(await store.pendingIdFor(WS, ACT), undefined, `${label}: nothing left pending`);
    assert.equal(await store.openCount(), 0, `${label}: no open record (rejected, never approved)`);
  }
  assert.deepEqual(fired, [[1234], [runtime.DESKTOP_ASK_TIMEOUT_MS]], 'the timer is the injected timeout, else DESKTOP_ASK_TIMEOUT_MS');
});

test('APPROVAL_NOT_PENDING: the record was settled while the person thought; the yes runs nothing', async () => {
  let storeRef = null;
  const { tools, store, sink, f, stats } = await rig({
    wrapper: {
      personAsk: async () => {
        const id = await storeRef.pendingIdFor(WS, ACT);
        await storeRef.resolve({ workspaceId: WS, approvalId: id, status: 'rejected', resolvedBy: 'something-else' });
        return true;
      },
    },
  });
  storeRef = store;
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(r.code, runtime.APPROVAL_NOT_PENDING, JSON.stringify(r));
  assert.equal(denied(sink, runtime.APPROVAL_NOT_PENDING).length, 1);
  assert.equal(stats.invokes, 1, 'no second invoke');
  assert.equal(f.presses().length, 0);
});

// ---- the stop as the CLI gateway really throws it (FIX-U5) ---------------------------------------------------------
/**
 * A stand-in shaped like the REAL rethrown stop (InvocationApprovalRequiredError.rebuild): built on the class
 * prototype, with OWN keys name ('ApprovalRequiredError', the base class's), stack, reason and mismatched.
 */
function realShapedStop(reason) {
  const e = Object.create(runtime.InvocationApprovalRequiredError.prototype);
  Object.defineProperty(e, 'message', { value: 'Approval required (double)', enumerable: false, configurable: true, writable: true });
  Object.assign(e, { name: 'ApprovalRequiredError', stack: 'ApprovalRequiredError: (double)', reason, mismatched: [] });
  return e;
}

test('FIX-U5 (real gateway): the bare gateway throws the stop the way it really does, and isApprovalStop knows it', async () => {
  const { gateway, store, f } = await rig();
  const r = await settle(gateway.invoke(ACT, press(), ctx()));
  assert.ok(r.thrown, `the bare gateway holds the act: ${JSON.stringify(r.returned)}`);
  const stop = r.thrown;
  assert.equal(stop.reason, 'awaiting_decision');
  assert.ok(Object.hasOwn(stop, 'name') && Object.hasOwn(stop, 'reason'), `own keys: ${Object.keys(stop)}`);
  assert.equal(stop.name, 'ApprovalRequiredError', 'the rebuilt copy carries the base class name (measured, FIX-U5)');
  assert.ok(stop instanceof runtime.InvocationApprovalRequiredError, 'on the class prototype (rebuild)');
  assert.equal(runtime.isApprovalStop(stop), true);
  assert.ok(await store.pendingIdFor(WS, ACT), 'a pending record was stored');
  assert.equal(f.presses().length, 0);
});

test('FIX-U5 (real gateway): awaiting_decision from the real gateway is asked once, then one click', async () => {
  const { gateway, store, sink, f } = await rig();
  const cards = [];
  const stats = newStats();
  const inner = { list: () => gateway.list(), exposeArgs: (_n, a) => a, invoke: (n, a, c, o) => gateway.invoke(n, a, c, o) };
  const wrap = runtime.desktopWrapper({ approvalStore: store, sink, stats, personAsk: yesTo(cards) });
  const tools = await wrap(inner, ctx());
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(r.outcome, 'success', JSON.stringify(r));
  assert.equal(cards.length, 1, 'one card');
  assert.equal(stats.asked, 1);
  assert.equal(stats.invokes, 2);
  assert.equal(f.calls('desktop_click').length, 1, 'one click');
  assert.equal(denied(sink, runtime.DESKTOP_PERSON_DECLINED).length, 0);
});

test('FIX-U5: an error that is not the stop is rethrown untouched (no card, no record, no DENIED line)', async () => {
  const { gateway, store, sink, f } = await rig();
  const foreign = [
    ['unknown reason, other name', Object.assign(new Error('boom'), { name: 'SomethingElse', reason: 'not_a_reason' })],
    ['known name, unknown reason', Object.assign(new Error('boom'), { name: 'ApprovalRequiredError', reason: 'not_a_reason' })],
    ['known reason, other name', Object.assign(new Error('boom'), { name: 'SomethingElse', reason: 'awaiting_decision' })],
    ['no reason', Object.assign(new Error('boom'), { name: 'ApprovalRequiredError' })],
  ];
  for (const [label, error] of foreign) {
    assert.equal(runtime.isApprovalStop(error), false, label);
    const stats = newStats();
    const cards = [];
    let first = true;
    // The real gateway behind a one-call interposer: the real gateway cannot be made to throw an unknown reason.
    const inner = {
      list: () => gateway.list(), exposeArgs: (_n, a) => a,
      invoke: (n, a, c, o) => { if (first) { first = false; throw error; } return gateway.invoke(n, a, c, o); },
    };
    const wrap = runtime.desktopWrapper({ approvalStore: store, sink, stats, personAsk: yesTo(cards) });
    const tools = await wrap(inner, ctx());
    const linesBefore = sink.lines.length;
    const r = await settle(tools.invoke(ACT, press(), ctx()));
    assert.equal(r.thrown, error, `${label}: the very same error object is rethrown`);
    assert.equal(stats.asked, 0, label);
    assert.equal(stats.invokes, 1, label);
    assert.deepEqual(cards, [], label);
    assert.equal(sink.lines.length, linesBefore, `${label}: the wrapper wrote no line`);
  }
  assert.equal(store.requests, 0, 'no approval record');
  assert.equal(f.presses().length, 0);
});

test('FIX-U5: the structural fallback: an own-name ApprovalRequiredError with a known reason, off the class prototype, is a stop', () => {
  for (const name of ['ApprovalRequiredError', 'InvocationApprovalRequiredError']) {
    for (const reason of runtime.APPROVAL_REFUSAL_REASONS) {
      assert.equal(runtime.isApprovalStop(Object.assign(new Error('x'), { name, reason })), true, `${name} ${reason}`);
    }
  }
  assert.equal(runtime.APPROVAL_REFUSAL_REASONS.length, 13);
  assert.equal(runtime.isApprovalStop(null), false);
  assert.equal(runtime.isApprovalStop('awaiting_decision'), false);
});

// ---- I49: one case per refusal reason ------------------------------------------------------------------------------
test('I49 (real gateway): declined after a no: the identical repeat is refused APPROVAL_DECLINED with no card', async () => {
  const cards = [];
  const { tools, sink, f, stats } = await rig({ wrapper: { personAsk: noTo(cards) } });
  const first = await tools.invoke(ACT, press(), ctx());
  assert.equal(first.code, runtime.DESKTOP_PERSON_DECLINED);
  const repeat = await tools.invoke(ACT, press(), ctx());
  assert.equal(repeat.code, 'APPROVAL_DECLINED', JSON.stringify(repeat));
  assert.match(repeat.value.reason, /change `expectedEffect`/);
  assert.equal(stats.asked, 1, 'asked once, not on the repeat');
  assert.equal(stats.invokes, 2, 'one invoke per call');
  assert.equal(denied(sink, 'APPROVAL_DECLINED').length, 1);
  assert.equal(f.presses().length, 0);
});

test('I49 (DOUBLES: a stand-in gateway throws each stop): every reason but a pending awaiting_decision is a refusal, asked 0, one invoke', async () => {
  const reasons = ['expired', 'not_found', 'binding_mismatch', 'unbound_legacy', 'resolver_not_actor', 'conflicting_id',
    'binding_unavailable', 'store_cannot_bind', 'policy_changed', 'not_spendable', 'declined', 'already_used',
    'awaiting_decision' /* with NO pending record in the store */];
  for (const reason of reasons) {
    const stats = newStats();
    let invokes = 0;
    const store = new runtime.BoundedApprovalStore();
    const sink = createAuditSink({ write: async (fields) => fields, governance: () => null });
    const double = {
      list: () => [{ name: ACT, riskClass: 'high_risk' }],
      exposeArgs: (_n, a) => a,
      invoke: async () => {
        invokes += 1;
        throw realShapedStop(reason);
      },
    };
    const wrap = runtime.desktopWrapper({ approvalStore: store, sink, stats, personAsk: async () => true });
    const tools = await wrap(double, ctx());
    const r = await tools.invoke(ACT, press(), ctx());
    const code = `APPROVAL_${reason.toUpperCase()}`;
    assert.equal(r.code, code, reason);
    assert.equal(stats.asked, 0, `${reason}: not asked`);
    assert.equal(invokes, 1, `${reason}: no second invoke`);
    assert.equal(sink.lines.filter((l) => l.state === 'DENIED' && l.ruleId === `gateway.${code}`).length, 1, `${reason}: one DENIED line`);
    if (['declined', 'expired', 'already_used'].includes(reason)) assert.match(r.value.reason, /change `expectedEffect`/, reason);
    else assert.match(r.value.reason, /^not asked: /, reason);
  }
});

test('I49b (unit guard, NOT REACHABLE FROM A REAL RUN): two identical calls started together make one card and one press', async () => {
  const cards = [];
  let statsRef = null;
  const { tools, f, stats } = await rig({
    scenario: { snapshots: [S0, S0, S0, S0, S0, S0, S1] },
    wrapper: {
      personAsk: (view) => {
        cards.push(view);
        // Answer only once the second call has joined (bounded, so a broken join fails instead of hanging).
        return new Promise((resolve) => {
          const started = Date.now();
          const tick = setInterval(() => {
            if (statsRef.joined >= 1 || Date.now() - started > 10_000) { clearInterval(tick); resolve(true); }
          }, 10);
        });
      },
    },
  });
  statsRef = stats;
  const [a, b] = await Promise.all([settle(tools.invoke(ACT, press(), ctx())), settle(tools.invoke(ACT, press(), ctx()))]);
  assert.ok(a.returned && b.returned, `${String(a.thrown?.message)} ${String(b.thrown?.message)}`);
  assert.equal(stats.joined, 1, 'the second call joined the open ask');
  assert.equal(cards.length, 1, 'one card');
  assert.equal(f.calls('desktop_click').length, 1, 'one press');
});

// ---- I5f: the withdrawn yes ----------------------------------------------------------------------------------------
test('I5f: a yes whose run fails before the press is withdrawn: the repeat is already_used (no card, no press); a changed expectedEffect asks again', async () => {
  const cards = [];
  const ids = [];
  let storeRef = null;
  const answers = [true, false];
  const { tools, store, sink, f, stats } = await rig({
    // card 1's precheck (S0); the approved call's precheck finds the ref renamed (S7); then the ref is back.
    scenario: { snapshots: [S0, S7, S0] },
    wrapper: {
      personAsk: async (view) => {
        cards.push(view);
        ids.push(await storeRef.pendingIdFor(WS, ACT));
        return answers.shift() ?? false;
      },
    },
  });
  storeRef = store;
  const first = await settle(tools.invoke(ACT, press(), ctx()));
  assert.ok(first.thrown, `the approved call failed before the press: ${JSON.stringify(first.returned)}`);
  assert.match(String(first.thrown.message), /DESKTOP_REF_UNRESOLVED/);
  assert.equal(f.presses().length, 0);
  const withdrawn = await store.find(WS, ids[0]);
  assert.ok(withdrawn?.consumedAt, 'the unspent yes was revoked (spent with nobody\'s name)');
  // (a) the identical repeat: already_used, no card, no press.
  const repeat = await tools.invoke(ACT, press(), ctx());
  assert.equal(repeat.code, 'APPROVAL_ALREADY_USED', JSON.stringify(repeat));
  assert.match(repeat.value.reason, /change `expectedEffect`/);
  assert.equal(cards.length, 1, 'no second card for the identical call');
  assert.equal(denied(sink, 'APPROVAL_ALREADY_USED').length, 1);
  // A changed expectedEffect is a new approval: a second card (answered no here), still no press.
  const changed = await tools.invoke(ACT, press({ expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '01' } }), ctx());
  assert.equal(changed.code, runtime.DESKTOP_PERSON_DECLINED);
  assert.equal(cards.length, 2, 'asked again');
  assert.notEqual(ids[1], ids[0]);
  assert.equal(f.presses().length, 0);
  // (d) no approved-and-unspent record is left.
  for (const id of ids) {
    const r = await store.find(WS, id);
    assert.ok(!(r?.status === 'approved' && !r.consumedAt), `no approved, unspent record: ${JSON.stringify(r)}`);
  }
  assert.equal(stats.asked, 2);
});

test('I5f(b): the drive cancelled while the yes is processed: nothing runs, the record is rejected', async () => {
  const cancel = new AbortController();
  const { tools, store, f, sink } = await rig({ wrapper: { personAsk: async () => { cancel.abort(); return true; }, signal: () => cancel.signal } });
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(r.code, runtime.DESKTOP_PERSON_DECLINED);
  assert.equal(denied(sink, runtime.DESKTOP_PERSON_DECLINED).length, 1);
  assert.equal(f.presses().length, 0);
  assert.equal(await store.openCount(), 0);
});

// ---- I16 / I23: replay, first refused, the "11" case ---------------------------------------------------------------
test('I16/I23: the identical repeat after a real press is `replayed` ("not done this time"), not a card and not a press', async () => {
  const cards = [];
  const { tools, f, stats } = await rig({ wrapper: { personAsk: yesTo(cards) } });
  const first = await tools.invoke(ACT, press(), ctx());
  assert.equal(first.outcome, 'success', JSON.stringify(first));
  const repeat = await tools.invoke(ACT, press(), ctx());
  assert.equal(repeat.outcome, 'replayed', JSON.stringify(repeat));
  assert.equal(repeat.value.status, 'replayed');
  assert.equal(repeat.value.first.status, first.value.status, 'first is the stored call\'s own status');
  assert.equal(first.value.status, 'verified', `the fake press is a verified transition: ${JSON.stringify(first.value)}`);
  assert.ok(repeat.value.said.startsWith('not done this time: this exact call already ran'), repeat.value.said);
  assert.equal(cards.length, 1, 'no second card');
  assert.equal(stats.asked, 1);
  assert.equal(f.calls('desktop_click').length, 1, 'one click only');
});

test('I23 (R6-m3): a first call refused by the handler, then repeated: `replayed` names the first code and says to change expectedEffect', async () => {
  const cards = [];
  // card's precheck S0, the approved call's precheck S0, the gate finds the ref renamed (S7): refused as data.
  const { tools, f } = await rig({ scenario: { snapshots: [S0, S0, S7, S0] }, wrapper: { personAsk: yesTo(cards) } });
  const first = await tools.invoke(ACT, press(), ctx());
  assert.equal(first.outcome, 'success', JSON.stringify(first));
  assert.equal(first.value.status, 'refused', JSON.stringify(first.value));
  assert.ok(first.value.code, 'the refusal code is in the view');
  assert.equal(first.value.said, `not done: refused ${first.value.code}`);
  const repeat = await tools.invoke(ACT, press(), ctx());
  assert.equal(repeat.value.status, 'replayed', JSON.stringify(repeat));
  assert.equal(repeat.value.first.status, 'refused');
  assert.equal(repeat.value.first.code, first.value.code);
  assert.ok(repeat.value.said.includes(`the first call was refused: ${first.value.code}`), repeat.value.said);
  assert.match(repeat.value.said, /change `expectedEffect` to try again/);
  assert.doesNotMatch(repeat.value.said, /already ran/);
  assert.equal(cards.length, 1);
  assert.equal(f.presses().length, 0);
});

test('I16: the person who enters "11": the same button with a changed expectedEffect is a new card and a second click', async () => {
  const cards = [];
  const { tools, f } = await rig({
    scenario: { snapshots: [S0, S0, S0, S0, S0, S1, S1, S1, S1, S1, S1, S1, S11] },
    wrapper: { personAsk: yesTo(cards) },
  });
  const one = await tools.invoke(ACT, press(), ctx());
  assert.equal(one.outcome, 'success', JSON.stringify(one));
  const eleven = await tools.invoke(ACT, press({ expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '11' } }), ctx());
  assert.equal(eleven.outcome, 'success', JSON.stringify(eleven));
  assert.notEqual(eleven.value.status, 'replayed');
  assert.equal(cards.length, 2, 'a second card');
  assert.equal(f.calls('desktop_click').length, 2, 'a second click');
});

test('I23: the view map: anything not in it is unknown, never done; replayed is read before status', () => {
  const v = (result) => runtime.desktopActView(result);
  assert.equal(v({ outcome: 'success', value: { status: 'verified' } }).said, runtime.DESKTOP_SAID.verified);
  assert.equal(v({ outcome: 'success', value: { status: 'OUTCOME_UNKNOWN', code: 'READBACK_FAILED' } }).said, runtime.DESKTOP_SAID.OUTCOME_UNKNOWN);
  assert.equal(v({ outcome: 'success', value: { status: 'not_delivered', code: 'X' } }).said, runtime.DESKTOP_SAID.not_delivered);
  assert.equal(v({ outcome: 'success', value: { status: 'refused', result: { performed: false, refusal: { code: 'STALE_REF', reason: 'r' } } } }).said, 'not done: refused STALE_REF');
  for (const odd of [{ status: 'done' }, { status: 'differs' }, {}, null]) {
    const view = v({ outcome: 'success', value: odd });
    assert.equal(view.status, 'unknown', JSON.stringify(odd));
    assert.ok(view.said.startsWith('unknown:'), view.said);
  }
  const replay = v({ outcome: 'replayed', value: { status: 'verified' } });
  assert.equal(replay.status, 'replayed');
  assert.deepEqual(replay.first, { status: 'verified', code: null });
  assert.equal(replay.said, runtime.DESKTOP_SAID.replayedVerified);
  assert.equal(v({ outcome: 'replayed', value: { status: 'OUTCOME_UNKNOWN' } }).said, runtime.DESKTOP_SAID.replayedUnknown);
  // A credential-shaped string in the reason is replaced whole; the reason is cut at 200.
  const secret = 'sk-live-' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
  const refused = v({ outcome: 'success', value: { status: 'refused', result: { performed: false, refusal: { code: 'ALLOW_LIST_VIOLATION', reason: `button ${secret} is not listed` } } } });
  assert.equal(refused.reason.includes(secret), false, refused.reason);
  const long = v({ outcome: 'success', value: { status: 'refused', result: { performed: false, refusal: { code: 'X', reason: 'r'.repeat(500) } } } });
  assert.equal(long.reason.length, runtime.DESKTOP_VIEW_REASON_MAX_CHARS);
});

test('A68 walk 3: the view carries agent-desktop\'s word for the delivery only when exactly one delivery is called delivered', () => {
  const v = (value) => runtime.desktopActView({ outcome: 'success', value }).delivery;
  assert.equal(v({ status: 'OUTCOME_UNKNOWN', dispositions: [{ delivery: 'delivered_unverified', retry: 'unsafe' }] }), 'delivered_unverified');
  assert.equal(v({ status: 'verified', dispositions: [{ delivery: 'delivered_verified', retry: 'unsafe' }] }), 'delivered_verified');
  assert.equal(v({ status: 'OUTCOME_UNKNOWN', code: 'TRANSPORT_FAILED', dispositions: [{ delivery: 'unknown', retry: 'unsafe' }] }), null);
  assert.equal(v({ status: 'OUTCOME_UNKNOWN', dispositions: [{ delivery: 'delivered_unverified' }, { delivery: 'delivered_unverified' }] }), null);
  assert.equal(v({ status: 'OUTCOME_UNKNOWN' }), null);
});

// ---- I53: the same options on both invokes, the person's wait reported once ----------------------------------------
test('I53: both invokes of one act receive the same options object; the person\'s wait is reported once', async () => {
  const { gateway, store, sink, f } = await rig();
  let clock = 1_000;
  const waits = [];
  const options = { onPersonWait: (ms) => waits.push(ms) };
  const seen = [];
  const inner = {
    list: () => gateway.list(),
    exposeArgs: (_n, a) => a,
    invoke: (n, a, c, o) => { seen.push(o); return gateway.invoke(n, a, c, o); },
  };
  const stats = newStats();
  const wrap = runtime.desktopWrapper({
    approvalStore: store, sink, stats, now: () => clock,
    personAsk: async () => { clock += 60_000; return true; },
  });
  const tools = await wrap(inner, ctx());
  const r = await tools.invoke(ACT, press(), ctx(), options);
  assert.equal(r.outcome, 'success', JSON.stringify(r));
  assert.equal(seen.length, 2);
  assert.equal(seen[0], options, 'the first invoke got the caller\'s options');
  assert.equal(seen[1], options, 'the second invoke got the SAME options object');
  assert.deepEqual(waits, [60_000], 'the wait is reported once, as measured');
  assert.equal(f.calls('desktop_click').length, 1);
});

// ----: the sign-in is checked again after the person's yes ------------------------------------ S2c review round 2
// (m10): a desktop run is always a driven run (agentRunHeld refuses desktop on any other), so the guard the wrapper
// gets is the driven one (src/harness.mjs: opts.driven ? ... 'a driven run changes nothing until it is'), never
// STALE_WORDS. These are the words it returns while the sign-in is STALE. The audit sink keeps only the code of a
// computer_use line whose reason is not one of its fixed texts, so the line is asserted by its code.
const DRIVEN_WORDS = 'the sign-in is not fresh (state STALE): a driven run changes nothing until it is';

test('O7-desktop-press: the person says yes, then the sign-in is not fresh: nothing is pressed, one DENIED gateway.SESSION_NOT_FRESH line', async () => {
  // The wrapper built directly (the I53 pattern), so the option reaches it whatever createLocalGateway forwards.
  const { gateway, store, sink, f } = await rig();
  const stats = newStats();
  let answered = false;
  const guardCalls = [];
  const wrap = runtime.desktopWrapper({
    approvalStore: store, sink, stats,
    personAsk: async () => { answered = true; return true; },
    // Fresh until the person answers; stale from then on (the yes arrived after the sign-in went stale).
    freshGuard: async () => { guardCalls.push(answered); return answered ? DRIVEN_WORDS : null; },
  });
  const tools = await wrap({ list: () => gateway.list(), exposeArgs: (_n, a) => a, invoke: (n, a, c, o) => gateway.invoke(n, a, c, o) }, ctx());
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(stats.asked, 1, 'the person was asked (the sign-in was fresh then)');
  assert.ok(guardCalls.includes(true), 'freshGuard was not called after the yes: ' + JSON.stringify(guardCalls));
  assert.equal(f.presses().length, 0, 'a press after the sign-in went stale: ' + JSON.stringify(f.presses()));
  assert.equal(r.outcome, 'blocked', JSON.stringify(r));
  assert.equal(r.code, 'SESSION_NOT_FRESH', JSON.stringify(r));
  const lines = denied(sink, 'SESSION_NOT_FRESH');
  assert.equal(lines.length, 1, 'one DENIED gateway.SESSION_NOT_FRESH line: ' + JSON.stringify(sink.lines.map((l) => [l.tool, l.state, l.ruleId])));
  // The line names the code; the driven words are not one of the sink's fixed texts (m10: no 'SESSION_NOT_FRESH: ' + words
  // entries any more), so the rest of the reason is the sink's placeholder.
  assert.ok(String(lines[0].reason ?? '').startsWith('SESSION_NOT_FRESH'), 'the line names the code: ' + JSON.stringify(lines[0]));
  assert.equal(lines[0].ruleId, 'gateway.SESSION_NOT_FRESH', JSON.stringify(lines[0]));
  assert.equal(denied(sink, runtime.DESKTOP_PERSON_DECLINED).length, 0, 'a yes is never written as PERSON_DECLINED');
  // No approved-and-unspent record is left behind.
  const id = await store.pendingIdFor(WS, ACT);
  const record = id ? await store.find(WS, id) : undefined;
  assert.ok(!(record?.status === 'approved' && !record.consumedAt), 'an approved, unspent yes is left: ' + JSON.stringify(record));
});
