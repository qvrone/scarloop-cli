// NeSy swarm. The parent model writes its goal and one sub-goal per helper; code checks the plan (cover, no shared
// file, well formed), runs up to 10 helpers at the same time, refuses a write to another helper's file, and proves
// each helper's sub-goal from that helper's own steps. Unit checks, then 10 helpers through the real harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
// SCARLOOP_SANDBOX_BIN runs these tests against an installed runner (<home>/bin/scarloop-sandbox) instead of the repo
// build.
const RUNNER = process.env.SCARLOOP_SANDBOX_BIN || fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const N = 10;
const ids = Array.from({ length: N }, (_, i) => String(i + 1).padStart(2, '0'));
const mod = (id) => `src/m${id}.js`;
const testOf = (id) => `test/m${id}.test.js`;
const body = (id) => `export const f${id} = () => ${Number(id)};\n`;
const subGoal = (id) => `done :- file_contains("${mod(id)}", "=> ${Number(id)};"), ran("node --test ${testOf(id)}", 0).`;
// With parts: one rule per part, each with its own test run (any command naming that test file).
const PARTS_GOAL = ids.map((id) => `part_${id} :- file_contains("${mod(id)}", "=> ${Number(id)};"), ran(C, 0), contains(C, "${testOf(id)}").`).join('\n')
  + '\ndone :- ' + ids.map((id) => `part_${id}`).join(', ') + '.';
// Dependent parts: part_06..part_10 each build on part_01..part_05 (m06 imports m01, ...). The dependency is written
// in the goal itself, as a rule that uses another part.
const depOf = (id) => (Number(id) > 5 ? String(Number(id) - 5).padStart(2, '0') : null);
const DEP_GOAL = ids.map((id) => `part_${id} :- ${depOf(id) ? `part_${depOf(id)}, ` : ''}file_contains("${mod(id)}", "=> ${Number(id)};"), ran(C, 0), contains(C, "${testOf(id)}").`).join('\n')
  + '\ndone :- ' + ids.map((id) => `part_${id}`).join(', ') + '.';
const PARENT_GOAL = ids.map((id) => `part_${id} :- file_contains("${mod(id)}", "=> ${Number(id)};").`).join('\n')
  + '\nall_tests :- ran("node --test", 0).\ndone :- ' + ids.map((id) => `part_${id}`).join(', ') + ', all_tests.';

function project() {
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const dir = join(userHome, 'proj');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  for (const id of ids) {
    writeFileSync(join(dir, mod(id)), `export const f${id} = () => 0;\n`);
    writeFileSync(join(dir, testOf(id)), `import test from 'node:test';\nimport assert from 'node:assert';\nimport { f${id} } from '../src/m${id}.js';\ntest('f${id}', () => assert.strictEqual(f${id}(), ${Number(id)}));\n`);
  }
  return { userHome, dir };
}

test('SW-1b: parts: each helper\'s goal is built from the named rules of the parent goal; an unknown part is refused', () => {
  const { dir } = project();
  const parent = runtime.checkGoalProgram(PARTS_GOAL + '\nshared :- exists("package.json").\npart_x :- shared, file_contains("src/m01.js", "f01").', dir);
  const g = runtime.subGoalFromParts(parent, ['part_03']);
  assert.equal(g.goal, 'part_03 :- file_contains("src/m03.js", "=> 3;"), ran(C, 0), contains(C, "test/m03.test.js").\ndone :- part_03.');
  // a part's own rules come with it, and nothing else
  assert.match(runtime.subGoalFromParts(parent, ['part_x']).goal, /^shared :- exists\("package.json"\)\.\npart_x :- shared, /);
  const none = { ran: [], changed: [], read: [] };
  const ok = runtime.planSwarm(parent, none, dir, ids.map((id) => ({ task: `make f${id} work`, parts: [`part_${id}`] })));
  assert.equal(ok.ok, true);
  assert.equal(ok.parentKeeps.length, 0);
  const unknown = runtime.planSwarm(parent, none, dir, [{ task: 'make it work', parts: ['part_99'] }, { task: 'make it work', parts: ['part_01'] }]);
  assert.equal(unknown.code, 'SWARM_BAD_PART');
  assert.match(unknown.why, /"part_99" is not a rule of your goal \(its parts are: part_01/);
});

test('SW-5: dependencies come from the goal\'s own rules: waves in order, the other helper\'s rules left out, cycles and "not" refused', () => {
  const { dir } = project();
  const none = { ran: [], changed: [], read: [] };
  const parent = runtime.checkGoalProgram(DEP_GOAL, dir);
  const specs = ids.map((id) => ({ task: `make f${id} work`, parts: [`part_${id}`] }));
  const plan = runtime.planSwarm(parent, none, dir, specs);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.waves, [[0, 1, 2, 3, 4], [5, 6, 7, 8, 9]]);
  assert.deepEqual(plan.dependsOn[5], [0]);
  // helper 6's goal: its own conditions only (part_01 is helper 1's), so it owns only its own file
  assert.equal(plan.goals[5], 'part_06 :- file_contains("src/m06.js", "=> 6;"), ran(C, 0), contains(C, "test/m06.test.js").\ndone :- part_06.');
  assert.deepEqual(plan.owns[5], ['src/m06.js']);
  // a chain: 1 -> 2 -> 3 gives three waves
  // (the stubs already contain "f01": the conditions must be ones that do not hold yet)
  const chain = runtime.checkGoalProgram('a :- file_contains("src/m01.js", "=> 1;").\nb :- a, file_contains("src/m02.js", "=> 2;").\nc :- b, file_contains("src/m03.js", "=> 3;").\ndone :- a, b, c.', dir);
  const three = runtime.planSwarm(chain, none, dir, [{ task: 'do c work', parts: ['c'] }, { task: 'do b work', parts: ['b'] }, { task: 'do a work', parts: ['a'] }]);
  assert.deepEqual(three.waves, [[2], [1], [0]]);
  const cyc = runtime.checkGoalProgram('a :- b, file_contains("src/m01.js", "1").\nb :- a, file_contains("src/m02.js", "2").\ndone :- a, b.', dir);
  const cycle = runtime.planSwarm(cyc, none, dir, [{ task: 'do a work', parts: ['a'] }, { task: 'do b work', parts: ['b'] }]);
  assert.equal(cycle.code, 'SWARM_CYCLE');
  assert.match(cycle.why, /helpers 1, 2 depend on each other in a circle/);
  const neg = runtime.checkGoalProgram('a :- file_contains("src/m01.js", "1").\nb :- not a, file_contains("src/m02.js", "2").\ndone :- a, b.', dir);
  assert.equal(runtime.planSwarm(neg, none, dir, [{ task: 'do a work', parts: ['a'] }, { task: 'do b work', parts: ['b'] }]).code, 'SWARM_BAD_PART');
  const twice = runtime.planSwarm(parent, none, dir, [{ task: 'one part', parts: ['part_01'] }, { task: 'same part', parts: ['part_01', 'part_02'] }]);
  assert.match(twice.why, /"part_01" is given to helpers 1 and 2/);
});

test('SW-1: the plan check: no parent goal, a bad sub-goal, a shared file, an uncovered change are refused; checks stay with the parent', () => {
  const { dir } = project();
  const parent = runtime.checkGoalProgram(PARENT_GOAL, dir);
  const none = { ran: [], changed: [], read: [] };
  const specs = ids.map((id) => ({ task: `make f${id} return ${Number(id)}`, goal: subGoal(id) }));
  assert.equal(runtime.planSwarm(null, none, dir, specs).code, 'SWARM_NO_PARENT_GOAL');
  const ok = runtime.planSwarm(parent, none, dir, specs);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.owns.map((o) => o[0]), ids.map(mod));
  assert.deepEqual(ok.parentKeeps, ['ran("node --test",0)']);
  const bad = runtime.planSwarm(parent, none, dir, [...specs.slice(0, 9), { task: 'x x x x x', goal: 'done :- ran(C, 0' }]);
  assert.equal(bad.code, 'SWARM_BAD_GOAL');
  const shared = runtime.planSwarm(parent, none, dir, [...specs.slice(0, 9), { task: 'part ten', goal: subGoal('10') + '\nalso :- changed("src/m01.js").' }]);
  assert.equal(shared.code, 'SWARM_OVERLAP');
  assert.match(shared.why, /helpers 1 and 10 both own "src\/m01.js"/);
  const gap = runtime.planSwarm(parent, none, dir, specs.slice(0, 9));
  assert.equal(gap.code, 'SWARM_GAP');
  assert.match(gap.why, /file_contains\("src\/m10.js","=> 10;"\)/);
});

// One scripted model for the parent and all ten helpers: each conversation is told apart by its task, and keeps its
// own step counter. A small delay per answer lets the helpers' calls overlap, so parallelism is measured, not assumed.
function swarmModel({ intruder = null, lazy = null, parts = false, deps = false } = {}) {
  const step = new Map();
  const first = new Map();
  const last = new Map();
  let inFlight = 0;
  const stats = { maxInFlight: 0, requests: [] };
  const helperScript = (id) => {
    const s = [[['file.read', { path: mod(id) }]], [['file.write', { path: mod(id), content: body(id) }]]];
    if (id === intruder) s.push([['file.write', { path: mod('01'), content: 'export const f01 = () => -1;\n' }]]);
    if (id !== lazy) s.push([['shell.run', { command: `node --test ${testOf(id)}` }]]);
    return s;
  };
  const parentScript = deps ? [
    [['goal.set', { program: DEP_GOAL }]],
    [['agent.swarm', { helpers: ids.map((id) => ({ task: `HELPER-${id}: make f${id} in ${mod(id)} return ${Number(id)}`, parts: [`part_${id}`] })) }]],
    [['shell.run', { command: 'node --test ' + ids.map(testOf).join(' ') }]],
  ] : parts ? [
    [['goal.set', { program: PARTS_GOAL }]],
    [['agent.swarm', { helpers: ids.map((id) => ({ task: `HELPER-${id}: make f${id} in ${mod(id)} return ${Number(id)}`, parts: [`part_${id}`] })) }]],
    [['shell.run', { command: 'node --test ' + ids.map(testOf).join(' ') }]],
  ] : [
    [['goal.set', { program: PARENT_GOAL }]],
    // The lazy helper gets a LOOSE sub-goal (any test command): only its own steps may prove it, not the others' runs.
    [['agent.swarm', { helpers: ids.map((id) => ({ task: `HELPER-${id}: make f${id} in ${mod(id)} return ${Number(id)}`,
      goal: id === lazy ? `done :- file_contains("${mod(id)}", "=> ${Number(id)};"), ran(C, 0), contains(C, "node --test").` : subGoal(id) })) }]],
    [['shell.run', { command: 'node --test' }]],
  ];
  return {
    stats: Object.assign(stats, { first, last }),
    provider: {
      name: 'scripted',
      async chat(request) {
        const text = JSON.stringify(request);
        stats.requests.push(text);
        const who = /HELPER-(\d\d)/.exec(JSON.stringify(request.messages?.find((m) => m.role === 'user') ?? text))?.[1] ?? 'parent';
        const i = step.get(who) ?? 0;
        step.set(who, i + 1);
        if (!first.has(who)) first.set(who, Date.now());
        last.set(who, Date.now());
        // The lazy helper answers only after every other helper has run its test and answered: their passing test
        // runs are then in the record, so only "its own steps" can keep it unproven (deterministic, not a race).
        if (who === lazy && i >= 2) {
          const others = ids.filter((x) => x !== lazy);
          for (let w = 0; w < 1000 && !others.every((x) => (step.get(x) ?? 0) >= 4); w++) await new Promise((r) => setTimeout(r, 20));
        }
        inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        const script = who === 'parent' ? parentScript : helperScript(who);
        const calls = script[i] ?? [];
        const toolCalls = calls.map(([name, args], n) => ({ id: `${who}-${i}-${n}`, name, args }));
        return { content: toolCalls.length ? null : `${who} done.`, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
      },
    },
  };
}

async function swarmRun(model) {
  const home = tempHome();
  const { userHome, dir } = project();
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: dir, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => model.provider }));
  const out = JSON.parse((await main(['run', 'make all ten tests pass with a swarm', '--json'], makeDeps(opts))).stdout);
  return { h, dir, out };
}

const swarmResult = (model) => {
  const r = model.stats.requests.find((t) => t.includes('\\"proven\\":') && t.includes('\\"of\\":'));
  return r ? r : null;
};

test('SW-2: ten helpers work at the same time; each sub-goal (built from the parent\'s named parts) is proven from its own steps; the parent goal is proven after its own check', async (t) => {
  const model = swarmModel({ parts: true });
  const c = await swarmRun(model);
  t.after(() => c.h.stop());
  for (const id of ids) assert.equal(readFileSync(join(c.dir, mod(id)), 'utf8'), body(id));
  assert.ok(model.stats.maxInFlight >= 5, `helpers ran at the same time (max in flight ${model.stats.maxInFlight})`);
  assert.match(swarmResult(model) ?? '', /\\"proven\\":10,\\"of\\":10/);
  assert.equal(c.out.goal.status, 'proven');
});

test('SW-3: a helper writing a file another helper owns is refused (SWARM_PATH_OWNED); the owner\'s file keeps its change', async (t) => {
  const model = swarmModel({ intruder: '07' });
  const c = await swarmRun(model);
  t.after(() => c.h.stop());
  assert.equal(readFileSync(join(c.dir, mod('01')), 'utf8'), body('01'));
  const refused = model.stats.requests.find((t) => t.includes('SWARM_PATH_OWNED'));
  assert.ok(refused, 'the intruding write was refused');
  assert.match(refused, /belongs to helper 1 of this swarm/);
});

// fix round 2 (W2): never a quiet skip. Without the built runner this test FAILS, naming why; the same rule is also
// checked without the runner in test/swarm-tool.test.mjs (W1).
test('m8 a swarm helper carries the helper rule', async (t) => {
  if (!existsSync(RUNNER)) assert.fail('not run: sandbox runner not built (cargo build --release in crates/scarloop-sandbox)');
  const model = swarmModel({ intruder: '07' }); // the setup
  const c = await swarmRun(model);
  t.after(() => c.h.stop());
  const isParent = (text) => !/HELPER-(\d\d)/.test(JSON.stringify(JSON.parse(text).messages?.find((m) => m.role === 'user') ?? ''));
  const parents = model.stats.requests.filter(isParent);
  const swarmAt = parents.findIndex((text) => text.includes('agent.swarm') || text.includes('agent_swarm'));
  assert.ok(swarmAt >= 0, 'control: the parent called agent.swarm');
  const after = parents.slice(swarmAt).find((text) => text.includes('\\"proven\\":') && text.includes('\\"of\\":'));
  assert.ok(after, 'control: the parent\'s request after the swarm call carries the agent.swarm result');
  const RULE_TEXT = 'not given to helpers: a helper gets only the task its parent wrote';
  const once = (s) => JSON.stringify(s).slice(1, -1);
  const forms = [once(RULE_TEXT), once(once(RULE_TEXT))];
  assert.ok(forms.some((f) => after.includes(f)), 'the agent.swarm result lacks the helper rule: ' + after.slice(-1500));
});

test('SW-4: a helper that never runs a test is not proven by the OTHER helpers\' test runs (its own steps only), though its file is right', async (t) => {
  const model = swarmModel({ lazy: '04' });
  const c = await swarmRun(model);
  t.after(() => c.h.stop());
  assert.equal(readFileSync(join(c.dir, mod('04')), 'utf8'), body('04'));
  assert.match(swarmResult(model) ?? '', /\\"proven\\":9,\\"of\\":10/);
  // The lazy helper was sent back by the engine, naming its missing test run.
  assert.ok(model.stats.requests.some((t) => t.includes('HELPER-04') && t.includes('Not done yet: your goal is not proven')), 'helper 4 was sent back');
});

test('SW-6: dependent parts run in waves: each dependent helper starts only after the helper it needs is proven; each wave runs at the same time', async (t) => {
  const model = swarmModel({ deps: true });
  const c = await swarmRun(model);
  t.after(() => c.h.stop());
  for (const id of ids) assert.equal(readFileSync(join(c.dir, mod(id)), 'utf8'), body(id));
  const { first, last } = model.stats;
  for (const id of ids.filter(depOf)) assert.ok(first.get(id) >= last.get(depOf(id)), `helper ${id} started after helper ${depOf(id)} finished`);
  assert.ok(model.stats.maxInFlight >= 5, `each wave ran at the same time (max in flight ${model.stats.maxInFlight})`);
  assert.match(swarmResult(model) ?? '', /\\"proven\\":10,\\"of\\":10,\\"waves\\":2/);
  assert.equal(c.out.goal.status, 'proven');
});

test('SW-7: a helper whose dependency is not proven is not started; its file is untouched', async (t) => {
  const model = swarmModel({ deps: true, lazy: '01' });
  const c = await swarmRun(model);
  t.after(() => c.h.stop());
  assert.equal(readFileSync(join(c.dir, mod('06')), 'utf8'), 'export const f06 = () => 0;\n');
  assert.ok(!model.stats.first.has('06'), 'helper 6 never called the model');
  assert.match(swarmResult(model) ?? '', /not started: it depends on helper 1, whose goal was not proven/);
  assert.match(swarmResult(model) ?? '', /\\"proven\\":8,\\"of\\":10/);
});
