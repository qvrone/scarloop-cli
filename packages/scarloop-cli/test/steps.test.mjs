// `scarloop steps` and `/steps` (the symbolic reasoner wired to the CLI, plan only). Real: the CLI command and REPL, the bundled
// reasoner (dist/steps.mjs, built by `npm run build`), the folder reader on real fixture folders, and, in the ACP tests, the real
// ACP client and provider talking to a fake `claude-agent-acp` on PATH. Faked: the model's reply (a script), never the rules.
// Evidence rule: what reached a model is read from the fake adapter's OWN log and a spy on every Scarloop model route.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { countTestFiles, detectTestCommand, gitState, readHostFacts } from '../src/steps-host.mjs';
import { jsonFromText } from '../src/steps-writer.mjs';
import { MENU_FIRST, REPL_COMMANDS, menuCommands, startRepl } from '../src/repl.mjs';
import { applySetting } from '../src/providers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { StepsRun, paint, stepsOn } from '../src/steps.mjs';
import { styler } from '../src/ui.mjs';
import { makeAdapter, spies } from './acp-model-helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const JOB = (over = {}) => ({ v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [], ...over });
const ML = (over = {}) => ({ v: 1, project: 'ticket router', kinds: ['ml-model'], has: [], lacks: [], ...over });
const strip = (t) => t.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');

/** A folder with files: {name: text}. */
export function folder(files) {
  const dir = mkdtempSync(join(tmpdir(), 'steps-fx-'));
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
  return dir;
}
const jsRepo = () => folder({
  'package.json': JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }),
  'sum.mjs': 'export const add = (a, b) => a - b;\n',
  'sum.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
});
const bareRepo = () => folder({ 'package.json': JSON.stringify({ name: 'fx', scripts: { test: 'echo "Error: no test specified" && exit 1' } }), 'index.mjs': 'export const x = 1;\n' });

/** The model turn as a script: each call gets the next reply; every request is kept. */
const fakeWriter = (...replies) => {
  const w = { seen: [], calls: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  w.write = async (request) => { w.seen.push(request); const r = replies[Math.min(w.calls, replies.length - 1)]; w.calls += 1; if (r instanceof Error) throw r; return r; };
  return w;
};
const depsFor = (cwd, writer, extra = {}) => ({ ...makeDeps({ home: tempHome(), cwd }), pretty: null, stepsWriter: async () => writer, ...extra });
const run = (argv, deps) => main(['steps', ...argv], deps);

test('STEPS-HOST: the test command is read from the folder (npm, a placeholder script is not one), tests are counted, dependencies are skipped', () => {
  assert.deepEqual(detectTestCommand(jsRepo()), { cmd: 'npm test', from: 'package.json scripts.test' });
  assert.equal(detectTestCommand(bareRepo()), null, 'the npm init placeholder is not a test command');
  assert.deepEqual(detectTestCommand(folder({ 'Cargo.toml': '[package]\nname="x"\n' })), { cmd: 'cargo test', from: 'Cargo.toml' });
  assert.deepEqual(detectTestCommand(folder({ 'go.mod': 'module x\n' })), { cmd: 'go test ./...', from: 'go.mod' });
  assert.equal(detectTestCommand(folder({ 'pyproject.toml': '[tool.pytest.ini_options]\n' })).cmd, 'pytest');
  assert.equal(detectTestCommand(folder({ 'pyproject.toml': '[project]\nname="x"\n' })), null, 'a pyproject with no pytest section is not a test command');
  assert.equal(detectTestCommand(folder({ Makefile: 'build:\n\tcc x.c\ntest:\n\t./t\n' })).cmd, 'make test');
  assert.equal(detectTestCommand(folder({ 'readme.md': 'hi' })), null);
  const withDeps = folder({ 'a.test.js': '', 'node_modules/dep/x.test.js': '', 'src/b.spec.ts': '', 'test_c.py': '', 'd_test.go': '', 'notes.txt': '' });
  assert.equal(countTestFiles(withDeps), 4, 'a.test.js, b.spec.ts, test_c.py, d_test.go; not node_modules');
  assert.equal(countTestFiles(bareRepo()), 0);
});

test('STEPS-HOST: git state from git itself; a failing git is "not a git folder", never a guess', () => {
  const ran = [];
  const fake = (_f, args) => { ran.push(args.join(' ')); if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return 'true\n'; if (args[1] === '--abbrev-ref') return 'main\n'; return ' M a.mjs\n?? b.mjs\n'; };
  assert.deepEqual(gitState('/x', fake), { inside: true, branch: 'main', changed: 2 });
  const broken = () => { throw new Error('not a repo'); };
  assert.deepEqual(gitState('/x', broken), { inside: false, branch: null, changed: null });
  const h = readHostFacts(jsRepo(), { run: broken });
  assert.equal(h.testCmd, 'npm test'); assert.equal(h.testFiles, 1); assert.deepEqual(h.tools, ['shell_run']);
});

test('STEPS-JSON: the model\'s text becomes one object: whole, fenced, or the first {...} span; prose with no object stays text (and is refused by name later)', () => {
  assert.deepEqual(jsonFromText('{"a":1}'), { a: 1 });
  assert.deepEqual(jsonFromText('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(jsonFromText('Here you go: {"a":1} hope that helps'), { a: 1 });
  assert.equal(typeof jsonFromText('no object here'), 'string');
});

test('STEPS-CMD-1: scarloop steps "<task>" in a JS repo with a real test: one model turn, the card, found test command, ASK, trace file, exit 0', async () => {
  const w = fakeWriter(JOB());
  const deps = depsFor(jsRepo(), w);
  const r = await run(['fix the failing test in this folder'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.calls, 1, 'one model turn');
  assert.deepEqual(w.seen[0].words, 'fix the failing test in this folder');
  assert.ok(w.seen[0].vocabulary.kinds.includes('fix_bug') && w.seen[0].vocabulary.kinds.includes('ml-model'), 'the request carries the closed lists');
  const out = r.stdout;
  assert.match(out, /^job: fix the failing test in this folder    class: fix_bug/m);
  assert.match(out, /ASK  cause_unclear/);
  assert.match(out, /how this was worked out:/);
  assert.match(out, /found in the folder \(code, never the AI\): test command "npm test" \(package\.json scripts\.test\); 1 test file/);
  assert.match(out, /the order of the steps came from the rules, not from the AI/);
  assert.match(out, /\? Do you not know where the bug is\?/, 'the question is printed with how to answer it');
  assert.match(out, /--yes cause_unclear/);
  const traceDir = join(deps.scarloopHome, 'data', 'steps');
  const files = readdirSync(traceDir).filter((n) => n.startsWith('steps-') && n.endsWith('.jsonl'));
  assert.equal(files.length, 1, 'one trace file');
  assert.match(out, new RegExp('trace: ' + traceDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const lines = readFileSync(join(traceDir, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2); assert.ok(lines.every((l) => l.lm === null), 'no model touched a trace line');
});

test('STEPS-CMD-2: --no cause_unclear answers the question: the steps appear, in an order with a proof for every arrow', async () => {
  const r = await run(['fix the failing test in this folder', '--no', 'cause_unclear'], depsFor(jsRepo(), fakeWriter(JOB())));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /1 bf\.red/); assert.match(r.stdout, /2 bf\.locate/); assert.match(r.stdout, /3 bf\.fix/); assert.match(r.stdout, /4 bf\.green/);
  assert.match(r.stdout, /test_cmd \(found\)/);
  assert.match(r.stdout, /your answers: cause_unclear=no/);
  assert.match(r.stdout, /done-when \(the contract, written BEFORE any work\)/);
  const order = [...r.stdout.matchAll(/^\s+\d (bf\.\w+)\s/gm)].map((m) => m[1]);
  assert.deepEqual(order, ['bf.red', 'bf.locate', 'bf.fix', 'bf.green']);
});

test('STEPS-CMD-3 (sabotage-backed): a folder with no tests: the AI saying it has a test command is dropped; the card says MISSING and that the folder decided', async () => {
  const r = await run(['fix the failing test in this folder'], depsFor(bareRepo(), fakeWriter(JOB({ has: ['symptom', 'test_cmd'], lacks: ['cause_unclear'] }))));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /MISSING  test_cmd/);
  assert.match(r.stdout, /the folder does not show \(no test command found\)/);
  assert.match(r.stdout, /dropped: the AI also stated test_cmd; only the folder decides that/);
  assert.match(r.stdout, /found in the folder \(code, never the AI\): no test command; 0 test files/);
  assert.match(r.stdout, /BLOCKED/);
  assert.doesNotMatch(r.stdout, /test_cmd \((you|found)\)/);
});

test('STEPS-CMD-4: an ML sentence: the project card of the A14 reasoner, its ASK lines, and the same footer', async () => {
  const w = fakeWriter(ML());
  const r = await run(['I have 40,000 support tickets and want a model that routes each to a team'], depsFor(jsRepo(), w));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^project: ticket router +kinds: ml-model/m);
  assert.match(r.stdout, /ASK +success_criteria +needed by ml\.frame/);
  assert.match(r.stdout, /-> 8 ml\.monitor/);
  assert.match(r.stdout, /done-when \(the validation contract, written before any work\)/);
  assert.match(r.stdout, /how this was worked out:/);
  assert.match(r.stdout, /an ML plan reads no folder fact yet/);
  // `go` runs every step of a project plan (U7), so the footer says so; the old "no runner yet" line is gone.
  assert.match(r.stdout, /go runs every step: a step with a sourced how-to is checked by code/);
  assert.doesNotMatch(r.stdout, /an ML project plan has no runner yet/);
});

test('STEPS-CMD-5: the words-free path: --facts runs the rules with no model, and refuses names it does not know', async () => {
  const w = fakeWriter(JOB());
  const r = await run(['--facts', JSON.stringify(JOB({ lacks: ['cause_unclear'] }))], depsFor(jsRepo(), w));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(w.calls, 0, 'no model turn at all');
  assert.match(r.stdout, /you wrote these facts yourself, no AI/);
  assert.match(r.stdout, /no AI was asked at all/);
  const bad = await run(['--facts', JSON.stringify(JOB({ has: ['made_up'] }))], depsFor(jsRepo(), fakeWriter(JOB())));
  assert.equal(bad.code, 7); assert.match(bad.stderr, /unknown fact key "made_up"/);
  const notJson = await run(['--facts', 'not json'], depsFor(jsRepo(), fakeWriter(JOB())));
  assert.equal(notJson.code, 7);
  const both = await run(['some words', '--facts', '{}'], depsFor(jsRepo(), fakeWriter(JOB())));
  assert.equal(both.code, 2);
  const none = await run([], depsFor(jsRepo(), fakeWriter(JOB())));
  assert.equal(none.code, 2); assert.match(none.stderr, /usage: scarloop steps/);
});

test('STEPS-CMD-6: a model reply that is refused twice plans nothing and says why; the AI never chooses a step', async () => {
  const w = fakeWriter({ v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [], order: ['bf.fix', 'bf.red'] }, { v: 1, class: 'paint', has: [], lacks: [], wants: [] });
  const r = await run(['fix it'], depsFor(jsRepo(), w));
  assert.equal(r.code, 7);
  assert.equal(w.calls, 2, 'one turn and one repair, no more');
  assert.match(r.stderr, /refused, so nothing is planned \(2 calls\)/);
  assert.match(r.stderr, /unknown class "paint"/);
  assert.match(w.seen[1].repair.join('\n'), /unknown field "order"/);
});

test('STEPS-SWITCH: on by default; /settings steps off (and SCARLOOP_STEPS=off) turn it off with a plain message; on turns it back', async () => {
  const home = tempHome();
  const deps = { ...depsFor(jsRepo(), fakeWriter(JOB())), scarloopHome: home };
  assert.equal(stepsOn(deps), true, 'on by default');
  const store = settingsStore(home);
  const off = applySetting(['steps', 'off'], { settings: store, windows: null, runtime: null });
  assert.equal(off.ok, true); assert.match(off.line, /steps off.*read back confirmed/);
  assert.equal(store.load().steps, 'off');
  const r = await run(['x'], deps);
  assert.equal(r.code, 2); assert.match(r.stderr, /steps is off\. Turn it on with \/settings steps on/);
  assert.equal(applySetting(['steps', 'on'], { settings: store, windows: null, runtime: null }).ok, true);
  assert.equal(stepsOn(deps), true);
  assert.equal(stepsOn({ ...deps, env: { SCARLOOP_STEPS: 'off' } }), false);
  assert.equal(applySetting(['steps', 'maybe'], { settings: store, windows: null, runtime: null }).ok, false);
});

test('STEPS-ASK: with a terminal the ASK lines are asked one at a time; yes/no re-derives; why and what if answer; done leaves', async () => {
  const input = new PassThrough(); const output = new PassThrough();
  let raw = ''; output.on('data', (c) => { raw += c; });
  const deps = { ...depsFor(jsRepo(), fakeWriter(JOB())), terminal: { input, output } };
  const p = run(['fix the failing test in this folder'], deps);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(300);
  assert.match(raw, /\? Do you not know where the bug is\?/);
  input.write('no\n'); await wait(300);
  assert.match(raw, /you said no: cause_unclear/);
  assert.match(raw, /what moved \(derived again from scratch, no AI\):/);
  assert.match(raw, /\? Does the code involved handle passwords, tokens or keys\?/, 'the next question');
  input.write('why bf.fix\n'); await wait(200);
  assert.match(raw, /bf\.fix must come after bf\.locate/);
  input.write('what if not test_cmd\n'); await wait(200);
  assert.match(raw, /what if: suppose you do not have test_cmd/);
  input.write('what if flying_pigs\n'); await wait(200);
  assert.match(raw, /"flying_pigs" is not one I know/);
  input.write('yes\n'); await wait(300);
  assert.match(raw, /you said yes: handles_credentials/);
  assert.match(raw, /no more questions/);
  input.write('done\n');
  const r = await p;
  assert.equal(r.code, 0);
  assert.match(raw, /trace: /);
});

test('STEPS-REAL-ACP: through the real ACP client: ONE prompt to acp:claude carries the words and the closed lists; no Sarvam, DeepSeek, OpenAI or Anthropic route is touched; usage is recorded as acp:claude only', async () => {
  const spy = await spies();
  const adapter = makeAdapter({ replies: ['Sure.\n```json\n' + JSON.stringify(JOB({ lacks: ['cause_unclear'] })) + '\n```'] });
  try {
    const home = tempHome();
    const deps = { ...makeDeps({ home, cwd: jsRepo() }), pretty: null, env: { PATH: adapter.dir + ':' + process.env.PATH, HOME: home } };
    const r = await main(['steps', 'fix the failing test in this folder'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /1 bf\.red/);
    assert.equal(adapter.prompts().length, 1, 'the adapter\'s own log: one prompt');
    const sent = adapter.prompts()[0].text;
    assert.match(sent, /fix the failing test in this folder/);
    assert.match(sent, /^Class words \(shape J\), each with the job it covers:$/m);
    assert.match(sent, /^- fix_bug: .*fix a failing behaviour/m);
    assert.match(sent, /^- triage_ticket: .*triage one incoming ticket/m);
    assert.match(sent, /Never state what is in the folder/);
    assert.doesNotMatch(sent, /package\.json|sum\.mjs|npm test/, 'nothing about the folder reaches the model');
    assert.equal(spy.count(), 0, 'no Scarloop model route was reached (spy)');
    const usage = readFileSync(join(home, 'data', 'steps', 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(usage.length, 1); assert.equal(usage[0].provider, 'acp:claude'); assert.equal(usage[0].calls, 1); assert.equal(usage[0].ok, true);
    // The agent's own count or not_reported (the fake adapter here reports none); never an estimate.
    assert.equal(usage[0].usage.source, 'not_reported', JSON.stringify(usage[0].usage));
    assert.notEqual(usage[0].usage.estimated, true);
    assert.equal(existsSync(join(home, 'data', 'steps')), true);
  } finally { spy.stop(); }
});

test('STEPS-REAL-ACP-2: a bad first reply gets ONE repair prompt in the same turn pattern; two bad replies stop with the refusal', async () => {
  const spy = await spies();
  const adapter = makeAdapter({ replies: ['I will plan it for you!', 'still prose'] });
  try {
    const home = tempHome();
    const deps = { ...makeDeps({ home, cwd: jsRepo() }), pretty: null, env: { PATH: adapter.dir + ':' + process.env.PATH, HOME: home } };
    const r = await main(['steps', 'fix it'], deps);
    assert.equal(r.code, 7);
    assert.equal(adapter.prompts().length, 2, 'one turn and one repair');
    assert.match(adapter.prompts()[1].text, /Your last reply was refused: the answer is not an object/);
    assert.match(r.stderr, /the AI's facts were refused, so nothing is planned \(2 calls\)/);
    assert.equal(spy.count(), 0);
  } finally { spy.stop(); }
});

test('STEPS-NO-CLAUDE: with no acp:claude adapter it says so plainly, offers --facts, touches no other model, and exits non-zero', async () => {
  const spy = await spies();
  try {
    const home = tempHome();
    const deps = { ...makeDeps({ home, cwd: jsRepo() }), pretty: null, env: { PATH: '/nonexistent-bin', HOME: home, SARVAM_API_KEY: 'sk-PLANTED', ANTHROPIC_API_KEY: 'sk-PLANTED' } };
    const r = await main(['steps', 'fix the failing test'], deps);
    assert.equal(r.code, 7);
    assert.match(r.stderr, /needs your own Claude \(acp:claude\)/);
    assert.match(r.stderr, /no other model was tried/);
    assert.match(r.stderr, /scarloop steps --facts/);
    assert.equal(spy.count(), 0, 'no fallback to a Scarloop model');
  } finally { spy.stop(); }
});

test('STEPS-NO-OTHER-MODEL: the steps source never names Sarvam, DeepSeek, an OpenAI endpoint or an API key; the only provider it asks for is acp:claude', () => {
  for (const f of ['steps.mjs', 'steps-writer.mjs', 'steps-host.mjs', 'steps-runner.mjs', 'steps-observe.mjs']) {
    const t = readFileSync(join(here, '..', 'src', f), 'utf8').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(t, /SarvamProvider|AnthropicProvider|OpenAICompatible|SARVAM_API_KEY|ANTHROPIC_API_KEY|OPENAI|keys\.read|loadKey|makeProvider/i, f);
  }
  const t = readFileSync(join(here, '..', 'src', 'steps.mjs'), 'utf8');
  assert.equal([...t.matchAll(/model: '([^']+)'/g)].map((m) => m[1]).filter((m) => m.includes(':')).join(), 'acp:claude');
  assert.equal([...t.matchAll(/makeModelProvider\(/g)].length, 1);
});

test('STEPS-MENU: /steps is a command, takes a task, and shows in the first screen of the / menu', () => {
  assert.ok(REPL_COMMANDS.some(([c]) => c === '/steps <task>'));
  const menu = menuCommands();
  const at = menu.findIndex((c) => c.name === '/steps');
  assert.ok(at >= 0 && at < 8, 'on the first screen of 8');
  assert.equal(menu[at].arg, 'required');
  assert.ok(MENU_FIRST.includes('/steps'));
  assert.ok(menu[at].about.length >= 12);
});

test('STEPS-REPL: in the session, /steps <task> prints the card, yes/no answers it, why and what if work, done leaves; any other line is a normal task', async () => {
  const input = new PassThrough(); const output = new PassThrough();
  let raw = ''; output.on('data', (c) => { raw += c; });
  const tasks = [];
  const deps = depsFor(jsRepo(), fakeWriter(JOB()));
  const { replSteps } = await import('../src/steps.mjs');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws', model: 'm', project: '/p' }, steps: replSteps(deps),
    runTask: async (p) => { tasks.push(p); return { status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'ok', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 1 }, budget: { maxTokens: 10 } } }; }, audit: async () => ({ stdout: '' }) });
  input.write('/steps fix the failing test in this folder\n'); await wait(500);
  assert.match(raw, /job: fix the failing test in this folder/);
  assert.match(raw, /ASK  cause_unclear/);
  input.write('no\n'); await wait(400);
  assert.match(raw, /you said no: cause_unclear/);
  assert.match(raw, /1 bf\.red/);
  input.write('why bf.fix\n'); await wait(300);
  assert.match(raw, /bf\.fix must come after bf\.locate/);
  input.write('what if not test_cmd\n'); await wait(300);
  assert.match(raw, /what if: suppose you do not have test_cmd/);
  input.write('done\n'); await wait(200);
  assert.deepEqual(tasks, [], 'nothing ran as a task so far: planning runs nothing');
  input.write('/steps\n'); await wait(150);
  assert.match(raw, /\/steps <task> plans it with rules/);
  input.write('/steps fix another thing\n'); await wait(400);
  input.write('hello there\n'); await wait(300);
  assert.deepEqual(tasks.map((t) => t.split('Now: ').pop()), ['hello there'], 'a line that is not part of the plan is a new task, and it closes the plan');
  input.end(); await done;
});

test('STEPS-PAINT: black and white: the verdict and section heads are bold, working notes dim, model-written text has its control characters removed', () => {
  const s = styler(true);
  assert.match(paint('NEEDS INPUT   [pass 0: p0.r4.ask]', s), /\u001b\[1m/);
  assert.match(paint('  the order of the steps came from the rules', s), /\u001b\[2m/);
  assert.equal(strip(paint('project: \u0007evil\u001b[31m name', styler(false))), 'project: evil[31m name');
  assert.ok(StepsRun, 'exported for the REPL');
});

test('STEPS-FREE: a question that is not yes or no ("What goes wrong?") is answered with a few words; the words are recorded as "you have it", and the steps appear', async () => {
  const input = new PassThrough(); const output = new PassThrough();
  let raw = ''; output.on('data', (c) => { raw += c; });
  const deps = { ...depsFor(jsRepo(), fakeWriter(JOB({ has: [], lacks: ['cause_unclear'] }))), terminal: { input, output } };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const p = run(['fix the failing test in this folder'], deps);
  await wait(300);
  assert.match(raw, /\? What goes wrong\? Say what you see\./);
  assert.match(raw, /a few words answer it/);
  input.write('sum.test fails: add(2, 3) gives -1\n'); await wait(300);
  assert.match(raw, /you said "sum\.test fails: add\(2, 3\) gives -1" \(recorded as: you have symptom; the words themselves feed no rule\)/);
  assert.match(raw, /bf\.red is startable now/, 'what moved says the first step can start');
  input.write('done\n');
  assert.equal((await p).code, 0);
});
