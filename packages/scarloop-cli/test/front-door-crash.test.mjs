// front door, part 6: kill -9 windows. A real harness runs in a CHILD process and kills itself with SIGKILL at a named
// point of the door (deps.frontDoorHooks.afterGoal | beforeReceipt | afterReceipt: see front-helpers.mjs). The parent
// then looks at what is on disk and restarts a harness on the same home. Local files must be crash-safe: the signed
// chain verifies, no half receipt, no answer for a refusal that was not recorded, nothing remembered that was not
// recorded, and a torn events line or a stale settings temp file never breaks the next request. Spec: doc 5.5 (receipt
// before answer), 7 (F11), 6 (I11, I13).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODE_GOAL, CODE_TASK, M1, M1_GOAL, doorSetup, fileKeychain, harnessStream, makeDeps, main, startHarness, until } from './front-helpers.mjs';

const CHILD = fileURLToPath(new URL('./fixtures/front-door-child.mjs', import.meta.url));
const TEMP_ROOT = fileURLToPath(new URL('./temp-root.mjs', import.meta.url));

/** Signs in (in this process, the keys in a folder both processes share), starts a child harness that SIGKILLs itself at `crashAt`, sends it `prompt`. */
async function runCrash(crashAt, { door, prompt, restartDoor }) {
  const keyDir = mkdtempSync(join(tmpdir(), 'scarloop-keys-'));
  const c = await doorSetup({ keychain: fileKeychain(keyDir), door: restartDoor ?? [M1_GOAL, M1_GOAL] });
  await c.stop();
  const cfg = { home: c.home, userHome: c.userHome, project: c.project, keyDir, crashAt, door };
  const child = spawn(process.execPath, ['--import', TEMP_ROOT, CHILD], { env: { ...process.env, FRONT_CHILD: JSON.stringify(cfg) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const closed = new Promise((res) => child.once('close', (code, signal) => res({ code, signal })));
  try {
    const ready = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d) => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); } } });
      child.once('close', () => reject(new Error('the child exited before it was ready: ' + err.slice(-500))));
      setTimeout(() => reject(new Error('the child never became ready: ' + err.slice(-500))), 20_000);
    });
    const r = await harnessStream(ready.socket, '/v1/agent-runs', { prompt, cwd: c.project, task: prompt }, () => {}, 20_000);
    const exit = await Promise.race([closed, new Promise((res) => setTimeout(() => res({ alive: true }), 3000))]);
    return { c, r, exit, err };
  } finally {
    child.kill('SIGKILL');
  }
}
const restarted = async (c) => { c.h = await startHarness(c.mk()); return c.h; };
const noAnswer = (r) => r.status === 0 || r.status === undefined;
function mustHaveCrashed(x, point) {
  assert.ok(!x.exit.alive, `the child did not die at ${point}: deps.frontDoorHooks.${point} is never called by the door (stderr: ${x.err.slice(-200)})`);
  assert.equal(x.exit.signal, 'SIGKILL', 'killed -9, not a clean exit');
  assert.ok(noAnswer(x.r), 'the client got no result: ' + JSON.stringify(x.r).slice(0, 200));
}

test('K1 I11 I13: kill -9 right after the goal is parsed leaves NOTHING: no signed line, no file read, no events line, no answer; the restarted harness scores the same message afresh', async (t) => {
  const x = await runCrash('afterGoal', { door: [M1_GOAL], prompt: M1 });
  t.after(() => x.c.stop().catch(() => {}));
  mustHaveCrashed(x, 'afterGoal');
  assert.deepEqual(x.c.doorLines(), [], 'no half receipt');
  assert.equal(x.c.fileReads().length, 0, 'nothing was read');
  assert.deepEqual(x.c.events(), [], 'no events line for a door that never settled');
  await restarted(x.c);
  const again = await x.c.stream(M1, { task: M1 });
  assert.equal(again.body.front?.verdict, 'cannot', 'the same message is scored again (the override memory died with the process, and no refusal was ever recorded)');
  assert.equal(x.c.doorLines().length, 1);
  assert.equal(x.c.verify().ok, true);
});

test('K2 I11 I13 S26 S28: kill -9 after the verdict but BEFORE the receipt: no signed line and no answer; the restart re-scores and writes exactly one line', async (t) => {
  const x = await runCrash('beforeReceipt', { door: [M1_GOAL], prompt: M1 });
  t.after(() => x.c.stop().catch(() => {}));
  mustHaveCrashed(x, 'beforeReceipt');
  assert.deepEqual(x.c.doorLines(), []);
  await restarted(x.c);
  const again = await x.c.stream(M1, { task: M1 });
  assert.equal(again.body.front?.verdict, 'cannot');
  assert.equal(x.c.doorLines().length, 1, 'exactly one signed line for the one answer that was delivered');
  assert.equal(x.c.verify().ok, true);
  assert.equal(x.c.verify().open, null, 'no open intent in the chain');
});

test('K3 I11 I13: kill -9 AFTER the receipt but before the answer: the signed line is durable and the chain verifies; the client got no answer; a re-send is scored again and signed again', async (t) => {
  const x = await runCrash('afterReceipt', { door: [M1_GOAL], prompt: M1 });
  t.after(() => x.c.stop().catch(() => {}));
  mustHaveCrashed(x, 'afterReceipt');
  const lines = x.c.doorLines();
  assert.equal(lines.length, 1, 'the receipt is durable');
  assert.equal(lines[0].tool, 'front.door');
  assert.equal(lines[0].state, 'DENIED');
  assert.equal(x.c.verify().ok, true, 'a kill -9 right after the append leaves a verifying chain');
  await restarted(x.c);
  const again = await x.c.stream(M1, { task: M1 });
  assert.equal(again.body.front?.verdict, 'cannot', 'the in-memory override was lost with the process: scored again, not "overruled" by a refusal nobody saw');
  assert.equal(x.c.doorLines().length, 2);
  assert.equal(x.c.verify().ok, true);
  assert.equal(x.c.verify().open, null);
});

test('K4 I2: kill -9 on a PLAN verdict (after the goal, before the run) leaves no instruction read and no run state; the restarted harness runs the task normally', async (t) => {
  const x = await runCrash('afterGoal', { door: [CODE_GOAL], prompt: CODE_TASK, restartDoor: [CODE_GOAL] });
  t.after(() => x.c.stop().catch(() => {}));
  mustHaveCrashed(x, 'afterGoal');
  assert.equal(x.c.fileReads().length, 0, 'the instruction files were not read');
  await restarted(x.c);
  const r = await x.c.stream(CODE_TASK, { task: CODE_TASK });
  assert.equal(r.body.front?.verdict, 'plan');
  assert.deepEqual([...r.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md']);
  assert.equal(x.c.verify().ok, true);
});

test('K5 F11: a torn last line in the events file (kill -9 mid-append) never breaks the next request: the new event starts a clean line, the reader skips the torn one', async (t) => {
  const c = await doorSetup({ door: [M1_GOAL, CODE_GOAL] });
  t.after(() => c.stop());
  mkdirSync(c.paths.dataDir, { recursive: true });
  writeFileSync(c.eventsFile, JSON.stringify({ at: 1, verdict: 'plan', why: null, tokens: 5, calls: 1 }) + '\n{"at":2,"verdict":"cann'); // no newline: a torn tail
  const r = await c.stream(M1, { task: M1 });
  assert.equal(r.body.front?.verdict, 'cannot', 'the request is unaffected by a torn events file');
  const ev = (await until(() => (c.events().filter((e) => !e.torn).length >= 2 ? c.events() : null))) ?? c.events();
  const good = ev.filter((e) => !e.torn);
  assert.equal(good.at(-1).verdict, 'cannot', 'the new event is its own parseable line (not glued to the torn text)');
  const stats = await main(['settings', 'front-door'], makeDeps(c.opts));
  assert.equal(stats.code, 0, stats.stderr);
  assert.match(stats.stdout, /cannot 1/);
  assert.match(stats.stdout, /plan 1/);
  assert.doesNotMatch(stats.stdout, /NaN|undefined/);
});

test('K6 I18: a settings temp file left by a kill -9 mid-save, and a settings.json that is garbage, never change the switch: the door stays on and the next save repairs the file', async (t) => {
  const c = await doorSetup({ frontDoor: 'bare', door: [M1_GOAL, M1_GOAL] });
  t.after(() => c.stop());
  writeFileSync(join(c.home, 'settings.json.99999.tmp'), '{"frontDoor":"of'); // the half-written copy a crash leaves behind
  const a = await c.post(M1);
  assert.equal(a.body.front?.verdict, 'cannot', 'a leftover temp file is ignored');
  writeFileSync(join(c.home, 'settings.json'), '{"frontDoor": "of'); // torn settings.json itself
  const b = await c.post(M1 + ' again');
  assert.equal(b.body.front?.verdict, 'cannot', 'an unparseable settings file means the default (on), never a crash');
  const off = await main(['settings', 'front-door', 'off'], makeDeps(c.opts));
  assert.equal(off.code, 0, off.stderr);
  assert.equal(JSON.parse(readFileSync(join(c.home, 'settings.json'), 'utf8')).frontDoor, 'off', 'the next save writes a whole file');
  void appendFileSync; void CODE_GOAL;
});
