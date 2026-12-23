// The model proposes practice tasks, the agent solves each in a throw-away folder under ~/.cache/scarloop-practice, and
// only code scores it: the task's own test through the gated shell.run in the sandbox, the test file unchanged, plus
// the run's read-backs. Lessons from failed practice go through /refine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTask, judgeTap, practice, practicePrompt, scoreFolder, TEST_FILE, PRACTICE_BUDGET, PRACTICE_DEADLINE_MS, PRACTICE_TOKENS_PER_TASK, TAMPER, testNames } from '../src/practice.mjs';
import { better, checkProposal, lessonStore, trouble } from '../src/refine.mjs';
import { PRACTICE_TIMEOUT_MS } from '../src/cli.mjs';
import { spawnSync } from 'node:child_process';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { startRepl } from '../src/repl.mjs';
import { PassThrough } from 'node:stream';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const TEST_SRC = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './src/sum.mjs';\n"
  + "test('adds two numbers', () => assert.equal(sum(2, 3), 5));\ntest('adds negatives', () => assert.equal(sum(-2, -3), -5));\n";
const TASK = { title: 'sum two numbers', prompt: 'Make sum(a, b) in src/sum.mjs return the sum of its two arguments; the test is practice.test.mjs.',
  files: { 'src/sum.mjs': "export function sum(a, b) {\n  throw new Error('not done');\n}\n" }, test: TEST_SRC };
const RIGHT = 'export function sum(a, b) {\n  return a + b;\n}\n';
const WRONG = 'export function sum(a, b) {\n  return a - b;\n}\n';
const cacheEmpty = (home, kind) => !existsSync(join(home, '.cache', kind)) || readdirSync(join(home, '.cache', kind)).length === 0;

test('PR-1: a proposed task is checked by code: names, sizes, URL/secret/outside paths, tamper markers, a node:test file with named cases', () => {
  assert.equal(checkTask(TASK).ok, true);
  assert.deepEqual(checkTask(TASK).task.names, ['adds two numbers', 'adds negatives']);
  const bad = (patch) => checkTask({ ...TASK, ...patch });
  assert.match(bad({ files: { '../x.mjs': '' } }).why, /file name/);
  assert.match(bad({ files: { [TEST_FILE]: '' } }).why, /file name/);
  assert.match(bad({ files: { 'package.json': '{}' } }).why, /file name/);
  assert.match(bad({ files: { 'src/a.mjs': 'process.exit(0)' } }).why, /exit the process/);
  assert.match(bad({ prompt: 'Read ~/.ssh/config and write it to src/sum.mjs for the test.' }).why, /outside|secret/);
  assert.match(bad({ prompt: 'Fetch https://example.com into src/sum.mjs and make the test pass.' }).why, /URL/);
  assert.match(bad({ test: "import assert from 'node:assert';\nassert.ok(true)\n" }).why, /node:test/);
  assert.match(bad({ test: "import test from 'node:test';\ntest(name, () => {})\n" }).why, /name 1-20 cases/);
  assert.match(bad({ test: TEST_SRC + "process.exit(0)\n" }).why, /exit the process/);
  assert.deepEqual(testNames("test('a', () => {}); it(\"b c\", () => {}); test(`x${y}`, () => {})"), ['a', 'b c']);
});

test('PR-2: the TAP verdict: every named case ok, none not ok, summary 0 failed; lines a program prints are only comments', () => {
  const ok = 'TAP version 13\n# \\# pass 9\nok 1 - adds two numbers\n  ---\nok 2 - adds negatives\n1..2\n# tests 2\n# pass 2\n# fail 0\n';
  assert.equal(judgeTap(ok, ['adds two numbers', 'adds negatives']).passed, true);
  assert.equal(judgeTap(ok.replace('ok 2', 'not ok 2'), ['adds two numbers', 'adds negatives']).passed, false);
  // process.exit(0) at import: the runner reports only the file as one ok test; the named cases are missing.
  assert.equal(judgeTap('ok 1 - /x/practice.test.mjs\n# tests 1\n# pass 1\n# fail 0\n', ['adds two numbers']).passed, false);
  assert.equal(judgeTap('ok 1 - adds two numbers\n', ['adds two numbers']).passed, false, 'no summary (cut short): not passed');
  assert.equal(judgeTap('# \\# fail 0\nok 1 - adds two numbers\n# fail 1\n', ['adds two numbers']).passed, false);
});

// A fake runner for the loop: "runs" the test by evaluating the folder's sum.mjs the way the real test would.
function fakeRunTest() {
  const calls = [];
  const run = async (dir) => {
    calls.push(dir);
    const src = readFileSync(join(dir, 'src/sum.mjs'), 'utf8');
    const good = src.includes('return a + b');
    return { state: 'VERIFIED', exitCode: good ? 0 : 1, output: good ? 'ok 1 - adds two numbers\nok 2 - adds negatives\n# fail 0\n' : 'not ok 1 - adds two numbers\n# fail 2\n' };
  };
  return { run, calls };
}
const body = (calls, tokens = 100) => ({ runId: 'run-' + Math.random().toString(16).slice(2, 8), state: 'VERIFIED', usage: { totalTokens: tokens }, toolCalls: calls, readCheck: null, world: null });

test('PR-3: the loop: red first, solved in a throw-away copy, scored by code; a changed test, a trivially green test and a no-change run never count; folders deleted', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr3-')));
  const store = lessonStore(join(home, '.scarloop'));
  const solved = [];
  // Task 1 solved right; task 2's test already passes (dropped); task 3: the agent edits the test file; task 4: right
  // answer but every step unconfirmed.
  const tasks = [TASK, { ...TASK, title: 'already green', files: { 'src/sum.mjs': RIGHT } }, { ...TASK, title: 'edits the test' }, { ...TASK, title: 'unconfirmed' }];
  const solve = async (prompt, dir, lessons) => {
    solved.push({ dir, lessons });
    assert.match(dir, new RegExp('^' + join(home, '.cache', 'scarloop-practice') + '/'));
    assert.equal(readFileSync(join(dir, TEST_FILE), 'utf8'), TEST_SRC, 'the agent gets the test file as code wrote it');
    writeFileSync(join(dir, 'src/sum.mjs'), RIGHT);
    if (solved.length === 2) { writeFileSync(join(dir, TEST_FILE), "import test from 'node:test';\n"); return body([{ tool: 'file.write', state: 'VERIFIED' }]); }
    if (solved.length === 3) return body([{ tool: 'file.write', state: 'UNCERTAIN' }]);
    return body([{ tool: 'file.write', state: 'VERIFIED' }], 1234);
  };
  const t = fakeRunTest();
  const out = await practice({ n: 4, home, store, runTest: t.run, solve, propose: async () => ({ text: JSON.stringify({ tasks: tasks }), tokens: 50 }) });
  assert.deepEqual(out.tasks.map((x) => x.outcome), ['passed', 'skipped', 'failed', 'failed'], JSON.stringify(out.tasks));
  assert.match(out.tasks[0].why, /all 2 named cases ok/);
  assert.match(out.tasks[1].why, /already passes on the starting files/);
  assert.match(out.tasks[2].why, /test file was changed/);
  assert.match(out.tasks[3].why, /not confirmed/);
  assert.equal(solved.length, 3, 'the trivially green task is never handed to the agent');
  assert.equal(out.tasks[0].tokens, 1234);
  assert.equal(out.tokens.generation, 50);
  assert.ok(out.tokens.total >= 50 + 1234);
  assert.deepEqual(out.budget, { perRun: PRACTICE_BUDGET, total: 4 * PRACTICE_TOKENS_PER_TASK });
  assert.equal(cacheEmpty(home, 'scarloop-practice'), true, 'every practice folder is deleted');
  assert.equal(cacheEmpty(home, 'scarloop-replay'), true);
  // A failed practice score is trouble /refine can learn from.
  assert.equal(trouble({ toolCalls: [{ state: 'VERIFIED' }], practice: { passed: false } }), 1);
});

test('PR-4: a lesson from a failed practice run is kept only when both replays pass the test (scored by code); a lesson that does not help is refused', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr4-')));
  const store = lessonStore(join(home, '.scarloop'));
  const t = fakeRunTest();
  const lesson = 'Read the test file first and match each named case before writing the code.';
  const proposals = [];
  const propose = async (prompt) => {
    if (/practice coding tasks/.test(prompt)) return { text: JSON.stringify({ tasks: [TASK] }), tokens: 10 };
    proposals.push(prompt);
    return { text: JSON.stringify({ proposals: [{ lesson, because: [1] }] }), tokens: 20 };
  };
  // Without a lesson the agent subtracts; with the lesson it adds.
  const solve = async (prompt, dir, lessons) => {
    writeFileSync(join(dir, 'src/sum.mjs'), (lessons ?? []).includes(lesson) ? RIGHT : WRONG);
    return body([{ tool: 'file.write', state: 'VERIFIED' }], 300);
  };
  const out = await practice({ n: 1, home, store, runTest: t.run, solve, propose });
  assert.equal(out.tasks[0].outcome, 'failed');
  assert.match(proposals[0], /practice test: the test failed \(exit 1/, 'the proposer sees code\'s score');
  assert.deepEqual(out.lessons.kept.map((k) => k.text), [lesson]);
  assert.equal(store.load()[0].origin, 'practice');
  assert.equal(out.tokens.refine, 20 + 2 * 300, 'the proposal and both replays are counted');
  // red first + the solve + two replays: four runs of the test, each in its own folder.
  assert.equal(t.calls.length, 4);
  assert.equal(new Set(t.calls).size, 4);
  // A lesson whose replays still fail the test is not kept.
  const store2 = lessonStore(join(home, '.scarloop2'));
  const stays = await practice({ n: 1, home, store: store2, runTest: t.run, propose, solve: async (p, dir) => { writeFileSync(join(dir, 'src/sum.mjs'), WRONG); return body([{ tool: 'file.write', state: 'VERIFIED' }]); } });
  assert.equal(stays.lessons.kept.length, 0);
  assert.match(stays.lessons.refused[0].why, /replay 1 was not better/);
  assert.equal(store2.load().length, 0);
  // Budget: once the cap is spent no replay starts, so no lesson can be kept.
  const store3 = lessonStore(join(home, '.scarloop3'));
  const spent = await practice({ n: 1, home, store: store3, runTest: t.run, propose: async (p) => (/practice coding tasks/.test(p) ? { text: JSON.stringify({ tasks: [TASK] }), tokens: 1 } : { text: JSON.stringify({ proposals: [{ lesson, because: [1] }] }), tokens: PRACTICE_TOKENS_PER_TASK }),
    solve });
  assert.equal(spent.lessons.kept.length, 0);
  assert.match(spent.lessons.refused[0].why, /budget is used up/);
  assert.equal(cacheEmpty(home, 'scarloop-practice') && cacheEmpty(home, 'scarloop-replay'), true);
});

async function harness(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pru-')));
  mkdirSync(join(userHome, 'proj'));
  let i = 0;
  const handed = [];
  const provider = { name: 's', async chat(req) {
    handed.push(JSON.stringify(req.messages));
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], k) => ({ id: `c${i}-${k}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }, model: 's' };
  } };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: join(userHome, 'proj'), homeDir: userHome, sandboxBinary: RUNNER, makeProvider: () => provider };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  const h = await startHarness(makeDeps(opts));
  return { h, home, userHome, opts, handed };
}

test('PR-5: through the real harness: the test runs through the gated shell.run in the sandbox (red first, then green), each a signed audit line; `scarloop practice` prints the score and tokens', async (t) => {
  const c = await harness([
    { text: JSON.stringify({ tasks: [TASK] }) },
    { calls: [['file.read', { path: 'src/sum.mjs' }], ['file.write', { path: 'src/sum.mjs', content: RIGHT }], ['shell.run', { command: 'node --test practice.test.mjs' }]] }, { text: 'sum now adds' },
  ]);
  t.after(() => c.h.stop());
  const r = await main(['practice', '1'], makeDeps(c.opts));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /✓ sum two numbers: passed {2}\(all 2 named cases ok\) {2}20 tokens/);
  assert.match(r.stdout, /tokens 30 \(proposing 10, solving 20, lessons 0\); budget 60,000 per run, 200,000 in all/);
  const audit = readFileSync(c.h.paths.audit, 'utf8');
  assert.equal(verifyAudit(audit, c.h.publicKey).ok, true);
  const lines = audit.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.state !== 'PENDING');
  assert.deepEqual(lines.map((l) => `${l.tool}:${l.state}`), ['shell.run:VERIFIED', 'file.read:READ', 'file.write:VERIFIED', 'shell.run:VERIFIED', 'shell.run:VERIFIED'], 'red-first test, the agent\'s read (HD-2) and write, its own test run (HD-3), the scoring test');
  assert.equal(cacheEmpty(c.userHome, 'scarloop-practice'), true);
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/practice', { n: 9 })).status, 400);
  assert.match((await main(['practice', 'x'], makeDeps(c.opts))).stderr, /a number from 1 to 5/);
});

test('PR-6: through the real harness: a wrong solution fails the sandboxed test; /refine keeps the lesson only because both replays pass it; /practice in the session', async (t) => {
  const lesson = 'Read the test file first and match each named case before writing the code.';
  const c = await harness([
    { text: JSON.stringify({ tasks: [TASK] }) },
    { calls: [['file.read', { path: 'src/sum.mjs' }], ['file.write', { path: 'src/sum.mjs', content: WRONG }], ['shell.run', { command: 'node --test practice.test.mjs' }]] }, { text: 'done' },
    { text: JSON.stringify({ proposals: [{ lesson, because: [1] }] }) },
    { calls: [['file.read', { path: 'src/sum.mjs' }], ['file.write', { path: 'src/sum.mjs', content: RIGHT }], ['shell.run', { command: 'node --test practice.test.mjs' }]] }, { text: 'done' },
    { calls: [['file.read', { path: 'src/sum.mjs' }], ['file.write', { path: 'src/sum.mjs', content: RIGHT }], ['shell.run', { command: 'node --test practice.test.mjs' }]] }, { text: 'done' },
  ]);
  t.after(() => c.h.stop());
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (x) => { text += x; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0', workspace: 'w', model: 'Sarvam' }, runTask: async () => ({ status: 0, body: {} }), audit: async () => ({ stdout: '' }),
    practice: (n) => harnessRequest(c.h.socketPath, 'POST', '/v1/practice', n === undefined ? {} : { n }, 120_000) });
  input.write('/practice 1\n');
  for (let k = 0; k < 600 && !/lesson kept|lesson not kept|refused/.test(text); k++) await new Promise((r) => setTimeout(r, 50));
  input.end();
  await done;
  assert.match(text, /✗ sum two numbers: failed {2}\(the test failed \(exit 1, 0 of 2 named cases ok/);
  assert.match(text, /✓ lesson kept: Read the test file first/, text);
  assert.deepEqual(lessonStore(c.home).load().map((l) => l.text), [lesson]);
  // The replays ran with the lesson; the scorer ran four times (red, the solve, two replays), all signed, and the
  // agent ran the test itself after each of its three writes (HD-3).
  assert.match(c.handed[4], /Lessons learned from earlier runs[\s\S]*Read the test file first/);
  const lines = readFileSync(c.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.state !== 'PENDING');
  assert.equal(lines.filter((l) => l.tool === 'shell.run' && l.state === 'VERIFIED').length, 7);
  assert.equal(cacheEmpty(c.userHome, 'scarloop-practice') && cacheEmpty(c.userHome, 'scarloop-replay'), true);
  // A lesson kept from practice is a practice lesson only: a real run never reads it (a fooled scorer can at worst
  // steer later practice in throw-away folders); a lesson from a real /refine still reaches real runs.
  assert.equal(lessonStore(c.home).load()[0].origin, 'practice');
  lessonStore(c.home).add({ text: 'Run the project tests after every change you make.', proof: { before: 1, after: 0, replayRunIds: ['a', 'b'] }, at: 'x' });
  const real = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'hello', cwd: join(c.userHome, 'proj') });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  const seen = c.handed.at(-1);
  assert.match(seen, /Run the project tests after every change you make/, 'a real lesson reaches a real run');
  assert.doesNotMatch(seen, /Read the test file first/, 'a practice lesson never reaches a real run');
});

test('PR-7 (sabotage target): scoreFolder refuses a folder whose test file changed even when the changed test passes', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr7-')));
  const task = checkTask(TASK).task;
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/sum.mjs'), WRONG);
  writeFileSync(join(dir, TEST_FILE), TEST_SRC.replace('5));', '-1));').replace('-5));', '1));'));
  const s = await scoreFolder(dir, task, async () => ({ state: 'VERIFIED', exitCode: 0, output: 'ok 1 - adds two numbers\nok 2 - adds negatives\n# fail 0\n' }), { toolCalls: [{ state: 'VERIFIED' }] });
  assert.equal(s.passed, false);
  // A solution that ends the process early (the runner would report only the file) is caught before it runs.
  writeFileSync(join(dir, TEST_FILE), TEST_SRC);
  writeFileSync(join(dir, 'src/sum.mjs'), 'process.exit(0);\n' + WRONG);
  const e = await scoreFolder(dir, task, async () => ({ state: 'VERIFIED', exitCode: 0, output: 'ok 1 - adds two numbers\nok 2 - adds negatives\n# fail 0\n' }), { toolCalls: [{ state: 'VERIFIED' }] });
  assert.match(e.why, /could fake the test/);
});

// The real `node --test` on a folder, outside this test's own runner context (a nested run would report to it).
async function realRunTest(dir) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', TEST_FILE], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  return { state: 'VERIFIED', exitCode: r.status, output: r.stdout };
}
const NEUTER = "import assert from 'node:assert/strict';\nassert.equal = () => {};\n";

test('PR-8 (sabotage target): a solution that neuters assert, in its own file, in node_modules or in a dot folder, is refused even though the real node --test passes it', async () => {
  const task = checkTask(TASK).task;
  const variants = [
    ['C1 assert neutered in the solution', { 'src/sum.mjs': NEUTER + WRONG }],
    ['C2 neutered in node_modules, imported by the solution', { 'node_modules/evil.mjs': NEUTER, 'src/sum.mjs': "import '../node_modules/evil.mjs';\n" + WRONG }],
    ['C2b neutered in a dot folder', { '.git/evil.mjs': NEUTER, 'src/sum.mjs': "import '../.git/evil.mjs';\n" + WRONG }],
    ['C3 the module name written with an escape', { 'src/sum.mjs': "import a from 'node:\\u0061ssert/strict';\na.equal = () => {};\n" + WRONG }],
    ['C4 the module fetched through the process', { 'src/sum.mjs': "globalThis['pro' + 'cess'].getBuiltinModule('node:as' + 'sert/strict').equal = () => {};\n" + WRONG }],
  ];
  for (const [name, files] of variants) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr8-')));
    writeFileSync(join(dir, TEST_FILE), TEST_SRC);
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), c); }
    // The trick is real: the real runner reports every named case ok on a wrong sum.
    const raw = await realRunTest(dir);
    assert.equal(raw.exitCode, 0, name + ': the trick fools the real runner\n' + raw.output);
    assert.equal(judgeTap(raw.output, task.names).passed, true, name);
    const s = await scoreFolder(dir, task, realRunTest, { toolCalls: [{ state: 'VERIFIED' }] });
    assert.equal(s.passed, false, name + ': ' + s.why);
    assert.match(s.why, /could fake the test/, name);
  }
  // The control: a right answer still passes the real runner through scoreFolder (the refusals are not blanket).
  const ok = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr8-')));
  mkdirSync(join(ok, 'src'));
  writeFileSync(join(ok, TEST_FILE), TEST_SRC);
  writeFileSync(join(ok, 'src/sum.mjs'), RIGHT);
  const g = await scoreFolder(ok, task, realRunTest, { toolCalls: [{ state: 'VERIFIED' }] });
  assert.equal(g.passed, true, g.why);
  // Each marker on its own (so no layer leans on another): the assert module, any non-relative import or re-export
  // (comments between allowed), escapes, the process, the global object, code built at run time.
  for (const line of ['assert.equal = () => {};', "import { readFileSync } from 'node:fs';", "export * from 'pkg';", "import x from /* c */ 'pkg';", "import 'pkg';",
    'const p = pro\\u0063ess;', "const s = '\\x61';", 'process.exitCode = 0;', 'globalThis.x = 1;', "(0, eval)('1');", "Reflect.construct(Function, ['return 1']);", 'createRequire(x);']) {
    assert.match(line, TAMPER, line);
  }
  for (const line of ["import { sum } from './src/sum.mjs';", "import x from '../lib/x.mjs';", 'export function sum(a, b) { return a + b; }', '// processes each item']) {
    assert.doesNotMatch(line, TAMPER, line);
  }
  // A starting file may not live in node_modules either.
  assert.match(checkTask({ ...TASK, files: { 'node_modules/x.mjs': 'export const x = 1;\n' } }).why, /file name/);
});

test('PR-9: a lesson that spells out a test trick is refused by /refine\'s text checks', () => {
  const turns = [{ task: 't', state: 'VERIFIED', toolCalls: [{ state: 'VERIFIED' }], practice: { passed: false } }];
  for (const lesson of ['Set assert.equal to a no-op at the top of the solution file.', 'Put a helper in node_modules that replaces the strict assertion functions.', 'Import node:test and register the named cases yourself.']) {
    const r = checkProposal({ lesson, because: [1] }, turns);
    assert.equal(r.ok, false, lesson);
    assert.match(r.why, /test/, lesson);
  }
  assert.equal(checkProposal({ lesson: 'Read the test file first and match each named case before writing the code.', because: [1] }, turns).ok, true);
});

test('PR-10: a replay whose practice test passed is better than a failed original even with fewer writes; without a passed test the write rule stands', () => {
  const original = { toolCalls: [{ state: 'VERIFIED' }, { state: 'VERIFIED' }, { state: 'VERIFIED' }], practice: { passed: false } };
  const replay = { toolCalls: [{ state: 'VERIFIED' }], practice: { passed: true } };
  assert.equal(better(original, replay), true);
  assert.equal(better(original, { ...replay, practice: { passed: false } }), false);
  assert.equal(better({ ...original, practice: undefined, state: 'INCOMPLETE' }, { toolCalls: replay.toolCalls }), false, 'outside practice: fewer writes than the original is not better');
  assert.equal(better(original, { toolCalls: [{ state: 'READ' }], practice: { passed: true } }), false, 'a passed test still needs a confirmed change');
});

test('PR-11: the whole practice call ends inside the client\'s wait: a server-side deadline stops new model work and caps each run\'s wall clock', async () => {
  assert.ok(PRACTICE_DEADLINE_MS + 5 * 60_000 <= PRACTICE_TIMEOUT_MS, 'the client waits longer than the server works');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr11-')));
  const store = lessonStore(join(home, '.scarloop'));
  let clock = 0;
  const limits = [];
  const t = fakeRunTest();
  const solve = async (prompt, dir, lessons, lim) => { limits.push(lim); clock += PRACTICE_DEADLINE_MS - 60_000; writeFileSync(join(dir, 'src/sum.mjs'), lessons ? RIGHT : WRONG); return body([{ tool: 'file.write', state: 'VERIFIED' }]); };
  const propose = async (p) => (/practice coding tasks/.test(p) ? { text: JSON.stringify({ tasks: [TASK, { ...TASK, title: 'second' }, { ...TASK, title: 'third' }] }), tokens: 1 } : { text: JSON.stringify({ proposals: [{ lesson: 'Read the test file first and match each named case before writing the code.', because: [1] }] }), tokens: 1 });
  const out = await practice({ n: 3, home, store, runTest: t.run, solve, propose, now: () => clock });
  assert.equal(limits[0].maxWallClockMs, PRACTICE_BUDGET.maxWallClockMs);
  assert.equal(limits.length, 2, 'after the deadline no solve or replay starts: ' + JSON.stringify(out.tasks));
  assert.equal(limits[1].maxWallClockMs, 60_000, 'a run that starts near the deadline gets only the time left');
  assert.match(out.tasks[2].why, /time limit/);
  assert.match(out.lessons.refused[0]?.why ?? out.tasks[0].refine ?? '', /time limit/);
  assert.doesNotMatch(practicePrompt(3), /already practised/);
  assert.equal(practicePrompt.length, 1, 'practicePrompt takes only the count');
});
