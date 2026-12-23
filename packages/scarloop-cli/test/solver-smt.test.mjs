import './temp-root.mjs';
// solver tools: tests for SMT condition validation (design .a42-design.md D5.2; guards S1, S14). S14's differential
// needs the real Z3 venv at ~/.scarloop/solvers/venv and skips without it; a second S14 test checks the canonical print
// without Z3 so the guard can go red on any machine. Special characters are built with String.fromCharCode so the
// source holds no invisible bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SMT_LIMITS, validateConditions, validateSmtRequest, printAst } from '../src/solver/smt.mjs';

const ch = (code) => String.fromCharCode(code);
const NL = ch(0x0a);
const TAB = ch(0x09);
const BACKSLASH = ch(0x5c);

const ENV = {
  symbols: {
    works__ravi__mon_night: { kind: 'bool' },
    works__ravi__tue_night: { kind: 'bool' },
    hours__ravi: { kind: 'int', lo: 0, hi: 40 },
    hours__mia: { kind: 'int', lo: 0, hi: 40 },
    a: { kind: 'int', lo: -100, hi: 100 },
    b: { kind: 'int', lo: -100, hi: 100 },
    c: { kind: 'int', lo: -100, hi: 100 },
    n: { kind: 'int', lo: 0, hi: 10 },
    p: { kind: 'bool' },
    q: { kind: 'bool' },
    cap: { kind: 'fun', params: ['int'], sort: 'int' },
    rest: { kind: 'fun', params: ['int', 'int'], sort: 'bool' },
  },
};

const one = (cond) => validateConditions([cond], ENV);

function assertRefused(r, code, what) {
  assert.equal(r.ok, false, `${what}: expected a refusal, got ${JSON.stringify(r.printed ?? r)}`);
  assert.equal(r.code, code, `${what}: expected ${code}, got ${r.code} (${r.message})`);
  assert.equal(typeof r.message, 'string');
  assert.ok(r.message.length > 0);
  assert.equal(r.items, undefined, `${what}: a refusal must produce no items`);
  assert.equal(r.printed, undefined, `${what}: a refusal must produce no printed text`);
}

const LEGIT = [
  ['(and works__ravi__mon_night (not works__ravi__tue_night))', '(and works__ravi__mon_night (not works__ravi__tue_night))'],
  ['(<= (+ hours__ravi hours__mia) 16)', '(<= (+ hours__ravi hours__mia) 16)'],
  ['(=> p q)', '(=> p q)'],
  ['(= (ite p 1 0) (* 2 n))', '(= (ite p 1 0) (* 2 n))'],
  ['(distinct a b c)', '(distinct a b c)'],
  ['(>= (cap a) 3)', '(>= (cap a) 3)'],
  ['true', 'true'],
  [`(>=${TAB}a${NL}0)`, '(>= a 0)'],
];

test('S1 hostile condition strings are refused by the tokenizer/parser, legitimate ones pass', () => {
  const smuggle = '(assert (let ((|a"| 1)) true)) (declare-const evil Int) (assert (> evil 0))';
  const hostile = [
    [smuggle, 'FORBIDDEN_KEYWORD'],
    ['(> a 0) (declare-const evil Int) (assert (> evil 0))', 'FORBIDDEN_KEYWORD'],
    ['(and true) (declare-const x Int)', 'FORBIDDEN_KEYWORD'],
    ['(and p q) (or p q)', 'PARSE_ERROR'],
    ['true false', 'PARSE_ERROR'],
    ['(> a 0))', 'PARSE_ERROR'],
    ['(> a 0', 'PARSE_ERROR'],
    ['(forall ((x Int)) (> x 0))', 'FORBIDDEN_KEYWORD'],
    ['(exists ((x Int)) (> x 0))', 'FORBIDDEN_KEYWORD'],
    ['(! (> a 0) :named c9)', 'FORBIDDEN_CHAR'],
    ['(> a 0 :pattern)', 'FORBIDDEN_CHAR'],
    ['(let ((y 1)) (> y 0))', 'FORBIDDEN_KEYWORD'],
    ['(> |x| 0)', 'FORBIDDEN_CHAR'],
    ['(= "x" "x")', 'FORBIDDEN_CHAR'],
    ['(> a 0) ; (declare-const z Int)', 'FORBIDDEN_CHAR'],
    ['(> a #x0F)', 'FORBIDDEN_CHAR'],
    [`(> a${BACKSLASH} 0)`, 'FORBIDDEN_CHAR'],
    [`(> a${ch(0x00)} 0)`, 'FORBIDDEN_CHAR'],
    [`(> a${ch(0x0b)} 0)`, 'FORBIDDEN_CHAR'],
    [`(> a${ch(0x7f)} 0)`, 'FORBIDDEN_CHAR'],
    [`(> a${ch(0xa0)}0)`, 'FORBIDDEN_CHAR'],
    [`(> a${ch(0x2028)}0)`, 'FORBIDDEN_CHAR'],
    ['(check-sat)', 'FORBIDDEN_KEYWORD'],
    ['(set-option smt.mbqi true)', 'FORBIDDEN_KEYWORD'],
    ['(push 1)', 'FORBIDDEN_KEYWORD'],
    ['(define-fun f () Int 1)', 'FORBIDDEN_KEYWORD'],
    ['(> (* a b) 0)', 'NONLINEAR'],
    ['x'.repeat(SMT_LIMITS.maxConditionChars + 1), 'CONDITION_TOO_LONG'],
    [`${'(not '.repeat(SMT_LIMITS.maxDepth + 1)}p${')'.repeat(SMT_LIMITS.maxDepth + 1)}`, 'TOO_DEEP'],
    [`(> (+ ${'a '.repeat(SMT_LIMITS.maxNodes + 1)}) 0)`, 'TOO_MANY_NODES'],
  ];
  assert.ok(hostile.length >= 8);
  for (const [cond, code] of hostile) assertRefused(one(cond), code, JSON.stringify(cond.slice(0, 60)));

  // The wrapper: an unknown key is refused before any condition is read.
  assertRefused(validateSmtRequest({ schema: 'qsmt/1', conditions: ['true'], extra: 1 }, ENV), 'MODEL_UNKNOWN_KEY', 'extra key');
  assertRefused(validateSmtRequest(JSON.parse('{"schema":"qsmt/1","conditions":["true"],"__proto__":{"x":1}}'), ENV),
    'MODEL_UNKNOWN_KEY', '__proto__ key');
  // Too many conditions.
  const many = validateConditions(Array.from({ length: SMT_LIMITS.maxConditions + 1 }, () => 'true'), ENV);
  assertRefused(many, 'TOO_MANY_CONDITIONS', 'too many');
  assert.equal(many.index, null);

  // A list with one hostile entry is refused whole, naming the index.
  const mixed = validateConditions(['(> a 0)', '(> |x| 0)'], ENV);
  assertRefused(mixed, 'FORBIDDEN_CHAR', 'mixed');
  assert.equal(mixed.index, 1);

  // Legitimate conditions pass and print canonically.
  assert.ok(LEGIT.length >= 6);
  for (const [cond, printed] of LEGIT) {
    const r = one(cond);
    assert.equal(r.ok, true, `${JSON.stringify(cond)}: ${r.message}`);
    assert.deepEqual(r.printed, [printed]);
  }
  // Exactly the depth limit is allowed.
  const deep = one(`${'(not '.repeat(SMT_LIMITS.maxDepth)}p${')'.repeat(SMT_LIMITS.maxDepth)}`);
  assert.equal(deep.ok, true, deep.message);
});

// Odd spacing, newlines, -0, leading zeros, negative literals, nested ite, preludes, n-ary = and -.
const DIFF = [
  ['(<=   (+ a    b)   010)', '(<= (+ a b) 10)'],
  ['(=  a -0)', '(= a 0)'],
  ['(> (- a  b) -007)', '(> (- a b) (- 7))'],
  ['(ite  p (>= a 1)  (< a  0))', '(ite p (>= a 1) (< a 0))'],
  ['(= (ite p (ite q  1 2) 0003)   n)', '(= (ite p (ite q 1 2) 3) n)'],
  ['(and works__ravi__mon_night  (not works__ravi__tue_night))', '(and works__ravi__mon_night (not works__ravi__tue_night))'],
  ['(=>   p q)', '(=> p q)'],
  ['(distinct a b   c)', '(distinct a b c)'],
  [`(<= (* 3 hours__ravi)${NL}  (+ hours__mia 0040))`, '(<= (* 3 hours__ravi) (+ hours__mia 40))'],
  ['(>= (cap  a) 2)', '(>= (cap a) 2)'],
  ['(rest a  b)', '(rest a b)'],
  ['(or (not p) (< (- a)  5))', '(or (not p) (< (- a) 5))'],
  ['(= (* -2 a)  b)', '(= (* (- 2) a) b)'],
  ['(>= (+ a b c) (- 0012))', '(>= (+ a b c) (- 12))'],
  ['(= a b  c)', '(and (= a b) (= b c))'],
  ['(= (- a b  c) 0)', '(= (- (- a b) c) 0)'],
];

test('S14 printed text is the canonical AST print, never the raw input', () => {
  const r = validateConditions(DIFF.map(([cond]) => cond), ENV);
  assert.equal(r.ok, true, r.message);
  for (let i = 0; i < DIFF.length; i++) {
    assert.equal(r.printed[i], DIFF[i][1], `input ${JSON.stringify(DIFF[i][0])}`);
    assert.equal(r.items[i].printed, r.printed[i]);
  }
  // The raw source is kept off the AST's enumerable fields: it never leaks through JSON.
  assert.ok(!JSON.stringify(r.items).includes('010'));
});

// Normaliser for Z3's .sexpr(): Z3 may break a long term across lines with indentation, so runs of whitespace become one
// space and no space is kept just inside brackets. Nothing else is rewritten: literals, operators and nesting must
// already match exactly (that is the point of the differential; spellings Z3 would change are canonicalised in smt.mjs).
const normZ3 = (s) => s.split(/\s+/).filter(Boolean).join(' ').split('( ').join('(').split(' )').join(')');

const VENV_PY = join(homedir(), '.scarloop', 'solvers', 'venv', 'bin', 'python');
const HELPER = fileURLToPath(new URL('./solver-z3-parse.py', import.meta.url));

test('S14 every accepted condition, printed from the AST, parses in Z3 to the same structure', (t) => {
  if (!existsSync(VENV_PY)) {
    t.skip(`venv missing: ${VENV_PY} (create ~/.scarloop/solvers/venv with z3-solver, design A0)`);
    return;
  }
  const r = validateConditions(DIFF.map(([cond]) => cond), ENV);
  assert.equal(r.ok, true, r.message);
  assert.ok(r.printed.length >= 10);
  for (let i = 0; i < DIFF.length; i++) assert.equal(r.printed[i], DIFF[i][1], `input ${JSON.stringify(DIFF[i][0])}`);
  const decls = Object.entries(ENV.symbols).map(([name, s]) =>
    s.kind === 'fun' ? { name, sort: s.sort, params: s.params } : { name, sort: s.kind });
  const out = execFileSync(VENV_PY, ['-I', HELPER], {
    input: JSON.stringify({ decls, printed: r.printed }),
    timeout: 20_000,
    encoding: 'utf8',
  });
  const { results } = JSON.parse(out);
  assert.equal(results.length, r.printed.length);
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].ok, true, `Z3 could not parse ${r.printed[i]}: ${results[i].error}`);
    assert.equal(normZ3(results[i].sexpr), r.printed[i], `Z3 sees a different structure for input ${JSON.stringify(DIFF[i][0])}`);
  }
});

test('arity refusals', () => {
  for (const cond of ['(not p q)', '(cap a b)', '(< a)', '(< a b c)', '(=> p q p)', '(ite p 1)', '(and p)', '(+ a)', '(= a)',
    '(distinct a)', '(- )', '(a 1)', '(> cap 0)']) {
    assertRefused(one(cond), 'BAD_ARITY', cond);
  }
});

test('sort refusals', () => {
  for (const cond of ['(and a p)', '(< p 1)', '(= a p)', '(distinct p a)', '(ite a 1 2)', '(= (ite p 1 q) 1)', '(rest a q)',
    '(> (+ a p) 0)', '(not a)', '(> (cap p) 0)']) {
    assertRefused(one(cond), 'SORT_MISMATCH', cond);
  }
});

test('unknown symbols and names that are not names', () => {
  for (const cond of ['(> zz 0)', '(> constructor 0)', '(> tostring 0)', '(hasownproperty a)', '(> hasownproperty 0)']) {
    assertRefused(one(cond), 'UNKNOWN_SYMBOL', cond);
  }
  for (const cond of ['(> __proto__ 0)', '(> A 0)', '(> a-b 0)', '(> --5 0)', '()', '((not p))', '(1 a)', '(true)', '(> + 0)']) {
    assertRefused(one(cond), 'PARSE_ERROR', cond);
  }
  assertRefused(one('(> a 1234567890123456)'), 'LITERAL_TOO_LARGE', '16 digits');
  assert.equal(one('(> a 123456789012345)').ok, true);
});

test('a condition must be true/false', () => {
  for (const cond of ['(+ a 1)', 'a', '5', '(ite p 1 2)', '(cap a)']) assertRefused(one(cond), 'NOT_BOOLEAN', cond);
});

test('* with a fixed number is allowed; unknown times unknown is NONLINEAR', () => {
  for (const [cond, printed] of [
    ['(> (* 3 a) 0)', '(> (* 3 a) 0)'],
    ['(> (* a 3) 0)', '(> (* a 3) 0)'],
    ['(> (* (- 2) a) 0)', '(> (* (- 2) a) 0)'],
    ['(> (* (+ 1 2) a) 0)', '(> (* (+ 1 2) a) 0)'],
  ]) {
    const r = one(cond);
    assert.equal(r.ok, true, `${cond}: ${r.message}`);
    assert.deepEqual(r.printed, [printed]);
  }
  for (const cond of ['(> (* a b) 0)', '(> (* 2 a b) 0)', '(> (* (ite p 1 0) a) 0)', '(> (* (cap a) b) 0)']) {
    assertRefused(one(cond), 'NONLINEAR', cond);
  }
});

test('ite and declared prelude functions', () => {
  const r = validateConditions(['(= (ite (rest a b) (cap a) 0) n)', '(ite p q (not q))'], ENV);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.printed, ['(= (ite (rest a b) (cap a) 0) n)', '(ite p q (not q))']);
  assert.equal(r.items[0].ast.args[0].type, 'app');
  assert.equal(r.items[0].ast.args[0].args[0].type, 'fun');
});

test('labels are c1..cN in order and printed matches items', () => {
  const r = validateConditions(['(> a 0)', 'p', '(< b 3)'], ENV);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.items.map((it) => it.label), ['c1', 'c2', 'c3']);
  assert.deepEqual(r.printed, r.items.map((it) => it.printed));
  const bad = validateConditions(['(> a 0)', 'p', '(< b zz)'], ENV);
  assertRefused(bad, 'UNKNOWN_SYMBOL', 'third');
  assert.equal(bad.index, 2);
  assert.match(bad.message, /c3/);
});

test('determinism: the same input gives the same printed text and AST', () => {
  const conds = DIFF.map(([c]) => c);
  const r1 = validateConditions(conds, ENV);
  const r2 = validateConditions(conds, ENV);
  assert.deepEqual(r1.printed, r2.printed);
  assert.deepEqual(r1.items, r2.items);
});

test('printAst prints a hand-built AST canonically', () => {
  const ast = {
    type: 'app', op: 'and', sort: 'bool', args: [
      { type: 'app', op: '<=', sort: 'bool', args: [{ type: 'sym', name: 'a', sort: 'int' }, { type: 'int', value: '-3', sort: 'int' }] },
      { type: 'bool', value: false, sort: 'bool' },
    ],
  };
  assert.equal(printAst(ast), '(and (<= a (- 3)) false)');
});

test('validateSmtRequest: wrapper shape', () => {
  const r = validateSmtRequest({ schema: 'qsmt/1', conditions: ['(> a 0)'] }, ENV);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.printed, ['(> a 0)']);
  assertRefused(validateSmtRequest({ schema: 'qsmt/2', conditions: ['true'] }, ENV), 'BAD_SCHEMA', 'schema');
  assertRefused(validateSmtRequest(['true'], ENV), 'BAD_INPUT', 'array');
  assertRefused(validateSmtRequest(null, ENV), 'BAD_INPUT', 'null');
  assertRefused(validateSmtRequest({ schema: 'qsmt/1' }, ENV), 'BAD_INPUT', 'no conditions');
  assertRefused(validateSmtRequest({ schema: 'qsmt/1', conditions: [] }, ENV), 'BAD_INPUT', 'empty');
  assertRefused(validateSmtRequest({ schema: 'qsmt/1', conditions: [42] }, ENV), 'BAD_INPUT', 'not text');
});

test('env from the host is checked', () => {
  for (const env of [
    undefined,
    {},
    { symbols: [] },
    { symbols: { Bad: { kind: 'int' } } },
    { symbols: { and: { kind: 'bool' } } },
    { symbols: { checked: { kind: 'bool' } } },
    { symbols: { x: { kind: 'real' } } },
    { symbols: { x: { kind: 'int', lo: 5, hi: 1 } } },
    { symbols: { x: { kind: 'bool', lo: 0 } } },
    { symbols: { x: { kind: 'int', extra: 1 } } },
    { symbols: { f: { kind: 'fun', params: [], sort: 'int' } } },
    { symbols: { f: { kind: 'fun', params: ['real'], sort: 'int' } } },
    { symbols: { f: { kind: 'fun', params: ['int'] } } },
  ]) {
    assertRefused(validateConditions(['true'], env), 'BAD_ENV', JSON.stringify(env));
  }
});
