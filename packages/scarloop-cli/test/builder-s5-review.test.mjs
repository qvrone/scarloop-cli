import './temp-root.mjs';
//   R1-1  builderCommandsMatch: an interrupted end is a closed pair; a live run with no end is still refused; a forged interrupted end
//         (its digest is another run's) is refused; a second end after an interrupted one is refused
//   R1-2  a run a kill cut off (a start with no end, on disk) is closed AT BOOT with a signed interrupted end: audit verify exits 0,
//         names the run as interrupted, and the chain still verifies (also when the kill left a command's intent with no outcome)
//   R1-3  builderFlagOn: only unset or exactly "true" is on; "" is off; the 409 says so in words, the value cut to 20 characters
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as audit from '../src/audit.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { builderRun, handback, startRig, toyFixture, until } from './a56-s5-core.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const RULE = audit.BUILDER_CMD_RULE;
const base = (rk, kind, more = {}) => ({ v: 1, rk, kind, builder: true, rule: RULE, ...more });
const facts = (rk, kind) => base(rk, kind, { row: 'B12', cwd: '.', cmdDigest: sha('c') });
const [RULE_ID, RULE_VER] = RULE.split('@');
const line = (tool, state, cmd, extra = {}) => ({ tool, state, decision: 'allow', ruleId: RULE_ID, ruleVersion: Number(RULE_VER), cmd, ...extra });
const mark = (rk) => line('acp.builder_run', 'READ', base(rk, 'run'));
const start = (rk) => { const cmd = facts(rk, 'start'); return line('acp.builder_start', 'READ', cmd, { actionDigest: audit.cmdActionDigest(cmd) }); };
const intent = (rk) => { const cmd = facts(rk, 'intent'); return line('shell.run', 'PENDING', cmd, { actionDigest: audit.cmdActionDigest(cmd) }); };
const outcome = (rk, ms = 7) => {
  const cmd = { ...facts(rk, 'outcome'), exit: 0, signal: null, timedOut: false, outTruncated: false, memEnforced: true, filesTruncated: false,
    stamp: audit.CHANGE_STAMP, ms, outBytes: 0, filesChanged: 0, shownDigest: null };
  return line('shell.run', 'VERIFIED', cmd, { actionDigest: audit.cmdActionDigest(cmd) });
};
const endDigest = (rk, interrupted) => sha(audit.canonical(interrupted ? { kind: 'builder_end', rk, interrupted: true } : { kind: 'builder_end', rk }));
const intEnd = (rk, o = {}) => line('acp.builder_end', 'READ', base(rk, 'end', { ran: 1, refused: 0, looks: 0, ms: 0, interrupted: true, ...o.cmd }), { actionDigest: endDigest(o.digestRk ?? rk, true) });
const okEnd = (rk, ms) => line('acp.builder_end', 'READ', base(rk, 'end', { ran: 1, refused: 0, looks: 0, ms }), { actionDigest: endDigest(rk, false) });

test('R1-1: an interrupted end closes a run the kill cut off (a start with no pair); a run with no end is still refused; a forged interrupted end and a second end are refused', () => {
  const rk = randomUUID();
  const cut = [mark(rk), start(rk)];
  const live = audit.builderCommandsMatch(cut);
  assert.equal(live.ok, false, 'no end: the run is incomplete while it may be live');
  assert.match(live.problems.join(';'), /no acp\.builder_end/);
  assert.equal(audit.cmdError(intEnd(rk).cmd), null, 'the interrupted end is a well-formed cmd');
  assert.notEqual(audit.cmdError({ ...intEnd(rk).cmd, interrupted: false }), null, 'interrupted is only ever true');
  const closed = audit.builderCommandsMatch([...cut, intEnd(rk)]);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.runs[0].complete, true);
  assert.equal(closed.runs[0].interrupted, true, 'the run is reported as interrupted');
  // The same end for a run whose pair did finish (the kill came between two commands): counts must still agree with the lines.
  const done = [mark(rk), start(rk), intent(rk), outcome(rk, 40)];
  assert.equal(audit.builderCommandsMatch([...done, intEnd(rk)]).ok, true, 'ms of an interrupted end is not checked (it is the elapsed time or 0)');
  const lying = audit.builderCommandsMatch([...done, intEnd(rk, { cmd: { ran: 5 } })]);
  assert.equal(lying.ok, false, 'an interrupted end still counts the commands: ran 5 is not 1');
  // forged: signed for another run key (its action digest is not this run's)
  const forged = audit.builderCommandsMatch([...cut, intEnd(rk, { digestRk: randomUUID() })]);
  assert.equal(forged.ok, false, 'a forged interrupted end is refused');
  assert.match(forged.problems.join(';'), /interrupted/);
  // a second end after an interrupted one, either kind
  assert.equal(audit.builderCommandsMatch([...cut, intEnd(rk), intEnd(rk)]).ok, false);
  assert.equal(audit.builderCommandsMatch([...done, intEnd(rk), okEnd(rk, 40)]).ok, false);
  // a normal run is unchanged
  assert.equal(audit.builderCommandsMatch([...done, okEnd(rk, 40)]).ok, true);
  // an interrupted end of a run key that has no mark is not a run
  assert.equal(audit.builderCommandsMatch([intEnd(randomUUID())]).ok, false);
});

async function killedRun(t, { drive }) {
  const rig = await startRig({ flag: undefined });
  t.after(() => rig.stop().catch(() => null));
  const toy = await toyFixture(rig);
  t.after(() => toy.close());
  writeFileSync(join(toy.app, 'sleep.cjs'), "require('fs').writeFileSync('started.txt', 'x'); setTimeout(() => {}, 60000);\n");
  let snap = null;
  await builderRun(rig, { cwd: toy.app, prompt: JSON.stringify([{ do: 'pause', ms: 60_000 }]), drive: async ({ post, cancel }) => {
    const p = drive ? post('node', ['sleep.cjs']).catch(() => null) : null;
    if (drive) await until(() => existsSync(join(toy.app, 'started.txt')), 15_000); else await until(() => rig.audits().some((l) => l.tool === 'acp.builder_run'), 15_000);
    // exactly what a kill -9 at this moment leaves on disk: the log and its head
    snap = { audit: readFileSync(rig.h.paths.audit), head: readFileSync(rig.h.paths.auditHead) };
    await cancel();
    await p;
  } });
  await rig.stop();
  writeFileSync(rig.h.paths.audit, snap.audit);
  writeFileSync(rig.h.paths.auditHead, snap.head);
  return { rig, killedLines: snap.audit.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

test('R1-2: a builder run killed with its command running (a start and an intent, no outcome, no end) is closed at the next boot: signed intent outcome, then an interrupted end; audit verify exits 0 and says interrupted', async (t) => {
  const { rig, killedLines } = await killedRun(t, { drive: true });
  assert.equal(killedLines.some((l) => l.tool === 'acp.builder_start'), true, 'the kill left a start');
  assert.equal(killedLines.some((l) => l.tool === 'acp.builder_end'), false, 'and no end');
  const before = await rig.verify();
  assert.notEqual(before.code, 0, 'before the boot the killed run is red (it is the permanent red this fix removes): ' + JSON.stringify(before));
  const h2 = await startHarness(rig.deps);
  t.after(() => h2.stop());
  const lines = readFileSync(h2.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const ends = lines.filter((l) => l.tool === 'acp.builder_end');
  assert.equal(ends.length, 1, 'one end written at boot');
  assert.equal(ends[0].cmd.interrupted, true);
  assert.equal(ends[0].cmd.rk, killedLines.find((l) => l.tool === 'acp.builder_run').cmd.rk, 'it closes THAT run key');
  assert.equal(ends[0].cmd.ran, 1);
  assert.equal(audit.verifyAudit(readFileSync(h2.paths.audit, 'utf8'), h2.publicKey).ok, true, 'the chain still verifies');
  const after = await rig.verify();
  assert.equal(after.code, 0, 'audit verify is green: ' + JSON.stringify(after));
  assert.match(after.stdout, /interrupted/, 'it says the run was interrupted: ' + after.stdout);
  assert.match(after.stdout, /builder commands: 1 run\(s\)/);
  // a second boot writes nothing more: the run is closed
  await h2.stop();
  const h3 = await startHarness(rig.deps);
  t.after(() => h3.stop());
  const again = readFileSync(h3.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.tool === 'acp.builder_end');
  assert.equal(again.length, 1, 'closing is once: a closed run is not closed again');
});

test('R1-2b: a run killed right after its mark (no command yet) is closed at boot the same way, with ran 0', async (t) => {
  const { rig, killedLines } = await killedRun(t, { drive: false });
  assert.equal(killedLines.some((l) => l.tool === 'acp.builder_start'), false);
  const h2 = await startHarness(rig.deps);
  t.after(() => h2.stop());
  const after = await rig.verify();
  assert.equal(after.code, 0, JSON.stringify(after));
  assert.match(after.stdout, /interrupted/);
});

test('R1-3: only unset or exactly "true" turns builder mode on; "" is off (a blank .env line does not open the door); the 409 says why in words, the value cut to 20 characters', async (t) => {
  assert.equal(typeof handback.builderFlagOn, 'function', 'builderFlagOn is not built');
  for (const [v, on] of [[undefined, true], ['true', true], ['', false], [' ', false], ['false', false], ['TRUE', false]]) assert.equal(handback.builderFlagOn({ ACP_BUILDER_RUN_ENABLED: v }), on, 'value ' + JSON.stringify(v));
  for (const [flag, shown] of [['', "''"], ['0', "'0'"], ['a b '.repeat(10), "'" + 'a b '.repeat(5) + "…'"]]) {
    const rig = await startRig({ flag });
    try {
      const r = await harnessStream(rig.h.socketPath, '/v1/acp-runs', { cwd: rig.proj, agent: 'claude', mode: 'auto', builder: true, prompt: JSON.stringify([{ do: 'say', text: 'hi' }]) }, () => {}, 60_000);
      assert.equal(r.status, 409, 'flag ' + JSON.stringify(flag));
      assert.equal(r.body.code, 'BUILDER_FLAG_OFF');
      assert.ok(r.body.error.includes('builder mode is on only when ACP_BUILDER_RUN_ENABLED is unset or exactly true; it is set to ' + shown), r.body.error);
    } finally { await rig.stop(); }
  }
  const hidden = await handback.flagValueWords?.('sk-ant-api03-' + 'a'.repeat(30));
  assert.ok(typeof hidden === 'string' && !hidden.includes('sk-ant'), 'a value that looks like a key is masked: ' + hidden);
  void t;
});
