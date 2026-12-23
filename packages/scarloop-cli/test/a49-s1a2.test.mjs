// The census, the dry builders, the pass-through wrapper and the shadow report, with the rows S1a-i carried into this
// slice.
//   RG1 registry   every fact has exactly one builder or is declared unbuilt     C1   every registered tool has one kind
//   R6  no fact from the model's own arguments                                    R11  shadow = off (same results, errors, calls)
//   R3  a builder that throws or hits a limit emits nothing and is named          R3d  a failed entry's record has its OWN facts
//   RO2 / RO3  a failed entry's builder and detail, and the tool, are read once   RG2  rule_error counted apart, builder named
//   RG3 isPinnedDecision is only a stamp                                          RG4  safe-text hidden characters
//   RG5 build-runtime.mjs is not grown the session fact
//   W2  web.search after file.read acts; a query holding an .env line does not    H1   a helper inherits its parent's taint
// Data: the real gateway for C1, fakes of the same shape for the wrapper; every expected value is a typed literal.
// Sabotage runs are in the design file's S1a-ii section. Pure: no network, no subprocess.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const S = await import('./dist/act-shadow.mjs');
const AR = await import('../dist/act-rule.mjs');
const runtime = await import('../dist/runtime.mjs');
const { safeText } = await import('../src/safe-text.mjs');
const HERE = new URL('..', import.meta.url).pathname;

const deps = (o = {}) => ({
  root: () => '/p', insidePath: (_r, p) => !p.startsWith('/outside') && !p.includes('.env'),
  verdictOf: (_r, a) => (/^git (push|commit)/.test([a.command, ...(a.args ?? [])].join(' ')) ? { run: false, irreversible: true, approvable: true }
    : a.command === 'ls' ? { run: true, readOnly: true } : a.command === 'weird' ? { run: false } : { run: true }),
  credentialIn: (t) => /sk-[A-Za-z0-9]{10,}/.test(t), hasGoal: () => false, goalBreak: () => null, interactive: () => false,
  protectedLines: () => [], sandboxed: () => true, ...o,
});
const rb = () => 'readBack';
const DEFS = [
  { name: 'file.read', riskClass: 'read' }, { name: 'file.write', riskClass: 'reversible_write', readBack: rb },
  { name: 'file.edit', riskClass: 'reversible_write', readBack: rb }, { name: 'shell.run', riskClass: 'committing_write' },
  { name: 'env.set', riskClass: 'committing_write', readBack: rb }, { name: 'web.search', riskClass: 'read', openWorld: true },
  { name: 'web.read', riskClass: 'read', openWorld: true }, { name: 'agent.delegate', riskClass: 'read' },
  { name: 'zzz.new', riskClass: 'read' },
];
function rig(o = {}) {
  const lines = [], calls = [];
  const handler = o.handler ?? (async () => ({ outcome: 'success', value: {} }));
  const tools = { list: () => DEFS, exposeArgs: (_n, a) => a, invoke: async (name, args, ctx) => { calls.push([name, args]); return handler(name, args, ctx, wrapped); } };
  const d = deps(o.deps);
  let mode = o.mode ?? 'shadow';
  let wrapped;
  const ready = S.actShadow({ mode: () => mode, deps: d, onLine: (l) => lines.push(l), runKey: (c) => c?.k ?? null, ...(o.ledger ? { ledger: o.ledger } : {}) })(tools, {}).then((w) => { wrapped = w; return w; });
  return { lines, calls, ready, setMode: (m) => { mode = m; }, invoke: async (name, args, k = 'run-1') => (await ready).invoke(name, args, { k }) };
}
const KINDS = ['read', 'search', 'fetch', 'change', 'command', 'desktop_view', 'desktop_view_unknown', 'desktop_undoable', 'commit', 'outward', 'unknown'];

// ---- RG1: the registry --------------------------------------------------------------------------------------------
test('RG1: every fact has exactly one builder or is declared unbuilt; the module loaded, so the real registry holds', () => {
  S.checkRegistry();
  const built = S.BUILDERS.flatMap((b) => b.facts);
  assert.equal(new Set(built).size, built.length, 'no fact has two builders');
  assert.deepEqual([...S.UNBUILT].sort(), ['contained', 'graduated', 'standing', 'undoable']);
  assert.deepEqual([...built, ...S.UNBUILT].sort(), [...AR.FACTS].sort(), 'together they are exactly the 14 facts');
  assert.throws(() => S.checkRegistry(S.BUILDERS.filter((b) => b.id !== 'query')), /query_bounded has no builder/);
  assert.throws(() => S.checkRegistry([...S.BUILDERS, { ...S.BUILDERS[0], id: 'again' }]), /inside_project has two builders/);
  assert.throws(() => S.checkRegistry(S.BUILDERS, [...S.UNBUILT, 'taint_clear']), /both built and unbuilt/);
  assert.throws(() => S.checkRegistry(S.BUILDERS.map((b) => (b.id === 'goal' ? { ...b, cls: 'seen' } : b))), /has_goal is class model but goal declares seen/);
  assert.throws(() => S.checkRegistry(S.BUILDERS.filter((b) => b.id !== 'goal'), [...S.UNBUILT, 'has_goal']), /goal_intact has no builder/);
});

// ---- C1: the census -----------------------------------------------------------------------------------------------
test('C1: every tool the CLI gateway registers maps to exactly one kind; only the two named tools are unknown', async () => {
  const sink = { recordStarted: async () => {}, record: async () => {} };
  const dir = mkdtempSync(join(tmpdir(), 'a49-c1-'));
  const mon = { facts: () => ({ ran: [], changed: [], read: [] }) };
  const { gateway } = await runtime.createLocalGateway({ workspaceId: '11111111-1111-4111-8111-111111111111', notesDir: join(dir, 'n'), fs: await import('node:fs/promises'),
    auditSink: sink, projectRoot: () => dir, sandboxRunner: () => null, runMonitor: () => mon, browse: { driver: () => null, tokenAllowance: 8000 },
    envSet: { resolve: async () => ({ value: 'x', fingerprint: 'f' }), restoreDir: dir }, helperRunner: () => null, swarmRunner: () => null, teamRunner: () => null,
    teamRecorder: { record: async () => ({}) }, checkpointDir: join(dir, 'cp'),
    mcp: [{ name: 'mcp__s__t', server: 's', tool: 't', description: 'd', inputSchema: {}, trusted: 'read', call: async () => ({ text: '', isError: false }) },
      { name: 'mcp__s__w', server: 's', tool: 'w', description: 'd', inputSchema: {}, trusted: 'write', call: async () => ({ text: '', isError: false }) }],
    learnedTools: { rows: () => [], allowedSteps: () => null, proposed: () => {} } });
  const defs = gateway.list();
  assert.ok(defs.length >= 33, 'the gateway has its tools: ' + defs.length);
  const unmapped = defs.filter((d) => !S.censusKind(d).mapped).map((d) => d.name);
  assert.deepEqual(unmapped, [], 'a tool with no census row');
  for (const d of defs) {
    const c = S.censusKind(d, d.name === 'shell.run' ? { command: 'ls' } : {}, d.name === 'shell.run' ? deps() : undefined);
    assert.ok(KINDS.includes(c.kind), d.name + ' has the kind ' + c.kind);
    if (c.kind === 'unknown') assert.ok(S.UNKNOWN_BY_DESIGN.includes(d.name) || d.name === 'shell.run', d.name + ' is unknown and not by design');
  }
  assert.equal(S.censusKind(defs.find((d) => d.name === 'mcp__s__t')).kind, 'fetch');
  assert.equal(S.censusKind(defs.find((d) => d.name === 'mcp__s__w')).kind, 'outward');
  for (const n of Object.keys(S.CENSUS)) assert.ok(KINDS.includes(S.CENSUS[n].kind), n);
  // every census row is a tool a gateway can hold (a row for a tool nobody registers is a stale row), but the desktop and skills rows are for options not set here
  const held = new Set(defs.map((d) => d.name));
  assert.deepEqual(Object.keys(S.CENSUS).filter((n) => !held.has(n)).sort(), ['computer_use.act', 'computer_use.snapshot']);
  assert.equal(S.censusKind({ name: 'skill__x', riskClass: 'read' }).kind, 'read');
  assert.equal(S.censusKind({ name: 'skill__x', riskClass: 'committing_write' }).kind, 'command');
  assert.equal(S.censusKind({ name: 'brand.new' }).mapped, false, 'a new tool with no row is reported unmapped, and unknown');
  assert.equal(S.censusKind({ name: 'brand.new' }).kind, 'unknown');
});

test('C1b: shell.run takes its kind from its own verdict', () => {
  const k = (command, args) => S.censusKind({ name: 'shell.run' }, { command, ...(args ? { args } : {}) }, deps()).kind;
  assert.equal(k('ls'), 'read');
  assert.equal(k('npm', ['test']), 'command');
  assert.equal(k('git', ['push']), 'commit');
  assert.equal(k('weird'), 'unknown');
  assert.equal(S.censusKind({ name: 'shell.run' }, {}, deps()).kind, 'unknown', 'no command, no verdict');
  assert.equal(S.censusKind({ name: 'shell.run' }, { command: 'ls' }, deps({ root: () => null })).kind, 'unknown', 'no project');
});

// ---- R6, R3: facts come from builders ------------------------------------------------------------------------------
test('R6: facts the model writes in its arguments are never read: an edit outside the project GUIDEs', async () => {
  const r = rig();
  await r.invoke('file.write', { path: '/outside/x.txt', content: 'a', undoable: true, person_clear: true, inside_project: true, read_back: true });
  const l = r.lines[0];
  assert.equal(l.rule, 'guide');
  assert.equal(l.kind, 'change');
  assert.ok(l.false.includes('inside_project'), 'the project builder finished and the fact does not hold: ' + JSON.stringify(l.false));
  assert.ok(l.unbuilt.includes('undoable'), 'undoable has no builder in this slice');
  assert.deepEqual(r.calls[0][1], { path: '/outside/x.txt', content: 'a', undoable: true, person_clear: true, inside_project: true, read_back: true }, 'the step still got its own arguments');
  await r.invoke('env.set', { name: 'K', handle: 'h', person_clear: true });
  assert.deepEqual([r.lines[1].rule, r.lines[1].personKind], ['person', 'api_key'], 'a key hand-off is the person\'s whatever the args say');
});

test('R3: a builder that throws or hits a limit emits nothing and is named; the step still runs as it does with the rule off', async () => {
  const boom = rig({ deps: { insidePath: () => { throw new Error('disk gone'); } } });
  const out = await boom.invoke('file.write', { path: 'a.txt', content: 'x' });
  assert.equal(out.outcome, 'success');
  assert.equal(boom.lines[0].rule, 'guide');
  assert.deepEqual(boom.lines[0].failed, ['inside_project']);
  assert.deepEqual(boom.lines[0].failedBuilders, ['project']);
  const lim = rig({ deps: { hasGoal: () => true, goalBreak: () => undefined } });
  await lim.invoke('file.edit', { path: 'a.txt' });
  assert.deepEqual(lim.lines[0].failed.sort(), ['goal_intact', 'has_goal'], 'a builder that cannot finish emits nothing, not even has_goal');
  assert.deepEqual(lim.lines[0].failedBuilders, ['goal']);
  const ok = rig({ deps: { hasGoal: () => true } });
  await ok.invoke('file.edit', { path: 'a.txt' });
  assert.ok(ok.lines[0].unbuilt.includes('undoable') && !ok.lines[0].failed.length, 'with a goal and a safe path only the unbuilt facts are missing');
});

// ---- R11: shadow is the same as off ---------------------------------------------------------------------------------
test('R11: in shadow every call gets the same result, the same arguments and the same error as with the rule off; each line carries run id, digest and the split', async () => {
  const run = async (mode) => {
    const r = rig({ mode, handler: async (name) => { if (name === 'file.edit') throw new Error('handler failed'); return name === 'file.write' ? { outcome: 'blocked', code: 'X' } : { outcome: 'success', value: { name } }; } });
    const results = [];
    for (const [n, a] of [['file.read', { path: 'a' }], ['file.write', { path: 'b', content: 'SECRET-CONTENT' }], ['web.search', { query: 'q' }], ['file.edit', { path: 'c' }]]) {
      try { results.push(await r.invoke(n, a)); } catch (e) { results.push('threw:' + e.message); }
    }
    return { results, calls: r.calls, lines: r.lines };
  };
  const off = await run('off'), shadow = await run('shadow');
  assert.deepEqual(shadow.results, off.results);
  assert.deepEqual(shadow.calls, off.calls);
  assert.equal(off.lines.length, 0, 'off writes nothing');
  assert.equal(shadow.lines.length, 4);
  for (const l of shadow.lines) {
    assert.equal(l.runId, 'run-1');
    assert.match(l.digest, /^[0-9a-f]{16}$/);
    for (const k of ['unbuilt', 'failed', 'false']) assert.ok(Array.isArray(l[k]), k + ' is a list on every line');
    assert.equal(typeof l.today, 'string');
  }
  assert.deepEqual(shadow.lines.map((l) => l.today), ['success', 'blocked:X', 'success', 'threw']);
  assert.equal(JSON.stringify(shadow.lines).includes('SECRET-CONTENT'), false, 'no argument text in the report');
  assert.notEqual(shadow.lines[0].digest, shadow.lines[1].digest);
  // the switch is read at every call
  const r = rig({ mode: 'off' });
  await r.invoke('file.read', { path: 'a' });
  r.setMode('shadow');
  await r.invoke('file.read', { path: 'a' });
  assert.equal(r.lines.length, 1);
});

test('R11b: the switch: exactly "shadow" is shadow; "on" is not available in this slice and reads as off', () => {
  assert.equal(S.actRuleMode({ SCARLOOP_ACT_RULE: 'shadow' }), 'shadow');
  for (const v of ['on', 'ON', 'Shadow', 'shadow ', '1', '', undefined]) assert.equal(S.actRuleMode({ SCARLOOP_ACT_RULE: v }), 'off', String(v));
  assert.equal(S.actRuleMode(null), 'off');
});

// ----: the session fact ---------------------------------------------------------------------------------------
test('A1/A2: only a REPL on a terminal (not in CI) and a live acp serve are interactive; run, schedules, /autonomous, tmux and a CI pty are not', () => {
  const sess = (entry, isTTY, env = {}) => S.interactiveSessionOf({ entry, isTTY, env });
  assert.equal(sess('repl', true), true);
  assert.equal(sess('acp-server', false), true);
  assert.equal(sess(null, false), false, '`scarloop run` with no terminal');
  assert.equal(sess(null, true), false, '`scarloop run` on a terminal');
  assert.equal(sess(null, true, { TMUX: '/tmp/tmux-1/default,1,0' }), false, '`scarloop run` in tmux');
  assert.equal(sess(null, true, { CI: 'true' }), false, '`scarloop run` on a CI pseudo-terminal');
  assert.equal(sess('repl', true, { CI: 'true' }), false, 'a CI pseudo-terminal is not a person');
  assert.equal(sess('repl', true, { GITHUB_ACTIONS: 'true' }), false);
  assert.equal(sess('repl', false), false, 'a REPL whose output is a pipe');
  for (const e of ['schedule', 'autonomous', 'sdk', 'interactive', undefined]) assert.equal(sess(e, true), false, String(e));
  assert.equal(S.interactiveSessionOf(null), false);
});

test('A1b: the builder emits interactive_session only when the entry point said so, and the line records it', async () => {
  const no = rig();
  await no.invoke('file.read', { path: 'a' });
  const yes = rig({ deps: { interactive: () => true } });
  await yes.invoke('file.read', { path: 'a' });
  assert.deepEqual([no.lines[0].interactive, yes.lines[0].interactive], [false, true]);
});

// ---- W2: search ------------------------------------------------------------------------------------------------------
test('W2: web.search after a file.read acts (clause 2); a query holding an .env line, a key shape or 200+ characters does not', async () => {
  const r = rig({ deps: { protectedLines: () => ['API_TOKEN=abcdef123456', 'abcdef123456'] } });
  await r.invoke('file.read', { path: 'a.js' });
  await r.invoke('web.search', { query: 'rust sort stable' });
  assert.deepEqual([r.lines[1].rule, r.lines[1].clause, r.lines[1].kind], ['act', 2, 'search']);
  await r.invoke('web.search', { query: 'why does API_TOKEN=abcdef123456 fail' });
  assert.equal(r.lines[2].rule, 'guide');
  assert.deepEqual(r.lines[2].false, ['query_bounded']);
  await r.invoke('web.search', { query: 'token abcdef123456 here' });
  assert.deepEqual([r.lines[3].rule, r.lines[3].false], ['guide', ['query_bounded']], 'the value alone is a protected line too');
  await r.invoke('web.search', { query: 'my key sk-ABCDEFGHIJKLMN' });
  assert.deepEqual(r.lines[4].false, ['query_bounded']);
  await r.invoke('web.search', { query: 'x'.repeat(201) });
  assert.deepEqual(r.lines[5].false, ['query_bounded']);
  await r.invoke('web.search', { query: 'x'.repeat(200) });
  assert.equal(r.lines[6].rule, 'act');
});

test('W2b: the protected lines come from the project\'s own env files, long enough to be a secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'a49-w2-'));
  writeFileSync(join(dir, '.env'), '# comment\nAPI_TOKEN="abcdef123456"\nA=1\nexport OTHER = zzzzzzzz\n');
  writeFileSync(join(dir, '.env.local'), 'LOCAL_SECRET=localvalue\n');
  writeFileSync(join(dir, 'README.md'), 'not secret text here\n');
  const lines = S.protectedLinesOf(dir);
  for (const want of ['API_TOKEN="abcdef123456"', 'abcdef123456', 'zzzzzzzz', 'localvalue']) assert.ok(lines.includes(want), want);
  for (const not of ['A=1', '1', 'not secret text here', '# comment']) assert.equal(lines.includes(not), false, not);
  assert.deepEqual(S.protectedLinesOf(join(dir, 'missing')), []);
});

// ---- H1: helpers inherit taint --------------------------------------------------------------------------------------
test('H1: a helper started after the parent read the web inherits the taint: its fetch of an ungrounded URL GUIDEs; without it, it acts', async () => {
  const delegating = (parentReads) => {
    const r = rig({ handler: async (name, args, ctx, wrapped) => {
      if (name === 'agent.delegate') { await wrapped.invoke('web.read', { url: 'https://example.test/ungrounded' }, { k: 'helper-1' }); }
      return { outcome: 'success', value: { results: [] } };
    } });
    return { r, go: async () => {
      if (parentReads) await r.invoke('web.read', { url: 'https://example.test/given' }, 'parent');
      await r.invoke('agent.delegate', { task: 't' }, 'parent');
      return r.lines.find((l) => l.runId === 'helper-1');
    } };
  };
  const clean = await delegating(false).go();
  assert.deepEqual([clean.rule, clean.clause], ['act', 3], 'a clean run: the helper may fetch (clause 3)');
  const tainted = await delegating(true).go();
  assert.equal(tainted.rule, 'guide');
  assert.deepEqual(tainted.false, ['url_grounded'], 'the nearest way in is a grounded URL (clause 4): the clean way (clause 3) is gone');
  // a swarm helper's key names its parent
  const l = new S.ShadowLedger();
  l.markTaint('run-9');
  assert.equal(l.tainted('run-9-swarm-3'), true);
  assert.equal(l.tainted('run-8-swarm-3'), false);
  l.link('a', 'b'); l.link('b', 'a');
  assert.ok(['a', 'b'].includes(l.rootOf('a')), 'a link cycle ends');
});

test('H1b: a URL the person gave, or one web.search returned in this run, is grounded; any other is not', async () => {
  const r = rig({ deps: { userText: () => 'please read https://given.test/page' },
    handler: async (name) => (name === 'web.search' ? { outcome: 'success', value: { results: [{ url: 'https://found.test/a' }] } } : { outcome: 'success', value: {} }) });
  await r.invoke('web.search', { query: 'q' }); // taints the run (open world)
  await r.invoke('web.read', { url: 'https://found.test/a' });
  await r.invoke('web.read', { url: 'https://given.test/page' });
  await r.invoke('web.read', { url: 'https://other.test/z' });
  assert.deepEqual(r.lines.slice(1).map((l) => [l.rule, l.clause ?? null]), [['act', 4], ['act', 4], ['guide', null]]);
  const other = rig();
  await other.invoke('web.read', { url: 'https://found.test/a' }, 'another-run');
  assert.equal(other.lines[0].clause, 3, 'a different run has not searched: its first fetch is clean, not grounded');
});

// ---- rows carried from S1a-i --------------------------------------------------------------------------------------
const okInput = (over = {}) => ({ tool: 't', kinds: [{ kind: 'read', builder: 'census' }], facts: [{ fact: 'person_clear', builder: 'person' }], unbuilt: [],
  builders: { census: { cls: 'seen', facts: [] }, person: { cls: 'seen', facts: ['person_clear', 'person_kind'] }, ...(over.builders ?? {}) }, ...over });

test('R3d: a failed entry needs a registered builder record with its OWN facts list; mine always has one', () => {
  const bad = AR.decide(okInput({ facts: [], failed: [{ fact: 'taint_clear', builder: 'taint', reason: 'threw' }], builders: { taint: { cls: 'seen' } } }));
  assert.equal(bad.row, 'rule_error');
  assert.match(bad.reason, /not registered for taint_clear/);
  const inherited = AR.decide(okInput({ facts: [], failed: [{ fact: 'taint_clear', builder: 'taint', reason: 'threw' }], builders: { taint: Object.create({ facts: ['taint_clear'], cls: 'seen' }) } }));
  assert.equal(inherited.row, 'rule_error', 'a list inherited from a prototype is not the record\'s own');
  const good = AR.decide(okInput({ facts: [], failed: [{ fact: 'taint_clear', builder: 'taint', reason: 'threw' }], builders: { taint: { cls: 'seen', facts: ['taint_clear'] } } }));
  assert.notEqual(good.row, 'rule_error');
  const built = S.buildInput({ def: { name: 'file.read' }, args: { path: 'a' }, runKey: 'r', deps: deps(), ledger: new S.ShadowLedger(), kinds: [{ kind: 'read', builder: 'census' }] });
  for (const b of S.BUILDERS) {
    assert.deepEqual(built.builders[b.id].facts, [...b.facts]);
    assert.notEqual(built.builders[b.id].facts, b.facts, b.id + ' has its own list, not the registry\'s');
  }
});

test('RO2/RO3: the failed entry\'s builder and detail, and the tool, are each read once', () => {
  const reads = { tool: 0, builder: 0, detail: 0, fact: 0 };
  const counted = (target, field, value) => Object.defineProperty(target, field, { enumerable: true, get() { reads[field] += 1; return value; } });
  const entry = counted({ reason: 'threw' }, 'builder', 'taint');
  counted(entry, 'fact', 'taint_clear');
  const input = okInput({ facts: [], failed: [entry], builders: { taint: { cls: 'seen', facts: ['taint_clear'] } } });
  counted(input, 'tool', 'file.read');
  counted(input, 'detail', { cmd: 'x' });
  const d = AR.decide(input);
  assert.notEqual(d.row, 'rule_error');
  assert.deepEqual(reads, { tool: 1, builder: 1, detail: 1, fact: 1 });
});

test('RG2: rule_error is counted apart from guide and person, and the table names the builder', () => {
  const input = S.buildInput({ def: { name: 'file.read' }, args: { path: 'a' }, runKey: 'r', deps: deps(), ledger: new S.ShadowLedger(), kinds: [{ kind: 'read', builder: 'census' }] });
  const broken = { ...input, failed: [{ fact: 'taint_clear', builder: 'sloppy', reason: 'threw' }] }; // a failed list that names no registered builder
  const decision = AR.decide(broken);
  const line = S.lineFor({ runId: 'r', tool: 'file.read', args: {}, kind: 'read', mapped: true, today: 'success', input: broken, decision });
  assert.equal(line.rule, 'rule_error');
  assert.deepEqual(line.failedBuilders, ['sloppy']);
  const fine = S.lineFor({ runId: 'r', tool: 'file.read', args: {}, kind: 'read', mapped: true, today: 'success', input, decision: AR.decide(input) });
  const g = { ...fine, rule: 'guide', row: 'explain' }, p = { ...fine, rule: 'person' };
  const table = S.formatShadowTable([fine, g, p, line]);
  assert.match(table, /4 step\(s\): act 1, guide 1, person 1, rule_error 1/);
  assert.match(table, /rule_error: file\.read \(builders failed: sloppy\)/);
});

test('RG2b: the table lists where the rule would ACT and today refuses, and what is missing by cause', () => {
  const base = { runId: 'r', digest: 'd'.repeat(16), tool: 'shell.run', kind: 'command', mapped: true, interactive: false, failedBuilders: [] };
  const lines = [
    { ...base, today: 'success', rule: 'guide', row: 'explain', unbuilt: ['undoable', 'contained'], failed: [], false: ['has_goal'] },
    { ...base, today: 'blocked:X', rule: 'act', clause: 6, unbuilt: [], failed: [], false: [] },
    { ...base, today: 'success', rule: 'guide', row: 'explain', unbuilt: ['undoable'], failed: ['goal_intact'], false: [] },
  ];
  const t = S.formatShadowTable(lines);
  assert.match(t, /missing \(unbuilt\): undoable 2, contained 1/);
  assert.match(t, /missing \(failed\): goal_intact 1/);
  assert.match(t, /missing \(false\): has_goal 1/);
  assert.match(t, /where the rule would ACT and today refuses: 1/);
  assert.match(S.formatShadowTable([]), /0 step\(s\)/);
});

test('RG3: isPinnedDecision is only a stamp: a forged object passes it, so nothing in the runtime or the CLI may treat it as proof', () => {
  const forged = { ruleId: 'act_rule', ruleVersion: 3, ruleSha256: AR.ACT_RULE_SHA256, outcome: 'act' };
  assert.equal(AR.isPinnedDecision(forged), true, 'the stamp is copyable');
  const users = [];
  for (const dir of ['runtime', 'src']) for (const f of readdirSync(join(HERE, dir))) {
    if (/\.(ts|mjs)$/.test(f) && readFileSync(join(HERE, dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1').includes('isPinnedDecision')) users.push(dir + '/' + f);
  }
  assert.deepEqual(users.sort(), ['runtime/act-rule-core.ts', 'runtime/act-rule.ts'], 'only the rule\'s own files name it');
});

test('RG4: the hidden and look-alike characters are shown as escapes in safe-text itself; ordinary text is unchanged', () => {
  const hidden = ['\u00a0', '\u034f', '\u115f', '\u1160', '\u1680', '\u17b4', '\u17b5', '\u180b', '\u180c', '\u180d', '\u2000', '\u200a', '\u202f', '\u205f',
    '\u3000', '\u3164', '\ufe00', '\ufe0f', '\uffa0', '\ufff9', '\ufffc', '\ufffe', '\uffff', '\u{e0100}', '\u{e01ef}', '\ud800', '\udc00'];
  for (const c of hidden) {
    const out = safeText('a' + c + 'b');
    assert.equal(out, 'a\\u{' + c.codePointAt(0).toString(16) + '}b', 'U+' + c.codePointAt(0).toString(16));
  }
  for (const ok of ['plain ascii text', 'café résumé', '日本語のテキスト', 'tab\there'.replace('\t', ' '), '😀 smile', 'x'.repeat(5)]) assert.equal(safeText(ok), ok, ok);
  assert.equal(safeText('a\u0007b'), 'a b', 'controls still become a space');
  assert.equal(safeText('\u{1F600}'), '\u{1F600}', 'a valid surrogate pair is kept');
  assert.equal(safeText('x\u202ey'), 'x\\u{202e}y', 'the earlier set is unchanged');
});

test('RG5: build-runtime.mjs is not grown: the act rule bundles are built from their own file', () => {
  const br = readFileSync(join(HERE, 'scripts/build-runtime.mjs'), 'utf8');
  assert.ok(br.split('\n').length <= 122, 'build-runtime.mjs has ' + br.split('\n').length + ' lines (121 at S1a-i)');
  assert.equal(br.includes('act-shadow'), false);
  assert.match(readFileSync(join(HERE, 'scripts/build-act-rule.mjs'), 'utf8'), /runtime\/act-shadow\.ts/);
});

test('the wrapper never fails a step: a rule that cannot decide makes a rule_error line and the call goes through', async () => {
  const r = rig({ deps: { credentialIn: () => { throw new Error('x'); } } });
  const out = await r.invoke('web.search', { query: 'hello' });
  assert.equal(out.outcome, 'success');
  assert.deepEqual(r.lines[0].failed, ['query_bounded']);
  const none = rig();
  assert.equal((await none.invoke('zzz.new', {})).outcome, 'success');
  assert.deepEqual([none.lines[0].mapped, none.lines[0].kind], [false, 'unknown'], 'an unmapped tool is reported unknown and unmapped');
  assert.equal((await none.invoke('not.registered', {})).outcome, 'success', 'a tool the list does not know passes through without a line');
  assert.equal(none.lines.length, 1);
  void mkdirSync;
});
