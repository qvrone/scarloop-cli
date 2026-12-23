import './temp-root.mjs';
// 2 and D4.3: a team piece's run is confined to its folder. Row edit_outside_run (before edit_auto, in auto and ask
// mode) refuses an edit that names a path outside the run's folder (after realpath, a relative one against the folder)
// or names no path at all; it is skipped unless the run asked for confine. Every refusal is also counted under the row
// that decided it (permissions.refusedBy), so a refused command is never counted as a stray edit. No real agent, no
// network, no model: the scripted fake agent (fixtures/fake-acp-agent.mjs) and a real harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_PERMISSION_TABLE, REQUEST_PATH_KEYS, acpPermissionDecision, outsideRun, requestPaths } from '../src/acp-client.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { setupHarness } from './acp-codes-helpers.mjs';

const script = (steps) => JSON.stringify(steps);
const freshDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test('confine table: the row sits before edit_auto, in auto and ask mode, for edits only; the key list is the one requestPaths reads', () => {
  const at = ACP_PERMISSION_TABLE.findIndex((r) => r._id === 'edit_outside_run');
  assert.ok(at >= 0, 'the row exists');
  assert.ok(at < ACP_PERMISSION_TABLE.findIndex((r) => r._id === 'edit_auto'), 'before edit_auto');
  assert.deepEqual(ACP_PERMISSION_TABLE[at], { _id: 'edit_outside_run', mode: ['auto', 'ask'], kind: ['edit'], confine: true, decision: 'deny' });
  assert.deepEqual([...REQUEST_PATH_KEYS], ['file_path', 'filePath', 'path', 'notebook_path']);
  // requestPaths reads every key of the list (inside paths are kept).
  const root = freshDir('qtc-keys-');
  for (const k of REQUEST_PATH_KEYS) assert.deepEqual(requestPaths(root, { rawInput: { [k]: join(root, 'a.txt') } }), ['a.txt'], k);
});

test('confine table: inside is allowed by edit_auto, outside is refused by edit_outside_run, and without confine the row is skipped', () => {
  const root = freshDir('qtc-root-');
  const outside = freshDir('qtc-out-');
  writeFileSync(join(outside, 'secret.txt'), 'x');
  const inside = join(root, 'src', 'a.txt');
  const out = join(outside, 'secret.txt');
  const decide = (o) => acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], ...o });

  assert.deepEqual(decide({ confine: true, rawInput: { file_path: inside } }), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: out } }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(decide({ rawInput: { file_path: out } }), { rule: 'edit_auto', decision: 'allow' }, 'no confine: the row is skipped');
  assert.deepEqual(decide({ confine: false, rawInput: { file_path: out } }), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(decide({ confine: 'yes', rawInput: { file_path: out } }), { rule: 'edit_auto', decision: 'allow' }, 'only confine === true confines');

  // Each key of the full set, and locations[0].path, pointing outside: refused.
  for (const k of REQUEST_PATH_KEYS) assert.deepEqual(decide({ confine: true, rawInput: { [k]: out } }), { rule: 'edit_outside_run', decision: 'deny' }, k);
  assert.deepEqual(decide({ confine: true, rawInput: {}, locations: [{ path: out }] }), { rule: 'edit_outside_run', decision: 'deny' }, 'locations[0].path');
  assert.deepEqual(decide({ confine: true, toolCall: { rawInput: {}, locations: [{ path: out }] } }), { rule: 'edit_outside_run', decision: 'deny' }, 'locations read from toolCall');
  // One path inside and one outside: any outside path refuses.
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: inside }, locations: [{ path: out }] }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: inside, notebook_path: out } }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: inside }, locations: [{ path: inside }] }), { rule: 'edit_auto', decision: 'allow' });

  // No path anywhere: refused.
  assert.deepEqual(decide({ confine: true, rawInput: { title: 'edit a.txt' } }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(decide({ confine: true, rawInput: null }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: '' }, locations: [] }), { rule: 'edit_outside_run', decision: 'deny' });

  // Relative paths are resolved against root.
  assert.deepEqual(decide({ confine: true, rawInput: { path: '../x' } }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(decide({ confine: true, rawInput: { path: 'src/b.txt' } }), { rule: 'edit_auto', decision: 'allow' });

  // Through symlinks: a folder link inside that points outside, and a file link inside that points outside.
  symlinkSync(outside, join(root, 'link'));
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: join(root, 'link', 'new.txt') } }), { rule: 'edit_outside_run', decision: 'deny' }, 'folder link');
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: join(root, 'link', 'secret.txt') } }), { rule: 'edit_outside_run', decision: 'deny' }, 'folder link, existing file');
  symlinkSync(out, join(root, 'file-link'));
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: join(root, 'file-link') } }), { rule: 'edit_outside_run', decision: 'deny' }, 'file link');
});

test('confine table: a .git segment or a .env file inside the folder is refused under confine; near names are not', () => {
  const root = freshDir('qtc-git-');
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), '[core]\n');
  const deny = { rule: 'edit_outside_run', decision: 'deny' };
  const bad = ['.git/config', 'sub/.git/hooks/pre-commit', '.GIT/x', '.env', '.env.local', 'sub/.env', '.ENV.Production'];
  const good = ['.gitignore', '.github/workflows/ci.yml', 'envfile.txt', 'src/environment.js'];
  const via = (p, how, abs) => {
    const v = abs ? join(root, p) : p;
    return how === 'locations' ? { rawInput: {}, locations: [{ path: v }] } : { rawInput: { [how]: v } };
  };
  for (const mode of ['auto', 'ask']) {
    const allowed = mode === 'auto' ? { rule: 'edit_auto', decision: 'allow' } : { rule: 'ask_mode_rest', decision: 'ask' };
    const decide = (o) => acpPermissionDecision({ kind: 'edit', mode, root, protect: [], confine: true, ...o });
    for (const how of ['file_path', 'filePath', 'path', 'locations']) {
      for (const abs of [false, true]) {
        for (const p of bad) assert.deepEqual(decide(via(p, how, abs)), deny, `${mode} ${how} ${abs ? 'abs' : 'rel'} ${p}`);
        for (const p of good) assert.deepEqual(decide(via(p, how, abs)), allowed, `${mode} ${how} ${abs ? 'abs' : 'rel'} ${p}`);
      }
    }
  }
  // A symlink inside the folder that resolves into .git counts too.
  symlinkSync(join(root, '.git'), join(root, 'gitlink'));
  symlinkSync(join(root, '.git', 'config'), join(root, 'cfg'));
  const decide = (o) => acpPermissionDecision({ kind: 'edit', mode: 'auto', root, protect: [], confine: true, ...o });
  assert.deepEqual(decide({ rawInput: { file_path: 'gitlink/config' } }), deny, 'folder link to .git');
  assert.deepEqual(decide({ rawInput: { file_path: join(root, 'gitlink', 'hooks', 'post-checkout') } }), deny, 'folder link to .git, new file');
  assert.deepEqual(decide({ rawInput: { file_path: 'cfg' } }), deny, 'file link to .git/config');
  // Without confine: unchanged (edit_auto allows); steps mode keeps its own editInside test.
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'auto', root, protect: [], rawInput: { file_path: '.git/config' } }), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'auto', root, protect: [], confine: false, rawInput: { file_path: '.env' } }), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'steps', root, protect: [], confine: true, rawInput: { file_path: join(root, '.git', 'config') } }), { rule: 'steps_rest', decision: 'deny' });
  assert.deepEqual(acpPermissionDecision({ kind: 'edit', mode: 'steps', root, protect: [], confine: true, rawInput: { file_path: join(root, '.gitignore') } }), { rule: 'steps_edit_inside', decision: 'allow' });
  assert.equal(outsideRun({ root, rawInput: { file_path: 'src/a.txt' } }), false);
  assert.equal(outsideRun({ root, rawInput: { file_path: 'src/a.txt' }, locations: [{ path: '.env' }] }), true, 'any path found');
});

test('confine table: the root is realpathed too (a root named through a symlink still holds its own files)', () => {
  const real = freshDir('qtc-real-');
  const holder = freshDir('qtc-holder-');
  const linkedRoot = join(holder, 'root-link');
  symlinkSync(real, linkedRoot);
  const decide = (root, p) => acpPermissionDecision({ kind: 'edit', mode: 'auto', root, confine: true, rawInput: { file_path: p } });
  assert.deepEqual(decide(linkedRoot, join(real, 'a.txt')), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(decide(real, join(linkedRoot, 'a.txt')), { rule: 'edit_auto', decision: 'allow' });
  assert.deepEqual(decide(linkedRoot, join(holder, 'a.txt')), { rule: 'edit_outside_run', decision: 'deny' });
  assert.equal(outsideRun({ root: null, rawInput: { file_path: join(real, 'a.txt') } }), true, 'no root: fails toward outside');
  assert.equal(outsideRun({ root: real, rawInput: {}, locations: Array.from({ length: 51 }, () => ({ path: join(real, 'a.txt') })) }), true, 'more locations than are read: outside');
});

test('confine table: ask mode refuses an outside edit before asking; other kinds keep their own rows; steps mode is unchanged', () => {
  const root = freshDir('qtc-ask-');
  const outside = freshDir('qtc-ask-out-');
  const d = (o) => acpPermissionDecision({ root, protect: [], ...o });
  assert.deepEqual(d({ kind: 'edit', mode: 'ask', confine: true, rawInput: { file_path: join(outside, 'x') } }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(d({ kind: 'edit', mode: 'ask', confine: true, rawInput: {} }), { rule: 'edit_outside_run', decision: 'deny' });
  assert.deepEqual(d({ kind: 'edit', mode: 'ask', confine: true, rawInput: { file_path: join(root, 'x') } }), { rule: 'ask_mode_rest', decision: 'ask' });
  assert.deepEqual(d({ kind: 'edit', mode: 'ask', rawInput: { file_path: join(outside, 'x') } }), { rule: 'ask_mode_rest', decision: 'ask' });
  // A command, outside path or not, is decided by its own row under confine.
  assert.deepEqual(d({ kind: 'execute', mode: 'auto', confine: true, rawInput: { path: join(outside, 'x') } }), { rule: 'auto_rest', decision: 'deny' });
  assert.deepEqual(d({ kind: 'execute', mode: 'auto', confine: true, rawInput: {} }), { rule: 'auto_rest', decision: 'deny' });
  assert.deepEqual(d({ kind: 'execute', mode: 'ask', confine: true, rawInput: {} }), { rule: 'ask_mode_rest', decision: 'ask' });
  assert.deepEqual(d({ kind: 'read', mode: 'auto', confine: true, rawInput: { path: join(outside, 'x') } }), { rule: 'looks_act', decision: 'allow' });
  // Read mode: its own rows first.
  assert.deepEqual(d({ kind: 'edit', mode: 'read', confine: true, rawInput: { file_path: join(outside, 'x') } }), { rule: 'read_mode_rest', decision: 'deny' });
  // Steps mode never reads confine.
  assert.deepEqual(d({ kind: 'edit', mode: 'steps', confine: true, rawInput: { file_path: join(root, 'x') } }), { rule: 'steps_edit_inside', decision: 'allow' });
});

test('confine harness: refusedBy counts per row, confine reaches the table, and a bad confine is a 400', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  const outsideDir = join(c.userHome, 'elsewhere');
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, 'x.txt');

  // An edit outside the folder under confine: refused by edit_outside_run, counted there.
  const a = await c.run({ agent: 'fake', mode: 'auto', confine: true, prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: { file_path: outsideFile } }]) });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.permissions.refusedBy.edit_outside_run, 1, JSON.stringify(a.body.permissions));
  assert.ok(a.body.permissions.refused >= 1);
  assert.equal(a.body.permissions.allowed, 0);
  const denied = a.events.find((e) => e.type === 'step' && e.tool === 'acp.edit');
  assert.equal(denied.state, 'DENIED');
  assert.match(denied.reason, /row edit_outside_run/);

  // The same through locations only, and an edit naming no path at all.
  const loc = await c.run({ agent: 'fake', mode: 'auto', confine: true, prompt: script([
    { do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: {}, locations: [{ path: outsideFile }] },
    { do: 'ask', kind: 'edit', title: 'Edit something' },
  ]) });
  assert.equal(loc.status, 200, JSON.stringify(loc.body));
  assert.deepEqual(loc.body.permissions, { allowed: 0, refused: 2, refusedBy: { edit_outside_run: 2 } });

  // A command under confine: refused by its own row, never counted as a stray edit.
  const b = await c.run({ agent: 'fake', mode: 'auto', confine: true, prompt: script([{ do: 'ask', kind: 'execute', title: 'rm -rf build' }]) });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(b.body.permissions.refusedBy.auto_rest, 1);
  assert.equal('edit_outside_run' in b.body.permissions.refusedBy, false, JSON.stringify(b.body.permissions));

  // The same outside edit without confine, and with confine: false: every auto run is confined, so it is refused by
  // edit_outside_run all the same.
  const n = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: { file_path: outsideFile } }]) });
  assert.equal(n.status, 200, JSON.stringify(n.body));
  assert.deepEqual(n.body.permissions, { allowed: 0, refused: 1, refusedBy: { edit_outside_run: 1 } });
  const f = await c.run({ agent: 'fake', mode: 'auto', confine: false, prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: { file_path: outsideFile } }]) });
  assert.equal(f.status, 200, 'confine: false is accepted');
  assert.deepEqual(f.body.permissions, { allowed: 0, refused: 1, refusedBy: { edit_outside_run: 1 } });

  // An edit inside the folder under confine is allowed, and so is a handed-over write of a file in it.
  const i = await c.run({ agent: 'fake', mode: 'auto', confine: true, prompt: script([
    { do: 'ask', kind: 'edit', title: 'Edit README.md', rawInput: { file_path: join(c.proj, 'README.md') }, locations: [{ path: join(c.proj, 'README.md') }] },
    { do: 'write', path: 'README.md', content: '# demo\nThe first line.\n' },
  ]) });
  assert.equal(i.status, 200, JSON.stringify(i.body));
  assert.deepEqual(i.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text), ['ask: once', 'write: ok']);
  assert.deepEqual(i.body.permissions, { allowed: 1, refused: 0, refusedBy: {} });
  assert.equal(readFileSync(join(c.proj, 'README.md'), 'utf8'), '# demo\nThe first line.\n');

  // confine must be true or false.
  for (const bad of ['yes', 1, null, {}]) {
    const r = await c.run({ agent: 'fake', mode: 'auto', confine: bad, prompt: script([]) });
    assert.equal(r.status, 400, 'refused: ' + JSON.stringify(bad));
    assert.equal(r.body.error, 'confine must be true or false');
    assert.equal(r.body.code, 'BAD_REQUEST');
  }
});

test('confine harness: an ask-mode edit the person refuses counts under ask_mode_rest', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  let token = null;
  const events = [];
  const r = await harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'fake', mode: 'ask', confine: true,
    prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit README.md', rawInput: { file_path: join(c.proj, 'README.md') } }]) }, (o) => {
    events.push(o);
    if (o.type === 'run') token = o.cancelToken;
    if (o.type === 'ask') harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { id: o.id, cancelToken: token, allow: false });
  }, 60_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(events.filter((e) => e.type === 'ask').length, 1, 'an inside edit in ask mode is put to the person');
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 1, refusedBy: { ask_mode_rest: 1 } });
});
