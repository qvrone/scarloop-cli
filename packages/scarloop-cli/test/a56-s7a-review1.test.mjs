import './temp-root.mjs';
// Held jobs (steps, assigned) judge names the way the volume does (APFS folds case and normalisation), and refuse a
// file with a second name:
//   N1  `.GIT/...`, `.Git/config`, `.ENV`, `.Env`, `.ENV.local` (any depth, NFC or NFD) are refused in steps and assigned edits; reads too (assigned).
//   N2  a pre-existing hard link (st_nlink > 1) is refused in steps and assigned edits, named or reached through a symlink; a plain file is allowed.
//   N3  a builder command that fails with EPERM from a link call gets the words "links are refused in builder runs"; exit status unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as client from '../src/acp-client.mjs';

const runtime = await import('../dist/runtime.mjs');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'a56-rev1-')));
mkdirSync(join(root, 'src'), { recursive: true });
writeFileSync(join(root, 'src', 'a.js'), 'x\n');
writeFileSync(join(root, 'CLAUDE.md'), 'brief\n');
linkSync(join(root, 'CLAUDE.md'), join(root, 'src', 'hard.md')); // a second name made before the run
symlinkSync(join(root, 'src', 'hard.md'), join(root, 'src', 'soft.md')); // a link to the second name
const MODES = [
  { mode: 'steps', inside: 'steps_edit_inside', rest: 'steps_rest', hard: 'steps_edit_hard_link' },
  { mode: 'assigned', inside: 'assigned_edit_inside', rest: 'assigned_rest', hard: 'assigned_edit_hard_link' },
];
const decide = (mode, o) => client.acpPermissionDecision({ mode, root, protect: [], kind: 'edit', ...o });

test('N1 case variants of .git and .env are refused at any depth in steps and assigned edits; a normal file is still allowed', () => {
  const nfd = '.énv'.normalize('NFD'); // not a .env name: stays allowed (control)
  const refused = ['.GIT/hooks/pre-commit', '.Git/config', '.gIt/x', 'sub/.GIT/hooks/pre-commit', '.ENV', '.Env', '.ENV.local', 'apps/x/.Env.production', 'apps/.eNv'];
  for (const { mode, rest } of MODES) {
    for (const rel of refused) {
      for (const raw of [{ file_path: join(root, rel) }, { path: rel }]) {
        assert.deepEqual(decide(mode, { rawInput: raw }), { rule: rest, decision: 'deny' }, `${mode} ${rel}`);
      }
      assert.equal(client.editInside({ file_path: join(root, rel) }, root, []), false, `editInside ${rel}`);
    }
    for (const rel of ['src/b.js', '.gitignore', 'x.env.md', '.environment', nfd]) {
      assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, rel) } }), { rule: MODES.find((m) => m.mode === mode).inside, decision: 'allow' }, `${mode} ${rel}`);
    }
  }
  // a read of .ENV in an assigned job is refused too (the same name check)
  assert.equal(client.acpPermissionDecision({ mode: 'assigned', root, protect: [], kind: 'read', title: 'Read', rawInput: { file_path: join(root, '.ENV') } }).decision, 'deny');
});

test('N2 an existing hard link is refused in steps and assigned edits (named, or through a symlink); a one-name file is allowed', () => {
  for (const { mode, inside, hard } of MODES) {
    for (const raw of [{ file_path: join(root, 'src', 'hard.md') }, { path: 'src/hard.md' }, { file_path: join(root, 'src', 'soft.md') }]) {
      assert.deepEqual(decide(mode, { rawInput: raw }), { rule: hard, decision: 'deny' }, `${mode} ${JSON.stringify(raw)}`);
    }
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, 'src', 'a.js') } }), { rule: inside, decision: 'allow' }, mode + ' plain file');
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, 'src', 'new-file.js') } }), { rule: inside, decision: 'allow' }, mode + ' absent file');
    assert.deepEqual(decide(mode, { rawInput: { file_path: join(root, 'src', 'a.js') }, locations: [{ path: join(root, 'src', 'hard.md') }] }), { rule: hard, decision: 'deny' }, mode + ' via locations');
  }
  assert.deepEqual(client.ACP_STEPS_TABLE.map((r) => r._id).slice(2, 5), ['steps_edit_host_run', 'steps_edit_hard_link', 'steps_edit_inside']);
  assert.deepEqual(client.ACP_ASSIGNED_TABLE.map((r) => r._id).slice(4, 7), ['assigned_edit_host_run', 'assigned_edit_hard_link', 'assigned_edit_inside']);
});

const EPERM = (path) => `npm error code EPERM\nnpm error syscall symlink\nnpm error path ${path}\nnpm error errno -1\nnpm error Error: EPERM: operation not permitted, symlink '../x' -> '${path}'\n`;
const res = (root2, o = {}) => ({ exit_code: 1, timed_out: false, stdout: '', stderr: '', duration_ms: 5,
  files_changed: { created: [], modified: [], deleted: [], truncated: false }, sandbox: {}, ...o });
const HINT = 'links are refused in builder runs';

test('N3 finishCommand: a failed link call under deny_links gets the hint in the words; the exit status and a non-link failure are untouched', () => {
  const o = { command: 'npm', args: ['install'], why: 'w', denyLinks: true };
  const a = runtime.finishCommand(root, res(root, { stderr: EPERM('node_modules/.bin/x') }), o);
  assert.ok(a.output.includes(HINT), a.output);
  assert.equal(a.exitCode, 1);
  const ln = runtime.finishCommand(root, res(root, { stderr: 'ln: y: Operation not permitted\n' }), o);
  assert.ok(ln.output.includes(HINT), 'ln: ' + ln.output);
  // no hint: other failures, success, a timeout, or no deny_links
  assert.equal(runtime.finishCommand(root, res(root, { stderr: "EPERM: operation not permitted, open 'x'\n" }), o).output.includes(HINT), false);
  assert.equal(runtime.finishCommand(root, res(root, { exit_code: 0, stderr: EPERM('p') }), o).output.includes(HINT), false);
  assert.equal(runtime.finishCommand(root, res(root, { stderr: EPERM('p') }), { ...o, denyLinks: false }).output.includes(HINT), false);
  assert.equal(runtime.finishCommand(root, res(root, { stderr: EPERM('p') }), { command: 'npm', args: [], why: 'w' }).output.includes(HINT), false);
  assert.equal(runtime.finishCommand(root, res(root, { exit_code: 1, stderr: 'plain failure\n' }), o).output.includes(HINT), false);
});

test('N3b runBuilderCommand (the builder path) asks for the hint: a fake runner result with an EPERM symlink failure comes back with it, exit 1', async () => {
  const b = realpathSync(mkdtempSync(join(tmpdir(), 'a56-rev1-rt-')));
  const top = join(b, 'top');
  mkdirSync(join(top, '.git'), { recursive: true });
  const folder = join(top, 'work');
  mkdirSync(folder, { recursive: true });
  const homeDir = join(b, 'home');
  mkdirSync(homeDir, { recursive: true });
  const run = runtime.pinBuilderRun({ folder, homeDir, hostRunPaths: client.HOST_RUN_PATHS, hostRunEntryOf: client.hostRunEntryOf });
  const scratch = runtime.makeBuilderScratch(homeDir, `${process.pid}-rev1`);
  const fake = join(b, 'fake-runner.sh');
  const full = { ok: true, exit_code: 1, signal: null, timed_out: false, duration_ms: 7, stdout: '', stderr: EPERM('x'), stdout_bytes: 0, stderr_bytes: 10,
    stdout_truncated: false, stderr_truncated: false, files_changed: { created: [], modified: [], deleted: [], truncated: false },
    sandbox: { platform: 'macos', landlock_abi: null, network_granted: false }, error: null };
  writeFileSync(join(b, 'result.json'), JSON.stringify(full));
  writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\ncat '${join(b, 'result.json')}'\n`);
  chmodSync(fake, 0o755);
  try {
    const r = await runtime.runBuilderCommand(run, ['/usr/bin/true'], { scratch, hostRunPaths: client.HOST_RUN_PATHS, binary: fake, command: 'npm', args: ['install'], why: 'w' });
    assert.equal(r.value.exitCode, 1);
    assert.ok(r.value.output.includes(HINT), r.value.output);
  } finally { runtime.removeBuilderScratch(scratch); }
});
process.exitCode ||= 0;
