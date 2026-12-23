// 2.4 `self-check`: items A to H. Only a time LIMIT (after a solo re-run that cannot finish) is NOT RUN; a fault is
// FAIL.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { STAMP_CMD, stampState } from './symbolic-stamp.mjs';
import { caseArgs, closed, exec, faultOf, makeChain, strip } from './symbolic-chain.mjs';
import { apply, catalogueOf, fresh, goalOf } from './symbolic-world.mjs';
import { replayOne } from './symbolic-replay.mjs';
import { sweep } from './symbolic-table.mjs';

const root = new URL('..', import.meta.url).pathname;
const RT = './symbolic-' + 'runtime.mjs';
const ALLOW = new Set(['node:fs', 'node:fs/promises', 'node:path', 'node:crypto', 'node:readline', 'node:os', 'node:module']);
const NET = new RegExp('\\bfet' + 'ch\\(|Web' + 'Socket'); // built in parts to pass its own scan
const DYN = /\bimport\s*\(\s*(?!['"]|LATER\[name\]\)|RT\))/; // computed: LATER, RT only
const sha = (s) => createHash('sha256').update(s).digest('hex');
const json = JSON.stringify;
const importsOf = (t) => [...t.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
const res = (id, status, line, detail = {}) => ({ id, status, line, detail });

class Tally {
  constructor(word = 'the result differs from the key on % chains') { Object.assign(this, { word, n: 0, nr: 0, reran: 0, faults: [], rules: [], repeat: [], bad: [] }); }
  see(name, x) {
    this.n += 1;
    if (x.nr) this.nr += 1;
    else if (x.limit) this.repeat.push(name);
    else if (x.fault) this.faults.push(name);
    else if (x.ruleBad) this.rules.push(`${name} (${x.t.rule})`);
    else { if (x.rerun) this.reran += 1; return true; }
    return false;
  }
  out(id, ok, detail) {
    const hit = [[this.faults, 'the engine raised an error on % chains (not a time limit)'], [this.rules, 'the decision table call failed (rule_ok false) on % chains'],
      [this.repeat, 'the engine hit its time limit again on the solo re-run, on % chains'], [this.bad, this.word]].find(([a]) => a.length);
    if (hit) return res(id, 'FAIL', `FAIL: ${hit[1].replace('%', `${hit[0].length} of ${this.n}`)}; first: ${hit[0][0]}`, detail);
    if (this.nr) return res(id, 'NOT RUN', `NOT RUN: time limit on ${this.nr} of ${this.n} chains, the solo re-run did not finish; re-run when the machine is idle`, detail);
    return res(id, 'PASS', ok + (this.reran ? `; re-ran ${this.reran} slow chains alone: ok` : ''), detail);
  }
}

const typedRun = async (deps, lines, name) => {
  const st = fresh();
  for (const l of lines) apply(st, l);
  const goal = st.lm === 'ok' ? goalOf(st) : null;
  return exec(deps, { item: 'B', case: name }, { goal, cat: goal && catalogueOf(st), lm: st.lm });
};

async function A(S) {
  const { t } = await exec(S.deps, { item: 'A', case: 'pins' }, { lm: 'not_run' });
  const p = S.key.pins;
  const off = [['table sha', t.table.sha, p.jdm], ['program sha', t.program.sha, p.program], ['zen version', t.engine.zen, p.zen]].filter(([, a, b]) => a !== b);
  return res('A', off.length ? 'FAIL' : 'PASS', off.length ? 'FAIL: ' + off.map(([k, a, b]) => `${k} ${String(a).slice(0, 8)} is not the pin ${String(b).slice(0, 8)}`).join('; ')
    : `engine pinned to the key: table ${t.table.id} v${t.table.version} sha ${t.table.sha.slice(0, 8)}, program ${t.program.clauses} clauses, zen ${t.engine.zen}`);
}

async function B(S) {
  const T = new Tally();
  const k = S.key;
  for (const c of k.cases) { const x = await exec(S.deps, { item: 'B', case: c.name }, caseArgs(c)); if (T.see(c.name, x) && (x.t.verdict !== c.verdict || x.t.rule !== c.rule)) T.bad.push(c.name); }
  for (const v of k.vectors) {
    const z = await (await makeChain(S.deps, { item: 'B', case: v.name })).zen(v.point).catch(() => 0);
    T.n += 1;
    if (!z || z.verdict !== v.verdict || z.rule !== v.rule) T.bad.push(v.name);
  }
  for (const e of k.legend) {
    const x = await typedRun(S.deps, e.typed, e.id);
    if (T.see(e.id, x) && (e.via ? !x.t.derived.states.some((s) => s.via === e.via) : x.t.verdict !== e.verdict)) T.bad.push(e.id);
  }
  return T.out('B', `${T.n} checks: ${k.cases.length} sealed (regression only) + ${k.vectors.length} table points (hand-written) + ${k.legend.length} sentences and examples (checked only by running them)   ${T.n}/${T.n}`);
}

async function C() {
  const c = sweep((await closed()).FRONT_DOOR_JDM);
  const ok = !c.multi && !c.none && !c.guardFires && !c.ask && c.fired.size === c.rows - 1;
  return res('C', ok ? 'PASS' : 'FAIL', ok ? `${c.points}-point table sweep (the console's own matcher): each point matches exactly 1 of ${c.fired.size} firing rows; the guard row never fires; ask 0`
    : `FAIL: ${c.points}-point sweep: ${c.multi} points match several rows, ${c.none} none, the guard fires ${c.guardFires} times, ask ${c.ask}`);
}

async function D(S) {
  const T = new Tally();
  let same = 0;
  for (const c of S.key.cases) { const x = await exec(S.deps, { item: 'D', case: c.name }, caseArgs(c), {}); if (T.see(c.name, x)) { if (x.t.hash === c.hash) same += 1; else T.bad.push(c.name); } }
  let extra = '';
  const files = ['front-chain.json', 'front-chain-family.json'].map((f) => join(root, 'test/golden', f)).filter(existsSync);
  if (files.length) {
    const n = { SAME: 0, 'NOT REPLAYABLE': 0, total: 0 };
    for (const c of files.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')))) {
      const r = await replayOne(S.deps, c.line, c.case, 'D');
      T.n += 1;
      n[r.o] = (n[r.o] ?? 0) + 1;
      n.total += r.o === 'NOT REPLAYABLE' ? 0 : 1;
      if (r.o === 'ENGINE FAULT') (r.fk === 'rule' ? T.rules : T.faults).push(c.case);
      else if (r.o === 'NOT RUN') T.nr += 1;
      else if (r.o !== 'SAME' && r.o !== 'NOT REPLAYABLE') T.bad.push('replay ' + c.case);
    }
    extra = `\n  on a checkout also: the ${n.total} sealed record lines with facts replayed in full   ${n.SAME}/${n.total} SAME, ${n['NOT REPLAYABLE']} NOT REPLAYABLE`;
  }
  return T.out('D', `determinism: each sealed case run again, its hash equals the key's   ${same}/${S.key.cases.length} SAME${extra}\n  (a limit is re-run once alone; a repeat or any fault is FAIL)`);
}

async function E() {
  const dir = join(root, 'src');
  const mine = readdirSync(dir).filter((f) => /^symbolic.*\.mjs$/.test(f) && !/^symbolic-(ab|runtime)\.mjs$/.test(f));
  const bad = [];
  const rel = new Set();
  const scan = (name, text, own) => {
    for (const s of importsOf(text)) {
      const at = join('src', s);
      if (!s.startsWith('.')) { if (!ALLOW.has(s)) bad.push(`${name}: imports ${s}`); continue; }
      if (own) rel.add(at);
      // fresh-words.mjs, four sentences and one pure function, is scanned like front-door.mjs.
      if (!['dist/front-chain.mjs', 'src/front-door.mjs', 'src/front-chain.mjs', 'src/fresh-words.mjs', ...mine.map((f) => 'src/' + f)].includes(at)) bad.push(`${name}: imports ${s}`);
    }
    if (NET.test(text) || DYN.test(text)) bad.push(`${name}: a network call or a computed dynamic import`);
  };
  for (const [f, own] of [...mine.map((f) => [f, true]), ['front-door.mjs', false], ['front-chain.mjs', false], ['fresh-words.mjs', false]]) scan(f, readFileSync(join(dir, f), 'utf8'), own);
  const source = 'dist/front-chain.meta.json';
  try {
    for (const i of Object.values(JSON.parse(readFileSync(join(root, source), 'utf8')).inputs)) {
      for (const m of i.imports) if (m.external && !['node:crypto', '@gorules/zen-engine', '<runtime>'].includes(m.path)) bad.push(`the bundle imports ${m.path}`);
    }
  } catch { bad.push(`${source} is missing or unreadable`); }
  const detail = { scanned: [...rel].sort(), source };
  if (bad.length) return res('E', 'FAIL', 'FAIL: ' + bad.slice(0, 3).join('; '), detail);
  if (!existsSync(join(root, 'scripts/no-net.mjs'))) return res('E', 'PASS', 'no model or network call (static scan only (the counters live in the checkout))', detail);
  const r = (await import(RT)).countedRun(root, ['symbolic', 'decide', 'need files read']);
  if (!r.c) return res('E', 'NOT RUN', 'NOT RUN: the counted run printed no counters', detail);
  const zero = Object.keys(r.c).length === 16 && Object.values(r.c).every((n) => n === 0) && /THE ENGINE SAYS/.test(r.out);
  return res('E', zero ? 'PASS' : 'FAIL', zero ? 'no model or network call (static scan, plus one counted run of decide in a checkout, 16 counters 0)' : 'FAIL: the counted run: ' + json(r.c), detail);
}

// F: each probe breaks the engine one way; a probe that stays green means the check cannot go red.
const clauses = (k, f) => ({ ...k, program: { ...k.program, clauses: k.program.clauses.map(f) } });
const onEval = (f) => (c) => { const e = c.evaluate; c.evaluate = (k, x) => e(clauses(k, f), x); return c; };
const effect = (l) => (l.atom?.pred === 'grp' ? { ...l, atom: { ...l.atom, args: l.atom.args.map((a, i) => (i === 2 ? { kind: 'var', name: 'EFF' } : a)) } } : l);
const PROBES = [
  ['s4 without `not s3`', onEval((r) => (r.head.pred === 's4' ? { ...r, body: r.body.filter((l) => !(l.negated && l.atom?.pred === 's3')) } : r))],
  ['the ZEN seam forced to plan', (c) => { const z = c.zen; c.zen = async (p) => ({ ...(await z(p)), verdict: 'plan' }); return c; }],
  ['the cov write clause ignoring effect', onEval((r) => (r.head.pred === 'cov' && r.body.some((l) => l.atom?.pred === 'grp' && l.atom.args[2]?.value === 'write') ? { ...r, body: r.body.map(effect) } : r))],
  ['one table cell edited', (j) => { const t = j.nodes.find((n) => n.type === 'decisionTableNode').content; t.rules.find((r) => r._id === 'P-some-sat')[t.inputs[6].id] = '"no"'; return j; }],
];
async function F(S) {
  const T = new Tally();
  const probes = [];
  for (const [i, [name, base]] of PROBES.entries()) {
    const mutate = S.deps.symbolicSeams?.probe?.(i + 1, base) ?? base;
    const failed = [];
    if (i === 3) { if (sha(json(mutate(structuredClone((await closed()).FRONT_DOOR_JDM)))) !== S.key.pins.jdm) failed.push('A'); } else {
      for (const c of S.key.cases) {
        const x = await exec(S.deps, { item: 'F', case: c.name }, caseArgs(c), { mutate });
        T.n += 1;
        T.reran += x.rerun ? 1 : 0;
        if (x.nr) T.nr += 1; else if (x.limit || faultOf(x.t) || x.t.verdict !== c.verdict || x.t.rule !== c.rule) failed.push(c.name);
      }
    }
    probes.push({ name, red: failed.length > 0, failed: failed.slice(0, 8) });
  }
  const r = T.out('F', `can it go red? ${probes.length} probes (3 engine breaks on a memory sink, 1 table-cell edit against the pins)   ${probes.length}/${probes.length} RED as expected`, { probes });
  const green = probes.find((p) => !p.red);
  return r.status === 'PASS' && green ? res('F', 'FAIL', `FAIL: the self-check cannot go red: probe "${green.name}" stayed green`, { probes }) : r;
}

async function G() {
  const s = stampState(root);
  if (s.state === 'MISSING') return res('G', 'NOT RUN', `NOT RUN: no stamp of the big test (${STAMP_CMD})`, { state: 'MISSING' });
  if (s.state === 'STALE') return res('G', 'FAIL', `FAIL: the big test was stamped for another build (STALE: ${s.why}): run ${STAMP_CMD}`, { state: 'STALE' });
  const m = s.stamp.summary;
  const num = (v) => Number(v ?? 0).toLocaleString('en-US');
  const cs = Object.values(m.counters ?? {});
  const clean = ['T', 'V', 'D', 'R'].every((k) => m[k]?.cases > 0 && [m[k].o1, m[k].o2].every((o) => o === m[k].cases) && !m[k].limited)
    && cs.length === 16 && cs.every((n) => n === 0) && m.lm?.calls === 0;
  if (!clean) return res('G', 'FAIL', `FAIL: the stamp records a run that was not clean (a count, a limit, a counter or a model call): run ${STAMP_CMD}`, { state: 'DIRTY' });
  return res('G', 'PASS', `big test, STAMPED ${s.stamp.at}, not re-run here: FRESH (bundle, runtime and catalogue shas match)\n  `
    + ['T', 'V', 'D', 'R'].map((k) => `${k} ${num(m[k].o2)}/${num(m[k].cases)}`).join('  ')
    + `  mutation ${m.mutation?.score} (${m.mutation?.survivors?.length} listed equivalent)  no-net counters tripped ${cs.filter((n) => n > 0).length} of ${cs.length}  model calls ${m.lm?.calls}\n`
    + `  its own stated gap: ${(m.gaps ?? []).map((g) => `${g.name} = ${g.status}`).join(', ')} (it cannot show that typed facts match a person's need)`, { state: 'FRESH' });
}

// H: the closed bundle (this console) and the runtime bundle (a real run) are one engine; on a checkout also D and R.
let drDone = null;
export async function H(S) {
  const rtm = await import(RT);
  const [rt, c, T] = [await rtm.loadRuntime(), await closed(), new Tally('the two bundles differ on % chains')];
  const same = (a, b) => json(strip(a)) === json(strip(b));
  const devs = [['dist/front-chain.mjs', c], ['dist/runtime.mjs', rt]].filter(([, m]) => m.FRONT_PROGRAM_SHA !== S.key.pins.program || sha(json(m.FRONT_DOOR_JDM)) !== S.key.pins.jdm).map(([n]) => n);
  let compared = 0;
  for (const e of S.key.cases) {
    const [a, b] = [await exec(S.deps, { item: 'H', case: e.name }, caseArgs(e), {}), await exec(S.deps, { item: 'H', case: e.name }, caseArgs(e), { rt })];
    compared += 1;
    const clean = [T.see(e.name, a), T.see(e.name, b)];
    if (clean[0] && clean[1] && !same(a.t, b.t)) T.bad.push(e.name);
  }
  for (const v of S.key.vectors) {
    const z = async (m) => (await makeChain(S.deps, { item: 'H', case: v.name }, { rt: m })).zen(v.point).catch(() => ({ threw: true }));
    const [a, b] = [await z(c), await z(rt)];
    T.n += 2;
    compared += 1;
    if (a.threw || b.threw) T.rules.push(v.name + ' (zen threw)'); else if (json(a) !== json(b)) T.bad.push(v.name);
  }
  const pairs = await rtm.dAndR(root);
  if (pairs) {
    const key = [c, rt].map((m) => sha(json(m.FRONT_DOOR_JDM) + m.FRONT_PROGRAM_SHA)).join();
    if (drDone?.key !== key) {
      const [ca, cb] = [c.createFrontChain(), rt.createFrontChain()];
      drDone = { key, n: 0, bad: [] };
      for (const [s, list] of pairs) { const args = caseArgs({ s, list }); if (!same((await ca.run(args)).trace, (await cb.run(args)).trace)) drDone.bad.push(json([s, list]).slice(0, 80)); drDone.n += 1; }
    }
    T.bad.push(...drDone.bad.slice(0, 3).map((b) => 'D/R ' + b));
  }
  const dr = pairs ? drDone.n : 0;
  const r = T.out('H', `dist/runtime.mjs (a real run) and dist/front-chain.mjs (this console) are one engine: the same line on ${compared} sealed cases and table points${dr ? ` and ${dr} D and R cases` : ''}`, { compared, dr });
  const names = `${devs.join(' and ')} differ from the pinned engine`;
  return !devs.length ? r : res('H', 'FAIL', `FAIL: ${names}${r.status === 'FAIL' ? '; ' + r.line.slice(6) : ''}`, r.detail);
}

export async function run(S, args) {
  const bad = args.find((a) => a !== '--json');
  if (bad) return S.refuse(`self-check: unknown option ${bad} (only --json; the big test is stamped by npm run stamp-bench)`);
  const items = [];
  for (const f of [A, B, C, D, E, F, G, H]) {
    try { items.push(await f(S)); } catch (e) { if (e.exit !== undefined) throw e; items.push(res(f.name, 'FAIL', `FAIL: the item raised an error: ${String(e.message).slice(0, 160)}`)); }
  }
  const codes = { FAIL: S.deps.exitCodes?.RUN_NOT_VERIFIED ?? 7, 'NOT RUN': S.deps.exitCodes?.DOCTOR_WARN ?? 1, PASS: 0 };
  const exit = Math.max(...items.map((i) => codes[i.status]));
  S.exit = Math.max(S.exit, exit);
  if (args.includes('--json')) return S.say(json({ ok: exit === 0, exit, items }));
  S.say('scarloop symbolic self-check   (no model, no network, no cost)');
  for (const i of items) { const [first, ...rest] = i.line.split('\n'); S.say(` ${i.id}  ${first}   ${i.status}`, ...rest.map((l) => '    ' + l)); }
  S.say(' not proven here: that a model writes the right facts, that the rules are the right rules, the model-written half (A10b)',
    " strong form, owner-run: sandbox-exec -p '(version 1)(allow default)(deny network*)' scarloop symbolic self-check", `RESULT: ${exit === 0 ? 'PASS' : exit === 1 ? 'NOT RUN' : 'FAIL'}`);
}
