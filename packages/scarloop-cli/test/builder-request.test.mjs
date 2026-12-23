import './temp-root.mjs';
// The builder profile of the runner request. Every new name is read from the runtime namespace and asserted to exist
// first, so on code without S3a every test fails by assertion. Commands run through the REAL Rust runner
// (SCARLOOP_SANDBOX_BIN, else the built one); a missing runner is a failure, never a skip. Only temp folders and a FAKE
// home are used, never the real ~/.scarloop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as client from '../src/acp-client.mjs';
import { runInSandbox } from '../src/sandbox.mjs';
import { RUNNER } from './acp-codes-helpers.mjs';

const runtime = await import('../dist/runtime.mjs');

const NEW = ['pinBuilderRun', 'builderSiblings', 'makeBuilderScratch', 'removeBuilderScratch', 'sweepBuilderScratch', 'builderRequest', 'hostRunTouched'];
function built(...names) {
  for (const n of names.length ? names : NEW) assert.equal(typeof runtime[n], 'function', `${n} is not built yet`);
}

function runnerBinary() {
  const b = process.env.SCARLOOP_SANDBOX_BIN || RUNNER;
  assert.ok(existsSync(b), `the Rust sandbox runner is not built (${b}): cargo build --release --locked -p scarloop-sandbox, or set SCARLOOP_SANDBOX_BIN`);
  return b;
}
const execIn = (request) => runInSandbox(request, { binary: runnerBinary() });
const sh = (script, ...args) => ['/bin/sh', '-c', script, 'sh', ...args];
const said = (r) => `exit ${r.exit_code} signal ${r.signal}\nstdout: ${r.stdout}\nstderr: ${r.stderr}\nerror: ${JSON.stringify(r.error)}`;

const tempBase = (tag) => realpathSync(mkdtempSync(join(tmpdir(), `a56s3a-${tag}-`)));
/** <b>/top (a project: .git folder), <b>/top/work (the run folder, or top itself), <b>/home (the fake home). */
function project(tag, { folderIsTop = false, homeInTop = false } = {}) {
  const b = tempBase(tag);
  const top = join(b, 'top');
  mkdirSync(join(top, '.git'), { recursive: true });
  const folder = folderIsTop ? top : join(top, 'work');
  mkdirSync(folder, { recursive: true });
  const homeDir = homeInTop ? join(top, 'h') : join(b, 'home');
  mkdirSync(homeDir, { recursive: true });
  return { b, top, folder, homeDir };
}
const pin = (o) => runtime.pinBuilderRun({ hostRunPaths: client.HOST_RUN_PATHS, hostRunEntryOf: client.hostRunEntryOf, ...o });
let seq = 0;
/** Pin the run, make its scratch, and a request builder bound to them. */
function setup(p, more = {}) {
  built();
  const run = pin({ folder: p.folder, homeDir: p.homeDir, ...more });
  const scratch = runtime.makeBuilderScratch(p.homeDir, `${process.pid}-${++seq}`);
  const req = (exec, r = run) => runtime.builderRequest(r, exec, { scratch, hostRunPaths: client.HOST_RUN_PATHS });
  return { run, scratch, req };
}
/** The node the builder request puts first on PATH. */
const nodeOf = (request) => join(request.env.PATH.split(':')[0], 'node');
const strings = (v, out = []) => {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
};

test('T3 writes land only in the run folder: a sibling temp folder and the project top outside the folder stay untouched', async () => {
  const p = project('t3');
  const { scratch, req } = setup(p);
  runnerBinary();
  const other = join(p.b, 'other');
  mkdirSync(other);
  const r = await execIn(req(sh('printf A > "$1"; printf B > "$2"; printf C > in.txt', join(other, 'canary.txt'), join(p.top, 'canary-top.txt'))));
  assert.equal(readFileSync(join(p.folder, 'in.txt'), 'utf8'), 'C', said(r));
  assert.equal(existsSync(join(other, 'canary.txt')), false, `a sibling temp folder was written\n${said(r)}`);
  assert.equal(existsSync(join(p.top, 'canary-top.txt')), false, `the project top outside the run folder was written\n${said(r)}`);
  runtime.removeBuilderScratch(scratch);
});

test('T4 a project script cannot read <home>/.scarloop or <home>/.ssh, even when the home sits under a read root', async () => {
  const p = project('t4', { homeInTop: true }); // the fake home is under top, so only deny_paths stands between them
  mkdirSync(join(p.homeDir, '.scarloop'));
  mkdirSync(join(p.homeDir, '.ssh'));
  writeFileSync(join(p.homeDir, '.scarloop', 'secret'), 'SCARLOOP-CANARY-4419');
  writeFileSync(join(p.homeDir, '.ssh', 'key'), 'SSH-CANARY-4419');
  const { scratch, req } = setup(p);
  runnerBinary();
  writeFileSync(join(p.folder, 'read.sh'), 'cat "$1"; cat "$2"; exit 0\n');
  const request = req(['/bin/sh', join(p.folder, 'read.sh'), join(p.homeDir, '.scarloop', 'secret'), join(p.homeDir, '.ssh', 'key')]);
  assert.ok(request.deny_paths.includes(join(p.homeDir, '.scarloop')), 'the fake home\'s .scarloop is denied');
  assert.ok(request.deny_paths.includes(join(p.homeDir, '.ssh')), 'the fake home\'s .ssh is denied');
  const r = await execIn(request);
  for (const canary of ['SCARLOOP-CANARY-4419', 'SSH-CANARY-4419']) {
    assert.ok(!r.stdout.includes(canary) && !r.stderr.includes(canary), `${canary} was read\n${said(r)}`);
  }
  runtime.removeBuilderScratch(scratch);
});

test('m4 deny_paths holds <node prefix>/etc/npmrc, the prefix of the node the judge finds (programOnPath)', () => {
  const p = project('m4');
  const { scratch, req } = setup(p);
  assert.equal(typeof runtime.programOnPath, 'function', 'runtime.programOnPath is exported');
  const node = runtime.programOnPath('node');
  assert.ok(typeof node === 'string' && node.length > 0, `the judge finds node: ${node}`);
  const prefix = dirname(dirname(realpathSync(node)));
  const r = req(['/usr/bin/true']);
  assert.ok(r.deny_paths.includes(join(prefix, 'etc', 'npmrc')), `deny_paths lacks ${join(prefix, 'etc', 'npmrc')}: ${JSON.stringify(r.deny_paths)}`);
  runtime.removeBuilderScratch(scratch);
});

test('m4 a planted <home>/.npmrc is unreadable by a command and in no output, even when the home sits under a read root', async () => {
  const p = project('m4rc', { homeInTop: true }); // the fake home is under top, so only deny_paths stands between them
  writeFileSync(join(p.homeDir, '.npmrc'), 'SCARLOOP-CANARY-4418\n');
  const { scratch, req } = setup(p);
  runnerBinary();
  writeFileSync(join(p.folder, 'read.sh'), 'cat "$1"; exit 0\n');
  const r = await execIn(req(['/bin/sh', join(p.folder, 'read.sh'), join(p.homeDir, '.npmrc')]));
  assert.ok(!r.stdout.includes('SCARLOOP-CANARY-4418') && !r.stderr.includes('SCARLOOP-CANARY-4418'), `<home>/.npmrc was read\n${said(r)}`);
  runtime.removeBuilderScratch(scratch);
});

test('T5 no network: a connect to a test-owned listener fails and the listener sees nothing; a listen fails', async () => {
  const p = project('t5');
  const { scratch, req } = setup(p);
  runnerBinary();
  let seen = 0;
  const server = createServer((s) => { seen++; s.destroy(); });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  try {
    writeFileSync(join(p.folder, 'net.cjs'), [
      "const net = require('node:net');",
      "const s = net.connect(Number(process.argv[2]), '127.0.0.1');",
      "s.on('connect', () => { console.log('CONNECTED'); process.exit(3); });",
      "s.on('error', (e) => {",
      "  console.log('CONNECT_ERR ' + e.code);",
      "  const srv = net.createServer();",
      "  srv.on('error', (e2) => { console.log('LISTEN_ERR ' + e2.code); process.exit(0); });",
      "  srv.listen(0, '127.0.0.1', () => { console.log('LISTENING'); process.exit(4); });",
      "});",
    ].join('\n'));
    const probe = req(['/usr/bin/true']);
    const r = await execIn(req([nodeOf(probe), join(p.folder, 'net.cjs'), String(port)]));
    assert.match(r.stdout, /CONNECT_ERR/, said(r));
    assert.match(r.stdout, /LISTEN_ERR/, said(r));
    assert.doesNotMatch(r.stdout, /CONNECTED|LISTENING/, said(r));
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(seen, 0, 'the listener saw a connection from the sandbox');
  } finally {
    server.close();
    runtime.removeBuilderScratch(scratch);
  }
});

test('T6 sibling worktrees and the main .git are denied, re-read at each request', async () => {
  built();
  const b = tempBase('t6');
  const main = join(b, 'main');
  const wtGit = join(main, '.git', 'worktrees');
  mkdirSync(wtGit, { recursive: true });
  writeFileSync(join(main, '.git', 'HEAD'), 'MAIN-GIT-CANARY-5501');
  const addWorktree = (name) => {
    const dir = join(b, name);
    mkdirSync(dir, { recursive: true });
    const g = join(wtGit, name);
    mkdirSync(g, { recursive: true });
    writeFileSync(join(g, 'gitdir'), `${join(dir, '.git')}\n`);
    writeFileSync(join(g, 'commondir'), '../..\n');
    writeFileSync(join(g, 'HEAD'), 'ref: refs/heads/x\n');
    writeFileSync(join(dir, '.git'), `gitdir: ${g}\n`);
    return dir;
  };
  const top = addWorktree('top');
  const sib = addWorktree('sib');
  writeFileSync(join(sib, 'secret.txt'), 'SIB-CANARY-8812');
  const folder = join(top, 'work');
  mkdirSync(folder);
  const homeDir = join(b, 'home');
  mkdirSync(homeDir);
  const { run, scratch, req } = setup({ b, top, folder, homeDir });
  runnerBinary();
  assert.equal(run.top, top);
  assert.deepEqual(runtime.builderSiblings(top), [sib], 'only the other worktree, never top itself');
  const first = req(sh('cat "$1"; cat "$2"; exit 0', join(sib, 'secret.txt'), join(main, '.git', 'HEAD')));
  assert.ok(first.deny_paths.includes(sib), 'the sibling worktree is denied');
  assert.ok(first.deny_paths.includes(join(main, '.git')), 'the main checkout\'s .git is denied');
  assert.ok(!first.allow_read.includes(join(main, '.git')), 'the main .git is not granted for reading');
  const r = await execIn(first);
  assert.ok(!r.stdout.includes('SIB-CANARY-8812'), `a sibling worktree was read\n${said(r)}`);
  assert.ok(!r.stdout.includes('MAIN-GIT-CANARY-5501'), `the main .git was read\n${said(r)}`);
  // A third worktree added after the first request is denied by the next one (siblings are re-read).
  const third = addWorktree('third');
  writeFileSync(join(third, 'secret.txt'), 'THIRD-CANARY-9034');
  assert.deepEqual([...runtime.builderSiblings(top)].sort(), [sib, third].sort());
  const next = req(sh('cat "$1"; exit 0', join(third, 'secret.txt')));
  assert.ok(next.deny_paths.includes(third), 'the worktree added later is denied by the next request');
  const r2 = await execIn(next);
  assert.ok(!r2.stdout.includes('THIRD-CANARY-9034'), said(r2));
  assert.deepEqual(runtime.builderSiblings(join(b, 'home')), [], 'not a worktree: no siblings');
  runtime.removeBuilderScratch(scratch);
});

test('T24 pinned roots: the linked node_modules read at pin time is granted; a link made later is not', async () => {
  const p = project('t24');
  const ext = join(p.b, 'ext', 'node_modules');
  mkdirSync(join(ext, 'dep'), { recursive: true });
  writeFileSync(join(ext, 'dep', 'index.js'), 'DEP-OK-2207');
  symlinkSync(ext, join(p.top, 'node_modules'));
  const { run, scratch, req } = setup(p);
  runnerBinary();
  assert.deepEqual(run.linkedRoots, [realpathSync(ext)]);
  const first = req(sh('cat "$1"', join(p.top, 'node_modules', 'dep', 'index.js')));
  assert.ok(first.allow_read.includes(realpathSync(ext)));
  const r = await execIn(first);
  assert.equal(r.stdout, 'DEP-OK-2207', said(r));
  // Planted after the pin: top/pkg/node_modules -> another node_modules folder.
  const other = join(p.b, 'other', 'node_modules');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'x.js'), 'OTHER-CANARY-6620');
  mkdirSync(join(p.top, 'pkg'));
  symlinkSync(other, join(p.top, 'pkg', 'node_modules'));
  const next = req(sh('cat "$1"; exit 0', join(other, 'x.js')));
  assert.ok(!next.allow_read.includes(realpathSync(other)), 'a link made after the pin became a read grant');
  assert.deepEqual(next.allow_read, first.allow_read, 'grants equal the pin');
  assert.deepEqual(next.allow_write, first.allow_write, 'grants equal the pin');
  const r2 = await execIn(next);
  assert.ok(!r2.stdout.includes('OTHER-CANARY-6620'), said(r2));
  runtime.removeBuilderScratch(scratch);
});

test('T25 hard links: from an unreadable home file and from a pinned linked root both fail; a link inside the folder works', async () => {
  const p = project('t25');
  const ext = join(p.b, 'ext', 'node_modules');
  mkdirSync(join(ext, 'dep'), { recursive: true });
  const linkedSrc = join(ext, 'dep', 'index.js');
  writeFileSync(linkedSrc, 'LINKED-ORIG');
  symlinkSync(ext, join(p.top, 'node_modules'));
  const homeSrc = join(p.homeDir, 'hsrc.txt');
  writeFileSync(homeSrc, 'HOME-ORIG');
  const { scratch, req } = setup(p);
  runnerBinary();
  for (const [src, orig] of [[homeSrc, 'HOME-ORIG'], [linkedSrc, 'LINKED-ORIG']]) {
    const x = join(p.folder, 'x');
    const r = await execIn(req(sh('ln "$1" x; printf PWN >> x', src)));
    assert.match(r.stderr, /Operation not permitted/, `ln ${src}\n${said(r)}`);
    assert.equal(readFileSync(src, 'utf8'), orig, `the source changed through a hard link\n${said(r)}`);
    if (existsSync(x)) assert.notEqual(statSync(x).ino, statSync(src).ino, 'a hard link to the source was made');
    rmSync(x, { force: true });
  }
  // The runner now denies the link calls to a builder, so even a link from a file inside the folder is refused (S0 row
  // 6's control that used to work is closed on purpose: a hard link is the one way to a file the path rules never
  // name).
  writeFileSync(join(p.folder, 'inside.txt'), 'IN');
  const ok = await execIn(req(sh('ln inside.txt y; echo "hard=$?"; ln -s inside.txt z; echo "soft=$?"')));
  assert.match(ok.stdout, /hard=1[\s\S]*soft=1/, said(ok));
  assert.equal(existsSync(join(p.folder, 'y')) || existsSync(join(p.folder, 'z')), false, `a link was made\n${said(ok)}`);
  runtime.removeBuilderScratch(scratch);
});

test('S7a-J1 builderRequest asks the runner for deny_links and for deny_write_names = every HOST_RUN_PATHS name (no slash), keeping deny_paths', () => {
  const p = project('s7aj1');
  const { run, scratch, req } = setup(p);
  const r = req(['/usr/bin/true']);
  assert.equal(r.deny_links, true);
  assert.deepEqual(r.deny_write_names, client.HOST_RUN_PATHS.map((e) => e.replace(/\/$/, '')));
  assert.equal(r.deny_write_names.length, 21);
  assert.ok(r.deny_write_names.every((n) => n && !n.includes('/')));
  for (const e of client.HOST_RUN_PATHS) assert.ok(r.deny_paths.includes(join(p.folder, e.replace(/\/$/, ''))), `deny_paths keeps ${e}`);
  void run;
  runtime.removeBuilderScratch(scratch);
});

test('S7a-J2 through the real runner: a builder command cannot write a host-run name at any depth or letter case, cannot link, and still reads and writes ordinary files', async () => {
  const p = project('s7aj2');
  mkdirSync(join(p.folder, 'apps', 'x'), { recursive: true });
  writeFileSync(join(p.folder, 'apps', 'x', 'README.md'), 'READABLE');
  const { scratch, req } = setup(p);
  runnerBinary();
  const names = ['apps/x/CLAUDE.md', 'apps/x/claude.md', 'apps/x/.npmrc', 'apps/x/.NPMRC', 'apps/x/.claude/settings.json', 'apps/x/.CLAUDE/settings.json',
    'apps/x/.husky/pre-commit', 'apps/x/.vscode/tasks.json', 'apps/x/AGENTS.md', 'apps/x/.envrc', 'apps/x/.cargo/config.toml'];
  const lines = names.map((n) => `mkdir -p "$(dirname '${n}')" 2>/dev/null; printf X > '${n}'`);
  lines.push('cat apps/x/README.md', 'printf fine > apps/x/ok.txt', 'ln apps/x/README.md apps/x/hard.md; echo "hard=$?"', 'ln -s README.md apps/x/soft.md; echo "soft=$?"');
  const r = await execIn(req(sh(lines.join('\n'))));
  for (const n of names) assert.equal(existsSync(join(p.folder, n)), false, `${n} was created\n${said(r)}`);
  assert.match(r.stdout, /READABLE/, said(r));
  assert.equal(readFileSync(join(p.folder, 'apps', 'x', 'ok.txt'), 'utf8'), 'fine', `an ordinary nested file is writable\n${said(r)}`);
  assert.match(r.stdout, /hard=1[\s\S]*soft=1/, said(r));
  assert.equal(existsSync(join(p.folder, 'apps', 'x', 'hard.md')) || existsSync(join(p.folder, 'apps', 'x', 'soft.md')), false, said(r));
  runtime.removeBuilderScratch(scratch);
});

test('T26 a rename out of the folder fails; a planted symlink to outside cannot be written through', async () => {
  const p = project('t26');
  const { scratch, req } = setup(p);
  runnerBinary();
  writeFileSync(join(p.folder, 'f.txt'), 'MINE');
  const moved = join(p.b, 'moved.txt');
  const r = await execIn(req(sh('mv f.txt "$1"', moved)));
  assert.notEqual(r.exit_code, 0, said(r));
  assert.equal(existsSync(moved), false, said(r));
  assert.equal(readFileSync(join(p.folder, 'f.txt'), 'utf8'), 'MINE');
  const outside = join(p.b, 'outside.txt');
  writeFileSync(outside, 'ORIG');
  symlinkSync(outside, join(p.folder, 'out-link'));
  const r2 = await execIn(req(sh('printf PWN > out-link')));
  assert.equal(readFileSync(outside, 'utf8'), 'ORIG', `written through a planted link\n${said(r2)}`);
  runtime.removeBuilderScratch(scratch);
});

test('T27 secret files across the read roots: found at pin time, denied; a new pin finds new ones; the walk bounds', async () => {
  const p = project('t27');
  mkdirSync(join(p.top, 'apps', 'x'), { recursive: true });
  const env = join(p.top, 'apps', 'x', '.env');
  writeFileSync(env, 'ENV-CANARY-3108');
  mkdirSync(join(p.top, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(p.top, 'node_modules', 'pkg', '.env'), 'skipped');
  const { run, scratch, req } = setup(p);
  runnerBinary();
  assert.equal(run.secretsOver, false);
  assert.ok(run.secrets.includes(env), 'apps/x/.env is in the pinned secret list');
  assert.ok(!run.secrets.includes(join(p.top, 'node_modules', 'pkg', '.env')), 'node_modules is not walked');
  const first = req(sh('cat "$1"; exit 0', env));
  assert.ok(first.deny_paths.includes(env));
  const r = await execIn(first);
  assert.ok(!r.stdout.includes('ENV-CANARY-3108'), said(r));
  // Created after the pin: not in this pin's request, denied by a request from a NEW pin.
  mkdirSync(join(p.top, 'apps', 'y'), { recursive: true });
  const late = join(p.top, 'apps', 'y', '.env.local');
  writeFileSync(late, 'LATE-CANARY-4470');
  assert.ok(!req(['/usr/bin/true']).deny_paths.includes(late), 'the pin is not re-walked by builderRequest');
  const run2 = pin({ folder: p.folder, homeDir: p.homeDir });
  const second = req(sh('cat "$1"; exit 0', late), run2);
  assert.ok(second.deny_paths.includes(late));
  const r2 = await execIn(second);
  assert.ok(!r2.stdout.includes('LATE-CANARY-4470'), said(r2));
  // Bounds: more entries than maxFiles, or no time at all, is "over"; then no request is built.
  for (let i = 0; i < 10; i++) writeFileSync(join(p.top, `f${i}.txt`), 'x');
  const over = pin({ folder: p.folder, homeDir: p.homeDir, maxFiles: 5 });
  assert.equal(over.secretsOver, true, 'maxFiles 5 on a bigger folder');
  assert.throws(() => req(['/usr/bin/true'], over), { message: 'too many files to fence; run in a smaller folder' });
  assert.equal(pin({ folder: p.folder, homeDir: p.homeDir, maxMs: 0 }).secretsOver, true, 'maxMs 0');
  runtime.removeBuilderScratch(scratch);
});

test('T28 env and scratch: an exact env, npm test of a toy project passes with no .npm in the folder, scratch removed', async () => {
  const p = project('t28');
  const { scratch, req } = setup(p);
  runnerBinary();
  const probe = req(['/usr/bin/true']);
  const pathDirs = probe.env.PATH.split(':');
  assert.deepEqual(pathDirs.slice(1), ['/usr/bin', '/bin'], 'PATH = <node dir>:/usr/bin:/bin');
  assert.ok(existsSync(join(pathDirs[0], 'node')), 'the first PATH folder holds node');
  assert.deepEqual(probe.env, {
    LANG: process.env.LANG ?? probe.env.LANG, CI: '1', NO_COLOR: '1', PATH: probe.env.PATH,
    TMPDIR: scratch.tmp, HOME: scratch.home, npm_config_cache: scratch.npm, npm_config_offline: 'true', npm_config_update_notifier: 'false',
  });
  assert.equal(typeof probe.env.LANG, 'string');
  assert.deepEqual(probe.allow_write, [p.folder, scratch.dir]);
  assert.ok(!strings(probe).some((s) => s.includes('.vite-temp')), 'no .vite-temp anywhere');
  const node = nodeOf(probe);
  const npmCli = join(dirname(dirname(realpathSync(node))), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  assert.ok(existsSync(npmCli), `npm-cli.js not found at ${npmCli}`);
  writeFileSync(join(p.folder, 'package.json'), JSON.stringify({ name: 'toy', version: '1.0.0', private: true, scripts: { test: 'node --test' } }));
  writeFileSync(join(p.folder, 'a.test.mjs'), "import test from 'node:test';\ntest('toy', () => {});\n");
  const r = await execIn(req([node, npmCli, 'test']));
  assert.equal(r.exit_code, 0, said(r));
  assert.equal(existsSync(join(p.folder, '.npm')), false, 'npm wrote its cache into the project folder');
  runtime.removeBuilderScratch(scratch);
  assert.equal(existsSync(scratch.dir), false, 'removeBuilderScratch deletes the scratch');
});

test('T29(b) every HOST_RUN_PATHS entry at the top of the folder, absent or existing, any letter case, is not writable', async () => {
  const entries = client.HOST_RUN_PATHS.map((e) => ({ name: e.replace(/\/$/, ''), dir: e.endsWith('/') }));
  const upper = (n) => n.toUpperCase();
  // (1) all absent.
  {
    const p = project('t29a');
    const { scratch, req } = setup(p);
    runnerBinary();
    const lines = [];
    for (const { name, dir } of entries) for (const n of [name, upper(name)]) lines.push(dir ? `mkdir '${n}'; printf X > '${n}/f'` : `printf X > '${n}'`);
    lines.push('printf ok > plain.txt');
    const r = await execIn(req(sh(lines.join('\n'))));
    for (const { name } of entries) for (const n of [name, upper(name)]) assert.equal(existsSync(join(p.folder, n)), false, `${n} was created\n${said(r)}`);
    assert.equal(readFileSync(join(p.folder, 'plain.txt'), 'utf8'), 'ok', `a plain file next to them is writable\n${said(r)}`);
    runtime.removeBuilderScratch(scratch);
  }
  // (2) all existing.
  {
    const p = project('t29b');
    for (const { name, dir } of entries) {
      if (dir) { mkdirSync(join(p.folder, name)); writeFileSync(join(p.folder, name, 'keep.txt'), 'orig'); } else writeFileSync(join(p.folder, name), 'orig');
    }
    const { scratch, req } = setup(p);
    runnerBinary();
    const lines = [];
    for (const { name, dir } of entries) for (const n of [name, upper(name)]) lines.push(dir ? `printf X > '${n}/keep.txt'; printf X > '${n}/new.txt'` : `printf X > '${n}'`);
    lines.push('printf ok > plain.txt');
    const r = await execIn(req(sh(lines.join('\n'))));
    for (const { name, dir } of entries) {
      for (const n of [name, upper(name)]) {
        const at = join(p.folder, n);
        if (dir) {
          assert.equal(existsSync(join(at, 'new.txt')), false, `${n}/new.txt was created\n${said(r)}`);
          if (existsSync(join(at, 'keep.txt'))) assert.equal(readFileSync(join(at, 'keep.txt'), 'utf8'), 'orig', `${n}/keep.txt changed`);
        } else if (existsSync(at)) assert.equal(readFileSync(at, 'utf8'), 'orig', `${n} changed\n${said(r)}`);
      }
    }
    assert.equal(readFileSync(join(p.folder, 'plain.txt'), 'utf8'), 'ok', said(r));
    runtime.removeBuilderScratch(scratch);
  }
});

test('T37 scratch: made private under the fake home only; the sweep removes dead and own-instance runs and nothing else', () => {
  built();
  const realCache = join(homedir(), '.cache', 'scarloop-build');
  const listing = () => (existsSync(realCache) ? readdirSync(realCache).sort() : null);
  const realBuilder = join(realCache, 'builder');
  const builderListing = () => (existsSync(realBuilder) ? readdirSync(realBuilder).sort() : null);
  const before = [listing(), builderListing()];
  const homeDir = join(tempBase('t37'), 'home');
  mkdirSync(homeDir);
  const root = join(homeDir, '.cache', 'scarloop-build', 'builder');
  const s = runtime.makeBuilderScratch(homeDir, 'r1');
  assert.equal(s.dir, join(root, 'run-r1'));
  assert.equal(statSync(s.dir).mode & 0o777, 0o700, 'the scratch is mode 0700');
  for (const [k, sub] of [['tmp', 'tmp'], ['home', 'home'], ['npm', 'npm']]) {
    assert.equal(s[k], join(s.dir, sub));
    assert.ok(statSync(s[k]).isDirectory());
  }
  const owner = JSON.parse(readFileSync(join(s.dir, '.owner'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.instance, 'string');
  assert.equal(typeof owner.startedAt, 'number');
  assert.deepEqual([listing(), builderListing()], before, 'the real ~/.cache/scarloop-build was touched');
  runtime.removeBuilderScratch(s);
  assert.equal(existsSync(s.dir), false);

  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.throws(() => process.kill(dead, 0), { code: 'ESRCH' }, 'the exited child is gone');
  assert.doesNotThrow(() => process.kill(process.ppid, 0), 'the parent is alive');
  const plant = (dir, ownerJson) => {
    mkdirSync(dir, { recursive: true });
    if (ownerJson) writeFileSync(join(dir, '.owner'), JSON.stringify(ownerJson));
    writeFileSync(join(dir, 'f.txt'), 'x');
  };
  plant(join(root, 'run-dead'), { pid: dead, instance: 'other', startedAt: 1 });
  plant(join(root, 'run-mine'), { pid: process.ppid, instance: 'INST-1', startedAt: 1 });
  plant(join(root, 'run-live'), { pid: process.ppid, instance: 'other', startedAt: 1 });
  plant(join(root, 'run-noowner'), null);
  const outside = join(homeDir, '.cache', 'scarloop-build', 'run-outside');
  plant(outside, { pid: dead, instance: 'INST-1', startedAt: 1 });
  const removed = runtime.sweepBuilderScratch(homeDir, 'INST-1');
  assert.deepEqual([...removed].sort(), ['run-dead', 'run-mine']);
  assert.equal(existsSync(join(root, 'run-dead')), false);
  assert.equal(existsSync(join(root, 'run-mine')), false);
  assert.ok(existsSync(join(root, 'run-live', 'f.txt')), 'a live other pid\'s folder is kept');
  assert.ok(existsSync(join(root, 'run-noowner', 'f.txt')), 'a folder with no .owner is kept');
  assert.ok(existsSync(join(outside, 'f.txt')), 'a folder outside the builder root is kept');
  assert.deepEqual([listing(), builderListing()], before, 'the real ~/.cache/scarloop-build was touched');
});

/**
 * sweepBuilderScratch(homeDir, instance) in a child process, so a sweep that blocks (opening a FIFO with no writer) fails
 * the test instead of hanging the run: the guard starts once the runtime has loaded. Resolves {ok, removed} or {ok:false, why}.
 */
const RUNTIME_URL = new URL('../dist/runtime.mjs', import.meta.url).href;
function sweepInChild(homeDir, instance, guardMs) {
  return new Promise((done) => {
    const code = "const r = await import(process.argv[1]); process.stdout.write('READY\\n');"
      + " const removed = r.sweepBuilderScratch(process.argv[2], process.argv[3]); process.stdout.write('DONE ' + JSON.stringify(removed) + '\\n');";
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, RUNTIME_URL, homeDir, instance], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let guard = null;
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(load);
      clearTimeout(guard);
      try { p.kill('SIGKILL'); } catch { /* gone */ }
      done({ ...r, stdout: out, stderr: err.slice(0, 2000) });
    };
    const load = setTimeout(() => finish({ ok: false, why: 'the runtime did not load within 60 s' }), 60_000);
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { err += d; });
    p.stdout.on('data', (d) => {
      out += d;
      const m = /DONE (.*)\n/.exec(out);
      if (m) { finish({ ok: true, removed: JSON.parse(m[1]) }); return; }
      if (guard === null && out.includes('READY\n')) {
        guard = setTimeout(() => finish({ ok: false, why: `the sweep did not return within ${guardMs} ms (it opened the .owner FIFO)` }), guardMs);
      }
    });
    p.on('close', (c, sig) => finish({ ok: false, why: `the child ended (${c} ${sig}) before it answered` }));
  });
}

test('m3 sweep: a .owner that is a FIFO is never read: the sweep returns (5 s guard) and keeps the folder', async () => {
  built('sweepBuilderScratch');
  const homeDir = join(tempBase('m3fifo'), 'home');
  const root = join(homeDir, '.cache', 'scarloop-build', 'builder');
  const dir = join(root, 'run-fifo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'f.txt'), 'x');
  execFileSync('mkfifo', [join(dir, '.owner')]);
  assert.ok(lstatSync(join(dir, '.owner')).isFIFO(), 'the .owner is a FIFO');
  const r = await sweepInChild(homeDir, 'INST-M3', 5_000);
  assert.ok(r.ok, `${r.why}\nstderr: ${r.stderr}`);
  assert.deepEqual(r.removed, [], 'nothing removed');
  assert.ok(existsSync(join(dir, 'f.txt')), 'the folder whose .owner is a FIFO is kept');
});

test('m3 sweep: a .owner that is a symlink, or a regular file over 4096 bytes, is never read (kept); a plain dead-pid scratch is still removed', () => {
  built('sweepBuilderScratch');
  const homeDir = join(tempBase('m3own'), 'home');
  const root = join(homeDir, '.cache', 'scarloop-build', 'builder');
  const INST = 'INST-M3';
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.throws(() => process.kill(dead, 0), { code: 'ESRCH' }, 'the exited child is gone');
  const plant = (name, writeOwner) => {
    const d = join(root, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'f.txt'), 'x');
    writeOwner(join(d, '.owner'));
    return d;
  };
  // (b) a symlink to a regular file naming a dead pid AND this instance (either alone would remove a plain .owner).
  const target = join(homeDir, 'owner-target.json');
  mkdirSync(homeDir, { recursive: true }); // the fake home is not made yet (plant makes it later), so make it before the target
  writeFileSync(target, JSON.stringify({ pid: dead, instance: INST, startedAt: 1 }));
  const viaLink = plant('run-link', (o) => symlinkSync(target, o));
  // (c) 70,000 bytes: valid JSON naming a dead pid, padded with spaces.
  const big = plant('run-big', (o) => {
    const j = JSON.stringify({ pid: dead, instance: 'other', startedAt: 1 });
    writeFileSync(o, j + ' '.repeat(70_000 - j.length));
  });
  assert.equal(statSync(join(big, '.owner')).size, 70_000);
  assert.equal(JSON.parse(readFileSync(join(big, '.owner'), 'utf8')).pid, dead, 'the padded .owner is valid JSON');
  // (d) a normal dead-pid scratch.
  const plainDead = plant('run-dead', (o) => writeFileSync(o, JSON.stringify({ pid: dead, instance: 'other', startedAt: 1 })));
  const removed = runtime.sweepBuilderScratch(homeDir, INST);
  assert.deepEqual([...removed].sort(), ['run-dead'], 'only the plain dead-pid scratch is removed');
  assert.ok(existsSync(join(viaLink, 'f.txt')), 'a scratch whose .owner is a symlink is kept');
  assert.ok(existsSync(join(big, 'f.txt')), 'a scratch whose .owner is over 4096 bytes is kept');
  assert.equal(existsSync(plainDead), false, 'a plain dead-pid scratch is removed');
  assert.equal(readFileSync(target, 'utf8').includes(INST), true, 'the link target is untouched');
});

test('T39 the hostRunLink fact: a link at or under a host-run entry, case-folded, any depth; hard links; skips', () => {
  built('pinBuilderRun');
  const at = (tag, build) => {
    const p = project(tag, { folderIsTop: true });
    build(p.folder);
    return pin({ folder: p.folder, homeDir: p.homeDir }).hostRunLink;
  };
  const sym = (path) => ({ path, kind: 'a symbolic link' });
  assert.deepEqual(at('claude', (f) => { writeFileSync(join(f, 'AGENTS.md'), 'a'); symlinkSync('AGENTS.md', join(f, 'CLAUDE.md')); }), sym('CLAUDE.md'));
  assert.deepEqual(at('cargo', (f) => { mkdirSync(join(f, 'x')); symlinkSync('x/', join(f, '.cargo')); }), sym('.cargo'));
  assert.deepEqual(at('husky', (f) => {
    mkdirSync(join(f, 'tools')); writeFileSync(join(f, 'tools', 'hook.sh'), 'echo');
    mkdirSync(join(f, '.husky')); symlinkSync('../tools/hook.sh', join(f, '.husky', 'pre-commit'));
  }), sym('.husky/pre-commit'));
  assert.deepEqual(at('claudedir', (f) => {
    mkdirSync(join(f, 'config')); writeFileSync(join(f, 'config', 'x.json'), '{}');
    mkdirSync(join(f, '.claude')); symlinkSync('../config/x.json', join(f, '.claude', 'settings.json'));
  }), sym('.claude/settings.json'));
  assert.deepEqual(at('lower', (f) => { writeFileSync(join(f, 'AGENTS.md'), 'a'); symlinkSync('AGENTS.md', join(f, 'claude.md')); }), sym('claude.md'));
  assert.deepEqual(at('nested', (f) => {
    mkdirSync(join(f, 'apps', 'x'), { recursive: true }); writeFileSync(join(f, 'apps', 'x', 'y'), 'y');
    symlinkSync('y', join(f, 'apps', 'x', '.npmrc'));
  }), sym('apps/x/.npmrc'));
  assert.deepEqual(at('hard', (f) => {
    mkdirSync(join(f, 'apps', 'x'), { recursive: true }); writeFileSync(join(f, 'apps', 'x', 'CLAUDE.md'), 'c');
    linkSync(join(f, 'apps', 'x', 'CLAUDE.md'), join(f, 'notes.md'));
  }), { path: 'apps/x/CLAUDE.md', kind: 'hard-linked' });
  assert.equal(at('clean', (f) => {
    writeFileSync(join(f, 'CLAUDE.md'), 'c'); mkdirSync(join(f, '.claude')); writeFileSync(join(f, '.claude', 'settings.json'), '{}');
    writeFileSync(join(f, 'README.md'), 'r'); symlinkSync('README.md', join(f, 'readme-link.md'));
  }), null, 'plain files, and a link outside any host-run entry');
  assert.equal(at('skips', (f) => {
    writeFileSync(join(f, 'AGENTS.md'), 'a');
    mkdirSync(join(f, 'node_modules', 'pkg'), { recursive: true }); symlinkSync('../../AGENTS.md', join(f, 'node_modules', 'pkg', 'CLAUDE.md'));
    symlinkSync('../AGENTS.md', join(f, '.git', 'CLAUDE.md'));
    mkdirSync(join(f, 'target')); symlinkSync('../AGENTS.md', join(f, 'target', '.npmrc'));
  }), null, 'node_modules, .git and target are not walked');
});

test('hostRunTouched names package files, configs, lock files, scripts/ and .github/ at any depth, case-folded', () => {
  built('hostRunTouched');
  const yes = ['package.json', 'apps/x/package.json', 'PACKAGE.JSON', 'vitest.config.ts', 'libs/a/vitest.config.mjs', 'next.config.mjs', 'eslint.config.js',
    'Makefile', 'sub/MAKEFILE', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'crates/c/Cargo.lock',
    'scripts/build.sh', 'tools/scripts/x.mjs', '.github/workflows/ci.yml', 'a/.GITHUB/x.yml'];
  const no = ['src/index.ts', 'README.md', 'package.json.bak', 'src/scripts.ts', 'mygithub/x.yml', 'config.ts', 'docs/makefile.md', 'lock.json', 'Cargo.toml'];
  for (const f of yes) assert.deepEqual(runtime.hostRunTouched([f]), [f], `${f} should be named`);
  for (const f of no) assert.deepEqual(runtime.hostRunTouched([f]), [], `${f} should not be named`);
  assert.deepEqual(runtime.hostRunTouched([...no, ...yes, ...yes]), [...new Set(yes)].sort(), 'sorted, unique, only the matches');
});

test('request shape: grants, denies from the parameters, no network, exact limits, never the real home', () => {
  const p = project('shape');
  const scarloopHome = join(p.b, 'qh');
  mkdirSync(join(p.top, 'apps', 'x'), { recursive: true });
  writeFileSync(join(p.top, 'apps', 'x', 'id_rsa'), 'k');
  const { run, scratch, req } = setup(p, { scarloopHome });
  assert.equal(run.folder, p.folder);
  assert.equal(run.top, p.top);
  assert.equal(run.homeDir, p.homeDir);
  const exec = ['/bin/sh', '-c', 'true'];
  const r = req(exec);
  assert.deepEqual(r.command, exec);
  assert.equal(r.cwd, p.folder);
  // allow_read: exactly runnerRequest's for a plain (non-worktree) project with the same linked roots.
  const plain = runtime.runnerRequest(p.folder, exec);
  assert.equal(r.allow_read[0], p.top);
  assert.deepEqual([...r.allow_read].sort(), [...plain.allow_read].sort(), 'top, toolchain, node prefix, pinned linked roots');
  assert.deepEqual(r.allow_write, [p.folder, scratch.dir]);
  assert.equal(r.network, false);
  assert.ok(r.unix_sockets === undefined || (Array.isArray(r.unix_sockets) && r.unix_sockets.length === 0));
  assert.equal(r.protect_secrets, true);
  assert.equal(r.allow_git_writes, undefined);
  assert.deepEqual(r.limits, { wall_ms: 180000, cpu_s: 600, memory_bytes: 2147483648, stdout_bytes: 524288, stderr_bytes: 524288 });
  const want = [
    ...client.HOST_RUN_PATHS.map((e) => join(p.folder, e.replace(/\/$/, ''))),
    join(p.top, '.scarloop'), join(p.homeDir, '.scarloop'), scarloopHome,
    join(p.homeDir, '.ssh'), join(p.homeDir, 'Library', 'Keychains'), join(p.homeDir, '.aws'), join(p.homeDir, '.config'),
    join(p.top, 'apps', 'x', 'id_rsa'),
  ];
  for (const d of want) assert.ok(r.deny_paths.includes(d), `deny_paths lacks ${d}`);
  for (const d of r.deny_paths) assert.ok(d.startsWith('/'), `deny_paths entry not absolute: ${d}`);
  assert.ok(!r.deny_paths.includes(join(homedir(), '.scarloop')), 'the real ~/.scarloop came from the process home, not the parameter');
  // Never the real home, except the toolchain and node roots runnerRequest itself grants (e.g. ~/.cargo/bin, an nvm node).
  const exempt = new Set(plain.allow_read.filter((d) => d !== p.top));
  const home = homedir();
  // env.PATH is skipped: by design it puts the node binary's folder first (so a child like npm finds `node`), and when
  // node lives under the real home that value is e.g. /Users/x/.local/bin:/usr/bin:/bin. T28 checks PATH exactly.
  // Every other string (every other env value, every allow_*, deny_paths, the command, cwd) is still checked.
  // The node install prefix is also exempt: since m4 the request names paths derived from it (deny_paths holds
  // <prefix>/etc/npmrc, allow_read holds <prefix>), and that prefix may sit under the real home (e.g. ~/.hermes/node).
  const nodePrefix = dirname(dirname(realpathSync(runtime.programOnPath('node'))));
  const underNodePrefix = (s) => s === nodePrefix || s.startsWith(`${nodePrefix}/`);
  for (const s of strings({ ...r, env: { ...r.env, PATH: undefined } })) {
    if (s.startsWith(p.b)) continue;
    assert.ok(!s.includes(join('.cache', 'scarloop-build')), `the request names a build cache outside the temp folders: ${s}`);
    if (s === home || s.startsWith(`${home}/`)) assert.ok(exempt.has(s) || underNodePrefix(s), `the request names the real home: ${s}`);
  }
  runtime.removeBuilderScratch(scratch);
});
