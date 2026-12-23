import './temp-root.mjs';
// The pinned command rule `local.acp-builder-command`@2 as code. The module src/builder-command-rule.mjs is loaded
// with a guarded dynamic import inside each test, so while it does not exist every test fails by assertion
// ("decideBuilderCommand is exported"), never by a load error. Expected words are typed here from the design block,
// never read from the code. The sweep compares production with the hand-written second evaluator in
// builder-command-rule-oracle.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { oracleRow } from './builder-command-rule-oracle.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '../src/builder-command-rule.mjs');
const PINNED_SHA = '7beb45ea8f9627a0fea1acdee565c416f06dabaf4bf6179f312797176d98e754';

const load = () => import('../src/builder-command-rule.mjs').catch(() => ({}));
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

async function loadRule() {
  const rule = await load();
  assert.equal(typeof rule.decideBuilderCommand, 'function', 'decideBuilderCommand is exported');
  return rule;
}

// ---- words, typed from the block ----
const W = Object.freeze({
  B1: 'no sandbox runner on this computer, so no command runs (set SCARLOOP_SANDBOX_BIN to the built scarloop-sandbox, or build crates/scarloop-sandbox)',
  B2: 'scarloop_run is not offered in this run',
  B3: "this run's folder cannot hold commands (or another builder round holds an overlapping folder)",
  B5: 'a node_modules link changed during the round; the coordinator must restart it',
  B6: 'this round used its budget (80 attempts, 40 commands, 1200 s): report what you have',
  B6b: 'this round used its 300 searches and listings: report what you have',
  B7: 'another builder command is running; try again',
  B7a: 'a file edit or read of this round is still open; try again',
  B8: 'git is run by the coordinator, not in a builder round',
  B9: 'irreversible step (database change, migration, force): not run in a builder round',
  B11: 'a server cannot listen here and a watcher never ends: use `vitest run <files>` or `npm test`',
  B13: 'not decided: refused',
});
const H_DOWNLOAD = 'tools are run by name (vitest, tsc, eslint, prettier) or with `npm test` / `npm run <script>`; nothing is downloaded here. ';
const H_LOCAL = "the tool must be installed in this folder's node_modules (the coordinator prepares dependencies). ";
const H_OTHER = 'no network and no installs here (the coordinator prepares dependencies). ';

function hintFor(program) {
  if (program === 'npx' || program === 'npm exec' || program === 'pnpm dlx' || program === 'yarn dlx') return H_DOWNLOAD;
  if (program === 'vitest' || program === 'tsc' || program === 'eslint' || program === 'prettier') return H_LOCAL;
  return H_OTHER;
}

/** The exact words for a row given the facts; null for B12 (an allow carries no pinned words). */
function expectedWords(row, f) {
  switch (row) {
    case 'B3b':
      return 'the host-run file ' + f.folder.hostRunLink.path + ' is ' + f.folder.hostRunLink.kind
        + ': the coordinator replaces it with a plain file or removes it before the round';
    case 'B4': return f.signin.notFreshWords + ' (wait; the sign-in is being renewed)';
    case 'B10': return hintFor(f.line.programs[0]) + f.line.judgeWhy;
    case 'B12': return null;
    default: return W[row];
  }
}

// ---- facts ----
/** Every fact passing: the rule gives B12 allow. */
function base() {
  return {
    run: { mode: 'auto', agent: 'claude', flag: true, builder: true, runner: '/x/runner', sandboxOn: true, openFileCalls: 0 },
    folder: { isDir: true, notHome: true, notContainingHome: true, overlap: false, hostRunLink: null },
    signin: { fresh: true, notFreshWords: 'sign in again' },
    pinned: { same: true },
    line: {
      readOnly: false, hasGit: false, judgeIrreversible: false, judgeRun: true, judgeWhy: 'the judge said why',
      serverScript: false, exec: ['/usr/bin/node', 'x.test.mjs'], programs: ['node'],
    },
    budget: { attempts: 0, ran: 0, seconds: 0, looks: 0 },
    lock: { waitedMs: 0 },
  };
}

/** base() with groups patched one level deep: facts({ line: { hasGit: true } }). */
function facts(patch = {}) {
  const f = base();
  for (const [group, fields] of Object.entries(patch)) Object.assign(f[group], fields);
  return f;
}

function deepFreeze(v) {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    Object.freeze(v);
  }
  return v;
}

// Every field the rows read, with one wrong-typed value each (null is a right value for runner and hostRunLink).
const FIELDS = [
  [['run'], 'x'], [['run', 'mode'], 1], [['run', 'agent'], null], [['run', 'flag'], 'true'], [['run', 'builder'], 1],
  [['run', 'runner'], 5], [['run', 'sandboxOn'], 'yes'], [['run', 'openFileCalls'], '0'],
  [['folder'], 'x'], [['folder', 'isDir'], 1], [['folder', 'notHome'], 'true'], [['folder', 'notContainingHome'], null],
  [['folder', 'overlap'], 0], [['folder', 'hostRunLink'], 'link'],
  [['signin'], 1], [['signin', 'fresh'], 'true'], [['signin', 'notFreshWords'], 7],
  [['pinned'], true], [['pinned', 'same'], 'yes'],
  [['line'], 'x'], [['line', 'readOnly'], 'false'], [['line', 'hasGit'], 0], [['line', 'judgeIrreversible'], null],
  [['line', 'judgeRun'], 1], [['line', 'judgeWhy'], 3], [['line', 'serverScript'], 'no'], [['line', 'exec'], 'node'],
  [['line', 'programs'], 'node'],
  [['budget'], 'x'], [['budget', 'attempts'], '0'], [['budget', 'ran'], null], [['budget', 'seconds'], true],
  [['budget', 'looks'], '1'],
  [['lock'], 0], [['lock', 'waitedMs'], '0'],
];

function removeAt(f, path) {
  let o = f;
  for (let i = 0; i < path.length - 1; i += 1) o = o[path[i]];
  delete o[path[path.length - 1]];
}
function setAt(f, path, value) {
  let o = f;
  for (let i = 0; i < path.length - 1; i += 1) o = o[path[i]];
  o[path[path.length - 1]] = value;
}

const REFUSING_ROWS = new Set(['B1', 'B2', 'B3', 'B3b', 'B4', 'B5', 'B6', 'B6b', 'B7', 'B7a', 'B8', 'B9', 'B10', 'B11']);

/** One case of the sweep; returns a failure description or null. No allocation beyond the decision itself. */
function checkCase(decide, f) {
  const got = decide(f);
  const want = oracleRow(f);
  if (!got || got.row !== want) return `row ${got && got.row} != oracle ${want}`;
  if (got.ruleId !== 'local.acp-builder-command' || got.ruleVersion !== 2) return `rule ${got.ruleId}@${got.ruleVersion}`;
  if (REFUSING_ROWS.has(want) && (got.row === 'B12' || got.decision !== 'deny')) return `${want} true but ${got.row} ${got.decision}`;
  if ((got.decision === 'allow') !== (got.row === 'B12')) return `decision ${got.decision} on row ${got.row}`;
  if (got.decision !== 'allow' && got.decision !== 'deny') return `decision ${got.decision}`;
  if (got.row === 'B12' && !(Array.isArray(f.line.exec) && f.line.exec.length > 0)) return 'B12 with an empty exec';
  if (typeof got.words !== 'string') return 'words not a string';
  const words = expectedWords(got.row, f);
  if (words !== null && got.words !== words) return `words ${JSON.stringify(got.words)} != ${JSON.stringify(words)}`;
  return null;
}

/** Runs checks, keeps the first few failures, asserts none at the end. */
function makeTally() {
  const t = { count: 0, failures: [], failed: 0 };
  t.check = (decide, f) => {
    t.count += 1;
    const why = checkCase(decide, f);
    if (why) {
      t.failed += 1;
      if (t.failures.length < 5) t.failures.push(`${why} for ${JSON.stringify(f)}`);
    }
  };
  return t;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- a. pin (T18) ----
test('pin (T18): the rule text is the design block byte for byte and hashes to the pinned sha256', async () => {
  const rule = await loadRule();
  assert.equal(rule.RULE_ID, 'local.acp-builder-command');
  assert.equal(rule.RULE_VERSION, 2);
  assert.equal(typeof rule.BUILDER_RULE_TEXT, 'string', 'BUILDER_RULE_TEXT is exported');
  assert.equal(rule.BUILDER_RULE_SHA256, PINNED_SHA);
  assert.equal(sha256(rule.BUILDER_RULE_TEXT), PINNED_SHA);
  assert.ok(!rule.BUILDER_RULE_TEXT.endsWith('\n'), 'no trailing newline');

  // One word changed changes the hash.
  const changed = rule.BUILDER_RULE_TEXT.replace('-> deny', '-> allow');
  assert.notEqual(changed, rule.BUILDER_RULE_TEXT);
  assert.notEqual(sha256(changed), PINNED_SHA);
});

// ---- b. words (T11) ----
test('words (T11): one input per row gives the exact row, decision and words of the block', async () => {
  const { decideBuilderCommand: decide } = await loadRule();
  const cases = [
    ['B1', facts({ run: { runner: null } })],
    ['B1', facts({ run: { sandboxOn: false } })],
    ['B2', facts({ run: { mode: 'ask' } })],
    ['B2', facts({ run: { agent: 'codex' } })],
    ['B2', facts({ run: { flag: false } })],
    ['B2', facts({ run: { builder: false } })],
    ['B3', facts({ folder: { isDir: false } })],
    ['B3', facts({ folder: { notHome: false } })],
    ['B3', facts({ folder: { notContainingHome: false } })],
    ['B3', facts({ folder: { overlap: true } })],
    ['B3b', facts({ folder: { hostRunLink: { path: '.husky/pre-commit', kind: 'a symbolic link' } } })],
    ['B3b', facts({ folder: { hostRunLink: { path: 'apps/x/CLAUDE.md', kind: 'hard-linked' } } })],
    ['B4', facts({ signin: { fresh: false } })],
    ['B4', facts({ signin: { fresh: false, notFreshWords: 'Your Scarloop sign-in is 3 days old' } })],
    ['B5', facts({ pinned: { same: false } })],
    ['B6', facts({ budget: { attempts: 80 } })],
    ['B6b', facts({ line: { readOnly: true }, budget: { looks: 300 } })],
    ['B7', facts({ lock: { waitedMs: 240001 } })],
    ['B7a', facts({ run: { openFileCalls: 1 } })],
    ['B8', facts({ line: { hasGit: true } })],
    ['B9', facts({ line: { judgeIrreversible: true } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['npx'], judgeWhy: 'npx is class network' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['npm exec'], judgeWhy: 'w' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['pnpm dlx'], judgeWhy: 'w' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['yarn dlx'], judgeWhy: 'w' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['vitest'], judgeWhy: 'use `vitest run <files>`' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['tsc'], judgeWhy: 'w' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['eslint'], judgeWhy: 'w' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['prettier'], judgeWhy: 'w' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['npm'], judgeWhy: 'npm install is class network' } })],
    ['B10', facts({ line: { judgeRun: false, programs: ['tsx'], judgeWhy: 'not a known command' } })],
    ['B11', facts({ line: { serverScript: true } })],
    ['B12', facts()],
    ['B13', facts({ line: { exec: [] } })],
  ];
  // Words typed literally for the rows whose words come from facts, so a wrong concatenation shows.
  const literal = new Map([
    [10, 'the host-run file .husky/pre-commit is a symbolic link: the coordinator replaces it with a plain file or removes it before the round'],
    [11, 'the host-run file apps/x/CLAUDE.md is hard-linked: the coordinator replaces it with a plain file or removes it before the round'],
    [12, 'sign in again (wait; the sign-in is being renewed)'],
    [13, 'Your Scarloop sign-in is 3 days old (wait; the sign-in is being renewed)'],
    [21, 'tools are run by name (vitest, tsc, eslint, prettier) or with `npm test` / `npm run <script>`; nothing is downloaded here. npx is class network'],
    [25, "the tool must be installed in this folder's node_modules (the coordinator prepares dependencies). use `vitest run <files>`"],
    [29, 'no network and no installs here (the coordinator prepares dependencies). npm install is class network'],
    [30, 'no network and no installs here (the coordinator prepares dependencies). not a known command'],
  ]);
  cases.forEach(([row, f], i) => {
    const got = decide(f);
    assert.equal(got.ruleId, 'local.acp-builder-command', `case ${i}`);
    assert.equal(got.ruleVersion, 2, `case ${i}`);
    assert.equal(got.row, row, `case ${i}`);
    assert.equal(got.decision, row === 'B12' ? 'allow' : 'deny', `case ${i}`);
    assert.equal(typeof got.words, 'string', `case ${i}`);
    if (literal.has(i)) assert.equal(got.words, literal.get(i), `case ${i}`);
    const words = expectedWords(row, f);
    if (words !== null) assert.equal(got.words, words, `case ${i} (${row})`);
  });
  const rows = new Set(cases.map(([r]) => r));
  assert.deepEqual([...rows].sort(), ['B1', 'B10', 'B11', 'B12', 'B13', 'B2', 'B3', 'B3b', 'B4', 'B5', 'B6', 'B6b', 'B7', 'B7a', 'B8', 'B9'],
    'every row has a case');

  // B3b sits after B3 and before B4.
  const link = { path: '.husky/pre-commit', kind: 'a symbolic link' };
  assert.equal(decide(facts({ folder: { overlap: true, hostRunLink: link } })).row, 'B3');
  assert.equal(decide(facts({ folder: { isDir: false, hostRunLink: link } })).row, 'B3');
  assert.equal(decide(facts({ folder: { hostRunLink: link }, signin: { fresh: false } })).row, 'B3b');
  assert.equal(decide(facts({ folder: { hostRunLink: link }, pinned: { same: false } })).row, 'B3b');
});

// ---- c. order and edges ----
test('order and edges: budget, looks, wait and open calls fire at their exact edges and only for their class', async () => {
  const { decideBuilderCommand: decide } = await loadRule();
  const row = (patch) => decide(facts(patch)).row;
  const cmd = { readOnly: false };
  const look = { readOnly: true };

  // B6: attempts 80, ran 40, seconds 1200; not one below; only when readOnly is false.
  assert.equal(row({ line: cmd, budget: { attempts: 80 } }), 'B6');
  assert.equal(row({ line: cmd, budget: { ran: 40 } }), 'B6');
  assert.equal(row({ line: cmd, budget: { seconds: 1200 } }), 'B6');
  assert.equal(row({ line: cmd, budget: { attempts: 79, ran: 39, seconds: 1199 } }), 'B12');
  assert.equal(row({ line: cmd, budget: { attempts: 79 } }), 'B12');
  assert.equal(row({ line: cmd, budget: { ran: 39 } }), 'B12');
  assert.equal(row({ line: cmd, budget: { seconds: 1199 } }), 'B12');
  assert.equal(row({ line: look, budget: { attempts: 80, ran: 40, seconds: 1200 } }), 'B12');

  // B6b: looks 300, not 299; only when readOnly is true.
  assert.equal(row({ line: look, budget: { looks: 300 } }), 'B6b');
  assert.equal(row({ line: look, budget: { looks: 299 } }), 'B12');
  assert.equal(row({ line: cmd, budget: { looks: 300 } }), 'B12');

  // B7: waitedMs 240001, not 240000; only when readOnly is false.
  assert.equal(row({ line: cmd, lock: { waitedMs: 240001 } }), 'B7');
  assert.equal(row({ line: cmd, lock: { waitedMs: 240000 } }), 'B12');
  assert.equal(row({ line: look, lock: { waitedMs: 240001 } }), 'B12');

  // B7a: only when readOnly is false and openFileCalls > 0.
  assert.equal(row({ line: cmd, run: { openFileCalls: 1 } }), 'B7a');
  assert.equal(row({ line: cmd, run: { openFileCalls: 0 } }), 'B12');
  assert.equal(row({ line: look, run: { openFileCalls: 5 } }), 'B12');

  // A look is never refused by B6, B7 or B7a, whatever the counters.
  const lookResult = decide(facts({
    line: look, budget: { attempts: 999, ran: 999, seconds: 99999, looks: 0 }, lock: { waitedMs: 1e9 }, run: { openFileCalls: 9 },
  }));
  assert.equal(lookResult.row, 'B12');
  assert.equal(lookResult.decision, 'allow');

  // Neighbours: B6 before B7, B7 before B7a, B7a before B8.
  assert.equal(row({ line: cmd, budget: { ran: 40 }, lock: { waitedMs: 240001 } }), 'B6');
  assert.equal(row({ line: cmd, lock: { waitedMs: 240001 }, run: { openFileCalls: 1 } }), 'B7');
  assert.equal(row({ line: { readOnly: false, hasGit: true }, run: { openFileCalls: 1 } }), 'B7a');

  // The ladder: every row failing, then fixed one at a time in row order, gives each row in turn.
  const f = facts({
    run: { runner: null, sandboxOn: false, mode: 'ask', openFileCalls: 1 },
    folder: { overlap: true, hostRunLink: { path: 'CLAUDE.md', kind: 'a symbolic link' } },
    signin: { fresh: false }, pinned: { same: false },
    budget: { attempts: 80 }, lock: { waitedMs: 240001 },
    line: { readOnly: false, hasGit: true, judgeIrreversible: true, judgeRun: false, serverScript: true },
  });
  const fixes = [
    ['B1', () => { f.run.runner = '/x/runner'; f.run.sandboxOn = true; }],
    ['B2', () => { f.run.mode = 'auto'; }],
    ['B3', () => { f.folder.overlap = false; }],
    ['B3b', () => { f.folder.hostRunLink = null; }],
    ['B4', () => { f.signin.fresh = true; }],
    ['B5', () => { f.pinned.same = true; }],
    ['B6', () => { f.budget.attempts = 0; }],
    ['B7', () => { f.lock.waitedMs = 0; }],
    ['B7a', () => { f.run.openFileCalls = 0; }],
    ['B8', () => { f.line.hasGit = false; }],
    ['B9', () => { f.line.judgeIrreversible = false; }],
    ['B10', () => { f.line.judgeRun = true; }],
    ['B11', () => { f.line.serverScript = false; }],
  ];
  for (const [expected, fix] of fixes) {
    assert.equal(decide(f).row, expected);
    fix();
  }
  assert.equal(decide(f).row, 'B12');
});

// ---- d. sweep (I2) ----
test('sweep (I2): production equals the oracle on every combination, edge value and 100000 seeded inputs', async () => {
  const { decideBuilderCommand: decide } = await loadRule();
  const tally = makeTally();

  // (1) Exhaustive over the 19 two-valued inputs (bit set = the non-passing value); budget, lock, openFileCalls passing.
  // The 19: run.mode, run.agent, run.flag, run.builder, run.runner, run.sandboxOn (6); folder.isDir, notHome,
  // notContainingHome, overlap, hostRunLink (5); signin.fresh; pinned.same; line.readOnly, hasGit, judgeIrreversible,
  // judgeRun, serverScript, exec (6). 6 + 5 + 1 + 1 + 6 = 19 bits, 2 ** 19 = 524288 cases.
  const LINK = Object.freeze({ path: '.husky/pre-commit', kind: 'a symbolic link' });
  const EXEC = Object.freeze(['/usr/bin/node', 'x.test.mjs']);
  const EMPTY = Object.freeze([]);
  const PROGRAMS = Object.freeze(['node']);
  const f = base();
  f.line.programs = PROGRAMS;
  const BITS = 19;
  for (let k = 0; k < 2 ** BITS; k += 1) {
    f.run.mode = k & 1 ? 'ask' : 'auto';
    f.run.agent = k & 2 ? 'codex' : 'claude';
    f.run.flag = !(k & 4);
    f.run.builder = !(k & 8);
    f.run.runner = k & 16 ? null : '/x/runner';
    f.run.sandboxOn = !(k & 32);
    f.folder.isDir = !(k & 64);
    f.folder.notHome = !(k & 128);
    f.folder.notContainingHome = !(k & 256);
    f.folder.overlap = Boolean(k & 512);
    f.folder.hostRunLink = k & 1024 ? LINK : null;
    f.signin.fresh = !(k & 2048);
    f.pinned.same = !(k & 4096);
    f.line.readOnly = Boolean(k & 8192);
    f.line.hasGit = Boolean(k & 16384);
    f.line.judgeIrreversible = Boolean(k & 32768);
    f.line.judgeRun = !(k & 65536);
    f.line.serverScript = Boolean(k & 131072);
    f.line.exec = k & 262144 ? EMPTY : EXEC;
    tally.check(decide, f);
  }
  const exhaustive = tally.count;

  // (2) Exhaustive over the budget x wait x openFileCalls edge values times readOnly, everything else passing.
  // 2 (attempts) * 2 (ran) * 2 (seconds) * 2 (looks) * 3 (waitedMs) * 2 (openFileCalls) * 2 (readOnly) = 192 cases.
  const g = base();
  for (const attempts of [79, 80]) for (const ran of [39, 40]) for (const seconds of [1199, 1200])
    for (const looks of [299, 300]) for (const waitedMs of [0, 240000, 240001]) for (const openFileCalls of [0, 1])
      for (const readOnly of [true, false]) {
        g.budget.attempts = attempts; g.budget.ran = ran; g.budget.seconds = seconds; g.budget.looks = looks;
        g.lock.waitedMs = waitedMs; g.run.openFileCalls = openFileCalls; g.line.readOnly = readOnly;
        tally.check(decide, g);
      }
  const edges = tally.count - exhaustive;

  // (3) 100000 seeded pseudo-random inputs over the whole space, a few with a missing or wrong-typed fact.
  const r = mulberry32(0xa56b1);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const pass = (p = 0.85) => r() < p;
  const PROGRAM_NAMES = ['npx', 'npm exec', 'pnpm dlx', 'yarn dlx', 'vitest', 'tsc', 'eslint', 'prettier', 'node', 'npm', 'cargo', 'tsx'];
  for (let i = 0; i < 100000; i += 1) {
    const h = {
      run: {
        mode: pass() ? 'auto' : pick(['ask', 'read', 'steps', 'assigned']),
        agent: pass() ? 'claude' : pick(['codex', 'opencode', 'gemini']),
        flag: pass(0.9), builder: pass(0.9), runner: pass(0.9) ? '/x/runner' : null, sandboxOn: pass(0.9),
        openFileCalls: pass() ? 0 : pick([1, 2, 7]),
      },
      folder: {
        isDir: pass(0.93), notHome: pass(0.93), notContainingHome: pass(0.93), overlap: !pass(0.93),
        hostRunLink: pass(0.9) ? null : {
          path: pick(['.husky/pre-commit', 'CLAUDE.md', 'apps/x/CLAUDE.md', '.cargo']),
          kind: pick(['a symbolic link', 'hard-linked']),
        },
      },
      signin: { fresh: pass(0.9), notFreshWords: pick(['sign in again', 'the sign-in is old']) },
      pinned: { same: pass(0.93) },
      line: {
        readOnly: r() < 0.4, hasGit: !pass(0.9), judgeIrreversible: !pass(0.93), judgeRun: pass(0.8),
        judgeWhy: pick(['not a known command', 'class network', '']), serverScript: !pass(0.93),
        exec: pass(0.9) ? ['/usr/bin/node', 'a.mjs'] : [], programs: [pick(PROGRAM_NAMES)],
      },
      budget: {
        attempts: pick([0, 1, 79, 80, 81, Math.floor(r() * 200)]), ran: pick([0, 39, 40, 41, Math.floor(r() * 100)]),
        seconds: pick([0, 1199, 1200, 1201, Math.floor(r() * 3000)]), looks: pick([0, 299, 300, 301, Math.floor(r() * 600)]),
      },
      lock: { waitedMs: pick([0, 240000, 240001, Math.floor(r() * 500000)]) },
    };
    if (r() < 0.03) {
      const [path, wrong] = pick(FIELDS);
      if (pass(0.5)) removeAt(h, path); else setAt(h, path, wrong);
    }
    tally.check(decide, h);
  }
  const random = tally.count - exhaustive - edges;

  console.log(`builder rule sweep: ${tally.count} cases checked (${exhaustive} exhaustive, ${edges} edge, ${random} random)`);
  assert.deepEqual(tally.failures, [], `${tally.failed} of ${tally.count} cases failed`);
  assert.equal(exhaustive, 524288);
  assert.equal(edges, 192);
  assert.equal(random, 100000);
  assert.equal(tally.count, 624480);
});

// ---- e. missing facts ----
test('missing facts: each field removed, or of a wrong type, is B13 "not decided: refused", never a throw', async () => {
  const { decideBuilderCommand: decide } = await loadRule();
  const B13 = { row: 'B13', decision: 'deny', words: 'not decided: refused' };
  const pickOut = (d) => ({ row: d.row, decision: d.decision, words: d.words });

  for (const [path, wrong] of FIELDS) {
    const removed = base();
    removeAt(removed, path);
    let got;
    assert.doesNotThrow(() => { got = decide(removed); }, `removing ${path.join('.')} does not throw`);
    assert.deepEqual(pickOut(got), B13, `removed ${path.join('.')}`);
    assert.equal(got.ruleId, 'local.acp-builder-command');
    assert.equal(got.ruleVersion, 2);

    const mistyped = base();
    setAt(mistyped, path, wrong);
    assert.doesNotThrow(() => { got = decide(mistyped); }, `${path.join('.')} = ${JSON.stringify(wrong)} does not throw`);
    assert.deepEqual(pickOut(got), B13, `${path.join('.')} = ${JSON.stringify(wrong)}`);
  }

  // runner undefined is missing, not "== null" (B1); hostRunLink undefined is missing, not "no link".
  const noRunner = base();
  noRunner.run.runner = undefined;
  assert.equal(decide(noRunner).row, 'B13');
  const noLink = base();
  noLink.folder.hostRunLink = undefined;
  assert.equal(decide(noLink).row, 'B13');

  // A half-made link fact is missing too.
  for (const link of [{ path: '.husky/pre-commit' }, { kind: 'a symbolic link' }, { path: 1, kind: 'hard-linked' }]) {
    const f = facts({ folder: { hostRunLink: link } });
    assert.deepEqual(pickOut(decide(f)), B13, JSON.stringify(link));
  }

  // No facts at all.
  for (const f of [undefined, null, {}, [], 'facts', 42]) {
    let got;
    assert.doesNotThrow(() => { got = decide(f); }, `facts = ${JSON.stringify(f)}`);
    assert.deepEqual(pickOut(got), B13, `facts = ${JSON.stringify(f)}`);
  }
});

// ---- f. purity ----
test('purity: the input is not mutated, each call returns a fresh object, the module reads no design file', async () => {
  const { decideBuilderCommand: decide } = await loadRule();

  const inputs = [facts(), facts({ line: { judgeRun: false, programs: ['npx'] } }),
    facts({ folder: { hostRunLink: { path: 'CLAUDE.md', kind: 'hard-linked' } } }), facts({ signin: { fresh: false } })];
  for (const f of inputs) {
    const before = JSON.stringify(f);
    const plain = decide(f);
    assert.equal(JSON.stringify(f), before, 'input unchanged');
    const frozen = deepFreeze(JSON.parse(before));
    let fromFrozen;
    assert.doesNotThrow(() => { fromFrozen = decide(frozen); }, 'a deep-frozen input works');
    assert.deepEqual(fromFrozen, plain);
    const again = decide(f);
    assert.notEqual(again, plain, 'a fresh object each call');
    assert.deepEqual(again, plain);
    plain.row = 'changed';
    assert.notEqual(decide(f).row, 'changed', 'a returned object shares nothing with later calls');
  }

  assert.ok(existsSync(SRC), 'src/builder-command-rule.mjs exists');
  const source = readFileSync(SRC, 'utf8');
  assert.ok(!source.includes('readFileSync'), 'the module does not read files');
  assert.ok(!source.includes('docs/program'), 'the module does not read the design file at runtime');
});
