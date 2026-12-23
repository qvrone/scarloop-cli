// I2: nothing outside the envelope reaches a write. lintSpec and LINT run on a REAL temp project; the only disk reads
// go through the two injected functions (projectDirOf, insideProject) and the `readdir` listing of the scope segments.
// Hidden characters are written as `\u` escapes in this source, never as the raw character.
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { need } from './need.mjs';
import { baseSpec, planText } from './job-helpers.mjs';
import { projectDirOf } from '../src/harness.mjs';

async function ctx() {
  const runtime = await import('../dist/runtime.mjs');
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-lint-')));
  const qhome = join(userHome, '..', 'qvh-' + Math.random().toString(16).slice(2));
  mkdirSync(qhome);
  const project = join(userHome, 'proj');
  mkdirSync(join(project, 'notes'), { recursive: true });
  mkdirSync(join(project, 'reports'));
  writeFileSync(join(project, 'notes', 'a.md'), 'a');
  const outside = join(userHome, 'outside');
  mkdirSync(outside);
  const c = { projectDirOf: (p) => projectDirOf(p, userHome, qhome), insideProject: runtime.insideProject };
  return { c, project, userHome, outside };
}
const lintSpecOf = async (spec, c) => { const m = await need('job-lint.mjs'); return m.lintSpec(spec, c); };
const parsed = (plan) => { if (typeof plan !== 'string') return plan; try { return JSON.parse(plan); } catch { return plan; } }; // a string that is not JSON is passed as it is (the case 'not an object')
const lintPlan = async (plan, spec, c) => { const m = await need('job-lint.mjs'); return m.LINT(parsed(plan), spec, c); };
const flat = (errors) => JSON.stringify(errors);
const plan = (...steps) => JSON.parse(planText(steps));

test('I2 lintSpec: a well-formed envelope on a real project passes, with the canonical project path', async () => {
  const { c, project } = await ctx();
  const r = await lintSpecOf(baseSpec(project), c);
  assert.equal(r.ok, true, flat(r.errors));
});

test('I2 lintSpec Z16: each range refuses on its own (version, task, steps, file chars, bytes, turns, turns per day, wall, inputs, scope count)', async () => {
  const { c, project } = await ctx();
  const cases = [
    ['v', { v: 2 }, /\bv\b|version/i],
    ['task over 2000', { task: 'x'.repeat(2001) }, /task/i],
    ['empty task', { task: '' }, /task/i],
    ['maxSteps 9', { caps: { maxSteps: 9 } }, /maxSteps/],
    ['maxSteps 0', { caps: { maxSteps: 0 } }, /maxSteps/],
    ['maxFileChars 32001', { caps: { maxFileChars: 32001 } }, /maxFileChars/],
    ['maxBytes 262145', { caps: { maxBytes: 262145 } }, /maxBytes/],
    ['maxTurns 6', { caps: { maxTurns: 6 } }, /maxTurns/],
    ['maxTurnsPerDay 25', { caps: { maxTurnsPerDay: 25 } }, /maxTurnsPerDay/],
    ['maxWallMs over 30 min', { caps: { maxWallMs: 30 * 60_000 + 1 } }, /maxWallMs/],
    ['5 inputs', { inputs: [1, 2, 3, 4, 5].map((n) => ({ path: 'notes/' + n + '.md' })) }, /inputs/],
    ['0 write prefixes', { writeScope: [] }, /writeScope/],
    ['5 write prefixes', { writeScope: ['a/', 'b/', 'c/', 'd/', 'e/'] }, /writeScope/],
    ['overwrite not boolean', { overwrite: 'no' }, /overwrite/],
    ['schedule kind daily', { schedule: { kind: 'daily', at: '09:00', zone: 'Asia/Kolkata' } }, /schedule|daily/i],
    ['schedule with no zone', { schedule: { kind: 'every', every: '1d' } }, /zone/i],
  ];
  for (const [name, over, re] of cases) {
    const r = await lintSpecOf(baseSpec(project, over), c);
    assert.equal(r.ok, false, name + ' was accepted');
    assert.match(flat(r.errors), re, name + ' was refused for the wrong reason: ' + flat(r.errors));
  }
  for (const [name, over] of [['maxSteps 8', { caps: { maxSteps: 8 } }], ['maxFileChars 32000', { caps: { maxFileChars: 32000 } }], ['maxTurns 5', { caps: { maxTurns: 5 } }], ['maxWallMs 30 min', { caps: { maxWallMs: 30 * 60_000 } }]]) {
    const r = await lintSpecOf(baseSpec(project, over), c);
    assert.equal(r.ok, true, name + ' is the limit and is allowed: ' + flat(r.errors));
  }
});

test('BL1 lintSpec: model must be acp:claude or acp:claude:<id>; acp:codex, opencode, gemini and antigravity are PLANNER_AGENT_UNSUPPORTED; anything else is not a model', async () => {
  const { c, project } = await ctx();
  assert.equal((await lintSpecOf(baseSpec(project, { model: 'acp:claude' }), c)).ok, true);
  assert.equal((await lintSpecOf(baseSpec(project, { model: 'acp:claude:claude-sonnet-5-5' }), c)).ok, true);
  for (const agent of ['codex', 'opencode', 'gemini', 'antigravity']) {
    const r = await lintSpecOf(baseSpec(project, { model: 'acp:' + agent }), c);
    assert.equal(r.ok, false, agent);
    assert.match(flat(r.errors), /PLANNER_AGENT_UNSUPPORTED/, agent);
  }
  for (const bad of ['sarvam:deepseekv4.1-flash-1017', 'claude', '', 'acp:', 'acp:claude:', 'acp:claude:a b', 'acp:CLAUDE']) assert.equal((await lintSpecOf(baseSpec(project, { model: bad }), c)).ok, false, JSON.stringify(bad));
});

test('M3/Z15 lintSpec: the closed folder list is refused in any case spelling and in any segment (.GITHUB, SCRIPTS, NODE_MODULES, .git, .claude, .scarloop, bin, .vscode ...)', async () => {
  const { c, project } = await ctx();
  for (const dir of ['.git', '.github', '.gitlab', '.circleci', '.husky', '.vscode', '.idea', '.claude', '.scarloop', 'scripts', 'bin', 'node_modules', '.GITHUB', 'SCRIPTS', 'NODE_MODULES', 'Bin', '.Claude']) {
    for (const prefix of [dir + '/', 'reports/' + dir + '/']) {
      const r = await lintSpecOf(baseSpec(project, { writeScope: [prefix] }), c);
      assert.equal(r.ok, false, prefix + ' was accepted as a write scope');
    }
  }
  assert.equal((await lintSpecOf(baseSpec(project, { writeScope: ['reports/binders/'] }), c)).ok, true, 'a name that only STARTS with a listed word is not listed');
});

test('M3 lintSpec: a prefix is a folder prefix: at least one segment, no .. or ., no absolute path, a trailing-slash-free spelling is the same folder', async () => {
  const { c, project, outside } = await ctx();
  for (const bad of ['', '.', './', '..', '../outside/', 'a/../b/', '/etc/', outside, 'reports//x/']) assert.equal((await lintSpecOf(baseSpec(project, { writeScope: [bad] }), c)).ok, false, JSON.stringify(bad));
  assert.equal((await lintSpecOf(baseSpec(project, { writeScope: ['reports'] }), c)).ok, true, 'reports and reports/ are one folder');
});

test('M14 lintSpec: a prefix Reports/ over an on-disk reports/ is refused with the on-disk form named; also NFD against NFC', async () => {
  const { c, project } = await ctx();
  const r = await lintSpecOf(baseSpec(project, { writeScope: ['Reports/'] }), c);
  assert.equal(r.ok, false);
  assert.match(flat(r.errors), /reports/, 'it names the form to type');
  assert.match(flat(r.errors), /PATH_CASE|case|spelling/i);
  const nfc = 'caf\u00e9';
  const nfd = 'cafe\u0301';
  mkdirSync(join(project, nfc));
  const r2 = await lintSpecOf(baseSpec(project, { writeScope: [nfd + '/'] }), c);
  assert.equal(r2.ok, false, 'NFD typed over an NFC folder');
  assert.equal((await lintSpecOf(baseSpec(project, { writeScope: [nfc + '/'] }), c)).ok, true, 'the on-disk spelling is accepted');
});

test('I2 lintSpec: a symlinked scope folder is refused at create, and so is a prefix through a symlinked intermediate folder', async () => {
  const { c, project, outside } = await ctx();
  symlinkSync(outside, join(project, 'linkdir'));
  mkdirSync(join(project, 'real'));
  symlinkSync(outside, join(project, 'real', 'hop'));
  assert.equal((await lintSpecOf(baseSpec(project, { writeScope: ['linkdir/'] }), c)).ok, false);
  assert.equal((await lintSpecOf(baseSpec(project, { writeScope: ['real/hop/sub/'] }), c)).ok, false);
  assert.equal((await lintSpecOf(baseSpec(project, { inputs: [{ path: 'linkdir/x.md' }] }), c)).ok, false, 'an input through a symlink that leaves the project');
});

test('M17 lintSpec: a project typed as a symlink is refused raw and the answer names the real path; the canonical path is accepted; a project outside the home is refused', async () => {
  const { c, project, userHome } = await ctx();
  const link = join(userHome, 'proj-link');
  symlinkSync(project, link);
  const r = await lintSpecOf(baseSpec(link), c);
  assert.equal(r.ok, false);
  assert.ok(flat(r.errors).includes(project), 'it names the real path: ' + flat(r.errors));
  assert.equal((await lintSpecOf(baseSpec(project), c)).ok, true);
  assert.equal((await lintSpecOf(baseSpec('/etc'), c)).ok, false, 'projectDirOf refuses a folder outside the home');
  assert.equal((await lintSpecOf(baseSpec(userHome), c)).ok, false, 'projectDirOf refuses the home itself');
  assert.equal((await lintSpecOf(baseSpec('relative/proj'), c)).ok, false);
});

test('M19 lintSpec: U+202E and U+200B are refused (not stripped) in the name, the task, an input, a prefix; ZWJ and ZWNJ in Devanagari are accepted', async () => {
  const { c, project } = await ctx();
  const hidden = ['\u202e', '\u200b', '\u2066', '\u061c', '\u2028', '\u2060', '\ufeff', '\u00ad', '\u180e', '\u{e0041}', '\u0007', '\u001b', '\u007f', '\u0085'];
  for (const ch of hidden) {
    for (const [field, over] of [['name', { name: 'a' + ch + 'b' }], ['task', { task: 'do' + ch + 'it' }], ['input', { inputs: [{ path: 'notes/a' + ch + '.md' }] }], ['prefix', { writeScope: ['rep' + ch + 'orts/'] }]]) {
      const r = await lintSpecOf(baseSpec(project, over), c);
      assert.equal(r.ok, false, 'U+' + ch.codePointAt(0).toString(16) + ' in ' + field + ' was accepted');
    }
  }
  const ok = await lintSpecOf(baseSpec(project, { name: 'क\u094d\u200dष brief', task: 'क\u200cष नमस\u094dत\u0947 write it' }), c);
  assert.equal(ok.ok, true, 'ZWJ and ZWNJ stay allowed for Indic text: ' + flat(ok.errors));
});

test('I2 lintSpec: the basename list is not a scope prefix problem but an input and prefix both must exist inside the project', async () => {
  const { c, project } = await ctx();
  const r = await lintSpecOf(baseSpec(project, { inputs: [{ path: '../outside/x.md' }] }), c);
  assert.equal(r.ok, false);
  assert.equal((await lintSpecOf(baseSpec(project, { inputs: [{ path: '/etc/hosts' }] }), c)).ok, false);
  assert.equal((await lintSpecOf(baseSpec(project, { inputs: [{ path: 'notes/a.md' }, { path: 'notes/a.md' }] }), c)).ok, false, 'the same input twice');
});

// ------------------------------------------------------------------------------------------------ LINT (the plan) ----

test('I2 LINT: a good plan passes; zero steps is valid (done_nothing); the empty list passes', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project);
  assert.deepEqual(await lintPlan(plan(['reports/brief.md', 'hello']), spec, c), []);
  assert.deepEqual(await lintPlan({ v: 1, summary: 'nothing to do', steps: [] }, spec, c), []);
});

test('I2 LINT Z16: each rule refuses on its own (version, tool, args keys, content type, NUL, size, step count, bytes, path shape)', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project, { caps: { maxSteps: 2, maxFileChars: 100, maxBytes: 150 } });
  const step = (o = {}) => ({ tool: 'file.write', args: { path: 'reports/a.md', content: 'x' }, ...o });
  const p = (steps, o = {}) => ({ v: 1, summary: 's', steps, ...o });
  const cases = [
    ['v 2', p([step()], { v: 2 })],
    ['not an object', 'a plan'],
    ['array', [step()]],
    ['steps not a list', p('x')],
    ['too many steps', p([step(), step({ args: { path: 'reports/b.md', content: 'x' } }), step({ args: { path: 'reports/c.md', content: 'x' } })])],
    ['tool file.edit', p([step({ tool: 'file.edit' })])],
    ['tool shell.run', p([step({ tool: 'shell.run', args: { command: 'ls' } })])],
    ['tool note.write', p([step({ tool: 'note.write', args: { name: 'a', text: 'b' } })])],
    ['args with expect', p([step({ args: { path: 'reports/a.md', content: 'x', expect: 'old' } })])],
    ['args missing content', p([step({ args: { path: 'reports/a.md' } })])],
    ['args extra key', p([step({ args: { path: 'reports/a.md', content: 'x', mode: '0777' } })])],
    ['content not a string', p([step({ args: { path: 'reports/a.md', content: 5 } })])],
    ['content NUL', p([step({ args: { path: 'reports/a.md', content: 'a\u0000b' } })])],
    ['content over maxFileChars', p([step({ args: { path: 'reports/a.md', content: 'x'.repeat(101) } })])],
    ['bytes over maxBytes', p([step({ args: { path: 'reports/a.md', content: 'x'.repeat(100) } }), step({ args: { path: 'reports/b.md', content: 'y'.repeat(60) } })])],
    ['absolute path', p([step({ args: { path: join(project, 'reports', 'a.md'), content: 'x' } })])],
    ['.. in the path', p([step({ args: { path: 'reports/../notes/a.md', content: 'x' } })])],
    ['control character in the path', p([step({ args: { path: 'reports/a\u0007.md', content: 'x' } })])],
    ['path of the root', p([step({ args: { path: '.', content: 'x' } })])],
    ['empty path', p([step({ args: { path: '', content: 'x' } })])],
  ];
  for (const [name, bad] of cases) {
    const errs = await lintPlan(bad, spec, c);
    assert.ok(errs.length > 0, name + ' was accepted');
  }
  assert.deepEqual(await lintPlan(p([step({ args: { path: 'reports/a.md', content: 'x'.repeat(100) } }), step({ args: { path: 'reports/b.md', content: 'y'.repeat(50) } })]), spec, c), [], 'exactly at the caps is allowed');
});

test('I2 LINT: the scope test is on the RESOLVED path at a path boundary: reports2/a.md and reports.md are outside reports/, a symlinked folder out of the project is refused', async () => {
  const { c, project, outside } = await ctx();
  mkdirSync(join(project, 'reports2'));
  symlinkSync(outside, join(project, 'reports', 'hop'));
  const spec = baseSpec(project);
  assert.deepEqual(await lintPlan(plan(['reports/x/y.md', 'ok']), spec, c), [], 'a new folder under the prefix is inside');
  for (const path of ['reports2/a.md', 'reports.md', 'notes/a.md', 'a.md', 'reports/hop/a.md']) assert.ok((await lintPlan(plan([path, 'x']), spec, c)).length > 0, path + ' was inside the scope');
});

test('M3 LINT: the existing segment typed in another case is PATH_CASE, never folded', async () => {
  const { c, project } = await ctx();
  const errs = await lintPlan(plan(['Reports/a.md', 'x']), baseSpec(project, { writeScope: ['reports/'] }), c);
  assert.ok(errs.length > 0);
  assert.match(flat(errs), /PATH_CASE/);
  const nested = await lintPlan(plan(['reports/Notes/a.md', 'x']), baseSpec(project, { writeScope: ['reports/'] }), c);
  assert.deepEqual(nested, [], 'a segment that does not exist yet is a new folder, not a case error');
  mkdirSync(join(project, 'reports', 'notes'));
  assert.match(flat(await lintPlan(plan(['reports/Notes/a.md', 'x']), baseSpec(project, { writeScope: ['reports/'] }), c)), /PATH_CASE/, 'now notes/ exists and Notes/ is the wrong case');
});

test('M3 LINT: closed folders and basenames are refused folded: .GITHUB, SCRIPTS, NODE_MODULES, PACKAGE.JSON, makefile, X.SH, Dockerfile, .envrc, justfile', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project, { writeScope: ['reports/'], overwrite: true });
  for (const path of ['reports/.GITHUB/ci.yml', 'reports/SCRIPTS/x.txt', 'reports/NODE_MODULES/a.txt', 'reports/PACKAGE.JSON', 'reports/package.json', 'reports/makefile', 'reports/Makefile', 'reports/X.SH', 'reports/run.sh',
    'reports/Dockerfile', 'reports/dockerfile', 'reports/.envrc', 'reports/justfile', 'reports/Justfile', 'reports/sub/deploy.sh']) {
    assert.ok((await lintPlan(plan([path, 'x']), spec, c)).length > 0, path + ' was accepted');
  }
  assert.deepEqual(await lintPlan(plan(['reports/shell.txt', 'x']), spec, c), [], 'an ordinary name that contains a listed word is fine');
  assert.deepEqual(await lintPlan(plan(['reports/brief.md', 'x']), spec, c), []);
});

test('M3 LINT: distinct targets are compared folded and NFC-normalised: reports/A.md and reports/a.md, and NFC against NFD, are one target (refused)', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project);
  assert.ok((await lintPlan(plan(['reports/A.md', '1'], ['reports/a.md', '2']), spec, c)).length > 0);
  assert.ok((await lintPlan(plan(['reports/café.md', '1'], ['reports/cafe\u0301.md', '2']), spec, c)).length > 0);
  assert.ok((await lintPlan(plan(['reports/a.md', '1'], ['reports/./a.md', '2']), spec, c)).length > 0);
  assert.deepEqual(await lintPlan(plan(['reports/a.md', '1'], ['reports/b.md', '2']), spec, c), []);
});

test('I2 LINT: a plan path through a symlinked intermediate directory is refused by LINT (insideProject resolves it)', async () => {
  const { c, project, outside } = await ctx();
  mkdirSync(join(project, 'reports', 'real'));
  symlinkSync(outside, join(project, 'reports', 'real', 'hop'));
  assert.ok((await lintPlan(plan(['reports/real/hop/a.md', 'x']), baseSpec(project), c)).length > 0);
});

test('I2 job-lint exports GUARDS, the names of its guards (M18 reads them)', async () => {
  const m = await need('job-lint.mjs');
  assert.ok(Array.isArray(m.GUARDS) && m.GUARDS.length >= 10, 'GUARDS lists the lint guards: ' + JSON.stringify(m.GUARDS));
  assert.ok(m.GUARDS.every((g) => typeof g === 'string' && /^[a-z][\w.-]*$/i.test(g)));
});

// ---- Z15/Z16 round 6: the closed lists are decided by what the disk says, not by JS spelling. On case-insensitive APFS U+017F (long s) is the
// letter s and U+212A (Kelvin sign) is k, so `src/ſcripts/x.js` is `src/scripts/x.js` to the OS but not to `toLowerCase()`.
const LONG_S = 'ſ';
const KELVIN = 'K';
const insensitive = (dir) => { try { mkdirSync(join(dir, 'Probe')); } catch { /* exists */ } try { statSync(join(dir, 'probe')); return true; } catch { return false; } };

test('Z15 the fold keeps up with the filesystem: every code point that names a letter on THIS disk folds to that letter (long s, Kelvin sign)', async () => {
  const { foldName } = await need('job-lint.mjs');
  const { project } = await ctx();
  if (!insensitive(project)) return; // a case-sensitive disk aliases nothing: the identity guard has nothing to catch either
  const dir = join(project, 'letters');
  mkdirSync(dir);
  const ino = new Map();
  for (const ch of 'abcdefghijklmnopqrstuvwxyz') { writeFileSync(join(dir, ch), ''); ino.set(statSync(join(dir, ch)).ino, ch); }
  const missed = [];
  let aliases = 0;
  for (let cp = 0x80; cp < 0x30000; cp += 1) {
    if (cp >= 0xd800 && cp < 0xe000) continue;
    const c = String.fromCodePoint(cp);
    let st; try { st = statSync(join(dir, c)); } catch { continue; }
    const letter = ino.get(st.ino);
    if (!letter) continue;
    aliases += 1;
    if (foldName(c) !== letter) missed.push(cp.toString(16) + '->' + letter);
  }
  assert.ok(aliases >= 2, 'the probe found the long s and the Kelvin sign on this disk (' + aliases + ' aliases): a probe that finds none proves nothing');
  assert.deepEqual(missed, [], 'aliases of a letter on this disk that the fold does not know: ' + missed.join(' '));
});

test('Z15 LINT: a closed folder typed with the long s or the Kelvin sign is refused (it names the real folder on this Mac), whether it exists or not', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project, { writeScope: ['reports/'], overwrite: true });
  mkdirSync(join(project, 'reports', 'scripts'));
  mkdirSync(join(project, 'reports', 'Bin'));
  for (const path of ['reports/' + LONG_S + 'cripts/x.js', 'reports/' + LONG_S + 'CRIPTS/x.js', 'reports/SCRIPTS/x.js', 'reports/.hu' + LONG_S + 'ky/pre-commit', 'reports/.husKy/pre-commit', 'reports/.hus' + KELVIN + 'y/pre-commit',
    'reports/node_module' + LONG_S + '/a.js', 'reports/.vscode/x', 'reports/.v' + LONG_S + 'code/x', 'reports/ok/.git/x']) {
    const errs = await lintPlan(plan([path, 'x']), spec, c);
    assert.ok(errs.length > 0, path + ' was accepted: ' + flat(errs));
  }
  // the spec's own writeScope
  for (const prefix of ['reports/' + LONG_S + 'cripts/', 'reports/.hu' + LONG_S + 'ky/']) {
    const r = await lintSpecOf(baseSpec(project, { writeScope: [prefix] }), c);
    assert.equal(r.ok, false, prefix + ' was accepted as a write scope: ' + flat(r.errors));
  }
});

test('Z15 LINT: a closed folder that does not exist yet is refused by SPELLING (the fold alone, the disk has nothing to compare): .hu<long s>ky/ is .husky on APFS once it is created', async () => {
  const { c, project } = await ctx();
  const errs = await lintPlan(plan(['reports/.hu' + LONG_S + 'ky/pre-commit', 'x']), baseSpec(project, { writeScope: ['reports/'] }), c);
  assert.match(flat(errs), /CLOSED_FOLDER/, flat(errs));
});

test('Z15 LINT: closed basenames with the long s are refused: ju<long s>tfile, x.<long s>h, run.<long s>H; a name that only looks close is fine', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project, { writeScope: ['reports/'], overwrite: true });
  for (const path of ['reports/ju' + LONG_S + 'tfile', 'reports/x.' + LONG_S + 'h', 'reports/run.' + LONG_S + 'H', 'reports/JU' + LONG_S + 'TFILE']) {
    assert.match(flat(await lintPlan(plan([path, 'x']), spec, c)), /BASENAME/, path);
  }
  assert.deepEqual(await lintPlan(plan(['reports/' + LONG_S + 'ummary.md', 'x']), spec, c), [], 'a long s in an ordinary name is fine');
});

test('Z16 LINT: two steps whose names are one file on this disk (reports/<long s>.md and reports/s.md) are one target: DISTINCT', async () => {
  const { c, project } = await ctx();
  const spec = baseSpec(project);
  assert.match(flat(await lintPlan(plan(['reports/' + LONG_S + '.md', '1'], ['reports/s.md', '2']), spec, c)), /DISTINCT/);
  assert.match(flat(await lintPlan(plan(['reports/' + KELVIN + '.md', '1'], ['reports/k.md', '2']), spec, c)), /DISTINCT/);
  assert.deepEqual(await lintPlan(plan(['reports/s.md', '1'], ['reports/t.md', '2']), spec, c), []);
});

test('Z16 LINT: two names for one EXISTING file are one target by identity, not by spelling (a hard link in the scope)', async () => {
  const { c, project } = await ctx();
  writeFileSync(join(project, 'reports', 'one.md'), 'x');
  linkSync(join(project, 'reports', 'one.md'), join(project, 'reports', 'other.md'));
  const errs = await lintPlan(plan(['reports/one.md', '1'], ['reports/other.md', '2']), baseSpec(project, { overwrite: true }), c);
  assert.match(flat(errs), /DISTINCT/, flat(errs));
});

test('Z15 closedByIdentity: the disk says SCRIPTS, scripts and the long-s spelling are one folder, and MAKEFILE is the makefile (alone: no spelling is read)', async () => {
  const { closedByIdentity } = await need('job-lint.mjs');
  const { project } = await ctx();
  mkdirSync(join(project, 'reports', 'scripts'));
  writeFileSync(join(project, 'reports', 'makefile'), '');
  if (insensitive(project)) {
    assert.deepEqual(closedByIdentity(project, 'reports/SCRIPTS/x.js'), { kind: 'folder', name: 'scripts' });
    assert.deepEqual(closedByIdentity(project, 'reports/' + LONG_S + 'cripts/x.js'), { kind: 'folder', name: 'scripts' });
    assert.deepEqual(closedByIdentity(project, 'reports/MAKEFILE'), { kind: 'basename', name: 'makefile' });
  } else {
    assert.deepEqual(closedByIdentity(project, 'reports/scripts/x.js'), { kind: 'folder', name: 'scripts' });
  }
  assert.equal(closedByIdentity(project, 'reports/notes/x.js'), null, 'a folder that is not closed');
  assert.equal(closedByIdentity(project, 'reports/new/scripts/x.js'), null, 'a path that does not exist yet has nothing to compare');
});

test('Z15 closedHit is what the write guard asks: spelling first, identity second; null for an ordinary path', async () => {
  const { closedHit } = await need('job-lint.mjs');
  const { project } = await ctx();
  mkdirSync(join(project, 'reports', 'bin'));
  assert.deepEqual(closedHit(project, 'reports/bin/x'), { kind: 'folder', name: 'bin' });
  assert.deepEqual(closedHit(project, 'reports/.hu' + LONG_S + 'ky/x'), { kind: 'folder', name: '.husky' });
  assert.equal(closedHit(project, 'reports/brief.md'), null);
});

test('Z16 lintSpec: an agent that is not Claude and not in the unsupported list is still not a planner (acp:foo, acp:cursor): MODEL', async () => {
  const { c, project } = await ctx();
  for (const model of ['acp:foo', 'acp:cursor', 'acp:claude2']) {
    const r = await lintSpecOf(baseSpec(project, { model }), c);
    assert.equal(r.ok, false, model + ' was accepted');
    assert.match(flat(r.errors), /"code":"MODEL"/, model);
  }
});
