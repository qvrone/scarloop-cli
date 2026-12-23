// and the create rows of section 9: BL1, M19, M20. The owner approves one envelope once; the harness trusts nothing
// from the CLI (the code is sha256(spec)[:8], any caller can compute it, and the terminal test lives in the CLI).
// Through the real harness and the signed chain on a fake clock; the planner is the fake agent and no Scarloop model
// exists (makeProvider throws).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertJobRefusal, baseSpec, canonical, DEVICE, hashOf, runCli, sha, world } from './job-helpers.mjs';
import { scriptedFetch } from './helpers.mjs';
import { STALE_WORDS } from '../src/fresh-words.mjs';

const GH = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'; // key-shaped (36 characters after ghp_); the test checks the scanner sees it

const pairs = (w, tool) => w.chain().filter((l) => l.tool === tool);

test('C2 create: a valid envelope with its hash makes spec.json (0400), a job entry with job.specHash and no session, and two VERIFIED signed pairs', async () => {
  const w = await world();
  try {
    const { id, spec, hash, res } = await w.create();
    assert.match(String(id), /^[0-9a-f-]{36}$/);
    const specFile = join(w.jobDir(id), 'spec.json');
    assert.equal(statSync(specFile).mode & 0o777, 0o400, 'the approved envelope is read-only');
    assert.equal(hashOf(JSON.parse(readFileSync(specFile, 'utf8'))), hash, 'the file holds exactly the approved spec');
    const sched = await w.req('GET', '/v1/schedules');
    const entry = JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules.find((x) => x.id === id);
    assert.ok(entry, 'the entry is in schedules.json under the job id');
    assert.deepEqual(entry.job, { specHash: hash });
    assert.equal(entry.sessionId ?? null, null, 'a job entry has no session');
    assert.ok(sched.body.schedules.some((x) => x.id === id && /job/i.test(JSON.stringify(x))), 'the schedule view labels it a job');
    const sp = pairs(w, 'local.job.spec');
    assert.deepEqual(sp.map((l) => l.state), ['PENDING', 'VERIFIED']);
    assert.equal(sp[1].ruleId, 'local.job');
    assert.equal(sp[1].ruleVersion, 1);
    assert.equal(sp[0].actionDigest, sha(canonical({ tool: 'local.job.spec', args: { job: id, specHash: hash } })));
    assert.equal(sp[1].readbackDigest, sha(readFileSync(specFile)), 'the read-back is the digest of spec.json');
    const sc = pairs(w, 'schedule.create');
    assert.deepEqual(sc.map((l) => l.state), ['PENDING', 'VERIFIED']);
    assert.equal(w.chainOk().ok, true);
  } finally { await w.stop(); }
});

test('C2 create: the harness trusts nothing from the CLI: a wrong approvedHash, a spec changed after it was hashed, and a missing hash are 409/400 and create nothing', async () => {
  const w = await world();
  try {
    const spec = baseSpec(w.project);
    const wrong = await w.req('POST', '/v1/jobs', { spec, approvedHash: sha('something else') });
    assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
    assert.match(JSON.stringify(wrong.body), /hash|approved|match/i, 'it says why');
    const edited = await w.req('POST', '/v1/jobs', { spec: { ...spec, writeScope: ['reports/', 'notes/'] }, approvedHash: hashOf(spec) });
    assert.equal(edited.status, 409, 'the hash is of the spec as sent');
    assert.match(JSON.stringify(edited.body), /hash|approved|match/i);
    const none = await w.req('POST', '/v1/jobs', { spec });
    assert.ok([400, 409].includes(none.status), 'no hash: ' + none.status);
    assert.equal(pairs(w, 'local.job.spec').length, 0, 'nothing was signed');
    assert.equal(existsSync(w.jobsDir) ? (await import('node:fs')).readdirSync(w.jobsDir).length : 0, 0, 'no job folder');
    assert.deepEqual(JSON.parse(readFileSync(join(w.home, 'data', 'schedules.json'), 'utf8')).schedules ?? [], []);
  } finally { await w.stop(); }
});

test('C2 create: lintSpec runs at the harness: a scope over .github/ is 400 and signs nothing', async () => {
  const w = await world();
  try {
    const r = await w.create({ writeScope: ['.github/'] }, { expect: 400 });
    assert.equal(r.res.status, 400);
    assert.match(JSON.stringify(r.res.body), /github|scope|writeScope/i);
    assert.equal(w.chain().filter((l) => l.tool.startsWith('local.job')).length, 0);
  } finally { await w.stop(); }
});

test('C2 create: a stale sign-in is refused (409): the heartbeat must be fresh (S2c r2: the route sends one on-demand heartbeat first, so the cloud keeps failing here; the refusal is SIGNIN_STALE with the not-fresh words)', async () => {
  // A cloud the test controls: it answers the boot heartbeat, then fails (503), so the route's one on-demand heartbeat cannot make the sign-in fresh.
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const w = await world({ deps: { fetch } });
  try {
    cloud.beat = 503;
    await w.at(w.now() + 10 * 60_000, { beat: false }); // ten minutes with no heartbeat: not fresh
    const r = await w.create({}, { expect: 409 });
    assert.equal(r.res.body.code, 'SIGNIN_STALE', JSON.stringify(r.res.body));
    assert.equal(r.res.body.error, STALE_WORDS);
    assert.equal(w.chain().filter((l) => l.tool === 'local.job.spec').length, 0, 'nothing was created');
  } finally { await w.stop(); }
});

test('C2 create: at most MAX_ACTIVE (20) active entries: the 21st job is refused 409', async () => {
  const w = await world();
  try {
    for (let n = 0; n < 20; n += 1) await w.create({ name: 'job ' + n });
    const r = await w.create({ name: 'job 21' }, { expect: 409 });
    assert.match(JSON.stringify(r.res.body), /active|at most/i);
  } finally { await w.stop(); }
});

test('BL1 create: a spec with model acp:codex, acp:opencode, acp:gemini or acp:antigravity is refused PLANNER_AGENT_UNSUPPORTED', async () => {
  const w = await world({ agents: { codex: { command: process.execPath, args: [], label: 'codex' } } });
  try {
    for (const agent of ['codex', 'opencode', 'gemini', 'antigravity']) {
      const r = await w.create({ model: 'acp:' + agent }, { expect: null });
      assert.equal(r.res.status, 400, agent + ' answered ' + r.res.status + ' ' + JSON.stringify(r.res.body));
      assert.match(JSON.stringify(r.res.body), /PLANNER_AGENT_UNSUPPORTED/, agent);
    }
    assert.equal(pairs(w, 'local.job.spec').length, 0);
  } finally { await w.stop(); }
});

test('BL1 create: the Claude agent must be in acpAgents and on PATH, else the job is not created', async () => {
  const w = await world({ deps: { acpAgents: { claude: { command: 'no-such-claude-agent-xyz', args: [], label: 'Claude' } } } });
  try {
    const r = await w.create({}, { expect: null });
    assert.ok([400, 412].includes(r.res.status), 'answered ' + r.res.status + ' ' + JSON.stringify(r.res.body));
    assert.match(JSON.stringify(r.res.body), /not installed|PATH|not found|claude/i);
    assert.equal(pairs(w, 'local.job.spec').length, 0);
  } finally { await w.stop(); }
});

test('M20 create: a task holding a key-shaped string is refused (the outbound scan), nothing is signed or written', async () => {
  const w = await world();
  try {
    const runtime = await import('../dist/runtime.mjs');
    assert.equal(runtime.scanOutboundBody(GH).ok, false, 'the scanner this test relies on sees the string');
    const r = await w.create({ task: 'Use the token ' + GH + ' to call the API.' }, { expect: null });
    assert.equal(r.res.status, 400, JSON.stringify(r.res.body));
    assert.match(JSON.stringify(r.res.body), /secret|key|outbound|token/i);
    assert.equal(pairs(w, 'local.job.spec').length, 0);
    assert.ok(!w.auditText().includes(GH), 'the secret is not in the signed chain');
  } finally { await w.stop(); }
});

// ------------------------------------------------------------------------------------------------ the CLI (C1) ----

test('C1 cli: `job create <file>` refuses unless stdin is a terminal: with no terminal nothing is posted and no job exists', async () => {
  const w = await world();
  try {
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(baseSpec(w.project)));
    const r = await runCli(w, ['job', 'create', file], { tty: false });
    assertJobRefusal(assert, r, /terminal/i);
    assert.equal(pairs(w, 'local.job.spec').length, 0);
    assert.equal(w.chain().filter((l) => l.tool === 'schedule.create').length, 0);
  } finally { await w.stop(); }
});

test('C1 cli: the card shows the task, the schedule in its zone and in UTC, the resolved project, every input and prefix, overwrite, every cap, the model sentence, the Anthropic sentence and the code; the right code creates the job', async () => {
  const w = await world();
  try {
    const spec = baseSpec(w.project);
    const code = hashOf(spec).slice(0, 8);
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const r = await runCli(w, ['job', 'create', file], { typed: code, when: code });
    assert.equal(r.code, 0, r.stderr + r.terminal);
    const card = r.terminal;
    for (const [what, re] of [['task', /Read the notes and write one short brief\./], ['zone', /Asia\/Kolkata/], ['UTC', /06:30 UTC|2026-11-16 06:30/], ['project', new RegExp(w.project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))],
      ['input', /notes\/a\.md/], ['prefix', /reports\//], ['overwrite', /overwrite/i], ['maxSteps', /4/], ['maxTurns', /3/], ['model', /your Claude over ACP; Scarloop's own model is never used/],
      ['anthropic', /the text of these inputs is sent to Anthropic through your Claude account/], ['code', new RegExp(code)]]) assert.match(card, re, 'the card lacks ' + what);
    assert.equal(pairs(w, 'local.job.spec').filter((l) => l.state === 'VERIFIED').length, 1);
    assert.match(r.stdout, /[0-9a-f]{8}/, 'it prints the job id');
  } finally { await w.stop(); }
});

test('C1 cli: a wrong code creates nothing', async () => {
  const w = await world();
  try {
    const spec = baseSpec(w.project);
    const code = hashOf(spec).slice(0, 8);
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const r = await runCli(w, ['job', 'create', file], { typed: '00000000', when: code });
    assertJobRefusal(assert, r, /code|not match|not approved|cancel/i);
    assert.match(r.terminal, new RegExp(code), 'the card was shown before the code was refused');
    assert.equal(pairs(w, 'local.job.spec').length, 0);
    assert.equal(w.chain().filter((l) => l.tool === 'schedule.create').length, 0);
  } finally { await w.stop(); }
});

test('M19 cli: the card shows \\u{202e} literally and never the raw character; the task with it is refused at lint', async () => {
  const w = await world();
  try {
    const spec = baseSpec(w.project, { task: 'Write the brief\u202e txt.exe' });
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const r = await runCli(w, ['job', 'create', file], { typed: hashOf(spec).slice(0, 8), when: hashOf(spec).slice(0, 8) });
    const all = r.terminal + r.stdout + r.stderr;
    assert.ok(all.includes('\\u{202e}'), 'the escape is shown: ' + JSON.stringify(all.slice(0, 400)));
    assert.ok(!all.includes('\u202e'), 'the raw bidi character is never printed');
    assertJobRefusal(assert, r, null);
    assert.equal(pairs(w, 'local.job.spec').length, 0);
  } finally { await w.stop(); }
});

test('Z15 cli: ZWNJ and ZWJ pass lintSpec (Indic text needs them), so the CARD is the only place they are shown: name, task and a scope prefix print them as \\u{200c} and \\u{200d}, never as the raw characters', async () => {
  const w = await world();
  try {
    const spec = baseSpec(w.project, { name: 'brief\u200c', task: 'Write the brief\u200d now', writeScope: ['reports/a\u200db/'] });
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const code = hashOf(spec).slice(0, 8);
    const r = await runCli(w, ['job', 'create', file], { typed: code, when: code });
    const card = r.terminal;
    assert.match(card, /name:\s+brief\\u\{200c\}/, 'the name shows the ZWNJ: ' + JSON.stringify(card.slice(0, 300)));
    assert.match(card, /task:\s+Write the brief\\u\{200d\} now/, 'the task shows the ZWJ');
    assert.match(card, /writes in:.*a\\+u\{200d\}b/, 'the scope prefix shows the ZWJ');
    assert.ok(!card.includes('\u200c') && !card.includes('\u200d'), 'a raw joiner never reaches the card');
  } finally { await w.stop(); }
});

test('Z15 cli: a project folder and an input path that carry a ZWJ are shown with the escape on the card (the project and reads lines)', async () => {
  const w = await world();
  try {
    const { mkdirSync, realpathSync } = await import('node:fs');
    const odd = join(w.userHome, 'proj\u200d2');
    mkdirSync(join(odd, 'notes'), { recursive: true });
    mkdirSync(join(odd, 'reports'), { recursive: true });
    const spec = baseSpec(realpathSync(odd), { inputs: [{ path: 'notes/a\u200d.md' }] });
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const code = hashOf(spec).slice(0, 8);
    const r = await runCli(w, ['job', 'create', file], { typed: code, when: code });
    const card = r.terminal;
    assert.match(card, /project:.*proj\\+u\{200d\}2/, 'the project shows the ZWJ: ' + JSON.stringify(card.slice(0, 400)));
    assert.match(card, /reads:.*a\\+u\{200d\}\.md/, 'the input shows the ZWJ');
    assert.ok(!card.includes('\u200d'), 'a raw joiner never reaches the card');
  } finally { await w.stop(); }
});

test('M19 cli: an ESC-bearing task is refused at lint and the card is printed through plain/safeText (no raw ESC reaches the terminal)', async () => {
  const w = await world();
  try {
    const spec = baseSpec(w.project, { task: 'brief\u001b[2J\u001b[31m done' });
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const r = await runCli(w, ['job', 'create', file], { typed: hashOf(spec).slice(0, 8), when: hashOf(spec).slice(0, 8) });
    assertJobRefusal(assert, r, /control|escape|character|refus|lint|not allowed/i);
    assert.ok(!(r.terminal + r.stdout + r.stderr).includes('\u001b'), 'no raw ESC was printed');
    assert.equal(pairs(w, 'local.job.spec').length, 0);
  } finally { await w.stop(); }
});

test('C1 cli: the project is canonicalised BEFORE hashing: a symlinked project is refused with the real path named (M17)', async () => {
  const w = await world();
  try {
    const { symlinkSync } = await import('node:fs');
    const link = join(w.userHome, 'proj-link');
    symlinkSync(w.project, link);
    const spec = baseSpec(link);
    const file = join(w.scratch, 'envelope.json');
    writeFileSync(file, JSON.stringify(spec));
    const r = await runCli(w, ['job', 'create', file], { typed: hashOf(spec).slice(0, 8), when: hashOf(spec).slice(0, 8) });
    assertJobRefusal(assert, r, null);
    assert.ok((r.stderr + r.terminal).includes(w.project), 'it names the real path: ' + (r.stderr + r.terminal).slice(0, 300));
    assert.equal(pairs(w, 'local.job.spec').length, 0);
  } finally { await w.stop(); }
});
