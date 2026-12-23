#!/usr/bin/env node
// Writes src/symbolic-cases.json, the answer key of `scarloop symbolic self-check`, from the sealed golden files, the
// spec and the text of harness.mjs. It never runs the chain: a key made by the engine would agree with a broken
// engine. Run it by hand after a reviewed change to the golden or the spec.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const rd = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));
const YN = { y: 'yes', n: 'no' };
// The 26 tools of a real harness in the order gateway.list() gives them (MEASURED 2026-11-18 through the door's frontDoorFacts seam;
// the order decides the group numbers g0.. of a line, so `base cli` must keep it to give the line a real run gives).
const CLI_TOOLS = ['note.write', 'note.read', 'note.list', 'file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'file.patch',
  'shell.run', 'code.search', 'env.set', 'checkpoint.list', 'checkpoint.restore', 'plan.update', 'goal.set', 'web.search', 'web.read',
  'agent.delegate', 'agent.spawn', 'agent.message', 'agent.helpers', 'agent.stop', 'helper.record', 'agent.swarm', 'tool.propose'];
const world = (c) => {
  const s = c.s ?? {};
  const lines = ['base empty', ...(s.t ?? []).map((n) => `tool ${n} read`), ...(s.tw ?? []).map((n) => `tool ${n} write`)];
  for (const [n, t] of s.m ?? []) lines.push(`mcp ${/^[A-Za-z0-9_.:/-]+$/.test(n) ? n : '"' + n + '"'} ${t ?? 'unreviewed'}`);
  if (s.md === 'read') lines.push('mode read');
  if (s.wr === 0) lines.push('signed-in no');
  c.list.forEach(([r, e, a, by]) => lines.push(`need ${r} ${e}${a ? ' account' : ''}${by.length ? ' by ' + by.join(',') : ''}`));
  return lines;
};
// canWrite is derived from signed-in and mode, so a world whose flags disagree cannot be typed.
const consistent = (s = {}) => (s.cw ?? 1) === ((s.wr ?? 1) && (s.md ?? 'edit') !== 'read' ? 1 : 0);
const WORLD = {
  s1: ['base empty', 'mcp m1 write', 'need outside write account by m1'],
  s2: ['base empty', 'need files read'],
  s3: ['base empty', 'mcp m1 write', 'mode read', 'need outside write account by m1'],
  s4: ['base empty', 'tool web.read', 'need outside read'],
  s5: ['base empty', 'mcp "bad name" read', 'need outside read account'],
  s6: ['base empty', 'mcp m1 write', 'mode read', 'need outside write account'],
  blocked: ['base empty', 'need outside read account'],
  mail: ['base empty', 'need outside read account', 'need outside write account'],
  plan: ['base empty', 'mcp m1 write', 'need outside read account by m1', 'need outside write account by m1'],
  mixed: ['base empty', 'mcp m1 write', 'mode read', 'need files read', 'need outside write account by m1'],
};
const SAYS = {
  s1: 's1: a tool you named with `by` is in your tools, covers the need and is ready: SAT.',
  s2: "s2: a `files` need: this project's files are always there: SAT.",
  s3: 's3: a tool you named covers the need but is off for this run (read mode or signed out): UNAVAILABLE.',
  s4: 's4: an `outside read` need with no account, and a web tool is ready: SAT.',
  s5: 's5: more MCP tools exist than were listed, and a ready one that was not listed covers it: SAT.',
  s6: 's6: a tool you did not name covers the need but is off for this run: UNAVAILABLE.',
  blocked: 'blocked: no tool covers the need, or the only one that would is unreviewed (it counts as absent). '
    + 'A stage counts only if every earlier stage failed.',
};
const legend = [
  ...['s1', 's2', 's3', 's4', 's5', 's6', 'blocked'].map((id) => ({ id, sentence: SAYS[id], typed: WORLD[id], via: id })),
  { id: 'verdict-cannot', typed: WORLD.mail, verdict: 'cannot', sentence: 'CANNOT: there is at least one need and every need is BLOCKED '
    + '(no need is SAT and none is UNAVAILABLE).' },
  { id: 'verdict-unavailable', typed: WORLD.s3, verdict: 'unavailable', sentence: 'UNAVAILABLE: no need is SAT and at least one need is UNAVAILABLE.' },
  { id: 'verdict-mixed-world', typed: WORLD.mixed, verdict: 'plan', sentence: 'PLAN: at least one need is SAT (even if another is UNAVAILABLE: rule '
    + 'P-some-sat), or a tool is outside the census, or it is a talk request or has no needs; the harness runs on.' },
  { id: 'example-1', typed: WORLD.mail, verdict: 'cannot', sentence: 'a mail request with two needs and no tools: the engine says CANNOT.' },
  { id: 'example-2', typed: WORLD.plan, verdict: 'plan', sentence: 'the same two needs, with one write-reviewed MCP tool named by both: PLAN.' },
  { id: 'example-3', typed: [...WORLD.plan.slice(0, 2), 'mode read', ...WORLD.plan.slice(2)], verdict: 'unavailable',
    sentence: 'the same world in read mode: the tool is off, so the engine says UNAVAILABLE.' },
];
const desc = (c) => (c.list ? c.list.map(([r, e, a]) => `${r} ${e}${a ? '+account' : ''}`).join(', ') || 'no needs' : 'the model step failed')
  + (c.s && Object.keys(c.s).length ? ' / ' + JSON.stringify(c.s).replace(/[{}"]/g, '') : '');
const vtyped = ([u, k, h, s, a]) => {
  const tool = u === 'y' ? ['tool weird.tool read'] : [];
  if (k === 'talk') return h === 'n' && s === 'n' && a === 'n' ? ['base empty', ...tool, 'kind talk'] : null;
  if (h === 'n') return null;
  const need = s === 'y' ? (a === 'y' ? WORLD.mixed : WORLD.s2) : a === 'y' ? WORLD.s3 : WORLD.blocked;
  return [need[0], ...tool, ...need.slice(1)];
};

let code = 0;
try {
  const spec = rd('test/front-chain-spec.json');
  const golden = [...rd('test/golden/front-chain.json'), ...(existsSync(join(root, 'test/golden/front-chain-family.json')) ? rd('test/golden/front-chain-family.json') : [])];
  const m = /const CODING = \[([^\]]*)\]/.exec(readFileSync(join(root, 'src/harness.mjs'), 'utf8'));
  const cases = golden.map((c) => {
    const lm = c.lm ?? null;
    const typed = lm ? [`lm ${lm}`] : c.list.length && consistent(c.s) ? world(c) : null;
    return { name: c.case, d: desc(c), typeable: typed !== null, ...(typed ? { typed } : {}), s: c.s ?? null, list: c.list ?? null, lm,
      hash: c.line.hash, verdict: c.line.verdict, rule: c.line.rule };
  });
  const vectors = spec.vectors.map((r) => {
    const [u, k, h, s, a, verdict, rule] = r;
    const point = { lm: 'ok', chain: 'ok', unclassified: YN[u], kind: k, has_need: YN[h], any_sat: YN[s], any_unavail: YN[a] };
    const typed = vtyped(r);
    return { name: `vec-${u}${k[0]}${h}${s}${a}`, typeable: typed !== null, ...(typed ? { typed } : {}), point, verdict, rule };
  });
  const key = { pins: { jdm: spec.pins.jdm, program: spec.pins.program, zen: spec.pins.engine },
    coding: [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]), tools: CLI_TOOLS, cases, vectors, legend };
  const part = (a) => '[\n' + a.map((x) => JSON.stringify(x)).join(',\n') + '\n]';
  writeFileSync(join(root, 'src/symbolic-cases.json'),
    `{"pins":${JSON.stringify(key.pins)},"coding":${JSON.stringify(key.coding)},"tools":${JSON.stringify(key.tools)},\n"cases":${part(cases)},\n"vectors":${part(vectors)},\n"legend":${part(legend)}}\n`);
} catch (e) {
  process.stderr.write('project-key: ' + e.message + '\n');
  code = 1;
} finally {
  process.exitCode = code;
}
process.exit(code);
