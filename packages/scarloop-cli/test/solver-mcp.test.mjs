// : the solver tools (`scarloop_solve`, `scarloop_smt`) on Scarloop's MCP server, and the doctor's solver line. In process:
// serveMcpTools on in-memory streams with a fake `request` (no harness, no sandbox, no venv, no network).
//
// Sabotage (each must turn the named case red; revert after):
//   list the solver tools even when SCARLOOP_NO_SOLVER=1 (mcp-tools-server.mjs) -> SM2 fails
//   print `available` in place of the missing-piece reason (cli.mjs) -> SM5 fails
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { MCP_TOOL_TIMEOUT_MS, SCARLOOP_MCP_TOOL_LIST, SCARLOOP_SOLVER_MCP_TOOLS, serveMcpTools } from '../src/mcp-tools-server.mjs';
import { SOLVER_TOOL_DEFS } from '../src/solver/tool.mjs';
import { isExecutable } from '../src/deps.mjs';
import { main } from '../src/cli.mjs';

const OLD = ['scarloop_run', 'scarloop_scratch_test', 'scarloop_recall', 'scarloop_reason'];
const SOLVER = ['scarloop_solve', 'scarloop_smt'];
const ENV = { SCARLOOP_JOB: 'job-sm', SCARLOOP_JOB_SECRET: 'secret-sm' };

/** Sends `messages` to an in-process server, ends the input, and returns {answers by id, every request posted}. */
async function serve(env, messages, answer = async () => ({ status: 200, body: { reason: 'ok' } })) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let out = '';
  output.on('data', (c) => { out += c; });
  const posted = [];
  const request = async (method, path, body, timeoutMs) => { posted.push({ method, path, body, timeoutMs }); return answer(body); };
  const done = serveMcpTools({ input, output, env, request });
  for (const m of messages) input.write(JSON.stringify(m) + '\n');
  input.end();
  await done;
  const byId = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    const m = JSON.parse(line);
    assert.equal(m.jsonrpc, '2.0');
    byId.set(m.id, m);
  }
  return { byId, posted };
}
const list = (id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/list' });
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...(args === undefined ? {} : { arguments: args }) } });

test('SM1 tools/list with SCARLOOP_NO_SOLVER unset: the four old tools, then scarloop_solve and scarloop_smt, each always-load', async () => {
  const { byId, posted } = await serve({ ...ENV }, [list()]);
  const tools = byId.get(1).result.tools;
  assert.deepEqual(tools.map((t) => t.name), [...OLD, ...SOLVER]);
  for (const t of tools) assert.equal(t._meta?.['anthropic/alwaysLoad'], true, t.name + ' is always-load');
  for (const name of SOLVER) {
    const t = tools.find((x) => x.name === name);
    const def = SOLVER_TOOL_DEFS.find((x) => x.name === name);
    assert.equal(t.description, def.description);
    assert.deepEqual(t.inputSchema, def.inputSchema);
  }
  assert.equal(posted.length, 0, 'listing posts nothing');
  // The old list keeps exactly its four entries; the solver list is its own frozen list.
  assert.deepEqual(SCARLOOP_MCP_TOOL_LIST.map((t) => t.name), OLD);
  assert.deepEqual(SCARLOOP_SOLVER_MCP_TOOLS.map((t) => t.name), SOLVER);
  assert.ok(Object.isFrozen(SCARLOOP_SOLVER_MCP_TOOLS));
  for (const t of SCARLOOP_SOLVER_MCP_TOOLS) assert.ok(Object.isFrozen(t));
  // SCARLOOP_NO_REASON=1 still drops only scarloop_reason.
  const noReason = await serve({ ...ENV, SCARLOOP_NO_REASON: '1' }, [list()]);
  assert.deepEqual(noReason.byId.get(1).result.tools.map((t) => t.name), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_recall', ...SOLVER]);
});

test('SM2 (S16) with SCARLOOP_NO_SOLVER=1 tools/list is exactly the old tools, and a solver call is refused as unknown (nothing posted)', async () => {
  const { byId, posted } = await serve({ ...ENV, SCARLOOP_NO_SOLVER: '1' }, [list(), call(2, 'scarloop_solve', { facts: 'f.json', model: 'm.json' }), call(3, 'scarloop_smt', { conditions: 'c.json' })]);
  assert.deepEqual(byId.get(1).result.tools.map((t) => t.name), OLD);
  for (const id of [2, 3]) {
    assert.equal(byId.get(id).result.isError, true);
    assert.match(byId.get(id).result.content[0].text, /^refused: no Scarloop tool named scarloop_(solve|smt)$/);
  }
  assert.equal(posted.length, 0);
  // Any other value leaves them on.
  const other = await serve({ ...ENV, SCARLOOP_NO_SOLVER: '0' }, [list()]);
  assert.deepEqual(other.byId.get(1).result.tools.map((t) => t.name), [...OLD, ...SOLVER]);
});

test('SM3 tools/call scarloop_solve / scarloop_smt post ONE op:tool each with the job id and secret; {reason} is text, {reason, isError:true} is an error', async () => {
  const args = { facts: 'facts.json', model: 'model.json', limit_s: 5 };
  const ok = await serve({ ...ENV }, [call(1, 'scarloop_solve', args)], async () => ({ status: 200, body: { reason: 'RULES: every shift has one person\nStatus: optimal.' } }));
  assert.deepEqual(ok.posted, [{ method: 'POST', path: '/v1/acp-jobs', body: { op: 'tool', jobId: 'job-sm', secret: 'secret-sm', tool: 'scarloop_solve', args }, timeoutMs: MCP_TOOL_TIMEOUT_MS }]);
  const r = ok.byId.get(1).result;
  assert.equal(r.isError, undefined, JSON.stringify(r));
  assert.deepEqual(r.content, [{ type: 'text', text: 'RULES: every shift has one person\nStatus: optimal.' }]);

  const bad = await serve({ ...ENV }, [call(1, 'scarloop_solve', args)], async () => ({ status: 200, body: { reason: 'x', isError: true } }));
  assert.equal(bad.byId.get(1).result.isError, true);
  assert.equal(bad.byId.get(1).result.content[0].text, 'x');

  // scarloop_smt: no `command` is needed either.
  const smt = await serve({ ...ENV }, [call(1, 'scarloop_smt', { conditions: 'c.json' })], async () => ({ status: 200, body: { reason: 'sat' } }));
  assert.equal(smt.posted.length, 1);
  assert.deepEqual(smt.posted[0].body, { op: 'tool', jobId: 'job-sm', secret: 'secret-sm', tool: 'scarloop_smt', args: { conditions: 'c.json' } });
  assert.equal(smt.byId.get(1).result.content[0].text, 'sat');

  // A harness that does not answer is an error answer, never a throw.
  const down = await serve({ ...ENV }, [call(1, 'scarloop_smt', { conditions: 'c.json' })], async () => { throw new Error('ECONNREFUSED'); });
  assert.equal(down.byId.get(1).result.isError, true);
  assert.equal(down.byId.get(1).result.content[0].text, 'refused: the Scarloop harness did not answer');
});

test('SM4 solver arguments that are not an object are refused before anything is posted', async () => {
  const msgs = [
    call(1, 'scarloop_solve', 'facts.json'),
    call(2, 'scarloop_solve', ['facts.json', 'model.json']),
    call(3, 'scarloop_smt', null),
    call(4, 'scarloop_smt', 7),
    call(5, 'scarloop_solve'),
  ];
  const { byId, posted } = await serve({ ...ENV }, msgs);
  for (const id of [1, 2, 3, 4, 5]) {
    const r = byId.get(id).result;
    assert.equal(r.isError, true, 'id ' + id);
    assert.equal(r.content[0].text, 'refused: arguments must be an object', 'id ' + id);
  }
  assert.equal(posted.length, 0, 'nothing reached the harness');
});

// ---- the doctor -------------------------------------------------------------------------------------------------------

const fsOps = { realpath: realpathSync, isExecutable };
function doctorDeps(home, solverDoctor) {
  return {
    version: '0.0.0-test', scarloopHome: home, pathEnv: '', fsOps, env: {},
    sandboxBinary: '/nonexistent/scarloop-sandbox',
    readAudit: () => null,
    desktopFindBinary: () => { const e = new Error('DESKTOP_BINARY_MISSING'); e.code = 'DESKTOP_BINARY_MISSING'; throw e; },
    ...(solverDoctor ? { solverDoctor } : {}),
  };
}

test('SM5 (S16) doctor: the solver line says what is missing, or the versions; information only, the exit code is the same', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-solver-doctor-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const missing = await main(['doctor'], doctorDeps(home, async () => ({ available: false, why: 'no venv at X' })));
  assert.ok(missing.stdout.includes('solver tools: not available: no venv at X\n'), missing.stdout);
  assert.doesNotMatch(missing.stdout, /solver tools: available/);
  assert.doesNotMatch(missing.stderr, /solver/, 'never a warning');

  const ok = await main(['doctor'], doctorDeps(home, async () => ({ available: true, versions: { ortools: '9.15.6755', 'z3-solver': '5.4.1.0', python: '3.12.4' } })));
  assert.ok(ok.stdout.includes('solver tools: available (ortools 9.15.6755, z3-solver 5.4.1.0, Python 3.12.4)\n'), ok.stdout);
  assert.doesNotMatch(ok.stderr, /solver/);

  const broken = await main(['doctor'], doctorDeps(home, async () => { throw new Error('boom'); }));
  assert.ok(broken.stdout.includes('solver tools: not checked (the check failed)\n'), broken.stdout);

  // The solver line never changes the doctor's verdict.
  assert.equal(missing.code, ok.code);
  assert.equal(broken.code, ok.code);
  assert.equal(missing.stderr, ok.stderr);

  // No runner and no override: the reason is the runner (nothing is run).
  const noRunner = await main(['doctor'], { ...doctorDeps(home), sandboxBinary: null });
  assert.ok(noRunner.stdout.includes('solver tools: not available: the sandbox runner is not installed\n'), noRunner.stdout);
  // The line sits after the sandbox runner's and before desktop control's.
  const lines = ok.stdout.split('\n');
  const at = lines.findIndex((l) => l.startsWith('solver tools:'));
  assert.equal(lines[at - 1], 'sandbox runner: found');
  assert.match(lines[at + 1], /^desktop control:/);
});
