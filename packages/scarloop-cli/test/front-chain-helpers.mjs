// test helpers. Not a test file. No model is called. INTERFACES ASSUMED (the doc names the seams, not every signature;
// the builder meets these or edits this header): dist/runtime.mjs exports createFrontChain, FRONT_DOOR_JDM,
// FRONT_PROGRAM_SHA, FACTS_V, uncovered, deadRows, canReach and checkLocalTables; dist/front-chain.mjs (the closed
// small bundle) adds FRONT_PROGRAM, FRONT_OBSERVED, datalog. chain = createFrontChain({sink?});
// chain.evaluate(checked, ctx) and chain.zen(input) are MUTABLE seams, read per call. await chain.run({goal, cat, lm,
// runId?, case?}) -> {chk, verdict, say, rule, trace}; trace = the doc section 5 line. await chain.zen(point) ->
// {verdict, rule, say, rule_trace}; throws outside the closed schema. src/front-chain.mjs: createFileSink(dir,
// {cap?}), memorySink(): write(line) -> {ok, message?}; captureGaps(events, trace). src/front-door.mjs exports
// SAY_TEMPLATES; deps.frontChain = {evaluate, zen} sets the harness chain's seams. scripts/front-chain-bench.mjs
// [--json] [--space T|V|D|R] [--control name] [--dist dir] prints the summary JSON.
import './temp-root.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { need, goalOf } from './front-helpers.mjs';

export * from './front-helpers.mjs';
export const root = new URL('..', import.meta.url).pathname;
export const spec = JSON.parse(readFileSync(root + 'test/front-chain-spec.json', 'utf8'));
const MISSING = ' does not exist yet (A8-min is not built)';
// merge-fix: the feature's own added lines, per pinned file (spec.featureFiles); shared files are read at spec.featureTip.
export const featureRows = (exempt) => { const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }); const m = new Map();
  for (const f of spec.featureFiles.filter((x) => !exempt(x))) m.set(f, git('diff', '-U0', '--relative', spec.baseCommit, ...(spec.featureShared.includes(f) ? [spec.featureTip] : []), '--', f).split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1))); return m; };
export const read = (rel) => { try { return readFileSync(root + rel, 'utf8'); } catch { throw new Error(rel + MISSING); } };
export async function load(rel) {
  try { return await import(root + rel); } catch (e) { throw /Cannot find|ENOENT/.test(String(e?.message)) ? new Error(rel + MISSING + ': ' + e.message.slice(0, 120)) : e; }
}
export const rt = async () => { const m = await load('dist/runtime.mjs'); if (!m.createFrontChain) throw new Error('dist/runtime.mjs exports no createFrontChain (A8-min is not built)'); return m; };
export const mkChain = async (o) => (await rt()).createFrontChain(o);
export const bundle = () => load('dist/front-chain.mjs');
export const ref = () => load('test/reference/front-reference.mjs');
export const door = () => load('src/front-door.mjs');

/** Facts from a short spec: t/tw ready read/write builtins, m [name, trusted], cw canWrite, wr writable, md mode. */
export const factsOf = (s = {}) => ({ tools: [...(s.t ?? []).map((name) => ({ name, risk: 'read' })), ...(s.tw ?? []).map((name) => ({ name, risk: 'write' }))],
  coding: [], mcp: (s.m ?? []).map(([name, trusted]) => ({ name, trusted })), canWrite: s.cw ?? true, writable: s.wr ?? true, mode: s.md ?? 'edit', acp: [], connectors: [] });
export const catOf = async (s) => (await door()).buildCatalogue(factsOf(s));
export const goalFrom = (list, extra) => goalOf(list.map(([r, e, a, by], i) => need('need_' + i, r, e, a, by)), extra);
export const runOn = async (chain, s, list, lm = 'ok') => { const cat = await catOf(s); const goal = goalFrom(list); return { cat, goal, r: await chain.run({ goal, cat, lm }) }; };

/** The two tests that called checkNeeds and decide drive the chain through this. */
export const chainCheck = async (goal, cat) => { const r = await (await mkChain()).run({ goal, cat, lm: 'ok' }); return { chk: r.chk, verdict: r.verdict, rule: r.rule }; };

export const DOM = { lm: ['ok', 'invalid', 'timeout', 'writer', 'not_run'], chain: ['ok', 'limit', 'fault'], unclassified: ['yes', 'no'], kind: ['work', 'talk'],
  has_need: ['yes', 'no'], any_sat: ['yes', 'no'], any_unavail: ['yes', 'no'] };
export const points = () => Object.keys(DOM).reduce((ps, c) => ps.flatMap((p) => DOM[c].map((v) => ({ ...p, [c]: v }))), [{}]);
export const tableRows = async () => (await rt()).FRONT_DOOR_JDM.nodes.find((n) => n.type === 'decisionTableNode').content;
export const rowHits = (t, p) => t.rules.filter((r) => t.inputs.every((i) => (r[i.id] ?? '') === '' || r[i.id] === JSON.stringify(p[i.field])));
export const cell = (t, row, field) => JSON.parse(row[t.outputs.find((o) => o.field === field).id]);

const prng = (a) => () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const idsOf = (s) => [...(s.t ?? []), ...(s.tw ?? []), ...(s.m ?? []).map((x) => x[0])];
export const NEEDS = ['files', 'outside', 'device'].flatMap((r) => ['read', 'write'].flatMap((e) => [false, true].map((a) => [r, e, a])));
/** The named TOOL_CLASS keys, one concrete name of each family row (learned__*, skill__*; classOf classifies them) and two names outside the census (weird.tool read, weird.write write), so P-unclassified stays exercised. */
const toolNames = ({ TOOL_CLASS }) => { const k = Object.keys(TOOL_CLASS); return [...k.filter((x) => !x.endsWith('*')), ...k.filter((x) => x.endsWith('*') && !x.startsWith('mcp__')).map((x) => x.slice(0, -1) + 'kept'), 'weird.tool', 'weird.write']; };
/** D: every TOOL_CLASS row class and MCP row variant (incl. an ID-invalid name, 61 rows, a duplicate id) x 12 need classes x by sets; plus two-need cases. */
export async function dCases() {
  const names = toolNames(await door());
  const m1 = (m, cw, wr, md) => ({ m: [['m1', m]], cw, wr, md });
  const fx = [{}, ...names.flatMap((k) => [{ tw: [k] }, { t: [k] }]),
    ...[null, 'read', 'write'].flatMap((m) => [[1, 1, 'edit'], [0, 1, 'read'], [1, 0, 'edit'], [0, 0, 'read']].map((a) => m1(m, ...a))),
    { m: [['bad name', 'read']] }, { m: Array.from({ length: 61 }, (_, i) => ['mcp__s__t' + String(i).padStart(2, '0'), 'read']) },
    { m: [['a', 'write'], ['b', 'write']], cw: 0, md: 'read' }, { m: [['a', 'write'], ['b', 'write']] }, { t: ['file.read'], m: [['file.read', 'read']] }, { t: ['web.read'], m: [['m1', 'write']], cw: 0, md: 'read' }];
  const out = fx.flatMap((s) => NEEDS.flatMap((nd) => { const ids = idsOf(s); return [[], ['ghost'], ids.slice(0, 1), ids.slice(-1), [...ids].reverse().slice(0, 2), [...ids.slice(0, 2), 'ghost']].map((by) => [s, [[...nd, by]]]); }));
  for (const s of [m1('write', 1, 1, 'edit'), m1('write', 0, 1, 'read'), { t: ['web.read'], ...m1('read', 1, 1, 'edit') }]) for (const a of NEEDS) for (const b of NEEDS) out.push([s, [[...a, ['m1']], [...b, ['ghost']]]], [s, [[...a, []], [...b, ['m1']]]]);
  return out;
}
/** R: seeded random catalogues (0-12 rows, ids from every row class), 1-4 needs, by up to 3 incl. ghosts and repeats. */
export async function rCases(seed, n) {
  const names = toolNames(await door()); const rnd = prng(seed); const pick = (a) => a[Math.floor(rnd() * a.length)];
  // doc 6: R holds the two fixtures the random rows cannot make: a 61-row catalogue and an ID-invalid MCP name (both stage s5).
  const fixed = [{ m: Array.from({ length: 61 }, (_, i) => ['mcp__s__t' + String(i).padStart(2, '0'), 'read']) }, { m: [['bad name', 'read']] }].map((s) => [s, [['outside', 'read', true, []]]]);
  return [...fixed, ...Array.from({ length: n }, () => {
    const rows = Math.floor(rnd() * 13); const s = { t: [], tw: [], m: [], cw: rnd() < 0.6, wr: rnd() < 0.7, md: pick(['edit', 'read']) };
    for (let i = 0; i < rows; i++) { if (rnd() < 0.5) s[rnd() < 0.5 ? 't' : 'tw'].push(pick(names)); else s.m.push([rnd() < 0.2 ? 'bad id ' + i : 'mcp__s__t' + i, pick([null, 'read', 'write'])]); }
    s.t = [...new Set(s.t)]; s.tw = [...new Set(s.tw)].filter((x) => !s.t.includes(x)); const ids = [...idsOf(s), 'ghost'];
    return [s, Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => [...pick(NEEDS), Array.from({ length: Math.floor(rnd() * 4) }, () => pick(ids))])];
  })];
}
/** The chain must equal the reference on the whole chk and the verdict (O2). */
export async function same(chain, [s, list], assert) {
  const R = await ref(); const { cat, goal, r } = await runOn(chain, s, list); const chk = R.checkNeeds(goal, cat);
  assert.deepEqual(r.chk, chk, JSON.stringify([s, list])); assert.equal(r.verdict, R.decide(goal, chk, cat), JSON.stringify([s, list]));
}
export function bench(args = [], env = {}) {
  const r = spawnSync(process.execPath, [root + 'scripts/front-chain-bench.mjs', '--json', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...env }, timeout: 280_000, maxBuffer: 64e6 });
  let j = null; try { j = JSON.parse(r.stdout); } catch { /* not a summary */ }
  return { code: r.status, out: r.stdout, err: String(r.stderr).slice(-400), j };
}
const memo = {};
/** One summary per argument list (the full run is the slow one). Throws with the child's stderr when the bench is missing or fails. */
export function summary(args = []) { const k = args.join(' '); const b = (memo[k] ??= bench(args)); if (b.code !== 0 || !b.j) throw new Error('bench exit ' + b.code + ': ' + b.err); return b.j; }
export const jsonl = (abs) => { try { return readFileSync(abs, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };

/**
 * Check H of `scarloop symbolic self-check`, run on its own: dist/runtime.mjs (the bundle the harness runs) and
 *  dist/front-chain.mjs (the closed bundle the other tests read) must be one engine: the pinned table and program,
 *  and the same line on every sealed case and table point (and on the D and R cases). The chain tests call this, so a
 *  runtime.mjs that drifted from the bundle goes red here too.
 */
export async function oneEngine() {
  const { H } = await import('../src/symbolic-check.mjs');
  const { loadKey } = await import('../src/symbolic-key.mjs');
  return H({ deps: {}, key: loadKey() });
}
