// -addendum-1 A1b: the wrapper's derive path. Written BEFORE the code.
//   AD3-store  the approval store: resolve() refuses a `rule:` label; resolveByRule takes no label, writes 'rule:act_rule@3' itself and
//              refuses another rule id or sha.
//   AI8        a derived go is never recorded as a person's: no card, one press, the record says rule:act_rule@3, and a signed
//              desktop.derive line carrying the act field (rule id, sha, the fact tuples) comes before the press's own lines.
//   AI8-no     a derive that does not answer go (or throws) falls back to today's card: asked once, resolvedBy person-terminal.
//   AI10       no derive option (a driven run): the card, exactly as today; `type` is refused before any derive or card.
//   AI16       stats.asked is the wrapper's own count of cards: 0 on a derived press, the number of cards otherwise.
//   fresh      the fresh-sign-in guard still runs after a derived go: words, nothing pressed.
// The OS layer is the library's fake MCP server; the gateway is the real one; no model and no harness.
import './temp-root.mjs';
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

const runtime = await import('../dist/runtime.mjs');
// The label follows the PINNED rule's own constants (coordinator note: B0 moves the pin to act_rule@4; the label must move with it).
const { ACT_RULE_ID, ACT_RULE_VERSION } = await import('../dist/act-rule.mjs');
const LABEL = 'rule:' + ACT_RULE_ID + '@' + ACT_RULE_VERSION;
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const ACT = 'computer_use.act';
const SHA = '43861f9ad7f2b310819a64a5ad35e7f108d702fbd1bac3620a6d55bb2d52d609';
const ACTIONS = ['desktop_click', 'desktop_check', 'desktop_uncheck', 'desktop_select', 'desktop_set_value'];
const live = [];
after(async () => { for (const rt of live.splice(0)) await rt.dispose(); });

const calc = (display) => ({
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
    { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
  ],
});
const snap = (tree) => ({ data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: 3, complete: true, tree } });
const PRESS_ONE = { snapshots: [snap(calc('0')), snap(calc('0')), snap(calc('0')), snap(calc('0')), snap(calc('0')), snap(calc('1'))] };

function fakeServer(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-a1b-fake-'));
  const scenarioPath = join(dir, 'scenario.json');
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  writeFileSync(logPath, '');
  const client = new runtime.AgentDesktopClient({ command: process.execPath, prefixArgs: [FAKE], env: { ...process.env, AGENT_DESKTOP_FAKE_SCENARIO: scenarioPath, AGENT_DESKTOP_FAKE_LOG: logPath }, timeoutMs: 5000 });
  const log = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const presses = () => log().filter((m) => m.method === 'tools/call' && ACTIONS.includes(m.params?.name));
  return { client, presses };
}

async function rig({ wrapper = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'qv-a1b-home-'));
  const signed = new Map();
  const files = desktopStore({ home, signedDigest: (key) => signed.get(key) });
  signed.set('config', files.writeConfig({ v: 1, enabled: true, workspaceId: WS, binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64), hostApp: null }).digest);
  const w = files.writeRules({ app: 'Calculator', workspaceId: WS, allowedElementNames: ['1', '+'] });
  signed.set(w.key, w.digest);
  const source = runtime.createDesktopGovernanceSource({
    store: files, activeRun: () => true, isDenied: (app, host) => isDeniedApp(app, host), getConfig: (ws) => files.readConfig({ workspaceId: ws }), workspaceId: WS,
  });
  const f = fakeServer(PRESS_ONE);
  const rt = runtime.createDesktopRuntime({ env: {}, log: () => {}, binPath: '/nonexistent/agent-desktop', governance: source, isDenied: (app) => isDeniedApp(app, null), requireRun: source.requireRun, client: () => f.client });
  live.push(rt);
  const store = new runtime.BoundedApprovalStore();
  let gw = null;
  const sink = createAuditSink({ write: async (fields) => fields, governance: (name) => (name === 'desktop.derive' ? 'act_rule' : gw?.list().find((d) => d.name === name)?.governedBy ?? null) });
  const stats = { asked: 0, invokes: 0, joined: 0, derived: 0 };
  const { gateway } = await runtime.createLocalGateway({
    workspaceId: WS, notesDir: mkdtempSync(join(tmpdir(), 'qv-a1b-notes-')), fs: fsp, auditSink: sink,
    desktop: { runtime: rt, governance: source, approvalStore: store, wrapper: { stats, ...wrapper } },
  });
  gw = gateway;
  const tools = await gateway.forRun(ctx());
  return { tools, store, sink, f, stats };
}

const ctx = () => ({ workspaceId: WS, sessionId: 's-1', idempotencyKey: 'k-1' });
const press = (over = {}) => ({ app: 'Calculator', verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: '1', expectedEffect: { kind: 'present', selector: { role: 'button', name: '1' } }, ...over });
const actField = () => ({ ruleId: 'act_rule', ruleVersion: 3, ruleSha256: SHA, facts: [['kind', 'desktop_undoable'], ['undoable'], ['standing'], ['read_back'], ['has_goal'], ['goal_intact'], ['person_clear']], proof: { clause: 10 } });
const go = (over = {}) => async () => ({ go: true, kind: 'desktop_undoable', ruleId: 'act_rule', ruleVersion: 3, ruleSha256: SHA, facts: actField().facts, record: actField(), ...over });
/** The record the store holds for the one act of this test. */
const recordOf = async (store) => {
  const all = [];
  for (const { workspaceId, approvalId } of store.held.values()) all.push(await store.find(workspaceId, approvalId));
  return all;
};

test('AD3-store: resolve refuses a rule: label; resolveByRule takes no label and writes rule:act_rule@3; another rule or sha is refused', async () => {
  const store = new runtime.BoundedApprovalStore();
  const id = 'apr_' + 'a'.repeat(32);
  await store.create({ workspaceId: WS, toolName: ACT, approvalId: id, args: {}, requestedBy: null, ttlMs: 60_000 });
  await assert.rejects(() => store.resolve({ workspaceId: WS, approvalId: id, status: 'approved', resolvedBy: LABEL }), /RULE_LABEL_REFUSED/);
  assert.equal((await store.find(WS, id)).status, 'pending', 'the refused call changed nothing');
  assert.equal(await store.resolveByRule({ workspaceId: WS, approvalId: id, ruleId: 'other', ruleSha256: SHA, facts: [] }), undefined);
  assert.equal(await store.resolveByRule({ workspaceId: WS, approvalId: id, ruleId: 'act_rule', ruleSha256: 'b'.repeat(64), facts: [] }), undefined);
  assert.equal((await store.find(WS, id)).status, 'pending');
  const r = await store.resolveByRule({ workspaceId: WS, approvalId: id, ruleId: 'act_rule', ruleSha256: SHA, facts: [['kind', 'desktop_undoable']], resolvedBy: 'person-terminal' });
  assert.equal(r.status, 'approved');
  assert.equal(r.resolvedBy, LABEL, 'the label is the store\'s own, never the caller\'s');
  assert.equal(runtime.RULE_RESOLVED_BY, 'rule:act_rule@' + ACT_RULE_VERSION, 'built from the pinned rule\'s version constant, never a literal');
});

test('AI8: a derived go asks nothing, presses once, the record says rule:act_rule@3, and a signed derive line carries the act field first', async () => {
  const cards = [];
  const { tools, store, sink, f, stats } = await rig({ wrapper: { derive: go(), personAsk: async (v) => { cards.push(v); return true; } } });
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(r.outcome, 'success', JSON.stringify(r).slice(0, 400));
  assert.equal(cards.length, 0, 'no card');
  assert.equal(stats.asked, 0);
  assert.equal(stats.derived, 1);
  assert.equal(f.presses().length, 1);
  const recs = await recordOf(store);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].resolvedBy, LABEL, 'the go is the rule\'s, never the person\'s');
  const at = sink.lines.findIndex((l) => l.tool === 'desktop.derive');
  assert.ok(at >= 0, 'a derive line was signed');
  const line = sink.lines[at];
  assert.equal(line.state, 'READ');
  assert.equal(line.ruleId, 'act_rule.desktop_undoable');
  assert.equal(line.ruleVersion, 3);
  assert.deepEqual(line.act, actField(), 'the facts and the rule ride on the signed line');
  const pending = sink.lines.findIndex((l) => l.tool === ACT && l.state === 'PENDING');
  assert.ok(pending > at, 'the derive line comes before the press\'s intent');
});

test('AI8-no: a derive that says no, or throws, falls back to today\'s card (asked once, resolvedBy person-terminal)', async () => {
  for (const derive of [async () => ({ go: false, why: 'commit_name' }), async () => { throw new Error('builder failed'); }, async () => null]) {
    const cards = [];
    const { tools, store, f, stats } = await rig({ wrapper: { derive, personAsk: async (v) => { cards.push(v); return true; } } });
    const r = await tools.invoke(ACT, press(), ctx());
    assert.equal(r.outcome, 'success', JSON.stringify(r).slice(0, 300));
    assert.equal(cards.length, 1);
    assert.equal(stats.asked, 1);
    assert.equal(stats.derived ?? 0, 0);
    assert.equal(f.presses().length, 1);
    assert.equal((await recordOf(store))[0].resolvedBy, 'person-terminal');
  }
});

test('AI10: with no derive option the wrapper asks exactly as today; `type` is refused before any derive or card', async () => {
  const cards = [];
  const a = await rig({ wrapper: { personAsk: async (v) => { cards.push(v); return true; } } });
  await a.tools.invoke(ACT, press(), ctx());
  assert.equal(cards.length, 1);
  assert.equal(a.stats.asked, 1);
  let derived = 0;
  const b = await rig({ wrapper: { derive: async () => { derived += 1; return go()(); }, personAsk: async () => true } });
  const t = await b.tools.invoke(ACT, press({ verb: 'type', value: 'x' }), ctx());
  assert.equal(t.code, runtime.DESKTOP_VERB_NOT_IN_SLICE);
  assert.equal(derived, 0, 'type never reaches derive');
  assert.equal(b.f.presses().length, 0);
});

test('AI16: stats.asked is the wrapper\'s own count of cards, equal to the cards the person saw', async () => {
  let cards = 0;
  let n = 0;
  const derive = async () => { n += 1; return n % 2 === 0 ? go()() : { go: false, why: 'unknown' }; };
  const { tools, stats } = await rig({ wrapper: { derive, personAsk: async () => { cards += 1; return true; } } });
  await tools.invoke(ACT, press(), ctx());
  assert.equal(stats.asked, cards);
  assert.equal(stats.asked, 1);
});

test('fresh: the sign-in guard still runs after a derived go: words, nothing pressed, the record not approved', async () => {
  const { tools, store, f, stats } = await rig({ wrapper: { derive: go(), freshGuard: () => 'your sign-in is not fresh', personAsk: async () => true } });
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(r.code, runtime.DESKTOP_SESSION_NOT_FRESH ?? 'SESSION_NOT_FRESH');
  assert.equal(f.presses().length, 0);
  assert.equal(stats.asked, 0);
  assert.notEqual((await recordOf(store))[0].status, 'approved');
});

// ---- review round 1 (A1b) ----------------------------------------------------------------------------------------------------------
//   order     the rule's yes is recorded BEFORE the derive line is signed: a refused rule leaves no signed line for a press that never happened
//   ver4      a newer rule version (act_rule@4, B0) signs as version 4
//   sink      no signed sink, no derive: the press asks as today
test('order: a rule that the store refuses (a stale sha) signs NO derive line and presses nothing', async () => {
  const cards = [];
  const { tools, sink, f, stats } = await rig({ wrapper: { derive: go({ ruleSha256: 'b'.repeat(64) }), personAsk: async (v) => { cards.push(v); return true; } } });
  const r = await tools.invoke(ACT, press(), ctx());
  assert.equal(r.outcome, 'blocked', JSON.stringify(r).slice(0, 300));
  assert.equal(f.presses().length, 0, 'nothing was pressed');
  assert.equal(sink.lines.filter((l) => l.tool === 'desktop.derive').length, 0, 'no signed derive line for a press that never happened');
  assert.equal(stats.derived ?? 0, 0);
});

test('order: the derive line is still signed, before the press\'s own intent line, when the rule\'s yes was recorded', async () => {
  const { tools, sink } = await rig({ wrapper: { derive: go(), personAsk: async () => true } });
  await tools.invoke(ACT, press(), ctx());
  const at = sink.lines.findIndex((l) => l.tool === 'desktop.derive');
  const pending = sink.lines.findIndex((l) => l.tool === ACT && l.state === 'PENDING');
  assert.ok(at >= 0 && pending > at);
});

test('ver4: a derived go from a newer rule version signs as that version, act field included', async () => {
  const a4 = { ...actField(), ruleVersion: 4 };
  const { tools, sink } = await rig({ wrapper: { derive: go({ ruleVersion: 4, record: a4 }), personAsk: async () => true } });
  await tools.invoke(ACT, press(), ctx());
  const line = sink.lines.find((l) => l.tool === 'desktop.derive');
  assert.equal(line.ruleVersion, 4);
  assert.equal(line.act.ruleVersion, 4);
});

test('sink: with no signed sink the derive function is never asked and the press asks as today', async () => {
  let derived = 0;
  const cards = [];
  const store = {
    held: new Map(),
    pendingIdFor: async () => 'apr_' + 'c'.repeat(32), find: async () => ({ status: 'pending' }),
    resolve: async () => ({ status: 'approved' }), revoke: async () => undefined,
    resolveByRule: async () => { derived += 1; return { status: 'approved' }; },
  };
  const wrap = runtime.desktopWrapper({ approvalStore: store, derive: async () => { derived += 1; return go()(); }, personAsk: async (v) => { cards.push(v); return false; } });
  let first = true;
  const inner = { invoke: async () => { if (first) { first = false; const e = new Error('awaiting'); e.name = 'ApprovalRequiredError'; e.reason = 'awaiting_decision'; throw e; } return { outcome: 'success' }; } };
  const tools = await wrap(inner, { workspaceId: WS });
  await tools.invoke(ACT, press(), ctx());
  assert.equal(derived, 0, 'neither derive nor resolveByRule was called');
  assert.equal(cards.length, 1, 'the person was asked');
});
