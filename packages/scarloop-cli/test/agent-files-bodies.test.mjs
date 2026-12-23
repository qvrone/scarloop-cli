// fix round 3 (tests first): realistic agent files load. A limit-like line deep in the body is never applied and never
// refuses the file: it is LISTED as a notice, unless it sits inside a fenced code block (then it gives nothing). RB:
// 24 realistic agent files written inline; RR: 202 real agent files, kept in fixtures/repo-agent-files (they lived in
// .claude/agents until 2026-12-22, where every Claude session loaded their descriptions). Hidden characters, if ever
// needed, are built with String.fromCharCode so this source holds none.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperTools, listAgents } from '../src/agent-files.mjs';

const WRITE_BASE = ['file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'shell.run', 'web.search', 'web.read'];
// tools: Read, Grep -> Read is file.read; Grep is file.search, file.list, code.search. helperTools keeps base order.
const NARROWED = WRITE_BASE.filter((n) => ['file.read', 'file.search', 'file.list', 'code.search'].includes(n));

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-bodies-')));

/** One agent file alone in a fresh project's .claude/agents (and a fresh, empty home), listed. */
function listedAlone(fileName, bytes) {
  const root = tmp();
  const home = tmp();
  const dir = join(root, '.claude', 'agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), bytes);
  return listAgents({ root, home });
}

const front = (description) => '---\ndescription: ' + description + '\ntools: Read, Grep\n---\n';
const notice = (n, canonical) => 'line ' + n + ' reads like a limit (' + canonical + ') but it is in the body, so it is not'
  + ' applied; limits go between the --- lines at the top';

// ---------------------------------------------------------------- the fixture

/** 24 realistic agent files a person would write: canonical front matter, an ordinary Markdown body. */
export const FIXTURE = [
  // ---- bodies with a line that reads like a limit (outside or inside a fence)
  { name: 'step-planner', text: front('Plans a change before anyone edits code') + [
    '# Step planner',
    '',
    'You plan a change before it is made.',
    '',
    'Steps:',
    '1. Read the files the task names.',
    '2. Search for every caller of the code that changes.',
    '3. Write the plan as a short numbered list.',
    '',
    'Never edit a file yourself.',
    '',
  ].join('\n') },
  { name: 'read-only-auditor', text: front('Audits the repository without changing it') + [
    '# Read-only auditor',
    '',
    'Tools: use Read and Grep only',
    '',
    'Look for dead code, unused exports and files nobody imports. Report each one with its path.',
    '',
  ].join('\n') },
  { name: 'bullet-notes', text: front('Keeps short notes about the codebase') + [
    '## What you have',
    '',
    '- Tools: Read, Grep',
    '- A list of the folders that matter',
    '',
    '## What you do',
    '',
    'Write one paragraph per folder saying what lives there.',
    '',
  ].join('\n') },
  { name: 'json-fenced-planner', text: front('Answers with a plan in JSON') + [
    '# Output format',
    '',
    'Answer with JSON only, in this shape:',
    '',
    '```json',
    '{',
    '  "summary": "one sentence",',
    '  "steps": ["read the file", "change the function", "run the tests"],',
    '  "files": ["src/app.js"]',
    '}',
    '```',
    '',
    'Do not add prose around it.',
    '',
  ].join('\n') },
  { name: 'json-plain-planner', text: front('Answers with a plan in JSON, no fence') + [
    '# Output format',
    '',
    'Answer with JSON only, in this shape:',
    '',
    '{',
    '  "summary": "one sentence",',
    '  "steps": ["read the file", "change the function", "run the tests"],',
    '  "files": ["src/app.js"]',
    '}',
    '',
    'Do not add prose around it.',
    '',
  ].join('\n') },
  { name: 'access-reporter', text: front('Reports who can do what in the config') + [
    '# Access reporter',
    '',
    'Read the access config and report it as JSON:',
    '',
    '~~~json',
    '{',
    '  "role": "editor",',
    '  "permissions": ["read", "comment"]',
    '}',
    '~~~',
    '',
    'One object per role.',
    '',
  ].join('\n') },
  { name: 'ci-writer', text: front('Writes GitHub Actions workflows') + [
    '# CI writer',
    '',
    'Write workflows like this one:',
    '',
    '```yaml',
    'name: test',
    'on: [push, pull_request]',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - run: npm ci',
    '      - run: npm test',
    '```',
    '',
    'Keep the token read-only unless the job publishes.',
    '',
  ].join('\n') },
  { name: 'mcp-config-helper', text: front('Helps write MCP server configs') + [
    '# MCP config helper',
    '',
    'A server entry looks like this:',
    '',
    '```json',
    '{',
    '  "mcpServers": {',
    '    "files": {',
    '      "command": "npx",',
    '      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],',
    '      "tools": ["read_file", "list_directory"]',
    '    }',
    '  }',
    '}',
    '```',
    '',
    'Check every path exists before you suggest it.',
    '',
  ].join('\n') },
  { name: 'quick-fixer', text: front('Makes small focused fixes') + [
    '# Quick fixer',
    '',
    'Max turns: keep it under 5',
    '',
    'Find the smallest change that fixes the bug and stop.',
    '',
  ].join('\n') },
  { name: 'cleanup-helper', text: front('Finds files that can be deleted') + [
    '# Cleanup helper',
    '',
    'Permission: ask before deleting',
    '',
    'List build output, caches and stale fixtures. Say why each one is safe to remove.',
    '',
  ].join('\n') },
  { name: 'ts-tool-author', text: front('Writes TypeScript tool definitions') + [
    '# Tool author',
    '',
    'Register tools the way the rest of the code does:',
    '',
    '```ts',
    'export const agent = createAgent({',
    '  name: "reader",',
    '  tools: [readTool],',
    '});',
    '```',
    '',
    'Export each tool from its own file.',
    '',
  ].join('\n') },
  { name: 'spaced-steps', text: front('Reads first, then reports') + [
    '# Reader',
    '',
    'Steps : read',
    '',
    'Then report what you read in three bullet points.',
    '',
  ].join('\n') },
  // ---- ordinary bodies
  { name: 'code-reviewer', text: front('Reviews a diff for bugs and unclear code') + [
    '# Code reviewer',
    '',
    'You review the diff you are given. Focus on correctness first.',
    '',
    '## What to look for',
    '',
    '- Off-by-one errors and wrong boundaries',
    '- Errors that are caught and dropped',
    '- Names that say something different from what the code does',
    '',
    '## How to answer',
    '',
    'For each finding give:',
    '',
    '- **File**: the path and line',
    '- **Severity**: high, medium or low',
    '- **Why**: one sentence',
    '',
    'If the diff is fine, say so in one line.',
    '',
  ].join('\n') },
  { name: 'test-writer', text: front('Writes unit tests for a function') + [
    '# Test writer',
    '',
    'Write tests before you touch the code. Use the test runner the project already uses.',
    '',
    '```js',
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    "test('adds two numbers', () => {",
    '  assert.equal(add(1, 2), 3);',
    '});',
    '```',
    '',
    'Cover the edges: empty input, one item, the largest allowed value.',
    '',
  ].join('\n') },
  { name: 'doc-writer', text: front('Writes and updates README files') + [
    '# Doc writer',
    '',
    'Keep the README short. A new reader should be able to run the project in two minutes.',
    '',
    '## Sections',
    '',
    '1. What it is (one paragraph)',
    '2. Install',
    '3. Run',
    '4. Where to ask for help',
    '',
    'Note: never paste secrets or internal URLs into a README.',
    '',
  ].join('\n') },
  { name: 'migration-helper', text: front('Plans database migrations') + [
    '# Migration helper',
    '',
    'Every migration must be safe to run twice and must not lock a large table.',
    '',
    '```sql',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS note text;',
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_note_idx ON orders (note);',
    '```',
    '',
    '## Checklist',
    '',
    '- [ ] A down migration exists',
    '- [ ] Large tables are changed in batches',
    '- [ ] The app works before and after',
    '',
  ].join('\n') },
  { name: 'security-reviewer', text: front('Looks for security problems in a change') + [
    '# Security reviewer',
    '',
    'Read the change as an attacker would.',
    '',
    '## Look for',
    '',
    '- User input that reaches a shell, a query or a file path',
    '- Secrets in code, logs or test fixtures',
    '- Checks that happen after the action they guard',
    '',
    'Report: the file, the line, how it can be abused and the smallest fix.',
    '',
    '> Do not run exploit code. Describe it.',
    '',
  ].join('\n') },
  { name: 'perf-profiler', text: front('Finds slow code paths') + [
    '# Performance profiler',
    '',
    'Look for work done inside loops that could be done once.',
    '',
    '| Smell | Fix |',
    '| --- | --- |',
    '| A query inside a loop | One query with IN |',
    '| JSON parsed twice | Parse once, pass the object |',
    '',
    'Measure before and after; give the numbers.',
    '',
  ].join('\n') },
  { name: 'release-notes', text: front('Writes release notes from merged changes') + [
    '# Release notes',
    '',
    'Group the changes under these headings:',
    '',
    '### Added',
    '### Changed',
    '### Fixed',
    '',
    'Write for users, not for developers. One line per change, in the past tense.',
    '',
    'Example: "Fixed: the export button works again on large projects."',
    '',
  ].join('\n') },
  { name: 'api-designer', text: front('Designs HTTP APIs') + [
    '# API designer',
    '',
    'Design resources, not actions.',
    '',
    '```http',
    'GET /v1/orders/42',
    'Accept: application/json',
    '```',
    '',
    '- Use plural nouns',
    '- Return 404 for a missing resource, 403 when it exists but is not yours',
    '- Version in the path: /v1/',
    '',
  ].join('\n') },
  { name: 'bug-triager', text: front('Sorts new bug reports') + [
    '# Bug triager',
    '',
    'For each new issue decide:',
    '',
    '1. Can it be reproduced from the report?',
    '2. Which part of the code does it touch?',
    '3. How many people does it affect?',
    '',
    'Label it bug, needs-info or duplicate. Link the duplicate when there is one.',
    '',
  ].join('\n') },
  { name: 'refactor-guide', text: front('Suggests safe refactors') + [
    '# Refactor guide',
    '',
    'Suggest one refactor at a time. Each one must keep behaviour the same.',
    '',
    '## Before',
    '',
    '```python',
    'def total(items):',
    '    t = 0',
    '    for i in items:',
    '        t += i.price * i.qty',
    '    return t',
    '```',
    '',
    '## After',
    '',
    '```python',
    'def total(items):',
    '    return sum(i.price * i.qty for i in items)',
    '```',
    '',
  ].join('\n') },
  { name: 'a11y-checker', text: front('Checks pages for accessibility problems') + [
    '# Accessibility checker',
    '',
    'Check every page for:',
    '',
    '- Images without alt text',
    '- Buttons with no accessible name',
    '- Text with contrast below 4.5 to 1',
    '- Forms whose inputs have no label',
    '',
    'Give the selector and the fix for each one.',
    '',
  ].join('\n') },
  { name: 'sql-reviewer', text: front('Reviews SQL queries') + [
    '# SQL reviewer',
    '',
    'Flag queries that:',
    '',
    '* select every column when two are used',
    '* filter on a column with no index',
    '* build the query text from user input',
    '',
    '```sql',
    "SELECT id, email FROM users WHERE id = $1;",
    '```',
    '',
    'Always suggest parameters, never string building.',
    '',
  ].join('\n') },
];

/** The fixture files whose body has a limit-like line OUTSIDE a fence: that line's text and its canonical name. */
const LIMITS = {
  'step-planner': { line: 'Steps:', canonical: 'steps' },
  'read-only-auditor': { line: 'Tools: use Read and Grep only', canonical: 'tools' },
  'bullet-notes': { line: '- Tools: Read, Grep', canonical: 'tools' },
  'json-plain-planner': { line: '  "steps": ["read the file", "change the function", "run the tests"],', canonical: 'steps' },
  'quick-fixer': { line: 'Max turns: keep it under 5', canonical: 'maxTurns' },
  'cleanup-helper': { line: 'Permission: ask before deleting', canonical: 'permission' },
  'spaced-steps': { line: 'Steps : read', canonical: 'steps' },
};

// ---------------------------------------------------------------- RB realistic bodies

test('RB1 all 24 realistic agent files load, each keeping its tools narrowing', (t) => {
  assert.equal(FIXTURE.length, 24, 'control: the fixture holds 24 files');
  assert.equal(new Set(FIXTURE.map((f) => f.name)).size, 24, 'control: every fixture name is different');
  const refused = [];
  for (const { name, text } of FIXTURE) {
    assert.match(name, /^[a-z0-9][a-z0-9-]{0,39}$/, 'control: a valid agent name');
    const listed = listedAlone(name + '.md', text);
    const agent = listed.agents.find((a) => a.name === name);
    if (agent === undefined) {
      refused.push(name + ' -> ' + JSON.stringify(listed.problems));
      continue;
    }
    assert.deepEqual(listed.problems, [], name + ': a problem line for a file that loaded');
    assert.deepEqual(helperTools(WRITE_BASE, agent), NARROWED, name + ': the tools narrowing was not kept');
  }
  t.diagnostic('realistic bodies refused: ' + refused.length + ' of ' + FIXTURE.length);
  assert.deepEqual(refused, [], 'realistic files were refused');
});

test('RB2 a limit-like body line outside a fence is listed as a notice naming its line; a fenced one gives none', () => {
  for (const name of Object.keys(LIMITS)) {
    assert.ok(FIXTURE.some((f) => f.name === name), 'control: ' + name + ' is in the fixture');
  }
  for (const { name, text } of FIXTURE) {
    const listed = listedAlone(name + '.md', text);
    const agent = listed.agents.find((a) => a.name === name);
    assert.ok(agent, name + ' did not load: ' + JSON.stringify(listed.problems));
    const path = '.claude/agents/' + name + '.md';
    const limit = LIMITS[name];
    if (limit === undefined) {
      assert.deepEqual(agent.notices, [], name + ': a notice for a body with no unfenced limit-like line');
      assert.equal(agent.noticeCount, 0, name);
      assert.deepEqual(listed.notices, [], name);
      continue;
    }
    const lines = text.split('\n');
    const at = lines.indexOf(limit.line);
    assert.ok(at > 3, 'control: ' + name + ' holds its limit-like line in the body');
    assert.equal(lines.lastIndexOf(limit.line), at, 'control: ' + name + ' holds the line once');
    const sentence = notice(at + 1, limit.canonical);
    assert.deepEqual(agent.notices, [sentence], name);
    assert.equal(agent.noticeCount, 1, name);
    assert.deepEqual(listed.notices, [path + ': ' + sentence], name);
  }
});

// ---------------------------------------------------------------- RR the repository's own agent files

const REPO_AGENTS = fileURLToPath(new URL('./fixtures/repo-agent-files', import.meta.url));
const AGENT_FILE = /^[a-z0-9][a-z0-9-]{0,39}\.md$/;

// B1 decision of fix round 3: a sparse checkout without the folder skips RR1 with a reason, never fails it.
test('RR1 every real agent file in fixtures/repo-agent-files loads alone in a fresh project',
  { skip: existsSync(REPO_AGENTS) ? false : 'not run: fixtures/repo-agent-files not checked out' }, (t) => {
  assert.ok(existsSync(REPO_AGENTS), 'the repository agents folder is missing: ' + REPO_AGENTS);
  const all = readdirSync(REPO_AGENTS, { withFileTypes: true }).filter((d) => d.isFile());
  assert.ok(all.length >= 150, 'the repository agents folder holds ' + all.length + ' files, fewer than 150');
  const files = all.map((d) => d.name)
    .filter((n) => AGENT_FILE.test(n))
    .filter((n) => statSync(join(REPO_AGENTS, n)).size <= 16384);
  assert.ok(files.length > 0, 'control: some agent files qualify');
  const refused = [];
  const loaded = new Set();
  for (const file of files) {
    const name = file.slice(0, -'.md'.length);
    const listed = listedAlone(file, readFileSync(join(REPO_AGENTS, file)));
    const path = '.claude/agents/' + file;
    const agent = listed.agents.find((a) => a.name === name);
    const refusal = listed.problems.find((p) => p.startsWith(path + ':') && p.includes('refused'));
    if (agent === undefined || refusal !== undefined) {
      refused.push(refusal ?? (path + ': not loaded ' + JSON.stringify(listed.problems)));
      continue;
    }
    loaded.add(name);
  }
  t.diagnostic('repo agent files refused: ' + refused.length + ' of ' + files.length);
  assert.equal(refused.length, 0, refused.join('\n'));
  // marketing-app-store-optimizer.md holds a U+0004 in its body: body control characters are text.
  for (const name of ['engineering-devops-automator', 'roblox-experience-designer', 'marketing-app-store-optimizer']) {
    assert.ok(files.includes(name + '.md'), 'control: ' + name + '.md is in the repository folder');
    assert.ok(loaded.has(name), name + ' did not load');
  }
});
