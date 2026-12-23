// Owner decision 2026-11-20 ("Yes, do it"; builds on 2026-11-19): the FILE tools get the same project as the gated shell. Opened in a
// folder inside a git repository, file.read / write / edit / patch / list / search (and code.search, checkpoints) reach the git toplevel;
// outside git the opened folder; the home folder is never a project; nothing outside the project; and only Scarloop's own control folders
// (<project>/.scarloop, ~/.scarloop) are denied. One shared definition (src/project-root.mjs) decides it for the shell and for these tools.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codingTools, insideProject, runnerRequest, projectTop as runtimeTop } from '../dist/runtime.mjs';
import { projectTop } from '../src/project-root.mjs';
import { checkpointStore } from '../src/checkpoints.mjs';
import { locateRunner } from '../src/sandbox.mjs';

const binary = locateRunner(process.env, join(process.env.HOME ?? '', '.scarloop'));
const real = { skip: binary ? false : 'no sandbox runner binary built' };
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-ft-')));
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const tool = (root, name, extra = []) => codingTools(() => root, ...extra).find((t) => t.name === name);
const run = (root, name, args, extra) => tool(root, name, extra).handler({ args, context: { runId: 'r1' } });
const refused = (p, re = /OUTSIDE_PROJECT|PROTECTED_PATH/) => assert.rejects(p, re);

/** <base>/outside.txt (not in the project); a git project <base>/proj with libs/app (the opened folder), tools/setup.mjs, a nested fixture .scarloop, and the project's own .scarloop. */
function project() {
  const base = tmp();
  const proj = join(base, 'proj');
  mkdirSync(join(proj, '.git'), { recursive: true });
  const app = join(proj, 'libs', 'app');
  mkdirSync(app, { recursive: true });
  put(join(base, 'outside.txt'), 'OUTSIDE');
  put(join(proj, 'tools', 'setup.mjs'), 'SETUP-OK needle');
  put(join(proj, 'top.txt'), 'TOP-OK');
  put(join(app, 'src', 'a.txt'), 'A-OK');
  put(join(app, 'src', 'fixtures', 'app', '.scarloop', 'state.json'), 'FIXTURE-OK needle');
  put(join(proj, '.scarloop', 'grants.json'), 'TOP-RULES needle');
  return { base, proj, app };
}
/** Run `fn` with HOME pointed at a fresh folder (so ~/.scarloop is a throw-away). */
async function withHome(home, fn) {
  const old = process.env.HOME;
  process.env.HOME = home;
  try { return await fn(); } finally { process.env.HOME = old; }
}

test('FT-1: opened inside a git project, every file tool reaches the toplevel (read, write, edit, patch, list, search), absolute paths too', async () => {
  const { proj, app } = project();
  const r = await run(app, 'file.read', { path: '../../tools/setup.mjs' });
  assert.match(r.text, /SETUP-OK/);
  assert.equal(r.path, '../../tools/setup.mjs');
  assert.match((await run(app, 'file.read', { path: join(proj, 'top.txt') })).text, /TOP-OK/, 'an absolute path inside the project');
  const w = await run(app, 'file.write', { path: '../../tools/new.txt', content: 'made\n' });
  assert.equal(readFileSync(join(proj, 'tools', 'new.txt'), 'utf8'), 'made\n');
  assert.equal(w.created, true);
  assert.equal(w.match, true, 'read back');
  await run(app, 'file.edit', { path: '../../top.txt', oldText: 'TOP-OK', newText: 'TOP-EDITED' });
  assert.equal(readFileSync(join(proj, 'top.txt'), 'utf8'), 'TOP-EDITED');
  const p = await run(app, 'file.patch', { changes: [{ path: 'src/a.txt', content: 'A2' }, { path: '../../tools/p.txt', content: 'P2' }] });
  assert.equal(readFileSync(join(proj, 'tools', 'p.txt'), 'utf8'), 'P2');
  assert.equal(p.verification.status, 'confirmed');
  const list = await run(app, 'file.list', { path: '../..' });
  assert.ok(list.files.includes('../../tools/setup.mjs'), JSON.stringify(list.files));
  const s = await run(app, 'file.search', { text: 'needle', path: '../..' });
  assert.ok(s.hits.some((h) => h.includes('tools/setup.mjs')), JSON.stringify(s.hits));
  // the argument check at parse time (the gate records a denial before any intent) agrees
  assert.equal(tool(app, 'file.write').argsSchema.safeParse({ path: '../../tools/ok.txt', content: 'x', workspaceId: 'w' }).success, true);
});

test('FT-2: refused: outside the project (relative, absolute, ..), and Scarloop\'s own control folders, for read AND write; checks run at parse time too', async () => {
  const { base, proj, app } = project();
  const home = join(base, 'home');
  put(join(home, '.scarloop', 'device.json'), 'DEVICE-SECRET');
  await withHome(home, async () => {
    for (const p of ['../../../outside.txt', join(base, 'outside.txt'), '../../..', '/etc/hosts', '../../../../../../../../etc/hosts']) {
      await refused(run(app, 'file.read', { path: p }), /OUTSIDE_PROJECT/);
      await refused(run(app, 'file.write', { path: join(p, 'planted.txt'), content: 'x' }), /OUTSIDE_PROJECT/);
    }
    assert.equal(existsSync(join(base, 'planted.txt')), false);
    await refused(run(app, 'file.write', { path: '../../../outside.txt', content: 'PLANTED' }), /OUTSIDE_PROJECT/);
    assert.equal(readFileSync(join(base, 'outside.txt'), 'utf8'), 'OUTSIDE');
    // <top>/.scarloop: read, write, create, edit, list, search, patch: all refused; the file is untouched
    for (const p of ['../../.scarloop/grants.json', join(proj, '.scarloop', 'grants.json'), '../../.scarloop/new.json', '../../.scarloop']) {
      await refused(run(app, 'file.read', { path: p }), /PROTECTED_PATH/);
      await refused(run(app, 'file.write', { path: p, content: 'x' }), /PROTECTED_PATH/);
    }
    await refused(run(app, 'file.edit', { path: '../../.scarloop/grants.json', oldText: 'TOP', newText: 'X' }), /PROTECTED_PATH/);
    await refused(run(app, 'file.patch', { changes: [{ path: 'src/a.txt', content: 'A2' }, { path: '../../.scarloop/grants.json', content: 'x' }] }), /PROTECTED_PATH/);
    assert.equal(readFileSync(join(app, 'src', 'a.txt'), 'utf8'), 'A-OK', 'a refused patch changed nothing');
    assert.equal(readFileSync(join(proj, '.scarloop', 'grants.json'), 'utf8'), 'TOP-RULES needle');
    assert.equal(existsSync(join(proj, '.scarloop', 'new.json')), false);
    assert.equal(tool(app, 'file.write').argsSchema.safeParse({ path: '../../.scarloop/grants.json', content: 'x', workspaceId: 'w' }).success, false);
    assert.equal(tool(app, 'file.write').argsSchema.safeParse({ path: '../../../outside.txt', content: 'x', workspaceId: 'w' }).success, false);
    // case on macOS: .SCARLOOP is the same folder, so it is refused too (a folder that does not exist yet as well)
    if (process.platform === 'darwin') {
      await refused(run(app, 'file.read', { path: '../../.SCARLOOP/grants.json' }), /PROTECTED_PATH/);
      await refused(run(app, 'file.write', { path: '../../.Scarloop/grants.json', content: 'x' }), /PROTECTED_PATH/);
      assert.equal(readFileSync(join(proj, '.scarloop', 'grants.json'), 'utf8'), 'TOP-RULES needle');
      // the control folder does not exist yet: a differently-cased name must not be a way to plant files in what will be it
      const fresh = project();
      rmSync(join(fresh.proj, '.scarloop'), { recursive: true });
      await refused(run(fresh.app, 'file.write', { path: '../../.SCARLOOP/rules.json', content: 'x' }), /PROTECTED_PATH/);
      assert.equal(existsSync(join(fresh.proj, '.scarloop')), false, 'nothing was created');
    }
  });
});

test('FT-3: ~/.scarloop stays shut even when the project contains the home folder\'s control folder', async () => {
  const base = tmp();
  const proj = join(base, 'proj');
  mkdirSync(join(proj, '.git'), { recursive: true });
  put(join(proj, 'home', '.scarloop', 'device.json'), 'DEVICE-SECRET');
  put(join(proj, 'src', 'a.txt'), 'A-OK');
  await withHome(join(proj, 'home'), async () => {
    assert.match((await run(proj, 'file.read', { path: 'src/a.txt' })).text, /A-OK/);
    await refused(run(proj, 'file.read', { path: 'home/.scarloop/device.json' }), /PROTECTED_PATH/);
    await refused(run(proj, 'file.write', { path: 'home/.scarloop/device.json', content: 'x' }), /PROTECTED_PATH/);
    await refused(run(proj, 'file.write', { path: 'home/.scarloop/new.json', content: 'x' }), /PROTECTED_PATH/);
    assert.equal(existsSync(join(proj, 'home', '.scarloop', 'new.json')), false);
    assert.equal(readFileSync(join(proj, 'home', '.scarloop', 'device.json'), 'utf8'), 'DEVICE-SECRET');
  });
});

test('FT-4: a .scarloop deeper in the tree is ordinary project files (read, write); listing and search skip only the control folders', async () => {
  const { proj, app } = project();
  const fx = 'src/fixtures/app/.scarloop/state.json';
  assert.match((await run(app, 'file.read', { path: fx })).text, /FIXTURE-OK/);
  await run(app, 'file.write', { path: 'src/fixtures/app/.scarloop/new.json', content: 'N' });
  assert.equal(readFileSync(join(app, 'src/fixtures/app/.scarloop/new.json'), 'utf8'), 'N');
  const list = await run(app, 'file.list', { path: '../..' });
  assert.ok(list.files.some((f) => f.endsWith('fixtures/app/.scarloop/state.json')), 'the nested fixture is listed');
  assert.ok(!list.files.some((f) => /(^|\/)\.scarloop\/grants\.json$/.test(f) && f.startsWith('../../.scarloop')), 'the control folder is not');
  assert.ok(!list.files.some((f) => f.includes('../../.scarloop')), JSON.stringify(list.files.filter((f) => f.includes('.scarloop'))));
  const s = await run(app, 'file.search', { text: 'needle', path: '../..' });
  assert.ok(s.hits.some((h) => h.includes('fixtures/app/.scarloop/state.json')), 'the nested fixture is searched');
  assert.ok(!s.hits.some((h) => h.includes('TOP-RULES')), 'the control folder is not');
  assert.equal(existsSync(join(proj, '.scarloop', 'grants.json')), true);
});

test('FT-5: symlinks: a link that leaves the project is refused for write AND read; a link inside the project works; a link into the control folder is refused', async () => {
  const { base, proj, app } = project();
  symlinkSync(join(base, 'outside.txt'), join(app, 'link-out-file'));
  symlinkSync(base, join(app, 'link-out-dir'));
  symlinkSync(join(proj, 'tools'), join(app, 'link-in-dir'));
  symlinkSync(join(proj, 'top.txt'), join(app, 'link-in-file'));
  symlinkSync(join(proj, '.scarloop'), join(app, 'link-ctl'));
  symlinkSync(join(base, 'missing-target'), join(app, 'link-dangling-out'));
  // writes through a link that leaves the project: refused, the target untouched
  await refused(run(app, 'file.write', { path: 'link-out-file', content: 'PLANTED' }), /OUTSIDE_PROJECT/);
  await refused(run(app, 'file.write', { path: 'link-out-dir/planted.txt', content: 'PLANTED' }), /OUTSIDE_PROJECT/);
  await refused(run(app, 'file.edit', { path: 'link-out-file', oldText: 'OUTSIDE', newText: 'X' }), /OUTSIDE_PROJECT/);
  await refused(run(app, 'file.patch', { changes: [{ path: 'link-out-dir/p.txt', content: 'x' }] }), /OUTSIDE_PROJECT/);
  assert.equal(readFileSync(join(base, 'outside.txt'), 'utf8'), 'OUTSIDE');
  assert.equal(existsSync(join(base, 'planted.txt')), false);
  assert.equal(existsSync(join(base, 'p.txt')), false);
  // listing never follows or lists a link
  const list = await run(app, 'file.list', { path: '.' });
  assert.ok(!list.files.some((f) => f.includes('link-')), JSON.stringify(list.files));
  // reads follow the SAME rule as the shell's sandbox (the OS resolves a link and checks the real path): out = refused, in = allowed
  await refused(run(app, 'file.read', { path: 'link-out-file' }), /OUTSIDE_PROJECT/);
  await refused(run(app, 'file.read', { path: 'link-out-dir/outside.txt' }), /OUTSIDE_PROJECT/);
  assert.match((await run(app, 'file.read', { path: 'link-in-file' })).text, /TOP-OK/);
  assert.match((await run(app, 'file.read', { path: 'link-in-dir/setup.mjs' })).text, /SETUP-OK/);
  await refused(run(app, 'file.read', { path: 'link-ctl/grants.json' }), /PROTECTED_PATH/);
  await refused(run(app, 'file.write', { path: 'link-ctl/grants.json', content: 'x' }), /PROTECTED_PATH/);
  // a dangling link that points outside: a write must not create the outside file (it replaces the link at most)
  await run(app, 'file.write', { path: 'link-dangling-out', content: 'x' }).catch(() => undefined);
  assert.equal(existsSync(join(base, 'missing-target')), false, 'the dangling target outside was not created');
});

test('FT-6: the home folder is never a project (a dotfiles repo in ~); outside git the opened folder is the project; nothing above it', async () => {
  const base = tmp();
  const fakeHome = join(base, 'home');
  mkdirSync(join(fakeHome, '.git'), { recursive: true });
  put(join(fakeHome, 'work', 'thing', 'a.txt'), 'A');
  put(join(fakeHome, 'work', 'other.txt'), 'OTHER');
  put(join(fakeHome, 'notes.txt'), 'HOME-NOTES');
  await withHome(fakeHome, async () => {
    const opened = join(fakeHome, 'work', 'thing');
    assert.match((await run(opened, 'file.read', { path: 'a.txt' })).text, /A/);
    await refused(run(opened, 'file.read', { path: '../other.txt' }), /OUTSIDE_PROJECT/);
    await refused(run(opened, 'file.write', { path: '../../notes.txt', content: 'x' }), /OUTSIDE_PROJECT/);
    assert.equal(readFileSync(join(fakeHome, 'notes.txt'), 'utf8'), 'HOME-NOTES');
  });
  // outside git altogether
  const plain = join(base, 'plain', 'deep');
  put(join(plain, 'a.txt'), 'PA');
  put(join(base, 'plain', 'up.txt'), 'UP');
  assert.match((await run(plain, 'file.read', { path: 'a.txt' })).text, /PA/);
  await refused(run(plain, 'file.read', { path: '../up.txt' }), /OUTSIDE_PROJECT/);
});

test('FT-7: checkpoints and undo work for files anywhere in the project (above the opened folder too)', async () => {
  const { proj, app } = project();
  const qhome = join(tmp(), 'qhome');
  const writer = (root, rel, content, meta) => checkpointStore(qhome, root).write(rel, content, meta);
  const cp = [() => writer];
  const w1 = await run(app, 'file.write', { path: '../../tools/setup.mjs', content: 'CHANGED\n' }, [() => null, () => null, cp[0]]);
  assert.equal(readFileSync(join(proj, 'tools', 'setup.mjs'), 'utf8'), 'CHANGED\n');
  assert.equal(typeof w1.checkpoint, 'number', 'recorded in the shadow history');
  await run(app, 'file.write', { path: '../../tools/fresh.txt', content: 'FRESH\n' }, [() => null, () => null, cp[0]]);
  const store = checkpointStore(qhome, app);
  assert.equal(store.list().length, 2);
  store.restore(w1.checkpoint);
  assert.equal(readFileSync(join(proj, 'tools', 'setup.mjs'), 'utf8'), 'SETUP-OK needle', 'put back byte for byte');
  assert.equal(existsSync(join(proj, 'tools', 'fresh.txt')), false, 'a file created above the opened folder is removed again');
  // the store itself refuses what is not in the project, and the control folder
  assert.throws(() => store.write('../../../outside.txt', 'x'), /not inside the project/);
  assert.throws(() => store.write('../../.scarloop/grants.json', 'x'), /not inside the project|protected/);
  assert.equal(readFileSync(join(proj, '.scarloop', 'grants.json'), 'utf8'), 'TOP-RULES needle');
});

test('FT-8: the shell and the file tools cannot disagree on the root: one shared function, used by both', async () => {
  const { base, proj, app } = project();
  const plain = join(base, 'plain');
  mkdirSync(plain);
  for (const opened of [app, proj, join(app, 'src'), plain]) {
    const top = projectTop(opened);
    assert.equal(runtimeTop(opened), top, 'the runtime bundle returns what the shared module returns');
    const req = runnerRequest(opened, ['/bin/ls'], false);
    assert.ok(req.allow_read.includes(top) && req.allow_write.includes(top), `the shell's sandbox root is ${top}`);
    // the file tools: the toplevel itself and a sibling of it, from the same opened folder
    assert.doesNotThrow(() => insideProject(opened, top === opened ? '.' : top), 'the shell root is inside for the file tools');
    assert.throws(() => insideProject(opened, join(top, '..', 'sibling.txt')), /OUTSIDE_PROJECT/);
    assert.deepEqual(req.deny_paths.slice(0, 1), [join(top, '.scarloop')]);
    assert.throws(() => insideProject(opened, join(top, '.scarloop', 'x')), /PROTECTED_PATH/);
  }
});

test('FT-9: structural: the project-root rule exists once; the file tools, the shell and the checkpoint store import it', () => {
  const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');
  const read = (f) => readFileSync(join(pkg, f), 'utf8');
  const walkFiles = (dir, out = []) => {
    for (const e of readdirSync(join(pkg, dir), { withFileTypes: true })) {
      if (e.isDirectory()) walkFiles(join(dir, e.name), out); else if (/\.(mjs|ts)$/.test(e.name)) out.push(join(dir, e.name));
    }
    return out;
  };
  const owners = [...walkFiles('src'), ...walkFiles('runtime')].filter((f) => /existsSync\(join\(dir, '\.git'\)\)/.test(read(f)));
  assert.deepEqual(owners, ['src/project-root.mjs'], 'the walk to the git toplevel is written once');
  for (const f of ['runtime/coding-tools.ts', 'src/checkpoints.mjs']) assert.match(read(f), /project-root\.mjs'/, `${f} uses the shared module`);
  assert.ok(!/join\(homedir\(\), '\.scarloop'\)/.test(read('runtime/coding-tools.ts').replace(/\/\/.*$/gm, '')), 'coding-tools.ts has no copy of the control-folder list');
  assert.ok(lstatSync(join(pkg, 'src/project-root.mjs')).isFile());
});

test('FT-10: the gated shell and the file tools agree end to end: a command writes above the opened folder, the change report names it, file.read sees it; the control folder is refused by both', real, async () => {
  const { proj, app } = project();
  const shell = (command) => run(app, 'shell.run', { command }, [() => binary]);
  const r = await shell('echo from-shell > ../../tools/shellnew.txt');
  assert.equal(r.exitCode, 0, JSON.stringify(r));
  assert.ok(r.filesChanged.created.some((f) => f.endsWith('tools/shellnew.txt')), 'the change report counts a file above the opened folder: ' + JSON.stringify(r.filesChanged));
  assert.match((await run(app, 'file.read', { path: '../../tools/shellnew.txt' })).text, /from-shell/);
  await run(app, 'file.write', { path: '../../tools/viafile.txt', content: 'from-file\n' });
  const c = await shell('cat ../../tools/viafile.txt');
  assert.match(c.output, /from-file/);
  const rd = await shell('cat ../../.scarloop/grants.json').catch((e) => e);
  assert.ok(rd instanceof Error || (rd.exitCode !== 0 && !String(rd.output).includes('TOP-RULES')), 'the OS runner denies the control folder: ' + JSON.stringify(rd));
  const c2 = await shell('echo x > ../../.scarloop/grants.json').catch((e) => e);
  assert.ok(c2 instanceof Error || c2.exitCode !== 0);
  assert.equal(readFileSync(join(proj, '.scarloop', 'grants.json'), 'utf8'), 'TOP-RULES needle');
  await assert.rejects(run(app, 'file.read', { path: '../../.scarloop/grants.json' }), /PROTECTED_PATH/);
});
