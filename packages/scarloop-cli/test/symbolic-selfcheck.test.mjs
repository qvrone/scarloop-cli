// group 7 (self-check, key, legend, pins, exit codes, fault and limit rules). Run ONE file at a time; heavy (lockf).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIL, MIXED, cli, dec, drop27, failEval, gold, has2, itemsOf, jdmEdit, keyEdit, keyOf, mustJson, need, nodeRun, pkgCopy, rd, sc, spec, srcs, stamped, sym, zenPlan, zenThrows } from './symbolic-helpers.mjs';

const KEY = 'src/symbolic-cases.json';
const run = (d, a = ['symbolic', 'self-check', '--json']) => { const r = cli(a, { dir: d }); return { ...r, it: itemsOf(r) }; };
const L = (id) => keyOf().legend.find((e) => e.id === id);
const seamPlan = { zen: (o, ctx) => (ctx.item === 'B' ? zenPlan.zen(o) : o) };

test('self-check-passes-with-fresh-stamp', () => {
  const r = run(stamped()); assert.equal(r.code, 0, r.out.slice(0, 600)); assert.deepEqual(Object.keys(r.it), [...'ABCDEFGH']); assert.ok(Object.values(r.it).every((i) => i.status === 'PASS'));
  assert.equal(r.it.G.detail.state, 'FRESH'); assert.match(cli(['symbolic', 'self-check'], { dir: stamped() }).out, /A-feasibility-key = GAP/);
});
test('probe-red-1', async () => { const p = mustJson(await sc()).F.detail.probes[0]; assert.equal(p.red, true); assert.ok(p.failed.includes('s3-beats-s4')); });
test('probe-red-2', async () => { const p = mustJson(await sc()).F.detail.probes[1]; assert.equal(p.red, true); assert.ok(p.failed.length >= 1 && p.failed.every((n) => gold().some((c) => c.case === n))); });
test('probe-red-3', async () => { const p = mustJson(await sc()).F.detail.probes[2]; assert.equal(p.red, true); assert.ok(p.failed.includes('effect-mismatch')); });
test('probe-red-4', async () => { const p = mustJson(await sc()).F.detail.probes[3]; assert.equal(p.red, true); assert.ok(p.failed.includes('A'), 'the pin comparison of A fails on an edited table copy'); });
test('probe-left-green-fails', async () => {
  const r = await sc({ seams: { probe: (n, mut) => (n === 2 ? (x) => x : mut) } }); assert.equal(r.it.F.status, 'FAIL'); assert.match(r.it.F.line, /the self-check cannot go red/); assert.equal(r.j.exit, 7);
});
test('key-equals-golden-and-spec', () => {
  need(KEY); const k = keyOf(); const g = [...gold(), ...(has2('front-chain-family.json') ? gold('front-chain-family.json') : [])];
  assert.deepEqual(k.cases.map((c) => c.name).sort(), g.map((c) => c.case).sort(), 'a case dropped or added without the golden');
  for (const c of g) { const e = k.cases.find((x) => x.name === c.case); assert.equal(e.hash, c.line.hash, c.case); assert.equal(e.verdict, c.line.verdict); assert.equal(e.rule, c.line.rule); }
  assert.equal(k.vectors.length, spec.vectors.length); assert.deepEqual(k.pins, { jdm: spec.pins.jdm, program: spec.pins.program, zen: spec.pins.engine });
});
test('key-module-imports-no-chain', () => { need('src/symbolic-key.mjs'); const t = rd('src/symbolic-key.mjs'); assert.doesNotMatch(t, /front-chain|front-door|dist\/|runtime|createFrontChain/); });
test('mutated-engine-key-from-chain-is-red', () => {
  need(KEY); const d = pkgCopy({ 'dist/front-chain.mjs': (t) => t.replace('state(N,"BLOCKED") :- blocked(N).', '') }); const before = readFileSync(join(d, KEY), 'utf8');
  const p = nodeRun(d, 'scripts/project-key.mjs'); assert.equal(p.code, 0, p.all.slice(0, 300)); assert.equal(readFileSync(join(d, KEY), 'utf8'), before, 'the key is projected from golden and spec, never from the chain');
  assert.equal(run(d).code, 7, 'and a self-check against the mutated engine is red');
});
test('pins-in-key', () => { assert.deepEqual(keyOf().pins, { jdm: spec.pins.jdm, program: spec.pins.program, zen: spec.pins.engine }); });
test('pin-mismatch-red', () => { const r = run(pkgCopy({ [KEY]: keyEdit((k) => { k.pins.jdm = '0'.repeat(64); }) })); assert.equal(r.it.A.status, 'FAIL'); assert.equal(r.code, 7); });
test('pin-probe-red', () => { const r = run(pkgCopy({ 'dist/front-chain.mjs': jdmEdit })); assert.equal(r.it.A.status, 'FAIL', 'one edited table cell must break the pin'); assert.equal(r.code, 7); });
test('d-compares-key-hash', () => { const r = run(pkgCopy({ [KEY]: keyEdit((k) => { k.cases[0].hash = k.cases[0].hash.replace(/.$/, (c) => (c === '0' ? '1' : '0')); }) })); assert.equal(r.it.D.status, 'FAIL'); assert.match(r.it.D.line, new RegExp(keyOf().cases[0].name)); });

for (const [i, id] of ['s1', 's2', 's3', 's4', 's5', 's6', 'blocked'].entries()) {
  test(i < 6 ? `legend-${id}` : 'legend-blocked', async () => { const e = L(id); const r = await dec(e.typed); assert.match(r.out, new RegExp('n\\d \\w+ via ' + e.via + '\\b'), id + ': the world of the sentence gives exactly that stage'); });
}
test('legend-verdict-cannot', async () => { const e = L('verdict-cannot'); const r = await dec(e.typed); assert.match(r.out, /verdict: CANNOT/); assert.match(e.sentence, /every need is BLOCKED/); });
test('legend-verdict-unavailable', async () => { const e = L('verdict-unavailable'); assert.match((await dec(e.typed)).out, /verdict: UNAVAILABLE/); assert.match(e.sentence, /no need is SAT/); });
test('legend-verdict-mixed-world', async () => {
  const r = await dec(MIXED); assert.match(r.out, /verdict: PLAN\s+rule: P-some-sat/, 'one SAT need plus one UNAVAILABLE need is PLAN'); const e = L('verdict-mixed-world'); assert.deepEqual(e.typed, MIXED);
  const h = (await sym(['help', 'stages'])).out; assert.match(h, /at least one need is SAT/); assert.doesNotMatch(h, /UNAVAILABLE when something is off/);
});
test('help-examples-run', async () => {
  const want = ['CANNOT', 'PLAN', 'UNAVAILABLE']; for (const [i, w] of want.entries()) { const e = L('example-' + (i + 1)); assert.match((await dec(e.typed)).out, new RegExp('verdict: ' + w)); assert.match((await sym(['help'])).out, new RegExp(e.typed[1].slice(0, 12))); }
  assert.doesNotMatch(JSON.stringify(keyOf().legend), /whatsapp|meta|instagram|booking|payment|razorpay/i);
});
test('help-prints-legend-sentences', async () => {
  const h = (await sym(['help', 'stages'])).out; const all = srcs().map((f) => rd('src/' + f)).join('\n');
  for (const e of keyOf().legend.filter((x) => x.id.startsWith('s') || x.id === 'blocked')) { assert.ok(h.includes(e.sentence), e.id); assert.ok(!all.includes(e.sentence.slice(0, 40)), e.id + ': a second copy of the sentence in src'); }
});
test('legend-present', () => { const l = keyOf().legend; assert.equal(l.length, 13); assert.ok(l.every((e) => e.sentence || e.typed)); });
test('blocked-sentence-oracle', async () => {
  const none = (await dec(['base empty', 'need outside read account'])).out; assert.match(none, /nothing in your tools covers it/);
  const un = (await dec(['base empty', 'mcp m1 unreviewed', 'need outside read account by m1'])).out; assert.match(un, /BLOCKED/); assert.doesNotMatch(un, /nothing in your tools covers it/);
});
test('unreviewed-note-printed', async () => { assert.match((await dec(['base empty', 'mcp m1 unreviewed', 'need outside read account by m1'])).out, /an unreviewed MCP tool is in your tools \(m1\); the engine treats it as not there until you review it/); });

test('exit-0-only-if-all-pass', () => { assert.equal(run(stamped()).code, 0); assert.notEqual(run(stamped({ [KEY]: keyEdit((k) => { k.pins.zen = '0.0.0'; }) })).code, 0); });
test('exit-7-when-any-item-fails', async () => {
  const bad = { A: () => pkgCopy({ [KEY]: keyEdit((k) => { k.pins.jdm = '0'.repeat(64); }) }), C: () => pkgCopy({ 'dist/front-chain.mjs': jdmEdit }), D: () => pkgCopy({ [KEY]: keyEdit((k) => { k.cases[0].hash = '0'.repeat(64); }) }),
    E: () => pkgCopy({ 'src/symbolic-plant.mjs': "import net from 'node:net';\nexport default net;\n" }), G: () => stamped({ 'src/front-door.mjs': (t) => t + '\n// edited after stamping\n' }), H: () => pkgCopy({ 'dist/runtime.mjs': (t) => t.replace('state(N,"BLOCKED") :- blocked(N).', '') }) };
  for (const [id, f] of Object.entries(bad)) { const r = run(f()); assert.equal(r.it[id]?.status, 'FAIL', id + ' ' + r.out.slice(0, 200)); assert.equal(r.code, 7, id); }
  const b = await sc({ seams: seamPlan }); assert.equal(b.it.B.status, 'FAIL'); assert.equal(b.j.exit, 7);
  const f = await sc({ seams: { probe: (n, mut) => (n === 1 ? (x) => x : mut) } }); assert.equal(f.it.F.status, 'FAIL'); assert.equal(f.j.exit, 7);
});
// r3: src/fresh-words.mjs is scanned exactly as front-door.mjs (a network import in it is E: FAIL).
test('exit-7-when-fresh-words-imports-the-network', () => {
  need('src/fresh-words.mjs');
  const r = run(pkgCopy({ 'src/fresh-words.mjs': (t) => "import net from 'node:net';\n" + t }));
  assert.equal(r.it.E?.status, 'FAIL', 'E did not scan src/fresh-words.mjs: ' + r.out.slice(0, 300));
  assert.match(r.it.E.line, /fresh-words\.mjs/, 'the FAIL names the file');
  assert.equal(r.code, 7);
  const g = run(pkgCopy({ 'src/fresh-words.mjs': (t) => t + "\nexport const probe = () => fetch('https://example.test');\n" }));
  assert.equal(g.it.E?.status, 'FAIL', 'a fetch call in src/fresh-words.mjs is E: FAIL: ' + g.out.slice(0, 300));
  assert.equal(g.code, 7);
});
test('not-run-exits-1-not-7-not-0', async () => {
  const r = run(pkgCopy()); assert.equal(r.it.G.status, 'NOT RUN'); assert.equal(r.code, 1, 'a missing stamp is exit 1'); assert.ok(['A', 'B', 'C', 'D', 'E', 'F', 'H'].every((i) => r.it[i].status === 'PASS'));
  const m = await sc({ seams: seamPlan }); assert.equal(m.j.exit, 7, 'a real failure beside a NOT RUN is still 7');
});

test('self-check-engine-fault-is-fail', async () => {
  const r = await sc({ seams: drop27 }); assert.equal(r.j.exit, 7); const bad = (i) => r.it[i].status;
  assert.equal(bad('A'), 'PASS', 'A is a static pin of table sha, program sha and zen version: it does not go red for a seam fault (the chain stamps the constant program sha)');
  assert.equal(bad('B'), 'FAIL', 'B goes red on verdict and rule'); assert.equal(bad('D'), 'FAIL', 'D goes red on the input.chain rule'); assert.equal(bad('H'), 'FAIL', 'H goes red on the input.chain rule');
  assert.match(r.it.D.line, /the engine raised an error on \d+ of \d+ chains \(not a time limit\); first: /); assert.ok(r.j.items.every((i) => i.status !== 'NOT RUN'), 'a fault is never NOT RUN');
  assert.ok(['PASS', 'FAIL'].includes(bad('C')) && ['PASS', 'FAIL'].includes(bad('F')), 'C and the counted probes are judged on their own cases, never NOT RUN');
});
test('self-check-zen-throw-is-fail', async () => {
  const r = await sc({ seams: zenThrows }); assert.equal(r.j.exit, 7); assert.equal(r.it.D.status, 'FAIL', 'rule caller:zen-threw, rule_ok false, same hash: D must not pass on the hash alone'); assert.equal(r.it.H.status, 'FAIL', 'H must not pass because both sides throw alike');
  assert.match(r.it.D.line, /rule_ok|zen/i); assert.equal(r.it.A.status, 'PASS'); assert.ok(r.j.items.every((i) => i.status !== 'NOT RUN'));
});
test('self-check-rule-ok-false-is-fail', async () => {
  const r = await sc({ seams: { zen: (o) => async (p) => ({ ...(await o(p)), rule: 'P-talk' }) } }); assert.equal(r.j.exit, 7); assert.equal(r.it.D.status, 'FAIL'); assert.equal(r.it.H.status, 'FAIL'); assert.match(r.it.D.line, /rule_ok|caller:/);
});
test('self-check-limit-needs-two-failed-evaluates', async () => {
  const one = await sc({ seams: failEval('D', 1) }); assert.equal(one.it.D.status, 'PASS', 'run retries evaluate once inside: one failed call is no limit, so nothing is re-run'); assert.doesNotMatch(one.it.D.line, /re-ran/);
});
test('self-check-repeat-limit-is-fail', async () => { const r = await sc({ seams: failEval('D', 4) }); assert.equal(r.it.D.status, 'FAIL'); assert.equal(r.j.exit, 7); assert.notEqual(r.it.D.status, 'NOT RUN'); });
test('self-check-limit-is-not-run-not-fail', async () => {
  for (const it of ['D', 'H', 'F']) { const r = await sc({ seams: failEval(it, 2) }); assert.equal(r.it[it].status, 'PASS', it + ': the solo re-run passes'); assert.match(r.it[it].line, /re-ran 1 slow chains? alone: ok/); }
  const nr = await sc({ seams: { ...failEval('D', 2), canRerun: () => false } }); assert.equal(nr.it.D.status, 'NOT RUN'); assert.match(nr.it.D.line, /re-run when the machine is idle/); assert.equal(nr.j.exit, 1);
  const mix = await sc({ seams: { ...failEval('D', 2), canRerun: () => false, zen: seamPlan.zen } }); assert.equal(mix.j.exit, 7, 'a genuine mismatch beside a NOT RUN is still 7');
});

const keyScan = (o) => { const bad = []; const walk = (v, k) => {
  if (['hash', 'sha', 'jdm', 'program'].includes(k)) { if (!/^[0-9a-f]{8,64}$/.test(String(v))) bad.push(k); return; }
  if (v && typeof v === 'object') return Object.entries(v).forEach(([a, b]) => walk(b, a));
  if (typeof v === 'string' && /sk-|AKIA|[0-9a-f]{32,}|[A-Za-z0-9+/]{40,}={0,2}|\/(Users|home|tmp|var)\//.test(v)) bad.push(k); }; walk(o, ''); return bad; };
test('key-has-no-secret-or-path', () => { need(KEY); assert.deepEqual(keyScan(keyOf()), []); assert.ok(spec.pins.jdm); });
test('key-scan-planted-secret-red', () => {
  for (const o of [{ note: 'sk-live-abcdef0123456789' }, { summary: 'a'.repeat(64).replace(/a/g, 'b') }, { pins: { jdm: 'sk-live-abcdef0123456789' } }, { x: '/Users/me/.ssh/id_rsa' }]) assert.ok(keyScan(o).length, JSON.stringify(o));
});
test('key-scan-passes-real-pins', () => { assert.deepEqual(keyScan({ pins: { jdm: spec.pins.jdm, program: spec.pins.program, zen: '2.0.2' }, cases: [{ hash: 'a'.repeat(64) }] }), []); });

test('decide-harness-fault-exits-7-and-is-not-an-answer', async () => { // documented in section 6: a fault or limit is never printed as a verdict
  for (const [what, seams, why] of [['engine fault', drop27, /the engine raised an error/], ['double limit', failEval('decide', 4), /the engine hit its time limit/], ['zen throw', zenThrows, /the decision table call failed/]]) {
    const r = await dec(MAIL, { seams }); assert.equal(r.code, 7, what + ': ' + r.all.slice(0, 500)); assert.match(r.out, /harness fault: [^\n]*; this is not an answer/, what); assert.match(r.out, why, what);
  }
  const ok = await dec(MAIL); assert.equal(ok.code, 0); assert.doesNotMatch(ok.out, /harness fault/, 'control: no fault, no fault words');
});
