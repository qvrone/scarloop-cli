import './temp-root.mjs';
// A builder run's signed command records and their verifier.
//   T9    the pair: PENDING then outcome, both with `cmd`, equal rule/row/cwd/cmdDigest; the start line opens the pair of its run key;
//         the verifier refuses a pair of another run key, an intent with no start, a removed or altered cmd; `acp.builder_end` closes
//         the run with counts; builderCommandsMatch reports a start with no pair, a run with no end, a count that disagrees
//   T10   no secret: the harness env holds a canary, the folder a `.env`; `env`-style and `cat .env` commands print neither, and the
//         audit holds the command only as a digest
//   T17   the shown output is redacted PER LINE (one credential line does not blank the others), before it is signed (shownDigest)
//   T29   hostRunTouched names the host-run-relevant files a COMMAND changed (package.json, scripts/**, *.config.*), at any depth
//   T30   reads: the builder rows `auto_builder_looks_inside` / `auto_builder_looks_outside` (D2); a look is one `cmd` line of kind look
//   T35   crash: the audit as a crash leaves it (the start line, no pair, no end) verifies as a chain and is REPORTED, never matched
// Every new name is read from the audit module or the live harness, so on code without S4 every test fails by assertion.
// No model, no network: the scripted fake agent, a real harness on temp homes, the real runner (never port 3001, never ~/.scarloop).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as client from '../src/acp-client.mjs';
import * as audit from '../src/audit.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { createBuilderCommander } from '../src/builder-command.mjs';
import { createBuilderLock } from '../src/builder-lock.mjs';
import { cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

const RULE = 'local.acp-builder-command';
const RULE_AT = 'local.acp-builder-command@2';
const JOBS = '/v1/acp-jobs';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
};
const jsonLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const script = (steps) => JSON.stringify(steps);

// ---------------------------------------------------------------------------------------------------------------------
// Units on the audit module: hand-made chains signed with a throwaway key.
const RK = '22222222-2222-4222-8222-222222222222';
const RK2 = '33333333-3333-4333-8333-333333333333';
const DIG = (c) => 'c'.repeat(c);
const PAIR_RUN = '44444444-4444-4444-8444-444444444444'; // intent and outcome of one command share their runId
const built = () => assert.equal(typeof audit.cmdActionDigest, 'function', 'audit.cmdActionDigest is not built yet');
const SB = { rule: audit.SANDBOX_ROUTE_RULE, version: 1, network: false, write: 'folder' };
const cmdOf = (kind, o = {}) => ({ v: 1, rk: RK, kind, builder: true, rule: RULE_AT, row: 'B12', cwd: '.', cmdDigest: DIG(64), ...o });
const OUTX = { exit: 0, signal: null, timedOut: false, ms: 12, shownDigest: 'd'.repeat(64), outBytes: 5, outTruncated: false, filesChanged: 0, memEnforced: false, filesTruncated: false, stamp: 'len+mtime+ctime+ino' };
const ENDX = { ran: 1, refused: 0, looks: 0, ms: 12 };

/** A throwaway chain builder: add(fields) seals each line after the one before. */
function chain() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const lines = [];
  const add = (f) => {
    const prev = lines.length ? lines.at(-1) : null;
    const l = audit.sealRecord({ runId: randomUUID(), deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', workspaceId: null, ruleId: RULE, ruleVersion: 2, at: '2026-12-08T00:00:00.000Z', readbackDigest: null, ...f }, prev, privateKey).line;
    lines.push(l);
    return l;
  };
  const text = () => lines.join('\n') + '\n';
  return { add, lines, text, publicKey, verify: () => audit.verifyAudit(text(), publicKey), v: () => audit.createVerifier(publicKey) };
}
const withDigest = (cmd) => ({ cmd, actionDigest: audit.cmdActionDigest(cmd) });
const markLine = (rk = RK) => ({ tool: 'acp.builder_run', decision: 'allow', state: 'READ', reason: 'a builder run', actionDigest: 'a'.repeat(64), cmd: { v: 1, rk, kind: 'run', builder: true, rule: RULE_AT } });
const startLine = (o = {}) => ({ tool: 'acp.builder_start', decision: 'allow', state: 'READ', reason: 'builder command start: node by row B12', ...withDigest(cmdOf('start', o)) });
const pairFields = (o = {}, extra = {}) => ({ runId: PAIR_RUN, tool: 'shell.run', decision: 'allow', sandbox: SB, ...extra, ...withDigest(cmdOf('intent', o)) });
const intentLine = (o = {}, extra = {}) => ({ ...pairFields(o, extra), state: 'PENDING', reason: 'builder command: node, row B12' });
const outcomeLine = (o = {}, x = {}, extra = {}) => { const c = cmdOf('outcome', { ...OUTX, ...x, ...o }); return { runId: PAIR_RUN, tool: 'shell.run', decision: 'allow', sandbox: SB, state: 'VERIFIED', reason: 'exit 0', readbackDigest: 'e'.repeat(64), ...withDigest(c), ...extra }; };
const endLine = (o = {}) => ({ tool: 'acp.builder_end', decision: 'allow', state: 'READ', reason: 'a builder run ended', actionDigest: 'a'.repeat(64), cmd: { v: 1, rk: RK, kind: 'end', builder: true, rule: RULE_AT, ...ENDX, ...o } });
/** mark, start, intent, outcome, end: one good command. */
function goodRun() { const c = chain(); c.add(markLine()); c.add(startLine()); c.add(intentLine()); c.add(outcomeLine()); c.add(endLine()); return c; }

test('T9a: one command is mark, start, intent, outcome, end: the chain verifies and builderCommandsMatch holds, naming the run complete with its counts', () => {
  built();
  const c = goodRun();
  const v = c.verify();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(typeof audit.builderCommandsMatch, 'function', 'builderCommandsMatch is exported');
  const m = audit.builderCommandsMatch(c.lines);
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(m.runs.length, 1);
  assert.deepEqual({ rk: m.runs[0].rk, complete: m.runs[0].complete, ran: m.runs[0].ran, refused: m.runs[0].refused, looks: m.runs[0].looks, ms: m.runs[0].ms, unmatchedStarts: m.runs[0].unmatchedStarts.length },
    { rk: RK, complete: true, ran: 1, refused: 0, looks: 0, ms: 12, unmatchedStarts: 0 });
  assert.equal(audit.builderCommandsMatch(c.text()).ok, true, 'the audit text is accepted as well as the lines');
});

test('T9b: the pair is bound to its start and to each other: an intent with no start, a start of another run key, a second start while one is open, an outcome that lost or changed its cmd: each is a chain error', () => {
  built();
  const bad = (name, build, want) => {
    const c = chain();
    build(c);
    const v = c.verify();
    assert.equal(v.ok, false, name + ' verified: ' + JSON.stringify(v));
    assert.match(String(v.error), want, name + ': ' + v.error);
  };
  bad('intent with no start', (c) => { c.add(markLine()); c.add(intentLine()); c.add(outcomeLine()); }, /no start/);
  bad('a pair from another run key', (c) => {
    c.add(markLine()); c.add(markLine(RK2));
    c.add(startLine());
    c.add(intentLine({ rk: RK2 })); c.add(outcomeLine({ rk: RK2 }));
  }, /no start/);
  bad('a second start while one has no pair', (c) => { c.add(markLine()); c.add(startLine()); c.add(startLine()); }, /start/);
  bad('an outcome without cmd', (c) => {
    c.add(markLine()); c.add(startLine()); c.add(intentLine());
    c.add({ runId: PAIR_RUN, tool: 'shell.run', decision: 'allow', sandbox: SB, state: 'VERIFIED', reason: 'exit 0', actionDigest: audit.cmdActionDigest(cmdOf('intent')), readbackDigest: 'e'.repeat(64) });
  }, /cmd/);
  bad('an outcome of another row', (c) => {
    c.add(markLine()); c.add(startLine()); c.add(intentLine());
    const o = outcomeLine({ row: 'B11' });
    c.add(o);
  }, /outcome|intent/);
  bad('an outcome whose cmd digest is not the digest of its facts', (c) => {
    c.add(markLine()); c.add(startLine()); c.add(intentLine());
    c.add({ ...outcomeLine(), actionDigest: audit.cmdActionDigest(cmdOf('intent')), cmd: cmdOf('outcome', { ...OUTX, cmdDigest: 'f'.repeat(64) }) });
  }, /digest|outcome/);
  bad('a shell.run READ line that calls itself a start (the wrong tool)', (c) => {
    c.add(markLine());
    c.add({ ...startLine(), tool: 'shell.run', sandbox: SB });
  }, /cmd/);
  bad('an intent with a cmd and an outcome of another sandbox', (c) => {
    c.add(markLine()); c.add(startLine()); c.add(intentLine());
    c.add(outcomeLine({}, {}, { sandbox: { ...SB, write: 'project' } }));
  }, /sandbox/);
  bad('a builder command whose sandbox granted the network', (c) => {
    c.add(markLine()); c.add(startLine()); c.add(intentLine({}, { sandbox: { ...SB, network: true } }));
  }, /sandbox|network/);
  bad('an end line without its counts', (c) => { c.add(markLine()); c.add({ ...endLine(), cmd: { v: 1, rk: RK, kind: 'end', builder: true, rule: RULE_AT } }); }, /cmd/);
  bad('a cmd digest in a refusal that is not the digest of its facts', (c) => {
    c.add(markLine());
    c.add({ tool: 'shell.run', decision: 'deny', state: 'DENIED', reason: 'refused by row B8', actionDigest: 'a'.repeat(64), cmd: cmdOf('refused') });
  }, /digest/);
});

test('T9c: removing cmd from both lines of a pair does not fail the chain (a plain shell.run pair is legal) but the start stays unmatched, so builderCommandsMatch fails the run', () => {
  built();
  const c = chain();
  c.add(markLine()); c.add(startLine());
  c.add({ runId: PAIR_RUN, tool: 'shell.run', decision: 'allow', sandbox: SB, state: 'PENDING', reason: 'x', actionDigest: sha('plain') });
  c.add({ runId: PAIR_RUN, tool: 'shell.run', decision: 'allow', sandbox: SB, state: 'VERIFIED', reason: 'x', actionDigest: sha('plain'), readbackDigest: 'e'.repeat(64) });
  c.add(endLine());
  assert.equal(c.verify().ok, true);
  const m = audit.builderCommandsMatch(c.lines);
  assert.equal(m.ok, false, 'a writer that drops cmd on both lines fails the count: ' + JSON.stringify(m));
  assert.equal(m.runs[0].unmatchedStarts.length, 1);
});

test('T9d: acp.builder_end is the closing count: a run with no end is incomplete; an end whose counts disagree with the lines (ran, refused, looks, ms) is a problem; two ends are a problem; an unpaired start is reported', () => {
  built();
  // no end
  const a = chain(); a.add(markLine()); a.add(startLine()); a.add(intentLine()); a.add(outcomeLine());
  let m = audit.builderCommandsMatch(a.lines);
  assert.equal(m.ok, false);
  assert.equal(m.runs[0].complete, false, 'a run with no acp.builder_end is incomplete, never matched');
  assert.equal(a.verify().ok, true, 'the chain itself is fine');
  // each count
  for (const [name, o] of [['ran', { ran: 2 }], ['refused', { refused: 1 }], ['looks', { looks: 3 }], ['ms', { ms: 999 }]]) {
    const c = chain(); c.add(markLine()); c.add(startLine()); c.add(intentLine()); c.add(outcomeLine()); c.add(endLine(o));
    assert.equal(c.verify().ok, true, name + ': the chain verifies');
    m = audit.builderCommandsMatch(c.lines);
    assert.equal(m.ok, false, `an end whose ${name} disagrees must not match: ` + JSON.stringify(m));
    assert.ok(m.runs[0].problems.some((p) => p.includes(name)), `the problem names ${name}: ` + JSON.stringify(m.runs[0].problems));
  }
  // two ends
  const two = goodRun(); two.add(endLine());
  assert.equal(audit.builderCommandsMatch(two.lines).ok, false, 'two ends');
  // refusals and looks counted against the end
  const r = chain(); r.add(markLine());
  r.add({ tool: 'shell.run', decision: 'deny', state: 'DENIED', reason: 'refused by row B8', ...withDigest(cmdOf('refused', { row: 'B8' })) });
  r.add({ tool: 'shell.run', decision: 'allow', state: 'READ', reason: 'builder look: grep', sandbox: SB, ...withDigest(cmdOf('look')) });
  r.add(endLine({ ran: 0, refused: 1, looks: 1, ms: 0 }));
  assert.equal(r.verify().ok, true, JSON.stringify(r.verify()));
  assert.equal(audit.builderCommandsMatch(r.lines).ok, true, JSON.stringify(audit.builderCommandsMatch(r.lines)));
  // an unpaired start in a run that does have its end (the end says ran 1)
  const u = chain(); u.add(markLine()); u.add(startLine()); u.add(endLine({ ms: 0 }));
  m = audit.builderCommandsMatch(u.lines);
  assert.equal(m.ok, false);
  assert.equal(m.runs[0].unmatchedStarts.length, 1);
});

test('T9e: two runs side by side are matched by run key: a good run beside a run with a start and no pair is one ok run and one reported run', () => {
  built();
  const c = chain();
  c.add(markLine()); c.add(markLine(RK2));
  c.add(startLine({ rk: RK2 }));
  c.add(startLine()); c.add(intentLine()); c.add(outcomeLine());
  c.add(endLine());
  assert.equal(c.verify().ok, true, JSON.stringify(c.verify()));
  const m = audit.builderCommandsMatch(c.lines);
  assert.equal(m.ok, false);
  assert.equal(m.runs.find((r) => r.rk === RK).complete, true);
  assert.equal(m.runs.find((r) => r.rk === RK2).complete, false);
  assert.equal(m.runs.find((r) => r.rk === RK2).unmatchedStarts.length, 1);
});

test('T9f: the state carries across a rotated file: a start in one file and its intent in the next verify as one chain (the open start is carried, as askedRuns is)', () => {
  built();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seal = (f, prev) => audit.sealRecord({ runId: randomUUID(), deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', workspaceId: null, ruleId: RULE, ruleVersion: 2, at: 'x', readbackDigest: null, ...f }, prev, privateKey).line;
  const l1 = seal(markLine(), null);
  const l2 = seal(startLine(), l1);
  const l3 = seal(intentLine(), l2);
  const first = audit.createVerifier(publicKey);
  assert.equal(first.push(l1), null);
  assert.equal(first.push(l2), null);
  const s = first.state();
  assert.ok(s.builderOpen, 'the verifier state carries the open starts');
  const carry = { prev: s.prev, intent: s.intent, writes: s.writes, verified: s.verified, askedRuns: s.askedRuns };
  assert.equal(audit.createVerifier(publicKey, { ...carry, builderOpen: s.builderOpen }).push(l3), null, 'the intent finds the start carried over from the first file');
  assert.match(String(audit.createVerifier(publicKey, carry).push(l3)), /no start/, 'without the carried start the same line is refused');
});

// ---------------------------------------------------------------------------------------------------------------------
// The live harness.

/** A harness with a fake `claude` (builder session) and a plain `fake`; every builder run's run id and secret are collected. */
async function harness({ deps = {}, env: envExtra = {} } = {}) {
  const env = { ...cleanEnv(), ACP_BUILDER_RUN_ENABLED: 'true', ...envExtra };
  const seen = [];
  const events = join(realpathSync(mkdtempSync(join(tmpdir(), 'qs4-ev-'))), 'events.jsonl');
  const c = await setupHarness({
    agents: { claude: fakeAgent(['--events-file', events], { sessionMeta: client.CLAUDE_SESSION_META }) },
    deps: { env, acpBuilderMcp: (o) => { seen.push(o); return []; }, ...deps },
  });
  const audits = () => jsonLines(c.h.paths.audit);
  const put = (rel, text, base = c.proj) => { mkdirSync(join(base, rel, '..'), { recursive: true }); writeFileSync(join(base, rel), text); };
  const runs = [];
  async function open({ cwd = c.proj, steps = [{ do: 'pause', ms: 60_000 }] } = {}) {
    const before = seen.length;
    const evs = [];
    let cancelToken = null;
    const runP = harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd, agent: 'claude', mode: 'auto', builder: true, prompt: script(steps) },
      (o) => { evs.push(o); if (o.type === 'run') cancelToken = o.cancelToken; }, 180_000);
    const got = await Promise.race([until(() => seen.length > before).then((ok) => (ok ? seen[before] : null)), runP.then(() => null)]);
    assert.ok(got, 'acpBuilderMcp was called: the builder run started: ' + JSON.stringify(await Promise.race([runP, sleep(200).then(() => null)])));
    const run = {
      ...got, events: evs, runP,
      post: (args, tool = 'scarloop_run') => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId: got.runId, secret: got.secret, tool, args }, 180_000),
      end: async () => {
        if (cancelToken) await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken }, 10_000).catch(() => null);
        return Promise.race([runP, sleep(30_000)]);
      },
    };
    runs.push(run);
    return run;
  }
  const done = async () => { for (const r of runs) await r.end().catch(() => null); await c.h.stop(); };
  return { ...c, seen, audits, put, open, done, audText: () => readFileSync(c.h.paths.audit, 'utf8'),
    verifies: () => { const v = audit.verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey); assert.equal(v.ok, true, 'the audit verifies: ' + JSON.stringify(v)); } };
}
const rkOf = (c) => c.audits().find((l) => l.tool === 'acp.builder_run' && l.state === 'READ').cmd.rk;
const cmdLinesOf = (lines) => lines.filter((l) => l.tool === 'shell.run' || l.tool === 'acp.builder_start' || l.tool === 'acp.builder_end');
const CRED = 'sk-ant-api03-' + 'Zq9XvB3nLm7Kp2Rt'.repeat(3); // credential-shaped (the runtime's own redaction knows it)

test('T9g: through the real harness: start, intent, outcome of a command carry cmd (equal rule, row, cwd, cmdDigest, outcome facts), a refusal and a look carry theirs, acp.builder_end closes the run with the counts, builderCommandsMatch holds', async (t) => {
  built();
  const c = await harness();
  t.after(() => c.done());
  c.put('ok.js', "console.log('hello'); require('fs').writeFileSync('out.txt', 'made');\n");
  c.put('fail.js', "console.log('failing'); process.exit(3);\n");
  c.put('a.txt', 'one\ntwo\n');
  const run = await c.open();
  const before = c.audits().length;
  assert.equal((await run.post({ command: 'node', args: ['ok.js'] })).body.exitCode, 0);
  assert.equal((await run.post({ command: 'node', args: ['fail.js'] })).body.exitCode, 3);
  assert.ok(String((await run.post({ command: 'npm', args: ['install'] })).body.refused).length > 0);
  assert.equal((await run.post({ command: 'grep', args: ['-rn', 'one', '.'] })).body.exitCode, 0);
  await run.end();
  assert.equal(await until(() => c.audits().some((l) => l.tool === 'acp.builder_end')), true, 'the run ended with a signed acp.builder_end');
  const lines = c.audits().slice(before);
  const rk = rkOf(c);
  const tag = (l) => `${l.tool}:${l.state}:${l.cmd?.kind}`;
  const mine = cmdLinesOf(lines).map(tag);
  assert.deepEqual(mine, [
    'acp.builder_start:READ:start', 'shell.run:PENDING:intent', 'shell.run:VERIFIED:outcome',
    'acp.builder_start:READ:start', 'shell.run:PENDING:intent', 'shell.run:VERIFIED:outcome',
    'shell.run:DENIED:refused', 'shell.run:READ:look', 'acp.builder_end:READ:end']);
  const [s1, i1, o1, s2, i2, o2, refused, look, end] = cmdLinesOf(lines);
  for (const l of cmdLinesOf(lines)) { assert.equal(l.cmd.rk, rk); assert.equal(l.cmd.rule, RULE_AT); assert.equal(l.cmd.builder, true); assert.equal(l.ruleId, RULE); }
  for (const [s, i, o] of [[s1, i1, o1], [s2, i2, o2]]) {
    for (const k of ['rk', 'rule', 'row', 'cwd', 'cmdDigest']) { assert.deepEqual(i.cmd[k], s.cmd[k], 'intent = start on ' + k); assert.deepEqual(o.cmd[k], i.cmd[k], 'outcome = intent on ' + k); }
    assert.equal(o.cmd.row, 'B12');
    assert.equal(o.cmd.cwd, '.');
    assert.equal(i.actionDigest, o.actionDigest);
    assert.equal(i.actionDigest, audit.cmdActionDigest(i.cmd), 'the action digest is the digest of the cmd facts, one definition');
    assert.deepEqual(i.sandbox, o.sandbox);
    assert.equal(o.sandbox.rule, audit.SANDBOX_ROUTE_RULE);
    assert.equal(o.sandbox.network, false, 'from the runner\'s own report');
  }
  assert.equal(s1.cmd.cmdDigest, sha(audit.canonical({ command: 'node', args: ['ok.js'] })), 'cmdDigest digests the command and its arguments; they are in no line');
  assert.equal(o1.cmd.exit, 0);
  assert.equal(o2.cmd.exit, 3);
  assert.equal(o1.cmd.timedOut, false);
  assert.equal(o1.cmd.filesChanged, 1, 'a count of the files the command changed');
  assert.equal(typeof o1.cmd.ms, 'number');
  assert.equal(o1.cmd.outBytes, 'hello\n'.length);
  assert.match(o1.cmd.shownDigest, /^[0-9a-f]{64}$/);
  assert.equal(refused.cmd.row, 'B10');
  assert.equal(look.cmd.row, 'B12');
  assert.deepEqual({ ran: end.cmd.ran, refused: end.cmd.refused, looks: end.cmd.looks }, { ran: 2, refused: 1, looks: 1 });
  assert.equal(end.cmd.ms, o1.cmd.ms + o2.cmd.ms);
  const m = audit.builderCommandsMatch(c.audits());
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(m.runs.find((r) => r.rk === rk).complete, true);
  c.verifies();
});

test('T10: no secret: the canary in the harness env and the `.env` in the folder reach no output, no stream event and no audit line; the command is in the audit only as a digest, a secret-shaped argument in no reason', async (t) => {
  built();
  const canary = 'SCARLOOP_CANARY_' + randomUUID();
  process.env.SCARLOOP_CANARY = canary;
  t.after(() => { delete process.env.SCARLOOP_CANARY; });
  const c = await harness({ env: { SCARLOOP_CANARY: canary } });
  t.after(() => c.done());
  const fileSecret = 'FILE_SECRET_' + randomUUID();
  c.put('.env', `TOKEN=${fileSecret}\n`);
  c.put('dump.js', "console.log(Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n'));\n");
  c.put('readenv.js', "try { console.log(require('fs').readFileSync('.env', 'utf8')); } catch (e) { console.log('read failed: ' + e.code); }\n");
  const run = await c.open();
  const before = c.audits().length;
  const argSecret = CRED;
  const dump = await run.post({ command: 'node', args: ['dump.js', '--key=' + argSecret] });
  const read = await run.post({ command: 'node', args: ['readenv.js'] });
  const cat = await run.post({ command: 'cat', args: ['.env'] });
  const grep = await run.post({ command: 'grep', args: ['-rn', 'TOKEN', '.'] });
  await run.end();
  await until(() => c.audits().some((l) => l.tool === 'acp.builder_end'));
  const everything = JSON.stringify([dump.body, read.body, cat.body, grep.body, run.events]) + c.audText();
  assert.equal(everything.includes(canary), false, 'the canary is in no output, event or audit line');
  assert.equal(everything.includes(fileSecret), false, 'the .env content is in no output, event or audit line');
  assert.equal(c.audText().includes(argSecret), false, 'a secret-shaped argument is in no audit line');
  const lines = cmdLinesOf(c.audits().slice(before));
  for (const l of lines.filter((x) => x.tool === 'shell.run' || x.tool === 'acp.builder_start')) {
    assert.equal(l.reason.includes('--key'), false, 'the reason holds the program and the row, not the arguments: ' + l.reason);
    assert.match(l.cmd?.cmdDigest ?? '', /^[0-9a-f]{64}$/, 'every command line names its command by digest only');
  }
  c.verifies();
});

test('T17: the shown output is redacted PER LINE before it is signed: one credential line becomes a placeholder, the lines around it stay; shownDigest is the digest of the redacted text; the raw text is in the audit only as the proof digest', async (t) => {
  built();
  const c = await harness();
  t.after(() => c.done());
  const filler = 'filler line of ordinary test output\n'.repeat(700); // pushes the credential into the tail cut (head 4,000 + tail 16,000)
  c.put('cred.js', `console.log('before ok'); console.log('token is ${CRED} here'); console.log('after ok');\n`);
  c.put('long.js', `process.stdout.write(${JSON.stringify(filler)}); console.log('late ${CRED} line'); console.log('Tests  1 failed | 2 passed (3)');\n`);
  const run = await c.open();
  const before = c.audits().length;
  const r = await run.post({ command: 'node', args: ['cred.js'] });
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  assert.match(r.body.shown, /before ok/);
  assert.match(r.body.shown, /after ok/, 'a line with a credential does not blank the others');
  assert.equal(r.body.shown.includes(CRED), false, 'the credential is not shown');
  assert.equal(r.body.shown.includes('token is'), false, 'the whole credential line is replaced, not a span of it');
  assert.match(r.body.shown, /redact/i, 'the replaced line says it was redacted');
  const long = await run.post({ command: 'node', args: ['long.js'] });
  assert.equal(long.body.shown.includes(CRED), false, 'a credential in the tail is redacted too');
  assert.match(long.body.shown, /Tests  1 failed/, 'the lines after it are still there');
  const look = await run.post({ command: 'grep', args: ['-rn', 'token is', 'cred.js'] });
  assert.equal(look.body.shown.includes(CRED), false, 'a look is redacted per line too');
  await run.end();
  await until(() => c.audits().some((l) => l.tool === 'acp.builder_end'));
  const lines = c.audits().slice(before);
  const out1 = lines.filter((l) => l.tool === 'shell.run' && l.cmd?.kind === 'outcome')[0];
  assert.equal(out1.cmd.shownDigest, sha(r.body.shown), 'shownDigest is the digest of the text the builder saw (the redacted one), signed after the redaction');
  assert.equal(out1.readbackDigest, sha(`exit:0\nbefore ok\ntoken is ${CRED} here\nafter ok\n`), 'the proof digests the RAW output (never stored)');
  assert.equal(c.audText().includes(CRED), false, 'the credential is in no audit line');
  assert.equal(JSON.stringify(run.events).includes(CRED), false, 'nor in the stream');
  c.verifies();
});

test('T17b: redaction is a function of the runtime: per line, the other lines untouched, a line with no credential unchanged', async () => {
  const runtime = await import('../dist/runtime.mjs');
  assert.equal(typeof runtime.redactShownLines, 'function', 'runtime.redactShownLines is not built yet');
  const out = runtime.redactShownLines(`a\nkey ${CRED}\nb\n\nc`);
  const lines = out.split('\n');
  assert.equal(lines.length, 5);
  assert.deepEqual([lines[0], lines[2], lines[3], lines[4]], ['a', 'b', '', 'c']);
  assert.equal(lines[1].includes(CRED), false);
  assert.equal(runtime.redactShownLines('plain\ntext\n'), 'plain\ntext\n');
  assert.equal(runtime.redactShownLines(''), '');
  // A PEM private key spans lines and only its header looks like a credential: its body lines go too, and the line after its END stays.
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nabcdEFGH1234\n-----END PRIVATE KEY-----\nafter';
  const P = '[REDACTED:credential_pattern]';
  assert.equal(runtime.redactShownLines('x\n' + pem), `x\n${P}\n${P}\n${P}\n${P}\nafter`);
});

const REDACTED = '[REDACTED:credential_pattern]';

// --- review round 1 ---------------------------------------------------------------------------------------------

test('T17c: a password in a URL (git https, postgres, mysql, redis, amqp, an env var) is not shown or signed; the lines around it and a URL with no password stay', async () => {
  const runtime = await import('../dist/runtime.mjs');
  const cases = [
    ['git https', 'cloning https://user:hunter2pass@github.com/x/y.git', 'hunter2pass'],
    ['postgres', 'postgres://admin:s3cretpw@db:5432/app', 's3cretpw'],
    ['mysql', 'mysql://root:r00tpassw@127.0.0.1:3306/shop', 'r00tpassw'],
    ['redis (no user)', 'redis://:cachepw99@cache:6379/0', 'cachepw99'],
    ['amqp', 'amqp://guest:gu3stpw@rabbit:5672/vhost', 'gu3stpw'],
    ['env var', 'DATABASE_URL=postgres://u:pw1234@h/db', 'pw1234'],
    ['two in one line', 'a=https://u1:firstpw1@x.test/ b=postgres://u2:secondpw2@y.test/d', 'firstpw1'],
  ];
  for (const [name, line, secret] of cases) {
    const out = runtime.redactShownLines(`before ok\n${line}\nafter ok`);
    assert.equal(out.includes(secret), false, `${name}: the password is not shown: ${out}`);
    assert.equal(out.includes('secondpw2'), false, `${name}: no second password either: ${out}`);
    const lines = out.split('\n');
    assert.equal(lines.length, 3, name);
    assert.deepEqual([lines[0], lines[2]], ['before ok', 'after ok'], `${name}: the other lines stay`);
  }
  for (const plain of ['fetching https://github.com:443/x/y.git', 'listening on http://localhost:3000/api', 'see https://example.com/a@b/c', 'ssh://git@github.com/x/y.git']) {
    assert.equal(runtime.redactShownLines(plain), plain, 'a URL with no password is untouched: ' + plain);
  }
});

test('T17d: more credential shapes: Authorization: Basic, a short quoted bearer token, Set-Cookie and Cookie headers, a GitHub token wrapped across two lines, a token on the line after its label', async () => {
  const runtime = await import('../dist/runtime.mjs');
  const single = [
    ['Basic', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
    ['short quoted bearer', "const headers = { 'x-api': 'Bearer q7x2k' };", 'q7x2k'],
    ['short double-quoted bearer', 'curl -H "Bearer ab12cd" https://api.test/v1', 'ab12cd'],
    ['Set-Cookie', 'Set-Cookie: session=abc123def456; Path=/; HttpOnly', 'abc123def456'],
    ['Cookie', 'Cookie: sid=zz99yy88; theme=dark', 'zz99yy88'],
    ['indented curl header', '> Cookie: sid=qq11ww22', 'qq11ww22'],
  ];
  for (const [name, line, secret] of single) {
    const out = runtime.redactShownLines(`keep before\n${line}\nkeep after`);
    assert.equal(out.includes(secret), false, `${name}: not shown: ${out}`);
    const lines = out.split('\n');
    assert.deepEqual([lines[0], lines[lines.length - 1]], ['keep before', 'keep after'], `${name}: the other lines stay`);
  }
  // A GitHub token cut across two lines: neither half is shown; the lines around the pair stay.
  const toks = ['ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8', 'gho_' + 'Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe9Dc', 'github_pat_' + 'A1b2C3d4E5'.repeat(8)];
  for (const tok of toks) {
    const a = tok.slice(0, 14);
    const b = tok.slice(14);
    const out = runtime.redactShownLines(`keep before\nvalue ${a}\n${b} and more\nkeep after`);
    assert.equal(out.includes(a), false, `the first half of ${tok.slice(0, 5)} is not shown: ${out}`);
    assert.equal(out.includes(b), false, `the second half of ${tok.slice(0, 5)} is not shown: ${out}`);
    const lines = out.split('\n');
    assert.deepEqual([lines[0], lines[lines.length - 1]], ['keep before', 'keep after']);
  }
  // A value on the line AFTER its label.
  for (const [label, value] of [['Authorization: Bearer', 'abc123xyz'], ['Bearer token:', 'xk29ab'], ['api_key:', 's3cr3tvalue'], ['password =', 'hunter22']]) {
    const out = runtime.redactShownLines(`keep before\n${label}\n  ${value}\nkeep after`);
    assert.equal(out.includes(value), false, `the line after "${label}" is not shown: ${out}`);
    const lines = out.split('\n');
    assert.deepEqual([lines[0], lines[lines.length - 1]], ['keep before', 'keep after']);
  }
  // Ordinary lines that talk about these things are not hidden.
  for (const plain of ['Tests 3 passed', 'the cookie jar is tidy', 'cookie settings saved', 'a bearer of news', 'ghp is a prefix']) {
    assert.equal(runtime.redactShownLines(`${plain}\nnext line`), `${plain}\nnext line`, 'untouched: ' + plain);
  }
});

test('T17e: a PGP private key block is replaced from its header to its END line (and to the end of the text when the END was cut); a PGP public key stays', async () => {
  const runtime = await import('../dist/runtime.mjs');
  const P = REDACTED;
  const block = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v1\n\nlQOYBFsAAAEEAMkxZ3Qh\n=abcd\n-----END PGP PRIVATE KEY BLOCK-----';
  assert.equal(runtime.redactShownLines('x\n' + block + '\nafter'), `x\n${[P, P, P, P, P, P].join('\n')}\nafter`);
  const cut = runtime.redactShownLines('x\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBFsAAAEEAMkxZ3Qh\nmoreMoreMore');
  assert.equal(cut, `x\n${P}\n${P}\n${P}`, 'a block whose END was cut off is replaced to the end');
  const pub = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQENBFsAAAEIAMkx\n-----END PGP PUBLIC KEY BLOCK-----';
  assert.equal(runtime.redactShownLines(pub), pub, 'a public key is not a secret');
});

test('T29: hostRunTouched names the files a COMMAND changed that this computer runs later (package.json, scripts/, *.config.*, lock files, at any depth), sorted, joined with the restore point\'s; ordinary files are not named', async (t) => {
  built();
  const c = await harness();
  t.after(() => c.done());
  c.put('w.js', "const fs = require('fs'); fs.mkdirSync('scripts', { recursive: true }); fs.mkdirSync('apps/x', { recursive: true });\nfs.writeFileSync('package.json', '{}'); fs.writeFileSync('scripts/build.js', 'x'); fs.writeFileSync('apps/x/vitest.config.ts', 'x'); fs.writeFileSync('notes.md', 'x'); fs.writeFileSync('src.js', 'x');\n");
  // The run lives 12 s and ends by itself so its result body is the run's own.
  const run = await c.open({ steps: [{ do: 'pause', ms: 12_000 }, { do: 'say', text: 'done' }] });
  const r = await run.post({ command: 'node', args: ['w.js'] });
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  assert.match(r.body.shown, /changed 5 file/, 'the answer still names what changed');
  const final = await run.runP;
  assert.equal(final.status, 200, JSON.stringify(final));
  assert.deepEqual(final.body.hostRunTouched, ['apps/x/vitest.config.ts', 'package.json', 'scripts/build.js'], JSON.stringify(final.body.hostRunTouched));
  assert.equal(final.body.hostRunUnknown, null, 'nothing was cut off the runner\'s list: the host-run changes are known');
  const outcome = c.audits().filter((l) => l.tool === 'shell.run' && l.cmd?.kind === 'outcome').at(-1);
  assert.equal(outcome.cmd.filesChanged, 5);
  c.verifies();
});

// A commander with a fake runner: `run(...)` stands for runtime.runBuilderCommand. Returns the commander and the lines it wrote.
async function fakeCommander(run) {
  const runtime = await import('../dist/runtime.mjs');
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'qs4-cmdr-')));
  const lines = [];
  const LINE = { readOnly: false, hasGit: false, judgeIrreversible: false, judgeRun: true, judgeWhy: 'a test', serverScript: false, exec: ['node', 'w.js'], programs: ['node'] };
  const h = {
    lock: createBuilderLock(), serialized: (fn) => fn(), record: async (l) => { lines.push(l); return l; }, ensureAudit() {}, sha256Hex: sha, canonical: audit.canonical, randomUUID,
    freshNow: async () => true, notFreshWords: () => '', pinnedRule: () => ({ decision: 'allow', row: 'B12', words: '' }), runnerBin: () => process.execPath, sandboxOn: () => true, flagOn: () => true,
    folderFacts: () => ({}), hostRunEntryOf: () => null, hostRunPaths: [], summaryLines: () => '', pinBounds: () => ({}), seams: () => ({}),
    runtime: { ...runtime, builderPinSame: () => true, builderLineFacts: () => LINE, rewalkBuilder: () => ({ secrets: [], hostRunLink: null, over: false }), runBuilderCommand: (...a) => run({ folder, runtime }, ...a) },
  };
  const cmdr = createBuilderCommander(h)({ rk: RK, pin: { folder, secrets: [], secretsOver: false, hostRunLink: null }, scratch: {}, signal: new AbortController().signal });
  return { cmdr, lines, folder, outcome: () => lines.find((l) => l.cmd?.kind === 'outcome') };
}
const fakeResult = (filesChanged, more = {}) => ({ value: { exitCode: 0, timedOut: false, output: 'ok\n', filesChanged, sandbox: { network_granted: false, memory_limit_enforced: false },
  verification: { status: 'confirmed', proof: 'sha256:' + 'a'.repeat(64) } }, durationMs: 50, signal: null, stdoutBytes: 3, stderrBytes: 0, truncated: false, ...more });

test('T29b: the runner lists at most 500 files: a truncated list makes the host-run changes UNKNOWN (never "nothing changed"): the commander says so, the outcome carries filesTruncated, and a package.json edit that fell off the list is not lost silently', async () => {
  built();
  // 500 created files fill the list; the package.json the command also edited is not on it.
  const { cmdr, outcome } = await fakeCommander(async ({ folder }) => fakeResult({ created: Array.from({ length: 500 }, (_, i) => join(folder, 'gen', `f${i}.txt`)), modified: [], deleted: [], truncated: true }));
  assert.equal(cmdr.hostRunUnknown(), null, 'before any command the changes are known (none)');
  const r = await cmdr.command({ command: 'node', args: ['w.js'] });
  assert.equal(r.exitCode, 0, JSON.stringify(r));
  assert.deepEqual(cmdr.hostRunTouched(), [], 'the list the runner gave names no host-run file');
  assert.deepEqual(cmdr.hostRunUnknown(), { touched: 'unknown', reason: 'truncated' }, 'but the run cannot say nothing changed');
  assert.equal(outcome().cmd.filesTruncated, true, 'the signed outcome says the list was cut');
  assert.equal(outcome().cmd.filesChanged, 500);
  // A later command with a whole list does not make the run known again.
  const second = await fakeCommander(async ({ folder }) => fakeResult({ created: [], modified: [join(folder, 'a.txt')], deleted: [], truncated: false }));
  await second.cmdr.command({ command: 'node', args: ['w.js'] });
  assert.equal(second.cmdr.hostRunUnknown(), null);
  assert.equal(second.outcome().cmd.filesTruncated, false);
  let calls = 0;
  const mixed = await fakeCommander(async ({ folder }) => fakeResult((calls += 1) === 1 ? { created: [join(folder, 'x')], modified: [], deleted: [], truncated: true } : { created: [], modified: [], deleted: [], truncated: false }));
  await mixed.cmdr.command({ command: 'node', args: ['w.js'] });
  await mixed.cmdr.command({ command: 'node', args: ['w.js'] });
  assert.deepEqual(mixed.cmdr.hostRunUnknown(), { touched: 'unknown', reason: 'truncated' }, 'unknown stays unknown for the rest of the run');
});

test('T29c: through the real harness and runner: a command that creates 600 files and also edits package.json ends the run with hostRunUnknown {touched: unknown, reason: truncated}', async (t) => {
  built();
  const c = await harness();
  t.after(() => c.done());
  c.put('package.json', '{}');
  c.put('w.js', "const fs = require('fs'); fs.mkdirSync('gen', { recursive: true }); for (let i = 0; i < 650; i += 1) fs.writeFileSync('gen/f' + i + '.txt', 'x'); fs.writeFileSync('package.json', '{\"a\":1}');\n");
  const run = await c.open({ steps: [{ do: 'pause', ms: 12_000 }, { do: 'say', text: 'done' }] });
  const r = await run.post({ command: 'node', args: ['w.js'] });
  assert.equal(r.body.exitCode, 0, JSON.stringify(r.body));
  const final = await run.runP;
  assert.equal(final.status, 200, JSON.stringify(final));
  assert.deepEqual(final.body.hostRunUnknown, { touched: 'unknown', reason: 'truncated' }, JSON.stringify(final.body.hostRunUnknown));
  assert.equal(c.audits().filter((l) => l.cmd?.kind === 'outcome').at(-1).cmd.filesTruncated, true);
  c.verifies();
});

test('T29d: a command that changes a protected path is recorded: the FAILED outcome carries the runner\'s file count and ms (not NO_FACTS), the host-run files it changed in the same command are noted, and a truncated list there is unknown too', async () => {
  built();
  const protectedRun = (more = {}) => async ({ folder, runtime }) => runtime.finishCommand(folder,
    { exit_code: 0, timed_out: false, stdout: '', stderr: '', duration_ms: 77, sandbox: {}, files_changed: { created: [join(folder, '.env'), join(folder, 'a.txt')], modified: [join(folder, 'package.json')], deleted: [], truncated: false, ...more } },
    { command: 'node', args: ['w.js'], why: 'a test' });
  const a = await fakeCommander(protectedRun());
  const r = await a.cmdr.command({ command: 'node', args: ['w.js'] });
  assert.match(String(r.refused), /protected file/, JSON.stringify(r));
  const o = a.outcome();
  assert.equal(o.state, 'FAILED');
  assert.equal(o.cmd.filesChanged, 3, 'the runner\'s count of changed files is recorded');
  assert.equal(o.cmd.ms, 77, 'and its time');
  assert.equal(o.cmd.filesTruncated, false);
  assert.deepEqual(a.cmdr.hostRunTouched(), ['package.json'], 'a package.json changed in the same command is not lost');
  assert.equal(a.cmdr.hostRunUnknown(), null);
  const b = await fakeCommander(protectedRun({ truncated: true }));
  await b.cmdr.command({ command: 'node', args: ['w.js'] });
  assert.equal(b.outcome().cmd.filesTruncated, true);
  assert.deepEqual(b.cmdr.hostRunUnknown(), { touched: 'unknown', reason: 'truncated' });
  // A failure with no runner answer at all still records nothing it does not know.
  const none = await fakeCommander(async () => { throw new Error('the sandbox did not run it'); });
  await none.cmdr.command({ command: 'node', args: ['w.js'] });
  assert.equal(none.outcome().cmd.filesChanged, 0);
  assert.equal(none.outcome().cmd.ms, 0);
});

test('T9h: an outcome with no ms is a malformed end: builderCommandsMatch refuses the run and says why (never a NaN), and the stamp limit is in the outcome', () => {
  built();
  const c = chain(); c.add(markLine()); c.add(startLine()); c.add(intentLine());
  const noMs = outcomeLine({}, { ms: undefined });
  c.add(noMs); c.add(endLine());
  const m = audit.builderCommandsMatch(c.lines);
  assert.equal(m.ok, false, JSON.stringify(m));
  assert.equal(Number.isNaN(m.runs[0].ms), false, 'the run total is a number');
  assert.ok(m.problems.some((p) => /outcome/.test(p) && /ms/.test(p) && !/NaN/.test(p)), JSON.stringify(m.problems));
  assert.equal(m.runs[0].complete, false, 'a run with a malformed outcome is not complete');
  // The good run still matches, and carries the stamp note and the truncation flag.
  const g = goodRun();
  assert.equal(audit.builderCommandsMatch(g.lines).ok, true);
  const o = JSON.parse(g.lines[3]);
  assert.equal(o.cmd.stamp, 'len+mtime+ctime+ino', 'a reader of the record knows what the runner\'s change stamp is');
  assert.equal(o.cmd.filesTruncated, false);
  assert.equal(g.verify().ok, true, JSON.stringify(g.verify()));
});


test('T30a: the builder look rows: a read or search inside the project is allowed by auto_builder_looks_inside; .env*, *.pem, *.key, id_rsa, a control root, a path outside, a link out, a glob are refused by auto_builder_looks_outside; builder:false is today\'s looks_act', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qs4-t30-')));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'qs4-t30h-')));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(home, '.scarloop'), { recursive: true });
  writeFileSync(join(root, 'README.md'), 'x');
  writeFileSync(join(root, 'src', 'a.js'), 'x');
  const protect = [join(home, '.scarloop')];
  const d = (kind, rawInput, builder = true) => client.acpPermissionDecision({ kind, mode: 'auto', title: 'Read', rawInput, root, protect, confine: true, builder });
  const inside = { rule: 'auto_builder_looks_inside', decision: 'allow' };
  const outside = { rule: 'auto_builder_looks_outside', decision: 'deny' };
  assert.deepEqual(d('read', { file_path: join(root, 'README.md') }), inside);
  assert.deepEqual(d('read', { file_path: 'src/a.js' }), inside, 'a relative path is read against the folder');
  assert.deepEqual(d('read', { path: root }), inside, 'LS of the folder');
  assert.deepEqual(d('search', { path: join(root, 'src') }), inside);
  for (const bad of [join(root, '.env'), join(root, '.env.local'), join(root, 'x.pem'), join(root, 'src', 'a.key'), join(root, 'id_rsa'), join(root, 'id_ed25519.pub'), join(root, 'k.p12'),
    join(home, '.scarloop', 'secret'), join(home, 'x'), '/etc/hosts', join(root, '..', 'x')]) {
    assert.deepEqual(d('read', { file_path: bad }), outside, 'refused: ' + bad);
  }
  assert.deepEqual(d('search', { path: root, glob: '**/.env*' }), outside, 'no glob');
  assert.deepEqual(d('read', {}), outside, 'a read that names no path');
  // a link out of the folder
  const outsideFile = join(home, 'out.txt');
  writeFileSync(outsideFile, 'x');
  symlinkSync(outsideFile, join(root, 'link.txt'));
  assert.deepEqual(d('read', { file_path: join(root, 'link.txt') }), outside, 'a link to a file outside is refused');
  // think stays as today; builder:false is today's row
  assert.deepEqual(d('think', {}), { rule: 'looks_act', decision: 'allow' });
  assert.deepEqual(d('read', { file_path: join(root, '.env') }, false), { rule: 'looks_act', decision: 'allow' }, 'builder:false is unchanged');
});

test('T30c: the credential files a package manager, a registry client or git keeps are not readable by looks: .npmrc, .netrc, .pypirc, .docker/config.json, .git-credentials, at the top and nested; their lookalikes are', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qs4-t30c-')));
  const d = (file_path) => client.acpPermissionDecision({ kind: 'read', mode: 'auto', title: 'Read', rawInput: { file_path }, root, protect: [], confine: true, builder: true });
  const inside = { rule: 'auto_builder_looks_inside', decision: 'allow' };
  const outside = { rule: 'auto_builder_looks_outside', decision: 'deny' };
  for (const name of ['.npmrc', '.netrc', '_netrc', '.pypirc', '.docker/config.json', '.git-credentials', 'apps/web/.npmrc', 'sub/.docker/config.json']) {
    assert.deepEqual(d(join(root, name)), outside, 'refused: ' + name);
  }
  for (const name of ['npmrc.md', '.dockerignore', 'docker/config.json', 'docs/netrc.txt', 'README.md']) {
    assert.deepEqual(d(join(root, name)), inside, 'allowed: ' + name);
  }
});

test('T30b: through a real builder run: an allowed read is one line, a read of `.env` or outside the folder is one signed DENIED line naming the row and counted in refusedBy; `grep -r` and `find` through scarloop_run never print the secret file and are looks (one cmd line of kind look each)', async (t) => {
  built();
  const c = await harness();
  t.after(() => c.done());
  c.put('.env', 'TOKEN=SHOULD_NEVER_BE_PRINTED\n');
  c.put('notes.txt', 'findme marker in notes\n');
  c.put('x.pem', 'SHOULD_NEVER_BE_PRINTED_PEM\n');
  const readAsk = (p) => ({ do: 'ask', kind: 'read', title: 'Read ' + p, rawInput: { file_path: p }, locations: [{ path: p }], complete: true });
  const run = await c.open({ steps: [readAsk(join(c.proj, 'notes.txt')), readAsk(join(c.proj, '.env')), readAsk(join(c.userHome, 'elsewhere.txt')), { do: 'pause', ms: 12_000 }, { do: 'say', text: 'done' }] });
  const g = await run.post({ command: 'grep', args: ['-rn', 'findme', '.'] });
  const f = await run.post({ command: 'find', args: ['.', '-name', '*.pem'] });
  const final = await run.runP;
  assert.equal(final.status, 200, JSON.stringify(final));
  assert.equal(JSON.stringify([g.body, f.body]).includes('SHOULD_NEVER_BE_PRINTED'), false, 'no secret file content through a look (D4a)');
  assert.match(g.body.shown, /findme marker in notes/, 'the project\'s own file is searched');
  assert.equal(final.body.permissions.refused, 2, JSON.stringify(final.body.permissions));
  assert.equal(final.body.permissions.refusedBy?.auto_builder_looks_outside, 2, JSON.stringify(final.body.permissions));
  const lines = c.audits();
  const reads = lines.filter((l) => l.tool === 'acp.read');
  const allowedReads = reads.filter((l) => l.decision === 'allow');
  const deniedReads = reads.filter((l) => l.state === 'DENIED');
  assert.ok(allowedReads.length >= 1, 'the allowed read is signed: ' + JSON.stringify(reads.map((l) => l.state)));
  assert.equal(deniedReads.length, 2, 'one signed DENIED line per refused read');
  assert.match(allowedReads[0].reason, /auto_builder_looks_inside/);
  for (const d of deniedReads) assert.match(d.reason, /auto_builder_looks_outside/);
  const looks = lines.filter((l) => l.tool === 'shell.run' && l.cmd?.kind === 'look');
  assert.equal(looks.length, 2, 'each grep and find is one look line');
  c.verifies();
});


test('T35: crash: the audit as a crash leaves it (the start line written, the command running, no pair, no end) verifies as a chain and builderCommandsMatch reports the run incomplete and the start unmatched; the finished run is matched', async (t) => {
  built();
  const c = await harness();
  t.after(() => c.done());
  c.put('sleep.js', "require('fs').writeFileSync('started.txt', 'x'); setTimeout(() => {}, 60000);\n");
  const run = await c.open();
  const posted = run.post({ command: 'node', args: ['sleep.js'] }).catch(() => null);
  assert.equal(await until(() => existsSync(join(c.proj, 'started.txt')), 10_000), true, 'the command is running');
  const crashed = c.audText(); // exactly what a kill -9 at this moment leaves on disk
  const v = audit.verifyAudit(crashed, c.h.publicKey);
  assert.equal(v.ok, true, 'the chain of a crashed audit verifies: ' + JSON.stringify(v));
  const lines = crashed.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.some((l) => l.tool === 'acp.builder_start'), true, 'the start line is on disk before the command runs');
  assert.equal(lines.some((l) => l.tool === 'acp.builder_end'), false);
  const m = audit.builderCommandsMatch(crashed);
  assert.equal(m.ok, false, 'a crashed run is never matched: ' + JSON.stringify(m));
  const r = m.runs.find((x) => x.rk === rkOf(c));
  assert.equal(r.complete, false);
  assert.equal(r.unmatchedStarts.length, 1);
  assert.equal(r.unmatchedStarts[0].cmdDigest, sha(audit.canonical({ command: 'node', args: ['sleep.js'] })));
  await run.end();
  await posted;
  assert.equal(await until(() => c.audits().some((l) => l.tool === 'acp.builder_end')), true);
  const after = audit.builderCommandsMatch(c.audText());
  assert.equal(after.ok, true, 'the same run, ended in order, is matched: ' + JSON.stringify(after));
  const last = c.audits().filter((l) => l.tool === 'shell.run' && l.cmd?.kind === 'outcome').at(-1);
  assert.ok(['FAILED', 'UNCERTAIN'].includes(last.state), 'a killed command has no observed exit: ' + last.state);
  assert.equal(last.cmd.exit, null);
  c.verifies();
});

// --- flag off / not a builder run ----------------------------------------------------------------------------------------

test('S4-off: with the flag off, and for a plain --auto run with it on, no line carries cmd and no acp.builder_* line is written; the result has no hostRunTouched; a builder request with the flag off is a 409 that runs nothing', async (t) => {
  for (const flag of ['false', 'true']) {
    const c = await harness({ env: { ACP_BUILDER_RUN_ENABLED: flag } });
    t.after(() => c.done());
    const before = c.audits().length;
    const plain = await harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'claude', mode: 'auto', prompt: script([{ do: 'say', text: 'hi' }]) }, () => {}, 60_000);
    assert.equal(plain.status, 200, JSON.stringify(plain));
    assert.equal('hostRunTouched' in plain.body, false);
    const lines = c.audits().slice(before);
    assert.equal(lines.some((l) => 'cmd' in l), false, 'no cmd on a plain run (flag ' + flag + ')');
    assert.equal(lines.some((l) => String(l.tool).startsWith('acp.builder_')), false);
    if (flag === 'false') {
      const refused = await harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'claude', mode: 'auto', builder: true, prompt: script([{ do: 'say', text: 'hi' }]) }, () => {}, 60_000);
      assert.equal(refused.status, 409, JSON.stringify(refused));
      assert.equal(c.audits().some((l) => l.tool === 'shell.run' || l.tool === 'acp.builder_start' || l.tool === 'acp.builder_end'), false, 'a refused builder run wrote no command line and no end');
    }
    if (existsSync(c.h.paths.audit)) c.verifies();
  }
});
