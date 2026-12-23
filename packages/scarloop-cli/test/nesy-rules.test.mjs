// Keep proven rules. A helper rule the model wrote inside a PROVEN goal is counted; code keeps it for the project only
// when it was part of proven goals in two different runs, checks something observed, and is not true when nothing has
// been done. Later goals use a kept rule by name. Unit checks on the runtime, then the whole path through the real
// harness with a scripted model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { renderCompact, renderRun } from '../src/ui.mjs';
import { ruleStore } from '../src/rules.mjs';
import { improveLog } from '../src/improve-log.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-rules-')));

// One improve loop: a rule's held-out case is whether it holds at the end of a later proven run, on what code observed
// there and the project's files; these unit checks pass that run's facts as the harness does.
writeFileSync(join(ROOT, 'hello.txt'), 'hello world\n');
const WROTE = { ran: [], changed: [['hello.txt']], read: [] };
const TESTED = { ran: [['npm test', 0], ['node --test', 0]], changed: [], read: [] };
const GREETED = 'greeted :- file_contains("hello.txt", "hello world").';
const GOAL = GREETED + '\ndone :- greeted, changed("hello.txt").';

test('KR-1: a rule counts once per proven run and is kept only after two different proven runs', () => {
  let l = runtime.learnFromProvenRun({}, ROOT, 'run-1', GOAL, 1, WROTE);
  assert.deepEqual(l.kept, []);
  assert.equal(l.book[ROOT].candidates.length, 1);
  // The same run twice is still one run.
  l = runtime.learnFromProvenRun(l.book, ROOT, 'run-1', GOAL, 2, WROTE);
  assert.deepEqual(l.kept, []);
  l = runtime.learnFromProvenRun(l.book, ROOT, 'run-2', GOAL, 3, WROTE);
  assert.deepEqual(l.kept.map((k) => k.name), ['greeted']);
  assert.equal(l.book[ROOT].kept[0].source, 'greeted :- file_contains("hello.txt", "hello world").');
  assert.match(l.book[ROOT].kept[0].readBack, /greeted holds when file "hello.txt" contains "hello world"/);
  assert.equal(l.book[ROOT].candidates.length, 0);
});

test('KR-2: a rule is kept with everything it depends on, and a different definition is a different candidate', () => {
  const prog = 'tests_pass :- ran(C, 0), contains(C, "npm test").\nall_good :- tests_pass, not changed("package.json").\ndone :- all_good.';
  let l = runtime.learnFromProvenRun({}, ROOT, 'a', prog, 1, TESTED);
  l = runtime.learnFromProvenRun(l.book, ROOT, 'b', prog, 2, TESTED);
  const allGood = l.book[ROOT].kept.find((k) => k.name === 'all_good');
  assert.match(allGood.source, /tests_pass :- ran\(C, 0\), contains\(C, "npm test"\)\./);
  assert.match(allGood.source, /all_good :- tests_pass, not changed\("package.json"\)\./);
  // A different definition under a kept name waits as its own candidate; the kept one is unchanged.
  l = runtime.learnFromProvenRun(l.book, ROOT, 'c', 'tests_pass :- ran(C, 0), contains(C, "cargo test").\ndone :- tests_pass.', 3);
  assert.equal(l.book[ROOT].candidates.filter((c) => c.name === 'tests_pass').length, 1);
  assert.match(l.book[ROOT].kept.find((k) => k.name === 'tests_pass').source, /npm test/);
});

test('KR-3 (sabotage): rules that check nothing, or are true when nothing was done, are never kept', () => {
  // True on an empty run: "package.json was not changed" holds when nothing happened at all.
  const vacuous = 'untouched :- not changed("package.json").\ndone :- untouched, changed("a.txt").';
  let l = runtime.learnFromProvenRun({}, ROOT, 'r1', vacuous, 1);
  l = runtime.learnFromProvenRun(l.book, ROOT, 'r2', vacuous, 2);
  assert.deepEqual(l.kept, []);
  assert.deepEqual(l.book[ROOT].kept, [], 'P4: nothing is in the library, not only nothing kept in this run');
  assert.match(l.refused.find((r) => r.name === 'untouched').why, /true even when nothing has been done/);
  // A stated fact checks nothing the harness observes.
  const stated = 'wanted("a.txt").\ndone :- wanted(P), changed(P).';
  l = runtime.learnFromProvenRun({}, ROOT, 'r1', stated, 1);
  l = runtime.learnFromProvenRun(l.book, ROOT, 'r2', stated, 2);
  assert.match(l.refused.find((r) => r.name === 'wanted').why, /checks nothing the harness observes/);
  assert.deepEqual(l.kept, []);
  assert.deepEqual(l.book[ROOT].kept, [], 'P4: the stated fact never entered the library');
});

// Vacuity is measured against the project's STARTING state, not an empty world. A rule that was already true in the
// project before the agent acted checks nothing the agent did.
const hostOf = (dir) => ({
  exists: (p) => existsSync(join(dir, p)),
  fileContains: (p, text) => existsSync(join(dir, p)) && readFileSync(join(dir, p), 'utf8').includes(text),
});
const PRESENT = 'present :- file_contains("note.txt", "hello world").\ndone :- present, changed("a.txt").';
test('KR-3b (P4): a rule already true in the project before the agent acts is never kept (kept == [])', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-start-')));
  writeFileSync(join(dir, 'note.txt'), 'hello world\n'); // true before the agent does anything
  const start = hostOf(dir);
  let l = runtime.learnFromProvenRun({}, dir, 'r1', PRESENT, 1, WROTE, start);
  l = runtime.learnFromProvenRun(l.book, dir, 'r2', PRESENT, 2, WROTE, start);
  assert.deepEqual(l.kept, []);
  assert.deepEqual(l.book[dir].kept, [], 'the library is empty');
  assert.match(l.refused.find((r) => r.name === 'present').why, /before the agent acted/);
});

test('KR-3c (P4 control): the same rule is kept when the project did NOT have the text before the agent acted', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-start-')));
  const start = hostOf(realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-before-')))); // the project as it was: no note.txt
  writeFileSync(join(dir, 'note.txt'), 'hello world\n'); // the agent wrote it during the run
  let l = runtime.learnFromProvenRun({}, dir, 'r1', PRESENT, 1, WROTE, start);
  l = runtime.learnFromProvenRun(l.book, dir, 'r2', PRESENT, 2, WROTE, hostOf(dir));
  assert.deepEqual(l.kept.map((k) => k.name), ['present'], 'only the run it was first seen in measures the starting state');
});

test('KR-3d (P4): kept rules are admitted again when loaded: one that fails a check (vacuous, or never held out) is dropped', () => {
  const good = runtime.learnFromProvenRun(runtime.learnFromProvenRun({}, ROOT, 'a', GOAL, 1, WROTE).book, ROOT, 'b', GOAL, 2, WROTE).book;
  assert.deepEqual(runtime.keptRulesFor(good, ROOT).map((k) => k.name), ['greeted'], 'a sound kept rule is still offered');
  const entry = good[ROOT].kept[0];
  const withKept = (e) => ({ [ROOT]: { kept: [e], candidates: [] } });
  const vacuous = { ...entry, name: 'untouched', source: 'untouched :- not changed("package.json").' };
  assert.deepEqual(runtime.keptRulesFor(withKept(vacuous), ROOT), [], 'true on an empty run: dropped at load');
  assert.deepEqual(runtime.keptRulesFor(withKept({ ...entry, heldOut: [] }), ROOT), [], 'no held-out evidence: dropped at load');
  assert.deepEqual(runtime.keptRulesFor(withKept({ ...entry, provenRuns: ['a'] }), ROOT), [], 'one proven run: dropped at load');
});

test('KR-4: a goal can use a kept rule by name; the program\'s own definition wins', () => {
  const kept = runtime.learnFromProvenRun(runtime.learnFromProvenRun({}, ROOT, 'a', GOAL, 1, WROTE).book, ROOT, 'b', GOAL, 2, WROTE).book[ROOT].kept;
  const m = runtime.withKeptRules('done :- greeted, changed("hello.txt").', kept);
  assert.deepEqual(m.used, ['greeted']);
  assert.match(m.program, /kept rules used by this goal/);
  const own = runtime.withKeptRules('greeted :- changed("x").\ndone :- greeted.', kept);
  assert.deepEqual(own.used, []);
});

function scripted(script) {
  let i = 0;
  const requests = [];
  return {
    requests,
    provider: {
      name: 'scripted',
      async chat(request) {
        requests.push(JSON.stringify(request));
        const step = script[Math.min(i++, script.length - 1)];
        const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
        return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

test('KR-5: through the harness, a rule proven in two runs is kept, shown, stored 0600, and used by name in run 3', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const model = scripted([
    // run 1
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world\n' }]] },
    { text: 'Wrote hello.txt.' },
    // run 2
    { calls: [['goal.set', { program: GOAL }]] },
    { calls: [['file.read', { path: 'hello.txt' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world again\n' }]] },
    { text: 'Rewrote hello.txt.' },
    // run 3: uses the kept rule without defining it
    { calls: [['goal.set', { program: 'done :- greeted, changed("hello.txt").' }]] },
    { calls: [['file.read', { path: 'hello.txt' }]] },
    { calls: [['file.write', { path: 'hello.txt', content: 'hello world, third time\n' }]] },
    { text: 'Done again.' },
  ]);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  t.after(() => h.stop());
  const run = async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout);

  const r1 = await run('write hello world into hello.txt');
  assert.equal(r1.goal.status, 'proven');
  assert.deepEqual(r1.rules.kept, []);
  const r2 = await run('write hello world into hello.txt again');
  assert.equal(r2.goal.status, 'proven');
  assert.deepEqual(r2.rules.kept.map((k) => k.name), ['greeted']);
  assert.match(renderCompact(r2, { color: false }, { stepsShown: true, answerShown: true }), /rule kept for this project: greeted \(proven in 2 runs\)/);
  assert.match(renderRun(r2, 'x', { color: false }), /✓ kept: greeted/);

  const store = ruleStore(home);
  assert.equal(statSync(store.file).mode & 0o777, 0o600);
  assert.deepEqual(store.kept(realpathSync(project)).map((k) => k.name), ['greeted']);

  const before = model.requests.length;
  const r3 = await run('write hello world into hello.txt a third time');
  const firstOfRun3 = model.requests[before];
  assert.match(firstOfRun3, /<kept_rules>Rules kept from earlier PROVEN goals/);
  assert.match(firstOfRun3, /- greeted: greeted holds when file/);
  assert.equal(r3.goal.status, 'proven');
  assert.deepEqual(r3.goal.usedKept, ['greeted']);
  assert.match(r3.goal.readBack, /greeted holds \[kept rule\] when file "hello.txt" contains "hello world"/);
  // Proving it again counts as one more proven run of the kept rule.
  assert.equal(store.kept(realpathSync(project))[0].provenRuns.length, 3);
  // One improve loop: the rule's decision is in the one record with its held-out case (run 2).
  assert.ok(improveLog(home).recent().some((v) => v.kind === 'rule' && v.name === 'greeted' && v.kept && v.heldOut.passed === 1));
});

test('KR-5b (review M2): through the harness, a rule already true in the project before the first run is never kept', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'pre.txt'), 'hello world\n'); // true before the agent does anything
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const PRE = 'present :- file_contains("pre.txt", "hello world").\ndone :- present, changed("out.txt").';
  const model = scripted([
    { calls: [['goal.set', { program: PRE }]] }, { calls: [['file.write', { path: 'out.txt', content: 'one\n' }]] }, { text: 'Wrote out.txt.' },
    { calls: [['goal.set', { program: PRE }]] }, { calls: [['file.read', { path: 'out.txt' }]] },
    { calls: [['file.write', { path: 'out.txt', content: 'two\n' }]] }, { text: 'Rewrote out.txt.' },
  ]);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  t.after(() => h.stop());
  const run = async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout);
  const r1 = await run('write out.txt');
  assert.equal(r1.goal.status, 'proven');
  const r2 = await run('write out.txt again');
  assert.equal(r2.goal.status, 'proven', 'both runs were proven: only the rule is in question');
  assert.deepEqual(r2.rules.kept, [], JSON.stringify(r2.rules));
  assert.match(r2.rules.refused.find((x) => x.name === 'present')?.why ?? '', /before the agent acted/);
  assert.deepEqual(ruleStore(home).kept(realpathSync(project)), [], 'and nothing is in the library');
});

test('KR-6: a condition written inline in done (as the live model does) is mined, kept after two runs, and named by code', () => {
  // The live Sarvam runs of 2026-11-12 wrote no helper rules: the same condition sat inside done each time.
  const run1 = 'done :- file_contains("stats.js", "mean"), ran(C, 0), contains(C, "node --test").';
  const run2 = 'done :- file_contains("stats.js", "max"), ran(Cmd, 0), contains(Cmd, "node --test").';
  let l = runtime.learnFromProvenRun({}, ROOT, 'm1', run1, 1, TESTED);
  assert.deepEqual(l.kept, []);
  l = runtime.learnFromProvenRun(l.book, ROOT, 'm2', run2, 2, TESTED);
  assert.deepEqual(l.kept.map((k) => k.name), ['cond_ran_0_contains_node_test']);
  assert.equal(l.book[ROOT].kept[0].source, 'cond_ran_0_contains_node_test :- ran(V1, 0), contains(V1, "node --test").');
  // The task-specific parts (mean, max) differ, so they are never kept.
  assert.equal(l.book[ROOT].kept.length, 1);
  const m = runtime.withKeptRules('done :- file_contains("stats.js", "min"), cond_ran_0_contains_node_test.', l.book[ROOT].kept);
  assert.deepEqual(m.used, ['cond_ran_0_contains_node_test']);
});

test('KR-7 (one improve loop): a rule in two proven goals that did NOT hold in the later run is refused at the held-out stage', () => {
  // done is proven either way; in run 2 it was proven through the second rule, and greeted2 did not hold.
  const prog = 'greeted2 :- file_contains("hello.txt", "goodbye").\ndone :- greeted2.\ndone :- changed("hello.txt").';
  writeFileSync(join(ROOT, 'hello.txt'), 'hello world\n');
  let l = runtime.learnFromProvenRun({}, ROOT, 'h1', prog, 1, WROTE);
  l = runtime.learnFromProvenRun(l.book, ROOT, 'h2', prog, 2, WROTE);
  assert.deepEqual(l.kept, []);
  const v = l.verdicts.find((x) => x.name === 'greeted2');
  assert.equal(v.stage, 'held_out');
  assert.match(v.why, /held-out case h2 did not pass: greeted2 did not hold at the end of that run/);
  assert.equal(v.scorer, runtime.IMPROVE_SCORER_DIGEST.slice(0, 16));
  // With no facts recorded for the later run, nothing is kept either (fail closed).
  let m = runtime.learnFromProvenRun({}, ROOT, 'n1', GOAL, 1);
  m = runtime.learnFromProvenRun(m.book, ROOT, 'n2', GOAL, 2);
  assert.deepEqual(m.kept, []);
  assert.match(m.refused[0].why, /nothing observed was recorded for this run/);
});
