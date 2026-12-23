import './temp-root.mjs';
// / section 16 R6 (tests first): the held-job tables read HOST_RUN_PATHS. A `steps` job (POST /v1/acp-jobs) and an
// `assigned` job edit inside their folder with the agent's own Write/Edit; before this slice neither table named the
// paths this computer runs or obeys by itself, so a steps job could edit .claude/settings.json (a hook). Rows
// steps_edit_host_run and assigned_edit_host_run come BEFORE the inside rows and refuse any edit whose path (as named,
// as resolved through symlinks, or in `locations`) has an entry of HOST_RUN_PATHS as a segment, at any depth, whatever
// the letter case. No `confine` flag is needed: a held job is always judged. Reads and every other kind keep their
// rows. The module is imported as a namespace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as client from '../src/acp-client.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'a56-r6-')));
mkdirSync(join(root, 'src'), { recursive: true });
mkdirSync(join(root, '.claude'));
writeFileSync(join(root, '.claude', 'settings.json'), '{}\n');
symlinkSync(join(root, '.claude'), join(root, 'docs')); // a normal-looking name that leads into a host-run folder

const isDir = (e) => e.endsWith('/');
const bare = (e) => (isDir(e) ? e.slice(0, -1) : e);
const pathFor = (e, prefix = '', name = bare(e)) => (isDir(e) ? `${prefix}${name}/settings.json` : `${prefix}${name}`);
const mixed = (s) => [...s].map((ch, i) => (i % 2 ? ch.toUpperCase() : ch.toLowerCase())).join('');
const DEPTHS = ['', 'apps/', 'apps/x/y/'];

const MODES = [
  { mode: 'steps', host: 'steps_edit_host_run', inside: 'steps_edit_inside', rest: 'steps_rest' },
  { mode: 'assigned', host: 'assigned_edit_host_run', inside: 'assigned_edit_inside', rest: 'assigned_rest' },
];
const decide = (mode, o) => client.acpPermissionDecision({ mode, root, protect: [], kind: 'edit', ...o });

test('R6-1 each held-job table has its host-run row, then its hard-link row, right before its edit-inside row', () => {
  assert.deepEqual(client.ACP_STEPS_TABLE.map((r) => r._id), ['steps_scarloop_tool', 'steps_looks', 'steps_edit_host_run', 'steps_edit_hard_link', 'steps_edit_inside', 'steps_rest']);
  assert.deepEqual(client.ACP_ASSIGNED_TABLE.map((r) => r._id),
    ['assigned_scarloop_tool', 'assigned_think', 'assigned_looks_inside', 'assigned_no_fetch', 'assigned_edit_host_run', 'assigned_edit_hard_link', 'assigned_edit_inside', 'assigned_rest']);
  for (const row of [client.ACP_STEPS_TABLE[2], client.ACP_ASSIGNED_TABLE[4]]) assert.deepEqual([row.kind, row.decision, row.hostRun], [['edit'], 'deny', true]);
});

test('R6-2 every HOST_RUN_PATHS entry, at three depths, in any case, through file_path, path or locations, is refused in steps and assigned jobs', () => {
  assert.equal(client.HOST_RUN_PATHS.length, 21, 'the list this test walks is the pinned 21');
  for (const { mode, host } of MODES) {
    for (const e of client.HOST_RUN_PATHS) {
      for (const prefix of DEPTHS) {
        for (const name of [bare(e), bare(e).toUpperCase(), mixed(bare(e))]) {
          const rel = pathFor(e, prefix, name);
          const want = { rule: host, decision: 'deny', entry: e };
          const tag = `${mode} ${rel}`;
          assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, rel) } }), want, 'file_path ' + tag);
          assert.deepEqual(decide(mode, { rawInput: { path: rel } }), want, 'relative path ' + tag);
          assert.deepEqual(decide(mode, { rawInput: {}, locations: [{ path: join(root, rel) }] }), want, 'locations ' + tag);
        }
      }
    }
  }
});

test('R6-3 the case that was open: a steps or assigned job editing .claude/settings.json is refused (and was allowed before)', () => {
  for (const { mode, host, inside } of MODES) {
    const d = decide(mode, { rawInput: { file_path: join(root, '.claude', 'settings.json') } });
    assert.equal(d.decision, 'deny', mode);
    assert.equal(d.rule, host, mode);
    assert.notEqual(d.rule, inside, mode);
  }
});

test('R6-4 a symlink that leads into a host-run folder is judged by where it leads; a request with one normal and one host-run path is refused', () => {
  for (const { mode, host } of MODES) {
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, 'docs', 'settings.json') } }), { rule: host, decision: 'deny', entry: '.claude/' }, mode + ' via link');
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, 'src', 'a.js') }, locations: [{ path: join(root, 'CLAUDE.md') }] }), { rule: host, decision: 'deny', entry: 'CLAUDE.md' }, mode + ' mixed');
  }
});

test('R6-5 ordinary files are still allowed by the inside row; outside, .env and .git keep the old refusal; reads and other kinds are untouched', () => {
  for (const { mode, inside, rest } of MODES) {
    for (const rel of ['src/a.js', 'README.md', 'apps/x/package.json', '.gitignore', 'claude-notes.md', 'my.claude/x.txt', 'CLAUDE.md.bak']) {
      assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, rel) } }), { rule: inside, decision: 'allow' }, `${mode} ${rel}`);
    }
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(tmpdir(), 'CLAUDE.md') } }), { rule: rest, decision: 'deny' }, mode + ' outside the folder keeps its row');
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, '.env') } }), { rule: rest, decision: 'deny' }, mode + ' .env keeps its row');
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, '.git', 'config') } }), { rule: rest, decision: 'deny' }, mode + ' .git keeps its row');
    assert.deepEqual(decide(mode, { rawInput: {} }), { rule: rest, decision: 'deny' }, mode + ' no path keeps its row');
  }
  // A read of the same file is not an edit: steps allows looks, assigned allows a read inside the folder.
  assert.deepEqual(decide('steps', { kind: 'read', rawInput: { file_path: join(root, '.claude', 'settings.json') } }), { rule: 'steps_looks', decision: 'allow' });
  assert.deepEqual(decide('assigned', { kind: 'read', title: 'Read', rawInput: { file_path: join(root, 'CLAUDE.md') } }), { rule: 'assigned_looks_inside', decision: 'allow' });
  // The shell and Scarloop's own tools are as before.
  assert.deepEqual(decide('steps', { kind: 'execute', title: 'ls', rawInput: { path: '.claude/x' } }), { rule: 'steps_rest', decision: 'deny' });
  assert.deepEqual(decide('steps', { kind: 'other', title: 'mcp__scarloop__scarloop_run' }), { rule: 'steps_scarloop_tool', decision: 'allow' });
});

test('R6-6 a root whose own path holds a host-run name (a worktree under .claude/worktrees) is not judged: only the path inside it is', () => {
  const wt = join(realpathSync(mkdtempSync(join(tmpdir(), 'a56-r6-wt-'))), '.claude', 'worktrees', 'w1');
  mkdirSync(join(wt, 'src'), { recursive: true });
  for (const { mode, host, inside } of MODES) {
    const d = (rel) => client.acpPermissionDecision({ mode, root: wt, protect: [], kind: 'edit', rawInput: { file_path: join(wt, rel) } });
    assert.deepEqual(d('src/a.js'), { rule: inside, decision: 'allow' }, mode);
    assert.deepEqual(d('.claude/settings.json'), { rule: host, decision: 'deny', entry: '.claude/' }, mode);
  }
});
