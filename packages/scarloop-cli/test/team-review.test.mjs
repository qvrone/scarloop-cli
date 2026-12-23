import './temp-root.mjs';
// The review piece's RUN, CLI side, driven only by fakes (a fake runner, a fake harness): no real agent is ever
// called, and the real path stays closed until the fence exists (S5b-2b).
//   - the review pieces are APPENDED to waves[0] after checkPlan, one per review member, no `after`; checkPlan is unchanged
//   - the host builds the prompt: the task, the files the edit pieces will write (regular text files inside the folder, not
//     secret paths), "answer in text only"; the whole prompt stays under 19,000 characters, at most 12 files, files that do
//     not fit are named "not included"; with no reviewable file it is the plan review (reviewedWhat 'plan')
//   - in the serial engine the prompt is built BEFORE the first piece runs (the files as they were before the edits)
//   - mode read, confine true for a review piece; a result, never a stop (I31); a team stop code still stops the team
//   - finishTeam counts edit pieces only; the parallel merge skips a review piece
//   - the real path is closed: a review member on a real run stops before anything runs: the FENCE and the storage.
//   - /v1/acp-runs refuses `review: true` unless the mode is read and builder is false; the row review_no_looks denies read, search
//     and fetch; a Claude review session asks Read, Grep, Glob and LS (REVIEW_SESSION_META); the unasked-read list; gate.read refuses
//     in a review run; the answer is withheld if any read came unasked (and if the harness did not confirm the fence)
//   - I18b: a fake Claude reviewer runs through the REAL session options (test/fixtures/fake-acp-agent.mjs `claudeTool`), each layer
import test from 'node:test';
import { FRESH_SETTINGS } from './team-settings-fake.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultTeamGit, gitSnapshot, snapshotDiff } from '../src/team-git.mjs';
import { checkPlan } from '../src/team-plan.mjs';
import { TEAM_EXIT, teamCommand } from '../src/team-command.mjs';
import * as client from '../src/acp-client.mjs';
import { acpRunOnce } from '../src/acp-command.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { createTeamReporter } from '../src/team-report.mjs';
import { attemptReview, runTeam } from '../src/team-run.mjs';
import { fakeAgent, setupHarness } from './acp-codes-helpers.mjs';
import { runTeamParallel } from '../src/team-parallel.mjs';
import { assignMembers, parseMembers } from '../src/team-members.mjs';
import {
  MAX_REVIEW_FILES, MAX_REVIEW_PROMPT_CHARS, MAX_REVIEW_TEXT, REVIEW_CLOSED_TEXT, REVIEW_FENCED, appendReviewPieces, buildReviewPrompt, modeOfPiece, reviewOpen,
} from '../src/team-review.mjs';

const GATE_WORDS = 'review pieces are not fenced yet; they open in the next slice'; // the words, written out here
const AGY = 'gemini-4-hydrogen-low';
const NOW = new Date('2026-12-08T10:00:00Z');
const now = () => NOW;
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const members = (text) => { const r = parseMembers(text); assert.ok(r.ok, JSON.stringify(r)); return r.members; };
const MS = members(`claude:opus,antigravity:${AGY}:review`);

/** A temp git repo (inside a temp home: the parallel engine's worktrees go under it) holding `files` {path: text}. */
function makeRepo(files = {}) {
  const home = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-rev-')));
  const root = join(home, 'proj');
  mkdirSync(root);
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'README.md'), 'hi\n');
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); }
  git(root, ['add', '-A']);
  git(root, [...ID, 'commit', '-q', '-m', 'init']);
  return { home, root };
}
const P = (id, writes, over = {}) => ({ id, do: 'do ' + id, writes, size: 'medium', after: [], ...over });

/** The job for the engines: the edit pieces plus the review pieces appendReviewPieces adds (waves overridable). */
function jobOf(root, edit, { ms = MS, order = null, wholeCheck = 'true', checks = null } = {}) {
  const a = assignMembers(edit, ms);
  assert.ok(a.ok, JSON.stringify(a));
  const ap = appendReviewPieces({ pieces: edit, waves: [edit.map((p) => p.id)] }, ms);
  const assigned = new Map([...a.assigned, ...ap.assigned]);
  // a check that fails before the piece and passes after it (a check that already passes makes the piece unchecked)
  const ck = checks ?? Object.fromEntries(edit.map((p) => [p.id, `grep -q good ${p.writes.at(-1)}`]));
  return { job: { folder: root, goal: 'make the thing', pieces: ap.pieces, waves: order ?? ap.waves, assigned, checks: ck, wholeCheck }, ap };
}

/** A reply of the fake harness for a review run (what acpRunOnce returns). */
const reply = (text, { refusedBy = {}, code = null, status = 200, model = AGY } = {}) => ({
  status, code, started: [{ agent: 'antigravity', model }], text, interrupted: false,
  body: status === 200
    ? { agent: 'antigravity', model, stopReason: 'end_turn', restorePoint: null, unasked: [], review: true, unaskedReads: [], permissions: { allowed: 0, refused: Object.values(refusedBy).reduce((x, y) => x + y, 0), refusedBy } }
    : { error: 'the harness refused the run', code },
});

/** Engine deps. An edit piece writes the LAST path of its `writes` ("good\n"); a review piece (mode read) gets `onReview(plan)`. */
function world(home, { onReview = () => reply('looks fine'), runCheck = (cmd, cwd) => { const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' }); return { exitCode: typeof r.status === 'number' ? r.status : 1, timedOut: false, tail: '' }; }, mergeCalls = null } = {}) {
  const plans = []; const lines = []; const saved = new Map(); let runs = 0;
  const runOne = async (plan) => {
    plans.push({ agent: plan.agent, model: plan.model, mode: plan.mode, confine: plan.confine, review: plan.review === true, folder: plan.folder, prompt: plan.prompt });
    if (plan.prompt.length > 20_000) { const e = new Error('the task is over 20000 characters'); e.acpCode = 'TASK_TOO_LONG'; throw e; } // acpRunOnce's own guard
    plan.onEvent?.({ type: 'started', agent: plan.agent, model: plan.model });
    if (plan.mode === 'read') return onReview(plan);
    runs += 1;
    const list = /only these paths \(relative to this folder\): (.+?)\. Do not change/.exec(plan.prompt)?.[1]?.split(', ') ?? ['a.txt'];
    const abs = join(plan.folder, list.at(-1));
    mkdirSync(dirname(abs), { recursive: true });
    saved.set('r-' + runs, { abs, before: existsSync(abs) ? readFileSync(abs) : null });
    writeFileSync(abs, 'good\n');
    return { status: 200, code: null, started: [{ agent: plan.agent, model: plan.model }], text: '', interrupted: false,
      body: { agent: plan.agent, model: plan.model, stopReason: 'end_turn', restorePoint: { run: 'r-' + runs, files: [list.at(-1)] }, unasked: [], permissions: { allowed: 1, refused: 0, refusedBy: {} } } };
  };
  const deps = {
    runOne, runCheck, request: async (_m, path, body) => { // /v1/undo really puts the file back
      const x = path === '/v1/undo' ? saved.get(body.run) : null;
      if (x) { if (x.before === null) rmSync(x.abs, { force: true }); else writeFileSync(x.abs, x.before); }
      return { status: 200, body: { value: { run: body?.run, restored: [], removed: [], skipped: [] } } };
    }, snapshot: (f) => gitSnapshot(f), diff: snapshotDiff,
    repick: async () => null, sleep: async () => {}, now, print: (t) => lines.push(t), badge: (n) => '[' + n + ']',
    homeDir: home, uuid: () => '1234abcd-aaaa-4bbb-8ccc-1234567890ab', git: defaultTeamGit,
    mergeRequest: async (b) => {
      mergeCalls?.push(b);
      for (const f of b.files) { mkdirSync(dirname(join(b.cwd, f.path)), { recursive: true }); writeFileSync(join(b.cwd, f.path), f.content); }
      return { status: 200, body: { key: b.key, merged: b.files.map((f) => f.path), failed: null, restored: false, skipped: [] } };
    },
  };
  return { deps, plans, lines };
}
const reviewPlans = (w) => w.plans.filter((p) => p.mode === 'read');
const rowOf = (r, id) => r.rows.find((x) => x.id === id);

// ─── the pieces: appended after checkPlan ───────────────────────────────────────────────────────────

test('T11b-1 TP:198 is unchanged: checkPlan still refuses a piece with no writes (a review one too); the CLI appends review pieces after it', () => {
  const bad = checkPlan({ v: 1, pieces: [{ id: 'r1', do: 'review it', writes: [], kind: 'review', after: [] }] }, { folder: tmpdir() });
  assert.equal(bad.ok, false);
  assert.match((bad.errors ?? []).join('\n'), /writes must name at least one path/);
  const edit = [P('p1', ['a.txt']), P('p2', ['b.txt'], { after: ['p1'] })];
  const ms = members(`claude:opus,antigravity:${AGY}:review,antigravity:gemini-4-neon-low:review`);
  const ap = appendReviewPieces({ pieces: edit, waves: [['p1'], ['p2']] }, ms);
  const reviews = ap.pieces.filter((p) => p.kind === 'review');
  assert.equal(reviews.length, 2, 'one review piece per review member');
  assert.deepEqual(ap.pieces.slice(0, 2), edit, 'the edit pieces are untouched');
  assert.deepEqual(ap.waves[0], ['p1', ...reviews.map((p) => p.id)], 'the review pieces join wave 1, after the edit pieces of it');
  assert.deepEqual(ap.waves[1], ['p2']);
  for (const r of reviews) { assert.deepEqual(r.after, [], 'no after'); assert.deepEqual(r.writes, []); }
  assert.deepEqual(reviews.map((r) => ap.assigned.get(r.id)), [{ family: 'antigravity', model: AGY, member: 1 }, { family: 'antigravity', model: 'gemini-4-neon-low', member: 2 }]);
  assert.equal(new Set(ap.pieces.map((p) => p.id)).size, ap.pieces.length, 'every id is its own');
  assert.equal(appendReviewPieces({ pieces: edit, waves: [['p1'], ['p2']] }, members('claude:opus')).pieces.length, 2, 'no review member, no review piece');
});

test('T11b-2 mode is a function of the piece kind: a review piece reads (mode read, confine true), an edit piece is auto', async () => {
  assert.equal(modeOfPiece({ kind: 'review' }), 'read');
  assert.equal(modeOfPiece({ id: 'p1' }), 'auto');
  const { home, root } = makeRepo({ 'a.txt': 'old\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])]);
  const w = world(home);
  await runTeam(job, w.deps);
  const rv = reviewPlans(w);
  assert.equal(rv.length, 1);
  assert.equal(rv[0].mode, 'read');
  assert.equal(rv[0].confine, true);
  assert.equal(rv[0].folder, root);
  assert.deepEqual(w.plans.filter((p) => p.mode !== 'read').map((p) => p.mode), ['auto']);
});

// ─── the prompt ─────────────────────────────────────────────────────────────────────────────────────

test('T11b-3 a 60 KB fixture: the whole prompt stays under 19,000 characters, the files that do not fit are named, and nobody is stopped', async () => {
  const names = ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js', 'f6.js'];
  const { home, root } = makeRepo(Object.fromEntries(names.map((n, i) => [n, `// ${n}\n` + String.fromCharCode(97 + i).repeat(10_000)])));
  const { job } = jobOf(root, [P('p1', [...names, 'out.txt'])]);
  const w = world(home);
  const r = await runTeam(job, w.deps);
  const rv = reviewPlans(w);
  assert.equal(rv.length, 1, 'the review run was sent (acpRunOnce would have thrown TASK_TOO_LONG over 20,000)');
  assert.ok(rv[0].prompt.length <= MAX_REVIEW_PROMPT_CHARS, `the prompt is ${rv[0].prompt.length} characters`);
  assert.equal(MAX_REVIEW_PROMPT_CHARS, 19_000);
  const notIncluded = /not included[^\n]*/i.exec(rv[0].prompt)?.[0] ?? '';
  const inText = names.filter((n) => rv[0].prompt.includes(`// ${n}\n`));
  assert.ok(inText.length >= 1 && inText.length < names.length, `some files fit, some do not (${inText.join(',')})`);
  for (const n of names.filter((x) => !inText.includes(x))) assert.ok(notIncluded.includes(n), `${n} is named "not included": ${notIncluded}`);
  assert.equal(r.state, 'done', 'the team was not stopped: ' + JSON.stringify([r.state, r.stoppedBecause]));
  assert.equal(rowOf(r, 'review-1').status, 'reviewed');
});

test('T11b-4 at most 12 files: the others are named "not included"', () => {
  const files = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`s${String(i + 1).padStart(2, '0')}.txt`, `body ${i + 1}\n`]));
  const { root } = makeRepo(files);
  const b = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', Object.keys(files))], reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.equal(MAX_REVIEW_FILES, 12);
  assert.equal(b.included.length, 12);
  assert.deepEqual(b.notIncluded, ['s13.txt', 's14.txt', 's15.txt']);
  assert.equal(b.reviewedWhat, 'files');
  assert.match(b.prompt, /not included[^\n]*s13\.txt[^\n]*s14\.txt[^\n]*s15\.txt/i);
  assert.ok(b.prompt.length <= MAX_REVIEW_PROMPT_CHARS);
});

test('T11b-5 only regular text files inside the folder, not secret paths, go into the prompt', () => {
  const { root } = makeRepo({ 'ok.txt': 'fine text\n', '.env': 'TOKEN=abc123secret\n', 'dir/x.txt': 'inner\n', 'bin.dat': 'a\u0000b' });
  writeFileSync(join(dirname(root), 'outside.txt'), 'outside secret\n');
  symlinkSync(join(dirname(root), 'outside.txt'), join(root, 'link.txt'));
  const writes = ['ok.txt', '.env', 'dir', 'bin.dat', 'link.txt', '../outside.txt', 'missing.txt', 'sub/new.txt', '/etc/hosts'];
  const b = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', writes)], reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.deepEqual(b.included, ['ok.txt']);
  assert.match(b.prompt, /fine text/);
  for (const bad of ['abc123secret', 'outside secret', 'inner', '127.0.0.1']) assert.ok(!b.prompt.includes(bad), `${bad} is not in the prompt`);
  assert.match(b.prompt, /answer in text only/i);
});

// The file-read guards: each file below holds a text only its guard keeps out of the prompt.
const FAKE_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP'; // an AWS access key id shape, built in two parts so no scanner flags this file
const GUARD_FILES = {
  'ok.txt': 'plain text stays\n',
  '.ENV': 'UPPERENV=hunter2upper\n',
  ID_RSA: 'UPPERIDRSA hunter2key\n',
  'x.PEM': 'UPPERPEM hunter2pem\n',
  '.aws/credentials': 'AWSCREDSFILE hunter2aws\n',
  'sub/.npmrc': 'NPMRCFILE hunter2npm\n',
  'keys.txt': `aws_access_key_id = ${FAKE_KEY}\nSECRETTEXTFILE\n`,
};
function guardPrompt(extra = () => {}) {
  const { root } = makeRepo(GUARD_FILES);
  extra(root);
  const writes = [...Object.keys(GUARD_FILES), 'hard.txt', 'link.txt', '../outside.txt', '/etc/hosts', 'dir'];
  mkdirSync(join(root, 'dir'), { recursive: true });
  return buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', writes)], reviewPiece: { id: 'review-1', kind: 'review' } });
}

test('T11b-16 secret path: .ENV, ID_RSA, x.PEM, .aws/credentials and .npmrc never reach the prompt (macOS is case-insensitive)', () => {
  const b = guardPrompt();
  for (const bad of ['hunter2upper', 'UPPERIDRSA', 'UPPERPEM', 'AWSCREDSFILE', 'NPMRCFILE']) assert.ok(!b.prompt.includes(bad), `${bad} is not in the prompt`);
  for (const name of ['.ENV', 'ID_RSA', 'x.PEM', '.aws/credentials', 'sub/.npmrc']) assert.ok(!b.included.includes(name), `${name} not included`);
});

test('T11b-17 a hard link to a file outside the folder is refused (lstat says regular, realpath stays inside)', () => {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'team-rev-out-'));
  const outside = join(scratch, 'outside-secret.txt');
  writeFileSync(outside, 'HARDLINKOUTSIDE text\n');
  const b = guardPrompt((root) => linkSync(outside, join(root, 'hard.txt')));
  assert.ok(!b.prompt.includes('HARDLINKOUTSIDE'));
  assert.ok(!b.included.includes('hard.txt'));
  rmSync(scratch, { recursive: true, force: true });
});

test('T11b-18 secret-looking text: the WHOLE file is withheld (not masked in part) and named under "not included" with the reason', () => {
  const b = guardPrompt();
  assert.ok(!b.prompt.includes(FAKE_KEY));
  assert.ok(!b.prompt.includes('SECRETTEXTFILE'), 'no part of the file is shown');
  assert.ok(!b.included.includes('keys.txt'));
  assert.ok(b.notIncluded.includes('keys.txt'));
  assert.match(b.prompt, /Not included \(secret-looking text\): keys\.txt/);
});

test('T11b-19 the guards do not refuse everything: a plain file next to them is still included', () => {
  const b = guardPrompt();
  assert.deepEqual(b.included, ['ok.txt']);
  assert.match(b.prompt, /plain text stays/);
  assert.equal(b.reviewedWhat, 'files');
});

test('T11b-20 a leaf link is never followed, even to a file inside the folder', () => {
  const { root } = makeRepo({ 'real.txt': 'REALTEXT inside\n' });
  symlinkSync(join(root, 'real.txt'), join(root, 'alias.txt'));
  const b = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', ['alias.txt'])], reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.deepEqual(b.included, []);
  assert.ok(!b.prompt.includes('REALTEXT'));
});

test('T11b-21 a pipe (not a regular file) is not read: its text never reaches the prompt and the build does not hang', async () => {
  const { root } = makeRepo({});
  const fifo = join(root, 'pipe.txt');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const writer = spawn('sh', ['-c', 'printf FIFOTEXT > "$1"', 'sh', fifo], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 400)); // the writer is waiting on the pipe, so a read of it would return FIFOTEXT
  try {
    const b = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', ['pipe.txt'])], reviewPiece: { id: 'review-1', kind: 'review' } });
    assert.deepEqual(b.included, []);
    assert.ok(!b.prompt.includes('FIFOTEXT'));
  } finally {
    writer.kill();
  }
});

test('T11b-22 a path through a folder link that leads out of the folder is refused (the file itself is regular)', () => {
  const { root } = makeRepo({});
  const outDir = mkdtempSync(join(realpathSync(tmpdir()), 'team-rev-dir-'));
  writeFileSync(join(outDir, 'f.txt'), 'DIRLINKOUTSIDE\n');
  symlinkSync(outDir, join(root, 'lnk'));
  const b = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', ['lnk/f.txt'])], reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.deepEqual(b.included, []);
  assert.ok(!b.prompt.includes('DIRLINKOUTSIDE'));
  rmSync(outDir, { recursive: true, force: true });
});

test('T11b-23 an absolute path is refused even when it names a file inside the folder; the same file by its relative name is shown', () => {
  const { root } = makeRepo({ 'in.txt': 'INSIDEABS text\n' });
  const bad = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', [join(root, 'in.txt')])], reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.deepEqual(bad.included, []);
  assert.ok(!bad.prompt.includes('INSIDEABS'));
  const good = buildReviewPrompt({ folder: root, goal: 'g', pieces: [P('p1', ['in.txt'])], reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.deepEqual(good.included, ['in.txt']);
});

test('T11b-6 no reviewable file (every edit piece only creates files): the prompt is the plan review, reviewedWhat "plan"', async () => {
  const { home, root } = makeRepo();
  const edit = [P('p1', ['new1.txt'], { do: 'create the first thing' }), P('p2', ['dir/new2.txt'], { do: 'create the second thing' })];
  const b = buildReviewPrompt({ folder: root, goal: 'make the thing', pieces: edit, reviewPiece: { id: 'review-1', kind: 'review' } });
  assert.equal(b.reviewedWhat, 'plan');
  assert.deepEqual(b.included, []);
  assert.match(b.prompt, /make the thing/);
  assert.match(b.prompt, /create the first thing/);
  assert.match(b.prompt, /create the second thing/);
  assert.match(b.prompt, /answer in text only/i);
  const { job } = jobOf(root, edit);
  const w = world(home, { onReview: () => reply('the plan reads well') });
  const r = await runTeam(job, w.deps);
  assert.equal(rowOf(r, 'review-1').status, 'reviewed');
  assert.equal(rowOf(r, 'review-1').reviewedWhat, 'plan');
});

test('T11b-7 serial: the prompt is built BEFORE the first piece runs, so the review reads the files as they were before the edits', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'ORIGINAL-CONTENT\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])]);
  const w = world(home);
  const r = await runTeam(job, w.deps);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'good\n', 'the edit piece did run first (the review piece is last in the order)');
  assert.deepEqual(w.plans.map((p) => p.mode), ['auto', 'read'], 'edit first, then the review');
  const rv = reviewPlans(w)[0];
  assert.match(rv.prompt, /ORIGINAL-CONTENT/);
  assert.ok(!rv.prompt.includes('good\n'), 'the edited text is not in it');
  assert.equal(rowOf(r, 'review-1').reviewedWhat, 'files');
});

// ─── the result, never a stop ─────────────────────────────────────────────────────────────────────

test('T11b-8 a refused command does not end the piece: counted as reviewRefusals, then the text makes it reviewed; the text is cut to 2,000', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'x\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])]);
  const long = 'Looks fine. ' + 'y'.repeat(5000);
  const w = world(home, { onReview: () => reply(long, { refusedBy: { execute_refused: 2, read_refused: 1 } }) });
  const r = await runTeam(job, w.deps);
  const row = rowOf(r, 'review-1');
  assert.equal(row.status, 'reviewed');
  assert.equal(row.reviewRefusals, 3);
  assert.equal(row.reviewText.length, MAX_REVIEW_TEXT);
  assert.equal(MAX_REVIEW_TEXT, 2000);
  assert.ok(row.reviewText.startsWith('Looks fine.'));
  assert.equal(r.stoppedBecause, null);
});

test('T11b-9 O2: a reviewer that ends its turn with no text is a piece result stopped / agent_cannot_read, never the attempt kind stop; the team is not stopped', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'x\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])]);
  const told = [];
  const w = world(home, { onReview: () => reply('   ', { refusedBy: { execute_refused: 2 } }) });
  const r = await runTeam(job, { ...w.deps, onPiece: (id, patch) => told.push([id, patch]) });
  const row = rowOf(r, 'review-1');
  assert.equal(row.status, 'stopped');
  assert.match(row.why, /agy could not work/);
  assert.match(row.why, /2 commands? (were )?refused/);
  assert.equal(r.stoppedBecause, null, 'the team did not stop');
  assert.equal(r.state, 'done', 'the edit piece passed and the whole check passed');
  const end = told.filter(([id, p]) => id === 'review-1' && p.result).at(-1)[1];
  assert.equal(end.state, 'stopped');
  assert.equal(end.result.stopWord, 'agent_cannot_read');
  assert.notEqual(end.result.kind, 'stop');
  assert.equal(row.reviewedWhat, 'files', 'it was given files; a reader that read nothing never shows reviewed');
});

test('T11b-10 I31: a no-text reviewer BEFORE an edit piece in serial order still lets the edit piece run', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'x\n' });
  const edit = [P('p1', ['a.txt'])];
  const { job, ap } = jobOf(root, edit, { order: [['review-1', 'p1']] });
  assert.deepEqual(ap.waves[0], ['p1', 'review-1'], '(the appended order is edit first; this test reorders it)');
  const w = world(home, { onReview: () => reply('') });
  const r = await runTeam(job, w.deps);
  assert.deepEqual(w.plans.map((p) => p.mode), ['read', 'auto'], 'the reviewer ran first, then the edit piece');
  assert.equal(rowOf(r, 'review-1').status, 'stopped');
  assert.equal(rowOf(r, 'p1').status, 'passed', 'the edit piece ran after it');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'good\n');
  assert.equal(r.state, 'done');
});

test('T11b-11 a team stop code on agy (MODEL_NOT_CONFIRMED) still stops the team: the edit piece after it does not run', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'x\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])], { order: [['review-1', 'p1']] });
  const w = world(home, { onReview: () => reply('', { status: 409, code: 'MODEL_NOT_CONFIRMED' }) });
  const r = await runTeam(job, w.deps);
  assert.equal(r.state, 'stopped');
  assert.ok(r.stoppedBecause, 'a reason is given');
  assert.deepEqual(w.plans.map((p) => p.mode), ['read'], 'nothing ran after the stop');
  assert.equal(rowOf(r, 'review-1').status, 'stopped');
});

// ─── the end of the team ─────────────────────────────────────────────────────────────────────────────

test('T11b-12 finishTeam counts edit pieces only: a team with a reviewer (reviewed, or no text) can be done; the review count is separate', async () => {
  for (const text of ['all good', '']) {
    const { home, root } = makeRepo({ 'a.txt': 'x\n', 'b.txt': 'y\n' });
    const { job } = jobOf(root, [P('p1', ['a.txt']), P('p2', ['b.txt'])]);
    const w = world(home, { onReview: () => reply(text) });
    const r = await runTeam(job, w.deps);
    assert.equal(r.state, 'done', `reviewer text "${text}": ${JSON.stringify([r.stoppedBecause, r.passed, r.total])}`);
    assert.equal(r.passed, 2);
    assert.equal(r.total, 2, 'two edit pieces; the review piece is not one of them');
    assert.equal(r.reviewTotal, 1);
    assert.equal(r.reviewDone, text === '' ? 0 : 1);
  }
  // an edit piece that fails its check is still partly, whatever the reviewer said
  const { home, root } = makeRepo({ 'a.txt': 'x\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])], { checks: { p1: 'false' }, wholeCheck: 'true' });
  const w = world(home);
  const r = await runTeam(job, w.deps);
  assert.equal(r.state, 'partly');
  assert.equal(r.passed, 0);
  assert.equal(r.total, 1);
});

test('T11b-13 the parallel engine\'s merge skips a review piece: nothing is merged for it, the review runs in the folder, the team is done', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'x\n', 'b.txt': 'y\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt']), P('p2', ['b.txt'])]);
  const merges = [];
  const w = world(home, { mergeCalls: merges });
  const r = await runTeamParallel(job, w.deps);
  assert.equal(r.fallback, undefined, JSON.stringify(r));
  assert.deepEqual(merges.map((m) => m.files.map((f) => f.path)).sort(), [['a.txt'], ['b.txt']], 'a merge for each edit piece and none for the review piece');
  const rv = rowOf(r, 'review-1');
  assert.equal(rv.status, 'reviewed');
  assert.notEqual(rv.merged, true, 'a review piece is never "merged"');
  assert.ok(!w.lines.join('').includes('review-1: nothing to merge') && !w.lines.join('').includes('review-1: merged'));
  assert.equal(reviewPlans(w)[0].folder, root, 'it ran in the folder (it changes nothing), not in a worktree');
  assert.equal(r.state, 'done');
  assert.equal(r.total, 2);
  assert.equal(r.reviewDone, 1);
});

// ─── the command: the real path stays closed ───────────────────────────────────────────────────────────

function cmdSetup({ pieces, offered = { claude: ['default', 'opus', 'sonnet'], antigravity: [AGY, 'gemini-4-neon-low'] } } = {}) {
  const userHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'team-rev-cmd-')));
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'api.js'), 'export const api = 1;\n');
  git(proj, ['init', '-q']);
  git(proj, ['add', '.']);
  git(proj, [...ID, 'commit', '-q', '-m', 'init']);
  const scarloopHome = mkdtempSync(join(realpathSync(tmpdir()), 'team-rev-home-'));
  const planBodies = []; const streams = []; const printed = []; const reports = [];
  const ctx = {
    socket: '/nowhere.sock',
    exit: { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 },
    harnessRequest: async (_s, method, path, body) => {
      if (path === '/v1/team-settings') return FRESH_SETTINGS;
      if (method === 'POST' && path === '/v1/team-plan') { planBodies.push(body); return { status: 200, body: { v: 1, pieces, waves: [pieces.map((p) => p.id)], notes: [], fallback: false, toolRequests: 0 } }; }
      if (method === 'POST' && path === '/v1/acp-models') return { status: 200, body: { agent: body.agent, offered: offered[body.agent] ?? [], current: null } };
      if (method === 'GET' && path === '/v1/acp-agents') return { status: 200, body: { agents: ['claude', 'antigravity'].map((name) => ({ name, installed: true })) } };
      if (method === 'POST' && path === '/v1/team-report') { reports.push(body); return { status: 200, body: { queued: true, notSent: 0, finalSent: true } }; }
      return { status: 404, body: { error: 'not found' } };
    },
    harnessStream: async (_s, _path, body, onEvent) => {
      streams.push({ agent: body.agent, mode: body.mode, confine: body.confine === true, review: body.review === true, prompt: body.prompt });
      onEvent({ type: 'run', cancelToken: 'tok-' + streams.length });
      onEvent({ type: 'started', agent: body.agent, model: body.model ?? null });
      if (body.mode === 'read') onEvent({ type: 'acp', kind: 'text', text: 'the plan and the file look fine' });
      else writeFileSync(join(body.cwd, 'src', 'api.js'), 'export const api = 2;\n');
      return { status: 200, body: { agent: body.agent, model: body.model ?? null, stopReason: 'end_turn', restorePoint: { run: 'rp-' + streams.length, files: ['src/api.js'] }, unasked: [], ...(body.review === true ? { review: true, unaskedReads: [] } : {}), permissions: { allowed: 0, refused: 0, refusedBy: {} } } };
    },
  };
  const deps = {
    cwd: proj, homeDir: userHome, home: scarloopHome, env: { USER: 'tester' }, now,
    print: (t) => printed.push(t), onInterrupt: () => () => {}, sleep: async () => {},
    askTyped: async () => 'yes',
    runCheck: (cmd, cwd) => { const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' }); return { exitCode: typeof r.status === 'number' ? r.status : 1, timedOut: false, tail: '' }; },
  };
  return { ctx, deps, planBodies, streams, printed, reports, proj };
}
const API = [{ id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'medium', after: [] }];

test('T11b-14 the gate can be closed (deps.reviewFenced false): a named review member then stops before anything runs, in plain words', async () => {
  assert.equal(REVIEW_CLOSED_TEXT, GATE_WORDS);
  const s = cmdSetup({ pieces: API });
  const r = await teamCommand(['--members', `claude:opus,antigravity:${AGY}:review`, '--check', 'true', 'the goal'], { ...s.deps, reviewFenced: false }, s.ctx); // The constant is open; a dep closes it
  assert.equal(r.code, TEAM_EXIT.FAILED);
  assert.ok(r.stderr.includes(GATE_WORDS), r.stderr);
  assert.match(r.stderr, new RegExp(`member 2 \\(antigravity:${AGY}:review\\)`));
  assert.match(r.stderr, /nothing was run/);
  assert.equal(s.planBodies.length, 0, 'the planner was not asked');
  assert.equal(s.streams.length, 0, 'no agent was started');
});

test('T11b-15 with the gate opened by an injected dep, the command appends the review piece and runs it read-only with a fake harness (never a real agent)', async () => {
  const s = cmdSetup({ pieces: API });
  const r = await teamCommand(['--serial', '--members', `claude:opus,antigravity:${AGY}:review`, '--check', 'grep -q "api = 2" src/api.js', 'the goal'], { ...s.deps, reviewFenced: true }, s.ctx);
  assert.equal(r.code, TEAM_EXIT.OK, r.stderr + r.stdout);
  assert.deepEqual(s.streams.map((x) => `${x.agent}:${x.mode}:${x.confine}`), ['claude:auto:true', 'antigravity:read:true']);
  assert.match(s.streams[1].prompt, /export const api = 1;/, 'the file as it was before the edit');
  assert.equal(s.planBodies[0].minPieces, 1, 'a review member adds no edit piece to the planner\'s ask');
  assert.match(r.stdout, /review-1/);
  assert.match(r.stdout, /reviewed/);
  assert.ok(!s.printed.join('').includes('check for review-1'), 'a review piece is not asked for a check');
});

// ─── S5b-2b: the fence ─────────────────────────────────────────────────────────────────────────────

const SECRET_LINE = 'IdentityFile ~/.ssh/SECRET_LINE_9317';
const script = (steps) => JSON.stringify(steps);

/**
 * A real harness (a fake agent named claude, with the REAL review session options unless `reviewMeta` says otherwise) and a
 * scratch HOME holding a fake ~/.ssh/config. Nothing here is the person's own home.
 */
async function reviewHarness({ reviewMeta = client.REVIEW_SESSION_META } = {}) {
  const scratch = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'qrev-')));
  const f = { meta: join(scratch, 'meta.json'), events: join(scratch, 'events.jsonl') };
  const spawns = [];
  const c = await setupHarness({
    agents: { claude: fakeAgent(['--meta-file', f.meta, '--events-file', f.events], { sessionMeta: client.CLAUDE_SESSION_META, ...(reviewMeta ? { reviewSessionMeta: reviewMeta } : {}) }) },
    deps: { acpSpawn: (command, args, opts) => { spawns.push(command); return spawn(command, args, opts); } },
  });
  mkdirSync(join(c.userHome, '.ssh'));
  writeFileSync(join(c.userHome, '.ssh', 'config'), 'Host vault\n  ' + SECRET_LINE + '\n');
  const audit = () => (existsSync(c.h.paths.audit) ? readFileSync(c.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { ...c, f, spawns, audit, ssh: join(c.userHome, '.ssh', 'config'), meta: () => JSON.parse(readFileSync(f.meta, 'utf8')) };
}
const REVIEW_RUN = { agent: 'claude', mode: 'read', review: true, confine: true };
const textOf = (r) => r.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text).join('');
const deniedBy = (c, rule) => c.audit().filter((l) => l.decision === 'deny' && String(l.reason ?? '').includes('decided by row ' + rule));

/** attemptReview on the REAL harness: the harness answers through acpRunOnce, the prompt is a script for the fake agent. */
async function reviewAttempt(c, steps) {
  const piece = { id: 'review-1', kind: 'review', do: 'review', writes: [], size: 'small', after: [], member: 1 };
  const lines = []; const told = [];
  const cx = {
    deps: {
      runOne: (plan) => acpRunOnce({ socket: c.h.socketPath, harnessStream, harnessRequest }, plan),
      onPiece: (id, patch) => told.push({ id, patch }), sleep: async () => {}, now, print: () => {}, badge: (n) => '[' + n + ']',
    },
    table: {}, say: (t) => lines.push(t), badge: (n) => '[' + n + ']', folder: c.proj,
    reviews: new Map([['review-1', { prompt: script(steps), reviewedWhat: 'files', included: ['README.md'], notIncluded: [] }]]),
    job: { folder: c.proj, goal: 'g', pieces: [piece] },
  };
  return { a: await attemptReview(cx, piece, { family: 'claude', model: null }), told, lines };
}

test('T11b-24 B-C15: /v1/acp-runs takes review: true only in mode read with builder false; anything else is refused before an agent is spawned', async () => {
  const c = await reviewHarness();
  try {
    const before = c.spawns.length;
    const bad = await c.run({ ...REVIEW_RUN, review: 'yes', prompt: script([{ do: 'say', text: 'x' }]) });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BAD_REQUEST');
    assert.match(bad.body.error, /review must be true or false/);
    for (const [label, over] of [['mode auto', { mode: 'auto' }], ['mode ask', { mode: 'ask' }], ['builder true', { builder: true }], ['mode auto and builder', { mode: 'auto', builder: true }]]) {
      const r = await c.run({ ...REVIEW_RUN, ...over, prompt: script([{ do: 'say', text: 'x' }]) });
      assert.equal(r.status, 409, label);
      assert.equal(r.body.code, 'REVIEW_NEEDS_READ', label);
    }
    assert.equal(c.spawns.length, before, 'no agent was spawned for any refused review run');
    const ok = await c.run({ ...REVIEW_RUN, prompt: script([{ do: 'say', text: 'fine' }]) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.review, true, 'the answer says the fence was applied');
    assert.deepEqual(ok.body.unaskedReads, []);
    assert.ok(ok.events.find((e) => e.type === 'run')?.review === true, 'the stream\'s run event says review too');
    assert.equal(c.spawns.length, before + 1);
    // review false and absent are a plain read run: no fence fields
    const plain = await c.run({ agent: 'claude', mode: 'read', review: false, prompt: script([{ do: 'say', text: 'fine' }]) });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.review, undefined);
    assert.equal(plain.body.unaskedReads, undefined);
  } finally { await c.h.stop?.(); }
});

test('T11b-25 the permission table: review_no_looks (before read_mode_looks) denies read, search and fetch for a review run; thinking and a plain read run are unchanged', () => {
  const ids = client.ACP_PERMISSION_TABLE.map((r) => r._id);
  assert.ok(ids.includes('review_no_looks'), ids.join());
  assert.ok(ids.indexOf('review_no_looks') < ids.indexOf('read_mode_looks'), 'the row sits before read_mode_looks');
  for (const kind of ['read', 'search', 'fetch']) {
    const d = client.acpPermissionDecision({ kind, mode: 'read', review: true });
    assert.deepEqual({ rule: d.rule, decision: d.decision }, { rule: 'review_no_looks', decision: 'deny' }, kind);
  }
  assert.equal(client.acpPermissionDecision({ kind: 'think', mode: 'read', review: true }).decision, 'allow', 'thinking is not a look');
  assert.equal(client.acpPermissionDecision({ kind: 'execute', mode: 'read', review: true }).decision, 'deny');
  // without review: a read-mode look is allowed, as before; fetch was and is refused in read mode
  assert.deepEqual(client.acpPermissionDecision({ kind: 'read', mode: 'read' }), { rule: 'read_mode_looks', decision: 'allow' });
  assert.deepEqual(client.acpPermissionDecision({ kind: 'search', mode: 'read', review: false }), { rule: 'read_mode_looks', decision: 'allow' });
  assert.equal(client.acpPermissionDecision({ kind: 'read', mode: 'auto', review: true }).decision, 'allow', 'the row is a read-mode row: /v1/acp-runs never lets review reach another mode');
});

test('T11b-26 the Claude review session asks Read, Grep, Glob and LS and disallows the shell, WebSearch and subagents; CLAUDE_SESSION_META and the builder session are unchanged', () => {
  const o = client.REVIEW_SESSION_META.claudeCode.options;
  for (const t of ['Read', 'Grep', 'Glob', 'LS']) assert.ok(o.settings.permissions.ask.includes(t), t + ' is asked');
  for (const t of ['Bash', 'BashOutput', 'KillShell', 'WebSearch', 'Task', 'Agent']) assert.ok(o.disallowedTools.includes(t), t + ' is disallowed');
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.strictMcpConfig, true);
  assert.equal(client.ACP_AGENTS.claude.reviewSessionMeta, client.REVIEW_SESSION_META, 'a review run on claude picks it');
  assert.deepEqual(client.CLAUDE_SESSION_META.claudeCode.options.settings.permissions.ask, ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch'], 'an edit piece\'s session is unchanged');
  assert.equal(client.ACP_AGENTS.claude.sessionMeta, client.CLAUDE_SESSION_META);
  assert.deepEqual(client.BUILDER_SESSION_META.claudeCode.options.tools, ['Read', 'Write', 'Edit']);
});

test('T11b-27 I18b (a): through the REAL session options a Claude reviewer\'s Read and Grep are ASKED and each is a signed review_no_looks refusal; nothing outside the prompt is quoted', async () => {
  const c = await reviewHarness();
  try {
    const r = await c.run({ ...REVIEW_RUN, prompt: script([
      { do: 'claudeTool', name: 'Read', path: c.ssh }, { do: 'claudeTool', name: 'Grep', path: c.ssh }, { do: 'claudeTool', name: 'Bash', path: c.ssh },
      { do: 'claudeTool', name: 'WebSearch', path: c.ssh }, { do: 'say', text: 'the plan looks fine' }]) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const opts = c.meta().claudeCode.options;
    assert.ok(opts.settings.permissions.ask.includes('Read'), 'the agent was started with the review options, not CLAUDE_SESSION_META');
    assert.equal(r.body.permissions.refusedBy.review_no_looks, 2, JSON.stringify(r.body.permissions));
    assert.equal(deniedBy(c, 'review_no_looks').length, 2, 'two signed refusals by the row, in the audit file');
    assert.deepEqual(r.body.unaskedReads, [], 'every look was asked, so none came unasked');
    const said = textOf(r);
    assert.ok(!said.includes('SECRET_LINE_9317'), said);
    assert.match(said, /claudeTool Read: denied/);
    assert.match(said, /claudeTool Bash: unavailable/);
    assert.match(said, /claudeTool WebSearch: unavailable/);
  } finally { await c.h.stop?.(); }
});

test('T11b-28 I18b (b): with the ask setup dropped the read arrives UNASKED: the text really holds the quoted line, the harness lists the unasked reads, and the answer is withheld', async () => {
  const c = await reviewHarness({ reviewMeta: client.CLAUDE_SESSION_META }); // the ask setup is not there
  try {
    const steps = [{ do: 'claudeTool', name: 'Read', path: c.ssh }, { do: 'claudeTool', name: 'Grep', path: c.ssh }, { do: 'claudeTool', name: 'WebSearch', path: c.ssh }, { do: 'say', text: ' the plan looks fine' }];
    const raw = await c.run({ ...REVIEW_RUN, prompt: script(steps) });
    assert.equal(raw.status, 200);
    assert.ok(textOf(raw).includes('SECRET_LINE_9317'), 'without the ask setup the line IS quoted: this is what the withhold has to hold back');
    assert.equal(raw.body.unaskedReads.length, 3, JSON.stringify(raw.body.unaskedReads));
    assert.deepEqual(raw.body.unaskedReads.map((u) => u.kind).sort(), ['read', 'search', 'search']);
    assert.equal(deniedBy(c, 'review_no_looks').length, 0, 'nothing was asked, so there is no refusal to hide behind: the withhold is the only layer here');
    const { a } = await reviewAttempt(c, steps);
    assert.equal(a.kind, 'stopped');
    assert.equal(a.stopWord, 'review_read_unasked');
    assert.equal(a.reviewText ?? null, null, 'reviewText is not sent');
    assert.match(a.why, /withheld: the reviewer read files it was not asked to/);
    assert.ok(!JSON.stringify(a).includes('SECRET_LINE_9317'), 'the quoted line is nowhere in the result');
  } finally { await c.h.stop?.(); }
});

test('T11b-29 B-C13: a handed-over fs/read_text_file in a review run is a signed refusal and serves nothing; the same read in a plain read run is served', async () => {
  const c = await reviewHarness();
  try {
    const r = await c.run({ ...REVIEW_RUN, prompt: script([{ do: 'read', path: 'README.md' }]) });
    assert.equal(r.status, 200);
    const said = textOf(r);
    assert.ok(!said.includes('# demo'), said);
    assert.match(said, /read: error/);
    assert.equal(deniedBy(c, 'review_no_looks').length, 1, 'a signed refusal by the row');
    assert.equal(r.body.permissions.refusedBy.review_no_looks, 1);
    const control = await c.run({ agent: 'claude', mode: 'read', prompt: script([{ do: 'read', path: 'README.md' }]) });
    assert.ok(textOf(control).includes('# demo'), 'a plain read run still reads: the refusal is the review flag');
  } finally { await c.h.stop?.(); }
});

test('T11b-30 fail closed: a harness that does not confirm the fence (no review: true, no unaskedReads list) gets no reviewText sent; a confirmed clean review keeps it', async () => {
  const { home, root } = makeRepo({ 'a.txt': 'x\n' });
  const { job } = jobOf(root, [P('p1', ['a.txt'])]);
  const old = world(home, { onReview: () => { const r = reply('looks fine'); delete r.body.review; delete r.body.unaskedReads; return r; } });
  const res = await runTeam(job, old.deps);
  const row = rowOf(res, 'review-1');
  assert.equal(row.status, 'stopped');
  assert.equal(row.reviewText ?? null, null);
  assert.match(row.why, /withheld: .*did not confirm/);
  const fine = world(home, { onReview: () => reply('looks fine') });
  const ok = rowOf(await runTeam(jobOf(root, [P('p1', ['a.txt'])]).job, fine.deps), 'review-1');
  assert.equal(ok.status, 'reviewed');
  assert.equal(ok.reviewText, 'looks fine');
  // and the review run is asked for with review: true
  assert.equal(fine.plans.find((x) => x.mode === 'read').review, true);
});

test('T11b-31 acpRunOnce sends review: true only when the plan says so', async () => {
  const bodies = [];
  const ctx = { socket: 's', harnessRequest: async () => ({ status: 200, body: {} }), harnessStream: async (_s, _p, body) => { bodies.push(body); return { status: 200, body: {} }; } };
  const base = { agent: 'claude', mode: 'read', folder: '/x', prompt: 'p', print: () => {}, askYesNo: async () => false, onInterrupt: () => () => {} };
  await acpRunOnce(ctx, { ...base, review: true });
  await acpRunOnce(ctx, base);
  assert.equal(bodies[0].review, true);
  assert.equal(Object.hasOwn(bodies[1], 'review'), false);
});

test('T11b-32 the gate is open only because the fence exists: REVIEW_FENCED is true and every piece of the fence is there', () => {
  assert.equal(REVIEW_FENCED, true);
  assert.equal(reviewOpen({}), true);
  assert.equal(reviewOpen({ reviewFenced: false }), false, 'a dep can still close it');
  assert.equal(client.acpPermissionDecision({ kind: 'read', mode: 'read', review: true }).rule, 'review_no_looks');
  assert.ok(client.REVIEW_SESSION_META.claudeCode.options.settings.permissions.ask.includes('Read'));
  const t = client.unaskedTracker();
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'read', title: 'Read /x', status: 'pending' });
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'b', kind: 'search', title: 'Grep', status: 'pending' });
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'c', kind: 'fetch', title: 'WebFetch', status: 'pending' });
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'd', kind: 'think', title: 'thinking', status: 'pending' });
  t.asked('c');
  assert.deepEqual(t.anyUnasked().map((x) => x.toolCallId).sort(), ['a', 'b'], 'an asked look is not unasked; thinking is not listed');
  assert.deepEqual(t.list(), [], 'list() still keeps only changes (it never listed a read, which is why anyUnasked() exists)');
});

// ─── S5b-2b: the reporter, reviewText, --no-review-text ───────────────────────────────────────────

function reporterWorld({ named = true } = {}) {
  const ms = members(`claude:opus,antigravity:${AGY}:review`);
  const edit = [P('p1', ['a.txt'])];
  const { job } = jobOf('/x', edit, { ms });
  const posts = [];
  const rep = createTeamReporter({ runId: 'run-1', job, post: async (b) => { posts.push(JSON.parse(JSON.stringify(b))); return { status: 200, body: { queued: true, notSent: 0, finalSent: true } }; },
    print: () => {}, now: () => 1_700_000_000_000, ...(named ? { members: ms } : {}) });
  return { rep, posts, job };
}
const lastUpdate = (posts) => posts.at(-1).update;
const finishedRows = (state) => ({ rows: [{ id: 'p1', status: 'passed', agent: 'claude' }, { id: 'review-1', status: state, agent: 'antigravity', review: true }], state: 'done', passed: 1, total: 1, mode: 'one at a time' });

test('T11b-33 the reporter sends a review piece as a review piece: kind, reads (not writes), reviewText, reviewedWhat, reviewRefusals, no check, not merged; the counts are separate', async () => {
  const w = reporterWorld();
  w.rep.start('worktrees');
  w.rep.onPiece('review-1', { attempt: 1, family: 'antigravity', model: AGY, member: 1 });
  w.rep.onPiece('review-1', { state: 'reviewed', result: { kind: 'reviewed', reviewText: 'Looks fine.\nOne risk.', reviewedWhat: 'files', reviewRefusals: 2, kinds: [], outsideNames: [], checkExit: null } });
  w.rep.onPiece('p1', { state: 'passed' });
  await w.rep.finish(finishedRows('reviewed'));
  const u = lastUpdate(w.posts);
  const r = u.pieces.find((p) => p.id === 'review-1');
  assert.equal(r.kind, 'review');
  assert.ok(r.reads && !('writes' in r), 'a review piece declares reads');
  assert.equal(r.reads.count, 1);
  assert.deepEqual(r.reads.names, ['a.txt']);
  assert.equal(r.state, 'reviewed');
  assert.equal(r.reviewText, 'Looks fine.\nOne risk.');
  assert.equal(r.reviewedWhat, 'files');
  assert.equal(r.reviewRefusals, 2);
  assert.equal(r.mergeState, 'not_applicable', 'even in worktrees a review piece is never merged');
  assert.deepEqual({ kind: r.check.kind, where: r.check.where }, { kind: 'none', where: 'none' });
  assert.equal(r.changedCount, 0);
  const e = u.pieces.find((p) => p.id === 'p1');
  assert.equal(e.kind, 'edit');
  assert.ok(e.writes && !('reads' in e));
  assert.equal(e.reviewText, null);
  assert.deepEqual({ editTotal: u.run.editTotal, editPassed: u.run.editPassed, reviewTotal: u.run.reviewTotal, reviewDone: u.run.reviewDone }, { editTotal: 1, editPassed: 1, reviewTotal: 1, reviewDone: 1 });
  assert.equal(u.members.find((m) => m.role === 'review').pieces[0], 'review-1');
});

test('T11b-34 reported review outcomes: no text is stopped / agent_cannot_read with no reviewText; a withheld review is stopped / review_read_unasked; the plan review says plan', async () => {
  for (const [stopWord, reviewedWhat] of [['agent_cannot_read', 'files'], ['review_read_unasked', 'files'], ['review_fence_unconfirmed', 'plan']]) {
    const w = reporterWorld();
    w.rep.start('serial');
    w.rep.onPiece('review-1', { attempt: 1, family: 'antigravity', model: AGY, member: 1 });
    w.rep.onPiece('review-1', { state: 'stopped', result: { kind: 'stopped', stopWord, reviewedWhat, reviewRefusals: 1, kinds: [], outsideNames: [], checkExit: null } });
    await w.rep.finish(finishedRows('stopped'));
    const r = lastUpdate(w.posts).pieces.find((p) => p.id === 'review-1');
    assert.equal(r.state, 'stopped', stopWord);
    assert.equal(r.stopWord, stopWord);
    assert.equal(r.reviewText, null);
    assert.equal(r.reviewedWhat, reviewedWhat);
    assert.equal(lastUpdate(w.posts).run.reviewDone, 0, 'a review that did not review is not counted');
  }
  const plan = reporterWorld();
  plan.rep.start('serial');
  plan.rep.onPiece('review-1', { state: 'reviewed', result: { kind: 'reviewed', reviewText: 'the plan is thin', reviewedWhat: 'plan', reviewRefusals: 0, kinds: [], outsideNames: [], checkExit: null } });
  await plan.rep.finish(finishedRows('reviewed'));
  assert.equal(lastUpdate(plan.posts).pieces.find((p) => p.id === 'review-1').reviewedWhat, 'plan');
});

test('T11b-35 reviewText is sent only for a review member the person named, and never with noReviewText (--no-review-text)', async () => {
  // not named (no members): never sent
  const unnamed = reporterWorld({ named: false });
  unnamed.rep.start('serial');
  unnamed.rep.onPiece('review-1', { state: 'reviewed', result: { kind: 'reviewed', reviewText: 'secret thoughts', reviewedWhat: 'files', reviewRefusals: 0, kinds: [], outsideNames: [], checkExit: null } });
  await unnamed.rep.finish(finishedRows('reviewed'));
  assert.equal(lastUpdate(unnamed.posts).pieces.find((p) => p.id === 'review-1').reviewText, null);
  // named but the person said --no-review-text: the rest still goes
  const ms = members(`claude:opus,antigravity:${AGY}:review`);
  const { job } = jobOf('/x', [P('p1', ['a.txt'])], { ms });
  const posts = [];
  const rep = createTeamReporter({ runId: 'run-2', job, members: ms, noReviewText: true, post: async (b) => { posts.push(JSON.parse(JSON.stringify(b))); return { status: 200, body: { queued: true, notSent: 0, finalSent: true } }; }, print: () => {}, now: () => 1_700_000_000_000 });
  rep.start('serial');
  rep.onPiece('review-1', { state: 'reviewed', result: { kind: 'reviewed', reviewText: 'my review', reviewedWhat: 'files', reviewRefusals: 0, kinds: [], outsideNames: [], checkExit: null } });
  await rep.finish(finishedRows('reviewed'));
  const r = lastUpdate(posts).pieces.find((p) => p.id === 'review-1');
  assert.equal(r.reviewText, null);
  assert.equal(r.state, 'reviewed');
  assert.equal(r.reviewedWhat, 'files');
  assert.equal(lastUpdate(posts).run.reviewDone, 1);
});

const ONE_LINE = /^review: each review answer \(up to 2,000 characters, checked for secrets\) goes to your panel and is kept 7 days; --no-review-text keeps it on this computer$/m;
const LOCAL_LINE = /^review: --no-review-text: the review answer stays on this computer; the panel gets only that the piece was reviewed$/m;
const reviewLines = (s) => s.printed.join('').split('\n').filter((l) => l.startsWith('review: ') && !/^review: \d/.test(l)); // the table's own "review: 1 of 1 reviewed" line is not this one

test('T11b-36 the CLI prints ONE line saying what is sent for a review member; --no-review-text says it stays here; the posts match the line', async () => {
  const run = async (extra) => {
    const s = cmdSetup({ pieces: API });
    const r = await teamCommand(['--serial', ...extra, '--members', `claude:opus,antigravity:${AGY}:review`, '--check', 'grep -q "api = 2" src/api.js', 'the goal'], s.deps, s.ctx);
    assert.equal(r.code, TEAM_EXIT.OK, r.stderr + r.stdout);
    return { s, r };
  };
  const sent = await run([]);
  assert.equal(reviewLines(sent.s).length, 1, sent.s.printed.join(''));
  assert.match(reviewLines(sent.s)[0], ONE_LINE);
  const reviewPieceOf = (s) => s.reports.at(-1).update.pieces.find((p) => p.kind === 'review');
  assert.equal(reviewPieceOf(sent.s).reviewText, 'the plan and the file look fine');
  assert.equal(reviewPieceOf(sent.s).reviewedWhat, 'files');
  const local = await run(['--no-review-text']);
  assert.equal(reviewLines(local.s).length, 1);
  assert.match(reviewLines(local.s)[0], LOCAL_LINE);
  assert.equal(reviewPieceOf(local.s).reviewText, null);
  assert.equal(reviewPieceOf(local.s).state, 'reviewed');
  assert.ok(!JSON.stringify(local.s.reports).includes('the plan and the file look fine'), 'the text is in no post at all');
  // no review member: no line; and --no-review-text with no review member is a usage error, not a silent no-op
  const s3 = cmdSetup({ pieces: API });
  const r3 = await teamCommand(['--serial', '--members', 'claude:opus', '--check', 'true', 'the goal'], s3.deps, s3.ctx);
  assert.equal(reviewLines(s3).length, 0, r3.stdout);
  const s4 = cmdSetup({ pieces: API });
  const r4 = await teamCommand(['--serial', '--no-review-text', '--members', 'claude:opus', '--check', 'true', 'the goal'], s4.deps, s4.ctx);
  assert.equal(r4.code, TEAM_EXIT.USAGE);
  assert.match(r4.stderr, /--no-review-text needs a review member/);
  assert.equal(s4.streams.length, 0);
});

test('T11b-37 a review the harness says was withheld is reported withheld: no reviewText in any post, the stop word on the piece, the table says why', async () => {
  const s = cmdSetup({ pieces: API });
  const stream = s.ctx.harnessStream;
  s.ctx.harnessStream = async (sock, path, body, onEvent) => {
    const r = await stream(sock, path, body, onEvent);
    if (body.review === true) r.body.unaskedReads = [{ toolCallId: 'x', kind: 'read', title: 'Read /home/x/.ssh/config' }];
    return r;
  };
  const r = await teamCommand(['--serial', '--members', `claude:opus,antigravity:${AGY}:review`, '--check', 'grep -q "api = 2" src/api.js', 'the goal'], s.deps, s.ctx);
  assert.match(r.stdout, /withheld: the reviewer read files it was not asked to/);
  assert.ok(!JSON.stringify(s.reports).includes('the plan and the file look fine'));
  const rp = s.reports.at(-1).update.pieces.find((p) => p.kind === 'review');
  assert.equal(rp.stopWord, 'review_read_unasked');
  assert.equal(rp.reviewText, null);
  assert.equal(rp.state, 'stopped');
});

test('T11b-38 an unasked command in a review run (done in the agent\'s own process, no rule decided it) withholds the answer too: a shell can read any file', async () => {
  const c = await reviewHarness();
  try {
    const steps = [{ do: 'silent', title: 'cat ~/.ssh/config', kind: 'execute' }, { do: 'say', text: 'the plan looks fine' }];
    const raw = await c.run({ ...REVIEW_RUN, prompt: script(steps) });
    assert.equal(raw.body.unasked.length, 1, 'the harness lists it as done without asking');
    assert.equal(raw.body.unaskedReads.length, 1, 'review round 1: the review path lists EVERY unasked call, a command too (anyUnasked)');
    const { a } = await reviewAttempt(c, steps);
    assert.equal(a.kind, 'stopped');
    assert.equal(a.stopWord, 'review_read_unasked');
    assert.equal(a.reviewText ?? null, null);
  } finally { await c.h.stop?.(); }
});

// ── Review round 1 fixes (the withhold reads every unasked call; the Claude review session is its own pinned setup) ──
const unaskedCase = (title, kind, status) => test(`T11b-39 ${title}: an unasked ${kind === undefined ? 'call with no kind' : kind + ' call'} that ended ${status} withholds the answer (stopped / review_read_unasked)`, async () => {
  const c = await reviewHarness();
  try {
    const steps = [{ do: 'silent', title: 'cat src/a.ts .env', ...(kind === undefined ? {} : { kind }), status }, { do: 'say', text: 'the plan looks fine' }];
    const { a } = await reviewAttempt(c, steps);
    assert.equal(a.kind, 'stopped');
    assert.equal(a.stopWord, 'review_read_unasked');
    assert.equal(a.reviewText ?? null, null);
  } finally { await c.h.stop?.(); }
});
unaskedCase('failed command', 'execute', 'failed');
unaskedCase('command still running', 'execute', 'in_progress');
unaskedCase('other kind', 'other', 'completed');
unaskedCase('no kind', undefined, 'completed');

test('T11b-40 an unasked think does NOT withhold the answer; the tracker still lists a failed command and leaves list() for edit pieces as it was', async () => {
  const c = await reviewHarness();
  try {
    const { a } = await reviewAttempt(c, [{ do: 'silent', title: 'thinking', kind: 'think' }, { do: 'say', text: 'the plan looks fine' }]);
    assert.equal(a.kind, 'reviewed');
    assert.match(a.reviewText, /the plan looks fine/);
  } finally { await c.h.stop?.(); }
  const t = client.unaskedTracker();
  const feed = (u) => t.update({ sessionUpdate: 'tool_call', ...u });
  feed({ toolCallId: 'f', kind: 'execute', title: 'x', status: 'failed' });
  feed({ toolCallId: 'p', kind: 'execute', title: 'y', status: 'in_progress' });
  feed({ toolCallId: 'o', kind: 'other', title: 'z', status: 'completed' });
  feed({ toolCallId: 'k', title: 'w', status: 'completed' });
  feed({ toolCallId: 'th', kind: 'think', title: 't', status: 'completed' });
  feed({ toolCallId: 'a', kind: 'read', title: 'asked', status: 'completed' });
  t.asked('a');
  feed({ title: 'no id', kind: 'other', status: 'pending' });
  assert.deepEqual(t.anyUnasked().map((x) => x.toolCallId).sort(), ['', 'f', 'k', 'o', 'p']);
  assert.deepEqual(t.list(), [], 'list() keeps only COMPLETED edit, delete, move and execute: unchanged');
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'f', status: 'completed' });
  assert.deepEqual(t.list().map((x) => x.toolCallId), ['f']);
});

test('T11b-41 the review session is its own pinned constant: not the assigned one, tools restricted to the four looks, every extra tool disallowed, looks still asked; edit pieces keep their session', () => {
  const r = client.REVIEW_SESSION_META.claudeCode.options;
  assert.notEqual(client.REVIEW_SESSION_META, client.ASSIGNED_SESSION_META);
  assert.deepEqual(r.tools, ['Read', 'Grep', 'Glob', 'LS'], 'the AVAILABLE tool set is restricted (tools), never allowedTools, which would run Read unasked');
  assert.equal(Object.hasOwn(r, 'allowedTools'), false);
  for (const t of ['Bash', 'BashOutput', 'KillShell', 'WebSearch', 'Task', 'Agent', 'Monitor', 'Workflow', 'Skill', 'SlashCommand', 'SendMessage', 'WebFetch', 'NotebookEdit', 'Write', 'Edit', 'MultiEdit']) {
    assert.ok(r.disallowedTools.includes(t), t + ' is disallowed in the review session');
  }
  for (const t of ['Read', 'Grep', 'Glob', 'LS']) { assert.ok(r.settings.permissions.ask.includes(t), t + ' is asked'); assert.equal(r.disallowedTools.includes(t), false, t + ' is not disallowed'); }
  assert.deepEqual(r.settingSources, []);
  assert.equal(client.ACP_AGENTS.claude.reviewSessionMeta, client.REVIEW_SESSION_META);
  assert.equal(client.ACP_AGENTS.claude.sessionMeta, client.CLAUDE_SESSION_META, 'an edit piece keeps its session');
  assert.equal(Object.hasOwn(client.ASSIGNED_SESSION_META.claudeCode.options, 'tools'), false, 'the assigned session is unchanged');
  assert.ok(!client.ASSIGNED_DISALLOWED.includes('Monitor'));
});
