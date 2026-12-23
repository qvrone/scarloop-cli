import './temp-root.mjs';
// slice S2 (tests first, part 2): the harness side of a builder run. Commands do NOT run in this slice: scarloop_run
// answers that nothing ran.
//   - POST /v1/acp-runs takes `builder`: true, false or absent (false = absent); anything else is a 400.
//   - builder:true is refused 409 { error, code } with NO agent spawned and exactly one signed DENIED
//     acp.builder_run line (deny, local.acp-builder-command@2, reason = the error text, no cmd), checked in this order:
//     mode not auto (BUILDER_NOT_AUTO), agent not claude (BUILDER_NOT_CLAUDE), the flag ACP_BUILDER_RUN_ENABLED off
//     (BUILDER_FLAG_OFF; on only when it is exactly 'true'), no sandbox runner (BUILDER_NO_RUNNER).
//   - A builder run opens the session with BUILDER_SESSION_META and exactly one MCP server (scarloop mcp-tools with
//     SCARLOOP_RUN_TOOLS=run, SCARLOOP_JOB=<run id>, SCARLOOP_JOB_SECRET, SCARLOOP_HOME); deps.acpBuilderMcp replaces it (a spy).
//   - Its permissions: execute refused by auto_execute_no_host_shell; kind other with _meta.claudeCode.toolName
//     mcp__scarloop__scarloop_run allowed; any other tool name (or the title alone) refused by auto_rest; confined.
//   - POST /v1/acp-jobs {op:'tool'} with the run id and its secret: scarloop_run answers { refused } (nothing ran); a wrong
//     secret 403, an unknown id 404, another tool not a success, and after the run 404.
//   - The run's first signed line acp.builder_run (READ, allow, local.acp-builder-command@2, cmd), written before the agent
//     is spawned; the result body and the stream's run event carry builder:true. A plain --auto run has none of it.
// New names are read from namespace imports, so on today's code every test fails by assertion, not by a load error.
// No real agent, no network, no model: the scripted fake agent (fixtures/fake-acp-agent.mjs) and a real harness. The
// runner is never started in this slice: deps.sandboxBinary = process.execPath is only checked for existence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as client from '../src/acp-client.mjs';
import * as audit from '../src/audit.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RULE = 'local.acp-builder-command';
const RULE_AT = 'local.acp-builder-command@2';
const JOBS = '/v1/acp-jobs';
const BAD_BUILDER = { error: 'builder must be true or false', code: 'BAD_REQUEST' };
const WORDS = {
  BUILDER_NOT_AUTO: 'a builder run is --auto only',
  BUILDER_NOT_CLAUDE: 'a builder run is Claude Code only',
  BUILDER_FLAG_OFF: 'builder mode is on only when ACP_BUILDER_RUN_ENABLED is unset or exactly true; it is set to ', // Then the value, in quotes
  BUILDER_NO_RUNNER: 'no sandbox runner on this computer, so no command runs (set SCARLOOP_SANDBOX_BIN to the built scarloop-sandbox, or build crates/scarloop-sandbox)',
};
const RUN_TOOL = 'mcp__scarloop__scarloop_run';
const RUN_TOOL_META = { claudeCode: { toolName: RUN_TOOL } };
const REASON_TOOL_META = { claudeCode: { toolName: 'mcp__scarloop__scarloop_reason' } };

const script = (steps) => JSON.stringify(steps);
const SAY = script([{ do: 'say', text: 'hello' }]);
const jsonLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const said = (r) => r.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text);
const runEvent = (r) => r.events.find((e) => e.type === 'run');
const denied = (r, tool) => r.events.filter((e) => e.type === 'step' && e.tool === tool && e.state === 'DENIED');
const envOf = (server) => Object.fromEntries((server?.env ?? []).map((e) => [e.name, e.value]));
const until = async (fn, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};
/** The ask the real adapter sends for the MCP tool (S0 (2)): kind other, the tool name as title, _meta.claudeCode.toolName. */
const askTool = ({ kind = 'other', title = RUN_TOOL, meta = RUN_TOOL_META } = {}) => ({ do: 'ask', kind, title, rawInput: { command: 'npm test' }, ...(meta ? { _meta: meta } : {}) });

/**
 * A real harness with the fake agent under the names `claude` (with CLAUDE_SESSION_META, --meta-file, --events-file),
 * `codex` and `fake` (not claude). flag: the value of ACP_BUILDER_RUN_ENABLED (null = unset). runner: whether
 * deps.sandboxBinary names a file that exists. acpSpawn is a spy that counts spawns and, at each spawn, how many
 * acp.builder_run lines the audit file already holds.
 */
async function builderSetup({ flag = 'true', runner = true, claudeFlags = [], deps = {} } = {}) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'qbr-')));
  const f = { meta: join(scratch, 'meta.json'), events: join(scratch, 'events.jsonl'), codexEvents: join(scratch, 'codex-events.jsonl') };
  const env = cleanEnv();
  delete env.ACP_BUILDER_RUN_ENABLED;
  if (flag !== null) env.ACP_BUILDER_RUN_ENABLED = flag;
  const spawns = [];
  const at = { audit: null };
  const c = await setupHarness({
    agents: {
      claude: fakeAgent(['--meta-file', f.meta, '--events-file', f.events, ...claudeFlags], { sessionMeta: client.CLAUDE_SESSION_META }),
      codex: fakeAgent(['--events-file', f.codexEvents]),
    },
    deps: {
      env,
      sandboxBinary: runner ? process.execPath : join(scratch, 'no-such-scarloop-sandbox'),
      acpSpawn: (command, args, opts) => {
        spawns.push({ command, args, marksAtSpawn: at.audit ? jsonLines(at.audit).filter((l) => l.tool === 'acp.builder_run').length : null });
        return nodeSpawn(command, args, opts);
      },
      ...deps,
    },
  });
  at.audit = c.h.paths.audit;
  return {
    ...c, f, spawns,
    audit: () => jsonLines(c.h.paths.audit),
    sessionNews: (file = f.events) => jsonLines(file).filter((e) => e.ev === 'session/new'),
    meta: () => JSON.parse(readFileSync(f.meta, 'utf8')),
  };
}

/**
 * builder:true refused with 409 {error, code}: no agent spawned, and exactly one signed DENIED line (acp.builder_run,
 * deny, local.acp-builder-command@2, reason = the 409's error text, no cmd).
 */
async function refused(c, body, code) {
  const spawnsBefore = c.spawns.length;
  const linesBefore = c.audit().length;
  const r = await c.run({ prompt: SAY, builder: true, ...body });
  const tag = `${JSON.stringify(body)} -> ${code}`;
  assert.equal(r.status, 409, `${tag}: ${r.status} ${JSON.stringify(r.body)}`);
  if (code === 'BUILDER_FLAG_OFF') { assert.equal(r.body.code, code, tag); assert.ok(r.body.error.startsWith(WORDS[code]), tag + ': ' + r.body.error); } else assert.deepEqual(r.body, { error: WORDS[code], code }, tag);
  assert.equal(c.spawns.length, spawnsBefore, `${tag}: no agent spawned`);
  const added = c.audit().slice(linesBefore);
  assert.equal(added.length, 1, `${tag}: exactly one new audit line: ${JSON.stringify(added)}`);
  const line = added[0];
  assert.equal(line.tool, 'acp.builder_run', tag);
  assert.equal(line.state, 'DENIED', tag);
  assert.equal(line.decision, 'deny', tag);
  assert.equal(line.ruleId, RULE, tag);
  assert.equal(line.ruleVersion, 2, tag);
  assert.equal(line.reason, r.body.error, `${tag}: the reason is the 409's error text`);
  assert.equal('cmd' in line, false, `${tag}: no cmd`);
  const v = audit.verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, `${tag}: the audit verifies: ${JSON.stringify(v)}`);
}

/** A plain --auto run of `claude`: today's session options, no MCP server, no builder key, no mark line. */
async function assertPlainRun(c, body, tag) {
  const before = c.audit().length;
  const r = await c.run({ agent: 'claude', mode: 'auto', prompt: SAY, ...body });
  assert.equal(r.status, 200, `${tag}: ${JSON.stringify(r.body)}`);
  assert.equal('builder' in r.body, false, `${tag}: no builder key in the result: ${JSON.stringify(r.body)}`);
  assert.equal('builder' in (runEvent(r) ?? {}), false, `${tag}: no builder key in the run event`);
  assert.deepEqual(c.meta(), client.CLAUDE_SESSION_META, `${tag}: the agent's own session options`);
  assert.deepEqual(c.sessionNews().at(-1)?.mcpServers, [], `${tag}: no MCP server`);
  assert.equal(c.audit().slice(before).filter((l) => l.tool === 'acp.builder_run').length, 0, `${tag}: no acp.builder_run line`);
  return r;
}

// --- The request field ---------------------------------------------------------------------------------------------

test('builder field: anything but true or false is a 400 (no agent spawned); builder:false is a plain --auto run', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  for (const bad of ['yes', 'true', 1, 0, null, {}, []]) {
    const before = c.spawns.length;
    const linesBefore = c.audit().length;
    const r = await c.run({ agent: 'claude', mode: 'auto', prompt: SAY, builder: bad });
    assert.equal(r.status, 400, `refused: ${JSON.stringify(bad)} (${r.status} ${JSON.stringify(r.body)})`);
    assert.deepEqual(r.body, BAD_BUILDER, JSON.stringify(bad));
    assert.equal(c.spawns.length, before, 'no agent spawned for ' + JSON.stringify(bad));
    assert.equal(c.audit().length, linesBefore, 'no audit line for the 400 of ' + JSON.stringify(bad));
  }
  await assertPlainRun(c, { builder: false }, 'builder:false');
  assert.equal(c.spawns.length, 1, 'builder:false ran the agent once');
});

// --- The 409s, in order --------------------------------------------------------------------------------------------

test('builder 409 (flag off, no runner): not auto first, then not claude, then the flag; no agent, one DENIED line each', async (t) => {
  const c = await builderSetup({ flag: 'false', runner: false }); // Unset is ON now; 'false' is off
  t.after(() => c.h.stop());
  await refused(c, { agent: 'fake', mode: 'ask' }, 'BUILDER_NOT_AUTO');
  await refused(c, { agent: 'claude', mode: 'ask' }, 'BUILDER_NOT_AUTO');
  await refused(c, { agent: 'fake', mode: 'auto' }, 'BUILDER_NOT_CLAUDE');
  await refused(c, { agent: 'codex', mode: 'auto' }, 'BUILDER_NOT_CLAUDE');
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_FLAG_OFF');
  await refused(c, { agent: 'claude' }, 'BUILDER_FLAG_OFF'); // mode absent is auto
  assert.equal(c.spawns.length, 0);
});

test('builder 409 (flag on, no runner): not auto, not claude, then no runner with the words naming SCARLOOP_SANDBOX_BIN, one DENIED line each; a plain --auto run still runs', async (t) => {
  const c = await builderSetup({ flag: 'true', runner: false });
  t.after(() => c.h.stop());
  await refused(c, { agent: 'claude', mode: 'ask' }, 'BUILDER_NOT_AUTO');
  await refused(c, { agent: 'codex', mode: 'auto' }, 'BUILDER_NOT_CLAUDE');
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_NO_RUNNER');
  assert.equal(c.spawns.length, 0, 'no agent spawned by any refused builder run');
  // No silent downgrade the other way either: without the mark, a plain --auto run needs no runner.
  await assertPlainRun(c, {}, 'plain --auto with no runner');
});

test('builder 409 (flag on, runner present): not auto and not claude are still refused, one DENIED line each', async (t) => {
  const c = await builderSetup({ flag: 'true', runner: true });
  t.after(() => c.h.stop());
  await refused(c, { agent: 'claude', mode: 'ask' }, 'BUILDER_NOT_AUTO');
  await refused(c, { agent: 'fake', mode: 'auto' }, 'BUILDER_NOT_CLAUDE');
  await refused(c, { agent: 'codex', mode: 'auto' }, 'BUILDER_NOT_CLAUDE');
  assert.equal(c.spawns.length, 0);
});

test('builder 409: the flag is on only when ACP_BUILDER_RUN_ENABLED is exactly "true" ("1" is off); one DENIED line', async (t) => {
  const c = await builderSetup({ flag: '1', runner: true });
  t.after(() => c.h.stop());
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_FLAG_OFF');
  assert.equal(c.spawns.length, 0);
});

// --- The builder session -------------------------------------------------------------------------------------------

test('builder session: BUILDER_SESSION_META and exactly one MCP server (scarloop mcp-tools, SCARLOOP_RUN_TOOLS=run, the run id, a secret, the home)', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  assert.ok(client.BUILDER_SESSION_META && typeof client.BUILDER_SESSION_META === 'object', 'BUILDER_SESSION_META is exported');
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(c.spawns.length, 1, 'the agent was spawned once');
  assert.deepEqual(c.meta(), client.BUILDER_SESSION_META, 'session/new _meta is the builder options, not the agent\'s own');
  assert.notDeepEqual(c.meta(), client.CLAUDE_SESSION_META);
  const sn = c.sessionNews();
  assert.equal(sn.length, 1, JSON.stringify(sn));
  const servers = sn[0].mcpServers;
  assert.ok(Array.isArray(servers) && servers.length === 1, 'exactly one MCP server: ' + JSON.stringify(servers));
  assert.equal(servers[0].name, 'scarloop');
  assert.equal(servers[0].command, process.execPath);
  assert.equal(servers[0].args?.at(-1), 'mcp-tools', JSON.stringify(servers[0].args));
  const env = envOf(servers[0]);
  assert.equal(env.SCARLOOP_RUN_TOOLS, 'run', JSON.stringify(servers[0].env));
  assert.match(String(env.SCARLOOP_JOB), UUID, 'SCARLOOP_JOB is the run id (a UUID)');
  assert.ok(typeof env.SCARLOOP_JOB_SECRET === 'string' && env.SCARLOOP_JOB_SECRET.length > 0, 'a non-empty secret');
  assert.equal(env.SCARLOOP_HOME, dirname(dirname(c.h.paths.audit)), 'this harness\'s home');
  // The secret goes to the MCP server only: never on the stream, in the result or in the audit.
  assert.equal(JSON.stringify(r).includes(env.SCARLOOP_JOB_SECRET), false, 'the secret is not in the stream or the result');
  assert.equal(readFileSync(c.h.paths.audit, 'utf8').includes(env.SCARLOOP_JOB_SECRET), false, 'the secret is not in the audit');
  assert.equal(r.body.builder, true);
  assert.equal(runEvent(r)?.builder, true, 'the run event carries builder:true');
});

test('builder session: deps.acpBuilderMcp replaces the server; it gets a UUID run id, a secret and the run\'s real folder; a plain run never calls it', async (t) => {
  const calls = [];
  const sentinel = [{ name: 'scarloop', command: process.execPath, args: ['spy-server'], env: [{ name: 'SPY', value: '1' }] }];
  const c = await builderSetup({ deps: { acpBuilderMcp: (o) => { calls.push(o); return sentinel; } } });
  t.after(() => c.h.stop());
  await assertPlainRun(c, {}, 'plain --auto with the spy');
  assert.equal(calls.length, 0, 'a plain --auto run never builds the builder server');
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(calls.length, 1, 'called once for the builder run');
  assert.match(String(calls[0]?.runId), UUID);
  assert.ok(typeof calls[0]?.secret === 'string' && calls[0].secret.length > 0, 'a non-empty secret');
  assert.equal(calls[0]?.dir, realpathSync(c.proj), 'the run\'s real folder');
  assert.deepEqual(c.sessionNews().at(-1)?.mcpServers, sentinel, 'its return value is the mcpServers');
  assert.deepEqual(c.meta(), client.BUILDER_SESSION_META);
});

for (const flag of ['true', 'false']) { // Unset is on now, so "off" is the value 'false'
  test(`plain --auto with the flag ${flag === 'true' ? 'on' : 'off'}: claude keeps CLAUDE_SESSION_META, no MCP server, no builder key (absent and builder:false)`, async (t) => {
    const calls = [];
    const c = await builderSetup({ flag, deps: { acpBuilderMcp: (o) => { calls.push(o); return []; } } });
    t.after(() => c.h.stop());
    await assertPlainRun(c, {}, 'no builder field');
    await assertPlainRun(c, { builder: false }, 'builder:false');
    assert.equal(calls.length, 0, 'the builder server is never built');
  });
}

test('plain --auto, an agent named codex: an execute ask is refused by auto_rest and the session has no MCP server', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'codex', mode: 'auto', prompt: script([{ do: 'ask', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 1, refusedBy: { auto_rest: 1 } });
  assert.equal('builder' in r.body, false);
  assert.deepEqual(c.sessionNews(c.f.codexEvents).at(-1)?.mcpServers, []);
});

// --- Permissions in a builder run -----------------------------------------------------------------------

test('builder permissions: execute refused by auto_execute_no_host_shell (named in the signed reason), even with the scarloop_run tool name', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([
    { do: 'ask', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } },
    askTool({ kind: 'execute' }),
  ]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 2, refusedBy: { auto_execute_no_host_shell: 2 } });
  assert.equal(r.body.permissions.refusedBy.auto_execute_no_host_shell, 2);
  const d = denied(r, 'acp.execute');
  assert.equal(d.length, 2, JSON.stringify(r.events.filter((e) => e.type === 'step')));
  for (const s of d) assert.ok(String(s.reason).includes('row auto_execute_no_host_shell'), s.reason);
  assert.equal(said(r).length, 2, 'the agent heard both answers: ' + JSON.stringify(said(r)));
  assert.ok(said(r).every((s) => s.startsWith('ask:') && s !== 'ask: once' && s !== 'ask: always'), 'neither was allowed: ' + JSON.stringify(said(r)));
});

test('builder permissions: kind other with _meta.claudeCode.toolName mcp__scarloop__scarloop_run is allowed', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([askTool()]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, { allowed: 1, refused: 0, refusedBy: {} });
  assert.deepEqual(said(r), ['ask: once']);
});

test('builder permissions: another tool name, or the scarloop_run title with no tool name, is refused by auto_rest', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const other = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([askTool({ title: 'mcp__scarloop__scarloop_reason', meta: REASON_TOOL_META })]) });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(other.body.builder, true, 'it was a builder run');
  assert.deepEqual(other.body.permissions, { allowed: 0, refused: 1, refusedBy: { auto_rest: 1 } }, 'scarloop_reason');
  const titleOnly = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([askTool({ meta: null })]) });
  assert.equal(titleOnly.status, 200, JSON.stringify(titleOnly.body));
  assert.equal(titleOnly.body.builder, true);
  assert.deepEqual(titleOnly.body.permissions, { allowed: 0, refused: 1, refusedBy: { auto_rest: 1 } }, 'matched by tool name, not by title alone');
});

test('builder permissions: the run is confined (an edit outside the folder is refused by edit_outside_run; inside is allowed)', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const outsideDir = join(c.userHome, 'elsewhere');
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, 'x.txt');
  const inside = join(c.proj, 'src', 'a.js');
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([
    { do: 'ask', kind: 'edit', title: 'Write ' + outsideFile, rawInput: { file_path: outsideFile, content: 'x' }, locations: [{ path: outsideFile }] },
    { do: 'ask', kind: 'edit', title: 'Write ' + inside, rawInput: { file_path: inside, content: 'x' }, locations: [{ path: inside }] },
  ]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.builder, true);
  assert.deepEqual(r.body.permissions, { allowed: 1, refused: 1, refusedBy: { edit_outside_run: 1 } });
  assert.equal(said(r).length, 2, JSON.stringify(said(r)));
  assert.notEqual(said(r)[0], 'ask: once', 'the outside edit was not allowed');
  assert.equal(said(r)[1], 'ask: once', 'the inside edit was allowed');
  assert.ok(String(denied(r, 'acp.edit')[0]?.reason).includes('row edit_outside_run'), JSON.stringify(denied(r, 'acp.edit')));
});

test('plain --auto (flag on): the scarloop_run ask and an execute ask are both refused by auto_rest, as today', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const r = await c.run({ agent: 'claude', mode: 'auto', prompt: script([askTool(), { do: 'ask', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal('builder' in r.body, false);
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 2, refusedBy: { auto_rest: 2 } });
  assert.deepEqual(c.sessionNews().at(-1)?.mcpServers, []);
});

// --- The run-scoped registry (D11, slice S2) ------------------------------------------------------------------------

test('builder registry: during the run scarloop_run with the run id and secret answers; wrong secret 403, unknown id 404, other tools no result; after the run 404', async (t) => {
  let seenNow;
  const seen = new Promise((r) => { seenNow = r; });
  const c = await builderSetup({ deps: { acpBuilderMcp: (o) => { seenNow(o); return []; } } });
  t.after(() => c.h.stop());
  const before = c.audit().length;
  // The agent waits 5 s in its turn, so the posts below land while the run is live.
  const runP = c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([{ do: 'pause', ms: 5000 }, { do: 'say', text: 'done' }]) });
  const got = await Promise.race([seen, runP.then(() => null)]);
  assert.ok(got, 'acpBuilderMcp was called with the run id and secret before the run ended');
  const { runId, secret } = got;
  assert.ok(await until(() => existsSync(c.f.meta)), 'the agent session opened');
  const post = (body) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', ...body }, 10_000);

  const ok = await post({ jobId: runId, secret, tool: 'scarloop_run', args: { command: 'npm', args: ['install'] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(typeof ok.body.refused, 'string', JSON.stringify(ok.body));
  assert.match(ok.body.refused, /no network and no installs here/);
  assert.equal(ok.body.exitCode, undefined, 'no exit code: nothing ran');
  assert.equal(ok.body.tail, undefined);

  const wrong = await post({ jobId: runId, secret: (secret[0] === 'a' ? 'b' : 'a') + secret.slice(1), tool: 'scarloop_run', args: { command: 'npm test' } });
  assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
  const noSecret = await post({ jobId: runId, tool: 'scarloop_run', args: { command: 'npm test' } });
  assert.equal(noSecret.status, 403, JSON.stringify(noSecret.body));
  const unknown = await post({ jobId: randomUUID(), secret, tool: 'scarloop_run', args: { command: 'npm test' } });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));

  for (const [tool, args] of [['scarloop_reason', { ask: 'next', about: 'x' }], ['scarloop_recall', { about: 'x' }], ['scarloop_scratch_test', { command: 'npm test' }], ['shell_run', { command: 'npm test' }]]) {
    const o = await post({ jobId: runId, secret, tool, args });
    const refusedOrBad = (o.status === 200 && typeof o.body.refused === 'string') || o.status === 400;
    assert.ok(refusedOrBad, `${tool} is not offered to a builder run: ${o.status} ${JSON.stringify(o.body)}`);
    for (const k of ['reason', 'recall', 'episodes', 'exitCode', 'tail', 'scratch']) assert.equal(o.body[k], undefined, `${tool}: no ${k}`);
  }

  const r = await runP;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.builder, true);
  // Nothing ran: the one refused install is ONE signed DENIED line; no start line and no intent of any command.
  const lines = c.audit().slice(before);
  assert.equal(lines.filter((l) => l.tool === 'acp.builder_start' || (l.tool === 'shell.run' && l.state !== 'DENIED')).length, 0, 'no command was started');
  assert.equal(lines.filter((l) => l.tool === 'shell.run' && l.state === 'DENIED').length, 1, 'the refusal is one signed line');
  assert.equal(JSON.stringify(lines).includes(secret), false, 'the secret is not in the audit');

  const after = await post({ jobId: runId, secret, tool: 'scarloop_run', args: { command: 'npm', args: ['install'] } });
  assert.equal(after.status, 404, 'the run\'s entry is gone after the run: ' + JSON.stringify(after.body));
});

// --- The signed mark ------------------------------------------------------------------------------------

test('builder mark: the run\'s first signed line is acp.builder_run (READ, allow, local.acp-builder-command@2, cmd), written before the agent is spawned, with no path or argument; the audit verifies', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  assert.equal(typeof audit.cmdError, 'function', 'audit.cmdError is exported');
  const MARKER = 'builder-arg-marker-' + randomUUID();
  const before = c.audit().length;
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([{ do: 'say', text: MARKER }]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.builder, true, 'the result carries builder:true');
  assert.equal(runEvent(r)?.builder, true, 'the stream\'s run event carries builder:true');
  assert.equal(c.spawns.length, 1);
  assert.equal(c.spawns[0].marksAtSpawn, 1, 'the mark was in the audit file when the agent was spawned');

  const lines = c.audit().slice(before);
  const mark = lines[0];
  assert.equal(mark?.tool, 'acp.builder_run', 'the first line of the run: ' + JSON.stringify(lines.map((l) => l.tool)));
  assert.equal(lines.filter((l) => l.tool === 'acp.builder_run').length, 1, 'one mark per run');
  assert.equal(mark.state, 'READ');
  assert.equal(mark.decision, 'allow');
  assert.equal(mark.ruleId, RULE);
  assert.equal(mark.ruleVersion, 2);
  assert.ok(mark.cmd && typeof mark.cmd === 'object', 'the mark carries cmd');
  assert.match(String(mark.cmd.rk), UUID, 'rk is a UUID');
  assert.deepEqual(mark.cmd, { v: 1, rk: mark.cmd.rk, kind: 'run', builder: true, rule: RULE_AT });
  assert.equal(audit.cmdError(mark.cmd), null, 'a valid cmd');
  // No folder path and no argument in any field (reason included).
  const text = JSON.stringify(mark);
  for (const bad of [c.proj, c.userHome, MARKER]) assert.equal(text.includes(bad), false, `the mark does not carry ${bad}`);
  // The whole file verifies with the new field.
  const v = audit.verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, JSON.stringify(v));

  // A plain --auto run after it: no mark, no builder key.
  const plainBefore = c.audit().length;
  const p = await c.run({ agent: 'claude', mode: 'auto', prompt: SAY });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal('builder' in p.body, false);
  assert.equal('builder' in (runEvent(p) ?? {}), false);
  assert.equal(c.audit().slice(plainBefore).filter((l) => l.tool === 'acp.builder_run').length, 0, 'a plain run writes no mark');
  assert.equal(c.spawns[1]?.marksAtSpawn, 1, 'still only the builder run\'s mark when the plain run spawned');
});

test('builder mark: a builder run whose agent dies at start still has its signed mark, and the audit verifies', async (t) => {
  const c = await builderSetup({ claudeFlags: ['--exit-on', 'initialize'] });
  t.after(() => c.h.stop());
  const before = c.audit().length;
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.notEqual(r.status, 200, 'the agent died: ' + JSON.stringify(r.body));
  assert.equal(c.spawns.length, 1, 'the agent was spawned');
  assert.equal(c.spawns[0].marksAtSpawn, 1, 'the mark was written before the spawn');
  const lines = c.audit().slice(before);
  assert.equal(lines[0]?.tool, 'acp.builder_run', JSON.stringify(lines.map((l) => l.tool)));
  assert.equal(lines[0].cmd?.kind, 'run');
  assert.equal(lines[0].cmd?.builder, true);
  const v = audit.verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, JSON.stringify(v));
});
