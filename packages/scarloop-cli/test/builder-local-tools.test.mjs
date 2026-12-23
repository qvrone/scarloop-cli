import './temp-root.mjs';
// The builder judge rows for local tools and sed. Written BEFORE the code: every test asserts the new names exist
// first, so on today's code each one fails by assertion.
//   T20       resolution and exec: a local tool is found in node_modules/.bin from the command's folder up to the project
//             top; the linked-root layout runs only with the pinned root; not installed; npx stays refused.
//   T21       planted links: outside link, .sh, '#!/bin/sh', regular-file shim, .ts, a chain that ends outside, a folder,
//             a dangling link, a script with no shebang: all refused.
//   T22       vitest and tsc argument rows, every spelling; --configLoader runner inserted exactly once; version words.
//   T23       the direct exec: [abs node, REAL script, ...args], never the .bin path, no shell for a single command; a
//             chained line keeps bash with the real script; tsc (extensionless node shebang), eslint (.js), prettier (.cjs).
//   T20b      cargo / rustc / tsx words for builders; npm test, npm run, node, grep unchanged under the builder.
//   T20b-reg  without opts.builder every verdict is today's (typed).
//   T40       local_sed_range: accepted shapes, exec, readOnly; refused shapes with their words.
//   LIST      BUILDER_LOCAL_TOOLS.
//   C8        the design's D3 sentence "What already passes stays:" no longer names cargo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A namespace import: today's bundle has no BUILDER_LOCAL_TOOLS, and a named import would fail the whole file at load.
const runtime = await import('../dist/runtime.mjs');
const judgeShell = (...a) => runtime.judgeShell(...a);

const real = (p) => realpathSync.native(p);
const tempDir = (tag) => real(mkdtempSync(join(tmpdir(), tag)));
/** Backticks are formatting, not words: compared without them on both sides. */
const plain = (s) => String(s ?? '').replace(/`/g, '');
const BUILDER = (pinnedRoots = []) => ({ builder: { pinnedRoots } });

/** The new API must exist before anything else is asserted (today: it does not, so every test is red here). */
function requireApi() {
  assert.equal(typeof runtime.judgeShell, 'function', 'runtime.judgeShell is exported');
  assert.ok(Array.isArray(runtime.BUILDER_LOCAL_TOOLS), 'runtime.BUILDER_LOCAL_TOOLS is not exported yet');
}

function hasWords(v, ...parts) {
  for (const p of parts) assert.ok(plain(v.why).includes(plain(p)), `why ${JSON.stringify(v.why)} should contain ${JSON.stringify(p)}`);
}
function refused(v, label, ...parts) {
  assert.equal(v.run, false, `${label}: must be refused, got ${JSON.stringify(v)}`);
  assert.equal(v.exec, undefined, `${label}: a refused command carries no exec`);
  hasWords(v, ...parts);
}

/** The judge's own PATH lookup, mirrored (PATH, then ~/.cargo/bin). */
function onPathLocal(name) {
  for (const dir of [...(process.env.PATH ?? '/usr/bin:/bin').split(':'), join(homedir(), '.cargo', 'bin')]) {
    const full = join(dir, name);
    try { if (statSync(full).isFile()) return full; } catch { /* next */ }
  }
  return null;
}
const nodeOnPath = () => (typeof runtime.programOnPath === 'function' ? runtime.programOnPath('node') : onPathLocal('node'));
function assertNode(x) {
  assert.ok(typeof x === 'string' && isAbsolute(x), `the program is an absolute node, got ${x}`);
  assert.equal(basename(x), 'node');
  const want = nodeOnPath();
  if (want) assert.ok(x === want || x === real(want), `exec[0] ${x} is the node the judge finds on PATH (${want})`);
}

// ---- fixtures -------------------------------------------------------------------------------------------------------
function writeFile(p, body, mode) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
  if (mode) chmodSync(p, mode);
}
function link(target, at) {
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
}
/** A node_modules with vitest (.mjs), typescript's bin/tsc (extensionless node shebang), eslint (.js), prettier (.cjs). */
function installTools(nm, { vitestVersion = '4.1.10', tag = 'top' } = {}) {
  writeFile(join(nm, 'vitest', 'package.json'), JSON.stringify(vitestVersion === null ? { name: 'vitest' } : { name: 'vitest', version: vitestVersion }));
  writeFile(join(nm, 'vitest', 'vitest.mjs'), `#!/usr/bin/env node\n// ${tag}\nimport './dist/cli.js';\n`, 0o755);
  link('../vitest/vitest.mjs', join(nm, '.bin', 'vitest'));
  writeFile(join(nm, 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '5.9.3' }));
  writeFile(join(nm, 'typescript', 'bin', 'tsc'), "#!/usr/bin/env node\nrequire('../lib/tsc.js')\n", 0o755);
  link('../typescript/bin/tsc', join(nm, '.bin', 'tsc'));
  writeFile(join(nm, 'eslint', 'package.json'), JSON.stringify({ name: 'eslint', version: '9.0.0' }));
  writeFile(join(nm, 'eslint', 'bin', 'eslint.js'), "#!/usr/bin/env node\nrequire('../lib/cli.js')\n", 0o755);
  link('../eslint/bin/eslint.js', join(nm, '.bin', 'eslint'));
  writeFile(join(nm, 'prettier', 'package.json'), JSON.stringify({ name: 'prettier', version: '3.3.0' }));
  writeFile(join(nm, 'prettier', 'bin', 'prettier.cjs'), "#!/usr/bin/env node\nrequire('../index.cjs')\n", 0o755);
  link('../prettier/bin/prettier.cjs', join(nm, '.bin', 'prettier'));
}
const LINES = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
/** A project top (a real path, not in git): package.json, f.txt, f.js, src/, sub/, sub2/; tools installed unless install:false. */
function project({ install = true, vitestVersion } = {}) {
  const top = tempDir('a56b-top-');
  writeFile(join(top, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node --test', build: 'node f.js' } }));
  writeFile(join(top, 'f.txt'), LINES);
  writeFile(join(top, 'g.txt'), LINES);
  writeFile(join(top, 'f.js'), 'console.log(1)\n');
  writeFile(join(top, 'src', 'a.test.ts'), 'export {}\n');
  mkdirSync(join(top, 'sub'), { recursive: true });
  mkdirSync(join(top, 'sub2'), { recursive: true });
  if (install) installTools(join(top, 'node_modules'), { vitestVersion });
  return top;
}
const binOf = (top, tool) => join(top, 'node_modules', '.bin', tool);
const NOT_INSTALLED = (tool) => `${tool} is not installed in this folder; the coordinator prepares dependencies`;

/** A vitest exec: [node, script, <sub>, --configLoader, runner, ...rest], direct (no shell). */
function assertVitestExec(v, script, sub, rest, label = '') {
  assert.equal(v.run, true, `${label}: should run, got ${JSON.stringify(v)}`);
  assert.ok(Array.isArray(v.exec), `${label}: has an exec`);
  assertNode(v.exec[0]);
  assert.equal(v.exec[1], script, `${label}: exec[1] is the real script`);
  assert.deepEqual(v.exec.slice(2), [sub, '--configLoader', 'runner', ...rest], `${label}: argv`);
  assert.equal(v.exec.filter((x) => /^--config-?loader/i.test(x)).length, 1, `${label}: exactly one --configLoader`);
}

test('T20 resolution: vitest found in node_modules/.bin runs as node <real script> with --configLoader runner', () => {
  requireApi();
  const top = project();
  const script = real(binOf(top, 'vitest'));
  assert.equal(script, join(top, 'node_modules', 'vitest', 'vitest.mjs'));
  assertVitestExec(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), script, 'run', ['f'], 'args form');
  assertVitestExec(judgeShell(top, { command: 'vitest run f' }, BUILDER()), script, 'run', ['f'], 'line form');
});

test('T20 resolution from the command folder up: a cd folder with its own node_modules wins; one without uses the top', () => {
  requireApi();
  const top = project();
  installTools(join(top, 'sub', 'node_modules'), { tag: 'sub' });
  const subScript = real(join(top, 'sub', 'node_modules', '.bin', 'vitest'));
  const topScript = real(binOf(top, 'vitest'));
  assert.notEqual(subScript, topScript);
  const a = judgeShell(top, { command: 'cd sub && vitest run f' }, BUILDER());
  assert.equal(a.run, true, JSON.stringify(a));
  assert.equal(a.exec[0], '/bin/bash');
  const sa = a.exec[a.exec.length - 1];
  assert.ok(sa.includes(subScript), `script uses the sub folder's vitest: ${sa}`);
  assert.ok(!sa.includes(topScript), 'not the top one');
  const b = judgeShell(top, { command: 'cd sub2 && vitest run f' }, BUILDER());
  assert.equal(b.run, true, JSON.stringify(b));
  assert.ok(b.exec[b.exec.length - 1].includes(topScript), 'sub2 has none: the top one is found');
});

test('T20 the linked-root layout: accepted only with the pinned root; with pinnedRoots [] it resolves outside', () => {
  requireApi();
  const deps = tempDir('a56b-deps-');
  installTools(join(deps, 'node_modules'));
  const top = project({ install: false });
  symlinkSync(join(deps, 'node_modules'), join(top, 'node_modules'));
  const pinned = real(join(deps, 'node_modules'));
  const script = real(binOf(top, 'vitest'));
  assert.equal(script, join(pinned, 'vitest', 'vitest.mjs'));
  assertVitestExec(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER([pinned])), script, 'run', ['f'], 'pinned, args');
  assertVitestExec(judgeShell(top, { command: 'vitest run f' }, BUILDER([pinned])), script, 'run', ['f'], 'pinned, line');
  refused(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER([])), 'not pinned, args', 'resolves outside', 'vitest');
  refused(judgeShell(top, { command: 'vitest run f' }, BUILDER([])), 'not pinned, line', 'resolves outside', 'vitest');
  // Another pinned root does not cover this one.
  const elsewhere = tempDir('a56b-else-');
  refused(judgeShell(top, { command: 'vitest run f' }, BUILDER([elsewhere])), 'other pinned root', 'resolves outside', 'vitest');
});

test('T20 not installed: no node_modules, and a node_modules above the project top is never used', () => {
  requireApi();
  const top = project({ install: false });
  for (const tool of ['vitest', 'tsc', 'eslint', 'prettier']) {
    const args = tool === 'vitest' ? ['run', 'f'] : ['src'];
    refused(judgeShell(top, { command: tool, args }, BUILDER()), `${tool} args`, NOT_INSTALLED(tool));
    refused(judgeShell(top, { command: [tool, ...args].join(' ') }, BUILDER()), `${tool} line`, NOT_INSTALLED(tool));
  }
  // Above the top: outer/node_modules/.bin/vitest exists, the project is outer/inner.
  const outer = tempDir('a56b-outer-');
  installTools(join(outer, 'node_modules'));
  const inner = join(outer, 'inner');
  mkdirSync(inner);
  writeFile(join(inner, 'package.json'), '{}');
  refused(judgeShell(inner, { command: 'vitest run f' }, BUILDER()), 'above the top', NOT_INSTALLED('vitest'));
});

test('T20 npx vitest run f stays refused for builders', () => {
  requireApi();
  const top = project();
  const v = judgeShell(top, { command: 'npx vitest run f' }, BUILDER());
  assert.equal(v.run, false, JSON.stringify(v));
  assert.equal(v.exec, undefined);
  const w = judgeShell(top, { command: 'npx', args: ['vitest', 'run', 'f'] }, BUILDER());
  assert.equal(w.run, false, JSON.stringify(w));
});

/** A project with vitest's package.json (a good version) and a .bin/vitest made by `plant`. */
function planted(plant) {
  const top = project({ install: false });
  const nm = join(top, 'node_modules');
  writeFile(join(nm, 'vitest', 'package.json'), JSON.stringify({ name: 'vitest', version: '4.1.10' }));
  mkdirSync(join(nm, '.bin'), { recursive: true });
  plant(nm, join(nm, '.bin', 'vitest'));
  return top;
}
const bothForms = (top, label, ...words) => {
  refused(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), `${label} (args)`, ...words);
  refused(judgeShell(top, { command: 'vitest run f' }, BUILDER()), `${label} (line)`, ...words);
};

test('T21 a .bin link to a node file outside the project and the pinned roots is refused (resolves outside)', () => {
  requireApi();
  const outside = tempDir('a56b-out-');
  writeFile(join(outside, 'vitest.mjs'), '#!/usr/bin/env node\n', 0o755);
  const top = planted((nm, at) => symlinkSync(join(outside, 'vitest.mjs'), at));
  bothForms(top, 'outside link', 'resolves outside', 'vitest');
  // A pinned root that does not hold it changes nothing.
  refused(judgeShell(top, { command: 'vitest run f' }, BUILDER([real(join(top, 'node_modules'))])), 'outside, other pin', 'resolves outside', 'vitest');
});

test('T21 a link chain that ends outside is refused (resolves outside)', () => {
  requireApi();
  const outside = tempDir('a56b-out-');
  writeFile(join(outside, 'real.mjs'), '#!/usr/bin/env node\n', 0o755);
  const top = planted((nm, at) => {
    symlinkSync(join(outside, 'real.mjs'), join(nm, 'vitest', 'vitest.mjs'));
    symlinkSync('../vitest/vitest.mjs', at);
  });
  bothForms(top, 'chain to outside', 'resolves outside', 'vitest');
});

test('T21 shims that are not a link to a node script are refused as not installed', () => {
  requireApi();
  const cases = {
    'a link to a .sh file': (nm, at) => { writeFile(join(nm, 'vitest', 'vitest.sh'), '#!/usr/bin/env node\n', 0o755); symlinkSync('../vitest/vitest.sh', at); },
    "a '#!/bin/sh' script": (nm, at) => { writeFile(join(nm, 'vitest', 'vitest'), '#!/bin/sh\nexec node "$0.mjs" "$@"\n', 0o755); symlinkSync('../vitest/vitest', at); },
    'a regular-file shim': (nm, at) => { writeFile(join(nm, 'vitest', 'vitest.mjs'), '#!/usr/bin/env node\n', 0o755); writeFile(at, '#!/usr/bin/env node\nimport "../vitest/vitest.mjs";\n', 0o755); },
    'a link to a .ts file': (nm, at) => { writeFile(join(nm, 'vitest', 'vitest.ts'), '#!/usr/bin/env node\n', 0o755); symlinkSync('../vitest/vitest.ts', at); },
    'a link to a folder': (nm, at) => { mkdirSync(join(nm, 'vitest', 'bin.mjs'), { recursive: true }); symlinkSync('../vitest/bin.mjs', at); },
    'a dangling link': (nm, at) => { symlinkSync('../vitest/missing.mjs', at); },
    'an extensionless file with no shebang': (nm, at) => { writeFile(join(nm, 'vitest', 'vitest'), 'console.log(1)\n', 0o755); symlinkSync('../vitest/vitest', at); },
  };
  for (const [label, plant] of Object.entries(cases)) bothForms(planted(plant), label, NOT_INSTALLED('vitest'));
});

test('T22 vitest needs run, list, bench or typecheck first', () => {
  requireApi();
  const top = project();
  const script = real(binOf(top, 'vitest'));
  for (const sub of ['run', 'list', 'bench', 'typecheck']) {
    assertVitestExec(judgeShell(top, { command: 'vitest', args: [sub, 'src/a.test.ts'] }, BUILDER()), script, sub, ['src/a.test.ts'], sub);
  }
  for (const args of [[], ['src/a.test.ts'], ['watch', 'f'], ['dev'], ['related', 'f']]) {
    refused(judgeShell(top, { command: 'vitest', args }, BUILDER()), `vitest ${args.join(' ')}`, 'use `vitest run <files>`; a watcher never ends');
  }
  refused(judgeShell(top, { command: 'vitest' }, BUILDER()), 'line: vitest', 'use `vitest run <files>`; a watcher never ends');
  refused(judgeShell(top, { command: 'vitest src/a.test.ts' }, BUILDER()), 'line: vitest file', 'use `vitest run <files>`; a watcher never ends');
});

test('T22 vitest refused flags, every spelling, each with its own words', () => {
  requireApi();
  const top = project();
  const rows = [
    // changed: git is not in the sandbox; "No test files found" with exit 0 would be a false green.
    [['run', '--changed'], ['--changed', 'git']],
    [['run', '--changed=HEAD~1'], ['--changed', 'git']],
    [['run', 'f', '--changed', 'HEAD~1'], ['--changed', 'git']],
    // passWithNoTests: both spellings, any case, with a value.
    [['run', '--passWithNoTests', 'f'], ['--passWithNoTests', 'No test files']],
    [['run', '--pass-with-no-tests', 'f'], ['--passWithNoTests', 'No test files']],
    [['run', 'f', '--passwithnotests'], ['--passWithNoTests', 'No test files']],
    [['run', '--passWithNoTests=true', 'f'], ['--passWithNoTests', 'No test files']],
    // the watch family
    [['run', '-w', 'f'], ['-w', 'never ends']],
    [['run', '--watch', 'f'], ['--watch', 'never ends']],
    [['run', '--ui'], ['--ui', 'never ends']],
    [['run', '--api'], ['--api', 'never ends']],
    [['run', '--api=51204'], ['--api', 'never ends']],
    [['run', '--api.port=3'], ['--api', 'never ends']],
    [['run', '--browser'], ['--browser', 'never ends']],
    [['run', '--browser.enabled'], ['--browser', 'never ends']],
    [['run', '--browser=chromium', 'f'], ['--browser', 'never ends']],
    // inspect listens
    [['run', '--inspect'], ['--inspect', 'listens']],
    [['run', '--inspect-brk', 'f'], ['--inspect', 'listens']],
    [['run', '--inspect=127.0.0.1:9229'], ['--inspect', 'listens']],
  ];
  for (const [args, words] of rows) {
    refused(judgeShell(top, { command: 'vitest', args }, BUILDER()), `vitest ${args.join(' ')}`, ...words);
  }
  // The line form reaches the same rows.
  refused(judgeShell(top, { command: 'vitest run --changed=HEAD~1' }, BUILDER()), 'line --changed', '--changed', 'git');
  refused(judgeShell(top, { command: 'vitest run --pass-with-no-tests f' }, BUILDER()), 'line pass', '--passWithNoTests', 'No test files');
  refused(judgeShell(top, { command: 'vitest run --watch f' }, BUILDER()), 'line watch', '--watch', 'never ends');
  refused(judgeShell(top, { command: 'cd sub && vitest run --inspect-brk f' }, BUILDER()), 'chained inspect', 'listens');

  // A combined short-flag group (one dash, two or more letters, no '=') holding a lower-case w is read by vitest as
  // watch: refused with 'never ends' and the token as typed, in args form and in line form.
  const script = real(binOf(top, 'vitest'));
  const watchGroups = [
    [['run', '-uw', 'f'], '-uw'],
    [['run', '-wu', 'f'], '-wu'],
    [['run', 'f', '-tw', 'foo'], '-tw'],
    [['run', '-ww', 'f'], '-ww'],
    [['run', '-cw', 'f'], '-cw'],
    [['run', '-w', 'f'], '-w'],
    // m7: the rule is any token with ONE dash (not '--') whose part before the first '=' holds a lower-case w: a value
    // after '=', a digit, '_' or a second '-' inside the group does not hide the w.
    [['run', '-uw=1', 'f'], '-uw=1'],
    [['run', '-uw=true', 'a'], '-uw=true'],
    [['run', '-u1w', 'f'], '-u1w'],
    [['run', '-_w', 'f'], '-_w'],
    [['run', '-u-w', 'f'], '-u-w'],
  ];
  for (const [args, token] of watchGroups) {
    refused(judgeShell(top, { command: 'vitest', args }, BUILDER()), `M1 args vitest ${args.join(' ')}`, token, 'never ends');
    refused(judgeShell(top, { command: ['vitest', ...args].join(' ') }, BUILDER()), `M1 line vitest ${args.join(' ')}`, token, 'never ends');
  }
  // A group without a lower-case w, an upper-case -W and a lone '-' are not a watch: they run with the arguments unchanged.
  const notWatch = [
    ['-u', 'f'],
    ['f', '-ut', 'foo'],
    ['f', '-t', 'foo'],
    ['-c', 'vitest.config.ts', 'f'],
    ['-r', '.', 'f'],
    ['f', '-W'],
    ['f', '-'],
    // m7: the w of -x=w is after the '=' (a value, not a flag letter).
    ['f', '-x=w'],
  ];
  for (const rest of notWatch) {
    const args = ['run', ...rest];
    assertVitestExec(judgeShell(top, { command: 'vitest', args }, BUILDER()), script, 'run', rest, `M1 args vitest ${args.join(' ')}`);
    assertVitestExec(judgeShell(top, { command: ['vitest', ...args].join(' ') }, BUILDER()), script, 'run', rest, `M1 line vitest ${args.join(' ')}`);
  }
});

test('T22 configLoader: any value but runner, in any spelling or after a runner one, is refused', () => {
  requireApi();
  const top = project();
  const rows = [
    ['run', '--configLoader', 'bundle', 'f'],
    ['run', '--configLoader=bundle', 'f'],
    ['run', '--config-loader', 'bundle', 'f'],
    ['run', '--config-loader=bundle', 'f'],
    ['run', '--configLoader', 'native', 'f'],
    ['run', '--configloader=native', 'f'],
    ['run', '--configLoader', 'runner', 'f', '--configLoader', 'bundle'],
    ['run', '--config-loader=runner', '--configLoader=native', 'f'],
    ['run', 'f', '--configLoader=runner', '--config-loader', 'bundle'],
  ];
  for (const args of rows) refused(judgeShell(top, { command: 'vitest', args }, BUILDER()), `vitest ${args.join(' ')}`, 'configLoader', 'runner');
  refused(judgeShell(top, { command: 'vitest run --config-loader=bundle f' }, BUILDER()), 'line kebab=bundle', 'configLoader', 'runner');
});

test('T22 configLoader runner given or not: exactly one --configLoader runner right after the subcommand, the rest in order', () => {
  requireApi();
  const top = project();
  const script = real(binOf(top, 'vitest'));
  const rows = [
    [['run', 'f', '--reporter', 'dot'], ['f', '--reporter', 'dot']],
    [['run', 'f', '--configLoader', 'runner', 'g'], ['f', 'g']],
    [['run', '--configLoader=runner', 'f'], ['f']],
    [['run', '--config-loader', 'runner', 'f'], ['f']],
    [['run', '--config-loader=runner', 'f', '-t', 'name'], ['f', '-t', 'name']],
    [['run', '--configloader', 'runner', 'f'], ['f']],
    [['run', '--configLoader', 'runner', 'f', '--config-loader=runner'], ['f']],
    [['run', 'b.test.ts', 'a.test.ts', '--configLoader=runner', '--bail', '1'], ['b.test.ts', 'a.test.ts', '--bail', '1']],
  ];
  for (const [args, rest] of rows) {
    assertVitestExec(judgeShell(top, { command: 'vitest', args }, BUILDER()), script, 'run', rest, `vitest ${args.join(' ')}`);
  }
  assertVitestExec(judgeShell(top, { command: 'vitest run f --configLoader runner' }, BUILDER()), script, 'run', ['f'], 'line runner');
  assertVitestExec(judgeShell(top, { command: "vitest list 'src/a.test.ts'" }, BUILDER()), script, 'list', ['src/a.test.ts'], 'line list');
});

test('T22 vitest version: >= 3.1.0 runs; 3.0.x, 2.x, a non-numeric or no readable version is refused with the version words', () => {
  requireApi();
  const old = project({ vitestVersion: '2.1.0' });
  refused(judgeShell(old, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), '2.1.0', 'vitest 2.1.0 has no --configLoader; the coordinator runs this check');
  refused(judgeShell(old, { command: 'vitest run f' }, BUILDER()), '2.1.0 line', 'vitest 2.1.0 has no --configLoader; the coordinator runs this check');
  const unknownWords = 'vitest <unknown> has no --configLoader; the coordinator runs this check';
  const noVersion = project({ vitestVersion: null });
  refused(judgeShell(noVersion, { command: 'vitest run f' }, BUILDER()), 'no version field', unknownWords);
  const noPkg = project();
  writeFileSync(join(noPkg, 'node_modules', 'vitest', 'package.json'), 'not json');
  refused(judgeShell(noPkg, { command: 'vitest run f' }, BUILDER()), 'unreadable package.json', unknownWords);
  // m1 (fix round): --configLoader exists from vitest 3.1.0. Below it, refused naming the version.
  for (const version of ['3.0.0', '3.0.9', '3.0.0-beta.1', '2.9.9']) {
    const top = project({ vitestVersion: version });
    const words = `vitest ${version} has no --configLoader; the coordinator runs this check`;
    refused(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), `${version} args`, words);
    refused(judgeShell(top, { command: 'vitest run f' }, BUILDER()), `${version} line`, words);
  }
  // From 3.1.0 up (parts compared as numbers: 10 after 3, 4.1.10 after 4.1.9), a pre-release of 3.1.0 included.
  for (const version of ['3.1.0', '3.1.1', '3.2.0', '4.0.0', '4.1.10', '10.0.0', '3.1.0-beta.1']) {
    const top = project({ vitestVersion: version });
    const script = real(binOf(top, 'vitest'));
    assertVitestExec(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), script, 'run', ['f'], `${version} args`);
    assertVitestExec(judgeShell(top, { command: 'vitest run f' }, BUILDER()), script, 'run', ['f'], `${version} line`);
  }
  // Not a plain version: refused.
  for (const version of ['v4.0.0', 'latest', '']) {
    const top = project({ vitestVersion: version });
    refused(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), `${JSON.stringify(version)} args`, 'has no --configLoader; the coordinator runs this check');
    refused(judgeShell(top, { command: 'vitest run f' }, BUILDER()), `${JSON.stringify(version)} line`, 'has no --configLoader; the coordinator runs this check');
  }
  refused(judgeShell(noVersion, { command: 'vitest', args: ['run', 'f'] }, BUILDER()), 'no version field, args', unknownWords);
  // The package.json one folder up from the script (vitest/bin/vitest.mjs -> vitest/package.json).
  const up = planted((nm, at) => { writeFile(join(nm, 'vitest', 'bin', 'vitest.mjs'), '#!/usr/bin/env node\n', 0o755); symlinkSync('../vitest/bin/vitest.mjs', at); });
  assertVitestExec(judgeShell(up, { command: 'vitest run f' }, BUILDER()), real(binOf(up, 'vitest')), 'run', ['f'], 'package.json in the parent');
  const upOld = planted((nm, at) => {
    writeFileSync(join(nm, 'vitest', 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.0' }));
    writeFile(join(nm, 'vitest', 'bin', 'vitest.mjs'), '#!/usr/bin/env node\n', 0o755);
    symlinkSync('../vitest/bin/vitest.mjs', at);
  });
  refused(judgeShell(upOld, { command: 'vitest run f' }, BUILDER()), 'parent 2.1.0', 'vitest 2.1.0 has no --configLoader; the coordinator runs this check');
});

test('T22 tsc: --watch, -w, --watch=true never end; other arguments run as given', () => {
  requireApi();
  const top = project();
  for (const args of [['--watch'], ['-w'], ['--watch=true'], ['-p', '.', '--watch'], ['--noEmit', '-w']]) {
    refused(judgeShell(top, { command: 'tsc', args }, BUILDER()), `tsc ${args.join(' ')}`, 'never ends');
  }
  refused(judgeShell(top, { command: 'tsc --noEmit --watch' }, BUILDER()), 'line tsc --watch', 'never ends');
  const v = judgeShell(top, { command: 'tsc', args: ['--noEmit', '-p', '.'] }, BUILDER());
  assert.equal(v.run, true, JSON.stringify(v));
  assert.deepEqual(v.exec.slice(2), ['--noEmit', '-p', '.']);
});

test('T23 the direct exec: absolute node, then the REAL script, never the .bin path, no shell (args and single-command line)', () => {
  requireApi();
  const top = project();
  const shim = binOf(top, 'vitest');
  const script = real(shim);
  assert.notEqual(script, shim);
  for (const [label, a] of [['args', { command: 'vitest', args: ['run', 'f'] }], ['line', { command: 'vitest run f' }]]) {
    const v = judgeShell(top, a, BUILDER());
    assert.equal(v.run, true, `${label}: ${JSON.stringify(v)}`);
    assertNode(v.exec[0]);
    assert.equal(v.exec[1], script, `${label}: the real script`);
    assert.ok(!v.exec.includes(shim), `${label}: never the .bin path`);
    assert.ok(!v.exec.some((x) => x.includes('/.bin/')), `${label}: nothing under .bin`);
    assert.ok(!v.exec.includes('/bin/bash') && !v.exec.includes('-c'), `${label}: no shell`);
  }
});

test('T23 a chained or piped line keeps bash, and its script runs node with the real script, never the .bin shim', () => {
  requireApi();
  const top = project();
  const script = real(binOf(top, 'vitest'));
  const node = nodeOnPath();
  for (const line of ['cd sub && vitest run f', 'vitest run f | tail -n 5']) {
    const v = judgeShell(top, { command: line }, BUILDER());
    assert.equal(v.run, true, `${line}: ${JSON.stringify(v)}`);
    assert.deepEqual(v.exec.slice(0, 4), ['/bin/bash', '-o', 'pipefail', '-c'], line);
    const s = v.exec[4];
    assert.ok(s.includes(script), `${line}: script names the real script: ${s}`);
    assert.ok(!s.includes('/.bin/'), `${line}: never the .bin shim: ${s}`);
    assert.ok(node && (s.includes(node) || s.includes(real(node))), `${line}: script runs the absolute node: ${s}`);
    assert.ok(s.includes('runner'), `${line}: --configLoader runner is in the script`);
  }
});

test('T23 tsc (extensionless node shebang), eslint (.js) and prettier (.cjs) run as node <real script> <args>', () => {
  requireApi();
  const top = project();
  const rows = [
    ['tsc', ['--noEmit', '-p', '.'], join(top, 'node_modules', 'typescript', 'bin', 'tsc')],
    ['eslint', ['src', '--max-warnings', '0'], join(top, 'node_modules', 'eslint', 'bin', 'eslint.js')],
    ['prettier', ['--check', 'src'], join(top, 'node_modules', 'prettier', 'bin', 'prettier.cjs')],
  ];
  for (const [tool, args, script] of rows) {
    assert.equal(real(binOf(top, tool)), script);
    for (const [label, a] of [['args', { command: tool, args }], ['line', { command: [tool, ...args].join(' ') }]]) {
      const v = judgeShell(top, a, BUILDER());
      assert.equal(v.run, true, `${tool} ${label}: ${JSON.stringify(v)}`);
      assertNode(v.exec[0]);
      assert.equal(v.exec[1], script, `${tool} ${label}: the real script`);
      assert.deepEqual(v.exec.slice(2), args, `${tool} ${label}: arguments as given`);
    }
  }
});

test('T23 m3 an extensionless script runs only when its shebang interpreter is node (basename node, or env then node)', () => {
  requireApi();
  /** A project whose typescript/bin/tsc (no extension, .bin/tsc links to it) starts with `first`. */
  const withTsc = (first) => {
    const top = project();
    writeFile(join(top, 'node_modules', 'typescript', 'bin', 'tsc'), `${first}\nrequire('../lib/tsc.js')\n`, 0o755);
    return top;
  };
  const accepted = ['#!/usr/bin/env node', '#!/usr/bin/env node --no-warnings', '#!/usr/bin/node', '#!/opt/x/bin/node'];
  for (const first of accepted) {
    const top = withTsc(first);
    const script = join(top, 'node_modules', 'typescript', 'bin', 'tsc');
    assert.equal(real(binOf(top, 'tsc')), script);
    for (const [label, a] of [['args', { command: 'tsc', args: ['--noEmit'] }], ['line', { command: 'tsc --noEmit' }]]) {
      const v = judgeShell(top, a, BUILDER());
      assert.equal(v.run, true, `${first} ${label}: should run, got ${JSON.stringify(v)}`);
      assertNode(v.exec[0]);
      assert.equal(v.exec[1], script, `${first} ${label}: the real script`);
      assert.deepEqual(v.exec.slice(2), ['--noEmit'], `${first} ${label}: arguments as given`);
    }
  }
  const notNode = ['#!/bin/sh # node', '#!/bin/sh node', '#!/usr/bin/env python # node', '#!/usr/bin/nodejs-fake', '#!/usr/bin/env nodex', '// node\n#!/usr/bin/env node'];
  for (const first of notNode) {
    const top = withTsc(first);
    refused(judgeShell(top, { command: 'tsc', args: ['--noEmit'] }, BUILDER()), `${JSON.stringify(first)} args`, NOT_INSTALLED('tsc'));
    refused(judgeShell(top, { command: 'tsc --noEmit' }, BUILDER()), `${JSON.stringify(first)} line`, NOT_INSTALLED('tsc'));
  }
});

test('T20b builders: cargo and rustc refused with words; tsx refused; npm test, npm run, node, grep unchanged', () => {
  requireApi();
  const top = project();
  writeFile(join(top, 'x.rs'), 'fn main() {}\n');
  writeFile(join(top, 'x.ts'), 'export {}\n');
  const CARGO = 'cargo and rustc do not run in the builder sandbox yet; report that the check could not run';
  for (const line of ['cargo test', 'cargo build', 'rustc x.rs']) refused(judgeShell(top, { command: line }, BUILDER()), line, CARGO);
  refused(judgeShell(top, { command: 'cargo', args: ['test'] }, BUILDER()), 'cargo args', CARGO);
  refused(judgeShell(top, { command: 'rustc', args: ['x.rs'] }, BUILDER()), 'rustc args', CARGO);
  for (const a of [{ command: 'tsx x.ts' }, { command: 'tsx', args: ['x.ts'] }]) {
    const v = judgeShell(top, a, BUILDER());
    assert.equal(v.run, false, `tsx: ${JSON.stringify(v)}`);
    assert.equal(v.exec, undefined);
  }
  for (const line of ['npm test', 'npm run build', 'node f.js', 'grep -rn x .']) {
    assert.deepEqual(judgeShell(top, { command: line }, BUILDER()), judgeShell(top, { command: line }), `${line}: unchanged under the builder`);
  }
  assert.equal(judgeShell(top, { command: 'npm test' }, BUILDER()).run, true);
  assert.equal(judgeShell(top, { command: 'grep -rn x .' }, BUILDER()).run, true);
});

test('T20b-reg without opts.builder every verdict is today\'s', () => {
  requireApi();
  const top = project();
  const all = [
    { command: 'npm test' }, { command: 'cargo test' }, { command: 'vitest run f' }, { command: 'vitest', args: ['run', 'f'] },
    { command: 'sed -n 1,5p f.txt' }, { command: 'tsc --noEmit' }, { command: 'tsx x.ts' }, { command: 'npx vitest run f' },
    { command: 'eslint src' }, { command: 'prettier --check src' }, { command: 'rustc x.rs' }, { command: 'grep -rn x .' },
  ];
  for (const a of all) {
    const today = judgeShell(top, a);
    assert.deepEqual(judgeShell(top, a, undefined), today, `${JSON.stringify(a)}: opts undefined`);
    assert.deepEqual(judgeShell(top, a, {}), today, `${JSON.stringify(a)}: opts {}`);
    assert.deepEqual(judgeShell(top, a, { builder: undefined }), today, `${JSON.stringify(a)}: builder undefined`);
  }
  // Today's verdicts, typed.
  assert.equal(judgeShell(top, { command: 'npm test' }).run, true);
  if (onPathLocal('cargo')) assert.equal(judgeShell(top, { command: 'cargo test' }).run, true, 'cargo test runs today (cargo installed)');
  for (const line of ['vitest run f', 'sed -n 1,5p f.txt', 'tsc --noEmit', 'tsx x.ts']) {
    const v = judgeShell(top, { command: line });
    assert.equal(v.run, false, `${line} is refused today`);
    assert.equal(v.exec, undefined);
  }
  assert.equal(judgeShell(top, { command: 'vitest', args: ['run', 'f'] }).run, false);
});

test('T40 local_sed_range: sed -n N,Mp <file> runs as a direct read-only look', () => {
  requireApi();
  const top = project();
  const sed = onPathLocal('sed');
  assert.ok(sed, 'sed is on PATH');
  const file = real(join(top, 'f.txt'));
  const rows = [
    ['sed -n 1,5p f.txt', '1,5p'],
    ["sed -n '1,5p' f.txt", '1,5p'],
    ['sed -n "1,5p" f.txt', '1,5p'],
    ['sed -n 10p f.txt', '10p'],
    ['sed -n 236,262p f.txt', '236,262p'],
    ['sed -n 1234567p f.txt', '1234567p'],
  ];
  for (const [line, script] of rows) {
    const v = judgeShell(top, { command: line }, BUILDER());
    assert.equal(v.run, true, `${line}: ${JSON.stringify(v)}`);
    assert.equal(v.readOnly, true, `${line}: a look`);
    assert.ok(isAbsolute(v.exec[0]) && basename(v.exec[0]) === 'sed', `${line}: absolute sed`);
    // m4: pinned to /usr/bin/sed when it exists; otherwise the sed on PATH.
    if (existsSync('/usr/bin/sed')) assert.equal(v.exec[0], '/usr/bin/sed', `${line}: the pinned sed`);
    else assert.ok(v.exec[0] === sed || v.exec[0] === real(sed), `${line}: the sed on PATH`);
    assert.deepEqual(v.exec.slice(1), ['-n', script, file], `${line}: exec`);
    assert.equal(v.exec.length, 4, `${line}: direct, no shell`);
  }
  // From a cd folder: the path is still made absolute.
  writeFile(join(top, 'sub', 'h.txt'), LINES);
  const c = judgeShell(top, { command: 'sed -n 2,3p sub/h.txt' }, BUILDER());
  assert.equal(c.run, true, JSON.stringify(c));
  assert.equal(c.exec[3], real(join(top, 'sub', 'h.txt')));
});

test('T40 m4 local_sed_range: exec[0] is /usr/bin/sed even when PATH starts with a folder holding another sed', (t) => {
  requireApi();
  if (!existsSync('/usr/bin/sed')) { t.skip('/usr/bin/sed does not exist on this computer'); return; }
  const top = project();
  const file = real(join(top, 'f.txt'));
  const pathDir = tempDir('a56b-path-');
  writeFile(join(pathDir, 'sed'), '#!/bin/sh\nexit 0\n', 0o755);
  const before = process.env.PATH;
  let line, args;
  try {
    process.env.PATH = `${pathDir}:${before ?? '/usr/bin:/bin'}`;
    line = judgeShell(top, { command: 'sed -n 1,5p f.txt' }, BUILDER());
    args = judgeShell(top, { command: 'sed', args: ['-n', '1,5p', 'f.txt'] }, BUILDER());
  } finally {
    if (before === undefined) delete process.env.PATH; else process.env.PATH = before;
  }
  for (const [label, v] of [['line', line], ['args', args]]) {
    assert.equal(v.run, true, `${label}: ${JSON.stringify(v)}`);
    assert.equal(v.readOnly, true, `${label}: a look`);
    assert.equal(v.exec[0], '/usr/bin/sed', `${label}: the pinned sed, never ${join(pathDir, 'sed')}`);
    assert.deepEqual(v.exec.slice(1), ['-n', '1,5p', file], `${label}: the rest of the exec`);
  }
});

test('T40 local_sed_range: every other sed shape is refused with the sed words; without the builder sed stays refused', () => {
  requireApi();
  const top = project();
  writeFile(join(top, 's.sed'), 'p\n');
  const W = ['runs here only as `sed -n N,Mp <file>`', 'Read with offset and limit'];
  const rows = [
    "sed -n '1,5w x' f.txt",
    "sed -n '1e' f.txt",
    'sed -n "1p;1w x" f.txt',
    'sed -n -e 1p f.txt',
    'sed -i -n 1,5p f.txt',
    'sed -n -i 1,5p f.txt',
    'sed -n -s 1,5p f.txt',
    'sed -n -z 1,5p f.txt',
    'sed -n -f s.sed f.txt',
    'sed -n 0p f.txt',
    'sed -n 0,5p f.txt',
    'sed -n 12345678p f.txt',
    'sed -n 1,5p ../outside',
    'sed -n 1,5p f.txt g.txt',
    'sed -n 1,5p',
    'sed 1,5p f.txt',
    'sed -n p f.txt',
    'sed -n 1,9p f.txt | grep x',
    'sed -n 1,5p f.txt > out.txt',
  ];
  for (const line of rows) refused(judgeShell(top, { command: line }, BUILDER()), line, ...W);
  refused(judgeShell(top, { command: 'sed', args: ['-n', '1,5w', 'x', 'f.txt'] }, BUILDER()), 'args w', ...W);
  for (const line of ['sed -n 1,5p f.txt', "sed -n '1,5p' f.txt"]) {
    const today = judgeShell(top, { command: line });
    assert.equal(today.run, false, `${line} is refused without the builder`);
    assert.deepEqual(judgeShell(top, { command: line }, {}), today);
  }
});

// ---- the list and the design text -----------------------------------------------------------------------------------
test('LIST BUILDER_LOCAL_TOOLS is frozen: vitest, tsc, eslint, prettier (no tsx, no cargo)', () => {
  requireApi();
  const L = runtime.BUILDER_LOCAL_TOOLS;
  assert.ok(Object.isFrozen(L), 'frozen');
  assert.deepEqual([...L], ['vitest', 'tsc', 'eslint', 'prettier']);
  assert.ok(!L.includes('tsx') && !L.includes('cargo'));
});

