import './temp-root.mjs';
// POST /v1/team-merge on a real harness (job-helpers world()): one piece's files written under ONE run key, each
// through fileCall (gate, restore point, read-back, signed line), the base-hash test inside fileCall's queued section,
// a restore INSIDE the route on the first failure. Evidence is the files on disk, POST /v1/undo and the signed chain,
// never the route's own counters.
//
// Sabotage (each must turn the named test red; revert after):
//   drop the ROUTES entry -> every test (404)
//   make before() always return undefined -> M2 (the stale second file is written; a null base overwrites)
//   skip the restore (skipped = []) -> M2 (the first file keeps the merged text), M3 (skipped is empty)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICE, world } from './job-helpers.mjs';
import { scriptedFetch } from './helpers.mjs';
import { ROUTES } from '../src/harness.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const MERGE = '/v1/team-merge';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const A = 'notes/a.md';
const B = 'notes/b.md';
const A0 = 'Alpha note: ship the beta on Friday.\n';
const B0 = 'Beta note: call the vendor.\n';
const MARK = 'merge-text-that-must-never-be-logged-91c2';
const GOOD_PLAN = JSON.stringify({ v: 1, pieces: [{ id: 'api', do: 'add the api route', writes: ['src/api.js'], size: 'small', after: [] }] });

async function mergeWorld(opts = {}) {
  const w = await world(opts);
  await w.beat();
  w.merge = (body) => w.req('POST', MERGE, body);
  w.text = (rel) => (existsSync(join(w.project, rel)) ? readFileSync(join(w.project, rel), 'utf8') : null);
  return w;
}
const file = (path, content, base) => ({ path, content, baseSha256: base });

test('M0 the route is listed and refused while a planner is open', () => {
  const r = ROUTES.find((x) => x.method === 'POST' && x.path === MERGE);
  assert.ok(r, 'POST /v1/team-merge is in ROUTES');
  assert.equal(r.planner, 'refuse');
  assert.equal(r.route, 'team-merge');
});

test('M1 two files under one key: both written exactly, one VERIFIED line each, and ONE undo of the key puts both back', async (t) => {
  const w = await mergeWorld();
  t.after(() => w.stop());
  const a1 = 'Alpha, merged.\n' + MARK + '\n';
  const b1 = 'Beta, merged.\n';
  const r = await w.merge({ cwd: w.project, key: 'piece-api-1', files: [file(A, a1, sha(A0)), file(B, b1, sha(B0))] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.merged, [A, B]);
  assert.equal(r.body.failed, null);
  assert.deepEqual(r.body.skipped, []);
  assert.equal(w.text(A), a1);
  assert.equal(w.text(B), b1);
  // The signed chain: one VERIFIED file.write per merged file, and it verifies.
  assert.equal(w.chainOk().ok, true);
  const verified = w.chainOf('file.write').filter((l) => l.state === 'VERIFIED');
  assert.equal(verified.length, 2, JSON.stringify(w.chainOf('file.write').map((l) => l.state)));
  assert.deepEqual(verified.map((l) => l.readbackDigest).sort(), [sha(a1), sha(b1)].sort());
  assert.equal(w.auditText().includes(MARK), false, 'the chain holds digests, never the text');
  // One restore point for the piece: the key itself, with both files.
  const list = await w.req('POST', '/v1/undo', { list: true });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const point = list.body.value.runs.find((x) => x.run === 'piece-api-1');
  assert.ok(point, JSON.stringify(list.body.value.runs));
  assert.deepEqual([...point.files].sort(), [A, B]);
  const undo = await w.req('POST', '/v1/undo', { run: 'piece-api-1' });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.deepEqual([...undo.body.value.restored].sort(), [A, B]);
  assert.equal(w.text(A), A0);
  assert.equal(w.text(B), B0);
});

test('M2 the base check: a changed second file puts the first back; a changed first file writes nothing; a null base needs an absent file', async (t) => {
  const w = await mergeWorld();
  t.after(() => w.stop());
  // The second file's base is stale: the first is written, then restored inside the route.
  const r = await w.merge({ cwd: w.project, key: 'piece-b-stale', files: [file(A, 'Alpha, merged.\n', sha(A0)), file(B, 'Beta, merged.\n', sha('something else\n'))] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.failed?.path, B);
  assert.match(r.body.failed.reason, /changed since the piece started/);
  assert.deepEqual(r.body.merged, [A], 'what was written before the failure');
  assert.equal(r.body.restored, true);
  assert.deepEqual(r.body.skipped, []);
  assert.equal(w.text(A), A0, 'the first file is back as it was');
  assert.equal(w.text(B), B0, 'nothing of the second file was written');
  const denied = w.chainOf('file.write').filter((l) => l.state === 'DENIED');
  assert.equal(denied.length, 1, 'the refused write is one signed DENIED line');

  // The first file's base is stale: nothing is written at all.
  const r2 = await w.merge({ cwd: w.project, key: 'piece-a-stale', files: [file(A, 'Alpha, again.\n', sha('not it\n')), file(B, 'Beta, again.\n', sha(B0))] });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.failed?.path, A);
  assert.deepEqual(r2.body.merged, []);
  assert.deepEqual(r2.body.skipped, []);
  assert.equal(r2.body.restored, true);
  assert.equal(w.text(A), A0);
  assert.equal(w.text(B), B0);

  // A null base on a file that exists: refused. On a new file: written.
  const r3 = await w.merge({ cwd: w.project, key: 'piece-null-existing', files: [file(A, 'Alpha, overwritten.\n', null)] });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  assert.equal(r3.body.failed?.path, A);
  assert.equal(w.text(A), A0);
  const r4 = await w.merge({ cwd: w.project, key: 'piece-null-new', files: [file('src/new.js', 'export const x = 1;\n', null)] });
  assert.equal(r4.status, 200, JSON.stringify(r4.body));
  assert.equal(r4.body.failed, null);
  assert.deepEqual(r4.body.merged, ['src/new.js']);
  assert.equal(w.text('src/new.js'), 'export const x = 1;\n');
  assert.equal(w.chainOk().ok, true);
});

test('M3 a restore that cannot complete: the first file changed by hand after its write, so the restore skips it and says NOT restored', async (t) => {
  const HAND = 'Alpha, edited by hand after the merge wrote it.\n';
  const w = await mergeWorld({ deps: { teamMergeAfterWrite: async (path) => { if (path === A) writeFileSync(join(w.project, A), HAND); } } });
  t.after(() => w.stop());
  const r = await w.merge({ cwd: w.project, key: 'piece-skip', files: [file(A, 'Alpha, merged.\n', sha(A0)), file(B, 'Beta, merged.\n', sha('stale\n'))] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.failed?.path, B);
  assert.equal(r.body.restored, false);
  assert.ok(r.body.skipped.length > 0, JSON.stringify(r.body));
  assert.equal(r.body.skipped[0].path, A);
  assert.equal(w.text(A), HAND, 'later work is never overwritten by the restore');
  assert.equal(w.text(B), B0);
});

test('M4 refusals: a used key, a key with ":", 51 files, a bad base, a duplicate path, a path outside the folder; nothing is written', async (t) => {
  const w = await mergeWorld();
  t.after(() => w.stop());
  const first = await w.merge({ cwd: w.project, key: 'piece-once', files: [file(A, 'Alpha, once.\n', sha(A0))] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(w.text(A), 'Alpha, once.\n');
  const again = await w.merge({ cwd: w.project, key: 'piece-once', files: [file(A, 'Alpha, twice.\n', sha('Alpha, once.\n'))] });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, 'KEY_USED');
  assert.equal(w.text(A), 'Alpha, once.\n', 'a reused key writes nothing');

  const base = sha('Alpha, once.\n');
  const bads = [
    { cwd: w.project, key: 'piece:with-colon', files: [file(A, 'x', base)] },
    { cwd: w.project, key: '', files: [file(A, 'x', base)] },
    { cwd: w.project, key: 'k'.repeat(81), files: [file(A, 'x', base)] },
    { cwd: w.project, key: 'piece-many', files: Array.from({ length: 51 }, (_, i) => file('m' + i + '.txt', 'x', null)) },
    { cwd: w.project, key: 'piece-none', files: [] },
    { cwd: w.project, key: 'piece-badbase', files: [file(A, 'x', 'abc')] },
    { cwd: w.project, key: 'piece-dup', files: [file(A, 'x', base), file('./' + A, 'y', base)] },
    { cwd: w.project, key: 'piece-longpath', files: [file('p'.repeat(501), 'x', null)] },
    { cwd: w.project, key: 'piece-nocontent', files: [{ path: A, baseSha256: base }] },
    { cwd: w.userHome, key: 'piece-home', files: [file(A, 'x', base)] },
    { key: 'piece-nocwd', files: [file(A, 'x', base)] },
  ];
  for (const b of bads) {
    const r = await w.merge(b);
    assert.equal(r.status, 400, JSON.stringify(b).slice(0, 120) + ' -> ' + JSON.stringify(r.body));
    assert.equal(r.body.code, 'BAD_REQUEST');
  }
  assert.equal(w.text(A), 'Alpha, once.\n');
  assert.equal(existsSync(join(w.project, 'm0.txt')), false);

  // A path outside the folder: the write's own check refuses it; nothing appears outside.
  const out = await w.merge({ cwd: w.project, key: 'piece-outside', files: [file('../escape.txt', 'pwned\n', null)] });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.failed?.path, '../escape.txt');
  assert.equal(typeof out.body.failed.reason, 'string');
  assert.ok(out.body.failed.reason.length > 0);
  assert.deepEqual(out.body.merged, []);
  assert.deepEqual(out.body.skipped, []);
  assert.equal(existsSync(join(w.userHome, 'escape.txt')), false);
  assert.equal(w.chainOk().ok, true);
});

test('M5 a stale sign-in: 409 SIGNIN_STALE and nothing is written (S2c r2: the route sends one on-demand heartbeat first, so the cloud keeps failing (503) here; the refusal says the not-fresh words)', async (t) => {
  // A cloud the test controls: the route's one on-demand heartbeat (freshNow) must not make the sign-in fresh.
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const w = await mergeWorld({ deps: { fetch } });
  t.after(() => w.stop());
  cloud.beat = 503;
  w.set(w.now() + 30 * 24 * 60 * 60_000); // far past the fresh window, no heartbeat
  const r = await w.merge({ cwd: w.project, key: 'piece-stale', files: [file(A, 'Alpha, stale.\n', sha(A0))] });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'SIGNIN_STALE');
  assert.equal(r.body.error, STALE_WORDS);
  assert.equal(w.text(A), A0);
  assert.equal(w.chainOf('file.write').length, 0);
});

test('M6 while a plan is being made the merge answers 409 PLANNER_OPEN and writes nothing', async (t) => {
  const w = await mergeWorld({ planner: { replySeq: GOOD_PLAN, args: ['--delay-ms', '1500'] } });
  t.after(() => w.stop());
  const planning = w.req('POST', '/v1/team-plan', { cwd: w.project, goal: 'add an api route', files: ['src/index.js'] });
  await w.plannerOpen();
  const r = await w.merge({ cwd: w.project, key: 'piece-during-plan', files: [file(A, 'Alpha, during the plan.\n', sha(A0))] });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'PLANNER_OPEN');
  assert.equal(w.text(A), A0);
  const p = await planning;
  assert.equal(p.status, 200, JSON.stringify(p.body));
  // Once the turn is over the same key still works: the refused call never took it.
  const after = await w.merge({ cwd: w.project, key: 'piece-during-plan', files: [file(A, 'Alpha, after the plan.\n', sha(A0))] });
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(w.text(A), 'Alpha, after the plan.\n');
});
