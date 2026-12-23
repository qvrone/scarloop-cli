//   C1  Scarloop's MCP server with SCARLOOP_RUN_TOOLS=browse lists EXACTLY the three browse tools (always-load), never the job set;
//       `run` keeps scarloop_run alone; unset keeps the job set with no browse tool; a browse call is relayed with the run's id and
//       secret, and bad arguments are refused before anything is posted
//   C2  toolAnswer: a 200 `{browse}` body is shown as its text; `{refused}` stays "refused: ..."
//   C3  the ACP permission row browse_tools: allows exactly the three tool names (by the tool name, never the title) in read, ask
//       and auto, and decides before read_mode_rest; a builder run and a review run never get it
//   C4  the offer: with browse on and a browser on this Mac, a plain Code page run (ask, auto, read) is opened with ONE MCP server
//       in SCARLOOP_RUN_TOOLS=browse; browse off, no browser, a review run: no server; a builder run keeps SCARLOOP_RUN_TOOLS=run alone
//   C5  the relay and the grounding (I2, Code page rows): an address in the dock's `task` loads; an address only in the
//       assembled prompt loads nothing; a link the page shows loads by its ref; another tool, a wrong secret, an unknown run and
//       bad arguments are refused; each browse call is ONE signed line (READ or DENIED) with code tokens only, no address
//   C6  POST /v1/acp-runs `task`: a string of at most 20,000 characters, else 400 and nothing is started
//   C7  the run's browser screen closes when the run ends, and its tool entry is gone
//   C8  a Code page run with no `task` (the CLI's `scarloop acp run`, a team piece) grounds nothing from its prompt
//   C9  through a real harness, a READ-mode Code page run's ask for a browse tool is allowed by browse_tools (not denied by
//       read_mode_rest), with no permission pair (the relay's line is the record); its ask for another Scarloop tool is denied
//   C10 browse not offered for this run: its ask for a browse tool is denied by read_mode_rest (review N3)
//   C11 a driver that throws still leaves ONE signed DENIED line, tokens only (review N1)
//   New names are read from namespace imports, so on the old code every row fails by an assertion, not by a load
// error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import * as client from '../src/acp-client.mjs';
import * as mcp from '../src/mcp-tools-server.mjs';
import * as harness from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { GUIDE_UNGROUNDED } from '../src/browse-driver.mjs';
import { cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';
import { A, fakeHost, fakeSite } from './browse-w1c-helpers.mjs';

const BROWSE_MCP = ['scarloop_browse_read', 'scarloop_browse_navigate', 'scarloop_browse_follow'];
const BROWSE_NAMES = BROWSE_MCP.map((n) => 'mcp__scarloop__' + n);
const JOBS = '/v1/acp-jobs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGES = {
  [`${A}/a`]: { title: 'A', text: 'page a', links: [{ name: 'B', href: `${A}/b` }] },
  [`${A}/b`]: { title: 'B', text: 'page b', links: [] },
  [`${A}/z`]: { title: 'Z', text: 'only in the prompt', links: [] },
};
const script = (steps) => JSON.stringify(steps);
const PAUSE = script([{ do: 'pause', ms: 6000 }, { do: 'say', text: 'done' }]);
const SAY = script([{ do: 'say', text: 'hello' }]);
const jsonLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const envOf = (server) => Object.fromEntries((server?.env ?? []).map((e) => [e.name, e.value]));

/** One MCP session over streams: send the messages, collect the answers by id. `posts` records what reached the harness. */
async function mcpSession(env, messages, answer = () => ({ status: 200, body: { browse: 'a page' } })) {
  const input = new PassThrough();
  const output = new PassThrough();
  const posts = [];
  const out = [];
  output.on('data', (c) => { for (const l of String(c).split('\n').filter(Boolean)) out.push(JSON.parse(l)); });
  const done = mcp.serveMcpTools({ input, output, env, request: async (method, path, body) => { posts.push({ method, path, body }); return answer(body); } });
  for (const m of messages) input.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  input.end();
  await done;
  await new Promise((r) => setImmediate(r));
  return { posts, byId: (id) => out.find((o) => o.id === id) };
}

/** A real harness with the fake agent as `claude` (session/new recorded to an events file) and browse switched by `browse`. */
async function acpSetup({ browse = 'on', supported = true, builderFlag = null, deps = {}, wrapHost = null } = {}) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'qv-w1c2-')));
  const events = join(scratch, 'events.jsonl');
  const env = cleanEnv();
  delete env.ACP_BUILDER_RUN_ENABLED;
  delete env.SCARLOOP_BROWSE;
  if (builderFlag !== null) env.ACP_BUILDER_RUN_ENABLED = builderFlag;
  const site = fakeSite({ pages: PAGES });
  const host = wrapHost ? wrapHost(fakeHost(site)) : fakeHost(site);
  const c = await setupHarness({
    agents: { claude: fakeAgent(['--events-file', events], { sessionMeta: client.CLAUDE_SESSION_META }) },
    deps: { env, sandboxBinary: process.execPath, browse: { switch: browse, host, supported }, ...deps },
  });
  return { ...c, site, host, sessionNews: () => jsonLines(events).filter((e) => e.ev === 'session/new'), audit: () => jsonLines(c.h.paths.audit) };
}

/** Starts a pausing run and waits for its browse server (deps.acpBrowseMcp spy): { runP, runId, secret, post }. */
async function liveRun(c, seen, body) {
  const runP = c.run({ agent: 'claude', mode: 'ask', prompt: PAUSE, ...body });
  const got = await Promise.race([seen, runP.then(() => null)]);
  assert.ok(got, 'the browse server was made (deps.acpBrowseMcp) while the run was live');
  const post = (b) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', ...b }, 20_000);
  return { runP, ...got, post };
}
const spy = () => {
  let seenNow;
  const seen = new Promise((r) => { seenNow = r; });
  return { seen, acpBrowseMcp: (o) => { seenNow(o); return []; } };
};

test('C1 the MCP server: SCARLOOP_RUN_TOOLS=browse lists exactly the three browse tools (always-load); run and unset are as before; calls are relayed', async () => {
  const LIST = { id: 1, method: 'tools/list' };
  const browse = await mcpSession({ SCARLOOP_JOB: 'r1', SCARLOOP_JOB_SECRET: 's1', SCARLOOP_RUN_TOOLS: 'browse' }, [LIST,
    { id: 2, method: 'tools/call', params: { name: 'scarloop_run', arguments: { command: 'ls' } } },
    { id: 3, method: 'tools/call', params: { name: 'scarloop_browse_navigate', arguments: { url: `${A}/a` } } },
    { id: 4, method: 'tools/call', params: { name: 'scarloop_browse_read', arguments: {} } },
    { id: 5, method: 'tools/call', params: { name: 'scarloop_browse_follow', arguments: { link: 'l1' } } },
    { id: 6, method: 'tools/call', params: { name: 'scarloop_browse_navigate', arguments: {} } },
    { id: 7, method: 'tools/call', params: { name: 'scarloop_browse_follow', arguments: { link: 3 } } },
  ]);
  const tools = browse.byId(1)?.result?.tools ?? [];
  assert.deepEqual(tools.map((t) => t.name), BROWSE_MCP, 'exactly the three, in order');
  for (const t of tools) {
    assert.deepEqual(t._meta, mcp.ALWAYS_LOAD, t.name + ' is always-load');
    assert.equal(t.inputSchema?.type, 'object', t.name);
    assert.equal(t.inputSchema?.additionalProperties, false, t.name);
  }
  assert.deepEqual(tools.find((t) => t.name === 'scarloop_browse_navigate').inputSchema.required, ['url']);
  assert.deepEqual(tools.find((t) => t.name === 'scarloop_browse_follow').inputSchema.required, ['link']);
  assert.match(browse.byId(2).result.content[0].text, /^refused: no Scarloop tool named scarloop_run/);
  assert.equal(browse.byId(2).result.isError, true);
  assert.deepEqual(browse.posts.map((p) => [p.path, p.body.op, p.body.jobId, p.body.secret, p.body.tool, JSON.stringify(p.body.args)]), [
    [JOBS, 'tool', 'r1', 's1', 'scarloop_browse_navigate', JSON.stringify({ url: `${A}/a` })],
    [JOBS, 'tool', 'r1', 's1', 'scarloop_browse_read', '{}'],
    [JOBS, 'tool', 'r1', 's1', 'scarloop_browse_follow', JSON.stringify({ link: 'l1' })],
  ], 'the three calls are relayed with the run id and secret; the bad ones are not posted');
  for (const id of [6, 7]) assert.equal(browse.byId(id).result.isError, true, 'bad arguments refused: ' + id);
  for (const id of [3, 4, 5]) assert.deepEqual(browse.byId(id).result, { content: [{ type: 'text', text: 'a page' }] }, 'a browse answer is its text: ' + id);
  const run = await mcpSession({ SCARLOOP_JOB: 'r1', SCARLOOP_JOB_SECRET: 's1', SCARLOOP_RUN_TOOLS: 'run' }, [LIST]);
  assert.deepEqual(run.byId(1).result.tools.map((t) => t.name), ['scarloop_run'], 'a builder run keeps scarloop_run alone');
  const job = await mcpSession({ SCARLOOP_JOB: 'j1', SCARLOOP_JOB_SECRET: 's1', SCARLOOP_NO_SOLVER: '1' }, [LIST]);
  const jobNames = job.byId(1).result.tools.map((t) => t.name);
  assert.ok(jobNames.includes('scarloop_run') && jobNames.includes('scarloop_recall'), 'a held job keeps its set: ' + jobNames);
  assert.equal(jobNames.some((n) => n.startsWith('scarloop_browse')), false, 'a held job is offered no browse tool');
  const other = await mcpSession({ SCARLOOP_JOB: 'j1', SCARLOOP_JOB_SECRET: 's1', SCARLOOP_NO_SOLVER: '1', SCARLOOP_RUN_TOOLS: 'Browse' }, [LIST]);
  assert.equal(other.byId(1).result.tools.some((t) => t.name.startsWith('scarloop_browse')), false, 'only exactly `browse` lists them');
});

test('C2 toolAnswer: a {browse} body is shown as its text; {refused} stays a refusal; an unknown 200 is still refused', () => {
  assert.deepEqual(mcp.toolAnswer(200, { browse: '{"ok":true,"title":"A"}' }), { content: [{ type: 'text', text: '{"ok":true,"title":"A"}' }] });
  assert.deepEqual(mcp.toolAnswer(200, { refused: GUIDE_UNGROUNDED }), { content: [{ type: 'text', text: 'refused: ' + GUIDE_UNGROUNDED }], isError: true });
  assert.deepEqual(mcp.toolAnswer(200, { something: 'else' }), { content: [{ type: 'text', text: 'refused: harness answered 200' }], isError: true });
  assert.deepEqual(mcp.toolAnswer(200, { browse: 7 }), { content: [{ type: 'text', text: 'refused: harness answered 200' }], isError: true }, 'only a string is shown');
});

test('C3 the permission row browse_tools: the three names, by tool name, in every mode, before read_mode_rest; never a builder or review run', () => {
  const ids = client.ACP_PERMISSION_TABLE.map((r) => r._id);
  assert.ok(ids.includes('browse_tools'), 'the row exists');
  assert.ok(ids.indexOf('browse_tools') < ids.indexOf('read_mode_rest'), 'browse_tools decides before read_mode_rest');
  for (const mode of ['read', 'ask', 'auto']) {
    for (const name of BROWSE_NAMES) {
      assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, title: name, toolName: name, browse: true }), { rule: 'browse_tools', decision: 'allow' }, `${mode} ${name}`);
      assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, title: name, browse: true, toolCall: { _meta: { claudeCode: { toolName: name } } } }), { rule: 'browse_tools', decision: 'allow' }, `${mode} ${name} (meta)`);
    }
  }
  const expectRest = { read: { rule: 'read_mode_rest', decision: 'deny' }, ask: { rule: 'ask_mode_rest', decision: 'ask' }, auto: { rule: 'auto_rest', decision: 'deny' } };
  for (const mode of ['read', 'ask', 'auto']) {
    assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, title: BROWSE_NAMES[1], browse: true }), expectRest[mode], `${mode}: the title alone is not the tool name`);
    assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, toolName: 'mcp__scarloop__scarloop_run', browse: true }), expectRest[mode], `${mode}: another Scarloop tool`);
    assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, toolName: 'mcp__evil__scarloop_browse_read', browse: true }), expectRest[mode], `${mode}: another server's tool of the same name`);
  }
  // review N3: the row allows the names only in a run that was offered browse (the run's own flag, never the request's)
  for (const mode of ['read', 'ask', 'auto']) {
    for (const name of BROWSE_NAMES) {
      assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, toolName: name }), expectRest[mode], `${mode} ${name}: browse not offered`);
      assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode, toolName: name, browse: false }), expectRest[mode], `${mode} ${name}: browse false`);
    }
  }
  assert.deepEqual(client.acpPermissionDecision({ kind: 'other', mode: 'auto', toolName: BROWSE_NAMES[0], builder: true, browse: true }), { rule: 'auto_rest', decision: 'deny' }, 'a builder run keeps scarloop_run alone');
  assert.notEqual(client.acpPermissionDecision({ kind: 'other', mode: 'read', toolName: BROWSE_NAMES[0], review: true, browse: true }).rule, 'browse_tools', 'a review run looks at nothing');
});

test('C4 the offer: a plain Code page run gets ONE MCP server in SCARLOOP_RUN_TOOLS=browse; off, no browser and a review run get none; a builder run keeps run', async (t) => {
  const c = await acpSetup({ builderFlag: 'true' });
  t.after(() => c.h.stop());
  for (const mode of ['ask', 'auto', 'read']) {
    const r = await c.run({ agent: 'claude', mode, prompt: SAY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const servers = c.sessionNews().at(-1)?.mcpServers ?? [];
    assert.equal(servers.length, 1, `${mode}: one server: ${JSON.stringify(servers)}`);
    const env = envOf(servers[0]);
    assert.equal(env.SCARLOOP_RUN_TOOLS, 'browse', mode);
    assert.match(env.SCARLOOP_JOB ?? '', UUID, mode);
    assert.match(env.SCARLOOP_JOB_SECRET ?? '', /^[0-9a-f]{64}$/, mode);
    assert.equal(env.SCARLOOP_HOME, c.deps.scarloopHome, mode);
    assert.equal(servers[0].command, process.execPath, mode);
    assert.deepEqual(servers[0].args.slice(-1), ['mcp-tools'], mode);
  }
  const review = await c.run({ agent: 'claude', mode: 'read', review: true, prompt: SAY });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.deepEqual(c.sessionNews().at(-1)?.mcpServers, [], 'a review run gets no server');
  const builder = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(builder.status, 200, JSON.stringify(builder.body));
  const bs = c.sessionNews().at(-1)?.mcpServers ?? [];
  assert.deepEqual(bs.map((s) => envOf(s).SCARLOOP_RUN_TOOLS), ['run'], 'a builder run keeps its one server, SCARLOOP_RUN_TOOLS=run');
  // the offer, seen at the seam that makes the browse server: a builder run and a review run never make one; a plain run does
  const made = [];
  const e = await acpSetup({ builderFlag: 'true', deps: { acpBrowseMcp: (o) => { made.push(o); return []; } } });
  t.after(() => e.h.stop());
  assert.equal((await e.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY })).status, 200);
  assert.equal((await e.run({ agent: 'claude', mode: 'read', review: true, prompt: SAY })).status, 200);
  assert.equal(made.length, 0, 'no browse server for a builder or a review run');
  assert.equal((await e.run({ agent: 'claude', mode: 'auto', prompt: SAY })).status, 200);
  assert.equal(made.length, 1, 'a plain run makes one');
  for (const [opt, tag] of [[{ browse: 'off' }, 'switch off'], [{ supported: false }, 'no browser on this Mac']]) {
    const d = await acpSetup(opt);
    t.after(() => d.h.stop());
    const r = await d.run({ agent: 'claude', mode: 'ask', prompt: SAY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(d.sessionNews().at(-1)?.mcpServers, [], tag);
  }
});

test('C5 the relay: the task\'s address loads, the prompt\'s does not, a shown link follows; others refused; one signed line per call, tokens only', async (t) => {
  const s = spy();
  const c = await acpSetup({ deps: { acpBrowseMcp: s.acpBrowseMcp } });
  t.after(() => c.h.stop());
  const before = c.audit().length;
  const { runP, runId, secret, post } = await liveRun(c, s.seen, { prompt: script([{ do: 'pause', ms: 6000 }, { do: 'say', text: `also see ${A}/z` }]), task: `please read ${A}/a` });
  assert.match(runId, UUID);
  // the address only in the assembled prompt: refused before any load
  const z = await post({ jobId: runId, secret, tool: 'scarloop_browse_navigate', args: { url: `${A}/z` } });
  assert.equal(z.status, 200, JSON.stringify(z.body));
  assert.deepEqual(z.body, { refused: GUIDE_UNGROUNDED });
  assert.deepEqual(c.site.loads(), [], 'an address only in the prompt reached the browser');
  // the address the person typed in the task box: loads, read back
  const a = await post({ jobId: runId, secret, tool: 'scarloop_browse_navigate', args: { url: `${A}/a` } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(typeof a.body.browse, 'string', JSON.stringify(a.body));
  const page = JSON.parse(a.body.browse);
  assert.equal(page.ok, true);
  assert.equal(page.arrived, true);
  assert.deepEqual(c.site.loads(), [`${A}/a`]);
  const read = await post({ jobId: runId, secret, tool: 'scarloop_browse_read', args: {} });
  assert.equal(typeof read.body.browse, 'string', JSON.stringify(read.body));
  const shown = JSON.parse(read.body.browse);
  assert.match(JSON.stringify(shown), /page a/);
  const ref = shown.links?.[0]?.ref;
  assert.ok(typeof ref === 'string' && ref, 'the read lists the link with a ref: ' + JSON.stringify(shown.links));
  const f = await post({ jobId: runId, secret, tool: 'scarloop_browse_follow', args: { link: ref } });
  assert.equal(typeof f.body.browse, 'string', JSON.stringify(f.body));
  assert.deepEqual(c.site.loads(), [`${A}/a`, `${A}/b`]);
  // refusals
  const other = await post({ jobId: runId, secret, tool: 'scarloop_run', args: { command: 'ls' } });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(typeof other.body.refused, 'string');
  assert.equal(other.body.browse, undefined);
  for (const k of ['exitCode', 'tail', 'shown']) assert.equal(other.body[k], undefined, k);
  const wrong = await post({ jobId: runId, secret: (secret[0] === 'a' ? 'b' : 'a') + secret.slice(1), tool: 'scarloop_browse_read', args: {} });
  assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
  const none = await post({ jobId: runId, tool: 'scarloop_browse_read', args: {} });
  assert.equal(none.status, 403, JSON.stringify(none.body));
  const unknown = await post({ jobId: randomUUID(), secret, tool: 'scarloop_browse_read', args: {} });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  for (const args of [{}, { url: 7 }, { url: '' }, null, ['x']]) {
    const bad = await post({ jobId: runId, secret, tool: 'scarloop_browse_navigate', args });
    assert.equal(bad.status, 400, `${JSON.stringify(args)}: ${JSON.stringify(bad.body)}`);
  }
  assert.deepEqual(c.site.loads(), [`${A}/a`, `${A}/b`], 'no refused call loaded anything');
  const r = await runP;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // the signed lines: one per browse call that reached the driver, READ or DENIED, code tokens only
  const lines = c.audit().slice(before).filter((l) => l.tool?.startsWith('browse.'));
  assert.deepEqual(lines.map((l) => [l.tool, l.state, l.decision]), [
    ['browse.navigate', 'DENIED', 'deny'], ['browse.navigate', 'READ', 'allow'], ['browse.read', 'READ', 'allow'], ['browse.follow', 'READ', 'allow'],
  ], JSON.stringify(lines.map((l) => [l.tool, l.state, l.reason])));
  assert.match(lines[0].reason, /^ground=none outcome=refused bound=ungrounded rung=direct$/);
  assert.match(lines[1].reason, /^ground=person outcome=arrived status=2xx rung=direct$/);
  assert.match(lines[3].reason, /^ground=page_link /);
  for (const l of lines) {
    assert.equal(l.ruleId, 'local.acp-browse', l.tool);
    assert.equal(l.ruleVersion, 1, l.tool);
    assert.match(l.actionDigest, /^[0-9a-f]{64}$/, l.tool);
  }
  const all = JSON.stringify(c.audit().slice(before));
  assert.equal(all.includes('example.org'), false, 'no address in any signed line');
  assert.equal(all.includes(secret), false, 'the secret is not in the audit');
});

test('C6 POST /v1/acp-runs task: a string of at most 20,000 characters; anything else is a 400 and nothing is started', async (t) => {
  const c = await acpSetup();
  t.after(() => c.h.stop());
  for (const task of [7, true, {}, ['x'], 'x'.repeat(20_001)]) {
    const before = c.sessionNews().length;
    const r = await c.run({ agent: 'claude', mode: 'ask', prompt: SAY, task });
    assert.equal(r.status, 400, `${JSON.stringify(task).slice(0, 40)}: ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'BAD_REQUEST');
    assert.equal(c.sessionNews().length, before, 'no session was opened');
  }
  for (const task of ['x'.repeat(20_000), null, undefined]) {
    const r = await c.run({ agent: 'claude', mode: 'ask', prompt: SAY, ...(task === undefined ? {} : { task }) });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  }
});

test('C7 the run\'s browser screen closes when the run ends, and its tool entry is gone', async (t) => {
  const s = spy();
  const c = await acpSetup({ deps: { acpBrowseMcp: s.acpBrowseMcp } });
  t.after(() => c.h.stop());
  const { runP, runId, secret, post } = await liveRun(c, s.seen, { task: `read ${A}/a` });
  const a = await post({ jobId: runId, secret, tool: 'scarloop_browse_navigate', args: { url: `${A}/a` } });
  assert.equal(typeof a.body.browse, 'string', JSON.stringify(a.body));
  assert.equal(c.site.screens.length, 1);
  assert.equal(c.site.screens[0].closed, 0, 'open while the run is live');
  await runP;
  assert.equal(c.site.screens[0].closed, 1, 'the screen closed at run end');
  const after = await post({ jobId: runId, secret, tool: 'scarloop_browse_read', args: {} });
  assert.equal(after.status, 404, JSON.stringify(after.body));
});

test('C8 a Code page run with no task grounds nothing from its prompt (the CLI acp run, a team piece)', async (t) => {
  const s = spy();
  const c = await acpSetup({ deps: { acpBrowseMcp: s.acpBrowseMcp } });
  t.after(() => c.h.stop());
  const { runP, runId, secret, post } = await liveRun(c, s.seen, { prompt: script([{ do: 'pause', ms: 6000 }, { do: 'say', text: `read ${A}/a` }]) });
  const a = await post({ jobId: runId, secret, tool: 'scarloop_browse_navigate', args: { url: `${A}/a` } });
  assert.deepEqual(a.body, { refused: GUIDE_UNGROUNDED });
  assert.deepEqual(c.site.loads(), []);
  await runP;
  void harness;
});

test('C9 a read-mode Code page run: its ask for a browse tool is allowed by browse_tools with no permission pair; another tool is denied', async (t) => {
  const c = await acpSetup();
  t.after(() => c.h.stop());
  const before = c.audit().length;
  const ask = (name) => ({ do: 'ask', kind: 'other', title: name, rawInput: { url: `${A}/a` }, _meta: { claudeCode: { toolName: name } } });
  const r = await c.run({ agent: 'claude', mode: 'read', prompt: script([ask(BROWSE_NAMES[1]), ask(BROWSE_NAMES[0]), ask('mcp__scarloop__scarloop_run')]), task: `read ${A}/a` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, { allowed: 2, refused: 1, refusedBy: { read_mode_rest: 1 } });
  const said = r.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text);
  assert.deepEqual(said.slice(0, 2), ['ask: once', 'ask: once'], JSON.stringify(said));
  const added = c.audit().slice(before);
  assert.equal(added.filter((l) => l.tool === 'acp.other' && l.decision === 'allow').length, 0, 'no permission pair for a browse ask: ' + JSON.stringify(added.map((l) => [l.tool, l.state])));
  assert.equal(added.filter((l) => l.tool === 'acp.other' && l.state === 'DENIED').length, 1, 'the other tool is one signed refusal');
});

test('C10 browse not offered for this run (switch off): its ask for a browse tool is denied by read_mode_rest, not allowed by browse_tools', async (t) => {
  const c = await acpSetup({ browse: 'off' });
  t.after(() => c.h.stop());
  const ask = (name) => ({ do: 'ask', kind: 'other', title: name, rawInput: {}, _meta: { claudeCode: { toolName: name } } });
  const r = await c.run({ agent: 'claude', mode: 'read', prompt: script([ask(BROWSE_NAMES[0]), ask(BROWSE_NAMES[1])]), task: `read ${A}/a` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 2, refusedBy: { read_mode_rest: 2 } });
});

test('C11 a driver that throws still leaves ONE signed DENIED line (tokens only), and the call is refused as before', async (t) => {
  const s = spy();
  const c = await acpSetup({ deps: { acpBrowseMcp: s.acpBrowseMcp }, wrapHost: (h) => ({ ...h, read: async () => { throw Object.assign(new Error('boom at https://example.org/secret'), { code: 'BOOM' }); } }) });
  t.after(() => c.h.stop());
  const before = c.audit().length;
  const { runP, runId, secret, post } = await liveRun(c, s.seen, { task: `read ${A}/a` });
  const r1 = await post({ jobId: runId, secret, tool: 'scarloop_browse_read', args: {} });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.deepEqual(r1.body, { refused: 'the browser could not do that: BOOM' });
  await runP;
  const lines = c.audit().slice(before).filter((l) => l.tool?.startsWith('browse.'));
  assert.deepEqual(lines.map((l) => [l.tool, l.state, l.decision]), [['browse.read', 'DENIED', 'deny']], JSON.stringify(lines));
  assert.match(lines[0].reason, /^ground=none outcome=failed status=none rung=direct$/);
  assert.equal(JSON.stringify(lines).includes('secret'), false, 'the error text is not in the line');
});

test('C12 a page that fails to load is signed DENIED with outcome=failed, never READ', async (t) => {
  const s = spy();
  const c = await acpSetup({ deps: { acpBrowseMcp: s.acpBrowseMcp }, wrapHost: (h) => ({ ...h, navigate: async () => ({ ok: false, failed: 'NAVIGATION_FAILED', arrived: false }) }) });
  t.after(() => c.h.stop());
  const before = c.audit().length;
  const { runP, runId, secret, post } = await liveRun(c, s.seen, { task: `read ${A}/a` });
  const a = await post({ jobId: runId, secret, tool: 'scarloop_browse_navigate', args: { url: `${A}/a` } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(typeof a.body.browse, 'string', 'the model is still told what happened: ' + JSON.stringify(a.body));
  await runP;
  const lines = c.audit().slice(before).filter((l) => l.tool?.startsWith('browse.'));
  assert.deepEqual(lines.map((l) => [l.tool, l.state, l.decision]), [['browse.navigate', 'DENIED', 'deny']], JSON.stringify(lines.map((l) => [l.state, l.reason])));
  assert.match(lines[0].reason, /outcome=failed/);
});
