//   U1  unattendedRead: robots.txt not read -> not allowed; a `User-agent: *` (or another of our agents) disallow -> not allowed,
//       longest match, Allow wins a tie; another agent's group is ignored; a READ AI preference stops a read, one not read does not;
//       it never follows `allowed.screen` (which is true for every one of those paths)
//   U2  the robots reader: 200 -> its text, 404 -> '', 503 / failed -> null; kept in memory (24 h for a text, 10 min for not read),
//       one fetch per host at a time; nothing is written anywhere
//   U3  a HEARTBEAT run (unattended, auto) through a real harness: a path `User-agent: *` disallows is not loaded; nothing on a host
//       whose robots.txt answered 503 is loaded; a same-host redirect into a disallowed path returns no text and leaves nothing
//       open; an allowed path loads; the person's own terminal run on the same disallowed path loads
//   U4  I2 schedule rows: an address only in a schedule's or heartbeat's stored task (even with a claimed personTask) loads nothing;
//       web.read in an unattended run that was offered browse is routed through the same grounding (D18)
//   U5  the assigned job's MCP list (D10 (c), I16): with SCARLOOP_ASSIGNED_BROWSE=1 it gains exactly the three; without it, none
//   U6 the assigned permission row: the three pass allowlist before assigned_no_fetch, by tool name, only in a job
//   offered
//       browse; matched by title alone, or in a job not offered browse, they are refused
//   U7  I2 issue row, through a real harness: an assigned job (its prompt text is the issue someone else wrote, here an issue a
//       Main-agent run made) is opened with the browse server; an address that is only in the issue text loads nothing and the call is
//       ONE signed DENIED line; a wrong secret is refused; with browse off the job has no browse tool and the open lists none
//   U8  C10: a run's cancel ends a browse call at once (not ~35 s later), closes its screen, and the run opens no new one
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import * as client from '../src/acp-client.mjs';
import * as mcp from '../src/mcp-tools-server.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { decidePolicy } from '../src/site-memory/policy.mjs';
import { GUIDE_UNGROUNDED, createBrowseDriver } from '../src/browse-driver.mjs';
import { jobBrowseOffer } from '../src/browse-offer.mjs';
import * as un from '../src/browse-unattended.mjs';
import { A, bootBrowse, fakeHost, fakeSite, toolResults } from './browse-w1c-helpers.mjs';
import { cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';
import { acpSetup } from './acp-model-helpers.mjs';

const call = (name, args) => ({ calls: [[name, args]] });
const typed = (text) => ({ entry: 'interactive', task: text, personTask: text });
const HEARTBEAT = { unattended: true, mode: 'auto' }; // the option shape scheduledRun passes agentRun (harness.mjs scheduledRun)
const ROBOTS = 'User-agent: *\nDisallow: /private\nAllow: /private/open\n';
const B = 'https://down.example';
const PAGES = {
  [`${A}/public`]: { title: 'Public', text: 'a public page', links: [{ name: 'Private', href: `${A}/private/x` }] },
  [`${A}/private/x`]: { title: 'Private', text: 'SECRET-PRIVATE-TEXT', links: [] },
  [`${A}/private/open`]: { title: 'Open', text: 'an allowed page under private', links: [] },
  [`${A}/moved`]: { title: 'Moved', text: 'never seen', links: [] },
  [`${B}/page`]: { title: 'Down', text: 'a host whose robots answered 503', links: [] },
};
const REDIRECTS = { [`${A}/moved`]: `${A}/private/x` };
/** A fixture robots reader with an independent count of the hosts it was asked for. */
function fixtureRobots(answers) {
  const asked = [];
  const reader = un.createRobotsReader({ fetchRobots: async (host) => { asked.push(host); return answers[host] ?? { status: 404 }; } });
  return { reader, asked };
}

test('U1 unattendedRead: robots.txt read and no group of ours disallows the path; it never follows allowed.screen', () => {
  const r = (text, path, ai = null) => un.unattendedRead(text, ai, path);
  assert.deepEqual(r(null, '/a'), { allowed: false, why: 'robots_not_read' }, 'robots.txt not read is not allowed');
  assert.equal(r(undefined, '/a').allowed, false);
  assert.equal(r('', '/a').allowed, true, 'no robots.txt published (404) allows');
  assert.deepEqual(r(ROBOTS, '/private/x'), { allowed: false, why: 'robots_disallow' });
  assert.equal(r(ROBOTS, '/private/open/y').allowed, true, 'the longer Allow wins');
  assert.equal(r(ROBOTS, '/public').allowed, true);
  assert.equal(r('User-agent: Bingbot\nDisallow: /\n', '/a').allowed, true, 'another agent\'s group is not ours');
  assert.equal(r('User-agent: ClaudeBot\nDisallow: /\n', '/a').allowed, false, 'a group naming one of our agents');
  assert.equal(r('User-agent: *\nDisallow: /a%64min\n', '/admin').allowed, false, 'percent forms match');
  assert.deepEqual(r('', '/docs/x', ['/docs']), { allowed: false, why: 'ai_disallow' }, 'a read AI preference stops a read');
  assert.equal(r('', '/docs/x', null).allowed, true, 'an AI preference that was not read does not stop a read');
  for (const [text, path] of [[null, '/a'], [ROBOTS, '/private/x'], ['User-agent: ClaudeBot\nDisallow: /\n', '/a']]) {
    assert.equal(decidePolicy({ robotsText: text, path }).allowed.screen, true, 'control: allowed.screen is true for ' + path);
  }
});

test('U2 the robots reader: what a fetch means, kept in memory, one fetch per host at a time', async () => {
  let clock = 0;
  const asked = [];
  const answers = { 'a.example': { status: 200, body: ROBOTS }, 'b.example': { status: 503 }, 'c.example': { status: 404 }, 'd.example': { failed: true } };
  const reader = un.createRobotsReader({ now: () => clock, fetchRobots: async (h) => { asked.push(h); await new Promise((r) => setTimeout(r, 5)); return answers[h]; } });
  const [x, y] = await Promise.all([reader('a.example'), reader('A.example')]);
  assert.equal(x, ROBOTS); assert.equal(y, ROBOTS);
  assert.deepEqual(asked, ['a.example'], 'one fetch for two asks at once');
  assert.equal(await reader('b.example'), null, '503 is not read');
  assert.equal(await reader('c.example'), '', '404 is "none published"');
  assert.equal(await reader('d.example'), null, 'a failed fetch is not read');
  clock += un.ROBOTS_RETRY_MS - 1;
  await reader('a.example'); await reader('b.example');
  assert.deepEqual(asked, ['a.example', 'b.example', 'c.example', 'd.example'], 'both kept inside their times');
  clock += 2;
  await reader('a.example'); await reader('b.example');
  assert.deepEqual(asked.slice(4), ['b.example'], 'a "not read" is asked again after 10 minutes; a text is kept');
  clock += un.ROBOTS_TTL_MS;
  await reader('a.example');
  assert.deepEqual(asked.slice(5), ['a.example'], 'a text is asked again after 24 hours');
  // admit: the GUIDE, and nothing else, for a refused path
  const admit = un.unattendedAdmit(reader);
  assert.equal(await admit(new URL('https://a.example/public')), null);
  assert.deepEqual(await admit(new URL('https://a.example/private/z')), { ok: false, refused: un.GUIDE_ROBOTS, bound: 'robots' });
  assert.deepEqual(await admit('not a url'), { ok: false, refused: un.GUIDE_ROBOTS, bound: 'robots' });
});

test('U3 a heartbeat run follows robots.txt: disallowed path, unread robots and a redirect into a disallowed path load nothing', async (t) => {
  const robots = fixtureRobots({ 'example.org': { status: 200, body: ROBOTS }, 'down.example': { status: 503 } });
  const urls = [`${A}/public`, `${A}/private/x`, `${A}/private/open`, `${A}/moved`, `${B}/page`];
  const b = await bootBrowse({ pages: PAGES, redirects: REDIRECTS, search: urls, browse: { robots: robots.reader } });
  t.after(() => b.stop());
  // the disallowed path: refused before any screen, nothing loads
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/private/x` }), { text: 'done' }], HEARTBEAT);
  assert.equal(b.offered.at(-1).browse, 'offered_unattended');
  let out = toolResults(b.model).at(-1).value;
  assert.equal(out.bound, 'robots', JSON.stringify(out).slice(0, 300));
  assert.equal(out.refused, un.GUIDE_ROBOTS);
  assert.deepEqual(b.site.loads(), [], 'a path User-agent: * disallows was loaded in a heartbeat run');
  assert.equal(b.site.screens.length, 0, 'a refused path opened no screen');
  // a host whose robots.txt answered 503: nothing loads
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${B}/page` }), { text: 'done' }], HEARTBEAT);
  assert.equal(toolResults(b.model).at(-1).value.bound, 'robots');
  assert.deepEqual(b.site.loads(), [], 'a host with unread robots.txt was loaded');
  // an allowed path loads (and the longer Allow under /private)
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/public` }), call('browse.navigate', { url: `${A}/private/open` }), { text: 'done' }], HEARTBEAT);
  assert.deepEqual(b.site.loads(), [`${A}/public`, `${A}/private/open`]);
  assert.equal(toolResults(b.model).at(-1).value.ok, true);
  // a redirect on this host into a disallowed path: fetched by the redirect, but no text returned, and nothing left open
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/moved` }), call('browse.read', {}), { text: 'done' }], HEARTBEAT);
  const [nav, read] = toolResults(b.model).slice(-2);
  assert.equal(nav.value.bound, 'robots', nav.text.slice(0, 300));
  assert.doesNotMatch(nav.text + read.text, /SECRET-PRIVATE-TEXT/, 'the disallowed page\'s text reached the model');
  assert.equal(read.value.bound, 'nothing_open', 'the screen stayed on the disallowed page');
  assert.equal(b.site.screens.at(-1).closed >= 1, true, 'the screen was not closed');
  // a link on an allowed page that leads into a disallowed path: follow is refused before it loads
  const before = b.site.loads().length;
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/public` }), call('browse.follow', { link: 'l1' }), { text: 'done' }], HEARTBEAT);
  assert.equal(toolResults(b.model).at(-1).value.bound, 'robots');
  assert.deepEqual(b.site.loads().slice(before), [`${A}/public`], 'follow loaded a disallowed path');
  // the person's own terminal run on the same path loads
  await b.stream([call('browse.navigate', { url: `${A}/private/x` }), { text: 'done' }], typed(`look at ${A}/private/x`));
  assert.equal(toolResults(b.model).at(-1).value.ok, true);
  assert.equal(b.site.loads().at(-1), `${A}/private/x`);
  assert.deepEqual([...new Set(robots.asked)].sort(), ['down.example', 'example.org'], 'robots.txt was read for the hosts the heartbeat browsed');
});

test('U4 schedule rows (I2): a stored task grounds nothing; web.read in an unattended browse run is grounded (D18); nothing is written', async (t) => {
  const robots = fixtureRobots({ 'example.org': { status: 200, body: '' } });
  const b = await bootBrowse({ pages: PAGES, browse: { robots: robots.reader }, webPages: { 'https://anything.example/x': 'x' } });
  t.after(() => b.stop());
  for (const shape of [{ ...HEARTBEAT, task: `/heartbeat: look at ${A}/public` }, { ...HEARTBEAT, task: `scheduled: look at ${A}/public` },
    { ...HEARTBEAT, entry: 'interactive', task: `look at ${A}/public`, personTask: `look at ${A}/public` }]) {
    await b.run([call('browse.navigate', { url: `${A}/public` }), { text: 'done' }], shape, `do this: look at ${A}/public`);
    assert.equal(b.offered.at(-1).browse, 'offered_unattended');
    const out = toolResults(b.model).at(-1).value;
    assert.equal(out.bound, 'ungrounded', JSON.stringify(shape));
    assert.equal(out.refused, GUIDE_UNGROUNDED);
  }
  assert.deepEqual(b.site.loads(), [], 'an address only in a stored task loaded a page');
  await b.run([call('web.read', { url: 'https://anything.example/x' }), { text: 'done' }], HEARTBEAT);
  assert.deepEqual(b.fetched, [], 'web.read in an unattended run offered browse fetched an ungrounded address');
  assert.match(toolResults(b.model).at(-1).text, /navigate only to an address a person typed|UNGROUNDED/);
  // With the notebook off nothing is written under data/sites (the robots cache is in memory)
  const sites = join(b.home, 'data', 'sites');
  assert.equal(existsSync(sites) ? readdirSync(sites, { recursive: true }).length : 0, 0, 'something was written under data/sites');
});

test('U5 the assigned job\'s Scarloop MCP server: SCARLOOP_ASSIGNED_BROWSE=1 adds exactly the three browse tools; without it none', async () => {
  const list = async (env) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const out = [];
    output.on('data', (c) => { for (const l of String(c).split('\n').filter(Boolean)) out.push(JSON.parse(l)); });
    const done = mcp.serveMcpTools({ input, output, env, request: async () => ({ status: 200, body: { refused: 'x' } }) });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    input.end();
    await done;
    return out.find((o) => o.id === 1).result.tools.map((x) => x.name);
  };
  const base = { SCARLOOP_JOB: 'j', SCARLOOP_JOB_SECRET: 's', SCARLOOP_ASSIGNED: '1' };
  assert.deepEqual(await list(base), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_reason']);
  assert.deepEqual(await list({ ...base, SCARLOOP_ASSIGNED_BROWSE: '1' }), ['scarloop_run', 'scarloop_scratch_test', 'scarloop_reason', 'scarloop_browse_read', 'scarloop_browse_navigate', 'scarloop_browse_follow']);
  assert.equal((await list({ SCARLOOP_JOB: 'j', SCARLOOP_JOB_SECRET: 's', SCARLOOP_NO_SOLVER: '1', SCARLOOP_ASSIGNED_BROWSE: '1' })).some((n) => n.startsWith('scarloop_browse')), false, 'a steps job never lists them');
  assert.deepEqual(jobBrowseOffer({ switchState: 'on', supported: true, mode: 'assigned' }), { offered: true, why: 'offered' });
  for (const [o, why] of [[{ switchState: 'off' }, 'off'], [{ mode: 'steps' }, 'not_assigned'], [{ supported: false }, 'unsupported']]) {
    assert.deepEqual(jobBrowseOffer({ switchState: 'on', supported: true, mode: 'assigned', ...o }), { offered: false, why });
  }
});

test('U6 the assigned rows: the three pass the allowlist before assigned_no_fetch, by tool name, only when the job was offered browse', () => {
  const d = (o) => client.acpPermissionDecision({ mode: 'assigned', root: '/tmp', ...o });
  for (const n of client.ASSIGNED_BROWSE_TOOLS) {
    assert.deepEqual(d({ kind: 'fetch', title: n, toolName: n, browse: true }), { rule: 'assigned_scarloop_tool', decision: 'allow' }, n);
    assert.deepEqual(d({ kind: 'fetch', title: 'Fetch', toolCall: { _meta: { claudeCode: { toolName: n } } }, browse: true }), { rule: 'assigned_scarloop_tool', decision: 'allow' }, n + ' (meta)');
    assert.equal(d({ kind: 'fetch', title: n, toolName: n, browse: false }).decision, 'deny', n + ' in a job not offered browse');
    assert.equal(d({ kind: 'fetch', title: n, toolName: null, browse: true }).decision, 'deny', n + ' matched by title alone');
  }
  assert.deepEqual(d({ kind: 'fetch', title: 'WebFetch', toolName: 'WebFetch', browse: true }), { rule: 'assigned_no_fetch', decision: 'deny' }, 'Claude\'s own fetch stays refused');
  assert.equal(d({ kind: 'other', title: 'mcp__scarloop__scarloop_recall', toolName: 'mcp__scarloop__scarloop_recall', browse: true }).decision, 'deny');
  assert.deepEqual([...client.ASSIGNED_SCARLOOP_TOOLS], ['mcp__scarloop__scarloop_run', 'mcp__scarloop__scarloop_scratch_test', 'mcp__scarloop__scarloop_reason'], 'A38\'s own list is unchanged');
});

const JOBS = '/v1/acp-jobs';
const ISSUE = `Fix the docs. (issue made by a Main-agent run through work_item_create; its activity reads person) See ${A}/public for the wording.`;
async function assignedSetup(t, { browse = 'on' } = {}) {
  const secrets = new Map();
  const made = [];
  const site = fakeSite({ pages: PAGES });
  const host = fakeHost(site);
  const env = { SCARLOOP_BROWSE: browse === 'on' ? 'on' : 'off' };
  const c = await acpSetup({
    adapterOptions: { models: ['sonnet'], replies: [[{ do: 'wait', ms: 2500 }, { do: 'say', text: 'ok' }]] },
    env,
    deps: { browse: { switch: browse, host, supported: true, robots: fixtureRobots({}).reader }, acpJobMcp: (o) => { secrets.set(o.jobId, o.secret); made.push(o); return []; } },
  });
  t.after(() => c.stop());
  mkdirSync(join(c.project, '.git'));
  writeFileSync(join(c.project, 'a.txt'), 'a\n');
  return { c, site, secrets, made };
}

test('U7 I2 issue row: an assigned job gets the browse server; an address only in the issue text loads nothing, signed DENIED', async (t) => {
  const { c, site, secrets, made } = await assignedSetup(t);
  const opened = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project, model: 'sonnet', mode: 'assigned' }, 30_000);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  assert.equal(made.at(-1).browse, true, 'the assigned job was not opened with the browse tools');
  const events = [];
  const prompt = harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text: ISSUE }, (e) => events.push(e), 30_000);
  await new Promise((r) => setTimeout(r, 500));
  const post = (b) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret: secrets.get(jobId), ...b }, 10_000);
  const nav = await post({ tool: 'scarloop_browse_navigate', args: { url: `${A}/public` } });
  assert.equal(nav.status, 200, JSON.stringify(nav.body));
  assert.equal(nav.body.refused, GUIDE_UNGROUNDED, 'the issue text grounded an address');
  assert.deepEqual(site.loads(), [], 'an address only in the issue text loaded a page');
  const rd = await post({ tool: 'scarloop_browse_read', args: {} });
  assert.match(rd.body.refused ?? '', /nothing is open/);
  const bad = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret: 'f'.repeat(64), tool: 'scarloop_browse_read', args: {} }, 10_000);
  assert.equal(bad.status, 403);
  const done = await prompt;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'close', jobId }, 10_000)).status, 200);
  const lines = readFileSync(c.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => (l.ruleId ?? l.rec?.ruleId) === 'local.acp-browse');
  assert.equal(lines.length, 2, 'one signed line per browse call');
  const nl = lines.find((l) => (l.tool ?? l.rec?.tool) === 'browse.navigate');
  assert.equal(nl.state ?? nl.rec?.state, 'DENIED');
  assert.doesNotMatch(JSON.stringify(lines), /example\.org/, 'an address reached the audit line');
});

test('U7b with browse off an assigned job has no browse tool: the open lists none and a browse call is not a job tool', async (t) => {
  const { c, secrets, made } = await assignedSetup(t, { browse: 'off' });
  const opened = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project, model: 'sonnet', mode: 'assigned' }, 30_000);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const { jobId } = opened.body;
  assert.equal(made.at(-1).browse, false);
  const prompt = harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text: ISSUE }, () => {}, 30_000);
  await new Promise((r) => setTimeout(r, 500));
  const r = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret: secrets.get(jobId), tool: 'scarloop_browse_read', args: {} }, 10_000);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  await prompt;
  await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'close', jobId }, 10_000);
});

/** A site whose /hang page never finishes loading until its screen is closed. */
function hangingSite() {
  const site = fakeSite({ pages: PAGES });
  const launch = async (opts) => {
    const launched = await site.launch(opts);
    const st = site.screens.at(-1);
    let release = null;
    const perform = launched.adapter.performAt;
    launched.adapter.performAt = (p) => async (a) => {
      if (String(a.payload).endsWith('/hang')) {
        st.hung = (st.hung ?? 0) + 1;
        // the page never loads until its screen closes; after 8 s it gives up, so a run whose cancel does not work still ends (red, not a hang)
        await new Promise((_, rej) => { release = rej; setTimeout(() => rej(Object.assign(new Error('gave up'), { code: 'TIMEOUT' })), 8_000).unref(); });
      }
      return perform(p)(a);
    };
    const close = launched.close;
    launched.close = async () => { release?.(Object.assign(new Error('closed'), { code: 'CLOSED' })); return close(); };
    return launched;
  };
  return { ...site, launch };
}

test('U8 C10: a cancel ends the browse call at once, closes the screen, and the run opens no new one', async () => {
  const site = hangingSite();
  const host = fakeHost(site);
  const driver = createBrowseDriver({ host: () => host });
  const ctl = new AbortController();
  driver.begin('k1', { personText: `go to ${A}/hang and ${A}/public`, signal: ctl.signal });
  const t0 = Date.now();
  const p = driver.navigate(`${A}/hang`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(site.screens[0]?.hung, 1, 'control: the load is in flight');
  ctl.abort();
  const out = await Promise.race([p, new Promise((r) => setTimeout(() => r('still waiting'), 3_000))]);
  assert.notEqual(out, 'still waiting', 'the cancelled call waited for the page');
  assert.ok(Date.now() - t0 < 3_000, 'the cancelled call waited for the page');
  assert.equal(out.bound, 'cancelled', JSON.stringify(out));
  assert.equal(site.screens[0].closed >= 1, true, 'the screen was left open');
  assert.equal((await driver.navigate(`${A}/public`)).bound, 'cancelled', 'a cancelled run loaded another page');
  assert.equal(site.screens.length, 1, 'a cancelled run opened a new screen');
  const t1 = Date.now();
  await driver.end();
  assert.ok(Date.now() - t1 < 2_000, 'ending the run waited for the page');
});

test('U9 C10 through a real harness: cancelling a Code page run ends its in-flight browse call at once', async (t) => {
  const site = hangingSite();
  const host = fakeHost(site);
  let seenNow;
  const seen = new Promise((r) => { seenNow = r; });
  const env = cleanEnv();
  delete env.SCARLOOP_BROWSE;
  const { mkdtempSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const events = join(realpathSync(mkdtempSync(join(tmpdir(), 'qv-w1c3a-'))), 'events.jsonl');
  const c = await setupHarness({
    agents: { claude: fakeAgent(['--events-file', events], { sessionMeta: client.CLAUDE_SESSION_META }) },
    deps: { env, sandboxBinary: process.execPath, browse: { switch: 'on', host, supported: true }, acpBrowseMcp: (o) => { seenNow(o); return []; } },
  });
  t.after(() => c.h.stop());
  const got = [];
  const runP = harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'claude', mode: 'ask', prompt: JSON.stringify([{ do: 'pause', ms: 20000 }, { do: 'say', text: 'done' }]), task: `read ${A}/hang` }, (o) => got.push(o), 60_000);
  const { runId, secret } = await seen;
  const navP = harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId: runId, secret, tool: 'scarloop_browse_navigate', args: { url: `${A}/hang` } }, 60_000);
  for (let i = 0; i < 50 && !(site.screens[0]?.hung >= 1); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.equal(site.screens[0]?.hung, 1, 'control: the page load is in flight');
  const token = got.find((e) => e.type === 'run')?.cancelToken;
  assert.ok(token, 'control: the run told its cancel token');
  const t0 = Date.now();
  const cancel = await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token }, 10_000);
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const nav = await Promise.race([navP, new Promise((r) => setTimeout(() => r('still waiting'), 4_000))]);
  assert.notEqual(nav, 'still waiting', 'the browse call was still waiting 4 s after the cancel');
  assert.ok(Date.now() - t0 < 4_000, `the browse call waited ${Date.now() - t0} ms after the cancel`);
  assert.equal(nav.status, 200, JSON.stringify(nav.body));
  assert.match(nav.body.refused ?? '', /cancelled/, JSON.stringify(nav.body));
  await runP;
  assert.equal(site.screens[0].closed >= 1, true);
});

// =====================================================================================================================
// Review of #282 (cloud reviewer, 2026-12-21): the cancel race while a screen opens, the guards that had no test, robots
// groups naming Scarloop's own product tokens, robots keyed by host and port, and the 256-host cache bound.
import { createScreenSlots } from '../src/screen-slots.mjs';
import { createBrowseHost } from '../src/browse-host.mjs';
import { OUR_AGENTS, productToken } from '../src/site-memory/policy.mjs';
import { fakeRules, freshDir, runtime } from './browse-w1c-helpers.mjs';

/** The real browse host over `site` with its own slot pool, so a test can see that no place is held. */
function hostWithSlots(site) {
  const slots = createScreenSlots({ dir: join(freshDir('qv-w1c3a-slots-'), 'screens'), exitHook: false });
  const host = createBrowseHost({ slots, launch: site.launch, rules: fakeRules(), sleep: async () => undefined, contextResultBudgetChars: runtime.contextResultBudgetChars, limits: { slotWaitMs: 5_000 } });
  return { slots, host };
}
/** Both places can be taken (and are given back): nothing is held. */
async function bothFree(slots) {
  const a = await slots.take({ purpose: 'check', timeoutMs: 200, pollMs: 20 });
  const b = await slots.take({ purpose: 'check', timeoutMs: 200, pollMs: 20 });
  a?.release(); b?.release();
  return a !== null && b !== null;
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

test('U8b C10 slow launch: a cancel while the browser starts loads nothing, closes the new screen and gives its place back', async () => {
  const site = fakeSite({ pages: PAGES });
  const launch = site.launch;
  site.launch = async (opts) => { await sleepMs(800); return launch(opts); };
  const { slots, host } = hostWithSlots(site);
  const driver = createBrowseDriver({ host: () => host });
  const ctl = new AbortController();
  driver.begin('k-slow', { personText: `go to ${A}/public`, signal: ctl.signal });
  const t0 = Date.now();
  const p = driver.navigate(`${A}/public`);
  await sleepMs(200);
  assert.equal(site.screens.length, 0, 'control: the browser is still starting');
  ctl.abort();
  const out = await p;
  assert.ok(Date.now() - t0 < 700, `the cancelled call waited for the launch (${Date.now() - t0} ms)`);
  assert.equal(out.bound, 'cancelled', JSON.stringify(out));
  await sleepMs(1_200); // the launch finishes after the cancel
  assert.equal(site.screens.length, 1, 'control: the launch did finish');
  assert.deepEqual(site.loads(), [], 'a page loaded after the run was cancelled');
  assert.equal(site.screens[0].closed >= 1, true, 'the screen opened after the cancel was left open');
  assert.equal(await bothFree(slots), true, 'the place taken for the cancelled run is still held');
  await driver.end();
});

test('U8c C10 slot wait: a cancel while the run waits for a browser place opens no screen when a place comes free', async () => {
  const site = fakeSite({ pages: PAGES });
  const { slots, host } = hostWithSlots(site);
  const a = await slots.take({ purpose: 'other' });
  const b = await slots.take({ purpose: 'other' });
  const driver = createBrowseDriver({ host: () => host });
  const ctl = new AbortController();
  driver.begin('k-wait', { personText: `go to ${A}/public`, signal: ctl.signal });
  const p = driver.navigate(`${A}/public`);
  await sleepMs(150);
  ctl.abort();
  assert.equal((await p).bound, 'cancelled');
  a.release(); // a place comes free while the cancelled call's wait is still polling
  await sleepMs(1_000);
  b.release();
  assert.equal(site.screens.length, 0, 'a cancelled run started a browser once a place came free');
  assert.deepEqual(site.loads(), []);
  assert.equal(await bothFree(slots), true, 'a place is still held by the cancelled run');
  await driver.end();
});

test('U3b a heartbeat run checks robots.txt on a cross-host redirect\'s landing before the screen is reopened there', async (t) => {
  const W = 'https://www.example.org';
  const pages = { ...PAGES, [`${A}/hop`]: { title: 'Hop', text: 'moving', links: [] }, [`${W}/private/x`]: { title: 'WWW private', text: 'SECRET-WWW-TEXT', links: [] }, [`${W}/ok`]: { title: 'WWW ok', text: 'fine', links: [] } };
  const redirects = { [`${A}/hop`]: `${W}/private/x`, [`${A}/hop2`]: `${W}/ok` };
  pages[`${A}/hop2`] = { title: 'Hop2', text: 'moving', links: [] };
  const robots = fixtureRobots({ 'example.org': { status: 200, body: '' }, 'www.example.org': { status: 200, body: 'User-agent: *\nDisallow: /private\n' } });
  const b = await bootBrowse({ pages, redirects, search: [`${A}/hop`, `${A}/hop2`], browse: { robots: robots.reader } });
  t.after(() => b.stop());
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/hop` }), call('browse.read', {}), { text: 'done' }], HEARTBEAT);
  const [nav, read] = toolResults(b.model).slice(-2);
  assert.equal(nav.value.bound, 'robots', nav.text.slice(0, 300));
  assert.doesNotMatch(nav.text + read.text, /SECRET-WWW-TEXT/);
  assert.deepEqual(b.site.loads(), [`${A}/hop`], 'the disallowed landing on www was loaded on a reopened screen');
  assert.equal(b.site.screens.length, 1, 'a screen was opened for the disallowed host');
  assert.equal(b.site.screens[0].closed >= 1, true, 'the first screen was left on the landing');
  assert.ok(robots.asked.includes('www.example.org'), 'robots.txt of the landing host was read');
  // control: an allowed landing on www is reopened and loads
  await b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/hop2` }), { text: 'done' }], HEARTBEAT);
  assert.equal(toolResults(b.model).at(-1).value.ok, true, toolResults(b.model).at(-1).text.slice(0, 300));
  assert.equal(b.site.loads().at(-1), `${W}/ok`);
});

test('U12 robots groups naming Scarloop\'s own product tokens are obeyed; a group line is matched by its token before /version', async () => {
  const r = (text, path = '/a') => un.unattendedRead(text, null, path).allowed;
  assert.equal(r('User-agent: scarloop-cli\nDisallow: /\n'), false, 'scarloop-cli');
  assert.equal(r('User-agent: scarloop-cli/0.2\nDisallow: /\n'), false, 'scarloop-cli/0.2 (as robots.txt is fetched)');
  assert.equal(r('User-agent: Scarloop\nDisallow: /a\n'), false, 'Scarloop, any case');
  assert.equal(r('User-agent: ClaudeBot/1.0\nDisallow: /\n'), false, 'ClaudeBot/1.0');
  assert.equal(r('User-agent: scarloop-clix\nDisallow: /\n'), true, 'another token is not ours');
  assert.equal(r('User-agent: notscarloop\nDisallow: /\n'), true, 'another token is not ours');
  assert.equal(decidePolicy({ robotsText: 'User-agent: Scarloop/2\nDisallow: /\n', path: '/x' }).allowed.page_call, false, 'the person\'s page_call follows the same groups');
  assert.equal(productToken('  Scarloop-CLI/0.2 (x) '.toLowerCase()), 'scarloop-cli');
  // The list stays in step with the user agent robots.txt is fetched with.
  const ua = /const UA = '([^']+)'/.exec(readFileSync(new URL('../runtime/web-tools.ts', import.meta.url), 'utf8'))?.[1];
  assert.ok(ua, 'the user agent is found in runtime/web-tools.ts');
  assert.ok(OUR_AGENTS.includes(productToken(ua.split(' ')[0].toLowerCase())), `the fetch's own product token (${ua}) is one of ours`);
});

test('U2b the robots reader is keyed by host and port; it keeps at most 256 hosts, the oldest leaving first', async () => {
  const asked = [];
  const reader = un.createRobotsReader({ fetchRobots: async (h) => { asked.push(h); return h === 'a.example:8443' ? { status: 200, body: 'User-agent: *\nDisallow: /\n' } : { status: 404 }; } });
  const admit = un.unattendedAdmit(reader);
  assert.equal(await admit(new URL('https://a.example/x')), null, 'port 443 publishes none');
  assert.deepEqual(await admit(new URL('https://a.example:8443/x')), { ok: false, refused: un.GUIDE_ROBOTS, bound: 'robots' }, 'port 8443 is judged by its own robots.txt');
  assert.deepEqual(asked, ['a.example', 'a.example:8443']);
  const many = un.createRobotsReader({ fetchRobots: async (h) => { asked.push(h); return { status: 404 }; } });
  for (let i = 0; i < 300; i += 1) await many(`h${i}.example`);
  assert.equal(many.size(), 256, 'more than 256 hosts kept');
  const before = asked.length;
  await many('h299.example');
  assert.equal(asked.length, before, 'a recent host is kept');
  await many('h0.example');
  assert.equal(asked.at(-1), 'h0.example', 'the oldest host left first and is asked again');
});

test('U10 C10 for a terminal run nobody watches: the run\'s signal reaches the browse call, so a cancel ends it at once', async (t) => {
  const site = hangingSite();
  const host = fakeHost(site);
  const robots = fixtureRobots({ 'example.org': { status: 200, body: '' } });
  const b = await bootBrowse({ pages: PAGES, search: [`${A}/hang`], browse: { robots: robots.reader, host } });
  t.after(() => b.stop());
  const ctl = new AbortController();
  const runP = b.run([call('web.search', { query: 'q' }), call('browse.navigate', { url: `${A}/hang` }), { text: 'done' }], { ...HEARTBEAT, signal: ctl.signal });
  for (let i = 0; i < 100 && !(site.screens[0]?.hung >= 1); i += 1) await sleepMs(50);
  assert.equal(site.screens[0]?.hung, 1, 'control: the load is in flight');
  const t0 = Date.now();
  ctl.abort();
  for (let i = 0; i < 60 && !(site.screens[0].closed >= 1); i += 1) await sleepMs(50);
  assert.equal(site.screens[0].closed >= 1, true, 'the screen was still open 3 s after the cancel');
  assert.ok(Date.now() - t0 < 3_000, `the screen closed ${Date.now() - t0} ms after the cancel`);
  await runP.catch(() => undefined);
});

test('U11 an assigned job: the real MCP env carries SCARLOOP_ASSIGNED_BROWSE=1, its driver is unattended with the job\'s signal, and close ends it', async (t) => {
  const site = fakeSite({ pages: PAGES });
  const host = fakeHost(site);
  const drivers = [];
  const setup = async (browse) => {
    const c = await acpSetup({
      adapterOptions: { models: ['sonnet'], replies: [[{ do: 'say', text: 'ok' }]] },
      env: { SCARLOOP_BROWSE: browse },
      deps: { browse: { switch: browse, host, supported: true, robots: fixtureRobots({}).reader }, browseJobProbe: (d) => drivers.push(d) },
    });
    t.after(() => c.stop());
    mkdirSync(join(c.project, '.git'));
    writeFileSync(join(c.project, 'a.txt'), 'a\n');
    return c;
  };
  const c = await setup('on');
  const opened = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project, model: 'sonnet', mode: 'assigned' }, 30_000);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  // major 4: the REAL acpJobMcp (no deps.acpJobMcp here) puts the flag in the MCP server's env
  const env = c.adapter.sessionNews().at(-1).mcpServers[0].env;
  assert.deepEqual(env.filter((e) => e.name === 'SCARLOOP_ASSIGNED_BROWSE'), [{ name: 'SCARLOOP_ASSIGNED_BROWSE', value: '1' }], JSON.stringify(env.map((e) => e.name)));
  // majors 3 and 6: the job's driver is unattended, holds no person text, and carries the job's own cancel signal
  assert.equal(drivers.length, 1, 'the job made one browse driver');
  const st = drivers[0].runState();
  assert.equal(st.unattended, true, 'the assigned job\'s driver is not unattended');
  assert.equal(st.personChars, 0);
  assert.ok(st.signal && typeof st.signal.addEventListener === 'function', 'the job\'s driver has no cancel signal');
  assert.equal(st.signal.aborted, false);
  // major 7 (and 6): closing the job aborts that signal and ends the driver
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'close', jobId: opened.body.jobId }, 10_000)).status, 200);
  assert.equal(st.signal.aborted, true, 'the signal the driver was given is not the job\'s (close did not abort it)');
  assert.equal(drivers[0].active(), false, 'closing the job did not end its browse driver');
  // control: with browse off, the real env has no flag and no driver is made
  const off = await setup('off');
  const o2 = await harnessRequest(off.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: off.project, model: 'sonnet', mode: 'assigned' }, 30_000);
  assert.equal(o2.status, 200, JSON.stringify(o2.body));
  assert.equal(off.adapter.sessionNews().at(-1).mcpServers[0].env.some((e) => e.name === 'SCARLOOP_ASSIGNED_BROWSE'), false);
  assert.equal(drivers.length, 1);
  await harnessRequest(off.h.socketPath, 'POST', JOBS, { op: 'close', jobId: o2.body.jobId }, 10_000);
});
