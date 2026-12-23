// The audit sink for governed computer use (design 2.4 step 8, 2.5; section 5 I5, I5c, I6, I6c, I19, I51).
//
//   F1    a computer_use.act whose read-back is `confirmed` with a prose proof is signed VERIFIED, readbackDigest =
//         sha256(the capped proof the sink received); the prose is in no line. Other tools still need `sha256:<hex64>`.
//   F1b   an act whose read-back is `not_found` (refused, not_delivered: nothing sent) is signed FAILED, not UNCERTAIN.
//   F3    a computer_use.* read that threw is DENIED (never READ), with its code; a read that returned is still READ.
//         Every other tool keeps the old rule: an allowed read that threw is READ (CC3-b3 and LT-5 pin it).
//   reasonOf  for computer_use.* and desktop.rules the signed reason is the leading code token(s) plus
//         `[detail kept off the audit: sha256:<12 hex>]`, on the refusal branch AND the outcome branch.
// Unit tests feed synthetic entries to the real sink writing a real signed, chained audit file (audit.mjs sealRecord,
// verified with verifyAudit). End to end: the real gateway with the desktop option (U4b), the real wrapper (U5), the
// library's fake agent-desktop MCP server, and the same file sink:
//   I5    verified act -> VERIFIED with readbackDigest == sha256(stored capped proof), naming the allow row v1; a read-back
//         that differs -> no VERIFIED (UNCERTAIN); OUTCOME_UNKNOWN -> UNCERTAIN, one click only.
//   I5c   a refused act and a not_delivered act -> FAILED, zero presses for the refused one.
//   I6    the grant missing: snapshot and act refused ACCESSIBILITY_NOT_GRANTED, nothing pressed, no READ line, no card.
//   I6c   no rules -> DENIED `SNAPSHOT_REFUSED: POLICY_UNREADABLE`, no window -> DENIED `SNAPSHOT_UNAVAILABLE`, no READ
//         line for either; a real read is still READ.
//   I19   a planted element name, a model-chosen perceivedName and a model-chosen select value are in no byte of the
//         audit file after refusals, a decline and an UNCERTAIN act; the code tokens are still there.
// Not covered here: recentRuns and the session summary (they read the sink's lines, which these tests read directly).
// No model is called anywhere in this file (no provider exists to call).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopStore } from '../src/desktop-store.mjs';
import { isDeniedApp } from '../src/desktop-deny.mjs';
import {
  createAuditSink, reasonOf, codePrefixOf, DETAIL_KEPT_OFF, DESKTOP_RULES_TOOL, REPLAYED_REASON,
} from '../src/audit-sink.mjs';
import { appendDurable, sealRecord, verifyAudit } from '../src/audit.mjs';
import { DESKTOP_RULES_TOOL as HARNESS_RULES_TOOL } from '../src/harness.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const ACT = 'computer_use.act';
const SNAPSHOT = 'computer_use.snapshot';
const ALLOW_ROW = 'computer_use_desktop.allow_desktop_act_owner_rules';
const ACTIONS = ['desktop_click', 'desktop_check', 'desktop_uncheck', 'desktop_select', 'desktop_set_value'];
const PLANTED = 'Quarterly salary 2026.xlsx';
const PLANTED_VALUE = 'Budget-PLANTED-VALUE-77';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const KEPT = (text) => `${DETAIL_KEPT_OFF}${sha256(text).slice(0, 12)}]`;

const live = [];
after(async () => {
  for (const rt of live.splice(0)) await rt.dispose();
});

// ---- a real signed audit file behind the real sink ----------------------------------------------------------------
/** The sink writing sealed, chained lines to a file (as the harness does), with the entries it was given. */
function fileSink(governance = () => null) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u6-audit-'));
  const file = join(dir, 'audit.jsonl');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  let prev = null;
  const seen = [];
  const sink = createAuditSink({
    write: async (fields) => {
      const { record, line } = sealRecord({ ...fields, workspaceId: WS, deviceId: 'device-u6', at: '2026-11-23T00:00:00.000Z' }, prev, privateKey);
      await appendDurable(fsp, file, line);
      prev = line;
      return record;
    },
    governance: (name) => governance(name),
    onLine: (fields, entry) => { seen.push({ fields, entry }); },
  });
  const text = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  return { sink, file, seen, text, verify: () => verifyAudit(text(), publicKey) };
}

// ---- synthetic entries ---------------------------------------------------------------------------------------------
let n = 0;
const entry = (over = {}) => ({
  toolName: ACT, args: { app: 'Calculator', perceivedName: PLANTED }, riskClass: 'high_risk', workspaceId: WS,
  callId: `call-${(n += 1)}`, outcome: 'success', policy: { decision: 'allowed' }, ...over,
});
/** One write: PENDING, then its outcome line for `outcome` (an entry with the same callId). */
async function pair(sink, start, outcome) {
  await sink.recordStarted(start);
  await sink.record({ ...start, ...outcome });
  return sink.lines.slice(-2);
}
const PROSE = `confirmed: value on statictext "Display" holds "1" in "Calculator"; acted button "${PLANTED}" path [window "Calculator"]; before mismatched`;

test('F1: a confirmed act with a prose proof is VERIFIED, readbackDigest = sha256(proof); the prose is in no line', async () => {
  const f = fileSink();
  const start = entry();
  const [intent, outcome] = await pair(f.sink, start, { policy: { decision: 'allowed', verification: { status: 'confirmed', proof: PROSE }, readBack: { rule: 'x', status: 'confirmed', proof: PROSE } } });
  assert.equal(intent.state, 'PENDING');
  assert.equal(outcome.state, 'VERIFIED', JSON.stringify(outcome));
  assert.equal(outcome.readbackDigest, sha256(PROSE));
  assert.equal(f.text().includes(PROSE), false, 'the proof prose is stored nowhere');
  assert.equal(f.text().includes(PLANTED), false, 'no element name in the file');
  const v = f.verify();
  assert.equal(v.ok, true, v.error);
  assert.equal(v.verified, 1, 'the verifier counts it as a verified write');
});

test('F1: a prose proof makes no VERIFIED for any other tool; the sha256: form still does; a failed act is never VERIFIED', async () => {
  const f = fileSink();
  const digest = 'a'.repeat(64);
  const [, sha] = await pair(f.sink, entry({ toolName: 'file.write' }), { policy: { decision: 'allowed', verification: { status: 'confirmed', proof: `sha256:${digest}` } } });
  assert.equal(sha.state, 'VERIFIED');
  assert.equal(sha.readbackDigest, digest);
  const [, prose] = await pair(f.sink, entry({ toolName: 'file.write' }), { policy: { decision: 'allowed', verification: { status: 'confirmed', proof: 'it looked right' } } });
  assert.equal(prose.state, 'UNCERTAIN', 'F1 is for computer_use.act only');
  const [, failed] = await pair(f.sink, entry(), { outcome: 'failure', error: 'boom', policy: { decision: 'allowed', verification: { status: 'confirmed', proof: PROSE } } });
  assert.equal(failed.state, 'UNCERTAIN', 'a failure after the intent may have landed');
  const [, empty] = await pair(f.sink, entry(), { policy: { decision: 'allowed', verification: { status: 'confirmed', proof: '' } } });
  assert.equal(empty.state, 'UNCERTAIN', 'an empty proof proves nothing');
  assert.equal(f.verify().ok, true, f.verify().error);
});

test('I5 (sink): a read-back that differs or is unreadable is UNCERTAIN with no digest', async () => {
  const f = fileSink();
  const [, differs] = await pair(f.sink, entry(), { policy: { decision: 'allowed', readBack: { rule: 'x', status: 'differs', proof: `fresh snapshot of "Calculator": value on statictext "${PLANTED}" does not hold` } } });
  assert.equal(differs.state, 'UNCERTAIN');
  assert.equal(differs.readbackDigest, null);
  assert.equal(Object.hasOwn(differs, 'landed'), false, 'a prose differs proof is no landed digest');
  const [, unknown] = await pair(f.sink, entry(), { policy: { decision: 'allowed', readBack: { rule: 'x', status: 'unreadable', proof: 'outcome unknown (OUTCOME_UNKNOWN): not confirmed' } } });
  assert.equal(unknown.state, 'UNCERTAIN');
  assert.equal(f.text().includes(PLANTED), false);
  assert.equal(f.verify().ok, true, f.verify().error);
});

test('F1b: an act whose read-back is not_found (refused, not_delivered) is FAILED, not UNCERTAIN; the chain verifies', async () => {
  const f = fileSink();
  for (const proof of ['refused ALLOW_LIST_VIOLATION: nothing was sent to agent-desktop', 'agent-desktop did not deliver the action (ACTION_FAILED)']) {
    const [intent, outcome] = await pair(f.sink, entry(), { policy: { decision: 'allowed', readBack: { rule: 'x', status: 'not_found', proof } } });
    assert.equal(intent.state, 'PENDING');
    assert.equal(outcome.state, 'FAILED', proof);
    assert.equal(outcome.readbackDigest, null);
    assert.equal(outcome.decision, 'allow', 'an outcome keeps its intent\'s decision');
  }
  // Only the act: another tool's not_found read-back is not this rule's to judge.
  const [, other] = await pair(f.sink, entry({ toolName: 'file.write' }), { policy: { decision: 'allowed', readBack: { rule: 'x', status: 'not_found', proof: 'gone' } } });
  assert.equal(other.state, 'UNCERTAIN');
  const v = f.verify();
  assert.equal(v.ok, true, v.error);
  assert.equal(v.writes, 3);
  assert.equal(v.verified, 0);
});

test('F3: a read that threw is DENIED with its code, never READ; a read that returned is READ', async () => {
  const f = fileSink();
  const thrown = `SNAPSHOT_REFUSED: POLICY_UNREADABLE: the rules for "${PLANTED}" could not be read. Nothing was sent.`;
  await f.sink.record(entry({ toolName: SNAPSHOT, riskClass: 'read', outcome: 'failure', error: thrown }));
  const denied = f.sink.lines.at(-1);
  assert.equal(denied.state, 'DENIED');
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.reason, `SNAPSHOT_REFUSED: POLICY_UNREADABLE ${KEPT(thrown)}`);
  await f.sink.record(entry({ toolName: SNAPSHOT, riskClass: 'read', outcome: 'success' }));
  const read = f.sink.lines.at(-1);
  assert.equal(read.state, 'READ');
  assert.equal(read.reason, null);
  // A second computer_use.snapshot that threw with no leading code: DENIED, placeholder only.
  const bare = `no window for "${PLANTED}"`;
  await f.sink.record(entry({ toolName: SNAPSHOT, riskClass: 'read', outcome: 'failure', error: bare }));
  assert.equal(f.sink.lines.at(-1).state, 'DENIED');
  assert.equal(f.sink.lines.at(-1).reason, KEPT(bare));
  assert.equal(f.text().includes(PLANTED), false);
  assert.equal(f.verify().ok, true, f.verify().error);
});

test('F3 is limited to computer_use.*: a failing allowed read of any other tool is still READ (CC3-b3, LT-5 pin it)', async () => {
  const f = fileSink();
  for (const toolName of ['mcp__fx__boom', 'tool.propose', 'file.read']) {
    await f.sink.record(entry({ toolName, args: {}, riskClass: 'read', outcome: 'failure', error: 'boom' }));
    const line = f.sink.lines.at(-1);
    assert.equal(line.tool, toolName);
    assert.equal(line.state, 'READ', `${toolName}: ${JSON.stringify(line)}`);
    assert.equal(line.decision, 'allow');
    assert.equal(line.reason, null);
  }
  // A refused read of another tool is still DENIED with its reason unchanged.
  await f.sink.record(entry({ toolName: 'file.read', args: {}, riskClass: 'read', outcome: 'blocked', error: 'NOT_READ: a.txt', policy: { decision: 'denied' } }));
  assert.equal(f.sink.lines.at(-1).state, 'DENIED');
  assert.equal(f.sink.lines.at(-1).reason, 'NOT_READ: a.txt', 'a non-desktop reason is unchanged');
  assert.equal(f.verify().ok, true, f.verify().error);
});

// ---- reasonOf ------------------------------------------------------------------------------------------------------
test('reasonOf: the leading code token(s) kept, the rest replaced by the placeholder over sha256 of the full text', () => {
  const act = { toolName: ACT };
  const cases = [
    [`DESKTOP_REF_UNRESOLVED: computer_use.act was not asked for approval and not made: TARGET_NOT_FOUND button "${PLANTED}"`, 'DESKTOP_REF_UNRESOLVED'],
    [`SNAPSHOT_REFUSED: POLICY_UNREADABLE: no rules for "${PLANTED}"`, 'SNAPSHOT_REFUSED: POLICY_UNREADABLE'],
    [`SNAPSHOT_REFUSED: POLICY_UNREADABLE: DESKTOP_NO_RUN: no desktop run is open`, 'SNAPSHOT_REFUSED: POLICY_UNREADABLE: DESKTOP_NO_RUN'],
    ['AGENT_DESKTOP_REFUSED ACCESSIBILITY_NOT_GRANTED: computer_use.snapshot cannot read', 'AGENT_DESKTOP_REFUSED ACCESSIBILITY_NOT_GRANTED'],
    [`SNAPSHOT_UNAVAILABLE: ${PLANTED} has no readable window`, 'SNAPSHOT_UNAVAILABLE'],
    // A follow-on word with no underscore, or one not ending at ':' or the end, is not a code.
    ['DESKTOP_APP_DENIED: SALARY: x', 'DESKTOP_APP_DENIED'],
    ['DESKTOP_APP_DENIED: SECRET_PLAN files', 'DESKTOP_APP_DENIED'],
    ['PERSON_DECLINED: the person did not say yes', 'PERSON_DECLINED'],
  ];
  for (const [text, code] of cases) {
    assert.equal(codePrefixOf(text), code, text);
    assert.equal(reasonOf(act, text), `${code} ${KEPT(text)}`, text);
  }
  // No leading code: the placeholder alone.
  for (const text of [`Failed writing ${PLANTED} for Mail`, 'OK fine', 'NOTESapp failed', `Invalid arguments for computer_use.act: "${PLANTED}"`]) {
    assert.equal(reasonOf(act, text), KEPT(text), text);
  }
  // Exactly a code: kept as it is (what a rule change signs, I51).
  assert.equal(reasonOf({ toolName: DESKTOP_RULES_TOOL }, 'RULE_CHANGE_FAILED'), 'RULE_CHANGE_FAILED');
  assert.equal(reasonOf({ toolName: DESKTOP_RULES_TOOL }, 'DESKTOP_APP_DENIED'), 'DESKTOP_APP_DENIED');
  // The fixed texts the sink writes itself, null, and every other tool: unchanged.
  assert.equal(reasonOf(act, REPLAYED_REASON), REPLAYED_REASON);
  assert.equal(reasonOf(act, 'refused'), 'refused');
  assert.equal(reasonOf(act, null), null);
  assert.equal(reasonOf({ toolName: 'file.write' }, `NOT_READ: ${PLANTED}`), `NOT_READ: ${PLANTED}`);
  // computer_use.snapshot and desktop.rules too.
  assert.equal(reasonOf({ toolName: SNAPSHOT }, `X_CODE: ${PLANTED}`), `X_CODE ${KEPT(`X_CODE: ${PLANTED}`)}`);
  assert.equal(reasonOf({ toolName: DESKTOP_RULES_TOOL }, `Failed writing ${PLANTED}`), KEPT(`Failed writing ${PLANTED}`));
  assert.equal(DESKTOP_RULES_TOOL, HARNESS_RULES_TOOL, 'the sink and the harness name the rule-change tool alike');
});

test('reasonOf on the refusal branch: a blocked act names its code, not the element', async () => {
  const f = fileSink();
  const text = `DESKTOP_RULE_MISSING: computer_use.act was not asked for approval and not made: "${PLANTED}" is not listed`;
  await f.sink.record(entry({ outcome: 'blocked', error: text, policy: { decision: 'denied', code: 'DESKTOP_RULE_MISSING' } }));
  const line = f.sink.lines.at(-1);
  assert.equal(line.state, 'DENIED');
  assert.equal(line.reason, `DESKTOP_RULE_MISSING ${KEPT(text)}`);
  assert.equal(f.text().includes(PLANTED), false, 'the planted name is in no byte of the file');
  assert.equal(f.verify().ok, true, f.verify().error);
});

test('reasonOf on the outcome branch: an UNCERTAIN act names its code, not the screen text', async () => {
  const f = fileSink();
  const text = `READBACK_FAILED: the fresh snapshot showed "${PLANTED}" where "1" was expected`;
  const [, outcome] = await pair(f.sink, entry(), { outcome: 'failure', error: text });
  assert.equal(outcome.state, 'UNCERTAIN');
  assert.equal(outcome.reason, `READBACK_FAILED ${KEPT(text)}`);
  assert.equal(f.text().includes(PLANTED), false);
  assert.equal(f.verify().ok, true, f.verify().error);
});

test('I51 (sink): a failed rule change whose message names the app and element signs the placeholder, never the names', async () => {
  const f = fileSink();
  const start = entry({ toolName: DESKTOP_RULES_TOOL, riskClass: 'committing_write', args: {} });
  const text = `Failed writing ${PLANTED} for Mail`;
  const [intent, outcome] = await pair(f.sink, start, { outcome: 'failure', error: text });
  assert.equal(intent.state, 'PENDING');
  assert.equal(outcome.state, 'UNCERTAIN');
  assert.equal(outcome.reason, KEPT(text));
  for (const planted of [PLANTED, 'Mail']) assert.equal(f.text().includes(planted), false, planted);
  // A coded failure keeps the code only.
  const [, coded] = await pair(f.sink, entry({ toolName: DESKTOP_RULES_TOOL, riskClass: 'committing_write', args: {} }), { outcome: 'failure', error: `DESKTOP_APP_DENIED: Mail is not allowed (${PLANTED})` });
  assert.equal(coded.reason, `DESKTOP_APP_DENIED ${KEPT(`DESKTOP_APP_DENIED: Mail is not allowed (${PLANTED})`)}`);
  assert.equal(f.text().includes(PLANTED), false);
  assert.equal(f.verify().ok, true, f.verify().error);
});

// ---- end to end: the real gateway, the real tools, the fake OS layer ----------------------------------------------
const calc = (display, one = '1') => ({
  role: 'window', name: 'Calculator', children: [
    { ref_id: '@S:e1', role: 'button', name: one, states: ['enabled'] },
    { ref_id: '@S:e2', role: 'button', name: '+', states: ['enabled'] },
    { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
  ],
});
const snap = (tree, app = 'Calculator') => ({ data: { app, window: { id: 'w-1', title: app }, ref_count: tree.children.length, complete: true, tree } });
const S0 = snap(calc('0'));
const S1 = snap(calc('1'));
/** The button the ref names is now called "7": the gate refuses the act as data (status refused). */
const S7 = snap(calc('0', '7'));
// Through the bare gateway: precheck (first invoke), precheck (approved invoke), gate, before, re-gate, the handler's
// read-back, then the gateway's own read-back (the last entry repeats).
const PRESS_ONE = { snapshots: [S0, S0, S0, S0, S0, S1] };
const permDenied = { error: { code: 'PERM_DENIED', message: 'Accessibility permission not granted', disposition: { delivery: 'not_delivered', retry: 'safe' } } };
const noWindow = { error: { code: 'WINDOW_NOT_FOUND', message: 'no window', disposition: { delivery: 'not_delivered', retry: 'safe' } } };

function fakeServer(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-u6-fake-'));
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
  const home = mkdtempSync(join(tmpdir(), 'qv-u6-home-'));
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

/** A desktop gateway (U4b's option, U5's wrapper) whose audit sink writes the real signed file. */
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
  const audit = fileSink((name) => gw?.list().find((d) => d.name === name)?.governedBy ?? null);
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-u6-notes-'));
  const { gateway } = await runtime.createLocalGateway({
    workspaceId: WS, notesDir, fs: fsp, auditSink: audit.sink,
    desktop: { runtime: rt, governance: source, approvalStore: store, wrapper },
  });
  gw = gateway;
  return { gateway, store, f, audit, sink: audit.sink };
}

/** Straight at the gateway: the approval stop, the person's yes (store), the approved invoke. */
async function approvedPress(r, args = press()) {
  const first = await settle(r.gateway.invoke(ACT, args, ctx()));
  assert.equal(first.thrown?.reason, 'awaiting_decision', `held for approval: ${String(first.thrown?.message ?? JSON.stringify(first.returned))}`);
  const approvalId = await r.store.pendingIdFor(WS, ACT);
  assert.match(String(approvalId), /^apr_/);
  await r.store.resolve({ workspaceId: WS, approvalId, status: 'approved', resolvedBy: 'person-terminal' });
  const lines = r.sink.lines.length;
  const seen = r.audit.seen.length;
  const result = await r.gateway.invoke(ACT, args, { ...ctx(), approvalId });
  const mine = r.sink.lines.slice(lines).filter((l) => l.tool === ACT);
  const outcome = mine.find((l) => l.state !== 'PENDING');
  const outcomeEntry = r.audit.seen.slice(seen).find((s) => s.fields.tool === ACT && s.fields.state !== 'PENDING')?.entry;
  return { result, mine, outcome, outcomeEntry, audit: r.audit };
}

const OUTCOME_STATES = ['VERIFIED', 'UNCERTAIN', 'FAILED'];

test('I5/I10 (end to end): a verified act is VERIFIED with readbackDigest = sha256(the stored capped proof), naming the allow row v1', async () => {
  const r = await approvedPress(await rig());
  assert.equal(r.result.outcome, 'success', JSON.stringify(r.result));
  assert.equal(r.result.value.status, 'verified', JSON.stringify(r.result.value));
  assert.deepEqual(r.mine.map((l) => l.state), ['PENDING', 'VERIFIED'], JSON.stringify(r.mine));
  const proof = r.outcomeEntry?.policy?.verification?.proof;
  assert.equal(typeof proof, 'string', 'the gateway handed the sink a proof');
  assert.ok(proof.length > 0 && proof.length <= 500, `the capped proof: ${proof.length}`);
  assert.equal(/^sha256:[0-9a-f]{64}$/.test(proof), false, 'the act proof is prose (F1 is what makes it VERIFIED)');
  assert.equal(r.outcome.readbackDigest, sha256(proof));
  assert.equal(r.outcome.ruleId, ALLOW_ROW);
  assert.equal(r.outcome.ruleVersion, 1);
  assert.equal(r.audit.text().includes(proof), false, 'the proof prose is in no line');
  const v = r.audit.verify();
  assert.equal(v.ok, true, v.error);
  assert.ok(v.verified >= 1);
});

test('I5 (end to end): a read-back that differs is never VERIFIED (UNCERTAIN)', async () => {
  // The handler sees the display change (verified); the gateway's own fresh read finds it back at 0.
  const r = await approvedPress(await rig({ scenario: { snapshots: [S0, S0, S0, S0, S0, S1, S0] } }));
  assert.equal(r.result.outcome, 'success', JSON.stringify(r.result));
  assert.equal(r.outcomeEntry?.policy?.readBack?.status, 'differs', JSON.stringify(r.outcomeEntry?.policy));
  assert.equal(r.outcome?.state, 'UNCERTAIN', JSON.stringify(r.mine));
  assert.equal(r.mine.some((l) => l.state === 'VERIFIED'), false);
  assert.equal(r.audit.verify().ok, true, r.audit.verify().error);
});

test('I5 (end to end): OUTCOME_UNKNOWN is UNCERTAIN, and the click is not sent twice', async () => {
  const rr = await rig({ scenario: { ...PRESS_ONE, actions: { desktop_click: [{ data: { disposition: { delivery: 'unknown', retry: 'unsafe' } } }] } } });
  const r = await approvedPress(rr);
  assert.equal(r.result.value.status, 'OUTCOME_UNKNOWN', JSON.stringify(r.result.value));
  assert.equal(r.outcome?.state, 'UNCERTAIN', JSON.stringify(r.mine));
  assert.equal(rr.f.calls('desktop_click').length, 1, 'no second perform');
  assert.equal(rr.audit.verify().ok, true, rr.audit.verify().error);
});

test('I5c (end to end): a refused act is FAILED with nothing pressed', async () => {
  // Card's precheck S0, the approved call's precheck S0, the gate finds the ref renamed (S7): refused as data.
  const rr = await rig({ scenario: { snapshots: [S0, S0, S7, S0] } });
  const r = await approvedPress(rr);
  assert.equal(r.result.value.status, 'refused', JSON.stringify(r.result.value));
  assert.equal(r.outcomeEntry?.policy?.readBack?.status, 'not_found');
  assert.deepEqual(r.mine.map((l) => l.state), ['PENDING', 'FAILED'], JSON.stringify(r.mine));
  assert.equal(rr.f.presses().length, 0);
  assert.equal(rr.audit.verify().ok, true, rr.audit.verify().error);
});

test('I5c (end to end): a not_delivered act is FAILED, sent once and never again', async () => {
  const notDelivered = { error: { code: 'ACTION_FAILED', message: 'not delivered', disposition: { delivery: 'not_delivered', retry: 'unsafe' } } };
  const rr = await rig({ scenario: { snapshots: [S0], actions: { desktop_click: [notDelivered] } } });
  const r = await approvedPress(rr);
  assert.equal(r.result.value.status, 'not_delivered', JSON.stringify(r.result.value));
  assert.equal(r.outcomeEntry?.policy?.readBack?.status, 'not_found');
  assert.deepEqual(r.mine.map((l) => l.state), ['PENDING', 'FAILED'], JSON.stringify(r.mine));
  assert.equal(rr.f.calls('desktop_click').length, 1);
  assert.equal(rr.audit.verify().ok, true, rr.audit.verify().error);
});

test('I6 (end to end): the grant missing: snapshot and act are ACCESSIBILITY_NOT_GRANTED, nothing pressed, no READ line, no card', async () => {
  const rr = await rig({ scenario: { snapshots: [permDenied] } });
  const look = await settle(rr.gateway.invoke(SNAPSHOT, { app: 'Calculator' }, ctx()));
  assert.match(String(look.thrown?.message ?? JSON.stringify(look.returned)), /ACCESSIBILITY_NOT_GRANTED/);
  const act = await settle(rr.gateway.invoke(ACT, press(), ctx()));
  assert.match(String(act.thrown?.message ?? JSON.stringify(act.returned)), /ACCESSIBILITY_NOT_GRANTED/);
  assert.equal(rr.f.presses().length, 0, 'nothing pressed');
  assert.equal(rr.store.requests, 0, 'no card');
  const lines = rr.sink.lines.filter((l) => l.tool === SNAPSHOT || l.tool === ACT);
  assert.equal(lines.some((l) => l.state === 'READ'), false, `the failed snapshot is not an allowed read: ${JSON.stringify(lines)}`);
  assert.equal(lines.some((l) => OUTCOME_STATES.includes(l.state) || l.state === 'PENDING'), false, 'no write was started');
  const snapLine = lines.find((l) => l.tool === SNAPSHOT);
  assert.equal(snapLine?.state, 'DENIED');
  assert.match(String(snapLine.reason), /^AGENT_DESKTOP_REFUSED ACCESSIBILITY_NOT_GRANTED \[detail kept off the audit: sha256:[0-9a-f]{12}\]$/);
  assert.equal(rr.audit.verify().ok, true, rr.audit.verify().error);
});

test('I6c (end to end): no rules and no readable window are DENIED SNAPSHOT_REFUSED: POLICY_UNREADABLE / SNAPSHOT_UNAVAILABLE, no READ; a real read is READ', async () => {
  const rr = await rig({ scenario: { snapshots: [noWindow, S0] } });
  const snapLines = () => rr.sink.lines.filter((l) => l.tool === SNAPSHOT);
  // An app with no rules: refused before anything is read.
  const noRules = await settle(rr.gateway.invoke(SNAPSHOT, { app: 'Notes' }, ctx()));
  assert.match(String(noRules.thrown?.message ?? JSON.stringify(noRules.returned)), /SNAPSHOT_REFUSED: POLICY_UNREADABLE/);
  assert.equal(snapLines().length, 1);
  assert.equal(snapLines()[0].state, 'DENIED');
  assert.match(String(snapLines()[0].reason), /^SNAPSHOT_REFUSED: POLICY_UNREADABLE(: [A-Z][A-Z0-9_]+)? \[detail kept off the audit: sha256:[0-9a-f]{12}\]$/);
  // An app with no readable window (the fake has none on the first read).
  const none = await settle(rr.gateway.invoke(SNAPSHOT, { app: 'Calculator' }, ctx()));
  assert.match(String(none.thrown?.message ?? JSON.stringify(none.returned)), /SNAPSHOT_UNAVAILABLE/);
  assert.equal(snapLines().length, 2);
  assert.equal(snapLines()[1].state, 'DENIED');
  assert.match(String(snapLines()[1].reason), /^SNAPSHOT_UNAVAILABLE \[detail kept off the audit: sha256:[0-9a-f]{12}\]$/);
  assert.equal(snapLines().some((l) => l.state === 'READ'), false, 'no READ for a refused look');
  // A real read is still an allowed read.
  const ok = await rr.gateway.invoke(SNAPSHOT, { app: 'Calculator' }, ctx());
  assert.equal(ok.outcome, 'success');
  assert.equal(ok.value.status, 'ok');
  assert.equal(snapLines().at(-1).state, 'READ');
  assert.equal(snapLines().at(-1).reason, null);
  assert.equal(rr.f.presses().length, 0);
  assert.equal(rr.audit.verify().ok, true, rr.audit.verify().error);
});

test('I19 (end to end, the wrapper): a planted screen name, a model-chosen perceivedName and select value are in no byte of the audit', async () => {
  const files = (display) => ({
    role: 'window', name: 'Files', children: [
      { ref_id: '@S:e1', role: 'button', name: PLANTED, states: ['enabled'] },
      { ref_id: '@S:e2', role: 'button', name: 'Open', states: ['enabled'] },
      // The popup before the static text, so its ref (@e4) does not depend on how static text is numbered.
      { ref_id: '@S:e3', role: 'popupbutton', name: 'Period', value: 'Monthly', states: ['enabled'] },
      { ref_id: '@S:e4', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
    ],
  });
  const answers = [false, true];
  const cards = [];
  const rr = await rig({
    scenario: { snapshots: [snap(files('0'), 'Files')], actions: { desktop_click: [{ data: { disposition: { delivery: 'unknown', retry: 'unsafe' } } }] } },
    rules: { Files: ['Open', 'Period'] },
    wrapper: { personAsk: async (view) => { cards.push(view.card); return answers.shift() ?? false; } },
  });
  const tools = await rr.gateway.forRun(ctx());
  const at = (args) => settle(tools.invoke(ACT, { app: 'Files', ...args }, ctx()));
  const effect = { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' };
  // Refs as computer_use.snapshot prints them: the window is @e1, its children @e2.. in order.
  // The model names the planted element itself: not listed (refused before any card).
  await at({ verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: PLANTED, expectedEffect: effect });
  // A listed name on the ref of the planted element: the ref does not resolve to it (refused before any card).
  await at({ verb: 'click', ref: '@e2', perceivedRole: 'button', perceivedName: 'Open', expectedEffect: effect });
  // A select with a model-chosen value: asked, and the person says no.
  await at({ verb: 'select', ref: '@e4', perceivedRole: 'popupbutton', perceivedName: 'Period', value: PLANTED_VALUE, expectedEffect: { kind: 'value', selector: { role: 'popupbutton', name: 'Period' }, value: PLANTED_VALUE } });
  // A click the person allows whose outcome is unknown (agent-desktop says `unknown`, the display never changes):
  // UNCERTAIN.
  const unknown = await at({ verb: 'click', ref: '@e3', perceivedRole: 'button', perceivedName: 'Open', expectedEffect: effect });
  assert.ok(unknown.returned, String(unknown.thrown?.message));
  const lines = rr.sink.lines.filter((l) => l.tool === ACT);
  const denied = lines.filter((l) => l.state === 'DENIED');
  for (const code of ['DESKTOP_RULE_MISSING', 'DESKTOP_REF_UNRESOLVED', 'PERSON_DECLINED']) {
    assert.ok(denied.some((l) => String(l.reason).startsWith(`${code} ${DETAIL_KEPT_OFF}`)), `a DENIED line keeps the code ${code}: ${JSON.stringify(denied.map((l) => l.reason))}`);
  }
  assert.ok(lines.some((l) => l.state === 'UNCERTAIN'), `the allowed click with an unknown outcome is UNCERTAIN: ${JSON.stringify(lines.map((l) => l.state))}`);
  assert.equal(cards.length, 2, 'two cards: the select (no) and the click (yes)');
  assert.ok(cards[0].includes(PLANTED_VALUE), 'the person saw the value on the card');
  const text = readFileSync(rr.audit.file, 'utf8');
  for (const planted of [PLANTED, 'Quarterly', PLANTED_VALUE]) {
    assert.equal(text.includes(planted), false, `${planted} is in no byte of the audit file`);
    assert.equal(JSON.stringify(rr.sink.lines).includes(planted), false, `${planted} is in no line the sink kept`);
  }
  assert.equal(rr.audit.verify().ok, true, rr.audit.verify().error);
});
