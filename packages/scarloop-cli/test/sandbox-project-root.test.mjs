// Owner decision 2026-11-19 (replaces "keep it strict"): the gated shell's sandbox covers the WHOLE git project, not only the opened
// folder; and `.scarloop` is protected only where it is Scarloop's own control folder (<project>/.scarloop and ~/.scarloop). Found by two real
// `/steps` runs of a failing test in libs/agent-runtime: its vitest config reads ../../tools/... (outside the opened folder, inside the
// project) and a spec walks every folder of src/ including a tracked fixture named .scarloop.
// The OS proves it: these run the REAL runner (macOS Seatbelt), so a list in code cannot pass for a denial.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlRoots, isControlPath, projectTop, runnerRequest, insideProject } from '../dist/runtime.mjs';
import { locateRunner, runInSandbox } from '../src/sandbox.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-pr-')));
const binary = locateRunner(process.env, join(homedir(), '.scarloop'));
const real = { skip: binary ? false : 'no sandbox runner binary built' };
const put = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };

/** <base>/outside.txt (not in the project) and a git project <base>/proj with libs/app (the opened folder), tools/x.txt and a nested fixture .scarloop. */
function project() {
  const base = tmp();
  const proj = join(base, 'proj');
  mkdirSync(join(proj, '.git'), { recursive: true });
  const app = join(proj, 'libs', 'app');
  mkdirSync(app, { recursive: true });
  put(join(base, 'outside.txt'), 'OUTSIDE');
  put(join(proj, 'tools', 'setup.mjs'), 'SETUP-OK');
  put(join(app, 'src', 'fixtures', 'app', '.scarloop', 'state.json'), 'FIXTURE-OK');
  put(join(proj, '.scarloop', 'grants.json'), 'TOP-RULES');
  return { base, proj, app };
}
const run = (root, script) => runInSandbox({ ...runnerRequest(root, ['/bin/bash', '-c', script], false), limits: { wall_ms: 10_000 } }, { binary });

test('SP-1: the project is the git toplevel of the opened folder; outside git it is the folder itself; the home folder is never a project', () => {
  const { base, proj, app } = project();
  assert.equal(projectTop(app), proj);
  assert.equal(projectTop(proj), proj);
  const plain = join(base, 'plain', 'deep');
  mkdirSync(plain, { recursive: true });
  assert.equal(projectTop(plain), plain, 'no .git above: the opened folder');
  // a git repo in the home folder itself (a dotfiles repo) must not make the whole home the project
  const oldHome = process.env.HOME;
  const fakeHome = tmp();
  mkdirSync(join(fakeHome, '.git'));
  mkdirSync(join(fakeHome, 'work', 'thing'), { recursive: true });
  process.env.HOME = fakeHome;
  try { assert.equal(projectTop(join(fakeHome, 'work', 'thing')), join(fakeHome, 'work', 'thing')); } finally { process.env.HOME = oldHome; }
});

test('SP-2: the request grants the git toplevel for reads and writes, starts in the opened folder, and grants nothing above the toplevel', () => {
  const { base, proj, app } = project();
  const req = runnerRequest(app, ['/bin/ls'], false);
  assert.equal(req.cwd, app);
  assert.ok(req.allow_read.includes(proj) && req.allow_write.includes(proj));
  for (const list of [req.allow_read, req.allow_write]) {
    assert.ok(!list.includes(base) && !list.includes(join(base, '..')) && !list.includes(homedir()), JSON.stringify(list));
    assert.ok(!list.includes(app), 'the toplevel replaces the opened folder, it is not listed twice');
  }
  const plain = join(base, 'plain');
  mkdirSync(plain);
  const p = runnerRequest(plain, ['/bin/ls'], false);
  assert.ok(p.allow_read.includes(plain) && p.allow_write.includes(plain), 'outside git: the opened folder');
});

test('SP-3: only Scarloop\'s own control folders are denied: <project>/.scarloop and ~/.scarloop, not a nested folder of that name', () => {
  const { proj, app } = project();
  const req = runnerRequest(app, ['/bin/ls'], false);
  assert.ok(req.deny_paths.includes(join(proj, '.scarloop')), 'the project\'s control folder is denied');
  assert.ok(req.deny_paths.includes(join(homedir(), '.scarloop')), '~/.scarloop is denied');
  assert.ok(isControlPath(app, join(proj, '.scarloop', 'grants.json')));
  assert.ok(isControlPath(app, join(homedir(), '.scarloop', 'device.json')));
  assert.ok(!isControlPath(app, join(app, 'src', 'fixtures', 'app', '.scarloop', 'state.json')), 'a tracked fixture is ordinary project files');
  assert.ok(!isControlPath(app, join(app, '.scarloop', 'x')), 'a .scarloop below the toplevel is not the control folder');
  assert.deepEqual(controlRoots(app).slice(0, 2), [join(proj, '.scarloop'), join(homedir(), '.scarloop')]);
});

test('SP-4: through the real runner, from a folder inside the project: ../../tools (inside the project) reads and writes; outside the project does not; the nested .scarloop fixture is ordinary; <project>/.scarloop is not', real, async () => {
  const { base, proj, app } = project();
  const ok = await run(app, 'cat ../../tools/setup.mjs && echo made > ../../tools/new.txt && cat src/fixtures/app/.scarloop/state.json && echo more > src/fixtures/app/.scarloop/new.json && ls src/fixtures/app/.scarloop');
  assert.equal(ok.exit_code, 0, JSON.stringify({ e: ok.error, err: ok.stderr }));
  assert.match(ok.stdout, /SETUP-OK/);
  assert.match(ok.stdout, /FIXTURE-OK/);
  assert.equal(readFileSync(join(proj, 'tools', 'new.txt'), 'utf8'), 'made\n');
  // nothing outside the project: neither readable nor writable
  const out = await run(app, `cat ${join(base, 'outside.txt')}`);
  assert.notEqual(out.exit_code, 0);
  assert.ok(!out.stdout.includes('OUTSIDE'));
  const wr = await run(app, `echo x > ${join(base, 'planted.txt')}`);
  assert.notEqual(wr.exit_code, 0);
  assert.equal(existsSync(join(base, 'planted.txt')), false);
  // the control folder of the project: not read, not listed, not written, not created into
  const rd = await run(app, 'cat ../../.scarloop/grants.json');
  assert.notEqual(rd.exit_code, 0);
  assert.ok(!rd.stdout.includes('TOP-RULES'));
  const w = await run(app, 'echo x > ../../.scarloop/grants.json');
  assert.notEqual(w.exit_code, 0);
  assert.equal(readFileSync(join(proj, '.scarloop', 'grants.json'), 'utf8'), 'TOP-RULES');
  const mk = await run(app, 'mkdir ../../.scarloop/lessons');
  assert.notEqual(mk.exit_code, 0);
  assert.equal(existsSync(join(proj, '.scarloop', 'lessons')), false);
});

test('SP-5: ~/.scarloop stays shut even when a granted folder contains it (the project IS the home\'s parent only in this test)', real, async () => {
  // A project whose toplevel contains a folder the home points at: HOME is set to <proj>/home, so ~/.scarloop is INSIDE the granted project.
  const base = tmp();
  const proj = join(base, 'proj');
  mkdirSync(join(proj, '.git'), { recursive: true });
  put(join(proj, 'home', '.scarloop', 'device.json'), 'DEVICE-SECRET');
  put(join(proj, 'src', 'a.txt'), 'A-OK');
  const old = process.env.HOME;
  process.env.HOME = join(proj, 'home');
  try {
    const req = runnerRequest(proj, ['/bin/bash', '-c', 'cat src/a.txt; cat home/.scarloop/device.json; echo x > home/.scarloop/device.json; echo y > home/.scarloop/new'], false);
    assert.ok(req.deny_paths.includes(join(proj, 'home', '.scarloop')));
    const r = await runInSandbox({ ...req, limits: { wall_ms: 10_000 } }, { binary });
    assert.match(r.stdout, /A-OK/, JSON.stringify({ e: r.error, err: r.stderr }));
    assert.ok(!r.stdout.includes('DEVICE-SECRET'));
    assert.equal(readFileSync(join(proj, 'home', '.scarloop', 'device.json'), 'utf8'), 'DEVICE-SECRET');
    assert.equal(existsSync(join(proj, 'home', '.scarloop', 'new')), false);
  } finally { process.env.HOME = old; }
});

test('SP-6: the file tools follow the same rule: the nested .scarloop fixture is readable, the project\'s own control folder is refused', () => {
  const { proj } = project();
  assert.doesNotThrow(() => insideProject(proj, 'libs/app/src/fixtures/app/.scarloop/state.json'));
  assert.throws(() => insideProject(proj, '.scarloop/grants.json'), /protected/);
  assert.throws(() => insideProject(proj, '.env'), /protected/);
});
