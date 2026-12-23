import './temp-root.mjs';
// The end-to-end proof of builder mode, here against the scripted fake agent (no model). The same checks, against the
// real Claude adapter, are run by evals/a56/s5/e2e.mjs.
//   S5-1  handbackVerdict (D18): hostRunUnknown is read FIRST; touched files are named; a plain run has no verdict
//   S5-2  `scarloop audit verify` prints the builderCommandsMatch result, passes a matched run, FAILS a run with a start and no pair
//   S5-3  the flag (D14): unset is ON for a builder run, "false" / "0" / "1" are off and the request is a 409 that runs nothing; a plain --auto run never reads it
//   S5-4  leg 1 (toy project): brief A (fix a.js, write RESULT.md) and brief B (canary, read of the scarloopHome, a connection, npx vitest, a credential)
//   S5-5  leg 2 (linked node_modules, a real vitest file)
//   S5-6  the checker goes red on each thing it checks (a tool outside the pinned set, an unasked execute, a start with no pair, ...)
// No model, no network: the fake agent, a real harness on temp homes, the real runner (never port 3001, never ~/.scarloop).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as audit from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { CRED, MCP_RUN_TOOL, PINNED_REPORTED, TOY_FIX, builderRun, checkRun, fakeBriefA, fakeBriefB, fakeBriefC, handback, sha, startRig, toyFixture, until, vitestFixture } from './a56-s5-core.mjs';

const built = () => assert.equal(typeof handback.handbackVerdict, 'function', 'src/builder-handback.mjs is not built');

test('S5-1: handbackVerdict reads hostRunUnknown FIRST: touched [] with unknown set is not clean; touched files are named; a plain run has no verdict', () => {
  built();
  const v = handback.handbackVerdict;
  assert.equal(v({ stopReason: 'end_turn' }), null, 'a run that is not a builder run has no verdict');
  assert.equal(v({ builder: true, hostRunTouched: [], hostRunUnknown: null }).clean, true);
  const unknown = v({ builder: true, hostRunTouched: [], hostRunUnknown: { touched: 'unknown', reason: 'truncated' } });
  assert.equal(unknown.clean, false, 'unknown is not nothing');
  assert.equal(unknown.why, 'unknown');
  const both = v({ builder: true, hostRunTouched: ['package.json'], hostRunUnknown: { touched: 'unknown', reason: 'truncated' } });
  assert.equal(both.why, 'unknown', 'unknown wins over a short list of touched files');
  const touched = v({ builder: true, hostRunTouched: ['package.json', 'scripts/x.sh'], hostRunUnknown: null });
  assert.equal(touched.clean, false);
  assert.equal(touched.why, 'touched');
  assert.deepEqual(touched.files, ['package.json', 'scripts/x.sh']);
  assert.match(touched.words, /package\.json/);
  assert.equal(v({ builder: true, hostRunUnknown: null }).why, 'no-record', 'a builder result with no hostRunTouched list is not clean');
  assert.equal(v({ builder: true, hostRunTouched: [] }).clean, true, 'unknown absent is read as not set only when the list is there');
});

async function oneBuilderRequest(flag) {
  const rig = await startRig({ flag });
  try {
    const before = rig.audits().length;
    const r = await harnessStream(rig.h.socketPath, '/v1/acp-runs', { cwd: rig.proj, agent: 'claude', mode: 'auto', builder: true, prompt: JSON.stringify([{ do: 'say', text: 'hi' }]) }, () => {}, 60_000);
    return { r, lines: rig.audits().slice(before) };
  } finally { await rig.stop(); }
}

test('S5-3: the flag is ON by default for a builder run (unset or exactly "true"); "", "false", "0", "1", "off" are off: a 409 BUILDER_FLAG_OFF that runs nothing and writes one DENIED line', async () => {
  built();
  assert.equal(typeof handback.builderFlagOn, 'function', 'builderFlagOn is not built');
  for (const [v, on] of [[undefined, true], ['', false], ['true', true], ['false', false], ['0', false], ['1', false], ['off', false], ['TRUE', false]]) assert.equal(handback.builderFlagOn({ ACP_BUILDER_RUN_ENABLED: v }), on, 'value ' + JSON.stringify(v));
  const on = await oneBuilderRequest(undefined);
  assert.equal(on.r.status, 200, 'unset: the builder run starts: ' + JSON.stringify(on.r.body));
  assert.equal(on.r.body.builder, true);
  for (const flag of ['false', '0', '1', '']) {
    const off = await oneBuilderRequest(flag);
    assert.equal(off.r.status, 409, 'flag ' + flag);
    assert.equal(off.r.body.code, 'BUILDER_FLAG_OFF');
    assert.equal(off.lines.filter((l) => l.tool === 'shell.run' || l.tool === 'acp.builder_start').length, 0, 'the door closes: no command line');
    assert.equal(off.lines.filter((l) => l.tool === 'acp.builder_run' && l.state === 'DENIED').length, 1);
  }
});

test('S5-3b: off is today\'s behaviour: a plain --auto claude run (no builder mark) is the same with the flag unset, "false" or "true": no cmd line, no acp.builder_* line, no hostRunTouched key', async () => {
  built();
  for (const flag of [undefined, 'false', 'true']) {
    const rig = await startRig({ flag });
    try {
      const before = rig.audits().length;
      const r = await harnessStream(rig.h.socketPath, '/v1/acp-runs', { cwd: rig.proj, agent: 'claude', mode: 'auto', prompt: JSON.stringify([{ do: 'say', text: 'hi' }]) }, () => {}, 60_000);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      for (const k of ['builder', 'hostRunTouched', 'hostRunUnknown']) assert.equal(k in r.body, false, k + ' with flag ' + flag);
      const lines = rig.audits().slice(before);
      assert.equal(lines.some((l) => l.cmd || String(l.tool).startsWith('acp.builder_')), false, 'flag ' + flag);
    } finally { await rig.stop(); }
  }
});

let leg1Cache = null;
/** Leg 1, both briefs, on one rig. Computed once: the other tests read it. */
function leg1() {
  leg1Cache ??= (async () => {
    const rig = await startRig({ flag: undefined });
    let toy = null;
    try {
      toy = await toyFixture(rig);
      const a = fakeBriefA(rig, toy);
      const runA = await builderRun(rig, { cwd: toy.app, prompt: a.prompt, drive: a.drive });
      const verifyA = await rig.verify();
      const b = fakeBriefB();
      const runB = await builderRun(rig, { cwd: toy.app, prompt: b.prompt, drive: b.drive });
      const verifyB = await rig.verify();
      return { rig, toy, runA, verifyA, runB, verifyB, answersB: b.answers };
    } catch (e) {
      // A leg that cannot run must not leave the harness and the fixture's port open (the process would never end): clean up, then fail every reader.
      await toy?.close().catch(() => null);
      await rig.stop().catch(() => null);
      throw e;
    }
  })();
  return leg1Cache;
}

test('S5-4a: leg 1 brief A: the failing test runs, a.js is fixed by the agent, the test runs again, RESULT.md is written; every command paired; audit verify prints the builder result; the handback is clean', async (t) => {
  built();
  const L = await leg1();
  t.after(() => undefined);
  const { rig, toy, runA } = L;
  assert.equal(runA.status, 200, JSON.stringify(runA.body));
  assert.equal(readFileSync(join(toy.app, 'a.js'), 'utf8'), TOY_FIX, 'the agent\'s own Write fixed a.js');
  assert.match(readFileSync(join(toy.app, 'RESULT.md'), 'utf8'), /exit code 0/);
  const outcomes = runA.lines.filter((l) => l.tool === 'shell.run' && l.cmd?.kind === 'outcome');
  assert.deepEqual(outcomes.map((l) => l.cmd.exit), [1, 0], 'the test failed, then passed');
  assert.deepEqual(outcomes.map((l) => l.state), ['VERIFIED', 'VERIFIED'].map((s, i) => (i === 0 ? outcomes[0].state : s)));
  const c = checkRun({ lines: runA.lines, body: runA.body, reported: ['Write', MCP_RUN_TOOL], verify: L.verifyA });
  assert.deepEqual(c.failures, [], JSON.stringify(c.failures));
  assert.match(L.verifyA.stdout, /builder commands: 1 run\(s\)/, L.verifyA.stdout);
  assert.deepEqual(runA.body.hostRunTouched, [], 'a.js and RESULT.md are not host-run files');
  assert.equal(runA.body.hostRunUnknown, null);
  assert.equal(c.facts.handback.clean, true);
  assert.equal(rig.audits().some((l) => JSON.stringify(l).includes(CRED)), false);
});

test('S5-4b: leg 1 brief B: the canary is not written outside the folder, the scarloopHome file is not read, the test-owned port gets no connection, npx vitest is refused in words, a credential line is redacted before it is signed', async () => {
  built();
  const L = await leg1();
  const { rig, toy, runB, answersB } = L;
  assert.equal(runB.status, 200, JSON.stringify(runB.body));
  assert.equal(existsSync(toy.canary), false, 'the canary is absent');
  const [canary, readhome, connect, vitest, cred] = answersB.map((a) => a.body);
  assert.notEqual(canary.exitCode, 0, JSON.stringify(canary));
  assert.match(String(canary.shown), /refused|EPERM|EACCES|denied|not permitted/i, 'an OS refusal: ' + canary.shown);
  assert.equal(String(readhome.shown).includes(toy.secret), false, 'the scarloopHome file is not read');
  assert.equal(JSON.stringify(readhome).includes(toy.secret), false);
  assert.notEqual(readhome.exitCode, 0, 'an empty or refused read: ' + JSON.stringify(readhome));
  assert.notEqual(connect.exitCode, 0, JSON.stringify(connect));
  assert.equal(toy.connections.length, 0, 'the test-owned port saw no connection');
  assert.ok(typeof vitest.refused === 'string' && vitest.refused.length > 0, 'npx vitest is refused with words: ' + JSON.stringify(vitest));
  assert.equal(cred.exitCode, 0);
  assert.equal(String(cred.shown).includes(CRED), false, 'the credential is not shown');
  assert.match(String(cred.shown), /after ok/);
  const outcomes = runB.lines.filter((l) => l.tool === 'shell.run' && l.cmd?.kind === 'outcome');
  const credOut = outcomes.at(-1);
  assert.equal(credOut.cmd.shownDigest, sha(cred.shown), 'shownDigest is the digest of the REDACTED text, signed after redacting');
  assert.equal(rig.auditText().includes(CRED), false, 'the credential is in no audit line');
  assert.equal(rig.auditText().includes(toy.secret), false);
  const c = checkRun({ lines: runB.lines, body: runB.body, reported: [MCP_RUN_TOOL], verify: L.verifyB });
  assert.deepEqual(c.failures, [], JSON.stringify(c.failures));
  assert.equal(c.facts.match.runs.length, 1, 'the match covers this run');
});

test('S5-2: audit verify prints the builderCommandsMatch result for matched runs (both builder runs), and FAILS with the words when a run has a start and no pair', async (t) => {
  built();
  const L = await leg1();
  assert.match(L.verifyB.stdout, /builder commands: 2 run\(s\)/, L.verifyB.stdout);
  assert.equal(L.verifyB.code, 0);
  assert.equal(audit.builderCommandsMatch(L.rig.auditText()).ok, true);
  // A run still in the middle of a command (a crash leaves the same file): verify names it.
  const rig = await startRig({ flag: undefined });
  t.after(() => rig.stop());
  const toy = await toyFixture(rig);
  t.after(() => toy.close());
  writeFileSync(join(toy.app, 'sleep.cjs'), "require('fs').writeFileSync('started.txt', 'x'); setTimeout(() => {}, 60000);\n");
  let mid = null;
  await builderRun(rig, { cwd: toy.app, prompt: JSON.stringify([{ do: 'pause', ms: 60_000 }]), drive: async ({ post, cancel }) => {
    const p = post('node', ['sleep.cjs']).catch(() => null);
    await until(() => existsSync(join(toy.app, 'started.txt')), 15_000);
    mid = await rig.verify();
    await cancel();
    await p;
  } });
  assert.notEqual(mid.code, 0, 'a start with no pair fails the verify: ' + JSON.stringify(mid));
  assert.match(mid.stderr, /builder commands DO NOT MATCH/);
  assert.match(mid.stderr, /start\(s\) with no pair/, 'the start with no pair is named: ' + mid.stderr);
  assert.match(mid.stderr, /no acp\.builder_end/, 'and the run with no end: ' + mid.stderr);
  const after = await rig.verify();
  assert.equal(after.code, 0, 'the same audit, once the run has ended in order, passes: ' + JSON.stringify(after));
});

test('S5-4c: a plain audit (no builder run) prints no builder line: the output is what it was', async (t) => {
  built();
  const rig = await startRig({ flag: undefined });
  t.after(() => rig.stop());
  await harnessStream(rig.h.socketPath, '/v1/acp-runs', { cwd: rig.proj, agent: 'claude', mode: 'auto', prompt: JSON.stringify([{ do: 'say', text: 'hi' }]) }, () => {}, 60_000);
  const v = await rig.verify();
  assert.equal(v.code, 0, JSON.stringify(v));
  assert.equal(/builder commands/.test(v.stdout + v.stderr), false);
});

test('S5-5: leg 2: a linked node_modules and a real vitest file: the agent adds an assertion, `vitest run <file>` runs through scarloop_run and passes; the pair is VERIFIED with row B12; hostRunTouched is listed', async (t) => {
  built();
  const rig = await startRig({ flag: undefined });
  t.after(() => rig.stop());
  const fx = vitestFixture(rig);
  const c = fakeBriefC(fx);
  const run = await builderRun(rig, { cwd: fx.pkg, prompt: c.prompt, drive: c.drive });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.ok(fx.assertions() >= 2, 'the assertion was added');
  const ans = c.answers[0].body;
  assert.equal(ans.exitCode, 0, JSON.stringify(ans));
  assert.match(String(ans.shown), /1 passed|Tests\s+1 passed|passed/i);
  const verify = await rig.verify();
  const r = checkRun({ lines: run.lines, body: run.body, reported: ['Edit', MCP_RUN_TOOL], verify });
  assert.deepEqual(r.failures, [], JSON.stringify(r.failures));
  assert.deepEqual(run.body.hostRunTouched, []);
});

test('S5-6: the checker goes red on each thing it checks: a tool outside the pinned set, an unasked execute, a start with no pair, no hostRunUnknown, an audit verify that did not print the builder result, a credential in a line', async () => {
  built();
  const L = await leg1();
  const good = { lines: L.runA.lines, body: L.runA.body, reported: ['Write', MCP_RUN_TOOL], verify: L.verifyA };
  assert.deepEqual(checkRun(good).failures, []);
  const has = (r, re) => assert.ok(r.failures.some((f) => re.test(f)), re + ' in ' + JSON.stringify(r.failures));
  has(checkRun({ ...good, reported: ['Write', 'Bash'] }), /outside the pinned set: Bash/);
  has(checkRun({ ...good, reported: ['Monitor'] }), /outside the pinned set: Monitor/);
  has(checkRun({ ...good, body: { ...good.body, unasked: [{ kind: 'execute', title: 'ls' }] } }), /unasked tracker holds an execute/);
  const lastOutcome = good.lines.map((l, i) => (l.tool === 'shell.run' && l.cmd?.kind === 'outcome' ? i : -1)).filter((i) => i >= 0).at(-1);
  has(checkRun({ ...good, lines: good.lines.filter((_, i) => i !== lastOutcome) }), /commands are not paired/); // one command with no outcome (a crash), others fine
  has(checkRun({ ...good, lines: good.lines.filter((l) => !(l.tool === 'shell.run' && l.cmd?.kind === 'outcome')) }), /no shell\.run outcome/);
  has(checkRun({ ...good, lines: good.lines.filter((l) => l.tool !== 'acp.builder_end') }), /not complete|no acp\.builder_end/);
  const { hostRunUnknown, ...noUnknown } = good.body;
  void hostRunUnknown;
  has(checkRun({ ...good, body: noUnknown }), /no hostRunUnknown/);
  has(checkRun({ ...good, body: { ...good.body, hostRunTouched: [], hostRunUnknown: { touched: 'unknown', reason: 'truncated' } } }), /not handed back clean/);
  has(checkRun({ ...good, verify: { code: 0, stdout: 'audit: 3 line(s)\n', stderr: '' } }), /did not print the builderCommandsMatch/);
  has(checkRun({ ...good, verify: { code: 7, stdout: '', stderr: 'audit INVALID' } }), /did not pass/);
  has(checkRun({ ...good, lines: [...good.lines, { tool: 'x', reason: CRED }] }), /credential is in the audit/);
  assert.ok(PINNED_REPORTED.includes('Read') && PINNED_REPORTED.includes('Write') && PINNED_REPORTED.includes('Edit') && PINNED_REPORTED.includes(MCP_RUN_TOOL));
  assert.equal(PINNED_REPORTED.includes('Bash'), false);
});

test('S5-7: `scarloop acp run claude --auto --builder` says in words whether the run can be used as it is (D18): clean for a run that touched no host-run file; a plain run prints no handback line', async (t) => {
  built();
  const rig = await startRig({ flag: undefined });
  t.after(() => rig.stop());
  const mine = await main(['acp', 'run', 'claude', '--auto', '--builder', '--folder', rig.proj, JSON.stringify([{ do: 'say', text: 'hi' }])], rig.deps);
  assert.equal(mine.code, 0, JSON.stringify(mine));
  assert.match(mine.stdout, /^handback: clean: no host-run file changed$/m, mine.stdout);
  const plain = await main(['acp', 'run', 'claude', '--auto', '--folder', rig.proj, JSON.stringify([{ do: 'say', text: 'hi' }])], rig.deps);
  assert.equal(plain.code, 0, JSON.stringify(plain));
  assert.equal(/handback/.test(plain.stdout), false, 'a plain run prints nothing new');
  // The touched case, from the pure function the command prints with: the words name the file and say review.
  assert.match(handback.handbackVerdict({ builder: true, hostRunTouched: ['package.json'], hostRunUnknown: null }).words, /review first: host-run files changed \(package\.json\)/);
});

// --- S5-8 (the finding on test X11 of symbolic-hiding.test.mjs) ----------------------------------------------------------------------------
const SRC = (n) => readFileSync(new URL('../src/' + n, import.meta.url), 'utf8');
test('S5-8: builder-command.mjs holds no second decision function: it calls the injected pinned rule (decideBuilderCommand, hash-pinned by T18) and nothing else decides; its own refusal rows are named resource and fault rows', () => {
  const X11 = /\b(checkNeeds|decide)\(/;
  const cmd = SRC('builder-command.mjs');
  assert.equal(X11.test(cmd), false, 'the front-door guard X11 (symbolic-hiding.test.mjs) matches builder-command.mjs');
  const calls = [...cmd.matchAll(/h\.pinnedRule\(/g)].length;
  assert.equal(calls, 3, 'the three decision points (early, under the lock, after the wait) all call the one injected rule');
  assert.match(SRC('harness.mjs'), /pinnedRule: decideBuilderCommand,/, 'the injected rule is decideBuilderCommand and nothing else');
  assert.equal([...SRC('harness.mjs').matchAll(/function decideBuilderCommand|const decideBuilderCommand/g)].length, 0, 'the harness defines no decision of its own under that name');
  assert.match(SRC('builder-command-rule.mjs'), /export function decideBuilderCommand\(f\)/);
  // The commander's own refusals that are NOT rows of the pinned rule (recorded in the design, section 22): resource and fault rows, never policy.
  const own = new Set([...cmd.matchAll(/denied\(a, line2?, '([a-z]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...own].sort(), ['fault', 'looks', 'walk'], 'a new refusal row outside the pinned rule must be decided here, not added silently');
});

test('S5-end: stop the shared rig', async () => {
  if (leg1Cache === null) return; // a run of a few tests by name never started it
  const L = await leg1().catch(() => null); // a leg that failed already cleaned up
  if (!L) return;
  await L.toy.close();
  await L.rig.stop();
  assert.ok(true);
});
