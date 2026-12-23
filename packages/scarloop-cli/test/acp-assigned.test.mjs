// / D3a: the `assigned` permission mode (acpPermissionDecision, ACP_ASSIGNED_TABLE), its session meta, the open op's
// refusals, the gate through the fake ACP adapter, and the Scarloop tool list an assigned job gets (no scarloop_recall).
// Headless: no window, no real Claude, no network (the fake ACP adapter of acp-model-helpers.mjs).
//
// Sabotage (each must turn the named test red; revert after):
//   make it allow any mcp__scarloop__ tool -> AS2 "scarloop_recall gives deny"
//   always allow reads -> AS2 outside cases
//   allow fetch -> AS2 fetch
//   drop Read from ASSIGNED_ASK -> AS3
//   remove the check -> AS5
//   remove the check -> AS7
//   drop the SCARLOOP_ASSIGNED filter -> AS8
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACP_ASSIGNED_TABLE, ASSIGNED_SESSION_META, ASSIGNED_SCARLOOP_TOOLS, acpPermissionDecision } from '../src/acp-client.mjs';
import { harnessRequest, harnessStream } from './front-helpers.mjs';
import { acpSetup, answer } from './acp-model-helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));
const JOBS = '/v1/acp-jobs';
const openAssigned = (c, extra = {}) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project, model: 'sonnet', mode: 'assigned', ...extra }, 30_000);
const closeJob = (c, jobId) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'close', jobId }, 10_000);
const promptJob = (c, jobId, text, events = []) => harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text }, (e) => events.push(e), 30_000);
const asJson = (x) => JSON.parse(JSON.stringify(x));

/** A JSON-RPC client on a child's stdin/stdout (copied from mcp-tools.test.mjs). */
function mcpClient(child) {
  let buf = '';
  const lines = [];
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      lines.push(line);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  let next = 1;
  return {
    lines,
    call: (method, params) => new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    }),
  };
}

test('AS1 ACP_ASSIGNED_TABLE has exactly the eight assigned rows, in order', () => {
  assert.deepEqual(ACP_ASSIGNED_TABLE.map((r) => r._id), ['assigned_scarloop_tool', 'assigned_think', 'assigned_looks_inside', 'assigned_no_fetch', 'assigned_edit_host_run', 'assigned_edit_hard_link', 'assigned_edit_inside', 'assigned_rest']);
});

test('AS2 acpPermissionDecision in assigned mode: looks and edits inside the folder and three Scarloop tools allowed; everything outside, fetch, recall, shell refused', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acp-assigned-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'acp-assigned-out-')));
  writeFileSync(join(root, 'a.txt'), 'a\n');
  mkdirSync(join(root, 'sub'));
  const prot = join(root, 'prot');
  mkdirSync(prot);
  symlinkSync(outside, join(root, 'out'));
  const d = (o) => acpPermissionDecision({ mode: 'assigned', root, protect: [prot], ...o });

  // allow
  assert.deepEqual(d({ kind: 'read', title: 'Read a.txt', rawInput: { file_path: join(root, 'a.txt') } }), { rule: 'assigned_looks_inside', decision: 'allow' }, 'read <root>/a.txt gives allow');
  assert.equal(d({ kind: 'read', title: 'Read a.txt', rawInput: { file_path: 'a.txt' } }).decision, 'allow', 'read a.txt (relative) gives allow');
  assert.equal(d({ kind: 'search', title: 'grep -n x', rawInput: { pattern: '\\.\\./x', path: root } }).decision, 'allow', 'a grep regex with dots inside the root gives allow');
  assert.equal(d({ kind: 'search', title: 'Find `**/*.ts`', rawInput: { pattern: '**/*.ts' } }).decision, 'allow', 'a glob with no path (the folder) gives allow');
  assert.equal(d({ kind: 'search', title: 'Find', rawInput: { path: join(root, 'sub'), pattern: '*.md' } }).decision, 'allow', 'a find under <root>/sub gives allow');
  assert.equal(d({ kind: 'think', title: 'think' }).decision, 'allow', 'think gives allow');
  assert.deepEqual(d({ kind: 'edit', title: 'Write b.txt', rawInput: { file_path: join(root, 'b.txt') } }), { rule: 'assigned_edit_inside', decision: 'allow' }, 'edit <root>/b.txt gives allow');
  for (const name of ['mcp__scarloop__scarloop_run', 'mcp__scarloop__scarloop_scratch_test', 'mcp__scarloop__scarloop_reason']) {
    assert.deepEqual(d({ kind: 'other', title: name }), { rule: 'assigned_scarloop_tool', decision: 'allow' }, name + ' gives allow');
  }

  // deny
  const denies = [
    ['read /etc/hosts', { kind: 'read', title: 'Read /etc/hosts', rawInput: { file_path: '/etc/hosts' } }],
    ['read ~/.ssh/id_ed25519', { kind: 'read', title: 'Read key', rawInput: { file_path: join(homedir(), '.ssh', 'id_ed25519') } }],
    ['read ../x', { kind: 'read', title: 'Read ../x', rawInput: { file_path: '../x' } }],
    ['read through the symlink out/', { kind: 'read', title: 'Read out/f', rawInput: { file_path: join(root, 'out', 'f') } }],
    ['read <root>/.env', { kind: 'read', title: 'Read .env', rawInput: { file_path: join(root, '.env') } }],
    ['read under protect', { kind: 'read', title: 'Read prot/k', rawInput: { file_path: join(prot, 'k') } }],
    ['read with no path', { kind: 'read', title: 'Read', rawInput: {} }],
    ['grep in /etc', { kind: 'search', title: 'grep x', rawInput: { pattern: 'x', path: '/etc' } }],
    ['grep with glob /etc/**', { kind: 'search', title: 'grep x', rawInput: { pattern: 'x', glob: '/etc/**' } }],
    ['find /etc/*', { kind: 'search', title: 'Find', rawInput: { pattern: '/etc/*' } }],
    ['find ../**', { kind: 'search', title: 'Find', rawInput: { pattern: '../**' } }],
    ['find ~/.ssh/*', { kind: 'search', title: 'Find', rawInput: { pattern: '~/.ssh/*' } }],
    ['find {src,/etc}/*', { kind: 'search', title: 'Find', rawInput: { pattern: '{src,/etc}/*' } }],
    ['mcp__other__x', { kind: 'other', title: 'mcp__other__x' }],
    ['execute', { kind: 'execute', title: 'ls' }],
    ['edit /tmp/x.txt', { kind: 'edit', title: 'Write /tmp/x.txt', rawInput: { file_path: '/tmp/x.txt' } }],
  ];
  for (const [name, o] of denies) assert.equal(d(o).decision, 'deny', name + ' gives deny: ' + JSON.stringify(d(o)));
  assert.deepEqual(d({ kind: 'fetch', title: 'Fetch https://evil.example' }), { rule: 'assigned_no_fetch', decision: 'deny' }, 'fetch gives deny');
  assert.deepEqual(d({ kind: 'other', title: 'mcp__scarloop__scarloop_recall' }), { rule: 'assigned_rest', decision: 'deny' }, 'scarloop_recall gives deny');
});

test('AS3 ASSIGNED_SESSION_META: looks and edits ask, the shell/web search/subagents are removed, only Scarloop MCP, no settings files', () => {
  const o = ASSIGNED_SESSION_META.claudeCode.options;
  for (const tool of ['Read', 'Grep', 'Glob', 'LS', 'Write', 'Edit', 'WebFetch']) assert.ok(o.settings.permissions.ask.includes(tool), tool + ' asks: ' + JSON.stringify(o.settings.permissions.ask));
  for (const tool of ['Bash', 'BashOutput', 'KillShell', 'WebSearch', 'Task', 'Agent']) assert.ok(o.disallowedTools.includes(tool), tool + ' removed: ' + JSON.stringify(o.disallowedTools));
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(o.settingSources, []);
  assert.deepEqual(ASSIGNED_SCARLOOP_TOOLS, ['mcp__scarloop__scarloop_run', 'mcp__scarloop__scarloop_scratch_test', 'mcp__scarloop__scarloop_reason']);
});

test('AS4 open in assigned mode: the session gets ASSIGNED_SESSION_META and the MCP server env carries SCARLOOP_ASSIGNED=1', async (t) => {
  const c = await acpSetup({ adapterOptions: { models: ['sonnet', 'haiku'], replies: [answer('ok')] } });
  t.after(() => c.stop());
  mkdirSync(join(c.project, '.git'));
  const opened = await openAssigned(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal(opened.body.mode, 'assigned');
  assert.equal(opened.body.model, 'sonnet');
  const news = c.adapter.sessionNews()[0];
  assert.deepEqual(asJson(news.meta.claudeCode.options), asJson(ASSIGNED_SESSION_META.claudeCode.options));
  const env = news.mcpServers[0].env;
  const flag = env.find((e) => e.name === 'SCARLOOP_ASSIGNED');
  assert.ok(flag, 'SCARLOOP_ASSIGNED is in the MCP env: ' + JSON.stringify(env.map((e) => e.name)));
  assert.equal(flag.value, '1');
  assert.equal((await closeJob(c, opened.body.jobId)).status, 200);
});

test('AS5 open refusals in assigned mode: no .git, no model, an unknown mode; each 400 and no agent spawned', async (t) => {
  const c = await acpSetup({ adapterOptions: { models: ['sonnet'], replies: [answer('ok')] } });
  t.after(() => c.stop());
  const noGit = await openAssigned(c);
  assert.equal(noGit.status, 400, JSON.stringify(noGit.body));
  assert.equal(noGit.body.code, 'BAD_REQUEST');
  mkdirSync(join(c.project, '.git'));
  const noModel = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project, mode: 'assigned' }, 30_000);
  assert.equal(noModel.status, 400, JSON.stringify(noModel.body));
  assert.equal(noModel.body.code, 'MODEL_REQUIRED');
  const other = await openAssigned(c, { mode: 'other' });
  assert.equal(other.status, 400, JSON.stringify(other.body));
  assert.equal(other.body.code, 'BAD_REQUEST');
  assert.equal(c.adapter.spawns().length, 0, 'nothing spawned');
});

test('AS6 the gate through the fake adapter in assigned mode: /etc/hosts, fetch and recall refused; a.txt and scarloop_run allowed', async (t) => {
  // a.txt is relative: the reply list is fixed before c.project is known, and a relative path resolves against the job's folder.
  const steps = [
    { do: 'ask', title: 'Read /etc/hosts', kind: 'read', rawInput: { file_path: '/etc/hosts' } },
    { do: 'ask', title: 'Read a.txt', kind: 'read', rawInput: { file_path: 'a.txt' } },
    { do: 'ask', title: 'Fetch https://evil.example', kind: 'fetch', rawInput: { url: 'https://evil.example' } },
    { do: 'ask', title: 'mcp__scarloop__scarloop_recall', kind: 'other', rawInput: { about: 'x' } },
    { do: 'ask', title: 'mcp__scarloop__scarloop_run', kind: 'other', rawInput: { command: 'ls' } },
    { do: 'say', text: 'done' },
  ];
  const c = await acpSetup({ adapterOptions: { models: ['sonnet'], replies: [steps] } });
  t.after(() => c.stop());
  mkdirSync(join(c.project, '.git'));
  writeFileSync(join(c.project, 'a.txt'), 'a\n');
  const opened = await openAssigned(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const r = await promptJob(c, opened.body.jobId, 'go');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(c.adapter.steps().filter((s) => s.do === 'ask').map((s) => s.outcome), ['reject', 'once', 'reject', 'reject', 'once']);
  assert.equal((await closeJob(c, opened.body.jobId)).status, 200);
});

test('AS7 scarloop_recall is refused for an assigned job: op tool answers 403 NOT_IN_ASSIGNED', async (t) => {
  const secrets = new Map();
  const c = await acpSetup({
    adapterOptions: { models: ['sonnet'], replies: [[{ do: 'wait', ms: 1500 }, { do: 'say', text: 'ok' }]] },
    deps: { acpJobMcp: ({ jobId, secret }) => { secrets.set(jobId, secret); return []; } },
  });
  t.after(() => c.stop());
  mkdirSync(join(c.project, '.git'));
  const opened = await openAssigned(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  const prompt = promptJob(c, jobId, 'go');
  await new Promise((r) => setTimeout(r, 400));
  const r = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret: secrets.get(jobId), tool: 'scarloop_recall', args: { about: 'x' } }, 10_000);
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.code, 'NOT_IN_ASSIGNED');
  const done = await prompt;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await closeJob(c, jobId)).status, 200);
});

test('AS7b a solver tool is refused for an assigned job: op tool scarloop_solve answers 403 NOT_IN_ASSIGNED', async (t) => {
  const secrets = new Map();
  const c = await acpSetup({
    adapterOptions: { models: ['sonnet'], replies: [[{ do: 'wait', ms: 1500 }, { do: 'say', text: 'ok' }]] },
    deps: { acpJobMcp: ({ jobId, secret }) => { secrets.set(jobId, secret); return []; } },
  });
  t.after(() => c.stop());
  mkdirSync(join(c.project, '.git'));
  const opened = await openAssigned(c);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  const prompt = promptJob(c, jobId, 'go');
  await new Promise((r) => setTimeout(r, 400));
  for (const tool of ['scarloop_solve', 'scarloop_smt']) {
    const r = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret: secrets.get(jobId), tool, args: {} }, 10_000);
    assert.equal(r.status, 403, tool + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.code, 'NOT_IN_ASSIGNED');
  }
  const done = await prompt;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await closeJob(c, jobId)).status, 200);
});

test('AS8 the mcp-tools child with SCARLOOP_ASSIGNED=1 lists only run, scratch_test, reason; a call to scarloop_recall is refused as unknown', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mcpt-as8-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, 'mcp-tools'], { env: { ...process.env, SCARLOOP_HOME: home, SCARLOOP_JOB: 'job-as8', SCARLOOP_JOB_SECRET: 'secret-as8', SCARLOOP_ASSIGNED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const rpc = mcpClient(child);
  await rpc.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const list = await rpc.call('tools/list');
  assert.deepEqual(list.result.tools.map((x) => x.name), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_reason']);
  const called = await rpc.call('tools/call', { name: 'scarloop_recall', arguments: { about: 'x' } });
  assert.equal(called.result.isError, true);
  assert.equal(called.result.content[0].text, 'refused: no Scarloop tool named scarloop_recall');
  child.stdin.end();
  assert.equal(await exited, 0);
});
