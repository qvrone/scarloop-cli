// The live role driver (src/roles-live.mjs), `scarloop roles`, and the two blocks under `scarloop steps`
// (src/plan-blocks.mjs). Real: the CLI, the role-capability library (dist/roles.mjs, unchanged), the real role data
// (the seed sources on this machine), the steps reasoner (dist/steps.mjs), the router's tables and the real ACP client
// (acpRunOnce). Faked: the person's harness. Its ACP runs answer from the committed example replay
// (libs/agent-runtime/src/role-capability/replay/2026-11-24-example/), byte for byte: the task text's sha256 names the
// MANIFEST entry, and the run's text is that entry's committed log. No model, no network, no window.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.mjs';
import { makeDeps } from './helpers.mjs';
import { DATA_CHANGED, NOT_ACP_ROLES, RERUN_LINE, loadRoleLib, roleCard, roleDirOf } from '../src/roles-live.mjs';
import { AGENT_HEAD, DRY_RUN_LINE, WHO_HEAD } from '../src/plan-blocks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPLAY = join(here, '../../../libs/agent-runtime/src/role-capability/replay/2026-11-24-example');
const ROLES_BUNDLE = join(here, '../dist/roles.mjs');
const STEPS_BUNDLE = join(here, '../dist/steps.mjs');
const SEED_ROOT = process.env.SEED_SOURCES_DIR || join(homedir(), '.scarloop', 'seed-sources');
const LIVE = existsSync(SEED_ROOT) && existsSync(ROLES_BUNDLE) && existsSync(join(REPLAY, 'MANIFEST.json'));
const SKIP = LIVE ? false : 'needs the seed sources (' + SEED_ROOT + '), dist/roles.mjs (npm run build) and the example replay';
const BRIEF = existsSync(join(REPLAY, 'brief.txt')) ? readFileSync(join(REPLAY, 'brief.txt'), 'utf8') : '';
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const lines = (t) => String(t).split('\n').filter((l, i, a) => !(l === '' && i === a.length - 1));
/** A refused card prints only these (B2): zero role lines. */
const REFUSED_ONLY = /^(the role card needs |reader: |REFUSED |PLAN FAULT |GAP role_card_incomplete |role card refused: run scarloop roles --rerun$)/;

/**
 * The fake harness. Every POST /v1/acp-runs is one turn: its prompt's sha256 picks the next unused MANIFEST entry of
 * the committed replay with that taskSha256 (a reader task answers its reads 1, 2, 3 in file order), and the run's text
 * is that entry's committed log. toolOn: that file's turn also emits a tool stream event (W9). timeoutOn: that file's
 * turn throws a timeout (W5). POST /v1/acp-models answers a probe; nothing else is known.
 */
function fakeAcp({ toolOn = null, timeoutOn = null, events = null, probeFail = false } = {}) {
  const opts = { toolOn, timeoutOn, probeFail };
  const m = JSON.parse(readFileSync(join(REPLAY, 'MANIFEST.json'), 'utf8'));
  const bySha = new Map();
  for (const f of Object.keys(m).sort()) bySha.set(m[f].taskSha256, [...(bySha.get(m[f].taskSha256) ?? []), f]);
  const used = new Map();
  const runs = [];
  const answered = [];
  const probes = [];
  const probeCwds = [];
  const socket = '/fake/a32.sock';
  async function harnessStream(_sock, path, body, onEvent) {
    if (path !== '/v1/acp-runs') throw new Error('the fake knows only /v1/acp-runs, got ' + path);
    runs.push({ ...body, cwdExisted: existsSync(body.cwd), cwdEntries: existsSync(body.cwd) ? readdirSync(body.cwd).length : -1 });
    events?.push('CALL');
    const k = sha(body.prompt);
    const n = used.get(k) ?? 0;
    used.set(k, n + 1);
    const file = (bySha.get(k) ?? [])[n];
    onEvent({ type: 'run', cancelToken: 'tok-' + runs.length });
    if (!file) return { status: 502, body: { error: 'the fake has no committed answer for this task', code: 'NO_ANSWER' } };
    answered.push(file);
    // A timed-out turn gave no answer, so its committed answer is still the next one for that task.
    if (opts.timeoutOn === file) { used.set(k, n); throw new Error('the run timed out (fake)'); }
    onEvent({ type: 'started', agent: body.agent, model: null });
    if (opts.toolOn === file) onEvent({ type: 'acp', kind: 'tool', title: 'Read', status: 'completed' });
    onEvent({ type: 'acp', kind: 'text', text: readFileSync(join(REPLAY, m[file].logFile), 'utf8') });
    return { status: 200, body: { agent: body.agent, stopReason: 'end_turn', writes: 0, restorePoint: null, unasked: [] } };
  }
  async function harnessRequest(_sock, method, path, body) {
    if (method === 'POST' && path === '/v1/acp-models') {
      probes.push(body?.agent);
      probeCwds.push(body?.cwd);
      // Like the real harness: a relative cwd is refused with a 400; probeFail refuses every probe (W8c).
      if (opts.probeFail || typeof body?.cwd !== 'string' || !isAbsolute(body.cwd)) {
        return { status: 400, body: { error: 'cwd must be an existing folder inside your home folder (fake)' } };
      }
      const offered = body?.agent === 'claude' ? ['haiku', 'sonnet', 'opus'] : ['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high'];
      return { status: 200, body: { agent: body?.agent, offered, current: offered[0], agentInfo: null, probedAt: '2026-11-24T04:00:00.000Z' } };
    }
    if (method === 'POST' && (path === '/v1/agent-runs/answer' || path === '/v1/agent-runs/cancel')) return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: 'not in the fake harness' } };
  }
  return { ctx: { socket, harnessStream, harnessRequest }, runs, answered, probes, probeCwds, manifest: m, opts };
}

/** A fresh scarloop home and a fresh person's home (acp-scratch goes under it); removed by done(). */
function setup(fakeOpts = {}, envOver = {}) {
  const home = mkdtempSync(join(tmpdir(), 'qa32-home-'));
  const homeDir = mkdtempSync(join(tmpdir(), 'qa32-user-'));
  // The temp scarloop home has no seed-sources folder, so the real seed root is named here (loadRoleLib's default is now
  // <scarloop home>/seed-sources).
  const env = { SEED_SOURCES_DIR: SEED_ROOT, ...process.env, ...envOver };
  for (const k of ['SCARLOOP_STEPS_RUN_MODEL', 'SCARLOOP_ROUTER_HOME']) if (!Object.hasOwn(envOver, k)) delete env[k];
  const fake = fakeAcp(fakeOpts);
  const deps = { ...makeDeps({ home, cwd: homeDir, homeDir }), pretty: null, terminal: null, env, acpHarness: fake.ctx, onInterrupt: () => () => {} };
  const done = () => { rmSync(home, { recursive: true, force: true }); rmSync(homeDir, { recursive: true, force: true }); };
  return { home, homeDir, deps, fake, done, dir: roleDirOf(deps, sha(BRIEF)) };
}
const roles = (deps, ...args) => main(['roles', ...args], deps);
const committedCard = async () => (await import('../dist/roles.mjs')).pipeline(REPLAY);
const assertNoRoleLines = (out) => {
  const ls = lines(out);
  assert.ok(ls.some((l) => /^(REFUSED |GAP role_card_incomplete )/.test(l)), 'a refusal is printed:\n' + out);
  for (const l of ls) assert.match(l, REFUSED_ONLY, 'a refused card prints no role line');
  assert.equal(ls[ls.length - 1], RERUN_LINE);
};
/** An agent line (W7, W7b): its own shape, starting with "agent for", never with a step number. */
const AGENT_LINE = /^ {2}agent for \S+ → (small|medium|large), .+ {2}\(why: row s\.r\d+ \(.+\); .+\)$/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function stepShapes(planLines) {
  const ids = [...new Set(planLines.flatMap((l) => { const m = /^\s+(?:-> )?\d+ ([a-z][\w-]*\.[\w.-]*\w)/.exec(l); return m ? [m[1]] : []; }))];
  assert.ok(ids.length >= 2, 'the plan prints its step lines:\n' + planLines.join('\n'));
  return [
    ['STEPS-CMD-2 order', /^\s+\d (bf\.\w+)\s/m],
    ['STEPS-CMD-2 1 bf.red', /1 bf\.red/], ['STEPS-CMD-2 2 bf.locate', /2 bf\.locate/],
    ['STEPS-CMD-2 3 bf.fix', /3 bf\.fix/], ['STEPS-CMD-2 4 bf.green', /4 bf\.green/],
    ['STEPS-CMD-4 -> 8 ml.monitor', /-> 8 ml\.monitor/],
    ['STEPS-CMD-1 ASK', /ASK {2}cause_unclear/], ['STEPS-CMD-3 MISSING', /MISSING {2}test_cmd/],
    ['steps.mjs paint ASK/MISSING', /^\s+(ASK|MISSING)\s/],
    ['W7 plan order', /^ {2}(-> )?\d+ \S/],
    ...ids.flatMap((id) => [
      ['numbered ' + id, new RegExp('\\d+ ' + esc(id) + '(\\s|$)')],
      ['step line of ' + id, new RegExp('^\\s+(-> )?\\d+ ' + esc(id))],
    ]),
  ];
}
const assertNoStepShape = (block, planLines) => {
  const shapes = stepShapes(planLines);
  for (const l of block) for (const [name, re] of shapes) assert.doesNotMatch(l, re, 'W7b: a block line reads as a plan step line (' + name + ')');
};
const filesUnder = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [join(d, e.name), ...filesUnder(join(d, e.name))] : [join(d, e.name)]));

test('A32 W1: the live driver writes a folder whose card equals the committed replay\'s, line for line; checkManifest and checkLogs refuse nothing; each turn is a fresh read session in an empty scratch folder', { skip: SKIP }, async () => {
  const t = setup();
  try {
    const r = await roles(t.deps, BRIEF, '--yes-roles');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const L = await import('../dist/roles.mjs');
    const want = await committedCard();
    assert.equal(want.refusals.length, 0, 'the committed replay itself is clean');
    const got = L.pipeline(t.dir);
    assert.deepEqual(got.card.lines, want.card.lines);
    // B1: the live folder passes the checks by itself
    const lib = await loadRoleLib(t.deps);
    assert.deepEqual(L.checkManifest(lib.d, L.readReplay(t.dir)), []);
    const m = JSON.parse(readFileSync(join(t.dir, 'MANIFEST.json'), 'utf8'));
    assert.deepEqual(L.checkLogs(t.dir, m), []);
    assert.equal(existsSync(join(t.dir, 'EXPECTED.json')), false, 'no EXPECTED.json is written');
    assert.deepEqual(Object.keys(m).sort(), Object.keys(t.fake.manifest).sort(), 'the same turns as the committed run');
    for (const [f, e] of Object.entries(m)) {
      assert.deepEqual(Object.keys(e).sort(), ['logFile', 'taskSha256']);
      assert.ok(readFileSync(join(t.dir, e.logFile), 'utf8').startsWith('task-sha256: ' + e.taskSha256 + '\n'), f + ' log starts with its task header');
    }
    // One fresh ACP session per turn, mode read, in its own empty folder under ~/acp-scratch/, removed after
    assert.equal(t.fake.runs.length, Object.keys(m).length);
    assert.equal(new Set(t.fake.runs.map((x) => x.cwd)).size, t.fake.runs.length, 'every turn has its own folder');
    for (const [i, x] of t.fake.runs.entries()) {
      assert.equal(x.agent, 'claude');
      assert.equal(x.mode, 'read');
      assert.equal(x.model, undefined, 'acp:claude: the agent\'s own model, never another');
      assert.equal(x.cwd, join(t.homeDir, 'acp-scratch', 'roles-' + sha(BRIEF) + '-' + (i + 1)));
      assert.equal(x.cwdExisted, true);
      assert.equal(x.cwdEntries, 0, 'the folder is empty');
      assert.equal(existsSync(x.cwd), false, 'the folder is removed after the turn');
    }
  } finally { t.done(); }
});

test('A32 W2: a second run of the same brief makes zero ACP calls, and the card is identical', { skip: SKIP }, async () => {
  const t = setup();
  try {
    const a = await roles(t.deps, BRIEF, '--yes-roles');
    assert.equal(a.code, 0, a.stdout);
    const calls = t.fake.runs.length;
    assert.ok(calls > 0);
    const b = await roles(t.deps, BRIEF);
    assert.equal(b.code, 0, b.stdout);
    assert.equal(t.fake.runs.length, calls, 'the cache: zero calls');
    const card = (out) => { const ls = lines(out); return ls.slice(ls.findIndex((l) => l.startsWith('brief: ')), -1); };
    assert.deepEqual(card(b.stdout), card(a.stdout));
    assert.match(lines(b.stdout).at(-1), /from the cache, no model turn/);
  } finally { t.done(); }
});

test('A32 W3: on a miss the cost line comes before any call, its formalizer numbers are the characters sent, the reader cost is exact; --no-ask and no terminal make zero calls', { skip: SKIP }, async () => {
  const events = [];
  const t = setup({ events });
  try {
    const r = await roleCard(t.deps, BRIEF, { consent: 'yes', onLine: (l) => events.push('LINE ' + l) });
    assert.equal(r.status, 'card', r.refusals.join('\n'));
    const cost = events.findIndex((e) => e.startsWith('LINE the role card needs model turns on your Claude (acp:claude): formalizer: '));
    assert.ok(cost >= 0, events.join('\n'));
    assert.ok(cost < events.indexOf('CALL'), 'the cost line is said before the first call');
    const [, P, chars] = /formalizer: (\d+) turns, ([\d,]+) chars; then at most ([\d,]+) more turns, at most ([\d,]+) chars/.exec(events[cost]);
    const sent = t.fake.runs.slice(0, Number(P));
    assert.ok(t.fake.answered.slice(0, Number(P)).every((f) => /^formalizer\.part-/.test(f)), 'the first P turns are the formalizer parts');
    assert.equal(sent.reduce((n, x) => n + x.prompt.length, 0), Number(chars.replace(/,/g, '')), 'the printed formalizer characters are the characters sent');
    const rl = events.find((e) => e.startsWith('LINE reader: '));
    const [, turns, rchars] = /reader: \d+ batch\(es\) x 3 reads = (\d+) turns, ([\d,]+) chars/.exec(rl);
    const callAt = events.flatMap((e, i) => (e === 'CALL' ? [i] : []));
    assert.ok(events.indexOf(rl) > callAt[Number(P) - 1] && events.indexOf(rl) < callAt[Number(P)], 'the reader cost is said after the formalizer, before the first read');
    const readers = t.fake.runs.filter((_, i) => /^reader-/.test(t.fake.answered[i]));
    assert.equal(readers.length, Number(turns));
    assert.equal(readers.reduce((n, x) => n + x.prompt.length, 0), Number(rchars.replace(/,/g, '')));
  } finally { t.done(); }
  for (const consent of ['no-ask', undefined]) {
    const u = setup();
    try {
      const r = await roleCard(u.deps, BRIEF, { consent });
      assert.equal(u.fake.runs.length, 0, 'zero calls');
      assert.equal(r.status, 'skipped');
      assert.match(r.lines[0], /^the role card needs model turns/);
      assert.match(r.lines[1], consent === 'no-ask' ? /^role card skipped \(--no-ask\)/ : /^role card not made: nobody said yes at a terminal/);
      assert.equal(existsSync(u.dir), false, 'nothing is written');
    } finally { u.done(); }
  }
});

test('A32 W3b: the cap after the formalizer is enforced: the driver stops before turn N+1, and past M characters', { skip: SKIP }, async () => {
  for (const [cap, extra] of [[{ turns: 2, chars: 1e9 }, 2], [{ turns: 100, chars: 1 }, 0]]) {
    const t = setup();
    try {
      const r = await roleCard(t.deps, BRIEF, { consent: 'yes', cap });
      const P = Object.keys(t.fake.manifest).filter((f) => f.startsWith('formalizer.part-')).length;
      assert.match(r.lines[0], new RegExp('then at most ' + cap.turns + ' more turns, at most ' + Number(cap.chars).toLocaleString('en-US') + ' chars'));
      assert.equal(t.fake.runs.length, P + extra, 'P formalizer turns, then only what the cap allows');
      assert.equal(r.status, 'refused');
      assert.ok(r.refusals.some((l) => /^GAP role_card_incomplete \S+: the cap after the formalizer/.test(l)), r.refusals.join('\n'));
      assert.equal(r.result, null, 'no card past the cap');
    } finally { t.done(); }
  }
});

test('A32 W4: a non-ACP run model (or any model but acp:claude) makes zero calls and prints the refusal', { skip: SKIP }, async () => {
  for (const model of ['sarvam-m', 'deepseekv4.1-flash-1017', 'acp:codex']) {
    const t = setup({}, { SCARLOOP_STEPS_RUN_MODEL: model });
    try {
      const r = await roles(t.deps, BRIEF, '--yes-roles');
      assert.equal(t.fake.runs.length, 0, model + ': zero calls');
      assert.ok(r.stdout.includes(NOT_ACP_ROLES), r.stdout);
      assert.notEqual(r.code, 0);
      assert.equal(existsSync(t.dir), false);
    } finally { t.done(); }
  }
});

test('A32 W5 + m9: a turn that times out writes nothing for its file, the card prints GAP role_card_incomplete and no role line; --rerun resumes only the missing turns', { skip: SKIP }, async () => {
  const t = setup({ timeoutOn: 'reader-2.read-3.answers.json' });
  try {
    const r = await roles(t.deps, BRIEF, '--yes-roles');
    assert.notEqual(r.code, 0);
    assert.equal(existsSync(join(t.dir, 'reader-2.read-3.answers.json')), false, 'that file is absent');
    assert.equal(existsSync(join(t.dir, 'logs', 'reader-2.read-3.answers.log')), false);
    assert.ok(lines(r.stdout).includes('GAP role_card_incomplete reader-2.read-3.answers.json: the turn did not complete: the run timed out (fake)'), r.stdout);
    assertNoRoleLines(r.stdout);
    assert.equal(t.fake.answered.at(-1), 'reader-2.read-3.answers.json', 'turns stop at the first that fails (no choose turn)');
    const before = t.fake.runs.length;
    // A partial folder refuses until --rerun; it is never run again silently.
    const again = await roles(t.deps, BRIEF, '--yes-roles');
    assert.equal(t.fake.runs.length, before, 'zero calls without --rerun');
    assertNoRoleLines(again.stdout);
    // --rerun once the harness answers: only the missing turns are sent.
    t.fake.opts.timeoutOn = null;
    const mark = t.fake.answered.length;
    const rr = await roles(t.deps, BRIEF, '--yes-roles', '--rerun');
    assert.equal(rr.code, 0, rr.stdout);
    assert.match(lines(rr.stdout)[0], /formalizer: 0 turns, 0 chars; .*\(\d+ formalizer answer\(s\) kept from the folder\)/);
    assert.deepEqual(t.fake.answered.slice(mark), ['reader-2.read-3.answers.json', 'choose.pointers.json'], 'only the missing turns');
    assert.deepEqual((await import('../dist/roles.mjs')).pipeline(t.dir).card.lines, (await committedCard()).card.lines);
  } finally { t.done(); }
});

/** A good folder to tamper with (W6, W12). */
async function goodFolder() {
  const t = setup();
  const r = await roles(t.deps, BRIEF, '--yes-roles');
  assert.equal(r.code, 0, r.stdout);
  return t;
}

test('A32 W6a: a tampered formalizer answer: checkManifest\'s rc.reader_stale or rc.task_stale is printed, zero calls, zero role lines', { skip: SKIP }, async () => {
  const t = await goodFolder();
  try {
    const parts = readdirSync(t.dir).filter((f) => /^formalizer\.part-\d+\.pointers\.json$/.test(f));
    const biggest = parts.sort((a, b) => statSync(join(t.dir, b)).size - statSync(join(t.dir, a)).size)[0];
    writeFileSync(join(t.dir, biggest), '{}\n');
    const n = t.fake.runs.length;
    const r = await roles(t.deps, BRIEF);
    assert.equal(t.fake.runs.length, n, 'zero calls');
    assert.ok(lines(r.stdout).some((l) => /^REFUSED rc\.(reader|task)_stale /.test(l)), r.stdout);
    assertNoRoleLines(r.stdout);
  } finally { t.done(); }
});

test('A32 W6b: a tampered choose answer, or a tampered last read: checkLogs\' rc.log_mismatch is printed, zero role lines', { skip: SKIP }, async () => {
  for (const file of ['choose.pointers.json', 'reader-2.read-3.answers.json']) {
    const t = await goodFolder();
    try {
      const v = JSON.parse(readFileSync(join(t.dir, file), 'utf8'));
      writeFileSync(join(t.dir, file), JSON.stringify(Array.isArray(v) ? [...v, {}] : { ...v, tampered: true }));
      const r = await roles(t.deps, BRIEF);
      assert.ok(lines(r.stdout).some((l) => l.startsWith('REFUSED rc.log_mismatch ' + file + ':')), file + ':\n' + r.stdout);
      assertNoRoleLines(r.stdout);
    } finally { t.done(); }
  }
});

test('A32 W6c: invalid JSON in an answer is a refusal line, not a crash', { skip: SKIP }, async () => {
  const t = await goodFolder();
  try {
    writeFileSync(join(t.dir, 'reader-1.answers.json'), '{not json');
    const r = await roles(t.deps, BRIEF);
    assert.equal(r.code, 7, r.stderr);
    assert.ok(lines(r.stdout).some((l) => l.startsWith('REFUSED rc.answer_invalid ')), r.stdout);
    assertNoRoleLines(r.stdout);
  } finally { t.done(); }
});

test('A32 W7 + W8: scarloop steps prints both blocks after the plan; the plan lines are byte for byte today\'s; every step has an agent line with a why; one probe per family, zero runs', { skip: LIVE && existsSync(STEPS_BUNDLE) ? false : SKIP || 'needs dist/steps.mjs' }, async () => {
  const words = BRIEF.trim();
  assert.equal(words, BRIEF, 'the committed brief has no outer white space, so `scarloop steps "<brief>"` names the same cache');
  const t = setup();
  try {
    const made = await roles(t.deps, words, '--yes-roles');
    assert.equal(made.code, 0, made.stdout);
    const facts = { v: 1, project: 'tenant service', kinds: ['llm-app'], has: [], lacks: [] };
    const writer = { calls: 0, write: async () => { writer.calls += 1; return facts; } };
    const steps = (extra) => main(['steps', words], { ...t.deps, stepsWriter: async () => writer, ...extra });
    const norm = (out) => lines(out.replace(/steps-[0-9TZ-]+-[0-9a-f]{4}/g, 'steps-RUN'));
    const base = await steps({ planBlocks: false });
    assert.equal(base.code, 0, base.stderr);
    const runsBefore = t.fake.runs.length;
    const probesBefore = t.fake.probes.length;
    const on = await steps({});
    assert.equal(on.code, 0, on.stderr);
    const a = norm(base.stdout);
    const b = norm(on.stdout);
    const start = b.indexOf(WHO_HEAD) - 1;
    const end = b.indexOf(DRY_RUN_LINE);
    assert.ok(start >= 0 && b[start] === '' && end > start, on.stdout);
    // today's lines, untouched, with the blocks in between (after the plan, before the questions block)
    assert.deepEqual([...b.slice(0, start), ...b.slice(end + 1)], a);
    const who = b.slice(start + 2, b.indexOf(AGENT_HEAD));
    assert.ok(who.some((l) => /^ {2}u\d+ "/.test(l)), 'the role lines come from the cached card:\n' + who.join('\n'));
    const agents = b.slice(b.indexOf(AGENT_HEAD) + 1, end).filter((l) => l.startsWith('  agent for '));
    const order = a.filter((l) => /^ {2}(-> )?\d+ \S/.test(l) && !/VAL-/.test(l));
    assert.ok(agents.length >= 2, 'at least two steps are planned:\n' + on.stdout);
    assert.equal(agents.length, order.length, 'one agent line per planned step');
    for (const l of agents) assert.match(l, AGENT_LINE);
    // W7b on the real cached card: no line of either block reads as a plan step line
    assertNoStepShape(b.slice(start, end + 1), a);
    for (const l of agents) assert.doesNotMatch(l, /probe 20\d\d-/, 'no probe timestamp');
    // A dry run: zero ACP runs, at most one probe per family for the whole command
    assert.equal(t.fake.runs.length, runsBefore, 'zero runs started');
    const probes = t.fake.probes.slice(probesBefore);
    for (const f of new Set(probes)) assert.equal(probes.filter((x) => x === f).length, 1, f + ' probed once');
  } finally { t.done(); }
});

// Sabotage (done by hand, as the guard's proof): make agentLine in src/plan-blocks.mjs return the old shape,
//   '  ' + n + ' ' + step.padEnd(14) + ' ' + size ...   (for example '  1 bf.red         medium claude sonnet  why: ...')
// and this row goes red (the "STEPS-CMD-2 order" shape, and the parse reads every step twice), as STEPS-CMD-2 did.

/** A small failing-test repo for the job plan (W8b, W8c): the same fixture W7b uses. */
function bugRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'qa32-repo-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }));
  writeFileSync(join(repo, 'sum.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(join(repo, 'sum.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n");
  return repo;
}
const BUG_JOB = { v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [] };
const agentLinesOf = (out) => lines(out).filter((l) => l.startsWith('  agent for '));

// Sabotage (done by hand, as the guard's proof): drop the resolve in BOTH src/steps.mjs (stepsCommand's
//   `const folder = resolvePath(...)`) and src/plan-blocks.mjs (agentLines' `resolvePath(given ...)`), so "." reaches
//   the probe; the fake harness then answers 400 like the real one and this row goes red (a relative cwd, no model).

// Sabotage (done by hand, as the guard's proof): remove the `if (allFailed) { ... continue; }` branch in
//   src/plan-blocks.mjs agentLines; chooseModel then prints "no agent you connected offers ..." and this row goes red.

test('A32 W9: a turn whose run reports a tool call is refused, and its answer is not written', { skip: SKIP }, async () => {
  const t = setup({ toolOn: 'formalizer.part-1.pointers.json' });
  try {
    const r = await roles(t.deps, BRIEF, '--yes-roles');
    assert.equal(t.fake.runs.length, 1, 'the turns stop there');
    assert.equal(existsSync(join(t.dir, 'formalizer.part-1.pointers.json')), false);
    assert.equal(existsSync(join(t.dir, 'logs', 'formalizer.part-1.pointers.log')), false);
    assert.ok(lines(r.stdout).includes('GAP role_card_incomplete formalizer.part-1.pointers.json: the turn made a tool call, so it was not a blind read; its answer is not used'), r.stdout);
    assertNoRoleLines(r.stdout);
  } finally { t.done(); }
});


test('A32 W11: the cache folder is 0700 and every file in it is 0600, the logs included', { skip: SKIP }, async () => {
  const t = await goodFolder();
  try {
    const mode = (p) => statSync(p).mode & 0o777;
    assert.equal(mode(join(t.home, 'data', 'roles')), 0o700);
    assert.equal(mode(t.dir), 0o700);
    const all = filesUnder(t.dir);
    assert.ok(all.some((p) => p.endsWith('.log')) && all.some((p) => p.endsWith('brief.txt')) && all.some((p) => p.endsWith('MANIFEST.json')));
    for (const p of all) assert.equal(mode(p), statSync(p).isDirectory() ? 0o700 : 0o600, p);
  } finally { t.done(); }
});

test('A32 W12: a folder with a turn missing (file, log and manifest entry gone) is not a cache hit: refused, zero calls, zero role lines', { skip: SKIP }, async () => {
  const t = await goodFolder();
  try {
    const file = 'choose.pointers.json';
    const m = JSON.parse(readFileSync(join(t.dir, 'MANIFEST.json'), 'utf8'));
    assert.ok(m[file], 'the example has a choose turn');
    unlinkSync(join(t.dir, file));
    unlinkSync(join(t.dir, m[file].logFile));
    delete m[file];
    writeFileSync(join(t.dir, 'MANIFEST.json'), JSON.stringify(m));
    const n = t.fake.runs.length;
    const r = await roles(t.deps, BRIEF);
    assert.equal(t.fake.runs.length, n, 'zero calls');
    assert.ok(lines(r.stdout).some((l) => l.startsWith('REFUSED role.incomplete ' + file + ':')), r.stdout);
    assertNoRoleLines(r.stdout);
  } finally { t.done(); }
});

/**
 * A fake terminal that types only when it is asked: at the plan's `steps> ` prompt it types `done` and the input ends;
 * at a role prompt (the old `press Enter ...: `) it types `no`, so a sabotaged run goes red instead of hanging or
 * making calls. `text()` is everything written to it.
 */
function fakeTerminal() {
  const input = new PassThrough();
  let buf = '';
  let roleAnswered = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      if (!input.writableEnded && buf.endsWith('steps> ')) input.end('done\n');
      else if (!roleAnswered && /press Enter[^\n]*: $/.test(buf)) { roleAnswered = true; input.write('no\n'); }
      cb();
    },
  });
  return { terminal: { input, output }, text: () => buf };
}

// Sabotage (done by hand, as the guard's proof): put back in src/steps.mjs the old consent line
//   const consent = a.yesRoles ? 'yes': !a.ask ? 'no-ask': interactive ? 'terminal': 'none'; and (a) goes red (no "run
// scarloop roles" pointer) and (b) goes red ("press Enter" is asked before the plan's question).
test('A32 W13: scarloop steps never runs role turns and never asks (§8): a miss prints the scarloop roles pointer, piped and at a terminal, with zero calls; a cached card is printed with zero calls', { timeout: 120_000, skip: LIVE && existsSync(STEPS_BUNDLE) ? false : SKIP || 'needs dist/steps.mjs' }, async () => {
  const words = BRIEF.trim();
  const facts = { v: 1, project: 'tenant service', kinds: ['llm-app'], has: [], lacks: [] };
  const writer = { write: async () => facts };
  const POINTER = /role card not made here: run scarloop roles /;
  // (a) piped, empty role cache: zero calls, no Enter asked, the pointer printed
  const t = setup();
  try {
    assert.equal(existsSync(t.dir), false, 'the role cache is empty');
    const r = await main(['steps', words], { ...t.deps, stepsWriter: async () => writer });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(t.fake.runs.length, 0, '(a) zero ACP calls');
    const out = lines(r.stdout);
    assert.equal(out.some((l) => l.includes('press Enter')), false, '(a) no Enter is asked:\n' + r.stdout);
    assert.ok(out.some((l) => POINTER.test(l)), '(a) the pointer line is printed:\n' + r.stdout);
    assert.ok(out.includes(WHO_HEAD), r.stdout);
    assert.equal(existsSync(t.dir), false, '(a) nothing is written to the role cache');
  } finally { t.done(); }
  // (b) the same at a terminal: zero calls; the first question shown is the plan's own, no role prompt before it
  const u = setup();
  try {
    const term = fakeTerminal();
    const r = await main(['steps', words], { ...u.deps, terminal: term.terminal, stepsWriter: async () => writer });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(u.fake.runs.length, 0, '(b) zero ACP calls');
    const shown = term.text();
    assert.equal(shown.includes('press Enter'), false, '(b) no role prompt at the terminal:\n' + shown);
    assert.ok(shown.split('\n').some((l) => POINTER.test(l)), '(b) the pointer line is printed:\n' + shown);
    // The first thing that asks: the plan's own "? " question, or (no question open) its steps> prompt.
    const asks = shown.split('\n').map((l) => l.trimStart()).filter((l) => l.startsWith('? ') || l.startsWith('steps> ') || l.includes('press Enter'));
    assert.ok(asks.length > 0, '(b) the plan asks at the terminal:\n' + shown);
    assert.match(asks[0], /^(\? |steps> )/, '(b) the first question is the plan\'s own:\n' + shown);
    assert.equal(existsSync(u.dir), false, '(b) nothing is written to the role cache');
  } finally { u.done(); }
  // (c) a cached role folder: the role block is printed from it, zero calls
  const c = setup();
  try {
    const made = await roles(c.deps, words, '--yes-roles');
    assert.equal(made.code, 0, made.stdout);
    const n = c.fake.runs.length;
    const r = await main(['steps', words], { ...c.deps, stepsWriter: async () => writer });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(c.fake.runs.length, n, '(c) zero ACP calls');
    const out = lines(r.stdout);
    const at = out.indexOf(WHO_HEAD);
    assert.ok(at >= 0, '(c) the role block is printed:\n' + r.stdout);
    assert.ok(out.slice(at + 1, out.indexOf(AGENT_HEAD)).some((l) => /^ {2}u\d+ "/.test(l)), '(c) the role lines come from the cached card:\n' + r.stdout);
    assert.equal(out.some((l) => l.includes('press Enter') || POINTER.test(l)), false, r.stdout);
  } finally { c.done(); }
});

test('A32 m11: a card made from other role data is refused with "the role data changed since this card (rerun)"', { skip: SKIP }, async () => {
  const t = await goodFolder();
  try {
    writeFileSync(join(t.dir, 'role-data.txt'), 'role-data-sha256: ' + '0'.repeat(64) + '\n');
    const r = await roles(t.deps, BRIEF);
    assert.ok(lines(r.stdout).includes('REFUSED role.data_changed role-data.txt: ' + DATA_CHANGED), r.stdout);
    assertNoRoleLines(r.stdout);
  } finally { t.done(); }
});
