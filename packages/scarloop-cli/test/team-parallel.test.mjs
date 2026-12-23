import './temp-root.mjs';
// parallel rows: runTeamParallel over a real temp git repository inside a temp "home" (so <home>/.cache/scarloop-team
// holds the worktrees), with a scripted fake agent (an injected runOne that really edits files in the folder it is
// given) and a fake merge that really writes the files and honours baseSha256. Row 11 uses the REAL POST
// /v1/team-merge route of a real harness (job-helpers world()). Each row names the SAB marker it covers.
//
// Sabotage (each must turn the named row red; revert after):
//   drop the wt.dispose() in team-parallel.mjs's finally -> rows 1, 7 (worktrees and folders left)
//   pass `files: []` to copyPredecessors -> row 3 (B does not see a.txt)
//   make cleanTree return true -> row 4 (the dirty tree runs parallel)
//   skip the exit-code comparison in preflight -> row 4 (the parity row runs parallel)
//   make pool() start every id at once -> row 9 (peak 3)
//   send one mergeRequest per file -> row 10 (3 requests for p1)
//   set runStopped's merges to "not merged" as before -> row 12a (p1, p2 not merged)
//   pass no keepWaiting to withWait in team-parallel.mjs -> row 12b (p3 stops while p1, p2 run)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { defaultTeamGit } from '../src/team-git.mjs';
import { DIRTY_TREE_TEXT, MERGE_UNKNOWN_STATUS, NO_WIDE_WAVE_TEXT, PARALLEL_MODE_TEXT, mergeKeyOf, runTeamParallel } from '../src/team-parallel.mjs';
import { renderTeamTable } from '../src/team-run.mjs';
import { createWorktrees, worktreeRoot } from '../src/team-worktree.mjs';
import { world as harnessWorld } from './job-helpers.mjs';

const UUID = '1234abcd-aaaa-4bbb-8ccc-1234567890ab';
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const sha = (b) => createHash('sha256').update(b).digest('hex');
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout;
}
function commitAll(root, msg = 'init') {
  git(root, ['add', '-A']);
  git(root, [...ID, 'commit', '-q', '-m', msg]);
}
/** A temp home with a git project inside it: {home, root}. */
function makeRepo(files = {}) {
  const home = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-par-')));
  const root = join(home, 'proj');
  mkdirSync(root);
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'README.md'), 'hi\n');
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); }
  commitAll(root);
  return { home, root };
}
const read = (root, p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null);
const rowOf = (r, id) => r.rows.find((x) => x.id === id);
const worktreeCount = (root) => git(root, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length;
const leftUnder = (home) => (existsSync(worktreeRoot(home)) ? readdirSync(worktreeRoot(home)) : []);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

/** A merge that really writes into the main folder and honours baseSha256 (restores what it wrote on a mismatch). */
function fakeMerge(merges, { skipFor = null } = {}) {
  const used = new Set();
  return async (body) => {
    merges.push(body);
    if (used.has(body.key)) return { status: 409, body: { code: 'KEY_USED', error: 'used' } };
    used.add(body.key);
    if (skipFor !== null && body.key.endsWith('-' + skipFor)) {
      return { status: 200, body: { key: body.key, merged: [], failed: { path: body.files[0].path, reason: 'broke' }, restored: false, skipped: [{ path: body.files[0].path, why: 'changed by hand' }] } };
    }
    const written = [];
    for (const f of body.files) {
      const abs = join(body.cwd, f.path);
      const now = existsSync(abs) ? sha(readFileSync(abs)) : null;
      if (now !== f.baseSha256) {
        for (const w of written.reverse()) { const a = join(body.cwd, w.path); if (w.before === null) rmSync(a, { force: true }); else writeFileSync(a, w.before); }
        return { status: 200, body: { key: body.key, merged: written.map((w) => w.path), failed: { path: f.path, reason: 'the file changed since the piece started' }, restored: true, skipped: [] } };
      }
      written.push({ path: f.path, before: existsSync(abs) ? readFileSync(abs) : null });
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content);
    }
    return { status: 200, body: { key: body.key, merged: body.files.map((f) => f.path), failed: null, restored: false, skipped: [] } };
  };
}

// script: {pieceId: [steps]}. A step: {writes: {path: text|Buffer|null}, busy, throw, delay, read: path, before(plan), result(base)}.
function fakeWorld(home, { script = {}, merge = null, maxRuns, skipFor = null } = {}) {
  const calls = []; const sleeps = []; const lines = []; const merges = []; const repicks = []; const events = []; const seen = {}; const gitCalls = [];
  let active = 0; let peak = 0; let runs = 0;
  const runOne = async (plan) => {
    calls.push(plan);
    const id = /^do (\S+)/.exec(plan.prompt)?.[1];
    const step = script[id]?.shift() ?? {};
    if (step.busy) return { status: 409, code: 'AGENTS_BUSY', body: { code: 'AGENTS_BUSY', error: 'busy' }, started: [], text: '', interrupted: false };
    if (step.throw) throw new Error('the fake run broke');
    active += 1; peak = Math.max(peak, active);
    events.push(['start', id]);
    plan.onEvent?.({ type: 'started', agent: plan.agent, model: plan.model });
    await delay(step.delay ?? 40);
    if (step.before) await step.before(plan);
    if (step.read) seen[id] = read(plan.folder, step.read);
    for (const [p, content] of Object.entries(step.writes ?? {})) {
      const abs = join(plan.folder, p);
      if (content === null) rmSync(abs, { force: true });
      else { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, content); }
    }
    events.push(['end', id]);
    active -= 1;
    runs += 1;
    const files = Object.keys(step.writes ?? {});
    const base = {
      status: 200, code: null, started: [{ agent: plan.agent, model: plan.model }], text: '', interrupted: false,
      body: { agent: plan.agent, model: plan.model, stopReason: 'end_turn', restorePoint: files.length ? { run: 'wt-' + runs, files } : null, unasked: [], permissions: { allowed: files.length, refused: 0, refusedBy: {} } },
    };
    return step.result ? step.result(base) : base;
  };
  const runCheck = (cmd, cwd) => {
    const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' });
    return { exitCode: typeof r.status === 'number' ? r.status : 1, timedOut: false, tail: '' };
  };
  const repick = (piece, { exclude }) => {
    repicks.push(exclude);
    const f = ['claude', 'antigravity'].find((x) => !exclude.includes(x));
    return f ? { family: f, model: f + '-m' } : null;
  };
  const deps = {
    runOne, runCheck, repick,
    sleep: async (ms) => { sleeps.push(ms); await delay(1); },
    now: () => new Date('2026-11-26T10:00:00Z'), print: (t) => lines.push(t), badge: (n) => '[' + n + ']',
    homeDir: home, uuid: () => UUID,
    git: (folder, args) => { gitCalls.push(args.join(' ')); return defaultTeamGit(folder, args); },
    mergeRequest: merge ?? fakeMerge(merges, { skipFor }),
    ...(maxRuns ? { maxRuns } : {}),
  };
  return { deps, calls, sleeps, lines, merges, repicks, events, seen, gitCalls, peak: () => peak };
}

function job(root, pieces, { waves = null, checks = {}, wholeCheck = null } = {}) {
  return {
    folder: root, goal: 'the goal',
    pieces: pieces.map((p) => ({ size: 'medium', after: [], do: 'do ' + p.id, ...p })),
    waves: waves ?? [pieces.map((p) => p.id)],
    assigned: new Map(pieces.map((p) => [p.id, { family: 'claude', model: 'claude-m' }])),
    checks, wholeCheck,
  };
}
const P1 = { id: 'p1', writes: ['a.txt'] };
const P2 = { id: 'p2', writes: ['b.txt'] };

test('row 1 (SAB:team.worktree_cleanup): two pieces of one wave run at the same time in two worktrees; both land; nothing is left', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'test -f a.txt && test -f b.txt' }), w.deps);
  assert.equal(r.fallback, undefined, r.reason);
  assert.equal(r.state, 'done', renderTeamTable(r));
  // both started before either finished
  const firstEnd = w.events.findIndex((e) => e[0] === 'end');
  assert.equal(w.events.slice(0, firstEnd).filter((e) => e[0] === 'start').length, 2, JSON.stringify(w.events));
  const under = join(worktreeRoot(home), UUID) + sep;
  assert.equal(w.calls.length, 2);
  assert.notEqual(w.calls[0].folder, w.calls[1].folder);
  for (const c of w.calls) {
    assert.ok(c.folder.startsWith(under), c.folder);
    assert.equal(c.confine, true);
    assert.equal(c.mode, 'auto');
  }
  assert.equal(read(root, 'a.txt'), 'a\n');
  assert.equal(read(root, 'b.txt'), 'b\n');
  assert.equal(rowOf(r, 'p1').merged, true);
  assert.equal(rowOf(r, 'p1').restorePoint, mergeKeyOf(UUID, 'p1'));
  assert.equal(r.mode, PARALLEL_MODE_TEXT);
  assert.match(renderTeamTable(r), /mode: parallel in worktrees/);
  assert.match(renderTeamTable(r), /passed \(merged\)/);
  assert.equal(worktreeCount(root), 1, git(root, ['worktree', 'list']));
  assert.deepEqual(leftUnder(home), []);
  assert.ok(w.gitCalls.includes('worktree prune'));
});

test('row 2: a write outside its part inside its worktree => failed, nothing of it merged, no stray in the main folder; the sibling merges', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ writes: { 'a.txt': 'a\n', 'README.md': 'changed\n', 'stray.txt': 's\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  const p1 = rowOf(r, 'p1');
  assert.equal(p1.status, 'failed');
  assert.match(p1.why, /wrote outside its part: README\.md, stray\.txt/);
  assert.match(p1.why, /worktree is discarded/);
  assert.equal(p1.merged, false);
  assert.deepEqual(w.repicks, [], 'a stray write is never retried');
  assert.equal(rowOf(r, 'p2').status, 'passed');
  assert.equal(rowOf(r, 'p2').merged, true);
  assert.equal(w.merges.length, 1);
  assert.equal(w.merges[0].key, mergeKeyOf(UUID, 'p2'));
  assert.equal(read(root, 'README.md'), 'hi\n');
  assert.equal(read(root, 'a.txt'), null);
  assert.equal(read(root, 'stray.txt'), null);
  assert.equal(git(root, ['status', '--porcelain', '-uall']), '?? b.txt\n');
  assert.equal(r.state, 'partly');
});

test('row 3 (SAB:team.copy_predecessors): wave 2 sees wave 1\'s merged files, and they are not counted as its own changes', async () => {
  const { home, root } = makeRepo();
  const X = { id: 'px', writes: ['x.txt'] };
  const B = { id: 'pb', writes: ['b.txt'], after: ['p1'] };
  const w = fakeWorld(home, { script: { p1: [{ writes: { 'a.txt': 'a\n' } }], px: [{ writes: { 'x.txt': 'x\n' } }], pb: [{ read: 'a.txt', writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, X, B], { waves: [['p1', 'px'], ['pb']], checks: { p1: 'grep -q a a.txt', px: 'grep -q x x.txt', pb: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(r.state, 'done', renderTeamTable(r));
  assert.equal(w.seen.pb, 'a\n', 'B read A\'s file in its own worktree');
  assert.deepEqual(rowOf(r, 'pb').changed, ['b.txt']);
  assert.equal(rowOf(r, 'pb').status, 'passed');
  const mb = w.merges.find((m) => m.key === mergeKeyOf(UUID, 'pb'));
  assert.deepEqual(mb.files.map((f) => f.path), ['b.txt']);
  for (const p of ['a.txt', 'x.txt', 'b.txt']) assert.ok(read(root, p), p);
  assert.deepEqual(leftUnder(home), []);
});

test('row 4b (SAB:team.disk_check): too little free disk falls back to S3a with the reason, before any worktree', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home);
  w.deps.statfs = () => ({ bavail: 0, bsize: 4096 });
  const r = await runTeamParallel(job(root, [P1, P2]), w.deps);
  assert.equal(r.fallback, 'S3a');
  assert.match(r.reason, /not enough free disk/);
  assert.equal(w.calls.length, 0);
  assert.deepEqual(leftUnder(home), []);
});

test('row 4 (SAB:team.clean_tree, SAB:team.parity): a dirty tree and a check that passes only through an ignored file fall back to S3a', async () => {
  const dirty = makeRepo();
  writeFileSync(join(dirty.root, 'junk.txt'), 'j\n');
  const w1 = fakeWorld(dirty.home);
  const r1 = await runTeamParallel(job(dirty.root, [P1, P2]), w1.deps);
  assert.deepEqual(r1, { fallback: 'S3a', reason: DIRTY_TREE_TEXT });
  assert.equal(w1.calls.length, 0);

  const ig = makeRepo({ '.gitignore': 'secret.txt\n' });
  writeFileSync(join(ig.root, 'secret.txt'), 'ignored but here\n');
  const w2 = fakeWorld(ig.home);
  const r2 = await runTeamParallel(job(ig.root, [P1, P2], { checks: { p1: 'test -f secret.txt' } }), w2.deps);
  assert.equal(r2.fallback, 'S3a');
  assert.match(r2.reason, /check of p1 gives exit 0 in your folder and exit 1 in a fresh worktree/);
  assert.equal(w2.calls.length, 0);
  assert.equal(worktreeCount(ig.root), 1);
  assert.deepEqual(leftUnder(ig.home), []);

  const one = makeRepo();
  const r3 = await runTeamParallel(job(one.root, [P1, P2], { waves: [['p1'], ['p2']] }), fakeWorld(one.home).deps);
  assert.deepEqual(r3, { fallback: 'S3a', reason: NO_WIDE_WAVE_TEXT });
});

test('row 5: AGENTS_BUSY three times for piece 1 (an outside run holds a slot) => it waits 2, 4, 8 s and runs; piece 2 is not held up', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ busy: true }, { busy: true }, { busy: true }, { writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' }, delay: 60 }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  assert.deepEqual(w.sleeps, [2000, 4000, 8000]);
  assert.deepEqual(r.rows.map((x) => x.status), ['passed', 'passed']);
  assert.ok(!r.rows.some((x) => x.status === 'failed'));
  assert.equal(r.state, 'done');
});

test('row 6a: the main file changed after the worktree was cut => that piece is not merged and the main file is untouched', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'a0\n' });
  const w = fakeWorld(home, {
    script: {
      p1: [{ writes: { 'a.txt': 'a1\n' }, before: () => writeFileSync(join(root, 'a.txt'), 'by hand\n') }],
      p2: [{ writes: { 'b.txt': 'b\n' } }],
    },
  });
  const r = await runTeamParallel(job(root, [P1, P2], { wholeCheck: 'true' }), w.deps);
  const p1 = rowOf(r, 'p1');
  assert.equal(p1.status, 'not merged');
  assert.match(p1.merged, /a\.txt: the file changed since the piece started/);
  assert.equal(w.merges[0].files[0].baseSha256, sha('a0\n'), 'the base is the file as the worktree was cut');
  assert.equal(read(root, 'a.txt'), 'by hand\n');
  assert.equal(rowOf(r, 'p2').status, 'unchecked');
  assert.equal(rowOf(r, 'p2').merged, true);
  assert.equal(read(root, 'b.txt'), 'b\n');
  assert.match(renderTeamTable(r), /\np1  .* not merged  -\n/);
});

test('row 6b: a merge answered `skipped` (not put back) => the WHOLE team stops; later merges are not sent', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { skipFor: 'p1', script: { p1: [{ writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { wholeCheck: 'true' }), w.deps);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /a merge could not be put back/);
  assert.equal(rowOf(r, 'p1').status, 'not merged');
  assert.equal(rowOf(r, 'p2').status, 'not merged');
  assert.match(rowOf(r, 'p2').merged, /the team stopped before its merge/);
  assert.equal(w.merges.length, 1);
  assert.deepEqual(r.whole, { ran: false, passed: false });
  assert.deepEqual(leftUnder(home), []);
});

test('row 6c: a binary file, a deleted file and a 2 MiB file => each not merged with its reason; nothing written', async () => {
  const { home, root } = makeRepo();
  const pieces = [{ id: 'pbin', writes: ['bin.dat'] }, { id: 'pdel', writes: ['README.md'] }, { id: 'pbig', writes: ['big.txt'] }];
  const w = fakeWorld(home, {
    script: {
      pbin: [{ writes: { 'bin.dat': Buffer.from([0x61, 0x00, 0x62]) } }],
      pdel: [{ writes: { 'README.md': null } }],
      pbig: [{ writes: { 'big.txt': 'x'.repeat(2 * 1024 * 1024) } }],
    },
  });
  const r = await runTeamParallel(job(root, pieces, { wholeCheck: 'true' }), w.deps);
  assert.match(rowOf(r, 'pbin').merged, /bin\.dat is a binary file/);
  assert.match(rowOf(r, 'pdel').merged, /README\.md was deleted/);
  assert.match(rowOf(r, 'pbig').merged, /big\.txt is over 1 MiB/);
  assert.ok(r.rows.every((x) => x.status === 'not merged'));
  assert.equal(w.merges.length, 0);
  assert.equal(read(root, 'bin.dat'), null);
  assert.equal(read(root, 'big.txt'), null);
  assert.equal(read(root, 'README.md'), 'hi\n');
});

test('row 7 (SAB:team.worktree_cleanup): runOne throws => the team stops, the worktrees are still removed and prune ran', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ throw: true }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { wholeCheck: 'true' }), w.deps);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /the run broke/);
  assert.equal(w.merges.length, 0, 'a stopped team merges nothing');
  assert.equal(read(root, 'b.txt'), null);
  assert.ok(w.gitCalls.includes('worktree prune'));
  assert.ok(w.gitCalls.filter((c) => c.startsWith('worktree remove --force')).length >= 2);
  assert.equal(worktreeCount(root), 1);
  assert.deepEqual(leftUnder(home), []);
});

test('row 8b (SAB:team.retry_once): the retry also fails => failed, merged nothing, never a third attempt', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ writes: { 'a.txt': 'bad\n' } }, { writes: { 'a.txt': 'worse\n' } }, { writes: { 'a.txt': 'good\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { checks: { p1: 'grep -q good a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(w.calls.filter((c) => /^do p1/.test(c.prompt)).length, 2, 'one retry, never a third attempt');
  assert.equal(rowOf(r, 'p1').status, 'failed');
  assert.equal(existsSync(join(root, 'a.txt')), false, 'nothing of the failed piece reached the main folder');
  assert.notEqual(r.state, 'done');
  assert.deepEqual(leftUnder(home), []);
});

test('row 8: a judged check failure => one retry on another family in a FRESH worktree; it passes and is merged', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ writes: { 'a.txt': 'bad\n' } }, { writes: { 'a.txt': 'good\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2], { checks: { p1: 'grep -q good a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  assert.deepEqual(w.repicks, [['claude']]);
  const p1Calls = w.calls.filter((c) => /^do p1/.test(c.prompt));
  assert.deepEqual(p1Calls.map((c) => c.agent), ['claude', 'antigravity']);
  assert.notEqual(p1Calls[0].folder, p1Calls[1].folder, 'the retry runs in a fresh worktree');
  const p1 = rowOf(r, 'p1');
  assert.equal(p1.status, 'passed');
  assert.equal(p1.retried, true);
  assert.equal(p1.merged, true);
  assert.equal(read(root, 'a.txt'), 'good\n');
  assert.equal(r.state, 'done');
  assert.deepEqual(leftUnder(home), []);
});

test('row 9 (SAB:team.wave_cap): never more than maxRuns at once (2 with 3 pieces)', async () => {
  const { home, root } = makeRepo();
  const P3 = { id: 'p3', writes: ['c.txt'] };
  const w = fakeWorld(home, { maxRuns: 2, script: { p1: [{ writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }], p3: [{ writes: { 'c.txt': 'c\n' } }] } });
  const r = await runTeamParallel(job(root, [P1, P2, P3], { wholeCheck: 'true' }), w.deps);
  assert.equal(w.peak(), 2);
  assert.equal(w.calls.length, 3);
  assert.ok(r.rows.every((x) => x.merged === true));
});

test('row 10 (SAB:team.merge_one_key): a piece with 3 files is ONE merge request with 3 files, under its one key', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { script: { p1: [{ writes: { 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'src/c.js': 'c\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeamParallel(job(root, [{ id: 'p1', writes: ['src/'] }, P2], { wholeCheck: 'true' }), w.deps);
  assert.equal(w.merges.length, 2);
  const m1 = w.merges.filter((m) => m.key === mergeKeyOf(UUID, 'p1'));
  assert.equal(m1.length, 1);
  assert.deepEqual(m1[0].files.map((f) => f.path).sort(), ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.ok(m1[0].files.every((f) => f.baseSha256 === null));
  assert.equal(m1[0].cwd, root);
  assert.match(m1[0].key, /^tm1234abcd-p1$/);
  assert.ok(r.rows.every((x) => x.merged === true));
});

test('row 11: against the REAL /v1/team-merge route: the pieces land in the project and POST /v1/undo of the key puts one back', async (t) => {
  const hw = await harnessWorld();
  t.after(() => hw.stop());
  await hw.beat();
  const root = hw.project;
  git(root, ['init', '-q']);
  commitAll(root);
  const A0 = readFileSync(join(root, 'notes', 'a.md'), 'utf8');
  const merge = (body) => hw.req('POST', '/v1/team-merge', body);
  const w = fakeWorld(hw.userHome, { merge, script: { pa: [{ writes: { 'notes/a.md': 'Alpha, merged by the team.\n' } }], pn: [{ writes: { 'src/new.js': 'export const x = 1;\n' } }] } });
  const r = await runTeamParallel(job(root, [{ id: 'pa', writes: ['notes/a.md'] }, { id: 'pn', writes: ['src/new.js'] }], { wholeCheck: 'test -f src/new.js' }), w.deps);
  assert.equal(r.fallback, undefined, r.reason);
  assert.ok(r.rows.every((x) => x.merged === true), renderTeamTable(r));
  assert.equal(read(root, 'notes/a.md'), 'Alpha, merged by the team.\n');
  assert.equal(read(root, 'src/new.js'), 'export const x = 1;\n');
  const key = mergeKeyOf(UUID, 'pa');
  assert.equal(rowOf(r, 'pa').restorePoint, key);
  const undo = await hw.req('POST', '/v1/undo', { run: key });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(read(root, 'notes/a.md'), A0);
  assert.equal(read(root, 'src/new.js'), 'export const x = 1;\n', 'the other piece is its own key');
  assert.equal(hw.chainOk().ok, true);
  assert.deepEqual(leftUnder(hw.userHome), []);
});

// The normal AGENTS_BUSY wait (S3a's rule): 2, 4, 8, 16, 32 s, then the rest of the 2 minutes.
const NORMAL_WAIT = [2000, 4000, 8000, 16000, 32000, 58000];
const busyForever = () => Array.from({ length: 5000 }, () => ({ busy: true }));
const P3 = { id: 'p3', writes: ['c.txt'] };
const sum = (l) => l.reduce((a, b) => a + b, 0);

test('row 12a (SAB:team.stop_keeps_passed): piece 3 is busy until the wait runs out => pieces 1 and 2, which passed, are still merged; then the team stops', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { maxRuns: 3, script: { p1: [{ writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }], p3: busyForever() } });
  const r = await runTeamParallel(job(root, [P1, P2, P3], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt', p3: 'grep -q c c.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(r.state, 'stopped', renderTeamTable(r));
  assert.match(r.stoppedBecause, /waited \d+ s/);
  assert.deepEqual(w.sleeps.slice(-NORMAL_WAIT.length), NORMAL_WAIT, 'once no sibling runs, the normal 2-minute rule');
  for (const id of ['p1', 'p2']) {
    assert.equal(rowOf(r, id).status, 'passed', id);
    assert.equal(rowOf(r, id).merged, true, id);
    assert.equal(rowOf(r, id).restorePoint, mergeKeyOf(UUID, id));
  }
  assert.deepEqual(w.merges.map((m) => m.key), [mergeKeyOf(UUID, 'p1'), mergeKeyOf(UUID, 'p2')], 'one request each, in plan order');
  assert.equal(read(root, 'a.txt'), 'a\n');
  assert.equal(read(root, 'b.txt'), 'b\n');
  assert.equal(rowOf(r, 'p3').status, 'stopped');
  assert.equal(rowOf(r, 'p3').merged, false);
  assert.equal(read(root, 'c.txt'), null);
  assert.deepEqual(r.whole, { ran: false, passed: false });
  assert.deepEqual(leftUnder(home), []);
});

test('row 12b (SAB:team.busy_siblings): while pieces 1 and 2 still run, piece 3\'s busy wait has no 2-minute limit; after they end the normal rule applies', async () => {
  const { home, root } = makeRepo();
  let release;
  const gate = new Promise((done) => { release = done; });
  const w = fakeWorld(home, {
    maxRuns: 3,
    script: { p1: [{ writes: { 'a.txt': 'a\n' }, before: () => gate }], p2: [{ writes: { 'b.txt': 'b\n' }, before: () => gate }], p3: busyForever() },
  });
  let settled = false;
  const running = runTeamParallel(job(root, [P1, P2, P3], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  running.then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + 10_000;
  while (sum(w.sleeps) <= 130_000 && Date.now() < deadline) await delay(5);
  assert.ok(sum(w.sleeps) > 130_000, `piece 3 waited only ${sum(w.sleeps)} fake ms while its siblings ran`);
  assert.equal(settled, false);
  assert.ok(!w.lines.some((l) => /p3: stopped/.test(l)), 'piece 3 did not stop the team while its siblings ran');
  assert.ok(w.sleeps.every((ms) => ms <= 8000), 'each sleep while siblings run is at most 8 s');
  assert.deepEqual(w.sleeps.slice(0, 3), [2000, 4000, 8000]);
  release();
  const r = await running;
  assert.equal(r.state, 'stopped', renderTeamTable(r));
  assert.deepEqual(w.sleeps.slice(-NORMAL_WAIT.length), NORMAL_WAIT);
  assert.equal(rowOf(r, 'p1').merged, true);
  assert.equal(rowOf(r, 'p2').merged, true);
  assert.equal(rowOf(r, 'p3').status, 'stopped');
  assert.deepEqual(leftUnder(home), []);
});

test('row 12c: a run stop and then a merge answered `skipped` => that merge stops everything; the later passed piece is not merged', async () => {
  const { home, root } = makeRepo();
  const w = fakeWorld(home, { maxRuns: 3, skipFor: 'p1', script: { p1: [{ writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }], p3: busyForever() } });
  const r = await runTeamParallel(job(root, [P1, P2, P3], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /waited \d+ s.*then a merge could not be put back/);
  assert.equal(w.merges.length, 1, 'nothing further is merged after a merge stop');
  assert.equal(rowOf(r, 'p1').status, 'not merged');
  assert.equal(rowOf(r, 'p2').status, 'not merged');
  assert.match(rowOf(r, 'p2').merged, /the team stopped before its merge/);
  assert.equal(read(root, 'b.txt'), null);
});

test('row 13: a merge that gets status 0 or times out => "merge state unknown", its key as the restore point, and the team stops', async () => {
  for (const kind of ['status 0', 'thrown']) {
    const { home, root } = makeRepo();
    const merges = [];
    const merge = async (body) => {
      merges.push(body);
      if (kind === 'thrown') throw new Error('the request timed out');
      return { status: 0, body: {} };
    };
    const w = fakeWorld(home, { merge, script: { p1: [{ writes: { 'a.txt': 'a\n' } }], p2: [{ writes: { 'b.txt': 'b\n' } }] } });
    const r = await runTeamParallel(job(root, [P1, P2], { checks: { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
    const key = mergeKeyOf(UUID, 'p1');
    const p1 = rowOf(r, 'p1');
    assert.equal(r.state, 'stopped', kind);
    assert.equal(p1.status, MERGE_UNKNOWN_STATUS, kind);
    assert.notEqual(p1.status, 'not merged');
    assert.equal(p1.restorePoint, key, kind);
    assert.ok(p1.why.includes(`merge state unknown: check the files, then scarloop undo ${key}`), p1.why);
    assert.match(r.stoppedBecause, /merge state unknown/);
    assert.equal(merges.length, 1, kind);
    assert.match(rowOf(r, 'p2').merged, /the team stopped before its merge/);
    const table = renderTeamTable(r);
    assert.match(table, new RegExp(`\\np1  .* merge state unknown  scarloop undo ${key}\\n`), table);
    assert.deepEqual(leftUnder(home), []);
  }
});

test('row 14: git\'s own failure text reaches the reason (defaultTeamGit returns stderr)', () => {
  const { home, root } = makeRepo();
  const bad = defaultTeamGit(root, ['rev-parse', '--verify', 'no-such-ref']);
  assert.notEqual(bad.status, 0);
  assert.equal(typeof bad.stderr, 'string');
  assert.ok(bad.stderr.trim() !== '', 'stderr is kept');
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  // the first worktree's folder already exists and is not empty: `git worktree add` refuses
  const taken = join(worktreeRoot(home), UUID, '1-p1');
  mkdirSync(taken, { recursive: true });
  writeFileSync(join(taken, 'x.txt'), 'x\n');
  assert.throws(
    () => createWorktrees({ repoTop: root, runId: UUID, pieceIds: ['p1'], baseSha: head, homeDir: home, git: defaultTeamGit }),
    (err) => /git could not make a worktree for p1: .*already exists/.test(err.message),
  );
  assert.equal(worktreeCount(root), 1);
});
