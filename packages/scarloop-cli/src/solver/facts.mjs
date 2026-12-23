// solver tools: the facts file — its shape, its limits, loading it through the gated reader, re-checking its hash, and
// recording who wrote it. Implements design D4 (facts come from a host-read facts file), guards S8 (a missing relation
// is never treated as empty: see relationOf, used by qsolve.mjs), S12 (a facts file changed between validation and
// solve is refused) and binding rows B2 (read only through the gated reader) and B3 (facts_origin is 'agent_this_job'
// or 'not_seen_written_in_this_job', never 'person').
import { posix } from 'node:path';
import { readProjectInput } from './read-input.mjs';

export const FACTS_LIMITS = Object.freeze({ maxRows: 20000, maxRelations: 64, maxArity: 8 });

const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_INT = 2147483647;

function refuse(code, message) {
  return { ok: false, code, message };
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function unknownKey(obj, allowed, where) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) return refuse('FACTS_UNKNOWN_KEY', `Unknown key "${k.slice(0, 64)}" in ${where}; allowed: ${allowed.join(', ')}.`);
  }
  return null;
}

/** Check one cell; returns null when fine, else a refusal. */
function checkCell(cell, where) {
  if (typeof cell === 'string') {
    if (cell.length < 1 || cell.length > 64) return refuse('FACTS_BAD_CELL', `${where}: a text value must be 1 to 64 characters.`);
    if (CONTROL.test(cell)) return refuse('FACTS_BAD_CELL', `${where}: a text value may not contain control characters.`);
    return null;
  }
  if (typeof cell === 'number') {
    if (!Number.isInteger(cell)) return refuse('FACTS_BAD_CELL', `${where}: numbers must be whole numbers.`);
    if (Math.abs(cell) > MAX_INT) {
      return refuse('FACTS_INT_TOO_BIG', `${where}: ${cell} is too big. Version 1 supports whole numbers up to 2^31 - 1 (2147483647) in size; larger numbers are a later slice.`);
    }
    return null;
  }
  return refuse('FACTS_BAD_CELL', `${where}: a value must be text or a whole number.`);
}

/**
 * Parse and validate a facts file's text.
 * Returns `{ ok: true, facts: { relations: { [rel]: { args, rows } } }, rowCount }` or a refusal.
 */
export function parseFacts(text, limits = FACTS_LIMITS) {
  const lim = { ...FACTS_LIMITS, ...limits };
  if (typeof text !== 'string') return refuse('FACTS_NOT_JSON', 'The facts file must be JSON text.');
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return refuse('FACTS_NOT_JSON', `The facts file is not valid JSON (${String(err.message).slice(0, 120)}).`);
  }
  if (!isPlainObject(doc)) return refuse('FACTS_SHAPE', 'The facts file must be an object {"relations": {...}}.');
  const top = unknownKey(doc, ['relations'], 'the facts file');
  if (top) return top;
  if (!isPlainObject(doc.relations)) return refuse('FACTS_SHAPE', 'The facts file needs "relations": an object of named relations.');

  const names = Object.keys(doc.relations);
  if (names.length > lim.maxRelations) return refuse('FACTS_TOO_MANY_RELATIONS', `The facts file has ${names.length} relations; at most ${lim.maxRelations} are allowed.`);

  const relations = {};
  let rowCount = 0;
  for (const rel of names) {
    if (!NAME.test(rel)) return refuse('FACTS_BAD_NAME', `Relation name "${rel.slice(0, 64)}" must match [a-z][a-z0-9_]{0,31}.`);
    const r = doc.relations[rel];
    if (!isPlainObject(r)) return refuse('FACTS_SHAPE', `Relation ${rel} must be an object {"args": [...], "rows": [...]}.`);
    const uk = unknownKey(r, ['args', 'rows'], `relation ${rel}`);
    if (uk) return uk;
    if (!Array.isArray(r.args) || r.args.length < 1 || r.args.length > lim.maxArity) {
      return refuse('FACTS_SHAPE', `Relation ${rel} needs "args": a list of 1 to ${lim.maxArity} column names.`);
    }
    const seen = new Set();
    for (const a of r.args) {
      if (typeof a !== 'string' || !NAME.test(a)) return refuse('FACTS_BAD_NAME', `Relation ${rel}: column name "${String(a).slice(0, 64)}" must match [a-z][a-z0-9_]{0,31}.`);
      if (seen.has(a)) return refuse('FACTS_BAD_NAME', `Relation ${rel}: column name "${a}" is used twice.`);
      seen.add(a);
    }
    if (!Array.isArray(r.rows)) return refuse('FACTS_SHAPE', `Relation ${rel} needs "rows": a list of rows.`);
    const keys = new Set();
    const rows = [];
    for (let i = 0; i < r.rows.length; i++) {
      const row = r.rows[i];
      const where = `relation ${rel}, row ${i + 1}`;
      if (!Array.isArray(row) || row.length !== r.args.length) {
        return refuse('FACTS_ROW_ARITY', `${where} must have exactly ${r.args.length} values.`);
      }
      for (const cell of row) {
        const bad = checkCell(cell, where);
        if (bad) return bad;
      }
      rowCount++;
      if (rowCount > lim.maxRows) return refuse('FACTS_TOO_MANY_ROWS', `The facts file has more than ${lim.maxRows} rows in all.`);
      const key = JSON.stringify(row);
      if (keys.has(key)) return refuse('FACTS_DUPLICATE_ROW', `${where} repeats an earlier row.`);
      keys.add(key);
      rows.push(row.slice());
    }
    relations[rel] = { args: r.args.slice(), rows };
  }
  return { ok: true, facts: { relations }, rowCount };
}

/** Load a facts file through the gated reader. Returns `{ ok, facts, sha256, path, rowCount }` or a refusal. */
export async function loadFacts(readRange, path) {
  const read = await readProjectInput(readRange, path);
  if (!read.ok) return read;
  const parsed = parseFacts(read.text);
  if (!parsed.ok) return parsed;
  return { ok: true, facts: parsed.facts, sha256: read.sha256, path, rowCount: parsed.rowCount };
}

/** Read the facts file again and refuse when its bytes changed since `loaded` was validated. */
export async function recheckFacts(readRange, loaded) {
  if (!loaded || typeof loaded.path !== 'string' || typeof loaded.sha256 !== 'string') {
    return refuse('FACTS_CHANGED', 'There is no earlier reading of the facts file to compare with.');
  }
  const again = await readProjectInput(readRange, loaded.path);
  if (!again.ok) return again;
  if (again.sha256 !== loaded.sha256) return refuse('FACTS_CHANGED', `${loaded.path} changed after it was checked; check it again before solving.`);
  return { ok: true, sha256: again.sha256 };
}

function normalisePath(p) {
  let n = posix.normalize(String(p).replace(/\\/g, '/'));
  while (n.startsWith('./')) n = n.slice(2);
  if (n.length > 1 && n.endsWith('/')) n = n.slice(0, -1);
  return n;
}

/**
 * B3: who wrote the facts file, as far as this job can tell. `wroteInThisJob` is a Set (or any iterable) of
 * project-relative paths the job wrote or changed. Never returns 'person': a file the job did not write may still
 * have been written by an agent before the job.
 */
export function factsOrigin(path, wroteInThisJob) {
  const target = normalisePath(path);
  if (wroteInThisJob && typeof wroteInThisJob[Symbol.iterator] === 'function') {
    for (const p of wroteInThisJob) {
      if (typeof p === 'string' && normalisePath(p) === target) return 'agent_this_job';
    }
  }
  return 'not_seen_written_in_this_job';
}

/** The named relation of a parsed facts object, or null when the file does not have it (never an empty stand-in). */
export function relationOf(facts, rel) {
  if (!facts || !isPlainObject(facts.relations) || typeof rel !== 'string') return null;
  if (!Object.hasOwn(facts.relations, rel)) return null;
  return facts.relations[rel];
}
