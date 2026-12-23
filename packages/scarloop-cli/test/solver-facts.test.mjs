// slice A1a: the facts file and the single gated input door (design D4, B2, B3; guards S12, S24).
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProjectInput } from '../src/solver/read-input.mjs';
import { FACTS_LIMITS, parseFacts, loadFacts, recheckFacts, factsOrigin, relationOf } from '../src/solver/facts.mjs';

const SOLVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'solver');

/** A stand-in for the harness's gated file.read over an in-memory project. Paths not in `files` are refused by throwing. */
function makeReader(files, { maxChars = Infinity } = {}) {
  const calls = [];
  const reader = async (path, from, to) => {
    calls.push([path, from, to]);
    if (!Object.hasOwn(files, path)) throw new Error(`file.read refused ${path}: outside the project or a secret file`);
    const lines = files[path].split('\n');
    let text = lines.slice(from - 1, to).join('\n');
    const truncated = text.length > maxChars;
    if (truncated) text = text.slice(0, maxChars);
    return { text, lines: lines.length, truncated };
  };
  reader.calls = calls;
  return reader;
}

const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');

const ROTA = {
  relations: {
    people: { args: ['person', 'max_hours'], rows: [['ravi', 16], ['mala', 8], ['joe', 16]] },
    nights: { args: ['night'], rows: [['mon'], ['tue'], ['wed']] },
    consecutive: { args: ['first', 'second'], rows: [['mon', 'tue'], ['tue', 'wed']] },
    assignable: {
      args: ['person', 'night', 'hours'],
      rows: [['ravi', 'mon', 8], ['ravi', 'tue', 8], ['mala', 'mon', 6], ['mala', 'wed', 6], ['joe', 'tue', 8], ['joe', 'wed', 8]],
    },
  },
};
const ROTA_TEXT = JSON.stringify(ROTA, null, 2);

function refusedWith(r, code) {
  assert.equal(r.ok, false, `expected refusal ${code}, got ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(r.code, code);
  assert.equal(typeof r.message, 'string');
  assert.ok(r.message.length > 0);
  assert.equal(r.facts, undefined);
  assert.equal(r.text, undefined);
}

const rel = (args, rows) => JSON.stringify({ relations: { r: { args, rows } } });

// ---------- parseFacts ----------

test('parseFacts accepts the rota and returns it exactly', () => {
  const r = parseFacts(ROTA_TEXT);
  assert.equal(r.ok, true);
  assert.deepEqual(r.facts, ROTA);
  assert.equal(r.rowCount, 14);
});

test('parseFacts: FACTS_NOT_JSON', () => {
  refusedWith(parseFacts('{"relations": '), 'FACTS_NOT_JSON');
  refusedWith(parseFacts(42), 'FACTS_NOT_JSON');
});

test('parseFacts: FACTS_UNKNOWN_KEY at the top and inside a relation', () => {
  refusedWith(parseFacts(JSON.stringify({ relations: {}, extra: 1 })), 'FACTS_UNKNOWN_KEY');
  refusedWith(parseFacts(JSON.stringify({ relations: { r: { args: ['a'], rows: [], note: 'x' } } })), 'FACTS_UNKNOWN_KEY');
  refusedWith(parseFacts('{"relations":{},"__proto__":{}}'), 'FACTS_UNKNOWN_KEY');
});

test('parseFacts: shape refusals', () => {
  refusedWith(parseFacts('[]'), 'FACTS_SHAPE');
  refusedWith(parseFacts('{}'), 'FACTS_SHAPE');
  refusedWith(parseFacts(JSON.stringify({ relations: { r: { args: [], rows: [] } } })), 'FACTS_SHAPE');
  refusedWith(parseFacts(JSON.stringify({ relations: { r: { args: ['a'] } } })), 'FACTS_SHAPE');
  refusedWith(parseFacts(rel(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], [])), 'FACTS_SHAPE');
  assert.equal(parseFacts(rel(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], [])).ok, true);
});

test('parseFacts: names must match [a-z][a-z0-9_]{0,31} and columns are unique', () => {
  refusedWith(parseFacts(JSON.stringify({ relations: { Rota: { args: ['a'], rows: [] } } })), 'FACTS_BAD_NAME');
  refusedWith(parseFacts(JSON.stringify({ relations: { _r: { args: ['a'], rows: [] } } })), 'FACTS_BAD_NAME');
  refusedWith(parseFacts(JSON.stringify({ relations: { ['r'.repeat(33)]: { args: ['a'], rows: [] } } })), 'FACTS_BAD_NAME');
  refusedWith(parseFacts(rel(['Person'], [])), 'FACTS_BAD_NAME');
  refusedWith(parseFacts(rel(['a', 'a'], [])), 'FACTS_BAD_NAME');
  refusedWith(parseFacts(rel([1], [])), 'FACTS_BAD_NAME');
});

test('parseFacts: every row has exactly args.length cells', () => {
  refusedWith(parseFacts(rel(['a', 'b'], [['x']])), 'FACTS_ROW_ARITY');
  refusedWith(parseFacts(rel(['a'], [['x', 'y']])), 'FACTS_ROW_ARITY');
  refusedWith(parseFacts(rel(['a'], ['x'])), 'FACTS_ROW_ARITY');
});

test('parseFacts: cells are 1..64 char strings without control chars, or whole numbers', () => {
  for (const bad of ['', 'x'.repeat(65), 'a\u0001b', 'tab\there', 'del\u007f', 1.5, true, null, {}, []]) {
    refusedWith(parseFacts(rel(['a'], [[bad]])), 'FACTS_BAD_CELL');
  }
  assert.equal(parseFacts(rel(['a'], [['x'.repeat(64)], [0], [-7], ['mon_night']])).ok, true);
});

test('parseFacts: integers above 2^31 - 1 are FACTS_INT_TOO_BIG and the message names the v1 limit', () => {
  assert.equal(parseFacts(rel(['a'], [[2147483647], [-2147483647]])).ok, true);
  for (const big of [2147483648, -2147483648, 9007199254740991]) {
    const r = parseFacts(rel(['a'], [[big]]));
    refusedWith(r, 'FACTS_INT_TOO_BIG');
    assert.match(r.message, /2\^31/);
    assert.match(r.message, /later slice/);
  }
});

test('parseFacts: duplicate rows are refused; a text "1" and a number 1 are different', () => {
  refusedWith(parseFacts(rel(['a', 'b'], [['x', 1], ['y', 1], ['x', 1]])), 'FACTS_DUPLICATE_ROW');
  assert.equal(parseFacts(rel(['a'], [['1'], [1]])).ok, true);
});

test('parseFacts: at most 20,000 rows in all and 64 relations', () => {
  assert.deepEqual({ ...FACTS_LIMITS }, { maxRows: 20000, maxRelations: 64, maxArity: 8 });
  const rows = Array.from({ length: 20000 }, (_, i) => [i]);
  assert.equal(parseFacts(rel(['n'], rows)).ok, true);
  const two = { relations: { a: { args: ['n'], rows: rows.slice(0, 10001) }, b: { args: ['n'], rows: rows.slice(0, 10000) } } };
  refusedWith(parseFacts(JSON.stringify(two)), 'FACTS_TOO_MANY_ROWS');
  const many = { relations: {} };
  for (let i = 0; i < 65; i++) many.relations[`r${i}`] = { args: ['a'], rows: [] };
  refusedWith(parseFacts(JSON.stringify(many)), 'FACTS_TOO_MANY_RELATIONS');
  delete many.relations.r64;
  assert.equal(parseFacts(JSON.stringify(many)).ok, true);
});

test('relationOf returns the relation, or null when missing (never an inherited property)', () => {
  const { facts } = parseFacts(ROTA_TEXT);
  assert.deepEqual(relationOf(facts, 'nights'), ROTA.relations.nights);
  assert.equal(relationOf(facts, 'shifts'), null);
  assert.equal(relationOf(facts, 'constructor'), null);
  assert.equal(relationOf(facts, 'toString'), null);
  assert.equal(relationOf(null, 'nights'), null);
});

// ---------- readProjectInput ----------

test('readProjectInput reads in line chunks, halving on truncation, and hashes the joined text', async () => {
  const content = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n');
  const reader = makeReader({ 'plan/big.txt': content }, { maxChars: 300 });
  const r = await readProjectInput(reader, 'plan/big.txt');
  assert.equal(r.ok, true);
  assert.equal(r.text, content);
  assert.equal(r.sha256, sha(content));
  assert.deepEqual(reader.calls[0], ['plan/big.txt', 1, 200]);
  assert.deepEqual(reader.calls[1], ['plan/big.txt', 1, 100]);
  assert.ok(reader.calls.every(([p]) => p === 'plan/big.txt'));
});

test('readProjectInput keeps empty files and trailing newlines exactly', async () => {
  const reader = makeReader({ 'a.txt': '', 'b.txt': 'x\ny\n' });
  const a = await readProjectInput(reader, 'a.txt');
  assert.equal(a.ok, true);
  assert.equal(a.text, '');
  assert.equal(a.sha256, sha(''));
  const b = await readProjectInput(reader, 'b.txt');
  assert.equal(b.text, 'x\ny\n');
});

test('readProjectInput: INPUT_LINE_TOO_LONG when one line is truncated', async () => {
  const reader = makeReader({ 'p.txt': `short\n${'x'.repeat(1000)}\nshort` }, { maxChars: 100 });
  refusedWith(await readProjectInput(reader, 'p.txt'), 'INPUT_LINE_TOO_LONG');
});

test('readProjectInput: INPUT_TOO_LARGE above maxBytes', async () => {
  const reader = makeReader({ 'p.txt': '0123456789\nabc' });
  refusedWith(await readProjectInput(reader, 'p.txt', { maxBytes: 10 }), 'INPUT_TOO_LARGE');
  assert.equal((await readProjectInput(reader, 'p.txt', { maxBytes: 14 })).ok, true);
  const multibyte = makeReader({ 'u.txt': 'ééééé' }); // 10 bytes in UTF-8
  refusedWith(await readProjectInput(multibyte, 'u.txt', { maxBytes: 9 }), 'INPUT_TOO_LARGE');
});

test('readProjectInput: a reader returning nonsense is READ_BAD_RESULT, not a success', async () => {
  refusedWith(await readProjectInput(async () => ({ text: 1, lines: 1 }), 'p.txt'), 'READ_BAD_RESULT');
  refusedWith(await readProjectInput(async () => ({ text: 'a\nb\nc', lines: 1 }), 'p.txt'), 'READ_BAD_RESULT');
});

test('S24 a path outside the project or a secret file is refused by the gated reader: READ_REFUSED, no text', async () => {
  const reader = makeReader({ 'plan/facts.json': ROTA_TEXT });
  for (const path of ['../secret.txt', '.env']) {
    const r = await readProjectInput(reader, path);
    refusedWith(r, 'READ_REFUSED');
    assert.equal(r.sha256, undefined);
    assert.match(r.message, /refused/);
    assert.ok(reader.calls.some(([p]) => p === path), `the gated reader was asked for ${path}`);
  }
  const long = await readProjectInput(async () => {
    throw new Error('x'.repeat(500));
  }, 'plan/facts.json');
  refusedWith(long, 'READ_REFUSED');
  assert.equal(long.message.length, 200);
  // And loading facts goes through the same door.
  refusedWith(await loadFacts(reader, '.env'), 'READ_REFUSED');
});

test('S24 solver modules (except run.mjs) never import a file-system module or read files directly', () => {
  const files = readdirSync(SOLVER_DIR).filter((f) => f.endsWith('.mjs') && f !== 'run.mjs');
  for (const must of ['read-input.mjs', 'facts.mjs', 'qsolve.mjs']) assert.ok(files.includes(must), `${must} exists`);
  if (existsSync(join(SOLVER_DIR, 'smt.mjs'))) assert.ok(files.includes('smt.mjs'));
  const FS = [
    /\bfrom\s*['"](?:node:)?fs(?:\/promises)?['"]/,
    /\bimport\s*['"](?:node:)?fs(?:\/promises)?['"]/,
    /\bimport\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]/,
    /\brequire\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]/,
    /\breadFile(?:Sync)?\b/,
    /\bcreateReadStream\b/,
    /\bopenSync\b/,
  ];
  for (const f of files) {
    const src = readFileSync(join(SOLVER_DIR, f), 'utf8');
    for (const re of FS) assert.doesNotMatch(src, re, `${f} must not use ${re}`);
  }
  // The single door is marked.
  const door = readFileSync(join(SOLVER_DIR, 'read-input.mjs'), 'utf8');
  assert.match(door, /await readRange\(path, from, to\);/);
});

// ---------- loadFacts / recheckFacts ----------

test('loadFacts reads through the gated reader and records path, sha256 and rowCount', async () => {
  const reader = makeReader({ 'plan/facts.json': ROTA_TEXT });
  const r = await loadFacts(reader, 'plan/facts.json');
  assert.equal(r.ok, true);
  assert.deepEqual(r.facts, ROTA);
  assert.equal(r.sha256, sha(ROTA_TEXT));
  assert.equal(r.path, 'plan/facts.json');
  assert.equal(r.rowCount, 14);
  assert.ok(reader.calls.length >= 1);
  refusedWith(await loadFacts(makeReader({ 'f.json': '{"relations":' }), 'f.json'), 'FACTS_NOT_JSON');
});

test('S12 a facts file changed between validation and solve is refused FACTS_CHANGED', async () => {
  const files = { 'plan/facts.json': ROTA_TEXT };
  const reader = makeReader(files);
  const loaded = await loadFacts(reader, 'plan/facts.json');
  assert.equal(loaded.ok, true);

  const same = await recheckFacts(reader, loaded);
  assert.equal(same.ok, true);
  assert.equal(same.sha256, loaded.sha256);

  files['plan/facts.json'] = ROTA_TEXT.replace('"mala"', '"malati"');
  assert.notEqual(files['plan/facts.json'], ROTA_TEXT);
  const changed = await recheckFacts(reader, loaded);
  refusedWith(changed, 'FACTS_CHANGED');
  assert.equal(changed.sha256, undefined);

  // Even a one-byte change at the end counts.
  files['plan/facts.json'] = `${ROTA_TEXT} `;
  refusedWith(await recheckFacts(reader, loaded), 'FACTS_CHANGED');

  // A file that is now refused by the gate is refused too, never "unchanged".
  delete files['plan/facts.json'];
  refusedWith(await recheckFacts(reader, loaded), 'READ_REFUSED');
});

// ---------- factsOrigin (B3) ----------

test('B3 factsOrigin is agent_this_job when the job wrote the file, else not_seen_written_in_this_job; never person', () => {
  const wrote = new Set(['plan/facts.json', 'src/x.mjs']);
  assert.equal(factsOrigin('plan/facts.json', wrote), 'agent_this_job');
  assert.equal(factsOrigin('./plan/facts.json', wrote), 'agent_this_job');
  assert.equal(factsOrigin('plan//facts.json', new Set(['./plan/facts.json'])), 'agent_this_job');
  assert.equal(factsOrigin('plan/other.json', wrote), 'not_seen_written_in_this_job');
  assert.equal(factsOrigin('plan/facts.json', new Set()), 'not_seen_written_in_this_job');
  assert.equal(factsOrigin('plan/facts.json', undefined), 'not_seen_written_in_this_job');
  assert.equal(factsOrigin('plan/facts.json', null), 'not_seen_written_in_this_job');

  const seen = new Set();
  for (const p of ['plan/facts.json', 'person', '', '.', 'a/../plan/facts.json']) {
    for (const w of [wrote, new Set(['person']), new Set([p]), undefined]) seen.add(factsOrigin(p, w));
  }
  assert.ok(!seen.has('person'));
  for (const v of seen) assert.ok(['agent_this_job', 'not_seen_written_in_this_job'].includes(v));

  const src = readFileSync(join(SOLVER_DIR, 'facts.mjs'), 'utf8');
  assert.doesNotMatch(src, /return\s+['"`]person['"`]/);
});
