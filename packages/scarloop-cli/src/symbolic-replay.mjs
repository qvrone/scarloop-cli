// 2.4 `replay`: validate a recorded line, rebuild its goal and catalogue from its typed facts, run the closed chain
// again, compare.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exec, faultOf, strip } from './symbolic-chain.mjs';

const YN = ['yes', 'no'];
const TOP = ['v', 'at', 'runId', 'case', 'hash', 'lm', 'facts', 'derived', 'input', 'table', 'program', 'engine', 'verdict', 'rule', 'rule_trace', 'say', 'rule_ok', 'us'];
const IN = { lm: ['ok', 'invalid', 'timeout', 'writer', 'not_run'], chain: ['ok', 'limit', 'fault'], unclassified: YN, kind: ['work', 'talk'], has_need: YN, any_sat: YN, any_unavail: YN };
const root = new URL('..', import.meta.url).pathname;
const isO = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const arr = (x, f) => Array.isArray(x) && x.every(f);
const re = (r) => (x) => typeof x === 'string' && r.test(x);

// R-validate: closed enums, aliases ^i\d+$, groups ^g\d+$; a line that fails is TORN
export function torn(l) {
  if (!isO(l) || l.v !== 1) return 'v is not 1';
  const extra = Object.keys(l).find((k) => !TOP.includes(k));
  if (extra) return 'unknown key ' + extra;
  if (!isO(l.input) || Object.entries(IN).some(([k, e]) => !e.includes(l.input[k]))) return 'input is outside its closed enums';
  if (typeof l.hash !== 'string' || !isO(l.table) || !isO(l.program) || !isO(l.engine)) return 'a header field is missing';
  const [f, w] = [l.facts, l.facts?.world];
  const need = (n) => isO(n) && ['files', 'outside', 'device'].includes(n.reach) && ['read', 'write'].includes(n.effect) && typeof n.account === 'boolean' && arr(n.by, re(/^i\d+$/));
  const grp = (g) => isO(g) && /^g\d+$/.test(g.g) && ['builtin', 'mcp'].includes(g.kind) && ['read', 'write', 'none'].includes(g.effect) && YN.includes(g.ready) && YN.includes(g.listed)
    && arr(g.covers, re(/^[a-z_]+$/)) && arr(g.off, re(/^[a-z_]+$/));
  const named = (n) => isO(n) && /^n\d+$/.test(n.need) && Number.isInteger(n.pos) && /^i\d+$/.test(n.alias) && (n.grp === null || /^g\d+$/.test(n.grp));
  return f === null || (isO(f) && ['work', 'talk'].includes(f.goal?.kind) && arr(f.goal.needs, need) && f.goal.needs.length <= 4 && isO(w) && arr(w.groups, grp)
    && arr(w.named, named) && YN.includes(w.web) && YN.includes(w.overflow) && Number.isInteger(w.unclassified)) ? null : 'facts are outside their closed shapes';
}

// one catalogue row per DISTINCT named alias of a group, a filler row when none is named
export function rebuild(f) {
  const rows = f.world.groups.flatMap((g) => {
    const ids = [...new Set(f.world.named.filter((n) => n.grp === g.g).map((n) => n.alias))];
    return (ids.length ? ids : ['row_' + g.g]).map((id) => ({ id, kind: g.kind, effect: g.effect === 'none' ? null : g.effect, ready: g.ready === 'yes',
      covers: [...g.covers], off: g.off.length ? [...g.off] : null, listed: g.listed === 'yes' }));
  });
  const cat = { rows, listed: rows.filter((r) => r.listed).map((r) => r.id), web: f.world.web === 'yes', overflow: f.world.overflow === 'yes' ? 1 : 0,
    unclassified: Array.from({ length: f.world.unclassified }, (_, i) => 'u' + i) };
  const goal = { v: 1, kind: f.goal.kind, summary: 'replay', success: [],
    needs: f.goal.needs.map((n, i) => ({ facet: 'need_' + i, why: 'replay', reach: n.reach, effect: n.effect, account: n.account, by: n.by })) };
  return { goal, cat };
}

const unnamed = (l) => {
  const d = structuredClone(l.derived);
  const off = (d?.states ?? []).filter((s) => s.named === false);
  off.forEach((s) => delete s.alias);
  return { cut: off.length > 0, v: { ...strip(l), derived: d } };
};
const LAYERS = ['facts', 'derived', 'input', 'verdict', 'rule', 'say', 'rule_trace', 'hash'];
const WHY = { fault: 'an engine fault', limit: 'the engine time limit', rule: 'a failed decision table (ZEN) call (rule_ok false, rule ' };

export async function replayOne(deps, l, label, item = 'replay') {
  const bad = torn(l);
  if (bad) return { o: 'TORN', text: [`TORN: ${bad}; never replayed`] };
  if (l.facts === null) return { o: 'NOT REPLAYABLE', text: [`NOT REPLAYABLE (${l.input.lm}): the model step gave no goal, so there are no facts`] };
  const { goal, cat } = rebuild(l.facts);
  const x = await exec(deps, { item, case: label }, { goal, cat, lm: 'ok' }, {});
  const rows = `  rebuilt rows: ${cat.rows.map((r) => r.id).join(', ') || 'none'}`;
  const rec = faultOf(l);
  if (rec) {
    const now = faultOf(x.t) ? 'the engine faults on these facts too' : `${x.t.verdict.toUpperCase()} / ${x.t.rule} (today; information only, not a comparison)`;
    return { o: 'HARNESS FAULT RECORDED', text: [`HARNESS FAULT RECORDED: the recorded run had ${WHY[rec]}${rec === 'rule' ? `${l.rule}): the zen call threw or gave an unknown row` : ''}`, '  now: ' + now, rows] };
  }
  if (x.nr || x.limit) return { o: 'NOT RUN', text: ['NOT RUN (engine limit while replaying): re-run when the machine is idle'] };
  if (x.fault || x.ruleBad) return { o: 'ENGINE FAULT', fk: x.fault ? 'fault' : 'rule', bad: true, text: ['ENGINE FAULT: the engine raised an error on a valid line; run `scarloop symbolic self-check`'] };
  const cut = (k, v) => String(v).slice(0, k === 'engine' ? 99 : 8);
  const stale = [['table', l.table.sha, x.t.table.sha], ['program', l.program.sha, x.t.program.sha], ['engine', JSON.stringify(l.engine), JSON.stringify(x.t.engine)]].filter(([, a, b]) => a !== b);
  const [a, b] = [unnamed(l), unnamed(x.t)];
  const diff = LAYERS.find((k) => JSON.stringify(a.v[k]) !== JSON.stringify(b.v[k]));
  if (stale.length) {
    return { o: 'STALE', text: [`STALE: made by another build: ${stale.map(([k, p, q]) => `${k} ${cut(k, p)} (recorded) vs ${cut(k, q)} (today)`).join('; ')}`,
      `  re-derived anyway: ${diff ? 'another line (layer ' + diff + ')' : 'same line'}`, rows] };
  }
  if (diff) return { o: 'DIFFERENT', bad: true, text: [`DIFFERENT: first changed layer ${diff}`, `  recorded ${l.verdict} / ${l.rule}; re-derived ${x.t.verdict} / ${x.t.rule}`, rows] };
  const s6 = a.cut ? ['  not compared: the s6 alias of an unnamed off row (no id for it)'] : [];
  return { o: 'SAME', text: ['SAME', '  same engine, same answer again: this shows the engine is deterministic, not that the answer is right', rows, ...s6] };
}

const parse = (t) => { try { return JSON.parse(t); } catch { return { v: 'torn' }; } };

export async function run(S, args) {
  const has = (n) => args.includes(n);
  const val = (n) => args[args.indexOf(n) + 1];
  const jl = (f) => { try { return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []; } catch (e) { throw Object.assign(new Error(`replay: cannot read ${f} (${e.code})`), { exit: S.deps.exitCodes?.USAGE ?? 2 }); } };
  if (has('--file') && !val('--file')) return S.refuse('replay: --file needs a path');
  const real = join(S.deps.scarloopHome, 'data/front-chain/front-chain.jsonl');
  const cons = join(S.dir, 'front-chain.jsonl');
  let name, rows;
  if (has('--golden')) {
    if (!existsSync(join(root, 'test/golden/front-chain.json'))) return S.say('golden lines are not shipped on an installed copy; self-check D compares the key hashes instead');
    const g = ['front-chain.json', 'front-chain-family.json'].flatMap((f) => (existsSync(join(root, 'test/golden', f)) ? JSON.parse(readFileSync(join(root, 'test/golden', f), 'utf8')) : []));
    [name, rows] = ['the sealed golden lines', g.map((c) => ({ label: c.case, l: c.line }))];
  } else {
    const [file, what] = has('--file') ? [val('--file'), 'file'] : has('--real') ? [real, 'real record'] : has('--console') ? [cons, 'console record']
      : jl(real).length ? [real, 'real record'] : [cons, 'console record (no real record yet)'];
    if (!jl(file).length) return S.say(`no captured runs yet in the ${what}: ${file}`);
    [name, rows] = [`${what}: ${file}`, jl(file).map((t, i) => ({ label: '#' + (i + 1), l: parse(t) }))];
  }
  S.say(`replay source: ${name}`);
  const pos = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--file');
  const sel = has('--all') ? rows : !pos || pos === 'last' ? [rows.at(-1)] : /^\d+$/.test(pos) ? [rows[Number(pos) - 1]] : rows.filter((r) => r.l.runId === pos);
  if (!sel.length || sel.some((r) => !r)) return S.refuse('replay: no such line');
  const count = {};
  const ns = [];
  for (const r of sel) {
    const x = await replayOne(S.deps, r.l, r.label);
    count[x.o] = (count[x.o] ?? 0) + 1;
    if (!has('--all')) S.say(`line ${r.label} (hash ${String(r.l.hash).slice(0, 8)}): ${x.text[0]}`, ...x.text.slice(1));
    else if (x.o !== 'SAME' && ns.length < 8) ns.push(r.label + ': ' + x.text[0].slice(0, 80));
    S.exit = Math.max(S.exit, x.bad ? 7 : x.o === 'NOT RUN' ? 1 : 0);
  }
  if (has('--all')) S.say(...['SAME', 'DIFFERENT', 'STALE', 'NOT REPLAYABLE', 'HARNESS FAULT RECORDED', 'NOT RUN', 'ENGINE FAULT', 'TORN'].map((k) => `${count[k] ?? 0} ${k}`), ...ns.map((l) => '  ' + l));
}
