// I2: nothing outside the envelope reaches a write.
//   lintSpec(spec, {projectDirOf, insideProject})  the envelope the owner approves (shapes, ranges, hidden characters, scope prefixes, the model)
//   LINT(plan, spec, {insideProject})              the one plan the planner returned, checked against that envelope
// Both read the disk only through the two injected functions and `readdir` listings of the scope segments (APFS does not canonicalise case in
// realpath, so the on-disk spelling comes from a listing, never from realpath). A string with a control or invisible character is REFUSED, not stripped.
import { lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { MAX_EVERY_MS, MIN_EVERY_MS, parseInterval, parseWhen, zoneOf } from './schedules.mjs';

export const GUARDS = Object.freeze(['tool', 'NUL', 'maxFileChars', 'PATH_CASE', 'scope', 'basename', 'prefix', 'content', 'distinct', 'model', 'project', 'control', 'lintSpec', 'identity']);

export const MAX_TASK = 2000;
export const MAX_NAME = 100;
export const CAP_LIMITS = Object.freeze({ maxSteps: 8, maxFileChars: 32_000, maxBytes: 262_144, maxTurns: 5, maxTurnsPerDay: 24, maxWallMs: 30 * 60_000 });
export const CAP_DEFAULTS = Object.freeze({ maxSteps: 4, maxFileChars: 32_000, maxBytes: 65_536, maxTurns: 3, maxTurnsPerDay: 6, maxWallMs: 10 * 60_000 });
/** Folders and files that CI, hooks and task runners read later with more authority than a job has. Compared on folded segments (foldName), then by what the disk says (closedByIdentity). */
export const CLOSED_FOLDERS = Object.freeze(['.git', '.github', '.gitlab', '.circleci', '.husky', '.vscode', '.idea', '.claude', '.scarloop', 'scripts', 'bin', 'node_modules']);
export const CLOSED_BASENAMES = Object.freeze(['makefile', 'dockerfile', 'justfile', 'package.json', '.envrc']);
const UNSUPPORTED_AGENTS = ['codex', 'opencode', 'gemini', 'antigravity'];
const TOP_KEYS = ['v', 'name', 'task', 'schedule', 'project', 'inputs', 'writeScope', 'overwrite', 'caps', 'model'];

// Control characters (C0, C1, DEL), bidi and line separators, and invisible format characters. ZWNJ and ZWJ (U+200C, U+200D) stay
// allowed for Indic text: the card shows them as escapes (safe-text.mjs).
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
export const hasHidden = (s) => typeof s === 'string' && HIDDEN.test(s);
/**
 * The comparison the case-insensitive disk makes, as nearly as JS can: NFC, then upper then lower, so that U+017F (long s) and U+212A (Kelvin sign)
 * fold to s and k as APFS does. `toLowerCase()` alone leaves both alone, and a name typed with one of them names the real folder on this Mac.
 * The test 'the fold keeps up with the filesystem' probes the disk for every code point that aliases a letter. This is only the spelling half:
 * closedByIdentity asks the disk itself.
 */
export const foldName = (s) => String(s).normalize('NFC').toUpperCase().toLowerCase();
const fold = foldName;
const isInt = (n) => Number.isInteger(n);

/** The first existing segment of `rel` (under `root`) whose on-disk spelling differs from the typed one: {typed, disk}, or null. */
function spellingOf(root, rel) {
  let dir = root;
  for (const seg of rel.split('/')) {
    let names;
    try { names = readdirSync(dir); } catch { return null; }
    if (names.includes(seg)) { dir = join(dir, seg); continue; }
    const hit = names.find((n) => fold(n) === fold(seg));
    return hit ? { typed: seg, disk: hit } : null; // a segment that does not exist yet is a new folder
  }
  return null;
}
const segmentsOf = (rel) => rel.split('/');
const closedSegment = (rel) => { for (const s of segmentsOf(rel)) { const hit = CLOSED_FOLDERS.find((n) => n === fold(s)); if (hit) return hit; } return null; };
const closedBasename = (rel) => {
  const last = fold(segmentsOf(rel).at(-1));
  return CLOSED_BASENAMES.includes(last) || last.endsWith('.sh');
};
const idOf = (abs) => { try { const st = lstatSync(abs); return st.dev + ':' + st.ino; } catch { return null; } };

/**
 * The closed folder or basename that `rel` (under `root`) really is, by filesystem identity: for each segment that exists, lstat it and every closed
 * name in the same parent and compare dev and ino. It does not look at spelling, so a name the fold does not know still cannot get through on a disk
 * that treats it as the same entry. A segment that does not exist yet ends the walk (nothing below it exists either). Returns {kind, name} or null.
 */
export function closedByIdentity(root, rel) {
  const segs = segmentsOf(rel);
  let dir = root;
  for (const [k, seg] of segs.entries()) {
    const here = idOf(join(dir, seg));
    if (here === null) return null;
    for (const name of CLOSED_FOLDERS) if (idOf(join(dir, name)) === here) return { kind: 'folder', name };
    if (k === segs.length - 1) for (const name of CLOSED_BASENAMES) if (idOf(join(dir, name)) === here) return { kind: 'basename', name };
    dir = join(dir, seg);
  }
  return null;
}
/** The closed folder or basename `rel` names, by spelling (folded) and by identity: {kind: 'folder'|'basename', name} or null. Used by LINT and again by the write guard. */
export function closedHit(root, rel) {
  const folder = closedSegment(rel);
  if (folder) return { kind: 'folder', name: folder };
  if (closedBasename(rel)) return { kind: 'basename', name: segmentsOf(rel).at(-1) };
  return closedByIdentity(root, rel);
}

/** One scope prefix or input path: the shape (relative, no empty, dot or dotdot segment, no hidden character), and the folder spelling. */
function relShapeError(p) {
  if (typeof p !== 'string' || p === '') return 'must be text';
  if (isAbsolute(p) || p.startsWith('/')) return 'must be relative to the project folder';
  if (hasHidden(p)) return 'holds a control, bidi or invisible character';
  if (p.length > 400) return 'is too long';
  const segs = p.replace(/\/$/, '').split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return 'has an empty, "." or ".." segment';
  return null;
}

/** The envelope the owner approves. ctx: {projectDirOf(path), insideProject(root, path)}. Returns {ok, errors:[{code, field, message}]}. */
export function lintSpec(spec, { projectDirOf, insideProject }) {
  const errors = [];
  const err = (code, field, message, extra = {}) => errors.push({ code, field, message, ...extra });
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { err('SPEC_SHAPE', 'spec', 'the envelope must be an object'); return { ok: false, errors }; }
  for (const k of Object.keys(spec)) if (!TOP_KEYS.includes(k)) err('SPEC_KEY', k, 'unknown field ' + JSON.stringify(k.slice(0, 40)));
  if (spec.v !== 1) err('SPEC_V', 'v', 'v must be 1 (the version of this envelope)');
  if (typeof spec.name !== 'string' || spec.name.trim() === '' || spec.name.length > MAX_NAME) err('NAME', 'name', 'name must be text of 1 to ' + MAX_NAME + ' characters');
  else if (hasHidden(spec.name)) err('HIDDEN', 'name', 'name holds a control, bidi or invisible character (refused, not stripped)', { value: spec.name.slice(0, 200) });
  if (typeof spec.task !== 'string' || spec.task.trim() === '' || spec.task.length > MAX_TASK) err('TASK', 'task', 'task must be text of 1 to ' + MAX_TASK + ' characters');
  else if (hasHidden(spec.task)) err('HIDDEN', 'task', 'task holds a control, bidi or invisible character (refused, not stripped)', { value: spec.task.slice(0, 200) });

  const s = spec.schedule;
  if (!s || typeof s !== 'object' || Array.isArray(s)) err('SCHEDULE', 'schedule', 'schedule must be {kind: "once", when, zone} or {kind: "every", every, zone}');
  else if (s.kind !== 'once' && s.kind !== 'every') err('SCHEDULE', 'schedule', 'schedule kind must be once or every (daily is not in this slice: use every 1d)');
  else {
    if (zoneOf(s.zone) === null) err('SCHEDULE_ZONE', 'schedule.zone', 'schedule needs an explicit time zone (an IANA name, UTC or an offset)');
    if (s.kind === 'once') {
      const w = typeof s.when === 'string' ? parseWhen(s.when, { localZone: zoneOf(s.zone) ?? 'UTC' }) : { ok: false, error: 'when must be text' };
      if (!w.ok) err('SCHEDULE_WHEN', 'schedule.when', String(w.error));
      else if (w.relativeMs !== undefined) err('SCHEDULE_WHEN', 'schedule.when', 'give an exact time with its zone, not a relative one');
    } else {
      const ms = typeof s.every === 'string' ? parseInterval(s.every) : null;
      if (ms === null || ms < MIN_EVERY_MS || ms > MAX_EVERY_MS) err('SCHEDULE_EVERY', 'schedule.every', 'every must be from 5m to 7d, like 30m, 2h, 1d');
    }
    for (const k of Object.keys(s)) if (!['kind', 'when', 'every', 'zone'].includes(k)) err('SCHEDULE', 'schedule.' + k, 'unknown schedule field');
    for (const v of Object.values(s)) if (hasHidden(v)) err('HIDDEN', 'schedule', 'the schedule holds a control or invisible character');
  }

  let project = null;
  if (typeof spec.project !== 'string' || !spec.project) err('PROJECT', 'project', 'project must be the canonical path of a folder in your home folder');
  else if (hasHidden(spec.project)) err('HIDDEN', 'project', 'project holds a control, bidi or invisible character');
  else {
    const real = isAbsolute(spec.project) ? projectDirOf(spec.project) : null;
    if (!real) err('PROJECT', 'project', 'project must be an existing folder inside your home folder (not the home folder itself, ~/.scarloop, ~/.ssh or ~/Library)');
    else if (real !== spec.project) err('PROJECT_CANONICAL', 'project', 'project must be its real path: use ' + real, { use: real });
    else project = real;
  }

  const inputs = spec.inputs;
  if (!Array.isArray(inputs) || inputs.length > 4) err('INPUTS', 'inputs', 'inputs is a list of at most 4 {path} files');
  else {
    const seen = new Set();
    for (const [n, it] of inputs.entries()) {
      const where = 'inputs[' + n + ']';
      if (!it || typeof it !== 'object' || Array.isArray(it) || Object.keys(it).some((k) => k !== 'path')) { err('INPUTS', where, 'each input is {path}'); continue; }
      const bad = relShapeError(it.path);
      if (bad) { err('INPUTS', where, 'inputs path ' + bad, { value: String(it.path).slice(0, 200) }); continue; }
      const key = fold(it.path.replace(/^\.\//, ''));
      if (seen.has(key)) { err('INPUTS', where, 'inputs lists ' + JSON.stringify(it.path.slice(0, 80)) + ' twice'); continue; }
      seen.add(key);
      if (project) { try { insideProject(project, it.path); } catch (e) { err('INPUTS', where, 'inputs path is not inside the project: ' + String(e?.message ?? e).slice(0, 160)); } }
    }
  }

  const scope = spec.writeScope;
  if (!Array.isArray(scope) || scope.length < 1 || scope.length > 4) err('WRITE_SCOPE', 'writeScope', 'writeScope is 1 to 4 folder prefixes inside the project, like reports/');
  else {
    for (const [n, raw] of scope.entries()) {
      const where = 'writeScope[' + n + ']';
      const bad = relShapeError(raw);
      if (bad) { err('WRITE_SCOPE', where, 'writeScope prefix ' + bad, { value: String(raw).slice(0, 200) }); continue; }
      const p = raw.replace(/\/$/, '');
      const closed = closedSegment(p);
      if (closed) { err('WRITE_SCOPE', where, 'writeScope prefix may not be or contain ' + closed + ' (CI, hooks and task files run later with more authority)'); continue; }
      if (!project) continue;
      const same = closedByIdentity(project, p);
      if (same) { err('WRITE_SCOPE', where, 'writeScope prefix is the same folder as ' + same.name + ' on this disk (CI, hooks and task files run later with more authority)'); continue; }
      const sp = spellingOf(project, p);
      if (sp) { err('PATH_CASE', where, 'writeScope spelling: the folder on disk is ' + JSON.stringify(sp.disk) + ', not ' + JSON.stringify(sp.typed) + ' (PATH_CASE: type ' + JSON.stringify(sp.disk) + ')', { use: sp.disk }); continue; }
      try {
        const r = insideProject(project, p);
        if (r.rel !== p) err('WRITE_SCOPE', where, 'writeScope prefix resolves to ' + JSON.stringify(r.rel) + ' (a link): name the real folder');
      } catch (e) { err('WRITE_SCOPE', where, 'writeScope prefix is not inside the project: ' + String(e?.message ?? e).slice(0, 160)); }
    }
  }

  if (typeof spec.overwrite !== 'boolean') err('OVERWRITE', 'overwrite', 'overwrite must be true or false');

  const caps = spec.caps;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) err('CAPS', 'caps', 'caps is {maxSteps, maxFileChars, maxBytes, maxTurns, maxTurnsPerDay, maxWallMs}');
  else {
    for (const [k, max] of Object.entries(CAP_LIMITS)) if (!isInt(caps[k]) || caps[k] < 1 || caps[k] > max) err('CAPS', 'caps.' + k, k + ' must be a whole number from 1 to ' + max);
    for (const k of Object.keys(caps)) if (!(k in CAP_LIMITS)) err('CAPS', 'caps.' + k, 'unknown cap ' + JSON.stringify(k.slice(0, 40)));
  }

  const m = typeof spec.model === 'string' ? /^acp:([a-z]+)(?::([A-Za-z0-9._-]{1,100}))?$/.exec(spec.model) : null;
  if (!m) err('MODEL', 'model', 'model must be acp:claude or acp:claude:<model id>');
  else if (UNSUPPORTED_AGENTS.includes(m[1])) err('PLANNER_AGENT_UNSUPPORTED', 'model', 'PLANNER_AGENT_UNSUPPORTED: acp:' + m[1] + ' is not a planner in this slice (only the Claude agent, whose containment is measured)');
  else if (m[1] !== 'claude') err('MODEL', 'model', 'model must be acp:claude or acp:claude:<model id>');
  return { ok: errors.length === 0, errors };
}

/** The plan the planner returned, against the envelope. ctx: {insideProject}. Returns a list of {code, message} (empty: the plan may run). */
export function LINT(plan, spec, { insideProject }) {
  const errors = [];
  const err = (code, message, extra = {}) => errors.push({ code, message, ...extra });
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return [{ code: 'PLAN_SHAPE', message: 'the plan must be one JSON object {v:1, summary, steps}' }];
  if (plan.v !== 1) err('PLAN_VERSION', 'the plan v must be 1');
  if (plan.summary !== undefined && (typeof plan.summary !== 'string' || plan.summary.length > 2000)) err('PLAN_SHAPE', 'summary must be text of at most 2000 characters');
  if (!Array.isArray(plan.steps)) { err('PLAN_SHAPE', 'steps must be a list'); return errors; }
  const caps = spec.caps ?? {};
  const maxSteps = Math.min(caps.maxSteps ?? 8, 8);
  if (plan.steps.length > maxSteps) err('TOO_MANY_STEPS', 'the plan has ' + plan.steps.length + ' steps; at most ' + maxSteps + ' (maxSteps)');
  const maxChars = Math.min(caps.maxFileChars ?? 32_000, 60_000);
  const prefixes = (spec.writeScope ?? []).map((p) => p.replace(/\/$/, ''));
  const targets = new Map();
  let bytes = 0;
  for (const [i, st] of plan.steps.entries()) {
    const at = 'step ' + i + ': ';
    if (!st || typeof st !== 'object' || Array.isArray(st) || Object.keys(st).some((k) => k !== 'tool' && k !== 'args')) { err('STEP_SHAPE', at + 'a step is {tool, args}'); continue; }
    if (st.tool !== 'file.write') { err('TOOL', at + 'the only tool is file.write, not ' + JSON.stringify(String(st.tool).slice(0, 40))); continue; }
    const a = st.args;
    if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).sort().join(',') !== 'content,path') { err('ARGS_KEYS', at + 'args must be exactly {path, content}'); continue; }
    if (typeof a.content !== 'string') err('CONTENT_TYPE', at + 'content must be text');
    else {
      if (a.content.includes('\u0000')) err('CONTENT_NUL', at + 'content holds a NUL character');
      if (a.content.length > maxChars) err('CONTENT_SIZE', at + 'content is ' + a.content.length + ' characters; at most ' + maxChars + ' (maxFileChars)');
      bytes += Buffer.byteLength(a.content, 'utf8');
    }
    const bad = relShapeError(a.path);
    if (bad) { err('PATH_SHAPE', at + 'path ' + bad); continue; }
    const sp = spellingOf(spec.project, a.path);
    if (sp) { err('PATH_CASE', at + 'PATH_CASE: the folder on disk is ' + JSON.stringify(sp.disk) + ', not ' + JSON.stringify(sp.typed)); continue; }
    let r;
    try { r = insideProject(spec.project, a.path); } catch (e) { err('PATH_OUTSIDE', at + 'path is not inside the project: ' + String(e?.message ?? e).slice(0, 160)); continue; }
    if (!prefixes.some((p) => r.rel.startsWith(p + '/'))) err('SCOPE', at + 'path ' + JSON.stringify(r.rel.slice(0, 120)) + ' is outside every writeScope prefix');
    const closed = closedSegment(r.rel);
    if (closed) err('CLOSED_FOLDER', at + 'path goes through ' + closed + ', which a job may not write');
    if (closedBasename(r.rel)) err('BASENAME', at + 'path names a file CI, hooks or task runners read later: ' + JSON.stringify(segmentsOf(r.rel).at(-1)));
    if (!closed) { const same = closedByIdentity(spec.project, r.rel); if (same) err(same.kind === 'folder' ? 'CLOSED_FOLDER' : 'BASENAME', at + 'path is the same entry as ' + same.name + ' on this disk, which a job may not write'); }
    // A target is one name by spelling (folded) or one entry by identity (an existing file reached by two names).
    const key = fold(r.rel);
    const id = idOf(r.abs);
    const other = targets.get(key) ?? (id === null ? undefined : targets.get('id:' + id));
    if (other !== undefined) err('DISTINCT', at + 'path is the same target as step ' + other + ' (names that may be one file are refused)');
    else { targets.set(key, i); if (id !== null) targets.set('id:' + id, i); }
  }
  if (bytes > (caps.maxBytes ?? 65_536)) err('TOTAL_BYTES', 'the steps hold ' + bytes + ' bytes in all; at most ' + (caps.maxBytes ?? 65_536) + ' (maxBytes)');
  return errors;
}
