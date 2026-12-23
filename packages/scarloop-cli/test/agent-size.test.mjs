// Tests for src/agent-size.mjs: the size table, fact makers, drop rule and why line, 3.10.1 (a), (b). Test ids:
// t.router.size, t.router.precedence, t.router.facts, t.router.named_word, t.router.drop, t.router.why,
// t.router.never_scarloop (the static half for this file only). Fixtures are hermetic: a real temp folder per entry (so
// realpath, ../x and links are real) and a scripted deps.git (no real git process, no network, no model).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SIZE_ORDER,
  taskTokens,
  matchList,
  loadRouterKnowledge,
  validateSizeTable,
  pathWords,
  pathWordsQuoted,
  isRiskyPath,
  firstRow,
  makeFacts,
  ledgerSmallOk,
  decideSize,
} from '../src/agent-size.mjs';

const GOLDEN = JSON.parse(readFileSync(new URL('./golden/agent-size.golden.json', import.meta.url), 'utf8'));
const KNOWLEDGE_DIR = fileURLToPath(new URL('../knowledge/router/', import.meta.url));
const SRC_FILE = fileURLToPath(new URL('../src/agent-size.mjs', import.meta.url));

const GROUP_TEST_ID = Object.freeze({
  size: 't.router.size',
  precedence: 't.router.precedence',
  facts: 't.router.facts',
  drop: 't.router.drop',
  override: 't.router.size',
});

function taskOf(entry) {
  if (typeof entry.task === 'string') return entry.task;
  const pad = entry.pad_to - entry.base.length - 1;
  return entry.base + ' ' + 'z'.repeat(pad);
}

function shortTask(entry) {
  const t = typeof entry.task === 'string' ? entry.task : `${entry.base} (padded to ${entry.pad_to})`;
  return t.length > 48 ? t.slice(0, 48) : t;
}

function writeFile(root, rel) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, 'x\n');
}

/** A real folder for one entry: parent/w is the work folder; `outside` files go in parent. */
function makeFolder(entry) {
  const parent = mkdtempSync(join(tmpdir(), 'sz-'));
  const folder = join(parent, 'w');
  mkdirSync(folder, { recursive: true });
  for (const f of entry.files ?? []) writeFile(folder, f);
  for (const f of entry.untracked ?? []) writeFile(folder, f);
  for (const f of entry.outside ?? []) writeFile(parent, f);
  for (const [linkPath, target] of Object.entries(entry.links ?? {})) {
    const full = join(folder, linkPath);
    mkdirSync(dirname(full), { recursive: true });
    symlinkSync(target, full);
  }
  return folder;
}

/** A scripted git: records every call; never starts a process. */
function scriptedGit(entry) {
  const calls = [];
  const git = (folder, args) => {
    calls.push(args.join(' '));
    const key = args.join(' ');
    if (key === 'rev-parse --is-inside-work-tree') {
      return entry.git === false ? { code: 128, stdout: '' } : { code: 0, stdout: 'true\n' };
    }
    if (key === 'ls-files') {
      const files = entry.files ?? [];
      return { code: 0, stdout: files.length ? files.join('\n') + '\n' : '' };
    }
    if (key === 'status --porcelain') {
      const lines = [];
      for (let i = 0; i < (entry.dirty ?? 0); i++) lines.push(` M f${i}.txt`);
      return { code: 0, stdout: lines.length ? lines.join('\n') + '\n' : '' };
    }
    throw new Error(`unexpected git call: ${key}`);
  };
  return { git, calls };
}

/** Runs one golden entry: facts (with the $self ledger filled in) and the decision. */
function runEntry(entry) {
  const task = taskOf(entry);
  const folder = makeFolder(entry);
  const first = scriptedGit(entry);
  const bare = makeFacts({ task, folder, assignee: 'priya', ledger: [], deps: { git: first.git } });
  const classId = bare.class_id;
  const ledger = (entry.ledger ?? []).map((line) => ({
    ...line,
    class_id: line.class_id === '$self' ? classId : line.class_id === '$other' ? 'other' : line.class_id,
  }));
  const second = scriptedGit(entry);
  const facts = makeFacts({ task, folder, assignee: 'priya', ledger, deps: { git: second.git } });
  const opts = entry.sizeOverride ? { sizeOverride: entry.sizeOverride } : {};
  const decision = decideSize(facts, opts);
  return { task, folder, facts, decision, classId, calls: second.calls, opts };
}

function expectedWhy(entry, classId) {
  return entry.why.split('<class_id>').join(classId);
}

// One test per golden entry, named by the group's test id.
for (const entry of GOLDEN.entries) {
  const id = GROUP_TEST_ID[entry.group];
  test(`${id}: ${entry.id} ${shortTask(entry)}`, () => {
    assert.ok(id, `unknown group ${entry.group}`);
    const { task, facts, decision, calls } = runEntry(entry);
    if (entry.pad_to !== undefined) assert.equal(task.length, entry.pad_to, 'padded task length');
    assert.equal(facts.chars, task.length, 'chars is the task length');
    assert.equal(facts.row_id, entry.row, `${entry.id}: row that hit (${entry.note})`);
    assert.equal(decision.row, entry.row, `${entry.id}: decision row`);
    assert.equal(decision.size, entry.size, `${entry.id}: size (${entry.note})`);
    if (entry.drop === true) {
      assert.ok(decision.drop, `${entry.id}: drop expected`);
      assert.equal(decision.drop.id, 'd1');
    } else {
      assert.equal(decision.drop, null, `${entry.id}: no drop expected`);
    }
    assert.equal(decision.override, Boolean(entry.sizeOverride), `${entry.id}: override flag`);
    for (const [key, value] of Object.entries(entry.facts ?? {})) {
      assert.deepEqual(facts[key], value, `${entry.id}: fact ${key}`);
    }
    if (entry.git === false) {
      assert.deepEqual(calls, ['rev-parse --is-inside-work-tree'], 'not git: ls-files and status are never called');
    }
  });
}

// t.router.why: every entry with a golden line gets the exact line, twice, byte-identical.
for (const entry of GOLDEN.entries.filter((e) => typeof e.why === 'string')) {
  test(`t.router.why: ${entry.id} ${shortTask(entry)}`, () => {
    const { facts, classId, opts } = runEntry(entry);
    const a = decideSize(facts, opts).why;
    const b = decideSize(facts, opts).why;
    assert.equal(typeof a, 'string');
    assert.equal(a, b, 'same input twice gives byte-identical lines');
    assert.equal(Buffer.compare(Buffer.from(a), Buffer.from(b)), 0);
    assert.equal(a, expectedWhy(entry, classId));
  });
}

test('t.router.why: every decision line names its row id', () => {
  for (const entry of GOLDEN.entries) {
    const { decision } = runEntry(entry);
    assert.ok(decision.why.includes('row ' + entry.row), `${entry.id}: "${decision.why}" names row ${entry.row}`);
    assert.ok(decision.why.startsWith('size: ' + decision.size.padEnd(8) + 'why: '), `${entry.id}: line shape`);
  }
});

test('t.router.size: SIZE_ORDER is small, medium, large and frozen', () => {
  assert.deepEqual([...SIZE_ORDER], ['small', 'medium', 'large']);
  assert.ok(Object.isFrozen(SIZE_ORDER));
});

test('t.router.size: the loader refuses a table with no catch-all last row', () => {
  // The real table loads and ends with the catch-all.
  const k = loadRouterKnowledge();
  const rows = k.sizeTable.rows;
  const last = rows[rows.length - 1];
  assert.deepEqual([...last.all], []);
  assert.equal(last.any, undefined);
  assert.ok(Object.isFrozen(k.sizeTable) && Object.isFrozen(rows) && Object.isFrozen(rows[0]), 'deep-frozen');

  const noCatchAll = { version: 'size-table.v1', rows: [{ id: 's.r1', size: 'large', may_drop: false, all: [['risk_cues', 'nonempty']]}] };
  assert.throws(() => validateSizeTable(noCatchAll));
  const anyLast = { version: 'size-table.v1', rows: [{ id: 's.r8', size: 'medium', may_drop: true, all: [], any: [['chars', '>', 1]] }] };
  assert.throws(() => validateSizeTable(anyLast));
  assert.throws(() => validateSizeTable({ version: 'size-table.v1', rows: [] }));
  const repeated = { version: 'size-table.v1', rows: [
    { id: 's.r8', size: 'medium', may_drop: true, all: [['chars', '>', 1]] },
    { id: 's.r8', size: 'medium', may_drop: true, all: [] },
  ] };
  assert.throws(() => validateSizeTable(repeated));

  // loadRouterKnowledge(dir) runs the same check on a folder whose table has no catch-all.
  const dir = mkdtempSync(join(tmpdir(), 'szk-'));
  for (const name of readdirSync(KNOWLEDGE_DIR).filter((n) => n.endsWith('.json'))) {
    writeFileSync(join(dir, name), readFileSync(join(KNOWLEDGE_DIR, name)));
  }
  writeFileSync(join(dir, 'size-table.v1.json'), JSON.stringify(noCatchAll));
  assert.throws(() => loadRouterKnowledge(dir));
});

test('t.router.size: a text no row but the catch-all matches still gets a size', () => {
  const k = loadRouterKnowledge();
  const row = firstRow({
    task_tokens: ['zz'], risk_cues: [], small_words: [], scope_words: [], chars: 2, named_paths: 0,
    named_path_list: [], risky_path: false, is_git: false, dirty_files: 0,
  }, k.sizeTable);
  assert.equal(row.id, 's.r8');
  assert.equal(row.size, 'medium');
});

test('t.router.precedence: rows in design order, s.r7 deleted and its id not reused', () => {
  const ids = loadRouterKnowledge().sizeTable.rows.map((r) => r.id);
  assert.deepEqual(ids, ['s.r1', 's.r2', 's.r3', 's.r4', 's.r5', 's.r6', 's.r8']);
});

test('t.router.facts: task_tokens split rule examples', () => {
  assert.deepEqual(taskTokens('rename AuthService'), ['rename', 'authservice', 'auth', 'service']);
  assert.deepEqual(taskTokens('OAuth'), ['oauth', 'o', 'auth']);
  assert.deepEqual(taskTokens('users_table'), ['users_table', 'users', 'table']);
  assert.deepEqual(taskTokens('README.md.'), ['readme.md', 'readme', 'md']);
  assert.deepEqual(taskTokens('../x.md'), ['x.md', 'x', 'md']);
  assert.deepEqual(taskTokens('fix fix'), ['fix', 'fix'], 'duplicates kept');
  assert.deepEqual(taskTokens(''), []);
});

test('t.router.facts: list match takes two-word entries on two tokens in a row, deduped in order', () => {
  const entries = ['typo', 'quick question', 'wording'];
  assert.deepEqual(matchList(['wording', 'quick', 'question', 'typo', 'wording'], entries), ['wording', 'quick question', 'typo']);
  assert.deepEqual(matchList(['quick', 'the', 'question'], entries), []);
  assert.deepEqual(matchList(['reformat'], ['format']), []);
});

test('t.router.facts: pathWords strips quotes and end punctuation and reads the first 50 words only', () => {
  assert.deepEqual(pathWords('rename `a.ts` and "b.ts", (c.md). . ..'), ['rename', 'a.ts', 'and', 'b.ts', 'c.md']);
  const words49 = Array(49).fill('zz').join(' ');
  assert.equal(pathWords(words49 + ' README.md').at(-1), 'README.md');
  assert.equal(pathWords(words49 + ' zz README.md').includes('README.md'), false);
});

test('t.router.facts: a path past the first 50 words is not a named path', () => {
  const entry = { files: ['README.md'], dirty: 0 };
  const folder = makeFolder(entry);
  const far = makeFacts({ task: Array(50).fill('zz').join(' ') + ' README.md', folder, assignee: 'priya', ledger: [], deps: { git: scriptedGit(entry).git } });
  assert.equal(far.named_paths, 0);
  const near = makeFacts({ task: Array(49).fill('zz').join(' ') + ' README.md', folder, assignee: 'priya', ledger: [], deps: { git: scriptedGit(entry).git } });
  assert.equal(near.named_paths, 1);
});

// t.router.named_word (R1 fix, 2026-11-24): a word names a path only when it resolves AND looks like a path
// (has `/` or `.`, was quoted, or is a pinned risky file name or starts with a pinned risky name prefix). Found by a real dry run: "security" matched the tracked
// fake binary test/fixtures/fakebin/security and made the task risky.
function namedWordFacts(files, task) {
  const entry = { files, dirty: 0 };
  const folder = makeFolder(entry);
  try {
    const facts = makeFacts({ task, folder, assignee: 'priya', ledger: [], deps: { git: scriptedGit(entry).git } });
    return { facts, decision: decideSize(facts) };
  } finally {
    rmSync(dirname(folder), { recursive: true, force: true });
  }
}

test('t.router.named_word: pathWordsQuoted knows which words were quoted; pathWords is unchanged', () => {
  const text = 'rename `a.ts` and "docs", \'b\' (c.md) plain.';
  assert.deepEqual(pathWordsQuoted(text), [
    { word: 'rename', quoted: false },
    { word: 'a.ts', quoted: true },
    { word: 'and', quoted: false },
    { word: 'docs', quoted: true },
    { word: 'b', quoted: true },
    { word: 'c.md', quoted: false },
    { word: 'plain', quoted: false },
  ]);
  assert.deepEqual(pathWords(text), pathWordsQuoted(text).map((p) => p.word));
});

test('t.router.named_word: (a) the plain word "security" is not the tracked fake binary', () => {
  const { facts, decision } = namedWordFacts(
    ['test/fixtures/fakebin/security'],
    "Add PostgreSQL row-level security so tenant A can never read tenant B's rows, with a migration",
  );
  assert.deepEqual(facts.named_path_list, []);
  assert.equal(facts.named_paths, 0);
  assert.equal(facts.risky_path, false);
  assert.equal(facts.row_id, 's.r1', 'still large by the risk cues');
  assert.equal(decision.size, 'large');
});

test('t.router.named_word: (b) the plain word "docs" is not the root folder; `docs` is', () => {
  const plain = namedWordFacts(['docs/guide.md'], 'add tests to docs').facts;
  assert.equal(plain.named_paths, 0);
  assert.deepEqual(plain.named_path_list, []);
  const quoted = namedWordFacts(['docs/guide.md'], 'add tests to `docs`').facts;
  assert.deepEqual(quoted.named_path_list, ['docs']);
});

test('t.router.named_word: (c) README.md has a dot and still counts (small by s.r6)', () => {
  const { facts, decision } = namedWordFacts(['README.md'], 'Fix a typo in README.md');
  assert.deepEqual(facts.named_path_list, ['README.md']);
  assert.equal(facts.row_id, 's.r6');
  assert.equal(decision.size, 'small');
});

test('t.router.named_word: (d) Dockerfile is a pinned risky name and still counts (large by s.r2)', () => {
  const { facts, decision } = namedWordFacts(['Dockerfile'], 'edit the Dockerfile');
  assert.deepEqual(facts.named_path_list, ['Dockerfile']);
  assert.equal(facts.risky_path, true);
  assert.deepEqual(facts.risk_cues, []);
  assert.equal(facts.row_id, 's.r2');
  assert.equal(decision.size, 'large');
});

test('t.router.named_word: (e) a quoted bare name still counts', () => {
  const { facts } = namedWordFacts(['test/fixtures/fakebin/security'], 'fix the typo in `security`');
  assert.deepEqual(facts.named_path_list, ['test/fixtures/fakebin/security']);
});

test('t.router.named_word: (f) a word with a slash still counts', () => {
  const { facts } = namedWordFacts(['src/a.ts'], 'fix the typo in src/a.ts');
  assert.deepEqual(facts.named_path_list, ['src/a.ts']);
});

test('t.router.named_word: (g) the bare secret key name id_rsa still counts by the name prefix (large by s.r2)', () => {
  const { facts, decision } = namedWordFacts(['id_rsa'], 'update id_rsa');
  assert.deepEqual(facts.named_path_list, ['id_rsa']);
  assert.equal(facts.risky_path, true);
  assert.equal(facts.row_id, 's.r2');
  assert.equal(decision.size, 'large');
});

test('t.router.facts: isRiskyPath by part, prefix, name, name prefix and extension', () => {
  const r = loadRouterKnowledge().riskyPaths;
  assert.equal(isRiskyPath('db/migrations/0001.sql', r), true);
  assert.equal(isRiskyPath('.github/workflows/ci.yml', r), true);
  assert.equal(isRiskyPath('yarn.lock', r), true);
  assert.equal(isRiskyPath('config/.env.test', r), true);
  assert.equal(isRiskyPath('keys/id_ed25519', r), true);
  assert.equal(isRiskyPath('certs/a.key', r), true);
  assert.equal(isRiskyPath('docs/guide.md', r), false);
  assert.equal(isRiskyPath('src/author.ts', r), false);
});

test('t.router.facts: the fact record has exactly the design fields', () => {
  const entry = { files: ['README.md'], dirty: 0 };
  const folder = makeFolder(entry);
  const facts = makeFacts({ task: 'fix the typo in README.md', folder, assignee: 'arun', ledger: [], deps: { git: scriptedGit(entry).git } });
  assert.deepEqual(Object.keys(facts).sort(), [
    'assignee', 'chars', 'class_id', 'dirty_files', 'is_git', 'ledger_counts', 'ledger_small_ok', 'named_path_list',
    'named_paths', 'risk_cues', 'risky_path', 'row_id', 'scope_words', 'small_words', 'task_tokens',
  ]);
  assert.equal(facts.assignee, 'arun');
  assert.match(facts.class_id, /^[0-9a-f]{5}$/);
  assert.deepEqual(facts.ledger_counts, { passed: 0, failed: 0, window: 0 });
});

test('t.router.facts: the class id is the same for the same task shape and differs by row', () => {
  const a = runEntry(GOLDEN.entries.find((e) => e.id === 'd02')).classId;
  const b = runEntry(GOLDEN.entries.find((e) => e.id === 'd03')).classId;
  const c = runEntry(GOLDEN.entries.find((e) => e.id === 's01')).classId;
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('t.router.drop: ledgerSmallOk window, K and N', () => {
  const pass = { class_id: 'c1', size: 'small', outcome: 'passed', checked: true };
  const fail = { class_id: 'c1', size: 'small', outcome: 'not_finished', checked: true };
  assert.deepEqual(ledgerSmallOk([pass, pass, pass], 'c1', 'small'), { ok: true, passed: 3, failed: 0, window: 3 });
  assert.equal(ledgerSmallOk([pass, pass], 'c1', 'small').ok, false);
  assert.equal(ledgerSmallOk([pass, pass, pass, fail], 'c1', 'small').ok, false, 'not_finished counts as a failure');
  assert.equal(ledgerSmallOk([fail, pass, pass, pass, pass, pass], 'c1', 'small').ok, true, 'failure outside the last 5');
  assert.equal(ledgerSmallOk([pass, pass, pass], 'c1', 'medium').ok, false, 'other size is no evidence');
  assert.equal(ledgerSmallOk([pass, pass, pass], 'c2', 'small').ok, false, 'other class is no evidence');
  assert.equal(ledgerSmallOk([pass, pass], 'c1', 'small', { k: 2, n: 5 }).ok, true);
});

test('t.router.drop: --size turns the drop off even when the ledger allows it', () => {
  const entry = GOLDEN.entries.find((e) => e.id === 'd01');
  const { facts } = runEntry(entry);
  assert.equal(facts.ledger_small_ok, true);
  const d = decideSize(facts, { sizeOverride: 'medium' });
  assert.equal(d.drop, null);
  assert.equal(d.override, true);
  assert.equal(d.size, 'medium');
  const free = decideSize(facts);
  assert.deepEqual(free.drop, { id: 'd1', counts: { passed: 3, failed: 0, window: 3 } });
});

test('t.router.never_scarloop: src/agent-size.mjs imports no provider and names no own model setting', () => {
  const src = readFileSync(SRC_FILE, 'utf8');
  assert.equal(src.includes('SARVAM'), false, 'no SARVAM text');
  assert.equal(src.includes('DEFAULT_SARVAM_CHAT_MODEL'), false);
  const specs = [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const spec of specs) {
    assert.ok(spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'), `import ${spec} is a node built-in or local`);
    assert.equal(/provider|sarvam|deepseek|anthropic|openai|google|gemini/i.test(spec), false, `import ${spec} is not a provider`);
  }
  assert.equal(/require\s*\(/.test(src), false, 'no require');
});
