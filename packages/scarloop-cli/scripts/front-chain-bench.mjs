#!/usr/bin/env node
// bench A: EQUIVALENCE and TOTALITY of the symbolic chain. No model. Flags: --json --space T|V|D|R --control <name>
// --dist <dir>. The work runs in a CHILD with every network, process and provider entry point stubbed (no-net.mjs)
// and, on macOS, the network denied.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gate, killer, mutants } from './front-chain-mutants.mjs';

const root = new URL('..', import.meta.url).pathname;
const argv = process.argv.slice(2);
const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
const dist = resolve(opt('--dist') ?? join(root, 'dist'));
const space = opt('--space');
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const NO_NET = join(root, 'scripts/no-net.mjs');
const B3_BAR = 0.05; // doc 6: B3 must disagree with the key on at least this share of D
const pass = ['PATH', 'TMPDIR'].filter((k) => process.env[k]);
const home = mkdtempSync(join(tmpdir(), 'fcb-'));
const env = { HOME: home, ...Object.fromEntries(pass.map((k) => [k, process.env[k]])) };
const DENY = '(version 1)(allow default)(deny network*)';
const run = (args, deny) => {
  const o = { env, encoding: 'utf8', maxBuffer: 64e6 };
  return process.platform === 'darwin' && deny
    ? spawnSync('/usr/bin/sandbox-exec', ['-p', DENY, process.execPath, ...args], o)
    : spawnSync(process.execPath, args, o);
};

// One red control per stub, each REQUIRED to trip: a control left green means the guard cannot go red. The named
// bindings are made BEFORE the guard patches (a module loaded first), so only syncBuiltinESMExports() reaches them:
// that is what the named-import controls prove.
const early = (m, n) => `import { ${n} } from 'node:${m}';`;
const EARLY = 'data:text/javascript,' + encodeURIComponent([early('http', 'request'),
  early('child_process', 'spawn'), early('net', 'connect'), early('dns', 'lookup'),
  "globalThis.__named = { 'http.request': () => request('http://127.0.0.1:1'),",
  "  'child_process.spawn': () => spawn('true'), 'net.connect': () => connect(1, '127.0.0.1'),",
  "  'dns.lookup': () => lookup('a.test', () => {}) };"].join('\n'));
const named = (n) => `globalThis.__named['${n}']()`;
const CONTROLS = { 'http.request': named('http.request'),
  'child_process.spawn': named('child_process.spawn'), 'net.connect': named('net.connect'),
  'dns.lookup': named('dns.lookup'), fetch: "await fetch('http://127.0.0.1:1')",
  provider: 'await globalThis.__provider.chat({})' };
function control(name) {
  const mod = ['--input-type=module', '-e'];
  if (name === 'loopback') {
    const on = "connect(9, '127.0.0.1').on('error', (e) => console.log(e.code))";
    return /EPERM/.test(run([...mod, `${early('net', 'connect')} ${on}`], true).stdout);
  }
  const show = 'console.log(JSON.stringify(globalThis.__counters))';
  const code = `try { ${CONTROLS[name]} } catch {} ${show}`;
  const r = run(['--import', EARLY, '--import', NO_NET, ...mod, code], false);
  return JSON.parse(r.stdout.trim().split('\n').pop())[name] > 0;
}

async function child() {
  const t0 = Date.now();
  const fail = [];
  const { createFrontChain, datalog, FRONT_PROGRAM, FRONT_OBSERVED, FRONT_DOOR_JDM: jdm } =
    await import(pathToFileURL(join(dist, 'front-chain.mjs')));
  const { buildCatalogue, TOOL_CLASS } = await import('../src/front-door.mjs');
  const { memorySink } = await import('../src/front-chain.mjs');
  const R = await import('../test/reference/front-reference.mjs');
  const specFile = opt('--spec') ?? join(root, 'test/front-chain-spec.json');
  const spec = JSON.parse(readFileSync(specFile, 'utf8'));
  const sink = memorySink();
  const chain = createFrontChain({ sink });
  const real = chain.evaluate;
  const checked = datalog.checkProgram(datalog.parseProgram(FRONT_PROGRAM), FRONT_OBSERVED, {});
  const O1 = new Map(spec.vectors.map(([u, k, n, s, a, v, r]) => [[u, k, n, s, a].join(), [v, r]]));
  const yn = (b) => (b ? 'yes' : 'no');
  const b = (x) => (x === true || x === 'yes' ? 'y' : 'n');
  const o1Of = (kind, f) =>
    O1.get([b(f.unclassified), kind, b(f.has_need), b(f.any_sat), b(f.any_unavail)].join());
  const out = { spaces: {}, mix: { reachable: {}, all: {} }, asks: 0 };
  const count = (o, k) => { o[k] = (o[k] ?? 0) + 1; };

  // T: the 480 points of the input schema, against an independent matcher and the spec (O1).
  if (!space || space === 'T') {
    const inp = jdm.nodes.find((n) => n.type === 'inputNode');
    const props = JSON.parse(inp.content.schema).properties;
    const dom = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.enum]));
    const tbl = jdm.nodes.find((n) => n.type === 'decisionTableNode').content;
    const fired = new Set();
    let [o1, o2, n] = [0, 0, 0];
    const pts = Object.keys(dom)
      .reduce((ps, c) => ps.flatMap((q) => dom[c].map((v) => ({ ...q, [c]: v }))), [{}]);
    for (const p of pts) {
      const hit = tbl.rules.slice(0, -1)
        .filter((r) => tbl.inputs.every((i) => !r[i.id] || r[i.id] === JSON.stringify(p[i.field])));
      const z = await chain.zen(p);
      const reach = p.lm === 'ok' && p.chain === 'ok';
      const want = reach ? o1Of(p.kind, { unclassified: p.unclassified, has_need: p.has_need,
        any_sat: p.any_sat, any_unavail: p.any_unavail })
        : ['unknown', p.lm !== 'ok' ? 'U-lm-' + p.lm.replace('_', '-') : 'U-chain-' + p.chain];
      n++;
      if (hit.length === 1 && hit[0]._id === z.rule && z.rule === z.rule_trace) {
        o2++;
        fired.add(z.rule);
      }
      if (z.verdict === want[0] && z.rule === want[1]) o1++;
      count(out.mix.all, z.verdict);
      if (reach) count(out.mix.reachable, z.verdict);
      if (z.verdict === 'ask') out.asks++;
    }
    out.spaces.T = { cases: n, o1, o2 };
    if (fired.size !== 12) fail.push('T: ' + fired.size + ' of 12 rows fire');
  }
  // V: every state sequence (0-4 needs) x kind x unclassified, against the reference and the spec.
  if (!space || space === 'V') {
    const seqs = [[]];
    for (let len = 1; len <= 4; len++) for (let i = 0; i < 3 ** len; i++) {
      const at = (k) => ['SAT', 'UNAVAILABLE', 'BLOCKED'][Math.floor(i / 3 ** k) % 3];
      seqs.push(Array.from({ length: len }, (_, k) => at(k)));
    }
    let [o1, o2, n] = [0, 0, 0];
    for (const states of seqs) for (const kind of ['work', 'talk']) for (const u of [false, true]) {
      const f = { unclassified: u, has_need: states.length > 0, any_sat: states.includes('SAT'),
        any_unavail: states.includes('UNAVAILABLE') };
      const z = await chain.zen({ lm: 'ok', chain: 'ok', unclassified: yn(u), kind,
        has_need: yn(f.has_need), any_sat: yn(f.any_sat), any_unavail: yn(f.any_unavail) });
      const chk = { states: states.map((s) => ({ s })) };
      const ref = R.decide({ kind }, chk, { unclassified: u ? ['x'] : [] });
      n++;
      if (z.verdict === ref) o2++;
      if (z.verdict === o1Of(kind, f)[0] && z.rule === o1Of(kind, f)[1]) o1++;
    }
    out.spaces.V = { cases: n, o1, o2 };
  }

  // Generators: facts -> the REAL buildCatalogue (listed, overflow, unclassified are its own).
  // The named keys and one concrete name of each family row (learned__*, skill__*; mcp__* is the
  // MCP rows). classOf classifies a family name; weird.tool and weird.write stay unclassified.
  const fam = Object.keys(TOOL_CLASS).filter((k) => k.endsWith('*') && !k.startsWith('mcp__'))
    .map((k) => k.slice(0, -1) + 'kept');
  const names = [...Object.keys(TOOL_CLASS).filter((k) => !k.endsWith('*')), ...fam];
  const factsOf = (s) => ({ coding: [], acp: [], connectors: [], canWrite: s.cw ?? true,
    writable: s.wr ?? true, mode: s.md ?? 'edit',
    tools: [...(s.t ?? []).map((name) => ({ name, risk: 'read' })),
      ...(s.tw ?? []).map((name) => ({ name, risk: 'write' }))],
    mcp: (s.m ?? []).map(([name, trusted]) => ({ name, trusted })) });
  const goalOf = (list, kind = 'work') => ({ v: 1, kind, summary: 's', success: [],
    needs: list.map(([reach, effect, account, by], i) =>
      ({ facet: 'need_' + i, why: 'w', reach, effect, account, by })) });
  const NEEDS = ['files', 'outside', 'device']
    .flatMap((r) => ['read', 'write'].flatMap((e) => [false, true].map((a) => [r, e, a])));
  const ids = (s) => [...(s.t ?? []), ...(s.tw ?? []), ...(s.m ?? []).map((x) => x[0])];
  const pad = (i) => String(i).padStart(2, '0');
  const sized = Array.from({ length: 61 }, (_, i) => ['mcp__s__t' + pad(i), 'read']);
  const m1 = (m, cw, wr, md) => ({ m: [['m1', m]], cw, wr, md });
  const bad = [['bad name', 'read']];
  const two = [['a', 'write'], ['b', 'write']];
  const fx = [{}, { t: ['weird.tool'] }, { tw: ['weird.write'], cw: 0 },
    { t: ['web.read', 'weird.tool'] },
    ...names.flatMap((k) => [{ tw: [k] }, { t: [k] }, { tw: [k], cw: 0 }]),
    ...[null, 'read', 'write'].flatMap((m) =>
      [[1, 1, 'edit'], [0, 1, 'read'], [1, 0, 'edit'], [0, 0, 'read']].map((a) => m1(m, ...a))),
    { m: bad }, { m: sized }, { t: ['web.read'], m: bad }, { t: ['file.read'], m: bad },
    { t: ['web.read'], m: sized }, { m: two, cw: 0, md: 'read' }, { m: two },
    { t: ['file.read'], m: [['file.read', 'read']] },
    { t: ['web.read'], m: [['m1', 'write']], cw: 0, md: 'read' }];
  const dCases = () => {
    const out = fx.flatMap((s) => NEEDS.flatMap((nd) => [[], ['ghost'], ids(s).slice(0, 1),
      ids(s).slice(-1), [...ids(s)].reverse().slice(0, 2), [...ids(s).slice(0, 2), 'ghost']]
      .map((by) => [s, [[...nd, by]]])));
    for (const s of [m1('write', 1, 1, 'edit'), m1('write', 0, 1, 'read'),
      { t: ['web.read'], ...m1('read', 1, 1, 'edit') }]) {
      for (const a of NEEDS) for (const b of NEEDS) {
        out.push([s, [[...a, ['m1']], [...b, ['ghost']]]], [s, [[...a, []], [...b, ['m1']]]]);
      }
    }
    for (const s of fx.slice(0, 30)) out.push([s, [], 'talk'], [s, [], 'work']);
    return out;
  };
  let seed = 20261117;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const rCase = () => {
    const s = { t: [], tw: [], m: [], cw: rnd() < 0.5, wr: rnd() < 0.7,
      md: pick(['edit', 'read']) };
    for (let i = Math.floor(rnd() * 13); i > 0; i--) {
      const x = rnd();
      if (x < 0.03) s.t.push('weird.tool');
      else if (x < 0.5) s[rnd() < 0.5 ? 't' : 'tw'].push(pick(names));
      else s.m.push([rnd() < 0.2 ? 'bad id ' + i : 'mcp__s__t' + i, pick([null, 'read', 'write'])]);
    }
    s.t = [...new Set(s.t)];
    s.tw = [...new Set(s.tw)].filter((x) => !s.t.includes(x));
    const all = [...ids(s), 'ghost'];
    const x = rnd();
    if (x < 0.08) return [s, [], x < 0.04 ? 'talk' : 'work'];
    const by = () => Array.from({ length: Math.floor(rnd() * 4) }, () => pick(all));
    const needs = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => [...pick(NEEDS), by()]);
    return [s, needs, 'work'];
  };

  // D (every case of the finite space) and R (seeded): chain = O2 (reference) and O1 (spec),
  // proofs, coverage, baselines. Baselines only prove the generator discriminates (never a %).
  const base = { B1: () => 'plan', B2: () => 'cannot',
    B3: (g, cat) => {
      const easy = (n) => n.reach === 'files' || (n.reach === 'outside' && cat.web);
      return g.kind === 'talk' || !g.needs.length || g.needs.some(easy) ? 'plan' : 'cannot';
    } };
  const cell = () => ({ falseCannot: 0, falsePlan: 0 });
  out.baselines = Object.fromEntries(Object.keys(base).map((k) => [k,
    { plan: cell(), cannot: cell(), unavailable: cell() }]));
  const bins = () => ({ stages: {}, rows: {}, classes: {} });
  out.coverage = { D: bins(), R: bins(), twoNeed: 0, fixtures: {},
    perNeedIndependence: { checked: 0, violations: 0 } };
  out.proofs = { checked: 0, failed: 0 };
  out.retried = 0;
  out.doubleLimit = 0;
  let [evalMs, proofMs, evals, cap] = [0, 0, 0, null];
  chain.evaluate = (c, x) => {
    const t = performance.now();
    const ev = real(c, x);
    evalMs += performance.now() - t;
    evals++;
    cap = [x, ev];
    return ev;
  };
  const keys = (s) => ({ s: s.s, via: s.via, id: s.id, why: s.why, named: s.named });
  const WANT = [['stages', ['s1', 's2', 's3', 's4', 's5', 's6', 'blocked']],
    ['classes', ['plan', 'cannot', 'unavailable']],
    ['rows', ['P-unclassified', 'P-talk', 'P-no-needs', 'P-some-sat', 'C-all-blocked',
      'A-unavailable']]];
  async function sweep(name, cases, proveN) {
    const sp = out.coverage[name];
    let [o1, o2, disagree, proved, limited] = [0, 0, 0, 0, 0];
    for (const [s, list, kind] of cases) {
      const cat = buildCatalogue(factsOf(s));
      const goal = goalOf(list, kind);
      const r = await chain.run({ goal, cat, lm: 'ok', case: name });
      const chk = R.checkNeeds(goal, cat);
      const key = R.decide(goal, chk, cat);
      if (r.trace.input.chain === 'limit') { // the engine's wall-clock budget twice: the HARNESS
        limited++;
        out.doubleLimit++;
        if (limited <= 3) fail.push(`harness fault: double engine limit in ${name}`);
        continue;
      }
      const has = (st) => chk.states.some((x) => x.s === st);
      const f = { unclassified: cat.unclassified.length > 0, has_need: chk.states.length > 0,
        any_sat: has('SAT'), any_unavail: has('UNAVAILABLE') };
      if (isDeepStrictEqual(r.chk, chk) && r.verdict === key) o2++;
      else fail.push(name + ' differs from the reference: ' + JSON.stringify([s, list]));
      if (r.verdict === o1Of(goal.kind, f)[0] && r.rule === o1Of(goal.kind, f)[1]) o1++;
      for (const st of r.trace.derived?.states ?? []) count(sp.stages, st.via);
      count(sp.rows, r.rule);
      count(sp.classes, key);
      for (const [bn, fn] of Object.entries(base)) {
        const v = fn(goal, cat);
        if (v === 'cannot' && key !== 'cannot') out.baselines[bn][key].falseCannot++;
        if (v === 'plan' && key !== 'plan') out.baselines[bn][key].falsePlan++;
        if (bn === 'B3' && name === 'D' && v !== key) disagree++;
      }
      if (r.trace.derived?.limits?.retried) out.retried++;
      if (proved < proveN && cap) { // PROOFS (bench-only): every state and flag proven, re-checked
        proved++;
        const t = performance.now();
        let ok = true;
        for (const p of ['state', 'flag']) for (const tp of cap[1].db.all(p)) {
          const tree = datalog.proofTree(cap[1], cap[0], p, tp);
          ok &&= Boolean(tree) && datalog.checkProof(checked, cap[0], tree).ok;
        }
        proofMs += performance.now() - t;
        out.proofs.checked++;
        if (!ok) out.proofs.failed++;
      }
      if (name === 'D' && list.length === 2) {
        out.coverage.twoNeed++;
        for (const i of [0, 1]) {
          out.coverage.perNeedIndependence.checked++;
          const one = await chain.run({ goal: goalOf([list[i]]), cat, lm: 'ok' });
          if (!isDeepStrictEqual(keys(one.chk.states[0]), keys(r.chk.states[i]))) {
            out.coverage.perNeedIndependence.violations++;
          }
        }
      }
    }
    out.spaces[name] = { cases: cases.length, o1, o2, limited };
    // D and R both hold an ID-invalid MCP name and the sized 61-row fixture: read from the cases themselves, never a
    // label, and a space that lacks one is a failure.
    const have = (s) => ({ 'id-invalid-mcp': (s.m ?? []).some(([n]) => n.includes(' ')),
      'sized-61': ids(s).length > 60, 'family-tool': ids(s).some((x) => fam.includes(x)) });
    const FIX = ['id-invalid-mcp', 'sized-61', 'family-tool'];
    out.coverage.fixtures[name] = FIX.filter((k) => cases.some(([s]) => have(s)[k]));
    for (const w of FIX) {
      if (!out.coverage.fixtures[name].includes(w)) fail.push(`fixture ${w} missing from ${name}`);
    }
    if (name === 'D') {
      out.baselines.B3.disagreeD = disagree;
      if (disagree / cases.length < B3_BAR) {
        fail.push(`B3 disagrees on ${disagree} of ${cases.length} D cases, under ${B3_BAR}`);
      }
    }
    const min = name === 'D' ? 20 : 50;
    // a harness fault (limited) explains a gap: it is named once, not as coverage
    for (const [k, want] of WANT) for (const w of limited ? [] : want) {
      if ((sp[k][w] ?? 0) < min) fail.push(`coverage ${name} ${k} ${w}: ${sp[k][w] ?? 0} < ${min}`);
    }
  }
  if (!space || space === 'D') {
    await sweep('D', dCases(), Infinity);
  }
  if (!space || space === 'R') { // two fixed fixtures first (the real builder makes their stage s5)
    const want = [['outside', 'read', true, []]];
    const fixed = [{ m: sized }, { m: bad }].map((s) => [s, want, 'work']);
    await sweep('R', [...fixed, ...Array.from({ length: 29998 }, rCase)], 5000);
  }
  // PROGRAM MUTATION: the survivors must equal spec.equivalentMutants both ways and the killed/total the committed
  // gate. Full runs and --space M only (about 25 s). The seed is reset so the 300 random cases are the same in either.
  if (!space || space === 'M') {
    const mc = createFrontChain();
    const rl = mc.evaluate;
    const cases = [];
    seed = 7;
    const extra = [[{}, []], [{ t: ['weird.tool'] }, [['outside', 'read', true, []]]],
      [{ tw: ['weird.write'] }, [['device', 'write', false, []]]]];
    const named = spec.stages.map((c) => [c, [[...c.need, c.by]]]);
    const more = Array.from({ length: 300 }, rCase);
    for (const [s, list, kind] of [...named, ...dCases(), ...extra, ...more]) {
      let ctx;
      mc.evaluate = (c, x) => rl(c, (ctx = x));
      const [cat, goal] = [buildCatalogue(factsOf(s)), goalOf(list, kind)];
      await mc.run({ goal, cat, lm: 'ok' });
      const chk = R.checkNeeds(goal, cat);
      cases.push({ ctx, goal, cat, chk, n: list.length, verdict: R.decide(goal, chk, cat) });
    }
    const killedBy = killer({ datalog, observed: FRONT_OBSERVED, chain: mc, cases });
    const all = mutants(datalog.parseProgram(FRONT_PROGRAM));
    const alive = [];
    for (const m of all) if (!(await killedBy(m))) alive.push(m.id);
    out.mutation = gate(all, alive, spec);
    fail.push(...out.mutation.bad);
  }
  const per = (ms, n) => (ms * 1000) / Math.max(n, 1);
  const nonNull = sink.nonNull; // every line the sink saw, not the last 20
  // The zero-LM guard, where the chain RUNS: a counter above 0, a model call or any O1/O2 miss in
  // any space is a failure (unshift: the per-case lines above must not push them past the slice).
  const ctr = globalThis.__counters;
  const red = Object.entries(ctr ?? {}).filter(([, n]) => n > 0)
    .map(([k, n]) => `counter ${k} = ${n}`);
  if (!ctr) red.push('the no-net guard is not loaded');
  if (ctr?.provider > 0) red.push('lm.calls ' + ctr.provider + ' > 0');
  if (nonNull) red.push(nonNull + ' trace lines name a model (lm is not null)');
  for (const [sp, v] of Object.entries(out.spaces)) {
    for (const [key, n] of [['O1 (the spec)', v.o1], ['O2 (the reference)', v.o2]]) {
      if (n + (v.limited ?? 0) !== v.cases) {
        red.push(`${sp}: ${v.cases - n} of ${v.cases} differ from ${key}`);
      }
    }
  }
  fail.unshift(...red);
  Object.assign(out, { lm: { calls: 0, nonNullLines: nonNull }, linesWritten: sink.count,
    gaps: [{ name: 'A-feasibility-key', status: 'GAP' }], wallMs: Date.now() - t0,
    failures: fail.slice(0, 20),
    proofCost: { evalUsPerCase: per(evalMs, evals),
      proofUsPerCase: per(proofMs, out.proofs.checked) },
    scope: 'exhaustive within T, V and D; sampled in R (seed 20261117); never proved outside '
      + 'the table analysis' });
  return out;
}

let text = '';
if (argv.includes('--child')) {
  const out = await child();
  out.counters = globalThis.__counters;
  out.lm.calls = out.counters.provider;
  text = JSON.stringify(out) + '\n';
  process.exitCode = out.failures.length ? 1 : 0;
} else {
  let code = 0;
  const say = (m) => { process.stderr.write(m + '\n'); code = 1; };
  const only = opt('--control');
  if (only) say(control(only) ? 'tripped ' + only : 'the guard cannot go red for ' + only);
  else {
    const stamp = JSON.parse(readFileSync(join(dist, 'runtime.sources.json'), 'utf8'));
    const stale = Object.entries(stamp.sources)
      .filter(([f, h]) => sha(join(root, f)) !== h).map(([f]) => f);
    if (sha(join(dist, 'front-chain.mjs')) !== stamp.bundle) stale.push('dist/front-chain.mjs');
    if (stale.length) say('stale bundle: ' + stale.join(', ') + ' (run npm run build)');
    else {
      const os = process.platform === 'darwin' ? ['loopback'] : [];
      const names = [...Object.keys(CONTROLS), ...os];
      const dead = names.filter((n) => !control(n));
      if (dead.length) say('the guard cannot go red for ' + dead.join(', '));
      const self = fileURLToPath(import.meta.url);
      const kid = run(['--import', NO_NET, self, '--child', ...argv], true);
      let out = null;
      try { out = JSON.parse(kid.stdout.trim().split('\n').pop()); }
      catch { say('the bench child failed: ' + String(kid.stderr).slice(-300)); }
      if (out) {
        Object.assign(out, { childEnv: Object.keys(env), stale: false,
          osDeny: process.platform === 'darwin' ? 'ON' : 'ABSENT' });
        out.failures.forEach(say);
        text = JSON.stringify(out) + '\n';
      }
    }
  }
  process.exitCode = code;
}
process.stdout.write(text, () => process.exit(process.exitCode ?? 0));
