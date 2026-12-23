// The tool window. With SCARLOOP_SPINE_TOOLS on, a coding run starts with a small pinned core (CORE@1) and every other
// granted tool is reachable through tool_search. The three safety rows, the order row, the core row and the size row,
// through the real harness with a scripted model (no spend). Flag off is O11: test/spine-off-golden.test.mjs.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIO, SCENARIO_PROMPT, scenarioSetup } from './spine-helpers.mjs';
import { CODE_GOAL, TALK_GOAL } from './front-helpers.mjs';
import { CORE_1, coreFor, spineToolsOn } from '../src/spine-tools.mjs';

const names = (req) => (req.tools ?? []).map((t) => t.name);
/** The names listed in the tool_search catalogue of a request (its description lines are "name — text"). */
const catalogue = (req) => {
  const d = (req.tools ?? []).find((t) => t.name === 'tool_search')?.description ?? '';
  return d.split('\n').map((l) => l.match(/^([A-Za-z0-9_.]+)( — .*)?$/)).filter(Boolean).map((m) => m[1]).filter((n) => /[._]/.test(n));
};

async function go(on, run, door = [CODE_GOAL]) {
  const c = await scenarioSetup({ scenario: { ...SCENARIO, door, run }, deps: on ? { spineTools: true } : { spineTools: false } });
  try {
    const out = await c.stream(SCENARIO_PROMPT, { task: SCENARIO_PROMPT });
    return { requests: c.model.runs().map((r) => r.request), body: out.body, audit: c.audit() };
  } finally { await c.stop(); }
}
const DONE = [{ text: 'ok' }];

test('T1 the flag: SCARLOOP_SPINE_TOOLS is off unless set; a seam beats the environment', () => {
  for (const v of [undefined, '', '0', 'off']) assert.equal(spineToolsOn({ SCARLOOP_SPINE_TOOLS: v }, {}), false);
  for (const v of ['1', 'on', 'true']) assert.equal(spineToolsOn({ SCARLOOP_SPINE_TOOLS: v }, {}), true);
  assert.equal(spineToolsOn({ SCARLOOP_SPINE_TOOLS: '1' }, { spineTools: false }), false);
  assert.equal(spineToolsOn({}, { spineTools: true }), true);
});

test('T2 CORE@1 holds only tools the CLI really offers (file.list is registered but not offered, so it is not in the core)', () => {
  const offered = ['file.read', 'file.write', 'file.edit', 'file.search', 'code.search', 'file.patch', 'shell.run', 'web.search', 'web.read', 'agent.delegate', 'plan.update', 'goal.set'];
  const core = coreFor({ kind: 'work', hasProject: true, offered });
  assert.ok(CORE_1.coding.includes('file.list'), 'the design table names file.list');
  assert.ok(!core.includes('file.list'));
  assert.ok(core.every((n) => offered.includes(n)));
  assert.deepEqual(core, [...core].sort(), 'sorted: the window order is the stable order');
  assert.deepEqual(coreFor({ kind: 'talk', hasProject: true, offered }), [], 'talk: none');
  assert.equal(coreFor({ kind: 'work', hasProject: false, offered }), null, 'no project folder: no pin, today\'s window');
  // a checked facet adds its family; a named tool is pinned; connector and MCP tools never
  assert.ok(coreFor({ kind: 'work', hasProject: true, offered, needs: [{ reach: 'outside', by: [] }] }).includes('web.search'));
  assert.ok(coreFor({ kind: 'work', hasProject: true, offered, needs: [{ reach: 'files', by: ['agent.delegate'] }] }).includes('agent.delegate'));
  assert.ok(!coreFor({ kind: 'work', hasProject: true, offered: [...offered, 'mcp__x__y'], needs: [{ reach: 'outside', by: ['mcp__x__y'] }] }).includes('mcp__x__y'));
});

test('T3 safety 1: the granted set is the same with the flag on and off (reachable = shown + searchable)', async () => {
  const off = await go(false, DONE);
  const on = await go(true, DONE);
  const granted = new Set(names(off.requests[0]));
  const reachable = new Set([...names(on.requests[0]), ...catalogue(on.requests[0])].filter((n) => n !== 'tool_search'));
  assert.deepEqual([...reachable].sort(), [...granted].sort());
  assert.ok(names(on.requests[0]).length < granted.size, 'and the window really is smaller: ' + names(on.requests[0]).join());
  assert.ok(names(on.requests[0]).includes('tool_search'));
});

test('T4 safety 2: at every step the tools shown are a subset of the granted set, and a held-back tool called before it is loaded is refused, its handler never reached', async () => {
  const off = await go(false, DONE);
  const granted = new Set(names(off.requests[0]));
  const on = await go(true, [{ calls: [['web.search', { query: 'scarloop' }]] }, { text: 'done' }]);
  for (const req of on.requests) for (const n of names(req)) assert.ok(granted.has(n) || n === 'tool_search' || n === 'read_spill', n + ' is not granted');
  assert.ok(!names(on.requests[0]).includes('web.search'), 'web.search is held back');
  assert.match(JSON.stringify(on.requests[1].messages), /not loaded/);
  assert.equal(on.audit.filter((l) => l.tool === 'web.search').length, 0, 'the handler was never reached');
  const invented = await go(true, [{ calls: [['shell.exec', { cmd: 'x' }]] }, { text: 'done' }]);
  assert.equal(invented.audit.filter((l) => l.tool === 'shell.exec').length, 0);
});

test('T5 safety 3: the tool_search catalogue lists only granted tools', async () => {
  const off = await go(false, DONE);
  const granted = new Set(names(off.requests[0]));
  const on = await go(true, DONE);
  const listed = catalogue(on.requests[0]);
  assert.ok(listed.length > 0, 'a catalogue exists');
  for (const n of listed) assert.ok(granted.has(n), n + ' is in the catalogue but not granted');
});

test('T6 the window order: the pinned part is sorted and the same on every step, a loaded tool is appended at the tail', async () => {
  const on = await go(true, [{ calls: [['tool_search', { query: 'web.search' }]] }, { calls: [['file.read', { path: 'notes.txt' }]] }, { text: 'done' }]);
  const first = names(on.requests[0]);
  const pinned = first.filter((n) => n !== 'tool_search');
  assert.deepEqual(pinned, [...pinned].sort(), 'the pinned part is in the stable sorted order');
  const later = names(on.requests[1]);
  assert.deepEqual(later.slice(0, first.length), first, 'the earlier window is the prefix of the later one');
  assert.ok(later.slice(first.length).includes('web.search'), 'the loaded tool is after the earlier window, at the tail: ' + later.slice(first.length).join());
  assert.ok(later.indexOf('web.search') > later.indexOf('tool_search'));
  assert.deepEqual(names(on.requests[2]).slice(0, later.length), later);
});

test('T7 size: the schema characters of a request fall by at least 25% with the core pinned (the bar, on the scripted unit)', async () => {
  const chars = (req) => JSON.stringify((req.tools ?? []).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))).length;
  const off = await go(false, DONE);
  const on = await go(true, DONE);
  const fall = 1 - chars(on.requests[0]) / chars(off.requests[0]);
  assert.ok(fall >= 0.25, 'fell by ' + (fall * 100).toFixed(1) + '%');
});

test('T8 a talk door verdict pins nothing: every tool is searchable and none shown but tool_search', async () => {
  const on = await go(true, DONE, [TALK_GOAL]);
  assert.deepEqual(names(on.requests[0]), ['tool_search']);
});
