// group 1 (zero model, hiding, scans) and group 10 (no sign-in). Run ONE file at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { makeDeps } from './helpers.mjs';
import { EXEMPT, MAIL, badIn, cli, dec, has, home, importsOf, itemsOf, mustJson, need, noNet, pkgCopy, rd, root, sc, srcs, sym } from './symbolic-helpers.mjs';

const real = () => srcs().filter((f) => !EXEMPT.includes(f));
const eOf = (r) => mustJson(r).E;
const runE = (edits, without) => { const d = pkgCopy(edits, without); const r = cli(['symbolic', 'self-check', '--json'], { dir: d }); return { r, E: itemsOf(r).E, d }; };
const PLANT = 'src/symbolic-plant.mjs';

test('scan-no-model-imports', () => {
  need(); assert.ok(real().length >= 2, 'the console has files to scan: ' + srcs());
  for (const f of real()) assert.deepEqual(badIn(rd('src/' + f)), [], f);
  for (const t of ["const s = 'node:' + 'net'; export const d = () => import(s);", "import x from 'node:net';", "export * from './providers.mjs';", "await import('node:child_process')", "require('node:http')", "import '../dist/runtime.mjs'", 'fetch(u)']) assert.ok(badIn(t).length, 'control: ' + t);
});

test('e-computed-dynamic-import-red', () => {
  need(); const bad = "const s = 'node:' + 'net';\nexport const d = () => import(s);\n"; // the name is computed, so no literal import line names the module
  const { E } = runE({ [PLANT]: bad }); assert.equal(E.status, 'FAIL', 'a computed dynamic import passed E: ' + E.line); assert.match(E.line, /computed dynamic import/);
  const ok = runE({ [PLANT]: "export const d = () => import('node:fs');\n" }).E; assert.notEqual(ok.status, 'FAIL', 'a literal allowed import is fine: ' + ok.line);
});

test('scan-allows-fs-promises-and-module', () => {
  need(); const { E } = runE({ [PLANT]: "import { readFile } from 'node:fs/promises';\nimport { createRequire } from 'node:module';\nexport const x = [readFile, createRequire];\n" });
  assert.notEqual(E.status, 'FAIL', 'a legitimate fs/promises and module import was refused: ' + E.line);
});

test('e-runtime-scan', () => {
  need(); for (const bad of ["import net from 'node:net';\nexport default net;\n", "export const f = () => fetch('http://x');\n", "import { fork } from 'node:child_process';\nexport { fork };\n"]) {
    const { E } = runE({ [PLANT]: bad }); assert.equal(E.status, 'FAIL', 'a planted forbidden import passed: ' + bad);
  }
});

test('no-net-counters-zero', () => {
  need(); for (const a of [['decide', MAIL.join('; ')], ['table'], ['self-check']]) {
    const r = noNet(['symbolic', ...a]); assert.ok(r.counters, a[0] + ': no COUNTERS line: ' + r.all.slice(0, 300));
    assert.equal(Object.keys(r.counters).length, 16, 'the 16 stubs are loaded'); assert.ok(Object.values(r.counters).every((n) => n === 0), a[0] + ' ' + JSON.stringify(r.counters));
  }
});

test('no-net-control-trips', () => {
  const body = "const need = (await import('node:module')).createRequire(import.meta.url); const C = globalThis.__counters;"
    + "const f = { 'net.connect': () => need('node:net').connect, 'net.Socket.connect': () => need('node:net').Socket.prototype.connect, 'tls.connect': () => need('node:tls').connect,"
    + "'dns.lookup': () => need('node:dns').lookup, 'http.request': () => need('node:http').request, 'http.get': () => need('node:http').get, 'https.request': () => need('node:https').request,"
    + "'https.get': () => need('node:https').get, 'child_process.spawn': () => need('node:child_process').spawn, 'child_process.exec': () => need('node:child_process').exec,"
    + "'child_process.execFile': () => need('node:child_process').execFile, 'child_process.fork': () => need('node:child_process').fork, fetch: () => globalThis.fetch,"
    + "WebSocket: () => globalThis.WebSocket, provider: () => globalThis.__provider.chat, dgram: () => need('node:dgram').createSocket }; const out = {};"
    + "for (const [k, g] of Object.entries(f)) { try { g()('x'); } catch {} out[k] = C[k]; } console.log(JSON.stringify(out));";
  const r = spawnSync(process.execPath, ['--import', root + 'scripts/no-net.mjs', '--input-type=module', '-e', body], { encoding: 'utf8' });
  const o = r.stdout ? JSON.parse(r.stdout.trim().split('\n').pop()) : null; assert.ok(o, 'the control printed nothing: ' + r.stderr.slice(0, 300));
  assert.equal(Object.keys(o).length, 16); for (const [k, n] of Object.entries(o)) assert.ok(n >= 1, 'stub ' + k + ' did not trip');
});

test('h-runtime-import-no-net', () => {
  need(); const r = noNet(['symbolic', 'self-check']); assert.match(r.out, /^ H /m, 'H ran: ' + r.all.slice(0, 300));
  assert.ok(r.counters && Object.values(r.counters).every((n) => n === 0), 'H opened a socket or process: ' + JSON.stringify(r.counters));
});

test('no-bench-flag', async () => {
  need(); const r = await sym(['self-check', '--bench']); assert.equal(r.code, 2, 'a --bench flag must be refused as usage');
  for (const f of srcs()) assert.doesNotMatch(rd('src/' + f), /['"]--bench['"]/, f);
});

test('runtime-import-only-where-named', () => {
  need(); const hook = join(home(), 'h.mjs');
  writeFileSync(hook, "import { register } from 'node:module'; register('data:text/javascript,' + encodeURIComponent(\"export async function load(u, c, n) { if (/symbolic-runtime\\\\.mjs/.test(u)) process.stderr.write('LOADED_RT\\\\n'); return n(u, c); }\"));\n");
  const loads = (a) => /LOADED_RT/.test(cli(['symbolic', ...a], { flags: ['--import', hook] }).err);
  for (const a of [['decide', MAIL.join('; ')], ['help'], ['cases'], ['examples']]) assert.equal(loads(a), false, a[0] + ' must not load the runtime bundle');
  for (const a of [['table'], ['self-check']]) assert.equal(loads(a), true, a[0] + ' is where the runtime import belongs');
});

test('e-line-says-static-plus-counter', () => {
  need(); const a = cli(['symbolic', 'self-check']); assert.match(a.out, /static scan, plus one counted run of decide in a checkout/); assert.match(a.out, / E  no model or network call /); assert.doesNotMatch(a.out, /module imported/);
  const d = pkgCopy({}, ['scripts', 'test']); const b = cli(['symbolic', 'self-check'], { dir: d }); assert.match(b.out, /static scan only \(the counters live in the checkout\)/);
});

test('scan-allow-list-equals-actual-imports', async () => {
  need(); const rel = new Set(); for (const f of real()) for (const s of importsOf(rd('src/' + f))) if (s.startsWith('.')) rel.add(join('src', s).replace(/^src\/\.\.\//, ''));
  const want = [...rel].sort(); const got = [...(eOf(await sc()).detail?.scanned ?? [])].sort(); assert.deepEqual(got, want, 'the E scan follows exactly what the console imports');
  assert.deepEqual(want.filter((x) => x.startsWith('dist/')), ['dist/front-chain.mjs'], 'one allowed relative import into dist/'); assert.ok(!got.includes('src/sessions.mjs'));
});

test('e-meta-json-is-the-import-source', async () => {
  need(); assert.equal(eOf(await sc()).detail?.source, 'dist/front-chain.meta.json');
  const bad = (t) => { const m = JSON.parse(t); m.inputs[Object.keys(m.inputs)[0]].imports.push({ path: 'node:net', kind: 'import-statement', external: true }); return JSON.stringify(m); };
  assert.equal(runE({ 'dist/front-chain.meta.json': bad }).E.status, 'FAIL', 'a forbidden import listed in the metafile must fail E');
  assert.notEqual(runE({ 'dist/runtime.sources.json': JSON.stringify({ imports: ['node:net'], bundle: 'x', sources: 'y' }) }).E.status, 'FAIL', 'runtime.sources.json is hashes only, never an import list');
});

test('console-source-passes-x11-regex', async () => {
  need(); const X11 = /\b(checkNeeds|decide)\(/; assert.ok(srcs().length >= 2);
  for (const f of readdirSync(root + 'src').filter((n) => n.endsWith('.mjs'))) assert.doesNotMatch(rd('src/' + f), X11, f + ' keeps a second decision');
  for (const t of ['function decide(x) {}', 'const r = decide(g);', 'checkNeeds(a)']) assert.match(t, X11, 'control: ' + t);
  assert.match((await sym(['help'])).out, /scarloop symbolic decide "/, 'help shows the command with a space, never decide(');
});

test('console-decide-command-maps-to-runDecide', () => {
  need(); const t = srcs().map((f) => rd('src/' + f)).join('\n'); assert.match(t, /runDecide/);
  assert.match(t, /['"]decide['"][^\n]*runDecide|runDecide[^\n]*['"]decide['"]/, 'the word decide maps to runDecide'); assert.doesNotMatch(t, /function\s+decide\b|\bdecide\s*[=(]\s*(async|\()/);
});

const HELPS = async () => main(['help'], { ...makeDeps({ home: home() }), pretty: { color: false } });

test('hidden-from-main-help', async () => {
  need(); const c = rd('src/cli.mjs'); const usage = c.slice(c.indexOf('const USAGE'), c.indexOf('const EXIT')); const groups = c.slice(c.indexOf('const HELP_GROUPS'), c.indexOf('export async function main'));
  for (const t of [usage, groups, (await HELPS()).stdout, cli(['help']).out, cli([]).out]) assert.doesNotMatch(t, /symbolic/i);
  assert.match(c, /['"]symbolic['"]/, 'the one hidden dispatch case exists');
});

test('hidden-from-repl', async () => {
  need(); const { REPL_COMMANDS } = await import('../src/repl.mjs'); assert.doesNotMatch(JSON.stringify(REPL_COMMANDS), /symbolic/i); assert.doesNotMatch(rd('src/repl.mjs'), /\/symbolic|symbolic/i);
});

test('typo-does-not-suggest-it', () => {
  need(); const r = cli(['symbolc']); assert.equal(r.code, 2); assert.doesNotMatch(r.all, /symbolic/i); assert.match(r.all, /usage: scarloop/);
});

test('symbolic-help-has-testing-heading', async () => {
  const r = await sym(['help']); assert.match(r.out, /testing and diagnostics \(not a product feature\)/i);
  for (const w of ['decide', 'why', 'what-if', 'replay', 'lines', 'table', 'self-check', 'with-model', 'examples', 'cases', 'case', 'show', 'reset']) assert.match(r.out, new RegExp('\\b' + w + '\\b'), w);
});

test('symbolic-dash-help-maps-to-help', async () => {
  const h = (await sym(['help'])).out; assert.ok(h.length > 50); for (const f of ['--help', '-h']) assert.equal((await sym([f])).out, h, f);
});

test('works-with-empty-home', async () => {
  need(); const h = home(); const deps = { makeKeystore: () => { throw new Error('keystore touched'); }, fetch: () => { throw new Error('network touched'); } };
  for (const a of [['decide', MAIL.join('; ')], ['help'], ['table']]) { const r = await sym(a, { home: h, deps }); assert.equal(r.code, 0, a[0] + ': ' + r.all.slice(0, 200)); }
  assert.ok(!readdirSync(h).some((n) => /sock|harness|keystore/.test(n)), 'nothing but data was created: ' + readdirSync(h));
});
