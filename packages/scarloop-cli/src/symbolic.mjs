// `scarloop symbolic`, a hidden TEST console for the symbolic part alone. No model, no network: typed lines become the
// goal and catalogue the real door builds, the closed chain decides.
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SAY_TEMPLATES, settle } from './front-door.mjs';
import { createFileSink } from './front-chain.mjs';
import { loadKey } from './symbolic-key.mjs';
import { Refuse, apply, catalogueOf, copy, fresh, goalOf, ready, show } from './symbolic-world.mjs';
import { caseArgs, chainOf, clauseText, closed, exec, faultOf, makeChain, rulesOf, treeLines } from './symbolic-chain.mjs';

const LATER = { replay: './symbolic-replay.mjs', table: './symbolic-table.mjs', 'self-check': './symbolic-check.mjs', 'with-model': './symbolic-ab.mjs' };
export const MAX_LINES = 40;
export const MAX_BYTES = 8192;
const HEAD = 'testing and diagnostics (not a product feature)';
const split = (t) => t.split('\n').flatMap((l) => l.split(';'));
const targs = (l) => (l.match(/"[^"]*"|\S+/g) ?? []).map((x) => x.replace(/^"(.*)"$/, '$1'));
const code = (S, n) => S.deps.exitCodes?.[n] ?? { USAGE: 2, RUN_NOT_VERIFIED: 7 }[n];
const upper = (v) => String(v).toUpperCase();
const own = (o, k) => Object.hasOwn(o, k);
const legend = (S, pre) => S.key.legend.filter((e) => e.id.startsWith(pre));

export function newSession(deps) {
  const S = { deps, key: loadKey(), st: fresh(), out: [], n: 0, exit: 0, dirty: false, decided: false, dir: join(deps.scarloopHome, 'data', 'front-chain-console') };
  S.say = (...l) => { S.out.push(...l); };
  S.sink = () => createFileSink(S.dir);
  S.refuse = (m) => { S.exit = Math.max(S.exit, code(S, 'USAGE')); S.say(`${S.n ? `line ${S.n}: ` : ''}${m}`); };
  return S;
}

const TOPICS = {
  words: ['need(N,reach,effect,account) a need; named(N,pos,id) an id in `by`; grp(...) tools alike; state(N,SAT|UNAVAILABLE|BLOCKED) the answer;',
    'via(N,sK) the stage; flag(...) what the table reads. ZEN: the first matching row decides.'],
  ghost: ['A ghost id (after `by`) is not in your world (ids are case-sensitive): it counts as unknown. A warning, not an error.'],
  tool: ['"your tools" is the typed list only (base cli: the 26 census tools and 15 coding names), not a live harness. Risks come from TOOL_CLASS;',
    'a name outside it is "not in the census" (PLAN, P-unclassified). An MCP tool is typed `mcp <name> <read|write|unreviewed>`.'],
};
const help = (S, topic) => (topic === 'stages' ? S.key.legend.filter((e) => !e.id.startsWith('example')).map((e) => e.sentence) : (own(TOPICS, topic) ? TOPICS[topic] : null)
  ?? [`scarloop symbolic: ${HEAD}`, 'The symbolic part alone: no model, no network, no cost. It reads a short typed list, not English.',
    '  scarloop symbolic decide "need outside read account; need outside write account"   one answer',
    '  scarloop symbolic                  type lines (a blank line decides) or pipe up to 40 lines',
    'commands: help [stages|words|ghost|tool], examples, cases, case <name>, show, reset, decide, why [need], what-if <edits>, lines,',
    '  replay <last|n|runId|--all> [--file p|--real|--console|--golden], table, self-check [--json], with-model "<request>" --world "..." --yes',
    'lines: base, tool, mcp, mode, signed-in, need, kind, lm, expect, drop  (need [label:] <files|outside|device> <read|write> [account] [by id,id])',
    'starter examples:', ...legend(S, 'example').flatMap((e) => ['  ' + e.sentence, ...e.typed.map((l) => '    ' + l)])]);

async function line(S, raw) {
  S.n += 1;
  const text = raw.trim();
  if (!text || text.startsWith('#')) return;
  if (text.length > 300) return S.refuse('this line is over 300 characters; split it');
  const [w, ...rest] = targs(text);
  if (own(COMMANDS, w)) return COMMANDS[w](S, rest, text.slice(w.length).trim());
  try { for (const m of apply(S.st, text)) S.say(`line ${S.n}: warning: ${m}`); S.dirty = true; }
  catch (e) { if (!(e instanceof Refuse)) throw e; S.refuse(e.message); }
}
const later = async (S, name, args) => (await import(LATER[name])).run(S, args);
const L = (n) => (S, a) => later(S, n, a);
const kind = (e) => (e.typeable ? 'typeable' : 'STRUCTURED ONLY');
const COMMANDS = {
  help: (S, [t]) => S.say(...help(S, t)),
  examples: (S) => S.say(...legend(S, 'example').flatMap((e) => [e.sentence, ...e.typed.map((l) => '  ' + l)])),
  show: (S) => S.say(show(S.st)),
  reset: (S) => { S.st = fresh(); S.dirty = false; },
  'decide': (S) => runDecide(S, S.st, {}),
  why: (S, [which]) => runWhy(S, which),
  'what-if': (S, _, text) => runWhatIf(S, text),
  cases: (S) => S.say(...[...S.key.cases, ...S.key.vectors].map((c) => `${c.name}  ${kind(c)}  ${c.verdict} ${c.rule}  ${c.d ?? '(a ZEN table point)'}`)),
  case: (S, [name]) => runCase(S, name),
  lines: (S, [n]) => runLines(S, Number(n) || 10),
  ...Object.fromEntries(Object.keys(LATER).map((n) => [n, L(n)])),
};

// "nothing covers it" only if the need stays BLOCKED with every unreviewed MCP tool reviewed as read, and as write
async function stillBlocked(S, st, i) {
  for (const r of [...st.mcp.values()].includes('unreviewed') ? ['read', 'write'] : []) {
    const a = copy(st);
    for (const [n, v] of a.mcp) if (v === 'unreviewed') a.mcp.set(n, r);
    const x = await exec(S.deps, { item: 'oracle' }, { goal: goalOf(a), cat: catalogueOf(a) });
    if (x.t.derived?.states?.[i]?.state !== 'BLOCKED') return false;
  }
  return true;
}
function proofParts(datalog, x, ids) {
  const [checked, ctx, ev] = x.c.kept[0];
  const rules = new Set();
  const per = x.t.derived.states.map((s, i) => {
    const tree = datalog.proofTree(ev, ctx, 'state', ['n' + i, s.state]);
    rulesOf(tree).forEach((r) => rules.add(r));
    return `n${i} ${s.state} via ${s.via} [${ids[i]}]: ${tree ? chainOf(tree.children[0]).slice(0, 220) : '(no proof tree)'}`;
  });
  const flags = ['has_need', 'any_sat', 'any_unavail', 'unclassified'].map((f) => {
    const tree = x.t.derived.flags[f] ? datalog.proofTree(ev, ctx, 'flag', [f]) : null;
    if (tree) { rulesOf(tree).forEach((r) => rules.add(r)); return `${f}=yes (${chainOf(tree).slice(0, 200)})`; }
    const i = checked.program.clauses.findIndex((c) => c.head.pred === 'flag' && c.head.args[0].value === f);
    const body = clauseText(datalog, checked, i).split(' :- ')[1].replace(/\.$/, '');
    return `${f}=no (no ${body} holds: ${datalog.whyNotWords(datalog.whyNot(checked, ctx, 'flag', [f], ev), 1)[0] ?? ''})`;
  });
  return { per, flags, rules: [...rules].sort((a, b) => a - b).slice(0, 14).map((i) => clauseText(datalog, checked, i)) };
}

const FAULT = { limit: 'the engine hit its time limit', fault: 'the engine raised an error (run `scarloop symbolic self-check`)', rule: 'the decision table call failed (rule_ok false)' };
async function runDecide(S, st, o) {
  const bad = ready(st);
  if (bad) { S.refuse(bad); return null; }
  const goal = st.lm === 'ok' ? goalOf(st) : null;
  const cat = goal ? catalogueOf(st) : null;
  const cs = o.case ?? 'console';
  const t0 = performance.now();
  const x = await exec(S.deps, { item: 'decide', case: cs }, { goal, cat, lm: st.lm, case: cs, at: S.deps.now() }, { sink: o.record === false ? undefined : S.sink() });
  S.decided = true;
  if (o.print === false) return x;
  const { t } = x;
  const V = upper(t.verdict);
  const fault = faultOf(t);
  const inp = Object.entries(t.input).map(([k, v]) => `${k}=${v}`).join(' ') + `  -> row ${t.rule}`;
  S.say(`THE ENGINE SAYS (no model, no network, 0 tokens, ${~~(performance.now() - t0)} ms)`,
    `  verdict: ${V.padEnd(12)}rule: ${t.rule}   (ZEN table ${t.table.id} v${t.table.version}, sha ${t.table.sha.slice(0, 8)})`);
  if (st.expect) S.say(`  you expected ${upper(st.expect)}; the engine says ${V}: ${upper(st.expect) === V ? 'MATCH' : 'DIFFERENT'}`);
  if (fault) { S.exit = Math.max(S.exit, code(S, 'RUN_NOT_VERIFIED')); S.say(`  harness fault: ${FAULT[fault]}; this is not an answer`); }
  if (!goal) S.say(`  the model step failed (${st.lm}): no goal was written, no needs checked`);
  else S.say(`  your tools: ${cat.rows.length} rows (base ${st.base})`, `  your needs: ${st.needs.map((n, i) => `${n.label} = n${i} (${n.reach}, ${n.effect}${n.account ? ', account' : ''})`).join('   ')}`);
  if (goal && !fault) {
    const states = t.derived.states;
    S.say('IN WORDS');
    for (const [i, s] of states.entries()) {
      const lead = `  ${st.needs[i].label} (n${i}): ${s.state} via ${s.via}`;
      S.say(s.state === 'BLOCKED' ? `${lead} (${await stillBlocked(S, st, i) ? 'nothing in your tools covers it; it failed every stage s1 to s6' : 'see the unreviewed note'}).`
        : `${lead}: ${S.key.legend.find((e) => e.id === s.via)?.sentence.replace(/^\w+: /, '')}`);
    }
    const unrev = [...st.mcp].filter(([, v]) => v === 'unreviewed').map(([n]) => n);
    if (unrev.length && states.some((s) => s.state === 'BLOCKED')) S.say(`  an unreviewed MCP tool is in your tools (${unrev.join(', ')}); the engine treats it as not there until you review it`);
    const p = proofParts((await closed()).datalog, x, st.needs.map((n) => n.label));
    S.say('  help stages explains s1..s6; help words explains the Datalog names.', 'THE PROOF (the engine\'s own lines)', ...p.per.map((l) => '  ' + l),
      '  Datalog rules on the first recorded derivation:', ...p.rules.map((l) => '    ' + l), '  ZEN input: ' + inp, `  flags: ${p.flags[0]}`, ...p.flags.slice(1).map((l) => '         ' + l));
  } else S.say('THE PROOF', '  ZEN input: ' + inp);
  const tpl = SAY_TEMPLATES[t.say];
  const words = tpl === 'settle' ? settle(t.verdict, goal, x.r.chk, cat).answer : tpl ?? 'nothing is refused: the harness runs the request as usual.';
  const w = x.r.write;
  S.say('WHAT A REAL RUN WOULD SAY (the door\'s fixed words; there the AI writes the needs, here you did)', '  ' + words.split('\n').join('\n  '),
    w?.ok ? `RECORD  captured <data>/front-chain-console/front-chain.jsonl  hash ${t.hash.slice(0, 8)}` : `RECORD  NOT captured (${w?.message ?? 'no sink'})  hash ${t.hash.slice(0, 8)}`);
  return x;
}

async function runWhy(S, which) {
  const st = S.st;
  const bad = ready(st) ?? (st.lm === 'ok' ? null : 'why needs a goal: type `lm ok`');
  if (bad) return S.refuse(bad);
  const x = await runDecide(S, st, { print: false, record: false, case: 'console:why' });
  const { datalog } = await closed();
  const [checked, ctx, ev] = x.c.kept[0];
  const pick = st.needs.map((n, i) => [n.label, i]).filter(([l, i]) => !which || which === l || which === 'n' + i);
  if (!pick.length) return S.refuse(`why: no need "${which}"; your needs: ${st.needs.map((n) => n.label).join(', ')}`);
  for (const [label, i] of pick) {
    const s = x.t.derived.states[i];
    S.say(`WHY ${label} (n${i}): ${s.state} via ${s.via}`, ...treeLines(datalog.proofTree(ev, ctx, 'state', ['n' + i, s.state]), 6).map((l) => '  ' + l));
    if (s.state === 'SAT') continue;
    S.say('  why not SAT (the engine\'s why-not trace; each option is a stage):');
    for (const l of datalog.whyNotWords(datalog.whyNot(checked, ctx, 'state', ['n' + i, 'SAT'], ev), 24)) {
      const m = /^option (\d+): .*stopped at: (s\d)\(/.exec(l);
      const meaning = m && legend(S, m[2])[0]?.sentence.split(':')[1]?.trim().slice(0, 40);
      S.say('  ' + (m ? l.replace(/^option (\d+):/, `option $1 (${m[2]}: ${meaning}...):`) : l));
    }
  }
}

const LAYERS = ['goal', 'facts', 'derived', 'input', 'verdict', 'rule', 'say'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function runWhatIf(S, text) {
  const alt = copy(S.st);
  try { for (const l of split(text)) for (const m of apply(alt, l)) S.say(`line ${S.n}: warning: ${m}`); } catch (e) { if (e instanceof Refuse) return S.refuse(e.message); throw e; }
  const bad = ready(alt) ?? ready(S.st);
  if (bad) return S.refuse(bad);
  const [A, B] = [await runDecide(S, S.st, { print: false, record: false, case: 'console:what-if' }), await runDecide(S, alt, { print: false, case: 'console:what-if' })];
  const [a, b] = [A.t, B.t];
  const parts = { goal: [goalOf(S.st), goalOf(alt)], ...Object.fromEntries(LAYERS.slice(1).map((L) => [L, [a[L], b[L]]])) };
  S.say(`WHAT-IF ${text}   (your world is unchanged)`, 'layers, in the order the engine works:',
    ...LAYERS.map((L) => `  ${L}: ${same(...parts[L]) ? 'same' : 'CHANGED'}`), `first changed layer: ${LAYERS.find((L) => !same(...parts[L])) ?? 'none, the two runs are identical'}`,
    `  ${upper(a.verdict)} (${a.rule}, hash ${a.hash.slice(0, 8)})  ->  ${upper(b.verdict)} (${b.rule}, hash ${b.hash.slice(0, 8)})`);
  const by = (T, s) => Object.fromEntries((T.derived?.states ?? []).map((x, i) => [s.needs[i].label, `${x.state} via ${x.via}`]));
  const [p, q] = [by(a, S.st), by(b, alt)];
  for (const l of new Set([...Object.keys(p), ...Object.keys(q)])) if (p[l] !== q[l]) S.say(`  ${l}: ${p[l] ?? '(not there)'} -> ${q[l] ?? '(dropped)'}`);
  const [checked] = B.c.kept[0] ?? [];
  const old = new Set((a.derived?.states ?? []).map((x) => x.via));
  const { datalog } = await closed();
  for (const via of new Set((b.derived?.states ?? []).map((x) => x.via))) {
    if (!old.has(via)) S.say(`  new stage ${via}: ` + clauseText(datalog, checked, checked.program.clauses.findIndex((c) => c.head.pred === via)));
  }
}

async function runCase(S, name) {
  const c = S.key.cases.find((x) => x.name === name);
  const e = c ?? S.key.vectors.find((x) => x.name === name);
  if (!e) return S.refuse(name ? `case: no case or table point "${name}"; \`cases\` lists them` : 'case: type a name; `cases` lists them');
  if (e.typeable) {
    S.st = fresh();
    S.say(`loaded ${name}: ${e.typed.join('; ')}`);
    for (const l of e.typed) apply(S.st, l);
    return runDecide(S, S.st, {});
  }
  const x = c ? (await exec(S.deps, { item: 'decide', case: name }, caseArgs(c), {})).t : await (await makeChain(S.deps, { item: 'decide', case: name })).zen(e.point);
  S.say(`STRUCTURED ONLY (${c ? 'cannot be typed' : 'a ZEN table point, no Datalog'}): ${name}`, `  verdict: ${upper(x.verdict)}  rule: ${x.rule}${x.hash ? '  hash ' + x.hash.slice(0, 8) : ''}`);
}

function runLines(S, n) {
  let rows = [];
  try { rows = readFileSync(join(S.dir, 'front-chain.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-n).map((l) => JSON.parse(l)); } catch { /* none yet */ }
  S.say(...(rows.map((r) => `${r.hash.slice(0, 8)}  ${upper(r.verdict)} ${r.rule}  ${r.case ?? '-'}`).concat(rows.length ? [] : 'no console runs yet')));
}

export async function symbolic(argv, deps) {
  const S = newSession(deps);
  const [cmd, ...rest] = argv;
  try {
    if (cmd === '--help' || cmd === '-h') S.say(...help(S));
    else if (cmd === 'decide') await script(S, [...split(rest.join(' ')), 'decide']);
    else if (cmd !== undefined && own(COMMANDS, cmd)) await COMMANDS[cmd](S, rest, rest.join(' '));
    else if (cmd !== undefined) { S.exit = code(S, 'USAGE'); S.say(`unknown command "${cmd}"; \`scarloop symbolic help\` lists them`); }
    else if (deps.terminal) await interactive(S);
    else {
      let text;
      try { text = await deps.readStdin(MAX_BYTES); } catch (e) {
        if (e?.code !== 'BAD_VALUE') throw e;
        S.exit = code(S, 'USAGE');
        S.say(`input too long: a script may hold at most ${MAX_LINES} lines and ${MAX_BYTES} bytes; split it or type fewer lines`);
      }
      if (text?.trim()) {
        await script(S, split(text.replace(/\n$/, '')));
        if (!S.decided && !S.out.length) { S.exit = Math.max(S.exit, code(S, 'USAGE')); S.say('nothing was decided: add decide'); }
      } else if (text !== undefined) S.say(...help(S));
    }
  } catch (e) {
    if (e.exit === undefined) throw e;
    S.exit = e.exit;
    S.say(e.message);
  }
  return { code: S.exit, stdout: S.out.length ? S.out.join('\n') + '\n' : '', stderr: '' };
}
async function script(S, lines) {
  if (lines.length > MAX_LINES) { S.exit = code(S, 'USAGE'); return S.say(`too many lines: a script may hold at most ${MAX_LINES} lines`); }
  for (const l of lines) await line(S, l);
}
async function interactive(S) {
  const { input, output } = S.deps.terminal;
  const rl = createInterface({ input, output, prompt: 'symbolic> ' });
  output.write(`scarloop symbolic: ${HEAD}\ntype lines; a blank line decides; help lists the commands; quit ends\n`);
  rl.prompt();
  for await (const l of rl) {
    if (/^(quit|exit)$/.test(l.trim())) break;
    S.out = [];
    try { if (!l.trim() && S.dirty) { S.dirty = false; await line(S, 'decide'); } else for (const p of l.split(';')) await line(S, p); }
    catch (e) { S.say((e.exit === undefined ? 'error: ' : '') + e.message); }
    if (S.out.length) output.write(S.out.join('\n') + '\n');
    rl.prompt();
  }
  rl.close();
  S.out = [];
  S.exit = 0;
}
