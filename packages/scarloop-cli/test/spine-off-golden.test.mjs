// O11: with the flag off (SCARLOOP_SPINE_TRACE unset) the CLI's model requests, answer, signed audit rows and the files
// it leaves are exactly today's. This file imports NOTHING from the meter: its golden was recorded on the commit
// BEFORE any meter code existed (SCARLOOP_WRITE_SPINE_GOLDEN=1), so "off" is proven equal to today and not to "new code,
// switched off". THE COMPARED FIELD LIST (design 4, O11: "the exact field list is written in the test"):
//   requests     every model request in full: messages, tool names, request keys, maxTokens (door and run);
//   body         state, answer, endReason, instructions, per tool call {tool, state, ruleId, ruleVersion}, front verdict, and the KEY NAMES of the run body;
//   audit rows   per row only {tool, state, ruleId, ruleVersion, decision} and the key names (not actionDigest, readbackDigest, sig, prev, at);
//   events       per stream event only {type, name} and the key names;
//   files the relative paths under the Scarloop home (sizes dropped; the run folder skipped) and under the project (with
// sizes). Normalised away: uuids, ISO times, 64-hex and 32-hex digests, temp paths (<PROJECT> <HOME> <USERHOME>),
// epoch-ms clocks.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { observe, scenarioSetup } from './spine-helpers.mjs';

const GOLDEN = new URL('./fixtures/spine-off-golden.json', import.meta.url);
test('G1 O11: flag off, the requests, answer, audit rows, events and files equal the golden recorded before the meter existed', async (t) => {
  delete process.env.SCARLOOP_SPINE_TRACE;
  const c = await scenarioSetup();
  t.after(() => c.stop());
  const seen = await observe(c);
  assert.equal(c.model.doorsLeft(), 0, 'the door reply was used');
  if (process.env.SCARLOOP_WRITE_SPINE_GOLDEN === '1') {
    mkdirSync(new URL('./fixtures/', import.meta.url), { recursive: true });
    writeFileSync(GOLDEN, JSON.stringify(seen, null, 2) + '\n');
    process.stdout.write('# wrote ' + GOLDEN.pathname + '\n');
    return;
  }
  assert.ok(existsSync(GOLDEN), 'missing golden: record it on the commit before the meter');
  assert.deepEqual(seen, JSON.parse(readFileSync(GOLDEN, 'utf8')));
});
