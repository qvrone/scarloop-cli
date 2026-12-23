// 2.3: the typed world: one line = one statement, an edit of a state; no chain, no verdict.
import { TOOL_CLASS, buildCatalogue, classOf, parseReply } from './front-door.mjs';
import { loadKey } from './symbolic-key.mjs';

const ID = /^[A-Za-z0-9_.:/-]{1,80}$/;
const REACH = ['files', 'outside', 'device'];
const WORK = 'work needs at least one need; for no needs type `kind talk`';
const TALK = 'a talk request has no needs: drop the need or type `kind work`';
export class Refuse extends Error {}
const no = (m) => { throw new Refuse(m); };
const oneOf = (v, list, what) => (list.includes(v) ? v : no(`${what}: ${list.slice(0, -1).join(', ')} or ${list.at(-1)}`));

// base cli: the tools of a real harness in its order (the key holds it), risks from TOOL_CLASS, plus the coding names
export const preset = (b) => (b === 'cli'
  ? { tools: new Map(loadKey().tools.map((n) => [n, TOOL_CLASS[n]?.effect ?? 'read'])), coding: [...loadKey().coding] }
  : { tools: new Map(), coding: [] });
export const fresh = () => ({ base: 'cli', ...preset('cli'), mcp: new Map(), mode: 'auto', signed: true, kind: 'work', lm: 'ok',
  expect: null, needs: [], ctr: 0 });
export const copy = (s) => structuredClone(s);
const quote = (n) => (ID.test(n) ? n : `"${n}"`);
const worldIds = (s) => [...new Set([...s.tools.keys(), ...s.coding, ...s.mcp.keys()])].sort();

export const factsOf = (s) => ({ tools: [...s.tools].map(([name, risk]) => ({ name, risk })), coding: [...s.coding],
  mcp: [...s.mcp].map(([name, r]) => ({ name, trusted: r === 'unreviewed' ? null : r })), canWrite: s.signed && s.mode !== 'read',
  writable: s.signed, mode: s.mode, acp: [], connectors: [] });
export const goalOf = (s) => ({ v: 1, kind: s.kind, summary: 'typed in the console', success: [],
  needs: s.needs.map((n) => ({ facet: n.label, why: 'typed in the console', reach: n.reach, effect: n.effect, account: n.account, by: n.by })) });
export const catalogueOf = (s) => buildCatalogue(factsOf(s));
// the door's strict validator is the only one; its own text reaches the person
export const check = (goal) => { const r = parseReply({ content: JSON.stringify(goal) }); return r.ok ? null : r.error; };
export function ready(s) {
  if (s.lm !== 'ok') return null;
  if (s.kind === 'work' && !s.needs.length) return WORK;
  return check(goalOf(s));
}

export function show(s) {
  const p = preset(s.base);
  const out = [`base ${s.base}`, ...[...s.tools].filter(([n, r]) => p.tools.get(n) !== r).map(([n, r]) => `tool ${n} ${r}`),
    ...[...p.tools.keys()].filter((n) => !s.tools.has(n)).map((n) => `drop tool ${n}`), ...[...s.mcp].map(([n, r]) => `mcp ${quote(n)} ${r}`),
    ...[['mode', s.mode, 'auto'], ['signed-in', s.signed ? 'yes' : 'no', 'yes'], ['kind', s.kind, 'work'], ['lm', s.lm, 'ok']].filter(([, v, d]) => v !== d).map(([k, v]) => `${k} ${v}`),
    ...(s.expect ? [`expect ${s.expect}`] : []),
    ...s.needs.map((n) => `need ${n.label}: ${n.reach} ${n.effect}${n.account ? ' account' : ''}${n.by.length ? ' by ' + n.by.join(',') : ''}`)];
  return out.join('\n') + `\n# next automatic label: need_${s.ctr + 1} or higher`;
}

const toks = (l) => l.match(/"[^"]*"|\S+/g) ?? [];
function name(t, quotedOk) {
  if (t === undefined) no('a name is missing');
  if (t.startsWith('"')) {
    if (!quotedOk) no(`a quoted name is only for \`mcp\` (the door lists names matching ${ID.source})`);
    if (t.length < 3 || !t.endsWith('"')) no('the quoted name is not closed or is empty (1 to 80 characters, no " or ;)');
    return t.slice(1, -1);
  }
  return ID.test(t) ? t : no(`must match ${ID.source} (for example \`tool file.read\`)`);
}

export function apply(s, line) {
  const t = toks(line.replace(/#.*/, ''));
  const [w, ...a] = t;
  const warn = [];
  if (w === undefined) return warn;
  if (w === 'base') Object.assign(s, preset(s.base = oneOf(a[0], ['cli', 'empty'], 'base')));
  else if (w === 'tool') {
    if (a[0]?.startsWith('mcp__')) no('an MCP tool is typed with `mcp <name> <read|write|unreviewed>`; the door skips names starting mcp__');
    const n = name(a[0], false);
    const own = classOf(TOOL_CLASS, n);
    const risk = a[1] === undefined ? (own?.effect === 'write' ? 'write' : 'read') : oneOf(a[1], ['read', 'write'], 'tool risk');
    s.tools.set(n, risk);
    if (!own) warn.push(`tool ${n}: not in the census (TOOL_CLASS); the chain answers PLAN (rule P-unclassified)`);
  } else if (w === 'mcp') {
    const n = name(a[0], true);
    s.mcp.set(n, oneOf(a[1], ['read', 'write', 'unreviewed'], 'mcp'));
  } else if (w === 'mode') s.mode = oneOf(a[0], ['auto', 'ask', 'read'], 'mode');
  else if (w === 'signed-in') s.signed = oneOf(a[0], ['yes', 'no'], 'signed-in') === 'yes';
  else if (w === 'lm') s.lm = oneOf(a[0], ['ok', 'invalid', 'timeout', 'writer', 'not_run'], 'lm');
  else if (w === 'expect') s.expect = oneOf(a[0], ['plan', 'cannot', 'unavailable', 'none'], 'expect') === 'none' ? null : a[0];
  else if (w === 'kind') {
    const k = oneOf(a[0], ['work', 'talk'], 'kind');
    if (k === 'work' && !s.needs.length) no(WORK);
    if (k === 'talk' && s.needs.length) no(TALK);
    s.kind = k;
  } else if (w === 'need') warn.push(...addNeed(s, a));
  else if (w === 'drop') drop(s, a);
  else no(`unknown word "${w}": a line starts with base, tool, mcp, mode, signed-in, need, kind, lm, expect or drop (type help)`);
  return warn;
}

function addNeed(s, a) {
  if (s.kind === 'talk') no(TALK);
  let label = null;
  if (a[0]?.endsWith(':')) label = a.shift().slice(0, -1);
  const reach = oneOf(a[0], REACH, 'need: the first word after the label');
  const effect = oneOf(a[1], ['read', 'write'], 'need: after the reach, read or write');
  let i = 2;
  const account = a[i] === 'account' && (i++, true);
  let by = [];
  if (a[i] === 'by') { if (a.slice(i + 1).some((x) => x.startsWith('"'))) no('a quoted name cannot be used in `by` (the door lists only id-shaped names)'); by = a.slice(i + 1).join('').split(',').filter(Boolean); i = a.length; }
  if (i < a.length) no('need: after read or write only `account` and `by id,id` may follow');
  const at = label === null ? -1 : s.needs.findIndex((n) => n.label === label);
  if (at < 0 && s.needs.length >= 4) no('a world holds at most 4 needs; drop one first');
  if (label === null) { do s.ctr += 1; while (s.needs.some((n) => n.label === 'need_' + s.ctr)); label = 'need_' + s.ctr; }
  const need = { label, reach, effect, account, by };
  const bad = check({ v: 1, kind: 'work', summary: 'typed in the console', needs: [{ facet: label, why: 'typed', reach, effect, account, by }], success: [] });
  if (bad) no(`need: ${bad} (for example \`need mail_read: outside read account\`)`);
  const ids = new Set(worldIds(s));
  const warn = by.filter((x) => !ids.has(x)).map((x) => `id "${x}" is not in your world (ids are case-sensitive; your world has: ${[...ids].slice(0, 20).join(', ')}); it counts as an unknown id`);
  if (at >= 0) s.needs[at] = need; else s.needs.push(need);
  return warn;
}

function drop(s, [what, id]) {
  oneOf(what, ['tool', 'mcp', 'need'], 'drop what? drop');
  if (id === undefined) no(`drop ${what}: say which one`);
  if (what === 'tool') {
    const had = s.tools.delete(id) | (s.coding.includes(id) && (s.coding = s.coding.filter((x) => x !== id), 1));
    if (!had) no(`drop tool: no tool "${id}" in your tools`);
  } else if (what === 'mcp') { if (!s.mcp.delete(id)) no(`drop mcp: no MCP tool "${id}"; you have: ${[...s.mcp.keys()].join(', ') || 'none'}`); }
  else {
    const at = s.needs.findIndex((n) => n.label === id);
    if (at < 0) no(`drop need: no need "${id}"; your needs: ${s.needs.map((n) => n.label).join(', ') || 'none'}`);
    if (s.kind === 'work' && s.needs.length === 1) no(WORK);
    s.needs.splice(at, 1);
  }
}
