// The `asked` field on audit lines, and the ask-mode answer rules. Written BEFORE the code: most of these fail on
// today's code.
//   H2-old         lines sealed before the change still verify (golden file, fixed key).
//   H2-seal        sealRecord keeps `asked`, signs it; a one-character change breaks the signature.
//   H2-shape       a present `asked` of any other shape is refused ('bad asked field').
//   H2-pair        an outcome's `asked` must equal its PENDING intent's.
//   H2-first-call  the sink's currentAsk store is claimed by the first line; its outcome carries it too, nothing else.
//   H5-odd         only `true` and 'always' let a step through; any other answer writes one PERSON_DECLINED line.
//   H5-odd-irreversible  the same for an irreversible shell line.
//   H5-plain       isYes / plainYesAsker.
//   H5-why         the asker gets {rule, askId}; askWhy(askId) picks the refusal reason; askVia names the channel.
//   H1-unit        every wrapper refusal has its own runId.
//   F3-tool        a line of another tool recorded first does not take the ask; the asked tool does.
//   F3-closed      a closed scope (open === false) is never claimed, even by a late timer still inside it.
//   F5             every wrapper-written refusal carries callId: randomUUID() (census).
//   F6             the secret hand-off and askBeforeChanges test only true or 'always' (census).
//   F7             askOrAct fails toward asking (no row, odd row); the wrapper names the deciding row.
//   F10            an asker that throws is a client_error no.
// Review round 2 (written before the code):
//   N3-digest      the sink binds the ask to the shown call by actionDigest, not by tool name.
//   N3-verifier    one asked.id on two runIds is refused; on one runId (intent + outcome, recovered outcome) it verifies.
//   N3-rotation    the seen asked ids are carried across rotated files.
//   N3-old         records written before this change still verify.
//   N4             askOrAct reads the decision from the row that matched.
//   N5-open        a call inside the ask sees an open scope; it is closed once invoke returns.
//   N5             source censuses ignore comments (code()).
// Review round 3 (written before the code):
//   R3-1           (pin moved by S2b review m3) a call the outbound secret guard refuses is never asked: one signed
//                  DENIED gateway.GUARD_OUTBOUND_SECRET line, without asked (file.write, shell.run).
//   R3-4           the live check carries the seen asked ids across a rotation.
//   R3-1-unit      tools.auditArgs: the withheld copy for a refused call, the scoped exposed copy otherwise, null for an unknown tool.
// S2b code review round 1 (written before the fixes):
//   m3-shown       the question carries the args the audit line signs (tools.auditArgs), not the exposed copy.
// S2c review round 2 (written before the code):
//   M7-success-only  an 'always' is remembered only when the call ends 'success' (refused or thrown: not remembered).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// A namespace import: today's audit.mjs has no ASK_VIAS, and a named import would fail the whole file at load.
import * as audit from '../src/audit.mjs';
const { auditMessage, sealRecord, verifyAudit, nextArchivePath, verifyAuditFiles } = audit;
const ASK_VIAS = audit.ASK_VIAS ?? [];
import { createAuditSink } from '../src/audit-sink.mjs';

const runtime = await import('../dist/runtime.mjs');
const WS = '11111111-1111-4111-8111-111111111111';
const ctx = () => ({ workspaceId: WS, sessionId: 's-1', idempotencyKey: 'k-' + Math.random() });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PERSON_TEXT = 'the person said no (ask before changes)';
// N5: source censuses read code only (strips /* */ and // comments, not `://` inside strings).
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');

const seed = '11'.repeat(32);
const priv = createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + seed, 'hex'), format: 'der', type: 'pkcs8' });
const pub = createPublicKey(priv);

const RUN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const base = { runId: RUN, deviceId: 'd', workspaceId: 'w', tool: 'file.write', ruleId: 'local_files.allow_file_write', ruleVersion: 1, decision: 'allow', actionDigest: 'a'.repeat(64) };
const pending = (asked) => ({ ...base, reason: null, state: 'PENDING', readbackDigest: null, at: 1, ...(asked !== undefined ? { asked } : {}) });
const verified = (asked) => ({ ...base, reason: null, state: 'VERIFIED', readbackDigest: 'b'.repeat(64), at: 2, ...(asked !== undefined ? { asked } : {}) });
const chain = (...fieldsList) => {
  const out = [];
  let prev = null;
  for (const f of fieldsList) { const s = sealRecord(f, prev, priv); out.push(s); prev = s.line; }
  return out;
};
const textOf = (sealed) => sealed.map((s) => s.line).join('\n') + '\n';

test('H2-old: lines sealed before `asked` existed still verify', () => {
  const text = readFileSync(new URL('./fixtures/audit-pre-asked.jsonl', import.meta.url), 'utf8');
  const r = verifyAudit(text, pub);
  assert.equal(r.ok, true, String(r.error));
  assert.equal(r.count, 3);
});

test('H2-seal: asked is kept, signed, and a one-character change breaks the signature', () => {
  const asked = { id: randomUUID(), via: 'acp-server' };
  const sealed = chain(pending(asked), verified(asked));
  assert.deepEqual(sealed[0].record.asked, asked);
  assert.deepEqual(JSON.parse(sealed[0].line).asked, asked);
  assert.deepEqual(sealed[1].record.asked, asked);
  assert.ok(auditMessage(sealed[0].record).includes('"asked"'), 'asked is in the signed message');
  const r = verifyAudit(textOf(sealed), pub);
  assert.equal(r.ok, true, String(r.error));
  const last = asked.id.at(-1);
  const other = last === '0' ? '1' : '0';
  const tamperedId = asked.id.slice(0, -1) + other;
  assert.ok(sealed[0].line.includes(asked.id));
  const tampered = sealed[0].line.replace(asked.id, tamperedId) + '\n' + sealed[1].line + '\n';
  const t = verifyAudit(tampered, pub);
  assert.equal(t.ok, false);
  assert.match(String(t.error), /bad signature/);
});

test('H2-shape: a present asked of any other shape is refused', () => {
  const read = (asked) => ({ ...base, decision: 'allow', reason: null, state: 'READ', readbackDigest: null, at: 1, asked });
  const bad = [
    { via: 'acp-server' },
    { id: randomUUID(), via: 'robot' },
    { id: 'not-a-uuid', via: 'interactive' },
    { id: randomUUID(), via: 'sdk', extra: 1 },
    'a string',
    [randomUUID(), 'sdk'],
  ];
  for (const asked of bad) {
    const r = verifyAudit(textOf(chain(read(asked))), pub);
    assert.equal(r.ok, false, JSON.stringify(asked));
    assert.match(String(r.error), /bad asked field/, JSON.stringify(asked));
  }
  assert.deepEqual([...ASK_VIAS], ['acp-server', 'interactive', 'sdk']);
  for (const via of ASK_VIAS) {
    const r = verifyAudit(textOf(chain(read({ id: randomUUID(), via }))), pub);
    assert.equal(r.ok, true, via + ': ' + String(r.error));
  }
});

test('H2-pair: an outcome carries exactly its intent\'s asked', () => {
  const A = { id: randomUUID(), via: 'acp-server' };
  const B = { id: randomUUID(), via: 'acp-server' };
  const cases = [[A, B, 'A then B'], [A, undefined, 'A then none'], [undefined, A, 'none then A']];
  for (const [p, v, label] of cases) {
    const r = verifyAudit(textOf(chain(pending(p), verified(v))), pub);
    assert.equal(r.ok, false, label);
    assert.match(String(r.error), /asked/, label);
  }
  const ok = verifyAudit(textOf(chain(pending(A), verified(A))), pub);
  assert.equal(ok.ok, true, String(ok.error));
});

const askSink = (onWrite = null) => createAuditSink({ write: async (f) => { onWrite?.(f); return f; }, governance: () => null, currentAsk: () => runtime.askScope.getStore() ?? null });
const writeA = { callId: 'A', toolName: 'file.write', args: { path: 'x' }, riskClass: 'committing_write', policy: { decision: 'allowed' } };
const outcomeA = { ...writeA, outcome: 'success', policy: { decision: 'allowed', verification: { status: 'confirmed', proof: 'sha256:' + 'b'.repeat(64) } } };
const readOf = (callId) => ({ callId, toolName: 'file.read', args: { path: 'y' }, riskClass: 'read', policy: { decision: 'allowed' }, outcome: 'success' });

test('H2-first-call: the first line claims the ask; its outcome carries it; nothing else does', async () => {
  const ID = randomUUID();
  const sink = askSink();
  await runtime.askScope.run({ id: ID, via: 'acp-server', callId: null, tool: 'file.write', open: true, shown: [{ toolName: 'file.write', args: { path: 'x' } }] }, async () => {
    await sink.recordStarted(writeA);
    await sink.record(outcomeA);
    await sink.record(readOf('B'));
    // Same tool and same arguments as A, another callId: only the callId binding refuses it.
    await sink.record({ callId: 'B2', toolName: 'file.write', args: { path: 'x' }, riskClass: 'committing_write', outcome: 'blocked', error: 'no', policy: { decision: 'denied', code: 'PERSON_DECLINED' } });
  });
  await sink.record(readOf('C'));
  const lineOf = (runId) => {
    const found = sink.lines.find((l) => l.runId === runId);
    assert.ok(found, 'no line with runId ' + runId);
    return found;
  };
  assert.equal(sink.lines.length, 5);
  assert.equal(sink.lines[0].state, 'PENDING');
  assert.equal(sink.lines[1].state, 'VERIFIED');
  assert.deepEqual(sink.lines[0].asked, { id: ID, via: 'acp-server' });
  assert.deepEqual(sink.lines[1].asked, { id: ID, via: 'acp-server' });
  assert.equal(lineOf('B').asked, undefined, 'nested call with another callId and another tool');
  assert.equal(lineOf('B2').asked, undefined, 'a second call of the same tool inside the scope does not take the ask (first-call binding)');
  assert.equal(lineOf('C').asked, undefined, 'outside the scope');

  const ID2 = randomUUID();
  const sink2 = askSink();
  await runtime.askScope.run({ id: ID2, via: 'interactive', callId: null, tool: 'file.write', open: true, shown: [{ toolName: 'file.write', args: { path: 'z' } }] }, async () => {
    await sink2.record({ callId: 'R', toolName: 'file.write', args: { path: 'z' }, riskClass: 'committing_write', outcome: 'blocked', error: 'no', policy: { decision: 'denied', code: 'PERSON_DECLINED' } });
  });
  assert.equal(sink2.lines[0].state, 'DENIED');
  assert.deepEqual(sink2.lines[0].asked, { id: ID2, via: 'interactive' });

  const sink3 = askSink();
  await runtime.askScope.run({ id: randomUUID(), via: null, callId: null, tool: 'file.read', open: true, shown: [{ toolName: 'file.read', args: { path: 'y' } }] }, async () => {
    await sink3.record(readOf('N'));
  });
  assert.equal(sink3.lines[0].asked, undefined, 'via null');
});

async function askGateway(askerFn, extra = {}, setup = null, onWrite = null) {
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'qv-a47-')));
  const notesDir = mkdtempSync(join(tmpdir(), 'qv-a47-'));
  if (setup) setup(proj);
  const sink = askSink(onWrite);
  const { gateway } = await runtime.createLocalGateway({
    workspaceId: WS, notesDir, fs: fsp, auditSink: sink, projectRoot: () => proj, sandboxRunner: () => null,
    asker: () => askerFn, ...extra,
  });
  const tools = await gateway.forRun(ctx());
  return { proj, sink, tools };
}

const ODD = [{ no: 'x' }, 'yes', 1, undefined, null, 'true', false];

test('H5-odd: only true and \'always\' let a file.write through', async () => {
  for (const answer of ODD) {
    const label = JSON.stringify(answer) ?? 'undefined';
    const { proj, sink, tools } = await askGateway(async () => answer);
    await tools.invoke('file.write', { path: 'out.txt', content: 'y\n' }, ctx());
    assert.equal(existsSync(join(proj, 'out.txt')), false, label);
    assert.equal(sink.lines.length, 1, label);
    assert.equal(sink.lines[0].ruleId, 'gateway.PERSON_DECLINED', label);
    assert.equal(sink.lines[0].state, 'DENIED', label);
  }
  for (const answer of [true, 'always']) {
    const label = JSON.stringify(answer);
    const { proj, tools } = await askGateway(async () => answer);
    await tools.invoke('file.write', { path: 'out.txt', content: 'y\n' }, ctx());
    assert.equal(existsSync(join(proj, 'out.txt')), true, label);
  }
});

test('H5-odd-irreversible: an irreversible line is declined on any answer but true', async () => {
  const setup = (proj) => {
    mkdirSync(join(proj, 'scripts'));
    writeFileSync(join(proj, 'scripts', 'db-reset.sh'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(proj, 'scripts', 'db-reset.sh'), 0o755);
  };
  for (const answer of ['yes', { no: 'x' }]) {
    const label = JSON.stringify(answer);
    const { sink, tools } = await askGateway(async () => answer, {}, setup);
    await tools.invoke('shell.run', { command: './scripts/db-reset.sh' }, ctx());
    assert.equal(sink.lines.length, 1, label);
    assert.equal(sink.lines[0].ruleId, 'gateway.PERSON_DECLINED', label);
  }
  const { sink, tools } = await askGateway(async () => true, {}, setup);
  // With no runner the gate refuses the line by throwing; the control only needs it to have got past the ask.
  await tools.invoke('shell.run', { command: './scripts/db-reset.sh' }, ctx()).catch(() => null);
  assert.ok(sink.lines.some((l) => l.ruleId !== 'gateway.PERSON_DECLINED'), 'true: the call reached the gate');
});

test('H5-plain: isYes and plainYesAsker take only true and \'always\'', async () => {
  assert.equal(runtime.plainYesAsker(null), null);
  for (const answer of ODD) {
    const label = JSON.stringify(answer) ?? 'undefined';
    assert.equal(await runtime.plainYesAsker(async () => answer)({ tool: 'env.set', args: {} }), false, label);
    assert.equal(runtime.isYes(answer), false, label);
  }
  for (const answer of [true, 'always']) {
    assert.equal(await runtime.plainYesAsker(async () => answer)({ tool: 'env.set', args: {} }), true, String(answer));
    assert.equal(runtime.isYes(answer), true, String(answer));
  }
});

test('H5-why: the asker gets rule and askId; askWhy picks the reason; askVia names the channel', async () => {
  const cases = [
    [null, (r) => assert.equal(r, PERSON_TEXT)],
    ['person', (r) => assert.equal(r, PERSON_TEXT)],
    ['not_delivered', (r) => assert.equal(r, PERSON_TEXT)],
    ['no_answer', (r) => assert.match(r, /no_answer/)],
    ['cancelled', (r) => assert.match(r, /cancelled/)],
    ['client_error', (r) => assert.match(r, /client_error/)],
  ];
  for (const [WHY, check] of cases) {
    const label = JSON.stringify(WHY);
    const questions = [];
    const whyCalls = [];
    const { sink, tools } = await askGateway(async (q) => { questions.push(q); return false; }, {
      askWhy: (id) => { whyCalls.push(id); return WHY; },
      askVia: () => 'acp-server',
    });
    await tools.invoke('file.write', { path: 'out.txt', content: 'y\n' }, ctx());
    assert.equal(questions.length, 1, label);
    const q = questions[0];
    assert.match(String(q.askId), UUID_RE, label);
    assert.equal(q.rule, 'ask_or_act.ask_rest@1', label);
    assert.ok(whyCalls.includes(q.askId), label + ': askWhy got the askId');
    assert.equal(sink.lines.length, 1, label);
    assert.equal(sink.lines[0].ruleId, 'gateway.PERSON_DECLINED', label);
    check(String(sink.lines[0].reason));
    assert.deepEqual(sink.lines[0].asked, { id: q.askId, via: 'acp-server' }, label);
  }
});

test('H1-unit: every wrapper refusal has its own runId', async () => {
  const { sink, tools } = await askGateway(async () => false);
  await tools.invoke('file.write', { path: 'a.txt', content: 'y\n' }, ctx());
  await tools.invoke('file.write', { path: 'b.txt', content: 'y\n' }, ctx());
  assert.equal(sink.lines.length, 2);
  for (const l of sink.lines) {
    assert.equal(l.state, 'DENIED');
    assert.equal(typeof l.runId, 'string');
    assert.ok(l.runId.length > 0);
  }
  assert.notEqual(sink.lines[0].runId, sink.lines[1].runId);
});

const srcOf = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const between = (text, from, to) => {
  const a = text.indexOf(from);
  assert.ok(a >= 0, 'missing: ' + from);
  const b = text.indexOf(to, a + from.length);
  assert.ok(b >= 0, 'missing: ' + to);
  return text.slice(a, b);
};
const refusalOf = (callId) => ({ callId, toolName: 'file.write', args: { path: 'z' }, riskClass: 'committing_write', outcome: 'blocked', error: 'no', policy: { decision: 'denied', code: 'PERSON_DECLINED' } });

test('F3-tool: a line of another tool recorded first does not take the ask; the asked tool does', async () => {
  const id = randomUUID();
  const sink = askSink();
  await runtime.askScope.run({ id, via: 'acp-server', callId: null, tool: 'file.write', open: true, shown: [{ toolName: 'file.write', args: writeA.args }] }, async () => {
    await sink.record(readOf('R1'));
    await sink.recordStarted({ ...writeA, callId: 'W1' });
    await sink.record({ ...outcomeA, callId: 'W1' });
  });
  assert.equal(sink.lines.length, 3);
  assert.equal(sink.lines[0].asked, undefined, 'the file.read');
  assert.equal(sink.lines[1].state, 'PENDING');
  assert.deepEqual(sink.lines[1].asked, { id, via: 'acp-server' });
  assert.equal(sink.lines[2].state, 'VERIFIED');
  assert.deepEqual(sink.lines[2].asked, { id, via: 'acp-server' });
});

test('F3-closed: a closed scope is never claimed (a late timer)', async () => {
  const sink = askSink();
  // `shown` matches the late line, so ONLY open === false refuses it.
  const store = { id: randomUUID(), via: 'acp-server', callId: null, tool: 'file.write', open: true, shown: [{ toolName: 'file.write', args: refusalOf('L1').args }] };
  let late;
  await runtime.askScope.run(store, async () => {
    late = new Promise((r) => setTimeout(() => r(sink.record(refusalOf('L1'))), 30));
  });
  store.open = false;
  await late;
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0].asked, undefined);
  assert.equal(store.callId, null);
  const src = code(srcOf('../runtime/local-runtime.ts'));
  assert.match(src, /tool: toolName, open: true/);
  assert.match(src, /finally \{ scope\.open = false; \}/);
});

test('F5: every wrapper-written refusal carries callId: randomUUID() (census of the ten sites)', () => {
  // The census reads code only; a commented-out callId does not count.
  assert.ok(code('callId: randomUUID(), // x\n').includes('callId: randomUUID()'));
  assert.ok(!code('// callId: randomUUID(),\n').includes('callId: randomUUID()'));
  for (const [file, expected] of [['../runtime/local-runtime.ts', 7], ['../runtime/team-tool.ts', 1], ['../runtime/env-set-tool.ts', 1], ['../runtime/desktop-wrapper.ts', 1]]) {
    const pieces = code(srcOf(file)).split('.record({').slice(1).map((p) => p.slice(0, p.indexOf('});')))
      .filter((p) => p.includes("outcome: 'blocked'"));
    assert.equal(pieces.length, expected, file);
    for (const p of pieces) assert.ok(p.includes('callId: randomUUID()'), file + ': ' + p.slice(0, 120));
  }
});

test('F6: the secret hand-off and the wrapper test only true or always at the call site (census)', () => {
  const src = code(srcOf('../runtime/local-runtime.ts'));
  const hand = between(src, 'secretHandleBoundary({', 'sink: o.auditSink })');
  assert.ok(hand.includes('ask: () => plainYesAsker(o.asker?.())'));
  assert.ok(!hand.includes('!== false'));
  assert.ok(!hand.includes('await a(q)'));
  const wrap = between(src, 'function askBeforeChanges(', 'export const SESSION_NOT_FRESH');
  for (const s of ['const ok = isYes(yes);', 'if (ok && irreversible)', 'if (ok) return tools.invoke']) assert.ok(wrap.includes(s), s);
  assert.doesNotMatch(wrap, /if \(yes(\)| &&)/, 'no truthy test of the raw answer');
});

test('F7: askOrAct fails toward asking; the wrapper names the deciding row', () => {
  const t = runtime.askOrActTable();
  const write = { toolName: 'file.write', riskClass: 'committing_write', readOnly: false };
  const w = runtime.askOrAct(write);
  assert.equal(w.rule, 'ask_rest');
  assert.equal(w.ask, true);
  const r = runtime.askOrAct({ toolName: 'file.read', riskClass: 'read', readOnly: false });
  assert.equal(r.rule, 'read_acts');
  assert.equal(r.ask, false);
  const none = { ...t, rules: t.rules.filter((x) => x._id !== 'ask_rest') };
  const n = runtime.askOrAct(write, none);
  assert.equal(n.ask, true, 'no row asks');
  assert.notEqual(n.rule, 'ask_rest');
  const withRest = (o1) => ({ ...t, rules: t.rules.map((x) => (x._id === 'ask_rest' ? { ...x, o1 } : x)) });
  assert.equal(runtime.askOrAct(write, withRest('"act"')).ask, false, 'the passed table is used');
  assert.equal(runtime.askOrAct(write, withRest('"maybe"')).ask, true, 'an odd row asks');
  const src = code(srcOf('../runtime/local-runtime.ts'));
  assert.ok(!src.includes("'ask_or_act.ask_rest@1'"));
  assert.ok(src.includes("'ask_or_act.' + decided.rule + '@1'"));
});

test('F10: an asker that throws is a client_error no', async () => {
  const { proj, sink, tools } = await askGateway(async () => { throw new Error('the client broke'); }, { askWhy: () => 'person' });
  await tools.invoke('file.write', { path: 'out.txt', content: 'y\n' }, ctx());
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0].state, 'DENIED');
  assert.match(String(sink.lines[0].reason), /client_error/);
  assert.notEqual(sink.lines[0].reason, PERSON_TEXT);
  assert.equal(existsSync(join(proj, 'out.txt')), false);
});

// ---- Review round 2 ----

test('N3-digest: a call of the same tool with other arguments, recorded first, does not take the ask (OTHER/SHOWN)', async () => {
  const id = randomUUID();
  const sink = askSink();
  const scope = { id, via: 'acp-server', callId: null, tool: 'file.write', open: true, shown: [{ toolName: 'file.write', args: { path: 'shown.txt' } }] };
  await runtime.askScope.run(scope, async () => {
    await sink.record({ ...refusalOf('O'), args: { path: 'other.txt' } });
    await sink.record({ ...refusalOf('S'), args: { path: 'shown.txt' } });
  });
  const byRun = (runId) => sink.lines.find((l) => l.runId === runId);
  assert.equal(sink.lines.length, 2);
  assert.equal(byRun('O').asked, undefined, 'OTHER: same tool, other arguments');
  assert.deepEqual(byRun('S').asked, { id, via: 'acp-server' }, 'SHOWN: the arguments the person was shown');
});

const R1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const R2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const R3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const denied = (runId, asked) => ({ ...base, runId, decision: 'deny', reason: 'no', state: 'DENIED', readbackDigest: null, at: 1, asked });
const recovered = (runId, asked) => ({ ...base, runId, reason: 'the harness stopped before the outcome was recorded', state: 'UNCERTAIN', readbackDigest: null, at: 2, asked });

test('N3-verifier: one asked.id on two runIds fails; on one runId it verifies', () => {
  const A = { id: randomUUID(), via: 'acp-server' };
  const two = verifyAudit(textOf(chain(denied(R1, A), denied(R2, A))), pub);
  assert.equal(two.ok, false, 'one asked.id on two runIds');
  assert.match(String(two.error), /asked/);
  const pair = verifyAudit(textOf(chain({ ...pending(A), runId: R1 }, { ...verified(A), runId: R1 })), pub);
  assert.equal(pair.ok, true, 'intent and outcome: ' + String(pair.error));
  const rec = verifyAudit(textOf(chain({ ...pending(A), runId: R1 }, recovered(R1, A))), pub);
  assert.equal(rec.ok, true, 'intent and recovered outcome: ' + String(rec.error));
});

test('N3-rotation: the seen asked ids are carried across rotated files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qv-a47-rot-'));
  const live = join(dir, 'audit.jsonl');
  const A = { id: randomUUID(), via: 'acp-server' };
  const [l1, l2] = chain(denied(R1, A), denied(R2, A));
  writeFileSync(nextArchivePath(live), l1.line + '\n');
  writeFileSync(live, l2.line + '\n');
  const r = verifyAuditFiles(live, pub);
  assert.equal(r.ok, false, 'one asked.id on two runIds, across a rotation');
  assert.match(String(r.error), /asked/);
});

test('N3-old: records written before this change still verify', () => {
  const golden = verifyAudit(readFileSync(new URL('./fixtures/audit-pre-asked.jsonl', import.meta.url), 'utf8'), pub);
  assert.equal(golden.ok, true, String(golden.error));
  const A = { id: randomUUID(), via: 'acp-server' };
  const B = { id: randomUUID(), via: 'interactive' };
  const C = { id: randomUUID(), via: 'sdk' };
  const r = verifyAudit(textOf(chain(
    { ...pending(A), runId: R1 }, { ...verified(A), runId: R1 },
    denied(R2, B),
    { ...pending(C), runId: R3 }, recovered(R3, C),
  )), pub);
  assert.equal(r.ok, true, String(r.error));
  assert.equal(r.count, 5);
});

test('N4: the decision is read from the matched row', () => {
  const t = runtime.askOrActTable();
  const write = { toolName: 'file.write', riskClass: 'committing_write', readOnly: false };
  const askRestRow = t.rules.find((r) => r._id === 'ask_rest');
  assert.ok(askRestRow);
  const actRow = (id) => ({ ...askRestRow, _id: id, i1: '"no.such.tool"', o1: '"act"' });
  // (a) no row matches; a non-matching row named 'none' says act.
  const a = { ...t, rules: [...t.rules.filter((x) => x._id !== 'ask_rest'), actRow('none')] };
  assert.equal(runtime.askOrAct(write, a).ask, true, "(a) a row named 'none'");
  // (b) the first row has an unreadable cell; a non-matching row named 'unknown' says act.
  const b = { ...t, rules: [...t.rules.map((x, i) => (i === 0 ? { ...x, i2: '>>>' } : x)), actRow('unknown')] };
  assert.equal(runtime.askOrAct(write, b).ask, true, "(b) a row named 'unknown'");
  // (c) duplicate ids: the matched row asks, a non-matching row of the same id says act.
  const c = { ...t, rules: [actRow('dup'), { ...askRestRow, _id: 'dup', o1: '"ask"' }] };
  assert.equal(runtime.askOrAct(write, c).ask, true, '(c) duplicate row ids');
});

test('N5-open: a call made inside the ask sees an open scope, and it is closed once invoke returns', async () => {
  let seen;
  let first = true;
  const onWrite = () => {
    if (!first) return;
    first = false;
    seen = runtime.askScope.getStore();
  };
  const { proj, tools } = await askGateway(async () => true, {}, null, onWrite);
  await tools.invoke('file.write', { path: 'out.txt', content: 'y\n' }, ctx());
  assert.equal(existsSync(join(proj, 'out.txt')), true);
  assert.equal(typeof seen, 'object');
  assert.ok(seen !== null && seen !== undefined, 'the write saw the ask scope');
  assert.equal(seen.open, false, 'closed once invoke returned');
  assert.match(String(seen.id), UUID_RE);
});

// ---- Review round 3 ----

test('R3-1: an approved call that the outbound secret guard refuses still carries asked (file.write with an AWS key, shell.run with a Bearer token) (review m3: the guard now refuses before any question; its line carries no asked)', async () => {
  // Secret-shaped values are built at run time so the source holds none.
  const AWS = 'AK' + 'IA' + 'Z7'.repeat(8);
  const BEARER = 'Bear' + 'er ' + 'b'.repeat(24);
  const cases = [
    ['file.write with an AWS key', 'file.write', { path: 'out.txt', content: 'key=' + AWS + '\n' }],
    ['shell.run with a Bearer token', 'shell.run', { command: 'curl', args: ['-H', 'Authorization: ' + BEARER, 'https://example.test/'] }],
  ];
  for (const [label, tool, args] of cases) {
    const questions = [];
    const { proj, sink, tools } = await askGateway(async (q) => { questions.push(q); return true; }, { askVia: () => 'acp-server' });
    await tools.invoke(tool, args, ctx()).catch(() => null);
    // review m3: a call the guard will refuse is never put to the person (the question would show what is withheld).
    assert.equal(questions.length, 0, label + ': the asker was called: ' + JSON.stringify(questions.map((q) => q.tool)));
    assert.equal(existsSync(join(proj, 'out.txt')), false, label + ': out.txt was written');
    const guard = sink.lines.filter((l) => l.ruleId === 'gateway.GUARD_OUTBOUND_SECRET' && l.state === 'DENIED');
    assert.equal(guard.length, 1, label + ': one DENIED gateway.GUARD_OUTBOUND_SECRET line; lines: ' + JSON.stringify(sink.lines.map((l) => [l.ruleId, l.state])));
    assert.equal(guard[0].asked, undefined, label + ': the guard refusal carries asked: ' + JSON.stringify(guard[0].asked));
    for (const l of sink.lines) assert.equal(l.asked, undefined, label + ': a line carries asked: ' + JSON.stringify(l));
  }
});

test('m3-shown: the question carries the args the audit line signs', async () => {
  const questions = [];
  const { tools } = await askGateway(async (q) => { questions.push(q); return false; }, { askVia: () => 'acp-server' });
  const args = { path: 'o.txt', content: 'x\n' };
  await tools.invoke('file.write', args, ctx());
  assert.equal(questions.length, 1, 'the asker was not called once');
  // The copy the signed line holds (R3-1-unit: for a plain write it adds the run's workspace ids to the args).
  assert.deepEqual(questions[0].args, tools.auditArgs('file.write', { path: 'o.txt', content: 'x\n' }, ctx()));
});

test('R3-4: the live check carries seen asked ids across a rotation', () => {
  const run = (askedOne, askedTwo) => {
    const dir = mkdtempSync(join(tmpdir(), 'qv-a47-live-'));
    const live = join(dir, 'audit.jsonl');
    const [l1, l2] = chain(denied(R1, askedOne), denied(R2, askedTwo));
    writeFileSync(live, l1.line + '\n');
    const lc = audit.createLiveCheck(live, pub);
    assert.equal(lc.check(), true, 'first file');
    renameSync(live, nextArchivePath(live));
    lc.rotated();
    writeFileSync(live, l2.line + '\n');
    return lc.check();
  };
  const A = { id: randomUUID(), via: 'acp-server' };
  assert.equal(run(A, A), false, 'the same asked.id on another runId after a rotation must be refused by the live check');
  // Control: two different asked ids pass, so the refusal above is the reuse, not the rotation.
  const B = { id: randomUUID(), via: 'acp-server' };
  assert.equal(run(A, B), true, 'control: different asked ids across a rotation verify');
});

test('R3-1-unit: auditArgs is the withheld copy for a refused call, the scoped exposed copy otherwise, null for an unknown tool', async () => {
  const { tools } = await askGateway(async () => true);
  assert.equal(typeof tools.auditArgs, 'function', 'the run tools have no auditArgs');
  // Secret-shaped values are built at run time so the source holds none.
  const AWS = 'AK' + 'IA' + 'Z7'.repeat(8);
  const a = tools.auditArgs('file.write', { path: 'o.txt', content: 'key=' + AWS }, ctx());
  assert.ok(a !== null && typeof a === 'object', 'refused call: ' + JSON.stringify(a));
  assert.ok(!JSON.stringify(a).includes(AWS), 'the refused call\'s audit args hold the secret');
  assert.equal(a.path, 'o.txt');
  assert.equal(a.workspaceId, WS);
  const b = tools.auditArgs('file.write', { path: 'o.txt', content: 'plain' }, ctx());
  assert.deepEqual(b, { path: 'o.txt', content: 'plain', workspaceId: WS, workspace_id: WS });
  assert.equal(tools.auditArgs('no.such.tool', {}, ctx()), null);
});

// ---- (written before the code) ----
//   M3-always-after   'always' is remembered only after the call ran and was not refused (a stale guard after the yes: never)
//   R1-refusal-args   the fresh guard's DENIED line signs tools.auditArgs (the same digest rule as every other line)
const STALE_WORDS_R1 = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
const SANDBOX_RUNNER = new URL('../../../target/release/scarloop-sandbox', import.meta.url).pathname;

test('M3-always-after: always is remembered only after the call ran and was not refused', async (t) => {
  const runner = existsSync(SANDBOX_RUNNER) ? SANDBOX_RUNNER : null;
  const spyGrants = (order) => {
    const calls = [];
    return { calls, store: { match: () => false, remember: async (root, args) => { calls.push({ root, args }); order.push('remember'); } } };
  };
  const line = { command: 'touch made.txt' };
  // (a) the guard lets the call reach the question (its first check), then says not fresh once the person answered.
  {
    const order = [];
    const g = spyGrants(order);
    let checks = 0;
    const questions = [];
    const { proj, sink, tools } = await askGateway(async (q) => { questions.push(q); return 'always'; }, {
      grants: () => g.store, sandboxRunner: () => runner,
      writeGuard: () => (checks++ === 0 ? null : STALE_WORDS_R1),
    }, null, (f) => order.push('line:' + f.tool + ':' + f.state));
    assert.equal(runtime.judgeShell(proj, line).run, true, 'the gate would run this line');
    assert.notEqual(runtime.judgeShell(proj, line).readOnly, true, 'the line is not read-only');
    await tools.invoke('shell.run', line, ctx()).catch(() => null);
    assert.equal(questions.length, 1, 'the person was asked once: ' + JSON.stringify(order));
    assert.equal(g.calls.length, 0, 'a refused call is never remembered: ' + JSON.stringify(order));
    assert.equal(existsSync(join(proj, 'made.txt')), false, 'nothing ran');
    const refused = sink.lines.filter((l) => l.tool === 'shell.run' && l.state === 'DENIED' && l.ruleId === 'gateway.SESSION_NOT_FRESH');
    assert.equal(refused.length, 1, JSON.stringify(sink.lines.map((l) => [l.tool, l.state, l.ruleId])));
  }
  // (b) a fresh guard: the same answer remembers the line once, only after the tool ran and its outcome is recorded.
  // S2c review: this part was skipped when target/release/scarloop-sandbox was not built, so 'always remembered before the
  // call' stayed green. It now always runs, on a stand-in runner (standInRunner below): a node script that speaks the
  // runner's protocol (one JSON request on stdin, one JSON result on stdout), creates made.txt in the request's cwd and
  // reports it. The shell.run handler fetches its runner (the sandboxRunner source) right before it runs the line, so
  // 'runner' in `order` marks the tool running; the stand-in's own file is a second proof that it ran.
  {
    const order = [];
    const g = spyGrants(order);
    const fake = standInRunner();
    const { proj, tools } = await askGateway(async () => 'always', {
      grants: () => g.store, sandboxRunner: () => { order.push('runner'); return fake; }, writeGuard: () => null,
    }, null, (f) => order.push('line:' + f.tool + ':' + f.state));
    const r = await tools.invoke('shell.run', line, ctx());
    order.push('returned');
    assert.notEqual(r?.outcome, 'blocked', JSON.stringify(r).slice(0, 400));
    assert.equal(existsSync(join(proj, 'made.txt')), true, 'the line ran (the stand-in runner made made.txt): ' + JSON.stringify(r).slice(0, 400));
    assert.equal(g.calls.length, 1, 'remembered exactly once: ' + JSON.stringify(order));
    assert.equal(g.calls[0].args?.command, line.command, 'the line the person said always to');
    const rememberAt = order.indexOf('remember');
    const ranAt = order.lastIndexOf('runner');
    assert.ok(ranAt >= 0, 'the handler fetched its runner (the tool ran): ' + JSON.stringify(order));
    assert.ok(rememberAt > ranAt, 'remembered only after the tool ran, never before the call: ' + JSON.stringify(order));
    const outcomeAt = order.findLastIndex((e) => e.startsWith('line:shell.run:') && e !== 'line:shell.run:PENDING');
    assert.ok(outcomeAt >= 0, JSON.stringify(order));
    assert.ok(rememberAt > outcomeAt, 'remembered after the call\'s outcome line: ' + JSON.stringify(order));
    assert.ok(rememberAt < order.indexOf('returned'), 'remembered before invoke returned (awaited by the wrapper): ' + JSON.stringify(order));
  }
  // (c) the real runner, when built: the same order (the stand-in above is the row's proof; this is the control).
  if (!runner) { t.diagnostic('M3-always-after (c) needs target/release/scarloop-sandbox; skipped ((b) ran on the stand-in)'); return; }
  {
    const order = [];
    const g = spyGrants(order);
    const { proj, tools } = await askGateway(async () => 'always', {
      grants: () => g.store, sandboxRunner: () => runner, writeGuard: () => null,
    }, null, (f) => order.push('line:' + f.tool + ':' + f.state));
    const r = await tools.invoke('shell.run', line, ctx());
    assert.notEqual(r?.outcome, 'blocked', JSON.stringify(r).slice(0, 400));
    assert.equal(existsSync(join(proj, 'made.txt')), true, 'the line ran');
    assert.equal(g.calls.length, 1, 'remembered once: ' + JSON.stringify(order));
    const outcomeAt = order.findLastIndex((e) => e.startsWith('line:shell.run:') && e !== 'line:shell.run:PENDING');
    assert.ok(outcomeAt >= 0, JSON.stringify(order));
    assert.ok(order.indexOf('remember') > outcomeAt, 'remembered after the call: ' + JSON.stringify(order));
  }
});

// A stand-in for the sandbox runner binary (M3-always-after (b)): a CommonJS node script run through its #! line (the
// runner is spawned with an empty environment, so the node path is absolute). It reads the one JSON request, creates
// made.txt in the request's cwd and prints a result of the runner's shape (sandbox-runner.ts parseResult) naming it.
function standInRunner() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qv-a47-runner-')));
  const file = join(dir, 'stand-in-runner.cjs');
  const body = [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "let raw = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (d) => { raw += d; });",
    "process.stdin.on('end', () => {",
    '  const req = JSON.parse(raw);',
    "  const made = path.join(req.cwd, 'made.txt');",
    "  fs.writeFileSync(made, '');",
    '  process.stdout.write(JSON.stringify({',
    "    ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 1, stdout: '', stderr: '',",
    '    stdout_bytes: 0, stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,',
    '    files_changed: { created: [made], modified: [], deleted: [], truncated: false },',
    "    sandbox: { platform: 'stand-in', landlock_abi: null, network_granted: false }, error: null,",
    '  }));',
    '});',
    '',
  ].join('\n');
  writeFileSync(file, body, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

test('R1-refusal-args: the fresh guard\'s DENIED line signs tools.auditArgs', async () => {
  const { actionDigest } = await import('../src/audit-sink.mjs');
  // Secret-shaped values are built at run time so the source holds none.
  const AWS = 'AK' + 'IA' + 'Z7'.repeat(8);
  const cases = [
    ['file.write, plain', 'file.write', { path: 'o.txt', content: 'plain\n' }],
    ['file.write with a secret (withheld copy)', 'file.write', { path: 'o.txt', content: 'key=' + AWS + '\n' }],
    ['shell.run', 'shell.run', { command: 'touch made.txt' }],
  ];
  for (const [label, toolName, args] of cases) {
    const questions = [];
    const { proj, sink, tools } = await askGateway(async (q) => { questions.push(q); return true; }, { writeGuard: () => STALE_WORDS_R1 });
    await tools.invoke(toolName, args, ctx()).catch(() => null);
    assert.equal(questions.length, 0, label + ': asked on a stale sign-in');
    const denied = sink.lines.filter((l) => l.state === 'DENIED' && l.ruleId === 'gateway.SESSION_NOT_FRESH');
    assert.equal(denied.length, 1, label + ': ' + JSON.stringify(sink.lines.map((l) => [l.tool, l.state, l.ruleId])));
    assert.equal(denied[0].reason, STALE_WORDS_R1, label);
    const want = actionDigest({ toolName, args: tools.auditArgs(toolName, args, ctx()) });
    assert.equal(denied[0].actionDigest, want, label + ': the DENIED line does not sign tools.auditArgs');
    assert.ok(!JSON.stringify(denied[0]).includes(AWS), label + ': the line holds the secret');
    assert.equal(existsSync(join(proj, 'o.txt')), false, label);
    assert.equal(existsSync(join(proj, 'made.txt')), false, label);
  }
});

// ---- (written before the code) ----
//   M7-success-only   an 'always' grant is remembered only when the call ends 'success': remembered exactly once, after
//                     the call; a call that is refused (blocked) or whose invoke throws is not remembered.
// 'failure' is not reachable for a grantable shell line here: CS-3 grants are for shell.run lines only, and with this
// gateway a runner fault on a shell.run line is thrown out of invoke instead of ending the call with outcome 'failure'.
// So the row covers the outcomes that ARE reachable: success (remembered), blocked (not), thrown (not).
test('M7-success-only: always is remembered only when the call ends success', async () => {
  const line = { command: 'touch made.txt' };
  const spy = (order) => {
    const calls = [];
    return { calls, store: { match: () => false, remember: async (root, args) => { calls.push(args?.command); order.push('remember'); } } };
  };
  const shapes = (sink) => JSON.stringify(sink.lines.map((l) => [l.tool, l.state, l.ruleId]));
  // (a) the call ends 'success' (the stand-in runner of M3-always-after): remembered exactly once, after the call.
  {
    const order = [];
    const g = spy(order);
    const questions = [];
    const { proj, tools } = await askGateway(async (q) => { questions.push(q); return 'always'; }, {
      grants: () => g.store, sandboxRunner: () => standInRunner(), writeGuard: () => null,
    }, null, (f) => order.push('line:' + f.tool + ':' + f.state));
    assert.equal(runtime.judgeShell(proj, line).run, true, 'the gate would run this line (so a grant could be remembered)');
    const r = await tools.invoke('shell.run', line, ctx());
    order.push('returned');
    assert.equal(questions.length, 1, 'the person was asked once');
    assert.equal(r?.outcome, 'success', JSON.stringify(r).slice(0, 400));
    assert.equal(existsSync(join(proj, 'made.txt')), true, 'the line ran');
    assert.deepEqual(g.calls, [line.command], 'an always whose call ended success is remembered exactly once: ' + JSON.stringify(order));
    const outcomeAt = order.findLastIndex((e) => e.startsWith('line:shell.run:') && e !== 'line:shell.run:PENDING');
    assert.ok(outcomeAt >= 0, 'no outcome line: ' + JSON.stringify(order));
    assert.ok(order.indexOf('remember') > outcomeAt, 'remembered after the call\'s outcome line: ' + JSON.stringify(order));
    assert.ok(order.indexOf('remember') < order.indexOf('returned'), 'remembered before invoke returned: ' + JSON.stringify(order));
  }
  // (b) the call is refused (blocked): the guard lets it reach the question, then says not fresh once the person answered.
  {
    const order = [];
    const g = spy(order);
    const questions = [];
    let checks = 0;
    const { proj, sink, tools } = await askGateway(async (q) => { questions.push(q); return 'always'; }, {
      grants: () => g.store, sandboxRunner: () => standInRunner(),
      writeGuard: () => (checks++ === 0 ? null : STALE_WORDS_R1),
    });
    let r;
    try { r = await tools.invoke('shell.run', line, ctx()); } catch (error) { r = { thrown: String(error?.message ?? error) }; }
    assert.equal(questions.length, 1, 'the person was asked once: ' + shapes(sink));
    assert.notEqual(r?.outcome, 'success', 'precondition: the call did not end success: ' + JSON.stringify(r).slice(0, 400));
    const refused = sink.lines.filter((l) => l.tool === 'shell.run' && l.state === 'DENIED' && l.ruleId === 'gateway.SESSION_NOT_FRESH');
    assert.equal(refused.length, 1, 'precondition: the call was refused: ' + shapes(sink));
    assert.equal(existsSync(join(proj, 'made.txt')), false, 'nothing ran');
    assert.deepEqual(g.calls, [], 'an always whose call was refused was remembered');
  }
  // (c) invoke throws: a sandboxRunner the test controls throws when the handler fetches it (a runner fault).
  {
    const order = [];
    const g = spy(order);
    const questions = [];
    const FAULT = 'M7: the runner broke';
    let fetched = 0;
    const { proj, sink, tools } = await askGateway(async (q) => { questions.push(q); return 'always'; }, {
      grants: () => g.store, sandboxRunner: () => { fetched++; throw new Error(FAULT); }, writeGuard: () => null,
    });
    let r;
    try { r = await tools.invoke('shell.run', line, ctx()); } catch (error) { r = { thrown: String(error?.message ?? error) }; }
    assert.equal(questions.length, 1, 'the person was asked once: ' + shapes(sink));
    assert.ok(fetched >= 1, 'precondition: the handler fetched its runner (the call got past the ask)');
    assert.equal(typeof r?.thrown, 'string', 'precondition: invoke threw: ' + JSON.stringify(r).slice(0, 400));
    assert.equal(existsSync(join(proj, 'made.txt')), false, 'nothing ran');
    assert.deepEqual(g.calls, [], 'an always whose invoke threw was remembered');
  }
});
