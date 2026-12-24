import './temp-root.mjs';
// slice S2, tests first, part 1: the pure units of a builder run. Every module is imported as a namespace, so a name
// that does not exist yet fails by assertion, not by a load error. No harness, no agent, no network, no model: pure
// functions, spies and in-memory streams only.
//
// Sabotage (each must turn the named case red; revert after):
//   add 'Grep' (or 'Bash') to BUILDER_TOOLS -> "BUILDER_TOOLS" and "BUILDER_SESSION_META" red
//   make CLAUDE_SESSION_META the builder options -> "CLAUDE_SESSION_META is unchanged" red
//   drop row auto_execute_no_host_shell -> T1 red (an execute titled mcp__scarloop__scarloop_run
//                                                                                              is no longer refused by its own row)
//   match auto_builder_scarloop_run by title, not tool name -> T32 "title alone never matches" red
//   ignore `builder === true` (match on any truthy value) -> T32 "builder 'yes'" red
//   drop mode: ['auto'] from a new row -> T12 differing set red
//   accept --builder with codex -> T41 red (a request is made)
//   always send `builder` in the run body -> "no builder key" red
//   leave `cmd` out of the signed message -> "tampered rk is a bad signature" red
//   skip cmdError in the verifier -> "bad cmd field" red
//   ignore SCARLOOP_RUN_TOOLS -> D11 list and refusals red
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import * as client from '../src/acp-client.mjs';
import * as audit from '../src/audit.mjs';
import * as cmd from '../src/acp-command.mjs';
import * as mcp from '../src/mcp-tools-server.mjs';

const freshDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const SCARLOOP_RUN = 'mcp__scarloop__scarloop_run';
const metaOf = (toolName) => ({ _meta: { claudeCode: { toolName } } });

// ---------------------------------------------------------------- 1. the allow-list

const MUST_BE_DISALLOWED = ['Bash', 'BashOutput', 'KillShell', 'Monitor', 'Workflow', 'Skill', 'Task', 'Agent', 'WebFetch', 'WebSearch',
  'NotebookEdit', 'Grep', 'Glob', 'MultiEdit', 'LS', 'TodoWrite'];

test('BUILDER_TOOLS is exactly the frozen list Read, Write, Edit, in that order', () => {
  assert.ok(Array.isArray(client.BUILDER_TOOLS), 'BUILDER_TOOLS is exported as an array');
  assert.ok(Object.isFrozen(client.BUILDER_TOOLS), 'frozen');
  assert.deepEqual([...client.BUILDER_TOOLS], ['Read', 'Write', 'Edit']);
});

test('BUILDER_DISALLOWED is frozen, names every tool that is not on the allow-list, and none that is', () => {
  assert.ok(Array.isArray(client.BUILDER_DISALLOWED), 'BUILDER_DISALLOWED is exported as an array');
  assert.ok(Object.isFrozen(client.BUILDER_DISALLOWED), 'frozen');
  for (const name of MUST_BE_DISALLOWED) assert.ok(client.BUILDER_DISALLOWED.includes(name), 'disallowed: ' + name);
  for (const name of ['Read', 'Write', 'Edit']) assert.ok(!client.BUILDER_DISALLOWED.includes(name), 'not disallowed: ' + name);
  for (const name of client.BUILDER_DISALLOWED) assert.equal(typeof name, 'string');
});

test('BUILDER_SESSION_META is frozen and exactly the builder session options (tools Read, Write, Edit; no shell; ask rules)', () => {
  assert.equal(typeof client.BUILDER_SESSION_META, 'object', 'BUILDER_SESSION_META is exported');
  assert.ok(client.BUILDER_SESSION_META !== null);
  assert.ok(Object.isFrozen(client.BUILDER_SESSION_META), 'frozen');
  assert.deepEqual(client.BUILDER_SESSION_META, {
    claudeCode: {
      options: {
        strictMcpConfig: true,
        promptSuggestions: false,
        tools: ['Read', 'Write', 'Edit'],
        disallowedTools: [...client.BUILDER_DISALLOWED],
        settingSources: [],
        settings: { permissions: { ask: ['Bash', 'Write', 'Edit', 'Read'] } },
      },
    },
  });
  const opts = client.BUILDER_SESSION_META.claudeCode.options;
  assert.deepEqual(opts.tools, ['Read', 'Write', 'Edit'], 'tools in that order');
  for (const name of ['Grep', 'Glob', 'Monitor', 'Bash']) assert.ok(!opts.tools.includes(name), 'not in tools: ' + name);
  for (const name of MUST_BE_DISALLOWED) assert.ok(opts.disallowedTools.includes(name), 'in disallowedTools: ' + name);
});

test('CLAUDE_SESSION_META is unchanged by the builder options and is not them', () => {
  assert.equal(typeof client.BUILDER_SESSION_META, 'object', 'BUILDER_SESSION_META is exported');
  // Today's value, typed here.
  const TODAY = { claudeCode: { options: { strictMcpConfig: true, promptSuggestions: false, settingSources: [],
    settings: { permissions: { ask: ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch'] } } } } };
  assert.deepEqual(client.CLAUDE_SESSION_META, TODAY);
  assert.notDeepEqual(client.BUILDER_SESSION_META, client.CLAUDE_SESSION_META);
  assert.notEqual(client.BUILDER_SESSION_META, client.CLAUDE_SESSION_META);
  assert.equal(client.ACP_AGENTS.claude.sessionMeta, client.CLAUDE_SESSION_META, "the claude agent's own options stay today's");
});

// ---------------------------------------------------------------- 2. the permission rows (D2, T1, T32, T12)

const EXEC_ROW = { _id: 'auto_execute_no_host_shell', mode: ['auto'], kind: ['execute'], builder: true, decision: 'deny' };
const RUN_ROW = { _id: 'auto_builder_scarloop_run', mode: ['auto'], kind: ['other'], builder: true, toolName: SCARLOOP_RUN, decision: 'allow' };
const EXEC = { rule: 'auto_execute_no_host_shell', decision: 'deny' };
const RUN = { rule: 'auto_builder_scarloop_run', decision: 'allow' };
const REST = { rule: 'auto_rest', decision: 'deny' };

test('D2 table: the two builder rows sit right after read_mode_rest and before looks_act, in order; the other rows keep their order', () => {
  const table = client.ACP_PERMISSION_TABLE;
  const ids = table.map((r) => r._id);
  const exec = ids.indexOf('auto_execute_no_host_shell');
  const run = ids.indexOf('auto_builder_scarloop_run');
  assert.ok(exec >= 0, 'row auto_execute_no_host_shell exists');
  assert.ok(run >= 0, 'row auto_builder_scarloop_run exists');
  assert.deepEqual(table[exec], EXEC_ROW);
  assert.deepEqual(table[run], RUN_ROW);
  const rest = ids.indexOf('read_mode_rest');
  assert.equal(exec, rest + 1, 'the execute row comes right after read_mode_rest');
  assert.equal(run, exec + 1, 'the scarloop_run row comes right after the execute row');
  assert.equal(ids[run + 1], 'auto_builder_looks_inside', 'then the two builder look rows, then looks_act');
  assert.equal(ids[run + 2], 'auto_builder_looks_outside');
  assert.equal(ids[run + 3], 'looks_act');
  assert.ok(ids.indexOf('auto_builder_edit_host_run') < ids.indexOf('edit_outside_run'), 'the host-run row stays before edit_outside_run');
  // The hard-link edit row sits right after the host-run row and before edit_outside_run.
  const hardLink = ids.indexOf('auto_builder_edit_hard_link');
  assert.equal(hardLink, ids.indexOf('auto_builder_edit_host_run') + 1, 'the hard-link row comes right after the host-run row');
  assert.equal(ids[hardLink + 1], 'edit_outside_run', 'then edit_outside_run');
  assert.deepEqual(table[hardLink], { _id: 'auto_builder_edit_hard_link', mode: ['auto'], kind: ['edit'], builder: true, hardLink: true, decision: 'deny' });
  assert.equal(ids.filter((x) => x === 'auto_execute_no_host_shell').length, 1);
  assert.equal(ids.filter((x) => x === 'auto_builder_scarloop_run').length, 1);
  // The browse_tools row sits right above read_mode_rest.
  assert.deepEqual(ids.filter((x) => x !== 'auto_execute_no_host_shell' && x !== 'auto_builder_scarloop_run'),
    ['review_no_looks', 'read_mode_looks', 'browse_tools', 'read_mode_rest', 'auto_builder_looks_inside', 'auto_builder_looks_outside', 'looks_act', 'auto_builder_edit_host_run', 'auto_builder_edit_hard_link', 'edit_outside_run', 'edit_auto', 'ask_mode_rest', 'auto_execute_person', 'auto_rest']);
});

test('T1: a builder run in auto refuses every execute request by its own row, whatever the title or tool name', () => {
  const root = freshDir('qbm-t1-');
  const decide = (o) => client.acpPermissionDecision({ mode: 'auto', root, protect: [], confine: true, builder: true, ...o });
  for (const title of ['', 'x', SCARLOOP_RUN, 'rm -rf x', 'npm test', 'Bash']) {
    assert.deepEqual(decide({ kind: 'execute', title }), EXEC, 'execute titled ' + JSON.stringify(title));
    assert.deepEqual(decide({ kind: 'execute', title, toolCall: { kind: 'execute', title, ...metaOf(SCARLOOP_RUN) } }), EXEC, 'execute named scarloop_run, titled ' + JSON.stringify(title));
    assert.deepEqual(decide({ kind: 'execute', title, toolCall: { kind: 'execute', title, ...metaOf('Bash') } }), EXEC, 'Bash titled ' + JSON.stringify(title));
    assert.deepEqual(decide({ kind: 'execute', title, toolName: SCARLOOP_RUN }), EXEC, 'explicit tool name, titled ' + JSON.stringify(title));
  }
  // Without the mark: today's answer.
  assert.deepEqual(client.acpPermissionDecision({ kind: 'execute', mode: 'auto', title: 'npm test' }), REST);
  assert.deepEqual(client.acpPermissionDecision({ kind: 'execute', mode: 'auto', title: 'npm test', builder: false }), REST);
});

test('T32: in a builder auto run, kind other with tool name mcp__scarloop__scarloop_run is allowed by its row; nothing else is', () => {
  const root = freshDir('qbm-t32-');
  const decide = (o) => client.acpPermissionDecision({ mode: 'auto', root, protect: [], confine: true, ...o });
  // The shape S0 (2) measured: kind other, title the tool name, _meta.claudeCode.toolName.
  const measured = { kind: 'other', title: SCARLOOP_RUN, rawInput: { command: 'npm test' }, toolCall: { kind: 'other', title: SCARLOOP_RUN, rawInput: { command: 'npm test' }, ...metaOf(SCARLOOP_RUN) } };
  assert.deepEqual(decide({ builder: true, ...measured }), RUN, 'the measured shape');
  assert.deepEqual(decide({ builder: true, kind: 'other', toolCall: metaOf(SCARLOOP_RUN) }), RUN, 'tool name from _meta, no title');
  assert.deepEqual(decide({ builder: true, kind: 'other', title: 'anything', toolCall: metaOf(SCARLOOP_RUN) }), RUN, 'any title');
  assert.deepEqual(decide({ builder: true, kind: 'other', toolName: SCARLOOP_RUN }), RUN, 'an explicit toolName input');
  // Another tool name: the rest row.
  for (const name of ['mcp__scarloop__scarloop_reason', 'mcp__scarloop__scarloop_scratch_test', 'mcp__other__x', 'Bash', 'mcp__scarloop__scarloop_run2', '']) {
    assert.deepEqual(decide({ builder: true, kind: 'other', title: name, toolCall: metaOf(name) }), REST, 'tool name ' + JSON.stringify(name));
    assert.deepEqual(decide({ builder: true, kind: 'other', toolName: name }), REST, 'explicit tool name ' + JSON.stringify(name));
  }
  // The title alone never matches.
  assert.deepEqual(decide({ builder: true, kind: 'other', title: SCARLOOP_RUN }), REST, 'title only, no _meta tool name');
  assert.deepEqual(decide({ builder: true, kind: 'other', title: SCARLOOP_RUN, toolCall: { kind: 'other', title: SCARLOOP_RUN } }), REST, 'title only, toolCall without _meta');
  // Not a builder run: the rest row.
  for (const builder of [false, undefined, 'yes', 'true', 1, null, {}]) {
    const o = builder === undefined ? {} : { builder };
    assert.deepEqual(decide({ ...o, ...measured }), REST, 'builder ' + JSON.stringify(builder));
    assert.deepEqual(decide({ ...o, kind: 'execute', title: 'npm test' }), REST, 'execute, builder ' + JSON.stringify(builder));
  }
  // Kind execute with that tool name: the execute row.
  assert.deepEqual(decide({ builder: true, kind: 'execute', title: SCARLOOP_RUN, toolCall: metaOf(SCARLOOP_RUN) }), EXEC);
  // Other kinds with that tool name keep their own rows. A builder read is decided by the look rows (this one names no
  // path, so it is refused); `think` keeps looks_act.
  assert.deepEqual(decide({ builder: true, kind: 'read', title: 'Read', toolCall: metaOf(SCARLOOP_RUN) }), { rule: 'auto_builder_looks_outside', decision: 'deny' });
  assert.deepEqual(decide({ builder: true, kind: 'think', title: 'Think', toolCall: metaOf(SCARLOOP_RUN) }), { rule: 'looks_act', decision: 'allow' });
  assert.deepEqual(decide({ builder: true, kind: 'delete', title: 'x', toolCall: metaOf(SCARLOOP_RUN) }), REST);
  // The other modes: the new rows are auto-only, so builder true decides exactly as builder false.
  for (const mode of ['ask', 'read', 'steps', 'assigned']) {
    for (const req of [measured, { kind: 'execute', title: SCARLOOP_RUN, toolCall: metaOf(SCARLOOP_RUN) }, { kind: 'execute', title: 'rm -rf x' }, { kind: 'other', title: 'x', toolCall: metaOf(SCARLOOP_RUN) }]) {
      assert.deepEqual(decide({ mode, builder: true, ...req }), decide({ mode, builder: false, ...req }), mode + ' ' + JSON.stringify(req.kind) + ' ' + JSON.stringify(req.title));
    }
  }
});

test('T12: builder false equals builder omitted everywhere; builder true differs ONLY for auto+execute and auto+other with the scarloop_run tool name', () => {
  assert.ok(client.ACP_PERMISSION_TABLE.some((r) => r._id === 'auto_execute_no_host_shell'), 'the execute row exists');
  assert.ok(client.ACP_PERMISSION_TABLE.some((r) => r._id === 'auto_builder_scarloop_run'), 'the scarloop_run row exists');
  const root = freshDir('qbm-t12-');
  const outside = freshDir('qbm-t12-out-');
  const MODES = ['auto', 'ask', 'read', 'steps', 'assigned'];
  const KINDS = ['read', 'search', 'think', 'fetch', 'edit', 'delete', 'move', 'execute', 'other', 'none'];
  const TITLES = ['', 'x', SCARLOOP_RUN];
  const PATHS = { none: null, inside: { file_path: join(root, 'src', 'a.js') }, outside: { file_path: join(outside, 'b.txt') }, hostRun: { file_path: join(root, '.claude', 'settings.json') } };
  const NAMES = { noMeta: null, scarloopRun: SCARLOOP_RUN, bash: 'Bash' };
  const differing = [];
  const expected = [];
  let combos = 0;
  for (const mode of MODES) for (const kind of KINDS) for (const title of TITLES) for (const confine of [true, false])
    for (const [pathName, rawInput] of Object.entries(PATHS)) for (const [metaName, toolName] of Object.entries(NAMES)) {
      combos += 1;
      const key = [mode, kind, JSON.stringify(title), confine, pathName, metaName].join(' ');
      const base = { kind, mode, title, root, protect: [], confine, rawInput, ...(toolName ? { toolCall: { kind, title, ...metaOf(toolName) } } : {}) };
      const omitted = client.acpPermissionDecision(base);
      const off = client.acpPermissionDecision({ ...base, builder: false });
      const on = client.acpPermissionDecision({ ...base, builder: true });
      assert.deepEqual(off, omitted, 'builder false equals builder omitted: ' + key);
      // The two builder look rows decide every auto read and search of a builder run (its own row ids, whatever the
      // path).
      const lookKind = mode === 'auto' && (kind === 'read' || kind === 'search');
      const shouldDiffer = lookKind || (mode === 'auto' && (kind === 'execute' || (kind === 'other' && toolName === SCARLOOP_RUN)));
      if (lookKind) {
        expected.push(key);
        assert.ok(['auto_builder_looks_inside', 'auto_builder_looks_outside'].includes(on.rule), 'builder true: a look row decides: ' + key);
        assert.deepEqual(off, { rule: 'looks_act', decision: 'allow' }, 'builder false stays looks_act: ' + key);
      } else if (shouldDiffer) {
        expected.push(key);
        assert.deepEqual(on, kind === 'execute' ? EXEC : RUN, 'builder true: ' + key);
        assert.deepEqual(off, REST, 'builder false stays auto_rest: ' + key);
      }
      try { assert.deepEqual(on, off); } catch { differing.push(key); }
    }
  assert.equal(combos, 5 * 10 * 3 * 2 * 4 * 3);
  // auto+execute: 3 titles x 2 confine x 4 paths x 3 names = 72; auto+other+scarloop_run: 3 x 2 x 4 = 24. Plus auto+read
  // and auto+search: 2 x 3 x 2 x 4 x 3 = 144.
  assert.equal(expected.length, 96 + 144);
  assert.deepEqual(differing.sort(), expected.sort(), 'the differing combinations are exactly the builder rows (execute, scarloop_run, the two look rows)');
});

// ---------------------------------------------------------------- 3. the CLI mark

const EXIT = Object.freeze({ OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 });

/** A ctx whose harnessRequest and harnessStream only record their calls (no harness, no socket). */
function spyCtx() {
  const requests = [];
  const streams = [];
  const ctx = {
    socket: join(tmpdir(), 'qbm-no-such.sock'),
    exit: EXIT,
    harnessRequest: async (sock, method, path, body) => { requests.push({ method, path, body }); return { status: 200, body: {} }; },
    harnessStream: async (sock, path, body, onEvent) => {
      streams.push({ path, body });
      onEvent({ type: 'run', cancelToken: 't' });
      return { status: 200, body: { stopReason: 'end_turn', agent: body.agent, permissions: { allowed: 0, refused: 0 }, restorePoint: null } };
    },
  };
  return { ctx, requests, streams };
}
/** CLI deps: a project folder inside a temp home, no terminal, no SIGINT listener. */
function cliDeps() {
  const home = freshDir('qbm-home-');
  const proj = join(home, 'proj');
  mkdirSync(proj);
  return { cwd: proj, homeDir: home, env: {}, print: () => {}, askYesNo: async () => false, onInterrupt: () => () => {} };
}

test('parseRun: --builder with --auto and claude sets builder: true; without it, builder is falsy and the rest is as today', () => {
  assert.equal(typeof cmd.parseRun, 'function');
  assert.deepEqual(cmd.parseRun(['claude', '--auto', '--builder', 'task']), { mode: 'auto', agent: 'claude', task: 'task', builder: true, folder: null, model: null });
  assert.deepEqual(cmd.parseRun(['--builder', 'claude', '--auto', 'task']), { mode: 'auto', agent: 'claude', task: 'task', builder: true, folder: null, model: null }, 'any order');
  assert.deepEqual(cmd.parseRun(['claude', '--builder', '--auto', '--folder', 'sub', '--model', 'sonnet', 'task']),
    { mode: 'auto', agent: 'claude', task: 'task', builder: true, folder: 'sub', model: 'sonnet' });
  for (const args of [['claude', '--auto', 'task'], ['codex', '--auto', 'task'], ['claude', '--ask', 'task'], ['claude', 'task']]) {
    const r = cmd.parseRun(args);
    assert.equal(r.error, undefined, JSON.stringify(args));
    assert.ok(!r.builder, 'builder falsy: ' + JSON.stringify(args));
    const { builder, ...rest } = r;
    const mode = args.includes('--auto') ? 'auto' : 'ask';
    assert.deepEqual(rest, { mode, folder: null, model: null, agent: args[0], task: 'task' }, JSON.stringify(args));
  }
});

test('parseRun: --builder without --auto, with an agent other than claude, or twice is refused with the reason', () => {
  for (const args of [['claude', '--ask', '--builder', 'task'], ['claude', '--builder', '--ask', 'task'], ['claude', '--builder', 'task']]) {
    const r = cmd.parseRun(args);
    assert.equal(typeof r.error, 'string', 'refused: ' + JSON.stringify(args));
    assert.ok(r.error.includes('--builder'), r.error);
    assert.ok(r.error.includes('--auto'), r.error);
  }
  for (const agent of ['codex', 'opencode', 'antigravity', 'gemini']) {
    const r = cmd.parseRun([agent, '--auto', '--builder', 'task']);
    assert.equal(typeof r.error, 'string', 'refused: ' + agent);
    assert.ok(r.error.includes('--builder'), r.error);
    assert.ok(r.error.includes('claude'), r.error);
  }
  const twice = cmd.parseRun(['claude', '--auto', '--builder', '--builder', 'task']);
  assert.equal(typeof twice.error, 'string', '--builder twice is refused');
});

test('T41: acp run with --builder and codex, or with --ask, is a usage failure before any request; the usage text names [--builder]', async () => {
  for (const args of [['run', 'codex', '--auto', '--builder', 'x'], ['run', 'claude', '--ask', '--builder', 'x'], ['run', 'claude', '--builder', 'x']]) {
    const s = spyCtx();
    const r = await cmd.acpCommand(args, cliDeps(), s.ctx);
    assert.equal(r.code, EXIT.USAGE, JSON.stringify(args) + ': ' + r.stderr);
    assert.ok(r.stderr.includes('--builder'), r.stderr);
    assert.ok(r.stderr.includes('[--builder]'), 'the usage text names [--builder]: ' + r.stderr);
    assert.ok(args.includes('codex') ? r.stderr.includes('claude') : r.stderr.includes('--auto'), 'the reason: ' + r.stderr);
    assert.equal(s.requests.length, 0, 'no request: ' + JSON.stringify(args));
    assert.equal(s.streams.length, 0, 'no run started: ' + JSON.stringify(args));
  }
  const s = spyCtx();
  const bad = await cmd.acpCommand(['nonsense'], cliDeps(), s.ctx);
  assert.equal(bad.code, EXIT.USAGE);
  assert.ok(bad.stderr.includes('[--builder]'), bad.stderr);
});

test('acp run claude --auto --builder posts builder: true to /v1/acp-runs; without --builder the body has no builder key', async () => {
  const s = spyCtx();
  const r = await cmd.acpCommand(['run', 'claude', '--auto', '--builder', 'x'], cliDeps(), s.ctx);
  assert.equal(s.streams.length, 1, 'one run: ' + r.stderr);
  assert.equal(s.streams[0].path, '/v1/acp-runs');
  const body = s.streams[0].body;
  assert.equal(body.builder, true, JSON.stringify(body));
  assert.equal(body.mode, 'auto');
  assert.equal(body.agent, 'claude');
  assert.equal(body.prompt, 'x');
  assert.equal(r.code, EXIT.OK, r.stderr + r.stdout);

  const p = spyCtx();
  const plain = await cmd.acpCommand(['run', 'claude', '--auto', 'x'], cliDeps(), p.ctx);
  assert.equal(plain.code, EXIT.OK, plain.stderr + plain.stdout);
  assert.equal(p.streams.length, 1);
  assert.deepEqual(Object.keys(p.streams[0].body).sort(), ['agent', 'cwd', 'mode', 'prompt'], 'no builder key: ' + JSON.stringify(p.streams[0].body));
});

// ---------------------------------------------------------------- 4. the audit mark

const RK = '22222222-2222-4222-8222-222222222222';
const VALID_CMD = Object.freeze({ v: 1, rk: RK, kind: 'run', builder: true, rule: 'local.acp-builder-command@2' });
const keys = () => generateKeyPairSync('ed25519');
/** The fields of a READ line (allowed, no read-back). */
const readFields = (o = {}) => ({ runId: '33333333-3333-4333-8333-333333333333', deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', workspaceId: null,
  tool: 'acp.builder_run', ruleId: 'local.acp-builder-command', ruleVersion: 2, decision: 'allow', reason: 'a builder run', state: 'READ',
  actionDigest: 'a'.repeat(64), readbackDigest: null, at: '2026-12-02T00:00:00.000Z', ...o });
const oldFields = (i) => readFields({ tool: 'file.read', ruleId: 'local.acp-permission', ruleVersion: 1, runId: `4444444${i}-4444-4444-8444-444444444444`, reason: 'old ' + i });

test('cmdError: exactly {v:1, rk:<UUID>, kind:"run", builder:true, rule:"local.acp-builder-command@2"} is valid; everything else has a reason', () => {
  assert.equal(typeof audit.cmdError, 'function', 'cmdError is exported');
  assert.equal(audit.cmdError({ ...VALID_CMD }), null);
  assert.equal(audit.cmdError({ rule: VALID_CMD.rule, builder: true, kind: 'run', rk: RK, v: 1 }), null, 'key order does not matter');
  const bad = {
    'a string': 'x', 'a number': 1, null: null, true: true, undefined,
    'an empty array': [], 'an array': [{ ...VALID_CMD }],
    'an extra key': { ...VALID_CMD, extra: 1 },
    'no v': (({ v, ...o }) => o)(VALID_CMD), 'no rk': (({ rk, ...o }) => o)(VALID_CMD), 'no kind': (({ kind, ...o }) => o)(VALID_CMD),
    'no builder': (({ builder, ...o }) => o)(VALID_CMD), 'no rule': (({ rule, ...o }) => o)(VALID_CMD),
    'v 2': { ...VALID_CMD, v: 2 }, 'v "1"': { ...VALID_CMD, v: '1' }, 'v 0': { ...VALID_CMD, v: 0 },
    'rk not a UUID': { ...VALID_CMD, rk: 'not-a-uuid' }, 'rk empty': { ...VALID_CMD, rk: '' }, 'rk a number': { ...VALID_CMD, rk: 1 },
    'kind start': { ...VALID_CMD, kind: 'start' }, 'kind look': { ...VALID_CMD, kind: 'look' }, 'kind RUN': { ...VALID_CMD, kind: 'RUN' },
    'builder false': { ...VALID_CMD, builder: false }, 'builder "true"': { ...VALID_CMD, builder: 'true' }, 'builder 1': { ...VALID_CMD, builder: 1 },
    'rule @1': { ...VALID_CMD, rule: 'local.acp-builder-command@1' }, 'rule another': { ...VALID_CMD, rule: 'local.acp-permission@1' },
    'rule empty': { ...VALID_CMD, rule: '' }, 'rule a number': { ...VALID_CMD, rule: 2 }, 'rule null': { ...VALID_CMD, rule: null },
  };
  for (const [name, c] of Object.entries(bad)) {
    const why = audit.cmdError(c);
    assert.equal(typeof why, 'string', 'refused: ' + name);
    assert.ok(why.length > 0, name);
  }
});

test('cmd is signed only when present: a line without it has the same signed bytes and no cmd key; sealRecord copies it when present', () => {
  const { privateKey } = keys();
  const withCmd = audit.sealRecord(readFields({ cmd: { ...VALID_CMD } }), null, privateKey);
  assert.deepEqual(withCmd.record.cmd, { ...VALID_CMD }, 'sealRecord copies cmd');
  assert.ok(audit.auditMessage(withCmd.record).includes('"cmd":{'), 'cmd joins the signed message');
  const without = audit.sealRecord(readFields(), null, privateKey);
  assert.equal(Object.hasOwn(without.record, 'cmd'), false, 'no cmd key');
  assert.equal(Object.hasOwn(JSON.parse(without.line), 'cmd'), false, 'no cmd key in the line');
  const undef = audit.sealRecord(readFields({ cmd: undefined }), null, privateKey);
  assert.equal(Object.hasOwn(undef.record, 'cmd'), false, 'cmd undefined is no cmd key');
  assert.equal(audit.auditMessage(without.record), audit.auditMessage({ ...without.record, cmd: undefined }), 'the same signed bytes');
  assert.ok(!audit.auditMessage(without.record).includes('"cmd"'), 'no cmd in the signed message');
  const { cmd: _c, sig: _s, ...rest } = withCmd.record;
  assert.notEqual(audit.auditMessage(withCmd.record), audit.auditMessage(rest), 'cmd changes the signed message');
});

test('the signed acp.builder_run line verifies; a tampered rk is a bad signature; a malformed cmd is "bad cmd field"', () => {
  const { privateKey, publicKey } = keys();
  const good = audit.sealRecord(readFields({ cmd: { ...VALID_CMD } }), null, privateKey);
  assert.deepEqual(good.record.cmd, { ...VALID_CMD }, 'sealRecord copies cmd');
  const ok = audit.verifyAudit(good.line + '\n', publicKey);
  assert.equal(ok.error, null);
  assert.equal(ok.ok, true);
  assert.equal(ok.count, 1);

  // Tamper with rk: the signature no longer holds.
  const r = JSON.parse(good.line);
  r.cmd.rk = '55555555-5555-4555-8555-555555555555';
  assert.equal(audit.verifyAudit(JSON.stringify(r) + '\n', publicKey).error, 'line 1: bad signature');
  const r2 = JSON.parse(good.line);
  delete r2.cmd;
  assert.equal(audit.verifyAudit(JSON.stringify(r2) + '\n', publicKey).error, 'line 1: bad signature', 'removing cmd breaks the signature too');

  // Signed, but malformed: refused by the cmd check.
  const malformed = [
    'x', [], [{ ...VALID_CMD }], { ...VALID_CMD, extra: 1 }, { ...VALID_CMD, v: 2 }, { ...VALID_CMD, rk: 'not-a-uuid' },
    { ...VALID_CMD, kind: 'start' }, { ...VALID_CMD, builder: false }, { ...VALID_CMD, rule: 'local.acp-builder-command@1' }, { ...VALID_CMD, rule: 2 },
  ];
  for (const c of malformed) {
    const line = audit.sealRecord(readFields({ cmd: c }), null, privateKey).line;
    assert.equal(audit.verifyAudit(line + '\n', publicKey).error, 'line 1: bad cmd field', JSON.stringify(c));
    const v = audit.createVerifier(publicKey);
    assert.equal(v.push(line), 'line 1: bad cmd field', 'createVerifier: ' + JSON.stringify(c));
    // As the second line of a chain.
    const first = audit.sealRecord(oldFields(1), null, privateKey).line;
    const second = audit.sealRecord(readFields({ cmd: c }), first, privateKey).line;
    assert.equal(audit.verifyAudit(first + '\n' + second + '\n', publicKey).error, 'line 2: bad cmd field', 'second line: ' + JSON.stringify(c));
  }
});

test('a chain of old lines (no cmd), then a cmd line, then old lines verifies', () => {
  const { privateKey, publicKey } = keys();
  assert.equal(typeof audit.cmdError, 'function', 'cmdError is exported');
  const lines = [];
  const add = (fields) => { lines.push(audit.sealRecord(fields, lines.length ? lines[lines.length - 1] : null, privateKey).line); };
  add(oldFields(1));
  add(oldFields(2));
  add(readFields({ cmd: { ...VALID_CMD } }));
  add(oldFields(3));
  add(readFields({ tool: 'file.write', state: 'DENIED', decision: 'deny', reason: 'refused', runId: '66666666-6666-4666-8666-666666666666', ruleId: 'local.acp-permission', ruleVersion: 1 }));
  assert.equal(JSON.parse(lines[2]).cmd?.rk, RK, 'the third line carries the cmd');
  const res = audit.verifyAudit(lines.join('\n') + '\n', publicKey);
  assert.equal(res.error, null);
  assert.equal(res.ok, true);
  assert.equal(res.count, 5);
});

// ---------------------------------------------------------------- 5. the run-scoped MCP list (D11)

/** serveMcpTools on in-memory streams: call(method, params) resolves with the answer to that id; end() closes the input. */
function mcpOn(env, request) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let buf = '';
  const waiting = new Map();
  output.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  const done = mcp.serveMcpTools({ input, output, env, request });
  let next = 1;
  return {
    call: (method, params) => new Promise((resolveCall) => {
      const id = next++;
      waiting.set(id, resolveCall);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    }),
    end: () => { input.end(); return done; },
  };
}
/** A harness request spy: records every call, answers a command's result. */
function requestSpy() {
  const calls = [];
  const request = async (method, path, body, timeoutMs) => { calls.push({ method, path, body, timeoutMs }); return { status: 200, body: { exitCode: 0, scratch: null, tail: 'ok' } }; };
  return { calls, request };
}

test('D11: with SCARLOOP_RUN_TOOLS=run the list is exactly scarloop_run; every other tool is refused as unknown with no request', { timeout: 30_000 }, async () => {
  const spy = requestSpy();
  const s = mcpOn({ SCARLOOP_RUN_TOOLS: 'run', SCARLOOP_JOB: 'job-b1', SCARLOOP_JOB_SECRET: 's' }, spy.request);
  await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const list = await s.call('tools/list');
  assert.deepEqual(list.result.tools.map((t) => t.name), ['scarloop_run']);
  const solver = (mcp.SCARLOOP_SOLVER_MCP_TOOLS ?? []).map((t) => t.name);
  const refused = [
    ['scarloop_reason', { ask: 'next' }], ['scarloop_recall', { about: 'x' }], ['scarloop_scratch_test', { command: 'npm', args: ['test'] }],
    ['no_such_tool', {}], ...solver.map((n) => [n, {}]),
  ];
  for (const [name, args] of refused) {
    const r = await s.call('tools/call', { name, arguments: args });
    assert.equal(r.result?.isError, true, name + ': ' + JSON.stringify(r));
    assert.ok(r.result.content[0].text.startsWith('refused: no Scarloop tool named'), name + ': ' + r.result.content[0].text);
  }
  assert.equal(spy.calls.length, 0, 'no refused call reached the harness');
  const run = await s.call('tools/call', { name: 'scarloop_run', arguments: { command: 'npm test' } });
  assert.equal(run.result.isError, undefined, JSON.stringify(run.result));
  assert.ok(run.result.content[0].text.startsWith('exit 0'), run.result.content[0].text);
  assert.equal(spy.calls.length, 1);
  assert.equal(spy.calls[0].method, 'POST');
  assert.equal(spy.calls[0].path, '/v1/acp-jobs');
  assert.deepEqual(spy.calls[0].body, { op: 'tool', jobId: 'job-b1', secret: 's', tool: 'scarloop_run', args: { command: 'npm test' } });
  await s.end();
});

test('D11: without SCARLOOP_RUN_TOOLS the list is as today (scarloop_run and more)', { timeout: 30_000 }, async () => {
  const spy = requestSpy();
  const s = mcpOn({ SCARLOOP_JOB: 'job-b2', SCARLOOP_JOB_SECRET: 's' }, spy.request);
  await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const names = (await s.call('tools/list')).result.tools.map((t) => t.name);
  assert.ok(names.includes('scarloop_run'), JSON.stringify(names));
  assert.ok(names.length > 1, JSON.stringify(names));
  assert.deepEqual(names.slice(0, 4), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_recall', 'scarloop_reason']);
  await s.end();
  // The run-only arm must exist for this pair to mean anything.
  const r = requestSpy();
  const only = mcpOn({ SCARLOOP_RUN_TOOLS: 'run', SCARLOOP_JOB: 'job-b3', SCARLOOP_JOB_SECRET: 's' }, r.request);
  const onlyNames = (await only.call('tools/list')).result.tools.map((t) => t.name);
  assert.deepEqual(onlyNames, ['scarloop_run']);
  await only.end();
});
