// The CLI memory store (src/memory-store.mjs), the signed memory.append (runtime/local-runtime.ts) and the host's
// write after each step (src/steps-runner.mjs). No model here: folders, git, the harness and the reasoner bundle are
// real; the step run is scripted through the `deps.stepStream` seam and the append through `deps.memoryAppend` (MEM6).
//
// Sabotage (run by hand, then reverted): serving a stale fact (make freshFacts return every fact) must turn MEM3 red;
// copying the model answer into the episode (episodeOf keeping an `answer` field, or a fact built from it) must turn
// MEM4 red; reading the facts only once per job (not per step, in steps-runner.mjs withKnows) must turn MEM7 red.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { episodeOf, factsOf, freshFacts, knowsBlock, memoryDir, projectKey, readJsonl } from '../src/memory-store.mjs';
import { login } from '../src/device-login.mjs';
import { startHarness, harnessPaths } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { main } from '../src/cli.mjs';
import { applySetting } from '../src/providers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';
import { KNOWS_HEADING, makeExecutor, withKnows } from '../src/steps-runner.mjs';

const sha = (t) => createHash('sha256').update(t).digest('hex');
const GIT_ENV = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'init.defaultBranch=main', ...args], { cwd, env: GIT_ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
function repo(text) {
  const dir = mkdtempSync(join(tmpdir(), 'mem-repo-'));
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), text);
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

test('MEM1: projectKey is the git root commit id; a clone shares it; a non-git folder gets path-…; two repos differ', () => {
  const a = repo('one\n');
  const root = git(a, 'rev-list', '--max-parents=0', 'HEAD').split('\n')[0];
  assert.equal(projectKey(a), root);
  // a later commit does not move the key
  writeFileSync(join(a, 'b.txt'), 'b\n'); git(a, 'add', 'b.txt'); git(a, 'commit', '-q', '-m', 'second');
  assert.equal(projectKey(a), root);
  const copy = join(mkdtempSync(join(tmpdir(), 'mem-clone-')), 'c');
  git(dirname(copy), 'clone', '-q', a, copy);
  assert.equal(projectKey(copy), root, 'two copies of one repo share memory');
  const b = repo('two\n');
  assert.notEqual(projectKey(b), projectKey(a), 'another repo never does');
  const plain = mkdtempSync(join(tmpdir(), 'mem-plain-'));
  const inRepo = spawnSync('git', ['-C', plain, 'rev-parse', '--git-dir'], { env: GIT_ENV }).status === 0;
  if (!inRepo) {
    assert.match(projectKey(plain), /^path-[0-9a-f]{16}$/);
    assert.notEqual(projectKey(plain), projectKey(mkdtempSync(join(tmpdir(), 'mem-plain-'))));
  }
  assert.equal(memoryDir('/h', root), join('/h', 'data', 'memory', root));
  assert.throws(() => memoryDir('/h', '../x'));
});

const EVENTS = [
  { kind: 'read', path: 'sum.test.mjs' },
  { kind: 'change', path: 'sum.mjs', role: 'source', sha256Before: 'a'.repeat(64), sha256After: 'b'.repeat(64) },
  { kind: 'command', line: 'npm test', exit: 0, test: true, repo: true, tail: '# pass 1' },
  { kind: 'command', line: 'npm run lint', exit: null, test: false },
];
const VERDICTS = [{ check: 'tests_pass', proven: true, kind: 'command_ran_ok', detail: 'npm test exited 0' }, { check: 'no_secret', proven: false, kind: 'scan', detail: 'x' }];

test('MEM2: episodeOf keeps changed, proven commands and checks, and never the answer or notes text', () => {
  const ep = episodeOf({ job: 'steps-1', step: 'bf.fix', at: '2026-11-26T00:00:00.000Z', events: EVENTS, verdicts: VERDICTS, tokens: { input: 1, cachedRead: 0, cachedWrite: 0, output: 2, source: 'usage' }, slots: {},
    answer: 'I fixed it, the answer text', notes: 'my notes text' });
  assert.deepEqual(ep.changed, [{ path: 'sum.mjs', sha256Before: 'a'.repeat(64), sha256After: 'b'.repeat(64), role: 'source' }]);
  assert.deepEqual(ep.commands, [{ line: 'npm test', exit: 0, scratch: null, test: true }], 'only a proven exit is kept');
  assert.deepEqual(ep.checks, [{ check: 'tests_pass', proven: true, kind: 'command_ran_ok' }, { check: 'no_secret', proven: false, kind: 'scan' }]);
  assert.equal(ep.tokens.output, 2);
  assert.equal(ep.v, 1);
  const text = JSON.stringify(ep);
  assert.ok(!/answer text|notes text/.test(text), text);
  assert.equal(Object.hasOwn(ep, 'answer'), false);
  assert.equal(Object.hasOwn(ep, 'notes'), false);
  const kinds = factsOf(ep).map((f) => f.kind).sort();
  assert.deepEqual(kinds, ['file_state', 'goal_proven', 'test_green']);
});

test('MEM3 (M2): a file_state fact is fresh while the file\'s sha matches and STALE after the file changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-fresh-'));
  writeFileSync(join(dir, 'a.txt'), 'first\n');
  const ep = episodeOf({ job: 'j', step: 's1', at: '2026-11-26T00:00:00.000Z', events: [{ kind: 'change', path: 'a.txt', role: 'source', sha256Before: null, sha256After: sha('first\n') }], verdicts: [], tokens: null, slots: {} });
  const facts = factsOf(ep);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].kind, 'file_state');
  assert.deepEqual(facts[0].source, { path: 'a.txt', sha256: sha('first\n') });
  assert.equal(facts[0].id, sha('file_state|a.txt|changed in step s1|' + sha('first\n')));
  assert.equal(freshFacts(facts, dir).length, 1);
  assert.match(knowsBlock(facts, dir), /a\.txt: changed in step s1/);
  writeFileSync(join(dir, 'a.txt'), 'second\n');
  assert.equal(freshFacts(facts, dir).length, 0, 'stale after the file changed');
  assert.equal(knowsBlock(facts, dir), '', 'the knows-block omits a stale fact');
  // a slot fact sourced from a migration goes stale the same way; a test fact (no source) stays
  mkdirSync(join(dir, 'migrations'));
  writeFileSync(join(dir, 'migrations', '001_a.sql'), 'CREATE TABLE users (id int);\n');
  const ep2 = episodeOf({ job: 'j', step: 's2', at: '2026-11-26T00:00:01.000Z', folder: dir, events: [{ kind: 'command', line: 'npm test', exit: 1, test: true }], verdicts: [],
    slots: { table: { value: 'users', from: 'code', evidence: 'CREATE TABLE in migrations/001_a.sql' }, test_cmd: { value: 'npm test', from: 'person', evidence: 'you typed it' } } });
  const f2 = factsOf(ep2);
  assert.deepEqual(f2.map((f) => f.kind).sort(), ['slot', 'test_red']);
  assert.deepEqual(f2.find((f) => f.kind === 'slot').source, { path: 'migrations/001_a.sql', sha256: sha('CREATE TABLE users (id int);\n') });
  const block = knowsBlock([...facts, ...f2], dir);
  assert.deepEqual(block.split('\n'), ['- test `npm test` failed', '- table = users (from migrations/001_a.sql)'], 'newest first');
  writeFileSync(join(dir, 'migrations', '001_a.sql'), 'CREATE TABLE people (id int);\n');
  assert.equal(knowsBlock([...facts, ...f2], dir), '- test `npm test` failed');
  assert.ok(knowsBlock(f2, dir, 10).length <= 10);
});

test('MEM4 (K1): a model answer naming "the table is secret_x" yields no fact with that text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-k1-'));
  writeFileSync(join(dir, 'a.txt'), 'x\n');
  const ep = episodeOf({ job: 'j', step: 's', at: '2026-11-26T00:00:00.000Z', folder: dir, answer: 'the table is secret_x', notes: 'the table is secret_x',
    events: [{ kind: 'change', path: 'a.txt', role: 'source', sha256Before: null, sha256After: sha('x\n') }, { kind: 'command', line: 'npm test', exit: 0, test: true }],
    verdicts: [{ check: 'tests_pass', proven: true, kind: 'command_ran_ok', detail: 'ok' }], tokens: null, slots: {} });
  assert.ok(!JSON.stringify(ep).includes('secret_x'));
  const facts = factsOf(ep);
  assert.ok(facts.length > 0);
  assert.ok(!JSON.stringify(facts).includes('secret_x'));
  assert.ok(!knowsBlock(facts, dir).includes('secret_x'));
});

// The harness setup of test/harness.test.mjs (the note.write tests).
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
async function signedIn() {
  const home = tempHome();
  const kc = fakeKeychain();
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, () => ({ status: 204 })],
  ]);
  const opts = { home, keychain: kc, fetch, lines: ['C'.repeat(43)], now: () => 1_000_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  kc.items.set('SARVAM_API_KEY', 'sk-planted-model-key-0123456789');
  return { home, deps: (extra = {}) => makeDeps({ ...opts, ...extra }) };
}

test('MEM5: memory.append through the host route /v1/memory (never /v1/runs) writes the line, returns a VERIFIED signed result, refuses a 20 KB line; another project writes another file', async (t) => {
  const s = await signedIn();
  const h = await startHarness(s.deps());
  t.after(() => h.stop());
  // The host's own route. B4: the outside-agent route (/v1/runs, what `scarloop mcp` calls) never runs memory.append.
  const run = (args) => harnessRequest(h.socketPath, 'POST', '/v1/memory', { args });
  const outside = await harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'memory.append', args: { project: 'b'.repeat(40), kind: 'facts', line: { id: 'x' } } });
  assert.equal(outside.body.state, 'DENIED', 'an outside agent cannot write memory: ' + JSON.stringify(outside.body));
  assert.match(String(outside.body.reason), /not offered over MCP/);
  const p1 = 'a'.repeat(40);
  const p2 = 'path-' + '0123456789abcdef';
  const line = { v: 1, job: 'j', step: 's', changed: [], commands: [], checks: [] };
  const r = await run({ project: p1, kind: 'episodes', line });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'VERIFIED', JSON.stringify(r.body));
  assert.match(String(r.body.ruleId), /allow_memory_append/);
  assert.equal(r.body.readbackDigest, sha(JSON.stringify(line)));
  assert.match(String(r.body.auditDigest), /^[0-9a-f]{64}$/);
  const f1 = join(harnessPaths(s.home).dataDir, 'memory', p1, 'episodes.jsonl');
  assert.deepEqual(readJsonl(f1), [line]);
  const big = await run({ project: p1, kind: 'episodes', line: { pad: 'x'.repeat(20 * 1024) } });
  assert.notEqual(big.body.state, 'VERIFIED', 'a 20 KB line is refused');
  assert.equal(readJsonl(f1).length, 1, 'nothing was appended');
  const r2 = await run({ project: p2, kind: 'facts', line: { id: 'f1' } });
  assert.equal(r2.body.state, 'VERIFIED');
  const f2 = join(harnessPaths(s.home).dataDir, 'memory', p2, 'facts.jsonl');
  assert.deepEqual(readJsonl(f2), [{ id: 'f1' }]);
  assert.deepEqual(readJsonl(f1), [line], 'the first project\'s file is untouched');
  assert.notEqual(f1, f2);
  const bad = await run({ project: '../escape', kind: 'facts', line: { id: 'x' } });
  assert.notEqual(bad.body.state, 'VERIFIED', 'a path is not a project key');
});

// MEM6: the bugfix fixture of steps-runner.test.mjs, one scripted step run that writes sum.mjs.
const BUG = 'export const add = (a, b) => a - b;\n';
const FIXED = 'export const add = (a, b) => a + b;\n';
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'mem-steps-'));
  const files = {
    'package.json': JSON.stringify({ name: 'fx', type: 'module', scripts: { test: 'node --test' } }),
    'sum.mjs': BUG,
    'sum.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}
const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of ['SCARLOOP_STEPS_HARNESS', 'SCARLOOP_STEPS_RUN_MODEL', 'SCARLOOP_STEPS_RUN', 'SCARLOOP_STEPS', 'SCARLOOP_STEPS_MEMORY']) delete env[k];
  return env;
};
const GO = ['fix the failing test in this folder', '--no', 'cause_unclear', '--no', 'handles_credentials', '--go'];
function stepsDeps(dir, home, appended) {
  const writer = { seen: [], calls: 0, usage: {}, write: async (r) => { writer.calls += 1; writer.seen.push(r); return { v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [] }; } };
  const stepStream = async (prompt, onEvent) => {
    onEvent({ type: 'run', cancelToken: 'tok' });
    writeFileSync(join(dir, 'sum.mjs'), FIXED);
    onEvent({ type: 'step', tool: 'file.write', state: 'VERIFIED', label: 'sum.mjs' });
    return { status: 200, body: { runId: 'r', state: 'VERIFIED', answer: 'the table is secret_x', toolCalls: [{ tool: 'file.write', state: 'VERIFIED' }], acp: { agent: 'claude', prompts: 1, chats: 1 } } };
  };
  return {
    ...makeDeps({ home, cwd: dir }), pretty: null, stepsWriter: async () => writer, env: cleanEnv(), scarloopHome: home, stepsMaxStarts: 1, stepStream,
    stepSeal: async () => ({ status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }),
    memoryAppend: async (args) => { appended.push(args); return { status: 200, body: { state: 'VERIFIED' } }; },
  };
}

test('MEM6: a steps run records one episode per step and its facts through the memoryAppend seam; with steps memory off, none', async () => {
  const dir = fixture();
  const appended = [];
  const r = await main(['steps', ...GO, '--folder', dir], stepsDeps(dir, tempHome(), appended));
  const stepRuns = (r.stdout.match(/── step /g) ?? []).length;
  assert.ok(stepRuns >= 1, r.stdout + r.stderr);
  const episodes = appended.filter((a) => a.kind === 'episodes');
  assert.equal(episodes.length, stepRuns, 'one episode per step run');
  assert.equal(episodes[0].project, projectKey(dir));
  assert.deepEqual(episodes[0].line.changed.map((c) => c.path), ['sum.mjs']);
  assert.equal(episodes[0].line.changed[0].sha256After, sha(FIXED));
  const facts = appended.filter((a) => a.kind === 'facts');
  assert.ok(facts.some((f) => f.line.kind === 'file_state' && f.line.subject === 'sum.mjs'), JSON.stringify(facts));
  assert.ok(!JSON.stringify(appended).includes('secret_x'), 'the model\'s answer never reaches memory');
  assert.doesNotMatch(r.stdout, /memory: not saved/);

  const home = tempHome();
  const set = applySetting(['steps', 'memory', 'off'], { settings: settingsStore(home), windows: null, runtime: null });
  assert.equal(set.ok, true, set.line);
  const none = [];
  const dir2 = fixture();
  const r2 = await main(['steps', ...GO, '--folder', dir2], stepsDeps(dir2, home, none));
  assert.ok((r2.stdout.match(/── step /g) ?? []).length >= 1, r2.stdout + r2.stderr);
  assert.equal(none.length, 0, 'steps memory off: nothing is appended');
  assert.ok(!existsSync(join(home, 'data', 'memory')));
  // a failed append prints one dim line and the run goes on
  const dir3 = fixture();
  const failing = { ...stepsDeps(dir3, tempHome(), []), memoryAppend: async () => ({ status: 0, body: {} }) };
  const r3 = await main(['steps', ...GO, '--folder', dir3], failing);
  assert.match(r3.stdout, /memory: not saved \(the harness did not answer\)/);
  assert.ok((r3.stdout.match(/── step /g) ?? []).length >= 1);
});

/** Facts on disk for the folder's project key, built the way the host builds them (factsOf(episodeOf(...))). */
function plantFacts(home, dir, files) {
  const at = '2026-11-25T00:00:00.000Z';
  const ep = episodeOf({ job: 'old-job', step: 's0', at, events: files.map(([path, text]) => ({ kind: 'change', path, role: 'source', sha256Before: null, sha256After: sha(text) })), verdicts: [], tokens: null, slots: {} });
  const mdir = memoryDir(home, projectKey(dir));
  mkdirSync(mdir, { recursive: true });
  writeFileSync(join(mdir, 'facts.jsonl'), factsOf(ep).map((f) => JSON.stringify(f)).join('\n') + '\n');
  writeFileSync(join(mdir, 'episodes.jsonl'), JSON.stringify(ep) + '\n');
}

test('MEM7 (U8b): every step brief starts with the knows-block read fresh for that step; a stale fact is gone from the next step; with steps memory off, no block', async () => {
  const TESTF = "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n";
  // (a) a real steps run: the first brief the recording stream receives carries the block and a fact line.
  const dir = fixture();
  const home = tempHome();
  plantFacts(home, dir, [['sum.mjs', BUG], ['sum.test.mjs', TESTF]]);
  const briefs = [];
  const deps = stepsDeps(dir, home, []);
  const inner = deps.stepStream;
  deps.stepStream = (prompt, onEvent, opts) => { briefs.push(prompt); return inner(prompt, onEvent, opts); };
  const r = await main(['steps', ...GO, '--folder', dir], deps);
  assert.ok(briefs.length >= 1, r.stdout + r.stderr);
  assert.ok(briefs[0].startsWith(KNOWS_HEADING + '\n'), briefs[0].slice(0, 300));
  assert.match(briefs[0], /^- sum\.mjs: changed in step s0$/m);
  assert.match(briefs[0], /^- sum\.test\.mjs: changed in step s0$/m);
  assert.ok(!briefs[0].includes('secret_x'));

  // (b) two steps of ONE executor (one job): the step run changes sum.mjs, so the next step's brief no longer has its fact.
  // Sabotage: reading the facts once per job (in makeExecutor, not per call) keeps the stale line and turns this red.
  const dir2 = fixture();
  const home2 = tempHome();
  plantFacts(home2, dir2, [['sum.mjs', BUG], ['sum.test.mjs', TESTF]]);
  const seen = [];
  const stepStream = async (prompt) => { seen.push(prompt); writeFileSync(join(dir2, 'sum.mjs'), FIXED); return { status: 500, body: { error: 'scripted' } }; };
  const ctx = (env) => ({ deps: { env, scarloopHome: home2, stepStream }, folder: dir2, steps: {}, cfg: {}, s: { bold: (x) => x, dim: (x) => x }, emit: () => {}, model: 'acp:claude', hold: { token: null, cancelled: false } });
  const exec = makeExecutor(ctx(cleanEnv()));
  await exec({ step: 'a', brief: 'BRIEF A', attempt: 1 });
  await exec({ step: 'b', brief: 'BRIEF B', attempt: 1 });
  assert.match(seen[0], /^- sum\.mjs: changed in step s0$/m);
  assert.ok(seen[0].endsWith('BRIEF A'));
  assert.doesNotMatch(seen[1], /sum\.mjs: changed/, 'the stale fact is dropped for the next step: ' + seen[1]);
  assert.match(seen[1], /^- sum\.test\.mjs: changed in step s0$/m, 'a fact still fresh stays');
  assert.ok(seen[1].endsWith('BRIEF B'));
  // only knowsBlock text goes in: no episode fields
  assert.ok(!/sha256After|"changed"/.test(seen[0]));

  // (d) a fact LEARNED during a step reaches the next step's brief. Sabotage found 2026-11-26: caching the facts once per job
  // left (b) green (freshFacts re-hashes on every call) but would never show a fact written mid-job; this case turns it red.
  const dir3 = fixture();
  const home3 = tempHome();
  plantFacts(home3, dir3, [['sum.test.mjs', TESTF]]);
  const seen3 = [];
  const stepStream3 = async (prompt) => {
    seen3.push(prompt);
    if (seen3.length === 1) {
      const NEWF = 'export const learned = 1;\n';
      writeFileSync(join(dir3, 'learned.mjs'), NEWF);
      const ep = episodeOf({ job: 'this-job', step: 'a', at: '2026-11-26T00:00:00.000Z', events: [{ kind: 'change', path: 'learned.mjs', role: 'source', sha256Before: null, sha256After: sha(NEWF) }], verdicts: [], tokens: null, slots: {} });
      appendFileSync(join(memoryDir(home3, projectKey(dir3)), 'facts.jsonl'), factsOf(ep).map((f) => JSON.stringify(f)).join('\n') + '\n');
    }
    return { status: 500, body: { error: 'scripted' } };
  };
  const exec3 = makeExecutor({ ...ctx(cleanEnv()), deps: { env: cleanEnv(), scarloopHome: home3, stepStream: stepStream3 }, folder: dir3 });
  await exec3({ step: 'a', brief: 'BRIEF A', attempt: 1 });
  await exec3({ step: 'b', brief: 'BRIEF B', attempt: 1 });
  assert.doesNotMatch(seen3[0], /learned\.mjs/, 'not known before it was learned');
  assert.match(seen3[1], /^- learned\.mjs: changed in step a$/m, 'a fact learned in step a reaches step b: ' + seen3[1]);

  // (c) steps memory off: the brief is handed over as it is.
  const off = makeExecutor(ctx({ ...cleanEnv(), SCARLOOP_STEPS_MEMORY: 'off' }));
  await off({ step: 'c', brief: 'BRIEF C', attempt: 1 });
  assert.equal(seen[2], 'BRIEF C');
  assert.equal(withKnows({ env: { ...cleanEnv(), SCARLOOP_STEPS_MEMORY: 'off' }, scarloopHome: home2 }, dir2, 'X'), 'X');
});
