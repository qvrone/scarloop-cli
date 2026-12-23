// The agent router's size step: the fact makers, the size table, the drop rule and the `why` line. Every decision is a
// table row or a pure function. No model call, no network. The only side effects are read-only git commands (fixed
// argument lists, no shell, never text from the task) and realpath lookups.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIZE_ORDER = Object.freeze(['small', 'medium', 'large']);

// The task_tokens rule splits inside words (camelCase steps, `_`, `-`, `.`, `/`). Pinned with the cue lists.
const SPLIT_INSIDE_WORDS = true;

// The drop rule (DESIGN): K checked passes among the last N judged starts, no failure.
const DROP_K = 3;
const DROP_N = 5;
const JUDGED_OUTCOMES = Object.freeze(['not_finished', 'check_failed', 'unclear', 'unchecked', 'passed']);
const FAILED_OUTCOMES = Object.freeze(['not_finished', 'check_failed']);

// At most this many words of the task are looked at for named paths (DESIGN).
const MAX_PATH_WORDS = 50;

// File kinds for class_id (by extension); anything else is `other`.
const FILE_KINDS = Object.freeze(['md', 'ts', 'mjs', 'json', 'yml', 'sql']);

const GIT_REV_PARSE = Object.freeze(['rev-parse', '--is-inside-work-tree']);
const GIT_LS_FILES = Object.freeze(['ls-files']);
const GIT_STATUS = Object.freeze(['status', '--porcelain']);

// Shipped through package.json "files" (knowledge/router); see agent-route.mjs.
export const DEFAULT_KNOWLEDGE_DIR = fileURLToPath(new URL('../knowledge/router/', import.meta.url));

const KNOWLEDGE_FILES = Object.freeze({
  sizeTable: 'size-table.v1.json',
  riskCues: 'risk-cues.v1.json',
  smallWords: 'small-words.v1.json',
  scopeWords: 'scope-words.v1.json',
  riskyPaths: 'risky-paths.v1.json',
});

// ---------------------------------------------------------------------------------------------
// Knowledge loading

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function isCatchAll(row) {
  return Array.isArray(row.all) && row.all.length === 0 && row.any === undefined;
}

/** Throws when the table has no rows, repeats an id, or its last row is not a catch-all. */
export function validateSizeTable(table) {
  const rows = table && Array.isArray(table.rows) ? table.rows : null;
  if (!rows || rows.length === 0) throw new Error('size table: no rows');
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') throw new Error('size table: a row has no id');
    if (seen.has(row.id)) throw new Error(`size table: row id ${row.id} repeats`);
    seen.add(row.id);
    if (!SIZE_ORDER.includes(row.size)) throw new Error(`size table: row ${row.id} has an unknown size`);
    if (!Array.isArray(row.all)) throw new Error(`size table: row ${row.id} has no "all" list`);
  }
  if (!isCatchAll(rows[rows.length - 1])) throw new Error('size table: the last row is not a catch-all');
  return true;
}

let defaultKnowledge = null;

/** Reads the five R1a knowledge files from `dir`, checks the size table, returns deep-frozen objects. */
export function loadRouterKnowledge(dir) {
  const useDefault = dir === undefined;
  if (useDefault && defaultKnowledge) return defaultKnowledge;
  const base = useDefault ? DEFAULT_KNOWLEDGE_DIR : dir;
  const read = (name) => JSON.parse(readFileSync(path.join(base, name), 'utf8'));
  const sizeTable = read(KNOWLEDGE_FILES.sizeTable);
  validateSizeTable(sizeTable);
  const knowledge = deepFreeze({
    sizeTable,
    riskCues: read(KNOWLEDGE_FILES.riskCues),
    smallWords: read(KNOWLEDGE_FILES.smallWords),
    scopeWords: read(KNOWLEDGE_FILES.scopeWords),
    riskyPaths: read(KNOWLEDGE_FILES.riskyPaths),
  });
  if (useDefault) defaultKnowledge = knowledge;
  return knowledge;
}

// ---------------------------------------------------------------------------------------------
// task_tokens and list matching

function camelParts(piece) {
  return piece
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(' ');
}

/** The task_tokens split: lower-cased tokens in text order, duplicates kept. */
export function taskTokens(text) {
  const out = [];
  for (const word of String(text ?? '').split(/[^A-Za-z0-9_./-]+/)) {
    if (!word) continue;
    const whole = word.toLowerCase().replace(/^[._/-]+/, '').replace(/[._/-]+$/, '');
    if (!whole) continue;
    const parts = [];
    for (const piece of word.split(/[_./-]+/)) {
      if (!piece) continue;
      for (const p of camelParts(piece)) if (p) parts.push(p.toLowerCase());
    }
    out.push(whole);
    if (SPLIT_INSIDE_WORDS && (parts.length > 1 || parts[0] !== whole)) {
      for (const p of parts) out.push(p);
    }
  }
  return out;
}

function entryHits(tokens, i, entry) {
  const words = entry.split(' ');
  if (words.length === 1) return tokens[i] === entry;
  for (let j = 0; j < words.length; j++) {
    if (tokens[i + j] !== words[j]) return false;
  }
  return true;
}

/** List entries hit by the tokens, deduped, in order of first hit. Two-word entries take two tokens in a row. */
export function matchList(tokens, entries) {
  const hits = [];
  for (let i = 0; i < tokens.length; i++) {
    for (const entry of entries) {
      if (!hits.includes(entry) && entryHits(tokens, i, entry)) hits.push(entry);
    }
  }
  return hits;
}

function matchRiskCues(tokens, riskCues) {
  const hits = [];
  const seen = new Set();
  const classes = Object.entries(riskCues.classes);
  for (let i = 0; i < tokens.length; i++) {
    for (const [cls, words] of classes) {
      for (const word of words) {
        const key = cls + ':' + word;
        if (!seen.has(key) && entryHits(tokens, i, word)) {
          seen.add(key);
          hits.push({ class: cls, word });
        }
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Named paths and risky paths

/**
 * The candidate words for named_paths with how they were written: the first 50 words, quotes and end
 * punctuation stripped; `quoted` is true when a backtick, single or double quote was stripped from the front.
 */
export function pathWordsQuoted(text) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean).slice(0, MAX_PATH_WORDS);
  const out = [];
  for (const raw of words) {
    let w = raw;
    let quoted = false;
    let prev;
    do {
      prev = w;
      const lead = w.match(/^[`"'([{<]+/);
      if (lead && /[`"']/.test(lead[0])) quoted = true;
      w = w.replace(/^[`"'([{<]+/, '').replace(/[`"')\]}>,;:!?.]+$/, '');
    } while (w !== prev);
    if (!w || w === '.' || w === '..') continue;
    out.push({ word: w, quoted });
  }
  return out;
}

/** The candidate words for named_paths: the first 50 words, quotes and end punctuation stripped. */
export function pathWords(text) {
  return pathWordsQuoted(text).map((p) => p.word);
}

/**
 * A word may name a path only when it looks like one (R1 fix, named_word): it has a `/` or a `.`, it was
 * quoted in the task, or it is a pinned risky FILE NAME: one of riskyPaths.names (Dockerfile, Jenkinsfile,
 * ...) or a name starting with one of riskyPaths.name_prefixes (.env, id_), so `update id_rsa` still counts.
 * Not isRiskyPath: its path_parts (security, ...) are plain English words and would bring the bug back.
 * A plain English word ("security", "docs") never names a file, even when a tracked file or root folder has that name.
 */
function looksLikePath(word, quoted, riskyPaths) {
  if (riskyPaths.names.includes(word)) return true;
  if (riskyPaths.name_prefixes.some((p) => word.startsWith(p))) return true;
  return word.includes('/') || word.includes('.') || quoted;
}

function isInside(rootReal, real) {
  const rel = path.relative(rootReal, real);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

/** An existing absolute path to its relative posix path inside the folder, or null when it is outside. */
function resolveExisting(ctx, abs) {
  let real;
  try {
    real = ctx.deps.realpath(abs);
  } catch {
    return null;
  }
  if (!isInside(ctx.rootReal, real)) return null;
  return toPosix(path.relative(ctx.rootReal, real));
}

function resolveNamedPath(ctx, word) {
  const abs = path.resolve(ctx.folder, word);
  if (ctx.deps.exists(abs)) return resolveExisting(ctx, abs);
  if (word.includes('/')) return null;
  const matches = ctx.tracked.filter((f) => path.posix.basename(f) === word);
  if (matches.length !== 1) return null;
  const trackedAbs = path.resolve(ctx.folder, matches[0]);
  if (!ctx.deps.exists(trackedAbs)) return null;
  return resolveExisting(ctx, trackedAbs);
}

/** True when the relative path is a migration, lockfile, CI, secret, infrastructure or security path. */
export function isRiskyPath(relPath, riskyPaths) {
  const rel = toPosix(String(relPath));
  const parts = rel.split('/').filter(Boolean);
  const name = parts.length ? parts[parts.length - 1] : '';
  if (parts.some((p) => riskyPaths.path_parts.includes(p))) return true;
  if (riskyPaths.path_prefixes.some((p) => rel.startsWith(p))) return true;
  if (riskyPaths.names.includes(name)) return true;
  if (riskyPaths.name_prefixes.some((p) => name.startsWith(p))) return true;
  if (riskyPaths.extensions.some((e) => name.endsWith(e))) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// Table rows

function holds(cond, facts) {
  const [fact, op, value] = cond;
  const v = facts[fact];
  switch (op) {
    case 'nonempty': return Array.isArray(v) && v.length > 0;
    case 'empty': return Array.isArray(v) && v.length === 0;
    case '==': return v === value;
    case '<': return v < value;
    case '<=': return v <= value;
    case '>': return v > value;
    case '>=': return v >= value;
    default: throw new Error(`size table: unknown condition op ${op}`);
  }
}

/** The first row whose conditions all hold (and one `any` condition, when it has `any`); null when none. */
export function firstRow(facts, table) {
  for (const row of table.rows) {
    if (!row.all.every((c) => holds(c, facts))) continue;
    if (Array.isArray(row.any) && !row.any.some((c) => holds(c, facts))) continue;
    return row;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Ledger and the drop rule

/** Among the last n judged starts of classId at lowerSize: ok when at least k checked passes and no failure. */
export function ledgerSmallOk(lines, classId, lowerSize, { k = DROP_K, n = DROP_N } = {}) {
  const judged = (lines ?? []).filter(
    (line) => line && line.class_id === classId && line.size === lowerSize && JUDGED_OUTCOMES.includes(line.outcome),
  );
  const window = judged.slice(-n);
  const counts = { passed: 0, failed: 0, window: window.length };
  for (const line of window) {
    if (line.outcome === 'passed' && line.checked === true) counts.passed += 1;
    if (FAILED_OUTCOMES.includes(line.outcome)) counts.failed += 1;
  }
  const ok = counts.passed >= k && counts.failed === 0;
  return { ok, passed: counts.passed, failed: counts.failed, window: counts.window };
}

function sizeBelow(size) {
  const i = SIZE_ORDER.indexOf(size);
  return i > 0 ? SIZE_ORDER[i - 1] : null;
}

function fileKind(rel, isDir) {
  if (isDir) return 'other';
  const name = path.posix.basename(rel);
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return FILE_KINDS.includes(ext) ? ext : 'other';
}

function classIdOf({ riskCues, smallWords, scopeWords, kinds, rowId }) {
  const classes = [...new Set(riskCues.map((c) => c.class))];
  if (smallWords.length) classes.push('small');
  if (scopeWords.length) classes.push('scope');
  classes.sort();
  const sortedKinds = [...new Set(kinds)].sort();
  const text = JSON.stringify({ classes, kinds: sortedKinds, row: rowId });
  return createHash('sha256').update(text).digest('hex').slice(0, 5);
}

// ---------------------------------------------------------------------------------------------
// Facts

function defaultGit(folder, args) {
  const r = spawnSync('git', [...args], { cwd: folder, encoding: 'utf8', shell: false });
  if (r.error) return { code: 1, stdout: '' };
  return { code: typeof r.status === 'number' ? r.status : 1, stdout: r.stdout ?? '' };
}

function defaultIsDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function nonEmptyLines(text) {
  return String(text ?? '').split('\n').filter((l) => l.trim() !== '');
}

/** All facts of 3.10.1 (a) from the task text, the folder and the ledger lines handed in. */
export function makeFacts({ task, folder, assignee, ledger = [], deps = {}, knowledge } = {}) {
  const k = knowledge ?? loadRouterKnowledge();
  const d = {
    git: deps.git ?? defaultGit,
    realpath: deps.realpath ?? realpathSync.native,
    exists: deps.exists ?? existsSync,
    isDirectory: deps.isDirectory ?? defaultIsDirectory,
  };
  const text = String(task ?? '');
  const tokens = taskTokens(text);
  const riskCues = matchRiskCues(tokens, k.riskCues);
  const smallWords = matchList(tokens, k.smallWords.words);
  const scopeWords = matchList(tokens, k.scopeWords.words);

  const rev = d.git(folder, GIT_REV_PARSE);
  const isGit = rev.code === 0 && String(rev.stdout ?? '').trim() === 'true';
  let tracked = [];
  let dirty = 0;
  if (isGit) {
    tracked = nonEmptyLines(d.git(folder, GIT_LS_FILES).stdout);
    dirty = nonEmptyLines(d.git(folder, GIT_STATUS).stdout).length;
  }

  const ctx = { folder, rootReal: d.realpath(folder), deps: d, tracked };
  const named = new Set();
  for (const { word, quoted } of pathWordsQuoted(text)) {
    if (!looksLikePath(word, quoted, k.riskyPaths)) continue;
    const rel = resolveNamedPath(ctx, word);
    if (rel) named.add(rel);
  }
  const namedList = [...named].sort();
  const risky = namedList.some((rel) => isRiskyPath(rel, k.riskyPaths));

  const facts = {
    task_tokens: tokens,
    risk_cues: riskCues,
    small_words: smallWords,
    scope_words: scopeWords,
    chars: text.length,
    named_paths: namedList.length,
    named_path_list: namedList,
    risky_path: risky,
    is_git: isGit,
    dirty_files: dirty,
    assignee: assignee ?? null,
  };

  const row = firstRow(facts, k.sizeTable);
  if (!row) throw new Error('size table: no row matched');
  const kinds = namedList.map((rel) => fileKind(rel, d.isDirectory(path.join(ctx.rootReal, rel))));
  const classId = classIdOf({ riskCues, smallWords, scopeWords, kinds, rowId: row.id });

  // A task with no named path and no word of any list shares its class with every such task: no evidence.
  const sharedClass = namedList.length === 0 && !riskCues.length && !smallWords.length && !scopeWords.length;
  const lower = sizeBelow(row.size);
  let counts = { passed: 0, failed: 0, window: 0 };
  let ok = false;
  if (!sharedClass && lower) {
    const r = ledgerSmallOk(ledger, classId, lower);
    counts = { passed: r.passed, failed: r.failed, window: r.window };
    ok = r.ok;
  }

  facts.class_id = classId;
  facts.ledger_small_ok = ok;
  facts.ledger_counts = counts;
  facts.row_id = row.id;
  return facts;
}

// ---------------------------------------------------------------------------------------------
// Decision and the why line

function files(n) {
  return n + ' named ' + (n === 1 ? 'file' : 'files');
}

function quoted(words) {
  return words.map((w) => '"' + w + '"').join(', ');
}

function smallClause(facts, rowId) {
  const w = facts.small_words;
  if (!w.length) return '';
  const label = w.length === 1 ? 'small word ' : 'small words ';
  return '; ' + label + quoted(w) + ' not used: ' + rowId + ' comes first';
}

function rowFactsText(rowId, facts, riskyPaths) {
  switch (rowId) {
    case 's.r1': {
      const cues = facts.risk_cues.map((c) => c.class + ':' + c.word);
      const label = cues.length === 1 ? 'risk cue ' : 'risk cues ';
      return label + cues.join(', ') + smallClause(facts, rowId);
    }
    case 's.r2': {
      const first = facts.named_path_list.find((rel) => isRiskyPath(rel, riskyPaths));
      return 'risky path ' + (first ?? '') + smallClause(facts, rowId);
    }
    case 's.r3':
      return files(facts.named_paths) + ', ' + facts.chars + ' chars';
    case 's.r4':
      return facts.named_paths + ' named files, no risk cue, ' + facts.chars + ' chars';
    case 's.r5':
      return facts.dirty_files + ' unsaved changes in the folder';
    case 's.r6': {
      const w = facts.small_words;
      const label = w.length === 1 ? 'small word ' : 'small words ';
      return label + quoted(w) + ', ' + files(facts.named_paths) + ', ' + facts.chars + ' chars';
    }
    case 's.r8':
      return 'no other row matched; ' + files(facts.named_paths) + ', ' + facts.chars + ' chars';
    default:
      return files(facts.named_paths) + ', ' + facts.chars + ' chars';
  }
}

function rowReason(rowId, facts, riskyPaths) {
  return 'row ' + rowId + ' (' + rowFactsText(rowId, facts, riskyPaths) + ')';
}

function whyLine(size, reason) {
  return 'size: ' + size.padEnd(8) + 'why: ' + reason;
}

/** The size, the row id, the drop (or null), whether --size chose it, and the one printed why line. */
export function decideSize(facts, { sizeOverride, knowledge } = {}) {
  const k = knowledge ?? loadRouterKnowledge();
  const rowId = facts.row_id;
  const row = k.sizeTable.rows.find((r) => r.id === rowId);
  if (!row) throw new Error(`size table: unknown row ${rowId}`);

  if (sizeOverride !== undefined && sizeOverride !== null) {
    if (!SIZE_ORDER.includes(sizeOverride)) throw new Error(`unknown size ${sizeOverride}`);
    const reason = 'chosen by you (--size ' + sizeOverride + '); row ' + rowId + ' would give ' + row.size
      + ' (' + rowFactsText(rowId, facts, k.riskyPaths) + ')';
    return { size: sizeOverride, row: rowId, drop: null, override: true, why: whyLine(sizeOverride, reason) };
  }

  const lower = sizeBelow(row.size);
  if (row.may_drop === true && facts.ledger_small_ok === true && lower) {
    const c = facts.ledger_counts;
    const counts = { passed: c.passed, failed: c.failed, window: c.window };
    const reason = 'row ' + rowId + ' gave ' + row.size + '; drop d1 (class ' + facts.class_id + ': last '
      + counts.passed + ' of ' + counts.window + ' at ' + lower + ' passed)';
    return { size: lower, row: rowId, drop: { id: 'd1', counts }, override: false, why: whyLine(lower, reason) };
  }

  return { size: row.size, row: rowId, drop: null, override: false, why: whyLine(row.size, rowReason(rowId, facts, k.riskyPaths)) };
}
