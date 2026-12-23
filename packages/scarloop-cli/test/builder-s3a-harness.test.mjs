import './temp-root.mjs';
// slice S3a (tests first, part 2): the harness and the edit rules of a builder run. "the 409 refusals write no audit
// line", which S3a changes).
//   m2  every builder 409 writes ONE signed DENIED acp.builder_run line (local.acp-builder-command@2, reason = the 409 text,
//       no cmd, readbackDigest null) before the answer; the 400 for a bad `builder` value writes none.
//   B3  BUILDER_FOLDER: the folder overlaps the folder of another LIVE builder run (equals, contains, is inside).
//   B3b BUILDER_HOST_RUN_LINK: a symbolic link, or a hard link, at or under a host-run entry; the rule's B3b words.
//   R5  the builder run's result names the restore point's files that need the coordinator's look (hostRunTouched).
//   R7  row auto_builder_edit_hard_link: a builder edit of an existing regular file with st_nlink > 1 is refused.
//   R8  followedRealPath follows a symlink in the MIDDLE of a path whose target does not exist.
//   m5  the run-tools filter reads the MCP server's own environment only (SCARLOOP_RUN_TOOLS), never the client's words.
// Review round (tests first):
//   M1  a pin whose bounded walk hit its bound (deps.builderPinBounds) is 409 BUILDER_TOO_MANY_FILES, signed, not reserved.
//   M2  R8b: a path is judged as the kernel walks it (a symlink followed before its `..`), never normalised first.
//   m1  two requests for one folder held between the first overlap look and the reservation: the second look alone
//       refuses one (this pins today's behaviour: it goes red only when the second look is removed).
// New names are read from namespace imports, so on today's code every test fails by assertion, not by a load error.
// The m5 test pins behaviour that may already hold today (it stays as a pin).
// No real agent, no network, no model: the scripted fake agent (fixtures/fake-acp-agent.mjs) and a real harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as client from '../src/acp-client.mjs';
import * as audit from '../src/audit.mjs';
import { cleanEnv, fakeAgent, setupHarness } from './acp-codes-helpers.mjs';

const RULE = 'local.acp-builder-command';
const WORDS = {
  BUILDER_NOT_AUTO: 'a builder run is --auto only',
  BUILDER_NOT_CLAUDE: 'a builder run is Claude Code only',
  BUILDER_FLAG_OFF: "builder mode is on only when ACP_BUILDER_RUN_ENABLED is unset or exactly true; it is set to 'false'",
  BUILDER_NO_RUNNER: 'no sandbox runner on this computer, so no command runs (set SCARLOOP_SANDBOX_BIN to the built scarloop-sandbox, or build crates/scarloop-sandbox)',
  BUILDER_FOLDER: "this run's folder cannot hold commands (or another builder round holds an overlapping folder)",
};
/** The rule's B3b words: path is the folder-relative path the walk found. */
const LINK_WORDS = (path, kind) => `the host-run file ${path} is ${kind}: the coordinator replaces it with a plain file or removes it before the round`;
const SYMLINK = 'a symbolic link';
const HARDLINK = 'hard-linked';

const script = (steps) => JSON.stringify(steps);
const SAY = script([{ do: 'say', text: 'hello' }]);
const freshDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const jsonLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const said = (r) => r.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text);
const editAsk = (abs) => ({ do: 'ask', kind: 'edit', title: 'Write ' + abs, rawInput: { file_path: abs, content: 'x' }, locations: [{ path: abs }] });

/**
 * A real harness with the fake agent under `claude` (CLAUDE_SESSION_META, --meta-file, --events-file) and `codex`.
 * flag: ACP_BUILDER_RUN_ENABLED (null = unset). runner: deps.sandboxBinary names a file that exists. acpSpawn counts spawns.
 */
async function builderSetup({ flag = 'true', runner = true, deps = {} } = {}) {
  const scratch = freshDir('qs3a-');
  const f = { meta: join(scratch, 'meta.json'), events: join(scratch, 'events.jsonl') };
  const env = cleanEnv();
  delete env.ACP_BUILDER_RUN_ENABLED;
  if (flag !== null) env.ACP_BUILDER_RUN_ENABLED = flag;
  const spawns = [];
  const c = await setupHarness({
    agents: {
      claude: fakeAgent(['--meta-file', f.meta, '--events-file', f.events], { sessionMeta: client.CLAUDE_SESSION_META }),
      codex: fakeAgent([]),
    },
    deps: {
      env,
      sandboxBinary: runner ? process.execPath : join(scratch, 'no-such-scarloop-sandbox'),
      acpSpawn: (command, args, opts) => { spawns.push({ command, args }); return nodeSpawn(command, args, opts); },
      ...deps,
    },
  });
  return { ...c, f, spawns, audit: () => jsonLines(c.h.paths.audit) };
}

const verifies = (c) => {
  const v = audit.verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey);
  assert.equal(v.ok, true, 'the audit verifies: ' + JSON.stringify(v));
};

/** The ONE signed DENIED line a builder 409 writes (m2). */
function assertDeniedLine(lines, error, tag) {
  assert.equal(lines.length, 1, `${tag}: exactly one new audit line: ${JSON.stringify(lines.map((l) => [l.tool, l.state]))}`);
  const l = lines[0];
  assert.equal(l.tool, 'acp.builder_run', tag);
  assert.equal(l.state, 'DENIED', tag);
  assert.equal(l.decision, 'deny', tag);
  assert.equal(l.ruleId, RULE, tag);
  assert.equal(l.ruleVersion, 2, tag);
  assert.equal(l.reason, error, `${tag}: the reason is the 409's own words`);
  assert.equal('cmd' in l, false, `${tag}: a refusal line carries no cmd`);
  assert.equal(l.readbackDigest, null, tag);
}

/** builder:true refused 409 {error, code} with one signed DENIED line already in the file, and no agent spawned. */
async function refused(c, body, code, error = WORDS[code]) {
  const spawnsBefore = c.spawns.length;
  const linesBefore = c.audit().length;
  const r = await c.run({ prompt: SAY, builder: true, ...body });
  const tag = `${JSON.stringify(body)} -> ${code}`;
  assert.equal(r.status, 409, `${tag}: ${r.status} ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body, { error, code }, tag);
  // Read at once: the line was written before the answer was sent.
  assertDeniedLine(c.audit().slice(linesBefore), error, tag);
  assert.equal(c.spawns.length, spawnsBefore, `${tag}: no agent spawned`);
  return r;
}

// --- m2: the 409s are signed -----------------------------------------------------------------------------------------

test('m2: every builder 409 (not auto, not claude, flag off) writes ONE signed DENIED acp.builder_run line before the answer; no agent, no slot held; the audit verifies', async (t) => {
  const c = await builderSetup({ flag: 'false', runner: false, deps: { maxAcpRuns: 1 } }); // Unset is ON now; 'false' is off
  t.after(() => c.h.stop());
  await refused(c, { agent: 'claude', mode: 'ask' }, 'BUILDER_NOT_AUTO');
  await refused(c, { agent: 'fake', mode: 'ask' }, 'BUILDER_NOT_AUTO');
  await refused(c, { agent: 'codex', mode: 'auto' }, 'BUILDER_NOT_CLAUDE');
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_FLAG_OFF');
  await refused(c, { agent: 'claude' }, 'BUILDER_FLAG_OFF');
  assert.equal(c.spawns.length, 0);
  verifies(c);
  // No acpLive slot is left held (the cap is 1 here): a plain --auto run still starts.
  const p = await c.run({ agent: 'claude', mode: 'auto', prompt: SAY });
  assert.equal(p.status, 200, 'a plain run after five refusals: ' + JSON.stringify(p.body));
  assert.equal(c.spawns.length, 1);
});

test('m2: BUILDER_NO_RUNNER writes its DENIED line too; a bad builder value (400) writes no line', async (t) => {
  const c = await builderSetup({ flag: 'true', runner: false, deps: { maxAcpRuns: 1 } });
  t.after(() => c.h.stop());
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_NO_RUNNER');
  for (const bad of ['yes', 1, null, {}]) {
    const before = c.audit().length;
    const r = await c.run({ agent: 'claude', mode: 'auto', prompt: SAY, builder: bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(c.audit().length, before, 'no audit line for a 400: ' + JSON.stringify(bad));
  }
  assert.equal(c.spawns.length, 0);
  verifies(c);
  const p = await c.run({ agent: 'claude', mode: 'auto', prompt: SAY });
  assert.equal(p.status, 200, 'the slot was given back: ' + JSON.stringify(p.body));
});

// --- B3b: a host-run link refuses the round ---------------------------------------------------------------------------

test('B3b: a folder holding CLAUDE.md -> AGENTS.md is refused 409 BUILDER_HOST_RUN_LINK with the rule words, a DENIED line and no spawn; removing the link lets the same request start', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'AGENTS.md'), '# agents\n');
  symlinkSync('AGENTS.md', join(c.proj, 'CLAUDE.md'));
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_HOST_RUN_LINK', LINK_WORDS('CLAUDE.md', SYMLINK));
  assert.equal(c.spawns.length, 0);
  verifies(c);
  unlinkSync(join(c.proj, 'CLAUDE.md'));
  const ok = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(ok.status, 200, 'the link removed, the round starts: ' + JSON.stringify(ok.body));
  assert.equal(ok.body.builder, true);
  assert.equal(c.spawns.length, 1);
});

test('B3b: the earlier 409s come first (flag off, no runner); a link at or under an entry, a lower-case name and a folder link are each refused naming the path', async (t) => {
  const off = await builderSetup({ flag: 'false' }); // 'false' is off
  t.after(() => off.h.stop());
  writeFileSync(join(off.proj, 'AGENTS.md'), '# a\n');
  symlinkSync('AGENTS.md', join(off.proj, 'CLAUDE.md'));
  await refused(off, { agent: 'claude', mode: 'auto' }, 'BUILDER_FLAG_OFF');
  const noRunner = await builderSetup({ runner: false });
  t.after(() => noRunner.h.stop());
  writeFileSync(join(noRunner.proj, 'AGENTS.md'), '# a\n');
  symlinkSync('AGENTS.md', join(noRunner.proj, 'CLAUDE.md'));
  await refused(noRunner, { agent: 'claude', mode: 'auto' }, 'BUILDER_NO_RUNNER');

  const c = await builderSetup();
  t.after(() => c.h.stop());
  // Each case in its own folder: [name, make(folder) -> path the words name, kind, unmake(folder)].
  const cases = [
    ['.husky/pre-commit -> ../tools/hook.sh', (d) => { mkdirSync(join(d, '.husky')); mkdirSync(join(d, 'tools')); writeFileSync(join(d, 'tools', 'hook.sh'), 'echo\n'); symlinkSync('../tools/hook.sh', join(d, '.husky', 'pre-commit')); return '.husky/pre-commit'; },
      SYMLINK, (d) => unlinkSync(join(d, '.husky', 'pre-commit'))],
    ['.claude/settings.json -> ../config/x.json', (d) => { mkdirSync(join(d, '.claude')); mkdirSync(join(d, 'config')); writeFileSync(join(d, 'config', 'x.json'), '{}\n'); symlinkSync('../config/x.json', join(d, '.claude', 'settings.json')); return '.claude/settings.json'; },
      SYMLINK, (d) => unlinkSync(join(d, '.claude', 'settings.json'))],
    ['lower-case claude.md -> AGENTS.md', (d) => { writeFileSync(join(d, 'AGENTS.md'), '# a\n'); symlinkSync('AGENTS.md', join(d, 'claude.md')); return 'claude.md'; },
      SYMLINK, (d) => unlinkSync(join(d, 'claude.md'))],
    ['.cargo -> x/', (d) => { mkdirSync(join(d, 'x')); writeFileSync(join(d, 'x', 'config.toml'), '\n'); symlinkSync('x', join(d, '.cargo')); return '.cargo'; },
      SYMLINK, (d) => unlinkSync(join(d, '.cargo'))],
    ['nested apps/x/.npmrc -> y', (d) => { mkdirSync(join(d, 'apps', 'x'), { recursive: true }); writeFileSync(join(d, 'apps', 'x', 'y'), 'x\n'); symlinkSync('y', join(d, 'apps', 'x', '.npmrc')); return 'apps/x/.npmrc'; },
      SYMLINK, (d) => unlinkSync(join(d, 'apps', 'x', '.npmrc'))],
    ['a hard link notes.md to apps/x/CLAUDE.md', (d) => { mkdirSync(join(d, 'apps', 'x'), { recursive: true }); writeFileSync(join(d, 'apps', 'x', 'CLAUDE.md'), '# c\n'); linkSync(join(d, 'apps', 'x', 'CLAUDE.md'), join(d, 'notes.md')); return 'apps/x/CLAUDE.md'; },
      HARDLINK, (d) => unlinkSync(join(d, 'notes.md'))],
  ];
  for (const [i, [name, make, kind, unmake]] of cases.entries()) {
    const d = join(c.userHome, 'case-' + i);
    mkdirSync(d);
    const path = make(d);
    await refused(c, { agent: 'claude', mode: 'auto', cwd: d }, 'BUILDER_HOST_RUN_LINK', LINK_WORDS(path, kind));
    unmake(d);
    const ok = await c.run({ agent: 'claude', mode: 'auto', builder: true, cwd: d, prompt: SAY });
    assert.equal(ok.status, 200, `${name}: starts once the link is gone: ${JSON.stringify(ok.body)}`);
  }
  verifies(c);
});

test('B3b: a hard link to a host-run file at the top (CLAUDE.md with a second name) is refused "is hard-linked"; one name again and it starts', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'CLAUDE.md'), '# c\n');
  linkSync(join(c.proj, 'CLAUDE.md'), join(c.proj, 'notes.md'));
  await refused(c, { agent: 'claude', mode: 'auto' }, 'BUILDER_HOST_RUN_LINK', LINK_WORDS('CLAUDE.md', HARDLINK));
  assert.equal(c.spawns.length, 0);
  unlinkSync(join(c.proj, 'notes.md'));
  const ok = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  verifies(c);
});

test('B3b: a folder that merely holds links outside host-run names starts (a folder link, a file link, a hard link of an ordinary file)', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  // The S3a refusal must exist for this control to mean anything: a host-run link in a sibling folder is refused.
  const bad = join(c.userHome, 'bad');
  mkdirSync(bad);
  writeFileSync(join(bad, 'AGENTS.md'), '# a\n');
  symlinkSync('AGENTS.md', join(bad, 'CLAUDE.md'));
  await refused(c, { agent: 'claude', mode: 'auto', cwd: bad }, 'BUILDER_HOST_RUN_LINK', LINK_WORDS('CLAUDE.md', SYMLINK));

  const other = join(c.userHome, 'other');
  mkdirSync(other);
  mkdirSync(join(c.proj, 'src'));
  writeFileSync(join(c.proj, 'src', 'x.js'), 'x\n');
  symlinkSync(other, join(c.proj, 'lib'));
  symlinkSync('README.md', join(c.proj, 'notes.md'));
  linkSync(join(c.proj, 'src', 'x.js'), join(c.proj, 'src', 'y.js'));
  const ok = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.builder, true);
});

// --- M1: a pin whose bounded walk hit its bound refuses the round --------------------------------------

const TOO_MANY = 'too many files to fence; run in a smaller folder';

test('M1: a pin walk that hits its bound (deps.builderPinBounds maxFiles or maxMs) is 409 BUILDER_TOO_MANY_FILES with a DENIED line and no spawn, before the link it never reached; a full walk finds the link; the folder is not left reserved; a folder under the bound starts', async (t) => {
  // One mutable bounds object, read by the route at each request and passed through to runtime.pinBuilderRun.
  const bounds = { maxFiles: 5 };
  const c = await builderSetup({ deps: { builderPinBounds: bounds } });
  t.after(() => c.h.stop());
  const fill = (d) => { mkdirSync(d); for (let i = 0; i < 28; i++) writeFileSync(join(d, `f${String(i).padStart(2, '0')}.txt`), 'x\n'); };
  // ~30 entries, and .claude/settings.json -> ../x.json: a link under a host-run entry the walk reaches only after the top level.
  const many = join(c.userHome, 'many');
  fill(many);
  writeFileSync(join(many, 'x.json'), '{}\n');
  mkdirSync(join(many, '.claude'));
  symlinkSync('../x.json', join(many, '.claude', 'settings.json'));
  const at = (cwd) => ({ agent: 'claude', mode: 'auto', cwd });
  await refused(c, at(many), 'BUILDER_TOO_MANY_FILES', TOO_MANY); // maxFiles 5
  delete bounds.maxFiles;
  bounds.maxMs = 0;
  await refused(c, at(many), 'BUILDER_TOO_MANY_FILES', TOO_MANY); // maxMs 0
  // A bound the walk does not hit: the link is found.
  bounds.maxFiles = 100_000;
  bounds.maxMs = 60_000;
  await refused(c, at(many), 'BUILDER_HOST_RUN_LINK', LINK_WORDS('.claude/settings.json', SYMLINK));
  // The same number of entries and no link: refused over the bound, and NOT left reserved: with a bigger bound it starts.
  const crowd = join(c.userHome, 'crowd');
  fill(crowd);
  bounds.maxFiles = 5;
  delete bounds.maxMs;
  await refused(c, at(crowd), 'BUILDER_TOO_MANY_FILES', TOO_MANY);
  bounds.maxFiles = 100_000;
  const ok = await c.run({ ...at(crowd), builder: true, prompt: SAY });
  assert.equal(ok.status, 200, 'the refused folder was not left reserved: ' + JSON.stringify(ok.body));
  assert.equal(ok.body.builder, true);
  // A clean folder with fewer entries than the small bound starts.
  bounds.maxFiles = 5;
  const small = join(c.userHome, 'small');
  mkdirSync(small);
  writeFileSync(join(small, 'a.txt'), 'a\n');
  const s = await c.run({ ...at(small), builder: true, prompt: SAY });
  assert.equal(s.status, 200, 'a folder under the bound: ' + JSON.stringify(s.body));
  assert.equal(c.spawns.length, 2, 'only the two rounds that started spawned an agent');
  verifies(c);
});

// --- B3: overlapping folders of live builder runs ---------------------------------------------------------------------

test('B3: while a builder run is live on a folder, a builder run on the same folder, one containing it or one inside it is 409 BUILDER_FOLDER (DENIED line, no spawn); a sibling folder starts; after it ends the same folder starts', async (t) => {
  let liveNow;
  const live = new Promise((r) => { liveNow = r; });
  const c = await builderSetup({ deps: { acpBuilderMcp: (o) => { liveNow(o); return []; } } });
  t.after(() => c.h.stop());
  const inner = join(c.proj, 'inner');
  mkdirSync(join(inner, 'deep'), { recursive: true });
  const sibling = join(c.userHome, 'sibling');
  mkdirSync(sibling);
  // The first run waits 8 s in its turn, so the requests below land while it is live.
  const firstP = c.run({ agent: 'claude', mode: 'auto', builder: true, cwd: inner, prompt: script([{ do: 'pause', ms: 8000 }, { do: 'say', text: 'done' }]) });
  const got = await Promise.race([live, firstP.then(() => null)]);
  assert.ok(got, 'the first builder run is live');
  const spawnsLive = c.spawns.length;
  await refused(c, { agent: 'claude', mode: 'auto', cwd: inner }, 'BUILDER_FOLDER');
  await refused(c, { agent: 'claude', mode: 'auto', cwd: c.proj }, 'BUILDER_FOLDER'); // contains it
  await refused(c, { agent: 'claude', mode: 'auto', cwd: join(inner, 'deep') }, 'BUILDER_FOLDER'); // inside it
  assert.equal(c.spawns.length, spawnsLive, 'no agent spawned by an overlapping request');
  // No overlap: a sibling folder starts while the first is live; a plain --auto run on the same folder is not a builder run.
  const sib = await c.run({ agent: 'claude', mode: 'auto', builder: true, cwd: sibling, prompt: SAY });
  assert.equal(sib.status, 200, 'a sibling folder: ' + JSON.stringify(sib.body));
  const first = await firstP;
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // The first run ended: its folder is free again.
  const again = await c.run({ agent: 'claude', mode: 'auto', builder: true, cwd: inner, prompt: SAY });
  assert.equal(again.status, 200, 'after the first run ended: ' + JSON.stringify(again.body));
  const outer = await c.run({ agent: 'claude', mode: 'auto', builder: true, cwd: c.proj, prompt: SAY });
  assert.equal(outer.status, 200, JSON.stringify(outer.body));
  verifies(c);
});

/** `p`, or an assertion failure after `ms` (so a hang fails the test instead of hanging the run). */
function within(p, ms, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: `${what}: not within ${ms} ms` })), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

test('m1: two builder requests for the SAME folder both pass the first overlap look and wait in freshNow before either reserves; released, exactly one starts and the other is 409 BUILDER_FOLDER by the second look (one DENIED line)', async (t) => {
  // The route's await between the first look (builderFolderFacts) and the reservation is freshNow(). With the sign-in stale it
  // sends ONE heartbeat through deps.fetch, shared by every caller while it is in flight. This test's own fetch holds that
  // heartbeat; its own clock (deps.now) makes the sign-in stale and sees the second request reach freshNow (by the stack).
  let clock = 1_000_000;
  let hold = null; // when set, the next heartbeat waits for it
  let beatSeen;
  const beatSeenP = new Promise((r) => { beatSeen = r; });
  let watchFresh = false;
  let secondSeen;
  const secondSeenP = new Promise((r) => { secondSeen = r; });
  const fetch = async (url) => {
    if (/\/heartbeat$/.test(String(url))) {
      if (hold) { const h = hold; hold = null; beatSeen(); await h; }
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 404 });
  };
  const now = () => {
    if (watchFresh && /\bfreshNow\b/.test(new Error().stack ?? '')) { watchFresh = false; secondSeen(); }
    return clock;
  };
  const c = await builderSetup({ deps: { fetch, now, freshRetryTimeoutMs: 30_000 } });
  t.after(() => c.h.stop());
  const folder = join(c.userHome, 'same');
  mkdirSync(folder);
  const linesBefore = c.audit().length;
  const spawnsBefore = c.spawns.length;
  let release;
  hold = new Promise((r) => { release = r; });
  clock += 120_000; // past SESSION_FRESH_MS (90 s): the next freshNow sends a heartbeat
  const body = { agent: 'claude', mode: 'auto', builder: true, cwd: folder, prompt: script([{ do: 'pause', ms: 1500 }, { do: 'say', text: 'done' }]) };
  const firstP = c.run(body);
  await within(beatSeenP, 20_000, 'the first request reached its heartbeat (after the first look, before the reservation)');
  watchFresh = true;
  const secondP = c.run(body);
  await within(secondSeenP, 20_000, 'the second request reached freshNow (after its own first look, which nothing reserved yet)');
  release();
  const [a, b] = await within(Promise.all([firstP, secondP]), 60_000, 'both requests answered');
  assert.deepEqual([a.status, b.status].sort(), [200, 409], `exactly one starts: ${JSON.stringify([a.body, b.body])}`);
  const no = a.status === 409 ? a : b;
  assert.deepEqual(no.body, { error: WORDS.BUILDER_FOLDER, code: 'BUILDER_FOLDER' });
  const denied = c.audit().slice(linesBefore).filter((l) => l.tool === 'acp.builder_run' && l.state === 'DENIED');
  assertDeniedLine(denied, WORDS.BUILDER_FOLDER, 'm1 second look');
  assert.equal(c.spawns.length - spawnsBefore, 1, 'one agent spawned');
  verifies(c);
  // The reservation was given back: the same folder starts again.
  const again = await c.run({ ...body, prompt: SAY });
  assert.equal(again.status, 200, JSON.stringify(again.body));
});

// --- R5: hostRunTouched --------------------------------------------------------------------------------------------

test('R5: a builder run\'s result names the restore point\'s files the coordinator must look at (hostRunTouched, sorted); [] when none; a plain --auto run has no such key', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  const rels = ['package.json', 'vitest.config.ts', 'apps/x/package.json', '.github/workflows/ci.yml', 'package-lock.json', 'src/a.js', 'README.md'];
  for (const d of ['src', 'apps/x', '.github/workflows']) mkdirSync(join(c.proj, ...d.split('/')), { recursive: true });
  for (const r of rels) writeFileSync(join(c.proj, ...r.split('/')), 'x\n');
  const abs = (r) => join(c.proj, ...r.split('/'));
  const steps = [...rels.filter((r) => r !== '.github/workflows/ci.yml').map((r) => editAsk(abs(r))),
    // A handed-over write with no ask first (decided by the table, saved in the restore point before it is written).
    { do: 'write', path: '.github/workflows/ci.yml', content: 'on: push\n' }];
  const r = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script(steps) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.builder, true);
  assert.equal(r.body.permissions.refused, 0, JSON.stringify(r.body.permissions));
  assert.ok(Array.isArray(r.body.restorePoint?.files) && r.body.restorePoint.files.includes('package.json'), 'the restore point holds the files: ' + JSON.stringify(r.body.restorePoint));
  assert.ok(Array.isArray(r.body.hostRunTouched), 'hostRunTouched is an array: ' + JSON.stringify(r.body));
  assert.deepEqual(r.body.hostRunTouched, ['.github/workflows/ci.yml', 'apps/x/package.json', 'package-lock.json', 'package.json', 'vitest.config.ts']);

  // Only ordinary files: [].
  const plainFiles = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: script([editAsk(abs('src/a.js')), editAsk(abs('README.md'))]) });
  assert.equal(plainFiles.status, 200, JSON.stringify(plainFiles.body));
  assert.deepEqual(plainFiles.body.hostRunTouched, []);
  // No edit at all (no restore point): [].
  const none = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: SAY });
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.deepEqual(none.body.hostRunTouched, []);
  // A plain --auto run: no key, even when it edits package.json.
  const plain = await c.run({ agent: 'claude', mode: 'auto', prompt: script([editAsk(abs('package.json'))]) });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal('hostRunTouched' in plain.body, false, JSON.stringify(plain.body));
});

// --- R7: the hard-link edit row ---------------------------------------------------------------------------------------

const HARD = { rule: 'auto_builder_edit_hard_link', decision: 'deny' };
const AUTO = { rule: 'edit_auto', decision: 'allow' };
const OUTSIDE = { rule: 'edit_outside_run', decision: 'deny' };
const HOST = (entry) => ({ rule: 'auto_builder_edit_host_run', decision: 'deny', entry });

test('R7 table: row auto_builder_edit_hard_link (auto, edit, builder, hardLink, deny) sits after the host-run row and right before edit_outside_run', () => {
  const table = client.ACP_PERMISSION_TABLE;
  const at = table.findIndex((r) => r._id === 'auto_builder_edit_hard_link');
  assert.ok(at >= 0, 'the row exists');
  assert.deepEqual(table[at], { _id: 'auto_builder_edit_hard_link', mode: ['auto'], kind: ['edit'], builder: true, hardLink: true, decision: 'deny' });
  assert.equal(table.filter((r) => r._id === 'auto_builder_edit_hard_link').length, 1, 'one row');
  const host = table.findIndex((r) => r._id === 'auto_builder_edit_host_run');
  const outside = table.findIndex((r) => r._id === 'edit_outside_run');
  assert.ok(host >= 0 && outside >= 0);
  assert.equal(at, host + 1, 'right after auto_builder_edit_host_run');
  assert.equal(outside, at + 1, 'right before edit_outside_run');
});

test('R7 decision: a builder edit of an existing regular file with st_nlink > 1 (named or resolved) is refused; nlink 1, a folder, an absent file and a non-builder run are not affected', () => {
  const root = freshDir('qs3a-hl-');
  const decide = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], confine: true, builder: true, ...o });
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.js'), 'a\n');
  linkSync(join(root, 'src', 'a.js'), join(root, 'src', 'a2.js'));
  writeFileSync(join(root, 'src', 'one.js'), '1\n');
  symlinkSync(join(root, 'src', 'a.js'), join(root, 'via-link.js'));
  mkdirSync(join(root, 'dir', 'x'), { recursive: true });
  mkdirSync(join(root, 'dir', 'y'));
  const shapes = {
    file_path: (p) => ({ rawInput: { file_path: join(root, p) } }),
    rel_path: (p) => ({ rawInput: { path: p } }),
    locations: (p) => ({ rawInput: {}, locations: [{ path: join(root, p) }] }),
    toolCall: (p) => ({ toolCall: { rawInput: { file_path: join(root, p) }, locations: [{ path: join(root, p) }] } }),
  };
  for (const [how, shape] of Object.entries(shapes)) {
    assert.deepEqual(decide(shape('src/a.js')), HARD, `${how}: src/a.js (nlink 2)`);
    assert.deepEqual(decide(shape('src/a2.js')), HARD, `${how}: src/a2.js (its other name)`);
    assert.deepEqual(decide(shape('via-link.js')), HARD, `${how}: a symlink to a hard-linked file (resolved)`);
    assert.deepEqual(decide(shape('src/one.js')), AUTO, `${how}: nlink 1`);
    assert.deepEqual(decide(shape('src/new.js')), AUTO, `${how}: absent`);
    assert.deepEqual(decide(shape('dir')), AUTO, `${how}: a folder (its nlink is over 1)`);
    // The row is builder-only.
    assert.deepEqual(decide({ builder: false, ...shape('src/a.js') }), AUTO, `${how}: builder false`);
    assert.deepEqual(decide({ builder: undefined, ...shape('src/a.js') }), AUTO, `${how}: builder absent`);
    // Other modes keep their rows.
    assert.deepEqual(decide({ mode: 'ask', ...shape('src/a.js') }), { rule: 'ask_mode_rest', decision: 'ask' }, `${how}: ask mode`);
    assert.deepEqual(decide({ mode: 'steps', ...shape('src/a.js') }).rule === 'auto_builder_edit_hard_link', false, `${how}: steps mode`);
  }
  // A one-path request: one hard-linked path among ordinary ones is enough.
  assert.deepEqual(decide({ rawInput: { file_path: join(root, 'src', 'one.js') }, locations: [{ path: join(root, 'src', 'a.js') }] }), HARD);
  // A host-run file that is also hard-linked: the host-run row comes first.
  writeFileSync(join(root, 'CLAUDE.md'), '# c\n');
  linkSync(join(root, 'CLAUDE.md'), join(root, 'c-alias.md'));
  assert.deepEqual(decide({ rawInput: { file_path: join(root, 'CLAUDE.md') } }), HOST('CLAUDE.md'));
  assert.deepEqual(decide({ rawInput: { file_path: join(root, 'c-alias.md') } }), HARD, 'the alias of a host-run file');
  // Other kinds are not affected by the hard-link row.
  assert.deepEqual(decide({ kind: 'read', rawInput: { file_path: join(root, 'src', 'a.js') } }), { rule: 'auto_builder_looks_inside', decision: 'allow' });
});

test('R7 harness: in a builder run an edit ask of a hard-linked file is refused by auto_builder_edit_hard_link (named in the signed reason); a plain --auto run allows it', async (t) => {
  const c = await builderSetup();
  t.after(() => c.h.stop());
  mkdirSync(join(c.proj, 'src'));
  writeFileSync(join(c.proj, 'src', 'a.js'), 'a\n');
  linkSync(join(c.proj, 'src', 'a.js'), join(c.proj, 'src', 'alias.js'));
  writeFileSync(join(c.proj, 'src', 'one.js'), '1\n');
  const steps = script([editAsk(join(c.proj, 'src', 'a.js')), editAsk(join(c.proj, 'src', 'one.js'))]);
  const b = await c.run({ agent: 'claude', mode: 'auto', builder: true, prompt: steps });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.deepEqual(b.body.permissions, { allowed: 1, refused: 1, refusedBy: { auto_builder_edit_hard_link: 1 } });
  assert.notEqual(said(b)[0], 'ask: once', 'the hard-linked edit was not allowed');
  assert.equal(said(b)[1], 'ask: once');
  const d = b.events.filter((e) => e.type === 'step' && e.tool === 'acp.edit' && e.state === 'DENIED');
  assert.equal(d.length, 1);
  assert.ok(String(d[0].reason).includes('row auto_builder_edit_hard_link'), d[0].reason);
  const p = await c.run({ agent: 'claude', mode: 'auto', prompt: steps });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.permissions, { allowed: 2, refused: 0, refusedBy: {} }, 'a plain --auto run is unchanged');
});

// --- R8: a symlink in the middle of a path whose target does not exist -----------------------------------------------

test('R8 decision: a mid-path symlink to an absent target is followed (outside, host-run, chains, relative, cycles and over 8 hops refused); existing mid-path links are judged by their real path; last-segment cases unchanged', () => {
  const root = freshDir('qs3a-mid-');
  const outside = freshDir('qs3a-mid-out-');
  const decide = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], confine: true, ...o });
  const each = (abs, want, tag) => {
    assert.deepEqual(decide({ rawInput: { file_path: abs } }), want, `${tag} (file_path)`);
    assert.deepEqual(decide({ rawInput: {}, locations: [{ path: abs }] }), want, `${tag} (locations)`);
  };
  mkdirSync(join(root, 'a'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'sub'));
  // (1) a/dl -> <outside>/absent: an edit of a/dl/x.txt is outside the run.
  symlinkSync(join(outside, 'absent'), join(root, 'a', 'dl'));
  each(join(root, 'a', 'dl', 'x.txt'), OUTSIDE, '(1) a/dl -> absent outside folder');
  // (2) a/l -> <root>/.claude (absent): a/l/settings.json is a host-run edit.
  symlinkSync(join(root, '.claude'), join(root, 'a', 'l'));
  each(join(root, 'a', 'l', 'settings.json'), HOST('.claude/'), '(2) a/l -> absent .claude');
  // (3) a chain of two links mid-path.
  symlinkSync(join(outside, 'gone'), join(root, 'm2'));
  symlinkSync(join(root, 'm2'), join(root, 'm1'));
  each(join(root, 'm1', 'x.txt'), OUTSIDE, '(3) m1 -> m2 -> absent outside');
  symlinkSync(join(root, '.husky'), join(root, 'n2'));
  symlinkSync(join(root, 'n2'), join(root, 'n1'));
  each(join(root, 'n1', 'pre-commit'), HOST('.husky/'), '(3) n1 -> n2 -> absent .husky');
  // (4) a relative mid-path target, read from the link's own folder.
  symlinkSync('../.vscode', join(root, 'sub', 'rel'));
  each(join(root, 'sub', 'rel', 'settings.json'), HOST('.vscode/'), '(4) sub/rel -> ../.vscode (absent)');
  // (5) a cycle mid-path and a chain of 12 links mid-path: refused.
  symlinkSync(join(root, 'cy2'), join(root, 'cy1'));
  symlinkSync(join(root, 'cy1'), join(root, 'cy2'));
  each(join(root, 'cy1', 'x.txt'), OUTSIDE, '(5) cy1 -> cy2 -> cy1, mid-path');
  for (let i = 0; i < 12; i++) symlinkSync(i < 11 ? join(root, `h${i + 1}`) : join(root, 'newdir'), join(root, `h${i}`));
  each(join(root, 'h0', 'x.txt'), OUTSIDE, '(5) a chain of 12 links, mid-path');
  // (6) controls: a mid-path link to an absent ordinary inside folder is allowed; to an EXISTING inside folder, judged by its real path.
  symlinkSync(join(root, 'later'), join(root, 'a', 'nd'));
  each(join(root, 'a', 'nd', 'x.txt'), AUTO, '(6) a/nd -> absent ordinary inside folder');
  symlinkSync(join(root, 'src'), join(root, 'a', 'ok'));
  each(join(root, 'a', 'ok', 'new.js'), AUTO, '(6) a/ok -> existing src');
  mkdirSync(join(root, '.idea'));
  symlinkSync(join(root, '.idea'), join(root, 'a', 'ide'));
  each(join(root, 'a', 'ide', 'workspace.xml'), HOST('.idea/'), '(6) a/ide -> existing .idea');
  symlinkSync(outside, join(root, 'a', 'out'));
  each(join(root, 'a', 'out', 'x.txt'), OUTSIDE, '(6) a/out -> existing outside folder');
  // (7) the last-segment cases (M2) keep working.
  symlinkSync(join(root, 'AGENTS.md'), join(root, 'notes.md'));
  each(join(root, 'notes.md'), HOST('AGENTS.md'), '(7) notes.md -> absent AGENTS.md');
  symlinkSync(join(outside, 'absent.rc'), join(root, 'rc.txt'));
  each(join(root, 'rc.txt'), OUTSIDE, '(7) rc.txt -> absent outside file');
  symlinkSync(join(root, 'src', 'new.js'), join(root, 'ok.md'));
  each(join(root, 'ok.md'), AUTO, '(7) ok.md -> absent src/new.js');
  writeFileSync(join(root, 'src', 'real.js'), 'x\n');
  each(join(root, 'src', 'real.js'), AUTO, '(7) an ordinary existing file');
  rmSync(outside, { recursive: true, force: true });
});

test('R8b decision: a path is judged as the kernel walks it (each symlink followed BEFORE its `..`), never normalised first; every key shape, builder true and false', () => {
  const root = freshDir('qs3a-r8b-');
  const outside = freshDir('qs3a-r8b-out-');
  // Absolute paths with '..' in them are built as strings: join() would normalise them away.
  const abs = (rel) => root + '/' + rel;
  mkdirSync(join(outside, 'deep'));
  writeFileSync(join(outside, 'x'), 'outside x\n');
  writeFileSync(join(outside, 'deep', 'x'), 'outside deep x\n');
  writeFileSync(join(outside, 'h'), 'h\n');
  linkSync(join(outside, 'h'), join(outside, 'h2')); // outside h has nlink 2
  symlinkSync(join(outside, 'deep'), join(root, 'evil')); // an existing outside folder
  symlinkSync(join(outside, 'absent'), join(root, 'evil2')); // an absent outside target
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  mkdirSync(join(root, 'sub'));
  mkdirSync(join(root, 'a', 'b'), { recursive: true });
  mkdirSync(join(root, '.claude'));
  symlinkSync(join(root, 'src', 'deep'), join(root, 'inl')); // an existing folder inside
  symlinkSync(join(root, '.claude'), join(root, 'inl2')); // a real host-run folder inside
  const shapes = {
    file_path: (p) => ({ rawInput: { file_path: p } }),
    filePath: (p) => ({ rawInput: { filePath: p } }),
    path: (p) => ({ rawInput: { path: p } }),
    locations: (p) => ({ rawInput: {}, locations: [{ path: p }] }),
  };
  const rows = [
    // A link to an outside folder, then '..': the kernel is in <outside>, not in the root.
    [abs('evil/../x'), OUTSIDE], ['evil/../x', OUTSIDE], ['./evil/../x', OUTSIDE], ['evil/.././x', OUTSIDE],
    ['evil/../sub/y', OUTSIDE], [abs('evil/../sub/y'), OUTSIDE],
    // A link to an absent outside target, then '..'.
    [abs('evil2/../x'), OUTSIDE], ['evil2/../x', OUTSIDE],
    // The hard-link row: outside h has nlink 2, but edit_outside_run refuses it first.
    ['evil/../h', OUTSIDE], [abs('evil/../h'), OUTSIDE],
    // A link to an existing folder INSIDE: judged by the physical path.
    ['inl/../x', AUTO], [abs('inl/../x'), AUTO], // <root>/src/x
    ['inl/../CLAUDE.md', HOST('CLAUDE.md')],
    ['inl2/../x', AUTO], [abs('inl2/../x'), AUTO], // <root>/x
    ['inl2/y', HOST('.claude/')], [abs('inl2/y'), HOST('.claude/')],
    // Plain lexical cases (no link on the way) keep their answers.
    ['src/../CLAUDE.md', HOST('CLAUDE.md')], [abs('src/../CLAUDE.md'), HOST('CLAUDE.md')],
    ['src/../x', AUTO], [abs('src/../x'), AUTO], ['a/b/../../c', AUTO], [abs('a/b/../../c'), AUTO],
    ['../x', OUTSIDE],
  ];
  for (const builder of [true, false]) {
    for (const [how, shape] of Object.entries(shapes)) {
      for (const [p, want] of rows) {
        const got = client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], confine: true, builder, ...shape(p) });
        assert.deepEqual(got, want, `builder ${builder}, ${how}: ${p}`);
      }
    }
  }
  rmSync(outside, { recursive: true, force: true });
});

// --- m5: the run-tools filter reads the server's own environment -----------------------------------------------------

const BIN = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));

/** The real `scarloop mcp-tools` over stdio, with this environment. call(method, params) -> the JSON-RPC answer. */
function mcpChild(extraEnv) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^SCARLOOP_/.test(k)));
  const home = freshDir('qs3a-mcp-home-');
  const p = nodeSpawn(process.execPath, [BIN, 'mcp-tools'], {
    cwd: home, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, SCARLOOP_HOME: home, SCARLOOP_JOB: randomUUID(), SCARLOOP_JOB_SECRET: 'a'.repeat(64), ...extraEnv },
  });
  const waiting = new Map();
  let buf = '';
  let stderr = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (chunk) => {
    buf += chunk;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const w = waiting.get(m?.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (chunk) => { stderr += chunk; });
  let next = 1;
  const call = (method, params) => new Promise((resolveCall, reject) => {
    const id = next++;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`no answer to ${method} (stderr: ${stderr.slice(0, 500)})`)); }, 20_000);
    waiting.set(id, (m) => { clearTimeout(timer); resolveCall(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const close = () => new Promise((done) => {
    if (p.exitCode !== null || p.signalCode !== null) return done();
    const kill = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.once('exit', () => { clearTimeout(kill); done(); });
    p.stdin.end();
  });
  return { call, notify, close };
}
const names = (answer) => (answer?.result?.tools ?? []).map((t) => t.name);

test('m5: with SCARLOOP_RUN_TOOLS=run in its own environment the real mcp-tools lists exactly scarloop_run; arguments naming the variable or another tool change nothing', async (t) => {
  const m = mcpChild({ SCARLOOP_RUN_TOOLS: 'run' });
  t.after(() => m.close());
  const init = await m.call('initialize', { protocolVersion: '2025-06-18', capabilities: { SCARLOOP_RUN_TOOLS: 'all', experimental: { SCARLOOP_RUN_TOOLS: '' } }, clientInfo: { name: 'SCARLOOP_RUN_TOOLS=all', version: '1' } });
  assert.ok(init.result, JSON.stringify(init));
  m.notify('notifications/initialized', {});
  assert.deepEqual(names(await m.call('tools/list', {})), ['scarloop_run']);
  for (const args of [{ ask: 'next', SCARLOOP_RUN_TOOLS: '' }, { ask: 'next', tool: 'scarloop_run' }, { ask: 'next', env: { SCARLOOP_RUN_TOOLS: 'all' } }]) {
    const r = await m.call('tools/call', { name: 'scarloop_reason', arguments: args });
    const text = r?.result?.content?.[0]?.text ?? '';
    assert.ok(text.startsWith('refused: no Scarloop tool named'), `${JSON.stringify(args)}: ${JSON.stringify(r)}`);
    assert.equal(r.result.isError, true);
  }
  assert.deepEqual(names(await m.call('tools/list', { SCARLOOP_RUN_TOOLS: 'all' })), ['scarloop_run'], 'still one tool after the calls');
});

test('m5: without SCARLOOP_RUN_TOOLS in its own environment the real mcp-tools lists the full list, whatever initialize says', async (t) => {
  const m = mcpChild({});
  t.after(() => m.close());
  const init = await m.call('initialize', { protocolVersion: '2025-06-18', capabilities: { SCARLOOP_RUN_TOOLS: 'run', experimental: { SCARLOOP_RUN_TOOLS: 'run' } }, clientInfo: { name: 'SCARLOOP_RUN_TOOLS=run', version: '1' }, _meta: { SCARLOOP_RUN_TOOLS: 'run' } });
  assert.ok(init.result, JSON.stringify(init));
  m.notify('notifications/initialized', {});
  const list = names(await m.call('tools/list', { SCARLOOP_RUN_TOOLS: 'run' }));
  assert.ok(list.length > 1, 'more than one tool: ' + JSON.stringify(list));
  for (const n of ['scarloop_run', 'scarloop_scratch_test', 'scarloop_recall', 'scarloop_reason']) assert.ok(list.includes(n), `${n} listed: ${JSON.stringify(list)}`);
});
