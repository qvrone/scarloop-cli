// The CLI memory store, per project. Two files per project under <home>/data/memory/<project key>/:
//
//   episodes.jsonl  one line per step run: what CODE observed (changed files with their sha256, commands with a proven exit,
//                   the step's check verdicts, Claude's own token count, the slots code filled). Never the model's answer,
//                   never notes text: episodeOf has no field for them, so nothing it is handed can carry them in.
//   facts.jsonl     facts derived by code from an episode (factsOf), each tied to the file it came from by its sha256.
//
// Claude NEVER writes memory (B4): the host appends both through the harness's signed `memory.append` (runtime/local-runtime.ts).
// A fact is served only while its source file still has the sha256 it was derived from (freshFacts); a changed or gone file
// makes it stale and it is left out of the knows-block. Node fs and crypto only, plus the folder hashing of steps-observe.mjs.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { shaOfSig, snapshotFolder } from './steps-observe.mjs';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;
/** The shape of a project key: a git root commit id (sha1 or sha256 repos) or path-<16 hex>. Equals runtime MEMORY_PROJECT. */
export const PROJECT_KEY = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|path-[0-9a-f]{16})$/;
const clean = (t, n = 160) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, n);
const hexOr = (h) => (typeof h === 'string' && HEX64.test(h) ? h : null);

/**
 * The project key: the git root commit id (git rev-list --max-parents=0 HEAD, first line) when the folder is a git repo, else
 * 'path-' + sha256(realpath).slice(0,16). Two copies of one repo share memory on purpose; another repo never does.
 * git runs with the same safe env as steps-observe.mjs gitFacts (no user or system config, no prompt).
 */
export function projectKey(folder) {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  try {
    const r = spawnSync('git', ['-C', folder, 'rev-list', '--max-parents=0', 'HEAD'], { env, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
    if (!r.error && !r.signal && r.status === 0) {
      const first = String(r.stdout).split('\n')[0].trim();
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(first)) return first;
    }
  } catch { /* not a repository, or no git: the path key below */ }
  let real;
  try { real = realpathSync(folder); } catch { real = resolve(folder); }
  return 'path-' + sha256(real).slice(0, 16);
}

/** <home>/data/memory/<key>. The harness creates it 0700 on the first append (the host never writes memory itself). */
export function memoryDir(scarloopHome, key) {
  if (!PROJECT_KEY.test(String(key))) throw new Error('not a project key: ' + String(key).slice(0, 80));
  return join(scarloopHome, 'data', 'memory', key);
}

/** The file a slot finder read, from its evidence words (`CREATE TABLE in migrations/001_a.sql`), or null. */
function evidenceFile(evidence) {
  const m = typeof evidence === 'string' ? / in ([^\s]+\.[A-Za-z0-9]+)$/.exec(evidence) : null;
  if (!m) return null;
  const p = m[1];
  return isAbsolute(p) || p.startsWith('~') || p.split(/[\\/]+/).includes('..') ? null : p.split('\\').join('/');
}

const tokensOf = (t) => {
  if (!t || typeof t !== 'object') return null;
  const keys = ['input', 'cachedRead', 'cachedWrite', 'output'];
  if (!keys.every((k) => typeof t[k] === 'number' && Number.isFinite(t[k]) && t[k] >= 0)) return null;
  return { input: t.input, cachedRead: t.cachedRead, cachedWrite: t.cachedWrite, output: t.output, source: clean(t.source, 20) || null };
};

/**
 * One step run as an episode: a plain object built only from observed events, the step's verdicts and code-filled slots.
 * `events`: the step's observed events (steps-observe.mjs observedEvents); only `change` and `command` with a proven exit are
 * kept. `slots`: { name: { value, from, evidence } }; a slot's source file (from its evidence) is hashed in `folder` when given.
 * Anything else handed in (an `answer`, notes) is ignored by construction.
 */
export function episodeOf({ job, step, at, events, verdicts, tokens, slots, folder = null }) {
  const evs = Array.isArray(events) ? events : [];
  const changed = evs.filter((e) => e?.kind === 'change' && typeof e.path === 'string' && e.path)
    .map((e) => ({ path: e.path, sha256Before: hexOr(e.sha256Before), sha256After: hexOr(e.sha256After), role: typeof e.role === 'string' ? e.role : null }));
  const commands = evs.filter((e) => e?.kind === 'command' && Number.isInteger(e.exit))
    .map((e) => ({ line: clean(e.line, 300), exit: e.exit, scratch: typeof e.scratch === 'string' ? e.scratch : null, test: e.test === true }));
  const checks = (Array.isArray(verdicts) ? verdicts : []).filter((v) => v && typeof v.check === 'string')
    .map((v) => ({ check: v.check, proven: v.proven === true, kind: typeof v.kind === 'string' ? v.kind : null }));
  const out = {};
  const files = [];
  for (const [name, s] of Object.entries(slots && typeof slots === 'object' ? slots : {})) {
    if (!s || typeof s.value !== 'string') continue;
    const file = s.from === 'code' ? evidenceFile(s.evidence) : null;
    out[name] = { value: clean(s.value, 300), from: s.from === 'code' ? 'code' : s.from === 'person' ? 'person' : 'other', source: file ? { path: file, sha256: null } : null };
    if (file) files.push(out[name].source);
  }
  if (files.length && folder) {
    const snap = snapshotFolder(folder);
    for (const src of files) src.sha256 = shaOfSig(snap.get(src.path));
  }
  return { v: 1, job: String(job ?? ''), step: String(step ?? ''), at: typeof at === 'string' ? at : new Date().toISOString(), changed, commands, checks, tokens: tokensOf(tokens), slots: out };
}

const factId = (kind, subject, value, source) => sha256(kind + '|' + subject + '|' + value + '|' + (source?.sha256 ?? ''));

/** Facts derived by CODE from an episode (never from words). Each { id, kind, subject, value, source: {path, sha256}|null, job, at }. */
export function factsOf(episode) {
  const e = episode ?? {};
  const out = [];
  const seen = new Set();
  const add = (kind, subject, value, source) => {
    const s = String(subject);
    const v = String(value);
    const src = source && typeof source.path === 'string' ? { path: source.path, sha256: hexOr(source.sha256) } : null;
    const id = factId(kind, s, v, src);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, kind, subject: s, value: v, source: src, job: String(e.job ?? ''), at: String(e.at ?? '') });
  };
  for (const [name, s] of Object.entries(e.slots ?? {})) if (s?.from === 'code' && typeof s.value === 'string') add('slot', name, s.value, s.source ?? null);
  const changed = Array.isArray(e.changed) ? e.changed : [];
  for (const c of changed) add('file_state', c.path, 'changed in step ' + e.step, { path: c.path, sha256: c.sha256After });
  for (const c of Array.isArray(e.commands) ? e.commands : []) {
    if (!c.test || !Number.isInteger(c.exit)) continue;
    add(c.exit === 0 ? 'test_green' : 'test_red', c.line, c.exit === 0 ? 'passed' : 'failed', null);
  }
  const newest = changed.length ? changed[changed.length - 1] : null;
  for (const v of Array.isArray(e.checks) ? e.checks : []) {
    if (v.proven === true) add('goal_proven', v.check, e.step, newest ? { path: newest.path, sha256: newest.sha256After } : null);
  }
  return out;
}

/**
 * Fresh facts only. A fact with a source file is fresh while that file's CURRENT sha256 (snapshotFolder's hashing) equals the
 * one it was derived from; a changed, gone or unhashed file makes it stale. A fact with no source file (a test run) stays fresh.
 */
export function freshFacts(facts, folder) {
  const list = Array.isArray(facts) ? facts : [];
  if (!list.some((f) => f?.source)) return list.filter(Boolean);
  const snap = snapshotFolder(folder);
  return list.filter((f) => {
    if (!f) return false;
    if (!f.source) return true;
    const want = hexOr(f.source.sha256);
    return want !== null && shaOfSig(snap.get(f.source.path)) === want;
  });
}

const factLine = (f) => {
  const s = clean(f.subject, 120);
  const v = clean(f.value, 120);
  switch (f.kind) {
    case 'slot': return '- ' + s + ' = ' + v + (f.source ? ' (from ' + clean(f.source.path, 120) + ')' : '');
    case 'file_state': return '- ' + s + ': ' + v;
    case 'test_green': return '- test `' + s + '` passed';
    case 'test_red': return '- test `' + s + '` failed';
    case 'goal_proven': return '- check ' + s + ' proven in step ' + v;
    default: return '- ' + clean(f.kind, 30) + ' ' + s + ': ' + v;
  }
};

/** The knows-block text for a brief: fresh facts, newest first, one short line each, at most `max` chars. Never Claude's words. */
export function knowsBlock(facts, folder, max = 2048) {
  const fresh = freshFacts(facts, folder).map((f, i) => ({ f, i }));
  // Newest first: by `at`, and among equal times the later line first.
  fresh.sort((a, b) => (String(b.f.at) < String(a.f.at) ? -1 : String(b.f.at) > String(a.f.at) ? 1 : b.i - a.i));
  const lines = [];
  const ids = new Set();
  let n = 0;
  for (const { f } of fresh) {
    if (ids.has(f.id)) continue;
    ids.add(f.id);
    const l = factLine(f);
    if (n + l.length + (lines.length ? 1 : 0) > max) break;
    n += l.length + (lines.length ? 1 : 0);
    lines.push(l);
  }
  return lines.join('\n');
}

/**
 * `scarloop_recall {about}` for one project folder. Opens ONLY that folder's own key (projectKey(folder)): never
 * another project's files. Returns { text: knowsBlock of the fresh facts whose subject or value contains `about`
 * (case-insensitive), at most 1024 chars; episodes: how many earlier episodes changed a path containing `about` }.
 */
export function recallFor(scarloopHome, folder, about) {
  const needle = String(about ?? '').trim().toLowerCase();
  const dir = memoryDir(scarloopHome, projectKey(folder));
  if (!needle) return { text: '', episodes: 0 };
  const has = (x) => String(x ?? '').toLowerCase().includes(needle);
  const facts = readJsonl(join(dir, 'facts.jsonl')).filter((f) => f && (has(f.subject) || has(f.value)));
  const episodes = readJsonl(join(dir, 'episodes.jsonl')).filter((e) => Array.isArray(e?.changed) && e.changed.some((c) => has(c?.path))).length;
  return { text: knowsBlock(facts, folder, 1024), episodes };
}

/** The parsed lines of a .jsonl file, at most `limit` newest; a torn or unreadable line is skipped; a missing file is []. */
export function readJsonl(file, limit = 5000) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* a torn last line (a write cut short) */ }
  }
  return out.length > limit ? out.slice(out.length - limit) : out;
}
