// I11 (doc E9, 5.8): NO SILENT STOP. A damaged schedule file, a failed audit, a stale sign-in, a STOP or STOP-ALL
// file, a run held, quarantined or damaged, a lost slot (job-fire.test.mjs), `done_nothing` and `done_partial` are all
// visible in `job list` (GET /v1/jobs {jobs, health}). Today a damaged schedules file or a failed audit makes tick()
// return [] with no line anywhere (schedules.mjs:304-306).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { MIN, SLOT, planText, runCli, world } from './job-helpers.mjs';

const GOOD = planText([['reports/brief.md', 'The brief.\n']]);
const health = async (w) => { const r = await w.req('GET', '/v1/jobs'); assert.equal(r.status, 200, 'GET /v1/jobs answered ' + r.status + ' ' + JSON.stringify(r.body)); assert.ok(Array.isArray(r.body.health), 'GET /v1/jobs has a health list: ' + JSON.stringify(r.body).slice(0, 200)); return r.body.health.join('\n'); };

test('I11 health: a damaged schedules file is a health line, and nothing fires meanwhile (the file is never overwritten)', async () => {
  const w = await world({ planner: { reply: GOOD } });
  try {
    await w.create();
    writeFileSync(join(w.home, 'data', 'schedules.json'), '{ this is not json');
    assert.match(await health(w), /schedule.*damaged|damaged.*schedule/i);
    await w.fireAt(SLOT);
    assert.equal(w.agentCalls(), 0);
    assert.equal(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8'), '{ this is not json', 'the damaged file is never overwritten');
  } finally { await w.stop(); }
});

test('I11 health: a failed audit is a health line (auditFailed), not a silent empty tick', async () => {
  let fail = false;
  const at = { audit: null };
  const faulty = { ...fsp, open: async (path, flags, mode) => { const fh = await fsp.open(path, flags, mode); if (path !== at.audit) return fh;
    return { appendFile: (d) => { if (fail) { const e = new Error('injected audit failure'); e.code = 'EIO'; throw e; } return fh.appendFile(d); }, datasync: () => fh.datasync(), close: () => fh.close() }; } };
  const w = await world({ planner: { reply: GOOD }, deps: { fsp: faulty } });
  at.audit = w.h.paths.audit;
  try {
    await w.create();
    fail = true;
    await w.create({ name: 'second' }, { expect: null }); // this write cannot be made durable: the audit latches
    assert.match(await health(w), /audit/i);
  } finally { fail = false; await w.stop(); }
});

test('I11 health: a stale sign-in is a health line', async () => {
  const w = await world();
  try {
    await w.create();
    await w.at(w.now() + 10 * MIN, { beat: false });
    assert.match(await health(w), /sign-in|fresh/i);
    await w.beat();
    assert.doesNotMatch(await health(w), /sign-in|fresh/i, 'and it clears when the heartbeat answers');
  } finally { await w.stop(); }
});

test('I11 health: a STOP file and the STOP-ALL file are health lines naming what they stop', async () => {
  const w = await world();
  try {
    const { id } = await w.create();
    await w.req('POST', '/v1/jobs/stop', { id });
    assert.match(await health(w), new RegExp('stop.*' + id.slice(0, 8) + '|' + id.slice(0, 8) + '.*stop', 'i'));
    await w.req('POST', '/v1/jobs/start', { id });
    assert.doesNotMatch(await health(w), /stop/i);
    mkdirSync(w.jobsDir, { recursive: true });
    writeFileSync(join(w.jobsDir, 'STOP-ALL'), JSON.stringify({ at: 1, by: 'test' }));
    assert.match(await health(w), /stop-all|all jobs/i);
  } finally { await w.stop(); }
});

test('I11 health: `scarloop job list` prints each job (id, name, next slot in its zone and in UTC), the runs with their outcome in their own words, and the health lines, with no raw control characters', async () => {
  const w = await world({ planner: { reply: JSON.stringify({ v: 1, summary: 'nothing', steps: [] }) } });
  try {
    const { id, slotAt } = await w.fireJob({ name: 'morning brief' });
    await w.settled(id, slotAt);
    await w.at(w.now() + 10 * MIN, { beat: false });
    const r = await runCli(w, ['job', 'list'], { tty: false });
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /usage: scarloop <command>/);
    assert.match(r.stdout, new RegExp(id.slice(0, 8)));
    assert.match(r.stdout, /morning brief/);
    assert.match(r.stdout, /done_nothing/, 'the outcome is in its own words');
    assert.match(r.stdout, /sign-in|fresh/i, 'the health line is printed');
    assert.doesNotMatch(r.stdout, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  } finally { await w.stop(); }
});

test('I11 health: `scarloop job` with an unknown subcommand is a usage error that names job create, job list, job stop, job start and job verify', async () => {
  const w = await world();
  try {
    const r = await runCli(w, ['job', 'frobnicate'], { tty: false });
    assert.notEqual(r.code, 0);
    for (const sub of ['create', 'list', 'stop', 'start', 'verify']) assert.match(r.stderr, new RegExp('job ' + sub + '\\b'), 'usage names `job ' + sub + '`: ' + r.stderr.slice(0, 200));
  } finally { await w.stop(); }
});
