// front door, part 4 (T9): the catalogue the door builds for each request, the census of every tool, the import
// boundary and the run-state source test. Written before the code: `src/front-door.mjs` does not exist, so the module
// tests fail at needModule (one clear message each); the harness-level tests fail on the missing door; the static
// source test fails on the missing runState().
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { chmodSync } from 'node:fs';
import {
  M1, M1_GOAL, WS, doorSetup, goalOf, need, needModule, section, until, mkdtempSync, writeFileSync, join, tmpdir, existsSync,
} from './front-helpers.mjs';
import { createAuditSink } from '../src/audit-sink.mjs';
import { SKILL_TOOL_PREFIX } from '../src/skills.mjs';

const runtime = await import('../dist/runtime.mjs');
const SRC = (name) => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const STATE_KEYS = ['keptRulesNow', 'learnedRowsNow', 'skillsNow', 'allowedNow', 'proposeRoot', 'projectRoot', 'helperRunner', 'swarmRunner', 'teamRunner', 'currentTeam', 'asker', 'writeGuard', 'rlmModel', 'runMonitor', 'stepListener'];

/** The gateway the harness builds, with stub ports, so its tool list can be read without a harness (every tool is registered). */
async function gatewayNames() {
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-census-'));
  const sink = createAuditSink({ write: async () => ({ rec: {}, line: '' }), governance: () => undefined, onLine: () => {} });
  const { gateway } = await runtime.createLocalGateway({
    mcp: [], skills: { list: () => [], recheck: () => null }, workspaceId: WS, notesDir: join(dir, 'n'), fs: fsp, auditSink: sink,
    envSet: { resolve: async () => ({ value: 'x', fingerprint: 'f' }), restoreDir: join(dir, 'r') }, projectRoot: () => dir,
    helperRunner: () => null, swarmRunner: () => null, teamRunner: () => null, teamRecorder: async () => ({}), asker: () => null, rlmModel: () => null, runMonitor: () => null,
    keptRules: () => [], learnedTools: { rows: () => [], allowedSteps: () => null, proposed: () => {} }, worldDataDir: join(dir, 'w'), checkpointDir: join(dir, 'c'), sandboxRunner: () => null,
  });
  return gateway.list().map((d) => d.name).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// The census (RF-5, D2): a new tool without a decision fails the build.
test('T9 RF-5 S44: census: every name in gateway.list() and in the CODING list has a TOOL_CLASS decision, and the table is frozen', async () => {
  const { TOOL_CLASS } = await needModule('../src/front-door.mjs');
  assert.ok(Object.isFrozen(TOOL_CLASS), 'TOOL_CLASS is frozen: nothing edits it at run time');
  const names = await gatewayNames();
  assert.ok(names.length >= 20 && names.includes('file.read') && names.includes('web.read'), 'the census sees the real gateway: ' + names.join(' '));
  const missing = names.filter((n) => !(n in TOOL_CLASS) && !n.startsWith('mcp__'));
  assert.deepEqual(missing, [], 'tools with no decision (add a row to TOOL_CLASS, deliberately): ' + missing.join(', '));
  const coding = /const CODING = \[([^\]]+)\]/.exec(SRC('harness.mjs'))[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1));
  assert.ok(coding.length >= 15, 'the CODING list was read from the harness source');
  assert.deepEqual(coding.filter((n) => !(n in TOOL_CLASS)), [], 'every CODING name has a decision');
  // The decisions the doc states (section 4), so a quiet edit of a row is seen.
  const klass = (n) => JSON.stringify(TOOL_CLASS[n]);
  for (const n of ['web.search', 'web.read']) assert.match(klass(n), /web_read/, n + ' covers web_read');
  for (const n of ['file.read', 'file.write', 'shell.run', 'code.search']) assert.match(klass(n), /files/, n + ' covers files');
  assert.doesNotMatch(klass('shell.run'), /outside|web_read|device/, 'shell.run is classed files-only (decision, section 4, F13)');
  for (const n of ['plan.update', 'goal.set', 'tool.propose', 'env.set', 'agent.delegate', 'agent.swarm']) assert.doesNotMatch(klass(n), /files|web_read|outside|device/, n + ' adds no reach');
});

test('T9 RF-5 RF-18 S44b: census of name FAMILIES: every prefix the harness offers beyond the tool names (learned__, skill__, mcp__) has one decision', async () => {
  const { TOOL_CLASS } = await needModule('../src/front-door.mjs');
  const src = SRC('harness.mjs');
  const prefixes = new Set([...src.matchAll(/['"]([a-z]+__)['"]/g)].map((m) => m[1]));
  prefixes.add(SKILL_TOOL_PREFIX);
  for (const want of ['learned__', 'skill__', 'mcp__']) assert.ok(prefixes.has(want), 'the family ' + want + ' is read from the harness source');
  const keys = Object.keys(TOOL_CLASS).map((k) => k.replace(/\*$/, ''));
  for (const p of prefixes) assert.ok(keys.includes(p), 'the family ' + p + ' has no TOOL_CLASS decision');
  assert.match(JSON.stringify(TOOL_CLASS[Object.keys(TOOL_CLASS).find((k) => k.replace(/\*$/, '') === 'learned__')]), /files/, 'learned__ covers files only (they run in the sandbox)');
  assert.match(JSON.stringify(TOOL_CLASS[Object.keys(TOOL_CLASS).find((k) => k.replace(/\*$/, '') === 'skill__')]), /files/, 'skill__ covers files only');
  // The family rows are found by the lookup, not only present in the table.
  const { buildCatalogue } = await needModule('../src/front-door.mjs');
  for (const fam of ['learned__', 'skill__']) { const c = buildCatalogue({ tools: [{ name: fam + 'x', risk: 'write' }], coding: [], mcp: [], canWrite: true, writable: true, mode: 'edit', acp: [], connectors: [] }); assert.deepEqual([c.unclassified, c.rows.map((r) => r.covers)], [[], [['files']]], fam + ' is classified by the lookup'); }
});

// ---------------------------------------------------------------------------------------------------------------
// I8: the door never widens a run and imports no gate, policy, provider or ledger module.
test('I8 S18: src/front-door.mjs imports only node: modules and plain helpers, never a gate, policy, provider, ledger, gateway, harness or ACP module', () => {
  assert.ok(existsSync(new URL('../src/front-door.mjs', import.meta.url)), 'src/front-door.mjs does not exist yet (A4-min is not built)');
  const src = SRC('front-door.mjs');
  const specs = [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const bad = specs.filter((s) => !s.startsWith('node:') && /gate|policy|provider|ledger|gateway|harness|acp|keystore|device-login|local-runtime|dist\//i.test(s));
  assert.deepEqual(bad, [], 'forbidden imports: ' + bad.join(', '));
  assert.ok(src.length < 40_000, 'the door stays small (target about 340 lines)');
  const lines = src.split('\n').length;
  assert.ok(lines <= 600, 'front-door.mjs is ' + lines + ' lines (target 340)');
});

// ---------------------------------------------------------------------------------------------------------------
// 5.1a: the 15 run-scoped variables, kept honest by the source (S46, S47).
test('T9 RF-18 S46 S47: the run-scoped `let`s that agentRunHeld assigns, plus stepListener, are EXACTLY the 15 keys of runState(); a sixteenth would turn this red (S2c r2: agentRunHeld now assigns one more name the scan matches, `r`)', () => {
  const src = SRC('harness.mjs');
  const at = src.indexOf('  async function agentRunHeld(');
  assert.ok(at > 0, 'agentRunHeld is found');
  const declared = new Set([...src.slice(0, at).matchAll(/^ {2}let (\w+)\b/gm)].map((m) => m[1]));
  const body = src.slice(at, src.indexOf('\n  }\n', at));
  const assigned = new Set([...body.matchAll(/^\s+(\w+) = /gm)].map((m) => m[1]).filter((n) => declared.has(n)));
  assigned.add('stepListener'); // set by the stream route before agentRun, reset by the route's own finally (5.1a)
  // r2: the memory save's memWrite (inside agentRunHeld) assigns `r = await runTools.invoke(...)` on its own line, and
  // a two-space `let r` stands earlier in the file (liveFileStart), so the scan counts `r`. It is memWrite's own
  // block-scoped `let r`, released when the call returns, so runState() keeps its 15 keys (front-door.test.mjs I1).
  assert.deepEqual([...assigned].sort(), [...STATE_KEYS, 'r'].sort(), 'run-scoped variables assigned in agentRunHeld vs the 15 keys of 5.1a (plus memWrite\'s `r`)');
  assert.match(src, /deps\.runStateProbe/, 'the harness object exposes runState() only when deps.runStateProbe is true (5.1a); S46/S47 compare its keys with the list above');
  assert.match(src, /runState\s*:|runState\s*\(\)\s*\{|runState\s*=\s*\(/, 'and a runState function exists on it');
});

// ---------------------------------------------------------------------------------------------------------------
// The builder: deterministic, and every input matters (S42). Seen through the Checked line of a CANNOT answer.
async function checkedLine({ mcp = [], acp = false, mode = undefined, stale = false, goal = M1_GOAL } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'scarloop-bin-'));
  if (acp) { writeFileSync(join(bin, 'qv-fake-agent'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'qv-fake-agent'), 0o755); }
  const c = await doorSetup({ door: [goal], mcp, deps: { acpAgents: { agent: { command: 'qv-fake-agent', args: [], label: 'Agent' } }, env: { ...process.env, PATH: bin } } });
  try {
    if (stale) c.clock.t += 400_000;
    const r = await c.stream(M1, { task: M1, ...(mode ? { mode } : {}) });
    assert.ok(r.body.front, 'the door ran');
    return { line: section(r.body.answer, 'Checked:')[0], verdict: r.body.front.verdict };
  } finally { await c.stop(); }
}

test('T9 S42: the catalogue builder is deterministic, and changing one input at a time (an MCP tool, its trust, an installed ACP agent, read mode, a stale sign-in) changes what the answer says was checked (S2c r2: a stale sign-in is no longer one of those inputs: write tools are offered whatever the sign-in, so it is dropped)', async () => {
  const base = await checkedLine({});
  assert.ok(base.line, 'there is a Checked line');
  assert.deepEqual(await checkedLine({}), base, 'the same inputs give the same output');
  const write = [{ server: 'mailer', tools: ['send'], trust: { send: 'write' } }];
  // r2: no 'trusted write tool, stale sign-in' variant. With no run-start latch a stale sign-in does not change the
  // offered tools (canWrite is the mode alone; each write is checked when it lands), so a trusted write tool is not
  // off for this run on a stale sign-in and its Checked line is the 'that tool trusted' line. In read mode a stale
  // sign-in still adds its reason to the tool that is off (front-door.test.mjs I6 RF-4, RF-21).
  const variants = {
    'an MCP tool added': await checkedLine({ mcp: [{ server: 'mailer', tools: ['send'], trust: {} }] }),
    'that tool trusted': await checkedLine({ mcp: write }),
    'an ACP agent installed': await checkedLine({ acp: true }),
    'trusted write tool, read mode': await checkedLine({ mcp: write, mode: 'read' }),
  };
  const seen = new Set([base.line]);
  for (const [what, v] of Object.entries(variants)) {
    assert.notEqual(v.line, base.line, what + ' did not change the Checked line');
    seen.add(v.line);
  }
  assert.ok(seen.size >= 5, 'the inputs are told apart, not collapsed (S42: ignoring one input collapses two lines)');
  assert.match(variants['trusted write tool, read mode'].line, /off for this run/);
});

test('T9 S43: two MCP specs with the same id make the catalogue builder throw', async (t) => {
  const { buildCatalogue } = await needModule('../src/front-door.mjs');
  const facts = { tools: [], coding: [], mcp: [{ name: 'mcp__mailer__send', trusted: 'write' }, { name: 'mcp__mailer__send', trusted: 'read' }], canWrite: true, writable: true, mode: 'auto', acp: [], connectors: [] };
  assert.throws(() => buildCatalogue(facts), /duplicate catalogue id mcp__mailer__send/, 'a duplicate id must stop the builder: two rows of one id would let the second hide the first');
  assert.doesNotThrow(() => buildCatalogue({ ...facts, mcp: [facts.mcp[0]] }), 'control: one spec of that name builds');
});

test('T9 S43b: a duplicate MCP id reaching the harness door falls open loudly: why "fault", a visible line, an events line, and the run goes on', async (t) => {
  // Real MCP loading cannot produce a duplicate, so the facts seam injects one.
  const facts = [{ name: 'mcp__mailer__send', trusted: 'write' }, { name: 'mcp__mailer__send', trusted: 'read' }];
  const c = await doorSetup({ door: [M1_GOAL], deps: { frontDoorFacts: (f) => ({ ...f, mcp: facts }) } });
  t.after(() => c.stop());
  const r = await c.stream(M1, { task: M1 });
  assert.equal(r.status, 200);
  assert.equal(r.body.front?.verdict, 'unknown');
  assert.equal(r.body.front?.why, 'fault');
  const lines = [r.body.front?.line, ...r.events.filter((e) => e.type === 'front').map((e) => e.line)].filter(Boolean);
  assert.ok(lines.includes('front door: the check could not run (fault); running as usual'), JSON.stringify(lines));
  assert.deepEqual([...r.body.instructions].sort(), ['AGENTS.md', 'CLAUDE.md'], 'the run went today\'s way');
  assert.notEqual(r.body.state, 'REFUSED', 'a fault never refuses');
  assert.equal(c.model.doors().length, 0, 'the builder threw before any door call');
  assert.equal((await until(() => c.events().at(-1)))?.why, 'fault', 'an events line records it');
});
