// A held ACP session per job (POST /v1/acp-jobs) and the `steps` permission mode (acpPermissionDecision). Evidence
// rule (as acp-model.test.mjs): counts of processes and prompts are read from the fake adapter's OWN log.
//
// Sabotage (each must turn the named H2 case red; revert after):
//   make the row always deny -> H2 "mcp__scarloop__scarloop_run gives allow" fails
//                          (always allow: H2 "mcp__other__x gives deny" fails, as steps_rest never sees it)
//   make the row always deny -> H2 "read gives allow" fails
//                          (always allow: H2 "execute gives deny" fails)
//   make the row always allow -> H2 ".env / .git/config / ../b.txt / protect gives deny" fail
//                          (always deny: H2 "<root>/a.txt gives allow" fails)
//   make the row allow -> H2 "execute gives deny" and "mcp__other__x gives deny" fail
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessRequest, harnessStream } from './front-helpers.mjs';
import { ACP_STEPS_TABLE, STEPS_SESSION_META, acpPermissionDecision } from '../src/acp-client.mjs';
import { acpSetup, answer } from './acp-model-helpers.mjs';

const JOBS = '/v1/acp-jobs';
const openJob = (c) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project }, 30_000);
const promptJob = (c, jobId, text, events = []) => harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text }, (e) => events.push(e), 30_000);
const closeJob = (c, jobId) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'close', jobId }, 10_000);

test('H1 open, three prompts, close: ONE agent process and three prompts in its own log; each result has a stopReason; a prompt after close is 404', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('one'), answer('two'), answer('three')] } });
  t.after(() => c.stop());
  const opened = await openJob(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  assert.equal(typeof jobId, 'string');
  assert.equal(opened.body.secret, undefined, 'the job secret is never sent to the client');
  for (const text of ['first', 'second', 'third']) {
    const events = [];
    const r = await promptJob(c, jobId, text, events);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(typeof r.body.stopReason, 'string', 'each result carries a stopReason');
    assert.ok(r.body.permissions && typeof r.body.permissions.allowed === 'number', 'and the permission counts');
    assert.ok(events.some((e) => e.type === 'run' && typeof e.cancelToken === 'string'), 'a run line with a cancel token');
  }
  assert.equal(c.adapter.spawns().length, 1, 'exactly ONE agent process for the whole job');
  assert.deepEqual(c.adapter.prompts().map((p) => p.text), ['first', 'second', 'third'], 'three prompts into that one session');
  const closed = await closeJob(c, jobId);
  assert.equal(closed.status, 200);
  assert.deepEqual(closed.body, { closed: true });
  const after = await promptJob(c, jobId, 'fourth');
  assert.equal(after.status, 404);
  assert.equal(after.body.code, 'NO_JOB');
  assert.equal((await closeJob(c, jobId)).status, 404, 'closing twice is 404');
});

test('H1b two overlapping prompts on one job: the second answers 409 JOB_BUSY', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [[{ do: 'wait', ms: 1500 }], answer('ok')] } });
  t.after(() => c.stop());
  const { body: { jobId } } = await openJob(c);
  assert.equal(typeof jobId, 'string');
  const first = promptJob(c, jobId, 'slow');
  // Let the first prompt reach the harness and mark the job busy.
  await new Promise((r) => setTimeout(r, 400));
  const second = await promptJob(c, jobId, 'overlap');
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, 'JOB_BUSY');
  const r1 = await first;
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(c.adapter.prompts().length, 1, 'the refused prompt never reached the agent');
  assert.equal((await closeJob(c, jobId)).status, 200);
});

test('H2 acpPermissionDecision in steps mode: Scarloop tools and looks allowed, edits inside the root allowed, everything else refused by its row', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acp-steps-')));
  const prot = join(root, 'prot');
  mkdirSync(prot);
  mkdirSync(join(root, '.git'));
  const d = (o) => acpPermissionDecision({ mode: 'steps', root, protect: [prot], ...o });
  const ids = ACP_STEPS_TABLE.map((r) => r._id);
  assert.deepEqual(ids, ['steps_scarloop_tool', 'steps_looks', 'steps_edit_host_run', 'steps_edit_hard_link', 'steps_edit_inside', 'steps_rest']); // The host-run row sits before the inside row (test/a56-s7a-r6.test.mjs)

  assert.deepEqual(d({ kind: 'other', title: 'mcp__scarloop__scarloop_run' }), { rule: 'steps_scarloop_tool', decision: 'allow' }, 'mcp__scarloop__scarloop_run gives allow');
  assert.deepEqual(d({ kind: 'other', title: 'mcp__other__x' }), { rule: 'steps_rest', decision: 'deny' }, 'mcp__other__x gives deny');
  assert.deepEqual(d({ kind: 'edit', rawInput: { file_path: join(root, 'a.txt') } }), { rule: 'steps_edit_inside', decision: 'allow' }, '<root>/a.txt gives allow');
  assert.deepEqual(d({ kind: 'edit', rawInput: { file_path: join(root, '..', 'b.txt') } }), { rule: 'steps_rest', decision: 'deny' }, '<root>/../b.txt gives deny');
  assert.deepEqual(d({ kind: 'edit', rawInput: { file_path: join(root, '.env') } }), { rule: 'steps_rest', decision: 'deny' }, '<root>/.env gives deny');
  assert.deepEqual(d({ kind: 'edit', rawInput: { file_path: join(root, '.git', 'config') } }), { rule: 'steps_rest', decision: 'deny' }, '<root>/.git/config gives deny');
  assert.deepEqual(d({ kind: 'edit', rawInput: { file_path: join(prot, 'x.txt') } }), { rule: 'steps_rest', decision: 'deny' }, 'a path under a protect entry gives deny');
  assert.deepEqual(d({ kind: 'execute', title: 'ls' }), { rule: 'steps_rest', decision: 'deny' }, 'execute gives deny');
  assert.deepEqual(d({ kind: 'read', title: 'read a.txt' }), { rule: 'steps_looks', decision: 'allow' }, 'read gives allow');
  // `path` is read when there is no file_path (a handed-over write names a project-relative path).
  assert.equal(d({ kind: 'edit', rawInput: { path: 'sub/new.txt' } }).decision, 'allow');
  // No steps row ever gives ask.
  for (const kind of ['read', 'search', 'think', 'fetch', 'edit', 'delete', 'move', 'execute', 'other', undefined]) {
    assert.notEqual(d({ kind, title: 'x', rawInput: { file_path: join(root, 'a.txt') } }).decision, 'ask', String(kind));
  }
  // The other modes keep their own rows.
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'auto' }), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'ask' }), { rule: 'ask_mode_rest', decision: 'ask' });
});

test('H3 the open op passes STEPS_SESSION_META: the fake adapter got disallowedTools with Bash in session/new', async (t) => {
  const c = await acpSetup({ adapterOptions: { replies: [answer('ok')] } });
  t.after(() => c.stop());
  const opened = await openJob(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const meta = c.adapter.sessionNews()[0]?.meta?.claudeCode?.options;
  assert.ok(meta, 'session/new carried claudeCode options');
  assert.ok(meta.disallowedTools?.includes('Bash'), 'the shell is removed: ' + JSON.stringify(meta.disallowedTools));
  assert.deepEqual(meta.disallowedTools, STEPS_SESSION_META.claudeCode.options.disallowedTools);
  assert.equal(meta.tools, undefined, 'Claude keeps its own other tools');
  assert.equal(meta.strictMcpConfig, true, 'only the MCP servers Scarloop passes');
  assert.equal(meta.promptSuggestions, false, 'no predicted follow-up prompt per turn');
  // The job's own Scarloop MCP server (`scarloop mcp-tools`), with only the home, the job id and its secret.
  const servers = c.adapter.sessionNews()[0].mcpServers;
  assert.equal(servers.length, 1, JSON.stringify(servers));
  assert.equal(servers[0].name, 'scarloop');
  assert.equal(servers[0].command, process.execPath);
  assert.deepEqual(servers[0].args.slice(-1), ['mcp-tools']);
  assert.ok(servers[0].args[0].endsWith(join('bin', 'scarloop.mjs')), servers[0].args[0]);
  // The harness may add SCARLOOP_NO_SOLVER=1; that is the only addition allowed.
  const isNoSolver = (e) => e.name === 'SCARLOOP_NO_SOLVER';
  const extra = servers[0].env.filter(isNoSolver);
  const env = servers[0].env.filter((e) => !isNoSolver(e));
  assert.deepEqual(env.map((e) => e.name), ['SCARLOOP_HOME', 'SCARLOOP_JOB', 'SCARLOOP_JOB_SECRET']);
  assert.equal(env[1].value, opened.body.jobId);
  assert.match(env[2].value, /^[0-9a-f]{64}$/);
  // No solver venv in the test home, so the harness marks the solver as absent.
  assert.deepEqual(extra, [{ name: 'SCARLOOP_NO_SOLVER', value: '1' }], JSON.stringify(servers[0].env));
  assert.equal((await closeJob(c, opened.body.jobId)).status, 200);
});
