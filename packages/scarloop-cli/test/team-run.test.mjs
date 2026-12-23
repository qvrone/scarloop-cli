import './temp-root.mjs';
// run rows: runTeam over a real temp git repository, with a scripted fake agent that really edits files and a fake
// /v1/undo that really puts them back. No harness, no agent, no model. Each row names the SAB marker it covers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRECHECK_PASSED_TEXT } from '../src/agent-route.mjs';
import { gitSnapshot, insideWrites, snapshotDiff } from '../src/team-git.mjs';
import { IGNORED_NOTE, PRUNE_NOTE, WAIT_TOTAL_MS, piecePrompt, renderTeamTable, runTeam } from '../src/team-run.mjs';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout;
}
function makeRepo() {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-run-')));
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'README.md'), 'hi\n');
  git(root, ['add', '.']);
  git(root, [...ID, 'commit', '-q', '-m', 'init']);
  return root;
}
const read = (root, p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null);
const refuse = (status, code, error = 'refused') => ({ refuse: { status, code, error } });

// script: {family: [steps]} or {any: (callNumber) => step}. A step: {writes: {path: content|null}, commit, result(base), refuse}.
// undo: 'real' (restores the copies), 'skipped' (restores but answers skipped), 'noop' (answers success, restores nothing).
function world(root, { script = {}, undo = 'real' } = {}) {
  const calls = []; const saved = new Map(); const sleeps = []; const repicks = []; const undos = []; const lines = []; const checksRun = [];
  let runs = 0;
  const runOne = async (plan) => {
    calls.push(plan);
    const steps = script[plan.agent] ?? script.any;
    const step = (typeof steps === 'function' ? steps(calls.length) : steps?.shift()) ?? {};
    if (step.refuse) {
      const { status, code, error } = step.refuse;
      return { status, code: status === 0 ? null : code, body: status === 0 ? null : { code, error }, started: [], text: '', interrupted: false };
    }
    runs += 1;
    const run = 'r-' + runs;
    const copies = [];
    for (const [p, content] of Object.entries(step.writes ?? {})) {
      const abs = join(root, p);
      copies.push({ p, before: existsSync(abs) ? readFileSync(abs) : null });
      if (content === null) rmSync(abs, { force: true });
      else { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, content); }
    }
    if (step.commit) { git(root, ['add', '-A']); git(root, [...ID, 'commit', '-q', '-m', 'agent']); }
    const files = Object.keys(step.writes ?? {});
    if (files.length) saved.set(run, copies);
    plan.onEvent?.({ type: 'started', agent: plan.agent, model: plan.model });
    const base = {
      status: 200, code: null, started: [{ agent: plan.agent, model: plan.model }], text: '', interrupted: false,
      body: {
        agent: plan.agent, model: plan.model, stopReason: 'end_turn', restorePoint: files.length ? { run, files } : null, unasked: [],
        permissions: { allowed: files.length, refused: 0, refusedBy: {} },
      },
    };
    return step.result ? step.result(base) : base;
  };
  const request = async (method, path, body) => {
    undos.push(body);
    if (method !== 'POST' || path !== '/v1/undo') return { status: 404, body: { error: 'not found' } };
    if (typeof undo === 'function') return undo(body, saved);
    const copies = saved.get(body.run) ?? [];
    if (undo !== 'noop') {
      for (const c of copies) {
        const abs = join(root, c.p);
        if (c.before === null) rmSync(abs, { force: true }); else writeFileSync(abs, c.before);
      }
    }
    const skipped = undo === 'skipped' ? [{ path: copies[0]?.p ?? 'x', why: 'changed since the run' }] : [];
    return { status: 200, body: { outcome: 'success', value: { run: body.run, restored: [], removed: [], skipped, undoOf: 'u-1' } } };
  };
  const runCheck = (cmd, cwd) => {
    checksRun.push(cmd);
    const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' });
    return { exitCode: typeof r.status === 'number' ? r.status : 1, timedOut: false, tail: '' };
  };
  const repick = (piece, { exclude }) => {
    repicks.push(exclude);
    const f = ['claude', 'antigravity'].find((x) => !exclude.includes(x));
    return f ? { family: f, model: f + '-m' } : null;
  };
  const deps = {
    runOne, runCheck, request, repick, snapshot: (f) => gitSnapshot(f), diff: snapshotDiff,
    sleep: async (ms) => { sleeps.push(ms); }, now: () => new Date('2026-11-26T10:00:00Z'), print: (t) => lines.push(t), badge: (n) => '[' + n + ']',
  };
  return { deps, calls, sleeps, repicks, undos, lines, checksRun };
}

function job(root, pieces, { checks = {}, wholeCheck = null, assigned = {} } = {}) {
  return {
    folder: root, goal: 'the goal',
    pieces: pieces.map((p) => ({ size: 'medium', after: [], ...p })),
    waves: pieces.map((p) => [p.id]),
    assigned: new Map(pieces.map((p) => [p.id, assigned[p.id] ?? { family: 'claude', model: 'claude-m' }])),
    checks, wholeCheck,
  };
}
const A = { id: 'p1', do: 'make a', writes: ['a.txt'] };
const B = { id: 'p2', do: 'make b', writes: ['b.txt'] };
const AB_CHECKS = { p1: 'grep -q a a.txt', p2: 'grep -q b b.txt' };
const rowOf = (r, id) => r.rows.find((x) => x.id === id);

test('row 1: two disjoint pieces whose checks pass => done; both files exist; the whole check ran', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n' } }, { writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS, wholeCheck: 'test -f a.txt && test -f b.txt' }), w.deps);
  assert.equal(r.state, 'done');
  assert.deepEqual(r.rows.map((x) => x.status), ['passed', 'passed']);
  assert.equal(read(root, 'a.txt'), 'a\n');
  assert.equal(read(root, 'b.txt'), 'b\n');
  assert.deepEqual(r.whole, { ran: true, passed: true });
  assert.equal(w.calls[0].confine, true);
  assert.equal(w.calls[0].mode, 'auto');
  assert.match(w.calls[0].prompt, /make a/);
  assert.match(w.calls[0].prompt, /a\.txt/);
  assert.doesNotMatch(w.calls[0].prompt, /make b|b\.txt/);
  assert.deepEqual(rowOf(r, 'p1').changed, ['a.txt']);
  assert.equal(rowOf(r, 'p1').restorePoint, 'r-1');
  const t = renderTeamTable(r);
  assert.match(t, /\ndone$/);
  assert.ok(t.includes(IGNORED_NOTE) && t.includes(PRUNE_NOTE));
});

test('row 2 (SAB:team.outside_writes): a write outside the piece\'s writes fails it, it is put back, the team continues; partly', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n', 'README.md': 'changed\n' } }, { writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS, wholeCheck: 'true' }), w.deps);
  const p1 = rowOf(r, 'p1');
  assert.equal(p1.status, 'failed');
  assert.match(p1.why, /wrote outside its part: README\.md/);
  assert.equal(p1.putBack, true);
  assert.equal(read(root, 'README.md'), 'hi\n');
  assert.equal(read(root, 'a.txt'), null);
  assert.equal(rowOf(r, 'p2').status, 'passed');
  assert.equal(r.state, 'partly');
  assert.deepEqual(w.repicks, [], 'a stray write is never retried');
  assert.match(renderTeamTable(r), /partly done: 1 of 2$/);
});

test('row 3 (SAB:team.unasked): a run with unasked entries fails and the team STOPS; later pieces are not run', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n' }, result: (b) => ({ ...b, body: { ...b.body, unasked: [{ tool: 'fs.write' }] } }) }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS, wholeCheck: 'true' }), w.deps);
  assert.equal(rowOf(r, 'p1').status, 'failed');
  assert.match(rowOf(r, 'p1').why, /changed things without asking/);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /nobody can vouch for/);
  assert.equal(rowOf(r, 'p2').status, 'not run');
  assert.equal(w.calls.length, 1);
  assert.deepEqual(r.whole, { ran: false, passed: false });
});

test('row 4a (SAB:team.restore_stops): the undo answers skipped => the team STOPS', async () => {
  const root = makeRepo();
  const w = world(root, { undo: 'skipped', script: { claude: [{ writes: { 'a.txt': 'a\n', 'README.md': 'x\n' } }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS }), w.deps);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /skipped/);
  assert.equal(rowOf(r, 'p1').status, 'failed');
  assert.equal(rowOf(r, 'p2').status, 'not run');
  assert.equal(w.calls.length, 1);
});

test('row 4b (SAB:team.verify_after_restore): the undo "succeeds" but the tree differs from snapshot A => the team STOPS', async () => {
  const root = makeRepo();
  const w = world(root, { undo: 'noop', script: { claude: [{ writes: { 'a.txt': 'a\n', 'README.md': 'x\n' } }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS }), w.deps);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /still differ/);
  assert.match(rowOf(r, 'p1').why, /files left changed/);
  assert.equal(rowOf(r, 'p2').status, 'not run');
});

test('row 5 (SAB:team.head_moved): the fake agent makes a git commit => failed (committed) and the team STOPS', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n' }, commit: true }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS }), w.deps);
  assert.equal(rowOf(r, 'p1').status, 'failed');
  assert.match(rowOf(r, 'p1').why, /committed: team pieces never commit/);
  assert.equal(r.state, 'stopped');
  assert.equal(rowOf(r, 'p2').status, 'not run');
  assert.deepEqual(w.undos, [], 'a commit is not put back by an undo');
});

test('row 6a (SAB:team.busy_wait): AGENTS_BUSY twice then ok => waits 2 s, 4 s, then the piece runs; never a failure', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [refuse(409, 'AGENTS_BUSY'), refuse(409, 'AGENTS_BUSY'), { writes: { 'a.txt': 'a\n' } }] } });
  const r = await runTeam(job(root, [A], { checks: AB_CHECKS, wholeCheck: 'true' }), w.deps);
  assert.deepEqual(w.sleeps, [2000, 4000]);
  assert.equal(w.calls.length, 3);
  assert.equal(rowOf(r, 'p1').status, 'passed');
  assert.equal(r.state, 'done');
});

test('row 6b (SAB:team.busy_wait, SAB:team.stop_codes): AGENTS_BUSY forever => stops after 2 minutes of waiting with that reason', async () => {
  const root = makeRepo();
  const w = world(root, { script: { any: () => refuse(409, 'AGENTS_BUSY') } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS }), w.deps);
  assert.equal(w.sleeps.reduce((a, b) => a + b, 0), WAIT_TOTAL_MS);
  assert.equal(WAIT_TOTAL_MS, 120_000);
  assert.equal(r.state, 'stopped');
  assert.match(r.stoppedBecause, /agents are already running/);
  assert.equal(rowOf(r, 'p1').status, 'stopped');
  assert.equal(rowOf(r, 'p2').status, 'not run');
});

for (const [name, step, re] of [
  ['SIGNIN_STALE', refuse(409, 'SIGNIN_STALE'), /sign in again/],
  ['status 0', refuse(0, null), /harness is not running/],
  ['OWN_MODEL', refuse(409, 'OWN_MODEL', 'refused: deepseek-x is a Scarloop model'), /Scarloop model/],
]) {
  test(`row 6c (SAB:team.stop_codes): ${name} => the team stops at once; no wait, no retry, the piece is not failed`, async () => {
    const root = makeRepo();
    const w = world(root, { script: { claude: [step] } });
    const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS }), w.deps);
    assert.equal(r.state, 'stopped');
    assert.match(r.stoppedBecause, re);
    assert.equal(rowOf(r, 'p1').status, 'stopped');
    assert.notEqual(rowOf(r, 'p1').status, 'failed');
    assert.deepEqual(w.sleeps, []);
    assert.deepEqual(w.repicks, []);
    assert.equal(w.calls.length, 1);
    assert.equal(rowOf(r, 'p2').status, 'not run');
  });
}

test('row 7a (SAB:team.retry_judged_only): a judged check failure => ONE retry on another family; the second passes', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'bad\n' } }], antigravity: [{ writes: { 'a.txt': 'good\n' } }] } });
  const r = await runTeam(job(root, [A], { checks: { p1: 'grep -q good a.txt' }, wholeCheck: 'true' }), w.deps);
  assert.deepEqual(w.repicks, [['claude']]);
  assert.deepEqual(w.calls.map((c) => c.agent), ['claude', 'antigravity']);
  const p1 = rowOf(r, 'p1');
  assert.equal(p1.status, 'passed');
  assert.equal(p1.retried, true);
  assert.equal(p1.agent, 'antigravity');
  assert.equal(read(root, 'a.txt'), 'good\n');
  assert.equal(r.state, 'done');
});

test('row 7b (SAB:team.retry_once): the retry also fails => failed, never a third attempt; the file is put back', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'bad\n' } }, { writes: { 'a.txt': 'bad\n' } }], antigravity: [{ writes: { 'a.txt': 'bad\n' } }, { writes: { 'a.txt': 'bad\n' } }] } });
  const r = await runTeam(job(root, [A], { checks: { p1: 'grep -q good a.txt' } }), w.deps);
  assert.equal(w.calls.length, 2);
  assert.equal(w.repicks.length, 1);
  assert.equal(rowOf(r, 'p1').status, 'failed');
  assert.equal(rowOf(r, 'p1').retried, true);
  assert.equal(read(root, 'a.txt'), null);
  assert.equal(r.state, 'partly');
});

test('row 7c: an interrupted run is a stop, not a judged failure => no retry', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'bad\n' }, result: (b) => ({ ...b, interrupted: true }) }] } });
  const r = await runTeam(job(root, [A], { checks: { p1: 'grep -q good a.txt' } }), w.deps);
  assert.equal(r.state, 'stopped');
  assert.deepEqual(w.repicks, []);
  assert.equal(rowOf(r, 'p1').status, 'stopped');
});

test('row 7d (SAB:team.refused_by_row, SAB:team.retry_judged_only): refusedBy edit_outside_run => failed, put back, NOT retried', async () => {
  const root = makeRepo();
  const w = world(root, {
    script: { claude: [{ writes: { 'a.txt': 'good\n' }, result: (b) => ({ ...b, body: { ...b.body, permissions: { allowed: 1, refused: 1, refusedBy: { edit_outside_run: 1 } } } }) }] },
  });
  const r = await runTeam(job(root, [A], { checks: { p1: 'grep -q good a.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(rowOf(r, 'p1').status, 'failed');
  assert.match(rowOf(r, 'p1').why, /tried to edit outside the folder/);
  assert.deepEqual(w.repicks, []);
  assert.equal(read(root, 'a.txt'), null);
  assert.equal(r.state, 'partly');
});

test('row 7e (SAB:team.refused_by_row): refusedBy auto_rest (a refused command) and a passing check => PASSED', async () => {
  const root = makeRepo();
  const w = world(root, {
    script: { claude: [{ writes: { 'a.txt': 'good\n' }, result: (b) => ({ ...b, body: { ...b.body, permissions: { allowed: 1, refused: 2, refusedBy: { auto_rest: 2 } } } }) }] },
  });
  const r = await runTeam(job(root, [A], { checks: { p1: 'grep -q good a.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(rowOf(r, 'p1').status, 'passed');
  assert.equal(r.state, 'done');
});

test('row 8a (SAB:team.never_done_unchecked): a piece with no check is unchecked and the goal is never done', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n' } }, { writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeam(job(root, [A, B], { checks: { p2: 'grep -q b b.txt' }, wholeCheck: 'true' }), w.deps);
  assert.equal(rowOf(r, 'p1').status, 'unchecked');
  assert.equal(rowOf(r, 'p2').status, 'passed');
  assert.deepEqual(r.whole, { ran: true, passed: true });
  assert.equal(r.state, 'partly');
  assert.match(renderTeamTable(r), /partly done: 1 of 2$/);
});

test('row 8b: a check that already passes before the piece => unchecked with the precheck text', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n' } }] } });
  const r = await runTeam(job(root, [A], { checks: { p1: 'test -f README.md' }, wholeCheck: 'true' }), w.deps);
  assert.equal(rowOf(r, 'p1').status, 'unchecked');
  assert.equal(rowOf(r, 'p1').why, PRECHECK_PASSED_TEXT);
  assert.equal(w.calls.length, 1, 'the piece still runs');
  assert.equal(r.state, 'partly');
});

test('row 9: the whole-goal check fails => partly done', async () => {
  const root = makeRepo();
  const w = world(root, { script: { claude: [{ writes: { 'a.txt': 'a\n' } }, { writes: { 'b.txt': 'b\n' } }] } });
  const r = await runTeam(job(root, [A, B], { checks: AB_CHECKS, wholeCheck: 'false' }), w.deps);
  assert.deepEqual(r.rows.map((x) => x.status), ['passed', 'passed']);
  assert.deepEqual(r.whole, { ran: true, passed: false });
  assert.equal(r.state, 'partly');
  const t = renderTeamTable(r, { badge: (n) => '<' + n + '>' });
  assert.match(t, /whole-goal check: failed/);
  assert.match(t, /p1  <claude> claude claude-m  a\.txt  grep -q a a\.txt  passed  scarloop undo r-1/);
  assert.match(t, /partly done: 2 of 2$/);
});

test('team-git: insideWrites folds case, honours folders and the fallback "."', () => {
  assert.equal(insideWrites('src/a.js', ['src/a.js']), true);
  assert.equal(insideWrites('SRC/A.js', ['src/a.js']), true);
  assert.equal(insideWrites('src/deep/a.js', ['src/']), true);
  assert.equal(insideWrites('src/deep/a.js', ['src']), true);
  assert.equal(insideWrites('srcx/a.js', ['src']), false);
  assert.equal(insideWrites('README.md', ['src/a.js']), false);
  assert.equal(insideWrites('anything/at/all', ['.']), true);
  assert.match(piecePrompt({ do: 'x', writes: ['.'] }), /any file inside this folder/);
});

test('team-git: a subfolder team sees outside paths apart; not a repo or no commit is refused with a plain reason', () => {
  const root = makeRepo();
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'sub', 'k.txt'), 'k\n');
  git(root, ['add', '.']);
  git(root, [...ID, 'commit', '-q', '-m', 'sub']);
  const sub = join(root, 'sub');
  const a = gitSnapshot(sub);
  writeFileSync(join(root, 'x.txt'), 'x\n');
  writeFileSync(join(sub, 'y.txt'), 'y\n');
  writeFileSync(join(sub, 'k.txt'), 'changed\n');
  const d = snapshotDiff(a, gitSnapshot(sub));
  assert.equal(d.headMoved, false);
  assert.deepEqual(d.changed, ['k.txt', 'y.txt']);
  assert.deepEqual(d.outside, ['x.txt']);
  // a content change of an already listed file is seen by its hash
  const b = gitSnapshot(sub);
  writeFileSync(join(sub, 'y.txt'), 'y2\n');
  assert.deepEqual(snapshotDiff(b, gitSnapshot(sub)).changed, ['y.txt']);

  const plainDir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-nogit-')));
  assert.throws(() => gitSnapshot(plainDir), /git repository/);
  const empty = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-nocommit-')));
  git(empty, ['init', '-q']);
  assert.throws(() => gitSnapshot(empty), /at least one commit/);
});
