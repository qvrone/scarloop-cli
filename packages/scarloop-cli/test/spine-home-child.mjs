// Run by test/spine-home.test.mjs in a CHILD process whose HOME is a decoy, so every constant the CLI reads from HOME
// at load time (and every homedir() call) sees the decoy. Records the scenario, replays it, and prints the decoy
// HOME's snapshot before and after the replay (the decoy holds .scarloop/decoy.txt, and the harness's project lives
// under it). NOT a test file.
import './temp-root.mjs';
import { realpathSync } from 'node:fs';
import { SCENARIO_PROMPT, scenarioSetup, snapshot } from './spine-helpers.mjs';

const decoy = realpathSync(process.env.HOME);
const got = [];
const rec = await scenarioSetup({ userHome: decoy, deps: { spine: { sink: (r) => got.push(r) } } });
await rec.stream(SCENARIO_PROMPT, { task: SCENARIO_PROMPT });
await rec.stop();
const recording = got[0];
const out = [];
const c = await scenarioSetup({ userHome: decoy, deps: { makeProvider: () => ({ name: 'spy', async chat() { throw new Error('real provider'); } }), spine: { replay: recording, sink: (r) => out.push(r) } },
  model: { provider: { name: 'unused' }, calls: [], doors: () => [], runs: () => [], doorsLeft: () => 0 } });
const before = snapshot(decoy);
await c.stream(SCENARIO_PROMPT, { task: SCENARIO_PROMPT });
const after = snapshot(decoy);
await c.stop();
console.log('RESULT ' + JSON.stringify({ home: process.env.HOME, before, after, completed: out[0]?.replay?.completed ?? null, realGateway: out[0]?.counters?.realGateway ?? null }));
process.exit(0);
