// Team mode plan: parse the planner's reply, check the pieces against the folder, put them in waves, pick an agent per
// piece and draw the table. Pure: no network, no model, no environment read; the only I/O is realpath/lstat/stat on
// the person's folder.
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { editInside } from './acp-client.mjs';
import { chooseModel } from './agent-route.mjs';

export const MAX_PIECES = 6;
export const COMMAND_KEYS = ['command', 'cmd', 'check', 'checks', 'run', 'shell', 'script', 'exec', 'test', 'verify'];

const MAX_REPLY_CHARS = 512 * 1024;
const MAX_DO_CHARS = 2000;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SIZES = ['small', 'medium', 'large'];
const PIECE_KEYS = ['id', 'do', 'writes', 'size', 'after'];
const TOP_KEYS = ['v', 'pieces'];
const ENV_RE = /^\.env(\..*)?$/i;
const NO_COMMANDS = 'a plan holds no commands';
const PLACEHOLDER = '.scarloop-plan-probe';

const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

// The first key of COMMAND_KEYS found at any depth (case-insensitive), or null. Iterative: deep nesting cannot overflow.
function findCommandKey(value) {
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (Array.isArray(v)) { for (const x of v) stack.push(x); continue; }
    if (!isObj(v)) continue;
    for (const k of Object.keys(v)) {
      if (COMMAND_KEYS.includes(k.toLowerCase())) return k;
      stack.push(v[k]);
    }
  }
  return null;
}

function candidatesOf(text) {
  const out = [text.trim()];
  const fence = text.match(/```(?:json)?[^\n]*\n([\s\S]*?)```/i);
  if (fence) out.push(fence[1].trim());
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a !== -1 && b > a) out.push(text.slice(a, b + 1));
  return out;
}

/** The planner's reply to a strict plan {v:1, pieces}, or the reason it is refused. Never throws. */
export function parsePlanReply(text) {
  if (typeof text !== 'string') return { ok: false, error: 'the plan reply is not text' };
  if (text.length > MAX_REPLY_CHARS) return { ok: false, error: `the plan reply is over ${MAX_REPLY_CHARS} characters` };
  let parsed;
  for (const c of candidatesOf(text)) {
    try {
      const v = JSON.parse(c);
      if (isObj(v)) { parsed = v; break; }
    } catch { /* next candidate */ }
  }
  if (!parsed) return { ok: false, error: 'the plan reply holds no JSON object' };
  const cmd = findCommandKey(parsed);
  if (cmd !== null) return { ok: false, error: `${NO_COMMANDS} (key "${plain(cmd).slice(0, 40)}")` };
  for (const k of Object.keys(parsed)) {
    if (!TOP_KEYS.includes(k)) return { ok: false, error: `unknown key "${plain(k).slice(0, 40)}" in the plan` };
  }
  if (parsed.v !== 1) return { ok: false, error: 'the plan v must be 1' };
  if (!Array.isArray(parsed.pieces)) return { ok: false, error: 'the plan pieces must be a list' };
  const pieces = [];
  for (let i = 0; i < parsed.pieces.length; i += 1) {
    const p = parsed.pieces[i];
    const n = i + 1;
    if (!isObj(p)) return { ok: false, error: `piece ${n} is not an object` };
    for (const k of Object.keys(p)) {
      if (!PIECE_KEYS.includes(k)) return { ok: false, error: `unknown key "${plain(k).slice(0, 40)}" in piece ${n}` };
    }
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) return { ok: false, error: `piece ${n}: id must match ${ID_RE}` };
    if (typeof p.do !== 'string' || p.do.trim() === '' || p.do.length > MAX_DO_CHARS) {
      return { ok: false, error: `piece ${p.id}: do must be text of 1 to ${MAX_DO_CHARS} characters` };
    }
    if (!Array.isArray(p.writes) || !p.writes.every((w) => typeof w === 'string')) {
      return { ok: false, error: `piece ${p.id}: writes must be a list of paths` };
    }
    const size = p.size === undefined ? null : p.size;
    if (size !== null && !SIZES.includes(size)) return { ok: false, error: `piece ${p.id}: size must be small, medium, large or null` };
    const after = p.after === undefined ? [] : p.after;
    if (!Array.isArray(after) || !after.every((a) => typeof a === 'string')) {
      return { ok: false, error: `piece ${p.id}: after must be a list of piece ids` };
    }
    pieces.push({ id: p.id, do: p.do, writes: [...p.writes], size, after: [...after] });
  }
  return { ok: true, plan: { v: 1, pieces } };
}

/** The one-piece plan used when the planner fails. Built by code only, never parsed. */
export function fallbackPlan(goal) {
  return { v: 1, fallback: true, pieces: [{ id: 'p1', do: String(goal), writes: ['.'], size: null, after: [] }] };
}

const isInsideDir = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// One writes entry checked against the folder: { ok, norm, folderWrite } or { ok:false, error }.
function checkPath(raw, { folder, realFolder, allowWhole, pid }) {
  const say = (why) => ({ ok: false, error: `piece ${pid}: write "${plain(raw).slice(0, 120)}" refused: ${why}` });
  if (typeof raw !== 'string') return say('not a path');
  const t = raw.trim();
  if (t === '') return say('empty path');
  if (t.includes('\u0000') || t.includes('\\')) return say('NUL or backslash in the path');
  if (t.startsWith('/') || path.isAbsolute(t)) return say('not a relative path');
  if (t.split('/').includes('..')) return say('a ".." segment');
  const slashEnd = t.endsWith('/');
  let norm = path.posix.normalize(t).replace(/\/+$/, '');
  if (norm === '' || norm === './') norm = '.';
  const segs = norm.split('/');
  if (segs.includes('..')) return say('a ".." segment');
  if (norm === '.') {
    if (!allowWhole) return say('the whole folder may be written only by the fallback plan');
  }
  if (segs.some((s) => s.toLowerCase() === '.git')) return say('a .git path');
  if (ENV_RE.test(segs[segs.length - 1])) return say('a .env file');

  const abs = norm === '.' ? realFolder : path.join(realFolder, norm);
  // the nearest existing ancestor (lstat), realpathed, must be inside the folder; a dangling link is refused
  let p = abs;
  for (;;) {
    let exists = true;
    try { lstatSync(p); } catch { exists = false; }
    if (exists) {
      let real;
      try { real = realpathSync(p); } catch { return say('a link that points nowhere'); }
      if (!isInsideDir(realFolder, real)) return say('it resolves outside the folder');
      break;
    }
    const up = path.dirname(p);
    if (up === p) return say('no existing folder above it');
    p = up;
  }
  let folderWrite = slashEnd || norm === '.';
  if (!folderWrite) {
    try { folderWrite = statSync(abs).isDirectory(); } catch { /* not there yet: a file */ }
  }
  const probe = folderWrite ? (norm === '.' ? PLACEHOLDER : `${norm}/${PLACEHOLDER}`) : norm;
  if (editInside({ path: probe }, folder, []) !== true) return say('the steps-mode edit rule refuses it');
  return { ok: true, norm, folderWrite };
}

// a and b are case-folded normalised paths: one is the other or holds it
function overlaps(a, b) {
  if (a === '.' || b === '.') return true;
  return a === b || b.startsWith(a + '/') || a.startsWith(b + '/');
}

/** Checks a plan against the folder; returns the pieces, the waves and the notes, or every reason it is refused. */
export function checkPlan(plan, { folder, maxRuns = 3, minPieces = null } = {}) {
  try {
    return checkPlanInner(plan, folder, maxRuns, minPieces);
  } catch (err) {
    return { ok: false, errors: [`the plan could not be checked: ${plain(err?.message ?? err).slice(0, 200)}`] };
  }
}

function checkPlanInner(plan, folder, maxRuns, minPieces) {
  if (!isObj(plan)) return { ok: false, errors: ['the plan is not an object'] };
  if (!Array.isArray(plan.pieces)) return { ok: false, errors: ['the plan pieces must be a list'] };
  if (!Number.isInteger(maxRuns) || maxRuns < 1) return { ok: false, errors: ['maxRuns must be a whole number of at least 1'] };
  if (typeof folder !== 'string' || folder === '') return { ok: false, errors: ['no folder given'] };
  let realFolder;
  try {
    realFolder = realpathSync(folder);
    if (!statSync(realFolder).isDirectory()) return { ok: false, errors: [`the folder ${plain(folder)} is not a folder`] };
  } catch {
    return { ok: false, errors: [`the folder ${plain(folder)} does not exist`] };
  }
  const isFallback = plan.fallback === true;
  const list = plan.pieces;
  const errors = [];
  if (list.length === 0) return { ok: false, errors: ['the plan has no pieces'] };
  if (list.length > MAX_PIECES) return { ok: false, errors: [`the plan has ${list.length} pieces; at most ${MAX_PIECES}`] };
  // A named team asks for at least one piece per edit member; fewer is refused, so the planner can repair it
  if (minPieces !== null && (!Number.isInteger(minPieces) || minPieces < 1 || minPieces > MAX_PIECES)) return { ok: false, errors: [`minPieces must be a whole number from 1 to ${MAX_PIECES}`] };
  if (minPieces !== null && list.length < minPieces) {
    return { ok: false, errors: [`the plan has ${list.length} ${list.length === 1 ? 'piece' : 'pieces'}; this team needs at least ${minPieces} (one or more for each of its ${minPieces} editing agents)`] };
  }
  if (isFallback && list.length !== 1) return { ok: false, errors: ['a fallback plan has exactly one piece'] };

  // shape of each piece
  const pieces = [];
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    if (!isObj(p)) { errors.push(`piece ${i + 1} is not an object`); continue; }
    const pid = typeof p.id === 'string' ? plain(p.id).slice(0, 40) : String(i + 1);
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) errors.push(`piece ${i + 1}: id must match ${ID_RE}`);
    if (typeof p.do !== 'string' || p.do.trim() === '' || p.do.length > MAX_DO_CHARS) {
      errors.push(`piece ${pid}: do must be text of 1 to ${MAX_DO_CHARS} characters`);
    }
    const size = p.size === undefined ? null : p.size;
    if (size !== null && !SIZES.includes(size)) errors.push(`piece ${pid}: size must be small, medium, large or null`);
    const after = p.after === undefined ? [] : p.after;
    if (!Array.isArray(after) || !after.every((a) => typeof a === 'string')) errors.push(`piece ${pid}: after must be a list of piece ids`);
    if (!Array.isArray(p.writes) || p.writes.length === 0) errors.push(`piece ${pid}: writes must name at least one path`);
    else if (!p.writes.every((w) => typeof w === 'string')) errors.push(`piece ${pid}: writes must be a list of paths`);
    pieces.push({
      id: p.id, do: p.do, writes: Array.isArray(p.writes) ? [...p.writes] : [], size,
      after: Array.isArray(after) ? [...after] : [],
    });
  }
  if (errors.length > 0) return { ok: false, errors };

  // ids and explicit afters
  const ids = pieces.map((p) => p.id);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) errors.push(`piece id ${id} repeats`);
    seen.add(id);
  }
  for (const p of pieces) {
    for (const a of p.after) {
      if (a === p.id) errors.push(`piece ${p.id} waits for itself`);
      else if (!seen.has(a)) errors.push(`piece ${p.id} waits for ${plain(a).slice(0, 40)}, which is not a piece`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  const index = new Map(ids.map((id, i) => [id, i]));
  const deps = pieces.map((p) => new Set(p.after.map((a) => index.get(a))));
  if (topoOrder(deps) === null) return { ok: false, errors: ['the after lists make a cycle'] };

  // paths
  const checked = pieces.map(() => []);
  pieces.forEach((p, i) => {
    for (const raw of p.writes) {
      const r = checkPath(raw, { folder, realFolder, allowWhole: isFallback, pid: p.id });
      if (r.ok) checked[i].push(r); else errors.push(r.error);
    }
  });
  if (errors.length > 0) return { ok: false, errors };

  // case-only clash, across and inside pieces
  const byFold = new Map();
  checked.forEach((list2) => {
    for (const w of list2) {
      const f = w.norm.toLowerCase();
      const had = byFold.get(f);
      if (had === undefined) byFold.set(f, w.norm);
      else if (had !== w.norm) errors.push(`case-only clash: ${plain(had)} and ${plain(w.norm)}`);
    }
  });
  if (errors.length > 0) return { ok: false, errors };

  // overlap: the later piece waits for the earlier one, unless the graph already orders them
  const notes = [];
  const all = deps.map((s) => new Set(s));
  for (let j = 1; j < pieces.length; j += 1) {
    for (let i = 0; i < j; i += 1) {
      let hit = null;
      for (const a of checked[i]) {
        for (const b of checked[j]) {
          const fa = a.norm.toLowerCase();
          const fb = b.norm.toLowerCase();
          if (!overlaps(fa, fb)) continue;
          hit = fa === fb ? `both write ${b.norm}` : (fb.startsWith(fa + '/') || fa === '.' ? `${a.norm} holds ${b.norm}` : `${b.norm} holds ${a.norm}`);
          break;
        }
        if (hit) break;
      }
      if (!hit) continue;
      if (reaches(all, j, i) || reaches(all, i, j)) continue;
      all[j].add(i);
      notes.push(`${pieces[j].id} waits for ${pieces[i].id}: ${hit}`);
    }
  }

  // waves: layers, then chunks of maxRuns in plan order
  const order = topoOrder(all);
  if (order === null) return { ok: false, errors: ['the after lists make a cycle'] };
  const layer = new Array(pieces.length).fill(0);
  for (const k of order) for (const d of all[k]) layer[k] = Math.max(layer[k], layer[d] + 1);
  const top = Math.max(...layer);
  const waves = [];
  for (let l = 0; l <= top; l += 1) {
    const row = ids.filter((_, k) => layer[k] === l);
    for (let s = 0; s < row.length; s += maxRuns) waves.push(row.slice(s, s + maxRuns));
  }
  return { ok: true, pieces, waves, notes };
}

// Kahn's order over deps (deps[k] = indexes k waits for), or null on a cycle.
function topoOrder(deps) {
  const n = deps.length;
  const left = deps.map((s) => s.size);
  const users = deps.map(() => []);
  deps.forEach((s, k) => { for (const d of s) users[d].push(k); });
  const ready = [];
  for (let k = 0; k < n; k += 1) if (left[k] === 0) ready.push(k);
  const out = [];
  while (ready.length > 0) {
    const k = ready.shift();
    out.push(k);
    for (const u of users[k]) { left[u] -= 1; if (left[u] === 0) ready.push(u); }
  }
  return out.length === n ? out : null;
}

// True when piece `from` waits for `to`, directly or through others.
function reaches(deps, from, to) {
  const stack = [from];
  const seen = new Set();
  while (stack.length > 0) {
    const k = stack.pop();
    for (const d of deps[k]) {
      if (d === to) return true;
      if (!seen.has(d)) { seen.add(d); stack.push(d); }
    }
  }
  return false;
}

/** One agent and model per piece through chooseModel. A null choice keeps its stop; the caller never runs it. */
export function assignPieces(pieces, { list, table, probes, limited = {}, notInstalled = [], now, assignee = 'you' } = {}) {
  return (Array.isArray(pieces) ? pieces : []).map((p) => {
    const r = chooseModel({ size: p.size ?? 'medium', assignee, list, table, probes, limited, notInstalled, refused: [], now });
    return { id: p.id, choice: r.choice ?? null, why: (r.whyLines ?? []).join('; '), stop: r.stop ?? null };
  });
}

/** The plan as plain text lines; nothing is run. */
export function renderPlanTable(rows, { badge = (name) => '[' + name + ']', width = 100 } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const w = Number.isInteger(width) && width > 0 ? width : 100;
  const out = ['piece  agent  wave  writes  check'];
  for (const r of list) {
    // A named member's piece shows its named model (the router's rows keep today's text)
    const who = r.agent ? `${plain(badge(r.agent))} ${plain(r.agent)}${r.named === true && r.model ? ' ' + plain(r.model) : ''}` : 'no agent';
    const writes = (Array.isArray(r.writes) ? r.writes : []).map(plain).join(', ');
    out.push(`${plain(r.id)}  ${who}  wave ${plain(r.wave)}  writes: ${writes}  check: (you give it)`);
    out.push('    ' + plain(r.do).slice(0, w));
  }
  const waves = new Set(list.map((r) => r.wave)).size;
  out.push(`${list.length} pieces in ${waves} waves; nothing was run`);
  for (const r of list) if (r.stop && r.stop.text) out.push(`${plain(r.id)}: ${plain(r.stop.text)}`);
  return out.join('\n');
}
