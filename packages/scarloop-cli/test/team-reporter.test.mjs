import './temp-root.mjs';
// The CLI side of "watch the agent team in the panel".
//   T10b  the reporter: every post is the FULL snapshot (all pieces), the engine facts (serial: the check in the folder, no
//         merge; parallel: the check in the worktree, the merge's own state), uncheckedWhy and stopWord as closed words,
//         pieceRuns (piece id -> the cancel token of its run); a hung sink never delays a piece, a throwing sink changes no
//         result; the final is posted with a client timeout of at least 30 s and its finalSent is read; {queued:false}
//         reads "the run already ended", never a failure; a status 0 (no answer, a cut socket) is an update not sent;
//         the "not shared" line.
//   T10c  the REAL check runner (spawn plus a promise) on a check that sleeps past the (injected) liveness window: the CLI
//         posts at least once every window during the check (the old spawnSync runner blocks the event loop: no post).
//   T10d  two pieces of one wave never run their checks at the same time (the single-slot queue), with the REAL runner.
//   R     the runner itself: exit code, output tail, env without SCARLOOP_, timedOut worked out by the runner, a grandchild
//         holding the pipe cannot keep a check waiting. Every test drives `scarloop team` (teamCommand) or the runner
// directly; the harness is a fake ctx unless a test says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { oneAtATime, runCheckAsync, teamCommand } from '../src/team-command.mjs';
import { runTeam } from '../src/team-run.mjs';
import { createTeamReporter } from '../src/team-report.mjs';
import { FRESH_SETTINGS } from './team-settings-fake.mjs';

// The contract's words and numbers, written out here (not read from the code they check).
const FINAL_LOST = 'the panel did not get the final state';
const NOT_SHARED_LINE = /this folder is not shared/;
const notSentLine = (n) => new RegExp(`(^|\\n)${n} updates? not sent`);
const ANY_NOT_SENT = /\d+ updates? not sent/;
const SEND_MS = 10_000; // D14: a non-final post's deadline
const FINAL_MIN_MS = 30_000; // The final is posted with a client timeout of at least 30 s
const HARNESS_HOLDS_FINAL_MS = 25_000; // §3.1: the route answers a final after at most 25 s
const DEFAULT_CLIENT_MS = 15_000; // harnessRequest's default timeout
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ENDED = ['done', 'partly', 'stopped', 'failed'];
// member_capability@1 as Part A knows it: Claude's confined piece edits; agy cannot edit yet
const CAPABILITY = { claude: { edit: 'yes', reason: 'claude_confined' }, antigravity: { edit: 'no', reason: 'agy_reads_by_commands' } };

const OFFERED = {
  claude: ['default', 'opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  antigravity: [...ACP_AGENTS.antigravity.models],
};
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const digest16 = (cmd) => createHash('sha256').update(cmd, 'utf8').digest('hex').slice(0, 16);
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout;
}

/** A piece of the plan: writes one file. */
const piece = (id, file, over = {}) => ({ id, do: `write ${file}`, writes: [file], size: 'small', after: [], ...over });

/**
 * `scarloop team` against a fake harness. pieces/waves: the plan the planner answers. agentWrites(pieceId) -> [[path, text]]:
 * what the fake agent writes in the folder it is given. report(post) -> {status, body} | 'hang' | 'throw' | null (null: the
 * harness's normal answer). Every /v1/team-report post is kept with its real arrival time and the client timeout asked.
 */
function setup({ pieces, waves, agentWrites = (id) => [[`src/${id}.js`, `export const ${id} = 1;\n`]], report = null, answers = null, extra = {}, restorePoints = false } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'index.js'), 'export {};\n');
  git(proj, ['init', '-q']);
  git(proj, ['add', '.']);
  git(proj, [...ID, 'commit', '-q', '-m', 'init']);
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-home-'));
  const posts = []; const printed = []; const streams = []; const merges = [];
  const written = new Map(); // restore point -> the files its run wrote (restorePoints: /v1/undo removes them)
  let n = 0;
  const harnessRequestFake = async (_s, method, path, body, ms) => {
    if (path === '/v1/team-settings') return FRESH_SETTINGS;
    if (method === 'POST' && path === '/v1/team-plan') return { status: 200, body: { v: 1, pieces, waves, notes: [], fallback: false, toolRequests: 0 } };
    if (method === 'POST' && path === '/v1/acp-models') return { status: 200, body: { agent: body.agent, offered: OFFERED[body.agent] ?? [], current: null } };
    if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: [{ name: 'claude', installed: true }, { name: 'antigravity', installed: true }] } };
    if (method === 'POST' && path === '/v1/undo') {
      for (const f of written.get(body.run) ?? []) rmSync(f, { force: true });
      return { status: 200, body: { value: { skipped: [] } } };
    }
    if (method === 'POST' && path === '/v1/team-merge') {
      merges.push(body);
      return { status: 200, body: { key: body.key, merged: body.files.map((f) => f.path), failed: null, restored: false, skipped: [] } };
    }
    if (method === 'POST' && path === '/v1/team-report') {
      n += 1;
      const final = ENDED.includes(body?.update?.run?.state);
      const post = { at: Date.now(), n, ms, final, body: JSON.parse(JSON.stringify(body)) };
      posts.push(post);
      const scripted = report ? report(post) : null;
      // a harness that never answers, as harnessRequest meets it: its socket holds the process, and it gives up with status 0
      // at its own timeout (a promise holding nothing would let the test's event loop drain under an awaited post)
      if (scripted === 'hang') return new Promise((resolve) => setTimeout(() => resolve({ status: 0, body: {} }), ms ?? DEFAULT_CLIENT_MS));
      if (scripted === 'throw') throw new TypeError('the sink broke');
      if (scripted) return scripted;
      return { status: 200, body: { queued: true, notSent: 0, ...(final ? { finalSent: true } : {}) } };
    }
    return { status: 404, body: { error: 'not found' } };
  };
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: harnessRequestFake,
    harnessStream: async (_s, path, body, onEvent) => {
      const id = pieces.find((p) => body.prompt.startsWith(p.do))?.id ?? '?';
      streams.push({ id, at: Date.now(), cwd: body.cwd });
      onEvent({ type: 'run', cancelToken: `tok-${id}-${streams.length}` });
      onEvent({ type: 'started', agent: body.agent, model: body.model ?? null });
      const rp = restorePoints ? `rp-${streams.length}` : null;
      for (const [p, text] of agentWrites(id)) { mkdirSync(join(body.cwd, p, '..'), { recursive: true }); writeFileSync(join(body.cwd, p), text); if (rp) written.set(rp, [...(written.get(rp) ?? []), join(body.cwd, p)]); }
      return { status: 200, body: { agent: body.agent, model: body.model ?? null, stopReason: 'end_turn', restorePoint: rp ? { run: rp } : null, unasked: [], permissions: { allowed: 0, refused: 0, refusedBy: {} } } };
    },
  };
  const deps = {
    cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now: () => new Date(),
    print: (t) => printed.push(t), onInterrupt: () => () => {}, sleep: async () => {},
    askTyped: async () => (answers && answers.length ? answers.shift() : 'yes'),
    ...extra,
  };
  return { ctx, deps, posts, printed, streams, merges, proj, userHome, shown: () => printed.join('') };
}
const finalOf = (s) => s.posts.filter((p) => p.final).at(-1)?.body;
const pieceOf = (body, id) => body.update.pieces.find((p) => p.id === id);

// ─── T10b: the reporter ──────────────────────────────────────────────────────────

test('T10b-1 serial: every post holds every piece; the serial facts; closed words for unchecked; pieceRuns; the final waits with >= 30 s', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js'), piece('notes', 'src/notes.js')];
  const s = setup({ pieces, waves: [['api'], ['docs'], ['notes']], answers: ['test -f src/api.js', 'true', '', '', 'yes'] });
  const r = await teamCommand(['make the api'], s.deps, s.ctx);
  assert.equal(r.code, 1, r.stderr + r.stdout);
  assert.ok(s.posts.length >= 2, `posts: ${s.posts.length}`);
  // D3: every message is a full snapshot, whatever changed
  for (const p of s.posts) assert.deepEqual(p.body.update.pieces.map((x) => x.id), ['api', 'docs', 'notes'], `post ${p.n} holds every piece`);
  const runIds = new Set(s.posts.map((p) => p.body.runId));
  assert.equal(runIds.size, 1, 'one run id for the whole run');
  assert.match([...runIds][0], UUID);
  assert.ok(s.posts.every((p) => p.body.folder === s.proj), 'the run\'s own folder');
  // the first post: the engine is decided, nothing has started
  const first = s.posts[0].body.update;
  assert.equal(first.run.engine, 'serial');
  assert.equal(first.run.mode, 'one at a time');
  assert.equal(first.run.state, 'running');
  assert.equal(first.run.editTotal, 3);
  // the members: one per {family, model} the router chose, each piece in exactly one, capability by the family (I16):
  // plus exactly one NeSy member at index 6, on the built-in nesyModel; it holds no piece of a code team
  assert.deepEqual(first.members.filter((m) => m.role === 'host'), [{ index: 6, family: 'scarloop', askedModel: 'acp:claude:sonnet', role: 'host', capability: { edit: 'no', reason: 'host_computer_use' }, pieces: [] }]);
  const chosen = first.members.filter((m) => m.role !== 'host');
  assert.deepEqual(chosen.map((m) => m.index), chosen.map((_, i) => i));
  assert.equal(new Set(chosen.map((m) => `${m.family}/${m.askedModel}`)).size, chosen.length, JSON.stringify(first.members));
  assert.deepEqual(chosen.flatMap((m) => m.pieces).sort(), ['api', 'docs', 'notes']);
  for (const m of chosen) {
    assert.deepEqual(m.capability, CAPABILITY[m.family], m.family);
    assert.equal(m.role, 'edit');
    for (const id of m.pieces) assert.deepEqual([pieceOf(s.posts[0].body, id).family, pieceOf(s.posts[0].body, id).askedModel], [m.family, m.askedModel], id);
  }
  // the non-final posts use the 10 s deadline; the final one at least 30 s, and it is the last post
  assert.ok(s.posts.filter((p) => !p.final).every((p) => p.ms === SEND_MS), JSON.stringify(s.posts.map((p) => p.ms)));
  const finals = s.posts.filter((p) => p.final);
  assert.equal(finals.length, 1);
  assert.equal(s.posts.at(-1).final, true, 'the final is the last post');
  assert.ok(finals[0].ms >= FINAL_MIN_MS, `the final's client timeout ${finals[0].ms}`);
  // the final snapshot: the facts the server reads its words from
  const f = finalOf(s);
  assert.equal(f.update.run.state, 'partly');
  assert.equal(f.update.run.editPassed, 1);
  assert.equal(f.update.run.wholeCheck, null);
  const api = pieceOf(f, 'api');
  assert.equal(api.state, 'passed');
  assert.deepEqual(api.check, { kind: 'custom', digest16: digest16('test -f src/api.js'), where: 'folder', exit: 0, timedOut: false });
  assert.equal(api.mergeState, 'not_applicable');
  assert.equal(api.uncheckedWhy, null);
  assert.equal(api.stopWord, null);
  assert.deepEqual(api.changed, [{ path: 'src/api.js', change: 'untracked' }]);
  assert.equal(api.changedCount, 1);
  assert.deepEqual(api.writes, { names: ['src/api.js'], count: 1 });
  assert.equal(api.attempt, 1);
  assert.equal(api.kind, 'edit');
  assert.ok(Number.isSafeInteger(api.startedAt) && Number.isSafeInteger(api.endedAt) && api.endedAt >= api.startedAt, JSON.stringify(api));
  const docs = pieceOf(f, 'docs');
  assert.equal(docs.state, 'unchecked');
  assert.equal(docs.uncheckedWhy, 'already_passing', 'the check passed before the piece: a closed word, not free text');
  // the check ran after the piece too (exit 0), but it already passed before, so it proves nothing: the word says why
  assert.deepEqual(docs.check, { kind: 'custom', digest16: digest16('true'), where: 'folder', exit: 0, timedOut: false });
  const notes = pieceOf(f, 'notes');
  assert.equal(notes.state, 'unchecked');
  assert.equal(notes.uncheckedWhy, 'no_check_given');
  assert.deepEqual(notes.check, { kind: 'none', digest16: null, where: 'none', exit: null, timedOut: false });
  // D11: the harness fills family and confirmed model from its record, by these tokens
  assert.deepEqual(f.pieceRuns, { api: 'tok-api-1', docs: 'tok-docs-2', notes: 'tok-notes-3' });
  assert.ok(f.update.pieces.every((p) => p.confirmedModel === null), 'the CLI never says the confirmed model');
  // a check is a kind word and a digest, never its command or output (D5)
  assert.ok(!JSON.stringify(s.posts.map((p) => p.body)).includes('test -f src/api.js'), 'the check command is never sent');
  assert.ok(!ANY_NOT_SENT.test(s.shown()) && !s.shown().includes(FINAL_LOST), s.shown());
});

test('T10b-2 parallel: the worktree facts, the merge\'s own state, and a stop word for a piece that wrote outside its part', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const check = 'test -f src/api.js || test -f src/docs.js';
  const s = setup({
    pieces, waves: [['api', 'docs']],
    agentWrites: (id) => (id === 'docs' ? [['src/other.js', 'stray\n']] : [['src/api.js', 'export const api = 1;\n']]),
  });
  const r = await teamCommand(['--check', check, 'make the api'], s.deps, s.ctx);
  assert.equal(r.code, 1, r.stderr + r.stdout);
  assert.ok(s.shown().includes('mode: parallel in worktrees'), s.shown());
  for (const p of s.posts) assert.deepEqual(p.body.update.pieces.map((x) => x.id), ['api', 'docs']);
  const f = finalOf(s);
  assert.equal(f.update.run.engine, 'worktrees');
  assert.equal(f.update.run.mode, 'parallel in worktrees');
  assert.deepEqual(f.update.run.wholeCheck, { kind: 'custom', exit: 1, timedOut: false });
  const api = pieceOf(f, 'api');
  assert.equal(api.state, 'passed');
  assert.equal(api.mergeState, 'merged');
  assert.equal(api.restorePoint, true, 'the merge key is the piece\'s restore point');
  assert.deepEqual(api.check, { kind: 'custom', digest16: digest16(check), where: 'worktree', exit: 0, timedOut: false });
  const docs = pieceOf(f, 'docs');
  assert.equal(docs.state, 'failed');
  assert.equal(docs.stopWord, 'wrote_outside_plan');
  assert.deepEqual(docs.outside, ['src/other.js']);
  assert.equal(docs.mergeState, 'not_merged');
  assert.equal(docs.check.exit, null, 'no check ran on a piece that broke a rule');
  // while a passed piece waits for its merge it is not shown as passed (the proof needs the merge)
  const beforeMerge = s.posts.filter((p) => !p.final).map((p) => pieceOf(p.body, 'api')).filter((x) => x.state === 'passed' && x.mergeState !== 'merged');
  assert.deepEqual(beforeMerge, [], 'a parallel piece reads passed only once merged');
});

test('T10b-3 I14: a sink that never answers adds nothing to a piece (only the final waits, and it is bounded)', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const quick = setup({ pieces, waves: [['api'], ['docs']] });
  const t0 = Date.now();
  await teamCommand(['--check', 'true', 'make the api'], quick.deps, quick.ctx);
  const normal = Date.now() - t0;
  // the product's 10 s send deadline (a sink that hangs that long per post); only the final's wait is injected short
  const s = setup({ pieces, waves: [['api'], ['docs']], report: () => 'hang', extra: { teamFinalTimeoutMs: 300 } });
  const t1 = Date.now();
  const r = await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  const hung = Date.now() - t1;
  // the pieces ran back to back: the second started as soon as the first ended, not after a send
  const gap = s.streams[1].at - s.streams[0].at;
  const gapNormal = quick.streams[1].at - quick.streams[0].at;
  assert.ok(gap < gapNormal + 1000, `a hung sink delayed the second piece by ${gap - gapNormal} ms`);
  assert.ok(hung < normal + 300 + 2000 + 1000, `the run took ${hung} ms with a hung sink against ${normal} ms (final bound 300 ms)`);
  assert.equal(r.code, 1);
  assert.ok(s.shown().includes(FINAL_LOST), s.shown());
});

test('T10b-4 I14: a sink that throws changes no result: the same table and code as a run whose reports land', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const good = setup({ pieces, waves: [['api'], ['docs']] });
  const a = await teamCommand(['--serial', '--check', 'test -f src/api.js || test -f src/docs.js', 'make the api'], good.deps, good.ctx);
  const bad = setup({ pieces, waves: [['api'], ['docs']], report: () => 'throw' });
  const b = await teamCommand(['--serial', '--check', 'test -f src/api.js || test -f src/docs.js', 'make the api'], bad.deps, bad.ctx);
  assert.equal(b.code, a.code, b.stderr);
  assert.equal(b.stderr, a.stderr);
  const table = (out) => out.replace(/scarloop undo \S+/g, 'scarloop undo X');
  assert.equal(table(b.stdout), table(a.stdout));
  assert.ok(bad.posts.length >= 2);
  assert.ok(bad.shown().includes(FINAL_LOST), bad.shown());
  assert.match(bad.shown(), notSentLine(bad.posts.length), `every post that threw is an update not sent (${bad.posts.length})`);
});

test('T10b-4b I14: a reporter hook that throws inside the engines changes no result (the engines\' own catch)', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const check = 'test -f src/api.js || test -f src/docs.js';
  const good = setup({ pieces, waves: [['api'], ['docs']] });
  const a = await teamCommand(['--serial', '--check', check, 'make the api'], good.deps, good.ctx);
  let thrown = 0;
  const bad = setup({ pieces, waves: [['api'], ['docs']], extra: { teamEngines: { serial: (job, d) => runTeam(job, { ...d, onPiece: () => { thrown += 1; throw new Error('the reporter broke'); } }) } } });
  const b = await teamCommand(['--serial', '--check', check, 'make the api'], bad.deps, bad.ctx);
  assert.ok(thrown >= 4, `the hook was called ${thrown} times`);
  assert.equal(b.code, a.code, b.stderr);
  assert.equal(b.stderr, a.stderr);
  assert.equal(b.stdout, a.stdout);
});

test('T10b-5 CR-7: the final is posted with a client timeout the harness\'s 25 s wait fits in, and its finalSent is read', async () => {
  // The harness holds a final up to 25 s before it answers: a client that gives up sooner reads status 0.
  const holds = (post) => {
    if (!post.final) return null;
    const ms = post.ms ?? DEFAULT_CLIENT_MS;
    return ms < HARNESS_HOLDS_FINAL_MS ? { status: 0, body: {} } : { status: 200, body: { queued: true, notSent: 0, finalSent: true } };
  };
  const pieces = [piece('api', 'src/api.js')];
  const s = setup({ pieces, waves: [['api']], report: holds });
  await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.ok(!s.shown().includes(FINAL_LOST), s.shown());
  assert.ok(!ANY_NOT_SENT.test(s.shown()), s.shown());
  // and finalSent: false is read as the panel not having it
  const lost = setup({ pieces, waves: [['api']], report: (p) => (p.final ? { status: 200, body: { queued: true, notSent: 1, finalSent: false } } : null) });
  await teamCommand(['--check', 'true', 'make the api'], lost.deps, lost.ctx);
  assert.ok(lost.shown().includes(FINAL_LOST), lost.shown());
  assert.match(lost.shown(), notSentLine(1));
});

test('T10b-6 CR-7: {queued:false} reads "the run already ended": not an update lost, and nothing more is re-posted', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  let sawEnded = 0;
  const s = setup({
    pieces, waves: [['api'], ['docs']], extra: { teamRepostMs: 50 },
    report: (p) => (p.final ? null : { status: 200, body: { queued: false, notSent: 0 } }),
    agentWrites: (id) => { if (id === 'docs') sawEnded = s.posts.length; return [[`src/${id}.js`, '1\n']]; },
  });
  await teamCommand(['--check', 'sleep 0.3; true', 'make the api'], s.deps, s.ctx);
  assert.ok(!ANY_NOT_SENT.test(s.shown()), `{queued:false} is not an update lost: ${s.shown()}`);
  assert.ok(!s.shown().includes(FINAL_LOST), s.shown());
  const nonFinal = s.posts.filter((p) => !p.final);
  assert.equal(nonFinal.length, 1, `after {queued:false} nothing but the final goes (posts: ${s.posts.map((p) => p.final ? 'F' : 'n').join('')})`);
  assert.ok(sawEnded >= 1);
  assert.equal(s.posts.at(-1).final, true, 'the final is still posted');
});

test('T10b-7 status 0 is an update not sent (a missing answer), counted with the harness\'s own count', async () => {
  const pieces = [piece('api', 'src/api.js')];
  const s = setup({
    pieces, waves: [['api']],
    report: (p) => (p.n === 1 ? { status: 0, body: {} } : p.final ? { status: 200, body: { queued: true, notSent: 2, finalSent: true } } : null),
  });
  await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.match(s.shown(), notSentLine(3), `one status 0 here plus the harness's 2: ${s.shown()}`);
  assert.ok(!s.shown().includes(FINAL_LOST), s.shown());
});

test('T10b-8 CR-5: a cut socket is an update not sent (the real client on a real socket that is cut before it answers)', async () => {
  const sockDir = mkdtempSync('/tmp/qvr-cut-');
  const sock = join(sockDir, 'h.sock');
  let cut = 0;
  const server = createServer((c) => {
    let seen = '';
    c.on('data', (d) => {
      seen += d;
      if (seen.includes('\r\n\r\n') && /content-length: (\d+)/i.test(seen)) {
        const len = Number(/content-length: (\d+)/i.exec(seen)[1]);
        if (Buffer.byteLength(seen.split('\r\n\r\n').slice(1).join('\r\n\r\n')) >= len) { cut += 1; c.destroy(); }
      }
    });
    c.on('error', () => {});
  });
  await new Promise((ok) => server.listen(sock, ok));
  try {
    const pieces = [piece('api', 'src/api.js')];
    const s = setup({ pieces, waves: [['api']] });
    const fake = s.ctx.harnessRequest;
    s.ctx.harnessRequest = (so, method, path, body, ms) => (path === '/v1/team-report' ? harnessRequest(sock, method, path, body, ms) : fake(so, method, path, body, ms));
    await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
    assert.ok(cut >= 2, `posts cut: ${cut}`);
    assert.ok(s.shown().includes(FINAL_LOST), s.shown());
    assert.match(s.shown(), notSentLine(cut), `every cut post is not sent (${cut}): ${s.shown()}`);
  } finally {
    await new Promise((ok) => server.close(ok));
    rmSync(sockDir, { recursive: true, force: true });
  }
});

test('T10b-9 the "not shared" line: said once, and a not-shared run is not reported as lost updates', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const s = setup({ pieces, waves: [['api'], ['docs']], report: () => ({ status: 409, body: { error: 'this folder is not shared: choose "Share my progress" for it first', code: 'NOT_SHARED' } }) });
  await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  assert.equal(s.shown().split('\n').filter((l) => NOT_SHARED_LINE.test(l)).length, 1, s.shown());
  assert.ok(!ANY_NOT_SENT.test(s.shown()), s.shown());
  assert.ok(!s.shown().includes(FINAL_LOST), s.shown());
});

test('T10b-10 review m1: a retry on another {family, model} makes that pair a member, and the piece sits under it', async () => {
  const pieces = [piece('api', 'src/api.js')];
  // the check fails before and after the piece: a judged check failure, retried once on the router's other family
  const s = setup({ pieces, waves: [['api']], answers: ['false', '', 'yes'], restorePoints: true });
  await teamCommand(['make the api'], s.deps, s.ctx);
  assert.equal(s.streams.length, 2, 'the piece ran twice (one retry)');
  assert.ok(s.shown().includes(': one retry on '), s.shown());
  const first = s.posts[0].body.update;
  const firstChosen = first.members.filter((m) => m.role !== 'host'); // The NeSy member is not a {family, model} pair
  assert.equal(firstChosen.length, 1);
  const was = [firstChosen[0].family, firstChosen[0].askedModel];
  const f = finalOf(s);
  const api = pieceOf(f, 'api');
  assert.equal(api.attempt, 2);
  assert.equal(api.state, 'failed');
  assert.equal(api.stopWord, 'check_failed');
  assert.notDeepEqual([api.family, api.askedModel], was, 'the retry ran on another pair');
  assert.equal(f.update.members.filter((m) => m.role !== 'host').length, 2, `both pairs are members: ${JSON.stringify(f.update.members)}`);
  const home = f.update.members.filter((m) => m.pieces.includes('api'));
  assert.equal(home.length, 1, 'the piece is under exactly one member');
  assert.deepEqual([home[0].family, home[0].askedModel], [api.family, api.askedModel], 'the piece sits under the pair it ran on last');
  assert.deepEqual(home[0].capability, CAPABILITY[home[0].family]);
  assert.deepEqual(f.update.members.find((m) => m.family === was[0] && m.askedModel === was[1]).pieces, [], 'the first pair stays a member, with no piece');
  assert.equal(f.pieceRuns.api, 'tok-api-2', 'the retry\'s own run token');
});

test('T10b-11 review m4: a post still in flight when the run ends is counted as not sent', async () => {
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const SLOW_MS = 800;
  const s = setup({ pieces, waves: [['api'], ['docs']], report: (p) => (p.final ? null : delay(SLOW_MS).then(() => ({ status: 0, body: {} }))) });
  await teamCommand(['--check', 'true', 'make the api'], s.deps, s.ctx);
  const nonFinal = s.posts.filter((p) => !p.final);
  const fin = s.posts.find((p) => p.final);
  assert.ok(nonFinal.length >= 1 && nonFinal.at(-1).at + SLOW_MS > fin.at, 'a non-final post was still unanswered when the final went (the case under test)');
  assert.match(s.shown(), notSentLine(nonFinal.length), `every non-final post failed, the one in flight at the end included (${nonFinal.length}): ${s.shown()}`);
  assert.ok(!s.shown().includes(FINAL_LOST), s.shown());
});

test('T10b-12 review m4: a hung post does not keep the CLI alive after the table (its timer does not hold the process)', async () => {
  const pieces = [piece('api', 'src/api.js')];
  const s = setup({ pieces, waves: [['api']] }); // only for the repository and the homes
  const mod = (rel) => JSON.stringify(new URL(rel, import.meta.url).href);
  const child = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const { teamCommand } = await import(${mod('../src/team-command.mjs')});
    const [proj, userHome, home] = JSON.parse(process.argv[1]);
    const pieces = ${JSON.stringify(pieces)};
    const ctx = {
      socket: '/nowhere.sock',
      harnessRequest: async (_s, method, path, body) => {
        if (path === '/v1/team-settings') return FRESH_SETTINGS;
        if (path === '/v1/team-plan') return { status: 200, body: { v: 1, pieces, waves: [['api']], notes: [], fallback: false, toolRequests: 0 } };
        if (path === '/v1/acp-models') return { status: 200, body: { agent: body.agent, offered: ['haiku', 'sonnet', 'opus'], current: null } };
        if (path === '/v1/acp-agents') return { status: 200, body: { agents: [{ name: 'claude', installed: true }] } };
        if (path === '/v1/team-report') return ['done', 'partly', 'stopped', 'failed'].includes(body.update.run.state) ? { status: 200, body: { queued: true, notSent: 0, finalSent: true } } : new Promise(() => {});
        return { status: 404, body: {} };
      },
      harnessStream: async (_s, _p, body, onEvent) => {
        onEvent({ type: 'run', cancelToken: 't' }); onEvent({ type: 'started', agent: body.agent, model: body.model ?? null });
        mkdirSync(join(body.cwd, 'src'), { recursive: true }); writeFileSync(join(body.cwd, 'src', 'api.js'), '1\\n');
        return { status: 200, body: { agent: body.agent, model: body.model ?? null, stopReason: 'end_turn', restorePoint: null, unasked: [], permissions: { refusedBy: {} } } };
      },
    };
    const r = await teamCommand(['--check', 'true', 'go'], { cwd: proj, homeDir: userHome, home, env: { USER: 't' }, now: () => new Date(), print: () => {},
      onInterrupt: () => () => {}, sleep: async () => {}, askTyped: async () => 'yes', teamSendTimeoutMs: 4000 }, ctx);
    process.stdout.write('table ' + Date.now() + ' ' + r.code + '\\n');
  `;
  const { spawn } = await import('node:child_process');
  const p = spawn(process.execPath, ['--input-type=module', '-e', child, JSON.stringify([s.proj, s.userHome, s.deps.home])], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.on('data', (c) => { err += c; });
  const exitedAt = await new Promise((ok) => p.once('exit', () => ok(Date.now())));
  const m = /table (\d+) /.exec(out);
  assert.ok(m, `the child printed its table: ${out} ${err.slice(-600)}`);
  const after = exitedAt - Number(m[1]);
  assert.ok(after < 2000, `the process lived ${after} ms after the table (a post's 5 s timer held it)`);
});

test('T10b-13 S3b carried row: the last-resort bound (deadline + 1 s) answers a post the client never ends, final included', async () => {
  // A sink that never answers and never gives up on its own (unlike harnessRequest), while the test holds an open handle:
  // the event loop cannot drain, so only the reporter's own bound can answer each post. The test keeps its own deadline,
  // so a missing bound is an assertion here, never a test timeout.
  const hold = setInterval(() => {}, 1000);
  const SEND = 100; const FINAL = 200; const EXTRA = 1000; // EXTRA: the bound past the client's deadline (BOUND_EXTRA_MS)
  try {
    const pieces = [piece('api', 'src/api.js')];
    const asked = [];
    const rep = createTeamReporter({
      runId: 'r', job: { folder: '/x', goal: 'g', pieces, waves: [['api']], assigned: new Map([['api', { family: 'claude', model: 'haiku' }]]), checks: {}, wholeCheck: null },
      print: () => {}, now: Date.now, repostMs: 60_000, sendTimeoutMs: SEND, finalTimeoutMs: FINAL,
      post: (_body, ms) => { asked.push(ms); return new Promise(() => {}); },
    });
    rep.start('serial');
    await delay(SEND + EXTRA + 400);
    assert.equal(rep.stats().localNotSent, 1, 'the non-final post was answered by the bound and counted not sent');
    const t0 = Date.now();
    const lines = await Promise.race([rep.finish({ state: 'partly', rows: [{ id: 'api', status: 'failed', agent: 'claude' }], passed: 0 }), delay(6000).then(() => 'hung')]);
    const took = Date.now() - t0;
    assert.notEqual(lines, 'hung', 'the final was never answered: no bound past the client deadline');
    assert.ok(took >= FINAL + EXTRA - 50 && took < FINAL + EXTRA + 1500, `the final was answered by its bound (${took} ms)`);
    assert.deepEqual(asked, [SEND, FINAL]);
    assert.ok(lines.includes(FINAL_LOST), JSON.stringify(lines));
    assert.ok(lines.some((l) => notSentLine(2).test(l)), JSON.stringify(lines));
  } finally {
    clearInterval(hold);
  }
});

// ─── T10c: the real runner keeps the CLI posting during a long check ───────────────

test('T10c the REAL runner: a check that sleeps past the liveness window, and the CLI posts at least once every window during it', async () => {
  const REPOST_MS = 100; // injected (the product re-posts every 30 s)
  const LIVENESS_MS = 700; // injected stand-in for the harness's 90 s
  const SLEEP_S = 1.5; // past the window, twice (the precheck and the check)
  const pieces = [piece('api', 'src/api.js')];
  const s = setup({ pieces, waves: [['api']], answers: [`sleep ${SLEEP_S}; test -f src/api.js`, '', 'yes'], extra: { teamRepostMs: REPOST_MS } });
  const r = await teamCommand(['make the api'], s.deps, s.ctx);
  assert.equal(r.code, 1, r.stdout); // no whole-goal check: never "done"
  const f = finalOf(s);
  assert.equal(pieceOf(f, 'api').state, 'passed', 'the real runner ran the check: it passed');
  assert.deepEqual(pieceOf(f, 'api').check.exit, 0);
  const at = s.posts.map((p) => p.at);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  const checking = s.posts.filter((p) => pieceOf(p.body, 'api').state === 'checking');
  assert.ok(checking.length >= 5, `posts while the check ran: ${checking.length} (gaps ${gaps.join(', ')})`);
  assert.ok(Math.max(...gaps) < LIVENESS_MS, `the CLI went ${Math.max(...gaps)} ms without a post (window ${LIVENESS_MS} ms); gaps ${gaps.join(', ')}`);
  assert.ok(at.at(-1) - at[0] >= 2 * SLEEP_S * 1000 - 100, 'the checks really slept');
});

// ─── T10d: checks one at a time ─────────────────────────────────────────────────────

test('T10d two pieces of one wave never run their checks at the same time (the REAL runner behind the single-slot queue)', async () => {
  const logDir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-log-'));
  const log = join(logDir, 'checks.log');
  const check = `echo start >> '${log}'; sleep 0.3; echo end >> '${log}'; test -f src/api.js || test -f src/docs.js`;
  const pieces = [piece('api', 'src/api.js'), piece('docs', 'src/docs.js')];
  const s = setup({ pieces, waves: [['api', 'docs']] });
  await teamCommand(['--check', check, 'make the api'], s.deps, s.ctx);
  assert.ok(s.shown().includes('mode: parallel in worktrees'), s.shown());
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  // parity (main folder + a fresh worktree), each piece's precheck and check, the whole-goal check
  assert.equal(lines.length, 2 * 7, lines.join(' '));
  for (let i = 0; i < lines.length; i += 2) assert.deepEqual([lines[i], lines[i + 1]], ['start', 'end'], `checks overlapped: ${lines.join(' ')}`);
  assert.equal(pieceOf(finalOf(s), 'api').state, 'passed');
  assert.equal(pieceOf(finalOf(s), 'docs').state, 'passed');
  rmSync(logDir, { recursive: true, force: true });
});

test('T10d-q the queue: one at a time, in order, and a failed job does not stop the next', async () => {
  const q = oneAtATime();
  let live = 0; let peak = 0; const order = [];
  const job = (name, ms, fail = false) => q(async () => { live += 1; peak = Math.max(peak, live); await delay(ms); order.push(name); live -= 1; if (fail) throw new Error(name); return name; });
  const results = await Promise.allSettled([job('a', 60), job('b', 10, true), job('c', 5)]);
  assert.equal(peak, 1);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(results.map((x) => x.status), ['fulfilled', 'rejected', 'fulfilled']);
});

// ─── R: the runner itself ───────────────────────────────────────────────────────────

test('R1 the async runner: exit code, the output tail, the person\'s environment without SCARLOOP_ settings', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-run-'));
  const r = await runCheckAsync('echo out; echo err >&2; exit 3', dir);
  assert.equal(r.exitCode, 3);
  assert.equal(r.timedOut, false);
  assert.match(r.tail, /out/);
  assert.match(r.tail, /err/);
  process.env.SCARLOOP_S3B_PROBE = 'secret';
  try {
    const e = await runCheckAsync('test -z "$SCARLOOP_S3B_PROBE" && test -n "$PATH"', dir);
    assert.equal(e.exitCode, 0, 'SCARLOOP_ settings are not passed to the check');
  } finally { delete process.env.SCARLOOP_S3B_PROBE; }
  const big = await runCheckAsync("i=0; while [ $i -lt 3000 ]; do echo line-$i-xxxxxxxxxxxxxxxxxxxxxxxx; i=$((i+1)); done", dir);
  assert.equal(big.exitCode, 0);
  assert.ok(big.tail.length <= 4000 && big.tail.endsWith('line-2999-xxxxxxxxxxxxxxxxxxxxxxxx\n'), big.tail.slice(-80));
  const gone = await runCheckAsync('true', join(dir, 'no-such-folder'));
  assert.equal(gone.exitCode, 1, 'a folder that is gone: no exit status, so exit 1 (as before)');
  rmSync(dir, { recursive: true, force: true });
});

test('R2 timedOut is worked out by the runner (spawn sets no ETIMEDOUT): a check over its time is killed and reads timed out', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-run-'));
  const t0 = Date.now();
  const r = await runCheckAsync('sleep 5', dir, 300);
  const took = Date.now() - t0;
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 1);
  assert.ok(took < 2500, `answered after ${took} ms`);
  const quick = await runCheckAsync('sleep 0.2; exit 0', dir, 5000);
  assert.deepEqual([quick.exitCode, quick.timedOut], [0, false]);
  rmSync(dir, { recursive: true, force: true });
});

test('R2b review m2: a check that ignores SIGTERM is killed (SIGKILL after the grace): it is gone when it is answered', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-run-'));
  const pidFile = join(dir, 'pid');
  const r = await runCheckAsync(`echo $$ > '${pidFile}'; trap '' TERM; exec sleep 8`, dir, 300);
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  let alive = true;
  try { process.kill(pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
  try {
    assert.equal(r.timedOut, true);
    assert.equal(alive, false, `the check (pid ${pid}) still runs after it was answered "timed out": the queue would start the next check beside it`);
  } finally {
    if (alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 a grandchild holding the pipe cannot keep a check waiting: past the timeout, and after the check itself exited', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-run-'));
  let t0 = Date.now();
  const timed = await runCheckAsync('sleep 6 & sleep 6', dir, 300);
  let took = Date.now() - t0;
  assert.equal(timed.timedOut, true);
  assert.ok(took < 3000, `a timed-out check answered after ${took} ms (a grandchild held the pipe)`);
  t0 = Date.now();
  const exited = await runCheckAsync('(sleep 6) & echo hi', dir, 60_000);
  took = Date.now() - t0;
  assert.deepEqual([exited.exitCode, exited.timedOut], [0, false]);
  assert.match(exited.tail, /hi/);
  assert.ok(took < 3000, `a check that exited answered after ${took} ms (a grandchild held the pipe)`);
  rmSync(dir, { recursive: true, force: true });
});

test('R4 the runner leaves the event loop free while a check runs (a timer fires during it)', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rep-run-'));
  let ticks = 0;
  const t = setInterval(() => { ticks += 1; }, 50);
  try {
    const r = await runCheckAsync('sleep 0.6', dir);
    assert.equal(r.exitCode, 0);
  } finally { clearInterval(t); }
  assert.ok(ticks >= 6, `the timer fired ${ticks} times during a 0.6 s check`);
  assert.ok(existsSync(dir));
  rmSync(dir, { recursive: true, force: true });
});
