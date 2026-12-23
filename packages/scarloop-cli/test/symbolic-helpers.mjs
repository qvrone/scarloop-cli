// test helpers. Not a test file. No model is ever called. INTERFACES ASSUMED: main(['symbolic', ...], deps) of
// src/cli.mjs -> {code, stdout, stderr}; the console is src/symbolic.mjs. deps.symbolicSeams = {evaluate(orig, ctx),
// zen(orig, ctx), canRerun(ctx)}: the console builds EVERY chain through one
//   factory and lets these wrap chain.evaluate / chain.zen; ctx = {item: 'A'..'H' | 'decide' | 'replay', case}. Never set in prod.
//  `self-check --json` prints {ok, exit, items: [{id, status: PASS|FAIL|NOT RUN, line, detail}]}.
import './temp-root.mjs';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { makeDeps } from './helpers.mjs';

export const root = new URL('..', import.meta.url).pathname;
export const rd = (p) => readFileSync(root + p, 'utf8');
export const has = (p) => existsSync(root + p);
export const spec = JSON.parse(rd('test/front-chain-spec.json'));
export const gold = (f = 'front-chain.json') => JSON.parse(rd('test/golden/' + f));
export const srcs = () => readdirSync(root + 'src').filter((f) => /^symbolic.*\.mjs$/.test(f));
export const EXEMPT = ['symbolic-ab.mjs', 'symbolic-runtime.mjs'];
export const NB = 'the console (src/symbolic.mjs, A10-min) is not built yet';
export const need = (p = 'src/symbolic.mjs') => assert.ok(has(p), p + ' does not exist yet: ' + NB);
export const home = () => mkdtempSync(join(tmpdir(), 'sy-'));
export const has2 = (n) => has('test/golden/' + n);
export const jl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
export const recs = (h, d = 'front-chain-console') => jl(join(h, 'data', d, 'front-chain.jsonl'));
export const strip = ({ at, us, runId, case: c, lm, ...l }) => l;

/** `scarloop symbolic ...` in this process. o: {stdin, home, seams, deps, now}. */
export async function sym(argv, o = {}) {
  need();
  const h = o.home ?? home();
  const { main } = await import(root + 'src/cli.mjs');
  const deps = { ...makeDeps({ home: h, stdin: o.stdin ?? '', now: o.now }), terminal: null, ...(o.seams ? { symbolicSeams: o.seams } : {}), ...o.deps };
  const r = await main(['symbolic', ...argv], deps);
  return { code: r.code, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, home: h, deps };
}
export const dec = (lines, o) => sym(['decide', lines.join('; ')], o);
export const script = (lines, o) => sym([], { ...o, stdin: lines.join('\n') + '\n' });
export const MAIL = ['base empty', 'need outside read account', 'need outside write account'];
export const PLAN = ['base empty', 'mcp m1 write', 'need outside read account by m1', 'need outside write account by m1'];
export const MIXED = ['base empty', 'mcp m1 write', 'mode read', 'need files read', 'need outside write account by m1'];
export const verdictOf = (s) => /verdict: (\w+)\s+rule: ([\w:-]+)/.exec(s)?.slice(1) ?? null;
export async function sc(o = {}) {
  const r = await sym(['self-check', '--json'], o);
  let j = null; try { j = JSON.parse(r.out); } catch { /* reported just below */ }
  assert.ok(j, 'self-check --json printed no JSON (' + NB + '?): ' + r.all.slice(0, 200));
  return { ...r, j, it: Object.fromEntries((j?.items ?? []).map((i) => [i.id, i])) };
}
export const mustJson = (r) => { assert.ok(r.j, 'self-check --json printed no JSON: ' + r.all.slice(0, 300)); return r.it; };

// ---- the chain, directly (no console): both bundles, the sealed lines, the seam recipes ----
export const fc = () => import(root + 'dist/front-chain.mjs');
export const rtm = () => import(root + 'dist/runtime.mjs');
export const fd = () => import(root + 'src/front-door.mjs');
export const drop27 = { evaluate: (o) => (c, x) => o({ ...c, program: { ...c.program, clauses: c.program.clauses.filter((_, i) => i !== 27) } }, x) };
export const zenThrows = { zen: () => () => { throw new Error('boom'); } };
/** Force `limit` on the first k evaluate calls of the first case seen in item `it` (run retries once: a limit needs k = 2). */
export function failEval(it, k, extra = {}) {
  const n = {}; const first = {};
  return { ...extra, evaluate: (o, ctx) => (c, x) => {
    if (ctx?.item !== it) return o(c, x);
    first[it] ??= ctx.case;
    if (ctx.case !== first[it]) return o(c, x);
    n[it] = (n[it] ?? 0) + 1;
    return n[it] <= k ? { complete: false, limit: 'x' } : o(c, x);
  } };
}
export const zenPlan = { zen: (o) => async (p) => ({ ...(await o(p)), verdict: 'plan' }) };

// ---- a copy of the package with edits, for "break one thing in a copy" tests (hard copies: modules resolve by real path) ----
export function pkgCopy(edits = {}, without = []) {
  // The copy sits at <top>/packages/scarloop-cli with <top>/libs linked to the real libs: the bench stale check reads
  // `../../libs/...` (runtime.sources.json) and the reference lives in test/reference. Without both, the bench cannot run in a copy.
  const top = mkdtempSync(join(tmpdir(), 'pk-')); const d = join(top, 'packages/scarloop-cli'); mkdirSync(d, { recursive: true });
  symlinkSync(join(root, '../../libs'), join(top, 'libs'));
  // The copy has NO stamp: the real dist/ holds one, and a copy that inherited it could not show "no stamp".
  for (const e of ['bin', 'src', 'dist', 'scripts', 'runtime', 'package.json']) cpSync(root + e, join(d, e), { recursive: true, filter: (s) => !s.endsWith('front-chain-bench.json') });
  mkdirSync(join(d, 'test')); cpSync(root + 'test/golden', join(d, 'test/golden'), { recursive: true }); cpSync(root + 'test/reference', join(d, 'test/reference'), { recursive: true });
  for (const f of ['front-chain-spec.json', 'front-chain-helpers.mjs']) cpSync(root + 'test/' + f, join(d, 'test', f));
  symlinkSync(root + 'node_modules', join(d, 'node_modules'));
  for (const w of without) rmSync(join(d, w), { recursive: true, force: true });
  return applyEdits(d, edits);
}
export function applyEdits(d, edits) {
  for (const [rel, v] of Object.entries(edits)) {
    const p = join(d, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    if (typeof v === 'function' && !existsSync(p)) assert.fail(rel + ' does not exist in the copy yet: ' + NB);
    writeFileSync(p, typeof v === 'function' ? v(readFileSync(p, 'utf8')) : v);
  }
  return d;
}
let st;
/** A package copy holding a FRESH bench stamp (npm run stamp-bench, about 45 s, once per process), then the edits. */
export function stamped(edits = {}) {
  if (!st) {
    st = pkgCopy(); need('scripts/stamp-bench.mjs');
    const r = spawnSync(process.execPath, [join(st, 'scripts/stamp-bench.mjs')], { cwd: st, encoding: 'utf8', timeout: 500_000 });
    if (r.status !== 0 || !existsSync(join(st, 'dist/front-chain-bench.json'))) throw new Error('stamp-bench did not write a stamp: ' + String(r.stderr).slice(-300));
  }
  const d = mkdtempSync(join(tmpdir(), 'st-')); cpSync(st, d, { recursive: true, verbatimSymlinks: true });
  return applyEdits(d, edits);
}
export const keyEdit = (f) => (t) => { const k = JSON.parse(t); f(k); return JSON.stringify(k); };
export const jdmEdit = (t) => t.replace('["P-some-sat", "ok", "ok", "no", "work", "yes", "yes", ""', '["P-some-sat", "ok", "ok", "no", "work", "yes", "yes", "no"');
export const keyOf = () => { need('src/symbolic-cases.json'); return JSON.parse(rd('src/symbolic-cases.json')); };
export const itemsOf = (r) => { assert.ok(r.out.trim().startsWith('{'), 'self-check --json printed no JSON (' + NB + '?): ' + r.all.slice(0, 200)); return Object.fromEntries(JSON.parse(r.out).items.map((i) => [i.id, i])); };
/** Run a script of a package copy: {code, out, err}. */
export function nodeRun(dir, script, args = [], input = '', o = {}) {
  const r = spawnSync(process.execPath, [join(dir, script), ...args], { cwd: dir, input, encoding: 'utf8', timeout: o.timeout ?? 500_000, ...(o.env ? { env: o.env } : {}) });
  return { code: r.status, out: r.stdout, err: String(r.stderr), all: r.stdout + r.stderr };
}
/** Run the real binary of a package copy (or this one): {code, out, err}. */
export function cli(args, { dir = root, env = {}, stdin = '', flags = [] } = {}) {
  const r = spawnSync(process.execPath, [...flags, join(dir, 'bin/scarloop.mjs'), ...args], { input: stdin, encoding: 'utf8', timeout: 240_000,
    env: { PATH: process.env.PATH, HOME: home(), SCARLOOP_HOME: home(), NO_COLOR: '1', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}
/** A child run under scripts/no-net.mjs; the 16 counters come back on stderr line COUNTERS. */
export function noNet(args, o = {}) {
  const rep = join(home(), 'rep.mjs');
  writeFileSync(rep, "process.on('exit', () => process.stderr.write('\\nCOUNTERS ' + JSON.stringify(globalThis.__counters) + '\\n'));\n");
  const r = cli(args, { ...o, flags: ['--import', root + 'scripts/no-net.mjs', '--import', rep] });
  const m = /COUNTERS (\{.*\})/.exec(r.err);
  return { ...r, counters: m ? JSON.parse(m[1]) : null };
}
/** Every import form of a source text, and any forbidden call. */
export const importsOf = (t) => [...t.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
export const BAD = /^(node:)?(net|http|https|http2|dns|tls|child_process|worker_threads|dgram)$/;
export const badIn = (t) => [...importsOf(t).filter((s) => BAD.test(s) || /(^|\/)(providers|acp-client|harness-client|harness)\.mjs$|runtime\.mjs$/.test(s)), ...(/\bfetch\(|WebSocket/.test(t) ? ['fetch/WebSocket'] : []),
  ...(/\bimport\s*\(\s*(?!['"]|LATER\[name\]\)|RT\))/.test(t) ? ['computed dynamic import'] : [])];
